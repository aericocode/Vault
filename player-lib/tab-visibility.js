/* =========================================================================
   TAB VISIBILITY - hide the header tabs you do not use.

   The setting is hiddenTabs in player-lib/settings.js (kept in the settings
   file too, lib/ui-settings.js); this file draws it:
   - Before the first paint: loaded blocking in <head>, it reads the browser
     copy of the settings and puts the hidden ids on <html> as
     data-hidden-tabs="games wall". css/tab-visibility.css hides those tabs,
     and the buttons elsewhere that lead to them, so a hidden tab never
     flashes on load.
   - The ... button at the end of the tabs opens a menu with a tick per tab
     (a click shows or hides it, the menu stays open) and "Tab settings…",
     which opens the Tabs card in Settings.
   - Right-click on a tab: "Move left", "Move right", "Hide this tab" and
     "Show or hide tabs…" (the app's small menu, faces.js facesMenu).
   - The order: tabOrder in settings.js (Library is always first). Before the
     first paint as CSS order (root custom properties), then as the real
     order of the buttons.
   Library can never be hidden. Hiding the tab you are on moves you to
   Library. Anything that still asks for a hidden tab (tabs.js switchTab and
   the buttons that open one) stays where it is and says how to show it
   (window.vaultTabBlocked).

   Globals: vaultTabHidden(id), vaultTabBlocked(id), vaultApplyHiddenTabs(ids)
   and vaultApplyTabOrder(ids) (settings.js calls them on every change, from
   this tab, another tab or the settings file), vaultTabMoveVisible.
   ========================================================================= */

