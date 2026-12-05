/* =========================================================================
   STAGE SUBTITLES - the pure rules for "Subtitles on Stage" (Settings ›
   Stage, On screen; the Stage bar's subtitles button), shared by the engine
   (lib/stage/engine.js), the Settings row (player-lib/stage-settings-ui.js),
   the remote (player-lib/stage-control.js) and the tests. No DOM, no network.

   - settingsOf(s)     the subtitle settings from Stage settings, defaults
                       filled in (a settings file from 3.12.1 has none: Off)
   - choose(o)         which track shows for the file on Stage, or null
   - pickHolds(o)      the menu pick that holds for the file on Stage, or null
   - langCode(raw)     a language as a two-letter code ('eng' → 'en')
   - voiceIndexer()    speaker colors, in the order speakers first speak
   - VOICE_COLORS      the player's speaker colors (player-subtitles.js
                       SUB_VOICE_COLORS; a test keeps the two the same)

   The settings: subsOn (the Subtitles pill on the Stage picture's Show
   line) and subsFor, kept while subsOn is off: 'all' (every file) or
   'other' (only files in another language). settingsOf reads them as one
   show: 'off' (subsOn off), 'on' ('all') or 'auto' ('other').

   Which track shows (choose):
   - Off: nothing, whatever was picked in the menu. The pick is kept on the
     file, so it is back when subtitles are turned on again in that file.
   - A row picked in the Stage bar's menu for the file on Stage wins, as
     long as it is still there and its source is still taken from. It lasts
     until the file changes (the engine keeps it on the file). The None row
     (NONE, 'none') is a pick too: nothing shows for that file.
   - On: Vault's English track, else Vault's original track (the player's
     rule, player-subtitles.js _subsResolvePick). Without one of those (or
     with "Vault's subtitles" off) and "The file's own" on: a track built
     into the file, English first, else the file's default, else the first.
   - Auto: Vault's English track only when the file's language is not
     English (the player's rule: Vault's original track says the language).
     Otherwise, with "The file's own" on: an English track built into the
     file, only when the sound playing is in another language. The sound
     track's own language mark says so; a sound track with no mark goes by
     the language Vault found for the file. Nothing is shown when neither
     says the file is in another language.
   ========================================================================= */

