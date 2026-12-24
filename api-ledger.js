// API রিসেলিং ওয়ালেট ও রিকনসিলিয়েশন — শুধু সার্ভার (Admin SDK)।
// ক্লায়েন্ট এই নোড পড়তে/লিখতে পারে না: database.rules.json-এ এই নোডের নিয়ম নেই, তাই ডিফল্ট বন্ধ।
//
// উৎস (শুধু পড়া): <root>/orders/<orderKey>  → state, bdOrderId, orderNumber, placedAt, status (সাপ্লায়ার পাবলিক স্ট্যাটাস),
//                    breakdown { cost, platform, sell, ourMargin, resellerProfit }   (breakdown ছাড়া অর্ডার স্কিপ হয়)
// নিজস্ব নোড:
//   apiLedger/entries/<orderKey>__<state>   প্রতি অর্ডার × অবস্থা একবারই লেখা হয় (create-only transaction) → ডাবল ক্রেডিট/ডেবিট নেই
//   apiLedger/withdrawals/<reqId>           অ্যাডমিন উত্তোলন; reqId দিয়ে একবারই (retry নিরাপদ)
//   apiLedger/deductions/<reqId>            রিটার্ন-পরবর্তী ডিডাকশন প্রয়োগ; reqId দিয়ে একবারই
//   apiLedger/outflow                       উত্তোলন + ডিডাকশনের মোট — অতিরিক্ত উত্তোলন ঠেকানোর সিরিয়ালাইজড গার্ড
//   apiLedger/meta/startedAt                স্বয়ংক্রিয় সিঙ্ক শুধু এই সময়ের পরে বুক হওয়া অর্ডারে; পুরনোগুলো backfill (dry-run → apply)
//
// হিসাব:
//   markup (মার্কআপ প্রফিট) = ourMargin + resellerProfit   (= sell − cost)
//   pending            = মার্কআপ, যেসব অর্ডার এখনো ডেলিভার্ড/রিটার্ন/বাতিল নয়
//   delivered          = ডেলিভার্ড হলে pending থেকে সরে যায়; ourMargin → available; resellerProfit → শুধু তথ্য
//                        (রিসেলারের অংশ আগের ডেলিভারি ফ্লো দিয়ে রিসেলার ওয়ালেটে জমা হয়; এখানে আবার যোগ হয় না)
//   returned/cancelled = ডেলিভারির আগে রিটার্ন/বাতিল: pending থেকে মুক্ত, কোনো প্রফিট নয়
//   return_after_delivery = আগে ডেলিভার্ড ছিল, পরে রিটার্ন/বাতিল: অডিটে আলাদা; প্রস্তাবিত ডিডাকশন = ourMargin;
//                        অ্যাডমিন প্রয়োগ করলে available কমে ও return liability কমে
//   available          = Σ(ডেলিভার্ড ourMargin) − প্রয়োগ করা ডিডাকশন − উত্তোলন
//   totalBalance       = pending + available   (একই টাকা দুই জায়গায় গোনা হয় না)
//
// রুট (সব admin): GET summary | GET orders | GET audit | POST sync | POST backfill (confirm:"BACKFILL") | POST withdraw | POST deduct

import { wrap, makeLimiter, jsonOnly } from './cj-safe.js';
import { log } from './log.js';

export const LEDGER_ROOT_DEFAULT = 'serverState/dbz';
const ORDER_OK = /^[A-Za-z0-9_\-]{1,120}$/;      // sk() যা ছাড়ে তার সাথে মেলে; Firebase-কী-নিয়ম মানে
const REQ_OK = /^[A-Za-z0-9_\-]{8,64}$/;
const ST_DELIVERED = 'ডেলিভার্ড', ST_RETURNED = 'রিটার্ন', ST_CANCELLED = 'বাতিল';
const EPS = 0.005;

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (n) => { const x = Number(n); return Number.isFinite(x) ? x : null; };
const entryPath = (okey, state) => `apiLedger/entries/${okey}__${state}`;
const txt = (s, n) => String(s == null ? '' : s).trim().slice(0, n);

