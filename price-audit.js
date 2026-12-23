// অর্ডার-মূল্য অডিট (শুধু পড়া + লগ লেখা)। চেকআউট কখনো আটকায় না, orders নোডে কোনো পরিবর্তন করে না।
// v2: অর্ডারের ধরন অনুযায়ী যাচাই —
//   • কাস্টমার অর্ডার : item.price (ক্রেতার দাম) = পণ্যের retail price বা কোনো variant-এর price; subtotal = Σ price×qty
//   • রিসেলার অর্ডার  : item.resellerSellPrice (রিসেলারের বিক্রয়-দাম) >= item.resellerPrice (ক্রয়-দাম);
//                        ক্রয়-দাম = সার্ভারের products.resellerPrice; subtotal = Σ resellerSellPrice×qty
//   • সব অর্ডার       : total ≥ 0, total ≤ subtotal + shipping + codExtraCharge (কোনো পথ এর বেশি নিতে পারে না)
//
// পাথ (backend-only, serverState-এর আওতায়):
//   serverState/dbz/priceAudit/cursor  → { at: <সর্বশেষ অর্ডারের timestamp (ISO)>, keys: [সেই timestamp-এর অর্ডার-কী] }
//   serverState/dbz/priceAudit/stats   → { checked, ok, mismatch, notFound, errors, lastRunAt, lastError }
//   serverState/dbz/priceAudit/log/<orderKey> → { at, orderTime, kind, verdict, total, subtotal, issues[] }
//
// env:  PRICE_AUDIT=off       → অডিট বন্ধ
//       PRICE_AUDIT_FROM=<ms> → প্রথমবার কোন সময় থেকে শুরু (ডিফল্ট: চালুর সময় — শুধু নতুন অর্ডার)

