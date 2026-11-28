/* =========================================================================
   SETTINGS — the app's info + preferences hub (replaces the old license UI)

   A dim ⚙ button at the end of .header-buttons opens a house-style modal with
   left-nav sections: Settings · Library · Face search · Keyboard shortcuts · Guides ·
   Models · Seed packs · Backend · About.

   Modern has its own menu, grouped with line icons (player-lib/settings-kit.js
   SETTINGS_PAGES_MODERN): General · Privacy and security · Keyboard shortcuts ·
   Library and files · Face search · Models and scanning · AI servers · Seed
   packs · Guides · About. Its pages are built from the kit's cards and rows;
   Classic's pages are drawn as they always were. A page id from either look
   finds its page in the other (settingsResolvePage), so deep links keep
   working whichever look is on.

   All preferences persist to localStorage under one JSON blob (vault_settings)
   and are applied at boot (the privacy-mode body class is applied the moment
   this script parses, before first render). The look and behaviour ones are
   also kept in the server's settings file, which outlasts the browser's copy
   (see "Lasting copy in vault-settings.json" below).

   Public globals used by other modules (all guarded at their call sites):
   - window.vaultSetting(key)          → current value of a setting
   - window.vaultRecordLastOpened(id)  → remember last-opened media (restore session)
   - window.vaultPopSort(key)          → 'az' | 'count' for one filter popover
   - window.vaultSetPopSort(key, mode) → remember the order the user picked
   - window.vaultRepeatMode()          → 'off' | 'all' | 'one' (player repeat button)
   - window.vaultSetRepeatMode(mode)   → persist the mode the user picked
   - window.vaultScanWorkers()         → AI scan concurrency (int)
   - window.vaultSetScanWorkers(n)     → clamp + persist + push it to the server
   - window.vaultFacesSize(which)      → Faces Size slider width in px ('people' | 'files')
   - window.vaultSetFacesSize(which, px) → clamp + persist it
   - window.vaultSettingsSelect(id), vaultSettingsIsOpen(), vaultSettingsPageIds(),
     vaultSettingsPageHtml(id) → for Settings search (player-lib/settings-search.js)
   ========================================================================= */

