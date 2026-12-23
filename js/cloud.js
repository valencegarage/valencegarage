/* ============================================================
   VALENCE GARAGE. Accounts connection. js/cloud.js

   A small client for the Valence database (Supabase): sign up, sign
   in, stay signed in, and call the server. Used by the app and by the
   owner's dashboard. No library, so the app keeps loading fast and
   offline.

   KEY below is the publishable key. It is meant to be public: it only
   identifies the project. What anyone can read or write is decided by
   the database's own rules, which let a person reach their own rows
   and nothing else.
   ============================================================ */
(function () {
  'use strict';

  var URL_BASE = 'https://oiwihydwjywbsehwloof.supabase.co';
  var KEY = 'sb_publishable_KHxCelXBt09Q5NP9x8fi7w_clGCw1Ba';
  var STORE = 'vg-account-v1';

  var session = read();
  var refreshing = null;
  var listeners = [];

  function read() {
    try {
      var s = JSON.parse(localStorage.getItem(STORE) || 'null');
      return s && s.access_token && s.refresh_token && s.user ? s : null;
    } catch (e) { return null; }
  }

  function keep(s) {
    session = s;
    try {
      if (s) localStorage.setItem(STORE, JSON.stringify(s));
      else localStorage.removeItem(STORE);
    } catch (e) { /* private window: signed in until the tab closes */ }
  }

  function announce() {
    listeners.forEach(function (fn) { try { fn(user()); } catch (e) { } });
  }

  function user() { return session ? session.user : null; }

  function shape(j) {
    var u = j.user || {};
    var meta = u.user_metadata || {};
    return {
      access_token: j.access_token,
      refresh_token: j.refresh_token,
      expires_at: Date.now() + (j.expires_in || 3600) * 1000,
      user: { id: u.id, email: u.email || '', name: meta.full_name || meta.name || '' }
    };
  }

  function auth(path, body, token) {
    return fetch(URL_BASE + '/auth/v1/' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: Object.assign({ apikey: KEY, 'Content-Type': 'application/json' },
        token ? { Authorization: 'Bearer ' + token } : {}),
      body: body === undefined ? undefined : JSON.stringify(body)
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) {
          var e = new Error(j.msg || j.error_description || j.message || 'Could not reach your account.');
          e.status = r.status;
          throw e;
        }
        return j;
      });
    });
  }

  // A valid access token, or null when signed out. Refreshes shortly before
  // expiry; parallel callers share one refresh, because a refresh token works
  // only once. Only a real refusal signs the person out: being offline does not.
  function token() {
    if (!session) return Promise.resolve(null);
    if (session.expires_at - Date.now() > 60000) return Promise.resolve(session.access_token);
    if (!refreshing) {
      // Another tab may have refreshed already.
      var other = read();
      if (other && other.expires_at > session.expires_at) {
        session = other;
        return token();
      }
      refreshing = auth('token?grant_type=refresh_token', { refresh_token: session.refresh_token })
        .then(function (j) { keep(shape(j)); return session.access_token; })
        .catch(function (e) {
          if (e.status === 400 || e.status === 401 || e.status === 403) { keep(null); announce(); return null; }
          throw e;
        })
        .then(function (t) { refreshing = null; return t; },
          function (e) { refreshing = null; throw e; });
    }
    return refreshing;
  }

  function signIn(email, password) {
    return auth('token?grant_type=password', { email: String(email).trim(), password: password })
      .then(function (j) { keep(shape(j)); announce(); return user(); }, function (e) {
        if (e.status === 400) throw new Error('That email and password do not match an account.');
        if (e.status === 429) throw new Error('Too many tries. Wait a minute and try again.');
        throw e instanceof TypeError ? new Error('You are offline. Connect and try again.') : e;
      });
  }

  function signUp(name, email, password, age) {
    return call('signup', { name: name, email: email, password: password, age: age === true })
      .then(function () { return signIn(email, password); });
  }

  function signOut() {
    var t = session && session.access_token;
    keep(null);
    announce();
    if (t) auth('logout?scope=local', {}, t).catch(function () { });
  }

  // ---- Google. Shown only once the provider is switched on in Supabase. ----

  var googleOn = null;
  function googleReady() {
    if (!googleOn) {
      googleOn = auth('settings').then(function (j) {
        return !!(j.external && j.external.google);
      }).catch(function () { googleOn = null; return false; });
    }
    return googleOn;
  }

  function signInWithGoogle() {
    location.href = URL_BASE + '/auth/v1/authorize?provider=google&redirect_to=' +
      encodeURIComponent(location.origin + location.pathname);
  }

  // Google returns here with the session in the address fragment. Take it and
  // clean the address so it is never bookmarked or shared.
  function finishRedirect() {
    if (location.hash.indexOf('access_token=') === -1) return Promise.resolve(null);
    var q = new URLSearchParams(location.hash.slice(1));
    history.replaceState(null, '', location.pathname + location.search);
    var t = q.get('access_token');
    return auth('user', undefined, t).then(function (u) {
      keep(shape({
        access_token: t, refresh_token: q.get('refresh_token'),
        expires_in: Number(q.get('expires_in')) || 3600, user: u
      }));
      announce();
      return user();
    }).catch(function () { return null; });
  }

  // ---- server -------------------------------------------------------------

  function call(action, body) {
    return fetch(URL_BASE + '/functions/v1/app', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ 'do': action }, body || {}))
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) throw new Error(j.error || 'Something went wrong. Try again.');
        return j;
      });
    }, function () { throw new Error('You are offline. Connect and try again.'); });
  }

  // Erases one device's usage records. Knowing its random id is the permission.
  function forget(id) {
    return fetch(URL_BASE + '/rest/v1/rpc/forget_visitor', {
      method: 'POST',
      headers: { apikey: KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_id: id })
    }).then(function (r) { if (!r.ok) throw new Error('try again in a minute.'); },
      function () { throw new Error('you are offline.'); });
  }

  // Database access as the signed-in person.
  function rest(path, options) {
    options = options || {};
    return token().then(function (t) {
      if (!t) throw new Error('Sign in first.');
      return fetch(URL_BASE + '/rest/v1/' + path, {
        method: options.method || 'GET',
        headers: Object.assign({
          apikey: KEY, Authorization: 'Bearer ' + t, 'Content-Type': 'application/json'
        }, options.headers || {}),
        body: options.body === undefined ? undefined : JSON.stringify(options.body)
      });
    }).then(function (r) {
      return r.text().then(function (x) {
        var j = null;
        try { j = x ? JSON.parse(x) : null; } catch (e) { }
        if (!r.ok) { var err = new Error((j && j.message) || 'Request failed'); err.status = r.status; throw err; }
        return j;
      });
    });
  }

  window.addEventListener('storage', function (e) {
    if (e.key === STORE) { session = read(); announce(); }
  });

  window.Cloud = {
    url: URL_BASE,
    user: user,
    token: token,
    signIn: signIn,
    signUp: signUp,
    signOut: signOut,
    googleReady: googleReady,
    signInWithGoogle: signInWithGoogle,
    finishRedirect: finishRedirect,
    call: call,
    forget: forget,
    rest: rest,
    onChange: function (fn) { listeners.push(fn); }
  };
})();
