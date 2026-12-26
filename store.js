// Storage abstraction: Firebase RTDB (Admin SDK) in production, in-memory for tests.
const norm = (p) => String(p).replace(/^\/+|\/+$/g, '');
export function rtdbStore(db) {
  const r = (p) => db.ref(norm(p));
  return {
    async get(p) { const s = await r(p).get(); return s.exists() ? s.val() : null; },
    set: (p, v) => r(p).set(v),
    update: (p, v) => r(p).update(v),
    remove: (p) => r(p).remove(),
    // Admin SDK's first pass sees null (no local cache). A callback that returns undefined on that pass aborts
    // before the server value arrives, so seed the first pass with the real value read once up front.
    async transaction(p, fn) {
      const node = r(p);
      const seed = (await node.get()).val() ?? null;
      let attempt = 0;
      const res = await node.transaction((cur) => { attempt++; return fn(attempt === 1 && cur === null ? seed : cur); });
      return { committed: res.committed, value: res.snapshot.val() };
    },
    // সীমাহীন ফিল্টার-কোয়েরি: সার্ভার শুধু মিলে যাওয়া রেকর্ড পাঠায় (পুরো নোড নামে না)। child নেস্টেড পাথ হতে পারে, যেমন 'source/supplierId'
    async queryAll(p, child, value) {
      const s = await r(p).orderByChild(child).equalTo(value).get();
      const out = []; s.forEach((c) => { out.push({ key: c.key, ...c.val() }); }); return out;
    },
    async queryEqual(p, child, value) {
      const s = await r(p).orderByChild(child).equalTo(value).limitToFirst(5).get();
      const out = []; s.forEach((c) => { out.push({ key: c.key, ...c.val() }); }); return out;
    },
    // ধারাবাহিক পেজ: child-এর মান >= startAt, ছোট থেকে বড় ক্রমে, সর্বোচ্চ limit টি (পুরো নোড নয়)। child-এ .indexOn থাকা জরুরি
    async queryRange(p, child, startAt, limit = 200) {
      const s = await r(p).orderByChild(child).startAt(startAt).limitToFirst(limit).get();
      const out = []; s.forEach((c) => { out.push({ key: c.key, ...c.val() }); }); return out;
    },
  };
}
export function memoryStore(seed = {}) {
  const root = JSON.parse(JSON.stringify(seed));
  const parts = (p) => norm(p).split('/').filter(Boolean);
  const getNode = (p) => { let n = root; for (const k of parts(p)) { if (n == null || typeof n !== 'object' || !(k in n)) return null; n = n[k]; } return n ?? null; };
  const setNode = (p, v) => {
    const ks = parts(p); if (!ks.length) throw new Error('root-write');
    let n = root; for (const k of ks.slice(0, -1)) { if (typeof n[k] !== 'object' || n[k] === null) n[k] = {}; n = n[k]; }
    const last = ks[ks.length - 1];
    if (v === null || v === undefined) delete n[last]; else n[last] = JSON.parse(JSON.stringify(v));
    for (let i = ks.length - 1; i > 0; i--) { const pp = ks.slice(0, i).join('/'); const pn = getNode(pp); if (pn && typeof pn === 'object' && !Object.keys(pn).length) setNode(pp, null); else break; }
  };
  return {
    async get(p) { const v = getNode(p); return v == null ? null : JSON.parse(JSON.stringify(v)); },
    async set(p, v) { setNode(p, v); },
    async update(p, v) { for (const [k, x] of Object.entries(v)) setNode(norm(p) + '/' + k, x); },
    async remove(p) { setNode(p, null); },
    async transaction(p, fn) {
      const cur = getNode(p); const next = fn(cur == null ? null : JSON.parse(JSON.stringify(cur)));
      if (next === undefined) return { committed: false, value: cur }; setNode(p, next); return { committed: true, value: next };
    },
    async queryAll(p, child, value) {
      const n = getNode(p) || {}; const at = (v) => String(child).split('/').reduce((x, k) => (x && typeof x === 'object' ? x[k] : undefined), v);
      return Object.entries(n).filter(([, v]) => v && at(v) === value).map(([key, v]) => ({ key, ...v }));
    },
    async queryEqual(p, child, value) {
      const n = getNode(p) || {}; return Object.entries(n).filter(([, v]) => v && v[child] === value).slice(0, 5).map(([key, v]) => ({ key, ...v }));
    },
    async queryRange(p, child, startAt, limit = 200) {
      const n = getNode(p) || {}; const at = (v) => String(child).split('/').reduce((x, k) => (x && typeof x === 'object' ? x[k] : undefined), v);
      return Object.entries(n)
        .filter(([, v]) => v && typeof at(v) === typeof startAt && at(v) >= startAt)
        .sort((a, b) => { const x = at(a[1]), y = at(b[1]); return (x < y ? -1 : x > y ? 1 : 0) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0); })
        .slice(0, limit).map(([key, v]) => ({ key, ...v }));
    },
    _root: root,
  };
}
