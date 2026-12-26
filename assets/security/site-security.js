/*!
 * Daily Deal — assets/security/site-security.js
 *
 * এই ফাইল যা করে:
 *  1. window.DDSec.api(path, opts)  — সার্ভারে JSON অনুরোধ: টাইমআউট, রিট্রাই, ক্যাশ,
 *                                     Render কোল্ড-স্টার্টের জন্য ধৈর্য (patient), 4xx-এ সাথে সাথে এরর।
 *  2. keepAlive                      — DD_CONFIG.keepAlive !== false হলে /healthz পিং (সার্ভার ঘুমে না যায়)।
 *  3. frameBust                      — DD_CONFIG.frameBust === true হলে iframe থেকে নিজেকে মুক্ত করে।
 *  4. বাইরের লিংক                    — target="_blank" লিংকে rel="noopener noreferrer" বসায় (reverse-tabnabbing রোধ)।
 *  5. DDSec.esc / DDSec.safeUrl     — HTML escape ও নিরাপদ URL (http/https/mailto/tel ছাড়া সব বাতিল)।
 *
 * সীমাবদ্ধতা: ব্রাউজারের স্ক্রিপ্ট ডেটা সুরক্ষা দিতে পারে না। আসল সুরক্ষা Firebase রুলস
 * (database.rules.json) ও সার্ভারে (অ্যাডমিন টোকেন/ভূমিকা যাচাই)। এই ফাইল সেই সুরক্ষার উপরে একটি স্তর মাত্র।
 */
(function () {
  'use strict';

  var cfg = window.DD_CONFIG || {};

  function base() {
    return String(cfg.renderUrl || '').trim().replace(/\/+$/, '');
  }

  /* ───────── 3. frameBust ───────── */
  if (cfg.frameBust === true) {
    try {
      if (window.top !== window.self) window.top.location.href = window.self.location.href;
    } catch (e) { /* ক্রস-অরিজিন হলে ব্রাউজার বাধা দেয় — নীরবে চলবে */ }
  }

  function httpError(status, message) {
    var e = new Error(message);
    e.status = status;
    return e;
  }

  var memo = {};
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  /* ───────── 1. DDSec.api ───────── */
  // opts: { method, body, cache (সেকেন্ড, শুধু GET), timeout (ms), retries (নেটওয়ার্ক/৫xx-এ), patient (কোল্ড স্টার্টের জন্য দীর্ঘ টাইমআউট) }
  async function api(path, opts) {
    opts = opts || {};
    var root = base();
    if (!root) throw httpError(0, 'সার্ভার URL সেট করা নেই');
    var url = root + (String(path).charAt(0) === '/' ? path : '/' + path);
    var method = String(opts.method || 'GET').toUpperCase();
    var hasBody = opts.body !== undefined && method !== 'GET';
    var cacheKey = method === 'GET' ? url : null;

    if (cacheKey && opts.cache && memo[cacheKey] && memo[cacheKey].exp > Date.now()) return memo[cacheKey].val;

    var timeout = opts.timeout || (opts.patient ? 45000 : 15000);
    // POST/PUT/PATCH/DELETE-এ ডিফল্টে রিট্রাই নেই — টাইমআউটের পর আবার পাঠালে অর্ডার/পেমেন্ট দুইবার হতে পারে
    var retries = opts.retries == null ? (method === 'GET' ? 1 : 0) : Math.max(0, opts.retries | 0);
    var last = null;

    for (var attempt = 0; attempt <= retries; attempt++) {
      var ctl = new AbortController();
      var timer = setTimeout(function () { ctl.abort(); }, timeout);
      try {
        var res = await fetch(url, {
          method: method,
          headers: hasBody ? { 'Content-Type': 'application/json' } : {},
          body: hasBody ? JSON.stringify(opts.body) : undefined,
          signal: ctl.signal,
          credentials: 'omit',
          cache: 'no-store'
        });
        clearTimeout(timer);
        var text = await res.text();
        var j = {};
        try { j = text ? JSON.parse(text) : {}; } catch (e) { j = {}; }

        if (res.ok && j.ok !== false) {
          if (cacheKey && opts.cache) memo[cacheKey] = { val: j, exp: Date.now() + opts.cache * 1000 };
          return j;
        }
        var msg = j.message || j.error || j.code || ('HTTP ' + res.status);
        var serverErr = httpError(res.status, String(msg));
        if (res.status >= 400 && res.status < 500) throw serverErr;   // ক্লায়েন্ট ভুল — আবার চেষ্টা নয়
        last = serverErr;                                              // ৫xx — রিট্রাই
      } catch (e) {
        clearTimeout(timer);
        if (e && e.status >= 400 && e.status < 500) throw e;
        last = e && e.name === 'AbortError'
          ? httpError(0, 'সময় শেষ — সংযোগ ধীর বা সার্ভার জাগছে, একটু পরে আবার চেষ্টা করুন')
          : httpError(0, (e && e.message) || 'নেটওয়ার্ক সমস্যা');
      }
      if (attempt < retries) await sleep(1500 * (attempt + 1));
    }
    throw last || httpError(0, 'অনুরোধ ব্যর্থ');
  }

  /* ───────── 5. escape / URL ───────── */
  var ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ESC[c]; });
  }
  function safeUrl(u) {
    try {
      var x = new URL(String(u), window.location.href);
      return ['http:', 'https:', 'mailto:', 'tel:'].indexOf(x.protocol) >= 0 ? x.href : '';
    } catch (e) { return ''; }
  }

  /* ───────── 4. বাইরের লিংক ───────── */
  function hardenAnchor(a) {
    var parts = (a.getAttribute('rel') || '').split(/\s+/).filter(Boolean);
    if (parts.indexOf('noopener') < 0) parts.push('noopener');
    if (parts.indexOf('noreferrer') < 0) parts.push('noreferrer');
    a.setAttribute('rel', parts.join(' '));
  }
  function hardenAll(root) {
    root.querySelectorAll('a[target="_blank"]').forEach(hardenAnchor);
  }

  /* ───────── 2. keepAlive ───────── */
  function startKeepAlive() {
    if (cfg.keepAlive === false || !base()) return;
    var ping = function () {
      if (document.visibilityState !== 'visible') return;
      fetch(base() + '/healthz', { cache: 'no-store', credentials: 'omit' }).catch(function () {});
    };
    setTimeout(ping, 3000);
    setInterval(ping, 10 * 60 * 1000);
  }

  function boot() {
    hardenAll(document);
    if (window.MutationObserver) {
      new MutationObserver(function (muts) {
        muts.forEach(function (m) {
          m.addedNodes.forEach(function (n) {
            if (n.nodeType !== 1) return;
            if (n.matches && n.matches('a[target="_blank"]')) hardenAnchor(n);
            else if (n.querySelectorAll) hardenAll(n);
          });
        });
      }).observe(document.body || document.documentElement, { childList: true, subtree: true });
    }
    startKeepAlive();
  }

  window.DDSec = { api: api, esc: esc, safeUrl: safeUrl, version: 1 };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