/* ───────── পড়ার মডেল: entries → অর্ডার-ভিত্তিক সারি + সামারি ───────── */
export async function readLedger(store) {
  const [entries, wds, deds, outflowRaw, startedAt] = await Promise.all([
    store.get('apiLedger/entries'), store.get('apiLedger/withdrawals'), store.get('apiLedger/deductions'),
    store.get('apiLedger/outflow'), store.get('apiLedger/meta/startedAt'),
  ]);

  const byOrder = new Map();
  for (const [k, e] of Object.entries(entries || {})) {
    if (!e || typeof e !== 'object') continue;
    const i = k.lastIndexOf('__'); if (i < 1) continue;
    const okey = String(e.orderKey || k.slice(0, i));
    const st = String(e.state || k.slice(i + 2));
    if (!byOrder.has(okey)) byOrder.set(okey, { orderKey: okey, st: {} });
    byOrder.get(okey).st[st] = e;
  }

  // ডিডাকশন ও উত্তোলন (status 'creating' মানে এখনো চূড়ান্ত নয় — গোনা হয় না)
  const applied = {}; let dedTotal = 0;
  for (const d of Object.values(deds || {})) {
    if (!d || d.status !== 'paid') continue;
    const a = r2(d.amount); dedTotal += a; applied[d.orderKey] = r2((applied[d.orderKey] || 0) + a);
  }
  const wdList = []; let wdTotal = 0;
  for (const w of Object.values(wds || {})) {
    if (!w || w.status !== 'paid') continue;
    wdTotal += r2(w.amount); wdList.push(w);
  }
  dedTotal = r2(dedTotal); wdTotal = r2(wdTotal);

  const rows = [];
  let pending = 0, released = 0, grossVolume = 0, grossMargin = 0, resellerShare = 0, returnLiability = 0;
  const counts = { pending: 0, delivered: 0, settled: 0, returned: 0, cancelled: 0, return_after_delivery: 0 };

  for (const o of byOrder.values()) {
    const P = o.st.placed || null, D = o.st.delivered || null, R = o.st.returned || null;
    const C = o.st.cancelled || null, X = o.st.return_after_delivery || null;
    let status;
    if (X) status = 'return_after_delivery';
    else if (D) status = 'delivered';
    else if (R) status = 'returned';
    else if (C) status = 'cancelled';
    else if (P) status = 'pending';
    else continue;

    const markup = r2(num(P && P.markup) ?? num(D && D.markup) ?? num(X && X.markup) ?? 0);
    const delivered = status === 'delivered' || status === 'return_after_delivery';
    const src = D || X || {};
    const ourMargin = delivered ? r2(num(src.ourMargin) ?? 0) : 0;
    const resellerProfit = delivered ? r2(num(src.resellerProfit) ?? 0) : 0;
    const appliedHere = r2(applied[o.orderKey] || 0);
    const effMargin = delivered ? r2(Math.max(0, ourMargin - appliedHere)) : 0;
    const placedAt = num(P && P.placedAt) ?? num(D && D.at) ?? 0;

    if (status === 'pending') { pending += markup; counts.pending++; }
    if (status === 'returned') { released += markup; counts.returned++; }
    if (status === 'cancelled') { released += markup; counts.cancelled++; }
    if (delivered) { grossMargin += ourMargin; resellerShare += resellerProfit; counts.delivered++; }
    if (X) {
      counts.return_after_delivery++;
      const proposed = r2(num(X.proposedDeduct) ?? ourMargin);
      returnLiability += Math.max(0, proposed - appliedHere);
    }
    if (P) grossVolume += r2(num(P.sell) ?? 0);

    rows.push({
      orderKey: o.orderKey, status, placedAt,
      orderNumber: txt(P && P.orderNumber, 40), bdOrderId: (P && P.bdOrderId) || null,
      sell: r2(num(P && P.sell) ?? 0), cost: r2(num(P && P.cost) ?? 0), platform: r2(num(P && P.platform) ?? 0),
      markup, ourMargin, resellerShare: resellerProfit, applied: appliedHere, effMargin,
      proposedDeduct: X ? r2(num(X.proposedDeduct) ?? ourMargin) : null,
      deliveredAt: num(D && D.at) ?? null, settled: 0, remaining: effMargin,
    });
  }

  // উত্তোলন FIFO: পুরনো ডেলিভার্ড অর্ডারের মার্জিন আগে "settled" ধরা হয় (শুধু প্রদর্শনের জন্য)
  const deliveredRows = rows.filter((r) => r.status === 'delivered' || r.status === 'return_after_delivery')
    .sort((a, b) => a.placedAt - b.placedAt);
  let remain = wdTotal;
  for (const r of deliveredRows) {
    const take = r2(Math.min(r.effMargin, Math.max(0, remain)));
    r.settled = take; r.remaining = r2(r.effMargin - take); remain = r2(remain - take);
    if (r.status === 'delivered' && r.effMargin > 0 && take >= r.effMargin - EPS) { r.status = 'settled'; counts.settled++; counts.delivered--; }
  }

  const available = r2(grossMargin - dedTotal - wdTotal);
  const counter = num(outflowRaw);
  const computedOut = r2(dedTotal + wdTotal);
  const check = { counter: counter == null ? 0 : r2(counter), computed: computedOut, ok: Math.abs((counter == null ? 0 : counter) - computedOut) <= EPS };

  const summary = {
    asOf: Date.now(), startedAt: num(startedAt),
    pendingProfit: r2(pending), availableProfit: available, totalBalance: r2(pending + available),
    grossVolume: r2(grossVolume), resellerShareDelivered: r2(resellerShare),
    returnLiability: r2(returnLiability), releasedFromPending: r2(released),
    grossDeliveredMargin: r2(grossMargin), withdrawn: wdTotal, deductionsApplied: dedTotal,
    counts, check,
  };
  return { summary, rows, wdList, deds: Object.values(deds || {}).filter((d) => d && d.status === 'paid'), entries: entries || {} };
}

