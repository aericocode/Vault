/**
 * Times in notes, in a VM: one renderer and one click route for the player's
 * Info panel, the library's Info panel and the preview pane
 * (player-lib/notes.js, player-lib/dock-edit.js).
 *
 * The bugs this covers:
 * - The preview pane's Notes showed note text as plain text (no time links)
 *   and had no clock button to put in the current time.
 * - A time clicked in the Info panel opened the file and waited for a
 *   loadedmetadata in #mediaPlayerContent only: a file that went to Stage, or
 *   played in the mini player (Basic Stage), started from the start. The time
 *   now goes to playMedia as startAt (Stage takes it as its start too).
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', 'player-lib', rel), 'utf8');

const ROWS = [
  { id: 7, filepath: 'D:\\Media\\Night\'s Drive.mp4', filename: "Night's Drive.mp4", media_type: 'video', duration_seconds: 4000 },
  { id: 8, filepath: 'D:\\Media\\Song.mp3', filename: 'Song.mp3', media_type: 'audio', duration_seconds: 30 },
  { id: 9, filepath: 'D:\\Media\\Pic.jpg', filename: 'Pic.jpg', media_type: 'image' },
];

function fakeEl({ id = 7, where = '#mediaPlayerContent', currentTime = 0, duration = 4000, readyState = 4 } = {}) {
  const listeners = {};
  return {
    // dataset.startDone: viewtracker.js has run its start step for this load
    tagName: 'VIDEO', isConnected: true, currentTime, duration, readyState, played: 0, paused: false,
    dataset: readyState >= 1 ? { startDone: '1' } : {},
    closest: (sel) => (sel.split(',').map(s => s.trim()).includes(where) ? {} : null),
    play() { this.played++; this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    /** The element's metadata arrives: its own listeners run (once). */
    loaded() { this.readyState = 1; this.dataset.startDone = '1'; const fns = listeners.loadedmetadata || []; listeners.loadedmetadata = []; fns.forEach(fn => fn({ target: this })); },
    _id: id,
  };
}

