/* =========================================================================
   THEME BOOT: puts the theme on <html> before the first paint.

   Loaded blocking in <head>, right after theme-colors.js and before the
   stylesheets, so a Light theme never flashes dark. It reads the theme from
   the vault_settings blob itself (settings.js loads much later, at the end
   of <body>); after that settings.js owns the setting and calls
   vaultThemeApply() whenever the theme changes.

   (There used to be a Classic look that got no theme; it was removed in
   3.12.1, and a stored layoutStyle is ignored here.)

   On <html>:
   - data-theme="dark|light"   the brightness in use (Match system resolved)
   - data-palette="vault|midnight|ember|forest|rose|graphite|custom"
   - inline custom properties for every palette but Vault (theme-colors.js)
   And <meta name="theme-color"> tracks the page background.

   Match system follows the OS live. Every apply fires 'vault:theme' on
   window with { mode, palette, second } for canvases and mpv Stage.
   ========================================================================= */

(function () {
  const C = window.VaultThemeColors;
  if (!C) return;
  const root = document.documentElement;
  let mq = null;
  try { mq = window.matchMedia('(prefers-color-scheme: light)'); } catch {}

  let theme = C.normalizeTheme(null);
  let inlineKeys = [];

  function readStored() {
    try {
      const raw = JSON.parse(localStorage.getItem('vault_settings') || 'null');
      if (raw && typeof raw === 'object') return C.normalizeTheme(raw.theme);
    } catch {}
    return C.normalizeTheme(null);
  }

  function setMeta(color) {
    let m = document.querySelector('meta[name="theme-color"]');
    if (!m) {
      m = document.createElement('meta');
      m.name = 'theme-color';
      (document.head || root).appendChild(m);
    }
    m.setAttribute('content', color);
  }

  function apply(next) {
    theme = C.normalizeTheme(next);
    for (const k of inlineKeys) root.style.removeProperty(k);
    inlineKeys = [];
    const mode = C.resolveMode(theme.mode, !!(mq && mq.matches));
    root.setAttribute('data-theme', mode);
    root.setAttribute('data-palette', theme.palette);
    const vars = C.themeVars(theme, mode);
    for (const [k, v] of Object.entries(vars)) {
      root.style.setProperty(k, v);
      inlineKeys.push(k);
    }
    setMeta(C.pageColor(theme, mode));
    const detail = { mode, palette: theme.palette, second: C.secondColor(theme, mode) };
    try { window.dispatchEvent(new CustomEvent('vault:theme', { detail })); } catch {}
  }

  /** Put a theme on the page now. */
  window.vaultThemeApply = apply;
  /** What is on the page: { theme, mode, second }. */
  window.vaultThemeNow = () => {
    const mode = C.resolveMode(theme.mode, !!(mq && mq.matches));
    return { theme, mode, second: C.secondColor(theme, mode) };
  };

  // Match system: follow the OS while the page is open.
  if (mq) {
    const onChange = () => { if (theme.mode === 'system') apply(theme); };
    try { mq.addEventListener('change', onChange); } catch { try { mq.addListener(onChange); } catch {} }
  }

  apply(readStored());
})();