/* ───────── অর্ডার থেকে কোন অবস্থার এন্ট্রি লাগবে ───────── */
async function wantedEntries(store, okey, rec) {
  const b = rec.breakdown || {};
  const ourMargin = r2(num(b.ourMargin) ?? 0), resellerProfit = r2(num(b.resellerProfit) ?? 0);
  const markup = r2(ourMargin + resellerProfit);
  const base = {
    orderKey: okey, orderNumber: txt(rec.orderNumber, 40), bdOrderId: rec.bdOrderId || null,
    placedAt: num(rec.placedAt) ?? 0, sell: r2(num(b.sell) ?? 0), cost: r2(num(b.cost) ?? 0), platform: r2(num(b.platform) ?? 0),
    ourMargin, resellerProfit, markup,
  };
  const out = [{ state: 'placed', payload: base }];
  const st = String(rec.status || '');
  if (st === ST_DELIVERED) {
    out.push({ state: 'delivered', payload: { orderKey: okey, ourMargin, resellerProfit, markup } });
  } else if (st === ST_RETURNED || st === ST_CANCELLED) {
    const del = await store.get(entryPath(okey, 'delivered'));
    if (del) out.push({ state: 'return_after_delivery', payload: { orderKey: okey, fromStatus: st, ourMargin, resellerProfit, markup, proposedDeduct: ourMargin } });
    else out.push({ state: st === ST_RETURNED ? 'returned' : 'cancelled', payload: { orderKey: okey, released: markup, markup } });
  }
  return out;
}

/* ───────── সিঙ্ক: idempotent; dryRun হলে কিছু লেখে না ───────── */
async function syncRows(store, now, rows, { dryRun, source, onlyAfter = 0, root }) {
  const rep = { scanned: rows.length, created: 0, existing: 0, wouldCreate: 0, skipped: { badKey: 0, beforeStart: 0, noSnapshot: 0, notSubmitted: 0 }, plan: [] };
  for (const r of rows) {
    const okey = String(r.key || '');
    if (!ORDER_OK.test(okey)) { rep.skipped.badKey++; continue; }
    if (onlyAfter && (num(r.placedAt) ?? 0) < onlyAfter) { rep.skipped.beforeStart++; continue; }
    const b = r.breakdown;
    if (!b || num(b.ourMargin) == null || num(b.resellerProfit) == null) { rep.skipped.noSnapshot++; continue; }
    if (!r.bdOrderId) { rep.skipped.notSubmitted++; continue; }
    const wanted = await wantedEntries(store, okey, r);
    for (const w of wanted) {
      const path = entryPath(okey, w.state);
      if (dryRun) {
        const cur = await store.get(path);
        if (cur) rep.existing++; else rep.wouldCreate++;
        if (rep.plan.length < 300) rep.plan.push({ orderKey: okey, state: w.state, action: cur ? 'exists' : 'create' });
        continue;
      }
      const t = await store.transaction(path, (cur) => (cur ? undefined : { ...w.payload, at: now(), source }));
      if (t.committed) rep.created++; else rep.existing++;
    }
  }
  rep.dryRun = !!dryRun; rep.source = source; rep.root = root;
  return rep;
}

