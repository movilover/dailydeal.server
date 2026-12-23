// গ্রাহকের ওয়ালেট উইথড্র — একমাত্র লেখক backend (Admin SDK)। ক্লায়েন্ট সরাসরি উইথড্র লিখতে পারে না (rules).
//   GET  /api/customer/withdraw/policy → { min, max, maxPending, methods }
//   POST /api/customer/withdraw        → Firebase ID-টোকেন (Bearer) + { reqId, amount, method }
//   পেআউট নম্বর ক্লায়েন্ট পাঠায় না — সার্ভার customerPayouts/<cuid>/<method> থেকে লকড নম্বর নেয়।
//   ক্লায়েন্ট number পাঠালে সেটি লকড নম্বরের সাথে না মিললে NUMBER_NOT_LOCKED।
//
// ক্রম (ক্রমিক, প্রতিটি ধাপ নিরাপদে পুনরাবৃত্তিযোগ্য):
//   1) reqId দাবি (transaction): একই reqId দুবার এলে দ্বিতীয়বার কিছু কাটা হয় না (idempotent)
//   2) ব্যালেন্স থেকে কাটা (transaction, ঋণাত্মক হতে দেয় না)
//   3) customerWalletTx + customerWithdrawals একসাথে (একটি multi-path update)
//   ফি/ব্যাংক সীমা: amount = ব্যালেন্স থেকে কাটা অঙ্ক; fee = চার্জ; netAmount = হাতে পৌঁছানোর অঙ্ক (amount − fee)।
//   ধাপ ৩ ব্যর্থ হলে: লেখাটি আসলে ঘটেছে কিনা আগে দেখা হয়; না ঘটে থাকলে ব্যালেন্স ফেরত ও দাবি মুছে দেওয়া হয়।
// অ্যাডমিন বাতিল/প্রত্যাখ্যান করলে ফেরত দেয় (admin.html → rejectCust, এখানে বদল নেই)।

import { wrap, makeLimiter, jsonOnly, N } from './cj-safe.js';
import { log } from './log.js';
import { METHODS, METHOD_SET, normalizeStored, payoutPath } from './payout-core.js';

const REQ_ID = /^[A-Za-z0-9_-]{8,64}$/;
const UID_OK = /^[A-Za-z0-9_\-:.]{1,128}$/;
const r2 = (n) => Math.round(n * 100) / 100;

// ফি ও ব্যাংক সীমা (সার্ভার-সাইড, ক্লায়েন্টের কথায় নির্ভর নয়):
//   মোবাইল মাধ্যম (bkash/nagad/rocket/upay): CUST_WD_FEE (ডিফল্ট ৳5; 0 দিলে ফি বন্ধ)
//   bank: ফি নেই, কিন্তু সর্বনিম্ন CUST_WD_BANK_MIN (ডিফল্ট ৳5000) না হলে BANK_MIN
// ব্যালেন্স থেকে পুরো অনুরোধের অঙ্ক কাটা হয়; ফি বাদ দিয়ে netAmount পরিশোধ করতে হয়।
const MOBILE = new Set(['bkash', 'nagad', 'rocket', 'upay']);
const envNum = (v, d) => (v === undefined || v === null || String(v).trim() === '' ? d : Math.max(0, Number(v) || 0));

export function policyFrom(env = process.env) {
  return {
    min: N(env.CUST_WD_MIN) || 100,
    max: N(env.CUST_WD_MAX) || 50000,
    maxPending: N(env.CUST_WD_MAX_PENDING) || 3,
    methods: METHODS,
    fee: { mobile: envNum(env.CUST_WD_FEE, 5), bank: 0 },
    bankMin: envNum(env.CUST_WD_BANK_MIN, 5000),
  };
}

const feeFor = (method, pol) => (MOBILE.has(method) ? pol.fee.mobile : pol.fee.bank);

