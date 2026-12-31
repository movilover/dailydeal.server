import admin from 'firebase-admin';
import { loadConfig } from './config.js';
import { rtdbStore } from './store.js';
import { buildApp } from './app.js';
import { log } from './log.js';
import { mountDailyPay } from './route-dailypay.js';
import mountReferral from './referral-3gen.js';
import { createAuth } from './auth.js';
import { mountCj } from './route-cj.js';
import { startSelfPing } from './keepalive.js';

let cfg;
try { cfg = loadConfig(); } catch (e) { console.error(e.message); process.exit(1); }

// FIREBASE_SERVICE_ACCOUNT_B64: base64 করা JSON অথবা সরাসরি JSON (দুটোই চলে)
let sa;
try {
  const raw = cfg.saB64.trim();
  sa = raw.startsWith('{') ? JSON.parse(raw) : JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
} catch { console.error('FIREBASE_SERVICE_ACCOUNT_B64 পড়া যায়নি: সার্ভিস-অ্যাকাউন্ট JSON ফাইলের পুরো লেখা (অথবা তার base64) বসাতে হবে'); process.exit(1); }
for (const k of ['project_id', 'client_email', 'private_key']) {
  if (typeof sa[k] !== 'string' || !sa[k]) { console.error(`সার্ভিস-অ্যাকাউন্টে "${k}" নেই। Firebase Console থেকে নেওয়া আসল JSON ফাইলটি দিন`); process.exit(1); }
}
// Firebase সার্ভিস-অ্যাকাউন্ট আর ডাটাবেস URL একই প্রজেক্টের কি না (প্রজেক্ট বদলানোর সময় ভুল মিশে গেলে ডেটা অন্য প্রজেক্টে লেখা হবে)
{
  const dbProject = (/^https:\/\/(.+?)-default-rtdb\./i.exec(cfg.dbUrl) || [])[1] || '';
  if (dbProject && dbProject !== sa.project_id) { console.error('FIREBASE_DATABASE_URL (প্রজেক্ট "' + dbProject + '") আর সার্ভিস-অ্যাকাউন্টের project_id ("' + sa.project_id + '") মিলছে না। দুটোই একই প্রজেক্টের হতে হবে।'); process.exit(1); }
}
try { admin.initializeApp({ credential: admin.credential.cert(sa), databaseURL: cfg.dbUrl }); }
catch (e) { console.error('Firebase চালু করা যায়নি: ' + String(e.message).slice(0, 200)); process.exit(1); }

