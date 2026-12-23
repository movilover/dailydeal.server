// পেআউট অ্যাকাউন্ট — অ্যাডমিন অ্যাকশন (আনলক / নতুন নম্বর সেট) ও অডিট লগ। সব রুটে auth.requireAdmin।
//   ক্লায়েন্ট নিজে প্রথমবার/আনলকড অবস্থায় লেখে (rules); লকড হলে ক্লায়েন্ট বদলাতে পারে না।
//   GET  /api/admin/payouts?side=customer|reseller&id=  → অ্যাকাউন্টগুলো (নম্বর মাস্ক করা)
//   POST /api/admin/payouts/unlock  { side, id, method, reason, ref }
//   POST /api/admin/payouts/set     { side, id, method, number, holder, branch, reason, ref }
//   GET  /api/admin/payouts/audit?limit=  → সর্বশেষ অডিট (নম্বর মাস্ক করা)
// প্রতিটি বদল payoutAudit/<key> এ লেখা হয় — এক মাল্টি-পাথ আপডেটে অ্যাকাউন্টের সাথে একসাথে।

import { wrap, makeLimiter, jsonOnly } from './cj-safe.js';
import { log } from './log.js';
import { METHOD_SET, validateAccount, maskNumber, normalizeStored, payoutPath } from './payout-core.js';

const UID_OK = /^[A-Za-z0-9_\-:.]{1,128}$/;
const PHONE_OK = /^01[3-9][0-9]{8}$/;
const REF_OK = /^[A-Za-z0-9 _\-#.\/]{0,64}$/;
const cleanReason = (v) => String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 200);

function idFor(side, raw) {
  const id = String(raw || '').trim();
  if (side === 'reseller') return PHONE_OK.test(id) ? id : null;
  if (side === 'customer') return UID_OK.test(id) ? id : null;
  return null;
}

export function mountPayout(app, { auth, store, newKey, now = () => Date.now() }) {
  const limiter = makeLimiter(60e3, 60);
  const fail = (res, status, code) => res.status(status).json({ ok: false, code });

  app.get('/api/admin/payouts', limiter, auth.requireAdmin, wrap(async (req, res) => {
    const side = String(req.query.side || '');
    const id = idFor(side, req.query.id);
    if (!id) return fail(res, 400, 'BAD_TARGET');
    const root = side === 'customer' ? 'customerPayouts/' : 'resellerPayouts/';
    const node = (await store.get(root + id)) || {};
    const accounts = [];
    for (const m of METHOD_SET) {
      const a = normalizeStored(node[m], m);
      if (a) accounts.push({ method: m, masked: maskNumber(a.number), holder: a.holder, branch: a.branch, locked: a.locked, updatedAt: a.updatedAt });
    }
    return res.json({ ok: true, side, id, accounts });
  }));

  // অ্যাডমিন আনলক: এরপর ক্লায়েন্ট একবার নতুন নম্বর লিখে আবার লক করতে পারবে
  app.post('/api/admin/payouts/unlock', limiter, auth.requireAdmin, jsonOnly, wrap(async (req, res) => {
    const b = req.body || {};
    const side = String(b.side || '');
    const id = idFor(side, b.id);
    if (!id) return fail(res, 400, 'BAD_TARGET');
    const method = String(b.method || '');
    if (!METHOD_SET.has(method)) return fail(res, 400, 'BAD_METHOD');
    const reason = cleanReason(b.reason);
    if (reason.length < 3) return fail(res, 400, 'REASON_REQUIRED');
    const ref = String(b.ref || '').trim();
    if (!REF_OK.test(ref)) return fail(res, 400, 'BAD_REF');

    const path = payoutPath(side, id, method);
    const cur = normalizeStored(await store.get(path), method);
    if (!cur) return fail(res, 404, 'NOT_FOUND');
    const at = now();
    const next = { ...cur, locked: false, updatedAt: at, by: req.user.email };
    const entryKey = newKey('payoutAudit');
    await store.update('', {
      [path]: { method, number: cur.number, holder: cur.holder, branch: cur.branch, locked: false, updatedAt: at, by: req.user.email },
      ['payoutAudit/' + entryKey]: { at, by: req.user.email, side, id, method, action: 'unlock', reason, ref, before: maskNumber(cur.number), beforeLocked: true, after: maskNumber(next.number), afterLocked: false },
    });
    log('info', 'payout-unlock', { side, method, by: req.user.email });
    return res.json({ ok: true, side, id, method, locked: false });
  }));

  // অ্যাডমিন নতুন নম্বর সেট (লকড বা আনলকড যেকোনো অবস্থায়) — সঙ্গে সঙ্গে লক হয়ে যায়
  app.post('/api/admin/payouts/set', limiter, auth.requireAdmin, jsonOnly, wrap(async (req, res) => {
    const b = req.body || {};
    const side = String(b.side || '');
    const id = idFor(side, b.id);
    if (!id) return fail(res, 400, 'BAD_TARGET');
    const acct = validateAccount({ method: b.method, number: b.number, holder: b.holder, branch: b.branch });
    if (acct.error) return fail(res, 400, acct.error);
    const reason = cleanReason(b.reason);
    if (reason.length < 3) return fail(res, 400, 'REASON_REQUIRED');
    const ref = String(b.ref || '').trim();
    if (!REF_OK.test(ref)) return fail(res, 400, 'BAD_REF');

    const path = payoutPath(side, id, acct.method);
    const before = normalizeStored(await store.get(path), acct.method);
    const at = now();
    const rec = { method: acct.method, number: acct.number, holder: acct.holder, branch: acct.branch, locked: true, updatedAt: at, by: req.user.email, ...(before ? {} : { createdAt: at }) };
    const entryKey = newKey('payoutAudit');
    await store.update('', {
      [path]: rec,
      ['payoutAudit/' + entryKey]: { at, by: req.user.email, side, id, method: acct.method, action: before ? 'replace' : 'create', reason, ref, before: before ? maskNumber(before.number) : null, beforeLocked: before ? before.locked : null, after: maskNumber(acct.number), afterLocked: true },
    });
    log('info', 'payout-set', { side, method: acct.method, by: req.user.email });
    return res.json({ ok: true, side, id, method: acct.method, locked: true, masked: maskNumber(acct.number) });
  }));

  app.get('/api/admin/payouts/audit', limiter, auth.requireAdmin, wrap(async (req, res) => {
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
    const all = (await store.get('payoutAudit')) || {};
    const rows = Object.entries(all).map(([k, v]) => ({ key: k, ...(v || {}) }))
      .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0)).slice(0, limit);
    return res.json({ ok: true, total: Object.keys(all).length, rows });
  }));
}