export function mountCustomerWithdraw(app, { auth, store, newKey, now = () => Date.now(), env = process.env }) {
  const pol = policyFrom(env);
  const limiter = makeLimiter(60e3, 10);
  const fail = (res, status, code) => res.status(status).json({ ok: false, code });

  app.get('/api/customer/withdraw/policy', (_req, res) => res.json({ ok: true, ...pol }));

  app.post('/api/customer/withdraw', limiter, auth.requireUser, jsonOnly, wrap(async (req, res) => {
    const b = req.body || {};
    const reqId = String(b.reqId || '');
    if (!REQ_ID.test(reqId)) return fail(res, 400, 'BAD_REQ_ID');
    const amt = r2(Number(b.amount));
    if (!Number.isFinite(amt) || amt < pol.min || amt > pol.max) return fail(res, 400, 'AMOUNT_RANGE');
    const method = String(b.method || '');
    if (!METHOD_SET.has(method)) return fail(res, 400, 'BAD_METHOD');
    if (method === 'bank' && amt < pol.bankMin) return fail(res, 400, 'BANK_MIN');
    const fee = r2(feeFor(method, pol));
    const net = r2(amt - fee);
    if (!(net > 0)) return fail(res, 400, 'AMOUNT_RANGE');

    // Firebase Auth uid → গ্রাহকের uid (rules-এর মতোই uidMap দিয়ে)
    const cuid = await store.get('uidMap/' + req.user.uid);
    if (typeof cuid !== 'string' || !UID_OK.test(cuid)) return fail(res, 403, 'NO_CUSTOMER_LINK');

    // লকড পেআউট অ্যাকাউন্ট — না থাকলে বা আনলকড হলে উইথড্র নয়
    const acct = normalizeStored(await store.get(payoutPath('customer', cuid, method)), method);
    if (!acct) return fail(res, 400, 'NO_PAYOUT_ACCOUNT');
    if (!acct.locked) return fail(res, 400, 'ACCOUNT_UNLOCKED');
    const sent = String(b.number == null ? '' : b.number).replace(/\s+/g, '');
    if (sent && sent !== acct.number) return fail(res, 400, 'NUMBER_NOT_LOCKED');
    const number = acct.number;
    const holder = acct.holder, branch = acct.branch;

    const base = 'customerWithdrawals/' + cuid;
    const claimPath = base + '/' + reqId;

    // ১) reqId দাবি — আগে থেকে থাকলে কিছু না কেটে আগের অবস্থা ফেরত
    const claim = await store.transaction(claimPath, (cur) => (cur ? undefined : { status: 'creating', at: now() }));
    if (!claim.committed) return res.json({ ok: true, duplicate: true, status: (claim.value && claim.value.status) || 'pending' });

    // সর্বোচ্চ খোলা অনুরোধ সীমা (এই reqId বাদে)
    const all = (await store.get(base)) || {};
    const open = Object.entries(all).filter(([k, x]) => k !== reqId && x && (x.status === 'pending' || x.status === 'creating')).length;
    if (open >= pol.maxPending) { await store.remove(claimPath); return fail(res, 429, 'TOO_MANY_PENDING'); }

    let debited = false, written = false;
    try {
      // ২) ব্যালেন্স কাটা — পর্যাপ্ত না হলে abort (undefined)
      const bal = await store.transaction('customerWallets/' + cuid + '/balance', (cur) => {
        const c = Number(cur) || 0;
        if (c < amt) return undefined;
        return r2(c - amt);
      });
      if (!bal.committed) { await store.remove(claimPath); return fail(res, 400, 'INSUFFICIENT_BALANCE'); }
      debited = true;

      // ৩) লেনদেন + অনুরোধ একসাথে
      const txKey = newKey('customerWalletTx/' + cuid);
      const at = now();
      await store.update('', {
        ['customerWalletTx/' + cuid + '/' + txKey]: { amount: -amt, type: 'withdraw', status: 'pending', at, note: 'উইথড্র অনুরোধ — ' + method + (fee ? ' · ফি ৳' + fee + ' · হাতে ৳' + net : ''), reqId },
        [claimPath]: { amount: amt, fee, netAmount: net, method, number, ...(holder ? { holder } : {}), ...(branch ? { branch } : {}), status: 'pending', requestedAt: at, txKey, reqId },
      });
      written = true;
      return res.json({ ok: true, reqId, status: 'pending', balance: bal.value });
    } catch (e) {
      log('error', 'customer-withdraw', { err: String((e && e.message) || e).slice(0, 160) });
      if (!written) {
        // লেখাটি কি আসলে হয়ে গেছে? (নেটওয়ার্ক ত্রুটিতে update সফল হতে পারে)
        let landed = false;
        try { const cur = await store.get(claimPath); landed = !!(cur && cur.status === 'pending'); } catch (_) { landed = false; }
        if (landed) written = true;
        else {
          if (debited) {
            try { await store.transaction('customerWallets/' + cuid + '/balance', (c) => r2((Number(c) || 0) + amt)); }
            catch (e2) { log('error', 'customer-withdraw-refund-failed', { cuid: String(cuid).slice(0, 40), amt, err: String((e2 && e2.message) || e2).slice(0, 120) }); }
          }
          try { await store.remove(claimPath); } catch (_) { /* দাবিটি 'creating' থেকে যাবে — অ্যাডমিন এটিকে pending ধরবে না */ }
          return fail(res, 500, 'WITHDRAW_FAILED');
        }
      }
      return res.json({ ok: true, reqId, status: 'pending' });
    }
  }));
}
