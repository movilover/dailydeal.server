// DropBazarBD (বাংলাদেশ রিসেলিং API) — সার্ভিস কোর। CJ/AliExpress কোড থেকে সম্পূর্ণ আলাদা; শুধু store/auth/secrets/log ইউটিলিটি পুনর্ব্যবহার করে।
// সব সার্ভার-অনলি ডেটা  serverState/dbz/*  এ (ব্রাউজার কখনো পড়ে না)। শুধু ইম্পোর্ট করা পণ্য  bdProducts/*  এ — যা রুলস দিয়ে শুধু অনুমোদিত রিসেলার পড়তে পারে।
import { HttpError } from './cj-safe.js';
import { encrypt, decrypt, mask, redact } from './secrets.js';
import { normalizeBD } from './otp-phone.js';
import { log as slog } from './log.js';
import crypto from 'node:crypto';

/* ════════ dbz-lib (এই ফাইলের ভেতরেই — আলাদা dbz-lib.js আর লাগবে না) ════════ */
// DropBazarBD (বাংলাদেশ রিসেলিং API) — খাঁটি (pure) সহায়ক ফাংশন। নেটওয়ার্ক/ডাটাবেস এখানে নেই, তাই সহজে টেস্ট হয়।
// API ডকুমেন্টেশন: https://www.dropbazarbd.com/api-docs  — এখানে শুধু ডকুমেন্টে থাকা ফিল্ডই ধরা হয়েছে।

const PROVIDER = 'dropbazarbd';
const DEFAULT_BASE = 'https://www.dropbazarbd.com/api/v1';
const BD_PREFIX = 'dbz_';               // bdProducts/{dbz_<supplierProductId>}

