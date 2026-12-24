// order-notes.js — অর্ডার কোঅর্ডিনেশন / CEO এস্কেলেশন ডেস্ক
// ─────────────────────────────────────────────────────────────
// • ইন্টারনাল নোট শুধু orderNotes/<orderId> নোডে থাকে। এই নোডে রিসেলার বা ক্রেতার কোনো
//   read রুল নেই, তাই ইন্টারনাল আলোচনা তাদের ইনভয়েস/নরমাল অর্ডার ভিউতে কখনো যায় না।
// • orders নোডে এই মডিউল শুধু একটি ফিল্ড লেখে: resellerReturnNote — এবং তা শুধু তখন,
//   যখন অর্ডার স্ট্যাটাস 'রিটার্ন' এবং অ্যাডমিন/CEO 'রিসেলারকে নোট শেয়ার' অন করেছেন।
//   অন্য কোনো অর্ডার, ব্যালেন্স, রিফান্ড বা স্টেটমেন্ট ডেটায় এই মডিউল হাত দেয় না।
// • রোল: owner = মেইন অ্যাডমিন (adminEmail); ceo = staff/<uid> এর perms.ceo === true।
// • cleanup শুধু resolved নোট মোছে; orders কখনো স্পর্শ করে না। অটো cleanup ডিফল্টে সাপ্তাহিক,
//   ORDER_NOTES_CLEANUP_HOURS=0 দিলে বন্ধ।

import { wrap, makeLimiter, jsonOnly } from './cj-safe.js';

export const NOTES_ROOT = 'orderNotes';
export const RETURN_STATUS = 'রিটার্ন';
export const QUICK_REPLIES = ['কথা হয়েছে, কনফার্ম', 'পরে ধরবে', 'ফাটা পার্সেল—কাস্টমার নেবে না'];
// কোঅর্ডিনেশন রিপোর্টের ক্যাটাগরি ও আউটকাম (Completed = সমাধান, Pending = খোলা, Returned = রিটার্ন)
export const CATEGORIES = {
  courier_note: 'কুরিয়ার নোট',
  not_answering: 'কাস্টমার কল ধরছে না',
  payment_reduce: 'পেমেন্ট/টাকা কমানো',
  product_missing: 'প্রোডাক্ট মিসিং',
  return: 'রিটার্ন/নেবে না',
};
export const OUTCOMES = ['Pending', 'Completed', 'Returned'];
// CEO সিদ্ধান্ত: নেবে / নেবে না / বাতিল (রেকর্ড মাত্র; অর্ডারের স্ট্যাটাস/স্টক/ওয়ালেট বদলায় না)
export const DECISIONS = { accept: 'নেবে', reject: 'নেবে না', cancel: 'বাতিল' };
const hasCat = (c) => typeof c === 'string' && Object.prototype.hasOwnProperty.call(CATEGORIES, c);

const KEY_RE = /^[A-Za-z0-9_-]{1,80}$/;
const STATUSES = new Set(['open', 'resolved']);
const DAY = 86400e3;
const MAX_TEXT = 1000;
const MAX_THREAD = 50;
const CLEAN_CONFIRM = 'CLEANUP';

