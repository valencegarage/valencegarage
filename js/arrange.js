/* ============================================================
   VALENCE GARAGE. Dashboard arranging. js/arrange.js

   Lets the owner order the Garage panels however they like, and
   remembers it.

   WHY THIS WAS REWRITTEN (v66). The first version reordered the panels
   in the page and trusted the layout to follow. On a phone that works,
   because the dashboard is a flex column and a column follows page
   order. On a laptop it cannot possibly work: the dashboard becomes a
   grid whose panels are pinned to NAMED slots (hero, stats, builds,
   advisor), and a named grid ignores page order entirely. So nothing
   moved on a laptop, no matter how correct the dragging was.

   Now there is one source of truth, the page order, and the grid slots
   are assigned from it:

     slot of panel N = SLOTS[N]

   The slot list is written in the same sequence as today's layout, so
   an untouched dashboard looks exactly as it did. Moving panels swaps
   which panel sits in which slot, so the designed shape of the grid
   survives; only the occupants change.

   Dragging is a SWAP, not an insert. On a two dimensional grid a swap
   is what people expect and what reads clearly: the panel you drag and
   the panel you drop onto trade places.

   In arrange mode the WHOLE panel is the drag handle, not just the
   grip. The grip stays as the visual cue. Panel contents stop taking
   clicks while arranging, so a drag that starts on a button still
   drags instead of pressing it.

   Pointer events throughout, so one code path covers mouse, touch and
   pen. Never throws: if anything is missing the dashboard stays fixed.
   ============================================================ */
