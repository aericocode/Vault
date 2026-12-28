/**
 * Stage hub (PLAYLISTS_SPEC 5): the link between Control (the Vault window,
 * its mini player acting as the remote) and Stage (mpv's window, shared in
 * Discord).
 *
 * Control holds one server-sent event stream (GET /api/stage/events) and
 * sends commands (POST /api/stage/cmd). Stage is mpv, driven on the server by
 * the engine (lib/stage/engine.js): the hub hands it every command and takes
 * its reports (status, started, skipped, finished) to pass on to Control.
 *
 * The hub keeps the session as well as relaying it: what is on Stage, what
 * comes next, the volume, Hold. A Control tab that (re)connects gets all of
 * it at once ("sync"), so it can reload, or sit throttled in a background
 * tab, while Stage carries on by itself.
 *
 * Nothing here touches the library, the disk or mpv. createHub() takes the
 * Stage runner (stage-routes.js: the engine and the mpv process) and the
 * settings store as plain objects, so the tests drive it with fakes.
 */

const MEDIA_TYPES = new Set(['video', 'image', 'gif', 'audio']);
const VIA = new Set(['user', 'upnext', 'list']);
const REPEAT = new Set(['off', 'all', 'one']);
const ROLES = new Set(['control']);
const STAGE_STATES = new Set(['loading', 'playing', 'paused', 'picture', 'black', 'ended', 'waiting']);
const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
// What Stage may be handed to play after the file on it: Up next and the
// rest of the list. Long on purpose: the Vault tab that sends it is often in
// the background, where the browser slows its timers to once a minute or
// freezes the page outright, and Stage must keep playing on its own for
// hours (500 videos is days; even 8 s pictures last over an hour). Each item
// is about 200 bytes, well inside the server's 2 MB body limit.
const MAX_UPCOMING = 500;
const HEARTBEAT_MS = 15000;
// Subtitles on Stage: a track for the file on Stage, 'v:<lang>' (Vault's) or
// 'f:<id>' (built into the file); the engine checks it against the file's own list.
const SUB_REF_RE = /^(?:v:(?:[a-z]{2,3}(?:[-_][a-z0-9]{1,8})?|unknown)|f:[1-9]\d{0,4})$/i;
// The menu's None row (stage-subs.js NONE): exactly this word, lowercase, compared
// as a whole string (no pattern, so no case folding, spaces or line ends get in).
const SUB_NONE = 'none';
const subPickOk = (ref) => typeof ref === 'string' && (ref === SUB_NONE || SUB_REF_RE.test(ref));
const MAX_TRACKS = 64;               // menu rows a report may carry
const TRACK_TEXT_MAX = 80;
// The toy on Stage (lib/toys/stage-driver.js): what its report may say.
const TOY_STATES = new Set(['nosetup', 'off', 'connecting', 'unreachable', 'ready', 'finding', 'nobeats', 'paused', 'following']);
const TOY_WHY = new Set(['noanswer', 'notlovense', 'notoy']);
const TOY_BEATS = new Set(['none', 'queued', 'running', 'ready', 'nobeats', 'error']);
const TOY_NAME_MAX = 40;

/* ── Validation (pure) ─────────────────────────────────────────────────── */

const fin = (v) => typeof v === 'number' && Number.isFinite(v);
const nonNeg = (v) => fin(v) && v >= 0;

/**
 * One item as Stage needs it, or null. File paths never travel: the server
 * looks the path up from the id, in the library, when Stage plays it.
 */
function cleanItem(it) {
  if (!it || typeof it !== 'object') return null;
  if (typeof it.key !== 'string' || !KEY_RE.test(it.key)) return null;
  if (!Number.isInteger(it.id) || it.id <= 0) return null;
  if (!MEDIA_TYPES.has(it.media_type)) return null;
  if (typeof it.filename !== 'string' || it.filename.length > 1024) return null;
  return {
    key: it.key, id: it.id, media_type: it.media_type, filename: it.filename,
    duration: nonNeg(it.duration) ? it.duration : null,
    width: Number.isInteger(it.width) && it.width > 0 ? it.width : null,
    height: Number.isInteger(it.height) && it.height > 0 ? it.height : null,
    startAt: nonNeg(it.startAt) ? it.startAt : 0,
    via: VIA.has(it.via) ? it.via : 'user',
    index: Number.isInteger(it.index) && it.index >= -1 ? it.index : -1,
  };
}

