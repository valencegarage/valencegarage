/* ============================================================
   VALENCE GARAGE. Service worker. sw.js

   Two jobs:
     1. Make the app genuinely installable. Chrome and Edge only offer a
        real install when a service worker with a fetch handler exists.
     2. Work offline, cars included.

   What is kept, and when:
     SHELL    the whole app: page, every script, styles, artwork. Saved
              the moment the worker installs, so one visit is enough.
     MODELS   each 3D car, saved the first time it is opened. All sixteen
              together are about 200 MB, so only the last MAX_CARS stay.
     FONTS    Google Fonts, so offline looks the same.

   Nobody can get stuck on an old build:
     The app page is NETWORK FIRST. The cache is only the fallback.
     version.json is NEVER cached, so the update check sees the truth.
     Scripts and styles carry ?v= stamps, so a new build asks for new
     addresses. MODELS and FONTS survive updates: they do not change.
   ============================================================ */

var VERSION = 'v72';
var SHELL = 'valence-shell-' + VERSION;
var MODELS = 'valence-models-v1';
var FONTS = 'valence-fonts-v1';
var MAX_CARS = 8;

// Files the page only asks for later, so they cannot be read out of it.
var LATER = [
  'manifest.webmanifest', 'privacy.html', 'credits.html',
  'vendor/three.min.js', 'vendor/GLTFLoader.js', 'vendor/OrbitControls.js'
];

function save(cache, url) {
  // One missing file must not cost the whole offline app.
  return fetch(url, { cache: 'no-cache' }).then(function (r) {
    if (r.ok) return cache.put(url, r);
  }).catch(function () { });
}

self.addEventListener('install', function (event) {
  event.waitUntil(caches.open(SHELL).then(function (cache) {
    // Read the list out of the page itself. A hand-kept list goes stale the
    // first time someone adds a script.
    return fetch('./index.html', { cache: 'no-cache' }).then(function (r) {
      if (!r.ok) throw new Error('no page');
      var copy = r.clone();
      return cache.put('./index.html', copy).then(function () { return r.text(); });
    }).then(function (html) {
      var found = (html.match(/(?:src|href)="(?:js|assets|icons|style)[^"]+"/g) || [])
        .map(function (m) { return m.split('"')[1]; });
      function text(start) {
        var u = found.filter(function (x) { return x.indexOf(start) === 0; })[0];
        return u ? fetch(u, { cache: 'no-cache' }).then(function (r) { return r.text(); }) : Promise.resolve('');
      }
      return Promise.all([text('style.css'), text('js/cars.js')])
        .then(function (both) {
          var text = both[0];
          (both[1].match(/id: '[^']+'/g) || []).forEach(function (m) { found.push('assets/cars/' + m.split("'")[1] + '.webp'); });
          var art = (text.match(/url\("(assets\/[^"]+)"\)/g) || []).map(function (m) { return m.split('"')[1]; });
          var all = found.concat(art, LATER).filter(function (u, i, a) { return a.indexOf(u) === i; });
          return Promise.all(all.map(function (u) { return save(cache, u); }));
        });
    });
  }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (event) {
  event.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.map(function (k) {
      if (k !== SHELL && k !== MODELS && k !== FONTS) return caches.delete(k);
    }));
  }).then(function () { return self.clients.claim(); }));
});

function trimCars(cache) {
  return cache.keys().then(function (keys) {
    var cars = keys.filter(function (r) { return !/podium|trophy/.test(r.url); });
    return Promise.all(cars.slice(0, Math.max(0, cars.length - MAX_CARS)).map(function (r) {
      return cache.delete(r);
    }));
  });
}

function car(event) {
  var req = event.request;
  return caches.open(MODELS).then(function (cache) {
    return cache.match(req.url).then(function (hit) {
      if (hit) return hit;
      return fetch(req).then(function (res) {
        if (res.status === 200) {
          var copy = res.clone();
          event.waitUntil(cache.put(req.url, copy)
            .then(function () { return trimCars(cache); })
            .catch(function () {
              // Out of room: drop the oldest car so the next one can be kept.
              return cache.keys().then(function (k) { if (k[0]) return cache.delete(k[0]); });
            }));
        }
        return res;
      });
    });
  });
}

function font(event) {
  return caches.open(FONTS).then(function (cache) {
    return cache.match(event.request).then(function (hit) {
      return hit || fetch(event.request).then(function (res) {
        if (res.ok || res.type === 'opaque') event.waitUntil(cache.put(event.request, res.clone()).catch(function () { }));
        return res;
      });
    });
  });
}

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;
  var url;
  try { url = new URL(req.url); } catch (e) { return; }

  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    event.respondWith(font(event));
    return;
  }
  // Accounts, analytics and the AI always go straight to the network.
  if (url.origin !== self.location.origin) return;
  if (url.pathname.indexOf('version.json') !== -1) return;
  // The owner's dashboard is live data; there is nothing to show offline.
  if (url.pathname.indexOf('/admin') !== -1) return;
  // Video players ask for pieces of a file, which a cache cannot answer.
  if (req.headers.has('range')) return;

  if (/\.glb$/i.test(url.pathname)) { event.respondWith(car(event)); return; }

  if (req.mode === 'navigate') {
    // Only the app page itself may replace the saved app page.
    var isApp = /\/(index\.html)?$/.test(url.pathname);
    event.respondWith(fetch(req).then(function (res) {
      if (isApp && res.ok) {
        var copy = res.clone();
        event.waitUntil(caches.open(SHELL).then(function (c) { return c.put('./index.html', copy); }).catch(function () { }));
      }
      return res;
    }).catch(function () {
      return caches.match(isApp ? './index.html' : req, { ignoreSearch: true }).then(function (hit) {
        return hit || caches.match('./index.html');
      });
    }));
    return;
  }

  event.respondWith(caches.match(req).then(function (hit) {
    if (hit) return hit;
    return fetch(req).then(function (res) {
      if (res.status === 200 && res.type === 'basic') {
        var copy = res.clone();
        event.waitUntil(caches.open(SHELL).then(function (c) { return c.put(req, copy); }).catch(function () { }));
      }
      return res;
    }).catch(function () {
      return caches.match(req, { ignoreSearch: true }).then(function (near) { return near || Response.error(); });
    });
  }));
});
