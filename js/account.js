/* ============================================================
   VALENCE GARAGE. Your account. js/account.js

   Three jobs:
     1. The sign-in sheet: create an account, sign in, sign out,
        delete everything.
     2. Keeping saved builds the same on every signed-in device.
     3. Moving a garage from the old web address, either straight from
        a link (#garage=...) or with an 8 character code.

   An account is never required. The offer appears once, after the
   first build is saved, and always from the button on the Garage.

   Sync, in short: every build has a savedAt time, and the newest copy
   wins. SYNCED remembers which builds the account held last time, so a
   build that has since vanished there was deleted on another device
   and is removed here too, instead of being uploaded again.
   ============================================================ */
(function () {
  'use strict';

  var SYNCED = 'vg-synced-v1';     // { uid, ids: [...] }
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

  function sync() {
    var u = Cloud.user();
    if (!u || navigator.onLine === false) return Promise.resolve();
    if (syncing) { again = true; return Promise.resolve(); }
    syncing = true;
    return Cloud.rest('builds?select=id,data').then(function (rows) {
      var remote = {};
      rows.forEach(function (r) { remote[r.id] = r.data; });
      var mark = read(SYNCED, null);
      var known = {};
      if (mark && mark.uid === u.id) mark.ids.forEach(function (id) { known[id] = true; });

      var here = {};
      var out = [];
      var push = [];
      var gone = [];
      var changed = false;

      window.App.builds.read().forEach(function (b) {
        here[b.id] = true;
        var r = remote[b.id];
        if (!r) {
          if (known[b.id]) { changed = true; return; }        // deleted on another device
          push.push(b); out.push(b);
        } else if ((r.savedAt || 0) > (b.savedAt || 0)) { out.push(r); changed = true; }
        else { if ((r.savedAt || 0) < (b.savedAt || 0)) push.push(b); out.push(b); }
      });
      Object.keys(remote).forEach(function (id) {
        if (here[id]) return;
        if (known[id]) gone.push(id);                          // deleted on this device
        else { out.push(remote[id]); changed = true; }
      });

      var work = [];
      if (push.length) work.push(Cloud.rest('builds?on_conflict=user_id,id', {
        method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: push.map(function (b) { return { id: b.id, data: b, updated_at: new Date().toISOString() }; })
      }));
      if (gone.length) work.push(Cloud.rest('builds?id=in.(' +
        gone.map(function (id) { return '"' + encodeURIComponent(id.replace(/["\\]/g, '')) + '"'; }).join(',') + ')', { method: 'DELETE' }));

      return Promise.all(work).then(function () {
        // Signed out, or a different person signed in, while this was running.
        if (!Cloud.user() || Cloud.user().id !== u.id) return;
        if (changed) window.App.builds.write(out);
        write(SYNCED, { uid: u.id, ids: out.map(function (b) { return b.id; }) });
      });
    }).catch(function () { /* offline or busy: the next change tries again */ })
      .then(function () {
        syncing = false;
        if (again) { again = false; return sync(); }
      });
  }

  // ---- moving a garage in --------------------------------------------------

  function unpack(s) {
    var b = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
    var bytes = Uint8Array.from(b, function (c) { return c.charCodeAt(0); });
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  // Adds to what is here, never replaces it. The contents came through a link
  // or a code, so everything is checked: builds by the app's own validator,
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
      chats.sort(function (a, b) { return b.at - a.at; });
      write('vg-advisor-sessions-v1', chats.slice(0, 20));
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
    (mode === 'code' ? codeView : u ? homeView : formView)(card, mode);
    sheet = el('div', { id: 'acct-sheet', on: { click: function (e) { if (e.target === sheet) close(); } } }, [card]);
    document.body.appendChild(sheet);
    var first = card.querySelector('input:not([type="checkbox"]), .acct-main');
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
      ? 'A free account keeps your builds safe and puts them on every device you sign in on.'
      : 'Sign in to bring your builds to this device.' }));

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
        toast(joining ? 'Account created. Your builds are saved to it.' : 'Signed in. Bringing your builds over.');
      });
    });
    card.appendChild(form);

    card.appendChild(el('button', { type: 'button', 'class': 'acct-link', text: joining ? 'I already have an account' : 'Create an account instead', on: { click: function () { open(joining ? 'signin' : 'join'); } } }));
    card.appendChild(el('button', { type: 'button', 'class': 'acct-link', text: 'I have a move code from the old app', on: { click: function () { open('code'); } } }));
  }

  function codeView(card) {
    card.appendChild(el('h3', { id: 'acct-title', text: 'Move your garage' }));
    card.appendChild(el('p', { 'class': 'acct-lead', text: 'Open the old Valence icon, tap Get a move code, and type the 8 characters here.' }));
    var code = field('Move code', { type: 'text', required: '', maxlength: '11', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false' });
    var note = el('p', { 'class': 'acct-note', role: 'alert' });
    var go = el('button', { type: 'submit', 'class': 'btn-primary acct-wide acct-main', text: 'Move it in' });
    var form = el('form', {}, [code.row, note, go]);
    submit(form, go, note, function () {
      return Cloud.call('transfer_get', { code: code.input.value }).then(function (r) {
        var n = bringIn(r.garage);
        close();
        moved(n);
      });
    });
    card.appendChild(form);
    card.appendChild(el('button', { type: 'button', 'class': 'acct-link', text: 'Back', on: { click: function () { open(); } } }));
  }

  function homeView(card) {
    var u = Cloud.user();
    var n = window.App.builds.read().length;
    card.appendChild(el('h3', { id: 'acct-title', text: u.name || 'Your account' }));
    card.appendChild(el('p', { 'class': 'acct-lead', text: 'Signed in as ' + u.email + '. ' +
      (n === 1 ? '1 build is' : n + ' builds are') + ' kept in sync on every device you use.' }));
    card.appendChild(el('button', { type: 'button', 'class': 'btn-primary acct-wide acct-main', text: 'Sync now', on: { click: function (e) {
      var b = e.currentTarget;
      b.disabled = true;
      sync().then(function () { b.disabled = false; toast(navigator.onLine === false ? 'You are offline.' : 'Everything is up to date.'); });
    } } }));
    card.appendChild(el('button', { type: 'button', 'class': 'btn-secondary acct-wide', text: 'Sign out', on: { click: function () {
      Cloud.signOut(); close(); toast('Signed out. Your builds stay on this device.');
    } } }));
    card.appendChild(el('button', { type: 'button', 'class': 'acct-link', text: 'I have a move code from the old app', on: { click: function () { open('code'); } } }));
    card.appendChild(el('a', { 'class': 'acct-link', href: 'privacy.html', text: 'Privacy' }));

    var note = el('p', { 'class': 'acct-note', role: 'alert' });
    var armed = false;
    var del = el('button', { type: 'button', 'class': 'acct-link acct-danger', text: 'Delete my account', on: { click: function () {
      if (!armed) { armed = true; del.textContent = 'Tap again to delete it for good'; return; }
      del.disabled = true;
      Cloud.token().then(function (t) { return Cloud.call('delete_account', { token: t }); }).then(function () {
        Cloud.signOut();
        ['vg-visitor-v1', 'vg-visit-v1'].forEach(function (k) { try { localStorage.removeItem(k); } catch (e) { } });
        close();
        toast('Your account and its data are gone. Builds on this device stay.');
      }).catch(function (e) { del.disabled = false; note.textContent = e.message; });
    } } });
    card.appendChild(del);
    card.appendChild(note);
  }

  // ---- button and wiring ---------------------------------------------------

  function paint() {
    var b = byId('btn-account');
    if (!b) return;
    var u = Cloud.user();
    b.textContent = u ? 'Account' : 'Sign in';
    b.classList.toggle('on', !!u);
  }

  function boot() {
    var b = byId('btn-account');
    if (b) b.addEventListener('click', function () { open(Cloud.user() ? 'home' : 'join'); });
    paint();
    fromLink();
    Cloud.onChange(function (u) {
      paint();
      if (u) sync();
      else { try { localStorage.removeItem(SYNCED); } catch (e) { } }
    });
    Cloud.finishRedirect().then(function (u) {
      if (u) { track('signin', { method: 'google' }); toast('Signed in as ' + u.email + '.'); }
      else sync();
    });

    window.addEventListener('valence-builds', function (e) {
      sync();
      if (e.detail === 'saved' && !Cloud.user() && !read(OFFERED, 0) && navigator.onLine !== false) {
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