/* ───────── রুট ───────── */
export function mountApiLedger(app, { auth, store, now = () => Date.now(), root = LEDGER_ROOT_DEFAULT, env = process.env }) {
  const limiter = makeLimiter(60e3, 60);
  const fail = (res, status, code) => res.status(status).json({ ok: false, code });
  const by = (req) => txt(req.user && req.user.email, 120);
  const WINDOW_DAYS = Number(env.LEDGER_WINDOW_DAYS) || 14;
  const SYNC_MIN = env.LEDGER_SYNC_MIN === undefined || env.LEDGER_SYNC_MIN === '' ? 30 : Math.max(0, Number(env.LEDGER_SYNC_MIN) || 0);

  app.get('/api/admin/api-ledger/summary', limiter, auth.requireAdmin, wrap(async (_req, res) => {
    const v = await readLedger(store);
    res.json({ ok: true, summary: v.summary });
  }));

  app.get('/api/admin/api-ledger/orders', limiter, auth.requireAdmin, wrap(async (req, res) => {
    const v = await readLedger(store);
    const status = txt(req.query.status, 40);
    const q = txt(req.query.q, 80).toLowerCase();
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    let rows = v.rows.slice().sort((a, b) => b.placedAt - a.placedAt);
    if (status) rows = rows.filter((r) => r.status === status);
    if (q) rows = rows.filter((r) => [r.orderKey, r.orderNumber, String(r.bdOrderId || '')].join(' ').toLowerCase().includes(q));
    res.json({ ok: true, total: rows.length, rows: rows.slice(0, limit) });
  }));

  app.get('/api/admin/api-ledger/audit', limiter, auth.requireAdmin, wrap(async (req, res) => {
    const v = await readLedger(store);
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    const log2 = [];
    for (const [k, e] of Object.entries(v.entries)) {
      if (!e || typeof e !== 'object') continue;
      const st = String(e.state || k.slice(k.lastIndexOf('__') + 2));
      const amount = st === 'placed' ? e.markup : st === 'delivered' ? e.ourMargin : st === 'return_after_delivery' ? e.proposedDeduct : e.released;
      log2.push({ kind: 'order', state: st, at: num(e.at) || 0, orderKey: e.orderKey, amount: r2(amount), note: '', by: e.source || '' });
    }
    for (const w of v.wdList) log2.push({ kind: 'withdraw', state: 'withdraw', at: num(w.at) || 0, orderKey: '', amount: r2(w.amount), note: txt(w.note, 200), by: txt(w.by, 120) });
    for (const d of v.deds) log2.push({ kind: 'deduct', state: 'deduct', at: num(d.at) || 0, orderKey: d.orderKey, amount: r2(d.amount), note: txt(d.note, 200), by: txt(d.by, 120) });
    log2.sort((a, b) => b.at - a.at);
    res.json({ ok: true, rows: log2.slice(0, limit) });
  }));

  // স্বয়ং সিঙ্ক: শুধু startedAt-এর পর ও সাম্প্রতিক উইন্ডোর অর্ডার (পড়ার খরচ সীমিত রাখতে)
  app.post('/api/admin/api-ledger/sync', limiter, auth.requireAdmin, jsonOnly, wrap(async (req, res) => {
    const dryRun = req.body && req.body.dryRun === true;
    const started = await ensureStarted();
    const from = Math.max(started, now() - WINDOW_DAYS * 864e5);
    const rows = await store.queryRange(`${root}/orders`, 'placedAt', from, 5000);
    const rep = await syncRows(store, now, rows, { dryRun, source: 'sync:' + by(req), root });
    res.json({ ok: true, report: rep });
  }));

  // পুরনো অর্ডার: সব 'placed' অর্ডার, dry-run ডিফল্ট; আসল লেখা শুধু confirm:"BACKFILL" দিলে
  app.post('/api/admin/api-ledger/backfill', limiter, auth.requireAdmin, jsonOnly, wrap(async (req, res) => {
    const b = req.body || {};
    const dryRun = b.dryRun !== false;
    if (!dryRun && b.confirm !== 'BACKFILL') return fail(res, 400, 'CONFIRM_REQUIRED');
    const rows = await store.queryAll(`${root}/orders`, 'state', 'placed');
    const rep = await syncRows(store, now, rows, { dryRun, source: 'backfill:' + by(req), root });
    log('info', 'api-ledger-backfill', { dryRun, created: rep.created, scanned: rep.scanned, by: by(req).slice(0, 60) });
    res.json({ ok: true, report: rep });
  }));

  app.post('/api/admin/api-ledger/withdraw', limiter, auth.requireAdmin, jsonOnly, wrap(async (req, res) => {
    const b = req.body || {};
    const reqId = String(b.reqId || '');
    if (!REQ_OK.test(reqId)) return fail(res, 400, 'BAD_REQ_ID');
    const amt = r2(Number(b.amount));
    if (!(amt > 0) || amt > 1e9) return fail(res, 400, 'BAD_AMOUNT');
    const note = txt(b.note, 200);
    if (note.length < 3) return fail(res, 400, 'NOTE_REQUIRED');
    const path = `apiLedger/withdrawals/${reqId}`;
    const claim = await store.transaction(path, (cur) => (cur ? undefined : { status: 'creating', amount: amt, note, at: now(), by: by(req), reqId }));
    if (!claim.committed) return res.json({ ok: true, duplicate: true, status: (claim.value && claim.value.status) || 'unknown' });
    const v = await readLedger(store);
    const cap = v.summary.grossDeliveredMargin;
    const g = await store.transaction('apiLedger/outflow', (cur) => {
      const c = r2(Number(cur) || 0);
      if (c + amt > cap + EPS) return undefined;
      return r2(c + amt);
    });
    if (!g.committed) { await store.remove(path); return fail(res, 409, 'INSUFFICIENT_AVAILABLE'); }
    await store.update(path, { status: 'paid' });
    res.json({ ok: true, reqId, withdrawn: amt, availableProfit: r2(cap - (Number(g.value) || 0)) });
  }));

  app.post('/api/admin/api-ledger/deduct', limiter, auth.requireAdmin, jsonOnly, wrap(async (req, res) => {
    const b = req.body || {};
    const reqId = String(b.reqId || ''), okey = String(b.orderKey || '');
    if (!REQ_OK.test(reqId)) return fail(res, 400, 'BAD_REQ_ID');
    if (!ORDER_OK.test(okey)) return fail(res, 400, 'BAD_ORDER_KEY');
    // আগে থেকে থাকলে (retry) কোনো নতুন হিসাব ছাড়াই duplicate ফেরত
    const prior = await store.get(`apiLedger/deductions/${reqId}`);
    if (prior) return res.json({ ok: true, duplicate: true, status: prior.status || 'unknown' });
    const amt = r2(Number(b.amount));
    if (!(amt > 0)) return fail(res, 400, 'BAD_AMOUNT');
    const note = txt(b.note, 200);
    if (note.length < 3) return fail(res, 400, 'NOTE_REQUIRED');
    const v = await readLedger(store);
    const row = v.rows.find((r) => r.orderKey === okey);
    if (!row || row.status !== 'return_after_delivery') return fail(res, 409, 'NOT_RETURN_AFTER_DELIVERY');
    const left = r2(Math.max(0, (row.proposedDeduct || 0) - row.applied));
    if (amt > left + EPS) return fail(res, 409, 'EXCEEDS_PROPOSED');
    const path = `apiLedger/deductions/${reqId}`;
    const claim = await store.transaction(path, (cur) => (cur ? undefined : { status: 'creating', orderKey: okey, amount: amt, note, at: now(), by: by(req), reqId }));
    if (!claim.committed) return res.json({ ok: true, duplicate: true, status: (claim.value && claim.value.status) || 'unknown' });
    const cap = v.summary.grossDeliveredMargin;
    const g = await store.transaction('apiLedger/outflow', (cur) => {
      const c = r2(Number(cur) || 0);
      if (c + amt > cap + EPS) return undefined;
      return r2(c + amt);
    });
    if (!g.committed) { await store.remove(path); return fail(res, 409, 'INSUFFICIENT_AVAILABLE'); }
    await store.update(path, { status: 'paid' });
    res.json({ ok: true, reqId, deducted: amt, remainingProposal: r2(left - amt) });
  }));

  async function ensureStarted() {
    const cur = num(await store.get('apiLedger/meta/startedAt'));
    if (cur) return cur;
    const t = await store.transaction('apiLedger/meta/startedAt', (c) => (c ? undefined : now()));
    return num(t.value) || now();
  }

  // মাউন্টের সময়ই startedAt বসে যায় (প্রথম টিকের আগে বুক হওয়া অর্ডারও স্বয়ংক্রিয় সিঙ্কে ধরা পড়ে)
  ensureStarted().catch((e) => log('error', 'api-ledger-start', { err: String(e && e.message).slice(0, 160) }));

  // স্বয়ং সিঙ্ক (ডিফল্ট প্রতি ৩০ মিনিট; LEDGER_SYNC_MIN=0 দিলে বন্ধ)
  if (SYNC_MIN > 0) {
    const tick = async () => {
      const started = await ensureStarted();
      const from = Math.max(started, now() - WINDOW_DAYS * 864e5);
      const rows = await store.queryRange(`${root}/orders`, 'placedAt', from, 5000);
      const rep = await syncRows(store, now, rows, { dryRun: false, source: 'auto', root });
      if (rep.created) log('info', 'api-ledger-auto', { created: rep.created, scanned: rep.scanned });
    };
    const t = setInterval(() => { tick().catch((e) => log('error', 'api-ledger-auto', { err: String(e && e.message).slice(0, 160) })); }, SYNC_MIN * 60e3);
    if (t.unref) t.unref();
  }
}
