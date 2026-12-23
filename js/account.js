/* ============================================================
   VALENCE GARAGE. Your account. js/account.js

   Three jobs:
     1. The sign-in sheet: create an account, sign in, sign out,
        delete everything.
     2. Saving everything personal to the account and keeping it the same
        on every signed-in device: builds, chats with Val, the build in
        progress, units, voice, and the Garage layout.
     3. Builds saved at the old web address arrive by themselves, inside
        the link that address forwards to (#garage=...).

   An account is never required. The offer appears once, after the
   first build is saved, and always from the button on the Garage.

   Sync, in short: every build and chat carries the time it last
   changed, and the newest copy wins. A thing deleted here is listed in
   DELETED until the account has deleted it too. SYNCED remembers what
   the account held last time, so something that has since vanished
   there was deleted on another device and goes here as well.
   Settings are one small record, newest wins.
   ============================================================ */
(function () {
  'use strict';

  var SYNCED = 'vg-synced-v2';     // { uid, builds: [ids], chats: [ids] }
  var DELETED = 'vg-deleted-v1';   // { builds: [ids], chats: [ids] }
  var CHANGED = 'vg-settings-at-v1';
  var OWNER = 'vg-owner-v1';       // shows the button; the server decides access
  var OFFERED = 'vg-account-offered-v1';
  var Cloud = window.Cloud;

  var sheet = null;
  var syncing = false;
  var again = false;
  var lastFocus = null;

  function byId(id) { return document.getElementById(id); }
  function read(k, d) { try { return JSON.parse(localStorage.getItem(k)) || d; } catch (e) { return d; } }
  function write(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { } }
  function track(n, p) { if (window.Track) window.Track.event(n, p); }

  function el(tag, props, kids) {
    var n = document.createElement(tag);
    Object.keys(props || {}).forEach(function (k) {
      if (k === 'text') n.textContent = props[k];
      else if (k === 'on') Object.keys(props.on).forEach(function (e) { n.addEventListener(e, props.on[e]); });
      else n.setAttribute(k, props[k]);
    });
    (kids || []).forEach(function (c) { if (c) n.appendChild(c); });
    return n;
  }

  // ---- toast ---------------------------------------------------------------

  function toast(text) {
    var old = byId('vg-toast');
    if (old) old.remove();
    var t = el('div', { id: 'vg-toast', role: 'status', text: text });
    document.body.appendChild(t);
    setTimeout(function () { t.remove(); }, 4200);
  }

  // ---- sync ----------------------------------------------------------------

  var KINDS = {
    builds: { time: 'savedAt', read: function () { return window.App.builds.read(); }, write: function (l) { window.App.builds.write(l); } },
    chats: { time: 'at', read: function () { return window.Advisor.chats.read(); }, write: function (l) { window.Advisor.chats.write(l); } }
  };

  function sync() {
    var u = Cloud.user();
    if (!u || navigator.onLine === false) return Promise.resolve(false);
    if (syncing) { again = true; return Promise.resolve(false); }
    syncing = true;
    var mark = read(SYNCED, null);
    if (mark && mark.uid !== u.id) { clearDevice(mark); return Promise.resolve(false); }
    if (!mark) mark = { uid: u.id, builds: [], chats: [] };
    var ok = true;
    function same() { return Cloud.user() && Cloud.user().id === u.id; }

    return syncKind('builds', mark, same)
      .then(function () { return syncKind('chats', mark, same); })
      .then(function () { return syncSettings(same); })
      .catch(function () { ok = false; /* offline or busy: the next change tries again */ })
      .then(function () {
        syncing = false;
        if (again) { again = false; return sync(); }
        return ok;
      });
  }

  // Two people can share a device. What one account has already saved leaves
  // the device with it, so it can never end up in the next person's account.
  // Anything that never reached the account stays.
  function clearDevice(mark) {
    ['builds', 'chats'].forEach(function (kind) {
      var saved = {};
      (mark[kind] || []).forEach(function (id) { saved[id] = true; });
      KINDS[kind].write(KINDS[kind].read().filter(function (x) { return !saved[x.id]; }));
    });
    [SYNCED, DELETED, CHANGED, OWNER, 'valence-garage-current-v2', 'vg-dash-order-v1', 'vg-voice-v1'].forEach(function (k) {
      try { localStorage.removeItem(k); } catch (e) { }
    });
    location.reload();
  }

  function syncKind(kind, mark, same) {
    var K = KINDS[kind];
    return Cloud.rest(kind + '?select=id,data').then(function (rows) {
      var remote = {}, known = {}, dead = {}, here = {};
      rows.forEach(function (r) { remote[r.id] = r.data; });
      (mark[kind] || []).forEach(function (id) { known[id] = true; });
      (read(DELETED, {})[kind] || []).forEach(function (id) { dead[id] = true; });

      var out = [], push = [], changed = false;
      K.read().forEach(function (x) {
        here[x.id] = true;
        var r = remote[x.id];
        if (!r) {
          if (known[x.id]) { changed = true; return; }         // deleted on another device
          push.push(x); out.push(x);
        } else if ((r[K.time] || 0) > (x[K.time] || 0)) { out.push(r); changed = true; }
        else { if ((r[K.time] || 0) < (x[K.time] || 0)) push.push(x); out.push(x); }
      });
      var gone = Object.keys(remote).filter(function (id) { return dead[id] && !here[id]; });
      Object.keys(remote).forEach(function (id) {
        if (!here[id] && !dead[id]) { out.push(remote[id]); changed = true; }
      });

      var work = [];
      if (push.length) work.push(Cloud.rest(kind + '?on_conflict=user_id,id', {
        method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: push.map(function (x) { return { id: x.id, data: x, updated_at: new Date(x[K.time] || Date.now()).toISOString() }; })
      }));
      if (gone.length) work.push(Cloud.rest(kind + '?id=in.(' +
        gone.map(function (id) { return '"' + encodeURIComponent(id.replace(/["\\]/g, '')) + '"'; }).join(',') + ')', { method: 'DELETE' }));

      return Promise.all(work).then(function () {
        if (!same()) return;
        if (changed) K.write(out);
        // Only what is really here. A device may keep fewer old chats than the
        // account does, and those must not look deleted.
        mark[kind] = K.read().map(function (x) { return x.id; });
        write(SYNCED, mark);
        var d = read(DELETED, {});
        d[kind] = (d[kind] || []).filter(function (id) { return !dead[id]; });
        write(DELETED, d);
      });
    });
  }

  function mySettings() {
    var s = window.App.settings.read();
    return {
      units: s.units, current: s.current, order: read('vg-dash-order-v1', null),
      voice: localStorage.getItem('vg-voice-v1') === '1', at: Number(read(CHANGED, 0)) || 0
    };
  }

  function syncSettings(same) {
    return Cloud.rest('settings?select=data').then(function (rows) {
      if (!same()) return;
      var r = rows[0] && rows[0].data;
      var mine = mySettings();
      if (r && (r.at || 0) > mine.at) {
        if (Array.isArray(r.order)) write('vg-dash-order-v1', r.order.filter(function (x) { return typeof x === 'string'; }));
        try { localStorage.setItem('vg-voice-v1', r.voice ? '1' : '0'); } catch (e) { }
        window.App.settings.apply(r);
        if (window.DashArrange) window.DashArrange.apply();
        window.Advisor.reloadVoice();
        write(CHANGED, r.at);
        return;
      }
      if (r && (r.at || 0) === mine.at) return;
      if (!mine.at) { mine.at = Date.now(); write(CHANGED, mine.at); }
      return Cloud.rest('settings?on_conflict=user_id', {
        method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: [{ data: mine, updated_at: new Date().toISOString() }]
      });
    });
  }

  function markDeleted(kind, id) {
    if (!Cloud.user() || !id) return;
    var d = read(DELETED, {});
    d[kind] = (d[kind] || []).concat(id).slice(-500);
    write(DELETED, d);
  }

  // A slider fires dozens of changes a second; save once they settle.
  var soon;
  function syncSoon(ms) { clearTimeout(soon); soon = setTimeout(sync, ms); }

  // ---- moving a garage in --------------------------------------------------

  function unpack(s) {
    var b = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
    var bytes = Uint8Array.from(b, function (c) { return c.charCodeAt(0); });
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  // Adds to what is here, never replaces it. The contents came through a link,
  // so everything is checked: builds by the app's own validator,
  // chats rebuilt field by field as plain text.
  function bringIn(g) {
    if (!g || typeof g !== 'object') return 0;
    var have = {};
    var builds = window.App.builds.read();
    builds.forEach(function (b) { have[b.id] = true; });
    var added = window.App.builds.clean(Array.isArray(g.builds) ? g.builds.slice(0, 200) : [])
      .filter(function (b) { return !have[b.id]; });
    if (added.length) window.App.builds.write(builds.concat(added));

    if (Array.isArray(g.chats)) {
      var chats = read('vg-advisor-sessions-v1', []);
      var ids = {};
      chats.forEach(function (c) { ids[c.id] = true; });
      g.chats.slice(0, 20).forEach(function (c) {
        if (!c || ids[c.id] || !Array.isArray(c.history)) return;
        chats.push({
          id: String(c.id).slice(0, 60), title: String(c.title || 'Conversation').slice(0, 80),
          at: Number(c.at) || Date.now(),
          history: c.history.slice(-24).filter(function (m) { return m && typeof m.content === 'string'; })
            .map(function (m) { return { role: m.role === 'user' ? 'user' : 'assistant', content: m.content.slice(0, 4000) }; })
        });
      });
      window.Advisor.chats.write(chats);
    }
    if (added.length) { track('moved', { builds: added.length }); sync(); }
    return added.length;
  }

  function moved(n) {
    toast(n ? (n === 1 ? 'Your saved build moved in.' : n + ' saved builds moved in.') : 'Everything from that garage is already here.');
  }

  function fromLink() {
    var m = /^#garage=([\w-]+)$/.exec(location.hash);
    if (!m) return;
    history.replaceState(null, '', location.pathname + location.search);
    try { moved(bringIn(unpack(m[1]))); } catch (e) { toast('That link was damaged. Open the old address again.'); }
  }

  // ---- the sheet -----------------------------------------------------------

  function close() {
    if (!sheet) return;
    sheet.remove();
    sheet = null;
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }

  function open(mode) {
    var keepFocus = lastFocus;
    if (sheet) sheet.remove(); else keepFocus = document.activeElement;
    lastFocus = keepFocus;
    var u = Cloud.user();
    var card = el('div', { 'class': 'acct-card', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'acct-title' });
    card.appendChild(el('button', { 'class': 'acct-x', type: 'button', 'aria-label': 'Close', text: '\u00d7', on: { click: close } }));
    (!u ? formView : mode === 'settings' ? settingsView : mode === 'delete' ? deleteView : homeView)(card, mode);
    sheet = el('div', { id: 'acct-sheet', on: { click: function (e) { if (e.target === sheet) close(); } } }, [card]);
    document.body.appendChild(sheet);
    var first = card.querySelector(mode === 'delete' ? '.acct-main' : 'input:not([type="checkbox"]), .acct-main');
    if (first) first.focus();
  }

  document.addEventListener('keydown', function (e) {
    if (!sheet) return;
    if (e.key === 'Escape') { close(); return; }
    if (e.key !== 'Tab') return;
    var f = Array.prototype.filter.call(sheet.querySelectorAll('button, input, a'), function (n) { return n.offsetParent && !n.disabled; });
    if (!f.length) return;
    if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
    else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
  });

  function field(label, attrs) {
    var input = el('input', attrs);
    return { input: input, row: el('label', { 'class': 'acct-field' }, [el('span', { text: label }), input]) };
  }

  // Runs a form's work with the button busy and any problem shown in place.
  function submit(form, button, note, work) {
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (button.disabled) return;
      var was = button.textContent;
      button.disabled = true;
      button.textContent = 'One moment';
      note.textContent = '';
      Promise.resolve().then(work).catch(function (err) {
        note.textContent = err.message || 'That did not work. Try again.';
      }).then(function () { button.disabled = false; button.textContent = was; });
    });
  }

  function formView(card, mode) {
    var joining = mode !== 'signin';
    card.appendChild(el('h3', { id: 'acct-title', text: joining ? 'Keep your garage' : 'Welcome back' }));
    card.appendChild(el('p', { 'class': 'acct-lead', text: joining
      ? 'A free account saves your builds, your chats with Val and your settings, on every device you use.'
      : 'Sign in to bring your garage to this device.' }));

    var google = el('button', { type: 'button', 'class': 'btn-secondary acct-wide', hidden: '', text: 'Continue with Google', on: { click: Cloud.signInWithGoogle } });
    Cloud.googleReady().then(function (on) { if (on) google.hidden = false; });
    card.appendChild(google);

    var name = field('Name (optional)', { type: 'text', autocomplete: 'name', maxlength: '60' });
    var email = field('Email', { type: 'email', autocomplete: 'email', required: '', maxlength: '200' });
    var pass = field(joining ? 'Password, 8 or more characters' : 'Password', {
      type: 'password', required: '', maxlength: '72', autocomplete: joining ? 'new-password' : 'current-password', minlength: joining ? '8' : '1'
    });
    var age = el('input', { type: 'checkbox', required: '' });
    var ageRow = el('label', { 'class': 'acct-check' }, [age, el('span', {}, [
      document.createTextNode('I am 13 or older and agree to the '),
      el('a', { href: 'privacy.html', target: '_blank', rel: 'noopener', text: 'privacy policy' })
    ])]);
    var note = el('p', { 'class': 'acct-note', role: 'alert' });
    var go = el('button', { type: 'submit', 'class': 'btn-primary acct-wide acct-main', text: joining ? 'Create account' : 'Sign in' });
    var form = el('form', {}, [joining ? name.row : null, email.row, pass.row, joining ? ageRow : null, note, go]);
    submit(form, go, note, function () {
      var p = joining
        ? Cloud.signUp(name.input.value.trim(), email.input.value, pass.input.value, age.checked)
        : Cloud.signIn(email.input.value, pass.input.value);
      return p.then(function () {
        track(joining ? 'signup' : 'signin', { method: 'email' });
        close();
        toast(joining ? 'Account created. Everything saves to it from now on.' : 'Signed in. Bringing your garage over.');
      });
    });
    card.appendChild(form);

    card.appendChild(el('button', { type: 'button', 'class': 'acct-link', text: joining ? 'I already have an account' : 'Create an account instead', on: { click: function () { open(joining ? 'signin' : 'join'); } } }));
  }

  function homeView(card) {
    var u = Cloud.user();
    var n = window.App.builds.read().length, c = window.Advisor.chats.read().length;
    card.appendChild(el('h3', { id: 'acct-title', text: u.name || 'Your account' }));
    card.appendChild(el('p', { 'class': 'acct-lead', text: 'Signed in as ' + u.email }));
    card.appendChild(el('p', { 'class': 'acct-lead', text: 'Saved to your account: ' +
      n + (n === 1 ? ' build, ' : ' builds, ') + c + (c === 1 ? ' chat' : ' chats') + ' with Val, your current build, units, voice and Garage layout.' }));
    if (read(OWNER, null) === u.id) {
      card.appendChild(el('a', { 'class': 'btn-primary acct-wide acct-main', href: 'admin/', text: 'Open your dashboard' }));
    }
    card.appendChild(el('button', { type: 'button', 'class': 'btn-secondary acct-wide', text: 'Sync now', on: { click: function (e) {
      var b = e.currentTarget;
      b.disabled = true;
      sync().then(function (saved) { b.disabled = false; toast(saved ? 'Everything is up to date.' : navigator.onLine === false ? 'You are offline.' : 'Could not finish. It will try again by itself.'); });
    } } }));
    card.appendChild(el('button', { type: 'button', 'class': 'btn-secondary acct-wide', text: 'Sign out', on: { click: function (e) {
      e.currentTarget.disabled = true;
      // Save first. Only a finished save lets the device forget anything.
      sync().then(function (saved) {
        var mark = read(SYNCED, null);
        Cloud.signOut();
        close();
        if (saved && mark) clearDevice(mark);
        else toast('Signed out. What was not saved yet stays on this device.');
      });
    } } }));
    card.appendChild(linkTo('Account settings', 'settings'));
  }

  function linkTo(text, mode, extra) {
    return el('button', { type: 'button', 'class': 'acct-link' + (extra || ''), text: text, on: { click: function () { open(mode); } } });
  }

  function settingsView(card) {
    var u = Cloud.user();
    card.appendChild(el('h3', { id: 'acct-title', text: 'Account settings' }));
    card.appendChild(el('p', { 'class': 'acct-lead', text: 'Signed in as ' + u.email }));
    card.appendChild(el('a', { 'class': 'acct-link acct-main', href: 'privacy.html', text: 'Privacy' }));
    // The owner account runs the dashboard. The server refuses to delete it
    // too, so this only keeps the button out of the way.
    if (read(OWNER, null) !== u.id) card.appendChild(linkTo('Delete account', 'delete'));
    card.appendChild(linkTo('Back', 'home'));
  }

  function deleteView(card) {
    card.appendChild(el('h3', { id: 'acct-title', text: 'Delete your account?' }));
    card.appendChild(el('p', { 'class': 'acct-lead', text: 'This erases your account and every build, chat and setting saved to it. It cannot be undone.' }));
    card.appendChild(el('button', { type: 'button', 'class': 'btn-primary acct-wide acct-main', text: 'Keep my account', on: { click: function () { open('home'); } } }));
    var sure = field('To go ahead, type DELETE', { type: 'text', maxlength: '10', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false' });
    var note = el('p', { 'class': 'acct-note', role: 'alert' });
    var del = el('button', { type: 'submit', 'class': 'acct-link acct-danger', text: 'Delete my account', disabled: '' });
    sure.input.addEventListener('input', function () { del.disabled = sure.input.value.trim().toUpperCase() !== 'DELETE'; });
    var form = el('form', {}, [sure.row, note, del]);
    submit(form, del, note, function () {
      return Cloud.token().then(function (t) { return Cloud.call('delete_account', { token: t }); }).then(function () {
        Cloud.signOut();
        [SYNCED, DELETED, 'vg-visitor-v1', 'vg-visit-v1'].forEach(function (k) { try { localStorage.removeItem(k); } catch (e) { } });
        close();
        toast('Your account and its data are gone. What is on this device stays.');
      });
    });
    card.appendChild(form);
  }

  // ---- button and wiring ---------------------------------------------------

  function paint() {
    var b = byId('btn-account');
    if (!b) return;
    var u = Cloud.user();
    b.textContent = u ? 'Account' : 'Sign in';
    b.classList.toggle('on', !!u);
    var d = byId('btn-dashboard');
    if (d) d.hidden = !(u && read(OWNER, null) === u.id);
  }

  // The owner gets a way into the dashboard. This only decides whether to show
  // it: the numbers themselves are refused to anyone else by the database.
  function checkOwner() {
    var u = Cloud.user();
    if (!u) { try { localStorage.removeItem(OWNER); } catch (e) { } paint(); return; }
    Cloud.rest('rpc/is_owner', { method: 'POST', body: {} }).then(function (yes) {
      if (yes === true) write(OWNER, u.id);
      else { try { localStorage.removeItem(OWNER); } catch (e) { } }
      paint();
    }).catch(function () { });
  }

  function boot() {
    var b = byId('btn-account');
    if (b) b.addEventListener('click', function () { open(Cloud.user() ? 'home' : 'join'); });
    paint();
    fromLink();
    Cloud.onChange(function (u) {
      paint();
      checkOwner();
      if (u) sync();
    });
    Cloud.finishRedirect().then(function (u) {
      if (u) { track('signin', { method: 'google' }); toast('Signed in as ' + u.email + '.'); }
      else { sync(); if (Cloud.user()) checkOwner(); }
    });

    window.addEventListener('valence-chats', function (e) {
      if (e.detail.what === 'deleted') markDeleted('chats', e.detail.id);
      syncSoon(1500);
    });
    window.addEventListener('valence-settings', function () { write(CHANGED, Date.now()); syncSoon(2500); });
    window.addEventListener('valence-builds', function (e) {
      if (e.detail.what === 'deleted') markDeleted('builds', e.detail.id);
      sync();
      if (e.detail.what === 'saved' && !Cloud.user() && !read(OFFERED, 0) && navigator.onLine !== false) {
        write(OFFERED, 1);
        setTimeout(function () { if (!sheet && !Cloud.user()) open('join'); }, 1300);
      }
    });
    window.addEventListener('online', sync);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) sync(); });
  }

  window.Account = { open: open, sync: sync };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