(function () {
  const LS_KEY = 'vault_settings';
  const POP_SORTS = ['az', 'count'];   // filter popover option order

  /* Words that follow the server's OS (player-lib/platform-words.js). The
     Windows words stand in if that file is not loaded (tests run this file alone). */
  const settingsPlatformWords = () => (typeof vaultPlatformWords === 'function'
    ? vaultPlatformWords()
    : { recycleBin: 'Recycle Bin', recycleBinChoice: 'Recycle Bin', isRecovered: 'is recovered from Windows', canBeRecovered: 'can be recovered by Windows', examplePath: 'C:\\Media', examplePathNew: 'D:\\Media' });
  const REPEAT_MODES = ['off', 'all', 'one'];  // player repeat button, in cycle order

  const DEFAULTS = {
    privacyMode: false,     // hide personal data on screen for screen-sharing
    // Which categories privacy mode actually hides. Each key maps to a body
    // class (PRIVACY_CLASS below) that css/settings.css hangs its rules on.
    privacyHide: {
      paths: true,
      notes: true,
      noteChips: true,
      savedSearches: true,
      importFolders: true,
      thumbnails: false,
      fileNames: false,
      shares: true,         // My shares, the share list under the Activity button, the share window's file list (player-lib/share-ui.js)
    },
    resumePlayback: true,   // auto-seek to stored position on open (current behavior)
    restoreSession: false,  // reopen last media (paused) on launch, Stash-style
    repeatMode: 'off',      // 'off' | 'all' (start over after the last file) | 'one' (repeat this file)
    scanWorkers: 2,         // files the vision model scans in parallel after an import
    unlockHoldSeconds: 0,   // press-and-hold on the lock before the password box (0 = single click)
    gamifyHidden: false,    // hide the Obsession chip + toasts (scoring continues)
    libraryView: 'grid',    // Modern: 'grid' (tiles) | 'table' (rows, player-lib/table-view.js)
    tableColumns: null,     // Modern table: visible column keys; null = the default set
    libraryLayout: 'pages', // 'pages' (whole rows, one screenful) | 'continuous' (free scroll)
    cardSize: 'M',          // 'S' | 'M' | 'L' — minimum tile width, mapped in cards.js
    layoutStyle: 'modern',  // 'modern' (the default since 3.9) | 'classic' (the original look)
    // Modern only: { mode: 'dark'|'light'|'system', palette, custom: { accent, second, tint } }
    // (player-lib/theme-colors.js normalizeTheme; put on the page by theme-boot.js).
    theme: null,
    cardMinWidth: 0,        // Modern's size slider, px (120-480); 0 = follow cardSize
    facesCardWidth: 180,    // Faces tab: person card width in px (its Size slider)
    facesFileWidth: 0,      // Faces person page: file tile width in px (0 = follow cardSize)
    libraryDeepOpen: false, // Settings > Library: is the deep-search section expanded
    // How each list filter's popover orders its options: 'az' or 'count', one
    // entry per filter key (popSort.language, popSort.theme...). Not in the
    // Settings modal: it is set by the toggle in the popover itself.
    popSort: {},
    dockOpen: false,        // Modern: is the docked preview pane open (player-lib/dock.js)
    dockWidth: 380,         // Modern: its width in px, clamped to 300..50% of the window
    railOpen: null,         // Modern: left filter rail open (true/false); null = by window width
    collectionFiltersOpen: false, // Collections tab: filters shown (rail or chip rows); off by default
    wall: {},               // Wall tab controls (validated in wall.js)
    // The selection bar's pinned buttons: action ids (selection.js SEL_ACTIONS),
    // set by the pins in its More menu; null = the default set.
    selBarPinned: null,
    // Header tabs the user hid (ids from HIDEABLE_TABS; Library never).
    // player-lib/tab-visibility.js draws the header from it.
    hiddenTabs: [],
    _lastMediaId: null,     // internal: id for restoreSession
  };

  /* The header tabs that can be hidden, in header order. Library cannot be:
     Vault opens there. lib/ui-settings.js HIDEABLE_TABS is a copy (a test
     checks they match, and match the tabs in db-viewer.html). */
  const HIDEABLE_TABS = ['collections', 'faces', 'editor', 'games', 'wall'];
  /** Only known ids, each once, in header order (so equal choices compare equal). */
  const cleanHiddenTabs = (v) => (Array.isArray(v) ? HIDEABLE_TABS.filter(id => v.includes(id)) : []);

  let settings = { ...DEFAULTS };

  /* ── Settings the SERVER owns ────────────────────────────────────────────
     Two settings can't live in localStorage, because the server acts on them
     with no browser involved: the Obsession tracker decides which routes exist,
     and the autolock clock has to be right from process start. They persist
     server-side (gamify-config.json / vault-settings.json) — which is also the
     only way a Vault.exe user, who has nowhere to set an env var, can reach
     them at all. Cached here so the modal can render synchronously. */

  let server = { gamify: false, autolockMinutes: 30, encrypted: false, reachable: false };

  /* The 🔌 Backend tab's three server-side views, cached so a re-render (or a
     poll landing) never has to rebuild the whole tab from scratch. Each one is
     null until its route has answered at least once, which is also the "no
     data yet" signal the empty states read. */
  let backend = { status: null, models: null, instances: null };
  // Consent for the one-time AI model fetches (whisper / translation /
  // diarization). Separate endpoint because the env vars are a hard ceiling
  // over it — see server/index.js applyModelDownloadConsent().
  let modelDl = { envAllows: true, explicit: false, consents: {}, pending: [] };

  /* One row per model Vault has actually needed — approved ones so they can be
     revoked, plus anything still waiting. Nothing is listed speculatively: a
     user who never touches subtitles never sees a translation-pack row. */
  function modelConsentRows() {
    const seen = new Map();
    for (const [key, allowed] of Object.entries(modelDl.consents || {})) {
      seen.set(key, { key, allowed: allowed === true });
    }
    for (const p of modelDl.pending || []) {
      if (!seen.has(p.key)) seen.set(p.key, { key: p.key, allowed: false, ...p });
    }
    if (!seen.size) {
      return '<p class="settings-note">Nothing needed yet. Vault will ask the first time a feature wants one.</p>';
    }
    return [...seen.values()].map(r => {
      const size = consentSize(r.key, r.sizeHint);
      return toggleRow({
        key: `modelConsent:${r.key}`,
        value: r.allowed,
        disabled: !modelDl.envAllows || modelDl.explicit,
        title: esc(consentName(r.key)) + (size ? ` <span class="settings-consent-size">· ${esc(size)}</span>` : ''),
        desc: r.allowed
          ? 'Approved. Downloaded on first use, then loaded from disk.'
          : 'Not approved. Vault will ask again when it needs this.',
      });
    }).join('');
  }

  /* Plain names for the consent rows. The keys (whisper:large-v3-turbo,
     opus:ja ...) are stored consent keys and stay as they are; only what the
     row says changes. */
  function consentName(k) {
    if (k.startsWith('whisper:')) return 'Subtitles model';
    if (k.startsWith('opus:')) return `${consentLang(k.slice(5))} to English translation pack`;
    if (k === 'diarize') return 'Speaker detection models';
    if (k === 'face:detect') return 'Face search: finding faces';
    if (k === 'face:embed') return 'Face search: grouping faces in a file';
    if (k === 'face:keeper-ir50') return 'Face search: standard face model';
    if (k === 'face:keeper-ir101') return 'Face search: best face model';
    return k;
  }

  /** "ja" -> "Japanese"; the code itself when the browser has no name for it. */
  function consentLang(code) {
    try {
      const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(code);
      if (name && name.toLowerCase() !== String(code).toLowerCase()) return name;
    } catch { /* not a language code */ }
    return String(code);
  }

  /* The download size after a middle dot. The server sends a hint for models
     it is waiting on ("~1.5 GB"); approved ones fall back to the same sizes
     lib/model-consent.js describes. */
  const CONSENT_SIZES = { whisper: '~1.5 GB', opus: '~300 MB', diarize: '~35 MB' };
  function consentSize(k, hint) {
    const raw = hint || CONSENT_SIZES[k.split(':')[0]] || '';
    return raw.replace(/^~\s*/, 'about ');
  }

  async function loadServerSettings() {
    try {
      const resp = await fetch('/api/settings/app');
      if (!resp.ok) return false;      // 423 while locked, or an older server
      server = { ...server, ...(await resp.json()), reachable: true };
      try {
        const md = await fetch('/api/settings/model-downloads');
        if (md.ok) modelDl = { ...modelDl, ...(await md.json()) };
      } catch {}
      return true;
    } catch { return false; }
  }

  async function pushServerSetting(patch) {
    const resp = await fetch('/api/settings/app', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    server = { ...server, ...data };
    return data;
  }

  function load() {
    // Kept around for the migration below: the merged object cannot tell a key
    // the profile actually stored from one the defaults supplied.
    let storedRaw = null;
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (raw) {
        storedRaw = JSON.parse(raw);
        settings = { ...DEFAULTS, ...storedRaw };
      }
    } catch {
      settings = { ...DEFAULTS };
    }
    // privacyHide is a nested object, so the spread above replaces it wholesale
    // rather than merging it. Merge the stored keys OVER the defaults, so a
    // profile saved before this setting existed (or one saved before a new
    // category was added) still gets every default it never chose.
    const storedHide = settings.privacyHide;
    settings.privacyHide = {
      ...DEFAULTS.privacyHide,
      ...(storedHide && typeof storedHide === 'object' ? storedHide : {}),
    };
    // Same nested-object story, and a hand-edited blob must not be able to hand
    // the popover an order it has no sort for.
    const storedSort = settings.popSort;
    settings.popSort = {};
    if (storedSort && typeof storedSort === 'object') {
      for (const [k, v] of Object.entries(storedSort)) {
        if (POP_SORTS.includes(v)) settings.popSort[k] = v;
      }
    }
    // Stored JSON is user-editable — run the one numeric setting through the
    // same clamp every other surface uses. That clamp falls back to the current
    // value for anything unreadable, so seed the default first: a null or a
    // stray string then lands on 2 rather than being coerced down to 1.
    const stored = settings.scanWorkers;
    settings.scanWorkers = DEFAULTS.scanWorkers;
    settings.scanWorkers = clampWorkers(stored);
    // One-time migration: profiles from before unlock-became-a-click carry the
    // old default of 3, which would silently keep hold-to-unlock with no UI
    // left to change it. Exactly 3 → 0, once; any other value was set by hand
    // (editing the stored JSON) and is honored as-is.
    if (!settings._unlockHoldMigrated) {
      if (settings.unlockHoldSeconds === 3) settings.unlockHoldSeconds = 0;
      settings._unlockHoldMigrated = true;
      save();
    }
    // One-time migration: the old "start over after the last file" switch is
    // now the 'all' state of the player's repeat button. A profile that said
    // yes carries over; then the dead key goes, so it cannot come back.
    let repeatChanged = false;
    if (storedRaw && !('repeatMode' in storedRaw)) {
      settings.repeatMode = storedRaw.queueLoop === true ? 'all' : DEFAULTS.repeatMode;
      repeatChanged = true;
    }
    if (!REPEAT_MODES.includes(settings.repeatMode)) {
      settings.repeatMode = DEFAULTS.repeatMode;
      repeatChanged = true;
    }
    if ('queueLoop' in settings) {
      delete settings.queueLoop;
      repeatChanged = true;
    }
    if (repeatChanged) save();
    // A hand-edited or older blob: always a complete, valid theme in memory.
    // Not saved back, so a profile that never picked one stores nothing.
    settings.theme = normalizeThemeSetting(settings.theme);
    // Same for every setting the settings file keeps: a value an older
    // version saved out of range (a 15 s unlock hold, a 1000 px card) is put
    // back in range in memory, so it is valid when it is uploaded.
    for (const k of SYNC_KEYS) settings[k] = cleanSynced(k, settings[k]);
  }

  /* The theme's checks live in theme-colors.js; without it (tests that run
     this file alone) a stored theme object passes through as it is. */
  const themeColors = () => (typeof VaultThemeColors !== 'undefined' ? VaultThemeColors : null);
  function normalizeThemeSetting(t) {
    const C = themeColors();
    if (C) return C.normalizeTheme(t);
    return t && typeof t === 'object' ? t : { mode: 'dark', palette: 'vault', custom: { accent: '#2dd4bf', second: '#f5b83d', tint: true } };
  }

  function save() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(settings)); } catch {}
    noteSyncChanges();
  }

  /* ── Lasting copy in vault-settings.json ────────────────────────────────
     localStorage is lost when site data is cleared, and is a different store
     in another browser, a private window, at 127.0.0.1 instead of localhost,
     or on another port. So the settings below also live in the server's
     settings file (lib/ui-settings.js, under `ui`), and localStorage is the
     fast copy: the page (and theme-boot.js, before the first paint, the lock
     screen included) still starts from it, then the file is asked once the
     page is up.
     - The file wins: a key it has replaces this browser's value, and only what
       differs is put on the page again. The first time that happens in a
       browser, its own settings are kept under vault_settings_backup.
     - A key the file does not have yet is uploaded from this browser when the
       user ever chose something other than the default. The first time, that
       is the whole move from browser to file.
     - Every change is saved here at once and sent a moment later: only the
       keys that changed, and for theme, privacyHide and popSort only the parts
       that changed (the server merges them in), so two tabs never wipe each
       other's changes. Unsent changes wait in vault_settings_pending, which
       survives a reload, and are sent again later; a change that is still
       waiting is never replaced by the file's older value.
     - A value the server refuses stays in this browser and is remembered in
       vault_settings_rejected, so the same value is not sent again on every
       load. Changing it sends the new value.
     - Another tab of this browser saving its settings updates this tab's copy
       too (the storage event), so this tab's next save does not write back
       what it had before.
     - While Vault is locked the server does not answer; the page reloads on
       unlock and everything is sent then.
     NOT here, on purpose (the file is plain text, outside the encrypted
     library): the last opened file, the open/closed state and size of panes,
     the Wall's controls (its source names a collection or saved search) and
     the Settings page's own expanded sections. To store a new setting, add it
     to SYNC_KEYS here and to SPECS in lib/ui-settings.js. */

  const SYNC_KEYS = [
    'layoutStyle', 'theme', 'cardSize', 'cardMinWidth', 'libraryLayout', 'libraryView', 'tableColumns',
    'facesCardWidth', 'facesFileWidth', 'privacyMode', 'privacyHide', 'resumePlayback', 'restoreSession',
    'repeatMode', 'unlockHoldSeconds', 'scanWorkers', 'gamifyHidden', 'popSort', 'selBarPinned',
    'hiddenTabs',
  ];
  // Sent in parts (lib/ui-settings.js PARTIAL). tableColumns and selBarPinned
  // are lists picked in one menu and are sent whole.
  const SYNC_PARTS = ['theme', 'privacyHide', 'popSort'];
  const SYNC_PENDING_KEY = 'vault_settings_pending';
  const SYNC_REJECTED_KEY = 'vault_settings_rejected';
  const SYNC_BACKUP_KEY = 'vault_settings_backup';
  const SYNC_DEBOUNCE_MS = 700;
  const SYNC_RETRY_MS = [3000, 10000, 30000, 60000];
  // Tries before giving up until the next change, vault:online or page load
  // (a settings file that cannot be written fails every time). The change
  // stays in vault_settings_pending meanwhile.
  const SYNC_MAX_TRIES = 8;
  // Settings that change how the library grid or table is laid out.
  const SYNC_RELAYOUT = ['layoutStyle', 'cardSize', 'cardMinWidth', 'libraryLayout', 'libraryView', 'tableColumns', 'facesCardWidth', 'facesFileWidth'];

  let syncTracking = false;   // off while load() runs its own one-time fixes
  let syncShadow = {};        // key -> what was last saved, as stable JSON
  let syncShadowVal = {};     // key -> the same, as a value (to find the changed parts)
  let syncSupported = false;  // this server keeps the settings file copy
  let syncBooted = false;
  let syncTimer = 0;
  let syncFails = 0;
  let syncBusy = false;
  let syncAgain = false;

  const syncHas = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
  const syncIsObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  /** JSON with object keys sorted, so equal settings always compare equal. */
  function stableJson(v) {
    const sort = (x) => {
      if (Array.isArray(x)) return x.map(sort);
      if (x && typeof x === 'object') {
        const o = {};
        for (const k of Object.keys(x).sort()) o[k] = sort(x[k]);
        return o;
      }
      return x;
    };
    return JSON.stringify(sort(v === undefined ? null : v));
  }
  const syncClone = (v) => JSON.parse(JSON.stringify(v === undefined ? null : v));

  function readSyncStore(key) {
    try {
      const p = JSON.parse(localStorage.getItem(key) || 'null');
      if (!syncIsObj(p)) return {};
      const out = {};
      for (const k of SYNC_KEYS) if (syncHas(p, k)) out[k] = p[k];
      return out;
    } catch { return {}; }
  }
  function writeSyncStore(key, p) {
    try {
      if (Object.keys(p).length) localStorage.setItem(key, JSON.stringify(p));
      else localStorage.removeItem(key);
    } catch {}
  }
  const readPending = () => readSyncStore(SYNC_PENDING_KEY);
  const writePending = (p) => writeSyncStore(SYNC_PENDING_KEY, p);

  /* selBarPinned keeps ids this build does not know (a later version's
     buttons, see vaultSetSelBarPinned), but the server takes only ids it
     knows, so only those are sent. The rest stay in this browser. */
  function selKnownIds() {
    return typeof SEL_ACTIONS !== 'undefined' && Array.isArray(SEL_ACTIONS) ? SEL_ACTIONS.map(a => a && a.id) : null;
  }
  /** A setting's value as it is sent to the settings file. */
  function syncOut(k, v) {
    const known = k === 'selBarPinned' && Array.isArray(v) ? selKnownIds() : null;
    return known ? v.filter(id => known.includes(id)) : syncClone(v);
  }

  /** The parts of `cur` that differ from `prev` (one level; theme.custom one more). */
  function diffParts(k, prev, cur) {
    const p = syncIsObj(prev) ? prev : {};
    const out = {};
    for (const sk of Object.keys(syncIsObj(cur) ? cur : {})) {
      if (k === 'theme' && sk === 'custom') {
        const c = diffParts('', p.custom, cur.custom);
        if (Object.keys(c).length) out.custom = c;
      } else if (stableJson(cur[sk]) !== stableJson(p[sk])) {
        out[sk] = syncClone(cur[sk]);
      }
    }
    return out;
  }
  /** `part` laid over `base` (the server's merge, lib/ui-settings.js PARTIAL). */
  function mergeParts(k, base, part) {
    const b = syncIsObj(base) ? base : {};
    const p = syncIsObj(part) ? part : {};
    const out = { ...b, ...p };
    if (k === 'theme' && (syncIsObj(b.custom) || syncIsObj(p.custom))) {
      out.custom = { ...(syncIsObj(b.custom) ? b.custom : {}), ...(syncIsObj(p.custom) ? p.custom : {}) };
    }
    return out;
  }

  /**
   * A valid value for this page from anything: the file, an older or
   * hand-edited blob. The ranges are the server's (lib/ui-settings.js), so a
   * value an older version saved out of range is put back in range here and
   * uploads as a valid one.
   */
  function cleanSynced(k, v) {
    const def = DEFAULTS[k];
    const num = (x) => (typeof x === 'number' || (typeof x === 'string' && x.trim() !== '') ? Number(x) : NaN);
    const inRange = (n, min, max) => Math.min(max, Math.max(min, Math.round(n)));
    switch (k) {
      case 'theme': return normalizeThemeSetting(v);
      case 'privacyHide': {
        const out = { ...DEFAULTS.privacyHide };
        if (syncIsObj(v)) for (const pk of Object.keys(DEFAULTS.privacyHide)) if (typeof v[pk] === 'boolean') out[pk] = v[pk];
        return out;
      }
      case 'popSort': {
        const out = {};
        if (syncIsObj(v)) for (const [pk, pv] of Object.entries(v)) if (POP_SORTS.includes(pv)) out[pk] = pv;
        return out;
      }
      case 'tableColumns':
      case 'selBarPinned':
        return Array.isArray(v) ? [...new Set(v.filter(x => typeof x === 'string'))] : null;
      case 'hiddenTabs': return cleanHiddenTabs(v);
      case 'layoutStyle': return LAYOUT_STYLES.includes(v) ? v : def;
      case 'cardSize': return CARD_SIZES.includes(v) ? v : def;
      case 'libraryLayout': return LAYOUTS.includes(v) ? v : def;
      case 'libraryView': return LIBRARY_VIEWS.includes(v) ? v : def;
      case 'repeatMode': return REPEAT_MODES.includes(v) ? v : def;
      case 'scanWorkers': {
        const n = num(v);
        return Number.isFinite(n) ? inRange(n, WORKERS_MIN, WORKERS_MAX) : def;
      }
      case 'unlockHoldSeconds': {
        const n = num(v);
        return Number.isFinite(n) ? inRange(n, 0, 10) : def;
      }
      case 'cardMinWidth': {           // 0 = follow cardSize; else 120-480 in steps of 10
        const n = num(v);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return Math.min(CARD_MAX_W, Math.max(CARD_MIN_W, Math.round(n / CARD_STEP_W) * CARD_STEP_W));
      }
      case 'facesCardWidth':
      case 'facesFileWidth': {
        const spec = k === 'facesCardWidth' ? FACES_SIZES.people : FACES_SIZES.files;
        return clampFacesSize(spec, v);
      }
      default:                          // the on/off settings
        return typeof def === 'boolean' ? (typeof v === 'boolean' ? v : def) : v;
    }
  }

  /** Called by save(): note which file-backed settings changed, and send them soon. */
  function noteSyncChanges() {
    if (!syncTracking) return;
    let changed = null;
    for (const k of SYNC_KEYS) {
      const s = stableJson(settings[k]);
      if (s === syncShadow[k]) continue;
      let change = syncOut(k, settings[k]);
      if (SYNC_PARTS.includes(k) && syncIsObj(settings[k]) && syncIsObj(syncShadowVal[k])) {
        change = diffParts(k, syncShadowVal[k], settings[k]);
      }
      syncShadow[k] = s;
      syncShadowVal[k] = syncClone(settings[k]);
      if (syncIsObj(change) && SYNC_PARTS.includes(k) && !Object.keys(change).length) continue;
      if (!changed) changed = {};
      changed[k] = change;
    }
    if (!changed) return;
    const pending = readPending();
    for (const k of Object.keys(changed)) {
      pending[k] = SYNC_PARTS.includes(k) && syncHas(pending, k) ? mergeParts(k, pending[k], changed[k]) : changed[k];
    }
    writePending(pending);
    syncFails = 0;                              // a new change starts the tries over
    scheduleSync(SYNC_DEBOUNCE_MS);
  }

  function startSyncTracking() {
    syncShadow = {};
    syncShadowVal = {};
    for (const k of SYNC_KEYS) {
      syncShadow[k] = stableJson(settings[k]);
      syncShadowVal[k] = syncClone(settings[k]);
    }
    syncTracking = true;
  }

  function scheduleSync(delay) {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => { syncTimer = 0; flushSync(); }, delay);
  }

  /** Send everything waiting. Never throws; a failure keeps it waiting. */
  async function flushSync({ keepalive = false } = {}) {
    if (!syncSupported) return;                 // not known yet, or an older server
    if (syncBusy) { syncAgain = true; return; }
    const sent = readPending();
    if (!Object.keys(sent).length) return;
    syncBusy = true;
    let retry = false;
    let locked = false;
    try {
      const resp = await fetch('/api/settings/app', {
        method: 'POST',
        // Background: a settings sync is not the user being present, so it
        // must not hold off the autolock.
        headers: { 'Content-Type': 'application/json', 'X-Vault-Background': '1' },
        body: JSON.stringify({ ui: sent }),
        keepalive,
      });
      const st = resp.status;
      if (st === 423) {
        locked = true;
      } else if (st === 408 || st === 429 || st >= 500) {
        retry = true;                           // worth asking again later
      } else {
        // Saved, or refused for good (any other 4xx: a value this server will
        // never take, or a route it does not have). Either way it is done;
        // a refused value stays in this browser only.
        const d = await resp.json().catch(() => ({}));
        const refused = resp.ok
          ? (Array.isArray(d.uiRejected) ? d.uiRejected : [])
          : (Array.isArray(d.uiRejected) ? d.uiRejected : Object.keys(sent));
        if (refused.length) console.warn('[Settings] the settings file did not take', refused);
        const rejected = readSyncStore(SYNC_REJECTED_KEY);
        for (const k of Object.keys(sent)) {
          if (refused.includes(k)) rejected[k] = stableJson(sent[k]);
          else if (resp.ok) delete rejected[k];
        }
        writeSyncStore(SYNC_REJECTED_KEY, rejected);
        const now = readPending();
        for (const k of Object.keys(sent)) {
          if (syncHas(now, k) && stableJson(now[k]) === stableJson(sent[k])) delete now[k];
        }
        writePending(now);
        syncFails = 0;
      }
    } catch {
      retry = true;
    } finally {
      syncBusy = false;
    }
    if (locked) return;                         // the page reloads on unlock and sends it then
    if (retry) {
      syncFails++;
      if (syncFails < SYNC_MAX_TRIES) scheduleSync(SYNC_RETRY_MS[Math.min(syncFails - 1, SYNC_RETRY_MS.length - 1)]);
    } else if (syncAgain || Object.keys(readPending()).length) {
      syncAgain = false;
      if (!syncTimer) scheduleSync(SYNC_DEBOUNCE_MS);
    }
  }

  /** Keep this browser's settings once, before the file replaces any of them. */
  function backupOnce() {
    try {
      if (localStorage.getItem(SYNC_BACKUP_KEY)) return;
      const raw = localStorage.getItem(LS_KEY);
      if (!raw) return;
      localStorage.setItem(SYNC_BACKUP_KEY, JSON.stringify({ savedAt: new Date().toISOString(), vault_settings: raw }));
    } catch {}
  }

  /** Put on the page again only what changed. fromTab: another tab of this browser changed it. */
  function reapplySynced(keys, { fromTab = false } = {}) {
    const has = (k) => keys.includes(k);
    const quiet = (fn) => { try { fn(); } catch {} };
    if (has('layoutStyle')) quiet(applyLayoutStyle);
    else if (has('theme')) quiet(applyTheme);
    if (has('theme') || has('layoutStyle')) quiet(syncThemeUI);
    if (has('privacyMode') || has('privacyHide')) {
      quiet(() => applyPrivacyMode(settings.privacyMode));
      quiet(syncPrivacyToggleUI);
    }
    if (has('gamifyHidden')) quiet(() => window.vaultApplyGamifyHidden?.(settings.gamifyHidden));
    if (has('hiddenTabs')) quiet(() => window.vaultApplyHiddenTabs?.(settings.hiddenTabs));
    if (has('scanWorkers')) {
      const v = clampWorkers(settings.scanWorkers);
      if (!fromTab) quiet(() => pushWorkers(v));   // the other tab told the server already
      quiet(() => syncScanWorkersUI(v));
    }
    if (SYNC_RELAYOUT.some(has)) {
      if (typeof tvSyncControls === 'function') quiet(tvSyncControls);
      quiet(() => window.vaultRelayoutLibrary?.({ reason: 'settings-file' }));
    }
    if (isOpen() && (currentPage === 'settings' || currentPage === 'general' || currentPage === 'privacy')) {
      quiet(() => selectSection(currentPage));
    }
  }

  /**
   * The server's answer to GET /api/settings/app: take the file's values, and
   * queue up what the file does not have yet. Runs once per page.
   */
  function syncFromServer(data) {
    if (syncBooted) return;
    if (!data || !syncHas(data, 'ui')) return;  // an older server: settings stay in this browser
    syncBooted = true;
    syncSupported = true;
    const fileUi = syncIsObj(data.ui) ? data.ui : {};
    const pending = readPending();

    const incoming = {};
    for (const k of SYNC_KEYS) {
      if (!syncHas(fileUi, k)) continue;
      let v;
      if (!syncHas(pending, k)) {
        v = cleanSynced(k, fileUi[k]);
        // The file never has this browser's unknown selection bar ids: keep them.
        const known = k === 'selBarPinned' && Array.isArray(v) && Array.isArray(settings[k]) ? selKnownIds() : null;
        if (known && stableJson(v) === stableJson(syncOut(k, settings[k]))) v = settings[k];   // same pins
        else if (known) v = [...v, ...settings[k].filter(id => !known.includes(id) && !v.includes(id))];
      }
      // A change still waiting wins: whole, or (for a setting sent in parts)
      // its parts laid over the file's value.
      else if (SYNC_PARTS.includes(k)) v = cleanSynced(k, mergeParts(k, cleanSynced(k, fileUi[k]), pending[k]));
      else continue;
      if (stableJson(v) !== stableJson(settings[k])) incoming[k] = v;
    }
    const changed = Object.keys(incoming);
    if (changed.length) {
      backupOnce();
      syncTracking = false;
      for (const k of changed) settings[k] = incoming[k];
      save();
      startSyncTracking();
      reapplySynced(changed);
    }

    const rejected = readSyncStore(SYNC_REJECTED_KEY);
    const up = {};
    for (const k of SYNC_KEYS) {
      if (syncHas(fileUi, k) || syncHas(pending, k)) continue;
      const out = syncOut(k, settings[k]);
      if (rejected[k] === stableJson(out)) continue;   // refused before: not again until it changes
      if (stableJson(settings[k]) !== stableJson(cleanSynced(k, DEFAULTS[k]))) up[k] = out;
    }
    if (Object.keys(up).length) writePending({ ...readPending(), ...up });
    if (Object.keys(readPending()).length) scheduleSync(0);
  }

  /* Another tab of this browser saved: take its values in memory, so this
     tab's next save does not write back what it had. Its file changes are
     already queued by that tab (vault_settings_pending is shared). */
  window.addEventListener('storage', (e) => {
    if (!e || e.key !== LS_KEY || !e.newValue) return;
    let next;
    try { next = JSON.parse(e.newValue); } catch { return; }
    if (!syncIsObj(next)) return;
    // Only the settings the file keeps. The browser-only ones (pane open and
    // width, the Wall, the last opened file...) stay this tab's own, as they
    // always were: the screen shows them, and taking another tab's without
    // redrawing would make the next Dock or Filters click do nothing. On save
    // this tab writes its own values for those, so in localStorage the last
    // tab to save wins for them, as before.
    const changed = [];
    for (const k of SYNC_KEYS) {
      if (!syncHas(next, k)) continue;
      const v = cleanSynced(k, next[k]);
      if (stableJson(v) === stableJson(settings[k])) continue;
      settings[k] = v;
      changed.push(k);
    }
    startSyncTracking();
    if (changed.length) reapplySynced(changed, { fromTab: true });
  });

  // Leaving the page with a change still in its short wait: send it now.
  // (If that is lost too, it is still in vault_settings_pending for next time.)
  const flushOnLeave = () => {
    if (!syncTimer) return;
    clearTimeout(syncTimer);
    syncTimer = 0;
    flushSync({ keepalive: true });
  };
  window.addEventListener('pagehide', flushOnLeave);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushOnLeave(); });
  // Vault answered again after it stopped answering (vault-ui.js). If the
  // boot read never got through, ask again; this request is only for the
  // sync, so it is marked as background and does not count as the user
  // being present.
  window.addEventListener('vault:online', async () => {
    if (syncBooted) {
      syncFails = 0;
      if (Object.keys(readPending()).length) scheduleSync(0);
      return;
    }
    try {
      const r = await fetch('/api/settings/app', { headers: { 'X-Vault-Background': '1' } });
      if (r.ok) syncFromServer(await r.json());
    } catch {}
  });

  // Read a setting from anywhere in the app.
  window.vaultSetting = (key) => settings[key];
  // Set one "Hide while on" category (Share privately keeps "My shares" in
  // step with its server-side setting, player-lib/share-ui.js).
  window.vaultSetPrivacyHide = (key, on) => {
    if (!(key in DEFAULTS.privacyHide)) return;
    settings.privacyHide = { ...settings.privacyHide, [key]: !!on };
    save();
    applyPrivacyMode(settings.privacyMode);
    syncPrivacyChipsUI();
  };

  /* ── Library layout / card size ──────────────────────────────────────
     cards.js reads these on every layout pass, so changing one only has to
     save and ask for a re-lay — no reload. Both are validated here rather than
     at the read site, because a hand-edited localStorage blob must not be able
     to hand cards.js a size it has no width for. */

  const LAYOUTS = ['pages', 'continuous'];
  const CARD_SIZES = ['S', 'M', 'L'];

  window.vaultLibraryLayout = () =>
    LAYOUTS.includes(settings.libraryLayout) ? settings.libraryLayout : 'pages';
  window.vaultCardSize = () =>
    CARD_SIZES.includes(settings.cardSize) ? settings.cardSize : 'M';

  /* ── Library look (Classic / Modern) ─────────────────────────────────
     One body class, layout-modern, carries the whole Modern look: every
     Modern CSS rule hangs off it and every Modern JS path asks
     isModernLayout(). Classic is the default and is exactly today's layout,
     so switching back is always safe. Applied the moment this script parses
     (below, next to the privacy classes) so a reload never flashes the other
     look. */

  const LAYOUT_STYLES = ['classic', 'modern'];
  const CARD_MIN_W = 120, CARD_MAX_W = 480, CARD_STEP_W = 10;
  // What the slider starts on before it has ever been moved: the S / M / L
  // width the user already had, so switching to Modern changes nothing at first.
  const CARD_SIZE_WIDTHS = { S: 130, M: 170, L: 230 };

  const layoutStyle = () =>
    LAYOUT_STYLES.includes(settings.layoutStyle) ? settings.layoutStyle : 'modern';
  window.vaultLayoutStyle = layoutStyle;
  window.isModernLayout = () => layoutStyle() === 'modern';

  function clampCardWidth(n) {
    n = Math.round(Number(n) / CARD_STEP_W) * CARD_STEP_W;
    if (!Number.isFinite(n) || n <= 0) return CARD_SIZE_WIDTHS[window.vaultCardSize()];
    return Math.min(CARD_MAX_W, Math.max(CARD_MIN_W, n));
  }
  window.vaultCardMinWidth = () => clampCardWidth(settings.cardMinWidth);
  window.vaultCardWidthRange = { min: CARD_MIN_W, max: CARD_MAX_W, step: CARD_STEP_W };
  window.vaultSetCardMinWidth = function (n) {
    settings.cardMinWidth = clampCardWidth(n);
    save();
    return settings.cardMinWidth;
  };

  function applyLayoutStyle() {
    document.body.classList.toggle('layout-modern', layoutStyle() === 'modern');
    // Themes are Modern only: Classic gets plain Vault Dark (theme-boot.js).
    applyTheme();
    try { window.dispatchEvent(new CustomEvent('vault:layout-style', { detail: { style: layoutStyle() } })); } catch {}
  }
  window.vaultApplyLayoutStyle = applyLayoutStyle;

  /* ── Theme (Modern) ──────────────────────────────────────────────────
     Brightness and Colors in the Look card. theme-boot.js put the stored
     theme on <html> before the first paint; from here on every change goes
     through setTheme: saved, put on the page at once, no reload. */

  function applyTheme() {
    window.vaultThemeApply?.(settings.theme, layoutStyle() === 'modern');
  }

  /** Change part of the theme: { mode } or { palette } or { custom: { accent | second | tint } }. */
  function setTheme(patch) {
    const cur = normalizeThemeSetting(settings.theme);
    settings.theme = normalizeThemeSetting({
      ...cur, ...patch,
      custom: { ...cur.custom, ...((patch && patch.custom) || {}) },
    });
    save();
    applyTheme();
    syncThemeUI();
  }
  window.vaultTheme = () => normalizeThemeSetting(settings.theme);
  window.vaultSetTheme = setTheme;

  /* mpv Stage draws its own progress line, so the server is told the
     Second color as it is drawn now: once a little after the page opens (in
     case it changed in another browser or the server forgot) and after each
     change, debounced so dragging a color picker sends one request. It is a
     Stage setting (lineColor), so an open Stage redraws at once. */
  let stageLineSent = null;
  let stageLineTimer = 0;
  function syncStageLine(delay = 600) {
    clearTimeout(stageLineTimer);
    stageLineTimer = setTimeout(async () => {
      const now = window.vaultThemeNow?.();
      if (!now || !now.second || now.second === stageLineSent) return;
      try {
        if (stageLineSent === null) {
          const r = await fetch('/api/stage/settings');
          const s = r.ok ? await r.json() : null;
          if (s && s.lineColor === now.second) { stageLineSent = now.second; return; }
          if (!s || !('lineColor' in s)) return;      // an older server: nothing to tell
        }
        const r = await fetch('/api/stage/settings', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lineColor: now.second }),
        });
        if (r.ok) stageLineSent = now.second;
      } catch {}
    }, delay);
  }
  window.addEventListener('vault:theme', () => syncStageLine());

  /* ── Table view (Modern) ──────────────────────────────────────────────
     Grid or table, and which table columns show. Both are set from the
     library toolbar (player-lib/table-view.js), which owns the column list;
     here a stored list only has to be an array of strings. */
  const LIBRARY_VIEWS = ['grid', 'table'];
  window.vaultLibraryView = () =>
    LIBRARY_VIEWS.includes(settings.libraryView) ? settings.libraryView : 'grid';
  window.vaultSetLibraryView = function (view) {
    if (!LIBRARY_VIEWS.includes(view)) return;
    settings.libraryView = view;
    save();
  };
  window.vaultTableColumns = () =>
    (Array.isArray(settings.tableColumns) ? settings.tableColumns.filter(k => typeof k === 'string') : null);
  window.vaultSetTableColumns = function (keys) {
    settings.tableColumns = Array.isArray(keys) ? keys.filter(k => typeof k === 'string') : null;
    save();
  };

  /* ── Faces tab Size sliders ──────────────────────────────────────────
     'people': the person card width on the Faces home. 'files': the file
     tile width on a person's page, 0 until the slider is first moved (the
     tiles then follow Card size like the library). Clamped on read and on
     write, so a hand-edited blob cannot hand the grid a silly width. */
  const FACES_SIZES = {
    people: { key: 'facesCardWidth', min: 120, max: 320, def: 180 },
    files: { key: 'facesFileWidth', min: 120, max: 480, def: 0 },   // max = the Modern library Size slider's
  };
  const clampFacesSize = (spec, v) => {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n) || n <= 0) return spec.def;
    return Math.min(spec.max, Math.max(spec.min, n));
  };
  window.vaultFacesSize = (which) => {
    const spec = FACES_SIZES[which];
    return spec ? clampFacesSize(spec, settings[spec.key]) : 0;
  };
  window.vaultSetFacesSize = (which, px) => {
    const spec = FACES_SIZES[which];
    if (!spec) return;
    settings[spec.key] = clampFacesSize(spec, px);
    save();
  };

  /* ── Popover option order ────────────────────────────────────────────
     Which way a list filter's popover sorts its options, one answer per
     filter. The toggle lives in the popover, not in this modal, so the pair
     below is the whole surface: read it while building the list, write it
     when the user picks the other order. 'az' is the default because a name
     you are looking for is easier to find in alphabetical order; 'count'
     answers the other question, which values the library actually has a lot
     of. */
  window.vaultPopSort = (key) =>
    POP_SORTS.includes(settings.popSort?.[key]) ? settings.popSort[key] : 'az';

  window.vaultSetPopSort = function (key, mode) {
    if (!key || !POP_SORTS.includes(mode)) return;
    settings.popSort = { ...settings.popSort, [key]: mode };
    save();
  };

  /* ── Docked preview pane (Modern) ─────────────────────────────────────
     Open state and width, both set from the pane itself (player-lib/dock.js).
     The width is clamped there against the live window; here it only has to
     be a sane number. */
  window.vaultDockOpen = () => settings.dockOpen === true;
  window.vaultSetDockOpen = function (open) {
    settings.dockOpen = !!open;
    save();
  };
  window.vaultDockWidth = () => {
    const n = Number(settings.dockWidth);
    return Number.isFinite(n) && n > 0 ? n : DEFAULTS.dockWidth;
  };
  window.vaultSetDockWidth = function (px) {
    const n = Math.round(Number(px));
    if (!Number.isFinite(n) || n <= 0) return;
    settings.dockWidth = n;
    save();
  };

  /* ── Left filter rail (Modern) ────────────────────────────────────────
     Set from the rail's own toggle (player-lib/filter-rail.js). null means
     the user has never chosen, and the rail then follows the window width. */
  window.vaultRailOpen = () => (settings.railOpen === true || settings.railOpen === false ? settings.railOpen : null);
  window.vaultSetRailOpen = function (open) {
    settings.railOpen = !!open;
    save();
  };
  /* The Collections tab keeps its own choice, off by default: collections
     are already picked by hand, so the grid gets the room until Filters is
     clicked there (the rail in Modern when it fits, else the chip rows). */
  window.vaultCollFiltersOpen = () => settings.collectionFiltersOpen === true;
  window.vaultSetCollFiltersOpen = function (open) {
    settings.collectionFiltersOpen = !!open;
    save();
  };

  /* ── Wall tab ───────────────────────────────────────────
     The Wall's toolbar (sliders, source, mix...) as one object. wall.js
     clamps every value on read, so a hand-edited blob cannot break it. */
  window.vaultWallSettings = () =>
    (settings.wall && typeof settings.wall === 'object') ? { ...settings.wall } : {};
  window.vaultSetWallSettings = function (obj) {
    settings.wall = { ...(obj || {}) };
    save();
  };

  /* ── Selection bar pins ─────────────────────────────────
     Which actions sit on the selection bar, set from the pins in its More
     menu (player-lib/selection.js). A list of ids, kept as stored: an id this
     version does not know (a later one's action) is ignored there, not
     dropped here. null = the default buttons. */
  window.vaultSelBarPinned = () =>
    (Array.isArray(settings.selBarPinned) ? settings.selBarPinned.filter(k => typeof k === 'string') : null);
  window.vaultSetSelBarPinned = function (ids) {
    settings.selBarPinned = Array.isArray(ids) ? [...new Set(ids.filter(k => typeof k === 'string'))] : null;
    save();
  };

  /* ── Hidden header tabs ─────────────────────────────────
     Set from the ... menu at the end of the tabs, a right-click on a tab and
     the Tabs card here; player-lib/tab-visibility.js draws the header. Hiding
     only hides: nothing in the tab is turned off or forgotten. */
  window.vaultHideableTabs = () => [...HIDEABLE_TABS];
  window.vaultHiddenTabs = () => cleanHiddenTabs(settings.hiddenTabs);
  window.vaultSetHiddenTabs = function (ids) {
    const next = cleanHiddenTabs(ids);
    if (stableJson(next) === stableJson(cleanHiddenTabs(settings.hiddenTabs))) return;
    settings.hiddenTabs = next;
    save();
    try { window.vaultApplyHiddenTabs?.(next); } catch {}
    syncTabsCardUI();
  };
  window.vaultSetTabHidden = (id, hide) => {
    const cur = cleanHiddenTabs(settings.hiddenTabs).filter(t => t !== id);
    window.vaultSetHiddenTabs(hide ? [...cur, id] : cur);
  };

  /* ── Repeat mode ───────────────────────────────────────────
     One answer to "what happens when a file ends", set by the repeat button in
     the player's control bar. 'off' plays the next file and stops at the end of
     the list, 'all' starts over at the first file instead of stopping, 'one'
     replays the file that just ended. Validated here so a hand-edited blob
     cannot hand the player a mode it has no behaviour for. */

  window.vaultRepeatMode = () =>
    REPEAT_MODES.includes(settings.repeatMode) ? settings.repeatMode : 'off';

  window.vaultSetRepeatMode = function (mode) {
    if (!REPEAT_MODES.includes(mode)) return;
    settings.repeatMode = mode;
    save();
  };

  /* ── AI scan workers ─────────────────────────────────────────────────────
     One number, three surfaces (this modal, the import modal, the live scan
     panel) — so everything routes through this pair instead of re-deriving the
     clamp. The server owns the actual queue, but the browser owns the *memory*
     of the value: the server forgets on restart, localStorage doesn't, which is
     why boot re-pushes it below. The POST is best-effort — an older server
     without the route (or none at all) must not lose the stored preference. */

  // 1-4, not 1-8: the number now means workers PER INSTANCE. The server
  // multiplies it by the count of active model instances to get the queue's
  // real concurrency, so 8 across three instances would be 24 files in flight.
  const WORKERS_MIN = 1, WORKERS_MAX = 4;

  // A number input hands back '' for anything it can't parse (letters, blank),
  // so garbage snaps back to the stored value rather than to the minimum.
  function clampWorkers(n) {
    if (n === '' || n == null) return settings.scanWorkers;
    n = Math.round(Number(n));
    if (!Number.isFinite(n)) return settings.scanWorkers;
    return Math.min(WORKERS_MAX, Math.max(WORKERS_MIN, n));
  }

  function pushWorkers(n) {
    fetch('/api/import/queue/concurrency', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ n }),
    }).then(r => (r.ok ? r.json() : null)).then(d => {
      // The answer carries the derived numbers (active slots, real
      // concurrency); the Backend tab's footer line reads straight off them
      // rather than recomputing what the server just decided.
      if (d && typeof d.activeSlots === 'number') {
        backend.instances = { ...(backend.instances || {}), ...d };
        renderInstanceFoot();
      }
    }).catch(() => {});
  }

  window.vaultScanWorkers = () => clampWorkers(settings.scanWorkers);

  window.vaultSetScanWorkers = function (n) {
    const v = clampWorkers(n);
    settings.scanWorkers = v;
    save();
    pushWorkers(v);
    syncScanWorkersUI(v);
    return v;
  };

  // Keep every visible stepper agreeing — whichever surface was used to change
  // it, the others are re-read from the same stored value.
  function syncScanWorkersUI(v) {
    document.querySelectorAll('[data-scan-workers], [data-setting-num="scanWorkers"]').forEach(el => {
      if (el.value !== String(v)) el.value = String(v);
    });
  }

  /* ── Privacy / streaming mode ────────────────────────────────────────────
     Toggles the `privacy-mode` class on <body>; settings.css does the hiding
     (display:none for path rows, blur for text that must keep its layout).
     No hover-to-reveal anywhere — accidental hovers on stream are the threat. */

  /* One category per body class. `privacy-mode` stays the master switch for
     anything generic; these say WHICH kinds of data go, so someone streaming a
     tagging session can keep their thumbnails and still lose their paths. */
  const PRIVACY_CLASS = {
    paths:         'pm-paths',
    notes:         'pm-notes',
    noteChips:     'pm-notechips',
    savedSearches: 'pm-searches',
    importFolders: 'pm-imports',
    thumbnails:    'pm-thumbs',
    fileNames:     'pm-names',
    shares:        'pm-shares',
  };

  // Order is the order they appear in the dropdown and in its summary line.
  const PRIVACY_HIDE_ITEMS = [
    { key: 'paths',         label: 'File paths',                            short: 'Paths' },
    { key: 'notes',         label: 'Notes',                                 short: 'Notes' },
    { key: 'noteChips',     label: 'Note chips (blurred, not clickable)',   short: 'Note chips' },
    { key: 'savedSearches', label: 'Saved searches',                        short: 'Saved searches' },
    { key: 'importFolders', label: 'Import folders',                        short: 'Import folders' },
    { key: 'thumbnails',    label: 'Thumbnails (blurred, no hover reveal)', short: 'Thumbnails' },
    { key: 'fileNames',     label: 'File names',                            short: 'File names' },
    { key: 'shares',        label: 'My shares (Share privately)',           short: 'My shares' },
  ];

  // A category class is on only when privacy mode is on AND that box is ticked,
  // so turning privacy mode off clears all six in one go.
  function applyPrivacyHideClasses(on) {
    const hide = settings.privacyHide || {};
    for (const key of Object.keys(PRIVACY_CLASS)) {
      document.body.classList.toggle(PRIVACY_CLASS[key], !!on && !!hide[key]);
    }
  }

  function applyPrivacyMode(on) {
    document.body.classList.toggle('privacy-mode', !!on);
    applyPrivacyHideClasses(!!on);
    updateGearBadge();
    // The saved searches panel under the search box keeps its own keyboard
    // order, which must drop (or take back) the hidden pills right away.
    if (typeof ssdPrivacyChanged === 'function') {
      try { ssdPrivacyChanged(); } catch {}
    }
    // My shares, the share popup and the share window drop out of the
    // keyboard order too (player-lib/share-ui.js).
    if (typeof sharePrivacyChanged === 'function') {
      try { sharePrivacyChanged(); } catch {}
    }
    // Repaint tiles so the filename `title=` tooltip (unstylable by CSS) is
    // added/removed — cards.js reads the body class when it builds each tile.
    if (typeof renderResults === 'function') {
      try { renderResults(); } catch {}
    }
  }

  function setPrivacyMode(on, { toast = true } = {}) {
    settings.privacyMode = !!on;
    save();
    applyPrivacyMode(settings.privacyMode);
    syncPrivacyToggleUI();
    if (toast && typeof showToast === 'function') {
      showToast(settings.privacyMode ? '🔒 Privacy mode on' : 'Privacy mode off');
    }
  }

  // Apply the body classes the instant this script runs (before first render),
  // so a reload with privacy mode on never flashes the real thing.
  // (The separate "blur thumbnails" switch was folded into the Thumbnails chip
  // of privacy mode; an old stored blurThumbs value is simply ignored.)
  load();
  startSyncTracking();   // from here on every save() also queues the settings file copy
  if (settings.privacyMode) document.body.classList.add('privacy-mode');
  applyPrivacyHideClasses(settings.privacyMode);
  applyLayoutStyle();

  /* ── Header gear button ──────────────────────────────────────────────────
     Appended to the END of .header-buttons (gamify prepends its chip; we
     append). Dim/low-key; a colored dot badge appears when privacy is on. */

  function buildGearButton() {
    const btns = document.querySelector('.header-buttons');
    if (!btns || document.getElementById('settingsGear')) return;
    const gear = document.createElement('button');
    gear.className = 'settings-gear';
    gear.id = 'settingsGear';
    gear.title = 'Settings';
    gear.setAttribute('aria-label', 'Settings');
    // The ⚙ for Classic, a line gear for Modern (player-lib/icons.js).
    const gearIcon = typeof vaultIconSwap === 'function' ? vaultIconSwap('⚙', 'gear') : '⚙';
    gear.innerHTML = `${gearIcon}<span class="settings-gear-badge" aria-hidden="true"></span>`;
    gear.addEventListener('click', openModal);
    btns.appendChild(gear);
    updateGearBadge();
  }

  function updateGearBadge() {
    const gear = document.getElementById('settingsGear');
    if (gear) gear.classList.toggle('privacy-on', !!settings.privacyMode);
  }

  /* ── Modal shell ─────────────────────────────────────────────────────────
     House modal pattern (overlay > modal > header/body). Own classes so it can
     diverge from the detail modal. Overlay-click + Escape close. */

  const SECTIONS = [
    { id: 'settings',  label: '⚙️ Settings' },
    { id: 'library',   label: '🗂 Library' },
    // Always listed: this is where face search is turned on (player-lib/faces.js).
    { id: 'faces',     label: '👤 Face search' },
    // Share privately (player-lib/share-settings-ui.js): settings and My shares.
    { id: 'sharing',   label: '📤 Private sharing' },
    // Read-only list from player-lib/shortcuts.js (the same table the ? window shows).
    { id: 'shortcuts', label: '⌨️ Keyboard shortcuts' },
    // The window shared in Discord (player-lib/stage-settings-ui.js).
    { id: 'stage',     label: '🎬 Stage' },
    { id: 'guides',    label: '📖 Guides' },
    { id: 'models',    label: '🧠 Models' },
    { id: 'seedpacks', label: '📦 Seed packs' },
    // Move to Cove is hidden until it is ready (the routes and lib/cove stay).
    // { id: 'cove',      label: '⛵ Move to Cove' },
    // Near the bottom on purpose: everything in here is about the machine, not
    // the library, and most people never need to open it. About stays last so
    // the nav always ends on the same entry.
    { id: 'backend',   label: '🔌 Backend' },
    { id: 'about',     label: 'ℹ️ About' },
  ];

  // Menu labels: Classic keeps the emoji, Modern shows the words alone
  // (player-lib/icons.js).
  const navLabel = (label) => (typeof vaultEmojiLabel === 'function' ? vaultEmojiLabel(label, { icon: false }) : label);

  // Which pages this look has, and where a page id from either look lands.
  const lookName = () => (window.isModernLayout() ? 'modern' : 'classic');
  const pageIds = () => (lookName() === 'modern' ? SETTINGS_PAGE_IDS_MODERN.slice() : SECTIONS.map(s => s.id));
  const resolvePage = (id) => settingsResolvePage(id, lookName(), pageIds());
  let currentPage = null;

  // The menu buttons for the current look. Classic: one flat list with its
  // emoji. Modern: four small groups, a line icon before each name.
  function navItemsHtml() {
    if (lookName() === 'modern') {
      const ic = (name) => (typeof vaultIcon === 'function' ? vaultIcon(name, 'settings-nav-ic') : '');
      return SETTINGS_PAGES_MODERN.map(g => `
            <div class="settings-nav-group" aria-hidden="true">${esc(g.group)}</div>
            ${g.pages.map(p => `<button class="settings-nav-item" data-section="${p.id}">${ic(p.icon)}<span>${esc(p.title)}</span></button>`).join('')}`).join('');
    }
    return `
            ${SECTIONS.map((s, i) => `
              <button class="settings-nav-item ${i === 0 ? 'active' : ''}" data-section="${s.id}">${navLabel(s.label)}</button>
            `).join('')}`;
  }

  // Swap the menu to the other look in place, leaving the search box alone.
  function renderNav() {
    const nav = document.getElementById('settingsNav');
    if (!nav) return;
    nav.querySelectorAll('.settings-nav-item, .settings-nav-group').forEach(el => el.remove());
    nav.insertAdjacentHTML('beforeend', navItemsHtml());
    if (currentPage) markNav(currentPage);
  }

  function markNav(id) {
    document.querySelectorAll('.settings-nav-item').forEach(b =>
      b.classList.toggle('active', b.dataset.section === id));
  }

  /* Small dialogs kept in a page (settings-kit.js settingsDialogHtml): any
     [data-dlg-open] button opens one, its close button or a click on the dim
     backdrop closes it, and Escape closes it before it closes Settings. */
  function openPageDialog(id, opener) {
    const ov = document.getElementById(id);
    if (!ov || !ov.classList.contains('settings-dlg-ov')) return;
    ov.hidden = false;
    ov._opener = opener || null;
    document.querySelectorAll(`[data-dlg-open="${id}"]`).forEach(b => b.setAttribute('aria-expanded', 'true'));
    // The first field if there is one, else the close button.
    const first = ov.querySelector('.settings-dlg-body input:not([disabled]):not([type="hidden"])') || ov.querySelector('.settings-dlg-x');
    try { first?.focus({ preventScroll: true }); } catch {}
  }

  function closePageDialog(ov) {
    if (!ov || ov.hidden) return;
    ov.hidden = true;
    // A move started in the dialog keeps running: say so on the row now.
    if (ov.id === 'migQuickDlg' || ov.id === 'migDeepDlg') {
      migFetchJob().then(s => migRowNote(s && s.running ? s.mode : null));
    }
    document.querySelectorAll(`[data-dlg-open="${ov.id}"]`).forEach(b => b.setAttribute('aria-expanded', 'false'));
    const back = ov._opener;
    ov._opener = null;
    if (back && back.isConnected) { try { back.focus({ preventScroll: true }); } catch {} }
  }

  const openDialogEl = () => [...document.querySelectorAll('#settingsBody .settings-dlg-ov:not([hidden])')].pop() || null;

  /* Exit Vault: one quiet button pinned under the Settings menu, in both
     looks and on every page (a Vault double-clicked on Linux has no terminal
     window to stop it from). The press asks first and does the rest in
     player-lib/exit-vault.js (window.vaultExitVault). */
  const EXIT_HINT = 'Stops Vault on this computer. Start it again from its folder.';

  function wireExitButton(overlay) {
    const btn = overlay.querySelector('#settingsExitBtn');
    if (!btn) return;
    const press = async () => {
      if (btn.disabled || typeof window.vaultExitVault !== 'function') return;
      btn.disabled = true;
      try { await window.vaultExitVault(); } finally { if (btn.isConnected) btn.disabled = false; }
    };
    btn.addEventListener('click', press);
    // The page's shortcut handler takes Space (play / pause), so the
    // button's own Space and Enter are handled here, as for the theme buttons.
    btn.addEventListener('keydown', (e) => {
      if (!(e.key === ' ' || e.key === 'Spacebar' || e.key === 'Enter')) return;
      e.preventDefault();
      e.stopPropagation();
      press();
    });
  }

  function buildModalShell() {
    if (document.getElementById('settingsOverlay')) return;
    const overlay = document.createElement('div');
    overlay.className = 'settings-overlay';
    overlay.id = 'settingsOverlay';
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeModal(); });
    overlay.innerHTML = `
      <div class="settings-modal" role="dialog" aria-label="Settings" onclick="event.stopPropagation()">
        <div class="settings-header">
          <h2>Settings</h2>
          <a class="settings-support" href="https://ko-fi.com/aericocode" target="_blank" rel="noopener"
             title="Free forever. Donations keep updates coming. Suggested $10, anything helps.">${navLabel('🌿 Support Vault')}</a>
          <button class="settings-close" id="settingsCloseBtn" title="Close" aria-label="Close">&times;</button>
        </div>
        <div class="settings-layout">
          <div class="settings-side">
            <nav class="settings-nav" id="settingsNav" aria-label="Settings pages">${navItemsHtml()}
            </nav>
            <div class="settings-side-foot">
              <button type="button" class="settings-exit-btn" id="settingsExitBtn" data-exit-vault
                      title="${EXIT_HINT}">Exit Vault</button>
            </div>
          </div>
          <div class="settings-body" id="settingsBody"></div>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    overlay.querySelector('#settingsCloseBtn').addEventListener('click', closeModal);
    wireExitButton(overlay);
    // One listener for the menu, so it keeps working when the menu is
    // rebuilt for the other look.
    overlay.querySelector('#settingsNav').addEventListener('click', (e) => {
      const btn = e.target.closest('.settings-nav-item');
      if (btn) selectSection(btn.dataset.section);
    });
    overlay.querySelector('.settings-modal').addEventListener('click', (e) => {
      // "Change it in General" on the AI pages' "AI scan is off" line.
      if (e.target.closest('[data-goto-ai-scan]')) {
        selectSection(resolvePage('general') || resolvePage('settings'));
        const row = document.querySelector('#settingsBody [data-sfind="aiScan"]');
        if (row) row.scrollIntoView({ block: 'center' });
        return;
      }
      const opener = e.target.closest('[data-dlg-open]');
      if (opener) { openPageDialog(opener.dataset.dlgOpen, opener); return; }
      const ov = e.target.closest('.settings-dlg-ov');
      if (ov && (e.target === ov || e.target.closest('[data-dlg-close]'))) closePageDialog(ov);
    });
    // The search box at the top of the nav (player-lib/settings-search.js).
    window.vaultSettingsSearchMount?.();
  }

  // Switching looks (General > Library look) redraws the menu and the page
  // that is open, so both match the new look straight away.
  window.addEventListener('vault:layout-style', () => {
    if (!document.getElementById('settingsNav')) return;
    renderNav();
    if (!isOpen()) return;
    const fromLook = document.activeElement?.dataset?.settingSeg === 'layoutStyle'
      || !document.activeElement || document.activeElement === document.body;
    selectSection(resolvePage(currentPage) || pageIds()[0]);
    // The control you just used was redrawn: give it focus again.
    if (fromLook) {
      const btn = document.querySelector('#settingsBody [data-setting-seg="layoutStyle"][aria-pressed="true"]');
      try { btn?.focus({ preventScroll: true }); } catch {}
    }
  });

  function selectSection(id) {
    currentPage = id;
    markNav(id);
    const body = document.getElementById('settingsBody');
    if (!body) return;
    body.scrollTop = 0;
    body.innerHTML = RENDERERS[id] ? RENDERERS[id]() : '';
    if (id === 'settings' || id === 'general' || id === 'privacy') {
      wireSettingsSection();
      // The rows render from the cached server state so the modal opens
      // instantly; refresh them once the server answers, in case it restarted
      // or the vault was locked when we last asked.
      loadServerSettings().then(ok => { if (ok) syncServerRows(); });
    }
    if (id === 'models') wireModelsSection();
    if (id === 'library') wireLibrarySection();
    // The Face search section wires and polls itself (player-lib/faces.js).
    if (id === 'faces' && typeof facesWireSettings === 'function') facesWireSettings();
    if (id === 'shortcuts' && typeof shortcutsWireSettings === 'function') shortcutsWireSettings();
    if (id === 'stage' && typeof stageSettingsWire === 'function') stageSettingsWire(body);
    if (id === 'sharing' && typeof shareSettingsWire === 'function') shareSettingsWire(body);
    if (id === 'seedpacks') wireSeedpacksSection();
    if (id === 'about') loadAbout();
    // The Move to Cove tab polls too, and only while it is on screen.
    if (id === 'cove') wireCoveSection(); else leaveCoveSection();
    // The Backend tab polls; leaving it (or closing the modal) has to stop
    // that, or a modal opened once keeps asking the server forever.
    if (id === 'backend' || id === 'servers') wireBackendSection(); else stopBackendPoll();
  }

  function openModal(section) {
    buildModalShell();
    const overlay = document.getElementById('settingsOverlay');
    overlay.classList.add('active');
    document.body.style.overflow = 'hidden';
    window.vaultSettingsSearchReset?.();
    selectSection(resolvePage(section) || pageIds()[0]);
  }

  // Settings search (player-lib/settings-search.js) goes to a page, asks
  // whether Settings is open, and renders pages to check its index against.
  // Any page id from either look works: 'backend' finds AI servers in Modern.
  window.vaultSettingsSelect = (id) => { const p = resolvePage(id); if (p) selectSection(p); };
  window.vaultSettingsIsOpen = () => isOpen();
  window.vaultCloseSettings = () => closeModal();
  window.vaultSettingsPageIds = () => pageIds();
  window.vaultSettingsResolvePage = (id) => resolvePage(id);
  // A hidden page (Move to Cove) still renders by its own id.
  window.vaultSettingsPageHtml = (id) => { const p = resolvePage(id) || id; return RENDERERS[p] ? RENDERERS[p]() : ''; };

  // Deep link for anything outside this module that needs a specific section —
  // today the "files missing from disk" banner, which is only useful if it
  // lands the user on the panel that fixes it.
  window.vaultOpenSettings = openModal;

  function closeModal() {
    const overlay = document.getElementById('settingsOverlay');
    if (!overlay || !overlay.classList.contains('active')) return false;
    overlay.classList.remove('active');
    stopBackendPoll();
    // A saved share password shown on the page goes with the window.
    if (typeof shareSettingsClosed === 'function') shareSettingsClosed();
    leaveCoveSection();
    // Only release the scroll lock if no other overlay still needs it.
    if (!document.querySelector('.modal-overlay.active, .media-player-overlay.active')) {
      document.body.style.overflow = '';
    }
    return true;
  }

  function isOpen() {
    const overlay = document.getElementById('settingsOverlay');
    return !!(overlay && overlay.classList.contains('active'));
  }

  /* ── Section: Settings (working toggles) ─────────────────────────────────── */

  // `value` overrides the localStorage lookup — that's how the server-owned
  // rows render from the cached server state instead. invert: the switch
  // shows the opposite of the stored value, for a setting Modern words the
  // other way round ("Show the Obsession Score" over gamifyHidden).
  function toggleRow({ key, title, desc, planned = false, disabled = false, value, invert = false }) {
    let on = planned ? false : (value !== undefined ? !!value : !!settings[key]);
    if (invert && !planned) on = !on;
    const off = disabled || planned;
    return settingsRowHtml({
      tag: 'label', cls: off ? 'is-disabled' : '', sfind: esc(key),
      title: `${title}${planned ? ` <span class="settings-tag">planned</span>` : ''}`, desc,
      control: `<input type="checkbox" data-setting="${key}"${invert ? ' data-invert="1"' : ''} ${on ? 'checked' : ''} ${off ? 'disabled' : ''}>
        <span class="settings-switch" aria-hidden="true"></span>`,
    });
  }

  // Same skeleton as toggleRow, with a number input where the switch sits, so
  // the title/desc column keeps its alignment down the whole list.
  function numberRow({ key, title, desc, min, max, value, unit = '' }) {
    const v = value !== undefined ? value : settings[key];
    return settingsRowHtml({
      tag: 'label', sfind: key, title, desc,
      control: `<span class="settings-num-wrap">
          <input class="settings-num" type="number" min="${min}" max="${max}" step="1"
                 data-setting-num="${key}" value="${v}">
          ${unit ? `<span class="settings-num-unit">${unit}</span>` : ''}
        </span>`,
    });
  }

  const PLANNED = [
    { key: 'p_confirmTrash',title: 'Confirm before trash', desc: 'Ask before moving a file to the trash.' },
    { key: 'p_defaultSort', title: 'Default sort / filter on open', desc: 'Start every session with a saved sort and filter preset.' },
  ];

  /* A segmented control for the settings that are a short list of choices
     rather than on/off. It reuses the toggle row's title/desc column so the
     whole list keeps one left edge, and the buttons carry aria-pressed like
     the privacy chips already do. */

  function segRow({ key, title, desc, options, cls = '' }) {
    const current = settings[key];
    return settingsRowHtml({
      cls: `settings-seg-row${cls ? ` ${cls}` : ''}`, sfind: key, title, titleId: `segLabel_${key}`, desc,
      control: `<span class="settings-seg" role="group" aria-labelledby="segLabel_${key}">
          ${options.map(o => `
            <button type="button" class="settings-seg-btn" data-setting-seg="${key}"
                    data-seg-value="${esc(o.value)}"
                    aria-pressed="${current === o.value ? 'true' : 'false'}">${esc(o.label)}</button>`).join('')}
        </span>`,
    });
  }

  /* AI scan: Off / On / Auto (server side, lib/ai-scan-mode.js). One row on
     both General pages; the line under the title says what the current
     choice does. Saved at once, applied live. */
  const AI_SCAN_OPTIONS = [
    { value: 'off', label: 'Off', desc: 'Vault never scans files with AI and never asks.' },
    { value: 'on', label: 'On', desc: 'Scan new files with AI.' },
    { value: 'auto', label: 'Auto', desc: 'Like On, but waits while something is playing.' },
  ];
  function aiScanMode() {
    const m = server.aiScan || (window.vaultAiScan && window.vaultAiScan.mode()) || 'on';
    return AI_SCAN_OPTIONS.some(o => o.value === m) ? m : 'on';
  }
  function aiScanDesc(m) {
    const o = AI_SCAN_OPTIONS.find(x => x.value === m) || AI_SCAN_OPTIONS[1];
    return o.desc;
  }
  function aiScanRow() {
    const current = aiScanMode();
    return settingsRowHtml({
      cls: 'settings-seg-row', sfind: 'aiScan', title: 'AI scan', titleId: 'segLabel_aiScan',
      desc: `Tags and describes your files with a local AI model (LM Studio). <span id="settingsAiScanDesc">${esc(aiScanDesc(current))}</span>`,
      control: `<span class="settings-seg" role="group" aria-labelledby="segLabel_aiScan">
          ${AI_SCAN_OPTIONS.map(o => `
            <button type="button" class="settings-seg-btn" data-ai-scan-seg="${o.value}"
                    title="${esc(o.desc)}"
                    aria-pressed="${current === o.value ? 'true' : 'false'}">${esc(o.label)}</button>`).join('')}
        </span>`,
    });
  }

  /* "AI scan is off" at the top of the AI pages, with the way back to it. */
  function aiScanOffNote() {
    return `<div class="ai-scan-off-note" role="note">AI scan is off.
        <button type="button" data-goto-ai-scan>Change it in General</button></div>`;
  }

  /* The "Hide while on" chips that sit under the privacy toggle. Inline chips
     rather than a collapsed list: what is covered and what is not is the thing
     you check most often, and a chip row answers it without a click. The row
     dims while privacy mode is off, because the chips do nothing until it is
     on. */

  // sfind: false when the chips sit inside a row that carries the anchor (Modern).
  function privacyHideRow({ sfind = true } = {}) {
    const off = settings.privacyMode ? '' : ' is-off';
    return `
      <div class="settings-chips${off}" id="privacyHideChips" role="group" aria-label="Hide while on"${sfind ? ' data-sfind="privacyHide"' : ''}>
        ${PRIVACY_HIDE_ITEMS.map(i => `
          <button type="button" class="settings-chip" aria-pressed="${settings.privacyHide?.[i.key] ? 'true' : 'false'}"
                  data-privacy-hide="${i.key}">${esc(i.short)}</button>`).join('')}
      </div>`;
  }

  // The chip row is dead weight while privacy mode is off, so it dims and stops
  // taking clicks. Called from the privacy toggle and the keyboard shortcut.
  function syncPrivacyChipsUI() {
    const row = document.getElementById('privacyHideChips');
    if (!row) return;
    row.classList.toggle('is-off', !settings.privacyMode);
    row.querySelectorAll('button[data-privacy-hide]').forEach(b => {
      b.setAttribute('aria-pressed', settings.privacyHide?.[b.dataset.privacyHide] ? 'true' : 'false');
    });
  }

  /* ── Instance name + port ────────────────────────────────────────────────
     Two fields on one row because they answer one question: which Vault is
     this? Someone running a second copy for a second library sets both at
     once. Both are server-owned (vault-settings.json): the name has to reach
     the lock screen before unlock, and the port has to be readable by
     start.bat and the exe before any browser exists.

     Fallbacks matter here. An older server, or a locked vault answering 423,
     leaves `server` without these keys — the row then shows the address bar's
     own port and an empty name rather than NaN and "undefined". */

  const instName = () => String(server.instanceName || '');
  const livePort = () => Number(server.port) || Number(location.port) || 8765;
  const storedPort = () => Number(server.savedPort) || livePort();
  const portIsEnv = () => server.portSource === 'env';

  function instanceRow() {
    return `
      <div class="settings-inst-row" id="settingsInstRow">
        <div class="settings-inst-line">
          <div class="settings-inst-field" data-sfind="instanceName">
            <label for="settingsInstName">Instance name</label>
            <input class="settings-text" type="text" id="settingsInstName" maxlength="40"
                   spellcheck="false" autocomplete="off" placeholder="Vault" value="${esc(instName())}">
          </div>
          <div class="settings-inst-field" data-sfind="port">
            <label for="settingsPort">Port
              <span class="settings-tag warn" id="settingsPortTag" hidden>restart to apply</span>
              <span class="settings-tag env" id="settingsPortEnvTag" hidden>set by MEDIA_TAGGER_PORT</span>
            </label>
            <input class="settings-num" type="number" min="1024" max="65535" step="1"
                   id="settingsPort" value="${storedPort()}">
          </div>
        </div>
        <span class="settings-hint settings-inst-hint">Name is the page title and the top-left word,
          applied now. Port takes effect at next launch (running on
          <b id="settingsPortNow">${livePort()}</b>). Give a second Vault a different port and name so
          the two are easy to tell apart, even while locked.</span>
        <div class="settings-restart-note" id="settingsRestartNote" hidden>Saved. Next launch opens
          <code id="settingsRestartUrl">http://127.0.0.1:${storedPort()}</code>. The launcher and the exe
          both read this value, so your shortcut keeps working.</div>
      </div>`;
  }

  /* One source of truth for "may this port be edited, and what do we warn
     about". An env-pinned port can never be changed from the UI, so it must
     never show the restart tag or the restart note no matter which path
     repainted the row. Everything that touches those three elements goes
     through here; `hidden` alone is not enough, because .settings-tag sets a
     display, so css/settings.css carries a matching [hidden] rule. */
  function portState() {
    const env = portIsEnv();
    return { env, restart: !env && !!server.restartNeeded };
  }

  function paintPortTags() {
    const { env, restart } = portState();
    const envTag = document.getElementById('settingsPortEnvTag');
    const warnTag = document.getElementById('settingsPortTag');
    const note = document.getElementById('settingsRestartNote');
    if (envTag) envTag.hidden = !env;
    if (warnTag) warnTag.hidden = !restart;
    if (note) note.hidden = !restart;
  }

  /** Repaint everything the port row derives from `server`. Called after every
   *  save and whenever the cached server state refreshes. */
  function syncPortRow() {
    const input = document.getElementById('settingsPort');
    if (!input) return;
    input.disabled = portState().env;
    paintPortTags();
    const now = document.getElementById('settingsPortNow');
    if (now) now.textContent = String(livePort());
    const url = document.getElementById('settingsRestartUrl');
    if (url) url.textContent = `http://127.0.0.1:${storedPort()}`;
    if (document.activeElement !== input) input.value = String(storedPort());
  }

  function wireInstanceRow() {
    const name = document.getElementById('settingsInstName');
    const port = document.getElementById('settingsPort');
    if (!name || !port) return;
    syncPortRow();

    // Typing settles into a save 300 ms after the last keystroke, so a rename
    // lands on the tab title as you finish the word rather than per character.
    // Blur and Enter flush immediately, because those are people who are done.
    let nameTimer = null;
    let lastSaved = instName();
    const saveName = async () => {
      clearTimeout(nameTimer);
      const value = name.value.trim().slice(0, 40);
      if (value === lastSaved) return;
      lastSaved = value;
      try {
        const r = await pushServerSetting({ instanceName: value });
        const applied = typeof r.instanceName === 'string' ? r.instanceName : value;
        lastSaved = applied;
        if (document.activeElement !== name) name.value = applied;
        window.vaultApplyInstanceName?.(applied);
        showToast?.('Name applied');
      } catch (err) {
        lastSaved = instName();
        name.value = lastSaved;
        showErrorToast(err, 'saving the name');
      }
    };
    name.addEventListener('input', () => {
      clearTimeout(nameTimer);
      nameTimer = setTimeout(saveName, 300);
    });
    name.addEventListener('blur', saveName);
    name.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); saveName(); }
    });

    port.addEventListener('change', async () => {
      if (port.disabled) return;
      const n = clampInt(port.value, 1024, 65535, storedPort());
      port.value = n;
      if (n === storedPort()) { syncPortRow(); return; }
      try {
        const r = await pushServerSetting({ serverPort: n });
        syncPortRow();
        showToast?.(r.restartNeeded
          ? `Port saved. Restart Vault to move to ${r.savedPort}`
          : 'Port saved');
      } catch (err) {
        // 409 means MEDIA_TAGGER_PORT owns it; the message says so and the
        // re-sync disables the field once the server state catches up.
        port.value = storedPort();
        showErrorToast(err, 'saving the port');
        loadServerSettings().then(ok => { if (ok) syncPortRow(); });
      }
    });
  }

  function RENDERERS_settings() {
    return `
      <h3 class="settings-h">Preferences</h3>
      ${toggleRow({
        key: 'privacyMode',
        title: 'Privacy mode',
        desc: 'Hide personal data on screen. Pick what to hide below. Ctrl+Shift+H.',
      })}
      ${privacyHideRow()}
      ${toggleRow({
        key: 'resumePlayback',
        title: 'Resume playback positions',
        desc: 'Seek back to where you left off when reopening a video or audio file. Positions are always saved; this only controls the auto-seek.',
      })}
      ${toggleRow({
        key: 'restoreSession',
        title: 'Restore last session on open',
        desc: 'When the app launches, reopen the last media you played, paused.',
      })}
      ${segRow({
        key: 'libraryLayout',
        title: 'Library layout',
        desc: 'Pages fill the screen with whole rows. Continuous scrolls freely.',
        options: [{ value: 'pages', label: 'Pages' }, { value: 'continuous', label: 'Continuous' }],
      })}
      ${segRow({
        key: 'layoutStyle',
        title: 'Library look',
        desc: 'Modern is the new look. Classic is the old look: it gets no new features and will be removed in a future version.',
        options: [{ value: 'modern', label: 'Modern' }, { value: 'classic', label: 'Classic (old look)' }],
      })}
      ${segRow({
        key: 'cardSize',
        title: 'Card size',
        desc: 'How big each tile is. Columns and rows follow from the window.',
        options: [{ value: 'S', label: 'Small' }, { value: 'M', label: 'Medium' }, { value: 'L', label: 'Large' }],
        // Modern sets the size with the slider in the library toolbar instead.
        cls: 'classic-only',
      })}
      ${toggleRow({
        key: 'gamifyHidden',
        title: 'Hide 🏆 Obsession Score',
        desc: 'Removes the score chip and its point/level toasts from the library. Scoring carries on in the background, so unhiding shows your real history rather than a gap. Nothing is deleted. Entirely offline either way.',
      })}
      ${instanceRow()}
      ${aiScanRow()}

      <h3 class="settings-h" data-sfind="hiddenTabs">Tabs</h3>
      <p class="settings-note">${TABS_NOTE} The score chip on the right has its own switch: Hide Obsession Score, above.</p>
      ${tabsCardRowsHtml()}

      <h3 class="settings-h" data-sfind="modelDownloads">AI model downloads</h3>
      <p class="settings-note">${modelDl.envAllows
        ? (modelDl.explicit
          ? 'Pre-approved by <code>SUB_ALLOW_DOWNLOADS=1</code> in your environment. Unset it to be asked per model instead.'
          : 'Subtitles, translation and speaker detection each need a model fetched once from Hugging Face. Vault asks before <b>each one</b>. Approving the transcription model doesn\'t approve a translation pack. Nothing about your media is ever uploaded.')
        : 'Turned off by <code>SUB_ALLOW_DOWNLOADS=0</code> or <code>VAULT_OFFLINE=1</code>. The environment overrides anything set here.'}</p>
      ${modelConsentRows()}

      <h3 class="settings-h" data-sfind="vaultSecurity">Vault security</h3>
      <div id="settingsPassRow">${passRowHtml()}</div>
      ${numberRow({
        key: 'autolockMinutes',
        value: server.autolockMinutes,
        title: 'Auto-lock after',
        desc: 'Lock the vault after this many minutes with no activity. <b>0 = never</b>. A running AI scan keeps it awake rather than locking mid-file.',
        min: 0, max: 1440, unit: 'min',
      })}
      <!-- "Hold to unlock" row removed deliberately (unlock is a single click now); the unlockHoldSeconds logic and its handler below stay, so a stored value still applies. -->

      <h3 class="settings-h settings-h-planned">Planned</h3>
      <p class="settings-note">A visible roadmap. These are not wired up yet.</p>
      ${PLANNED.map(p => toggleRow({ ...p, planned: true })).join('')}
    `;
  }

  /* The vault password row above Auto-lock, in both looks: whether one is
     set, and a button that opens vault-ui.js's dialog for it
     (window.vaultOpenSetPassword / window.vaultOpenChangePassword). */
  function passRowHtml() {
    const enc = !!server.encrypted;
    return settingsRowHtml({
      sfind: 'vaultPassword',
      title: 'Vault password',
      desc: enc
        ? 'Set. The library is encrypted, and this password unlocks it.'
        : 'No vault password yet. Setting one encrypts the library; auto-lock needs it.',
      control: `<button type="button" class="settings-btn settings-pass-btn" data-vault-pass="${enc ? 'change' : 'set'}">${enc ? 'Change password' : 'Set a password'}</button>`,
    });
  }

  function wirePassRow() {
    const btn = document.querySelector('#settingsPassRow [data-vault-pass]');
    if (!btn) return;
    btn.addEventListener('click', () => {
      const open = btn.dataset.vaultPass === 'change' ? window.vaultOpenChangePassword : window.vaultOpenSetPassword;
      if (typeof open !== 'function') return;
      open();
      // vault-ui.js says nothing when its dialog closes, so watch for it to go,
      // then ask the server whether the library is encrypted now.
      const dlg = document.getElementById('vaultPassModal');
      if (!dlg) return;
      const mo = new MutationObserver(() => {
        if (dlg.isConnected) return;
        mo.disconnect();
        loadServerSettings().then(ok => { if (ok) syncServerRows(); });
      });
      mo.observe(document.body, { childList: true });
    });
  }

  /* ── Modern: General ─────────────────────────────────────────────────────
     How Vault looks and plays, and the name of this copy. Privacy mode,
     auto-lock and model downloads have their own page (Privacy and
     security); Card size is the Size slider above the grid in Modern. */

  const LOOK_OPTIONS = [{ value: 'modern', label: 'Modern' }, { value: 'classic', label: 'Classic (old look)' }];
  const LAYOUT_OPTIONS = [{ value: 'pages', label: 'Pages' }, { value: 'continuous', label: 'Continuous' }];

  const THEME_MODES = [{ value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }, { value: 'system', label: 'Match system' }];

  /* The Theme block (the approved mock): Brightness, the six palettes and
     Custom, and Custom's two pickers and tint switch. Every control applies
     at once; syncThemeUI keeps the pressed states and the note in step. */
  function themeBlockHtml() {
    const C = themeColors();
    const t = normalizeThemeSetting(settings.theme);
    const pals = C ? C.PALETTES : [];
    const dots = (p) => `<span class="settings-theme-dots" aria-hidden="true"><i style="background:${p.bg}"></i><i style="background:${p.accent}"></i><i style="background:${p.second}"></i></span>`;
    return `
      <div class="settings-theme" data-sfind="theme" role="group" aria-labelledby="themeTitle">
        <span class="settings-toggle-text">
          <span class="settings-toggle-title" id="themeTitle">Theme</span>
          <span class="settings-toggle-desc">Changes show straight away. The picture and the controls on it stay dark.</span>
        </span>
        <div class="settings-theme-fld">
          <span class="settings-theme-lbl" id="themeModeLabel">Brightness</span>
          <span class="settings-seg settings-theme-modes" role="group" aria-labelledby="themeModeLabel">
            ${THEME_MODES.map(o => `
            <button type="button" class="settings-seg-btn" data-theme-mode="${o.value}"
                    aria-pressed="${t.mode === o.value ? 'true' : 'false'}">${o.label}</button>`).join('')}
          </span>
        </div>
        <div class="settings-theme-fld">
          <span class="settings-theme-lbl" id="themePalLabel">Colors</span>
          <div class="settings-theme-pals" role="group" aria-labelledby="themePalLabel">
            ${pals.map(p => `
            <button type="button" class="settings-theme-pal" data-theme-palette="${p.id}"
                    aria-pressed="${t.palette === p.id ? 'true' : 'false'}">${dots(p)}<span>${esc(p.name)}</span></button>`).join('')}
            <button type="button" class="settings-theme-pal is-custom" data-theme-palette="custom"
                    aria-pressed="${t.palette === 'custom' ? 'true' : 'false'}"><span class="settings-theme-dots is-rainbow" aria-hidden="true"><i></i></span><span>Custom: pick your own colors</span></button>
          </div>
        </div>
        <div class="settings-theme-custom" data-theme-custom${t.palette === 'custom' ? '' : ' hidden'}>
          <label class="settings-theme-crow"><input type="color" data-theme-color="accent" value="${esc(t.custom.accent)}">
            <span><b>Highlight</b><span>Buttons, selection, active tab</span></span></label>
          <label class="settings-theme-crow"><input type="color" data-theme-color="second" value="${esc(t.custom.second)}">
            <span><b>Second color</b><span>Progress lines and small details</span></span></label>
          <label class="settings-theme-trow"><span>Tint the background to match</span>
            <input type="checkbox" class="settings-theme-tgl" data-theme-tint${t.custom.tint ? ' checked' : ''}></label>
          <div class="settings-theme-nudge" data-theme-nudge role="status" hidden></div>
        </div>
      </div>`;
  }

  /** Pressed states, the Custom panel and the readability note, from the stored theme. */
  function syncThemeUI() {
    const box = document.querySelector('#settingsBody .settings-theme');
    if (!box) return;
    const t = normalizeThemeSetting(settings.theme);
    box.querySelectorAll('[data-theme-mode]').forEach(b => b.setAttribute('aria-pressed', b.dataset.themeMode === t.mode ? 'true' : 'false'));
    box.querySelectorAll('[data-theme-palette]').forEach(b => b.setAttribute('aria-pressed', b.dataset.themePalette === t.palette ? 'true' : 'false'));
    const custom = box.querySelector('[data-theme-custom]');
    if (custom) custom.hidden = t.palette !== 'custom';
    const note = box.querySelector('[data-theme-nudge]');
    const C = themeColors();
    if (note && C) {
      const mode = window.vaultThemeNow?.().mode || C.resolveMode(t.mode, false);
      const text = C.nudgeNote(t, mode);
      note.textContent = text;
      note.hidden = !text;
    }
  }
  // Match system flipping while Settings is open can change the note.
  window.addEventListener('vault:theme', () => syncThemeUI());

  function wireThemeBlock(body) {
    const box = body.querySelector('.settings-theme');
    if (!box) return;
    const activate = (btn) => {
      if (btn.dataset.themeMode) setTheme({ mode: btn.dataset.themeMode });
      else if (btn.dataset.themePalette) setTheme({ palette: btn.dataset.themePalette });
    };
    box.querySelectorAll('button[data-theme-mode], button[data-theme-palette]').forEach(btn => {
      btn.addEventListener('click', () => activate(btn));
      // The page's shortcut handler takes Space (play / pause), so the
      // button's own Space and Enter are handled here, as for the privacy chips.
      btn.addEventListener('keydown', e => {
        if (!(e.key === ' ' || e.key === 'Spacebar' || e.key === 'Enter')) return;
        e.preventDefault();
        e.stopPropagation();
        activate(btn);
      });
    });
    box.querySelectorAll('input[data-theme-color]').forEach(inp => {
      inp.addEventListener('input', () => setTheme({ custom: { [inp.dataset.themeColor]: inp.value } }));
    });
    const tint = box.querySelector('input[data-theme-tint]');
    tint?.addEventListener('change', () => setTheme({ custom: { tint: tint.checked } }));
    syncThemeUI();
  }

  /* ── Tabs card (both looks) ──────────────────────────────────────────────
     One switch per header tab, in step with the ... menu at the end of the
     tabs (player-lib/tab-visibility.js). Library has no switch. */
  const TAB_ROWS = [
    { id: 'library', label: 'Library', emoji: '📚', vi: 'library', desc: 'Vault opens here.' },
    { id: 'collections', label: 'Collections', emoji: '📁', vi: 'folder', desc: 'Playlists and collections.' },
    { id: 'faces', label: 'Faces', emoji: '👤', vi: 'person', desc: 'People found by face search.' },
    { id: 'editor', label: 'Editor', emoji: '🎨', vi: 'editor', desc: 'Mixes and seed packs.' },
    { id: 'games', label: 'Games', emoji: '🎮', vi: 'games', desc: 'Games played with your files.' },
    { id: 'wall', label: 'Wall', emoji: '🧱', vi: 'wall', desc: 'Many videos playing at once.' },
  ];

  function tabsCardRowsHtml() {
    const hidden = cleanHiddenTabs(settings.hiddenTabs);
    return TAB_ROWS.map(t => {
      const ic = typeof vaultIconSwap === 'function' ? vaultIconSwap(`${t.emoji} `, t.vi) : `${t.emoji} `;
      const title = `<span class="settings-tabs-title"><span class="settings-tabs-ic" aria-hidden="true">${ic}</span>${esc(t.label)}</span>`;
      if (t.id === 'library') {
        return settingsRowHtml({ title, desc: t.desc, control: '<span class="settings-tabs-always">Always shown</span>' });
      }
      return settingsRowHtml({
        tag: 'label', title, desc: t.desc,
        control: `<input type="checkbox" data-tab-show="${t.id}" aria-label="Show the ${esc(t.label)} tab"${hidden.includes(t.id) ? '' : ' checked'}>
        <span class="settings-switch" aria-hidden="true"></span>`,
      });
    }).join('');
  }

  const TABS_NOTE = 'The tabs at the top of Vault. A hidden tab keeps everything in it.';

  /** The switches, from the stored choice (the ... menu changed it, or another tab did). */
  function syncTabsCardUI() {
    const hidden = cleanHiddenTabs(settings.hiddenTabs);
    document.querySelectorAll('#settingsBody input[data-tab-show]').forEach(inp => {
      inp.checked = !hidden.includes(inp.dataset.tabShow);
    });
  }

  function wireTabsCard(body) {
    body.querySelectorAll('input[data-tab-show]').forEach(inp => {
      inp.addEventListener('change', () => window.vaultSetTabHidden(inp.dataset.tabShow, !inp.checked));
    });
  }

  function RENDERERS_general() {
    return settingsCardHtml({ title: 'Look', body:
      themeBlockHtml()
      + segRow({ key: 'layoutStyle', title: 'Library look',
        desc: 'Classic is the old look. It gets no new features and will be removed in a future version.', options: LOOK_OPTIONS })
      + segRow({ key: 'libraryLayout', title: 'Browsing',
        desc: 'Pages of whole rows, or one long scroll.', options: LAYOUT_OPTIONS })
      + toggleRow({ key: 'gamifyHidden', invert: true, title: 'Show the Obsession Score',
        desc: 'The score chip and its toasts. Scoring carries on either way.' }),
    })
    + settingsCardHtml({ title: 'Tabs', sfind: 'hiddenTabs', body:
      `<p class="settings-note">${TABS_NOTE}</p>`
      + tabsCardRowsHtml()
      + '<p class="settings-note">The score chip on the right has its own switch: Show the Obsession Score, in Look.</p>',
    })
    + settingsCardHtml({ title: 'Playback', body:
      toggleRow({ key: 'resumePlayback', title: 'Continue where I left off',
        desc: 'Positions are always saved; this only jumps back to them.' })
      + toggleRow({ key: 'restoreSession', title: 'Reopen my last session',
        desc: 'When Vault starts, open the last file you played, paused.' }),
    })
    + settingsCardHtml({ title: 'AI', body: aiScanRow() })
    + settingsCardHtml({ title: 'This copy of Vault', id: 'settingsInstRow', body: instanceRowsModern() });
  }

  /* Name and port as two rows. Same ids as Classic's two-field row, so
     wireInstanceRow, syncPortRow and syncServerRows serve both looks. */
  function instanceRowsModern() {
    return settingsRowHtml({
      sfind: 'instanceName', title: '<label for="settingsInstName">Name</label>',
      desc: 'The page title and the word at the top left. Handy when you run more than one.',
      control: `<input class="settings-text" type="text" id="settingsInstName" maxlength="40"
                 spellcheck="false" autocomplete="off" placeholder="Vault" value="${esc(instName())}">`,
    })
    + settingsRowHtml({
      sfind: 'port',
      title: `<label for="settingsPort">Port</label>
              <span class="settings-tag warn" id="settingsPortTag" hidden>restart to apply</span>
              <span class="settings-tag env" id="settingsPortEnvTag" hidden
                    title="Set by the MEDIA_TAGGER_PORT environment variable">set when Vault was started</span>`,
      desc: `Takes effect at the next launch. Running on <b id="settingsPortNow">${livePort()}</b> now.`,
      control: `<input class="settings-num" type="number" min="1024" max="65535" step="1"
                 id="settingsPort" value="${storedPort()}">`,
    })
    + `<div class="settings-restart-note" id="settingsRestartNote" hidden>Saved. Next launch opens
          <code id="settingsRestartUrl">http://127.0.0.1:${storedPort()}</code>. The launcher and the exe
          both read this value, so your shortcut keeps working.</div>`;
  }

  /* ── Modern: Privacy and security ────────────────────────────────────────
     What shows on screen, how the library locks, and what Vault may fetch.
     Environment variables only appear inside the Advanced fold. */

  function RENDERERS_privacy() {
    const dlNote = !modelDl.envAllows
      ? 'Downloads are turned off by your environment. See Advanced.'
      : modelDl.explicit
        ? 'Every model is approved by your environment. See Advanced.'
        : 'Subtitles, translation, speaker detection and face search each fetch a model once. Vault asks before each one. Nothing about your media is uploaded.';
    return settingsCardHtml({ title: 'Privacy mode', body:
      toggleRow({ key: 'privacyMode', title: 'Privacy mode',
        desc: 'Hides personal data on screen, for screen sharing. Ctrl+Shift+H.' })
      + settingsRowHtml({ cls: 'settings-chips-row', sfind: 'privacyHide', title: 'Hide while on',
        desc: 'What privacy mode covers.', control: privacyHideRow({ sfind: false }) }),
    })
    + settingsCardHtml({ title: 'Locking', sfind: 'vaultSecurity', body:
      `<div id="settingsPassRow">${passRowHtml()}</div>`
      + numberRow({
        key: 'autolockMinutes', value: server.autolockMinutes, title: 'Auto-lock after',
        desc: 'Minutes with no activity. 0 means never. A running AI scan keeps it awake.',
        min: 0, max: 1440, unit: 'min',
      })
      + `
      <!-- "Hold to unlock" row removed deliberately (unlock is a single click now); the unlockHoldSeconds logic and its handler below stay, so a stored value still applies. -->`,
    })
    + settingsCardHtml({ title: 'AI model downloads', sfind: 'modelDownloads', body:
      `<p class="settings-note">${dlNote}</p>`
      + modelConsentRows()
      + settingsFoldHtml({ body: `<p><code>SUB_ALLOW_DOWNLOADS=1</code> approves every model up front.
          <code>SUB_ALLOW_DOWNLOADS=0</code> or <code>VAULT_OFFLINE=1</code> turns downloads off.
          The environment overrides anything set here.</p>` }),
    });
  }

  function wireSettingsSection() {
    const body = document.getElementById('settingsBody');
    if (!body) return;
    wireInstanceRow();
    wirePassRow();
    wireThemeBlock(body);
    wireTabsCard(body);
    body.querySelectorAll('input[data-setting]').forEach(input => {
      if (input.disabled) return;
      input.addEventListener('change', async () => {
        const key = input.dataset.setting;
        if (key === 'privacyMode') {
          setPrivacyMode(input.checked);
        } else if (key.startsWith('modelConsent:')) {
          const modelKey = key.slice('modelConsent:'.length);
          const allow = input.checked;
          input.disabled = true;
          try {
            const r = await fetch('/api/settings/model-downloads', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ key: modelKey, allow }),
            });
            const d = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
            modelDl = { ...modelDl, ...d };
            showToast?.(allow ? 'Approved. It downloads the first time it is needed.' : 'Not approved. Nothing will be downloaded.');
          } catch (err) {
            input.checked = !allow;
            showErrorToast(err, 'saving that choice');
          } finally {
            input.disabled = !modelDl.envAllows || modelDl.explicit;
          }
        } else if (key === 'gamifyHidden') {
          // Purely presentational, so no server round-trip and no reload — the
          // chip goes immediately and scoring never notices.
          // Modern words it the other way round (Show the Obsession Score).
          settings.gamifyHidden = input.dataset.invert ? !input.checked : input.checked;
          save();
          window.vaultApplyGamifyHidden?.(settings.gamifyHidden);
          showToast?.(settings.gamifyHidden
            ? 'Obsession Score hidden, still tracking'
            : '🏆 Obsession Score shown');
        } else {
          settings[key] = input.checked;
          save();
        }
      });
    });
    // The "Hide while on" chips. Re-applying the body classes on every change
    // means a chip lands live on the page behind the modal — which is the whole
    // point: you are setting this up while looking at what leaks.
    // Space and Enter are handled here rather than left to the browser: the
    // page's global shortcut handler eats Space (play/pause), which kills the
    // native activation a <button> would otherwise get.
    const togglePrivacyChip = btn => {
      const key = btn.dataset.privacyHide;
      const next = btn.getAttribute('aria-pressed') !== 'true';
      btn.setAttribute('aria-pressed', next ? 'true' : 'false');
      settings.privacyHide = { ...settings.privacyHide, [key]: next };
      save();
      applyPrivacyMode(settings.privacyMode);
      // The server keeps the same choice as "Hide My shares in privacy mode".
      if (key === 'shares' && typeof shareHideInPrivacyChanged === 'function') shareHideInPrivacyChanged(next);
    };
    // Segmented controls (library layout, card size). The grid re-lays itself
    // from the saved value, so there is nothing to reload.
    const pickSeg = (btn) => {
      const key = btn.dataset.settingSeg;
      const value = btn.dataset.segValue;
      if (settings[key] === value) return;
      settings[key] = value;
      save();
      btn.closest('.settings-seg').querySelectorAll('button[data-setting-seg]').forEach(b => {
        b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
      });
      if (key === 'layoutStyle') applyLayoutStyle();
      window.vaultRelayoutLibrary?.({ reason: key });
    };
    body.querySelectorAll('button[data-setting-seg]').forEach(btn => {
      btn.addEventListener('click', () => pickSeg(btn));
    });
    // AI scan: the server owns it (it acts on it with no page open).
    body.querySelectorAll('button[data-ai-scan-seg]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const value = btn.dataset.aiScanSeg;
        if (aiScanMode() === value) return;
        const group = btn.closest('.settings-seg');
        const paint = (m) => {
          group.querySelectorAll('button[data-ai-scan-seg]').forEach(b => {
            b.setAttribute('aria-pressed', b.dataset.aiScanSeg === m ? 'true' : 'false');
          });
          const d = document.getElementById('settingsAiScanDesc');
          if (d) d.textContent = aiScanDesc(m);
        };
        paint(value);
        try {
          const r = await pushServerSetting({ aiScan: value });
          window.vaultAiScan?.set(r.aiScan);
          showToast?.(r.aiScan === 'off' ? 'AI scan is off' : r.aiScan === 'auto' ? 'AI scan waits while something plays' : 'AI scan is on');
        } catch (err) {
          paint(aiScanMode());                  // snap back to what's live
          showErrorToast(err, 'saving the AI scan setting');
        }
      });
    });

    body.querySelectorAll('button[data-privacy-hide]').forEach(btn => {
      btn.addEventListener('click', () => togglePrivacyChip(btn));
      btn.addEventListener('keydown', e => {
        const activates = e.key === ' ' || e.key === 'Spacebar' || e.key === 'Enter'
          || e.code === 'Space' || e.code === 'Enter' || e.code === 'NumpadEnter';
        if (!activates) return;
        e.preventDefault();
        e.stopPropagation();
        togglePrivacyChip(btn);
      });
    });
    // Number rows: the input is free-typed, so re-read the clamped value back
    // into the field — a typed "99" or "" must visibly settle on what was saved.
    body.querySelectorAll('input[data-setting-num]').forEach(input => {
      input.addEventListener('change', async () => {
        const key = input.dataset.settingNum;
        if (key === 'scanWorkers') {
          input.value = window.vaultSetScanWorkers(input.value);
        } else if (key === 'autolockMinutes') {
          const n = clampInt(input.value, 0, 1440, server.autolockMinutes);
          try {
            const r = await pushServerSetting({ autolockMinutes: n });
            input.value = r.autolockMinutes;
            showToast?.(r.autolockMinutes > 0
              ? `🔒 Auto-lock after ${r.autolockMinutes} min`
              : '🔓 Auto-lock off');
          } catch (err) {
            input.value = server.autolockMinutes;     // snap back to what's live
            showErrorToast(err, 'saving auto-lock');
          }
        } else if (key === 'unlockHoldSeconds') {
          const n = clampInt(input.value, 0, 10, settings.unlockHoldSeconds);
          settings.unlockHoldSeconds = n;
          save();
          input.value = n;
          showToast?.(n === 0 ? 'Unlock is now a single click' : `Hold the padlock for ${n}s to unlock`);
        }
      });
    });
  }

  // Shared clamp for the free-typed number rows: anything unreadable ('' from a
  // blank field, letters) settles back on the value that's actually in force.
  function clampInt(raw, min, max, fallback) {
    if (raw === '' || raw == null) return fallback;
    const n = Math.round(Number(raw));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  }

  // "1 file" / "3,204 files": counts in copy, never "file(s)".
  function settingsPlural(n, one, many) {
    const k = Number(n) || 0;
    return `${k.toLocaleString()} ${k === 1 ? one : (many || one + 's')}`;
  }
  const settingsFiles = (n) => settingsPlural(n, 'file');

  // Patch the server-owned rows in place rather than re-rendering the section —
  // a re-render mid-edit would yank the field out from under the cursor.
  function syncServerRows() {
    const body = document.getElementById('settingsBody');
    if (!body) return;
    // (Obsession Score is no longer here — its toggle only hides the UI now,
    // which is a browser preference, so it needs no server sync.)
    const a = body.querySelector('input[data-setting-num="autolockMinutes"]');
    if (a && document.activeElement !== a) a.value = String(server.autolockMinutes);
    const n = body.querySelector('#settingsInstName');
    if (n && document.activeElement !== n) n.value = instName();
    syncPortRow();
    // Re-drawn only when it changes (a password was just set), keeping focus
    // on the button if it had it.
    const pr = document.getElementById('settingsPassRow');
    const want = server.encrypted ? 'change' : 'set';
    const had = pr && pr.querySelector('[data-vault-pass]');
    if (pr && (!had || had.dataset.vaultPass !== want)) {
      const focused = had && document.activeElement === had;
      pr.innerHTML = passRowHtml();
      wirePassRow();
      if (focused) pr.querySelector('[data-vault-pass]')?.focus();
    }
  }

  // Keep the in-modal privacy checkbox + gear badge in sync when the toggle is
  // flipped from the keyboard shortcut while the modal is open.
  function syncPrivacyToggleUI() {
    const cb = document.querySelector('#settingsBody input[data-setting="privacyMode"]');
    if (cb) cb.checked = !!settings.privacyMode;
    syncPrivacyChipsUI();
  }

  /* ── Section: Guides ─────────────────────────────────────────────────────── */

  // data-sfind: Settings search's anchor (player-lib/settings-search.js),
  // the summary's words without the emoji ("guide-ai-scanning").
  function guide(summary, ...paras) {
    const slug = String(summary).replace(/[^A-Za-z0-9 ]/g, '').trim().toLowerCase().replace(/\s+/g, '-');
    return `<details class="settings-acc" data-sfind="guide-${slug}"><summary>${summary}</summary>${paras.map(p => `<p>${p}</p>`).join('')}</details>`;
  }

  /* Modern: one card per guide with a one-line summary; a card opens its
     guide in a small dialog. Command-line flags and SETUP.md sit on an
     "Advanced" line at the end. The anchors match Classic's
     (guide-<words>), so Settings search lands on the card. */
  const GUIDES_MODERN = [
    { slug: 'ai-scanning', icon: 'spark', title: 'AI scanning',
      sum: 'How files get descriptions, tags and titles.',
      paras: [
        'Vault describes, tags and titles your media with a vision model that runs on this computer. Nothing is uploaded. LM Studio is the default; Ollama works too.',
        `<b>1.</b> Get LM Studio from <a href="https://lmstudio.ai/download#lm-studio-download-heading" target="_blank" rel="noopener">lmstudio.ai/download</a>. You want the classic <b>LM Studio</b> (chat interface and programmable API), not the newer Bionic agent listed above it.<br>
         <b>2.</b> Download a vision model from <b>Model Search</b> in LM Studio's left sidebar. Models and scanning lists picks for your graphics card.<br>
         <b>3.</b> Open the <b>Developer</b> tab, turn on manual load parameters, set the <b>context length to about 32k</b> (32768; the default of about 4k is too small for vision) and load the model. When Vault loads the scan model itself it sets about 32k for you; a model already loaded in LM Studio keeps its own size until you reload it.<br>
         <b>4.</b> Check the local server shows <b>Status: Running</b>, then drag folders or files into Vault to scan them.`,
      ],
      adv: '<code>SETUP.md</code>, next to the app and on GitHub, has the click by click version.' },
    { slug: 'semantic-search', icon: 'search', title: 'Semantic search',
      sum: 'Search by meaning, not only by the words.',
      paras: ['Tick <b>Semantic</b> next to the search box to find media by meaning instead of keywords: "crimson" finds red pictures. It uses a small local embedding model, and new scans are embedded automatically.'] },
    { slug: 'music-id', icon: 'audio', title: 'Music ID',
      sum: 'Name the songs inside your files.',
      paras: ['Fingerprint files to identify the songs inside them: select files in the Library and choose <b>Music ID</b>, or use the info panel. Each newly fingerprinted file is matched against every known song and every other fingerprinted file.',
        'Teach it a song by tagging a segment, or import a seed pack (Seed packs page) to name tracks without needing the audio.'] },
    { slug: 'beat-bar', icon: 'zap', title: 'Beat bar',
      sum: 'A beat display that plays along with a video.',
      paras: ['The beat bar analyses the audio of a video in the browser and scrolls a beat display in time with playback. Sensitivity, playhead and icons can all be adjusted, and its position is remembered per video.'] },
    { slug: 'subtitles', icon: 'note', title: 'Subtitles',
      sum: 'Make and search subtitles, with translation.',
      paras: ['Make subtitles and transcripts with a local transcription tool, in any scan mode. Other languages are detected and translated to English; the first translation from a language asks to download its translation model, with AI translation as the fallback.',
        'Tick <b>Subtitles</b> in search to match subtitle text as well.'] },
    { slug: 'games', icon: 'games', title: 'Games',
      sum: 'Reel Order and Frame Fit, made from your videos.',
      paras: ['The Games tab turns your videos into games. <b>Reel Order</b> tests your memory of your videos: put shuffled clips back in order on a timeline. <b>Frame Fit</b> turns any video into a jigsaw puzzle (under 800 pieces).'] },
    { slug: 'obsession-score', icon: 'flame', title: 'Obsession Score',
      sum: 'What it counts and how to hide it.',
      paras: ['A local score for what you actually watch: points, streaks, levels, quests and achievements. Fully offline; it needs no AI model and no setup, so it works from the first launch.',
        'Not keen on it? Turn off <b>Show the Obsession Score</b> on the General page. Scoring keeps running underneath, so turning it back on shows your real history instead of a gap. Nothing is deleted either way.'],
      adv: 'Start Vault with <code>--no-gamify</code> to stop scoring entirely.' },
    { slug: 'encryption', icon: 'lock', title: 'Encryption',
      sum: 'Lock your library with a password.',
      paras: ['Set a vault password under <b>Privacy and security</b> to encrypt the library. Vault locks itself after a while with no activity (30 minutes unless you change it under Privacy and security) and asks for the password to carry on.'] },
  ];

  function RENDERERS_guides_modern() {
    const ic = (n) => (typeof vaultIcon === 'function' ? vaultIcon(n, 'settings-guide-ic') : '');
    return settingsCardHtml({ title: 'Guides', body: `
      <p class="settings-note">Short how-tos for the main features. Pick one to read it.</p>
      <div class="settings-guides">
        ${GUIDES_MODERN.map(g => `
        <button type="button" class="settings-guide" data-sfind="guide-${g.slug}"${settingsDialogOpenerAttrs(`guideDlg-${g.slug}`)}>
          <span class="settings-guide-h">${ic(g.icon)}<span>${g.title}</span></span>
          <span class="settings-guide-sum">${g.sum}</span>
        </button>`).join('')}
      </div>
      ${GUIDES_MODERN.map(g => settingsDialogHtml({
        id: `guideDlg-${g.slug}`, title: g.title,
        body: g.paras.map(p => `<p>${p}</p>`).join('')
          + (g.adv ? `<p class="settings-guide-adv"><b>Advanced:</b> ${g.adv}</p>` : ''),
      })).join('')}` });
  }

  function RENDERERS_guides() {
    if (settingsIsModern()) return RENDERERS_guides_modern();
    return `
      <h3 class="settings-h">Guides</h3>
      <p class="settings-note">Short how-tos for the main features. See <code>SETUP.md</code> (next to the app, and on GitHub) for the full docs.</p>
      ${guide('🔍 AI scanning',
        'Vault describes, tags and titles your media with a local vision model. Point it at <b>LM Studio (default)</b> or <b>Ollama</b> serving a vision model - see the Models section for picks by GPU size, then drag folders or files into the window to scan them. Nothing is uploaded - the model runs on your machine.',
        `Getting LM Studio: <a href="https://lmstudio.ai/download#lm-studio-download-heading" target="_blank" rel="noopener">lmstudio.ai/download</a> - you want the classic <b>LM Studio</b> ("Chat interface and programmable API"), <b>not the new Bionic</b> agent listed above it. Download a vision model from <b>Model Search</b> in LM Studio's left sidebar, then open the <b>Developer</b> tab and load it there. Turn on the toggle for manually choosing load parameters, set <b>context length ≈ 32k</b> (32768; the ~4k default is too small for vision), and load. When Vault loads the scan model itself it sets about 32k for you; a model already loaded keeps its own size until you reload it. Finally, make sure the local server shows <b>Status: Running</b>. SETUP.md has the click-by-click version.`)}
      ${guide('🧠 Semantic search',
        'Tick <b>🧠 Semantic</b> next to the search box to find media by meaning instead of keywords ("crimson" finds red images). It uses a local embedding model. New scans embed automatically.')}
      ${guide('🎵 Music ID',
        'Fingerprint files (Chromaprint) to identify the songs inside them - select files in the Library then <b>🎵 Music ID</b>, or use the info sidebar. Right after fingerprinting, a file is auto-matched against every known song and every other fingerprinted file. You can teach it songs by tagging a segment, and import Seed packs to name tracks without needing the audio. Seed packs are planned for future release to pre-load song databases.')}
      ${guide('🥁 Beat bar',
        'A live beat-detection overlay for videos: the 🥁 control analyzes the audio track in-browser and renders a scrolling beat visualizer synced to playback. Sensitivity, playhead and icon styling are all adjustable, and its position is remembered per video.')}
      ${guide('💬 Subtitles',
        'Generate subtitles/transcripts with a local transcription tool. Works across scan modes, including foreign-clip translation. Tick <b>💬 Subtitles</b> in search to also match subtitle text. Non-English languages are auto-detected and translated. First time translations of non-English languages will ask to download translation models. Falls back to AI translation.')}
      ${guide('🎮 Games',
        'The Games tab turns library videos into games. <b>Reel Order</b> - test your memory of your videos and reassemble randomized clips on a timeline. <b>Frame Fit</b> - turn any video into a jigsaw puzzle (under 800 pieces).')}
      ${guide('🏆 Obsession Score',
        'A local gamification tracker - points, streaks, levels, quests and achievements, all scored from what you actually watch. Fully offline; it needs no AI model and no setup, so it works from the first launch.',
        'Not keen on it? <b>Settings → Hide 🏆 Obsession Score</b> removes the chip and its toasts. Scoring keeps running underneath, so unhiding later shows your real history instead of a gap - nothing is deleted either way. To stop it entirely, start Vault with <code>--no-gamify</code>.')}
      ${guide('🔒 Encryption',
        'Set a vault password under <b>Vault security</b> above to encrypt the library. Vault auto-locks after an idle timeout (default 30 min) and requires the password to resume.')}
    `;
  }

  /* ── Section: Models ─────────────────────────────────────────────────────
     The quant is its own column so the model name on its own is what you
     paste into LM Studio's search box; the copy button hands you exactly
     that string. Keep this table in step with the one in SETUP.md. */

  const MODEL_TIERS = [
    { vram: '6–8 GB',   model: 'minicpm-v-4.6-abliterated-max',
      quant: 'q8_0',   whisper: '<code>WHISPER_MODEL=small</code>',
      notes: 'One instance with 1 worker (CLI: <code>VISION_WORKERS=1</code>). Slower but fine.' },
    { vram: '10–12 GB', model: 'qwen3.5-4b-uncensored-hauhaucs-aggressive',
      quant: 'q4_k_m', whisper: '<code>large-v3-turbo</code> at <code>int8_float16</code> (default)',
      notes: 'One instance with 2 workers. The defaults target this class.' },
    { vram: '16 GB',    model: 'qwen3.5-4b-uncensored-hauhaucs-aggressive',
      quant: 'q8_0',   whisper: 'default',
      notes: 'Room for 2 to 4 instances at 2 workers each.' },
    { vram: '24 GB+',   model: 'qwen3.5-9b-uncensored-hauhaucs-aggressive',
      quant: 'q4_k_m', whisper: 'default',
      notes: 'Room for 2 to 4 instances at 2 workers each.' },
  ];

  /** Model name on one line plus a small icon button that copies just the name. */
  function modelNameCell(model) {
    const icon = typeof vaultIconSwap === 'function' ? vaultIconSwap('📋', 'copy') : '📋';
    return `<span class="models-name">
        <code class="models-name-text">${esc(model)}</code><button type="button" class="models-copy"
          data-copy-model="${esc(model)}" aria-label="Copy ${esc(model)}" title="Copy the model name">${icon}</button>
      </span>`;
  }

  /* One row block per VRAM tier: the tier on the left, then model, quant and
     Whisper on one line with the notes under them. The column heads show on
     wide pages only; each value also carries its own label, which screen
     readers always get and which shows once the block stacks on a narrow
     page (css/settings.css, the models-tiers container query). */
  const MODEL_HEADS = { vram: 'VRAM', model: 'Vision model', quant: 'Quant', whisper: 'Whisper',
    headModel: 'Vision model (scanning)', headWhisper: 'Whisper (subtitles)' };
  // Modern: plain words for the same columns.
  const MODEL_HEADS_MODERN = { vram: 'GPU memory', model: 'Vision model', quant: 'Version', whisper: 'Subtitles',
    headModel: 'Vision model (scanning)', headWhisper: 'Subtitles model' };

  function modelTiersHtml(tiers, h = MODEL_HEADS) {
    return `
      <div class="models-tiers">
        <div class="models-head" aria-hidden="true">
          <span>${h.vram}</span><span>${h.headModel}</span><span>${h.quant}</span><span>${h.headWhisper}</span>
        </div>
        <ul class="models-list">
          ${tiers.map(t => `
          <li class="models-tier">
            <div class="models-vram"><span class="models-k">${h.vram} </span>${t.vram}</div>
            <div class="models-model"><span class="models-k">${h.model} </span>${modelNameCell(t.model)}</div>
            <div class="models-quant"><span class="models-k">${h.quant} </span>${t.quant === 'NA'
              ? '<span class="models-chip models-chip-na">NA</span>'
              : `<span class="models-chip">${esc(t.quant)}</span>`}</div>
            <div class="models-whisper"><span class="models-k">${h.whisper} </span>${t.whisper}</div>
            <div class="models-notes"><span class="models-k">Notes </span>${t.notes}</div>
          </li>`).join('')}
        </ul>
      </div>
`;
  }

  /* Modern: the same table without the environment variables in it; they
     sit in the Advanced fold under it. */
  const MODEL_TIERS_MODERN = MODEL_TIERS.map((t, i) => ({
    ...t,
    vram: t.vram.replace('–', ' to '),
    // LM Studio lists the versions in capitals (Q8_0).
    quant: t.quant === 'NA' ? t.quant : t.quant.toUpperCase(),
    // The Whisper codenames stay in the Advanced fold under the table.
    whisper: ['Small', 'Full (default)', 'Full', 'Full'][i],
    notes: ['One copy, 1 scan at once. Slower but fine.', 'One copy, 2 scans at once. The defaults target this class.',
      'Room for 2 to 4 copies at 2 scans at once each.', 'Room for 2 to 4 copies at 2 scans at once each.'][i],
  }));

  function RENDERERS_models_modern() {
    return settingsCardHtml({ title: 'Model recommendations by GPU size', sfind: 'modelTable', body: `
      <p class="settings-note">The vision model sets scan quality. Quantized (Q4) versions are the sweet spot, and about 32k of context (32768) is needed to read pictures reliably.</p>
      ${modelTiersHtml(MODEL_TIERS_MODERN, MODEL_HEADS_MODERN)}
      <p class="settings-note">Semantic search embeddings are tiny: <code>nomic-embed-text</code> (about 0.5 GB) runs anywhere.</p>
      ${settingsFoldHtml({ body: `<p>Subtitles: <code>WHISPER_MODEL=small</code> picks the small model for 6 to 8 GB cards; the full
        model is <code>large-v3-turbo</code> at <code>int8_float16</code>. Scanning from the command line:
        <code>VISION_WORKERS=1</code> runs one worker.</p>` })}` });
  }

  function RENDERERS_models() {
    if (settingsIsModern()) return RENDERERS_models_modern();
    return `
      <h3 class="settings-h" data-sfind="modelTable">Model recommendations by GPU size</h3>
      <p class="settings-note">Vision model = scan quality. Quantized (Q4) versions are the sweet spot. ~32k token context (32768) is required to handle vision reliably. </p>
      ${modelTiersHtml(MODEL_TIERS)}
      <p class="settings-note">Semantic search embeddings are tiny - <code>nomic-embed-text</code> (~0.5 GB) runs anywhere.</p>
    `;
  };

  /* Copy buttons in the model list. A toast says it worked and the button
     turns green for a moment. If the clipboard is blocked, select the name
     instead so Ctrl+C still works. */
  function wireModelsSection() {
    const body = document.getElementById('settingsBody');
    if (!body) return;
    body.querySelectorAll('[data-copy-model]').forEach(btn => {
      btn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(btn.dataset.copyModel);
          btn.classList.add('is-copied');
          clearTimeout(btn._copiedTimer);
          btn._copiedTimer = setTimeout(() => btn.classList.remove('is-copied'), 1500);
          showToast?.('📋 Copied ' + btn.dataset.copyModel);
        } catch {
          const name = btn.parentElement?.querySelector('.models-name-text');
          if (!name) return;
          showToast?.('Press Ctrl+C to copy the model name');
          const range = document.createRange();
          range.selectNodeContents(name);
          const sel = getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
        }
      });
    });
  }

  /* ── Section: Library (move / relink) ─────────────────────────────────────
     The viewer's front end for `node vault.js migrate`. A library's file
     identity is its path, so moving it to another drive makes every record
     point at nothing — and a rescan to rebuild metadata that already exists
     can cost days of GPU time. This repoints the paths instead.

     Two-step on purpose. Nothing here is destructive in the "files are gone"
     sense, but absorbing a stub DELETES a row, and a mis-typed prefix over a
     100k library is not something to discover after the fact. So: Preview
     runs the planner and shows exactly what would happen, Apply re-runs it
     server-side and writes it, and editing an input invalidates the preview
     so you can never apply a plan you did not look at. */

  const esc = (s) => (typeof escapeHtml === 'function'
    ? escapeHtml(String(s ?? ''))
    : String(s ?? '').replace(/[&<>"']/g, c =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));

  // Per-card: the inputs a report was produced from, so a later edit can
  // disable Apply. null = no valid preview. The panel shows one card ('auto');
  // the other two keys are the modes the planner still exposes, kept so
  // restoring the two-card layout (see MIGRATE-TWO-CARD-SPEC.md) is a UI edit
  // and nothing more.
  const migState = { auto: null, prefix: null, relink: null };

  function migInputs(mode) {
    return (mode === 'relink' || mode === 'auto')
      ? { mode, newRoot: (document.getElementById('migNewRoot')?.value || '').trim() }
      : {
          mode,
          oldPrefix: (document.getElementById('migOldPrefix')?.value || '').trim(),
          newPrefix: (document.getElementById('migNewPrefix')?.value || '').trim(),
        };
  }

  /* Delete mode used to sit inside the filters panel, which is not where you
     look for a preference. It is a viewer-wide setting (localStorage, read by
     every delete entry point), so it belongs here. */
  function deleteModeRow() {
    const cur = typeof getDeleteMode === 'function' ? getDeleteMode() : 'soft';
    const modern = settingsIsModern();
    // Recycle Bin on Windows, System Trash on Linux and macOS (player-lib/platform-words.js)
    const pw = settingsPlatformWords();
    const opts = [
      { value: 'soft',    label: modern ? 'Trash folder' : 'Soft to trash folder' },
      { value: 'recycle', label: pw.recycleBinChoice },
      { value: 'hard',    label: 'Permanent' },
    ];
    return settingsRowHtml({
      cls: 'settings-seg-row', sfind: 'deleteMode', titleId: 'segLabel_deleteMode',
      title: modern ? 'When I delete a file' : 'Delete mode',
      desc: modern
        ? `Trash folder can be undone. ${pw.recycleBinChoice} ${pw.isRecovered}. Permanent cannot be undone.`
        : `What the 🗑 button does. Soft can be undone from the trash. ${pw.recycleBinChoice} ${pw.canBeRecovered}. Permanent erases the file from disk straight away.`,
      control: `<span class="settings-seg" role="group" aria-labelledby="segLabel_deleteMode">
          ${opts.map(o => `
            <button type="button" class="settings-seg-btn" data-delete-mode="${o.value}"
                    aria-pressed="${cur === o.value ? 'true' : 'false'}">${esc(o.label)}</button>`).join('')}
        </span>`,
    });
  }

  /* Modern: Watched folders as one summary row (its list opens in a dialog,
     player-lib/watchers-ui.js), Thumbnails, Deleting, the Library file, then
     "Moved your files?" as one row whose Quick move and Deep search open the
     same forms as Classic in small dialogs, and the playback check. Every id
     the wiring below looks for is the same as Classic's. */
  function RENDERERS_library_modern() {
    const thumbs = typeof window.vaultThumbSettingsHtml === 'function' ? window.vaultThumbSettingsHtml() : '';
    const watch = typeof window.vaultWatchSettingsHtml === 'function' ? window.vaultWatchSettingsHtml() : '';
    return `${watch}
      ${thumbs}
      ${settingsCardHtml({ title: 'Deleting', body: deleteModeRow() })}
      ${settingsCardHtml({ title: 'Library file', body: settingsRowHtml({
        sfind: 'dbFile', title: '<span id="settingsDbName">This library</span>',
        desc: '<span id="settingsDbFile">Asking the server…</span>',
      }) })}
      ${settingsCardHtml({ title: 'Moved your files?', body: settingsRowHtml({
        title: 'Point Vault at the new place',
        desc: `Quick move swaps one folder for another. Deep search finds renamed and reorganised files.
          <button type="button" class="settings-link"${settingsDialogOpenerAttrs('migMoreDlg')}>More</button>`,
        extra: '<span class="settings-toggle-desc mig-row-note" id="migRowNote" hidden></span>',
        control: `<span class="settings-row-btns">
          <button type="button" class="settings-btn settings-btn-quiet"${settingsDialogOpenerAttrs('migQuickDlg')}>Quick move</button>
          <button type="button" class="settings-btn settings-btn-quiet"${settingsDialogOpenerAttrs('migDeepDlg')}>Deep search</button>
        </span>`,
      })
      + settingsDialogHtml({ id: 'migMoreDlg', title: 'Moved your files?', body: `
          <p>Moved your collection? Don't scan it again. Tell Vault where the files went and it updates its
          records to match. Every tag, note, star and view count carries over untouched.</p>
          <p>Nothing is moved, copied or deleted on your drives; only Vault's own records change. A record
          updates only when the file is found at its new home, and anything Vault isn't sure about is left
          as it is for you to review. Already dragged the new folder in? The empty placeholder entries are
          merged away on their own.</p>
          <p><b>Quick move</b> is for the same folders in a new place, when only the start of the path changed.
          It is instant. <b>Deep search</b> scans a whole folder and matches renamed and shuffled files by their
          contents. It is slow on big drives.</p>` })
      + settingsDialogHtml({ id: 'migQuickDlg', title: 'Quick move', wide: true, body: migCard({
          mode: 'prefix',
          title: 'Same folders, new place',
          blurb: 'Use this when only the start of the path changed. Instant.',
          fields: `
            ${migField('migOldPrefix', 'Old path prefix', settingsPlatformWords().examplePath)}
            ${migField('migNewPrefix', 'New path prefix', settingsPlatformWords().examplePathNew)}`,
        }) })
      + settingsDialogHtml({ id: 'migDeepDlg', title: 'Deep search', wide: true, body: migCard({
          mode: 'auto',
          title: 'Find renamed and shuffled files',
          blurb: 'Point this at your new main folder. Vault scans every file in it, subfolders included, and checks each match against the file contents. Slow on big drives.',
          fields: migField('migNewRoot', 'Search this folder', settingsPlatformWords().examplePathNew),
        }) }) })}
      ${settingsCardHtml({ title: 'Playback support', id: 'pbCard', sfind: 'playbackCheck', body: settingsRowHtml({
        title: 'Check which files play in the browser',
        desc: 'Reads the video and audio format of files scanned before this version.',
        control: `<span class="settings-row-btns">
          <span class="mig-status"></span>
          <button class="settings-btn settings-btn-quiet" id="pbCheckBtn" type="button">Check now</button>
        </span>`,
      }) + `
        <div class="mig-progress" style="display:none">
          <div class="mig-bar"><div class="mig-bar-fill"></div></div>
          <div class="mig-bar-stats"></div>
        </div>
        <div class="mig-report" id="pbResult"></div>` })}
    `;
  }

  function RENDERERS_library() {
    if (settingsIsModern()) return RENDERERS_library_modern();
    // Modern only: its header no longer shows the database name. Classic's
    // header still does, so Classic's Library section stays as it was.
    const dbFile = window.isModernLayout() ? `
      <h3 class="settings-h" data-sfind="dbFile">Library file</h3>
      <p class="settings-note" id="settingsDbFile">Asking the server…</p>
` : '';
    // Thumbnails group: player-lib/thumb-settings-ui.js (both looks).
    const thumbs = typeof window.vaultThumbSettingsHtml === 'function' ? window.vaultThumbSettingsHtml() : '';
    // Watched folders group: player-lib/watchers-ui.js (both looks).
    const watch = typeof window.vaultWatchSettingsHtml === 'function' ? window.vaultWatchSettingsHtml() : '';
    return `${dbFile}
      ${watch}
      ${thumbs}
      <h3 class="settings-h">Deleting files</h3>
      ${deleteModeRow()}

      <h3 class="settings-h">Move / relink library</h3>
      <p>Moved your collection? Don't re-scan it. Tell Vault where the files
      went and it updates its records to match. Every tag, note, star and view
      count carries over untouched.</p>
      <p class="settings-note">Nothing is moved, copied or deleted on your
      drives. Only Vault's own records change. A record updates only when the
      file is verified at its new home, and anything Vault isn't sure about is
      left as-is for you to review. Already dragged the new folder in? The empty
      ⏳ placeholder entries are merged away automatically.</p>

      ${migCard({
        mode: 'prefix',
        title: 'Quick move',
        blurb: 'Same folders, new place. Use this when only the start of the path changed. Instant.',
        fields: `
          ${migField('migOldPrefix', 'Old path prefix', settingsPlatformWords().examplePath)}
          ${migField('migNewPrefix', 'New path prefix', settingsPlatformWords().examplePathNew)}`,
      })}

      <button class="mig-expander" id="migDeepToggle" type="button" aria-expanded="false"
              aria-controls="migDeepSection">
        <span class="mig-chev" aria-hidden="true">&#9656;</span>
        <span>Can't use quick move? Deep search finds renamed and shuffled files</span>
      </button>
      <div class="mig-deep" id="migDeepSection" hidden>
        ${migCard({
          mode: 'auto',
          title: 'Deep search',
          blurb: 'Point this at your new main folder. Vault scans every file in it (subfolders included) and matches your records to what it finds, even renamed files. Every match is checked against the file contents. Slow on big drives.',
          fields: migField('migNewRoot', 'Search this folder', settingsPlatformWords().examplePathNew),
        })}
      </div>

      <h3 class="settings-h">Playback support</h3>
      <div class="mig-card" id="pbCard" data-sfind="playbackCheck">
        <div class="mig-card-title">Check playback support for all files</div>
        <p class="settings-note">Reads the video and audio format of files
        scanned before this version, so Vault knows which ones play directly,
        which need converting, and which cannot play.</p>
        <div class="mig-actions">
          <button class="settings-btn" id="pbCheckBtn" type="button">Check now</button>
          <span class="mig-status"></span>
        </div>
        <div class="mig-progress" style="display:none">
          <div class="mig-bar"><div class="mig-bar-fill"></div></div>
          <div class="mig-bar-stats"></div>
        </div>
        <div class="mig-report" id="pbResult"></div>
      </div>
    `;
  }

  /* ── The playback check ─────────────────────────────────────────────────
     One button over POST /api/playback/backfill, which reads each old file's
     video and audio format with ffprobe. Same job shape as the migrate job,
     so the same progress bar reads it. Two things happen when it finishes:
     the three counts go on screen, and the library is reloaded, so every
     extension chip and every tile answers from the codecs instead of from the
     file extension without the user reaching for F5. */

  let pbPollTimer = null;
  let pbRateWindow = [];

  function pbCardEl() { return document.getElementById('pbCard'); }

  async function pbFetchJob() {
    try {
      const resp = await fetch('/api/playback/backfill');
      if (!resp.ok) return null;
      return await resp.json();
    } catch { return null; }
  }

  function pbStopPolling() {
    if (pbPollTimer) { clearInterval(pbPollTimer); pbPollTimer = null; }
  }

  function pbStartPolling() {
    if (pbPollTimer) return;
    pbPollTimer = setInterval(pbPollOnce, 1000);
  }

  /** Files per second over a short window, or null until it means something. */
  function pbRate(s) {
    const last = pbRateWindow[pbRateWindow.length - 1];
    if (!last || last.processed !== s.processed) {
      pbRateWindow.push({ processed: s.processed, at: Date.now() });
      if (pbRateWindow.length > MIG_RATE_SAMPLES) pbRateWindow.shift();
    }
    if (pbRateWindow.length < 2) return null;
    const a = pbRateWindow[0];
    const b = pbRateWindow[pbRateWindow.length - 1];
    const dt = (b.at - a.at) / 1000;
    const dp = b.processed - a.processed;
    if (dt <= 0 || dp <= 0) return null;
    return Math.round(dp / dt);
  }

  function pbRenderProgress(card, s) {
    migSetStatus(card, 'Checking files');
    const box = card.querySelector('.mig-progress');
    const fill = card.querySelector('.mig-bar-fill');
    const stats = card.querySelector('.mig-bar-stats');
    if (!box || !fill || !stats) return;
    box.style.display = '';

    // The row count is only known once the job has asked the database for it,
    // so the first tick gets a moving bar rather than a fraction of nothing.
    const determinate = s.total > 0;
    box.classList.toggle('is-indeterminate', !determinate);
    fill.style.width = determinate
      ? `${Math.max(0, Math.min(100, (s.processed / s.total) * 100)).toFixed(1)}%`
      : '';

    const rate = pbRate(s);
    const bits = [];
    if (determinate) bits.push(`${s.processed.toLocaleString()} / ${s.total.toLocaleString()}`);
    if (rate != null) bits.push(`${rate.toLocaleString()} files/s`);
    bits.push(`${migHuman(s.elapsedMs)} elapsed`);
    if (s.etaMs != null) bits.push(`about ${migHuman(s.etaMs)} left`);
    stats.textContent = bits.join(' · ');
  }

  function pbLock(card, busy) {
    const btn = card.querySelector('#pbCheckBtn');
    if (btn) btn.disabled = !!busy;
  }

  function pbRenderResult(card, s) {
    pbLock(card, false);
    migSetStatus(card, s.error ? 'Check failed' : 'Done', s.error ? 'mig-bad' : 'mig-good');
    const box = card.querySelector('.mig-progress');
    if (box) { box.style.display = 'none'; box.classList.remove('is-indeterminate'); }

    const out = card.querySelector('#pbResult');
    if (!out) return;
    if (s.error) {
      out.innerHTML = `<p class="settings-note">${esc(s.error)}</p>`;
      return;
    }
    if (!s.checked) {
      out.innerHTML = '<p class="settings-note">Every file had already been checked.</p>';
      return;
    }
    const line = `${s.checked.toLocaleString()} checked: `
      + `${s.plays.toLocaleString()} play directly, `
      + `${s.converts.toLocaleString()} play via conversion, `
      + `${s.cannot.toLocaleString()} cannot play.`;
    // The library grid can already focus an arbitrary set of ids, so this is a
    // real filter rather than a search box guess.
    const showThem = s.cannot > 0
      ? ' <button class="settings-link" id="pbShowFailed" type="button">Show them</button>'
      : '';
    out.innerHTML = `<p class="settings-note">${esc(line)}${showThem}</p>`;
    out.querySelector('#pbShowFailed')?.addEventListener('click', pbShowUnplayable);
  }

  /**
   * Focus the library grid on the files this browser cannot play.
   *
   * The library-wide counts say which kinds of file cannot play here (one
   * verdict per playback group), so only those are asked for: every file
   * whose play already failed, plus the files of each extension a codec
   * verdict ruled out, whose rows are then checked one by one.
   */
  async function pbShowUnplayable() {
    if (typeof mediaPlaybackState !== 'function' || typeof playbackGroupRow !== 'function') return;
    const f = Library.facets;
    if (!f) return;
    const suspects = new Map();   // media_type → Set(ext)
    for (const g of f.playbackGroups || []) {
      if (g.playback_failed || !g.media_type) continue;
      if (mediaPlaybackState(playbackGroupRow(g)).state !== 'no') continue;
      if (!suspects.has(g.media_type)) suspects.set(g.media_type, new Set());
      suspects.get(g.media_type).add(g.ext || '');
    }
    const ids = new Set();
    const every = async (filters) => {
      const out = await Library.queryOnce({ filters: { trashed: '', ...filters } }, { pageSize: 1, allIds: true });
      return Array.from(out.ids || []);
    };
    try {
      for (const id of await every({ failed: '1' })) ids.add(id);
      for (const [type, extSet] of suspects) {
        const exts = [...extSet].filter(Boolean);
        for (let i = 0; i < exts.length; i += 200) {
          const list = await every({ mediaTypes: [type], extensions: exts.slice(i, i + 200), failed: '0' });
          for (let j = 0; j < list.length; j += 2000) {
            const rows = await Library.fetchRows(list.slice(j, j + 2000), { strict: true });
            for (const r of rows) if (r && mediaPlaybackState(r).state === 'no') ids.add(r.id);
          }
        }
      }
    } catch (err) {
      showErrorToast(err, 'finding those files');
      return;
    }
    if (!ids.size) {
      if (typeof showToast === 'function') showToast('Nothing to show');
      return;
    }
    closeModal();
    window.vaultShowMediaIds([...ids], 'files that cannot play');
  }

  async function pbPollOnce() {
    const s = await pbFetchJob();
    const card = pbCardEl();
    // Panel closed or re-rendered: the job keeps going, and the next render of
    // this section re-attaches to it.
    if (!card) { pbStopPolling(); return; }
    if (!s || s.idle) { pbStopPolling(); return; }
    if (s.running) { pbLock(card, true); pbRenderProgress(card, s); return; }
    pbStopPolling();
    pbRenderResult(card, s);
    // The codec columns just changed for potentially every row, and the chips
    // and the tiles are computed from them.
    if (typeof loadDatabase === 'function') {
      loadDatabase().then(() => { if (typeof applyFilters === 'function') applyFilters(); });
    }
  }

  function wirePlaybackCheck() {
    pbStopPolling();
    pbRateWindow = [];
    const card = pbCardEl();
    if (!card) return;
    card.querySelector('#pbCheckBtn')?.addEventListener('click', async () => {
      pbLock(card, true);
      pbRateWindow = [];
      const out = card.querySelector('#pbResult');
      if (out) out.innerHTML = '';
      migSetStatus(card, 'Starting');
      try {
        const resp = await fetch('/api/playback/backfill', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        if (!resp.ok && resp.status !== 409) throw new Error(`Server returned ${resp.status}`);
      } catch {
        pbLock(card, false);
        migSetStatus(card, 'Could not start the check', 'mig-bad');
        return;
      }
      pbStartPolling();
      pbPollOnce();
    });

    // A check started before this panel was opened, or from another tab, is
    // still the same one-slot job: pick it up rather than pretend it is idle.
    pbFetchJob().then(s => {
      if (!s || s.idle) return;
      const c = pbCardEl();
      if (!c) return;
      if (s.running) { pbLock(c, true); pbRenderProgress(c, s); pbStartPolling(); }
      else pbRenderResult(c, s);
    });
  }

  /* ── The deep-search expander ─────────────────────────────────────────────
     Quick move is first and always visible because it is the common case and
     it is instant: it rewrites paths by string surgery and never reads a byte.
     Deep search walks the whole drive, which on a 60k library over a slow disk
     is minutes of work, so it does not get to be the thing you reach for by
     default. It stays one click away, and remembers whether you left it open. */

  function migDeepIsOpen() {
    const sec = document.getElementById('migDeepSection');
    return !!(sec && !sec.hidden);
  }

  function migSetDeepOpen(open, { persist = true } = {}) {
    const sec = document.getElementById('migDeepSection');
    const btn = document.getElementById('migDeepToggle');
    if (!sec || !btn) return;
    sec.hidden = !open;
    btn.setAttribute('aria-expanded', String(!!open));
    btn.classList.toggle('is-open', !!open);
    const chev = btn.querySelector('.mig-chev');
    if (chev) chev.innerHTML = open ? '&#9662;' : '&#9656;';
    if (persist) { settings.libraryDeepOpen = !!open; save(); }
  }

  function migField(id, label, placeholder) {
    return `
      <label class="mig-field">
        <span class="mig-field-label">${label}</span>
        <input type="text" id="${id}" class="mig-input" spellcheck="false"
               autocomplete="off" placeholder="${esc(placeholder)}">
      </label>`;
  }

  function migCard({ mode, title, blurb, fields }) {
    return `
      <div class="mig-card" data-mig-mode="${mode}" data-sfind="mig-${mode}">
        <div class="mig-card-title">${title}</div>
        <p class="settings-note">${blurb}</p>
        ${fields}
        <div class="mig-actions">
          <button class="settings-btn" data-mig-act="preview">Preview</button>
          <button class="settings-btn mig-apply" data-mig-act="apply" disabled>Apply</button>
          <span class="mig-status"></span>
        </div>
        <div class="mig-progress" style="display:none">
          <div class="mig-bar"><div class="mig-bar-fill"></div></div>
          <div class="mig-bar-stats"></div>
        </div>
        <div class="mig-confirm" style="display:none"></div>
        <div class="mig-report"></div>
      </div>`;
  }

  function wireLibrarySection() {
    // Which database file this server is serving (the Modern header only
    // shows it in the count's tooltip). Modern only, see RENDERERS_library.
    if (document.getElementById('settingsDbFile')) fetch('/api/dbinfo').then(r => (r.ok ? r.json() : null)).then(info => {
      const el = document.getElementById('settingsDbFile');
      if (!el) return;
      if (!info) { el.textContent = 'Could not ask the server.'; return; }
      // Modern: the file name is the row's title, its folder the line under it.
      const name = document.getElementById('settingsDbName');
      if (name) { name.textContent = info.filename; el.innerHTML = `<code>${escapeHtml(info.path)}</code>`; return; }
      el.innerHTML = `<strong>${escapeHtml(info.filename)}</strong><br><code>${escapeHtml(info.path)}</code>`;
    }).catch(() => {
      const el = document.getElementById('settingsDbFile');
      if (el) el.textContent = 'Could not ask the server.';
    });

    if (typeof window.vaultWireThumbSettings === 'function') window.vaultWireThumbSettings();
    if (typeof window.vaultWireWatchSettings === 'function') window.vaultWireWatchSettings();

    document.querySelectorAll('[data-delete-mode]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (typeof setDeleteMode === 'function') setDeleteMode(btn.dataset.deleteMode);
      });
    });

    // Fresh render means the report area is empty again — drop any saved
    // preview so retyping the same paths can't re-arm Apply against a report
    // that is no longer on screen. migAttach() below then puts back whatever
    // the SERVER says is true, report and all, so the invariant holds: Apply
    // is only ever armed alongside the report it was armed against.
    Object.keys(migState).forEach(k => { migState[k] = null; });
    migStopPolling();
    wirePlaybackCheck();
    // Only the move/relink cards: the playback-check card below shares the
    // .mig-card look and nothing else, and has no preview/apply pair to wire.
    document.querySelectorAll('.mig-card[data-mig-mode]').forEach(card => {
      const mode = card.dataset.migMode;
      // Any edit locks Apply again — it must never write a plan the user has
      // not seen. The report is KEPT rather than dropped: typing a character
      // and deleting it should not cost a re-preview, and Apply re-checks the
      // signature (and the server re-plans) before anything is written.
      card.querySelectorAll('.mig-input').forEach(inp => {
        inp.addEventListener('input', () => {
          const saved = migState[mode];
          if (!saved) return;
          const matches = JSON.stringify(migInputs(mode)) === saved.signature;
          // An open confirm bar describes the OLD inputs — retract it.
          if (!matches && card.querySelector('.mig-confirm').style.display !== 'none') {
            migHideConfirmBar(card, mode);
          }
          card.querySelector('.mig-apply').disabled = !matches;
          migSetStatus(card, matches ? saved.status : 'Inputs changed. Preview again.');
        });
      });
      card.querySelector('[data-mig-act="preview"]')
        .addEventListener('click', () => migRun(card, mode, false));
      card.querySelector('[data-mig-act="apply"]')
        .addEventListener('click', () => migRequestApply(card, mode));
      migHideProgress(card);
    });

    // Restore the expander to however it was left, then wire it.
    migSetDeepOpen(!!settings.libraryDeepOpen, { persist: false });
    const toggle = document.getElementById('migDeepToggle');
    if (toggle) toggle.addEventListener('click', () => migSetDeepOpen(!migDeepIsOpen()));

    migResetRate();
    migAttach();
  }

  /* ── Jobs: progress that survives you closing the panel ───────────────────
     A migrate runs server-side as a single-slot job, so this panel is a VIEW
     of it rather than its owner. Closing the modal, switching sections, or
     reloading the page cannot cancel anything — and a run that finished while
     nobody was looking still has its report waiting. On every render of this
     section we ask the server what is true and rebuild from that. */

  let migPollTimer = null;

  function migCardFor(mode) {
    return document.querySelector(`.mig-card[data-mig-mode="${mode}"]`);
  }

  /** "1m 12s" / "3h 04m" / "8s" — mirrors migrate.js humanDuration. */
  function migHuman(ms) {
    if (ms == null || !isFinite(ms) || ms < 0) return '';
    const s = Math.round(ms / 1000);
    if (s < 1) return '<1s';
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
    const h = Math.floor(m / 60);
    return `${h}h ${String(m % 60).padStart(2, '0')}m`;
  }

  const MIG_PHASES = {
    starting: 'Starting', walking: 'Indexing folder',
    matching: 'Matching records', writing: 'Moving records', done: 'Finishing up',
  };

  /**
   * Freeze a card while its job runs.
   *
   * The INPUTS are frozen too, not just the buttons. Leaving them editable let
   * you retype the path mid-run, and since the finished report is armed
   * against whatever the boxes say when it lands, Apply could end up pointing
   * at a plan that was computed for somewhere else entirely.
   */
  function migLock(card, locked) {
    card.querySelectorAll('.mig-actions .settings-btn').forEach(b => { b.disabled = locked; });
    card.querySelectorAll('.mig-input').forEach(i => { i.disabled = locked; });
  }

  /** Re-derive Apply from the saved preview + the inputs as they stand now. */
  function migSyncApply(card, mode) {
    card.querySelector('.mig-apply').disabled =
      !migState[mode] || migState[mode].signature !== JSON.stringify(migInputs(mode));
  }

  /**
   * First sighting of this finished job? Claims it if so.
   * A job with no id (shouldn't happen) is treated as new but never latched,
   * so a missing id can't wedge the notification off permanently.
   */
  const SS_MIG_NOTIFIED = 'vault_migrate_notified_job';
  function migClaimNotify(jobId) {
    if (!jobId) return true;
    try {
      if (sessionStorage.getItem(SS_MIG_NOTIFIED) === jobId) return false;
      sessionStorage.setItem(SS_MIG_NOTIFIED, jobId);
    } catch { /* private mode — notify every time rather than never */ }
    return true;
  }

  /* ── Throughput ───────────────────────────────────────────────────────────
     Rate is computed here rather than server-side: the server would have to
     keep a window per client for no benefit, and the poll interval already
     gives a natural sampling rate.

     A rolling window rather than processed/elapsed: the instant rate swings
     wildly (a run of cached files then a run of cold ones), and a number that
     jumps between 200 and 4,000 every second reads as broken. Averaging the
     whole run instead would be stable but wrong, still quoting the fast start
     long after the run has slowed down. Five samples is about five seconds of
     history, which settles the jitter without lying about the present.

     The window resets on a phase change because `processed` counts different
     things in each phase (files while walking, records while matching), so
     carrying samples across the boundary would produce a garbage delta. */

  const MIG_RATE_SAMPLES = 5;
  let migRateWindow = [];
  let migRatePhase = null;

  function migResetRate() { migRateWindow = []; migRatePhase = null; }

  /** @returns {number|null} files per second, or null until it means something */
  function migRate(s) {
    if (s.phase !== migRatePhase) { migRateWindow = []; migRatePhase = s.phase; }
    const now = Date.now();
    const last = migRateWindow[migRateWindow.length - 1];
    if (!last || last.processed !== s.processed) {
      migRateWindow.push({ processed: s.processed, at: now });
      if (migRateWindow.length > MIG_RATE_SAMPLES) migRateWindow.shift();
    }
    if (migRateWindow.length < 2) return null;      // one sample is not a rate
    const a = migRateWindow[0];
    const b = migRateWindow[migRateWindow.length - 1];
    const dt = (b.at - a.at) / 1000;
    const dp = b.processed - a.processed;
    if (dt <= 0 || dp <= 0) return null;
    return Math.round(dp / dt);
  }

  function migRenderProgress(card, s) {
    // An APPLY re-verifies the whole plan server-side before writing, and that
    // re-check walks every candidate again. Showing its count as the move
    // ("checking 600" when only 25 records will change) reads as the wrong
    // thing happening, so before the writing phase an apply shows a quiet
    // preparing state with no counts. The writing phase then counts only the
    // records actually changing.
    const preparing = s.kind === 'apply' && s.phase !== 'writing' && s.phase !== 'done';
    migSetStatus(card, preparing ? 'Preparing the move' : (MIG_PHASES[s.phase] || s.phase));

    const box = card.querySelector('.mig-progress');
    const fill = card.querySelector('.mig-bar-fill');
    const stats = card.querySelector('.mig-bar-stats');
    if (!box || !fill || !stats) return;
    box.style.display = '';

    if (preparing) {
      box.classList.add('is-indeterminate');
      fill.style.width = '';
      stats.textContent = `${migHuman(s.elapsedMs)} elapsed`;
      return;
    }

    const rate = migRate(s);
    const determinate = s.total > 0;
    // The folder walk cannot know its own size until it ends, so it gets a
    // moving bar rather than a fraction of an unknown.
    box.classList.toggle('is-indeterminate', !determinate);
    fill.style.width = determinate
      ? `${Math.max(0, Math.min(100, (s.processed / s.total) * 100)).toFixed(1)}%`
      : '';

    const bits = [];
    if (determinate) bits.push(`${s.processed.toLocaleString()} / ${s.total.toLocaleString()}`);
    else if (s.processed > 0) bits.push(`${s.processed.toLocaleString()} files found`);
    if (rate != null) bits.push(`${rate.toLocaleString()} files/s`);
    bits.push(`${migHuman(s.elapsedMs)} elapsed`);
    // ETA stays hidden until the server has enough of a sample to mean it.
    if (s.etaMs != null) bits.push(`about ${migHuman(s.etaMs)} left`);
    stats.textContent = bits.join(' · ');
  }

  function migHideProgress(card) {
    const box = card.querySelector('.mig-progress');
    if (!box) return;
    box.style.display = 'none';
    box.classList.remove('is-indeterminate');
    const stats = card.querySelector('.mig-bar-stats');
    if (stats) stats.textContent = '';
  }

  /** Put the job's own inputs back into the card — this tab may never have typed them. */
  function migRestoreInputs(s) {
    const set = (id, v) => { const e = document.getElementById(id); if (e && v != null) e.value = v; };
    if (s.mode === 'relink' || s.mode === 'auto') set('migNewRoot', s.inputs.newRoot);
    else { set('migOldPrefix', s.inputs.oldPrefix); set('migNewPrefix', s.inputs.newPrefix); }
  }

  function migStartPolling() {
    if (migPollTimer) return;
    migPollTimer = setInterval(migPollOnce, 1000);
  }

  function migStopPolling() {
    if (migPollTimer) { clearInterval(migPollTimer); migPollTimer = null; }
  }

  async function migFetchJob() {
    try {
      const resp = await fetch('/api/migrate/job');
      if (!resp.ok) return null;
      return await resp.json();
    } catch { return null; }
  }

  async function migPollOnce() {
    const s = await migFetchJob();
    if (!s || s.idle) { migStopPolling(); return; }
    const card = migCardFor(s.mode);
    // Panel closed or re-rendered — stop polling; the job keeps going and the
    // next render re-attaches to it.
    if (!card) { migStopPolling(); return; }
    if (s.running) { migLock(card, true); migRenderProgress(card, s); return; }
    migStopPolling();
    migFinish(card, s.mode, s);
  }

  /** Rebuild this card from whatever the server currently holds. */
  async function migAttach() {
    const s = await migFetchJob();
    if (!s || s.idle) return;
    const card = migCardFor(s.mode);
    if (!card) return;
    // A deep-search job has to be visible to be watched. Expanding is not a
    // preference the user expressed, so it is not persisted: collapsing again
    // is one click, and a hidden running job would be worse than an open panel.
    if (s.mode === 'auto') migSetDeepOpen(true, { persist: false });
    // Modern keeps the forms in dialogs: say on the row that one is running
    // rather than opening a dialog nobody asked for.
    migRowNote(s.running ? s.mode : null);
    migRestoreInputs(s);
    if (s.running) {
      migLock(card, true);
      migRenderProgress(card, s);
      migStartPolling();
    } else {
      migFinish(card, s.mode, s);
    }
  }

  /**
   * A job has landed — render its outcome. Shared by the inline fast path,
   * the poller, and re-attach, so all three produce the identical UI.
   */
  function migRowNote(runningMode) {
    const note = document.getElementById('migRowNote');
    if (!note) return;
    note.hidden = !runningMode;
    note.textContent = runningMode
      ? `${runningMode === 'prefix' ? 'A quick move' : 'A deep search'} is running. Open it to watch.` : '';
  }

  function migFinish(card, mode, s) {
    migRowNote(null);
    // Re-assert the inputs the job actually ran with BEFORE anything reads
    // them. The signature below is computed from these boxes, so if they and
    // the plan ever disagreed, Apply would be armed against the wrong report.
    // Locking the inputs during the run makes that hard; this makes it
    // impossible, and costs one assignment.
    if (s.inputs) migRestoreInputs({ mode, inputs: s.inputs });
    migLock(card, false);
    migHideProgress(card);
    migResetRate();

    if (s.error) {
      migSetStatus(card, s.error, 'mig-bad');
      migState[mode] = null;
      card.querySelector('.mig-apply').disabled = true;
      return;
    }

    card.querySelector('.mig-report').innerHTML = migReportHtml(s.report, s.kind === 'apply');
    migWireReport(card);

    if (s.kind === 'apply') {
      migState[mode] = null;
      migSetStatus(card, `Done: ${settingsFiles(s.applied || 0)} repointed in ${migHuman(s.elapsedMs)}.`, 'mig-good');
      card.querySelector('.mig-apply').disabled = true;

      // The finished summary stays parked server-side for an hour, and this
      // function runs on EVERY render of the section — so without a latch,
      // revisiting the panel re-toasted and re-reloaded the whole library each
      // time. Reloading 16k rows to celebrate a migration that finished twenty
      // minutes ago is pure waste. Latch on the job id (sessionStorage, so it
      // survives the reload the apply itself triggers); the report below still
      // renders every visit, because that is the part worth seeing again.
      if (migClaimNotify(s.jobId)) {
        if (typeof showToast === 'function') showToast(`${settingsFiles(s.applied || 0)} repointed`, { type: 'success' });
        // Every path in memory is now wrong — reload rather than patch.
        if (typeof loadDatabase === 'function') loadDatabase();
        if (typeof window.vaultRefreshMissingBanner === 'function') window.vaultRefreshMissingBanner();
      }
      return;
    }

    const willChange = s.report.counts.rewrite + s.report.counts.absorb;
    const status = willChange > 0
      ? `Preview only, nothing written. ${settingsFiles(willChange)} would move (took ${migHuman(s.elapsedMs)}).`
      : 'Nothing would change.';
    // The signature is taken from the inputs as they now stand, which
    // migRestoreInputs has just set to the ones the job actually ran with.
    migState[mode] = willChange > 0
      ? { signature: JSON.stringify(migInputs(mode)), report: s.report, status } : null;
    migSyncApply(card, mode);
    migSetStatus(card, status, willChange > 0 ? '' : 'mig-bad');
  }

  /* ── The confirm step ─────────────────────────────────────────────────────
     EVERY mode confirms with the inline bar, never the browser's native
     confirm() (which looks foreign, appears under the cursor, and is one
     keypress from accepted). The deep modes earn the full treatment because
     their destinations are GUESSED — from a filename, or in the rename-rescue
     tier from a byte count and nothing else — and applying forgets the old
     paths: the bar's button sits on the OPPOSITE side of the card and is dead
     for a second and a half, so it cannot be reached by accident. Quick move's
     mapping is mechanical (the user typed both halves and every destination
     must already hold the file), so its bar arms instantly. */

  const CONFIRM_DELAY_MS = 1500;

  function migRequestApply(card, mode) {
    const saved = migState[mode];
    if (!saved || saved.signature !== JSON.stringify(migInputs(mode))) {
      migSetStatus(card, 'Preview first.', 'mig-bad');
      return;
    }
    migShowConfirmBar(card, mode, saved.report);
  }

  function migShowConfirmBar(card, mode, report) {
    const bar = card.querySelector('.mig-confirm');
    const c = report.counts;
    const moving = c.rewrite + c.absorb;
    const asides = [];
    const rules = report.rules || [];
    if (rules.length) {
      asides.push(`${settingsPlural(rules.length, 'whole-folder move')} detected, covering ` +
        settingsFiles(rules.reduce((n, r) => n + r.rows, 0)));
    }
    if (c.absorb) asides.push(`${settingsPlural(c.absorb, 'placeholder row')} deleted`);
    if (c.mismatch) asides.push(`${c.mismatch.toLocaleString()} rejected, content differs`);
    if (c.dupesLinked) asides.push(`${settingsPlural(c.dupesLinked, 'look-alike')} grouped as dupes`);
    if (c.ambiguous) asides.push(`${c.ambiguous.toLocaleString()} ambiguous, left alone`);
    if (c.unmatched) asides.push(`${c.unmatched.toLocaleString()} unmatched, left alone`);

    const dest = mode === 'prefix'
      ? `<code>${esc(report.oldPrefix)}</code> to <code>${esc(report.newPrefix)}</code>`
      : `<code>${esc(report.newRoot)}</code>`;
    bar.innerHTML = `
      <div class="mig-confirm-text">
        <b>Repoint ${settingsFiles(moving)}</b> ${mode === 'prefix' ? 'from' : 'to'}
        ${dest}. Their old paths will be forgotten.
        ${asides.length ? `<span class="mig-confirm-aside">${asides.join(' · ')}</span>` : ''}
      </div>
      <div class="mig-confirm-btns">
        <button class="settings-btn mig-confirm-cancel" type="button">Cancel</button>
        <button class="settings-btn mig-confirm-go" type="button" disabled></button>
      </div>`;
    bar.style.display = 'flex';

    // Apply is dead while the bar is up, so a second click on it lands on a
    // disabled control instead of re-opening (or accepting) anything.
    card.querySelector('.mig-apply').disabled = true;

    const go = bar.querySelector('.mig-confirm-go');
    // Quick move's destinations were typed, not guessed, so its bar arms
    // immediately; the guessing modes keep the accident-proof delay.
    const delayMs = mode === 'prefix' ? 0 : CONFIRM_DELAY_MS;
    // Enablement runs off a wall-clock deadline and its OWN timeout, not off
    // counting interval ticks: a browser that has throttled this tab (any
    // background tab does) would otherwise stretch 1.5 seconds into fifteen.
    // The interval only paints the countdown, so throttling it is harmless.
    const deadline = Date.now() + delayMs;
    const label = () => {
      const left = Math.max(0, deadline - Date.now());
      go.textContent = left > 0 ? `Confirm (${(left / 1000).toFixed(1)}s)` : 'Confirm, repoint them';
    };
    label();
    const tick = setInterval(() => {
      label();
      if (Date.now() >= deadline) { clearInterval(tick); bar._migTick = null; }
    }, 100);
    bar._migTick = tick;
    bar._migArm = setTimeout(() => { go.disabled = false; label(); }, delayMs);

    bar.querySelector('.mig-confirm-cancel').addEventListener('click', () => {
      migHideConfirmBar(card, mode);
      migSetStatus(card, migState[mode] ? migState[mode].status : '');
    });
    go.addEventListener('click', () => {
      if (go.disabled) return;
      migHideConfirmBar(card, mode);
      migRun(card, mode, true);
    });
  }

  function migHideConfirmBar(card, mode) {
    const bar = card.querySelector('.mig-confirm');
    if (!bar) return;
    if (bar._migTick) { clearInterval(bar._migTick); bar._migTick = null; }
    if (bar._migArm) { clearTimeout(bar._migArm); bar._migArm = null; }
    bar.style.display = 'none';
    bar.innerHTML = '';
    // Re-derive rather than blanket-enabling: the inputs may have changed.
    card.querySelector('.mig-apply').disabled =
      !migState[mode] || migState[mode].signature !== JSON.stringify(migInputs(mode));
  }

  function migSetStatus(card, text, kind = '') {
    const el = card.querySelector('.mig-status');
    if (!el) return;
    el.textContent = text || '';
    el.className = `mig-status${kind ? ' ' + kind : ''}`;
  }

  async function migRun(card, mode, isApply) {
    const inputs = migInputs(mode);
    const signature = JSON.stringify(inputs);

    // The confirm step happens in migRequestApply; this is the last line of
    // defence in case anything reaches here without one.
    if (isApply) {
      const saved = migState[mode];
      if (!saved || saved.signature !== signature) {
        migSetStatus(card, 'Preview first.', 'mig-bad');
        return;
      }
    } else {
      migHideConfirmBar(card, mode);
    }

    migLock(card, true);
    migSetStatus(card, isApply ? 'Applying…' : 'Scanning…');

    try {
      const resp = await fetch(isApply ? '/api/migrate/apply' : '/api/migrate/preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(inputs),
      });
      const data = await resp.json().catch(() => ({}));

      // Another tab (or an earlier click) already owns the slot. Refusing and
      // stopping there would leave this tab blind to a run it can perfectly
      // well watch — so say so, then attach to it.
      if (resp.status === 409 && data.jobId) {
        migSetStatus(card, `${data.error || 'A migrate is already running'}. Progress is shown here.`);
        migAttach();
        return;
      }

      if (!resp.ok) {
        migSetStatus(card, data.error || `HTTP ${resp.status}`, 'mig-bad');
        migState[mode] = null;
        migLock(card, false);
        card.querySelector('.mig-apply').disabled = true;
        return;
      }

      // Small library: the server finished inside its grace window and handed
      // back the report directly. Same rendering path as everything else.
      if (data.done) {
        migFinish(card, mode, {
          kind: isApply ? 'apply' : 'preview', inputs, jobId: data.jobId,
          report: data.report, applied: data.applied,
          elapsedMs: data.elapsedMs || 0, error: null,
        });
        return;
      }

      // Still going — the poller owns the card from here.
      migResetRate();
      migRenderProgress(card, { kind: isApply ? 'apply' : 'preview', phase: 'starting', processed: 0, total: 0, elapsedMs: 0, etaMs: null });
      migStartPolling();
    } catch (err) {
      migSetStatus(card, err.message, 'mig-bad');
      migLock(card, false);
      migSyncApply(card, mode);
    }
  }

  /** "Show in library" — hand the leftover ids to the grid and get out of the way. */
  function migWireReport(card) {
    const btn = card.querySelector('.mig-show-left');
    if (!btn) return;
    btn.addEventListener('click', () => {
      let ids = [];
      try { ids = JSON.parse(btn.dataset.ids || '[]'); } catch {}
      if (typeof window.vaultShowMediaIds !== 'function') {
        if (typeof showToast === 'function') showToast('Could not show those files in the library.', { type: 'error' });
        return;
      }
      closeModal();
      window.vaultShowMediaIds(ids, btn.dataset.label);
    });
  }

  function migReportHtml(report, applied) {
    const c = report.counts;
    const tile = (label, n, cls = '') =>
      `<div class="mig-stat ${cls}${n ? '' : ' is-zero'}">
         <span class="mig-stat-n">${n.toLocaleString()}</span>
         <span class="mig-stat-l">${label}</span>
       </div>`;

    const stats = [
      tile(applied ? 'repointed' : 'would repoint', c.rewrite, 'mig-good-stat'),
      tile('stubs absorbed', c.absorb, 'mig-good-stat'),
      tile(report.mode === 'relink' ? 'vanished' : 'missing at destination', c.missing, 'mig-warn-stat'),
      tile('conflicts', c.conflict, 'mig-warn-stat'),
      ...(report.mode !== 'prefix' ? [
        tile('content mismatch', c.mismatch || 0, 'mig-warn-stat'),
        tile('ambiguous', c.ambiguous, 'mig-warn-stat'),
        tile('no match', c.unmatched, 'mig-warn-stat'),
        tile(applied ? 'look-alikes grouped' : 'look-alikes to group', c.dupesLinked || 0, 'mig-good-stat'),
      ] : []),
    ].join('');

    // Auto mode works out whole-folder moves for itself. Showing them is the
    // difference between "trust me, 40,000 things happened" and "this folder
    // is now that folder, here is how many records that covers".
    const rules = report.rules || [];
    const moves = rules.length ? `
      <div class="mig-moves">
        <div class="mig-moves-title">${applied ? 'Moves applied' : 'Moves discovered'}</div>
        ${rules.map(r => `
          <div class="mig-move">
            <code>${esc(r.oldPrefix)}</code>
            <span class="mig-arrow">-&gt;</span>
            <code>${esc(r.newPrefix)}</code>
            <span class="mig-why">${settingsFiles(r.rows)}, ${r.verified.toLocaleString()} of ${r.sampled.toLocaleString()} sampled files checked against their contents</span>
          </div>`).join('')}
      </div>` : '';

    // The set that did NOT move is the one the user has to deal with by hand,
    // and no search term describes it, so hand the grid the ids directly.
    const left = report.notMigrated;
    const notMigrated = (left && left.total) ? `
      <div class="mig-leftovers">
        <span>${settingsFiles(left.total)} ${applied ? 'did not move' : 'would not move'}. They keep everything and were not touched.</span>
        <button class="settings-btn mig-show-left" type="button"
          data-ids="${esc(JSON.stringify(left.ids))}"
          data-label="files that did not move">Show in library</button>
        ${left.capped ? `<span class="settings-note">Only the first ${left.ids.length.toLocaleString()} can be listed.</span>` : ''}
      </div>` : '';

    // Only the problem buckets get a detail list — "here are 40,000 paths that
    // worked" is noise, and the ones left behind are what needs a decision.
    const detail = (title, bucket, fmt) => {
      if (!bucket || !bucket.total) return '';
      return `
        <details class="mig-details">
          <summary>${title} (${bucket.total.toLocaleString()})</summary>
          <ul class="mig-list">
            ${bucket.shown.map(fmt).join('')}
            ${bucket.more ? `<li class="mig-more">… and ${bucket.more.toLocaleString()} more</li>` : ''}
          </ul>
        </details>`;
    };

    const arrow = (it) => `<li><code>${esc(it.from)}</code><span class="mig-arrow">→</span><code>${esc(it.to)}</code></li>`;

    return `
      <div class="mig-stats">${stats}</div>
      ${moves}
      ${notMigrated}
      ${detail('Rejected: same name or size, different content', report.mismatch, (it) => `
        <li><code>${esc(it.from)}</code><span class="mig-arrow">≠</span><code>${esc(it.to)}</code>
          <span class="mig-why">${esc(it.reason)}</span></li>`)}
      ${detail(report.mode === 'relink' ? 'Vanished between scan and check' : 'No file at the destination',
        report.missing, arrow)}
      ${detail('Conflicts: another record already owns that path', report.conflict, (it) => `
        <li><code>${esc(it.from)}</code><span class="mig-arrow">→</span><code>${esc(it.to)}</code>
          <span class="mig-why">held by record #${esc(it.occupantId ?? '?')}, ${esc(it.reason)}</span></li>`)}
      ${detail('Ambiguous: more than one file matches', report.ambiguous, (it) => `
        <li><code>${esc(it.from)}</code>
          <span class="mig-why">${it.candidateCount} candidates: ${it.candidates.map(p => `<code>${esc(p)}</code>`).join(', ')}</span></li>`)}
      ${detail('No match found under that folder', report.unmatched, (it) => `<li><code>${esc(it.from)}</code></li>`)}
      ${detail(applied ? 'Repointed' : 'Would be repointed', report.rewrite, arrow)}
      ${detail(applied ? 'Placeholders absorbed' : 'Placeholders that would be absorbed', report.absorb, arrow)}
    `;
  }

  /* ── "N files missing from disk" banner ───────────────────────────────────
     Lives here rather than with the library loader because everything it does
     is point at the panel above. The count comes from a cached, chunked
     server-side check (GET /api/library/missing-count) so a big library never
     stalls the viewer for it; the first answer usually says "computing", hence
     the short poll. Dismissal is per-session — a user who moved their library
     and hasn't fixed it yet should be reminded next launch. */

  const MISSING_THRESHOLD = 10;
  const SS_DISMISSED = 'vault_missing_banner_dismissed';

  function missingBannerDismissed() {
    try { return sessionStorage.getItem(SS_DISMISSED) === '1'; } catch { return false; }
  }

  function renderMissingBanner(count, total) {
    const host = document.getElementById('missingFilesBanner');
    if (!host) return;
    if (count < MISSING_THRESHOLD || missingBannerDismissed()) {
      host.style.display = 'none';
      host.innerHTML = '';
      return;
    }
    host.style.display = '';
    // Modern: a warning line icon and the close icon (css/settings.css); Classic keeps its strip.
    const warnIc = typeof vaultIcon === 'function' ? vaultIcon('alert') : '';
    const x = typeof vaultIconSwap === 'function' ? vaultIconSwap('×', 'close') : '&times;';
    host.innerHTML = `
      ${warnIc ? `<span class="missing-banner-ic modern-only">${warnIc}</span>` : ''}
      <span class="missing-banner-text">
        <b>${count.toLocaleString()}</b> of ${total.toLocaleString()} files are missing from disk. Did your library move?
      </span>
      <button type="button" class="missing-banner-fix" id="missingBannerFix">Fix paths…</button>
      <button type="button" class="missing-banner-close" id="missingBannerClose" title="Hide for now" aria-label="Hide this notice">${x}</button>`;
    host.querySelector('#missingBannerFix').addEventListener('click', () => openModal('library'));
    host.querySelector('#missingBannerClose').addEventListener('click', () => {
      try { sessionStorage.setItem(SS_DISMISSED, '1'); } catch {}
      host.style.display = 'none';
      host.innerHTML = '';
    });
  }

  let _missingPolls = 0;
  async function checkMissingFiles(refresh) {
    if (missingBannerDismissed()) return;
    try {
      const resp = await fetch('/api/library/missing-count' + (refresh ? '?refresh=1' : ''));
      if (!resp.ok) return;                       // 423 locked, or an older server
      const info = await resp.json();
      // A stale count is one taken before something just moved the files —
      // wait for the fresh walk instead of flashing a wrong number.
      if (info.count !== null && !info.stale) renderMissingBanner(info.count, info.total);
      // The first request only kicks the walk off; give it a few seconds to
      // land rather than making the user reload. Bounded so a huge library
      // that is still counting doesn't poll forever.
      if (info.computing && _missingPolls < 20) {
        _missingPolls++;
        setTimeout(() => checkMissingFiles(false), 1500);
      }
    } catch { /* server unreachable — no banner, no noise */ }
  }

  window.vaultRefreshMissingBanner = function () {
    _missingPolls = 0;
    checkMissingFiles(true);
  };

  /* ── Section: Seed packs ─────────────────────────────────────────────────── */

  /* Seed packs are imported in the Editor. While the Editor tab is hidden
     the button goes and a line says how to get it back. */
  const editorTabHidden = () => cleanHiddenTabs(settings.hiddenTabs).includes('editor');
  const SEEDPACKS_HIDDEN_NOTE = '<p class="settings-note" data-seedpacks-hidden>Seed packs open in the Editor, and the Editor tab is hidden. Show it again in General, under Tabs.</p>';

  function RENDERERS_seedpacks() {
    const editorHidden = editorTabHidden();
    if (settingsIsModern()) {
      return settingsCardHtml({ title: 'Song seed packs', sfind: 'seedpacks', body: settingsRowHtml({
        title: 'Song seed packs',
        desc: 'Song fingerprints without the audio. Import one to name the songs in your files.',
        control: editorHidden ? '' : '<button class="settings-btn settings-btn-quiet" id="settingsOpenSeedpacks" type="button">Open in the Editor</button>',
      }) + (editorHidden ? SEEDPACKS_HIDDEN_NOTE : '') + `
        <p class="settings-note">A seed pack (for example <code>vault-songseed.json</code>) adds songs and their
        reference fingerprints straight to your library, with no MP3s needed on disk. Files you already
        fingerprinted are checked against just the new songs. Nothing is fetched for you: you download and
        pick the pack yourself, and importing an updated pack only adds what is new.</p>` });
    }
    return `
      <h3 class="settings-h" data-sfind="seedpacks">Song seed packs</h3>
      <p>A seed pack (eg <code>vault-songseed.json</code>) is a portable bundle of song <b>reference fingerprints</b>, no audio inside. Importing one lands the songs and their fingerprints straight in your database without needing the MP3s on disk, and every already-fingerprinted file is rescanned against just the new references.</p>
      <p>It's strictly a manual pull: you download and pick the pack yourself, nothing auto-fetches. Re-importing is idempotent, so updated packs only add what's new.</p>
      ${editorHidden
        ? SEEDPACKS_HIDDEN_NOTE.replace('General, under Tabs', 'Settings, under Tabs')
        : '<button class="settings-btn" id="settingsOpenSeedpacks">Open seed packs in Editor</button>'}
    `;
  }

  function wireSeedpacksSection() {
    const btn = document.getElementById('settingsOpenSeedpacks');
    if (!btn) return;
    btn.addEventListener('click', () => {
      if (window.vaultTabBlocked?.('editor')) return;
      closeModal();
      if (typeof switchTab === 'function') switchTab('editor');
      if (typeof editorOpenSeedPacks === 'function') editorOpenSeedPacks();
    });
  }

  /* ── Section: Move to Cove ───────────────────────────────────────────────
     Four cards worked top to bottom: connect, get your files into Cove,
     preview, move. Everything runs on the server as one background job at a
     time (server/cove-routes.js), so closing Settings does not stop it;
     reopening the tab picks the job up again. A scan that completes starts
     the preview by itself, on the server.

     Step 2 lists the top-most folders Vault's media lives in and which of
     them Cove's library has. "Add N folders and scan" adds the missing ones
     to Cove's library settings and scans just those; "Only scan" scans the
     folders Cove already has. Preview stays disabled until Check connection
     succeeded; Move stays disabled until the server says a preview with the
     current address, folders and token finished. The server enforces that
     too; the buttons only mirror it.

     The token is sent once and kept in the server's memory only. The page
     never gets it back: the field is emptied after saving and only "a token
     is set" is shown. */

  const COVE_PHASES = {
    'reading Cove': 'Reading Cove', matching: 'Matching', 'updating items': 'Updating items', collections: 'Collections',
    'adding folders': 'Adding folders to Cove', 'starting scan': 'Starting the scan',
  };
  const COVE_PILLS = {
    in: ['in', 'in Cove'], add: ['add', 'will add'], missing: ['see', 'missing'], empty: ['see', 'nothing found'], overlap: ['see', 'partly in Cove'],
    root: ['see', 'drive root'],
  };
  const COVE_FOLDER_ROWS = 12;
  const SS_COVE_NOTIFIED = 'vault_cove_notified_job';

  let covePollTimer = null;
  let coveWatchTimer = null;
  // The last Check connection answer, kept for this page session so a tab
  // switch does not ask again. Cleared when the address or token changes.
  let coveCheck = null;
  let coveSettings = null;
  let coveLastStatus = null;
  let coveFolders = null;           // GET /api/cove/folders answer
  let coveFoldersAll = false;       // "Show all N" pressed
  let coveSeenScanEnd = null;       // finishedAt of the last scan the folder list was refreshed for
  let coveHiddenJob = null;         // "Start over": results of this job stay off the page
  let coveRateWindow = [];

  const nf = (n) => (Number(n) || 0).toLocaleString();

  function RENDERERS_cove() {
    return `
      <h3 class="settings-h">Move to Cove</h3>
      <p class="settings-note">Start Cove, then work down this page. Vault adds your folders to Cove, waits for Cove to find your files, then copies your tags, AI details, ratings, favorites, notes and collections over. Your files stay where they are, and nothing in Vault changes.</p>

      <div class="mig-card" id="coveConnectCard">
        <div class="mig-card-title">1. Connect to Cove</div>
        <label class="mig-field">
          <span class="mig-field-label">Cove address</span>
          <input type="text" id="coveUrl" class="mig-input" spellcheck="false" autocomplete="off" placeholder="http://127.0.0.1:5073">
        </label>
        <button type="button" class="mig-expander" id="coveLoginToggle" aria-expanded="false" aria-controls="coveLoginBody">
          <span class="mig-chev">&#9656;</span><span>Cove has login turned on</span>
        </button>
        <div class="cove-fold" id="coveLoginBody" hidden>
          <label class="mig-field">
            <span class="mig-field-label">API token (Cove: Settings, Security &amp; access, API tokens)</span>
            <input type="password" id="coveToken" class="mig-input" spellcheck="false" autocomplete="off" placeholder="Paste the token here">
          </label>
          <p class="cove-token-state" id="coveTokenState" hidden>A token is set for this session. It is never saved to disk.
            <button type="button" class="settings-link" id="coveTokenForget">Forget it</button></p>
        </div>
        <div class="mig-actions">
          <button class="settings-btn" type="button" id="coveCheckBtn">Check connection</button>
          <span class="mig-status" id="coveCheckStatus">Not checked yet</span>
        </div>
      </div>

      <div class="mig-card" id="coveFilesCard">
        <div class="mig-card-title">2. Get your files into Cove</div>
        <p class="settings-note" id="coveFilesBlurb">Connect first. Vault then checks which of its folders Cove already has.</p>
        <p class="cove-step-done" id="coveFilesDone" hidden></p>
        <div class="cove-folders" id="coveFolderList" hidden></div>
        <button type="button" class="settings-link cove-show" id="coveFoldersAll" hidden></button>
        <button type="button" class="mig-expander" id="coveMapToggle" aria-expanded="false" aria-controls="coveMapBody">
          <span class="mig-chev">&#9656;</span><span>Cove sees my folders under a different path</span>
        </button>
        <div class="cove-fold" id="coveMapBody" hidden>
          <div id="coveMapRows"></div>
          <button type="button" class="settings-link cove-add" id="coveMapAdd">+ add another folder</button>
        </div>
        <div class="cove-choices" id="coveChoices" hidden>
          <span class="mig-field-label">While scanning, Cove should also make</span>
          <label class="cove-choice"><input type="radio" name="coveGenerate" value="covers" checked><span><b>Covers only</b> (fast). Cove can make previews and sprites later from its own Tasks page.</span></label>
          <label class="cove-choice"><input type="radio" name="coveGenerate" value="all"><span><b>Covers, previews, sprites and fingerprints</b> (much slower: can take hours on a large library, but Cove is fully ready afterwards).</span></label>
        </div>
        <p class="mig-status cove-warn" id="coveFilesPerm" hidden></p>
        <div class="mig-actions" id="coveScanActions" hidden>
          <button class="settings-btn" type="button" id="coveAddScanBtn" hidden></button>
          <button class="settings-link cove-only" type="button" id="coveOnlyScanBtn" hidden>Only scan, don't add folders</button>
          <button class="settings-btn mig-apply cove-stop" type="button" data-cove-stop="scan" hidden>Stop scan</button>
          <span class="mig-status" id="coveScanStatus"></span>
        </div>
        <div class="mig-progress" data-cove-progress="scan" hidden>
          <div class="mig-bar"><div class="mig-bar-fill"></div></div>
          <div class="mig-bar-stats cove-stats"><span></span><span></span></div>
          <p class="cove-hint">You can close Settings. The preview starts by itself when the scan is done.</p>
        </div>
      </div>

      <div class="mig-card" id="covePreviewCard">
        <div class="mig-card-title">3. Preview</div>
        <p class="settings-note">What would change in Cove. Nothing is written yet.</p>
        <div class="cove-notice" id="coveEncNotice" hidden>Your Vault library is password protected. Cove stores this information without encryption.</div>
        <div class="mig-actions">
          <button class="settings-btn" type="button" id="covePreviewBtn" disabled>Preview</button>
          <button class="settings-btn mig-apply cove-stop" type="button" data-cove-stop="preview" hidden>Stop</button>
          <span class="mig-status" id="covePreviewStatus">Runs by itself after the scan</span>
        </div>
        <div class="mig-progress" data-cove-progress="preview" hidden>
          <div class="mig-bar"><div class="mig-bar-fill"></div></div>
          <div class="mig-bar-stats cove-stats"><span></span><span></span></div>
        </div>
        <div id="covePreviewResult"></div>
      </div>

      <div class="mig-card" id="coveMoveCard">
        <div class="mig-card-title">4. Move</div>
        <p class="settings-note">Adds to Cove only. It never deletes or overwrites what you already set in Cove, and running it again is safe.</p>
        <div class="mig-actions">
          <button class="settings-btn mig-apply" type="button" id="coveMoveBtn" disabled>Move to Cove</button>
          <button class="settings-btn mig-apply cove-stop" type="button" data-cove-stop="move" hidden>Stop</button>
          <span class="mig-status" id="coveMoveStatus">Run a preview first</span>
        </div>
        <div class="mig-progress" data-cove-progress="move" hidden>
          <div class="mig-bar"><div class="mig-bar-fill"></div></div>
          <div class="mig-bar-stats cove-stats"><span></span><span></span></div>
          <p class="cove-hint">You can close Settings. The move keeps running and a notice shows when it finishes.</p>
        </div>
        <div id="coveMoveResult"></div>
      </div>
    `;
  }

  async function coveFetch(method, url, body, { background = false } = {}) {
    try {
      const headers = {};
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (background) headers['X-Vault-Background'] = '1';
      const r = await fetch(url, { method, headers, cache: 'no-store', body: body === undefined ? undefined : JSON.stringify(body) });
      const data = await r.json().catch(() => ({}));
      return { ok: r.ok, status: r.status, data };
    } catch {
      return { ok: false, status: 0, data: { error: 'Vault did not answer. Is it still running?' } };
    }
  }

  function coveEl(id) { return document.getElementById(id); }

  function coveSetFold(toggleId, bodyId, open) {
    const t = coveEl(toggleId);
    const b = coveEl(bodyId);
    if (!t || !b) return;
    b.hidden = !open;
    t.setAttribute('aria-expanded', String(!!open));
    t.classList.toggle('is-open', !!open);
    const chev = t.querySelector('.mig-chev');
    if (chev) chev.innerHTML = open ? '&#9662;' : '&#9656;';
  }

  function coveStatusLine(id, text, kind = '') {
    const el = coveEl(id);
    if (!el) return;
    el.textContent = text || '';
    el.className = `mig-status${kind ? ' ' + kind : ''}`;
  }

  function coveMapRowHtml(m) {
    return `
      <div class="cove-map-row">
        <input type="text" class="mig-input" data-cove-map="from" aria-label="Vault folder" placeholder="Vault folder, for example ${esc(settingsPlatformWords().examplePathNew)}"
               spellcheck="false" autocomplete="off" value="${esc(m.from)}">
        <span class="mig-field-label">is</span>
        <input type="text" class="mig-input" data-cove-map="to" aria-label="Cove folder" placeholder="Cove folder, for example /media"
               spellcheck="false" autocomplete="off" value="${esc(m.to)}">
      </div>`;
  }

  function coveRenderMaps(maps) {
    const host = coveEl('coveMapRows');
    if (!host) return;
    const rows = maps.length ? maps : [{ from: '', to: '' }];
    host.innerHTML = rows.map(coveMapRowHtml).join('');
  }

  function coveReadMaps() {
    return [...document.querySelectorAll('#coveMapRows .cove-map-row')].map(row => ({
      from: row.querySelector('[data-cove-map="from"]').value.trim(),
      to: row.querySelector('[data-cove-map="to"]').value.trim(),
    })).filter(m => m.from || m.to);
  }

  function coveRenderTokenState() {
    const has = !!(coveSettings && coveSettings.hasToken);
    const st = coveEl('coveTokenState');
    if (st) st.hidden = !has;
    const input = coveEl('coveToken');
    if (input) input.placeholder = has ? 'Paste a new token to replace it' : 'Paste the token here';
  }

  function coveRenderSettings() {
    if (!coveSettings) return;
    const url = coveEl('coveUrl');
    if (url) url.value = coveSettings.url;
    coveRenderMaps(coveSettings.maps || []);
    if ((coveSettings.maps || []).length) coveSetFold('coveMapToggle', 'coveMapBody', true);
    if (coveSettings.hasToken) coveSetFold('coveLoginToggle', 'coveLoginBody', true);
    coveRenderTokenState();
    const enc = coveEl('coveEncNotice');
    if (enc) enc.hidden = !coveSettings.encrypted;
  }

  /** Save the settings. Returns false (and says why) when the server refused. */
  async function coveSave(patch, statusId) {
    const r = await coveFetch('PUT', '/api/cove/settings', patch);
    if (!r.ok) {
      coveStatusLine(statusId, r.data.error || 'Could not save that.', 'mig-bad');
      return false;
    }
    coveSettings = r.data;
    return true;
  }

  const coveConnected = () => !!(coveCheck && coveCheck.ok);

  function coveRenderCheck() {
    const st = coveEl('coveCheckStatus');
    if (!st) return;
    if (!coveCheck) { coveStatusLine('coveCheckStatus', 'Not checked yet'); return; }
    if (!coveCheck.ok) { coveStatusLine('coveCheckStatus', `⚠ ${coveCheck.error}`, 'mig-bad'); return; }
    st.className = 'mig-status';
    st.innerHTML = `<span class="cove-conn"><span class="cove-dot"></span><span>${esc(
      `Connected to Cove${coveCheck.version ? ' ' + coveCheck.version : ''}`)}</span></span>`;
  }

  async function coveRunCheck() {
    const btn = coveEl('coveCheckBtn');
    if (btn) btn.disabled = true;
    coveStatusLine('coveCheckStatus', 'Checking…');
    const r = await coveFetch('POST', '/api/cove/check');
    if (btn) btn.disabled = false;
    coveCheck = r.ok ? r.data : { ok: false, error: r.data.error || 'Could not check the connection.' };
    // Login is on and no token yet: open the token field so the next step is in view.
    if (!r.ok && r.data.authEnabled) coveSetFold('coveLoginToggle', 'coveLoginBody', true);
    coveRenderCheck();
    coveSyncButtons();
    if (coveConnected()) await coveLoadFolders();
    else { coveFolders = null; coveRenderFolders(); }
  }

  /* ── Step 2: folders ── */

  async function coveLoadFolders() {
    if (!coveConnected()) return;
    const r = await coveFetch('GET', '/api/cove/folders');
    if (!coveEl('coveFilesCard')) return;
    coveFolders = r.ok ? r.data : { error: r.data.error || 'Could not compare the folders with Cove.' };
    coveRenderFolders();
  }

  function coveFolderRowHtml(row) {
    const [cls, label] = COVE_PILLS[row.state] || ['see', row.state];
    const path = row.mapped ? `${row.vaultPath} (Cove: ${row.covePath})` : row.vaultPath;
    return `<div class="cove-frow"><span class="cove-pill ${cls}">${esc(label)}</span><span class="cove-fpath">${esc(path)}</span>`
      + `<span class="cove-fcount">${esc(`${nf(row.items)} item${row.items === 1 ? '' : 's'}`)}</span>`
      + (row.note ? `<span class="cove-fnote">${esc(row.note)}</span>` : '') + '</div>';
  }

  /** The step-2 card from the folder list and the job state. */
  function coveRenderFolders() {
    const blurb = coveEl('coveFilesBlurb');
    if (!blurb) return;
    const list = coveEl('coveFolderList');
    const all = coveEl('coveFoldersAll');
    const doneLine = coveEl('coveFilesDone');
    const choices = coveEl('coveChoices');
    const actions = coveEl('coveScanActions');
    const perm = coveEl('coveFilesPerm');
    const addBtn = coveEl('coveAddScanBtn');
    const onlyBtn = coveEl('coveOnlyScanBtn');
    const f = coveFolders;
    const hideAll = () => { list.hidden = true; all.hidden = true; choices.hidden = true; actions.hidden = true; perm.hidden = true; doneLine.hidden = true; };
    if (!coveConnected() || !f) {
      hideAll();
      blurb.hidden = false;
      blurb.textContent = 'Connect first. Vault then checks which of its folders Cove already has.';
      return;
    }
    if (f.error) {
      hideAll();
      blurb.hidden = false;
      blurb.textContent = `⚠ ${f.error}`;
      return;
    }
    const rows = f.rows || [];
    const count = (st) => rows.filter(r => r.state === st).length;
    const inCove = count('in') + count('empty');
    const toAdd = count('add');
    const s = coveLastStatus;
    const running = coveRunning(s);

    // After a completed scan and its preview: one line says how it went.
    const scan = s && s.lastScan;
    const scanDone = scan && scan.state === 'done' && s.mode === 'preview' && s.state === 'done' && s.summary && s.jobId !== coveHiddenJob;
    if (scanDone && !toAdd) {
      const sum = s.summary;
      const eligible = sum.vault.byKind.video + sum.vault.byKind.image + sum.vault.byKind.audio;
      const matched = sum.matched.byKind.video + sum.matched.byKind.image + sum.matched.byKind.audio;
      doneLine.textContent = `✓ ${rows.length === 1 ? 'Your folder is' : rows.length === 2 ? 'Both folders are' : `All ${nf(inCove)} folders are`} in Cove and scanned. Cove found ${nf(matched)} of your ${nf(eligible)} items.`;
      doneLine.hidden = !(inCove === rows.length);
    } else {
      doneLine.hidden = true;
    }

    if (!rows.length) {
      blurb.textContent = 'Vault has no videos, images or audio to move yet.';
    } else if (toAdd) {
      blurb.textContent = `Your Vault media is in ${nf(rows.length)} folder${rows.length === 1 ? '' : 's'}. `
        + (inCove ? `Cove already has ${nf(inCove)}. ` : '')
        + `${nf(toAdd)} folder${toAdd === 1 ? '' : 's'} will be added to Cove's library and scanned.`;
    } else if (inCove === rows.length) {
      blurb.textContent = `Your Vault media is in ${nf(rows.length)} folder${rows.length === 1 ? '' : 's'}, and Cove has ${rows.length === 1 ? 'it' : 'all of them'}. `
        + 'If Cove has already scanned them, go straight to the preview.';
    } else {
      blurb.textContent = `Your Vault media is in ${nf(rows.length)} folder${rows.length === 1 ? '' : 's'}. Cove has ${nf(inCove)} of them.`;
    }
    blurb.hidden = !!(scanDone && !doneLine.hidden);

    const shown = coveFoldersAll ? rows : rows.slice(0, COVE_FOLDER_ROWS);
    list.innerHTML = shown.map(coveFolderRowHtml).join('');
    list.hidden = !rows.length;
    all.hidden = rows.length <= COVE_FOLDER_ROWS || coveFoldersAll;
    all.textContent = `Show all ${nf(rows.length)}`;

    const scanable = inCove + count('overlap');
    const notes = [];
    if (toAdd && !f.canAddFolders) {
      notes.push('Cove does not let Vault change its library folders (the token needs the system.settings.write permission). Add the folders in Cove\'s Settings yourself, then use "Only scan".');
    }
    if (!f.canScan) {
      notes.push('Cove does not let Vault start a scan (the token needs the library.scan permission). Start a scan from Cove\'s Tasks page, then press Preview.');
    }
    perm.textContent = notes.join(' ');
    perm.hidden = !notes.length;

    addBtn.hidden = !(f.canScan && toAdd && f.canAddFolders);
    addBtn.textContent = `Add ${nf(toAdd)} folder${toAdd === 1 ? '' : 's'} and scan`;
    onlyBtn.hidden = !(f.canScan && scanable);
    onlyBtn.textContent = !addBtn.hidden ? 'Only scan, don\'t add folders' : (scanDone ? 'Scan again' : 'Scan these folders');
    onlyBtn.className = !addBtn.hidden ? 'settings-link cove-only' : 'settings-btn cove-only';
    const anyButton = !addBtn.hidden || !onlyBtn.hidden;
    choices.hidden = !anyButton || !!(scanDone && !toAdd && !running);
    // The row is only there when it has something to show: a button, the Stop button or a message.
    const scanLine = coveEl('coveScanStatus');
    actions.hidden = !anyButton && !running && !(scanLine && scanLine.textContent);
    coveSyncButtons();
  }

  async function coveStartScan(addFolders) {
    const generate = document.querySelector('input[name="coveGenerate"]:checked')?.value === 'all' ? 'all' : 'covers';
    coveStatusLine('coveScanStatus', addFolders ? 'Adding the folders to Cove…' : 'Starting the scan…');
    coveRateWindow = [];
    const r = await coveFetch('POST', '/api/cove/scan', { addFolders, generate });
    const st = await coveFetch('GET', '/api/cove/status');
    if (st.ok) coveApply(st.data);
    if (!r.ok) coveStatusLine('coveScanStatus', `⚠ ${r.data.error || 'Could not start the scan.'}`, 'mig-bad');
    if (coveRunning(coveLastStatus)) coveStartPoll();
  }

  function coveRunning(s) { return !!(s && s.state === 'running'); }

  function coveSyncButtons() {
    const s = coveLastStatus;
    const running = coveRunning(s);
    const connected = coveConnected();
    const prev = coveEl('covePreviewBtn');
    const move = coveEl('coveMoveBtn');
    const previewed = !!(s && s.mode === 'preview' && s.summary && s.jobId !== coveHiddenJob);
    if (prev) {
      prev.disabled = running || !connected;
      prev.textContent = previewed || (s && s.mode === 'move' && s.jobId !== coveHiddenJob) ? 'Preview again' : 'Preview';
    }
    if (move) move.disabled = running || !(s && s.canMove);
    // A scan the token can't cancel in Cove gets no Stop button (it would only stop Vault watching).
    const stoppable = (m) => m !== 'scan' || !(s.scan && s.scan.canStop === false);
    document.querySelectorAll('[data-cove-stop]').forEach(b => { b.hidden = !(running && s.mode === b.dataset.coveStop && stoppable(s.mode)); });
    for (const id of ['coveAddScanBtn', 'coveOnlyScanBtn']) { const b = coveEl(id); if (b) b.disabled = running; }
    document.querySelectorAll('input[name="coveGenerate"]').forEach(i => { i.disabled = running; });
    // Inputs are frozen while a job runs: the server refuses changes then anyway.
    document.querySelectorAll('#coveConnectCard .mig-input, #coveMapBody .mig-input').forEach(i => { i.disabled = running; });
    const add = coveEl('coveMapAdd');
    if (add) add.disabled = running;
    const check = coveEl('coveCheckBtn');
    if (check) check.disabled = running;
    // Later steps stay dim until the earlier ones are done.
    coveEl('coveFilesCard')?.classList.toggle('cove-dim', !connected);
    const scanning = running && s.mode === 'scan';
    coveEl('covePreviewCard')?.classList.toggle('cove-dim', !connected || scanning);
    coveEl('coveMoveCard')?.classList.toggle('cove-dim', !connected || scanning);
    if (running) return;
    const prevLine = coveEl('covePreviewStatus');
    if (prevLine && !previewed && !(s && s.mode === 'preview' && s.state !== 'idle' && s.jobId !== coveHiddenJob)) {
      coveStatusLine('covePreviewStatus', connected ? 'Runs by itself after the scan' : 'Connect first');
    }
    const moveLine = coveEl('coveMoveStatus');
    if (moveLine && !(s && s.canMove) && !(s && s.mode === 'move' && s.state !== 'idle' && s.jobId !== coveHiddenJob)) {
      coveStatusLine('coveMoveStatus', 'Run a preview first');
    } else if (moveLine && moveLine.textContent === 'Run a preview first') {
      coveStatusLine('coveMoveStatus', '');
    }
  }

  function coveRate(s) {
    if (s.phase !== 'updating items') { coveRateWindow = []; return null; }
    const last = coveRateWindow[coveRateWindow.length - 1];
    if (!last || last.done !== s.done) {
      coveRateWindow.push({ done: s.done, at: Date.now() });
      if (coveRateWindow.length > MIG_RATE_SAMPLES) coveRateWindow.shift();
    }
    if (coveRateWindow.length < 2) return null;
    const a = coveRateWindow[0];
    const b = coveRateWindow[coveRateWindow.length - 1];
    const dt = (b.at - a.at) / 1000;
    const dp = b.done - a.done;
    if (dt <= 0 || dp <= 0) return null;
    return dp / dt;
  }

  const coveStatusIdFor = (mode) => (mode === 'move' ? 'coveMoveStatus' : mode === 'scan' ? 'coveScanStatus' : 'covePreviewStatus');

  function coveRenderProgress(s) {
    document.querySelectorAll('[data-cove-progress]').forEach(box => {
      const mine = coveRunning(s) && box.dataset.coveProgress === s.mode;
      box.hidden = !mine;
      if (!mine) { box.classList.remove('is-indeterminate'); return; }
      const determinate = s.total > 0;
      box.classList.toggle('is-indeterminate', !determinate);
      const fill = box.querySelector('.mig-bar-fill');
      if (fill) fill.style.width = determinate ? `${Math.max(0, Math.min(100, (s.done / s.total) * 100)).toFixed(1)}%` : '';
      const [left, right] = box.querySelectorAll('.cove-stats span');
      const bits = [];
      if (s.mode === 'scan') {
        const scan = s.scan || {};
        let label = COVE_PHASES[s.phase] || 'Starting the scan';
        if (s.phase === 'scanning') label = scan.coveStatus === 'pending' ? 'Waiting for Cove to start the scan' : 'Cove is scanning';
        if (left) left.textContent = determinate && s.phase === 'scanning' ? `${label} · ${nf(s.done)} of ${nf(s.total)} files` : label;
        if (scan.etaSeconds != null && scan.etaSeconds > 0) bits.push(`about ${migHuman(scan.etaSeconds * 1000)} left`);
        else bits.push(`${migHuman(s.elapsedMs)} elapsed`);
      } else {
        const label = COVE_PHASES[s.phase] || 'Starting';
        if (left) left.textContent = determinate ? `${label} · ${nf(s.done)} of ${nf(s.total)}` : label;
        const rate = coveRate(s);
        if (rate != null) {
          bits.push(`${nf(Math.round(rate))} items/s`);
          if (determinate && s.total > s.done) bits.push(`about ${migHuman(((s.total - s.done) / rate) * 1000)} left`);
        } else {
          bits.push(`${migHuman(s.elapsedMs)} elapsed`);
        }
      }
      if (right) right.textContent = bits.join(' · ');
    });
    if (coveRunning(s)) {
      coveStatusLine(coveStatusIdFor(s.mode), s.mode === 'move' ? 'Moving…' : s.mode === 'scan' ? '' : 'Previewing…');
    }
  }

  function coveSummaryHtml(sum, st) {
    const eligible = sum.vault.byKind.video + sum.vault.byKind.image + sum.vault.byKind.audio;
    const matched = sum.matched.byKind.video + sum.matched.byKind.image + sum.matched.byKind.audio;
    const cell = (k, v, cls = '') => `<div><span class="cove-k">${esc(k)}</span><b class="${cls}">${esc(v)}</b></div>`;
    const cells = [
      cell('Found in Cove', `${nf(matched)} of ${nf(eligible)}`),
      cell('Not found', nf(sum.unmatched), sum.unmatched ? 'cove-warn' : ''),
      cell('Items to update', nf(sum.items.changed)),
      cell('Skipped (trash, docs)', nf(sum.vault.trashed + sum.vault.unsupported)),
      cell('New tags under "Vault AI"', nf(sum.tagsCreated)),
      cell('Ratings · favorites', `${nf(sum.ratingsSet)} · ${nf(sum.favoritesSet)}`),
      cell('Collections', nf(st.plannedGroups != null ? st.plannedGroups : sum.groupsCreated)),
    ];
    if (sum.ambiguous) cells.splice(2, 0, cell('Unclear, left alone', nf(sum.ambiguous)));
    return `<div class="cove-sum">${cells.join('')}</div>`;
  }

  /** Not-found lines with their reason where Vault can tell. */
  function coveNotFoundLines(s) {
    const detail = s.notFoundDetail && s.notFoundDetail.length ? s.notFoundDetail : (s.notFound || []).map(p => ({ path: p, reason: null }));
    return detail.map(d => `<span>${esc(d.reason ? `${d.path} (${d.reason})` : d.path)}</span>`);
  }

  function coveNotFoundHtml(s) {
    if (!s.notFoundTotal) return '';
    const lines = coveNotFoundLines(s);
    const more = s.notFoundTotal > lines.length
      ? `<span class="cove-more">and ${nf(s.notFoundTotal - lines.length)} more in the full report</span>` : '';
    return `
      <button type="button" class="settings-link cove-show" data-cove-toggle-list>Show the ${nf(s.notFoundTotal)} not found</button>
      <div class="cove-list" hidden>${lines.join('')}${more}</div>`;
  }

  function coveExtraLines(s) {
    const lines = [];
    for (const w of s.warnings || []) lines.push(`<span class="mig-status cove-warn">${esc(w)}</span>`);
    if (s.mode === 'preview' && (s.missingPermissionsForApply || []).length) {
      lines.push(`<span class="mig-status cove-warn">${esc(`To move, ${coveSettings && coveSettings.hasToken ? 'the Cove token' : 'Cove'} also needs to allow: ${s.missingPermissionsForApply.join(', ')}.`)}</span>`);
    }
    return lines.join('');
  }

  function coveProblemsHtml(s) {
    const lines = (s.problems || []).map(e => `<span>${esc(`${e.path ? e.path + ' ' : ''}(Cove error: ${e.message})`)}</span>`);
    return lines.length ? `<div class="cove-list">${lines.join('')}</div>` : '';
  }

  const coveReportLinks = () => `
    <div class="mig-actions cove-links">
      <a class="settings-link" href="/api/cove/report" download>Save full report</a>
      <button type="button" class="settings-link" data-cove-again>Start over</button>
    </div>`;

  function coveRenderResult(s) {
    const prevOut = coveEl('covePreviewResult');
    const moveOut = coveEl('coveMoveResult');
    if (!prevOut || !moveOut) return;
    if (!s || s.state === 'idle' || s.jobId === coveHiddenJob) return;
    if (coveRunning(s)) {
      if (s.mode !== 'scan') (s.mode === 'move' ? moveOut : prevOut).innerHTML = '';
      return;
    }
    const statusId = coveStatusIdFor(s.mode);
    if (s.mode === 'scan') {
      // A completed scan hands over to the preview at once; this is a stopped or failed one.
      if (s.state === 'error') coveStatusLine(statusId, `⚠ ${s.error}`, 'mig-bad');
      else if (s.state === 'stopped') coveStatusLine(statusId, s.error || 'Scan stopped.', 'cove-warn');
      else coveStatusLine(statusId, 'Scan done.', 'mig-good');
      return;
    }
    const out = s.mode === 'move' ? moveOut : prevOut;

    if (s.state === 'error') {
      coveStatusLine(statusId, `⚠ ${s.error}`, 'mig-bad');
      out.innerHTML = '';
      return;
    }
    if (s.state === 'stopped') coveStatusLine(statusId, s.error || 'Stopped.', 'cove-warn');

    const sum = s.summary;
    if (!sum) { out.innerHTML = ''; return; }
    if (s.mode === 'preview') {
      if (s.state === 'done') {
        coveStatusLine(statusId, sum.items.changed
          ? `Preview done in ${migHuman(s.elapsedMs)}. Nothing was written yet.`
          : 'Preview done. Everything Cove has is already up to date.', 'mig-good');
      }
      out.innerHTML = `<div class="cove-result">${coveSummaryHtml(sum, s)}${coveNotFoundHtml(s)}${coveExtraLines(s)}</div>`;
      out.querySelector('[data-cove-toggle-list]')?.addEventListener('click', (e) => {
        const list = out.querySelector('.cove-list');
        if (!list) return;
        list.hidden = !list.hidden;
        e.currentTarget.textContent = `${list.hidden ? 'Show' : 'Hide'} the ${nf(s.notFoundTotal)} not found`;
      });
      return;
    }

    // A finished (or stopped) move. The not-found list stays in the preview above it.
    const lines = [];
    const groups = sum.groupsCreated;
    const groupLine = groups ? ` ${nf(groups)} collection${groups === 1 ? ' is' : 's are'} now Cove groups.` : '';
    if (s.state === 'done') {
      coveStatusLine(statusId, '');
      lines.push(`<span class="mig-status mig-good">${esc(sum.items.changed
        ? `✓ Moved ${nf(sum.items.changed)} item${sum.items.changed === 1 ? '' : 's'} to Cove.${groupLine}`
        : `✓ Done. Everything was already up to date in Cove.${groupLine}`)}</span>`);
    }
    if (sum.unmatched) {
      lines.push(`<span class="mig-status cove-warn">${esc(`${nf(sum.unmatched)} item${sum.unmatched === 1 ? ' is' : 's are'} not in Cove.`)}</span>`);
      lines.push(coveNotFoundHtml(s));
    }
    if (sum.errors) lines.push(`<span class="mig-status cove-warn">${esc(`${nf(sum.errors)} could not be updated.`)}</span>`);
    out.innerHTML = `<div class="cove-result">${lines.join('')}${coveExtraLines(s)}${coveProblemsHtml(s)}${coveReportLinks()}</div>`;
    out.querySelector('[data-cove-toggle-list]')?.addEventListener('click', (e) => {
      const list = out.querySelector('[data-cove-toggle-list] + .cove-list');
      if (!list) return;
      list.hidden = !list.hidden;
      e.currentTarget.textContent = `${list.hidden ? 'Show' : 'Hide'} the ${nf(s.notFoundTotal)} not found`;
    });
    out.querySelector('[data-cove-again]')?.addEventListener('click', coveStartOver);
  }

  /** "Start over": a clean page for a second Cove or a re-check. Nothing on the server changes. */
  function coveStartOver() {
    coveHiddenJob = coveLastStatus && coveLastStatus.jobId;
    coveCheck = null;
    coveFolders = null;
    coveFoldersAll = false;
    for (const id of ['covePreviewResult', 'coveMoveResult']) { const el = coveEl(id); if (el) el.innerHTML = ''; }
    for (const id of ['coveScanStatus', 'covePreviewStatus', 'coveMoveStatus']) coveStatusLine(id, '');
    coveRenderCheck();
    coveRenderFolders();
    coveSyncButtons();
  }

  function coveClaimNotify(jobId) {
    if (!jobId) return true;
    try {
      if (sessionStorage.getItem(SS_COVE_NOTIFIED) === jobId) return false;
      sessionStorage.setItem(SS_COVE_NOTIFIED, jobId);
    } catch { /* private mode: notify every time rather than never */ }
    return true;
  }

  function coveApply(s) {
    coveLastStatus = s;
    coveRenderProgress(s);
    coveRenderResult(s);
    coveSyncButtons();
    // A scan that just ended changes which folders Cove has: ask again once.
    const end = s && s.lastScan && s.lastScan.finishedAt;
    if (end && end !== coveSeenScanEnd && !coveRunning(s)) {
      coveSeenScanEnd = end;
      coveLoadFolders();
    } else {
      coveRenderFolders();
    }
  }

  function coveStopPoll() {
    if (covePollTimer) { clearInterval(covePollTimer); covePollTimer = null; }
  }

  async function covePollOnce() {
    if (!isOpen() || !coveEl('coveMoveCard')) { leaveCoveSection(); return; }
    const r = await coveFetch('GET', '/api/cove/status');
    if (!r.ok || !coveEl('coveMoveCard')) return;
    coveApply(r.data);
    if (!coveRunning(r.data)) {
      coveStopPoll();
      coveClaimNotify(r.data.jobId);   // seen on screen: no toast for this one later
    }
  }

  function coveStartPoll() {
    stopCoveWatch();
    if (covePollTimer) return;
    covePollTimer = setInterval(covePollOnce, 1000);
  }

  /* While Settings is closed (or on another tab) a running job is watched
     quietly so its end can be announced once. Marked as background so the
     watch alone never keeps the vault from auto-locking. A scan that
     completes turns into a preview on the server, so the watch simply
     carries on until that preview is done. */
  function coveWatchIfRunning() {
    if (!coveRunning(coveLastStatus) || coveWatchTimer) return;
    coveWatchTimer = setInterval(async () => {
      if (isOpen() && coveEl('coveMoveCard')) { stopCoveWatch(); return; }
      const r = await coveFetch('GET', '/api/cove/status', undefined, { background: true });
      if (!r.ok) return;
      coveLastStatus = r.data;
      if (coveRunning(r.data)) return;
      stopCoveWatch();
      if (!coveClaimNotify(r.data.jobId) || typeof showToast !== 'function') return;
      const sum = r.data.summary;
      if (r.data.state === 'done' && r.data.mode === 'move') {
        showToast(`⛵ Moved to Cove: ${nf(sum.items.changed)} item(s) updated${sum.errors ? `, ${nf(sum.errors)} problem(s)` : ''}`);
      } else if (r.data.state === 'done' && r.data.mode === 'preview') {
        showToast('⛵ The Cove preview is ready in Settings');
      } else if (r.data.state !== 'done') {
        showToast(`⛵ ${r.data.error || 'Move to Cove did not finish'}`);
      }
    }, 3000);
  }

  function stopCoveWatch() {
    if (coveWatchTimer) { clearInterval(coveWatchTimer); coveWatchTimer = null; }
  }

  /** Leaving the tab or closing Settings: stop the 1 s poll, keep a quiet watch on a running job. */
  function leaveCoveSection() {
    coveStopPoll();
    coveWatchIfRunning();
  }

  async function coveStart(mode) {
    coveStatusLine(coveStatusIdFor(mode), 'Starting…');
    coveRateWindow = [];
    const r = await coveFetch('POST', `/api/cove/${mode}`);
    const st = await coveFetch('GET', '/api/cove/status');
    if (st.ok) coveApply(st.data);
    if (!r.ok) coveStatusLine(coveStatusIdFor(mode), `⚠ ${r.data.error || 'Could not start.'}`, 'mig-bad');
    if (coveRunning(coveLastStatus)) coveStartPoll();
  }

  async function coveRefreshStatus() {
    const r = await coveFetch('GET', '/api/cove/status');
    if (!r.ok || !coveEl('coveMoveCard')) return;
    coveApply(r.data);
    if (coveRunning(r.data)) coveStartPoll();
    else coveClaimNotify(r.data.jobId);
  }

  /** After a settings change: the check may no longer hold, and Move needs a new preview. */
  async function coveSettingsChanged({ recheck }) {
    if (recheck) { coveCheck = null; coveFolders = null; coveRenderCheck(); }
    coveRenderTokenState();
    await coveRefreshStatus();
    if (!recheck) await coveLoadFolders();
  }

  async function wireCoveSection() {
    coveStopPoll();
    stopCoveWatch();
    coveRateWindow = [];
    coveFoldersAll = false;

    coveEl('coveLoginToggle')?.addEventListener('click', () =>
      coveSetFold('coveLoginToggle', 'coveLoginBody', coveEl('coveLoginBody').hidden));
    coveEl('coveMapToggle')?.addEventListener('click', () =>
      coveSetFold('coveMapToggle', 'coveMapBody', coveEl('coveMapBody').hidden));

    coveEl('coveUrl')?.addEventListener('change', async (e) => {
      const hadToken = !!(coveSettings && coveSettings.hasToken);
      if (!(await coveSave({ url: e.target.value }, 'coveCheckStatus'))) return;
      e.target.value = coveSettings.url;
      await coveSettingsChanged({ recheck: true });
      // The server drops the token when the address points at a different server.
      if (hadToken && !coveSettings.hasToken) {
        coveSetFold('coveLoginToggle', 'coveLoginBody', true);
        coveStatusLine('coveCheckStatus', 'The token was cleared because the address now points at a different server. Paste the token again if it belongs there.');
      }
    });
    coveEl('coveToken')?.addEventListener('change', async (e) => {
      const value = e.target.value;
      e.target.value = '';                 // never kept on the page
      if (!value.trim()) return;
      if (await coveSave({ token: value }, 'coveCheckStatus')) await coveSettingsChanged({ recheck: true });
    });
    coveEl('coveTokenForget')?.addEventListener('click', async () => {
      if (await coveSave({ token: '' }, 'coveCheckStatus')) await coveSettingsChanged({ recheck: true });
    });
    coveEl('coveMapRows')?.addEventListener('change', async () => {
      if (!(await coveSave({ maps: coveReadMaps() }, 'coveScanStatus'))) return;
      coveStatusLine('coveScanStatus', '');
      await coveSettingsChanged({ recheck: false });
    });
    coveEl('coveMapAdd')?.addEventListener('click', () => {
      const host = coveEl('coveMapRows');
      if (!host) return;
      host.insertAdjacentHTML('beforeend', coveMapRowHtml({ from: '', to: '' }));
      host.querySelector('.cove-map-row:last-child .mig-input')?.focus();
    });
    coveEl('coveFoldersAll')?.addEventListener('click', () => { coveFoldersAll = true; coveRenderFolders(); });
    coveEl('coveCheckBtn')?.addEventListener('click', coveRunCheck);
    coveEl('coveAddScanBtn')?.addEventListener('click', () => coveStartScan(true));
    coveEl('coveOnlyScanBtn')?.addEventListener('click', () => coveStartScan(false));
    coveEl('covePreviewBtn')?.addEventListener('click', () => { coveHiddenJob = null; coveStart('preview'); });
    coveEl('coveMoveBtn')?.addEventListener('click', () => coveStart('move'));
    document.querySelectorAll('[data-cove-stop]').forEach(b => b.addEventListener('click', async () => {
      b.disabled = true;
      const r = await coveFetch('POST', '/api/cove/stop');
      b.disabled = false;
      if (r.data && r.data.error) coveStatusLine(coveStatusIdFor(b.dataset.coveStop), `⚠ ${r.data.error}`, 'mig-bad');
    }));

    coveRenderCheck();
    const s = await coveFetch('GET', '/api/cove/settings');
    if (!coveEl('coveMoveCard')) return;
    if (s.ok) { coveSettings = s.data; coveRenderSettings(); }
    await coveRefreshStatus();
    if (coveConnected()) await coveLoadFolders();
  }

  /* ── Section: About ──────────────────────────────────────────────────────── */

  function RENDERERS_about() {
    if (settingsIsModern()) {
      return settingsCardHtml({ title: 'About', sfind: 'about', body: settingsRowHtml({
        sfind: 'aboutUpdate',
        title: '<span id="settingsAboutName">Vault</span> <span class="settings-about-v" id="settingsAboutVer"></span>',
        desc: 'Everything stays on this computer: no telemetry and no automatic updates.',
        extra: '<span class="settings-toggle-desc settings-update-msg" id="settingsAboutUpdateMsg"></span>',
        control: `<span class="settings-row-btns">
          <button class="settings-btn settings-btn-quiet" id="settingsAboutUpdateBtn" type="button">Check for updates</button>
          <a class="settings-btn settings-btn-quiet" href="https://github.com/aericocode/Vault" target="_blank" rel="noopener">GitHub</a>
          <a class="settings-btn settings-btn-quiet" href="https://ko-fi.com/aericocode" target="_blank" rel="noopener">Ko-fi</a>
        </span>`,
      }) + `
        <p class="settings-note">Check for updates makes one request to api.github.com to compare versions.
        Nothing else is sent. The network is only used when you allow it, for model downloads and update checks.</p>
        <p class="settings-note">Free for personal use. Proprietary and source available: see the LICENSE file next to the app.</p>` })
      + settingsCardHtml({ title: 'Help', sfind: 'diagnostics', body: settingsRowHtml({
        title: 'Copy diagnostics',
        desc: 'Copies your Vault version, system, graphics card and which helper programs Vault can find, to paste into a bug report. No file names or folders from your library.',
        extra: '<span class="settings-toggle-desc" id="settingsDiagMsg"></span>',
        control: '<button class="settings-btn settings-btn-quiet" id="settingsDiagBtn" type="button">Copy diagnostics</button>',
      }) })
      + settingsCardHtml({ title: 'Setup notices', id: 'settingsSetupNotices', sfind: 'setupNotices', cls: 'settings-notices', hidden: true, body: `
        <div id="settingsSetupNoticesList"></div>
        <p class="settings-note settings-notices-note">Required tools like ffmpeg are always shown when missing.</p>` });
    }
    return `
      <h3 class="settings-h">About</h3>
      <div class="settings-about" data-sfind="about">
        <div class="settings-about-name" id="settingsAboutName">Vault</div>
        <div class="settings-about-ver" id="settingsAboutVer"></div>
        <p class="settings-about-local">🔒 Local-first - no telemetry, no auto-updates. The network is only touched when you allow it (model downloads, manual update checks).</p>
        <div class="settings-update" data-sfind="aboutUpdate">
          <button class="settings-btn" id="settingsAboutUpdateBtn">Check for updates</button>
          <span class="settings-note settings-update-msg" id="settingsAboutUpdateMsg"></span>
        </div>
        <p class="settings-note">Clicking makes a single request to api.github.com to compare versions - nothing else is sent.</p>
        <p>Free for personal use - proprietary, source-available. See the LICENSE file next to the app.</p>
        <div class="settings-links">
          <a href="https://github.com/aericocode/Vault" target="_blank" rel="noopener">GitHub repo ↗</a>
          <a href="https://ko-fi.com/aericocode" target="_blank" rel="noopener">Ko-fi ↗</a>
        </div>
        <div class="settings-update" data-sfind="diagnostics">
          <button class="settings-btn" id="settingsDiagBtn" type="button">Copy diagnostics</button>
          <span class="settings-note settings-update-msg" id="settingsDiagMsg"></span>
        </div>
        <p class="settings-note">For bug reports: your Vault version, system, graphics card and which helper programs Vault can find. No file names or folders from your library.</p>
      </div>
      <div class="settings-notices" id="settingsSetupNotices" data-sfind="setupNotices" hidden>
        <h3 class="settings-h settings-h-mt">Setup notices</h3>
        <div id="settingsSetupNoticesList"></div>
        <p class="settings-note settings-notices-note">Required tools like ffmpeg are always shown when missing.</p>
      </div>
    `;
  }

  /* Setup notices the user hid with "Don't show again" on the setup banner.
     The group stays hidden unless something is hidden. Same source as the
     banner (/api/setup-check), which answers 423 while locked: then nothing. */
  async function loadSetupNotices() {
    const box = document.getElementById('settingsSetupNotices');
    const list = document.getElementById('settingsSetupNoticesList');
    if (!box || !list) return;
    let tools;
    try {
      const resp = await fetch('/api/setup-check');
      if (!resp.ok) { box.hidden = true; return; }
      tools = await resp.json();
    } catch { box.hidden = true; return; }
    const hidden = Object.entries(tools || {}).filter(([, t]) => t && t.hidden && !t.required && !t.ok);
    box.hidden = hidden.length === 0;
    list.innerHTML = hidden.map(([key, t]) => `
      <div class="settings-notices-row">
        <span>Hidden: ${escapeHtml(t.label)}${t.feature ? `, for ${escapeHtml(t.feature)}` : ''}</span>
        <button class="settings-btn settings-btn-quiet" data-show-notice="${escapeHtml(key)}">Show again</button>
      </div>`).join('');
    list.querySelectorAll('[data-show-notice]').forEach(btn => btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const r = await fetch('/api/setup/hidden', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tool: btn.dataset.showNotice, hidden: false }),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        try { sessionStorage.removeItem('vault_setup_banner_dismissed'); } catch {}
        showToast?.('Shown again. It appears on the next reload while the tool is missing');
      } catch {
        showToast?.('Could not save that. Try again');
      }
      loadSetupNotices();
    }));
  }

  async function loadAbout() {
    loadSetupNotices();
    try {
      const resp = await fetch('/api/about');
      if (!resp.ok) return;
      const info = await resp.json();
      const nameEl = document.getElementById('settingsAboutName');
      const verEl = document.getElementById('settingsAboutVer');
      if (nameEl && info.name) nameEl.textContent = info.name;
      if (verEl && info.version) verEl.textContent = `v${info.version}`;
      if (typeof vaultSetServerPlatform === 'function') vaultSetServerPlatform(info.platform);
    } catch { /* server unreachable - leave the static fallback */ }
    wireUpdateCheck();
    wireDiagnostics();
  }

  async function settingsCopyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* not a secure page: the old way */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return !!ok;
    } catch { return false; }
  }

  // Copy diagnostics: GET /api/diagnostics (read only) builds the text on the
  // server, where the OS, GPU and tools are. Fires only on click.
  function wireDiagnostics() {
    const btn = document.getElementById('settingsDiagBtn');
    const msg = document.getElementById('settingsDiagMsg');
    if (!btn || !msg || btn.dataset.wired) return;
    btn.dataset.wired = '1';
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      msg.textContent = 'Gathering…';
      try {
        const resp = await fetch('/api/diagnostics');
        const info = await resp.json();
        if (!resp.ok || !info.text) throw new Error(info.error || `HTTP ${resp.status}`);
        msg.textContent = (await settingsCopyText(info.text))
          ? 'Copied. Paste it into your bug report.'
          : 'Could not copy. Your browser blocked the clipboard.';
      } catch {
        msg.textContent = 'Could not gather diagnostics. Is Vault still running?';
      } finally {
        btn.disabled = false;
      }
    });
  }

  // Manual update check — fires ONLY on click; nothing polls in the background.
  // One request to /api/update-check (which in turn makes one call to GitHub).
  function wireUpdateCheck() {
    const btn = document.getElementById('settingsAboutUpdateBtn');
    const msg = document.getElementById('settingsAboutUpdateMsg');
    if (!btn || !msg || btn.dataset.wired) return;
    btn.dataset.wired = '1';
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      msg.textContent = 'Checking…';
      try {
        const resp = await fetch('/api/update-check');
        const info = await resp.json();
        if (info.error) {
          msg.textContent = info.error;
        } else if (info.updateAvailable) {
          // Updates ship free; the only nudge is this one line, next to the link.
          const m = settingsIsModern();
          msg.innerHTML = `v${info.latest} available${m ? '. ' : ' - '}<a href="${info.url}" target="_blank" rel="noopener">View release ↗</a>`
            + `<span class="settings-update-kofi">Updates are free${m ? '. If' : ' - if'} Vault earns it,`
            + ` <a href="https://ko-fi.com/aericocode" target="_blank" rel="noopener">$10 says thanks</a>.</span>`;
        } else {
          msg.textContent = `Up to date (v${info.current})`;
        }
      } catch {
        msg.textContent = 'Could not reach the local server.';
      } finally {
        btn.disabled = false;
      }
    });
  }

  /* ── Section: Backend ─────────────────────────────────────────────────────
     Everything about the machine doing the scanning: which AI server answers,
     which model family scans, and how many loaded copies of it are in play.

     It is last in the nav and mostly folded away because almost nobody needs
     it: the people who do are the ones with spare VRAM who have loaded the
     same model three times in LM Studio and want Vault to use all three.

     Every fetch here fails soft. The routes are new, so an older server (or
     one that is mid-restart, or a locked vault) answers 404/423 and the tab
     has to render an honest empty state instead of throwing. */

  // Said in full under the table, and again as a tooltip on both steppers,
  // because "more workers = faster" is the wrong instinct and it costs VRAM.
  // Two short paragraphs rather than a label grid: the two words people mix
  // up are bolded in place, so the difference reads as a sentence.
  const BACKEND_WHY = '<div class="settings-why-title">Want it faster?</div>'
    + '<p>A second <b>scan at once</b> keeps each copy busy while the next file\'s frames are '
    + 'extracted, so scans stop waiting between files. That is a real gain from 1 to 2, and '
    + 'little beyond that: a copy still answers one request at a time.</p>'
    + '<p>More <b>copies</b> of the model loaded in LM Studio each answer in parallel: three '
    + 'copies, about three times the speed. Start with 2 scans at once per copy, then add as many '
    + 'copies as your graphics memory holds, usually 2 to 4 from 16 GB up.</p>';
  const WORKERS_TIP = 'A second scan at once removes the idle gap between files. '
    + 'More than 2 adds little; more copies of the model are what make scans faster.';

  let _backendPoll = null;

  async function beGet(url) {
    try {
      const r = await fetch(url);
      if (!r.ok) return null;
      return await r.json();
    } catch { return null; }
  }

  async function bePost(url, body) {
    try {
      const r = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await r.json().catch(() => ({}));
      return { ok: r.ok, data };
    } catch (err) { return { ok: false, data: { error: err.message } }; }
  }

  // One shape for "is this server answering", used by the summary line and by
  // every row in the servers card.
  function epStatusHtml(ep) {
    if (!ep || ep.reachable == null) return '<span class="settings-dot"></span>not tested';
    if (ep.reachable) {
      const n = Number(ep.loaded) || 0;
      return `<span class="settings-dot ok"></span>reachable · ${n} loaded`;
    }
    return `<span class="settings-dot bad"></span>no answer`;
  }

  function hostOf(url) {
    try { return new URL(url).host; } catch { return String(url || ''); }
  }

  function renderAiNote() {
    const note = document.getElementById('backendAiNote');
    if (!note) return;
    const eps = backend.status?.endpoints || [];
    if (!eps.length) {
      note.innerHTML = 'Scans go to the LM Studio, Ollama or vLLM running on this PC. '
        + 'No server is set up yet.';
      return;
    }
    const first = eps[0];
    note.innerHTML = 'Scans go to the LM Studio, Ollama or vLLM running on this PC: '
      + `<code>${esc(hostOf(first.url))}</code>, `
      + `<span class="settings-st">${epStatusHtml(first)}</span>.`;
  }

  function epRowHtml(ep, only) {
    return `
      <div class="settings-ep-row">
        <input class="mig-input settings-ep-url" type="text" spellcheck="false" autocomplete="off"
               aria-label="AI server address" placeholder="http://localhost:1234/v1/chat/completions"
               value="${esc(ep?.url || '')}">
        <span class="settings-ep-status settings-st">${epStatusHtml(ep)}</span>
        <span class="settings-ep-act">
          <button type="button" class="settings-btn settings-ep-test">Test</button>
          <button type="button" class="settings-ep-x" title="Remove this server"
                  aria-label="Remove this server"${only ? ' hidden' : ''}>&times;</button>
        </span>
      </div>`;
  }

  function renderEpRows() {
    const list = document.getElementById('backendEpList');
    if (!list) return;
    const eps = backend.status?.endpoints || [];
    const rows = eps.length ? eps : [{ url: '', reachable: null }];
    list.innerHTML = rows.map(ep => epRowHtml(ep, rows.length < 2)).join('');
    const env = backend.status?.source === 'env';
    const card = document.getElementById('backendEpCard');
    if (card) {
      card.classList.toggle('is-env', env);
      // Disabled rather than merely veiled: a veil can be scrolled past, and a
      // field that takes typing it will never save is worse than no field.
      card.querySelectorAll('input, button').forEach(el => { el.disabled = env; });
    }
    const tag = document.getElementById('backendEpEnvTag');
    if (tag) tag.hidden = !env;
    wireEpRows();
  }

  function epUrls() {
    return [...document.querySelectorAll('#backendEpList .settings-ep-url')]
      .map(i => i.value.trim()).filter(Boolean);
  }

  async function saveEndpoints() {
    const endpoints = epUrls();
    if (!endpoints.length) return;            // an empty list is a 400; nothing to save yet
    const { ok, data } = await bePost('/api/ai/endpoints', { endpoints });
    if (!ok) { showErrorToast(data, 'saving the server list'); return; }
    backend.status = data;
    renderAiNote();
    renderEpRows();
    showToast?.('Servers saved');
  }

  function wireEpRows() {
    const list = document.getElementById('backendEpList');
    if (!list) return;
    list.querySelectorAll('.settings-ep-row').forEach(row => {
      const input = row.querySelector('.settings-ep-url');
      const status = row.querySelector('.settings-ep-status');
      // Saving on blur rather than on a Save button: there is one field and
      // the server normalises whatever is typed, so a button would only add a
      // step people forget.
      input.addEventListener('blur', () => {
        const before = (backend.status?.endpoints || []).map(e => e.url).join('|');
        if (epUrls().join('|') === before) return;
        saveEndpoints();
      });
      row.querySelector('.settings-ep-test').addEventListener('click', async () => {
        const url = input.value.trim();
        if (!url) return;
        status.innerHTML = '<span class="settings-dot busy"></span>testing';
        const { ok, data } = await bePost('/api/ai/endpoints/test', { url });
        if (!status.isConnected) return;
        status.innerHTML = ok ? epStatusHtml(data)
          : `<span class="settings-dot bad"></span>${esc(data.error || 'no answer')}`;
        // A row that was just proved to work is worth keeping, so a successful
        // test on a newly typed address saves the list for the user.
        const known = (backend.status?.endpoints || []).some(e => e.url === url);
        if (ok && data.reachable && !known) saveEndpoints();
      });
      row.querySelector('.settings-ep-x').addEventListener('click', () => {
        row.remove();
        saveEndpoints();
      });
    });
  }

  function renderModelSel() {
    const sel = document.getElementById('backendModelSel');
    if (!sel) return;
    // What actually decides, per kind of file, as the server resolves it:
    // AI_MODEL, then a pick made here or in the AI scan view (Activity button), then the saved
    // scan model, then Auto.
    const dec = backend.models?.decides || {};
    const line = document.getElementById('backendModelPicks');
    if (line) {
      const why = { env: 'set by AI_MODEL', pick: 'picked', saved: 'the saved scan model', auto: 'Auto' };
      const say = (d) => (!d || !d.model || d.by === 'auto') ? 'Auto (whatever is loaded)' : `${d.model} (${why[d.by] || d.by})`;
      line.textContent = `Right now: pictures and videos use ${say(dec.vision)}; documents and audio use ${say(dec.text)}.`;
    }
    // Rebuilding a select the user has open closes it and throws away the
    // keyboard position, so a poll that lands mid-choice is skipped instead.
    if (document.activeElement === sel) return;
    const fams = backend.models?.families || [];
    const current = backend.models?.current || '';
    // A family that has been unloaded since the choice was made falls back to
    // Auto on screen only. Posting the change would be Vault quietly undoing a
    // pin the user set, for a copy that may come back a second later.
    const keep = fams.some(f => f.family === current) ? current : '';
    const opts = [`<option value="">Auto (whatever is loaded)</option>`].concat(
      fams.map(f => {
        const n = Number(f.count) || 0;
        return `<option value="${esc(f.family)}"${f.family === keep ? ' selected' : ''}>`
          + `${esc(f.family)} · ${n} instance${n === 1 ? '' : 's'}</option>`;
      })
    );
    sel.innerHTML = opts.join('');
    sel.value = keep;
    if (!fams.length) sel.title = 'No models reported yet. Load one in your AI server.';
  }

  /* Refresh means "tell me what is loaded right now", and the model list is
     part of that: loading a second copy changes the count beside the family,
     and loading a new model adds an option. Riding along with the instance
     load keeps the table and the picker from disagreeing on screen. */
  async function refreshModelSel() {
    const d = await beGet('/api/ai/models');
    if (!d) return;                       // a failed poll keeps the last good list
    backend.models = d;
    renderModelSel();
  }

  /* Every listed copy is loaded: the table mirrors the server, so an ejected
     copy is simply not here any more rather than sitting in a red row. */
  function instStatusHtml(inst) {
    if (!inst.enabled) return '<span class="settings-st"><span class="settings-dot"></span>not in use</span>';
    const n = Number(inst.inFlight) || 0;
    return `<span class="settings-st"><span class="settings-dot ok"></span>${n ? `scanning ${n}` : 'ready'}</span>`;
  }

  /** ":2" (LM Studio's suffix for a second copy) as "Copy 2". */
  function copyName(sfx) {
    const m = /^:(\d+)$/.exec(String(sfx || ':1'));
    return m ? `Copy ${m[1]}` : String(sfx);
  }

  const secs1 = (ms) => `${((Number(ms) || 0) / 1000).toFixed(1)} s`;

  /* ── Copies via the lms CLI ───────────────────────────────────────────────
     "Load another copy" is the one action this whole tab is arguing for, so it
     sits in the family row rather than behind a fold. It is only offered when
     the server is the LM Studio on this PC and the lms command is installed;
     the rest of the time the button stays visible but disabled, with the reason
     in its tooltip, because a missing button reads as a missing feature. */

  function cloneWhyNot(fam) {
    const src = cloneSource(fam);
    if (!src) return 'Nothing of this model is loaded to copy.';
    if (!/^https?:\/\/(localhost|127\.0\.0\.1|\[?::1\]?)(:|\/)/i.test(src.endpoint)) {
      return 'That AI server is on another machine, so Vault cannot load copies on it.';
    }
    if (backend.instances && backend.instances.lmsAvailable === false) {
      return 'The lms command was not found. In LM Studio open the Developer tab and install the '
        + 'lms CLI, or run: npx lmstudio install-cli';
    }
    return '';
  }

  /** The instance a copy is modelled on: the original if it is up, else any of them. */
  function cloneSource(fam) {
    const list = fam.instances || [];
    return list.find(i => i.suffix === ':1') || list[0] || null;
  }

  function cloneBtnHtml(fam) {
    const src = cloneSource(fam);
    const why = cloneWhyNot(fam);
    const loading = (backend.instances?.jobs || []).some(j => j.family === fam.family && j.state === 'loading');
    const title = loading ? 'A copy is loading already.' : (why || 'Load a second copy of this model in LM Studio');
    // Modern: a quiet button with the plus line icon; Classic keeps its link.
    const plus = settingsIsModern() && typeof vaultIcon === 'function' ? vaultIcon('plus') : '+ ';
    return `<button type="button" class="settings-link inst-clone"
      data-clone-fam="${esc(fam.family)}" data-clone-ep="${esc(src?.endpoint || '')}"
      data-clone-id="${esc(src?.id || '')}"${(why || loading) ? ' disabled' : ''}
      title="${esc(title)}">${plus}Load another copy</button>`;
  }

  /** Placeholder rows for copies that have been asked for but are not up yet. */
  function jobRowsHtml(family) {
    return (backend.instances?.jobs || []).filter(j => j.family === family).map(j => {
      const sfx = esc(copyName(String(j.identifier || '').slice(String(family).length) || ':?'));
      if (j.state === 'failed') {
        return `
      <tr class="sub dead">
        <td></td>
        <td><span class="mid"><span class="sfx">${sfx}</span></span></td>
        <td colspan="3"><span class="settings-st"><span class="settings-dot bad"></span>could not load:
          ${esc(j.error || 'LM Studio did not say why')}</span></td>
      </tr>`;
      }
      return `
      <tr class="sub">
        <td></td>
        <td><span class="mid"><span class="sfx">${sfx}</span></span></td>
        <td colspan="3"><span class="settings-st"><span class="settings-dot busy"></span>loading in LM Studio</span></td>
      </tr>`;
    }).join('');
  }

  function familyRowsHtml(fam) {
    const list = fam.instances || [];
    const inUse = list.filter(i => i.enabled).length;
    const done = list.reduce((s, i) => s + (Number(i.done) || 0), 0);
    const timed = list.filter(i => Number(i.avgMs) > 0);
    const avg = timed.length ? secs1(timed.reduce((s, i) => s + i.avgMs, 0) / timed.length) : '-';
    const maxDone = Math.max(1, ...list.map(i => Number(i.done) || 0));
    const head = `
      <tr class="fam">
        <td colspan="2"><span class="fam-name">${esc(fam.family)}</span> ${cloneBtnHtml(fam)}</td>
        <td class="num">${fam.selected ? `${inUse} of ${list.length} in use` : 'not selected'}</td>
        <td class="num">${done}</td>
        <td class="num">${avg}</td>
      </tr>`;
    // A non-selected family with a single copy is listed for context only: its
    // per-copy row would be five empty cells under its own name. It still
    // expands when it has several copies, because "which copy do I park" is a
    // question people ask before they have picked the family.
    const jobs = jobRowsHtml(fam.family);
    if (!fam.selected && list.length < 2 && !jobs) return head;
    return head + list.map(i => {
      const pct = Math.round(((Number(i.done) || 0) / maxDone) * 100);
      return `
      <tr class="sub ${i.enabled ? '' : 'off'}">
        <td><label class="settings-sw-inline" title="${i.enabled ? 'Stop sending scans here' : 'Use this copy'}">
          <input type="checkbox" data-inst-id="${esc(i.id)}" data-inst-ep="${esc(i.endpoint)}"
                 ${i.enabled ? 'checked' : ''}
                 aria-label="Use ${esc(copyName(i.suffix).toLowerCase())}">
          <span class="settings-switch" aria-hidden="true"></span>
        </label></td>
        <td><span class="mid"><span class="sfx">${esc(copyName(i.suffix))}</span>${unloadBtnHtml(fam, i)}</span></td>
        <td>${instStatusHtml(i)}</td>
        <td class="num">${Number(i.done) > 0 ? `<span class="settings-inst-bar"><i style="width:${pct}%"></i></span> ` : ''}${Number(i.done) || 0}</td>
        <td class="num">${Number(i.avgMs) > 0 ? secs1(i.avgMs) : '-'}</td>
      </tr>`;
    }).join('') + jobs;
  }

  /**
   * Unload is offered on any copy while a sibling would be left. The last one
   * is LM Studio's to manage, so the link is simply absent rather than being
   * offered and then refused by the server.
   */
  function unloadBtnHtml(fam, inst) {
    if ((fam.instances || []).length < 2) return '';
    const why = cloneWhyNot(fam);
    if (why) return '';
    return ` <button type="button" class="settings-link inst-unload"
      data-unload-ep="${esc(inst.endpoint)}" data-unload-id="${esc(inst.id)}"
      title="Free the VRAM this copy is using">Unload</button>`;
  }

  function instanceFootHtml() {
    const d = backend.instances || {};
    const active = Number(d.activeSlots) || 0;
    const w = Number(d.workersPerInstance) || window.vaultScanWorkers?.() || settings.scanWorkers;
    const product = active * w;
    // The server caps the queue, so the honest sum and the number it will
    // actually run can differ. Show both rather than an equation that does not
    // add up on a machine with a lot of models loaded.
    const real = Number(d.inFlightMax) || Number(d.concurrency) || product;
    const capped = real < product ? ` <b>${real}</b> at once is the ceiling.` : '';
    // No active slots is not "0 instances": with several families loaded and
    // no pick made, the server cannot tell which copies scans should go to.
    // Saying so is useful; printing 0 × 2 = 0 is not.
    const anyFamily = (backend.instances?.families || []).length > 0;
    const sum = active > 0
      ? `<b>${active}</b> ${active === 1 ? 'copy' : 'copies'} × <b>${w}</b> each =
         <b>${product}</b> scans at once.${capped}`
      : anyFamily
        ? 'No model picked yet. Choose one above and Vault will use every loaded copy of it.'
        : 'Nothing loaded to scan with yet.';
    return `
      <span class="settings-kv">${sum}</span>
      <span class="settings-wk">Scans at once, per copy
        <input class="settings-num" type="number" min="${WORKERS_MIN}" max="${WORKERS_MAX}" step="1"
               data-setting-num="scanWorkers" value="${w}" title="${WORKERS_TIP}"
               aria-label="Scans at once, per copy of the model"></span>
      <span class="settings-checked" id="backendChecked">${checkedAgoText()}</span>
      <button type="button" class="settings-btn" id="backendInstRefresh">Refresh</button>`;
  }

  /* How old the mirror is. Vault only looks when something asks it to, so
     without this the table could be an hour stale and look authoritative. */
  function checkedAgoText() {
    const at = Number(backend.instances?.lastCheckedAt) || 0;
    if (!at) return 'Not checked yet';
    const secs = Math.max(0, Math.round((Date.now() - at) / 1000));
    if (secs < 60) return `Checked ${secs} s ago`;
    const mins = Math.round(secs / 60);
    return `Checked ${mins} min ago`;
  }

  /** Tick the label without asking the server anything. */
  function renderCheckedAgo() {
    const el = document.getElementById('backendChecked');
    if (el) el.textContent = checkedAgoText();
  }

  // The footer is repainted on its own after a workers push, so it does not
  // take the whole table (and the user's place in it) with it.
  function renderInstanceFoot() {
    const foot = document.getElementById('backendInstFoot');
    if (!foot) return;
    const num = foot.querySelector('[data-setting-num="scanWorkers"]');
    if (num && document.activeElement === num) return;   // mid-edit is sacred
    foot.innerHTML = instanceFootHtml();
    wireInstanceFoot();
  }

  function wireInstanceFoot() {
    const foot = document.getElementById('backendInstFoot');
    if (!foot) return;
    foot.querySelector('[data-setting-num="scanWorkers"]')?.addEventListener('change', (e) => {
      // Goes through the shared setter so the AI scan view's stepper follows.
      e.target.value = window.vaultSetScanWorkers(e.target.value);
    });
    foot.querySelector('#backendInstRefresh')?.addEventListener('click', (e) => {
      e.currentTarget.disabled = true;
      loadInstances({ refresh: true }).finally(() => {
        const b = document.getElementById('backendInstRefresh');
        if (b) b.disabled = false;
      });
    });
  }

  function renderInstances() {
    const host = document.getElementById('backendInstHost');
    if (!host) return;
    const fams = backend.instances?.families || [];
    const table = fams.length ? `
      <table class="settings-inst-table">
        <thead><tr>
          <th colspan="2">Model / copy</th><th>Status</th>
          <th class="num">Done this run</th><th class="num">Avg / file</th>
        </tr></thead>
        <tbody>${fams.map(familyRowsHtml).join('')}</tbody>
      </table>`
      : `<p class="settings-note">${backend.instances
        ? 'Nothing loaded yet. Load a model in your AI server, then press Refresh.'
        : 'Could not reach the AI server for the list of loaded models. Press Refresh to try again.'}</p>`;
    host.innerHTML = table
      + `<p class="settings-note">Copies use the same context length, parallel setting and TTL as the
        original. GPU placement is LM Studio's choice.</p>`
      + `<div class="settings-inst-foot" id="backendInstFoot">${instanceFootHtml()}</div>`
      + `<div class="settings-why">${BACKEND_WHY}</div>`;
    wireInstanceFoot();
    host.querySelectorAll('input[data-inst-id]').forEach(cb => {
      cb.addEventListener('change', async () => {
        cb.disabled = true;
        const { ok, data } = await bePost('/api/ai/instances/enabled', {
          id: cb.dataset.instId, endpoint: cb.dataset.instEp, enabled: cb.checked,
        });
        if (!ok) {
          cb.checked = !cb.checked;
          cb.disabled = false;
          showErrorToast(data, 'changing that copy');
          return;
        }
        backend.instances = data;
        renderInstances();
      });
    });

    host.querySelectorAll('.inst-clone').forEach(btn => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        const { ok, data } = await bePost('/api/ai/instances/clone', {
          endpoint: btn.dataset.cloneEp, id: btn.dataset.cloneId,
        });
        if (!ok) {
          btn.disabled = false;
          showErrorToast(data, 'loading another copy');
          return;
        }
        showToast?.(`Loading ${data.identifier}. It joins the scans when LM Studio is done.`);
        // The copy needs a moment to appear, so paint the "loading" row now and
        // let the 5 s poll replace it with the real one. No probe here: the
        // copy cannot possibly be up yet, and the job refreshes the registry
        // itself the moment it is.
        loadInstances();
      });
    });

    host.querySelectorAll('.inst-unload').forEach(btn => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        const { ok, data } = await bePost('/api/ai/instances/unload', {
          endpoint: btn.dataset.unloadEp, id: btn.dataset.unloadId,
        });
        if (!ok) {
          btn.disabled = false;
          showErrorToast(data, 'unloading that copy');
          return;
        }
        showToast?.(`Unloaded ${btn.dataset.unloadId}`);
        backend.instances = data;
        renderInstances();
        // The picker counts instances beside the family name, so it is wrong
        // the moment a copy goes.
        refreshModelSel();
      });
    });
  }

  async function loadInstances({ refresh = false } = {}) {
    const models = refreshModelSel();
    const d = await beGet(`/api/ai/instances${refresh ? '?refresh=1' : ''}`);
    // A failed poll keeps the last good snapshot on screen rather than
    // blanking a table the user is reading.
    if (d) backend.instances = d;
    else if (!backend.instances) backend.instances = null;
    renderInstances();
    await models;
  }

  /* Order is deliberate and was changed after the first build: what people came
     here for is the instance table, so it goes first. The model picker sits
     under it because picking a family is the thing you do about what you just
     read there, and the server address is at the bottom because on almost every
     machine it is correct and never touched again. */
  function RENDERERS_backend() {
    if (settingsIsModern()) return RENDERERS_servers();
    return `
      <h3 class="settings-h" data-sfind="backendInstances">Loaded models</h3>
      <p class="settings-note">Mirrors what LM Studio has loaded right now. Press Refresh after loading
        or ejecting a model there; during a scan Vault also checks once a minute.</p>
      <div id="backendInstHost" data-sfind="scanWorkers"></div>

      <div class="settings-toggle" data-sfind="backendModel">
        <span class="settings-toggle-text">
          <span class="settings-toggle-title">Model for scans</span>
          <span class="settings-toggle-desc"><b>Auto</b> uses whatever is loaded and only asks when more
            than one family is. Picking a family uses every loaded copy of it.</span>
          <span class="settings-toggle-desc" id="backendModelPicks"></span>
        </span>
        <select class="settings-sel" id="backendModelSel" aria-label="Model for scans">
          <option value="">Auto (whatever is loaded)</option>
        </select>
      </div>

      <h3 class="settings-h settings-h-mt" data-sfind="backendAiServer">AI server</h3>
      <p class="settings-note" id="backendAiNote">Checking the AI server.</p>

      <details class="settings-acc" id="backendAdv" data-sfind="backendAdvanced">
        <summary>Advanced: AI servers</summary>
        <div class="settings-acc-body">
          <div class="mig-card" id="backendEpCard">
            <div class="mig-card-title">Servers
              <span class="settings-tag env" id="backendEpEnvTag" hidden>set by LM_STUDIO_URLS</span></div>
            <div class="mig-card-blurb">Test checks the server answers and lists what it has loaded.
              Changes apply to the next file scanned; nothing in flight is interrupted.</div>
            <div id="backendEpList"></div>
            <div class="mig-actions">
              <button type="button" class="settings-link" id="backendEpAdd">+ Add another server</button>
              <span class="settings-ep-why">Only for a second machine on your network, or a different
                program such as Ollama running beside LM Studio. More VRAM on this PC? Load more
                instances above instead.</span>
            </div>
            <div class="settings-env-veil"><span>Set by <code>LM_STUDIO_URLS</code> in your .env.
              Remove it there to edit here.</span></div>
          </div>
        </div>
      </details>`;
  }

  /* Modern: AI servers. The same regions as Classic's Backend page, each in
     a card; the server list (and the LM_STUDIO_URLS note) stays in its
     Advanced fold. */
  function RENDERERS_servers() {
    return settingsCardHtml({ title: 'Loaded models', sfind: 'backendInstances', body: `
      <p class="settings-note">Mirrors what LM Studio has loaded right now. Press Refresh after loading or
        ejecting a model there; during a scan Vault also checks once a minute.</p>
      <div id="backendInstHost" data-sfind="scanWorkers"></div>` })
    + settingsCardHtml({ title: 'Scanning with', body: settingsRowHtml({
      sfind: 'backendModel', title: 'Model for scans',
      desc: '<b>Auto</b> uses whatever is loaded. Picking a family uses every loaded copy of it.',
      extra: '<span class="settings-toggle-desc" id="backendModelPicks"></span>',
      control: `<select class="settings-sel" id="backendModelSel" aria-label="Model for scans">
          <option value="">Auto (whatever is loaded)</option>
        </select>`,
    }) })
    + settingsCardHtml({ title: 'AI server', sfind: 'backendAiServer', body: `
      <p class="settings-note" id="backendAiNote">Checking the AI server.</p>
      ${settingsFoldHtml({ id: 'backendAdv', sfind: 'backendAdvanced', title: 'Advanced: more servers', body: `
        <div class="mig-card" id="backendEpCard">
          <div class="mig-card-title">Servers
            <span class="settings-tag env" id="backendEpEnvTag" hidden>set by LM_STUDIO_URLS</span></div>
          <div class="mig-card-blurb">Test checks the server answers and lists what it has loaded.
            Changes apply to the next file scanned; nothing in flight is interrupted.</div>
          <div id="backendEpList"></div>
          <div class="mig-actions">
            <button type="button" class="settings-link" id="backendEpAdd">Add another server</button>
            <span class="settings-ep-why">Only for a second machine on your network, or a different
              program such as Ollama running beside LM Studio. More VRAM on this PC? Load more
              instances above instead.</span>
          </div>
          <div class="settings-env-veil"><span>Set by <code>LM_STUDIO_URLS</code> in your .env.
            Remove it there to edit here.</span></div>
        </div>` })}` });
  }

  function wireBackendSection() {
    // Render from whatever is already cached so the tab is never blank, then
    // refresh each region as its route answers.
    renderAiNote();
    renderEpRows();
    renderModelSel();
    renderInstances();

    document.getElementById('backendEpAdd')?.addEventListener('click', () => {
      const list = document.getElementById('backendEpList');
      if (!list) return;
      list.insertAdjacentHTML('beforeend', epRowHtml(null, false));
      list.querySelectorAll('.settings-ep-x').forEach(x => { x.hidden = false; });
      wireEpRows();
      list.querySelector('.settings-ep-row:last-child .settings-ep-url')?.focus();
    });

    document.getElementById('backendModelSel')?.addEventListener('change', async (e) => {
      const sel = e.target;
      const value = sel.value || null;          // "" means Auto, which clears the choice
      sel.disabled = true;
      const { ok, data } = await bePost('/api/ai/model-choice', { model: value });
      sel.disabled = false;
      if (!ok) { showErrorToast(data, 'setting the model'); return; }
      if (backend.models) backend.models.current = data.family || data.model || value || '';
      showToast?.(value ? `Scanning with ${value}` : 'Auto for pictures, videos and documents');
      // A choice here sets both kinds (Auto clears both): show what decides now.
      refreshModelSel();
      // Which copies are loaded did not change, only which ones scans use.
      loadInstances();
    });

    beGet('/api/ai/endpoints').then(d => { if (d) backend.status = d; renderAiNote(); renderEpRows(); });
    // loadInstances pulls /api/ai/models too, so the picker is filled from the
    // same round trip that fills the table.
    loadInstances({ refresh: true });
    startBackendPoll();
  }

  /* Poll only while there is something to watch. The in-flight counts and the
     done totals move during a scan and are frozen the rest of the time, so the
     tick skips the request unless the AI scan is running (its section under
     the Activity button says so: importer.js keeps it running for exactly as
     long as the import queue is; idle, the button asks for nothing). */
  function startBackendPoll() {
    stopBackendPoll();
    _backendPoll = setInterval(() => {
      if (!isOpen() || !document.getElementById('backendInstHost')) { stopBackendPoll(); return; }
      // Costs nothing and keeps the age honest even when the tick below skips.
      renderCheckedAgo();
      // A copy that is loading moves too: its row has to turn into a real
      // instance (or an error) on its own, without the user pressing Refresh.
      const loading = (backend.instances?.jobs || []).some(j => j.state === 'loading');
      if (!loading && !(window.vaultActivity && window.vaultActivity.running('ai'))) return;
      // Always the cached registry, never a probe. The clone job watches `lms
      // ps` itself and refreshes the registry the moment its copy is up, so
      // this poll sees the new row without asking LM Studio anything.
      loadInstances();
    }, 5000);
  }

  function stopBackendPoll() {
    clearInterval(_backendPoll);
    _backendPoll = null;
  }

  // Renderer table (assigned above as bare globals to keep each section near
  // its wiring; collect them here).
  const RENDERERS = {
    settings:  RENDERERS_settings,
    general:   RENDERERS_general,       // Modern
    privacy:   RENDERERS_privacy,       // Modern
    // The AI pages open with "AI scan is off" while it is (css/ai-scan.css shows it).
    servers:   () => aiScanOffNote() + RENDERERS_backend(),   // Modern (draws RENDERERS_servers)
    library:   RENDERERS_library,
    faces:     () => (typeof facesSettingsHtml === 'function' ? facesSettingsHtml() : ''),
    shortcuts: () => (typeof shortcutsSettingsHtml === 'function' ? shortcutsSettingsHtml() : ''),
    stage:     () => (typeof stageSettingsHtml === 'function' ? stageSettingsHtml() : ''),
    sharing:   () => (typeof shareSettingsHtml === 'function' ? shareSettingsHtml() : ''),
    guides:    RENDERERS_guides,
    models:    () => aiScanOffNote() + (window.vaultScanSettingsHtml ? window.vaultScanSettingsHtml() : '') + RENDERERS_models(),
    seedpacks: () => aiScanOffNote() + RENDERERS_seedpacks(),
    cove:      RENDERERS_cove,
    about:     RENDERERS_about,
    backend:   () => aiScanOffNote() + RENDERERS_backend(),
  };

  /* ── Restore last session ────────────────────────────────────────────────── */

  // Called from player-core.js playMedia() whenever a file opens.
  window.vaultRecordLastOpened = function (id) {
    if (!settings.restoreSession) return;
    if (!id || settings._lastMediaId === id) return;
    settings._lastMediaId = id;
    save();
  };

  let _sessionRestored = false;
  async function maybeRestoreSession() {
    if (_sessionRestored) return;
    _sessionRestored = true;
    if (!settings.restoreSession) return;
    const id = settings._lastMediaId;
    if (!id) return;
    // The last file may sit on any page: fetch its row rather than assume.
    const media = (await Library.fetchRows([id]))[0] || null;
    if (!media) {
      // Row is gone — clear silently so we don't keep trying.
      settings._lastMediaId = null;
      save();
      return;
    }
    if (typeof playMedia !== 'function') return;
    // Its place in the queue (Next/Prev) needs the whole result list.
    await Library.waitIds();
    // Closing the player leaves the grid alone, with this one exception: the
    // user did not pick a page before this file opened itself, so the first
    // close may put the grid where the file is. player-core reads the flag.
    window.vaultRevealOnNextClose = true;
    playMedia({ filepath: media.filepath, filename: media.filename, media_type: media.media_type });
    // Open paused: playMedia's setup ends with a synchronous play() call, so
    // pausing here supersedes it (the superseded play() promise rejection is
    // already caught at the call site). The only other play() paths are
    // user-initiated (togglePlay), which must win.
    const el = document.querySelector('#mediaPlayerContent video, #mediaPlayerContent audio');
    if (el) el.pause();
  }

  /* ── Keyboard shortcut: Ctrl+Shift+H toggles privacy mode ─────────────────── */

  // This listener is registered before app.js's global keydown (settings.js is
  // loaded first), so when the settings modal owns the Escape we stop app.js's
  // handler from also running (its Escape closes the detail modal / popover).
  document.addEventListener('keydown', (e) => {
    // Tab and Shift+Tab stay inside an open page dialog (aria-modal).
    if (e.key === 'Tab' && isOpen()) {
      const dlg = openDialogEl();
      if (dlg) {
        const list = [...dlg.querySelectorAll('button, input, select, textarea, a[href], summary, [tabindex]:not([tabindex="-1"])')]
          .filter(el => !el.disabled && el.getClientRects().length > 0);
        if (list.length) {
          const first = list[0], last = list[list.length - 1];
          const inside = dlg.contains(document.activeElement);
          if (e.shiftKey && (!inside || document.activeElement === first)) { e.preventDefault(); last.focus(); }
          else if (!e.shiftKey && (!inside || document.activeElement === last)) { e.preventDefault(); first.focus(); }
        }
        return;
      }
    }
    if (e.key === 'Escape' && isOpen()) {
      // A small dialog inside the page goes first; Settings stays open.
      const dlg = openDialogEl();
      if (dlg) closePageDialog(dlg); else closeModal();
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && (e.key === 'H' || e.key === 'h')) {
      e.preventDefault();
      setPrivacyMode(!settings.privacyMode);
    }
  });

  /* ── Boot ────────────────────────────────────────────────────────────────── */

  function init() {
    buildGearButton();
    buildModalShell();
    updateGearBadge();
    // The server's queue concurrency resets with the process; the stored value
    // is the source of truth, so hand it over on every page load. Fire-and-
    // forget: nothing in the UI depends on the answer.
    pushWorkers(clampWorkers(settings.scanWorkers));
    // Warm the server-owned cache so the first modal open shows real values
    // rather than the defaults. Best-effort — a locked vault answers 423.
    // The same answer carries the settings file copy (see "Lasting copy").
    loadServerSettings().then(ok => { if (ok) syncFromServer(server); });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // The library finishes its first load asynchronously; database.js fires this
  // once. Restore the last session only after the rows are available.
  window.addEventListener('vault:library-loaded', maybeRestoreSession, { once: true });

  // Same signal, different job: only ask about missing files once there IS a
  // library, so a locked vault or a failed load never shows the banner.
  window.addEventListener('vault:library-loaded', () => checkMissingFiles(false), { once: true });
})();