/** { list } or { error } saying what is wrong with it. */
function cleanUpcoming(list) {
  if (list === undefined) return { list: [] };
  if (!Array.isArray(list)) return { error: 'upcoming must be a list of items.' };
  if (list.length > MAX_UPCOMING) return { error: `upcoming has ${list.length} items; Stage takes up to ${MAX_UPCOMING}.` };
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const c = cleanItem(list[i]);
    if (!c) return { error: `upcoming item ${i + 1} is not a file Stage can play: it needs key, id, media_type (video, image, gif or audio) and filename.` };
    out.push(c);
  }
  return { list: out };
}

/**
 * A command from Control, checked: { ok, cmd } or { ok: false, error }.
 * Commands: load, upcoming, play, pause, seek, volume, hold, privacy, close,
 * front, size, subs (a subtitle track for the file on Stage), audio (a sound track).
 */
function validateCommand(body, sizes = ['free']) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'Send a command object.' };
  const { type } = body;
  const repeatOk = (r) => r === undefined || REPEAT.has(r);
  switch (type) {
    case 'load': {
      const item = cleanItem(body.item);
      if (!item) return { ok: false, error: 'load needs an item: key, id, media_type, filename.' };
      const up = cleanUpcoming(body.upcoming);
      if (up.error) return { ok: false, error: up.error };
      const upcoming = up.list;
      if (!repeatOk(body.repeat)) return { ok: false, error: 'repeat must be off, all or one.' };
      // complete: upcoming is everything still to play (Control says so), so
      // its end is the end of the stream (the countdown, stage-countdown.js).
      return { ok: true, cmd: { type, item, upcoming, paused: body.paused === true, repeat: body.repeat || 'off', complete: body.complete === true } };
    }
    case 'upcoming': {
      const up = cleanUpcoming(body.upcoming);
      if (up.error) return { ok: false, error: up.error };
      const upcoming = up.list;
      if (!repeatOk(body.repeat)) return { ok: false, error: 'repeat must be off, all or one.' };
      if (body.forKey !== undefined && (typeof body.forKey !== 'string' || !KEY_RE.test(body.forKey))) return { ok: false, error: 'forKey must be an item key.' };
      return { ok: true, cmd: { type, upcoming, repeat: body.repeat || 'off', forKey: body.forKey || null, complete: body.complete === true } };
    }
    case 'close':
      // stop: the Stage bar's X, playback stops everywhere (no page hands the file back)
      if (body.stop !== undefined && typeof body.stop !== 'boolean') return { ok: false, error: 'stop must be true or false.' };
      return { ok: true, cmd: { type, stop: body.stop === true } };
    case 'play': case 'pause': case 'front':
      return { ok: true, cmd: { type } };
    case 'seek':
      if (!nonNeg(body.t)) return { ok: false, error: 'seek needs t, a time in seconds.' };
      return { ok: true, cmd: { type, t: body.t } };
    case 'volume':
      if (!fin(body.volume) || body.volume < 0 || body.volume > 1) return { ok: false, error: 'volume must be 0 to 1.' };
      if (body.muted !== undefined && typeof body.muted !== 'boolean') return { ok: false, error: 'muted must be true or false.' };
      return { ok: true, cmd: { type, volume: body.volume, muted: body.muted === true } };
    case 'hold':
      if (typeof body.on !== 'boolean') return { ok: false, error: 'hold needs on: true or false.' };
      return { ok: true, cmd: { type, on: body.on } };
    case 'privacy':
      if (typeof body.hideNames !== 'boolean') return { ok: false, error: 'privacy needs hideNames: true or false.' };
      return { ok: true, cmd: { type, hideNames: body.hideNames } };
    case 'size':
      if (!sizes.includes(body.preset)) return { ok: false, error: `size must be one of ${sizes.join(', ')}.` };
      return { ok: true, cmd: { type, preset: body.preset } };
    case 'subs':
      // A row of the Stage bar's subtitles menu, for the file on Stage. key:
      // the file the menu was drawn for (the engine ignores a pick that
      // arrives after another file has started). ref: a track, or 'none'
      // (None, hide them for this file).
      if (!subPickOk(body.ref)) return { ok: false, error: 'subs needs ref, a subtitle track of the file on Stage or none.' };
      if (typeof body.key !== 'string' || !KEY_RE.test(body.key)) return { ok: false, error: 'subs needs key, the item key of the file on Stage.' };
      return { ok: true, cmd: { type, ref: body.ref, key: body.key } };
    case 'audio':
      if (!Number.isInteger(body.id) || body.id <= 0 || body.id > 99999) return { ok: false, error: 'audio needs id, a sound track of the file on Stage.' };
      if (typeof body.key !== 'string' || !KEY_RE.test(body.key)) return { ok: false, error: 'audio needs key, the item key of the file on Stage.' };
      return { ok: true, cmd: { type, id: body.id, key: body.key } };
    case 'toy': {
      // The Stage bar's toy menu: exactly one of { pause: true|false } ("Pause
      // the toy", until un-paused or Stage closes) or { retry: true } (try
      // the app again now). Nothing else rides along.
      const keys = Object.keys(body).filter(k => k !== 'type');
      if (keys.length === 1 && keys[0] === 'pause' && typeof body.pause === 'boolean') return { ok: true, cmd: { type, pause: body.pause } };
      if (keys.length === 1 && keys[0] === 'retry' && body.retry === true) return { ok: true, cmd: { type, retry: true } };
      return { ok: false, error: 'toy needs exactly one of pause (true or false) or retry (true).' };
    }
    default:
      return { ok: false, error: 'Unknown Stage command.' };
  }
}