const StageSubs = (() => {
  const SHOW = ['off', 'on', 'auto'];          // settingsOf's show, from subsOn and subsFor
  const FOR = ['all', 'other'];                // subsFor: every file | only files in another language
  const SIZES = ['small', 'medium', 'large'];
  const PLACES = ['bottom', 'top'];
  const LOOKS = ['box', 'outline'];
  const DEFAULTS = Object.freeze({
    subsOn: false, subsFor: 'all', subsVault: true, subsFile: true, subsSize: 'medium', subsPlace: 'bottom', subsLook: 'box', subsSpeakers: true,
  });
  // Speaker colors: first speaker white, second yellow, then the usual karaoke set.
  const VOICE_COLORS = Object.freeze(['#ffffff', '#fce21a', '#22d3ee', '#4ade80', '#f472b6', '#fb923c']);

  /** The subtitle settings, every key valid (an unknown value: the default). */
  function settingsOf(s) {
    const src = s && typeof s === 'object' ? s : {};
    const pick = (k, list) => (list.includes(src[k]) ? src[k] : DEFAULTS[k]);
    const bool = (k) => (typeof src[k] === 'boolean' ? src[k] : DEFAULTS[k]);
    let vault = bool('subsVault');
    const file = bool('subsFile');
    if (!vault && !file) vault = true;          // never both off
    const on = bool('subsOn');
    const forWhat = pick('subsFor', FOR);
    return {
      show: !on ? 'off' : (forWhat === 'other' ? 'auto' : 'on'), on, for: forWhat, vault, file,
      size: pick('subsSize', SIZES), place: pick('subsPlace', PLACES), look: pick('subsLook', LOOKS),
      speakers: bool('subsSpeakers'),
    };
  }

  // ISO 639-2 codes (what files and mpv usually carry) to the two-letter
  // codes Vault uses, for the languages Vault names (lib/lang.js).
  const ISO3 = {
    eng: 'en', jpn: 'ja', kor: 'ko', zho: 'zh', chi: 'zh', spa: 'es', fra: 'fr', fre: 'fr', deu: 'de', ger: 'de',
    ita: 'it', por: 'pt', rus: 'ru', ara: 'ar', hin: 'hi', nld: 'nl', dut: 'nl', pol: 'pl', tur: 'tr', tha: 'th',
    vie: 'vi', ind: 'id', swe: 'sv', ces: 'cs', cze: 'cs', ukr: 'uk', ell: 'el', gre: 'el', heb: 'he', fin: 'fi',
    dan: 'da', hun: 'hu', ron: 'ro', rum: 'ro', nor: 'no', nob: 'no', tgl: 'tl', fas: 'fa', per: 'fa', msa: 'ms',
    may: 'ms', tam: 'ta',
  };
  const NO_LANG = new Set(['', 'und', 'unknown', 'zxx', 'mis', 'mul']);

  /** A language mark as a lowercase two-letter code where Vault knows it ('eng', 'en-US' → 'en'); '' for none. */
  function langCode(raw) {
    const s = String(raw == null ? '' : raw).trim().toLowerCase();
    const base = s.split(/[-_]/)[0];
    if (NO_LANG.has(base)) return '';
    if (base === 'english') return 'en';
    return ISO3[base] || base;
  }
  const isEnglish = (raw) => langCode(raw) === 'en';

  /** The reference of a track in the menu and in commands: 'v:<lang>' (Vault's) or 'f:<id>' (built into the file). */
  const vaultRef = (lang) => `v:${lang}`;
  const fileRef = (id) => `f:${id}`;
  const REF_RE = /^(?:v:(?:[a-z]{2,3}(?:[-_][a-z0-9]{1,8})?|unknown)|f:[1-9]\d{0,4})$/i;
  function parseRef(ref) {
    if (typeof ref !== 'string' || !REF_RE.test(ref)) return null;
    return ref[0] === 'v' ? { source: 'vault', lang: ref.slice(2) } : { source: 'file', id: Number(ref.slice(2)) };
  }
  // The None row of the menu ("None, hide them for this file"): a pick, never a track. Exactly this word.
  const NONE = 'none';
  /** A pick the menu may send: NONE or a track ref. */
  const isPick = (ref) => ref === NONE || parseRef(ref) !== null;

  const vTracksOf = (vault) => (vault && Array.isArray(vault.tracks) ? vault.tracks : []).filter(t => t && typeof t.lang === 'string');
  const fSubsOf = (file) => (file && Array.isArray(file.subs) ? file.subs : []).filter(t => t && Number.isInteger(t.id) && t.id > 0);
  /** Whether a track ref is one the file has, from a source taken from. */
  function hasTrack(st, vault, file, ref) {
    const p = parseRef(ref);
    if (!p) return false;
    if (p.source === 'vault') return st.vault && vTracksOf(vault).some(t => t.lang === p.lang);
    return st.file && fSubsOf(file).some(t => t.id === p.id);
  }

  /**
   * The pick that holds for the file on Stage: NONE, a track ref it still
   * has (from a source still taken from), or null (the rules choose). Says
   * nothing about Off: with subtitles off nothing shows whatever this is.
   */
  function pickHolds({ settings, vault = null, file = null, pick = null } = {}) {
    if (pick === NONE) return NONE;
    return pick && hasTrack(settingsOf(settings), vault, file, pick) ? pick : null;
  }

  /**
   * Which track shows: a ref ('v:en', 'f:3') or null.
   * o.settings  Stage settings (settingsOf)
   * o.vault     { tracks: [{ lang, kind }], sourceLang }: Vault's own tracks
   *             for the file (lib/subtitles service.infoFor); sourceLang is
   *             its original track's language, or null
   * o.file      { subs: [{ id, lang, title, default }], audio: [{ id, lang, selected }] }:
   *             the tracks built into the file, as mpv lists them (never the
   *             ones Vault added)
   * o.pick      what was picked in the menu for this file (a ref or NONE), or null
   */
  function choose({ settings, vault = null, file = null, pick = null } = {}) {
    const st = settingsOf(settings);
    // Off beats any pick: nothing shows while subtitles are off in Settings.
    if (st.show === 'off') return null;
    if (pick === NONE) return null;
    if (pick && hasTrack(st, vault, file, pick)) return pick;
    const vTracks = vTracksOf(vault);
    const fSubs = fSubsOf(file);
    const vEn = st.vault ? vTracks.find(t => t.lang === 'en') : null;
    const vOrig = st.vault ? vTracks.find(t => t.kind === 'original') : null;
    const fEn = st.file ? fSubs.find(t => isEnglish(t.lang)) : null;
    if (st.show === 'on') {
      const v = vEn || vOrig;
      if (v) return vaultRef(v.lang);
      if (!st.file || !fSubs.length) return null;
      const f = fEn || fSubs.find(t => t.default === true) || fSubs[0];
      return fileRef(f.id);
    }
    // Auto
    const sourceLang = vault && typeof vault.sourceLang === 'string' ? vault.sourceLang : null;
    if (vEn && sourceLang !== 'en') return vaultRef(vEn.lang);
    if (!fEn) return null;
    const audio = (file && Array.isArray(file.audio) ? file.audio : []).find(a => a && a.selected === true);
    const soundLang = audio ? langCode(audio.lang) : '';
    const other = soundLang ? soundLang !== 'en' : (!!sourceLang && langCode(sourceLang) !== 'en');
    return other ? fileRef(fEn.id) : null;
  }

  /**
   * Speaker colors in the order speakers first speak, as the player gives
   * them (first white, second yellow ...). Returns voice → index (0-based).
   */
  function voiceIndexer() {
    const seen = new Map();
    return (voice) => {
      if (!seen.has(voice)) seen.set(voice, seen.size);
      return seen.get(voice);
    };
  }
  const voiceColor = (i) => VOICE_COLORS[((Number(i) || 0) % VOICE_COLORS.length + VOICE_COLORS.length) % VOICE_COLORS.length];

  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const FOR_ROWS = [['all', 'Every file'], ['other', 'Other languages only']];
  // Said by the toast (stage-control.js subsMenu) and by the menu when subtitles are off.
  const OFF_WORDS = 'Subtitles on Stage are off. Turn them on in Settings › Stage › On screen.';

  /**
   * Which row of This file is in effect, from the tracks report: NONE, a
   * row's ref, or null (nothing marked). Off: nothing. A pick: that row.
   * No pick: the row the rules chose (on: true), if any.
   */
  function markedRef(tracks) {
    if (!tracks || tracks.subsOn === false) return null;
    if (tracks.pick === NONE) return NONE;
    if (typeof tracks.pick === 'string' && tracks.pick) return tracks.pick;
    const subs = Array.isArray(tracks.subs) ? tracks.subs : [];
    const shown = subs.find(t => t && t.on === true && t.disabled !== true);
    return shown ? String(shown.ref) : null;
  }

  // A subtitles job of Vault's that is still going (lib/subtitles service.infoFor status).
  const MAKING = ['queued', 'transcribing', 'translating'];
  const MAKE_WORDS = Object.freeze({
    offer: 'Make subtitles now', soon: 'takes a few minutes', own: "Vault's own",
    yet: 'No subtitles for this file yet', busy: 'Making subtitles',
    note: 'They show on Stage as soon as they are ready. You can close this menu.',
    ready: 'Subtitles are ready.', noSpeech: 'No speech found, so there are no subtitles for this file.',
    failed: 'Subtitles could not be made for this file.',
  });
  const hasVaultRows = (tracks) => (tracks && Array.isArray(tracks.subs) ? tracks.subs : []).some(t => t && /^v:/.test(String(t.ref)));

  /**
   * The Make subtitles now row of the menu: 'offer' (it can be clicked),
   * 'busy' (Vault is making them now) or null (no row). gen is the file's
   * subtitles info from the server (GET /api/media/:id/subtitles/info), or
   * null while it is not known (or the file cannot have subtitles, or this
   * is not mpv Stage): no row then. Only with subtitles on in Settings and
   * "Vault's subtitles" a source (vault), and never once Vault has tracks
   * for the file, unless a job for it is still going.
   */
  function makeRow({ on = false, vault = true, tracks = null, gen = null } = {}) {
    if (on !== true || vault !== true || !gen || typeof gen !== 'object') return null;
    if (MAKING.includes(gen.status)) return 'busy';
    if ((gen.status === 'none' || gen.status === 'error') && !hasVaultRows(tracks)) return 'offer';
    return null;
  }
  /** The info's progress as a whole percent, 0 to 100. */
  const pctOf = (gen) => {
    const n = Math.round(Number(gen && gen.progress));
    return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 0;
  };
  const PLUS_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 5v14M5 12h14"></path></svg>';
  const SPIN_SVG = '<svg class="sm-spin" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke-width="2.6" stroke-linecap="round" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="8" stroke="rgba(255,255,255,0.18)"></circle><path d="M12 4a8 8 0 0 1 8 8" stroke="currentColor"></path></svg>';

  /**
   * The Stage bar's subtitles menu (stage-control.js subsMenu), as markup.
   * Subtitles on (Settings › Stage › On screen): Every file or Other languages
   * only (the same setting as in Settings), this file's subtitle tracks with
   * None, and its sound tracks when it has more than one. Off: its sound
   * tracks only, and a line saying where to turn subtitles on. Every label and
   * sub-text is escaped here: track titles and languages come from the file,
   * through mpv.
   * on:     subtitles on Stage are on in Settings
   * for:    'all' | 'other' (subsFor)
   * tracks: the engine's report ({ subs, audio, subsOn, pick }) for the file on Stage, or null.
   * vault:  "Vault's subtitles" is a source (subsVault)
   * gen:    the file's subtitles info from the server, or null (makeRow)
   */
  function menuHtml({ on = false, for: forWhat = 'all', tracks = null, vault = true, gen = null } = {}) {
    const which = FOR.includes(forWhat) ? forWhat : 'all';
    // Each row's name, read out: its label, then its sub-text after a comma.
    const name = (label, sub) => `aria-label="${esc(sub ? `${label}, ${sub}` : label)}"`;
    const row = (attrs, checked, label, sub) => `<button type="button" role="menuitemradio" aria-checked="${checked ? 'true' : 'false'}" ${name(label, sub)} ${attrs}>`
      + `<span class="sm-check" aria-hidden="true">${checked ? '✓' : ''}</span><span class="sm-l">${esc(label)}</span>`
      + `${sub ? `<span class="sm-s">${esc(sub)}</span>` : ''}</button>`;
    const audio = (tracks && Array.isArray(tracks.audio) ? tracks.audio : []).filter(a => a && Number.isInteger(a.id));
    const sound = audio.length > 1
      ? '<div class="sm-h">Sound in this file</div>' + audio.map(a => row(`data-subs-audio="${a.id}"`, a.on === true, a.label, '')).join('')
      : '';
    if (on !== true) {
      return sound + (sound ? '<div class="sm-sep"></div>' : '') + `<div class="sm-note" data-subs-off-note>${esc(OFF_WORDS)}</div>`;
    }
    let html = '<div class="sm-h">Subtitles on Stage</div>'
      + FOR_ROWS.map(([v, label]) => row(`data-subs-for="${v}"`, v === which, label, '')).join('');
    const subs = (tracks && Array.isArray(tracks.subs) ? tracks.subs : []).filter(t => t && REF_RE.test(String(t.ref)));
    const marked = markedRef(tracks);
    html += '<div class="sm-sep"></div><div class="sm-h">This file</div>';
    // A row that cannot be picked (a track of Vault's too long for Stage) is
    // drawn like the quiet No subtitles row, with its reason as the sub-text.
    const off = (t) => `<button type="button" role="menuitem" aria-disabled="true" ${name(t.label, t.sub)} data-subs-off>`
      + `<span class="sm-check" aria-hidden="true"></span><span class="sm-l">${esc(t.label)}</span>`
      + `${t.sub ? `<span class="sm-s">${esc(t.sub)}</span>` : ''}</button>`;
    const make = makeRow({ on, vault, tracks, gen });
    const nothing = make ? MAKE_WORDS.yet : 'No subtitles for this file';
    html += subs.length
      ? subs.map(t => (t.disabled === true ? off(t) : row(`data-subs-ref="${esc(t.ref)}"`, marked === t.ref, t.label, t.sub))).join('')
        // None: only with a track it could hide.
        + (subs.some(t => t.disabled !== true) ? row(`data-subs-ref="${NONE}"`, marked === NONE, 'None', 'hide them for this file') : '')
      : `<button type="button" role="menuitem" aria-disabled="true" aria-label="${nothing}" data-subs-none><span class="sm-check" aria-hidden="true"></span><span class="sm-l">${nothing}</span></button>`;
    // Make subtitles now (Vault's own), under the file's rows; while Vault
    // makes them, a busy row with the percent and a line saying they come
    // by themselves. The info's stage text is only the busy row's tooltip.
    if (make) {
      const after = subs.length ? '<div class="sm-sep"></div>' : '';
      if (make === 'offer') {
        const sub = subs.length ? MAKE_WORDS.own : MAKE_WORDS.soon;
        html += after + `<button type="button" role="menuitem" ${name(MAKE_WORDS.offer, sub)} data-subs-make>`
          + `<span class="sm-check sm-plus" aria-hidden="true">${PLUS_SVG}</span><span class="sm-l">${esc(MAKE_WORDS.offer)}</span><span class="sm-s">${esc(sub)}</span></button>`;
      } else {
        const pct = pctOf(gen);
        const tip = typeof gen.stage === 'string' && gen.stage ? ` title="${esc(gen.stage)}"` : '';
        html += after + `<button type="button" role="menuitem" class="sm-busy" aria-disabled="true" aria-busy="true" aria-label="${esc(MAKE_WORDS.busy)}, ${pct} percent"${tip} data-subs-making>`
          + `<span class="sm-busy-line"><span class="sm-check" aria-hidden="true">${SPIN_SVG}</span><span class="sm-l">${esc(MAKE_WORDS.busy)}</span><span class="sm-s sm-pct">${pct}%</span></span>`
          + `<span class="sm-bar" role="progressbar" aria-label="${esc(MAKE_WORDS.busy)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><span class="sm-bar-fill" style="width: ${pct}%"></span></span></button>`
          + `<div class="sm-note sm-make-note">${esc(MAKE_WORDS.note)}</div>`;
      }
    }
    if (sound) html += '<div class="sm-sep"></div>' + sound;
    return html;
  }

  return { SHOW, FOR, SIZES, PLACES, LOOKS, DEFAULTS, VOICE_COLORS, NONE, settingsOf, langCode, isEnglish, vaultRef, fileRef, parseRef, REF_RE, isPick, pickHolds, choose, voiceIndexer, voiceColor, OFF_WORDS, markedRef, menuHtml, MAKING, MAKE_WORDS, makeRow };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = StageSubs;
if (typeof window !== 'undefined') window.StageSubs = StageSubs;