/** notes.js + dock-edit.js with a fake library, player state and Stage. */
function load() {
  const noop = () => {};
  const calls = { playMedia: [], toast: [], closeModal: 0, loop: [] };
  const ctx = {
    Math, Number, String, Array, Object, RegExp, JSON, Map, Set, Promise, Date, console,
    document: { addEventListener: noop, querySelector: () => null, querySelectorAll: () => [] },
    escapeHtml: (s) => (s ? String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') : ''),
    safeParseJSON: (s, d) => { try { return JSON.parse(s); } catch { return d; } },
    formatDuration: (s) => {
      if (!s) return '';
      const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
      return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
    },
    // viewtracker.js's clamp (loaded there in the page)
    playStartTarget: (s, d) => (!(d > 0) || !Number.isFinite(d) || s < d ? Math.max(0, s) : Math.max(0, d - 3)),
    vaultIconSwap: (emoji, name) => `<svg data-icon="${name}"></svg>`,
    setAbLoop: (a, b) => calls.loop.push([a, b]),
    Library: {
      rowByPath: (p) => ROWS.find(r => r.filepath === p) || null,
    },
    getMediaById: (id) => ROWS.find(r => r.id === id) || null,
    showToast: (m) => calls.toast.push(m),
    closeModal: () => { calls.closeModal++; },
    playMedia: (md, opts) => calls.playMedia.push({ md, opts }),
    currentMediaState: { element: null, playbackMediaId: null, currentMediaData: null },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(`${read('notes.js')}\n${read('dock-edit.js')}
    globalThis.__t = { _parseTs, linkifyTimestamps, renderNotesList, playMediaAt, seekToNoteTimestamp, loopNoteRange,
      notePlayingSource, insertCurrentTimestamp, insertNoteTime, dockNotesListHtml, dockEditPartHtml };`, ctx);
  return { ...ctx.__t, ctx, calls };
}

const pathOf = (id) => ROWS.find(r => r.id === id).filepath;
const jsPath = (p) => p.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

/* ── One renderer ─────────────────────────────────────────────────────── */

test('preview pane notes: times are links, made exactly as in the Info panel', () => {
  const T = load();
  const text = 'cut at 0:15, again 12:34 and 1:02:03, loop 0:41-1:03';
  const notes = [{ text, timestamp: 'Dec 1' }];
  const dock = T.dockNotesListHtml({ id: 7, filepath: pathOf(7), user_notes: JSON.stringify(notes) });
  const panel = T.renderNotesList(notes, jsPath(T.ctx.escapeHtml(pathOf(7))));
  const linksOf = (html) => [...html.matchAll(/<a class="note-ts[^"]*"[\s\S]*?<\/a>/g)].map(m => m[0]);
  assert.strictEqual(linksOf(dock).length, 4);
  assert.deepStrictEqual(linksOf(dock), linksOf(panel), 'same links in both places');
  assert.ok(dock.includes(`seekToNoteTimestamp('${jsPath(pathOf(7))}', '1:02:03')`), 'h:mm:ss, path with a quote escaped');
  assert.ok(dock.includes("loopNoteRange("), 'a range loops');
});

test('preview pane notes: ratios, clock-like words and other numbers stay plain text', () => {
  const T = load();
  for (const text of ['shot in 16:9', 'at 4:5 ratio', '123:45', '1:5', 'v2.0', '10:30am-ish']) {
    const html = T.dockNotesListHtml({ id: 7, filepath: pathOf(7), user_notes: JSON.stringify([{ text }]) });
    assert.ok(!html.includes('note-ts'), text);
  }
});

test('preview pane notes: note text stays escaped (no markup gets in)', () => {
  const T = load();
  const text = '<img src=x onerror="alert(1)"> at 0:15 <b>bold</b>';
  const html = T.dockNotesListHtml({ id: 7, filepath: pathOf(7), user_notes: JSON.stringify([{ text, timestamp: '<i>t</i>' }]) });
  assert.ok(!/<img|<b>|<i>/.test(html), html);
  assert.ok(html.includes('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;'));
  assert.ok(html.includes('>0:15</a>'), 'the time is still a link');
});

test('preview pane notes: the clock button shows for videos and sound only', () => {
  const T = load();
  const part = (m) => T.dockEditPartHtml({ ...m, user_notes: '' }, 'notes');
  for (const id of [7, 8]) {
    const html = part(ROWS.find(r => r.id === id));
    assert.match(html, /<button type="button" class="dock-btn dock-btn-icon dock-note-clock" data-dock-act="note-time"/);
    assert.match(html, /aria-label="Put the current time in the note"/);
    assert.ok(html.indexOf('dock-note-clock') < html.indexOf('dock-note-input'), 'left of the box, as in the player');
  }
  assert.ok(!part(ROWS[2]).includes('dock-note-clock'), 'a picture has no time');
});

/* ── The clock button ─────────────────────────────────────────────────── */

function noteInput(value = '', caret = value.length) {
  return { value, selectionStart: caret, selectionEnd: caret, focused: false, focus() { this.focused = true; }, setSelectionRange(a) { this.selectionStart = this.selectionEnd = a; } };
}
const dockSection = (id, input) => ({ closest: () => ({ dataset: { id: String(id) }, querySelector: () => input }) });

test('clock: the preview pane puts in the time this file plays at in the mini player', () => {
  const T = load();
  T.ctx.currentMediaState = { element: fakeEl({ where: '#miniPlayerMedia', currentTime: 3723.6 }), playbackMediaId: 7 };
  const input = noteInput('drop at');
  T.insertCurrentTimestamp(dockSection(7, input));
  assert.strictEqual(input.value, 'drop at 1:02:03 ');
  assert.ok(input.focused);
});

test('clock: at the caret, spaced from the words on both sides', () => {
  const T = load();
  const input = noteInput('ab', 1);
  T.insertNoteTime(input, '0:05');
  assert.strictEqual(input.value, 'a 0:05 b');
  assert.strictEqual(input.selectionStart, 7);
});

test('clock: nothing goes in when another file plays, or nothing plays; it says why', () => {
  const T = load();
  const input = noteInput('x');
  T.ctx.currentMediaState = { element: fakeEl({ currentTime: 50 }), playbackMediaId: 8 };
  T.insertCurrentTimestamp(dockSection(7, input));
  T.ctx.currentMediaState = { element: null, playbackMediaId: null };
  T.insertCurrentTimestamp(dockSection(7, input));
  assert.strictEqual(input.value, 'x');
  assert.strictEqual(T.calls.toast.length, 2);
  assert.match(T.calls.toast[0], /Play this file first/);
});

test('clock: Stage (mpv) showing this file gives its time', () => {
  const T = load();
  T.ctx.StageControl = { isOpen: () => true, basicOn: () => false, currentId: () => 7, proxy: { currentTime: 75.2, duration: 4000 } };
  const input = noteInput('');
  T.insertCurrentTimestamp(dockSection(7, input));
  assert.strictEqual(input.value, '1:15 ');
});

/* ── One click route ──────────────────────────────────────────────────── */

test('time click, nothing playing: opens the file with that start (no wait on a player event)', () => {
  const T = load();
  T.seekToNoteTimestamp(pathOf(7), '1:02:03');
  assert.strictEqual(T.calls.playMedia.length, 1);
  const { md, opts } = T.calls.playMedia[0];
  assert.strictEqual(md.id, 7);
  assert.strictEqual(md.filepath, pathOf(7));
  assert.strictEqual(opts.startAt, 3723);
  assert.strictEqual(T.calls.closeModal, 1, 'the library Info panel closes');
});

test('time click, this file in the player or mini player: seeks it in place and plays', () => {
  for (const where of ['#mediaPlayerContent', '#miniPlayerMedia']) {
    const T = load();
    const el = fakeEl({ where, currentTime: 2 });
    T.ctx.currentMediaState = { element: el, playbackMediaId: 7 };
    T.seekToNoteTimestamp(pathOf(7), '12:34');
    assert.strictEqual(el.currentTime, 754, where);
    assert.strictEqual(el.played, 1);
    assert.strictEqual(T.calls.playMedia.length, 0, 'not reopened');
  }
});

test('time click, another file playing: opens this one at the time', () => {
  const T = load();
  const el = fakeEl({ currentTime: 2 });
  T.ctx.currentMediaState = { element: el, playbackMediaId: 8 };
  T.seekToNoteTimestamp(pathOf(7), '0:15');
  assert.strictEqual(el.currentTime, 2, 'the other file is not moved');
  assert.strictEqual(T.calls.playMedia[0].opts.startAt, 15);
});

test('time click, Stage (mpv) open: seeks Stage when it shows this file, else sends it there at the time', () => {
  const T = load();
  const proxy = { tagName: 'STAGE', currentTime: 0, duration: 4000, played: 0, play() { this.played++; }, pause() {} };
  let onStage = 7;
  T.ctx.StageControl = { isOpen: () => true, basicOn: () => false, currentId: () => onStage, proxy };
  T.seekToNoteTimestamp(pathOf(7), '0:41.25');
  assert.strictEqual(proxy.currentTime, 41.25);
  assert.strictEqual(proxy.played, 1);
  onStage = 8;
  T.seekToNoteTimestamp(pathOf(7), '0:15');
  // playMedia goes to Stage while it is open (StageControl.intercept), with this start.
  assert.strictEqual(T.calls.playMedia[0].opts.startAt, 15);
});

test('time click past the end: a few seconds before the end, and it says so', () => {
  const T = load();
  T.seekToNoteTimestamp(pathOf(8), '1:02:03');               // a 30 s file, not playing
  assert.strictEqual(T.calls.playMedia[0].opts.startAt, 27);
  assert.match(T.calls.toast[0], /only 0:30 long/);
  const el = fakeEl({ id: 8, duration: 30 });
  T.ctx.currentMediaState = { element: el, playbackMediaId: 8 };
  T.seekToNoteTimestamp(pathOf(8), '5:00');
  assert.strictEqual(el.currentTime, 27);
});

/* ── A click while the file is still loading (no metadata yet) ──────────── */

test('loading: a second click while the file loads wins (7:30, then 0:40 lands at 0:40)', () => {
  const T = load();
  T.seekToNoteTimestamp(pathOf(7), '7:30');
  assert.strictEqual(T.calls.playMedia[0].opts.startAt, 450);
  // playMedia made the element and stamped the first time on it; still loading.
  const el = fakeEl({ readyState: 0, duration: NaN });
  el.dataset.startAt = '450';
  T.ctx.currentMediaState = { element: el, playbackMediaId: 7 };
  T.seekToNoteTimestamp(pathOf(7), '0:40');
  assert.strictEqual(el.dataset.startAt, '40', 'the newest time waits on the element');
  assert.strictEqual(el.currentTime, 0, 'nothing set that the load would lose');
  assert.strictEqual(T.calls.playMedia.length, 1, 'not opened again');
});

test('loading: a file opened normally takes the clicked time, in the player or the mini player', () => {
  for (const where of ['#mediaPlayerContent', '#miniPlayerMedia']) {
    const T = load();
    const el = fakeEl({ where, readyState: 0, duration: NaN });   // no time waiting: resume would apply
    T.ctx.currentMediaState = { element: el, playbackMediaId: 7 };
    T.seekToNoteTimestamp(pathOf(7), '0:40');
    assert.strictEqual(el.dataset.startAt, '40', where);
    assert.strictEqual(el.dataset.startPaused, undefined);
  }
});

test('loading: once loaded, a click seeks in place and clears anything still waiting', () => {
  const T = load();
  const el = fakeEl({ readyState: 1 });
  el.dataset.startAt = '450';
  T.ctx.currentMediaState = { element: el, playbackMediaId: 7 };
  T.seekToNoteTimestamp(pathOf(7), '0:40');
  assert.strictEqual(el.currentTime, 40);
  assert.strictEqual(el.dataset.startAt, undefined);
});

test('loading: a click after the metadata arrived but before viewtracker started the element still waits', () => {
  const T = load();
  const el = fakeEl({ readyState: 0, duration: 600 });
  el.readyState = 1;                       // metadata in, viewtracker's start step not run yet
  T.ctx.currentMediaState = { element: el, playbackMediaId: 7 };
  T.seekToNoteTimestamp(pathOf(7), '4:10');
  assert.strictEqual(el.dataset.startAt, '250');
  assert.strictEqual(el.currentTime, 0);
});

/* ── Maximizing the mini player while it loads (player-core.js maximizePlayer) ── */

/** maximizePlayer lifted out of player-core.js, with a fake mini player and playMedia. */
function maximizer(miniEl) {
  const core = read('player/player-core.js');
  const i = core.indexOf('function maximizePlayer(');
  let depth = 0;
  let j = core.indexOf('{', core.indexOf(')', i));
  for (; j < core.length; j++) { if (core[j] === '{') depth++; else if (core[j] === '}' && --depth === 0) break; }
  const fresh = fakeEl({ readyState: 0, duration: NaN });
  const looped = [];
  const ctx = {
    Number, String,
    StageControl: { on: () => false },
    document: {
      getElementById: (id) => (id === 'miniPlayer'
        ? { classList: { remove() {} } }
        : { querySelector: () => miniEl, set innerHTML(v) {} }),
    },
    miniPlayerTeardown() {},
    closeMiniPlayer() {},
    currentMediaState: { currentMediaData: { filepath: 'x', filename: 'x', media_type: 'video' }, playbackMediaId: 13, element: miniEl },
    playMedia() { ctx.currentMediaState.element = fresh; },   // playMedia makes a new element with nothing waiting
    _noteLoopWhenLoaded: (el, a, b) => looped.push([el === fresh, a, b]),
  };
  vm.createContext(ctx);
  vm.runInContext(`${core.slice(i, j + 1)}\nglobalThis.__m = maximizePlayer;`, ctx);
  return { maximize: ctx.__m, fresh, looped };
}

test('maximize while loading: a waiting note time (its pause and range) moves to the new element', () => {
  const mini = fakeEl({ where: '#miniPlayerMedia', readyState: 0, duration: NaN });
  mini.dataset.startAt = '250';
  mini.dataset.startPaused = '1';
  mini._noteLoop = { a: 250, b: 260 };
  const M = maximizer(mini);
  M.maximize();
  assert.deepStrictEqual({ ...M.fresh.dataset }, { startAt: '250', startPaused: '1' });
  assert.deepStrictEqual(M.looped, [[true, 250, 260]]);
});

test('maximize while loading with nothing waiting: no maximizeAt 0, so the resume point still applies', () => {
  const M = maximizer(fakeEl({ where: '#miniPlayerMedia', readyState: 0, duration: NaN }));
  M.maximize();
  assert.deepStrictEqual({ ...M.fresh.dataset }, {});
});

test('maximize once started: carries the spot and the pause as before', () => {
  const mini = fakeEl({ where: '#miniPlayerMedia', currentTime: 81.5 });
  mini.paused = true;
  const M = maximizer(mini);
  M.maximize();
  assert.deepStrictEqual({ ...M.fresh.dataset }, { maximizeAt: '81.5', maximizePaused: '1' });
});

/* ── Ranges ───────────────────────────────────────────────────────────── */

test('range: the file playing in the mini player loops there, it is not reopened', () => {
  const T = load();
  T.ctx.currentMediaState = { element: fakeEl({ where: '#miniPlayerMedia' }), playbackMediaId: 7 };
  T.loopNoteRange(pathOf(7), '0:41', '1:03');
  assert.deepStrictEqual(T.calls.loop, [[41, 63]]);
  assert.strictEqual(T.calls.playMedia.length, 0);
});

test('range while loading: starts at A and loops once loaded; a later time click replaces it', () => {
  const T = load();
  const el = fakeEl({ readyState: 0, duration: NaN });
  T.ctx.currentMediaState = { element: el, playbackMediaId: 7 };
  T.loopNoteRange(pathOf(7), '0:41', '1:03');
  assert.strictEqual(el.dataset.startAt, '41');
  el.loaded();
  assert.deepStrictEqual(T.calls.loop, [[41, 63]], 'looped after load');

  const T2 = load();
  const el2 = fakeEl({ readyState: 0, duration: NaN });
  T2.ctx.currentMediaState = { element: el2, playbackMediaId: 7 };
  T2.loopNoteRange(pathOf(7), '0:41', '1:03');
  T2.seekToNoteTimestamp(pathOf(7), '2:00');
  el2.loaded();
  assert.strictEqual(el2.dataset.startAt, '120', 'the last click wins');
  assert.deepStrictEqual(T2.calls.loop, [], 'no loop from the older range click');
});

test('range, not playing: opens at A, loops on that element once loaded', () => {
  const T = load();
  const el = fakeEl({ readyState: 0, duration: NaN });
  T.ctx.playMedia = (md, opts) => { T.calls.playMedia.push({ md, opts }); T.ctx.currentMediaState = { element: el, playbackMediaId: md.id }; };
  T.loopNoteRange(pathOf(7), '1:03', '0:41');
  assert.strictEqual(T.calls.playMedia[0].opts.startAt, 41, 'the earlier end');
  el.loaded();
  assert.deepStrictEqual(T.calls.loop, [[63, 41]], 'setAbLoop orders the points itself');
});

/* ── Past the end: paused there ───────────────────────────────────────── */

test('past the end: held paused, opening or in place, so it does not end and move on', () => {
  const T = load();
  T.seekToNoteTimestamp(pathOf(8), '1:02:03');
  assert.strictEqual(T.calls.playMedia[0].opts.paused, true);
  assert.match(T.calls.toast[0], /paused near the end/);
  const el = fakeEl({ id: 8, duration: 30 });
  T.ctx.currentMediaState = { element: el, playbackMediaId: 8 };
  T.seekToNoteTimestamp(pathOf(8), '5:00');
  assert.strictEqual(el.currentTime, 27);
  assert.strictEqual(el.paused, true);
  assert.strictEqual(el.played, 0);
  const loading = fakeEl({ id: 8, readyState: 0, duration: NaN });
  T.ctx.currentMediaState = { element: loading, playbackMediaId: 8 };
  T.seekToNoteTimestamp(pathOf(8), '5:00');
  assert.deepStrictEqual({ ...loading.dataset }, { startAt: '27', startPaused: '1' });
  T.seekToNoteTimestamp(pathOf(8), '0:10');
  assert.deepStrictEqual({ ...loading.dataset }, { startAt: '10' }, 'a later time inside the file plays');
});

/* ── Stage: a seek before the length is known waits for it ────────────── */

test('Stage: a seek before the file length is known waits for the first report that has it', () => {
  const sc = read('stage-control.js');
  assert.match(sc, /if \(!\(d > 0\)\) \{ seekWaiting = \{ key: cur\.key, t: Number\(v\) \|\| 0 \}; return; \}/);
  assert.match(sc, /if \(seekWaiting && d > 0\) \{[\s\S]{0,120}if \(w\.key === cur\.key\) proxy\.currentTime = w\.t;/);
});

test('time click: not a time, or not a library file, does nothing', () => {
  const T = load();
  T.seekToNoteTimestamp(pathOf(7), '16:9');
  T.seekToNoteTimestamp('D:\\gone.mp4', '0:15');
  assert.strictEqual(T.calls.playMedia.length, 0);
  assert.strictEqual(T.playMediaAt(null, 5), false);
});