(function () {
  const root = document.documentElement;
  const LS_KEY = 'vault_settings';
  // The tabs that can be hidden, in header order. This runs before
  // settings.js, so it keeps its own copy of settings.js HIDEABLE_TABS (a test
  // checks they match). Only these ids ever reach <html>, each once.
  const HIDEABLE = ['collections', 'faces', 'editor', 'games', 'wall'];
  const clean = (v) => (Array.isArray(v) ? HIDEABLE.filter(id => v.includes(id)) : []);
  /** All five in the user's order (settings.js tabOrderFull): known ids of
      the stored list, each once, then the rest in the usual order. */
  const orderOf = (v) => {
    const picked = Array.isArray(v) ? [...new Set(v.filter(id => HIDEABLE.includes(id)))] : [];
    return [...picked, ...HIDEABLE.filter(id => !picked.includes(id))];
  };

  let hidden = [];
  let order = HIDEABLE.slice();

  function readStored() {
    try {
      const raw = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
      return raw && typeof raw === 'object' ? raw : {};
    } catch { return {}; }
  }

  function setRootAttr() {
    if (hidden.length) root.setAttribute('data-hidden-tabs', hidden.join(' '));
    else root.removeAttribute('data-hidden-tabs');
  }

  /* Before the scripts below run, the header is drawn in the user's order by
     CSS (css/tab-visibility.css: order: var(--tab-pos-<id>)), so it never
     flashes the usual order. Once the page is parsed the buttons are moved
     too (syncOrder), so Tab key and screen-reader order match what is seen. */
  function setRootOrder() {
    const usual = order.every((id, i) => id === HIDEABLE[i]);
    order.forEach((id, i) => {
      if (usual) root.style?.removeProperty?.(`--tab-pos-${id}`);
      else root.style?.setProperty?.(`--tab-pos-${id}`, String(i + 1));
    });
  }

  {
    const stored = readStored();
    hidden = clean(stored.hiddenTabs);
    order = orderOf(stored.tabOrder);
  }
  setRootAttr();
  setRootOrder();

  const isHidden = (id) => id !== 'library' && hidden.includes(id);
  window.vaultTabHidden = isHidden;

  /**
   * Move left / Move right on a tab's right-click menu: it trades places with
   * the nearest SHOWN tab on that side, so one click always moves it on
   * screen. Hidden tabs keep their places, so Move left then Move right gives
   * back exactly the order there was. Library stays first. Returns the new
   * order, or null when there is no shown tab on that side.
   */
  function moveVisible(list, hiddenIds, id, dir) {
    const at = list.indexOf(id);
    if (at < 0) return null;
    let j = at + dir;
    while (j >= 0 && j < list.length && hiddenIds.includes(list[j])) j += dir;
    if (j < 0 || j >= list.length) return null;
    const out = list.slice();
    out[at] = list[j];
    out[j] = id;
    return out;
  }
  window.vaultTabMoveVisible = moveVisible;

  /* ── Header pieces (once the page is parsed) ─────────────────────────── */

  let nav = null, moreBtn = null, menu = null, wrap = null;

  const tabButtons = () => (nav ? [...nav.querySelectorAll('.app-tab[data-tab]')] : []);
  function tabName(id) {
    const btn = nav && nav.querySelector(`.app-tab[data-tab="${id}"]`);
    const name = btn && (btn.querySelector('.app-tab-name')?.textContent || btn.getAttribute('aria-label'));
    return (name && name.trim()) || id.charAt(0).toUpperCase() + id.slice(1);
  }

  /** Something asked for a hidden tab: stay put, and say how to get it back. */
  window.vaultTabBlocked = (id) => {
    if (!isHidden(id)) return false;
    const msg = `The ${tabName(id)} tab is hidden. To show it, use the ... button at the end of the tabs.`;
    if (typeof showToast === 'function') showToast(msg);
    return true;
  };

  const DOTS = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>';
  const tick = () => (typeof vaultIconSwap === 'function' ? vaultIconSwap('✓', 'check') : '✓');

  function menuHtml() {
    const items = tabButtons().map(btn => {
      const id = btn.dataset.tab;
      const lib = id === 'library';
      const on = !isHidden(id);
      const ic = btn.querySelector('.app-tab-ic')?.innerHTML || '';
      return `<button type="button" class="app-tabs-menu-item" role="menuitemcheckbox" tabindex="-1" data-tab-tick="${id}"
          aria-checked="${on ? 'true' : 'false'}"${lib ? ' disabled' : ''}>
        <span class="atm-ck" aria-hidden="true">${on ? tick() : ''}</span><span class="atm-ic" aria-hidden="true">${ic}</span>
        <span class="atm-l">${tabName(id).replace(/</g, '&lt;')}</span><span class="atm-s">${lib ? 'always' : ''}</span></button>`;
    }).join('');
    return `<div class="app-tabs-menu-h" aria-hidden="true">Tabs at the top</div>${items}
      <div class="app-tabs-menu-sep" role="separator"></div>
      <button type="button" class="app-tabs-menu-item is-plain" role="menuitem" tabindex="-1" data-tab-settings>
        <span class="atm-ck" aria-hidden="true"></span><span class="atm-l">Tab settings…</span></button>`;
  }

  /** Ticks in place, so the item that has focus keeps it. */
  function syncMenu() {
    if (!menu || menu.hidden) return;
    for (const item of menu.querySelectorAll('[data-tab-tick]')) {
      const on = !isHidden(item.dataset.tabTick);
      if (item.getAttribute('aria-checked') === String(on)) continue;
      item.setAttribute('aria-checked', on ? 'true' : 'false');
      item.querySelector('.atm-ck').innerHTML = on ? tick() : '';
    }
  }

  const usable = () => (menu ? [...menu.querySelectorAll('.app-tabs-menu-item:not([disabled])')] : []);
  const menuOpen = () => !!menu && !menu.hidden;

  function openMenu(focusIndex) {
    if (!menu) return;
    if (typeof facesCloseMenu === 'function') facesCloseMenu();
    menu.innerHTML = menuHtml();
    menu.hidden = false;
    place();
    moreBtn.setAttribute('aria-expanded', 'true');
    const items = usable();
    if (focusIndex != null && items.length) items[(focusIndex + items.length) % items.length].focus();
    document.addEventListener('pointerdown', onOutside, true);
  }
  function closeMenu(refocus) {
    if (!menuOpen()) return;
    menu.hidden = true;
    moreBtn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onOutside, true);
    if (refocus) moreBtn.focus();
  }
  function onOutside(e) {
    if (wrap && !wrap.contains(e.target) && !menu.contains(e.target)) closeMenu(false);
  }

  /* Where the menu shows, worked out once per open: under the button, its
     right edge on the button's, inside the window. Ticking a tab off moves
     the button left by that tab's width, so the menu (in <body>, fixed) does
     not follow it: the next tick is still under the pointer. */
  function place() {
    const r = moreBtn.getBoundingClientRect();
    const w = menu.offsetWidth;
    const vw = document.documentElement.clientWidth || innerWidth;
    const left = Math.max(8, Math.min(r.right - w, vw - w - 8));
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(r.bottom + 6)}px`;
  }

  function openTabSettings() {
    closeMenu(false);
    if (typeof window.vaultOpenSettings !== 'function') return;
    window.vaultOpenSettings('settings');
    window.vaultSettingsGo?.('settings|hiddenTabs');
  }

  function activate(item) {
    if (!item || item.disabled) return;
    if (item.hasAttribute('data-tab-settings')) { openTabSettings(); return; }
    const id = item.dataset.tabTick;
    if (id && typeof window.vaultSetTabHidden === 'function') window.vaultSetTabHidden(id, !isHidden(id));
  }

  /** Right-click (or the menu key) on a tab. */
  function onTabMenu(e) {
    const tab = e.target instanceof Element ? e.target.closest('.app-tab[data-tab]') : null;
    if (!tab || typeof facesMenu !== 'function') return;
    e.preventDefault();
    closeMenu(false);
    const id = tab.dataset.tab;
    let x = e.clientX, y = e.clientY;
    if (!x && !y) { const r = tab.getBoundingClientRect(); x = r.left; y = r.bottom + 4; }
    const items = [];
    if (id !== 'library') {
      const move = (dir) => {
        const next = moveVisible(order, hidden, id, dir);
        if (!next || typeof window.vaultSetTabOrder !== 'function') return;
        const hadFocus = document.activeElement === tab || document.activeElement === document.body || !document.activeElement;
        window.vaultSetTabOrder(next);
        // Moving the button takes the focus off it: give it back.
        if (hadFocus && document.activeElement !== tab) tab.focus({ preventScroll: true });
      };
      if (moveVisible(order, hidden, id, -1)) items.push({ label: 'Move left', run: () => move(-1) });
      if (moveVisible(order, hidden, id, 1)) items.push({ label: 'Move right', run: () => move(1) });
      items.push({ label: 'Hide this tab', run: () => {
        window.vaultSetTabHidden?.(id, true);
        // The tab that had the focus is gone: the ... button takes it.
        if (!document.activeElement || document.activeElement === document.body || document.activeElement === tab) moreBtn?.focus();
      } });
    }
    items.push({ label: 'Show or hide tabs…', run: () => openMenu(0) });
    facesMenu(x, y, items, tab);
  }

  function syncButtons() {
    for (const btn of tabButtons()) {
      const h = isHidden(btn.dataset.tab);
      if (btn.hidden !== h) btn.hidden = h;
    }
  }

  /** The buttons in the user's order: Library first, the ... button last.
      Only buttons out of place are moved; nothing is redrawn or reopened. */
  function syncOrder() {
    if (!nav) return;
    const want = order.map(id => nav.querySelector(`.app-tab[data-tab="${id}"]`)).filter(Boolean);
    const now = tabButtons().filter(b => b.dataset.tab !== 'library');
    if (want.length === now.length && want.every((b, i) => b === now[i])) return;
    const focused = document.activeElement;
    for (const btn of want) nav.insertBefore(btn, wrap && wrap.parentNode === nav ? wrap : null);
    if (focused && want.includes(focused) && document.activeElement !== focused) focused.focus({ preventScroll: true });
  }

  function boot() {
    nav = document.getElementById('appTabs');
    if (!nav || document.getElementById('appTabsMore')) return;
    wrap = document.createElement('span');
    wrap.className = 'app-tabs-more-wrap';
    wrap.innerHTML = `<button type="button" class="app-tabs-more" id="appTabsMore" aria-haspopup="menu" aria-expanded="false"
        aria-controls="appTabsMenu" aria-label="Show or hide tabs" data-tip="Show or hide tabs">${DOTS}</button>`;
    nav.appendChild(wrap);
    moreBtn = wrap.querySelector('#appTabsMore');
    // In <body>, not the header: it is placed once per open and stays put
    // while the tabs around the button change (place()).
    menu = document.createElement('div');
    menu.className = 'app-tabs-menu';
    menu.id = 'appTabsMenu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'Show or hide tabs');
    menu.hidden = true;
    document.body.appendChild(menu);

    moreBtn.addEventListener('click', () => (menuOpen() ? closeMenu(false) : openMenu(0)));
    moreBtn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); openMenu(0); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); openMenu(-1); }
      else if (e.key === 'Escape' && menuOpen()) { e.preventDefault(); e.stopPropagation(); closeMenu(true); }
    });
    menu.addEventListener('click', (e) => activate(e.target.closest('.app-tabs-menu-item')));
    menu.addEventListener('keydown', (e) => {
      const items = usable();
      const at = items.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') { e.preventDefault(); items[(at + 1) % items.length]?.focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); items[(at - 1 + items.length) % items.length]?.focus(); }
      else if (e.key === 'Home') { e.preventDefault(); items[0]?.focus(); }
      else if (e.key === 'End') { e.preventDefault(); items[items.length - 1]?.focus(); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(true); }
      else if (e.key === 'Tab') closeMenu(false);
      else if (e.key === ' ' || e.key === 'Spacebar' || e.key === 'Enter') {
        // The page's shortcut handler takes Space (play / pause): handled here.
        e.preventDefault();
        e.stopPropagation();
        activate(document.activeElement && document.activeElement.closest('.app-tabs-menu-item'));
      }
    });
    nav.addEventListener('contextmenu', onTabMenu);
    // Only a change of width: on phones the address bar coming and going
    // fires resize with the height alone.
    let lastWidth = innerWidth;
    window.addEventListener('resize', () => {
      if (innerWidth === lastWidth) return;
      lastWidth = innerWidth;
      closeMenu(false);
    });

    syncButtons();
    syncOrder();
  }

  /** The stored order changed (here, in another tab, or in the settings file). */
  window.vaultApplyTabOrder = (ids) => {
    order = orderOf(ids);
    setRootOrder();
    syncOrder();
    // The ... menu lists the tabs in header order.
    if (menuOpen()) { const at = usable().indexOf(document.activeElement); menu.innerHTML = menuHtml(); if (at >= 0) usable()[at]?.focus(); }
  };

  /** The stored choice changed (here, in another tab, or in the settings file). */
  window.vaultApplyHiddenTabs = (ids) => {
    hidden = clean(ids);
    setRootAttr();
    if (!nav) return;
    syncButtons();
    syncMenu();
    // The selection bar's Stack and Grid open the Editor.
    if (typeof renderSelectionBar === 'function') { try { renderSelectionBar(); } catch {} }
    // The Stage bar's Back to Stage goes to a collection: redraw it now.
    if (typeof StageControl !== 'undefined' && typeof StageControl.paintVolume === 'function') { try { StageControl.paintVolume(); } catch {} }
    if (typeof currentTab !== 'undefined' && isHidden(currentTab) && typeof switchTab === 'function') switchTab('library');
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