const N = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const toInt = (v) => Math.max(0, Math.round(N(v)));               // সব টাকা BDT পূর্ণসংখ্যা
const clean = (o) => JSON.parse(JSON.stringify(o));                // undefined বাদ (RTDB undefined নেয় না)
const txt = (v, max = 500) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/[<>]/g, '').trim().slice(0, max);
const sk = (s) => String(s).replace(/[.#$\[\]/]/g, '_');

/* ───────── base URL নিরাপত্তা: টোকেন শুধু dropbazarbd.com-এ যাবে (SSRF/টোকেন-চুরি ঠেকাতে) ───────── */
function validBase(u) {
  try {
    const x = new URL(String(u).trim());
    if (x.protocol !== 'https:') return false;
    if (!(x.hostname === 'dropbazarbd.com' || x.hostname.endsWith('.dropbazarbd.com'))) return false;
    return !x.username && !x.password && !x.search && !x.hash;
  } catch { return false; }
}

/* ───────── দাম (পূর্ণসংখ্যা BDT) ─────────
   Selling = Cost + (Cost × Profit% / 100) — percent দশমিক হলেও (যেমন 12.5) ভুল হয় না: basis-point ধরে হিসাব। */
function applyProfit(cost, pct) {
  const c = toInt(cost); const p = clamp(N(pct), 0, 1000);
  const bp = Math.round(p * 100);
  return c + Math.round((c * bp) / 10000);
}
const validPct = (v) => v !== '' && v != null && Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 1000;
const validFlat = (v) => v !== '' && v != null && Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 100000;
const effectivePct = (meta, settings) => (meta && validPct(meta.pctOverride) && meta.pctOverride !== null ? Number(meta.pctOverride) : N(settings && settings.pricing && settings.pricing.globalPct));
// ক্রেতার কাছে দেখানো সাধারণ দাম: সাপ্লায়ারের suggested_price, কিন্তু রিসেলার-প্রাইসের নিচে কখনো নয়
const retailPrice = (suggested, resellerPrice) => Math.max(toInt(suggested), toInt(resellerPrice));

/* ───────── নাম/ছবি মিলানো (ডুপ্লিকেট) ───────── */
function normName(s) {
  return String(s == null ? '' : s).normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}
const tokens = (s) => new Set(normName(s).split(' ').filter((t) => t.length > 1));
function jaccard(a, b) {
  const A = tokens(a), B = tokens(b); if (!A.size || !B.size) return 0;
  let i = 0; for (const t of A) if (B.has(t)) i++;
  return i / (A.size + B.size - i);
}
function jacSets(A, B) {
  if (!A.size || !B.size) return 0; const lo = Math.min(A.size, B.size), hi = Math.max(A.size, B.size); if (lo / hi < 0.7) return 0;
  let i = 0; for (const t of A) if (B.has(t)) i++; return i / (A.size + B.size - i);
}
function imageKey(u) {
  const s = String(u || '').split('?')[0].split('#')[0]; if (!s) return '';
  const seg = s.split('/').filter(Boolean).pop() || ''; return seg.toLowerCase().length >= 6 ? seg.toLowerCase() : '';
}
// BANA-র বিদ্যমান products + bdProducts থেকে সূচি। সাপ্লায়ার-লিংকড dbz পণ্য এখানে ধরা হয় না (ওগুলো exact-ID দিয়ে ধরা হয়)।
function buildIndex(productsObj, bdObj) {
  const list = [];
  const add = (src, obj) => { for (const [key, p] of Object.entries(obj || {})) { if (!p || typeof p.name !== 'string' || (p.source && p.source.supplierId === 'dbz-normal')) continue; list.push({ key, src, name: p.name, img: p.img || (Array.isArray(p.images) ? p.images[0] : '') || '', price: N(p.resellerPrice) || N(p.price), active: p.active !== false, n: normName(p.name), tk: tokens(p.name), imgs: new Set([p.img, ...(Array.isArray(p.images) ? p.images : [])].map(imageKey).filter(Boolean)) }); } };
  add('bdProducts', bdObj); add('products', productsObj);       // ইম্পোর্ট করা BD পণ্য আগে — similar-name স্ক্যানে ছাঁটা না পড়ার জন্য
  const byName = new Map(), byImg = new Map();
  for (const e of list) { if (e.n) (byName.get(e.n) || byName.set(e.n, []).get(e.n)).push(e); for (const k of e.imgs) (byImg.get(k) || byImg.set(k, []).get(k)).push(e); }
  return { list, byName, byImg };
}
/* ফলাফল: level = 'none' | 'review' | 'confirmed'
   confirmed = নাম হুবহু একই + ছবি একই (স্বয়ংক্রিয় স্কিপ, তবে অ্যাডমিন ওভাররাইড করতে পারে)
   review    = শুধু নাম, বা শুধু ছবি, বা নাম খুব কাছাকাছি (≥০.৮৫) — অ্যাডমিনকে ঠিক করতে দেওয়া হয়, কখনো স্বয়ংক্রিয় বাতিল নয় */
function detectDuplicate(sp, idx) {
  const n = normName(sp.title), imgs = new Set([sp.thumbnail, ...(sp.images || [])].map(imageKey).filter(Boolean));
  const hit = new Map();
  const mark = (e, why) => { const h = hit.get(e.key) || { key: e.key, src: e.src, name: e.name, img: e.img || '', price: e.price || 0, active: e.active !== false, why: [] }; if (!h.why.includes(why)) h.why.push(why); hit.set(e.key, h); };
  if (n) for (const e of idx.byName.get(n) || []) mark(e, 'name');
  for (const k of imgs) for (const e of idx.byImg.get(k) || []) mark(e, 'image');
  const T = tokens(sp.title); if (n && T.size >= 3) for (const e of idx.list.slice(0, 12000)) { if (!hit.has(e.key) && e.n && e.n !== n && e.tk && jacSets(T, e.tk) >= 0.85) mark(e, 'similar_name'); }
  const matches = [...hit.values()];
  if (!matches.length) return { level: 'none', matches: [] };
  const confirmed = matches.some((m) => m.why.includes('name') && m.why.includes('image'));
  return { level: confirmed ? 'confirmed' : 'review', matches: matches.slice(0, 5) };
}

// অর্ডারের স্ট্যাটাস/পেমেন্ট যে ইভেন্টে বদলায় (এগুলো বদলায় applyOrderUpdate)
const ORDER_STATE_EVENTS = ['order.placed', 'order.status_changed', 'order.payment_status_changed'];
// যেসব ইভেন্ট অর্ডার-সম্পর্কিত ধরে সংরক্ষণ হয় (প্রোডাক্ট/ক্যাটালগ ইভেন্ট বাদ — তাদের id অর্ডার আইডির সাথে মিলে যেতে পারে)
const ORDER_EVENT_RE = /^(order|courier|shipment|parcel|return|refund)/i;
// ইভেন্টের নোট/কারণ — যেকোনো ফিল্ড নামে এলেও ধরা হয়
const noteOf = (d) => txt(d.note || d.status_note || d.reason || d.cancel_reason || d.return_reason || d.hold_reason || d.message || '', 500);

/* ───────── স্ট্যাটাস ম্যাপিং (ডকুমেন্টেশনের টেবিল হুবহু) ───────── */
const PROCESS_TO_PUBLIC = {
  pending: 'placed', accepted: 'processing', collected: 'processing', booked: 'processing', packed: 'processing',
  courier_pending: 'shipped', delivered: 'delivered', courier_delivered: 'delivered', partial_delivered: 'partial',
  courier_returned: 'returned', cancelled: 'cancelled', courier_cancelled: 'cancelled', refunded: 'refunded',
};
// BANA-র নিজস্ব স্ট্যাটাস। আর্থিক প্রভাব (কমিশন/পাওনা) আছে বলে এটি শুধু "প্রস্তাবিত" — অ্যাডমিন বিদ্যমান বোতামে প্রয়োগ করেন।
const PUBLIC_TO_BANA = { placed: 'পেন্ডিং', processing: 'প্রসেসিং', shipped: 'পাঠানো হচ্ছে', delivered: 'ডেলিভার্ড', returned: 'রিটার্ন', cancelled: 'বাতিল', refunded: 'রিটার্ন', partial: '' };
const MONEY_FINAL = new Set(['delivered', 'partial', 'returned', 'cancelled', 'refunded']);   // এগুলো কখনো নিজে থেকে প্রয়োগ হয় না — অ্যাডমিন অনুমোদন লাগে
function mapStatus(status, orderProcess) {
  const pub = (status && Object.values(PROCESS_TO_PUBLIC).includes(String(status))) ? String(status) : (PROCESS_TO_PUBLIC[String(orderProcess || '')] || '');
  return { public: pub, bana: pub ? PUBLIC_TO_BANA[pub] : '', review: MONEY_FINAL.has(pub) ? pub : '' };
}


/* ───────── ইউজারের অর্ডার লিস্টে দেখানো আপডেট (বিদ্যমান trackLog/trackNote/trackingLink ফিল্ড — স্টোরফ্রন্ট ও অ্যাপ আগে থেকেই এগুলো দেখায়) ───────── */
const TRACK_TEXT = { placed: 'আপনার অর্ডার বুকিং হয়েছে — যাচাই চলছে', processing: 'অর্ডার প্রসেসিং-এ আছে', shipped: 'পার্সেল কুরিয়ারে পাঠানো হয়েছে', delivered: 'পণ্য ডেলিভারি সম্পন্ন হয়েছে', returned: 'পার্সেলটি রিটার্ন হয়েছে', cancelled: 'অর্ডারটি বাতিল হয়েছে', refunded: 'অর্ডারের রিফান্ড প্রক্রিয়া হয়েছে' };
const PROC_TEXT = { accepted: 'অর্ডার গ্রহণ করা হয়েছে', collected: 'পণ্য সংগ্রহ করা হয়েছে', packed: 'প্যাকিং সম্পন্ন হয়েছে', booked: 'বুকিং সম্পন্ন হয়েছে' };
function trackTextOf(pub, proc, courierName, note) {
  if (!pub) return ''; let t = (pub === 'processing' && PROC_TEXT[String(proc || '')]) || TRACK_TEXT[pub] || '';
  if (!t) return ''; if (pub === 'shipped' && courierName) t += ' (' + courierName + ')'; return t;                                  // সাপ্লায়ারের note/reason কখনো রিসেলার/কাস্টমারকে দেখানো হয় না
}
function trackUrlOf(c, ord) {
  if (!c) return ''; const u = String(c.tracking_url || c.tracking_link || c.track_url || '').trim(); if (/^https:\/\/\S+$/i.test(u)) return u.slice(0, 300);
  const name = String(c.name || '').toLowerCase(), code = encodeURIComponent(String(c.tracking_code || '')), cid = encodeURIComponent(String(c.consignment_id || ''));
  if (/steadfast/.test(name) && code) return 'https://steadfast.com.bd/t/' + code; if (/redx/.test(name) && code) return 'https://redx.com.bd/track-global-parcel/?trackingId=' + code;
  if (/pathao/.test(name) && cid && ord && ord.phone) return 'https://merchant.pathao.com/tracking?consignment_id=' + cid + '&phone=' + encodeURIComponent(String(ord.phone)); return '';
}

/* ───────── ওয়েবহুক সিগনেচার: header "t=<ts>,v1=<hex>", v1 = HMAC-SHA256(t + "." + rawBody, secret) ───────── */
function parseSigHeader(h) {
  const o = {}; for (const part of String(h || '').split(',')) { const i = part.indexOf('='); if (i > 0) o[part.slice(0, i).trim()] = part.slice(i + 1).trim(); }
  return o;
}
function verifySignature({ header, raw, secret, nowMs = Date.now(), toleranceSec = 7200 }) {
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
function pickList(data) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') for (const k of ['data', 'items', 'products', 'posts', 'orders', 'results']) if (Array.isArray(data[k])) return data[k];
  return [];
}
function pageInfo(json, perPage, got) {
  const d = json && json.data, m = (json && (json.meta || json.pagination)) || (d && !Array.isArray(d) && (d.meta || d.pagination)) || (d && !Array.isArray(d) ? d : {}) || {};
  const total = N(m.total ?? m.total_count ?? m.count) || null;
  const last = N(m.last_page ?? m.total_pages) || null, cur = N(m.current_page ?? m.page) || null;
  let hasMore = got >= perPage;                                              // ফলব্যাক: পূর্ণ পাতা মানে আরও থাকতে পারে
  if (last && cur) hasMore = cur < last;
  return { total, page: cur, lastPage: last, hasMore };
}
const arr = (v) => (Array.isArray(v) ? v : []);
function normVariant(v) {
  v = v || {};
  return { vid: toInt(v.id), unit: txt(v.unit, 40), attribute: txt(v.attribute, 80), cost: toInt(v.price), stock: v.stock === undefined || v.stock === null ? null : !!v.stock };
}
/* ───────── মিডিয়া (ছবি/ভিডিও) বের করার সহায়ক — সাপ্লায়ারের যেকোনো ফরম্যাট (array / object map / nested) সামলায় ───────── */
function urlsOf(v, out = [], d = 0) {
  if (v == null || d > 4) return out;
  if (typeof v === 'string') { const s = v.trim(); if (/^https:\/\//i.test(s)) out.push(s); return out; }
  if (Array.isArray(v)) { v.forEach((x) => urlsOf(x, out, d + 1)); return out; }
  if (typeof v === 'object') { for (const k of ['url', 'src', 'image', 'link', 'original', 'large']) if (typeof v[k] === 'string') { urlsOf(v[k], out, d + 1); return out; } Object.values(v).forEach((x) => urlsOf(x, out, d + 1)); }
  return out;
}
function vidsOf(v, out = [], d = 0) {
  if (v == null || d > 4) return out;
  if (typeof v === 'string') { const s = v.trim(); if (s.length <= 400 && (/^https?:\/\//i.test(s) || /^[A-Za-z0-9_-]{11}$/.test(s))) out.push(s); return out; }
  if (Array.isArray(v)) { v.forEach((x) => vidsOf(x, out, d + 1)); return out; }
  if (typeof v === 'object') { for (const k of ['url', 'src', 'link', 'video']) if (typeof v[k] === 'string') { vidsOf(v[k], out, d + 1); return out; } Object.values(v).forEach((x) => vidsOf(x, out, d + 1)); }
  return out;
}
const IMG_RE = /https:\/\/[^\s"'<>)\]]+\.(?:jpe?g|png|webp|gif|avif)(?:\?[^\s"'<>)\]]*)?/gi;
const YT_RE = /https?:\/\/(?:www\.)?(?:youtu\.be\/|youtube\.com\/(?:watch\?[^\s"'<>]*v=|shorts\/|embed\/))[A-Za-z0-9_-]{11}[^\s"'<>]*/gi;
const SKIP_KEYS = /^(categories|category|related|related_products|brand|seller|shop|supplier|vendor|user|logo|icon|avatar|banner|qr|landing_pages)$/i;
function deepImgs(o, key = '', out = [], d = 0) {      // রেসপন্সের যেকোনো জায়গা থেকে পণ্যের ছবি খুঁজে আনে (ফিল্ডের নাম যা-ই হোক)
  if (o == null || d > 5) return out;
  if (typeof o === 'string') { const s = o.trim(); if (/^https:\/\//i.test(s) && (/\.(jpe?g|png|webp|gif|avif)(\?|#|$)/i.test(s) || /(image|img|photo|picture|gallery)/i.test(key)) && !/(thumb|small|icon|logo|avatar|banner)/i.test(key)) out.push(s); return out; }
  if (Array.isArray(o)) { o.forEach((x) => deepImgs(x, key, out, d + 1)); return out; }
  if (typeof o === 'object') for (const [k, v] of Object.entries(o)) { if (SKIP_KEYS.test(k)) continue; deepImgs(v, k, out, d + 1); }
  return out;
}
function deepVids(o, key = '', out = [], d = 0) {
  if (o == null || d > 5) return out;
  if (typeof o === 'string') { if (/(video|youtube|vimeo|reel)/i.test(key)) vidsOf(o, out); return out; }
  if (Array.isArray(o)) { o.forEach((x) => deepVids(x, key, out, d + 1)); return out; }
  if (typeof o === 'object') for (const [k, v] of Object.entries(o)) { if (SKIP_KEYS.test(k)) continue; deepVids(v, /(video|youtube|vimeo|reel)/i.test(k) ? k : key, out, d + 1); }
  return out;
}
const ytIdOf = (s) => { s = String(s || '').trim(); if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s; const m = s.match(/(?:youtu\.be\/|youtube(?:-nocookie)?\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/|v\/))([A-Za-z0-9_-]{11})/); return m ? m[1] : ''; };
const vidList = (list) => { const out = []; for (const s of (Array.isArray(list) ? list : [])) { const id = ytIdOf(s); const u = id ? 'https://www.youtube.com/watch?v=' + id : (/^https:\/\/\S+\.(mp4|webm|mov)(\?\S*)?$/i.test(String(s || '').trim()) ? String(s).trim() : ''); if (u && !out.includes(u)) out.push(u); } return out.slice(0, 5); };
const pickVideo = (list) => { const a = Array.isArray(list) ? list : []; for (const s of a) { const id = ytIdOf(s); if (id) return 'https://www.youtube.com/watch?v=' + id; } return a.find((s) => /^https:\/\/\S+\.(mp4|webm|mov)(\?\S*)?$/i.test(s)) || ''; };
function normProduct(r) {
  r = r || {};
  const media = r.media && typeof r.media === 'object' ? r.media : {};
  const imgs = [r.images, r.gallery, r.photos, r.pictures, r.product_images, r.image_urls, r.additional_images, r.other_images, media.images, media.gallery, ...arr(r.variants).map((v) => v && (v.images || v.image || v.photo))].flatMap((x) => urlsOf(x)).concat(deepImgs(r));
  const thumb = urlsOf(r.thumbnail || r.default_image || r.image || media.default_image)[0] || '';
  return {
    id: toInt(r.id), sku: txt(r.sku || r.sku_code || r.code || r.product_code || '', 60), title: txt(r.title, 200), thumbnail: thumb, images: [...new Set([thumb, ...imgs].filter(Boolean))].slice(0, 20),
    description: txt(r.description, 8000), note: txt(r.note, 2000),
    cost: toInt(r.price), suggested: toInt(r.suggested_price), stock: r.stock === undefined || r.stock === null ? null : !!r.stock,
    categories: arr(r.categories).map((c) => ({ id: toInt(c && c.id), name: txt(c && c.name, 120) })).filter((c) => c.id),
    variants: arr(r.variants).map(normVariant).filter((v) => v.vid), groupId: r.group_id != null ? toInt(r.group_id) : null,
    videos: [...new Set([r.videos, r.video, r.video_url, r.video_link, r.youtube, r.youtube_url, media.videos, media.video].flatMap((x) => vidsOf(x)).concat(deepVids(r)))].slice(0, 5),
  };
}
function flattenCats(tree, parent = 0, out = []) {
  for (const c of arr(Array.isArray(tree) ? tree : pickList(tree))) {
    if (!c) continue; const id = toInt(c.id); if (!id) continue;
    out.push({ id, name: txt(c.name || c.title, 120), parentId: parent, count: toInt(c.products_count ?? c.product_count ?? c.count) });
    flattenCats(arr(c.children || c.childs || c.sub_categories), id, out);
  }
  return out;
}
// সাইজ/কালার ভ্যারিয়েন্ট থেকে স্টোরফ্রন্টের sizes/colors তালিকা
function deriveOptions(variants) {
  const sizes = [], colors = [];
  for (const v of variants) { const u = v.unit.toLowerCase(); if (/size|সাইজ/.test(u)) sizes.push(v.attribute); else if (/colou?r|রং|রঙ|কালার/.test(u)) colors.push(v.attribute); }
  return { sizes: [...new Set(sizes)].slice(0, 60), colors: [...new Set(colors)].slice(0, 60) };
}
// অর্ডারে পাঠানোর variant অবজেক্ট (ডকুমেন্টের উদাহরণ: {"size":"38"}); item.size/item.color থেকে মেলানো
function matchVariant(variants, item) {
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
const sha = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex');

/* ════════ dbz-lib শেষ ════════ */

export const ROOT = 'serverState/dbz';
export const DEFAULT_SETTINGS = {
  enabled: false, baseUrl: DEFAULT_BASE,
  pricing: { globalPct: 30 },
  normal: { enabled: false, flat: null },   // নরমাল সাইট: রিসেলার দামের সাথে নির্দিষ্ট টাকা যোগ
  sync: { autoIntervalHours: 2, syncContent: false, inStockQty: 100, maxPerRun: 3000 },
  webhook: { toleranceSec: 7200 },
};
const LOCK_MS = 180e3;                                                   // 'submitting' লক এর বেশি আটকে থাকলে নিজে থেকে ছাড়া হয়
const firstNum = (...v) => { for (const x of v) if (x !== undefined && x !== null && x !== '' && Number.isFinite(Number(x))) return Number(x); return null; };
const retry = async (fn, n = 4) => { let e; for (let i = 0; i < n; i++) { try { return await fn(); } catch (x) { e = x; await new Promise((r) => setTimeout(r, 300 * (i + 1))); } } throw e; };
const LIMITS = { read: [50, 60e3], order: [16, 60e3], preview: [25, 60e3], cancel: [8, 60e3] };   // ডকুমেন্টের সীমা (৬০/২০/৩০/১০ প্রতি মিনিট) থেকে কিছু কম — নিরাপদ মার্জিন
const deepMerge = (a, b) => { const o = { ...a }; for (const k of Object.keys(b || {})) o[k] = (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) && a && typeof a[k] === 'object' && !Array.isArray(a[k])) ? deepMerge(a[k], b[k]) : b[k]; return o; };

// বাংলা জেলার নাম → সম্ভাব্য ইংরেজি বানান (সাপ্লায়ার ইংরেজি নাম দিলে স্বয়ংক্রিয় মিল)
const DISTRICTS_EN = { 'ঢাকা': ['dhaka'], 'ফরিদপুর': ['faridpur'], 'গাজীপুর': ['gazipur'], 'গোপালগঞ্জ': ['gopalganj'], 'কিশোরগঞ্জ': ['kishoreganj'], 'মাদারীপুর': ['madaripur'], 'মানিকগঞ্জ': ['manikganj'], 'মুন্সিগঞ্জ': ['munshiganj'], 'নারায়ণগঞ্জ': ['narayanganj'], 'নরসিংদী': ['narsingdi'], 'রাজবাড়ী': ['rajbari'], 'শরীয়তপুর': ['shariatpur'], 'টাঙ্গাইল': ['tangail'], 'বান্দরবান': ['bandarban'], 'ব্রাহ্মণবাড়িয়া': ['brahmanbaria'], 'চাঁদপুর': ['chandpur'], 'চট্টগ্রাম': ['chattogram', 'chittagong'], 'কুমিল্লা': ['cumilla', 'comilla'], 'কক্সবাজার': ['coxs bazar', 'cox s bazar', 'coxsbazar'], 'ফেনী': ['feni'], 'খাগড়াছড়ি': ['khagrachhari', 'khagrachari'], 'লক্ষ্মীপুর': ['lakshmipur', 'laxmipur'], 'নোয়াখালী': ['noakhali'], 'রাঙ্গামাটি': ['rangamati'], 'বগুড়া': ['bogura', 'bogra'], 'জয়পুরহাট': ['joypurhat'], 'নওগাঁ': ['naogaon'], 'নাটোর': ['natore'], 'চাঁপাইনবাবগঞ্জ': ['chapainawabganj', 'nawabganj'], 'পাবনা': ['pabna'], 'রাজশাহী': ['rajshahi'], 'সিরাজগঞ্জ': ['sirajganj'], 'বাগেরহাট': ['bagerhat'], 'চুয়াডাঙ্গা': ['chuadanga'], 'যশোর': ['jashore', 'jessore'], 'ঝিনাইদহ': ['jhenaidah', 'jhenidah'], 'খুলনা': ['khulna'], 'কুষ্টিয়া': ['kushtia'], 'মাগুরা': ['magura'], 'মেহেরপুর': ['meherpur'], 'নড়াইল': ['narail'], 'সাতক্ষীরা': ['satkhira'], 'বরগুনা': ['barguna'], 'বরিশাল': ['barishal', 'barisal'], 'ভোলা': ['bhola'], 'ঝালকাঠি': ['jhalokati', 'jhalokathi'], 'পটুয়াখালী': ['patuakhali'], 'পিরোজপুর': ['pirojpur'], 'হবিগঞ্জ': ['habiganj'], 'মৌলভীবাজার': ['moulvibazar', 'maulvibazar'], 'সিলেট': ['sylhet'], 'সুনামগঞ্জ': ['sunamganj'], 'দিনাজপুর': ['dinajpur'], 'গাইবান্ধা': ['gaibandha'], 'কুড়িগ্রাম': ['kurigram'], 'লালমনিরহাট': ['lalmonirhat'], 'নীলফামারী': ['nilphamari'], 'পঞ্চগড়': ['panchagarh'], 'রংপুর': ['rangpur'], 'ঠাকুরগাঁও': ['thakurgaon'], 'জামালপুর': ['jamalpur'], 'ময়মনসিংহ': ['mymensingh'], 'নেত্রকোনা': ['netrokona', 'netrakona'], 'শেরপুর': ['sherpur'] };

export function createDbz({ store: rawStore, newKey, encKey, env = process.env, fetchImpl = globalThis.fetch, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const E = (p) => `${ROOT}/${p}`;
  const hist = { read: [], order: [], preview: [], cancel: [] };
  const stats = { calls: 0, lastOkAt: 0, lastError: '' };
  const bdMemo = { bd: null, meta: null, at: 0 };                                   // তালিকা/সারাংশের জন্য ছোট ক্যাশ; কোনো লেখা হলেই বাতিল
  const dirty = () => { bdMemo.bd = null; bdMemo.meta = null; };
  const store = new Proxy(rawStore, { get(t, k) { const v = t[k]; if (typeof v !== 'function') return v; if (['set', 'update', 'remove', 'transaction', 'push'].includes(k)) return (...a) => { dirty(); return Promise.resolve(v.apply(t, a)).finally(dirty); }; return v.bind(t); } });
  const readBd = async () => { if (bdMemo.bd && Date.now() - bdMemo.at < 15000) return bdMemo.bd; const v = (await store.get('bdProducts')) || {}; bdMemo.bd = v; bdMemo.at = Date.now(); return v; };
  const readMeta = async () => { if (bdMemo.meta && Date.now() - bdMemo.at < 15000) return bdMemo.meta; const v = (await store.get(E('meta'))) || {}; bdMemo.meta = v; return v; };
  /* পুরনো/ভুতুড়ে রেকর্ড: bdProducts-এ পণ্য নেই অথচ লিংক/পোস্ট-ক্লেইম রয়ে গেছে, বা ১০ মিনিটের বেশি 'importing' আটকে আছে */
  const linkOk = (pid, l, live) => !!l && (l.state === 'importing' ? now() - N(l.at) < 600e3 : (l.kind === 'bd' || !l.kind ? live.has(bdKeyOf(pid)) : true));
  const repOk = (rp, live) => !!rp && live.has(rp.key);
  let idxMem = null, locMem = { at: 0, districts: null, thanas: {} }, walletMem = null, running = { import: false, sync: false };

  /* ───────── সেটিংস ও গোপন তথ্য ───────── */
  const loadSettings = async () => deepMerge(DEFAULT_SETTINGS, (await store.get(E('settings'))) || {});
  async function saveSettings(b) {
    const cur = await loadSettings(), o = {};
    if (b.enabled != null) o.enabled = !!b.enabled;
    if (b.baseUrl != null) { const u = String(b.baseUrl).trim().replace(/\/+$/, ''); if (!validBase(u)) throw new HttpError(400, 'API Base URL must be an https URL on dropbazarbd.com'); o.baseUrl = u; }
    if (b.pricing && b.pricing.globalPct != null) { if (!validPct(b.pricing.globalPct)) throw new HttpError(400, 'Profit percentage must be between 0 and 1000'); o.pricing = { globalPct: Number(b.pricing.globalPct) }; }
    if (b.normal) { o.normal = {}; if (b.normal.enabled != null) o.normal.enabled = !!b.normal.enabled; if (b.normal.flat != null) { if (!validFlat(b.normal.flat)) throw new HttpError(400, 'Flat amount must be between 0 and 100000 BDT'); o.normal.flat = Math.round(Number(b.normal.flat)); } }
    if (b.sync) o.sync = { ...(b.sync.autoIntervalHours != null ? { autoIntervalHours: clamp(N(b.sync.autoIntervalHours), 0, 168) } : {}), ...(b.sync.syncContent != null ? { syncContent: !!b.sync.syncContent } : {}), ...(b.sync.inStockQty != null ? { inStockQty: clamp(Math.round(N(b.sync.inStockQty)), 1, 100000) } : {}), ...(b.sync.maxPerRun != null ? { maxPerRun: clamp(Math.round(N(b.sync.maxPerRun)), 100, 20000) } : {}) };
    if (b.webhook && b.webhook.toleranceSec != null) o.webhook = { toleranceSec: clamp(Math.round(N(b.webhook.toleranceSec)), 60, 86400) };
    const next = deepMerge(cur, o); await store.set(E('settings'), next); return next;
  }
  async function secrets() {
    const s = (await store.get(E('secrets'))) || {}; const out = { token: '', webhook: '' };
    try { if (s.token && encKey) out.token = decrypt(encKey, s.token); } catch { /* ভাঙা/পুরনো কী */ }
    try { if (s.webhook && encKey) out.webhook = decrypt(encKey, s.webhook); } catch { /* ignore */ }
    if (!out.token) out.token = String(env.DROPBAZAR_API_TOKEN || '').trim();
    if (!out.webhook) out.webhook = String(env.DROPBAZAR_WEBHOOK_SECRET || '').trim();
    return out;
  }
  async function setSecret(kind, value) {                                    // লেখা-মাত্র; কখনো ফেরত যায় না
    if (!['token', 'webhook'].includes(kind)) throw new HttpError(400, 'bad secret kind');
    const v = String(value == null ? '' : value).trim();
    if (!v) { await store.remove(E('secrets/' + kind)); return; }
    if (v.length < 8 || v.length > 600 || /\s/.test(v)) throw new HttpError(400, 'Invalid value');
    if (!encKey) throw new HttpError(500, 'CONFIG_ENC_KEY missing');
    await store.set(E('secrets/' + kind), encrypt(encKey, v));
  }
  async function secretStatus() {
    const s = await secrets(), raw = (await store.get(E('secrets'))) || {};
    return { token: { set: !!s.token, hint: s.token ? mask(s.token) : '', source: raw.token ? 'admin-panel' : (s.token ? 'env' : '') }, webhook: { set: !!s.webhook, hint: s.webhook ? mask(s.webhook) : '', source: raw.webhook ? 'admin-panel' : (s.webhook ? 'env' : '') } };
  }

  /* ───────── HTTP ক্লায়েন্ট (রেট-লিমিট, টাইমআউট, 429, টোকেন-রিডাকশন) ───────── */
  async function slot(bucket, maxWait) {
    const [n, win] = LIMITS[bucket], h = hist[bucket], start = now();
    for (;;) {
      const t = now(); while (h.length && t - h[0] >= win) h.shift();
      if (h.length < n) { h.push(t); return; }
      const w = h[0] + win - t + 5;
      if (t - start + w > maxWait) throw new HttpError(429, 'Local rate-limit guard: DropBazarBD allows only a limited number of requests per minute. Try again shortly.');
      await sleep(w);
    }
  }
  async function api(method, path, { query, body, headers, bucket = 'read', maxWait = 20000, force = false } = {}) {
    const st = await loadSettings();
    if (!st.enabled && !force) throw new HttpError(409, 'Bangladesh API integration is disabled. Enable it in API Connection first.');
    const sec = await secrets(); if (!sec.token) throw new HttpError(412, 'DropBazarBD API token is not configured');
    const base = String(st.baseUrl || DEFAULT_BASE).replace(/\/+$/, ''); if (!validBase(base)) throw new HttpError(500, 'Stored base URL is not allowed');
    const url = new URL(base + path); for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    for (let attempt = 0; attempt < 2; attempt++) {
      await slot(bucket, maxWait);
      const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 25000); let r;
      try {
        r = await fetchImpl(url.toString(), { method, signal: ctl.signal, headers: { Authorization: 'Bearer ' + sec.token, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(headers || {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      } catch (e) { stats.lastError = e && e.name === 'AbortError' ? 'timeout' : 'network'; throw new HttpError(504, 'DropBazarBD is unreachable (' + stats.lastError + ')'); } finally { clearTimeout(to); }
      stats.calls++;
      const text = await r.text(); let j = null; try { j = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
      if (r.status === 429 && attempt === 0) { const ra = Number(r.headers && r.headers.get && r.headers.get('retry-after')) || 20; if (ra * 1000 > maxWait) throw new HttpError(429, 'DropBazarBD rate limit reached. Retry in ' + ra + 's'); await sleep(ra * 1000 + 250); continue; }
      if (!r.ok || (j && j.success === false)) {
        let m = j && (j.message || (j.errors && Object.values(j.errors).flat().filter(Boolean)[0])) || ('HTTP ' + r.status);
        m = redact(String(m), [sec.token]).slice(0, 300); stats.lastError = r.status + ' ' + m;
        const e = new HttpError(r.status === 401 ? 401 : r.status === 403 ? 403 : r.status === 404 ? 404 : r.status === 422 ? 422 : r.status === 429 ? 429 : 502,
          r.status === 401 ? 'DropBazarBD rejected the API token (401)' : r.status === 403 ? 'No permission, or the DropBazarBD account is not approved (403): ' + m : m);
        e.upstream = r.status; e.body = j; throw e;
      }
      stats.lastOkAt = now(); stats.lastError = ''; return j;
    }
    throw new HttpError(429, 'DropBazarBD rate limit reached');
  }
  const unwrap = (j) => (j && j.data !== undefined ? j.data : j);

  /* ───────── সংযোগ পরীক্ষা ও ডায়াগনস্টিক ───────── */
  async function testConnection() {
    const out = { at: now(), permissions: {}, ok: false };
    const probe = async (name, fn) => { try { await fn(); out.permissions[name] = 'ok'; } catch (e) { out.permissions[name] = e.upstream === 403 ? 'denied' : e.upstream === 401 ? 'bad-token' : 'error: ' + String(e.message).slice(0, 100); } };
    await probe('catalog:read', () => api('GET', '/categories', { force: true }));
    await probe('wallet:read', () => api('GET', '/wallet', { force: true }));
    await probe('orders:read', () => api('GET', '/orders', { query: { page: 1 }, force: true }));
    // orders:write — সাইড-এফেক্টহীন: খালি প্রিভিউ। 422 (ভ্যালিডেশন) = অনুমতি আছে; 403 = নেই।
    try { await api('POST', '/orders/preview', { body: {}, bucket: 'preview', force: true }); out.permissions['orders:write'] = 'ok'; }
    catch (e) { out.permissions['orders:write'] = e.upstream === 422 ? 'ok' : e.upstream === 403 ? 'denied' : e.upstream === 401 ? 'bad-token' : 'error: ' + String(e.message).slice(0, 100); }
    out.ok = out.permissions['catalog:read'] === 'ok';
    await store.set(E('status'), { ...out }); return out;
  }
  async function status() {
    const [st, sec, last, conn, sync] = await Promise.all([loadSettings(), secretStatus(), store.get(E('sync/last')), store.get(E('status')), store.get(E('sync/state'))]);
    return { settings: st, secrets: sec, lastTest: conn, lastSync: last || null, syncRunning: !!(sync && sync.running), calls: stats.calls, lastApiOkAt: stats.lastOkAt, lastApiError: stats.lastError, webhookPath: '/api/webhooks/dropbazar' };
  }
  async function wallet() {
    if (walletMem && now() - walletMem.at < 30e3) return walletMem.v;
    const d = unwrap(await api('GET', '/wallet')) || {};
    const v = { balance: toInt(d.balance), pending: toInt(d.pending_balance), available: toInt(d.available_balance), status: txt(d.status, 30), currency: txt(d.currency || 'BDT', 5) };
    walletMem = { at: now(), v }; return v;
  }

  /* ───────── লগ ───────── */
  async function log(o) { try { await store.set(E('logs/' + newKey(E('logs'))), clean({ t: now(), ...o })); } catch { /* ignore */ } }
  async function history(limit = 200) {
    const all = Object.values((await store.get(E('logs'))) || {}).filter(Boolean).sort((a, b) => N(b.t) - N(a.t)); return all.slice(0, clamp(limit, 1, 500));
  }

  /* ───────── ক্যাটালগ ───────── */
  async function listCategories() { const j = await api('GET', '/categories'); const list = flattenCats(unwrap(j)); await store.set(E('cache/categories'), { at: now(), list }); return list; }
  async function cachedCategories() { const c = await store.get(E('cache/categories')); return c ? c : { at: 0, list: [] }; }
  async function listProducts({ page = 1, perPage = 20, search, categoryId, updatedSince, categoryProducts } = {}) {
    perPage = clamp(parseInt(perPage) || 20, 1, 100); page = clamp(parseInt(page) || 1, 1, 100000);
    const path = categoryProducts ? `/categories/${toInt(categoryProducts)}/products` : '/products';
    const j = await api('GET', path, { query: { page, per_page: perPage, search: txt(search, 100), category_id: categoryProducts ? undefined : (categoryId ? toInt(categoryId) : undefined), updated_since: updatedSince ? txt(updatedSince, 40) : undefined } });
    const rows = pickList(unwrap(j)).map(normProduct).filter((p) => p.id); const pi = pageInfo(j, perPage, rows.length);
    if (pi.total != null && !search && !categoryId && !categoryProducts) await store.update(E('cache'), { catalogTotal: pi.total, catalogTotalAt: now() });
    return { rows, ...pi, page, perPage };
  }
  const getProduct = async (id) => { const j = await api('GET', '/products/' + toInt(id)); const p = normProduct(unwrap(j)); if (!p.id) throw new HttpError(404, 'Product not found at DropBazarBD'); return p; };
  async function listPosts({ page = 1, perPage = 20, search, categoryId, boost, updatedSince } = {}) {
    perPage = clamp(parseInt(perPage) || 20, 1, 50);
    const j = await api('GET', '/posts', { query: { page: clamp(parseInt(page) || 1, 1, 100000), per_page: perPage, search: txt(search, 100), category_id: categoryId ? toInt(categoryId) : undefined, boost: boost ? 1 : undefined, updated_since: updatedSince ? txt(updatedSince, 40) : undefined } });
    const rows = pickList(unwrap(j)).map((r) => ({ groupId: toInt(r.group_id), title: txt(r.title, 200), note: txt(r.note, 1000), description: txt(r.description, 4000), cost: toInt(r.price), suggested: toInt(r.suggested_price), stock: r.stock === undefined ? null : !!r.stock, thumbnail: typeof r.thumbnail === 'string' ? r.thumbnail : '', images: (Array.isArray(r.images) ? r.images : []).filter((u) => typeof u === 'string' && /^https:\/\//.test(u)).slice(0, 30), products: (Array.isArray(r.products) ? r.products : []).map(normProduct).filter((p) => p.id) })).filter((r) => r.groupId);
    return { rows, ...pageInfo(j, perPage, rows.length) };
  }
  async function getPost(groupId) {
    const r = unwrap(await api('GET', '/posts/' + toInt(groupId))) || {}; const own = { ...r, products: undefined };
    const images = [...new Set([r.images, r.gallery, r.photos, r.media && r.media.images].flatMap((x) => urlsOf(x)).concat(deepImgs(own)))].slice(0, 40);
    const videos = [...new Set([r.videos, r.video, r.video_url, r.youtube, r.media && r.media.videos].flatMap((x) => vidsOf(x)).concat(deepVids(own)))].slice(0, 5);
    return { groupId: toInt(r.group_id || groupId), title: txt(r.title, 200), note: txt(r.note, 1000), description: txt(r.description, 8000), images, videos, products: (Array.isArray(r.products) ? r.products : []).map(normProduct).filter((p) => p.id) };
  }
  /* পণ্যের নিজের রেসপন্সে group_id/গ্যালারি না থাকলে (যেমন gallery_images খালি) — সাপ্লায়ারের "পোস্ট" তালিকা থেকে এই পণ্যটি কোন পোস্টে আছে খুঁজে বের করা */
  const postHit = new Map();
  async function findPostFor(np) {
    const hit = postHit.get(np.id); if (hit && now() - hit.at < 600e3) return hit.post;
    let found = null; const cat = np.categories && np.categories[0] && np.categories[0].id;
    const tryQ = async (query, pages) => { for (let page = 1; page <= pages && !found; page++) { let r; try { r = await listPosts({ page, perPage: 50, ...query }); } catch { return; } found = r.rows.find((x) => x.products.some((p) => p.id === np.id)) || null; if (!r.hasMore) return; } };
    await tryQ({ search: np.title, categoryId: cat }, 1);
    if (!found) await tryQ({ search: np.title }, 1);
    if (!found && cat) await tryQ({ categoryId: cat }, 3);
    postHit.set(np.id, { at: now(), post: found }); return found;
  }
  /* পণ্যের সব মিডিয়া: পণ্যের নিজের + তার পোস্ট/গ্রুপের গ্যালারি + ডেসক্রিপশনের ভেতরের ছবি/ইউটিউব লিংক */
  async function mediaFor(np, groupId) {
    let gid = groupId || np.groupId; let po = null;
    if (!gid && np.images.length < 2) { try { const f = await findPostFor(np); if (f) gid = f.groupId; } catch { /* ignore */ } }
    if (gid) { try { po = await getPost(gid); } catch { po = null; } }
    const text = [np.description, np.note, po && po.description, po && po.note].filter(Boolean).join('\n');
    const images = [...new Set([np.images[0], ...(po ? po.images : []), ...np.images, ...(text.match(IMG_RE) || [])].filter(Boolean))].slice(0, 20);
    const videos = [...new Set([...np.videos, ...(po ? po.videos : []), ...(text.match(YT_RE) || [])])].slice(0, 5);
    const own = new Set(images);   // একই পোস্টের অন্য ডিজাইনের ছবি (আলাদা পণ্য) — আলাদা তালিকা, নিজে থেকে গ্যালারিতে যোগ হয় না
    const groupPhotos = [...new Set((po ? po.products : []).filter((p) => p.id !== np.id).flatMap((p) => [p.thumbnail, ...p.images]).filter((u) => u && !own.has(u)))].slice(0, 20);
    return { groupId: gid || null, images, videos, groupPhotos, description: np.description || (po && (po.description || po.note)) || np.note || '' };
  }

  /* ───────── পোস্ট-ফিড: এক পোস্ট = এক কার্ড (সব ডিজাইন/রঙ একসাথে), সাইটের মিল পাশাপাশি ───────── */
  async function feedPage({ page = 1, perPage = 20, search, categoryId } = {}) {
    perPage = clamp(parseInt(perPage) || 20, 1, 40);
    const pg = await listPosts({ page, perPage, search, categoryId });
    const [st, links, gr, catMap, idx] = await Promise.all([loadSettings(), store.get(E('links')), store.get(E('groupRep')), loadCatMap(), getIndex()]);
    const live = new Set(Object.keys(await readBd())), L = {}, G = {}, pct = N(st.pricing.globalPct); for (const [k, v] of Object.entries(links || {})) if (linkOk(k, v, live)) L[k] = v; for (const [k, v] of Object.entries(gr || {})) if (repOk(v, live)) G[k] = v;
    const rows = pg.rows.map((po) => {
      const prods = po.products || [];
      const rep = prods.find((p) => p.stock !== false) || prods[0] || null;
      const costOf = (p) => p.cost || p.variants.map((v) => v.cost).filter((c) => c > 0).sort((a, b) => a - b)[0] || 0;
      const costs = prods.map(costOf).filter((c) => c > 0), cost = rep ? costOf(rep) : toInt(po.cost);
      const images = [...new Set([po.thumbnail, ...po.images, ...prods.flatMap((p) => [p.thumbnail, ...p.images])].filter((u) => typeof u === 'string' && /^https:\/\//i.test(u)))].slice(0, 40);
      const gRep = G[po.groupId], linked = prods.find((p) => L[p.id]);
      const importedKey = (gRep && gRep.key) || (linked && L[linked.id].key) || '', importedPid = (gRep && toInt(gRep.pid)) || (linked ? linked.id : 0);
      const own = new Set(prods.map((p) => bdKeyOf(p.id)));
      let matches = [], level = 'none';
      if (!importedKey) { const d = detectDuplicate({ title: po.title || (rep && rep.title), thumbnail: images[0], images }, idx); matches = d.matches.filter((m) => !own.has(m.key)); level = matches.length ? d.level : 'none'; }
      const sell = applyProfit(cost, pct);
      matches = matches.map((m) => ({ ...m, ourPrice: m.price, cheaperAtSupplier: !!(m.price && sell && sell < m.price), saving: m.price && sell ? m.price - sell : 0, costBelowOurs: !!(m.price && cost && cost < m.price) }));
      const mapped = rep && rep.categories.map((c) => catMap[String(c.id)]).find((x) => x && x.banaCat);
      return {
        groupId: po.groupId, title: po.title || (rep && rep.title) || '', note: po.note, stock: prods.length ? prods.some((p) => p.stock !== false) : po.stock,
        repPid: rep ? rep.id : 0, designs: prods.map((p) => ({ id: p.id, title: p.title, cost: costOf(p), stock: p.stock, img: p.thumbnail || p.images[0] || '' })),
        images, cost, costMin: costs.length ? Math.min(...costs) : cost, costMax: costs.length ? Math.max(...costs) : cost, suggested: toInt(po.suggested) || (rep ? rep.suggested : 0), sell,
        categories: rep ? rep.categories : [], suggestedBanaCat: mapped ? mapped.banaCat : '',
        status: importedKey ? 'imported' : (matches.length ? 'on_site' : 'new'), importedKey, importedPid, dupLevel: level, matches,
        importable: !!rep && cost > 0,
      };
    });
    return { rows, hasMore: pg.hasMore, total: pg.total, page: pg.page != null ? pg.page : page, perPage };
  }
  /* সাইট থেকে শুধু মুছে ফেলা (সাপ্লায়ারের পণ্য ইনপুট না করে) — আগে ব্যাকআপ (না হলে মোছা হয় না), ৩০ দিন থাকে */
  async function removeSiteProduct({ src, key } = {}, by) {
    key = String(key || ''); if (!['products', 'bdProducts'].includes(src) || !/^[\w\-]{1,120}$/.test(key)) throw new HttpError(400, 'Bad site product reference');
    const p = await store.get(src + '/' + key); if (!p) throw new HttpError(404, 'Site product not found (already removed?)');
    await store.set(E('trash/' + now() + '_' + key), { src, key, at: now(), by, removed: true, product: p });
    if (src === 'bdProducts' && key.startsWith(BD_PREFIX)) await deleteImported({ pids: [toInt(key.slice(BD_PREFIX.length))] }, by); else await store.remove(src + '/' + key);
    idxMem = null; await log({ type: 'site-remove', by, src, key, name: p.name }); return { removed: true, name: p.name };
  }
  async function listFeed(a = {}) {
    const per = clamp(parseInt(a.perPage) || 20, 1, 40); let page = Math.max(1, parseInt(a.page) || 1);
    if (!a.skipImported) return feedPage({ ...a, page, perPage: per });
    const rows = []; let hasMore = true, total, hidden = 0, scanned = 0;                          // ইনপুট হয়ে যাওয়া পোস্ট বাদ দিয়ে পাতা পূর্ণ করা (সর্বোচ্চ ৬ পাতা স্ক্যান)
    while (rows.length < per && hasMore && scanned < 6) { const r = await feedPage({ ...a, page, perPage: per }); scanned++; total = r.total; hasMore = r.hasMore; for (const x of r.rows) { if (x.status === 'imported') hidden++; else rows.push(x); } page++; }
    return { rows, hasMore, total, hidden, nextPage: page, perPage: per };
  }
  /* সাইটের পুরনো পণ্য সরিয়ে সাপ্লায়ারেরটা বসানো: আগে নতুনটা সফলভাবে ইম্পোর্ট, তারপরেই পুরনোটা মোছা (ব্যর্থ হলে কিছুই হারায় না); মোছার আগে ব্যাকআপ */
  async function replaceOnSite({ items, targets } = {}, by) {
    const t = (Array.isArray(targets) ? targets : []).map((x) => ({ src: x && x.src, key: x && String(x.key || '') })).filter((x) => ['products', 'bdProducts'].includes(x.src) && /^[\w\-]{1,120}$/.test(x.key)).slice(0, 5);
    const it = Array.isArray(items) && items[0] ? items[0] : null;
    if (!t.length) throw new HttpError(400, 'No site product selected'); if (!it || !toInt(it.pid)) throw new HttpError(400, 'Supplier product missing');
    const old = []; for (const x of t) { const p = await store.get(x.src + '/' + x.key); if (p) old.push({ ...x, p }); }
    if (!old.length) throw new HttpError(404, 'Site product not found (already removed?)');
    const settings = await loadSettings(), names = new Set((await banaCategories()).map((c) => c.name)), catMap = await loadCatMap();
    const raw = { ...it, dupOk: true, active: true, banaCat: it.banaCat || (old[0].p && old[0].p.cat) || undefined };      // পুরনোটা যাচ্ছে বলে নতুনটা সঙ্গে সঙ্গে অ্যাক্টিভ; ক্যাটাগরি না বাছলে পুরনোটারটাই
    const r = await importOne(raw, { names, catMap, settings, by });
    if (r.result !== 'imported') { await log({ type: 'replace-failed', by, pid: raw.pid, result: r.result, reason: r.reason }); return { replaced: false, result: r, removed: [] }; }
    const removed = [];
    for (const x of old) {
      if (x.src === 'bdProducts' && x.key === r.key) continue;
      await store.set(E('trash/' + now() + '_' + x.key), { src: x.src, key: x.key, at: now(), by, replacedBy: r.key, product: x.p }).catch(() => {});
      if (x.src === 'bdProducts' && x.key.startsWith(BD_PREFIX)) await deleteImported({ pids: [toInt(x.key.slice(BD_PREFIX.length))] }, by);
      else await store.remove(x.src + '/' + x.key);
      removed.push({ src: x.src, key: x.key, name: x.p.name });
    }
    idxMem = null; await log({ type: 'replace', by, pid: raw.pid, newKey: r.key, removed }); return { replaced: true, result: r, removed };
  }
  async function productMedia(pid) {
    const np = await getProduct(pid); const md = await mediaFor(np, np.groupId);
    return { id: np.id, groupId: md.groupId, images: md.images, videos: md.videos, video: pickVideo(md.videos), groupPhotos: md.groupPhotos, description: txt(md.description, 300) };
  }
  function shapeOf(o, path = '', out = [], d = 0) {
    if (out.length > 400 || d > 8) return out;
    if (o === null || o === undefined) { out.push(path + ' = ' + o); return out; }
    if (typeof o === 'string') { out.push(path + ' = "' + o.replace(/\s+/g, ' ').slice(0, 90) + (o.length > 90 ? '…' : '') + '" (' + o.length + ' chars)'); return out; }
    if (typeof o !== 'object') { out.push(path + ' = ' + String(o)); return out; }
    if (Array.isArray(o)) { out.push(path + ' [array ' + o.length + ']'); o.slice(0, 3).forEach((x, i) => shapeOf(x, path + '[' + i + ']', out, d + 1)); return out; }
    for (const [k, v] of Object.entries(o)) shapeOf(v, path ? path + '.' + k : k, out, d + 1);
    return out;
  }
  async function inspect(pid) {       // অ্যাডমিন-অনলি ডায়াগনস্টিক: সাপ্লায়ারের আসল রেসপন্সের গঠন + সার্ভার কী বের করতে পারল
    pid = toInt(pid); if (!pid) throw new HttpError(400, 'product id required');
    const out = []; const raw = unwrap(await api('GET', '/products/' + pid)); const np = normProduct(raw);
    out.push('=== /products/' + pid + ' ===', ...shapeOf(raw), '--- সার্ভার যা বের করল: ছবি=' + np.images.length + ', ভিডিও=' + np.videos.length + ', groupId=' + np.groupId);
    if (np.groupId) { try { const pr = unwrap(await api('GET', '/posts/' + np.groupId)); out.push('', '=== /posts/' + np.groupId + ' ===', ...shapeOf(pr)); const po = await getPost(np.groupId); out.push('--- পোস্ট থেকে: ছবি=' + po.images.length + ', ভিডিও=' + po.videos.length); } catch (e) { out.push('/posts error: ' + String(e.message).slice(0, 120)); } }
    const md = await mediaFor(np, np.groupId); out.push('', '--- পোস্ট খোঁজা: ' + (md.groupId ? 'পাওয়া গেছে — group #' + md.groupId : 'এই পণ্যের কোনো পোস্ট পাওয়া যায়নি (সাপ্লায়ার শুধু ১টি ছবি দেয়)')); out.push('', '=== শেষ ফল (ইম্পোর্টে যা সেভ হবে) ===', 'ছবি: ' + md.images.length, ...md.images.slice(0, 20), 'ভিডিও: ' + (pickVideo(md.videos) || 'নেই'));
    return { text: out.join('\n') };
  }

  /* ───────── BANA ক্যাটাগরি ও ম্যাপিং ───────── */
  async function banaCategories() {
    const o = (await store.get('categories')) || {};
    return Object.entries(o).filter(([, c]) => c && typeof c.name === 'string' && c.name.trim()).map(([key, c]) => ({ key, name: c.name.trim(), parent: c.parent || '', gender: c.gender || '' })).sort((a, b) => a.name.localeCompare(b.name));
  }
  const loadCatMap = async () => (await store.get(E('catMap'))) || {};
  async function saveCatMap(map) {
    const names = new Set((await banaCategories()).map((c) => c.name)); const out = {};
    for (const [id, v] of Object.entries(map || {}).slice(0, 3000)) {
      const sid = String(toInt(id)); if (sid === '0') continue;
      if (v === null || (v && v.banaCat === '')) { out[sid] = null; continue; }
      const nm = txt(v && v.banaCat, 100); if (!names.has(nm)) throw new HttpError(400, 'BANA category does not exist: ' + nm);   // কখনো নতুন ক্যাটাগরি বানায় না
      out[sid] = { banaCat: nm, supplierName: txt(v.supplierName, 120), at: now() };
    }
    await store.update(E('catMap'), out); return loadCatMap();
  }
  function resolveCategory(np, item, catMap, names) {
    const want = item && item.banaCat ? txt(item.banaCat, 100) : '';
    if (want) return names.has(want) ? { cat: want, via: 'selected' } : { error: 'BANA category does not exist: ' + want };
    return { needCategory: true };   // ক্যাটাগরি নিজে নির্বাচন না করলে ইম্পোর্ট হবে না
  }

  /* ───────── পণ্য রেকর্ড তৈরি ───────── */
  const bdKeyOf = (pid) => BD_PREFIX + toInt(pid);
  function buildRecord({ np, cat, pct, manualPrice, title, description, images, active, settings, prev, groupId }) {
    const minVar = np.variants.map((v) => v.cost).filter((c) => c > 0).sort((a, b) => a - b)[0] || 0;
    const base = np.cost || minVar; const inQty = settings.sync.inStockQty;
    const computed = applyProfit(base, pct);
    const resellerPrice = manualPrice && manualPrice >= base ? toInt(manualPrice) : computed;
    const retail = retailPrice(np.suggested, resellerPrice);
    const imgs = (images && images.length ? images : np.images).filter((u) => /^https:\/\//i.test(u)).slice(0, 20);
    const opts = deriveOptions(np.variants), ts = (prev && prev.createdAt) || now();
    const vid = pickVideo(np.videos), vids = vidList(np.videos);
    return clean({
      id: bdKeyOf(np.id), productId: String(np.id), sku: np.sku || ('BD' + np.id), name: txt(title || np.title, 150), price: retail, resellerPrice, marketPrice: retail,
      images: imgs, img: imgs[0] || '', desc: txt(description != null ? description : (np.description || np.note), 8000), sizes: opts.sizes, colors: opts.colors, tags: [], cat, gender: (prev && prev.gender) || 'both',
      stock: np.stock === false ? 0 : inQty, stockKnown: false, supplierInStock: np.stock,
      resellEnabled: true, resellOnly: true, active: active !== false,
      product_source: 'bangladesh_api', reseller_only: true, intl: false,
      variants: np.variants.map((v) => ({ vid: v.vid, unit: v.unit, attribute: v.attribute, stock: v.stock, price: applyProfit(v.cost || base, pct) })),
      ...(vid ? { videoUrl: vid } : {}), ...(vids.length > 1 ? { videoUrls: vids } : {}),
      source: { supplierId: PROVIDER, supplierProductId: String(np.id), ...(groupId ? { groupId: String(groupId) } : {}) },
      timestamp: ts, createdAt: ts, updatedAt: new Date(now()).toISOString(),
    });
  }
  const buildMeta = ({ np, pct, manualPrice, groupId, cat, prev }) => clean({
    pid: np.id, bdKey: bdKeyOf(np.id), groupId: groupId || (prev && prev.groupId) || null, cost: np.cost, suggested: np.suggested,
    variantCosts: Object.fromEntries(np.variants.map((v) => [String(v.vid), v.cost])), pctOverride: prev && validPct(prev.pctOverride) ? prev.pctOverride : (pct !== undefined && pct !== null ? pct : null),
    manualPrice: manualPrice || (prev && prev.manualPrice) || null, supplierInStock: np.stock, supplierAvailable: true, supplierCats: np.categories.map((c) => c.id), cat,
    importedAt: (prev && prev.importedAt) || now(), updatedAt: now(), lastSeenAt: now(),
  });
  /* ───────── নরমাল সাইটের কপি (products/*) ─────────
     দাম = রিসেলার দাম + normal.flat টাকা। serverState/dbz/normal/{pid} = আমাদের বানানো কপির কী।
     ডুপ্লিকেট রোধ: ম্যাপ → source আইডি → SKU → হুবহু নাম। */
  // সাব-ক্যাটাগরি → মূল ক্যাটাগরি। একই নাম একাধিক মূলের নিচে থাকলে নিজের নামেই আলাদা সারি থাকে।
  async function normalRates() {
    const list = Object.entries((await store.get('categories')) || {}).map(([key, c]) => ({ key, ...c })).filter((c) => typeof c.name === 'string' && c.name.trim());
    const low = (v) => String(v || '').trim().toLowerCase();
    const up = (c, seen = new Set()) => {
      const ref = c.parent || c.parentKey || c.parentId; if (!ref || seen.has(c.key)) return c.name.trim(); seen.add(c.key);
      const p = list.find((x) => x.key === ref || low(x.name) === low(ref)); return p ? up(p, seen) : String(ref).trim();
    };
    const mainOf = (cat) => { const roots = [...new Set(list.filter((c) => low(c.name) === low(cat)).map((c) => up(c)))]; return roots.length === 1 ? roots[0] : String(cat || '').trim() || 'ক্যাটাগরি ছাড়া'; };
    const saved = (await store.get(E('normalCats'))) || [];
    const own = new Map(Object.values(saved).map((r) => [low(r.name), r.flat]));
    const mains = list.filter((c) => !(c.parent || c.parentKey || c.parentId)).map((c) => c.name.trim());
    return { mainOf, mains, own: (name) => own.get(low(name)) };
  }
  async function setCatFlat(name, flat) {
    const cat = txt(name, 100); if (!cat) return;
    if (flat !== '' && flat != null && !validFlat(flat)) throw new HttpError(400, 'Flat amount must be between 0 and 100000 BDT');
    const rows = Object.values((await store.get(E('normalCats'))) || {}).filter((r) => r.name.toLowerCase() !== cat.toLowerCase());
    if (flat !== '' && flat != null) rows.push({ name: cat, flat: Math.round(Number(flat)) });
    await store.set(E('normalCats'), rows);
  }
  async function normalSummary() {
    const st = await loadSettings(), rates = await normalRates(), idx = await normalIndex();
    const map = (await store.get(E('normal'))) || {}, products = (await store.get('products')) || {};
    const rows = new Map(), row = (name) => { if (!rows.has(name)) rows.set(name, { name, total: 0, onNormal: 0, manual: 0, flat: rates.own(name) ?? null }); return rows.get(name); };
    rates.mains.forEach(row);
    let total = 0, onNormal = 0, manual = 0;
    for (const [k, rec] of Object.entries((await store.get('bdProducts')) || {})) {
      const pid = toInt(k.slice(BD_PREFIX.length)), r = row(rates.mainOf(rec.cat)); total++; r.total++;
      if ((map[pid] && products[map[pid]]) || idx.own.has(String(pid))) { onNormal++; r.onNormal++; }
      else if (idx.ext.has(String(pid)) || (rec.sku && idx.sku.has(String(rec.sku).trim().toLowerCase()))) { manual++; r.manual++; }
    }
    return { total, onNormal, manual, flat: st.normal.flat, cats: [...rows.values()].filter((r) => r.total) };
  }
  async function normalIndex() {
    const idx = { own: new Map(), ext: new Map(), sku: new Map(), names: new Set() };
    for (const [key, p] of Object.entries((await store.get('products')) || {})) {
      if (!p || p.intl) continue; const src = p.source || {};
      if (src.supplierId === 'dbz-normal') { idx.own.set(String(src.supplierProductId), key); continue; }
      if (src.supplierId === PROVIDER && src.supplierProductId) idx.ext.set(String(src.supplierProductId), key);
      if (p.sku) idx.sku.set(String(p.sku).trim().toLowerCase(), key);
      if (p.name) idx.names.add(normName(p.name));
    }
    return idx;
  }
  async function mirrorNormal(pids, { create = false, settings } = {}) {
    const st = settings || await loadSettings(), out = { created: 0, updated: 0, removed: 0, skipped: 0 };
    let idx = null;
    const rates = await normalRates();
    for (const pid of (pids || []).map(toInt).filter(Boolean)) {
      let key = await store.get(E('normal/' + pid));
      if (!key && !create) continue;
      const rec = await store.get('bdProducts/' + bdKeyOf(pid));
      if (!rec) { if (key) { await store.remove('products/' + key); await store.remove(E('normal/' + pid)); out.removed++; } continue; }
      const amt = rates.own(rates.mainOf(rec.cat)) ?? st.normal.flat;
      if (!validFlat(amt) || !(toInt(rec.resellerPrice) > 0)) { out.skipped++; continue; }
      const add = Math.round(Number(amt)), at = new Date(now()).toISOString();
      const price = toInt(rec.resellerPrice) + add;
      const variants = (rec.variants || []).map((v) => ({ ...v, price: (toInt(v.price) || toInt(rec.resellerPrice)) + add }));
      let cur = key ? await store.get('products/' + key) : null;
      if (!cur && !create) continue;
      if (!cur) {
        idx = idx || (await normalIndex());
        const own = idx.own.get(String(pid));
        if (own) { key = own; cur = await store.get('products/' + own); await store.set(E('normal/' + pid), own); }
        else {
          // হাতে তোলা একই পণ্য: শুধু দাম বদলায়; ম্যাপে রাখা হয় না, তাই কখনো মোছা হবে না
          const hit = idx.ext.get(String(pid)) || (rec.sku && idx.sku.get(String(rec.sku).trim().toLowerCase()));
          if (hit) { await store.update('products/' + hit, { price, updatedAt: at }); out.updated++; continue; }
          if (idx.names.has(normName(rec.name))) { out.skipped++; continue; }
        }
      }
      if (!key) key = (await store.transaction(E('normal/' + pid), (v) => v || newKey('products'))).value;
      const f = {
        name: rec.name, price, cat: rec.cat || '', images: rec.images || [], img: rec.img || '', desc: rec.desc || '',
        sizes: rec.sizes || [], colors: rec.colors || [], stock: N(rec.stock), active: rec.active !== false, videoUrl: rec.videoUrl || null, videoUrls: rec.videoUrls || null,
        variants, updatedAt: at,
      };
      if (cur) { await store.update('products/' + key, f); out.updated++; }
      else {
        await store.set('products/' + key, clean({ ...f, videoUrl: f.videoUrl || undefined, videoUrls: f.videoUrls || undefined, sku: rec.sku || '', gender: rec.gender || 'both', tags: [], intl: false, resellEnabled: false, resellOnly: false, resellerPrice: 0, marketPrice: 0, timestamp: now(), createdAt: now(), source: { supplierId: 'dbz-normal', supplierProductId: String(pid) } }));
        out.created++;
      }
    }
    return out;
  }
  // স্বয়ংক্রিয় অনুসরণ: শুধু আগে পাঠানো কপি; ব্যর্থ হলেও মূল রিসেলিং কাজ আটকায় না
  async function mirrorSafe(pids) {
    try {
      const map = (await store.get(E('normal'))) || {}, ids = (pids || []).map(toInt).filter((p) => map[p]);
      if (ids.length) await mirrorNormal(ids);
    } catch (e) { slog('error', 'dbz-normal', { err: String(e.message).slice(0, 120) }); }
  }
  async function publishNormal({ flat, pids, cat, amount } = {}, by) {
    if (flat != null && flat !== '') await saveSettings({ normal: { flat } });
    if (cat && amount !== undefined) await setCatFlat(cat, amount);
    const st = await loadSettings(), rates = await normalRates(), bd = (await store.get('bdProducts')) || {};
    let all = Array.isArray(pids) && pids.length ? pids : Object.keys(bd).map((k) => toInt(k.slice(BD_PREFIX.length)));
    if (cat) all = all.filter((p) => bd[bdKeyOf(toInt(p))] && rates.mainOf(bd[bdKeyOf(toInt(p))].cat) === cat);
    const out = await mirrorNormal(all, { create: true, settings: st });
    idxMem = null; await log({ type: 'normal-publish', by, cat: cat || 'all', ...out }); return { ok: true, ...out };
  }
  async function unpublishNormal({ pids, all } = {}, by) {
    const map = (await store.get(E('normal'))) || {}; let n = 0;
    for (const pid of (all ? Object.keys(map) : (pids || [])).map(toInt).filter(Boolean)) {
      if (!map[pid]) continue; await store.remove('products/' + map[pid]); await store.remove(E('normal/' + pid)); n++;
    }
    if (all) for (const [key, p] of Object.entries((await store.get('products')) || {})) if (p && p.source && p.source.supplierId === 'dbz-normal') { await store.remove('products/' + key); n++; }
    idxMem = null; await log({ type: 'normal-remove', by, count: n }); return { ok: true, removed: n };
  }
  async function getIndex(force) {
    if (!force && idxMem && now() - idxMem.at < 60e3) return idxMem.idx;
    const [p, b] = await Promise.all([store.get('products'), store.get('bdProducts')]);
    idxMem = { at: now(), idx: buildIndex(p, b) }; return idxMem.idx;   // bdProducts সহ: একই পণ্য/পোস্ট দ্বিতীয়বার ইনপুট হবে না (আলাদা ডিজাইন হলে অ্যাডমিন 'আলাদা পণ্য' বোতামে ওভাররাইড করবে)
  }

  /* ───────── ইম্পোর্ট ───────── */
  async function importOne(raw, { names, catMap, settings, by, np: pre }) {
    const pid = toInt(raw && raw.pid); if (!pid) return { pid: raw && raw.pid, result: 'failed', reason: 'invalid product id' };
    let link = await store.get(E('links/' + pid));
    if (link && !linkOk(pid, link, new Set(Object.keys(await readBd())))) { await store.remove(E('links/' + pid)).catch(() => {}); link = null; }   // পুরনো মৃত রেকর্ড — মুছে নতুন করে ইম্পোর্ট
    if (link) return { pid, result: 'skipped', reason: 'already_linked', key: link.key };
    const review = await store.get(E('dupReview/' + pid));
    if (review && ['skipped', 'confirmed', 'linked'].includes(review.status)) return { pid, result: 'skipped', reason: 'duplicate_' + review.status };
    let np; try { np = pre || await getProduct(pid); } catch (e) { return { pid, result: 'failed', reason: String(e.message).slice(0, 160) }; }
    const sepOk = raw.separate === true || (review && review.status === 'separate');          // অ্যাডমিন স্পষ্টভাবে 'আলাদা পণ্য' বললে তবেই ডুপ্লিকেট-গার্ড বাইপাস
    const gid0 = raw.groupId ? toInt(raw.groupId) : (np.groupId || null);
    if (gid0 && !sepOk) { let rep0 = await store.get(E('groupRep/' + gid0)); if (rep0 && toInt(rep0.pid) !== pid && !(await store.get('bdProducts/' + rep0.key + '/name'))) { await store.remove(E('groupRep/' + gid0)).catch(() => {}); rep0 = null; } if (rep0 && toInt(rep0.pid) !== pid) return { pid, result: 'skipped', reason: 'post_already_imported', groupId: gid0, repPid: toInt(rep0.pid), key: rep0.key, title: np.title }; }
    if (!sepOk && raw.dupOk !== true) {
      const d = detectDuplicate(np, await getIndex());
      if (d.level !== 'none') {
        return { pid, result: 'duplicate', level: d.level, title: np.title, matches: d.matches };
      }
    }
    const rc = resolveCategory(np, raw, catMap, names);
    if (rc.error) return { pid, result: 'failed', reason: rc.error };
    if (rc.needCategory) return { pid, result: 'needs_category', title: np.title, supplierCategories: np.categories };
    const base = np.cost || np.variants.map((v) => v.cost).filter((c) => c > 0).sort((a, b) => a - b)[0] || 0;
    if (!(base > 0)) return { pid, result: 'failed', reason: 'supplier price missing' };
    let pct = raw.pctOverride === undefined || raw.pctOverride === null || raw.pctOverride === '' ? null : raw.pctOverride;
    if (pct !== null && !validPct(pct)) return { pid, result: 'failed', reason: 'invalid profit percentage' }; if (pct !== null) pct = Number(pct);
    const eff = pct !== null ? pct : N(settings.pricing.globalPct);
    let manual = raw.sellPrice ? toInt(raw.sellPrice) : 0;
    if (manual && manual < base) return { pid, result: 'failed', reason: 'selling price (৳' + manual + ') is below supplier cost (৳' + base + ')' };
    const claim = await store.transaction(E('links/' + pid), (cur) => (cur ? undefined : { state: 'importing', at: now() }));   // একই supplier product একবারই
    if (!claim.committed) return { pid, result: 'skipped', reason: 'already_linked' };
    const key = bdKeyOf(pid); let claimedGroup = null;
    try {
      let groupId = raw.groupId ? toInt(raw.groupId) : (np.groupId || null);
      const md = await mediaFor(np, groupId); groupId = groupId || md.groupId || null;
      if (groupId && !sepOk) { const rp = await store.get(E('groupRep/' + groupId)); if (rp && toInt(rp.pid) !== pid && !(await store.get('bdProducts/' + rp.key + '/name'))) await store.remove(E('groupRep/' + groupId)).catch(() => {});   // পোস্টের জন্য একটাই প্রতিনিধি পণ্য (ট্রানজাকশন — একসাথে ৫টা চাপলেও ১টাই ঢুকবে)
        const gc = await store.transaction(E('groupRep/' + groupId), (cur) => (cur && toInt(cur.pid) !== pid ? undefined : { pid, key, at: now(), title: txt(np.title, 120) }));
        if (!gc.committed) { await store.remove(E('links/' + pid)).catch(() => {}); const rep1 = (await store.get(E('groupRep/' + groupId))) || {}; return { pid, result: 'skipped', reason: 'post_already_imported', groupId, repPid: toInt(rep1.pid), key: rep1.key, title: np.title }; }
        claimedGroup = groupId;
      }
      const extraImgs = Array.isArray(raw.extraImages) ? raw.extraImages : (md.groupPhotos || []);   // পোস্টের সব ডিজাইনের ছবি একটাই পণ্যের গ্যালারিতে
      md.images = [...new Set([...md.images, ...extraImgs.filter((u) => typeof u === 'string' && /^https:\/\//i.test(u))])].slice(0, 20); const npm = { ...np, images: md.images, videos: md.videos, description: np.description || md.description };
      const rec = buildRecord({ np: npm, cat: rc.cat, pct: eff, manualPrice: manual, title: raw.title, description: raw.description, images: Array.isArray(raw.dropImages) ? md.images.filter((u) => !raw.dropImages.includes(u)) : null, active: raw.active === true, settings, groupId });
      const meta = buildMeta({ np, pct, manualPrice: manual, groupId, cat: rc.cat });
      await store.set('bdProducts/' + key, rec); await store.set(E('meta/' + pid), meta); if (review) await store.remove(E('dupReview/' + pid)).catch(() => {});
      if (groupId) await store.set(E('groups/' + groupId + '/' + pid), true);
      await store.set(E('links/' + pid), { kind: 'bd', key, groupId, at: now() });
      if (rc.via === 'selected' && raw.rememberCategory && np.categories[0]) await store.update(E('catMap'), { [String(np.categories[0].id)]: { banaCat: rc.cat, supplierName: np.categories[0].name, at: now() } });
      if (raw.toNormal === true || (raw.toNormal === undefined && settings.normal.enabled)) await mirrorNormal([pid], { create: true, settings }).catch((e) => slog('error', 'dbz-normal', { pid, err: String(e.message).slice(0, 120) }));   // ব্যর্থ হলেও রিসেলার ইনপুট থাকে
      idxMem = null; return { pid, result: 'imported', key, title: rec.name, sellPrice: rec.resellerPrice };
    } catch (e) {
      if (claimedGroup) await store.remove(E('groupRep/' + claimedGroup)).catch(() => {});
      await store.remove(E('links/' + pid)).catch(() => {}); await store.remove('bdProducts/' + key).catch(() => {}); await store.remove(E('meta/' + pid)).catch(() => {});
      return { pid, result: 'failed', reason: String(e.message).slice(0, 160) };
    }
  }
  async function importItems(items, by) {
    if (!Array.isArray(items) || !items.length || items.length > 60) throw new HttpError(400, 'items: 1–60 per request');
    const settings = await loadSettings(), names = new Set((await banaCategories()).map((c) => c.name)), catMap = await loadCatMap();
    const results = []; for (const it of items) results.push(await importOne(it || {}, { names, catMap, settings, by }));
    const rep = report(results); await log({ type: 'import', by, ...rep.counts }); return rep;
  }
  const report = (results) => ({ results, counts: { total: results.length, imported: results.filter((r) => r.result === 'imported').length, duplicates: results.filter((r) => r.result === 'duplicate').length, skipped: results.filter((r) => r.result === 'skipped').length, failed: results.filter((r) => r.result === 'failed').length, needsCategory: results.filter((r) => r.result === 'needs_category').length } });
  // সব পণ্য ইম্পোর্ট: ব্যাকগ্রাউন্ড জব; শুধু ক্যাটাগরি ম্যাপ করা (বা banaCat দেওয়া) পণ্য আসে; বাকিরা রিপোর্টে "ক্যাটাগরি দরকার"
  async function startImportAll({ categoryId, search, banaCat, max = 500 }, by) {
    if (running.import) throw new HttpError(409, 'An import is already running');
    running.import = true; const job = { state: 'running', startedAt: now(), by, total: 0, done: 0, imported: 0, duplicates: 0, skipped: 0, failed: 0, needsCategory: 0 };
    await store.set(E('jobs/import'), job);
    (async () => {
      try {
        const settings = await loadSettings(), names = new Set((await banaCategories()).map((c) => c.name)), catMap = await loadCatMap(); const cap = clamp(parseInt(max) || 500, 1, 5000);
        for (let page = 1; job.done < cap; page++) {
          const pg = await listProducts({ page, perPage: 100, search, categoryId }); if (!pg.rows.length) break; job.total = Math.max(job.total, job.done + pg.rows.length);
          for (const np of pg.rows) {
            if (job.done >= cap) break;
            const r = await importOne({ pid: np.id, banaCat }, { names, catMap, settings, by, np }); job.done++;
            if (r.result === 'imported') job.imported++; else if (r.result === 'duplicate') job.duplicates++; else if (r.result === 'skipped') job.skipped++; else if (r.result === 'needs_category') job.needsCategory++; else job.failed++;
            if (job.done % 10 === 0) await store.set(E('jobs/import'), { ...job });
          }
          if (!pg.hasMore) break;
        }
        job.state = 'done';
      } catch (e) { job.state = 'error'; job.error = String(e.message).slice(0, 200); }
      job.finishedAt = now(); await store.set(E('jobs/import'), job); await log({ type: 'import-all', by, ...job }); running.import = false;
    })().catch(() => { running.import = false; });
    return job;
  }
  const jobs = async () => ({ import: (await store.get(E('jobs/import'))) || null });

  /* ───────── ইম্পোর্ট করা পণ্যের ছবি: বদলানো ও ভাঙা লিংক শনাক্ত ───────── */
  // শুধু সর্বজনীন https ঠিকানা: লোকাল/প্রাইভেট ঠিকানায় সার্ভার থেকে অনুরোধ যেতে দেয় না (SSRF ঠেকানো)
  function safeImgUrl(u) {
    const s = String(u == null ? '' : u).trim();
    if (!s || s.length > 1000 || /\s/.test(s) || !/^https:\/\//i.test(s)) return false;
    let x; try { x = new URL(s); } catch { return false; }
    const h = x.hostname.toLowerCase();
    if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || h.includes(':') || /^[\d.]+$/.test(h)) return false;
    return true;
  }
  // ছবির লিংক কাজ করছে কিনা: আগে HEAD, সার্ভার HEAD না নিলে GET; content-type ছবি না হলে ভাঙা ধরা হয়
  async function probeImg(url) {
    if (!safeImgUrl(url)) return { ok: false, status: 0 };
    const hit = (method) => fetchImpl(url, { method, redirect: 'follow', signal: AbortSignal.timeout(7000), headers: { 'User-Agent': 'DailyDealImageCheck/1.0' } });
    const drop = (r) => { try { if (r && r.body && r.body.cancel) r.body.cancel(); } catch { /* ignore */ } };
    try {
      let r = await hit('HEAD');
      if ([403, 405, 501].includes(r.status)) { drop(r); r = await hit('GET'); }
      const type = (r.headers && r.headers.get && r.headers.get('content-type')) || '';
      drop(r);
      return { ok: r.status >= 200 && r.status < 300 && (!type || /^image\//i.test(type)), status: r.status };
    } catch { return { ok: false, status: 0 }; }
  }
  // একটি ইম্পোর্ট করা পণ্যের ছবি বদলানো (নতুন লিংক; একাধিক হলে প্রথমটি মূল ছবি)
  async function setImportedImages(pid, { images, img } = {}, by) {
    pid = toInt(pid);
    const key = bdKeyOf(pid);
    const rec = await store.get('bdProducts/' + key);
    if (!rec) throw new HttpError(404, 'Imported product not found');
    const raw = Array.isArray(images) ? images : (img ? [img] : []);
    const list = [...new Set(raw.map((u) => String(u == null ? '' : u).trim()).filter(Boolean))];
    if (!list.length) throw new HttpError(400, 'কমপক্ষে একটি ছবির লিংক দিন');
    if (list.length > 20) throw new HttpError(400, 'সর্বোচ্চ ২০টি ছবি দেওয়া যাবে');
    if (!list.every(safeImgUrl)) throw new HttpError(400, 'ছবির লিংক অবশ্যই সর্বজনীন https ঠিকানা হতে হবে');
    await store.update('bdProducts/' + key, { images: list, img: list[0], imgUpdatedAt: new Date(now()).toISOString() }); await mirrorSafe([pid]);
    await store.remove(E('imgCheck/' + pid)).catch(() => {});
    dirty(); idxMem = null;
    await log({ type: 'imported-image', by, pid, count: list.length });
    return { pid, images: list, img: list[0] };
  }
  // ভাঙা ছবি শনাক্ত: একবারে সর্বোচ্চ limit টি, ৬টি করে সমান্তরাল; ফল serverState/dbz/imgCheck/<pid>-এ
  async function checkImages({ pids = null, limit = 60 } = {}, by) {
    const lim = clamp(parseInt(limit, 10) || 60, 1, 150);
    const bd = (await readBd()) || {};
    const want = Array.isArray(pids) && pids.length ? new Set(pids.map((p) => toInt(p))) : null;
    const keys = Object.keys(bd).filter((k) => bd[k] && typeof bd[k].img === 'string' && bd[k].img && (!want || want.has(toInt(String(k).slice(BD_PREFIX.length)))));
    const batch = keys.slice(0, lim);
    const results = {};
    let ok = 0, broken = 0;
    for (let i = 0; i < batch.length; i += 6) {
      await Promise.all(batch.slice(i, i + 6).map(async (k) => {
        const pid = toInt(String(k).slice(BD_PREFIX.length));
        const r = await probeImg(bd[k].img);
        results[pid] = { ok: r.ok, status: r.status, at: now() };
        if (r.ok) ok++; else broken++;
      }));
    }
    if (Object.keys(results).length) await store.update(E('imgCheck'), results);
    await log({ type: 'img-check', by, checked: batch.length, broken });
    return { checked: batch.length, ok, broken, left: Math.max(0, keys.length - batch.length) };
  }

  /* ───────── ইম্পোর্ট করা পণ্য ───────── */
  async function listImported({ page = 1, size = 30, q = '', filter = '', cat = '' } = {}) {
    const [bd, m] = await Promise.all([readBd(), readMeta()]);
    const all = Object.entries(bd || {}).filter(([, p]) => p).map(([key, p]) => { const pid = toInt(String(key).slice(BD_PREFIX.length)); const mt = m[pid] || {}; return { key, pid, name: p.name, img: p.img, cat: p.cat, videoUrl: p.videoUrl || '', imgCount: (p.images || []).length, active: p.active !== false, resellerPrice: p.resellerPrice, price: p.price, cost: mt.cost || 0, suggested: mt.suggested || 0, pctOverride: mt.pctOverride ?? null, manualPrice: mt.manualPrice || null, supplierInStock: mt.supplierInStock, supplierAvailable: mt.supplierAvailable !== false, variants: (p.variants || []).length, updatedAt: p.updatedAt }; });
    const cn = (c) => String(c || '').trim().toLowerCase(), NONE = '__none';
    const cats = {}; for (const r of all) { const c = String(r.cat || '').trim() || NONE; cats[c] = (cats[c] || 0) + 1; }            // ক্যাটাগরি-ভিত্তিক গণনা (ড্রপডাউনে দেখানোর জন্য)
    let rows = all; const s = normName(q); if (s) rows = rows.filter((r) => normName(r.name).includes(s) || String(r.pid) === s);
    if (cat) rows = cat === NONE ? rows.filter((r) => !String(r.cat || '').trim()) : rows.filter((r) => cn(r.cat) === cn(cat));
    const imgChk = (await store.get(E('imgCheck'))) || {};
    const noImg = (r) => !r.img && !r.imgCount;
    const isBroken = (r) => !!imgChk[r.pid] && imgChk[r.pid].ok === false;
    const isOutR = (r) => r.supplierInStock === false || !r.supplierAvailable;
    const counts = { all: rows.length, new: rows.filter((r) => !r.active).length, active: rows.filter((r) => r.active).length, out: rows.filter(isOutR).length, override: rows.filter((r) => r.pctOverride !== null).length, noimg: rows.filter(noImg).length, broken: rows.filter(isBroken).length };   // ট্যাব-সংখ্যা: বর্তমান সার্চ/ক্যাটাগরির ভেতরে
    if (filter === 'out') rows = rows.filter(isOutR); else if (filter === 'override') rows = rows.filter((r) => r.pctOverride !== null); else if (filter === 'new') rows = rows.filter((r) => !r.active); else if (filter === 'active') rows = rows.filter((r) => r.active);
    if (filter === 'noimg') rows = rows.filter(noImg); else if (filter === 'broken') rows = rows.filter(isBroken);
    rows.sort((a, b) => N(b.pid) - N(a.pid)); size = clamp(parseInt(size) || 30, 1, 500); page = clamp(parseInt(page) || 1, 1, 10000);
    return { total: rows.length, page, size, counts, cats, rows: rows.slice((page - 1) * size, page * size) };
  }
  async function annotate(rows) {                                             // ক্যাটালগ সারিতে ইম্পোর্ট-স্ট্যাটাস, দাম প্রিভিউ ও ডুপ্লিকেট সতর্কতা
    const live = new Set(Object.keys(await readBd())), st = await loadSettings(), links = (await store.get(E('links'))) || {}, rev = (await store.get(E('dupReview'))) || {}, catMap = await loadCatMap(), idx = await getIndex(), gr = (await store.get(E('groupRep'))) || {};
    return rows.map((np) => {
      const l = linkOk(np.id, links[np.id], live) ? links[np.id] : null, base = np.cost || np.variants.map((v) => v.cost).filter((c) => c > 0).sort((a, b) => a - b)[0] || 0, rv = rev[np.id];
      const rep = np.groupId && repOk(gr[np.groupId], live) && gr[np.groupId], postDup = !!(rep && toInt(rep.pid) !== np.id && !l && !(rv && rv.status === 'separate'));
      const dup = postDup ? { level: 'confirmed', matches: [{ key: rep.key, src: 'bdProducts', name: rep.title || '', why: ['same_post'] }] } : ((l || (rv && rv.status === 'separate')) ? null : detectDuplicate(np, idx)), mapped = np.categories.map((c) => catMap[String(c.id)]).find((x) => x && x.banaCat);
      return { ...np, importStatus: l ? (l.kind === 'bd' ? 'imported' : 'linked') : (dup && dup.level !== 'none' ? 'on_site' : 'not_imported'), bdKey: l && l.key || null, postImported: postDup, repPid: postDup ? toInt(rep.pid) : null, dupLevel: dup ? dup.level : 'none', dupMatches: dup ? dup.matches : [], suggestedBanaCat: mapped ? mapped.banaCat : '', pricing: { cost: base, globalPct: st.pricing.globalPct, sell: applyProfit(base, st.pricing.globalPct) } };
    });
  }

  /* ───────── প্রফিট ম্যানেজমেন্ট ───────── */
  async function recomputeOne(pid, settings, { force = false } = {}) {
    const [meta, key] = [await store.get(E('meta/' + pid)), bdKeyOf(pid)]; if (!meta) return null;
    const rec = await store.get('bdProducts/' + key); if (!rec) return null;
    if (force) meta.pctOverride = null;
    const pct = effectivePct(meta, settings), base = meta.cost || Math.min(...Object.values(meta.variantCosts || {}).filter((c) => c > 0), Infinity);
    let manual = meta.manualPrice && meta.manualPrice >= base ? meta.manualPrice : null;                       // কস্টের নিচে নেমে গেলে ম্যানুয়াল দাম বাতিল
    if (force) manual = null;
    const sell = manual || applyProfit(base, pct);
    const variants = (rec.variants || []).map((v) => ({ ...v, price: applyProfit((meta.variantCosts || {})[String(v.vid)] || base, pct) }));
    const upd = { resellerPrice: sell, price: retailPrice(meta.suggested, sell), marketPrice: retailPrice(meta.suggested, sell), variants, updatedAt: new Date(now()).toISOString() };
    return { key, pid, sell, pct, old: rec.resellerPrice, upd, meta: { ...meta, manualPrice: manual } };
  }
  async function pricingPreview({ scope = 'all', pids = [], globalPct, limit = 100 } = {}) {
    const st = await loadSettings(); const s2 = globalPct != null && validPct(globalPct) ? deepMerge(st, { pricing: { globalPct: Number(globalPct) } }) : st;
    const metas = (await store.get(E('meta'))) || {}; const ids = scope === 'selected' ? pids.map(toInt).filter(Boolean) : Object.keys(metas).map(toInt);
    const rows = []; let changed = 0;
    for (const pid of ids) { const r = await recomputeOne(pid, s2); if (!r) continue; if (N(r.old) !== r.sell) changed++; if (rows.length < clamp(limit, 1, 500)) rows.push({ pid, key: r.key, name: (await store.get('bdProducts/' + r.key + '/name')) || '', cost: r.meta.cost, pct: r.pct, oldPrice: r.old, newPrice: r.sell, overridden: validPct(r.meta.pctOverride) }); }
    return { globalPct: s2.pricing.globalPct, total: ids.length, changed, rows };
  }
  // scope: 'all' = সব ইম্পোর্ট করা (পণ্যভিত্তিক ওভাররাইড অপরিবর্তিত, resetOverrides:true দিলে মুছে যায়); 'selected' = বাছাই করা
  async function applyPricing({ scope = 'all', pids = [], globalPct, resetOverrides = false } = {}, by) {
    if (globalPct != null) { if (!validPct(globalPct)) throw new HttpError(400, 'Invalid profit percentage'); await saveSettings({ pricing: { globalPct } }); }
    const st = await loadSettings(), metas = (await store.get(E('meta'))) || {};
    const ids = scope === 'selected' ? pids.map(toInt).filter((p) => metas[p]) : Object.keys(metas).map(toInt);
    if (scope === 'selected' && !ids.length) throw new HttpError(400, 'No imported products selected');
    let n = 0; const batch = {}, mbatch = {};
    for (const pid of ids) {
      const r = await recomputeOne(pid, st, { force: resetOverrides && scope === 'all' }); if (!r) continue;
      for (const [k, v] of Object.entries(r.upd)) batch[`${r.key}/${k}`] = v; mbatch[`${pid}/pctOverride`] = r.meta.pctOverride ?? null; mbatch[`${pid}/manualPrice`] = r.meta.manualPrice ?? null; n++;
      if (n % 200 === 0) { await store.update('bdProducts', batch); await store.update(E('meta'), mbatch); for (const k of Object.keys(batch)) delete batch[k]; for (const k of Object.keys(mbatch)) delete mbatch[k]; }
    }
    if (Object.keys(batch).length) { await store.update('bdProducts', batch); await store.update(E('meta'), mbatch); }
    await mirrorSafe(ids);
    await log({ type: 'pricing-apply', by, scope, count: n, globalPct: st.pricing.globalPct, resetOverrides: !!resetOverrides }); return { ok: true, updated: n, globalPct: st.pricing.globalPct };
  }
  async function setProductPricing(pid, { pctOverride, sellPrice }, by) {
    pid = toInt(pid); const meta = await store.get(E('meta/' + pid)); if (!meta) throw new HttpError(404, 'Imported product not found');
    const base = meta.cost || Math.min(...Object.values(meta.variantCosts || {}).filter((c) => c > 0), Infinity);
    if (pctOverride !== undefined) { if (pctOverride !== null && !validPct(pctOverride)) throw new HttpError(400, 'Invalid profit percentage'); meta.pctOverride = pctOverride === null ? null : Number(pctOverride); }
    if (sellPrice !== undefined) { if (sellPrice === null || sellPrice === '') meta.manualPrice = null; else { const sp = toInt(sellPrice); if (sp < base) throw new HttpError(422, `Selling price (৳${sp}) cannot be below supplier cost (৳${base})`); meta.manualPrice = sp; } }
    await store.set(E('meta/' + pid), meta); const st = await loadSettings(); const r = await recomputeOne(pid, st);
    const batch = {}; for (const [k, v] of Object.entries(r.upd)) batch[`${r.key}/${k}`] = v; await store.update('bdProducts', batch);
    await mirrorSafe([pid]);
    await log({ type: 'pricing-product', by, pid, pctOverride: meta.pctOverride, manualPrice: meta.manualPrice }); return { ok: true, sell: r.sell, pct: r.pct };
  }
  async function editImported(pid, { name, cat, sellPrice, videoUrl } = {}, by) {
    pid = toInt(pid); const key = bdKeyOf(pid), rec = await store.get('bdProducts/' + key); if (!rec) throw new HttpError(404, 'Imported product not found');
    const upd = {};
    if (name !== undefined) { const n = txt(name, 150); if (!n) throw new HttpError(400, 'Name cannot be empty'); upd.name = n; }
    if (cat !== undefined && cat !== '') { const names = new Set((await banaCategories()).map((c) => c.name)); if (!names.has(txt(cat, 100))) throw new HttpError(400, 'BANA category does not exist'); upd.cat = txt(cat, 100); }
    let vurl;
    if (videoUrl !== undefined) {
      const v = String(videoUrl || '').trim();
      if (!v) vurl = null; else { const id = ytIdOf(v); if (id) vurl = 'https://www.youtube.com/watch?v=' + id; else if (/^https:\/\/\S+\.(mp4|webm|mov)(\?\S*)?$/i.test(v)) vurl = v; else throw new HttpError(400, 'Video link must be a YouTube link (or a direct https .mp4/.webm)'); }
    }
    if (vurl) { upd.videoUrl = vurl; upd.videoUrls = [vurl]; }
    if (Object.keys(upd).length) { upd.updatedAt = new Date(now()).toISOString(); await store.update('bdProducts/' + key, upd); }
    if (vurl === null) { await store.remove('bdProducts/' + key + '/videoUrl').catch(() => {}); await store.remove('bdProducts/' + key + '/videoUrls').catch(() => {}); }
    await mirrorSafe([pid]);
    const mu = {}; if (upd.cat) mu.cat = upd.cat; if (videoUrl !== undefined) mu.videoManual = true; if (Object.keys(mu).length) await store.update(E('meta/' + pid), mu);
    if (sellPrice !== undefined) await setProductPricing(pid, { sellPrice }, by);
    idxMem = null; await log({ type: 'imported-edit', by, pid, fields: Object.keys(upd).concat(sellPrice !== undefined ? ['sellPrice'] : [], videoUrl !== undefined ? ['video'] : []) });
    return { ok: true };
  }
  async function bulkAssignCategory(pids, banaCat, by) {
    const names = new Set((await banaCategories()).map((c) => c.name)); const nm = txt(banaCat, 100); if (!names.has(nm)) throw new HttpError(400, 'BANA category does not exist'); if (!Array.isArray(pids) || !pids.length || pids.length > 500) throw new HttpError(400, 'pids: 1–500');
    const b = {}, mb = {}; for (const pid of pids.map(toInt).filter(Boolean)) { if (await store.get(E('links/' + pid))) { b[`${bdKeyOf(pid)}/cat`] = nm; mb[`${pid}/cat`] = nm; } }
    if (Object.keys(b).length) { await store.update('bdProducts', b); await store.update(E('meta'), mb); await mirrorSafe(pids); } await log({ type: 'bulk-category', by, count: Object.keys(mb).length, cat: nm }); return { ok: true, updated: Object.keys(mb).length };
  }
  /* ───────── ইম্পোর্ট করা ক্যাটাগরির সারাংশ + স্টক-আউট মুছে ফেলা ───────── */
  const isOut = (p) => p && (p.supplierInStock === false || N(p.stock) === 0);
  async function importedSummary() {
    const bd = await readBd(); const by = {}; let total = 0, out = 0, active = 0;
    for (const p of Object.values(bd)) {
      if (!p) continue; const c = p.cat || '(ক্যাটাগরি নেই)'; const o = by[c] || (by[c] = { cat: c, count: 0, active: 0, out: 0, lastAt: 0 });
      o.count++; total++; if (p.active !== false) { o.active++; active++; } if (isOut(p)) { o.out++; out++; }
      const t = N(p.createdAt) || Date.parse(p.timestamp) || 0; if (t > o.lastAt) o.lastAt = t;
    }
    let visible = 0, inactive = 0, invalid = 0;
    for (const p of Object.values(bd)) {
      if (!p) continue; const okFlags = p.product_source === 'bangladesh_api' && p.reseller_only === true && !p.intl && p.name && N(p.price) > 0;
      if (!okFlags) invalid++; else if (p.active === false) inactive++; else if (!isOut(p)) visible++;
    }
    const dr = (await store.get(E('dupReview'))) || {}; const dupPending = Object.values(dr).filter((x) => x && x.status === 'pending').length;
    return { total, active, out, visible, inactive, invalid, dupPending, rows: Object.values(by).sort((a, b) => b.lastAt - a.lastAt) };
  }
  async function deleteImported({ pids, allOut, all } = {}, by) {
    const bd = (await store.get('bdProducts')) || {};
    let ids = all ? Object.keys(bd).map((k) => toInt(String(k).slice(BD_PREFIX.length))) : allOut ? Object.entries(bd).filter(([, p]) => isOut(p)).map(([k]) => toInt(String(k).slice(BD_PREFIX.length))) : (pids || []).map(toInt);
    ids = [...new Set(ids.filter(Boolean))].slice(0, all ? 5000 : 1000); let n = 0;
    for (const pid of ids) {
      const link = await store.get(E('links/' + pid)); if (link && link.kind !== 'bd') continue; if (!link && !bd[bdKeyOf(pid)]) continue;   // লিংক-রেকর্ড হারিয়ে গেলেও bdProducts-এ থাকা BD পণ্য মোছা যাবে      // শুধু BD-ইম্পোর্ট করা পণ্য; সাধারণ সাইটের পণ্য কখনো নয়
      const mt = await store.get(E('meta/' + pid));
      await store.remove('bdProducts/' + bdKeyOf(pid)).catch(() => {}); await store.remove(E('meta/' + pid)).catch(() => {}); await store.remove(E('links/' + pid)).catch(() => {});
      if (mt && mt.groupId) { await store.remove(E('groups/' + mt.groupId + '/' + pid)).catch(() => {}); const gr0 = await store.get(E('groupRep/' + mt.groupId)); if (gr0 && toInt(gr0.pid) === pid) await store.remove(E('groupRep/' + mt.groupId)).catch(() => {}); }
      await mirrorSafe([pid]);
      n++;
    }
    if (all) { await store.remove(E('dupReview')).catch(() => {}); await store.remove(E('groupRep')).catch(() => {}); }
    idxMem = null; await reconcileStale().catch(() => {}); await log({ type: 'imported-delete', count: n, allOut: !!allOut, all: !!all, by }); return { ok: true, deleted: n };
  }
  /* মৃত রেকর্ড পরিষ্কার: bdProducts-এ নেই এমন পণ্যের লিংক/মেটা/গ্রুপ/পোস্ট-ক্লেইম/ডুপ্লিকেট-রিভিউ মুছে ফেলা — এতে "আগে ইনপুট হয়েছে" ভুল বার্তা আসে না */
  async function reconcileStale() {
    const bd = (await store.get('bdProducts')) || {}, live = new Set(Object.keys(bd)); const out = { links: 0, meta: 0, groupRep: 0, groups: 0, dupReview: 0 };
    const [links, metas, gr, groups, rv] = await Promise.all([store.get(E('links')), store.get(E('meta')), store.get(E('groupRep')), store.get(E('groups')), store.get(E('dupReview'))]);
    for (const [pid, l] of Object.entries(links || {})) if (l && !linkOk(pid, l, live)) { await store.remove(E('links/' + pid)).catch(() => {}); out.links++; }
    for (const pid of Object.keys(metas || {})) if (!live.has(bdKeyOf(pid))) { await store.remove(E('meta/' + pid)).catch(() => {}); out.meta++; }
    for (const [gid, rp] of Object.entries(gr || {})) if (!repOk(rp, live)) { await store.remove(E('groupRep/' + gid)).catch(() => {}); out.groupRep++; }
    for (const [gid, mem] of Object.entries(groups || {})) for (const pid of Object.keys(mem || {})) if (!live.has(bdKeyOf(pid))) { await store.remove(E('groups/' + gid + '/' + pid)).catch(() => {}); out.groups++; }
    for (const [pid, r] of Object.entries(rv || {})) if (r && r.status === 'pending' && live.size === 0) { await store.remove(E('dupReview/' + pid)).catch(() => {}); out.dupReview++; }
    const okm = (await store.get(E('dupOk'))) || {}; out.dupOk = 0; for (const pid of Object.keys(okm)) if (!live.has(bdKeyOf(pid))) { await store.remove(E('dupOk/' + pid)).catch(() => {}); out.dupOk++; }
    idxMem = null; dirty(); const total = Object.values(out).reduce((a, b) => a + b, 0); if (total) await log({ type: 'reconcile', ...out }); return { ok: true, ...out, total };
  }
  async function refreshMedia({ offset = 0, limit = 12 } = {}) {
    const bd = (await store.get('bdProducts')) || {}; const keys = Object.keys(bd).sort(); const off = Math.max(0, toInt(offset)), lim = Math.min(25, Math.max(1, toInt(limit) || 12));
    let ok = 0, fail = 0, imgN = 0;
    for (const key of keys.slice(off, off + lim)) {
      const pid = toInt(String(key).slice(BD_PREFIX.length)); if (!pid) continue;
      try {
        const np = await getProduct(pid); const mt = await store.get(E('meta/' + pid)); const md = await mediaFor(np, (mt && mt.groupId) || null); const images = md.images; const vid = pickVideo(md.videos), vids = vidList(md.videos);
        await store.update('bdProducts/' + key, { images, img: images[0] || (bd[key] && bd[key].img) || '', ...(vid && !(mt && mt.videoManual) ? { videoUrl: vid, ...(vids.length > 1 ? { videoUrls: vids } : {}) } : {}), ...((bd[key] && !bd[key].desc && md.description) ? { desc: txt(md.description, 8000) } : {}) }); ok++; imgN += images.length;
      } catch (_e) { fail++; }
    }
    return { ok: true, done: ok, failed: fail, images: imgN, total: keys.length, next: off + lim < keys.length ? off + lim : null };
  }
  async function setActive(pids, active) { const b = {}; for (const pid of (pids || []).map(toInt).filter(Boolean).slice(0, 500)) b[`${bdKeyOf(pid)}/active`] = !!active; if (Object.keys(b).length) await store.update('bdProducts', b); await mirrorSafe(pids); return { ok: true, updated: Object.keys(b).length }; }

  /* ───────── ডুপ্লিকেট রিভিউ ───────── */
  const dupList = async () => Object.values((await store.get(E('dupReview'))) || {}).filter(Boolean).sort((a, b) => N(b.createdAt) - N(a.createdAt));
  async function resolveDup(pid, action, { linkKey, by } = {}) {
    pid = toInt(pid); const rv = await store.get(E('dupReview/' + pid)); if (!rv) throw new HttpError(404, 'Review record not found');
    const map = { skip: 'skipped', confirm: 'confirmed', separate: 'separate', link: 'linked' }; if (!map[action]) throw new HttpError(400, 'Bad action');
    if (action === 'link') {
      const k = String(linkKey || ''); if (!k) throw new HttpError(400, 'linkKey required');
      const exists = (await store.get('products/' + sk(k) + '/name')) || (await store.get('bdProducts/' + sk(k) + '/name')); if (!exists) throw new HttpError(404, 'BANA product not found');
      const c = await store.transaction(E('links/' + pid), (cur) => (cur ? undefined : { kind: 'existing', key: sk(k), at: now() })); if (!c.committed) throw new HttpError(409, 'Supplier product already linked');
    }
    await store.update(E('dupReview/' + pid), { status: map[action], decidedAt: now(), by: by || '', ...(action === 'link' ? { linkedKey: sk(linkKey) } : {}) }); idxMem = null; await log({ type: 'dup-' + action, by, pid }); return { ok: true, status: map[action] };
  }

  /* ───────── সিঙ্ক ───────── */
  async function applySupplierUpdate(np, st, { full }) {
    const link = await store.get(E('links/' + np.id)); if (!link) return 'new'; if (link.kind !== 'bd') return 'ignored';
    const key = link.key, rec = await store.get('bdProducts/' + key); if (!rec) return 'ignored'; const prev = (await store.get(E('meta/' + np.id))) || {};
    let det = np; if (st.sync.syncContent) { try { det = await getProduct(np.id); } catch { /* তালিকার তথ্য দিয়েই চলবে */ } }
    const pct = effectivePct(prev, st), base = np.cost || np.variants.map((v) => v.cost).filter((c) => c > 0).sort((a, b) => a - b)[0] || toInt(prev.cost);
    if (!(base > 0)) return 'ignored';
    const manual = prev.manualPrice && prev.manualPrice >= base ? prev.manualPrice : null;
    const fresh = buildRecord({ np: det.title ? { ...det, variants: np.variants.length ? np.variants : det.variants, stock: np.stock, cost: base } : np, cat: rec.cat, pct, manualPrice: manual, active: rec.active, settings: st, prev: rec, groupId: link.groupId });
    const upd = { resellerPrice: fresh.resellerPrice, price: fresh.price, marketPrice: fresh.marketPrice, variants: fresh.variants, stock: fresh.stock, supplierInStock: fresh.supplierInStock, sizes: fresh.sizes, colors: fresh.colors };
    if (st.sync.syncContent) { upd.name = fresh.name; upd.desc = fresh.desc; if (fresh.images.length) { upd.images = fresh.images; upd.img = fresh.img; } }          // ক্যাটাগরি/প্রফিট সেটিং কখনো ছোঁয়া হয় না
    const wasDown = prev.supplierAvailable === false; const changed = JSON.stringify(upd) !== JSON.stringify(Object.fromEntries(Object.keys(upd).map((k) => [k, rec[k]]))) || wasDown;
    if (changed) { upd.updatedAt = new Date(now()).toISOString(); const b = {}; for (const [k, v] of Object.entries(clean(upd))) b[`${key}/${k}`] = v; await store.update('bdProducts', b); }
    const mirror = () => (changed ? mirrorSafe([np.id]) : null);
    await store.update(E('meta/' + np.id), clean({ cost: base, suggested: np.suggested, variantCosts: Object.fromEntries(np.variants.map((v) => [String(v.vid), v.cost])), supplierInStock: np.stock, supplierAvailable: true, manualPrice: manual, lastSeenAt: now(), updatedAt: changed ? now() : prev.updatedAt || now() }));
    await mirror();
    return changed ? 'updated' : 'same';
  }
  async function runSync({ full = false, by = 'manual' } = {}) {
    const st = await loadSettings(); if (!st.enabled) throw new HttpError(409, 'Bangladesh API integration is disabled');
    const lock = await store.transaction(E('sync/state'), (cur) => (cur && cur.running && now() - N(cur.at) < 30 * 60e3 ? undefined : { running: true, at: now(), by }));
    if (!lock.committed) throw new HttpError(409, 'A synchronization is already running'); running.sync = true;
    const last = (await store.get(E('sync/last'))) || {}; const t0 = now();
    const res = { at: t0, mode: full ? 'full' : 'incremental', by, scanned: 0, updated: 0, same: 0, newAvailable: 0, unavailable: 0, restocked: 0, errors: 0, truncated: false, ok: false };
    try {
      const since = !full && last.successAt ? new Date(last.successAt).toISOString() : undefined; const seen = new Set(); const cap = Math.ceil(st.sync.maxPerRun / 100);
      for (let page = 1; ; page++) {
        if (page > cap) { res.truncated = true; break; }
        const pg = await listProducts({ page, perPage: 100, updatedSince: since }); if (!pg.rows.length) break;
        for (const np of pg.rows) { res.scanned++; seen.add(np.id); try { const r = await applySupplierUpdate(np, st, { full }); if (r === 'new') res.newAvailable++; else if (r === 'updated') res.updated++; else if (r === 'same') res.same++; } catch (e) { res.errors++; slog('error', 'dbz-sync-item', { pid: np.id, err: String(e.message).slice(0, 120) }); } }
        if (!pg.hasMore) break;
      }
      if (full && !res.truncated && res.errors === 0) {            // সম্পূর্ণ স্ক্যানে যেসব লিংকড পণ্য আসেনি — সাময়িকভাবে "অনুপলব্ধ" (কখনো মুছে ফেলা হয় না)
        const links = (await store.get(E('links'))) || {}; const b = {}, mb = {};
        for (const [pid, l] of Object.entries(links)) if (l && l.kind === 'bd' && !seen.has(toInt(pid))) { b[`${l.key}/stock`] = 0; b[`${l.key}/supplierInStock`] = false; mb[`${pid}/supplierAvailable`] = false; res.unavailable++; }
        if (Object.keys(b).length) { await store.update('bdProducts', b); await store.update(E('meta'), mb); await mirrorSafe(Object.keys(mb).map((k) => k.split('/')[0])); }
      }
      res.ok = true; res.successAt = now();
    } catch (e) { res.error = String(e.message).slice(0, 200); res.ok = false; }
    res.durationMs = now() - t0; await store.set(E('sync/last'), clean({ ...res, successAt: res.ok ? res.successAt : last.successAt })); await store.set(E('sync/state'), { running: false, at: now() });
    await log({ type: 'sync', ...res }); running.sync = false; return res;
  }
  async function startSync(opts) {
    const st = await loadSettings(); if (!st.enabled) throw new HttpError(409, 'Bangladesh API integration is disabled');
    const cur = await store.get(E('sync/state')); if (cur && cur.running && now() - N(cur.at) < 30 * 60e3) throw new HttpError(409, 'A synchronization is already running');
    runSync(opts).catch((e) => slog('error', 'dbz-sync', { err: String(e.message).slice(0, 160) })); return { ok: true, started: true };
  }
  async function schedulerTick() {                                              // সার্ভার চালু থাকলে নির্ধারিত সিঙ্ক
    const st = await loadSettings(); if (!st.enabled || !(st.sync.autoIntervalHours > 0)) return;
    const last = (await store.get(E('sync/last'))) || {}; if (now() - N(last.at) < st.sync.autoIntervalHours * 3600e3) return;
    await runSync({ full: false, by: 'scheduler' }).catch(() => {});
  }

  /* ───────── লোকেশন (জেলা/থানা) ───────── */
  async function districts() { if (locMem.districts && now() - locMem.at < 6 * 3600e3) return locMem.districts; const l = pickList(unwrap(await api('GET', '/districts'))).map((d) => ({ id: toInt(d.id), name: txt(d.name, 80) })).filter((d) => d.id); locMem = { at: now(), districts: l, thanas: {} }; return l; }
  async function thanas(did) { did = toInt(did); await districts(); if (locMem.thanas[did]) return locMem.thanas[did]; const l = pickList(unwrap(await api('GET', `/districts/${did}/thanas`))).map((t) => ({ id: toInt(t.id), name: txt(t.name, 80) })).filter((t) => t.id); locMem.thanas[did] = l; return l; }
  const locMap = async () => (await store.get(E('locMap'))) || {};
  async function saveLoc(kind, key, id) { if (!['district', 'thana'].includes(kind)) throw new HttpError(400, 'bad kind'); await store.set(E(`locMap/${kind}/${sk(normName(key)) || 'x'}`), toInt(id)); }
  async function resolveLocation(order, override = {}) {
    const lm = await locMap(), dl = await districts(), dn = normName(order.district || '');
    let did = toInt(override.district_id) || toInt(lm.district && lm.district[sk(dn)]);
    if (!did) { const alts = DISTRICTS_EN[String(order.district || '').trim()] || []; const hit = dl.find((d) => normName(d.name) === dn || alts.includes(normName(d.name))); if (hit) did = hit.id; }
    if (!did) return { needDistrict: true, districts: dl };
    if (!dl.some((d) => d.id === did)) throw new HttpError(422, 'district_id is not a DropBazarBD district');
    const tl = await thanas(did); let tid = toInt(override.thana_id) || toInt(lm.thana && lm.thana[sk(did + '_' + normName(order.upazila || ''))]);
    if (!tid) {
      const up = normName(order.upazila || ''); let hit = up && tl.find((t) => normName(t.name) === up);
      if (!hit) { const addr = normName(order.address || ''); const cand = tl.filter((t) => normName(t.name).length > 3 && addr.includes(normName(t.name))); if (cand.length === 1) hit = cand[0]; }
      if (hit) tid = hit.id;
    }
    if (!tid) return { needThana: true, districtId: did, thanas: tl };
    if (!tl.some((t) => t.id === tid)) throw new HttpError(422, 'thana_id does not belong to this district');
    return { districtId: did, thanaId: tid };
  }

  /* ───────── অর্ডার ───────── */
  // হিসাব: সাপ্লায়ার কস্ট ৫০০ → আমাদের দাম ৫১৫ → কাস্টমার দাম ৫৫০ হলে: রিসেলার প্রফিট ৩৫ (৫৫০−৫১৫), আমাদের মার্জিন ১৫ (৫১৫−৫০০), সাপ্লায়ার আমাদের দেবে ৫০ (৫৫০−৫০০)
  function breakdownOf(lines) {
    const t = { cost: 0, platform: 0, sell: 0, resellerProfit: 0, resellerProfitClient: 0, ourMargin: 0, supplierPays: 0 };
    for (const l of lines || []) {
      const pf = l.platform || l.cost, pc = l.platformClient || pf;
      t.cost += l.cost * l.qty; t.platform += pf * l.qty; t.sell += l.sell * l.qty;
      t.resellerProfit += Math.max(0, l.sell - pf) * l.qty; t.resellerProfitClient += Math.max(0, l.sell - pc) * l.qty;
      t.ourMargin += Math.max(0, pf - l.cost) * l.qty; t.supplierPays += (l.sell - l.cost) * l.qty;
    }
    return { ...t, lines: lines || [] };
  }
  // অর্ডারের নিজস্ব হিসাব মেলানো: আইটেমের যোগফল = subtotal ? কালেক্ট = মোট − অগ্রিম ?
  function reconcileOf(order, lines) {
    const sellSum = (lines || []).reduce((s, l) => s + l.sell * l.qty, 0), prepaid = Math.max(N(order.prepaidAmount), N(order.advancePaid));
    const expectedCollect = Math.max(0, Math.round(N(order.total) - prepaid));
    const collect = order.collectAmount != null && order.collectAmount !== '' ? N(order.collectAmount) : expectedCollect;
    return { sellSum, subtotal: N(order.subtotal), expectedCollect, collect, subtotalMismatch: order.subtotal != null && Math.abs(sellSum - N(order.subtotal)) > 1, collectMismatch: Math.abs(collect - expectedCollect) > 1 };
  }
  const extIdOf = (orderKey) => 'BANA-' + sk(orderKey);
  async function buildOrderPayload(orderKey, override = {}) {
    const order = await store.get('orders/' + sk(orderKey)); if (!order) throw new HttpError(404, 'BANA order not found');
    const items = Array.isArray(order.items) ? order.items : Object.values(order.items || {}); const errs = [];
    if (!items.length) errs.push('order has no items');
    const cart = [], lines = [], warns = []; let hasOther = false;
    for (const it of items) {
      const id = String((it && (it.id || it.productKey)) || '');
      if (!id.startsWith(BD_PREFIX)) { hasOther = true; continue; }
      const pid = toInt(id.slice(BD_PREFIX.length)), [rec, meta] = [await store.get('bdProducts/' + id), await store.get(E('meta/' + pid))];
      if (!rec || !meta) { errs.push(`${it.name || id}: product is no longer in the Bangladesh catalog`); continue; }
      if (meta.supplierAvailable === false) errs.push(`${rec.name}: unavailable at supplier`);
      const qty = Math.round(N(it.qty)); if (!(qty >= 1 && qty <= 100)) { errs.push(`${rec.name}: invalid quantity`); continue; }
      const variants = (rec.variants || []).map((v) => ({ vid: v.vid, unit: v.unit || '', attribute: v.attribute || '', stock: v.stock })); const mv = matchVariant(variants, it);
      if (!mv.ok) { errs.push(`${rec.name}: choose a valid variant (size/color)`); continue; }
      if ((mv.variant && mv.variant.stock === false) || (!mv.variant && meta.supplierInStock === false)) errs.push(`${rec.name}: out of stock at supplier`);
      const cost = mv.variant ? (toInt((meta.variantCosts || {})[String(mv.variant.vid)]) || toInt(meta.cost)) : toInt(meta.cost);
      const resellerPrice = toInt(it.resellerSellPrice || it.price);
      if (!(resellerPrice >= cost && cost > 0)) { errs.push(`${rec.name}: selling price (৳${resellerPrice}) is below supplier cost (৳${cost})`); continue; }
      const platformClient = toInt(it.resellerPrice), platformSrv = toInt(rec.resellerPrice), platform = platformSrv || platformClient;   // সার্ভারের (bdProducts) দামই আসল; অর্ডারে লেখা দাম শুধু তুলনার জন্য
      const floor = Math.min(platformClient || platformSrv, platformSrv || platformClient);
      if (floor > 0 && resellerPrice < floor) { errs.push(`${rec.name}: customer price (৳${resellerPrice}) is below the platform price (৳${floor}) — reseller would lose money`); continue; }
      if (platformClient && platformSrv && platformClient !== platformSrv) warns.push(`${rec.name}: প্ল্যাটফর্ম দাম অর্ডারে ৳${platformClient}, এখন ৳${platformSrv} (দাম বদলেছে বা অর্ডারে হাত পড়েছে)`);
      lines.push({ name: rec.name, qty, cost, platform, platformClient: platformClient || platform, sell: resellerPrice });
      cart.push({ product_id: pid, quantity: qty, reseller_price: resellerPrice, ...(mv.obj && Object.keys(mv.obj).length ? { variant: mv.obj } : {}), _cost: cost });
    }
    if (hasOther) errs.push('this order mixes Bangladesh-API items with other items — it must be split first');
    const name = txt(order.customerName, 100), phone = normalizeBD(order.phone), addr0 = (override && String(override.address || '').trim()) ? txt(override.address, 400) : txt(order.address, 400);
    const addr = addr0.length >= 15 ? addr0 : [...new Set([addr0, txt(order.upazila, 80), txt(order.district, 80)].filter(Boolean))].join(', ');   // ঠিকানা খুব ছোট হলে থানা+জেলা জুড়ে দেওয়া
    if (name.length < 2) errs.push('customer name is missing'); if (!phone) errs.push('customer phone is not a valid Bangladeshi mobile number'); if (addr.length < 10) errs.push('shipping address is too short — নিচের ঘরে সম্পূর্ণ ঠিকানা (গ্রাম/রোড/এলাকা) লিখে "আবার দেখুন" চাপুন');
    let loc = {}; try { loc = await resolveLocation(order, override); } catch (e) { errs.push(String(e.message)); loc = { error: true }; }
    const payload = { external_order_id: extIdOf(orderKey), shipping_name: name, shipping_phone: phone || '', shipping_address: addr, ...(loc.districtId ? { district_id: loc.districtId, thana_id: loc.thanaId } : {}), shipping_charge: toInt(order.shipping), adv_charge: order.deliveryAdvance === true ? 1 : 0, discount_amount: toInt(order.promoDiscount), ...(order.note || order.resellerNote ? { reseller_note: txt(order.note || order.resellerNote, 300) } : {}), cart_items: cart.map(({ _cost, ...c }) => c) };
    const recon = reconcileOf(order, lines);
    return { order, payload, errs, warns, loc, hash: sha(payload), lines, recon };
  }
  async function prepareOrder(orderKey, override, by) {
    const b = await buildOrderPayload(orderKey, override); const okey = sk(orderKey), rec = await store.get(E('orders/' + okey));
    const warnings = [...b.warns];
    if (b.recon.subtotalMismatch) warnings.push(`subtotal ৳${b.recon.subtotal}, আইটেমের যোগফল ৳${b.recon.sellSum} — মিলছে না`);
    if (b.recon.collectMismatch) warnings.push(`কালেক্ট অ্যামাউন্ট ৳${b.recon.collect}, হওয়ার কথা ৳${b.recon.expectedCollect} (মোট − অগ্রিম)`);
    const out = { orderKey, breakdown: { ...breakdownOf(b.lines), recon: b.recon }, address: b.payload.shipping_address, errors: b.errs, warnings, hash: b.hash, payload: b.payload, state: rec ? rec.state : 'not_submitted', needDistrict: !!b.loc.needDistrict, needThana: !!b.loc.needThana, districts: b.loc.needDistrict ? b.loc.districts : undefined, thanas: b.loc.needThana ? b.loc.thanas : undefined, districtId: b.loc.districtId };
    out.needsAck = b.recon.subtotalMismatch || b.recon.collectMismatch;
    if (b.errs.length || b.loc.needDistrict || b.loc.needThana) { out.ok = false; return out; }
    try {
      out.preview = unwrap(await api('POST', '/orders/preview', { body: b.payload, bucket: 'preview' })); out.ok = true;
      const pv = out.preview || {}, cod = firstNum(pv.cod_amount, pv.cod, pv.total_cod, pv.order && pv.order.cod_amount);
      if (cod === null) out.codChecked = false;
      else { out.supplierCod = cod; if (Math.abs(cod - b.recon.collect) > 1) { out.codMismatch = true; out.needsAck = true; warnings.push(`COD গরমিল: সাপ্লায়ার ৳${cod} আদায় করবে, আপনার কালেক্ট ৳${b.recon.collect}`); } }
    } catch (e) { out.ok = false; out.errors = [String(e.message)]; }
    await store.set(E('prepWarn/' + okey), { hash: b.hash, needsAck: !!out.needsAck, at: now() }).catch(() => {});
    return out;
  }
  async function submitOrder(orderKey, { hash, district_id, thana_id, remember, address, ack } = {}, by) {
    const okey = sk(orderKey); if (!hash) throw new HttpError(400, 'Confirmation hash required — preview the order first');
    const b = await buildOrderPayload(okey, { district_id, thana_id, address }); if (b.errs.length) throw new HttpError(422, b.errs.join('; ')); if (b.loc.needDistrict || b.loc.needThana) throw new HttpError(422, 'District/thana mapping required');
    if (b.hash !== hash) throw new HttpError(409, 'Order changed since the preview — preview again before confirming');
    const pw = await store.get(E('prepWarn/' + okey)); if (pw && pw.hash === hash && pw.needsAck && !ack) throw new HttpError(409, 'COD/হিসাবে গরমিল আছে — সতর্কতা দেখে নিশ্চিত করে আবার সাবমিট করুন');
    // লক: 'placed' হলে সবসময় বন্ধ; 'submitting' শুধু LOCK_MS পর্যন্ত — এরপর আটকে থাকা লক ছেড়ে আবার চেষ্টা করা যায় (external_order_id + Idempotency-Key থাকায় ডুপ্লিকেট হয় না)
    const claim = await store.transaction(E('orders/' + okey), (cur) => (cur && (cur.state === 'placed' || (cur.state === 'submitting' && now() - N(cur.attemptAt) < LOCK_MS)) ? undefined : { ...(cur || {}), orderKey: okey, state: 'submitting', externalId: b.payload.external_order_id, attemptAt: now(), by }));
    if (!claim.committed) throw new HttpError(409, 'This order is already submitted or being submitted to DropBazarBD');
    let j; try { j = await api('POST', '/orders', { body: b.payload, bucket: 'order', headers: { 'Idempotency-Key': `${b.payload.external_order_id}-${b.hash.slice(0, 12)}` } }); }
    catch (e) {
      const definite = e.upstream && e.upstream >= 400 && e.upstream < 500 && e.upstream !== 429;          // স্পষ্ট প্রত্যাখ্যান = তৈরি হয়নি; টাইমআউট/নেটওয়ার্ক = অজানা (আবার চেষ্টা নিরাপদ)
      await store.update(E('orders/' + okey), { state: definite ? 'failed' : 'unknown', error: String(e.message).slice(0, 200), failedAt: now() }); await log({ type: 'order-fail', by, orderKey: okey, err: String(e.message).slice(0, 160) }); throw e;
    }
    const d = unwrap(j) || {}, recon = b.recon, supplierCod = toInt(d.cod_amount);
    const rec = clean({ state: 'placed', bdOrderId: toInt(d.id), orderNumber: txt(d.order_number, 40), externalId: b.payload.external_order_id, status: txt(d.status, 30), orderProcess: txt(d.order_process, 40), paymentStatus: txt(d.payment_status, 30), codAmount: supplierCod, duplicate: d.duplicate === true, placedAt: now(), by, review: null,
      breakdown: { ...breakdownOf(b.lines), recon, snapshotAt: now() },                       // স্থায়ী হিসাব — শুধু সার্ভার-রেকর্ডে (রিসেলার-পাঠযোগ্য orders নোডে নয়)
      expectedCollect: recon.collect, codMismatch: d.cod_amount != null && Math.abs(supplierCod - recon.collect) > 1, ack: !!ack });
    try {
      await retry(async () => {
        await store.update(E('orders/' + okey), rec); if (rec.bdOrderId) { await store.set(E('orderByExt/' + sk(rec.externalId)), okey); await store.set(E('orderById/' + rec.bdOrderId), okey); }
        await store.update('orders/' + okey, { dbz: { orderId: rec.bdOrderId, orderNumber: rec.orderNumber, status: rec.status, orderProcess: rec.orderProcess, paymentStatus: rec.paymentStatus, codAmount: rec.codAmount, submittedAt: rec.placedAt } });
      });
    } catch (e) {
      await log({ type: 'order-placed-local-save-failed', by, orderKey: okey, bdOrderId: rec.bdOrderId, orderNumber: rec.orderNumber, err: String(e.message).slice(0, 160) }); slog('error', 'dbz-submit-localsave', { orderKey: okey, bdOrderId: rec.bdOrderId });
      throw new HttpError(500, `সাপ্লায়ারে অর্ডার হয়ে গেছে (#${rec.orderNumber || rec.bdOrderId}) কিন্তু এখানে সেভ হয়নি — আবার সাবমিট চাপুন (ডুপ্লিকেট হবে না)`);
    }
    if (remember && b.loc.districtId) { await saveLoc('district', b.order.district || '', b.loc.districtId); if (b.order.upazila) await saveLoc('thana', b.loc.districtId + '_' + (b.order.upazila || ''), b.loc.thanaId); }
    try { const o2 = (await store.get('orders/' + okey)) || {}, old = Array.isArray(o2.trackLog) ? o2.trackLog : Object.values(o2.trackLog || {}); if (!old.length) await store.update('orders/' + okey, { trackLog: [{ t: now(), text: TRACK_TEXT.placed }], trackNote: TRACK_TEXT.placed, trackUpdatedAt: now() }); } catch {}
    await log({ type: 'order-placed', by, orderKey: okey, bdOrderId: rec.bdOrderId, duplicate: rec.duplicate, codMismatch: rec.codMismatch }); return { ok: true, ...rec, breakdown: undefined };
  }
  async function cancelOrder(orderKey, by) {
    const okey = sk(orderKey), rec = await store.get(E('orders/' + okey)); if (!rec || !rec.bdOrderId) throw new HttpError(404, 'This order was not submitted to DropBazarBD');
    const j = unwrap(await api('POST', `/orders/${rec.bdOrderId}/cancel`, { body: {}, bucket: 'cancel' })) || {};
    await applyOrderUpdate(okey, { status: j.status || 'cancelled', order_process: j.order_process || 'cancelled', payment_status: j.payment_status }, { source: 'cancel' }); await log({ type: 'order-cancel', by, orderKey: okey }); return { ok: true };
  }
  async function refreshOrder(orderKey) {
    const okey = sk(orderKey), rec = await store.get(E('orders/' + okey)); if (!rec || !rec.bdOrderId) throw new HttpError(404, 'This order was not submitted to DropBazarBD');
    const d = unwrap(await api('GET', '/orders/' + rec.bdOrderId)) || {}; await applyOrderUpdate(okey, d, { source: 'poll' }); return { ok: true, order: await store.get(E('orders/' + okey)) };
  }
  // ট্র্যাকিং ফিল্ড (courier/trackId) স্বয়ংক্রিয়; BANA-র status কখনো সরাসরি বদলায় না (কমিশন/পাওনার আর্থিক লজিক আছে) — শুধু প্রস্তাবিত স্ট্যাটাস লেখা হয়
  async function applyOrderUpdate(okey, d, { source, occurredAt } = {}) {
    const m = mapStatus(d.status, d.order_process), c = d.courier && typeof d.courier === 'object' ? d.courier : null;
    const cur = await store.get(E('orders/' + okey)) || {}; const t = occurredAt ? Date.parse(occurredAt) || 0 : 0;
    if (t && N(cur.lastEventAt) > t) return { stale: true };
    const ord0 = (await store.get('orders/' + okey)) || {}, bdone = ['ডেলিভার্ড', 'রিটার্ন', 'বাতিল'].includes(ord0.status);
    const review = m.review && !(bdone && m.review !== 'partial') ? m.review : null;          // ডেলিভার্ড/আংশিক/রিটার্ন/বাতিল/রিফান্ড → অ্যাডমিন অনুমোদনের তালিকায়; BANA স্ট্যাটাস বা ওয়ালেট ছোঁয়া হয় না
    const note = txt(d.note || d.status_note || d.reason || d.cancel_reason || d.return_reason || d.hold_reason || '', 200);   // শুধু সার্ভার-অনলি
    const cod = d.cod_amount != null ? toInt(d.cod_amount) : null;
    const rec = clean({ status: m.public || txt(d.status, 30), orderProcess: txt(d.order_process, 40), paymentStatus: txt(d.payment_status, 30), ...(cod !== null ? { codAmount: cod } : {}), ...(cod !== null && cur.expectedCollect != null ? { codMismatch: Math.abs(cod - N(cur.expectedCollect)) > 1 } : {}), ...(c ? { courier: { name: txt(c.name, 60), consignmentId: txt(c.consignment_id, 80), trackingCode: txt(c.tracking_code, 80), collectedAmount: toInt(c.collected_amount) } } : {}), suggestedBanaStatus: m.bana, review, ...(note ? { supplierNote: note } : {}), lastEventAt: t || now(), updatedAt: now(), lastSource: source });
    await store.update(E('orders/' + okey), rec);
    // অ্যাডমিন-only স্ন্যাপশট: সাপ্লায়ারের বাতিল/রিজেক্ট কারণ। orders/<id> কাস্টমার ও রিসেলার পড়তে পারে, তাই নোটটি সেখানে রাখা হয় না।
    // মূল স্ট্যাটাস আপডেট এই লেখার ব্যর্থতায় আটকাবে না (catch)।
    await store.set('ordersSupplier/' + okey, clean({ status: m.public || txt(d.status, 30), reason: note || null, at: rec.updatedAt, source: txt(source || '', 40) || null })).catch(() => {});
    const upd = clean({ dbz: { orderId: cur.bdOrderId || null, orderNumber: cur.orderNumber || '', status: rec.status, orderProcess: rec.orderProcess, paymentStatus: rec.paymentStatus, codAmount: rec.codAmount ?? cur.codAmount ?? null, suggestedBanaStatus: m.bana, review, updatedAt: rec.updatedAt, ...(c ? { courier: rec.courier } : {}) }, ...(c && c.name ? { courier: txt(c.name, 60) } : {}), ...(c && c.tracking_code ? { trackId: txt(c.tracking_code, 80) } : {}) });
    await store.update('orders/' + okey, upd);
    const ord = (await store.get('orders/' + okey)) || {}, link = trackUrlOf(c, ord), patch = {};
    const text = review ? '' : trackTextOf(m.public, d.order_process, c && c.name ? txt(c.name, 40) : '', '');   // ফাইনাল স্ট্যাটাসের টেক্সট অ্যাডমিন কনফার্ম করলে বিদ্যমান ফ্লো নিজেই বসায়
    if (text) { const old = Array.isArray(ord.trackLog) ? ord.trackLog : Object.values(ord.trackLog || {}); if (!old.length || old[old.length - 1].text !== text) { patch.trackLog = [...old, { t: now(), text }].slice(-40); patch.trackNote = text; patch.trackUpdatedAt = now(); } }
    if (link && ord.trackingLink !== link) patch.trackingLink = link;
    if (Object.keys(patch).length) await store.update('orders/' + okey, patch);
    return { ok: true, mapped: m, review };
  }
  /* ───────── অ্যাডমিন অনুমোদনের আগে প্রিভিউ + অনুমোদনের অডিট ───────── */
  async function settlePreview(orderKey) {
    const okey = sk(orderKey), [order, rec] = [await store.get('orders/' + okey), await store.get(E('orders/' + okey))];
    if (!order) throw new HttpError(404, 'BANA order not found'); if (!rec || !rec.bdOrderId) throw new HttpError(404, 'This order was not submitted to DropBazarBD');
    const items = (Array.isArray(order.items) ? order.items : Object.values(order.items || {})).filter((it) => it && String(it.id || it.productKey || '').startsWith(BD_PREFIX));
    const snapshot = !!(rec.breakdown && Array.isArray(rec.breakdown.lines) && rec.breakdown.lines.length);
    let lines = snapshot ? rec.breakdown.lines : []; if (!snapshot) { try { lines = (await buildOrderPayload(okey)).lines; } catch { lines = []; } }
    const bd = breakdownOf(lines), recon = reconcileOf(order, lines);
    const clientProfit = items.reduce((s, it) => s + Math.max(0, (N(it.resellerSellPrice) || N(it.price)) - N(it.resellerPrice)) * (N(it.qty) || 1), 0);   // অ্যাডমিন প্যানেল আসলে যা জমা দেবে
    const supplierCod = rec.codAmount != null ? N(rec.codAmount) : null, cod = { supplier: supplierCod, collect: recon.collect, mismatch: supplierCod != null && Math.abs(supplierCod - recon.collect) > 1 };
    const inflated = clientProfit - bd.resellerProfit > 1, profitMismatch = Math.abs(clientProfit - bd.resellerProfit) > 1, warnings = [];
    if (!snapshot) warnings.push('এই অর্ডারের বুকিং-সময়ের হিসাব সংরক্ষিত নেই — বর্তমান দাম থেকে হিসাব করা হয়েছে');
    if (inflated) warnings.push(`⛔ অর্ডারের প্রফিট (৳${clientProfit}) সার্ভারের হিসাব (৳${bd.resellerProfit}) থেকে বেশি — অনুমোদন বন্ধ। অর্ডারের দাম যাচাই করুন`);
    else if (profitMismatch) warnings.push(`অর্ডারের প্রফিট ৳${clientProfit}, সার্ভারের হিসাব ৳${bd.resellerProfit}`);
    if (cod.mismatch) warnings.push(`COD গরমিল: সাপ্লায়ার ৳${supplierCod}, আমাদের কালেক্ট ৳${recon.collect}`);
    if (recon.subtotalMismatch) warnings.push(`subtotal ৳${recon.subtotal} ≠ আইটেমের যোগফল ৳${recon.sellSum}`);
    if (recon.collectMismatch) warnings.push(`কালেক্ট ৳${recon.collect} ≠ মোট − অগ্রিম ৳${recon.expectedCollect}`);
    return { orderKey: okey, id: order.id, customerName: order.customerName, bdStatus: rec.status, review: rec.review || null, mode: { delivered: 'deliver', returned: 'return', refunded: 'return', cancelled: 'cancel', partial: 'partial' }[rec.review] || '', snapshot,
      breakdown: { cost: bd.cost, platform: bd.platform, sell: bd.sell, ourMargin: bd.ourMargin, resellerProfit: bd.resellerProfit, supplierPays: bd.supplierPays }, clientProfit, inflated, profitMismatch, cod, subtotalMismatch: recon.subtotalMismatch, collectMismatch: recon.collectMismatch, warnings, supplierNote: rec.supplierNote || '', courier: rec.courier || null };
  }
  async function markSettled(orderKey, by) {                                    // অ্যাডমিন যে পথেই ফাইনাল করুক, BANA স্ট্যাটাস সত্যিই ফাইনাল হলে তবেই রিভিউ বন্ধ + অডিট
    const okey = sk(orderKey), rec = await store.get(E('orders/' + okey)); if (!rec) throw new HttpError(404, 'Order record not found');
    const ord = (await store.get('orders/' + okey)) || {}; if (!['ডেলিভার্ড', 'রিটার্ন', 'বাতিল'].includes(ord.status)) throw new HttpError(409, 'BANA অর্ডার এখনও ফাইনাল হয়নি — আগে ডেলিভার্ড/রিটার্ন সম্পন্ন করুন');
    await store.update(E('orders/' + okey), { settle: { by, at: now(), status: ord.status, review: rec.review || null }, review: null }); await store.update('orders/' + okey, { 'dbz/review': null });
    const b = rec.breakdown || {}; await log({ type: 'order-settled', by, orderKey: okey, status: ord.status, resellerProfit: b.resellerProfit, ourMargin: b.ourMargin, supplierPays: b.supplierPays }); return { ok: true };
  }
  async function sweepStuck() {                                                 // 'submitting' লকে আটকে থাকা অর্ডার → 'unknown' (আবার চেষ্টা নিরাপদ)
    const all = (await store.get(E('orders'))) || {}; let n = 0;
    for (const [k, r] of Object.entries(all)) if (r && r.state === 'submitting' && now() - N(r.attemptAt) >= LOCK_MS) { await store.update(E('orders/' + k), { state: 'unknown', error: 'submit interrupted/timeout — retry is safe (idempotent)', failedAt: now() }); n++; }
    return n;
  }
  async function backfillIds() {                                                 // আগে ইম্পোর্ট হওয়া পণ্যে productId/sku বসানো (সার্চে আইডি দিয়ে খোঁজার জন্য)
    const bd = (await store.get('bdProducts')) || {}; let n = 0;
    for (const [key, p] of Object.entries(bd)) {
      if (!p || p.product_source !== 'bangladesh_api' || !String(key).startsWith(BD_PREFIX)) continue;
      const pid = toInt(String(key).slice(BD_PREFIX.length)); if (!pid) continue; const upd = {};
      if (!p.productId) upd.productId = String(pid); if (!p.sku) upd.sku = 'BD' + pid;
      if (Object.keys(upd).length) { await store.update('bdProducts/' + key, upd); n++; }
    }
    if (n) idxMem = null; return { updated: n };
  }
  async function pollOrders() {                                                  // webhook মিস হলেও আপডেট আনার ব্যাকআপ
    const st = await loadSettings(); if (!st.enabled) return { skipped: true };
    const fin = ['delivered', 'partial', 'returned', 'cancelled', 'refunded']; await sweepStuck().catch(() => {});
    const all = Object.values((await store.get(E('orders'))) || {}).filter((r) => r && r.state === 'placed' && r.bdOrderId && !fin.includes(String(r.status || ''))).sort((a, b) => N(a.updatedAt || a.placedAt) - N(b.updatedAt || b.placedAt));
    let n = 0; for (const r of all.slice(0, 20)) { try { await refreshOrder(r.orderKey); n++; } catch { /* পরের বার */ } await sleep(400); } return { polled: n, pending: all.length };
  }
  async function openOrderPids() {                                               // চলমান অর্ডারে থাকা BD পণ্য — এগুলো ডুপ্লিকেট-পরিষ্কারে মোছা হয় না
    const ord = (await store.get('orders')) || {}, s = new Set(), open = new Set(['রিসেলার অ্যাপ্রুভাল', 'পেন্ডিং', 'প্রসেসিং', 'ডেলিভারিতে', 'পাঠানো হচ্ছে', 'কনফার্মড']);
    for (const o of Object.values(ord)) { if (!o || !open.has(o.status)) continue; for (const it of (Array.isArray(o.items) ? o.items : Object.values(o.items || {}))) { const id = String((it && (it.id || it.productKey)) || ''); if (id.startsWith(BD_PREFIX)) s.add(toInt(id.slice(BD_PREFIX.length))); } }
    return s;
  }
  async function dupClusters() {                                                 // একই পোস্ট / একই নাম / একই মূল ছবি — যেকোনো একটা মিললেই এক গ্রুপ
    const [bd, metas, busy, okMap] = await Promise.all([store.get('bdProducts'), store.get(E('meta')), openOrderPids(), store.get(E('dupOk'))]); const m = metas || {}, ack = okMap || {}, rows = [];
    for (const [key, p] of Object.entries(bd || {})) {
      if (!p || p.product_source !== 'bangladesh_api') continue; const pid = toInt(String(key).slice(BD_PREFIX.length)); if (!pid) continue; const mt = m[pid] || {};
      rows.push({ key, pid, name: p.name, img: p.img || (p.images || [])[0] || '', imgCount: (p.images || []).length, cat: p.cat, price: p.price, resellerPrice: p.resellerPrice, active: p.active !== false, gid: mt.groupId || (p.source && p.source.groupId ? toInt(p.source.groupId) : null), at: N(p.createdAt) || N(mt.importedAt) || pid, nk: normName(p.name), ik: imageKey(p.img || (p.images || [])[0]), protect: busy.has(pid) });
    }
    const par = rows.map((_, i) => i), find = (i) => { while (par[i] !== i) { par[i] = par[par[i]]; i = par[i]; } return i; }, uni = (a, b) => { a = find(a); b = find(b); if (a !== b) par[b] = a; };
    const seen = new Map(), sig = (i, k, v) => { const id = k + ':' + v; if (seen.has(id)) uni(seen.get(id), i); else seen.set(id, i); };
    rows.forEach((r, i) => { if (r.gid) sig(i, 'g', r.gid); if (r.nk.length >= 6) sig(i, 'n', r.nk); if (r.ik) sig(i, 'i', r.ik); });
    const groups = new Map(); rows.forEach((r, i) => { const f = find(i); (groups.get(f) || groups.set(f, []).get(f)).push(r); });
    const out = [];
    for (const g of groups.values()) {
      if (g.length < 2) continue;
      const why = []; const cnt = (f) => { const c = new Map(); for (const r of g) { const v = f(r); if (v) c.set(v, (c.get(v) || 0) + 1); } return [...c.values()].some((x) => x > 1); };
      if (cnt((r) => r.gid)) why.push('একই পোস্ট'); if (cnt((r) => r.nk.length >= 6 && r.nk)) why.push('একই নাম'); if (cnt((r) => r.ik)) why.push('একই ছবি');
      g.sort((a, b) => (b.protect - a.protect) || (b.active - a.active) || (b.imgCount - a.imgCount) || (a.at - b.at));   // রাখা হবে: চলমান অর্ডারওয়ালা → অ্যাক্টিভ → বেশি ছবি → পুরনো
      if (g.every((r) => ack[r.pid])) continue;                                                        // অ্যাডমিন "সমস্যা নেই" বলে দিয়েছে — আর দেখানো হবে না (নতুন কোনো সদস্য ঢুকলে আবার আসবে)
      g.forEach((r, i) => { r.keep = i === 0; });
      out.push({ id: g.map((r) => r.pid).sort((a, b) => a - b).join(','), reason: why.join(' + ') || 'একই পণ্য', strong: why.some((w) => w !== 'একই নাম'), name: g[0].name, keep: g[0].pid, items: g.map(({ nk, ik, gid, ...r }) => ({ ...r, groupId: gid, acked: !!ack[r.pid] })) });
    }
    return out.sort((a, b) => b.items.length - a.items.length);
  }
  const importedDuplicates = async () => (await dupClusters()).slice(0, 300);
  async function ackDuplicates({ id, weakOnly, all } = {}, by) {                    // "সমস্যা নেই — আলাদা ডিজাইন": গ্রুপটি আর ডুপ্লিকেট তালিকায় আসবে না
    const cl = await dupClusters(); let pick = [];
    if (id) { const c = cl.find((x) => x.id === String(id)); if (!c) throw new HttpError(404, 'Duplicate group not found (list changed — search again)'); pick = [c]; }
    else if (weakOnly) pick = cl.filter((c) => !c.strong); else if (all) pick = cl; else throw new HttpError(400, 'Nothing selected');
    const upd = {}; for (const c of pick) for (const it of c.items) upd[it.pid] = now();
    const n = Object.keys(upd).length; if (n) await store.update(E('dupOk'), upd); await log({ type: 'dup-ack', by, groups: pick.length, products: n }); return { ok: true, groups: pick.length, products: n };
  }
  async function resetDupAck(by) { await store.remove(E('dupOk')); await log({ type: 'dup-ack-reset', by }); return { ok: true }; }
  async function cleanDuplicates({ mode = 'extras', id } = {}, by) {            // extras = প্রতি গ্রুপে ১টি রেখে বাকি সব; group = নির্দিষ্ট গ্রুপের সবগুলো (চলমান অর্ডারেরগুলো বাদে)
    const cl = await dupClusters(); let targets = [], protectedN = 0;
    if (mode === 'group') { const c = cl.find((x) => x.id === String(id)); if (!c) throw new HttpError(404, 'Duplicate group not found (list changed — search again)'); targets = c.items; }
    else if (mode === 'extras') targets = cl.filter((c) => c.strong).flatMap((c) => c.items.filter((r) => !r.keep));      // শুধু নিশ্চিত ডুপ্লিকেট (একই পোস্ট/একই ছবি) — শুধু নামের মিল হলে ডিজাইন আলাদা হতে পারে, তাই বাদ
    else throw new HttpError(400, 'Bad mode');
    const pids = targets.filter((r) => { if (r.protect) { protectedN++; return false; } return true; }).map((r) => r.pid);
    let deleted = 0; for (let i = 0; i < pids.length; i += 200) deleted += (await deleteImported({ pids: pids.slice(i, i + 200) }, by)).deleted;
    await log({ type: 'dup-clean', by, mode, deleted, protected: protectedN }); return { ok: true, deleted, protected: protectedN };
  }
  async function backfillGroupReps() {                                           // আগে ইম্পোর্ট হওয়া পণ্যে পোস্ট-ক্লেইম বসানো (পুরনোটি প্রতিনিধি) — যাতে ওই পোস্টের বাকি ডিজাইন আর ঢুকতে না পারে
    const [bd, metas, reps] = await Promise.all([store.get('bdProducts'), store.get(E('meta')), store.get(E('groupRep'))]); const have = reps || {}, B = bd || {}, byG = {};
    for (const [pid, mt] of Object.entries(metas || {})) { if (!mt || !mt.groupId || !B[bdKeyOf(pid)]) continue; (byG[mt.groupId] = byG[mt.groupId] || []).push({ pid: toInt(pid), at: N(mt.importedAt) || toInt(pid), key: bdKeyOf(pid) }); }
    let n = 0; for (const [g, l] of Object.entries(byG)) { if (have[g] && B[have[g].key]) continue; l.sort((a, b) => a.at - b.at); const r = l[0]; await store.set(E('groupRep/' + g), { pid: r.pid, key: r.key, at: now(), title: txt(B[r.key].name, 120), backfilled: true }); n++; }
    return { ok: true, set: n };
  }
  const listOrders = async () => { await sweepStuck().catch(() => {}); return listOrders0(); };
  const listOrders0 = async () => Object.values((await store.get(E('orders'))) || {}).filter(Boolean).sort((a, b) => N(b.placedAt || b.attemptAt) - N(a.placedAt || a.attemptAt)).slice(0, 300);

  /* ───────── ওয়েবহুক ───────── */
  /* ───────── সাপ্লায়ার/কুরিয়ার অর্ডার-ইভেন্ট রেকর্ড (CEO-only, serverState/dbz/supplierEvents) ───────── */
  // ফোন/ঠিকানা/ইমেইল/টোকেন কখনো সংরক্ষণ হয় না; শুধু স্কেলার ফিল্ড (টাকা, নোট, স্ট্যাটাস, কুরিয়ার তথ্য) রাখা হয়
  const EVT_SENSITIVE = /token|secret|password|phone|mobile|address|email/i;
  const EVT_KEEP = 300;
  async function recordSupplierEvent({ id, evt, d, okey, at }) {
    const fields = {};
    const put = (src, pre) => {
      for (const [key, v] of Object.entries(src || {})) {
        if (Object.keys(fields).length >= 60) return;
        if (EVT_SENSITIVE.test(key)) continue;
        const k = pre + sk(key);
        if (typeof v === 'string') fields[k] = txt(v, 300);
        else if (typeof v === 'number' && Number.isFinite(v)) fields[k] = v;
        else if (typeof v === 'boolean') fields[k] = v;
      }
    };
    put(d, '');
    put(d.courier && typeof d.courier === 'object' ? d.courier : null, 'courier_');
    const ord = (await store.get('orders/' + okey)) || {};
    const note = noteOf(d);
    const rec = clean({
      at: now(), occurredAt: txt(at, 40) || null, event: txt(evt, 60), orderKey: okey,
      orderNumber: txt(ord.orderNumber || '', 40) || null,
      status: txt(d.status, 40) || null, orderProcess: txt(d.order_process, 40) || null, paymentStatus: txt(d.payment_status, 40) || null,
      note: note || null, fields,
    });
    await store.set(E('supplierEvents/' + id), rec);
    return rec;
  }
  // রিসেলারের ইনভয়েসে দেখানো লেখা: নোট + টাকার তথ্য (রিটার্ন/COD/চার্জ)
  const MONEY_KEY_RE = /cod|collect|refund|return|charge|price|amount|total|payable|due|paid|deduct/i;
  const moneyLabel = (k) => (/cod|collect/i.test(k) ? 'কালেকশন (COD)' : /refund|return/i.test(k) ? 'রিটার্নের টাকা' : /charge|shipping/i.test(k) ? 'ডেলিভারি চার্জ' : /price|total|payable/i.test(k) ? 'মূল্য' : 'টাকা') + ` (${k})`;
  function trackEventText(fields, note) {
    const lines = [];
    if (note) lines.push('সাপ্লায়ার নোট: ' + note);
    const money = Object.entries(fields || {}).filter(([k, v]) => typeof v === 'number' && MONEY_KEY_RE.test(k)).slice(0, 6).map(([k, v]) => moneyLabel(k) + ': ৳' + v);
    if (money.length) lines.push(money.join(' · '));
    return lines.join('\n');
  }
  // অর্ডারের ট্র্যাক-লগে (রিসেলার ইনভয়েসে দেখায়) একটি লাইন যোগ; একই লেখা পরপর দু'বার যায় না
  async function appendTrackNote(okey, text) {
    if (!text) return false;
    const ord = (await store.get('orders/' + okey)) || {};
    const old = Array.isArray(ord.trackLog) ? ord.trackLog : Object.values(ord.trackLog || {});
    if (old.length && old[old.length - 1].text === text) return false;
    const t = now();
    await store.update('orders/' + okey, { trackLog: [...old, { t, text }].slice(-40), trackNote: text, trackUpdatedAt: t });
    return true;
  }
  async function handleWebhook({ raw, headers }) {
    const st = await loadSettings(), sec = await secrets();
    const v = verifySignature({ header: headers['x-webhook-signature'], raw, secret: sec.webhook, nowMs: now(), toleranceSec: st.webhook.toleranceSec });
    if (!v.ok) { slog('warn', 'dbz-webhook-rejected', { reason: v.reason }); return { status: v.reason === 'no_secret' ? 503 : 401, body: { ok: false, code: 'BAD_SIGNATURE' } }; }
    let p; try { p = JSON.parse(raw.toString('utf8')); } catch { return { status: 400, body: { ok: false, code: 'BAD_JSON' } }; }
    const id = sk(String(headers['x-webhook-id'] || p.delivery_id || '')); if (!id) return { status: 400, body: { ok: false, code: 'NO_ID' } };
    if (!st.enabled) return { status: 200, body: { ok: true, ignored: 'disabled' } };
    const claim = await store.transaction(E('webhooks/' + id), (cur) => (cur ? undefined : { at: now(), event: txt(p.event, 40), state: 'processing' }));
    if (!claim.committed) return { status: 200, body: { ok: true, duplicate: true } };                    // রিট্রাই/রিপ্লে — আবার প্রসেস নয়
    try {
      const d = p.data || {}; const evt = String(p.event || '');
      if (!evt || !ORDER_EVENT_RE.test(evt)) { await store.update(E('webhooks/' + id), { state: 'ignored' }); return { status: 200, body: { ok: true, ignored: 'event' } }; }
      let okey = d.external_order_id ? await store.get(E('orderByExt/' + sk(d.external_order_id))) : null; if (!okey && d.id) okey = await store.get(E('orderById/' + toInt(d.id)));
      if (!okey) { await store.update(E('webhooks/' + id), { state: 'unmatched' }); return { status: 200, body: { ok: true, unmatched: true } }; }       // DropBazar-এ অন্যভাবে দেওয়া অর্ডার
      // অর্ডারের স্ট্যাটাস/পেমেন্ট শুধু পরিচিত ইভেন্টে বদলায় (আর্থিক লজিক সুরক্ষিত)
      if (ORDER_STATE_EVENTS.includes(evt)) await applyOrderUpdate(okey, d, { source: 'webhook:' + evt, occurredAt: p.occurred_at });
      // বাকি সব অর্ডার-ইভেন্ট (রাইডারের নোট, রিটার্ন, রিটার্ন-টাকা, দাম/COD সমন্বয়) CEO-র জন্য সংরক্ষণ — ইউজার/রিসেলার দেখে না
      const rec = await recordSupplierEvent({ id, evt, d, okey, at: p.occurred_at });
      await appendTrackNote(okey, trackEventText(rec.fields, rec.note));   // রিসেলার ইনভয়েসে নোট ও টাকার লাইন
      await store.update(E('webhooks/' + id), { state: 'done', orderKey: okey });
      return { status: 200, body: { ok: true } };
    } catch (e) { await store.remove(E('webhooks/' + id)).catch(() => {}); slog('error', 'dbz-webhook', { err: String(e.message).slice(0, 160) }); return { status: 500, body: { ok: false, code: 'ERR' } }; }   // ক্লেইম ছেড়ে দিই যেন সাপ্লায়ারের রিট্রাই কাজ করে
  }
  async function cleanup() {                                                    // পুরনো ওয়েবহুক/লগ পরিষ্কার
    const cut = now() - 14 * 86400e3; const w = (await store.get(E('webhooks'))) || {}; for (const [k, v] of Object.entries(w)) if (v && N(v.at) < cut) await store.remove(E('webhooks/' + k));
    const tr = (await store.get(E('trash'))) || {}; for (const [k, v] of Object.entries(tr)) if (v && N(v.at) < now() - 30 * 86400e3) await store.remove(E('trash/' + k));
    const l = (await store.get(E('logs'))) || {}, ks = Object.keys(l); if (ks.length > 600) for (const k of ks.sort((a, b) => N(l[a].t) - N(l[b].t)).slice(0, ks.length - 400)) await store.remove(E('logs/' + k));
    const se = (await store.get(E('supplierEvents'))) || {}, sek = Object.entries(se).sort((a, b) => N(a[1] && a[1].at) - N(b[1] && b[1].at));
    if (sek.length > EVT_KEEP) for (const [k] of sek.slice(0, sek.length - EVT_KEEP)) await store.remove(E('supplierEvents/' + k));   // শুধু সর্বশেষ EVT_KEEP টি (Firebase খরচ কম রাখতে)
  }

  /* ───────── ড্যাশবোর্ড ───────── */
  async function dashboard() {
    const [links, rev, metas, bd, orders, cache] = await Promise.all([store.get(E('links')), store.get(E('dupReview')), store.get(E('meta')), store.get('bdProducts'), store.get(E('orders')), store.get(E('cache'))]);
    const ms = Object.values(metas || {}), os = Object.values(orders || {}).filter(Boolean); let w = null; try { w = await wallet(); } catch { /* অনুমতি/টোকেন না থাকলে নীরব */ }
    return { totalSupplierProducts: cache && cache.catalogTotal != null ? cache.catalogTotal : null, imported: Object.values(links || {}).filter((l) => l && l.kind === 'bd').length, linkedExisting: Object.values(links || {}).filter((l) => l && l.kind === 'existing').length, duplicatesPending: Object.values(rev || {}).filter((r) => r && r.status === 'pending').length, duplicatesTotal: Object.keys(rev || {}).length, outOfStock: ms.filter((m) => m.supplierInStock === false || m.supplierAvailable === false).length, activeReselling: Object.values(bd || {}).filter((p) => p && p.active !== false).length, supplierOrders: os.filter((o) => o.state === 'placed').length, delivered: os.filter((o) => o.status === 'delivered').length, awaitingApproval: os.filter((o) => o.review).length, wallet: w };
  }
  return { normalSummary, publishNormal, unpublishNormal, setImportedImages, checkImages, ackDuplicates, resetDupAck, removeSiteProduct, reconcileStale, listFeed, replaceOnSite, loadSettings, saveSettings, setSecret, secretStatus, status, testConnection, wallet, history, log, listCategories, cachedCategories, listProducts, getProduct, listPosts, getPost, annotate, banaCategories, loadCatMap, saveCatMap, importItems, startImportAll, jobs, listImported, importedSummary, deleteImported, editImported, refreshMedia, inspect, productMedia, pricingPreview, applyPricing, setProductPricing, bulkAssignCategory, setActive, dupList, resolveDup, startSync, runSync, schedulerTick, districts, thanas, locMap, saveLoc, prepareOrder, submitOrder, cancelOrder, refreshOrder, cleanDuplicates, backfillGroupReps, settlePreview, markSettled, sweepStuck, backfillIds, pollOrders, importedDuplicates, listOrders, handleWebhook, cleanup, dashboard, _stats: stats, _applyOrderUpdate: applyOrderUpdate };
}
