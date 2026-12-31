// Daily Pay: ব্যালেন্স শুধু সার্ভার বদলায়। reqId দিয়ে ডাবল কাটা বন্ধ।
const r2 = (x) => Math.round(x * 100) / 100;
export function mountDailyPay(app, { auth, db }) {
  app.post('/api/reseller/daily-pay/:op', auth.requireUser, async (req, res) => {
    const bad = (code, s = 400) => res.status(s).json({ ok: false, code });
    try {
      const ph = (/^(01\d{9})@r\.dailydeal\.world$/.exec(req.user.email) || [])[1];
      const b = req.body || {}, amt = r2(Number(b.amount)), id = String(b.reqId || ''), op = req.params.op;
      if (!ph || !/^[\w-]{8,60}$/.test(id) || !(amt > 0 && amt <= 100000) || !['transfer', 'recharge'].includes(op)) return bad('BAD_REQ');
      const val = async (p) => (await db.ref(p).once('value')).val();
      const cfg = (await val('resellerConfig')) || {};
      let comm = 0, rec = null;
      if (op === 'recharge') {
        const x = b.rec || {};
        if (!/^01[3-9]\d{8}$/.test(x.number) || cfg.rechargeEnabled === false || cfg.features?.recharge === false) return bad('NOT_ALLOWED');
        const offer = x.pkgId ? Object.values(cfg.dpOffers || {}).find((o) => o.id === x.pkgId && o.active !== false) : null;
        if (x.pkgId && (!offer || Number(offer.price) !== amt)) return bad('OFFER_MISMATCH');
        const per = Number(cfg.dpPer1000 ?? 15);
        const pct = offer && offer.comm !== '' && offer.comm != null ? Number(offer.comm) : (per >= 0 ? per / 10 : 1.5);
        comm = r2(amt * pct / 100);
        const s = (v) => String(v || '').slice(0, 40);
        rec = { resellerPhone: ph, number: x.number, operator: s(x.operator), operatorLabel: s(x.operatorLabel), type: s(x.type), simType: s(x.simType), pkg: s(offer?.title), pkgId: offer?.id || null, isOffer: !!offer, amount: amt, commission: comm, dailyPay: true, status: 'pending', requestedAt: Date.now() };
      }
      let why = 'FAILED';
      const tx = await db.ref('resellers/' + ph).transaction((c) => {
        if (c === null) return c;
        if (c.status !== 'approved') { why = 'NOT_APPROVED'; return; }
        if (c.dpTx?.[id]) { why = 'DUPLICATE'; return; }
        const w = Number(c.walletBalance) || 0, d = Number(c.dailyPayBalance) || 0;
        if (op === 'transfer') {
          if (amt > w - (Number(c.deliveryDue) || 0)) { why = 'insufficient'; return; }
          c.walletBalance = r2(w - amt); c.dailyPayBalance = r2(d + amt);
        } else {
          if (amt > d) { why = 'insufficient'; return; }
          c.dailyPayBalance = r2(d - amt + comm);
        }
        c.dpTx = c.dpTx || {};
        c.dpTx[id] = op === 'transfer' ? { type: 'wallet_transfer', source: 'main', amount: amt, status: 'done', at: Date.now() }
          : { type: 'recharge', amount: -amt, commission: comm, number: rec.number, reqId: id, status: 'done', at: Date.now() };
        return c;
      });
      if (!tx.committed || !tx.snapshot.val()) return bad(why, 409);
      if (rec) try { await db.ref('rechargeRequests/' + id).set(rec); } catch (e) {
        await db.ref('resellers/' + ph).transaction((c) => { if (c?.dpTx?.[id]) { c.dailyPayBalance = r2((Number(c.dailyPayBalance) || 0) + amt - comm); delete c.dpTx[id]; } return c; });
        throw e;
      }
      res.json({ ok: true, balance: tx.snapshot.val().dailyPayBalance });
    } catch (e) { console.error('dailypay', e.message); bad('FAILED', 500); }
  });
}