/** A toy's name for the bar: one short plain line, nothing that means anything in HTML. */
function toyName(v) {
  if (typeof v !== 'string') return '';
  return Array.from(trackText(v).replace(/[<>&"'`]+/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, TOY_NAME_MAX).join('').trim();
}

/** Text from a file (a track's title or language) as one short plain line. */
function trackText(v) {
  if (typeof v !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return Array.from(v.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, TRACK_TEXT_MAX).join('');
}

/** The tracks report's lists, kept to their fixed shape: { subs, audio } or null. */
function cleanTracks(body) {
  if (!Array.isArray(body.subs) || !Array.isArray(body.audio)) return null;
  const subs = body.subs.slice(0, MAX_TRACKS).filter(r => r && typeof r.ref === 'string' && SUB_REF_RE.test(r.ref))
    // disabled: a row that cannot be picked (a track of Vault's too long for Stage).
    .map(r => ({ ref: r.ref, label: trackText(r.label), sub: trackText(r.sub), on: r.on === true && r.disabled !== true, ...(r.disabled === true ? { disabled: true } : {}) }));
  const audio = body.audio.slice(0, MAX_TRACKS).filter(r => r && Number.isInteger(r.id) && r.id > 0 && r.id <= 99999)
    .map(r => ({ id: r.id, label: trackText(r.label), on: r.on === true }));
  // pick: the menu pick that holds, 'none' or the ref of one of the rows
  // above that can be picked; anything else is no pick (null).
  const pickable = new Set(subs.filter(r => r.disabled !== true).map(r => r.ref));
  const pick = body.pick === SUB_NONE || (typeof body.pick === 'string' && pickable.has(body.pick)) ? body.pick : null;
  return { subs, audio, pick };
}

/**
 * A report from the engine, checked: { ok, rep } or { ok: false, error }.
 * Reports: status, started, skipped, finished, tracks (the file's subtitle and sound tracks). (They come from Vault's own
 * engine, never from a page; the check keeps their shape fixed all the same.)
 */
function validateReport(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'Send a report object.' };
  const keyOk = (k) => typeof k === 'string' && KEY_RE.test(k);
  const { type } = body;
  switch (type) {
    case 'finished':
      return { ok: true, rep: { type } };
    case 'status': {
      if (body.key !== null && body.key !== undefined && !keyOk(body.key)) return { ok: false, error: 'status key must be an item key.' };
      if (!STAGE_STATES.has(body.state)) return { ok: false, error: 'status needs a state.' };
      return {
        ok: true,
        rep: {
          type, key: body.key || null, state: body.state,
          t: nonNeg(body.t) ? body.t : 0, d: nonNeg(body.d) ? body.d : 0,
          paused: body.paused === true, hold: body.hold === true,
          // Seconds to the end of what Stage was handed (null: not known), for the bar.
          left: nonNeg(body.left) ? body.left : null, about: body.about === true,
        },
      };
    }
    case 'started':
      if (!keyOk(body.key)) return { ok: false, error: 'started needs the item key.' };
      return { ok: true, rep: { type, key: body.key, auto: body.auto === true } };
    case 'skipped':
      if (!keyOk(body.key)) return { ok: false, error: 'skipped needs the item key.' };
      // failed: mpv itself could not play the file (not a missing file or a lock).
      return { ok: true, rep: { type, key: body.key, reason: typeof body.reason === 'string' ? body.reason.slice(0, 200) : '', failed: body.failed === true } };
    case 'tracks': {
      // The subtitle and sound tracks of the file on Stage (the Stage bar's subtitles menu).
      if (!keyOk(body.key)) return { ok: false, error: 'tracks needs the item key.' };
      const t = cleanTracks(body);
      if (!t) return { ok: false, error: 'tracks needs subs and audio lists.' };
      // subsOn: subtitles on in Settings as the engine applied them; pick: what was picked in the menu and holds (null while off).
      const subsOn = body.subsOn === true;
      return { ok: true, rep: { type, key: body.key, subs: t.subs, audio: t.audio, showing: body.showing === true, subsOn, pick: subsOn ? t.pick : null } };
    }
    case 'toy': {
      // The toy on Stage, for the Stage bar. Rebuilt field by field: nothing
      // else (an address, a level, the app's own words) can ride along.
      if (!TOY_STATES.has(body.state)) return { ok: false, error: 'toy needs a state.' };
      const rep = { type, state: body.state, name: toyName(body.name) };
      if ((body.state === 'finding' || body.state === 'nobeats') && body.beats && typeof body.beats === 'object' && TOY_BEATS.has(body.beats.status)) {
        const p = Number.isFinite(body.beats.progress) ? Math.max(0, Math.min(100, Math.round(body.beats.progress))) : 0;
        rep.beats = { status: body.beats.status, progress: p };
      }
      if (body.state === 'unreachable' && TOY_WHY.has(body.why)) rep.why = body.why;
      return { ok: true, rep };
    }
    default:
      return { ok: false, error: 'Unknown Stage report.' };
  }
}

/* ── The hub ───────────────────────────────────────────────────────────── */

/**
 * @param {object} deps
 * @param {object} deps.stage     { alive(), command(c), front(), size(preset), close(), position(),
 *                                  lock(), unlock(session), settingsChanged(settings) }
 * @param {object} deps.settings  { get(): settings, sizes: [...] }
 * @param {boolean} [deps.forceMute]  test servers: Stage never makes a sound
 * @param {object} [deps.log]      the set log (lib/stage/setlog.js): { start, playing, stop, close }
 */
function createHub({ stage, settings, forceMute = false, heartbeatMs = HEARTBEAT_MS, log = null } = {}) {
  const clients = new Map();     // id -> { role, res }
  let nextId = 1;
  let heartbeat = null;
  const sizes = (settings && settings.sizes) || ['free'];
  const has = (name) => !!stage && typeof stage[name] === 'function';
  const alive = () => has('alive') && stage.alive();
  // The set log hears what Stage plays; it never gets in Stage's way.
  const toLog = (fn, ...a) => { if (log && typeof log[fn] === 'function') { try { log[fn](...a); } catch {} } };

  const blank = () => ({
    open: false, mode: null, current: null, upcoming: [], repeat: 'off', complete: false,
    paused: false, hold: false, locked: false, volume: 1, muted: false,
    status: null, closing: false, closeStop: false, openedAt: 0, resume: false, hideNames: false, tracks: null,
    toy: null,               // the toy on Stage's last report (null: none yet, or Stage closed)
    failedIds: new Set(),
  });
  let s = blank();
  // Every item handed to the engine lately, by key: mpv may already be
  // starting one that a newer upcoming list from Control has since replaced.
  const handed = new Map();
  const loadedKeys = new Set();     // keys of the loads taken lately (a load sent twice plays once)
  const MAX_HANDED = 2 * MAX_UPCOMING + 16;
  function remember(items) {
    for (const it of items) {
      handed.delete(it.key);
      handed.set(it.key, it);
      if (handed.size > MAX_HANDED) handed.delete(handed.keys().next().value);
    }
  }

  function write(res, event, data) {
    try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* gone; its close handler tidies up */ }
  }

  function send(event, data) {
    for (const c of clients.values()) write(c.res, event, data);
  }

  function stageSettings() {
    const st = settings && typeof settings.get === 'function' ? settings.get() : {};
    return { ...st, forceMute: !!forceMute, hostMode: s.mode };
  }

  /**
   * How Control judges files while mpv is Stage (playback-decide.js
   * decideMpv): the decoders the running mpv reported (null: not known),
   * and the files it already failed on this session (ids), never handed
   * to it again.
   */
  function mpvJudge() {
    const caps = has('caps') ? stage.caps() : null;
    return { mpvCaps: caps && Array.isArray(caps.codecs) ? caps.codecs : null, mpvFailed: [...s.failedIds] };
  }

  /** What a Control tab that connects (or asks) needs to pick up where things are. */
  function snapshot() {
    return {
      open: s.open, mode: s.mode, current: s.current, upcoming: s.upcoming, repeat: s.repeat, complete: s.complete,
      paused: s.paused, hold: s.hold, locked: s.locked, volume: s.volume, muted: s.muted,
      status: s.status, resume: s.resume, hideNames: s.hideNames, tracks: s.tracks, toy: s.toy, ...mpvJudge(),
    };
  }

  function ensureHeartbeat() {
    if (heartbeat || !heartbeatMs) return;
    heartbeat = setInterval(() => {
      if (!clients.size) { clearInterval(heartbeat); heartbeat = null; return; }
      for (const c of clients.values()) { try { c.res.write(': ping\n\n'); } catch {} }
    }, heartbeatMs);
    if (heartbeat.unref) heartbeat.unref();
  }

  /** Where Stage was, for the hand-back to the mini player. */
  function lastSpot() {
    let t = s.current ? s.current.startAt : 0;
    if (s.status && s.current && s.status.key === s.current.key) t = s.status.t;
    return { current: s.current, t, paused: s.paused || s.hold };
  }

  /** The Stage window went away: say how, and start over. */
  function ended(how) {
    if (!s.open) return;
    // A Close that stops says so: no Control page hands the file back then.
    const last = { ...lastSpot(), stop: how === 'closed' && s.closeStop === true };
    const keep = { volume: s.volume, muted: s.muted };
    s = { ...blank(), ...keep };
    // Closed: the set ends. Gone (mpv went away by itself): nothing plays, the set stays open a while.
    toLog(how === 'closed' ? 'close' : 'stop');
    handed.clear();
    loadedKeys.clear();
    send(how, last);
  }

  /** Hold a server-sent event stream open for one Control page. Returns the client id. */
  function attach(role, req, res) {
    const id = nextId++;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    clients.set(id, { role, res });
    ensureHeartbeat();
    write(res, 'sync', { ...snapshot(), settings: stageSettings() });
    const drop = () => { clients.delete(id); };
    req.on('close', drop);
    res.on('close', drop);
    return id;
  }

  /**
   * The level a new Stage starts at: the player's, sent along by the page that
   * opens it. An open Stage keeps its own.
   */
  function startLevel(body) {
    if (s.open || !body || body.volume === undefined) return;
    const v = validateCommand({ type: 'volume', volume: body.volume, muted: body.muted === true });
    if (v.ok) { s.volume = v.cmd.volume; s.muted = v.cmd.muted; }
  }

  /** mpv started (or was brought to the front). */
  function opened(mode = 'mpv') {
    s.mode = mode;
    // A new Stage: a Close from the session before is not this one's.
    s.closing = false;
    if (!s.open) { s.open = true; s.openedAt = Date.now(); }
    send('opened', { mode, ...mpvJudge() });
  }

  /** What mpv decodes became known (read after it opened): every Control tab hears it. */
  function mpvChanged() {
    if (s.open) send('mpvjudge', mpvJudge());
  }

  /** mpv's process ended. byUser: Vault closed it (Control's Close, the window's own close button). */
  function stageExited({ byUser = false } = {}) {
    ended(byUser || s.closing ? 'closed' : 'gone');
  }

  /**
   * The window's own close button: Stage closes the way Control's Close does.
   * stop: Control's Close that stops playback (the Stage bar's X).
   */
  function closeRequested({ stop = false } = {}) {
    if (!s.open) return;
    if (stop) s.closeStop = true;
    if (has('position')) {
      const pos = stage.position();
      if (pos && s.current && pos.key === s.current.key) {
        s.status = { ...(s.status || {}), key: pos.key, t: pos.t, paused: pos.paused };
        if (!s.hold) s.paused = pos.paused === true;
      }
    }
    s.closing = true;
    if (alive() && has('close')) stage.close();
    else ended('closed');
  }

  /** A command from Control. Returns { status, body } for the route. */
  function command(body) {
    if (s.locked) return { status: 423, body: { error: 'Vault is locked. Unlock it first.', code: 'VAULT_LOCKED' } };
    const v = validateCommand(body, sizes);
    if (!v.ok) return { status: 400, body: { error: v.error } };
    const c = v.cmd;
    if (!s.open && c.type !== 'close') return { status: 409, body: { error: 'Stage is not open.', code: 'STAGE_CLOSED' } };
    switch (c.type) {
      case 'load':
        // The same load again (Control tried again after a network error the
        // first one got through): already done, the file is not restarted.
        // Every load carries a key of its own, so the key says it is the same.
        if (loadedKeys.has(c.item.key)) return { status: 200, body: { ok: true, duplicate: true } };
        loadedKeys.add(c.item.key);
        if (loadedKeys.size > 64) loadedKeys.delete(loadedKeys.values().next().value);
        s.current = c.item;
        s.failedIds.delete(c.item.id);       // sent on purpose: mpv gets another go at it (engine.js)
        s.upcoming = c.upcoming;
        s.repeat = c.repeat;
        s.complete = c.complete;
        s.paused = c.paused;
        s.status = { key: c.item.key, state: 'loading', t: c.item.startAt, d: c.item.duration || 0, paused: c.paused, hold: s.hold };
        s.tracks = null;
        remember([c.item, ...c.upcoming]);
        break;
      case 'upcoming':
        // An answer for an item Stage has already moved past is stale.
        if (c.forKey && s.current && c.forKey !== s.current.key) return { status: 200, body: { ok: true, stale: true } };
        s.upcoming = c.upcoming;
        s.repeat = c.repeat;
        s.complete = c.complete;
        remember(c.upcoming);
        break;
      case 'play': s.paused = false; break;
      case 'pause': s.paused = true; break;
      case 'seek': break;
      case 'volume': s.volume = c.volume; s.muted = c.muted; break;
      case 'hold': s.hold = c.on; if (!c.on) s.resume = false; break;
      case 'privacy':
        // Vault's privacy mode hides file names: none kept here either (a
        // Control tab that reconnects gets none, mpv draws none). Turned off,
        // Control sends the files again with their names.
        s.hideNames = c.hideNames;
        if (c.hideNames) {
          if (s.current) s.current = { ...s.current, filename: '' };
          s.upcoming = s.upcoming.map(u => ({ ...u, filename: '' }));
          for (const [k, it] of handed) handed.set(k, { ...it, filename: '' });
          // Track titles from the file may name it too: the engine reports
          // the tracks again without them (lib/stage/mpv-subs.js menuRows).
          s.tracks = null;
          // The toy's name too (the driver reports it again as "Toy").
          if (s.toy && s.toy.name) s.toy = { ...s.toy, name: 'Toy' };
        }
        break;
      case 'front':
        if (alive() && has('front')) stage.front();
        return { status: 200, body: { ok: true } };
      case 'size':
        if (alive() && has('size')) stage.size(c.preset);
        return { status: 200, body: { ok: true } };
      case 'close': {
        if (!s.open) return { status: 200, body: { ok: true, last: lastSpot() } };
        closeRequested({ stop: c.stop === true });
        return { status: 200, body: { ok: true, last: lastSpot() } };
      }
      default: break;
    }
    if (has('command')) stage.command(c);
    // Other Control tabs follow along.
    send('cmd', c);
    return { status: 200, body: { ok: true } };
  }

  /** A report from the engine. Returns { status, body }. */
  function report(body) {
    if (s.locked) return { status: 423, body: { error: 'Vault is locked. Unlock it first.', code: 'VAULT_LOCKED' } };
    const v = validateReport(body);
    if (!v.ok) return { status: 400, body: { error: v.error } };
    const r = v.rep;
    switch (r.type) {
      case 'status':
        s.status = r;
        // On Hold the engine reports paused; what Control asked for stays.
        if (s.current && r.key === s.current.key && !r.hold) s.paused = r.paused;
        toLog('playing', (r.state === 'playing' || r.state === 'picture') && !r.paused && !r.hold, r.key);
        break;
      case 'started': {
        // Stage moved on by itself to one of the files it was given.
        if (!s.current || r.key !== s.current.key) {
          const i = s.upcoming.findIndex(u => u.key === r.key);
          if (i !== -1) {
            s.current = s.upcoming[i];
            s.upcoming = s.upcoming.slice(i + 1);
          } else if (handed.has(r.key)) {
            // A file mpv had lined up and started just as Control replaced it
            // (Up next changed as a file ended): it is what Stage plays now.
            // Control's newer list stays next; Control counts this one as
            // played and sends what comes after it.
            s.current = handed.get(r.key);
            s.upcoming = s.upcoming.filter(u => u.key !== r.key);
          } else {
            return { status: 409, body: { error: 'Stage started a file it was not given.', code: 'UNKNOWN_KEY' } };
          }
          s.paused = false;
          s.tracks = null;
        }
        toLog('start', { id: s.current.id, title: s.current.filename, key: s.current.key });
        send('started', { item: s.current, auto: r.auto, upcoming: s.upcoming });
        return { status: 200, body: { ok: true } };
      }
      case 'skipped': {
        const item = (s.current && s.current.key === r.key) ? s.current : s.upcoming.find(u => u.key === r.key) || handed.get(r.key) || null;
        s.upcoming = s.upcoming.filter(u => u.key !== r.key);
        if (s.current && s.current.key === r.key) toLog('stop');
        // mpv could not play it: remembered for the rest of this Stage, so no list hands it over again.
        if (r.failed && item && Number.isInteger(item.id) && s.failedIds.size < 10000) s.failedIds.add(item.id);
        send('skipped', { key: r.key, item, reason: r.reason, ...(r.failed ? { failed: true } : {}) });
        return { status: 200, body: { ok: true } };
      }
      case 'finished':
        s.status = { ...(s.status || {}), state: 'black' };
        // No file on Stage: no tracks either (the subtitles button goes out).
        s.tracks = null;
        toLog('stop');
        send('finished', { current: s.current });
        return { status: 200, body: { ok: true } };
      default: break;
    }
    // The file on Stage's tracks, kept for a Control tab that connects later.
    if (r.type === 'tracks') { if (!s.current || r.key !== s.current.key) return { status: 200, body: { ok: true, stale: true } }; s.tracks = r; }
    // The toy on Stage: kept for a Control tab that connects later (only while Stage is open).
    if (r.type === 'toy') { if (!s.open) return { status: 200, body: { ok: true, stale: true } }; s.toy = r; }
    send(r.type, r);
    return { status: 200, body: { ok: true } };
  }

  /** Vault locked: black at once, every stream told and closed. The session waits for the unlock. */
  function lock() {
    s.locked = true;
    toLog('playing', false);
    if (s.open) {
      // Black and paused; whether it was playing decides what Hold off does after the unlock.
      if (!s.hold) s.resume = !s.paused;
      s.hold = true;
      s.paused = true;
      if (has('lock')) stage.lock();
    }
    const all = [...clients.values()];
    clients.clear();
    for (const c of all) {
      write(c.res, 'locked', {});
      try { c.res.end(); } catch {}
    }
  }

  /** Unlocked: an mpv still open picks the file up again, paused under Hold. */
  function unlock() {
    s.locked = false;
    if (!s.open) return;
    if (!alive()) { ended('gone'); return; }
    if (has('unlock')) stage.unlock(snapshot());
  }

  /** Settings changed on the Settings page: mpv and the remote follow at once. */
  function settingsChanged() {
    const st = stageSettings();
    send('settings', st);
    if (alive() && has('settingsChanged')) stage.settingsChanged(st);
  }

  function state() { return snapshot(); }
  function count() { return clients.size; }

  function close() {
    clearInterval(heartbeat);
    heartbeat = null;
    for (const c of clients.values()) { try { c.res.end(); } catch {} }
    clients.clear();
  }

  return { attach, command, report, startLevel, opened, stageExited, closeRequested, lock, unlock, settingsChanged, state, mpvJudge, mpvChanged, count, close, _session: () => s };
}

module.exports = { createHub, validateCommand, validateReport, cleanItem, ROLES, MEDIA_TYPES, MAX_UPCOMING, STAGE_STATES, TOY_STATES };