(function () {
  'use strict';

  var KEY = 'vg-dash-order-v1';

  // The grid slots, in the same sequence as the panels appear in the page
  // today, so a dashboard nobody has rearranged renders unchanged.
  var SLOTS = ['hero', 'stats', 'builds', 'advisor'];

  // The dashboard is only a grid at this width. Below it, it is a flex
  // column that follows page order on its own.
  var GRID_MQ = '(min-width: 900px)';

  var board = null;
  var active = false;      // arrange mode on or off
  var dragEl = null;       // panel being dragged
  var startX = 0;
  var startY = 0;

  function byId(id) { return document.getElementById(id); }

  // The install prompt is pinned to the top and is not a widget, so it is
  // excluded from both dragging and the saved order.
  var PINNED = { 'dash-install': true };

  function panels() {
    if (!board) return [];
    return Array.prototype.filter.call(board.children, function (el) {
      return el.nodeType === 1 && el.id && !PINNED[el.id];
    });
  }

  function isGrid() {
    try { return window.matchMedia(GRID_MQ).matches; } catch (e) { return false; }
  }

  // ---- slots ------------------------------------------------------------

  // Map page order onto the named grid slots. Cleared below the grid
  // breakpoint so the flex column is never fighting an inline value.
  function applySlots() {
    var grid = isGrid();
    panels().forEach(function (el, i) {
      var slot = grid ? SLOTS[i] : null;
      el.style.gridArea = slot || '';
      // The hero slot is the tall one on the left; whichever panel lands
      // there fills it rather than floating at the top.
      el.style.height = (slot === 'hero') ? '100%' : '';
    });
  }

  // ---- persistence ------------------------------------------------------

  function saveOrder() {
    try {
      var ids = panels().map(function (el) { return el.id; });
      localStorage.setItem(KEY, JSON.stringify(ids));
      window.dispatchEvent(new CustomEvent('valence-settings'));
    } catch (e) { }
  }

  function applySavedOrder() {
    try {
      var raw = localStorage.getItem(KEY);
      if (!raw) return;
      var ids = JSON.parse(raw);
      if (Object.prototype.toString.call(ids) !== '[object Array]') return;
      ids.forEach(function (id) {
        var el = byId(id);
        // Appending in saved order rewrites the sequence. Anything not in the
        // saved list (a panel added in a later version) keeps its place at the
        // end rather than disappearing.
        if (el && el.parentNode === board && !PINNED[id]) board.appendChild(el);
      });
    } catch (e) { }
  }

  // ---- drag -------------------------------------------------------------

  // Swap two panels in the page. A placeholder is needed because the two
  // nodes can be adjacent, where a naive insertBefore pair collapses.
  function swapNodes(a, b) {
    if (!a || !b || a === b) return;
    var mark = document.createElement('div');
    mark.style.display = 'none';
    a.parentNode.insertBefore(mark, a);
    b.parentNode.insertBefore(a, b);
    mark.parentNode.insertBefore(b, mark);
    if (mark.parentNode) mark.parentNode.removeChild(mark);
  }

  // The panel under the pointer, ignoring the one being dragged. Rect maths
  // rather than elementFromPoint, because the dragged panel is translated
  // out of its own box and would otherwise answer for itself.
  function panelUnder(x, y) {
    var list = panels();
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (el === dragEl) continue;
      var r = el.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return el;
    }
    return null;
  }

  // Anything the panel would rather handle itself. In arrange mode the CSS
  // stops panel contents taking pointer events, so this is only a guard for
  // the grip and for browsers that ignore that.
  function isInteractive(el) {
    return !!(el && el.closest && el.closest('button, a, input, textarea, select') &&
      !el.closest('.dash-grip'));
  }

  function onPointerDown(e) {
    if (!active || dragEl) return;
    if (e.button !== undefined && e.button !== 0) return;   // left button only

    var el = e.target && e.target.closest ? e.target.closest('#dashboard > *') : null;
    if (!el || el.parentNode !== board || PINNED[el.id]) return;
    if (isInteractive(e.target)) return;

    e.preventDefault();
    dragEl = el;
    startX = e.clientX;
    startY = e.clientY;
    el.classList.add('dragging');
    // Capture on the board, not the panel: the panel moves in the page
    // mid-gesture, and a capture bound to it can be lost on some browsers.
    try { board.setPointerCapture(e.pointerId); } catch (err) { }
  }

  function onPointerMove(e) {
    if (!dragEl) return;
    e.preventDefault();

    dragEl.style.transform =
      'translate(' + (e.clientX - startX) + 'px,' + (e.clientY - startY) + 'px)';

    var target = panelUnder(e.clientX, e.clientY);
    if (!target) return;

    swapNodes(dragEl, target);
    applySlots();

    // The panel has just jumped to a new box, so re-anchor the drag maths to
    // where the finger is now. Without this it slides away from the pointer.
    dragEl.style.transform = '';
    startX = e.clientX;
    startY = e.clientY;
  }

  function onPointerUp(e) {
    if (!dragEl) return;
    dragEl.style.transform = '';
    dragEl.classList.remove('dragging');
    dragEl = null;
    try { if (e && e.pointerId !== undefined) board.releasePointerCapture(e.pointerId); } catch (err) { }
    applySlots();
    saveOrder();
  }

  // ---- mode -------------------------------------------------------------

  function addGrips() {
    panels().forEach(function (el) {
      if (el.querySelector(':scope > .dash-grip')) return;
      var g = document.createElement('span');
      g.className = 'dash-grip';
      g.setAttribute('aria-hidden', 'true');
      g.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
        'stroke-width="1.8"><path d="M8 7h8M8 12h8M8 17h8" ' +
        'stroke-linecap="round"/></svg>';
      el.appendChild(g);
    });
  }

  function removeGrips() {
    var gs = board.querySelectorAll('.dash-grip');
    for (var i = 0; i < gs.length; i++) {
      if (gs[i].parentNode) gs[i].parentNode.removeChild(gs[i]);
    }
  }

  function setMode(on) {
    active = !!on;
    if (!board) return;
    board.classList.toggle('arranging', active);
    if (active) addGrips(); else { removeGrips(); onPointerUp(); }

    var btn = byId('btn-arrange');
    if (btn) {
      btn.textContent = active ? 'Done' : 'Arrange';
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }

    var hint = byId('arrange-hint');
    if (hint) hint.hidden = !active;
  }

  function boot() {
    board = byId('dashboard');
    if (!board) return;

    applySavedOrder();
    applySlots();

    var btn = byId('btn-arrange');
    if (btn) btn.addEventListener('click', function () { setMode(!active); });

    board.addEventListener('pointerdown', onPointerDown);
    board.addEventListener('pointermove', onPointerMove);
    board.addEventListener('pointerup', onPointerUp);
    board.addEventListener('pointercancel', onPointerUp);
    window.addEventListener('blur', onPointerUp);

    // Crossing the grid breakpoint changes whether slots apply at all.
    try {
      var mq = window.matchMedia(GRID_MQ);
      if (mq.addEventListener) mq.addEventListener('change', applySlots);
      else if (mq.addListener) mq.addListener(applySlots);
    } catch (e) { }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }

  window.DashArrange = {
    // Re-reads the saved order after an account brings one from another device.
    apply: function () { if (board && !active) { applySavedOrder(); applySlots(); } },
    reset: function () {
      try { localStorage.removeItem(KEY); } catch (e) { }
    },
    // Exposed so the test harness can drive a real reorder without a mouse.
    _swap: function (idA, idB) {
      swapNodes(byId(idA), byId(idB));
      applySlots();
      saveOrder();
    }
  };
})();
