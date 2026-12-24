// booking-guard.js — API অর্ডার বুকিংয়ে ডাবল-বুকিং গার্ড (সার্ভার দিক)
// ─────────────────────────────────────────────────────────────────
// • idempotencyKey: ক্লায়েন্ট প্রতি বুকিং-চেষ্টায় একটি কী পাঠায়। একই কী আবার এলে (নেটওয়ার্ক রিট্রাই,
//   ডাবল ক্লিক) নতুন করে সাপ্লায়ারে যায় না; আগের ফল ফেরত দেওয়া হয়।
// • bookingLock/<orderKey>: একই অর্ডারে একসাথে একটি মাত্র কী চলতে পারবে। লকের TTL আছে, তাই
//   সার্ভার ক্র্যাশের পর লক আটকে থাকে না।
// • দুই স্তরেই ট্রানজেকশন (create-only মতো), তাই দুটি একসাথে এলেও একটিই জেতে।
// • সাপ্লায়ারের নিজস্ব হিসাব (dbz-core submitOrder) অপরিবর্তিত; এই মডিউল তার আগে/পরে মোড়ে।

import { HttpError } from './cj-safe.js';

export const IDEM_ROOT = 'serverState/dbz/bookingIdem';
export const LOCK_ROOT = 'serverState/dbz/bookingLock';
export const LOCK_TTL_MS = 120000;
const IDEM_RE = /^[A-Za-z0-9_-]{8,80}$/;

// Firebase path-এ নিষিদ্ধ অক্ষর (. # $ [ ] /) সরিয়ে orderKey নিরাপদ করা
export const safeKey = (k) => String(k ?? '').replace(/[.#$[\]/]/g, '_');

// সাপ্লায়ার ফলের ছোট অংশ (idempotent replay-তে ফেরত দেওয়ার জন্য)
function slim(order) {
  if (!order || typeof order !== 'object') return null;
  return {
    state: order.state ?? null,
    bdOrderId: order.bdOrderId ?? null,
    orderNumber: order.orderNumber ?? null,
    externalId: order.externalId ?? null,
    status: order.status ?? null,
  };
}

/**
 * বুকিং চালাও একটি গার্ডের ভেতর।
 * @returns {{replayed: boolean, result: object|null}}
 * @throws HttpError 400 (কী ভুল/নেই), 409 (চলছে / লক / কী অন্য অর্ডারের)
 */
export async function guardedBooking(store, { orderKey, idempotencyKey, run, now = () => Date.now() }) {
  if (typeof idempotencyKey !== 'string' || !IDEM_RE.test(idempotencyKey)) {
    throw new HttpError(400, 'idempotencyKey দরকার (৮–৮০ অক্ষর, a-z A-Z 0-9 _ -)');
  }
  const okey = safeKey(orderKey);
  if (!okey || okey.length > 120) throw new HttpError(400, 'orderKey সঠিক নয়');

  const t = now();
  const idemPath = `${IDEM_ROOT}/${idempotencyKey}`;
  let verdict = null; // 'replay' | 'busy' | 'otherOrder' | null

  // ১) idempotency দাবি
  const c1 = await store.transaction(idemPath, (cur) => {
    verdict = null;
    if (cur && cur.orderKey && cur.orderKey !== okey) { verdict = 'otherOrder'; return undefined; }
    if (cur && cur.status === 'done') { verdict = 'replay'; return undefined; }
    if (cur && cur.status === 'pending' && t - (cur.at || 0) < LOCK_TTL_MS) { verdict = 'busy'; return undefined; }
    return { status: 'pending', orderKey: okey, at: t };
  });
  if (!c1.committed) {
    if (verdict === 'replay') {
      const cur = await store.get(idemPath);
      return { replayed: true, result: (cur && cur.result) || null };
    }
    if (verdict === 'busy') throw new HttpError(409, 'এই বুকিং ইতিমধ্যে চলছে — অপেক্ষা করুন');
    throw new HttpError(409, 'এই বুকিং-কী অন্য অর্ডারের জন্য ব্যবহৃত হয়েছে');
  }

  // ২) অর্ডার লক (একই অর্ডারে একটিই কী)
  const lockPath = `${LOCK_ROOT}/${okey}`;
  let lockBusy = false;
  const c2 = await store.transaction(lockPath, (cur) => {
    lockBusy = false;
    if (cur && cur.token && cur.token !== idempotencyKey && t - (cur.at || 0) < LOCK_TTL_MS) { lockBusy = true; return undefined; }
    return { token: idempotencyKey, at: t };
  });
  if (!c2.committed || lockBusy) {
    // আমাদের দাবি ছেড়ে দিই, যাতে পরে একই কী দিয়ে আবার চেষ্টা করা যায়
    await store.update(idemPath, { status: 'failed', error: 'ORDER_LOCKED', at: now() });
    throw new HttpError(409, 'এই অর্ডারের বুকিং অন্য একটি চেষ্টায় চলছে — কিছুক্ষণ পরে আবার দেখুন');
  }

  // ৩) আসল কাজ + ফলাফল / ব্যর্থতা লেখা + লক ছাড়া
  try {
    const order = await run();
    const result = slim(order);
    await store.set(idemPath, { status: 'done', orderKey: okey, at: t, result, doneAt: now() });
    return { replayed: false, result };
  } catch (e) {
    await store.update(idemPath, { status: 'failed', error: String(e && e.message || e).slice(0, 160), at: now() });
    throw e;
  } finally {
    // শুধু নিজের লক ছাড়ি (অন্যের লক হলে ছোঁব না)
    await store.transaction(lockPath, (cur) => (cur && cur.token === idempotencyKey ? { token: null, at: 0 } : undefined));
  }
}
