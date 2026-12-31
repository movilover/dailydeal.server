// DropBazarBD রুট। বিদ্যমান app.js-এর 'extra' হুক দিয়ে বসে (server.js দেখুন)। CJ রুটের মতোই কাঠামো।
//   অ্যাডমিন:  /api/admin/dbz/*          → Firebase ID-টোকেন + ADMIN_EMAIL (auth.requireAdmin)
//   ওয়েবহুক:  POST /api/webhooks/dropbazar → শুধু HMAC-SHA256 সিগনেচার (raw body; app.js-এ express.raw বসানো)
import express from 'express';
import { HttpError, wrap, makeLimiter, jsonOnly } from './cj-safe.js';
import { createDbz } from './dbz-core.js';
import { createPriceAudit } from './price-audit.js';
import { log as slog } from './log.js';
import { guardedBooking } from './booking-guard.js';

const errHandler = (err, req, res, next) => {            // eslint-disable-line no-unused-vars
  const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status >= 500) slog('error', 'dbz-route', { path: req.path, err: String(err.message).slice(0, 200) });
  if (res.headersSent) return;
  res.status(status).json({ ok: false, message: status >= 500 && !(err instanceof HttpError) ? 'Server error' : err.message });
};

export function mountDbz(app, { auth, store, newKey, encKey, env = process.env, fetchImpl, now, sleep }) {
  const core = createDbz({ store, newKey, encKey, env, ...(fetchImpl ? { fetchImpl } : {}), ...(now ? { now } : {}), ...(sleep ? { sleep } : {}) });
  const audit = createPriceAudit({ store, env, ...(now ? { now } : {}) });   // শুধু পড়া; চেকআউট আটকায় না
  // সবার জন্য খোলা, কোনো গোপন তথ্য নেই: অ্যাডমিন প্যানেল জানতে পারে মডিউলটি এই সার্ভারে আছে কিনা
  app.get('/api/dbz/ping', (_q, res) => res.json({ ok: true, module: 'dropbazarbd', ver: 1 }));
  const A = express.Router();
  A.use(jsonOnly, auth.requireAdmin);
  const writeLimit = makeLimiter(60e3, 120);
  A.use((req, res, next) => (req.method === 'GET' ? next() : writeLimit(req, res, next)));
  const by = (req) => req.user.email;
  const ok = (res, o = {}) => res.json({ ok: true, ...o });

  /* ----- অর্ডার-মূল্য অডিট: রিপোর্ট ও ম্যানুয়াল রান (শুধু অ্যাডমিন) ----- */
  A.get('/price-audit', wrap(async (req, res) => ok(res, await audit.report(Number(req.query.limit) || 50))));
  A.post('/price-audit/run', wrap(async (_req, res) => ok(res, { result: await audit.run() })));

  /* ----- সংযোগ / সেটিংস / গোপন তথ্য ----- */
  A.get('/status', wrap(async (req, res) => ok(res, { ...(await core.status()), webhookUrl: (env.RENDER_EXTERNAL_URL || (req.protocol + '://' + req.get('host'))).replace(/\/+$/, '') + '/api/webhooks/dropbazar' })));
  A.put('/settings', wrap(async (req, res) => ok(res, { settings: await core.saveSettings(req.body || {}) })));
  A.put('/secrets', wrap(async (req, res) => {                                    // লেখা-মাত্র; উত্তরে কখনো মান ফেরত যায় না
    const b = req.body || {}; if (b.token !== undefined) await core.setSecret('token', b.token); if (b.webhook !== undefined) await core.setSecret('webhook', b.webhook);
    await core.log({ type: 'secrets-updated', by: by(req), token: b.token !== undefined, webhook: b.webhook !== undefined }); ok(res, { secrets: await core.secretStatus() });
  }));
  A.post('/test', wrap(async (_q, res) => ok(res, { result: await core.testConnection() })));
  A.get('/wallet', wrap(async (_q, res) => ok(res, { wallet: await core.wallet() })));
  A.get('/dashboard', wrap(async (_q, res) => ok(res, { dashboard: await core.dashboard() })));
  A.get('/logs', wrap(async (req, res) => ok(res, { list: await core.history(parseInt(req.query.limit) || 200) })));

  /* ----- ক্যাটাগরি ও ম্যাপিং ----- */
  A.get('/supplier-categories', wrap(async (req, res) => ok(res, req.query.refresh === '1' ? { at: Date.now(), list: await core.listCategories() } : await core.cachedCategories())));
  A.get('/bana-categories', wrap(async (_q, res) => ok(res, { list: await core.banaCategories() })));
  A.get('/catmap', wrap(async (_q, res) => ok(res, { map: await core.loadCatMap() })));
  A.put('/catmap', wrap(async (req, res) => ok(res, { map: await core.saveCatMap(req.body && req.body.map) })));
  A.post('/catmap/bulk-assign', wrap(async (req, res) => ok(res, await core.bulkAssignCategory(req.body && req.body.pids, req.body && req.body.banaCat, by(req)))));

  /* ----- সাপ্লায়ার ক্যাটালগ (সার্ভার-সাইড পেজিনেশন) ----- */
  A.get('/products', wrap(async (req, res) => {
    const q = req.query; const pg = await core.listProducts({ page: q.page, perPage: q.per_page, search: q.search, categoryId: q.category_id, updatedSince: q.updated_since });
    let rows = await core.annotate(pg.rows);
    if (q.stock === 'in') rows = rows.filter((r) => r.stock !== false); else if (q.stock === 'out') rows = rows.filter((r) => r.stock === false);   // পেজ-ভিত্তিক ফিল্টার (API-তে stock ফিল্টার নেই)
    if (q.imported === 'yes') rows = rows.filter((r) => r.importStatus === 'imported' || r.importStatus === 'linked'); else if (q.imported === 'no') rows = rows.filter((r) => r.importStatus !== 'imported' && r.importStatus !== 'linked');
    ok(res, { ...pg, rows });
  }));
  A.get('/products/:id/media', wrap(async (req, res) => ok(res, await core.productMedia(req.params.id))));
  A.get('/products/:id', wrap(async (req, res) => { const np = await core.getProduct(req.params.id); const [row] = await core.annotate([np]); ok(res, { product: row }); }));
  A.get('/feed', wrap(async (req, res) => { const q = req.query; ok(res, await core.listFeed({ page: q.page, perPage: q.per_page, search: q.search, categoryId: q.category_id, skipImported: q.skip_imported === '1' })); }));   // এক পোস্ট = এক কার্ড
  A.post('/feed/remove', wrap(async (req, res) => ok(res, await core.removeSiteProduct(req.body || {}, by(req)))));                    // সাইটের পণ্য শুধু মুছে ফেলা (ব্যাকআপসহ)
  A.post('/feed/replace', wrap(async (req, res) => ok(res, await core.replaceOnSite(req.body || {}, by(req)))));                  // সাইটের পুরনো পণ্য সরিয়ে সাপ্লায়ারেরটা বসানো
  A.get('/posts', wrap(async (req, res) => { const q = req.query; ok(res, await core.listPosts({ page: q.page, perPage: q.per_page, search: q.search, categoryId: q.category_id, boost: q.boost === '1', updatedSince: q.updated_since })); }));
  A.get('/posts/:groupId', wrap(async (req, res) => ok(res, { post: await core.getPost(req.params.groupId) })));

  /* ----- ইম্পোর্ট ----- */
  A.post('/import', wrap(async (req, res) => ok(res, await core.importItems(req.body && req.body.items, by(req)))));
  A.post('/import/all', wrap(async (req, res) => ok(res, { job: await core.startImportAll(req.body || {}, by(req)) })));
  A.get('/jobs', wrap(async (_q, res) => ok(res, await core.jobs())));
  A.get('/imported', wrap(async (req, res) => ok(res, await core.listImported({ page: req.query.page, size: req.query.size, q: req.query.q, filter: req.query.filter, cat: req.query.cat }))));
  A.get('/imported/duplicates', wrap(async (_q, res) => ok(res, { list: await core.importedDuplicates() })));
  A.post('/imported/duplicates/ack', wrap(async (req, res) => ok(res, await core.ackDuplicates(req.body || {}, by(req)))));          // "সমস্যা নেই"
  A.post('/imported/duplicates/ack-reset', wrap(async (req, res) => ok(res, await core.resetDupAck(by(req)))));
  A.post('/imported/duplicates/clean', wrap(async (req, res) => ok(res, await core.cleanDuplicates(req.body || {}, by(req)))));   // mode: extras | group
  A.post('/imported/reconcile', wrap(async (_q, res) => ok(res, await core.reconcileStale())));                              // মৃত লিংক/ক্লেইম পরিষ্কার
  A.post('/imported/backfill-groups', wrap(async (_q, res) => ok(res, await core.backfillGroupReps())));
  A.get('/imported/summary', wrap(async (_q, res) => ok(res, await core.importedSummary())));
  A.get('/inspect/:pid', wrap(async (req, res) => ok(res, await core.inspect(req.params.pid))));
  A.post('/imported/refresh-media', wrap(async (req, res) => ok(res, await core.refreshMedia(req.body || {}))));
  A.put('/imported/:pid', wrap(async (req, res) => ok(res, await core.editImported(req.params.pid, req.body || {}, by(req)))));
  A.put('/imported/:pid/images', wrap(async (req, res) => ok(res, await core.setImportedImages(req.params.pid, req.body || {}, by(req)))));   // ছবি বদলানো (লিংক)
  A.post('/imported/check-images', wrap(async (req, res) => ok(res, await core.checkImages(req.body || {}, by(req)))));                  // ভাঙা ছবি শনাক্ত
  A.post('/imported/backfill-ids', wrap(async (_q, res) => ok(res, await core.backfillIds())));
  A.post('/imported/delete', wrap(async (req, res) => ok(res, await core.deleteImported(req.body || {}, by(req)))));
  A.post('/imported/active', wrap(async (req, res) => ok(res, await core.setActive(req.body && req.body.pids, !!(req.body && req.body.active)))));

  /* ----- প্রফিট ----- */
  A.post('/pricing/preview', wrap(async (req, res) => ok(res, await core.pricingPreview(req.body || {}))));
  A.post('/pricing/apply', wrap(async (req, res) => ok(res, await core.applyPricing(req.body || {}, by(req)))));
  A.put('/pricing/product/:pid', wrap(async (req, res) => ok(res, await core.setProductPricing(req.params.pid, req.body || {}, by(req)))));

  /* ----- নরমাল সাইট ----- */
  A.get('/normal/summary', wrap(async (req, res) => ok(res, await core.normalSummary())));
  A.post('/normal/publish', wrap(async (req, res) => ok(res, await core.publishNormal(req.body || {}, by(req)))));
  A.post('/normal/remove', wrap(async (req, res) => ok(res, await core.unpublishNormal(req.body || {}, by(req)))));

  /* ----- ডুপ্লিকেট রিভিউ ----- */
  A.get('/dup', wrap(async (_q, res) => ok(res, { list: await core.dupList() })));
  A.post('/dup/:pid/resolve', wrap(async (req, res) => ok(res, await core.resolveDup(req.params.pid, req.body && req.body.action, { linkKey: req.body && req.body.linkKey, by: by(req) }))));

  /* ----- সিঙ্ক ----- */
  A.post('/sync/run', wrap(async (req, res) => ok(res, await core.startSync({ full: !!(req.body && req.body.full), by: by(req) }))));
  A.get('/sync', wrap(async (_q, res) => ok(res, { last: (await store.get('serverState/dbz/sync/last')) || null, state: (await store.get('serverState/dbz/sync/state')) || null })));

  /* ----- লোকেশন ----- */
  A.get('/locations/districts', wrap(async (_q, res) => ok(res, { list: await core.districts() })));
  A.get('/locations/districts/:id/thanas', wrap(async (req, res) => ok(res, { list: await core.thanas(req.params.id) })));
  A.put('/locmap', wrap(async (req, res) => { const b = req.body || {}; await core.saveLoc(b.kind, b.key, b.id); ok(res); }));

  /* ----- অর্ডার (প্রিভিউ → অ্যাডমিন কনফার্ম → সাবমিট) ----- */
  A.get('/orders', wrap(async (_q, res) => ok(res, { list: await core.listOrders() })));
  A.post('/orders/prepare', wrap(async (req, res) => ok(res, { prep: await core.prepareOrder(req.body && req.body.orderKey, { district_id: req.body && req.body.district_id, thana_id: req.body && req.body.thana_id, address: req.body && req.body.address }, by(req)) })));
  // বুকিং গার্ড: idempotencyKey + অর্ডার-লক; ডাবল ক্লিক/রিট্রাইতে সাপ্লায়ারে একটিই অর্ডার যায় (booking-guard.js)
  A.post('/orders/submit', wrap(async (req, res) => {
    const b = req.body || {};
    const r = await guardedBooking(store, { orderKey: b.orderKey, idempotencyKey: b.idempotencyKey, run: () => core.submitOrder(b.orderKey, b, by(req)) });
    ok(res, { order: r.result, replayed: r.replayed });
  }));
  A.post('/orders/cancel', wrap(async (req, res) => ok(res, await core.cancelOrder(req.body && req.body.orderKey, by(req)))));
  A.post('/orders/poll', wrap(async (_q, res) => ok(res, await core.pollOrders())));
  A.post('/orders/refresh', wrap(async (req, res) => ok(res, await core.refreshOrder(req.body && req.body.orderKey))));
  A.post('/orders/settle-preview', wrap(async (req, res) => ok(res, { pv: await core.settlePreview(req.body && req.body.orderKey) })));   // অনুমোদনের আগে ব্রেকডাউন + COD মিলানো
  A.post('/orders/settled', wrap(async (req, res) => ok(res, await core.markSettled(req.body && req.body.orderKey, by(req)))));          // অনুমোদনের অডিট
  A.use(errHandler);
  app.use('/api/admin/dbz', A);

  /* ----- ওয়েবহুক (সিগনেচারই একমাত্র অথ) ----- */
  const W = express.Router(); const whLimit = makeLimiter(60e3, 300);
  W.post('/dropbazar', whLimit, wrap(async (req, res) => {
    if (!Buffer.isBuffer(req.body)) return res.status(400).json({ ok: false, code: 'NO_RAW_BODY' });         // app.js-এ express.raw না থাকলে
    const r = await core.handleWebhook({ raw: req.body, headers: req.headers }); res.status(r.status).json(r.body);
  }));
  W.use(errHandler);
  app.use('/api/webhooks', W);

  // নির্ধারিত সিঙ্ক ও পরিষ্কার-পরিচ্ছন্নতা (প্রতি ১০ মিনিটে চেক; সময় না হলে কিছুই করে না)
  const t1 = setInterval(() => core.schedulerTick().catch(() => {}), 10 * 60e3); if (t1.unref) t1.unref();
  const t3 = setInterval(() => core.pollOrders().catch(() => {}), 10 * 60e3); if (t3.unref) t3.unref();
  const t0 = setTimeout(() => core.reconcileStale().then(() => core.backfillIds()).then(() => core.backfillGroupReps()).catch(() => {}), 8000); if (t0.unref) t0.unref();   // সার্ভার চালু হলে একবার: পুরনো পণ্যে আইডি/SKU বসানো
  const t2 = setInterval(() => core.cleanup().catch(() => {}), 6 * 3600e3); if (t2.unref) t2.unref();
  const t4 = setInterval(() => audit.run().catch(() => {}), 15 * 60e3); if (t4.unref) t4.unref();   // অর্ডার-মূল্য অডিট (নতুন অর্ডার, চেকপয়েন্ট সহ)
  return core;
}
