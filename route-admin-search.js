// অ্যাডমিন সার্ভার-সাইড সার্চ — শুধু পড়া। পুরো orders/resellers নোড ডাউনলোড না করে বিদ্যমান index ব্যবহার করে:
//   GET /api/admin/search?kind=order&q=<অর্ডার আইডি>     → একটি অর্ডারের সংক্ষিপ্ত তথ্য
//   GET /api/admin/search?kind=phone&q=<মোবাইল নাম্বার>   → ওই নাম্বারের অর্ডার, উইথড্র, ডিপোজিট ও রিসেলার
//   GET /api/admin/search?kind=uid&q=<গ্রাহক uid>          → ওই গ্রাহকের অর্ডার
// সীমা: store.queryEqual সর্বোচ্চ ৫টি ফল দেয়। নাম/ঠিকানার আংশিক খোঁজ এই পথে নেই (কোনো index নেই)।
// অর্ডারের বিস্তারিত (items, স্ট্যাটাস বদল) অ্যাডমিন আলাদাভাবে এক-অর্ডার পড়ে নেবে — এখানে items ফেরত যায় না।

import { wrap, makeLimiter } from './cj-safe.js';

const ID_OK = /^[A-Za-z0-9_\-]{1,64}$/;
const normPhone = (s) => {
  let d = String(s || '').replace(/\D/g, '');
  if (d.startsWith('880')) d = '0' + d.slice(3);
  return d.slice(0, 15);
};
const slimOrder = (o) => ({
  fbKey: o.fbKey, id: o.id || o.fbKey || '', status: o.status || '', total: Number(o.total) || 0,
  phone: o.phone || '', customerName: o.customerName || '', timestamp: o.timestamp || '',
  orderType: o.orderType || 'customer', resellerPhone: o.resellerPhone || '',
});
const slimReq = (r) => ({
  fbKey: r.key || r.fbKey || '', amount: Number(r.amount) || 0, status: r.status || '',
  resellerPhone: r.resellerPhone || '', requestedAt: Number(r.requestedAt) || 0,
});

export function mountAdminSearch(app, { auth, store }) {
  const limiter = makeLimiter(60e3, 60);

  app.get('/api/admin/search', limiter, auth.requireAdmin, wrap(async (req, res) => {
    const kind = String(req.query.kind || '');
    const q = String(req.query.q || '').trim();
    if (!q || q.length > 64) return res.status(400).json({ ok: false, code: 'BAD_QUERY' });

    if (kind === 'order') {
      if (!ID_OK.test(q)) return res.status(400).json({ ok: false, code: 'BAD_ORDER_ID' });
      const o = await store.get('orders/' + q);
      return res.json({ ok: true, kind, orders: o ? [slimOrder({ fbKey: q, ...o })] : [] });
    }

    if (kind === 'phone') {
      const p = normPhone(q);
      if (p.length < 5) return res.status(400).json({ ok: false, code: 'SHORT_PHONE' });
      const [orders, wds, deps, rs] = await Promise.all([
        store.queryEqual('orders', 'phone', p),
        store.queryEqual('withdrawals', 'resellerPhone', p),
        store.queryEqual('deposits', 'resellerPhone', p),
        store.get('resellers/' + p),
      ]);
      return res.json({
        ok: true, kind, phone: p,
        orders: orders.map(slimOrder),
        withdrawals: wds.map(slimReq),
        deposits: deps.map(slimReq),
        reseller: rs ? { phone: p, name: rs.name || '', status: rs.status || '' } : null,
      });
    }

    if (kind === 'uid') {
      if (!ID_OK.test(q)) return res.status(400).json({ ok: false, code: 'BAD_UID' });
      const orders = await store.queryEqual('orders', 'uid', q);
      return res.json({ ok: true, kind, orders: orders.map(slimOrder) });
    }

    return res.status(400).json({ ok: false, code: 'BAD_KIND' });
  }));
}
