/* ============================================================
   VALENCE GARAGE. Usage counts. js/track.js

   Tells the owner's dashboard what gets used: visits, tabs, cars
   picked, builds saved, errors. privacy.html describes all of it in
   plain words, and the server refuses any field not on its list.

   Never sent: what people type or say to Val, photos, recordings.

   Consent
     - The browser's "do not track" or Global Privacy Control signal
       turns this off without asking.
     - In Europe nothing is counted, and no id is created, until the
       visitor presses OK.
     - Elsewhere it is on, with a notice and a No thanks button.
     - The choice can be changed at any time on the privacy page.

   Never throws and never blocks the app: a failed send is dropped.
   ============================================================ */
(function () {
  'use strict';

  var CHOICE = 'vg-usage-choice-v1';   // 'yes' | 'no'
  var VISITOR = 'vg-visitor-v1';
  var SESSION = 'vg-visit-v1';
  var GAP = 30 * 60 * 1000;            // half an hour away starts a new visit
  var EVERY = 15000;

  var queue = [];
  var tab = 'garage';
  var tabSince = Date.now();
  var errorsSent = 0;

  function get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function set(k, v) { try { localStorage.setItem(k, v); } catch (e) { } }
  function drop(k) { try { localStorage.removeItem(k); } catch (e) { } }

  function zone() {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { return ''; }
  }
  function askFirst() {
    return /^(Europe\/|Atlantic\/(Reykjavik|Canary|Madeira|Azores|Faroe)|Asia\/(Nicosia|Famagusta)|Africa\/Ceuta)/.test(zone());
  }
  function refusedByBrowser() {
    return navigator.globalPrivacyControl === true || navigator.doNotTrack === '1';
  }
  function allowed() {
    var c = get(CHOICE);
    if (c === 'no' || refusedByBrowser() || navigator.webdriver) return false;
    return c === 'yes' || !askFirst();
  }

  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    var b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    var h = Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
    return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-');
  }

  function visitor() {
    var v = get(VISITOR);
    if (!v) { v = uuid(); set(VISITOR, v); }
    return v;
  }

  function visit() {
    var s = null;
    try { s = JSON.parse(get(SESSION) || 'null'); } catch (e) { }
    if (!s || Date.now() - s.at > GAP) s = { id: uuid() };
    s.at = Date.now();
    set(SESSION, JSON.stringify(s));
    return s.id;
  }

  function standalone() {
    try { return matchMedia('(display-mode: standalone)').matches || navigator.standalone === true; }
    catch (e) { return false; }
  }

  function device() {
    var ua = navigator.userAgent;
    var ipad = /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
    var os = ipad ? 'iPadOS' : /iPhone|iPod/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android'
      : /CrOS/.test(ua) ? 'ChromeOS' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'macOS'
      : /Tizen|Web0S|SmartTV/.test(ua) ? 'TV' : /Linux/.test(ua) ? 'Linux' : 'Other';
    var tv = /TV|Tizen|Web0S|BRAVIA|AFT[A-Z]/.test(ua);
    var phone = os === 'iOS' || (os === 'Android' && /Mobile/.test(ua));
    var browser = /Edg/.test(ua) ? 'Edge' : /OPR|Opera/.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung'
      : /CriOS|Chrome/.test(ua) ? 'Chrome' : /FxiOS|Firefox/.test(ua) ? 'Firefox' : /Safari/.test(ua) ? 'Safari' : 'Other';
    return { type: tv ? 'tv' : phone ? 'phone' : (ipad || os === 'Android') ? 'tablet' : 'computer', os: os, browser: browser };
  }

  function version() {
    var m = document.querySelector('meta[name="app-version"]');
    return m ? m.content : '';
  }

  // Only the site a visitor came from, never the page or its address details.
  function cameFrom() {
    try {
      var h = document.referrer ? new URL(document.referrer).hostname : '';
      return h === location.hostname ? '' : h;
    } catch (e) { return ''; }
  }

  // Two letters, from a helper that stores nothing. Asked once per visit.
  var region = null;
  function findRegion() {
    if (region !== null || !allowed()) return Promise.resolve();
    return fetch('https://valence-where.aanyascgarg.workers.dev').then(function (r) {
      return r.ok ? r.text() : '';
    }).then(function (t) { region = /^[A-Z]{2}$/.test(t) ? t : ''; }).catch(function () { });
  }

  function event(name, props) {
    if (!allowed()) return;
    queue.push({ n: name, p: props || {}, t: Date.now() });
    if (queue.length > 60) queue.splice(0, queue.length - 60);
  }

  function closeTabTime() {
    var s = Math.round((Date.now() - tabSince) / 1000);
    tabSince = Date.now();
    if (s >= 1) event('tab_time', { tab: tab, s: Math.min(s, 3600) });
  }

  function send(leaving) {
    if (!allowed()) { queue = []; return; }
    if (navigator.onLine === false) return;
    var batch = queue.splice(0, 40);
    var d = device();
    var token = null;
    function post() {
      var body = JSON.stringify({
        'do': 'track', visitor: visitor(), session: visit(), token: token || undefined,
        device: d.type, os: d.os, browser: d.browser,
        w: screen.width, h: screen.height,
        region: region || undefined, referrer: cameFrom(), standalone: standalone(), version: version(),
        events: batch.map(function (e) {
          return { n: e.n, p: e.p, ago: Math.round((Date.now() - e.t) / 1000) };
        })
      });
      try {
        fetch(window.Cloud.url + '/functions/v1/app', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body, keepalive: true
        }).catch(function () { });
      } catch (e) { }
    }
    if (leaving || !window.Cloud.user()) { post(); return; }
    window.Cloud.token().then(function (t) { token = t; post(); }, post);
  }

  // ---- the notice ----------------------------------------------------------

  function notice() {
    if (get(CHOICE) || refusedByBrowser() || document.getElementById('usage-note')) return;
    var ask = askFirst();
    var bar = document.createElement('div');
    bar.id = 'usage-note';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Privacy choice');
    var p = document.createElement('p');
    p.textContent = ask ? 'May Valence count visits and feature use? ' : 'Valence counts visits and feature use. ';
    var a = document.createElement('a');
    a.href = 'privacy.html';
    a.textContent = 'Privacy';
    p.appendChild(a);
    bar.appendChild(p);
    [['No thanks', 'no'], ['OK', 'yes']].forEach(function (x) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = x[0];
      b.className = x[1] === 'yes' ? 'yes' : '';
      b.addEventListener('click', function () { choose(x[1] === 'yes'); bar.remove(); });
      bar.appendChild(b);
    });
    document.body.appendChild(bar);
  }

  // Saying no also erases what was already counted for this device.
  function choose(yes) {
    var was = allowed();
    var id = get(VISITOR);
    set(CHOICE, yes ? 'yes' : 'no');
    if (yes) {
      if (!was) { tabSince = Date.now(); event('open'); findRegion().then(function () { send(); }); }
      return Promise.resolve();
    }
    queue = [];
    drop(VISITOR); drop(SESSION);
    return id ? window.Cloud.forget(id) : Promise.resolve();
  }

  // ---- wiring --------------------------------------------------------------

  // Clicks counted by element, so the instruments themselves stay untouched.
  var CLICKS = [
    ['#cl-ew-rec, [id^="cl-ew-demo-"], #cl-ew-photo', 'clinic', { tool: 'whisperer' }],
    ['#cl-pc-rec, [id^="cl-pc-demo-"]', 'clinic', { tool: 'padcheck' }],
    ['#cl-lp-calibrate, #cl-lp-measure, [id^="cl-lp-sim-"]', 'clinic', { tool: 'loadpulse' }],
    ['#btn-arrange', 'arrange', {}],
    ['.xray-btn', 'xray', {}],
    ['#btn-duel:not(.abort)', 'duel', {}],
    ['#advisor-orb', 'voice', {}]
  ];
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    CLICKS.forEach(function (c) { if (t.closest(c[0])) event(c[1], c[2]); });
  }, true);
  document.addEventListener('change', function (e) {
    if (e.target && /^cl-ts-/.test(e.target.id || '')) event('clinic', { tool: 'torquesplit' });
  }, true);

  window.addEventListener('appinstalled', function () { event('install'); send(); });

  function report(message, file, line) {
    if (errorsSent >= 5 || !message) return;
    errorsSent++;
    event('error', {
      m: String(message).slice(0, 200),
      f: String(file || '').split('/').pop().split('?')[0].slice(0, 60),
      l: Number(line) || 0, v: version()
    });
  }
  window.addEventListener('error', function (e) { report(e.message, e.filename, e.lineno); });
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason;
    report((r && r.message) || r, 'promise', 0);
  });

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { closeTabTime(); send(true); }
    else { tabSince = Date.now(); }
  });
  window.addEventListener('pagehide', function () { closeTabTime(); send(true); });
  setInterval(function () { if (!document.hidden) { closeTabTime(); send(); } }, EVERY);

  function boot() {
    event('open');
    findRegion().then(function () { send(); });
    // After the opening animation, so the first thing seen is the garage.
    setTimeout(notice, 3500);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();

  window.Track = {
    event: event,
    tab: function (name) { if (name !== tab) { closeTabTime(); tab = name; } },
    allowed: allowed,
    choose: choose
  };
})();