export const AUDIT_ROOT = 'serverState/dbz/priceAudit';
const BATCH = 200;          // একবারে সর্বোচ্চ কয়টা অর্ডার
const LOG_CAP = 300;        // লগে সর্বোচ্চ এন্ট্রি (পুরনোগুলো ছাঁটা হয়)
const TOL = 0.5;            // টাকার ছোট গোলমাল (পয়সা) ধরা হবে না
const ISSUE_CAP = 10;       // এক অর্ডারে সর্বোচ্চ কয়টা সমস্যা লেখা হবে
const TIME = 'timestamp';   // অর্ডারের সময় ফিল্ড (ISO স্ট্রিং); orders/.indexOn-এ থাকতে হবে (database.rules.json)

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : NaN; };
const safeKey = (k) => String(k).replace(/[.#$\[\]\/]/g, '_').slice(0, 120);
const r2 = (n) => Math.round(n * 100) / 100;
const ID_OK = (s) => typeof s === 'string' && /^[\w\-]{1,120}$/.test(s);
const toIso = (v) => (typeof v === 'number' && Number.isFinite(v) ? new Date(v).toISOString() : null);

// রিসেলার অর্ডার: orderType='reseller', অথবা resellerPhone আছে, অথবা লিংক-অর্ডার
export const kindOf = (o) => (o.orderType === 'reseller' || o.resellerPhone || o.linkOrder ? 'reseller' : 'customer');

// পণ্যের retail দাম-তালিকা: price + প্রতিটি variant-এর price (resellerPrice এখানে নয়)
function retailPrices(p) {
  const set = new Set();
  const n0 = num(p.price); if (n0 > 0) set.add(r2(n0));
  const vs = Array.isArray(p.variants) ? p.variants : Object.values(p.variants || {});
  for (const v of vs) { const n = num(v && v.price); if (n > 0) set.add(r2(n)); }
  return [...set];
}

export function createPriceAudit({ store, now = () => Date.now(), env = process.env } = {}) {
  let running = false;
  const enabled = String(env.PRICE_AUDIT || 'on').toLowerCase() !== 'off';
  let productCache = new Map();

  // পণ্য খোঁজা: products, তারপর bdProducts (কী সরাসরি, অথবা 'dbz_' + সংখ্যাসূচক id)। প্রতি রানে ক্যাশ।
  async function loadProduct(cands) {
    for (const raw of cands) {
      const id = String(raw || '').trim();
      if (!ID_OK(id)) continue;
      if (productCache.has(id)) { const hit = productCache.get(id); if (hit) return hit; continue; }
      let p = await store.get('products/' + id);
      if (!p) p = await store.get('bdProducts/' + id);
      if (!p && /^\d+$/.test(id)) p = await store.get('bdProducts/dbz_' + id);
      productCache.set(id, p || null);
      if (p) return p;
    }
    return null;
  }

  // একটি অর্ডার যাচাই। verdict: 'ok' | 'mismatch' | 'notfound'
  async function auditOrder(o) {
    const kind = kindOf(o);
    const items = Array.isArray(o.items) ? o.items : Object.values(o.items || {});
    const issues = [];
    let sum = 0, notFound = 0;
    if (!items.length) issues.push({ reason: 'no_items' });

    for (let idx = 0; idx < items.length; idx++) {
      const it = items[idx] || {};
      const qty = num(it.qty) > 0 ? num(it.qty) : 1;
      const name = String(it.name || '').slice(0, 80);
      const retail = num(it.price);
      if (!(retail >= 0)) { issues.push({ idx, name, reason: 'bad_price', paid: String(it.price).slice(0, 20) }); continue; }

      // কী দিয়ে বিক্রয় দাম ধরা হবে
      let sold = retail;
      const cost = num(it.resellerPrice);
      if (kind === 'reseller') {
        const sell = num(it.resellerSellPrice);
        if (!(sell > 0)) issues.push({ idx, name, reason: 'missing_sell_price' });
        else {
          sold = sell;
          if (Number.isFinite(cost) && sell < cost - TOL) issues.push({ idx, name, reason: 'sell_below_cost', paid: r2(sell), expected: r2(cost) });
        }
      }
      sum += (Number.isFinite(sold) ? sold : 0) * qty;

      const cands = [it.productKey, it.id, it.fbKey, it.productId].filter((x, i, a) => x && a.indexOf(x) === i);
      const p = await loadProduct(cands);
      if (!p) { notFound++; continue; }

      if (kind === 'reseller' && Number.isFinite(cost)) {
        const serverCost = num(p.resellerPrice);
        if (serverCost > 0 && Math.abs(serverCost - cost) > TOL) {
          issues.push({ idx, name, reason: 'cost_mismatch', paid: r2(cost), expected: r2(serverCost) });
        }
      }

      const allowed = retailPrices(p);
      if (allowed.length && !allowed.some((a) => Math.abs(a - retail) <= TOL)) {
        const reason = kind === 'customer' ? 'price_mismatch' : 'retail_reference_mismatch';
        issues.push({ idx, name, reason, paid: r2(retail), expected: allowed.slice(0, 4) });
      }
    }

    const sub = num(o.subtotal);
    if (Number.isFinite(sub) && items.length && Math.abs(sub - sum) > TOL) {
      issues.push({ reason: 'subtotal_mismatch', paid: r2(sub), expected: r2(sum) });
    }

    const total = num(o.total);
    if (!Number.isFinite(total)) issues.push({ reason: 'no_total' });
    else {
      if (total < -TOL) issues.push({ reason: 'total_negative', paid: r2(total) });
      const base = Number.isFinite(sub) ? sub : sum;
      const ship = num(o.shipping) > 0 ? num(o.shipping) : 0;          // 'pending' বা অনুপস্থিত হলে 0
      const cod = num(o.codExtraCharge) > 0 ? num(o.codExtraCharge) : 0;
      const max = base + ship + cod;
      if (total > max + TOL) issues.push({ reason: 'total_over_max', paid: r2(total), expected: r2(max) });
    }

    const verdict = issues.length ? 'mismatch' : (notFound ? 'notfound' : 'ok');
    return { verdict, kind, issues: issues.slice(0, ISSUE_CAP), total, subtotal: sub };
  }

  async function run() {
    if (!enabled) return { skipped: 'off' };
    if (running) return { skipped: 'busy' };
    running = true; productCache = new Map();
    try {
      const stats = (await store.get(AUDIT_ROOT + '/stats')) || { checked: 0, ok: 0, mismatch: 0, notFound: 0, errors: 0 };
      let cur = await store.get(AUDIT_ROOT + '/cursor');
      if (!cur || typeof cur.at !== 'string') {
        const from = num(env.PRICE_AUDIT_FROM);
        cur = { at: toIso(Number.isFinite(from) && from >= 0 ? from : now()), keys: [] };
      }
      const seen = new Set(Array.isArray(cur.keys) ? cur.keys : []);
      const rows = await store.queryRange('orders', TIME, cur.at, BATCH + seen.size + 1);
      const fresh = rows.filter((r) => typeof r[TIME] === 'string' && !(r[TIME] === cur.at && seen.has(r.key))).slice(0, BATCH);

      const logWrites = {};
      for (const r of fresh) {
        try {
          const res = await auditOrder(r);
          stats.checked = (stats.checked || 0) + 1;
          if (res.verdict === 'ok') stats.ok = (stats.ok || 0) + 1;
          else if (res.verdict === 'mismatch') stats.mismatch = (stats.mismatch || 0) + 1;
          else stats.notFound = (stats.notFound || 0) + 1;
          if (res.verdict !== 'ok') {
            logWrites[safeKey(r.key)] = { at: now(), orderTime: r[TIME], kind: res.kind, verdict: res.verdict, total: res.total, subtotal: res.subtotal, issues: res.issues };
          }
        } catch (e) {
          stats.errors = (stats.errors || 0) + 1;
          stats.lastError = String((e && e.message) || e).slice(0, 160);
        }
      }

      if (fresh.length) {
        const newAt = fresh[fresh.length - 1][TIME];
        const keys = fresh.filter((r) => r[TIME] === newAt).map((r) => r.key);
        if (newAt === cur.at) keys.push(...seen);
        cur = { at: newAt, keys: [...new Set(keys)] };
      }

      if (Object.keys(logWrites).length) await store.update(AUDIT_ROOT + '/log', logWrites);
      const log = (await store.get(AUDIT_ROOT + '/log')) || {};
      const entries = Object.entries(log).sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
      const drop = entries.length - LOG_CAP;
      if (drop > 0) {
        const kill = {}; for (let i = 0; i < drop; i++) kill[entries[i][0]] = null;
        await store.update(AUDIT_ROOT + '/log', kill);
      }

      await store.set(AUDIT_ROOT + '/cursor', cur);
      await store.set(AUDIT_ROOT + '/stats', { ...stats, lastRunAt: now() });
      return { processed: fresh.length, mismatch: Object.keys(logWrites).length, cursor: cur.at };
    } catch (e) {
      try { await store.update(AUDIT_ROOT + '/stats', { lastError: String((e && e.message) || e).slice(0, 160), lastRunAt: now() }); } catch (_) { /* ignore */ }
      return { error: String((e && e.message) || e).slice(0, 160) };
    } finally {
      running = false; productCache = new Map();
    }
  }

  // অ্যাডমিন রিপোর্ট: সংখ্যা + সাম্প্রতিক অমিলগুলো (সর্বশেষ আগে)
  async function report(limit = 50) {
    const stats = (await store.get(AUDIT_ROOT + '/stats')) || {};
    const log = (await store.get(AUDIT_ROOT + '/log')) || {};
    const recent = Object.entries(log).map(([k, v]) => ({ orderKey: k, ...v }))
      .sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, Math.max(1, Math.min(200, limit)));
    return { enabled, stats, recent, total: Object.keys(log).length };
  }

  return { run, report, auditOrder };
}