// uidClaim ব্যাকফিল: আগের uidMap-এর মালিকানা লক (থাকা মান বদলায় না)
(async () => {
  const map = (await admin.database().ref('uidMap').once('value')).val() || {}, seen = {};
  for (const [authUid, id] of Object.entries(map)) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) continue;
    if (seen[id]) { log('warn', 'uidMap-duplicate', { id, authUid, first: seen[id] }); continue; }
    seen[id] = authUid;
    await admin.database().ref('uidClaim/' + id).transaction((c) => c || authUid);
  }
})().catch((e) => log('error', 'uidClaim-backfill', { err: e.message }));
process.on('unhandledRejection', (e) => log('error', 'unhandledRejection', { err: String(e && e.message).slice(0, 200) }));
// DropBazarBD মডিউল আলাদাভাবে লোড হয়: ফাইল না থাকলে/ভেঙে গেলে পুরো সার্ভার (OTP, CJ, রেফারেল) বন্ধ হয় না — অ্যাডমিন প্যানেলকে /api/dbz/ping কারণ জানায়
let mountDbz = null, dbzLoadErr = '';
try { ({ mountDbz } = await import('./route-dbz.js')); }
catch (e) { dbzLoadErr = String(e && e.message).replace(/\s+/g, ' ').slice(0, 160); console.error('DropBazarBD ফাইল লোড ব্যর্থ: ' + dbzLoadErr); }
// নতুন মডিউলগুলোও আলাদা লোড: ফাইল ভেঙে গেলে শুধু ওই রুট বন্ধ থাকে, বাকি সার্ভার চলে
let mountCustomerWithdraw = null, mountAdminSearch = null, mountAdminData = null, mountPayout = null, mountApiLedger = null;
try { ({ mountApiLedger } = await import('./api-ledger.js')); }
catch (e) { console.error('API ওয়ালেট ফাইল লোড ব্যর্থ: ' + String(e && e.message).replace(/\s+/g, ' ').slice(0, 160)); }
let mountOrderNotes = null;
try { ({ mountOrderNotes } = await import('./order-notes.js')); }
catch (e) { console.error('CEO ডেস্ক ফাইল লোড ব্যর্থ: ' + String(e && e.message).replace(/\s+/g, ' ').slice(0, 160)); }
// Facebook Pixel/CAPI + Meta প্যানেল (/api/facebook/*) — ESM default export; ফাইল ভাঙলেও বাকি সার্ভার চলে
let mountMeta = null;
try { ({ default: mountMeta } = await import('./facebook-meta.js')); }
catch (e) { console.error('Facebook ফাইল লোড ব্যর্থ: ' + String(e && e.message).replace(/\s+/g, ' ').slice(0, 160)); }
try { ({ mountPayout } = await import('./route-payout.js')); }
catch (e) { console.error('পেআউট অ্যাকাউন্ট ফাইল লোড ব্যর্থ: ' + String(e && e.message).replace(/\s+/g, ' ').slice(0, 160)); }
try { ({ mountCustomerWithdraw } = await import('./route-customer-withdraw.js')); }
catch (e) { console.error('কাস্টমার উইথড্র ফাইল লোড ব্যর্থ: ' + String(e && e.message).replace(/\s+/g, ' ').slice(0, 160)); }
try { ({ mountAdminSearch } = await import('./route-admin-search.js')); }
catch (e) { console.error('অ্যাডমিন সার্চ ফাইল লোড ব্যর্থ: ' + String(e && e.message).replace(/\s+/g, ' ').slice(0, 160)); }
try { ({ mountAdminData } = await import('./route-admin-data.js')); }
catch (e) { console.error('অ্যাডমিন ডেটা ফাইল লোড ব্যর্থ: ' + String(e && e.message).replace(/\s+/g, ' ').slice(0, 160)); }
// ৩-জেনারেশন রেফারেল (/api/referral/*) — app.js এর 'extra' হুক দিয়ে সঠিক জায়গায় বসে
const extra = (app) => {
  mountDailyPay(app, { auth: createAuth({ adminAuth: admin.auth(), appCheck: admin.appCheck(), cfg }), db: admin.database() });
  try { mountReferral(app, { admin, adminEmail: cfg.adminEmail }); }
  catch (e) { console.error('রেফারেল মাউন্ট ব্যর্থ: ' + String(e.message).slice(0, 200)); }
  // CJdropshipping (/api/admin/cj/*, /api/public/*) — ব্যর্থ হলেও OTP/রেফারেল চলতেই থাকবে
  try {
    mountCj(app, { auth: createAuth({ adminAuth: admin.auth(), appCheck: admin.appCheck(), cfg }), store: rtdbStore(admin.database()), newKey: (p) => admin.database().ref(p).push().key });
  } catch (e) { console.error('CJ মাউন্ট ব্যর্থ: ' + String(e.message).slice(0, 200)); }
  // গ্রাহকের ওয়ালেট উইথড্র (/api/customer/withdraw/*) — ব্যালেন্স কাটা শুধু এখান থেকে; ব্যর্থ হলেও বাকি সার্ভার চলবে
  if (mountCustomerWithdraw) try {
    mountCustomerWithdraw(app, { auth: createAuth({ adminAuth: admin.auth(), appCheck: admin.appCheck(), cfg }), store: rtdbStore(admin.database()), newKey: (p) => admin.database().ref(p).push().key });
  } catch (e) { console.error('কাস্টমার উইথড্র মাউন্ট ব্যর্থ: ' + String(e.message).slice(0, 200)); }
  // অ্যাডমিন সার্ভার-সাইড সার্চ (/api/admin/search) — শুধু পড়া
  if (mountAdminSearch) try {
    mountAdminSearch(app, { auth: createAuth({ adminAuth: admin.auth(), appCheck: admin.appCheck(), cfg }), store: rtdbStore(admin.database()) });
  } catch (e) { console.error('অ্যাডমিন সার্চ মাউন্ট ব্যর্থ: ' + String(e.message).slice(0, 200)); }
  // রিসেলার স্টেটমেন্ট ও trxId যাচাই (/api/admin/reseller-statement, /api/admin/trx-check) — শুধু পড়া
  if (mountAdminData) try {
    mountAdminData(app, { auth: createAuth({ adminAuth: admin.auth(), appCheck: admin.appCheck(), cfg }), store: rtdbStore(admin.database()) });
  } catch (e) { console.error('অ্যাডমিন ডেটা মাউন্ট ব্যর্থ: ' + String(e.message).slice(0, 200)); }
  // পেআউট অ্যাকাউন্ট লক — অ্যাডমিন আনলক/নতুন নম্বর সেট + অডিট (/api/admin/payouts/*)
  if (mountPayout) try {
    mountPayout(app, { auth: createAuth({ adminAuth: admin.auth(), appCheck: admin.appCheck(), cfg }), store: rtdbStore(admin.database()), newKey: (p) => admin.database().ref(p).push().key });
  } catch (e) { console.error('পেআউট মাউন্ট ব্যর্থ: ' + String(e.message).slice(0, 200)); }
  // API রিসেলিং ওয়ালেট ও রিকনসিলিয়েশন (/api/admin/api-ledger/*) — শুধু অ্যাডমিন; পুরনো অর্ডার backfill দিয়ে আলাদা করে
  if (mountApiLedger) try {
    mountApiLedger(app, { auth: createAuth({ adminAuth: admin.auth(), appCheck: admin.appCheck(), cfg }), store: rtdbStore(admin.database()) });
  } catch (e) { console.error('API ওয়ালেট মাউন্ট ব্যর্থ: ' + String(e.message).slice(0, 200)); }
  // CEO এস্কেলেশন ডেস্ক (/api/admin/order-notes/*) — মেইন অ্যাডমিন + staff perms.ceo; ইন্টারনাল নোট শুধু orderNotes নোডে
  if (mountOrderNotes) try {
    mountOrderNotes(app, { auth: createAuth({ adminAuth: admin.auth(), appCheck: admin.appCheck(), cfg }), store: rtdbStore(admin.database()), adminEmail: cfg.adminEmail });
  } catch (e) { console.error('CEO ডেস্ক মাউন্ট ব্যর্থ: ' + String(e.message).slice(0, 200)); }
  // Facebook (/api/facebook/*) — সেটিংস/ইভেন্ট/ক্যাটালগ; ব্যর্থ হলেও বাকি সার্ভার চলে
  if (mountMeta) try {
    mountMeta(app, { admin, adminEmail: cfg.adminEmail });
  } catch (e) { console.error('Facebook মাউন্ট ব্যর্থ: ' + String(e.message).slice(0, 200)); }
  // DropBazarBD বাংলাদেশ রিসেলিং API (/api/admin/dbz/*, /api/webhooks/dropbazar) — আলাদা; ব্যর্থ হলেও OTP/রেফারেল/CJ চলতেই থাকবে
  const dbzFail = (msg) => { console.error('DropBazarBD মাউন্ট ব্যর্থ: ' + msg); app.get('/api/dbz/ping', (_q, res) => res.status(200).json({ ok: false, module: 'dropbazarbd', error: msg })); };
  if (!mountDbz) dbzFail(dbzLoadErr || 'route-dbz.js লোড হয়নি');
  else {
    try {
      mountDbz(app, { auth: createAuth({ adminAuth: admin.auth(), appCheck: admin.appCheck(), cfg }), store: rtdbStore(admin.database()), newKey: (p) => admin.database().ref(p).push().key, encKey: cfg.encKey });
    } catch (e) { dbzFail(String(e && e.message).replace(/\s+/g, ' ').slice(0, 160)); }
  }
};
const { app, otp } = buildApp({ cfg, store: rtdbStore(admin.database()), adminAuth: admin.auth(), appCheck: admin.appCheck(), extra });

const srv = app.listen(cfg.port, () => log('info', 'listening', { port: cfg.port }));
srv.keepAliveTimeout = 65e3; srv.headersTimeout = 66e3;   // Render-এর প্রক্সির চেয়ে বেশি → হঠাৎ 502 কমে
startSelfPing(process.env);                               // Render ফ্রি প্ল্যানে ঘুমিয়ে পড়া ঠেকায় (KEEPALIVE_SELF=0 দিলে বন্ধ)
setInterval(() => otp.cleanup().catch((e) => log('error', 'cleanup', { err: e.message })), 10 * 60e3).unref();
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => srv.close(() => process.exit(0)));
