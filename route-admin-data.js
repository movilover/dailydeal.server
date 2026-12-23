// অ্যাডমিন ডেটা endpoint (শুধু পড়া; সব রুটে auth.requireAdmin)। index দিয়ে সীমিত ডেটা আনে, পুরো নোড ডাউনলোড করে না।
//   GET /api/admin/reseller-statement?phone=<মোবাইল>   → ওই রিসেলারের walletTx, withdrawals, deposits (নতুন আগে)
//   GET /api/admin/trx-check?trx=<TrxID>&self=<orderKey> → trxId-এর লক (usedTrx) ও orders/deposits-এ মিল
//   GET /api/admin/pending-counts                       → pending withdrawals/deposits সংখ্যা (index দিয়ে)
// সীমা: customerDeposits/customerWithdrawals গ্রাহক-uid অনুযায়ী সংরক্ষিত, তাই এই পথে সেগুলো গোটা সিস্টেমে গোনা যায় না।
// usedTrx লকই trxId-এর আসল গার্ড (rules-এ atomic, !data.exists())। এই রুট শুধু অ্যাডমিন যাচাই ও অডিটের জন্য।

import { wrap, makeLimiter } from './cj-safe.js';

const CAP = 2000;                       // একটি রিসেলারের সর্বোচ্চ সারি (নতুনগুলো রাখা হয়)
const TRX_OK = /^[A-Z0-9]{4,64}$/;      // ইনপুট নরমালাইজ হওয়ার পর
const CLAIM_OK = /^[A-Z0-9]{6,32}$/;    // database.rules.json-এর usedTrx $k নিয়মের সাথে মিল
const normPhone = (s) => {
  let d = String(s || '').replace(/\D/g, '');
  if (d.startsWith('880')) d = '0' + d.slice(3);
  return d.slice(0, 15);
};
const normTrx = (s) => String(s || '').trim().toUpperCase().slice(0, 64);
const newestFirst = (rows, field) => rows.sort((a, b) => (Number(b[field]) || 0) - (Number(a[field]) || 0));

export function mountAdminData(app, { auth, store }) {
  const limiter = makeLimiter(60e3, 60);

  app.get('/api/admin/reseller-statement', limiter, auth.requireAdmin, wrap(async (req, res) => {
    const p = normPhone(req.query.phone);
    if (p.length < 5) return res.status(400).json({ ok: false, code: 'SHORT_PHONE' });
    const [tx, wds, deps] = await Promise.all([
      store.queryAll('walletTx', 'resellerPhone', p),
      store.queryAll('withdrawals', 'resellerPhone', p),
      store.queryAll('deposits', 'resellerPhone', p),
    ]);
    const t = newestFirst(tx, 'timestamp'), w = newestFirst(wds, 'requestedAt'), d = newestFirst(deps, 'requestedAt');
    return res.json({
      ok: true, phone: p,
      walletTx: t.slice(0, CAP), withdrawals: w.slice(0, CAP), deposits: d.slice(0, CAP),
      truncated: t.length > CAP || w.length > CAP || d.length > CAP,
    });
  }));

  app.get('/api/admin/trx-check', limiter, auth.requireAdmin, wrap(async (req, res) => {
    const trx = normTrx(req.query.trx);
    if (!TRX_OK.test(trx)) return res.status(400).json({ ok: false, code: 'BAD_TRX' });
    const self = String(req.query.self || '');
    const [orders, deps, claim] = await Promise.all([
      store.queryEqual('orders', 'trxId', trx),
      store.queryEqual('deposits', 'trxId', trx),
      CLAIM_OK.test(trx) ? store.get('usedTrx/' + trx) : null,
    ]);
    const matches = [
      ...orders.filter((o) => o.key !== self).map((o) => ({ kind: 'order', key: o.key, status: o.status || '' })),
      ...deps.filter((d) => d.key !== self).map((d) => ({ kind: 'deposit', key: d.key, status: d.status || '' })),
    ];
    const lock = claim && typeof claim === 'object'
      ? { kind: String(claim.kind || ''), refKey: String(claim.refKey || ''), at: Number(claim.at) || 0 }
      : null;                           // uid ইচ্ছাকৃতভাবে ফেরত দেওয়া হয় না
    return res.json({
      ok: true, trx,
      claimed: !!lock, lock,
      duplicate: matches.length > 0,
      matches,
      scope: ['orders', 'deposits', 'usedTrx'],
    });
  }));

  app.get('/api/admin/pending-counts', limiter, auth.requireAdmin, wrap(async (req, res) => {
    const [w, d] = await Promise.all([
      store.queryAll('withdrawals', 'status', 'pending'),
      store.queryAll('deposits', 'status', 'pending'),
    ]);
    return res.json({ ok: true, withdrawals: w.length, deposits: d.length });
  }));
}
