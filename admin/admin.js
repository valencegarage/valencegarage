/* ============================================================
   VALENCE GARAGE. Owner dashboard. admin/admin.js

   Shows what owner_stats, owner_people and owner_live return. Those
   run in the database and refuse anyone who is not an owner, so this
   page holds no secrets: opening it without the account shows nothing.

   Names, emails and error text come from other people, so every value
   is placed as text, never as HTML.
   ============================================================ */
(function () {
  'use strict';

  var Cloud = window.Cloud;
  var PAGE = 50;
  var days = 30;
  var offset = 0;
  var stats = null;
  var asTable = false;
  var setupCode = null;
  var timers = [];
  var loadNo = 0;

  var TABS = { garage: 'Garage', build: 'Build', lab: 'Lab', duel: 'Duel', clinic: 'Clinic', advisor: 'Advisor' };
  var FEATURES = {
    save_build: 'Saved a build', spec_card: 'Downloaded a spec card', duel: 'Raced a duel', xray: 'X-ray view',
    arrange: 'Arranged the Garage', install: 'Installed the app', val_apply: 'Applied Val\u2019s changes', voice: 'Spoke to Val',
    'clinic: whisperer': 'Clinic: Engine Whisperer', 'clinic: torquesplit': 'Clinic: TorqueSplit',
    'clinic: loadpulse': 'Clinic: LoadPulse', 'clinic: padcheck': 'Clinic: PadCheck'
  };
  var ENGINES = { llama: 'Llama', gemini: 'Gemini, the backup', offline: 'Built-in rules', ai: 'AI' };
  var DEVICES = { phone: 'Phone', tablet: 'Tablet', computer: 'Computer', tv: 'TV' };
  var DID = {
    open: 'opened the app', pick_car: 'picked', save_build: 'saved a build of', delete_build: 'removed a build',
    spec_card: 'downloaded a spec card for', duel: 'raced a duel', clinic: 'used the Clinic', xray: 'opened X-ray view',
    arrange: 'arranged the Garage', val: 'asked Val a question', val_apply: 'applied Val\u2019s changes', voice: 'tapped the orb',
    install: 'installed the app', signup: 'created an account', signin: 'signed in', moved: 'moved in from the old address'
  };

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }
  function svg(tag, a, text) {
    var n = document.createElementNS('http://www.w3.org/2000/svg', tag);
    Object.keys(a || {}).forEach(function (k) { n.setAttribute(k, a[k]); });
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function fill(id, kids) {
    var box = $(id);
    box.textContent = '';
    [].concat(kids).forEach(function (k) { if (k) box.appendChild(k); });
  }
  function empty(text) { return el('p', 'empty', text); }

  function num(n) { return Number(n || 0).toLocaleString(); }
  function pct(a, b) { return b ? Math.round(100 * a / b) + '%' : 'n/a'; }
  function length(s) {
    s = Math.round(Number(s) || 0);
    if (s < 60) return s + 's';
    if (s < 3600) return Math.floor(s / 60) + 'm ' + (s % 60) + 's';
    return Math.floor(s / 3600) + 'h ' + Math.round((s % 3600) / 60) + 'm';
  }
  function dayName(iso) {
    return new Date(iso + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }
  function ago(iso) {
    var s = (Date.now() - new Date(iso)) / 1000;
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + ' min ago';
    if (s < 86400) return Math.floor(s / 3600) + ' h ago';
    if (s < 86400 * 30) return Math.floor(s / 86400) + ' d ago';
    return new Date(iso).toLocaleDateString();
  }
  function country(code) {
    if (!/^[A-Z]{2}$/.test(code || '')) return 'Unknown';
    try { return new Intl.DisplayNames(undefined, { type: 'region' }).of(code) || code; } catch (e) { return code; }
  }
  function carName(id) {
    return String(id || '').replace(/-/g, ' ').replace(/\b\w/g, function (c) { return c.toUpperCase(); });
  }

  // ---- gate ----------------------------------------------------------------

  function gate(kind, message) {
    timers.forEach(clearInterval); timers = [];
    $('desk').hidden = true;
    $('gate').hidden = false;
    var setup = kind === 'setup';
    var wrong = kind === 'wrong';
    $('gate-title').textContent = setup ? 'Set up your dashboard' : wrong ? 'Not the owner account' : 'Owner sign in';
    $('gate-lead').textContent = setup ? 'Choose the password you will use to open this page. Nobody else can see it.'
      : wrong ? Cloud.user().email + ' has no access to this page.' : 'Valence numbers, for the owner only.';
    $('gate-form').hidden = wrong;
    $('gate-out').hidden = !wrong;
    $('gate-email-row').hidden = setup;
    $('gate-email').required = !setup;
    $('gate-pass-label').textContent = setup ? 'New password, 10 or more characters' : 'Password';
    $('gate-pass').autocomplete = setup ? 'new-password' : 'current-password';
    $('gate-pass').minLength = setup ? 10 : 1;
    $('gate-go').textContent = setup ? 'Open my dashboard' : 'Sign in';
    $('gate-note').textContent = message || '';
  }

  $('gate-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var go = $('gate-go');
    if (go.disabled) return;
    var pass = $('gate-pass').value;
    go.disabled = true;
    $('gate-note').textContent = '';
    (setupCode
      ? Cloud.call('owner_setup', { code: setupCode, password: pass }).then(function (r) {
        setupCode = null;
        history.replaceState(null, '', location.pathname);
        return Cloud.signIn(r.email, pass);
      })
      : Cloud.signIn($('gate-email').value, pass)
    ).then(function () { $('gate-pass').value = ''; return enter(); })
      .catch(function (err) { $('gate-note').textContent = err.message; })
      .then(function () { go.disabled = false; });
  });
  $('gate-out').addEventListener('click', function () { Cloud.signOut(); gate('signin'); });
  $('out').addEventListener('click', function () { Cloud.signOut(); gate('signin'); });

  function rpc(name, body) { return Cloud.rest('rpc/' + name, { method: 'POST', body: body || {} }); }

  function enter() {
    if (!Cloud.user()) { gate('signin'); return Promise.resolve(); }
    return rpc('is_owner').then(function (yes) {
      if (!yes) { gate(Cloud.user() ? 'wrong' : 'signin'); return; }
      $('gate').hidden = true;
      $('desk').hidden = false;
      timers.forEach(clearInterval);
      timers = [
        setInterval(function () { if (!document.hidden) live(); }, 20000),
        setInterval(function () { if (!document.hidden) load(true); }, 120000)
      ];
      load(); people(); live();
    }).catch(function (e) { gate('signin', e.message); });
  }

  // ---- loading ---------------------------------------------------------------

  function load(quiet) {
    var mine = ++loadNo;
    if (!quiet) $('status').textContent = 'Loading';
    $('status').className = '';
    Array.prototype.forEach.call(document.querySelectorAll('#range button'), function (b) {
      b.setAttribute('aria-pressed', String(Number(b.dataset.d) === days));
    });
    var tz = 'UTC';
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch (e) { }
    return rpc('owner_stats', { p_days: days, p_tz: tz, p_team: $('team').checked }).then(function (s) {
      if (mine !== loadNo) return;
      stats = s;
      draw();
      $('status').textContent = dayName(s.from) + ' to ' + dayName(s.to) + ', updated ' +
        new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    }).catch(function (e) {
      if (mine !== loadNo) return;
      if (!Cloud.user()) { gate('signin', 'Your session ended. Sign in again.'); return; }
      $('status').className = 'bad';
      $('status').textContent = 'Could not load the numbers. ' + e.message;
    });
  }

  function draw() {
    pulse(); kpis(); daily(); funnel(); retention(); cohorts(); lists(); val(); errors();
  }

  function pulse() {
    var k = stats.kpi;
    function item(label, value, cls) {
      var s = el('span', cls);
      s.appendChild(el('b', '', value));
      s.appendChild(document.createTextNode(' ' + label));
      return s;
    }
    var live = item('here now', num(k.live), 'live' + (k.live ? '' : ' none'));
    live.id = 'live-now';
    fill('pulse', [
      live, item('active today', num(k.dau)), item('this week', num(k.wau)), item('this month', num(k.mau)),
      item('of monthly visitors come daily', pct(k.dau, k.mau)),
      item('have it installed', num(k.installs)), item(k.accounts === 1 ? 'account' : 'accounts', num(k.accounts)),
      item('visitors all time', num(k.visitors_all))
    ]);
  }

  function kpis() {
    var k = stats.kpi;
    fill('kpis', [
      ['Visitors', 'visitors'], ['New visitors', 'new_visitors'], ['Visits', 'sessions'], ['Average visit', 'avg_session_s', length],
      ['New accounts', 'signups'], ['Builds saved', 'builds'], ['Spec cards shared', 'cards'], ['Questions to Val', 'val']
    ].map(function (x) {
      var now = Number(k[x[1]] || 0), before = Number(k[x[1] + '_prev'] || 0);
      var d = el('div', 'kpi');
      d.appendChild(el('span', '', x[0]));
      d.appendChild(el('strong', '', (x[2] || num)(now)));
      var c = before ? Math.round(100 * (now - before) / before) : null;
      d.appendChild(el('em', c > 0 ? 'up' : c < 0 ? 'down' : '',
        c === null ? 'no earlier ' + days + ' days to compare' : c === 0 ? 'same as the ' + days + ' days before'
          : (c > 0 ? '\u2191 ' : '\u2193 ') + Math.abs(c) + '% on the ' + days + ' days before'));
      return d;
    }));
  }

  // ---- tooltip ---------------------------------------------------------------

  function tip(text, x, y) {
    var t = $('tip');
    if (!text) { t.hidden = true; return; }
    t.textContent = text;
    t.hidden = false;
    var r = t.getBoundingClientRect();
    t.style.left = Math.max(8, Math.min(x + 14, innerWidth - r.width - 8)) + 'px';
    t.style.top = Math.max(8, y - r.height - 12) + 'px';
  }

  // ---- visitors per day --------------------------------------------------------

  function daily() {
    var rows = stats.daily || [];
    $('daily-table').textContent = asTable ? 'Show chart' : 'Show table';
    if (asTable) {
      var t = table(['Day', 'Visitors', 'New', 'Visits', 'Accounts'], rows.slice().reverse().map(function (r) {
        return [dayName(r.day), num(r.visitors), num(r.new_visitors), num(r.sessions), num(r.signups)];
      }), [1, 2, 3, 4]);
      var box = el('div', 'scroll');
      box.style.maxHeight = '300px';
      box.appendChild(t);
      fill('daily', box);
      return;
    }
    if (!rows.some(function (r) { return r.visitors; })) {
      fill('daily', empty('No visits in this period yet. They appear here within seconds of someone opening the app.'));
      return;
    }
    var W = Math.max(300, $('daily').clientWidth || 700), H = 260, L = 34, R = 8, T = 10, B = 24;
    var top = Math.max.apply(null, rows.map(function (r) { return Math.max(r.visitors, r.new_visitors); }));
    var step = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500].filter(function (s) { return top / s <= 4; })[0] ||
      Math.pow(10, Math.ceil(Math.log(top / 4) / Math.LN10));
    top = Math.ceil(top / step) * step;
    function x(i) { return rows.length === 1 ? (L + W - R) / 2 : L + (W - L - R) * i / (rows.length - 1); }
    function y(v) { return T + (H - T - B) * (1 - v / top); }

    var s = svg('svg', { viewBox: '0 0 ' + W + ' ' + H, height: H, role: 'img', 'aria-label': 'Visitors and new visitors per day' });
    for (var v = 0; v <= top; v += step) {
      s.appendChild(svg('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: 'rgba(232,213,160,0.1)' }));
      s.appendChild(svg('text', { x: L - 8, y: y(v) + 4, 'text-anchor': 'end' }, num(v)));
    }
    var every = Math.max(1, Math.ceil(rows.length / Math.max(2, Math.floor(W / 95))));
    rows.forEach(function (r, i) {
      if (i % every === 0 && x(i) < W - 40) s.appendChild(svg('text', { x: x(i), y: H - 4, 'text-anchor': i ? 'middle' : 'start' }, dayName(r.day)));
    });
    [['new_visitors', 'var(--mark-2)'], ['visitors', 'var(--mark-1)']].forEach(function (c) {
      if (rows.length === 1) { s.appendChild(svg('circle', { cx: x(0), cy: y(rows[0][c[0]]), r: 5, fill: c[1] })); return; }
      s.appendChild(svg('path', {
        d: rows.map(function (r, i) { return (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(r[c[0]]).toFixed(1); }).join(''),
        fill: 'none', stroke: c[1], 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round'
      }));
    });
    var cross = svg('line', { y1: T, y2: H - B, stroke: 'rgba(232,213,160,0.4)', visibility: 'hidden' });
    s.appendChild(cross);
    s.addEventListener('pointermove', function (e) {
      var b = s.getBoundingClientRect();
      var px = (e.clientX - b.left) * W / b.width;
      var i = rows.length === 1 ? 0 : Math.max(0, Math.min(rows.length - 1, Math.round((px - L) / (W - L - R) * (rows.length - 1))));
      var r = rows[i];
      cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible');
      tip(dayName(r.day) + '\n' + num(r.visitors) + ' visitors, ' + num(r.new_visitors) + ' new\n' + num(r.sessions) + ' visits, ' + num(r.signups) + ' accounts', e.clientX, e.clientY);
    });
    s.addEventListener('pointerleave', function () { cross.setAttribute('visibility', 'hidden'); tip(); });

    var legend = el('div', 'legend');
    [['Visitors', '--mark-1'], ['New visitors', '--mark-2']].forEach(function (c) {
      var sp = el('span');
      var i = el('i'); i.style.background = 'var(' + c[1] + ')';
      sp.appendChild(i); sp.appendChild(document.createTextNode(c[0]));
      legend.appendChild(sp);
    });
    fill('daily', [legend, s]);
  }

  // ---- bars ------------------------------------------------------------------

  function bar(name, value, share, more) {
    var b = el('div', 'bar');
    b.appendChild(el('span', 'n', name));
    b.appendChild(el('span', 'v', value));
    var t = el('div', 't'), i = el('i');
    i.style.width = Math.max(0, Math.min(100, share * 100)) + '%';
    t.appendChild(i); b.appendChild(t);
    if (more) {
      b.addEventListener('pointermove', function (e) { tip(more, e.clientX, e.clientY); });
      b.addEventListener('pointerleave', function () { tip(); });
    }
    return b;
  }

  function bars(id, rows, name, value, label, more, none) {
    rows = (rows || []).filter(function (r) { return Number(value(r)) > 0; });
    if (!rows.length) { fill(id, empty(none || 'Nothing yet in this period.')); return; }
    var top = Math.max.apply(null, rows.map(function (r) { return Number(value(r)); }));
    fill(id, rows.slice(0, 8).map(function (r) { return bar(name(r), label(r), Number(value(r)) / top, more && more(r)); }));
  }

  function funnel() {
    var f = stats.funnel;
    if (!f.opened) { fill('funnel', empty('Fills in once people visit.')); return; }
    var steps = [['Opened the app', f.opened], ['Picked a car', f.picked], ['Saved a build', f.saved], ['Shared a spec card', f.shared]];
    var box = el('div', 'funnel');
    steps.forEach(function (s, i) {
      var b = bar(s[0], num(s[1]), s[1] / f.opened);
      if (i) b.appendChild(el('small', '', pct(s[1], f.opened) + ' of everyone, ' + pct(s[1], steps[i - 1][1]) + ' of the step before'));
      box.appendChild(b);
    });
    fill('funnel', box);
  }

  function lists() {
    var people = function (r) { return num(r.visitors) + (r.visitors === 1 ? ' person' : ' people'); };
    bars('tabs', stats.tabs, function (r) { return TABS[r.name] || r.name; }, function (r) { return r.seconds; }, function (r) { return length(r.seconds); }, people);
    bars('cars', stats.cars, function (r) { return carName(r.name); }, function (r) { return Math.max(r.picks, r.saves); }, function (r) { return num(r.picks) + ' picked'; },
      function (r) { return num(r.picks) + ' picked\n' + num(r.saves) + ' saved'; });
    bars('features', stats.features, function (r) { return FEATURES[r.name] || r.name; }, function (r) { return r.uses; }, function (r) { return num(r.uses); }, people);
    var all = Number(stats.kpi.visitors) || 1;
    [['countries', function (r) { return country(r.name); }], ['devices', function (r) { return DEVICES[r.name] || 'Unknown'; }],
      ['os'], ['browsers'], ['screens'], ['referrers'], ['versions', function (r) { return 'Version ' + r.name; }]].forEach(function (x) {
      bars(x[0], stats[x[0]], x[1] || function (r) { return r.name; }, function (r) { return r.n; },
        function (r) { return pct(r.n, all); }, function (r) { return num(r.n) + (r.n === 1 ? ' visitor' : ' visitors'); });
    });
  }

  // ---- retention -------------------------------------------------------------

  function retention() {
    var box = el('div', 'big');
    (stats.retention || []).forEach(function (r) {
      var d = el('div');
      d.appendChild(el('strong', '', r.base ? pct(r.back, r.base) : '\u2013'));
      d.appendChild(el('span', '', 'Day ' + r.n + (r.base ? ', ' + num(r.back) + ' of ' + num(r.base) : ', too early to tell')));
      box.appendChild(d);
    });
    fill('ret', box);
  }

  function cohorts() {
    var weeks = {};
    (stats.cohorts || []).forEach(function (c) { (weeks[c.week] = weeks[c.week] || [])[c.n] = c; });
    var keys = Object.keys(weeks).sort();
    if (!keys.length) { fill('cohorts', empty('Each week gets a row here once new people arrive.')); return; }
    var t = el('table', 'cohort'), h = el('tr');
    ['Week of', 'People', 'Week 1', 'Week 2', 'Week 3', 'Week 4', 'Week 5', 'Week 6', 'Week 7'].forEach(function (x) { h.appendChild(el('th', '', x)); });
    t.appendChild(h);
    keys.forEach(function (w) {
      var tr = el('tr');
      tr.appendChild(el('td', '', dayName(w)));
      tr.appendChild(el('td', '', num(weeks[w][0] ? weeks[w][0].size : 0)));
      for (var n = 1; n <= 7; n++) {
        var td = el('td'), c = weeks[w][n];
        if (c) {
          var share = c.size ? c.back / c.size : 0;
          var cell = el('div', '', Math.round(share * 100) + '%');
          cell.style.background = 'rgba(30, 159, 184, ' + (0.08 + share * 0.72).toFixed(2) + ')';
          td.appendChild(cell);
        }
        tr.appendChild(td);
      }
      t.appendChild(tr);
    });
    var box = el('div', 'scroll');
    box.appendChild(t);
    fill('cohorts', box);
  }

  // ---- Val -------------------------------------------------------------------

  function val() {
    bars('engines', stats.val, function (r) { return ENGINES[r.name] || r.name; }, function (r) { return r.n; },
      function (r) { return num(r.n); }, function (r) { return r.name === 'offline' ? 'No connection, or both AIs were down' : 'Full answer in ' + (r.ms / 1000).toFixed(1) + ' seconds on average'; },
      'Nobody has asked Val anything yet.');
    var llama = (stats.val || []).filter(function (r) { return r.name === 'llama'; })[0];
    var perDay = llama ? llama.n / stats.days : 0;
    // About 60 neurons an answer, 10,000 free a day.
    var share = perDay * 60 / 10000;
    var p = el('p', 'empty', share >= 1
      ? 'Past the free amount on an average day. Gemini takes over each day once it runs out.'
      : 'Llama is free for roughly 160 answers a day. Past that, Gemini takes over until midnight UTC, so Val keeps answering.');
    fill('allowance', [bar('Average day', num(Math.round(perDay)) + ' of about 160', share), p]);
  }

  // ---- tables ------------------------------------------------------------------

  function table(heads, rows, right) {
    var t = el('table'), h = el('tr');
    heads.forEach(function (x, i) { h.appendChild(el('th', right.indexOf(i) >= 0 ? 'num' : '', x)); });
    t.appendChild(h);
    rows.forEach(function (r) {
      var tr = el('tr');
      r.forEach(function (c, i) { tr.appendChild(el('td', right.indexOf(i) >= 0 ? 'num' : '', c)); });
      t.appendChild(tr);
    });
    return t;
  }

  function errors() {
    var e = stats.errors || [];
    if (!e.length) { fill('errors', empty('No errors in this period.')); return; }
    var t = table(['What happened', 'Where', 'Times', 'People', 'Version', 'Last seen'], e.map(function (r) {
      return [r.message, (r.file || '?') + (Number(r.line) ? ':' + r.line : ''), num(r.n), num(r.visitors), r.version, ago(r.last)];
    }), [2, 3]);
    Array.prototype.forEach.call(t.querySelectorAll('td:first-child'), function (td) { td.className = 'wrap'; });
    fill('errors', t);
  }

  function people() {
    return rpc('owner_people', { p_search: $('search').value.trim(), p_limit: PAGE, p_offset: offset }).then(function (r) {
      $('people-count').textContent = num(r.total) + (r.total === 1 ? ' account' : ' accounts');
      var t = $('people-table');
      t.textContent = '';
      if (!r.rows.length) {
        var td = el('td', '', $('search').value ? 'Nobody matches that.' : 'No accounts yet. People are offered one after they save their first build.');
        var tr0 = el('tr'); tr0.appendChild(td); t.appendChild(tr0);
      } else {
        var made = table(['Person', 'Joined', 'Last seen', 'Visits', 'Builds', 'Spec cards', 'Val questions', 'Devices', 'Installed', 'Country'],
          r.rows.map(function (p) {
            return ['', new Date(p.created_at).toLocaleDateString(), ago(p.last_seen), num(p.visits), num(p.builds), num(p.cards), num(p.val),
              p.devices || '\u2013', p.installed ? 'Yes' : 'No', p.country ? country(p.country) : '\u2013'];
          }), [3, 4, 5, 6]);
        Array.prototype.forEach.call(made.querySelectorAll('tr'), function (tr, i) {
          if (!i) return;
          var p = r.rows[i - 1], cell = tr.firstChild;
          cell.textContent = p.name || p.email;
          cell.appendChild(el('small', '', (p.name ? p.email : 'No name given') + (p.owner ? ', owner' : '')));
        });
        while (made.firstChild) t.appendChild(made.firstChild);
      }
      var prev = el('button', 'quiet', 'Previous'), next = el('button', 'quiet', 'Next');
      prev.disabled = offset === 0;
      next.disabled = offset + PAGE >= r.total;
      prev.addEventListener('click', function () { offset = Math.max(0, offset - PAGE); people(); });
      next.addEventListener('click', function () { offset += PAGE; people(); });
      $('pager').hidden = r.total <= PAGE;
      fill('pager', [el('span', '', num(offset + 1) + ' to ' + num(Math.min(offset + PAGE, r.total)) + ' of ' + num(r.total)), prev, next]);
    }).catch(function (e) { $('people-count').textContent = 'Could not load. ' + e.message; });
  }

  // Values starting with = + - @ would run as formulas in a spreadsheet, and
  // names are typed by strangers, so those get a leading apostrophe.
  function cell(v) {
    v = v === null || v === undefined ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(v)) v = "'" + v;
    return '"' + v.replace(/"/g, '""') + '"';
  }

  $('csv').addEventListener('click', function () {
    var b = $('csv'), all = [];
    b.disabled = true;
    (function more(at) {
      return rpc('owner_people', { p_search: $('search').value.trim(), p_limit: 1000, p_offset: at }).then(function (r) {
        all = all.concat(r.rows);
        if (all.length < r.total && r.rows.length) return more(at + 1000);
      });
    })(0).then(function () {
      var cols = ['name', 'email', 'created_at', 'last_seen', 'visits', 'builds', 'cards', 'val', 'devices', 'installed', 'country', 'method'];
      var text = [cols.join(',')].concat(all.map(function (p) { return cols.map(function (c) { return cell(p[c]); }).join(','); })).join('\r\n');
      var a = el('a');
      a.href = URL.createObjectURL(new Blob(['\ufeff' + text], { type: 'text/csv' }));
      a.download = 'valence-people-' + new Date().toISOString().slice(0, 10) + '.csv';
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
    }).catch(function (e) { $('people-count').textContent = 'Could not download. ' + e.message; })
      .then(function () { b.disabled = false; });
  });

  function live() {
    return rpc('owner_live').then(function (r) {
      var n = $('live-now');
      if (n) { n.firstChild.textContent = num(r.live); n.className = 'live' + (r.live ? '' : ' none'); }
      if (!r.feed.length) { fill('feed', empty('Quiet so far.')); return; }
      fill('feed', r.feed.map(function (f) {
        var d = el('div');
        var t = el('time', '', ago(f.at));
        t.title = new Date(f.at).toLocaleString();
        d.appendChild(t);
        d.appendChild(el('span', '', (f.who || 'Someone') + ' ' + (DID[f.name] || f.name) + (f.props && f.props.car ? ' ' + carName(f.props.car) : '')));
        d.appendChild(el('span', 'w', [f.country && country(f.country), DEVICES[f.device]].filter(Boolean).join(', ')));
        return d;
      }));
    }).catch(function () { /* the next tick tries again */ });
  }

  // ---- controls ------------------------------------------------------------------

  $('range').addEventListener('click', function (e) {
    if (!e.target.dataset.d) return;
    days = Number(e.target.dataset.d);
    load();
  });
  $('team').addEventListener('change', function () { load(); });
  $('daily-table').addEventListener('click', function () { asTable = !asTable; if (stats) daily(); });
  var typing;
  $('search').addEventListener('input', function () { clearTimeout(typing); typing = setTimeout(function () { offset = 0; people(); }, 250); });
  var sizing;
  window.addEventListener('resize', function () { clearTimeout(sizing); sizing = setTimeout(function () { if (stats && !$('desk').hidden) daily(); }, 150); });

  var m = /^#setup=([\w-]{20,})$/.exec(location.hash);
  if (m) { setupCode = m[1]; gate('setup'); } else enter();
})();
