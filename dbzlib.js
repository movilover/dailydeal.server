// DropBazarBD (বাংলাদেশ রিসেলিং API) — খাঁটি (pure) সহায়ক ফাংশন। নেটওয়ার্ক/ডাটাবেস এখানে নেই, তাই সহজে টেস্ট হয়।
// API ডকুমেন্টেশন: https://www.dropbazarbd.com/api-docs  — এখানে শুধু ডকুমেন্টে থাকা ফিল্ডই ধরা হয়েছে।
import crypto from 'node:crypto';

export const PROVIDER = 'dropbazarbd';
export const DEFAULT_BASE = 'https://www.dropbazarbd.com/api/v1';
export const BD_PREFIX = 'dbz_';               // bdProducts/{dbz_<supplierProductId>}

export const N = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const toInt = (v) => Math.max(0, Math.round(N(v)));               // সব টাকা BDT পূর্ণসংখ্যা
export const clean = (o) => JSON.parse(JSON.stringify(o));                // undefined বাদ (RTDB undefined নেয় না)
export const txt = (v, max = 500) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/[<>]/g, '').trim().slice(0, max);
export const sk = (s) => String(s).replace(/[.#$\[\]/]/g, '_');

/* ───────── base URL নিরাপত্তা: টোকেন শুধু dropbazarbd.com-এ যাবে (SSRF/টোকেন-চুরি ঠেকাতে) ───────── */
export function validBase(u) {
  try {
    const x = new URL(String(u).trim());
    if (x.protocol !== 'https:') return false;
    if (!(x.hostname === 'dropbazarbd.com' || x.hostname.endsWith('.dropbazarbd.com'))) return false;
    return !x.username && !x.password && !x.search && !x.hash;
  } catch { return false; }
}

/* ───────── দাম (পূর্ণসংখ্যা BDT) ─────────
   Selling = Cost + (Cost × Profit% / 100) — percent দশমিক হলেও (যেমন 12.5) ভুল হয় না: basis-point ধরে হিসাব। */
export function applyProfit(cost, pct) {
  const c = toInt(cost); const p = clamp(N(pct), 0, 1000);
  const bp = Math.round(p * 100);
  return c + Math.round((c * bp) / 10000);
}
export const validPct = (v) => v !== '' && v != null && Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 1000;
export const effectivePct = (meta, settings) => (meta && validPct(meta.pctOverride) && meta.pctOverride !== null ? Number(meta.pctOverride) : N(settings && settings.pricing && settings.pricing.globalPct));
// ক্রেতার কাছে দেখানো সাধারণ দাম: সাপ্লায়ারের suggested_price, কিন্তু রিসেলার-প্রাইসের নিচে কখনো নয়
export const retailPrice = (suggested, resellerPrice) => Math.max(toInt(suggested), toInt(resellerPrice));

/* ───────── নাম/ছবি মিলানো (ডুপ্লিকেট) ───────── */
export function normName(s) {
  return String(s == null ? '' : s).normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}
export const tokens = (s) => new Set(normName(s).split(' ').filter((t) => t.length > 1));
export function jaccard(a, b) {
  const A = tokens(a), B = tokens(b); if (!A.size || !B.size) return 0;
  let i = 0; for (const t of A) if (B.has(t)) i++;
  return i / (A.size + B.size - i);
}
export function imageKey(u) {
  const s = String(u || '').split('?')[0].split('#')[0]; if (!s) return '';
  const seg = s.split('/').filter(Boolean).pop() || ''; return seg.toLowerCase().length >= 6 ? seg.toLowerCase() : '';
}
// BANA-র বিদ্যমান products + bdProducts থেকে সূচি। সাপ্লায়ার-লিংকড dbz পণ্য এখানে ধরা হয় না (ওগুলো exact-ID দিয়ে ধরা হয়)।
export function buildIndex(productsObj, bdObj) {
  const list = [];
  const add = (src, obj) => { for (const [key, p] of Object.entries(obj || {})) { if (!p || typeof p.name !== 'string') continue; list.push({ key, src, name: p.name, n: normName(p.name), imgs: new Set([p.img, ...(Array.isArray(p.images) ? p.images : [])].map(imageKey).filter(Boolean)) }); } };
  add('products', productsObj); add('bdProducts', bdObj);
  const byName = new Map(), byImg = new Map();
  for (const e of list) { if (e.n) (byName.get(e.n) || byName.set(e.n, []).get(e.n)).push(e); for (const k of e.imgs) (byImg.get(k) || byImg.set(k, []).get(k)).push(e); }
  return { list, byName, byImg };
}
/* ফলাফল: level = 'none' | 'review' | 'confirmed'
   confirmed = নাম হুবহু একই + ছবি একই (স্বয়ংক্রিয় স্কিপ, তবে অ্যাডমিন ওভাররাইড করতে পারে)
   review    = শুধু নাম, বা শুধু ছবি, বা নাম খুব কাছাকাছি (≥০.৮৫) — অ্যাডমিনকে ঠিক করতে দেওয়া হয়, কখনো স্বয়ংক্রিয় বাতিল নয় */
export function detectDuplicate(sp, idx) {
  const n = normName(sp.title), imgs = new Set([sp.thumbnail, ...(sp.images || [])].map(imageKey).filter(Boolean));
  const hit = new Map();
  const mark = (e, why) => { const h = hit.get(e.key) || { key: e.key, src: e.src, name: e.name, why: [] }; if (!h.why.includes(why)) h.why.push(why); hit.set(e.key, h); };
  if (n) for (const e of idx.byName.get(n) || []) mark(e, 'name');
  for (const k of imgs) for (const e of idx.byImg.get(k) || []) mark(e, 'image');
  if (n && tokens(sp.title).size >= 3) for (const e of idx.list.slice(0, 8000)) { if (!hit.has(e.key) && e.n && e.n !== n && jaccard(sp.title, e.name) >= 0.85) mark(e, 'similar_name'); }
  const matches = [...hit.values()];
  if (!matches.length) return { level: 'none', matches: [] };
  const confirmed = matches.some((m) => m.why.includes('name') && m.why.includes('image'));
  return { level: confirmed ? 'confirmed' : 'review', matches: matches.slice(0, 5) };
}

/* ───────── স্ট্যাটাস ম্যাপিং (ডকুমেন্টেশনের টেবিল হুবহু) ───────── */
export const PROCESS_TO_PUBLIC = {
  pending: 'placed', accepted: 'processing', collected: 'processing', booked: 'processing', packed: 'processing',
  courier_pending: 'shipped', delivered: 'delivered', courier_delivered: 'delivered', partial_delivered: 'delivered',
  courier_returned: 'returned', cancelled: 'cancelled', courier_cancelled: 'cancelled', refunded: 'refunded',
};
// BANA-র নিজস্ব স্ট্যাটাস। আর্থিক প্রভাব (কমিশন/পাওনা) আছে বলে এটি শুধু "প্রস্তাবিত" — অ্যাডমিন বিদ্যমান বোতামে প্রয়োগ করেন।
export const PUBLIC_TO_BANA = { placed: 'পেন্ডিং', processing: 'প্রসেসিং', shipped: 'পাঠানো হচ্ছে', delivered: 'ডেলিভার্ড', returned: 'রিটার্ন', cancelled: 'বাতিল', refunded: 'রিটার্ন' };
export function mapStatus(status, orderProcess) {
  const pub = (status && Object.values(PROCESS_TO_PUBLIC).includes(String(status))) ? String(status) : (PROCESS_TO_PUBLIC[String(orderProcess || '')] || '');
  return { public: pub, bana: pub ? PUBLIC_TO_BANA[pub] : '' };
}

/* ───────── ওয়েবহুক সিগনেচার: header "t=<ts>,v1=<hex>", v1 = HMAC-SHA256(t + "." + rawBody, secret) ───────── */
export function parseSigHeader(h) {
  const o = {}; for (const part of String(h || '').split(',')) { const i = part.indexOf('='); if (i > 0) o[part.slice(0, i).trim()] = part.slice(i + 1).trim(); }
  return o;
}
export function verifySignature({ header, raw, secret, nowMs = Date.now(), toleranceSec = 7200 }) {
  if (!secret) return { ok: false, reason: 'no_secret' };
  if (!Buffer.isBuffer(raw)) return { ok: false, reason: 'no_raw_body' };
  const p = parseSigHeader(header); if (!p.t || !p.v1) return { ok: false, reason: 'bad_header' };
  const expected = crypto.createHmac('sha256', secret).update(Buffer.concat([Buffer.from(p.t + '.', 'utf8'), raw])).digest('hex');
  const a = Buffer.from(expected, 'utf8'), b = Buffer.from(String(p.v1).toLowerCase(), 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'mismatch' };
  let ts = Number(p.t); if (!Number.isFinite(ts)) return { ok: false, reason: 'bad_ts' };
  if (ts < 1e12) ts *= 1000;                                                // সেকেন্ড হলে মিলিসেকেন্ড
  if (Math.abs(nowMs - ts) > toleranceSec * 1000) return { ok: false, reason: 'stale', ts };
  return { ok: true, ts };
}

/* ───────── API রেসপন্স স্বাভাবিকীকরণ (ডকুমেন্টে লিস্ট-এনভেলপ নির্দিষ্ট নেই, তাই সহনশীল) ───────── */
export function pickList(data) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') for (const k of ['data', 'items', 'products', 'posts', 'orders', 'results']) if (Array.isArray(data[k])) return data[k];
  return [];
}
export function pageInfo(json, perPage, got) {
  const d = json && json.data, m = (json && (json.meta || json.pagination)) || (d && !Array.isArray(d) && (d.meta || d.pagination)) || (d && !Array.isArray(d) ? d : {}) || {};
  const total = N(m.total ?? m.total_count ?? m.count) || null;
  const last = N(m.last_page ?? m.total_pages) || null, cur = N(m.current_page ?? m.page) || null;
  let hasMore = got >= perPage;                                              // ফলব্যাক: পূর্ণ পাতা মানে আরও থাকতে পারে
  if (last && cur) hasMore = cur < last;
  return { total, page: cur, lastPage: last, hasMore };
}
const arr = (v) => (Array.isArray(v) ? v : []);
export function normVariant(v) {
  v = v || {};
  return { vid: toInt(v.id), unit: txt(v.unit, 40), attribute: txt(v.attribute, 80), cost: toInt(v.price), stock: v.stock === undefined || v.stock === null ? null : !!v.stock };
}
export function normProduct(r) {
  r = r || {};
  const imgs = [...arr(r.images), ...arr(r.gallery)].map((x) => (typeof x === 'string' ? x : x && (x.url || x.src))).filter((u) => typeof u === 'string' && /^https:\/\//i.test(u));
  const thumb = typeof r.thumbnail === 'string' && /^https:\/\//i.test(r.thumbnail) ? r.thumbnail : '';
  return {
    id: toInt(r.id), title: txt(r.title, 200), thumbnail: thumb, images: [...new Set([thumb, ...imgs].filter(Boolean))].slice(0, 20),
    description: txt(r.description, 8000), note: txt(r.note, 2000),
    cost: toInt(r.price), suggested: toInt(r.suggested_price), stock: r.stock === undefined || r.stock === null ? null : !!r.stock,
    categories: arr(r.categories).map((c) => ({ id: toInt(c && c.id), name: txt(c && c.name, 120) })).filter((c) => c.id),
    variants: arr(r.variants).map(normVariant).filter((v) => v.vid), groupId: r.group_id != null ? toInt(r.group_id) : null,
    videos: arr(r.videos).map((x) => txt(x, 30)).filter(Boolean).slice(0, 5),
  };
}
export function flattenCats(tree, parent = 0, out = []) {
  for (const c of arr(Array.isArray(tree) ? tree : pickList(tree))) {
    if (!c) continue; const id = toInt(c.id); if (!id) continue;
    out.push({ id, name: txt(c.name || c.title, 120), parentId: parent, count: toInt(c.products_count ?? c.product_count ?? c.count) });
    flattenCats(arr(c.children || c.childs || c.sub_categories), id, out);
  }
  return out;
}
// সাইজ/কালার ভ্যারিয়েন্ট থেকে স্টোরফ্রন্টের sizes/colors তালিকা
export function deriveOptions(variants) {
  const sizes = [], colors = [];
  for (const v of variants) { const u = v.unit.toLowerCase(); if (/size|সাইজ/.test(u)) sizes.push(v.attribute); else if (/colou?r|রং|রঙ|কালার/.test(u)) colors.push(v.attribute); }
  return { sizes: [...new Set(sizes)].slice(0, 60), colors: [...new Set(colors)].slice(0, 60) };
}
// অর্ডারে পাঠানোর variant অবজেক্ট (ডকুমেন্টের উদাহরণ: {"size":"38"}); item.size/item.color থেকে মেলানো
export function matchVariant(variants, item) {
  if (!variants.length) return { ok: true, variant: null, obj: undefined };
  const want = [['size', item.size], ['color', item.color]].filter(([, v]) => v);
  const obj = {}; let found = null;
  for (const [k, val] of want) {
    const v = variants.find((x) => (k === 'size' ? /size|সাইজ/i : /colou?r|রং|রঙ|কালার/i).test(x.unit) && normName(x.attribute) === normName(val));
    if (v) { obj[k] = v.attribute; found = found || v; }
  }
  if (!found) return { ok: false, error: 'variant_required' };
  return { ok: true, variant: found, obj };
}
export const sha = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex');