const isKey = (k) => typeof k === 'string' && KEY_RE.test(k);
const txt = (v) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim() : '');
const sv = (v, max = 300) => (v == null ? '' : String(v)).slice(0, max);
const nv = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const clamp = (v, lo, hi, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const tkey = (t) => t.toString(36) + Math.random().toString(36).slice(2, 7);
const itemsOf = (o) => (Array.isArray(o?.items) ? o.items : Object.values(o?.items || {}));
const E = (res, status, code) => res.status(status).json({ ok: false, code });

// অর্ডার থেকে নোটের সাথে রাখা ছোট স্ন্যাপশট (CEO কিউ দ্রুত দেখাতে, বারবার অর্ডার পড়া এড়াতে)
export function snapOf(o) {
  if (!o || typeof o !== 'object') return null;
  const first = itemsOf(o)[0] || {};
  const img = first.image || first.img || (Array.isArray(first.images) ? first.images[0] : '') || '';
  return {
    orderNo: o.id == null ? null : sv(o.id, 40),
    customerName: sv(o.customerName, 120),
    phone: sv(o.phone, 30),
    resellerPhone: sv(o.resellerPhone, 30) || null,
    orderType: sv(o.orderType, 30),
    orderStatus: sv(o.status, 40),
    courier: sv(o.courier, 60) || null,
    courierNote: sv(o.trackNote, 500) || null,
    trackingLink: sv(o.trackingLink, 500) || null,
    image: sv(img, 2000) || null,
    itemName: sv(first.name, 200) || null,
    total: nv(o.total),
    district: sv(o.district, 80) || null,
    division: sv(o.division, 80) || null,
  };
}

// CEO-র অর্ডার ভিউ: শুধু দরকারি ফিল্ড, ঠিকানা/পেমেন্ট ডেটা নয়
function publicOrder(o) {
  if (!o) return null;
  return {
    ...snapOf(o),
    items: itemsOf(o).slice(0, 20).map((it) => ({
      name: sv(it?.name, 200),
      qty: nv(it?.qty) ?? 1,
      image: sv(it?.image || it?.img || (Array.isArray(it?.images) ? it.images[0] : ''), 2000) || null,
    })),
  };
}

const threadList = (th) => Object.entries(th || {})
  .map(([id, m]) => ({ id, ...m }))
  .sort((a, b) => (a.at || 0) - (b.at || 0));

function addMsg(n, msg, t) {
  const th = { ...(n.thread || {}) };
  th[tkey(t)] = { ...msg, at: t };
  const keys = Object.keys(th).sort((a, b) => (th[a].at || 0) - (th[b].at || 0));
  while (keys.length > MAX_THREAD) delete th[keys.shift()];
  return th;
}

function rowOf(key, n) {
  const last = threadList(n.thread).slice(-1)[0] || null;
  return {
    orderId: key,
    status: n.status || 'open',
    snap: n.snap || null,
    instruction: n.instruction || null,
    instructionAt: n.instructionAt || null,
    unreadCeo: !!n.unreadCeo,
    unreadAdmin: !!n.unreadAdmin,
    ret: n.ret ? { text: n.ret.text, by: n.ret.by, at: n.ret.at, confirmed: !!n.ret.confirmed } : null,
    resellerShare: !!n.resellerShare,
    resellerMissingShare: !!n.resellerMissingShare,
    category: n.category || null,
    decision: n.decision || null,
    outcome: n.outcome || 'Pending',
    confirmation: n.confirmation
      ? { text: n.confirmation.text, category: n.confirmation.category, outcome: n.confirmation.outcome, decision: n.confirmation.decision || null, by: n.confirmation.by, at: n.confirmation.at }
      : null,
    last: last ? { by: last.by, text: last.text, at: last.at, sys: !!last.sys } : null,
    updatedAt: n.updatedAt || 0,
    resolvedAt: n.resolvedAt || null,
  };
}

// রিটার্ন নোট রিসেলারের জন্য অর্ডারে বসানো/সরানো — শুধু রিটার্ন স্ট্যাটাসে সক্রিয়
export async function syncShare(store, id, note, order) {
  const path = `orders/${id}/resellerReturnNote`;
  const active = !!(note && note.resellerShare && note.ret && order && order.status === RETURN_STATUS);
  if (active) await store.set(path, { text: sv(note.ret.text, MAX_TEXT), at: note.ret.at });
  else if (order && order.resellerReturnNote !== undefined) await store.remove(path);
  return active;
}

// প্রোডাক্ট মিসিং নোট: CEO-র কনফার্মেশন বর্ণনা; শুধু ক্যাটাগরি 'product_missing' + শেয়ার অন হলে অর্ডারে বসে
export async function syncMissingShare(store, id, note, order) {
  const path = `orders/${id}/resellerMissingNote`;
  const active = !!(note && note.resellerMissingShare && note.category === 'product_missing' && note.confirmation && order);
  if (active) await store.set(path, { text: sv(note.confirmation.text, MAX_TEXT), at: note.confirmation.at });
  else if (order && order.resellerMissingNote !== undefined) await store.remove(path);
  return active;
}

// role guard: owner (adminEmail) অথবা staff perms.ceo
export function makeGuard({ auth, store, adminEmail }) {
  const owner = String(adminEmail || '').toLowerCase();
  return (req, res, next) => auth.requireUser(req, res, async () => {
    try {
      if (owner && req.user.email === owner) { req.notesRole = 'owner'; return next(); }
      const st = await store.get(`staff/${req.user.uid}`);
      if (st && st.active !== false && st.perms && st.perms.ceo === true) { req.notesRole = 'ceo'; return next(); }
      return res.status(403).json({ ok: false, code: 'FORBIDDEN' });
    } catch {
      return res.status(500).json({ ok: false, code: 'GUARD_FAIL' });
    }
  });
}

// resolved নোট মোছা (orders স্পর্শ করে না)। from/to দিলে সেই রেঞ্জ, নইলে resolvedAt <= now - days
export async function cleanupResolved(store, { now: t, days = 7, from = null, to = null, apply = false }) {
  const rows = (await store.queryAll(NOTES_ROOT, 'status', 'resolved')) || [];
  const lo = from === null ? -Infinity : from;
  const hi = to === null ? t - days * DAY : to;
  const hit = rows.filter((r) => { const at = r.resolvedAt || 0; return at >= lo && at <= hi; });
  if (apply) for (const r of hit) await store.remove(`${NOTES_ROOT}/${r.key}`);
  return {
    matched: hit.length,
    deleted: apply ? hit.length : 0,
    range: { from, to: to === null ? t - days * DAY : to },
    sample: hit.slice(0, 10).map((r) => r.key),
  };
}

export function mountOrderNotes(app, { auth, store, adminEmail, now = () => Date.now(), env = process.env }) {
  const limiter = makeLimiter(60e3, 60);
  const guard = makeGuard({ auth, store, adminEmail });
  const only = (...roles) => (req, res, next) => (roles.includes(req.notesRole) ? next() : res.status(403).json({ ok: false, code: 'FORBIDDEN_ROLE' }));
  const B = '/api/admin/order-notes';
  // রিটেনশন: ৭–১৪ দিন (ডিফল্ট ৭)। ORDER_NOTES_RETAIN_DAYS দিয়ে কনফিগারযোগ্য
  const retainDays = clamp(env.ORDER_NOTES_RETAIN_DAYS, 7, 14, 7);

  // কিউ: খোলা আইটেমের কাউন্ট সবসময়; তালিকা open বা resolved
  app.get(`${B}/queue`, limiter, guard, wrap(async (req, res) => {
    const want = req.query?.status === 'resolved' ? 'resolved' : 'open';
    const limit = clamp(req.query?.limit, 1, 200, 100);
    const open = (await store.queryAll(NOTES_ROOT, 'status', 'open')) || [];
    const counts = {
      open: open.length,
      unreadCeo: open.filter((r) => r.unreadCeo).length,
      unreadAdmin: open.filter((r) => r.unreadAdmin).length,
    };
    const rows = want === 'open' ? open : ((await store.queryAll(NOTES_ROOT, 'status', 'resolved')) || []);
    rows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    res.json({ ok: true, role: req.notesRole, status: want, counts, items: rows.slice(0, limit).map((r) => rowOf(r.key, r)) });
  }));

  // একটি আইটেম: তাজা অর্ডার তথ্য, সম্পূর্ণ থ্রেড; দেখার সাথে নিজের পক্ষের আনরিড ফ্ল্যাগ পরিষ্কার
  app.get(`${B}/item/:id`, limiter, guard, wrap(async (req, res) => {
    const id = req.params.id;
    if (!isKey(id)) return E(res, 400, 'BAD_ID');
    const path = `${NOTES_ROOT}/${id}`;
    const n = await store.get(path);
    if (!n) return E(res, 404, 'NOTE_NOT_FOUND');
    const o = await store.get(`orders/${id}`);
    const snap = snapOf(o);
    const patch = {};
    const seen = req.notesRole === 'ceo' ? 'unreadCeo' : 'unreadAdmin';
    if (n[seen]) patch[seen] = false;
    if (snap && JSON.stringify(snap) !== JSON.stringify(n.snap || null)) patch.snap = snap;
    if (Object.keys(patch).length) await store.update(path, patch);
    const m = { ...n, ...patch };
    res.json({
      ok: true,
      role: req.notesRole,
      note: { ...rowOf(id, m), thread: threadList(n.thread) },
      order: publicOrder(o),
      quick: QUICK_REPLIES,
    });
  }));

  // মেইন অ্যাডমিন → CEO: ইন্টারনাল নির্দেশ (owner only)
  app.post(`${B}/create`, limiter, guard, only('owner'), jsonOnly, wrap(async (req, res) => {
    const { orderId, text, category } = req.body || {};
    if (category != null && !hasCat(category)) return E(res, 400, 'BAD_CATEGORY');
    if (!isKey(orderId)) return E(res, 400, 'BAD_ID');
    const body = txt(text);
    if (body.length < 3 || body.length > MAX_TEXT) return E(res, 400, 'TEXT_LEN');
    const o = await store.get(`orders/${orderId}`);
    if (!o) return E(res, 404, 'ORDER_NOT_FOUND');
    const t = now();
    const snap = snapOf(o);
    let created = false;
    const r = await store.transaction(`${NOTES_ROOT}/${orderId}`, (cur) => {
      created = !cur;
      const n = cur
        ? { ...cur }
        : { orderId, createdAt: t, ret: null, resellerShare: false, unreadAdmin: false, thread: {} };
      n.snap = snap;
      n.status = 'open';
      n.resolvedAt = null;
      if (category) n.category = category;
      n.instruction = body;
      n.instructionAt = t;
      n.unreadCeo = true;
      n.thread = addMsg(n, { by: 'admin', text: body, quick: false, sys: false }, t);
      n.updatedAt = t;
      return n;
    });
    if (!r.committed) return E(res, 409, 'CONFLICT');
    res.json({ ok: true, orderId, created });
  }));

  // রিপ্লাই: CEO → অ্যাডমিন (বা অ্যাডমিন → CEO)। নিজের পক্ষের আনরিড বদলায় না, অপর পক্ষের বদলায়
  app.post(`${B}/reply`, limiter, guard, only('owner', 'ceo'), jsonOnly, wrap(async (req, res) => {
    const { orderId, text, quick, status } = req.body || {};
    if (!isKey(orderId)) return E(res, 400, 'BAD_ID');
    const isQuick = quick !== undefined && quick !== null && quick !== '';
    if (isQuick && !QUICK_REPLIES.includes(quick)) return E(res, 400, 'BAD_QUICK');
    const body = isQuick ? quick : txt(text);
    if (body.length < 2 || body.length > MAX_TEXT) return E(res, 400, 'TEXT_LEN');
    if (status !== undefined && status !== null && !STATUSES.has(status)) return E(res, 400, 'BAD_STATUS');
    const by = req.notesRole === 'ceo' ? 'ceo' : 'admin';
    const t = now();
    let missing = false;
    const r = await store.transaction(`${NOTES_ROOT}/${orderId}`, (cur) => {
      missing = !cur;
      if (!cur) return undefined;
      const n = { ...cur };
      n.thread = addMsg(n, { by, text: body, quick: isQuick, sys: false }, t);
      if (by === 'ceo') n.unreadAdmin = true; else n.unreadCeo = true;
      if (status) { n.status = status; n.resolvedAt = status === 'resolved' ? t : null; }
      else if (n.status === 'resolved') { n.status = 'open'; n.resolvedAt = null; }
      n.updatedAt = t;
      return n;
    });
    if (missing) return E(res, 404, 'NOTE_NOT_FOUND');
    if (!r.committed) return E(res, 409, 'CONFLICT');
    res.json({ ok: true });
  }));

  // স্ট্যাটাস: খোলা ↔ সমাধান
  app.post(`${B}/status`, limiter, guard, only('owner', 'ceo'), jsonOnly, wrap(async (req, res) => {
    const { orderId, status } = req.body || {};
    if (!isKey(orderId)) return E(res, 400, 'BAD_ID');
    if (!STATUSES.has(status)) return E(res, 400, 'BAD_STATUS');
    const by = req.notesRole === 'ceo' ? 'ceo' : 'admin';
    const t = now();
    let missing = false;
    const r = await store.transaction(`${NOTES_ROOT}/${orderId}`, (cur) => {
      missing = !cur;
      if (!cur) return undefined;
      const n = { ...cur };
      n.status = status;
      n.resolvedAt = status === 'resolved' ? t : null;
      n.thread = addMsg(n, { by, text: status === 'resolved' ? 'সমাধান হয়েছে' : 'আবার খোলা হয়েছে', quick: false, sys: true }, t);
      if (by === 'ceo') n.unreadAdmin = true; else n.unreadCeo = true;
      n.updatedAt = t;
      return n;
    });
    if (missing) return E(res, 404, 'NOTE_NOT_FOUND');
    if (!r.committed) return E(res, 409, 'CONFLICT');
    res.json({ ok: true });
  }));

  // রিটার্ন/কাস্টমার নেবে না: নোট সেভ (+ ঐচ্ছিক শেয়ার টগল)। কনফার্ম আলাদা ধাপ
  app.post(`${B}/return`, limiter, guard, only('owner', 'ceo'), jsonOnly, wrap(async (req, res) => {
    const { orderId, text, share } = req.body || {};
    if (!isKey(orderId)) return E(res, 400, 'BAD_ID');
    const body = txt(text);
    if (body.length < 3 || body.length > MAX_TEXT) return E(res, 400, 'TEXT_LEN');
    if (share !== undefined && typeof share !== 'boolean') return E(res, 400, 'BAD_SHARE');
    const by = req.notesRole === 'ceo' ? 'ceo' : 'admin';
    const t = now();
    const path = `${NOTES_ROOT}/${orderId}`;
    const o0 = await store.get(`orders/${orderId}`);
    if (!o0) return E(res, 404, 'ORDER_NOT_FOUND');
    const snap = snapOf(o0);
    // নির্দেশ ছাড়াও CEO সরাসরি রিটার্ন ধরতে পারবে: নোট না থাকলে এখানেই তৈরি হয়
    const r = await store.transaction(path, (cur) => {
      const n = cur
        ? { ...cur }
        : { orderId, createdAt: t, ret: null, resellerShare: false, unreadCeo: false, unreadAdmin: false, thread: {} };
      n.snap = snap;
      n.ret = { text: body, by, at: t, confirmed: false, confirmedAt: null };
      if (share !== undefined) n.resellerShare = share;
      n.thread = addMsg(n, { by, text: 'রিটার্ন নোট লেখা হয়েছে', quick: false, sys: true }, t);
      n.status = 'open';
      n.resolvedAt = null;
      // অ্যাডমিন ব্যাজ জ্বলবে শুধু CEO কনফার্ম করলে (return-confirm); অ্যাডমিনের নিজের নোট হলে CEO-র ব্যাজ
      if (by === 'admin') n.unreadCeo = true;
      n.updatedAt = t;
      return n;
    });
    if (!r.committed) return E(res, 409, 'CONFLICT');
    const note = await store.get(path);
    const shareActive = await syncShare(store, orderId, note, await store.get(`orders/${orderId}`));
    res.json({ ok: true, shareActive });
  }));

  // CEO → মেইন অ্যাডমিন: রিটার্ন নোট কনফার্ম করে পাঠানো (CEO only)
  app.post(`${B}/return-confirm`, limiter, guard, only('ceo'), jsonOnly, wrap(async (req, res) => {
    const { orderId } = req.body || {};
    if (!isKey(orderId)) return E(res, 400, 'BAD_ID');
    const t = now();
    let err = null;
    const r = await store.transaction(`${NOTES_ROOT}/${orderId}`, (cur) => {
      if (!cur) { err = 'NOTE_NOT_FOUND'; return undefined; }
      if (!cur.ret) { err = 'NO_RETURN_NOTE'; return undefined; }
      if (cur.ret.confirmed) { err = 'ALREADY_CONFIRMED'; return undefined; }
      const n = { ...cur, ret: { ...cur.ret, confirmed: true, confirmedAt: t } };
      n.unreadAdmin = true;
      n.thread = addMsg(n, { by: 'ceo', text: 'রিটার্ন কনফার্ম করে মেইন অ্যাডমিনকে পাঠানো হয়েছে', quick: false, sys: true }, t);
      n.updatedAt = t;
      return n;
    });
    if (err) return E(res, err === 'NOTE_NOT_FOUND' ? 404 : 409, err);
    if (!r.committed) return E(res, 409, 'CONFLICT');
    res.json({ ok: true });
  }));

  // রিসেলারকে শেয়ার টগল। kind: 'return' (রিটার্ন নোট; অর্ডার 'রিটার্ন' হতে হবে)
  // | 'missing' (প্রোডাক্ট মিসিং; ক্যাটাগরি 'product_missing' ও CEO কনফার্মেশন লাগবে)
  app.post(`${B}/share`, limiter, guard, only('owner', 'ceo'), jsonOnly, wrap(async (req, res) => {
    const { orderId, share, kind = 'return' } = req.body || {};
    if (!isKey(orderId)) return E(res, 400, 'BAD_ID');
    if (typeof share !== 'boolean') return E(res, 400, 'BAD_SHARE');
    if (kind !== 'return' && kind !== 'missing') return E(res, 400, 'BAD_KIND');
    const path = `${NOTES_ROOT}/${orderId}`;
    const note = await store.get(path);
    if (!note) return E(res, 404, 'NOTE_NOT_FOUND');
    const o = await store.get(`orders/${orderId}`);
    const by = req.notesRole === 'ceo' ? 'ceo' : 'admin';
    const t = now();
    const flag = kind === 'return' ? 'resellerShare' : 'resellerMissingShare';
    if (share) {
      if (kind === 'return' && (!note.ret || !o || o.status !== RETURN_STATUS)) return E(res, 409, 'NOT_RETURNED');
      if (kind === 'missing' && (note.category !== 'product_missing' || !note.confirmation || !o)) return E(res, 409, 'NOT_MISSING_PRODUCT');
    }
    const next = { ...note, [flag]: share };
    const shareActive = kind === 'return' ? await syncShare(store, orderId, next, o) : await syncMissingShare(store, orderId, next, o);
    const r = await store.transaction(path, (cur) => {
      if (!cur) return undefined;
      const n = { ...cur, [flag]: share, updatedAt: t };
      n.thread = addMsg(n, { by, text: (kind === 'return' ? 'রিটার্ন নোট' : 'প্রোডাক্ট মিসিং নোট') + (share ? ' রিসেলারকে শেয়ার চালু' : ' রিসেলারের ভিউ থেকে সরানো'), quick: false, sys: true }, t);
      return n;
    });
    if (!r.committed) return E(res, 409, 'CONFLICT');
    res.json({ ok: true, shareActive });
  }));

  // ক্যাটাগরি/কারণ বদলানো (owner বা CEO)
  app.post(`${B}/meta`, limiter, guard, only('owner', 'ceo'), jsonOnly, wrap(async (req, res) => {
    const { orderId, category } = req.body || {};
    if (!isKey(orderId)) return E(res, 400, 'BAD_ID');
    if (category !== null && category !== undefined && !hasCat(category)) return E(res, 400, 'BAD_CATEGORY');
    const by = req.notesRole === 'ceo' ? 'ceo' : 'admin';
    const t = now();
    let missing = false;
    const r = await store.transaction(`${NOTES_ROOT}/${orderId}`, (cur) => {
      missing = !cur;
      if (!cur) return undefined;
      const n = { ...cur, category: hasCat(category) ? category : null, updatedAt: t };
      n.thread = addMsg(n, { by, text: 'ক্যাটাগরি: ' + (hasCat(category) ? CATEGORIES[category] : 'নেই'), quick: false, sys: true }, t);
      if (by === 'ceo') n.unreadAdmin = true; else n.unreadCeo = true;
      return n;
    });
    if (missing) return E(res, 404, 'NOTE_NOT_FOUND');
    if (!r.committed) return E(res, 409, 'CONFLICT');
    res.json({ ok: true });
  }));

  // CEO কনফার্মেশন: বর্ণনা + ক্যাটাগরি + আউটকাম; মেইন অ্যাডমিনের সেকশনে স্পষ্টভাবে দেখাবে
  app.post(`${B}/confirm`, limiter, guard, only('ceo'), jsonOnly, wrap(async (req, res) => {
    const { orderId, text, category, outcome, decision } = req.body || {};
    if (!isKey(orderId)) return E(res, 400, 'BAD_ID');
    const body = txt(text);
    if (body.length < 3 || body.length > MAX_TEXT) return E(res, 400, 'TEXT_LEN');
    if (!hasCat(category)) return E(res, 400, 'BAD_CATEGORY');
    if (!OUTCOMES.includes(outcome)) return E(res, 400, 'BAD_OUTCOME');
    const dec = decision == null || decision === '' ? null : decision;
    if (dec !== null && !Object.prototype.hasOwnProperty.call(DECISIONS, dec)) return E(res, 400, 'BAD_DECISION');
    const t = now();
    const path = `${NOTES_ROOT}/${orderId}`;
    let missing = false;
    const r = await store.transaction(path, (cur) => {
      missing = !cur;
      if (!cur) return undefined;
      const n = { ...cur };
      n.category = category;
      n.outcome = outcome;
      n.confirmation = { text: body, category, outcome, decision: dec, by: 'ceo', at: t };
      n.decision = dec;
      n.status = outcome === 'Pending' ? 'open' : 'resolved';
      n.resolvedAt = n.status === 'resolved' ? t : null;
      n.unreadAdmin = true;
      n.thread = addMsg(n, { by: 'ceo', text: `[${CATEGORIES[category]}] ${outcome}${dec ? ' · ' + DECISIONS[dec] : ''}: ${body}`, quick: false, sys: false }, t);
      n.updatedAt = t;
      return n;
    });
    if (missing) return E(res, 404, 'NOTE_NOT_FOUND');
    if (!r.committed) return E(res, 409, 'CONFLICT');
    const note = await store.get(path);
    await syncMissingShare(store, orderId, note, await store.get(`orders/${orderId}`));
    res.json({ ok: true });
  }));

  // পুরনো resolved নোট মোছা (owner only, ডিফল্ট dryRun)
  app.post(`${B}/cleanup`, limiter, guard, only('owner'), jsonOnly, wrap(async (req, res) => {
    const { dryRun, confirm, days, from, to } = req.body || {};
    const apply = dryRun === false;
    if (apply && confirm !== CLEAN_CONFIRM) return E(res, 400, 'CONFIRM_REQUIRED');
    const rep = await cleanupResolved(store, {
      now: now(),
      days: clamp(days, 7, 14, retainDays),
      from: nv(from),
      to: nv(to),
      apply,
    });
    res.json({ ok: true, dryRun: !apply, ...rep });
  }));

  // সাপ্তাহিক অটো cleanup (ডিফল্ট 168 ঘণ্টা; 0 = বন্ধ)
  const hours = Number(env.ORDER_NOTES_CLEANUP_HOURS ?? 168);
  if (hours > 0) {
    const timer = setInterval(() => {
      cleanupResolved(store, { now: now(), days: retainDays, apply: true })
        .catch((e) => console.error('[order-notes] auto cleanup failed', String(e)));
    }, hours * 3600e3);
    timer.unref?.();
  }
}
