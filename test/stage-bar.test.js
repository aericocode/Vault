/**
 * The Stage bar (player-lib/stage-bar.js): the remote while Stage is open,
 * docked along the bottom in place of the mini player.
 *  - StageBarRules   what fits at a width, the height kept free, and the
 *                    view drawn from what Stage is doing (pure)
 *  - StageBar        show / hide keep and give back the page's room, the
 *                    Flow text hook (a fake page in a VM)
 *  - utils.js        toasts step over the bar
 *  - the page's seams (source): the markup, the mini player hidden under the
 *    bar, Up next and the menu opening above it
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const R = require('../player-lib/stage-bar.js');

/* ── What fits ──────────────────────────────────────────────────────────── */

/* Sizes as measured (Classic and its own sizes were removed in 3.12.1). */
const SIZES = { right: 380, unLabel: 58, volSlider: 76, repeat: 38, hold: 38, ctrls: 190, skip: 76, times: 84, pad: 28, gap: 14 };
const ALL = { countEnds: true, countTime: true, count: true, skip: true, unLabel: true, volSlider: true, thumb: true, times: true, repeat: true, hold: true, back: true, backLabel: true };

/** What a plan takes up: [right cluster, transport row, seek row]. */
function used(l, m) {
  let right = m.right;
  for (const k of ['unLabel', 'volSlider', 'repeat', 'hold']) if (!l.show[k]) right -= m[k];
  const ctrls = m.ctrls - (l.show.skip ? 0 : m.skip);
  const seekRow = l.seek + (l.show.times ? m.times : 0);
  return [right, ctrls, seekRow];
}

test('layout: the transport is in the middle of the window: both sides the same width, each holding the right-hand buttons', () => {
  for (const m of [SIZES]) {
    for (const w of [2000, 1600, 1100, 1000, 900, 760, 600, 520]) {
      const l = R.layout(w, m);
      assert.ok(l.mid != null, `${w}: centred`);
      assert.strictEqual(l.side, (w - m.pad - 2 * m.gap - l.mid) / 2, `${w}: equal sides`);
      const [right, ctrls, seekRow] = used(l, m);
      assert.ok(l.side >= right, `${w}: the right side holds its buttons (${l.side} >= ${right})`);
      assert.ok(l.mid >= Math.max(ctrls, seekRow), `${w}: the middle holds the transport and the seek row`);
    }
  }
  assert.deepStrictEqual(R.layout(2000, SIZES), { show: ALL, mid: 644, seek: 560, side: 650 }, 'wide: everything, the seek bar at its widest');
  assert.deepStrictEqual(R.layout(1100, SIZES).show, ALL, '1100: everything');
});

test('layout: narrower bars drop the 10 s buttons, then the Up next word, the track count, then the volume slider, then the times, Repeat and Hold, before the seek bar gives way', () => {
  const noCount = { countEnds: false, countTime: false, count: false };
  assert.deepStrictEqual(R.layout(1000, SIZES).show, { ...ALL, skip: false, unLabel: false });
  assert.deepStrictEqual(R.layout(900, SIZES).show, { ...ALL, ...noCount, skip: false, unLabel: false, volSlider: false, backLabel: false });
  assert.strictEqual(R.layout(900, SIZES).seek, R.seekWant(900), 'the seek bar keeps the width it wants while pieces can still go');
  assert.deepStrictEqual(R.layout(760, SIZES).show, { ...ALL, ...noCount, skip: false, unLabel: false, volSlider: false, times: false, backLabel: false });
  const none = { countEnds: false, countTime: false, count: false, skip: false, unLabel: false, volSlider: false, times: false, repeat: false, hold: false, back: true, backLabel: false };
  assert.deepStrictEqual(R.layout(600, SIZES).show, { ...none, thumb: true, hold: true });
  // Too narrow to centre at all: everything optional gone, the seek bar at its minimum, nothing overflows
  assert.deepStrictEqual(R.layout(480, SIZES), { show: { ...none, thumb: false, back: false }, mid: null, seek: R.SEEK_MIN, side: null }, 'Back to Stage goes into the Stage menu');
  assert.deepStrictEqual(R.layout(0), { show: ALL, mid: null, seek: null, side: null }, 'not measured yet: everything');
  assert.ok(R.layout(1100).mid > 0, 'the nominal sizes stand in before the bar is measured');
});

test('layout sweep, every 10 px from 360 to 2000 in the Modern sizes: the seek bar never gets narrower as the window widens, no piece comes back narrower, nothing overflows', () => {
  for (const [look, m] of [['Modern', SIZES]]) {
    let prev = null;
    for (let w = 360; w <= 2000; w += 10) {
      const l = R.layout(w, m);
      const [right, ctrls, seekRow] = used(l, m);
      assert.ok(l.seek >= R.SEEK_MIN && l.seek <= R.SEEK_MAX, `${look} ${w}: seek ${l.seek} in range`);
      if (prev) {
        assert.ok(l.seek >= prev.seek, `${look} ${w}: seek ${l.seek} < ${prev.seek} at ${w - 10}`);
        for (const k of Object.keys(l.show)) assert.ok(!(prev.show[k] && !l.show[k]), `${look}: ${k} went away at ${w} after showing at ${w - 10}`);
      }
      if (l.mid != null) {
        assert.ok(m.pad + 2 * m.gap + 2 * l.side + l.mid <= w + 1e-9, `${look} ${w}: fits`);
        assert.ok(l.side >= right && l.mid >= Math.max(ctrls, seekRow), `${look} ${w}: every column holds its content`);
      } else {
        assert.ok(m.pad + 2 * m.gap + Math.max(ctrls, seekRow) + right <= w, `${look} ${w}: uncentred, still fits`);
      }
      prev = l;
    }
  }
  // The widths the verifier saw the seek bar collapse at
  for (const [a, b] of [[790, 820], [880, 910], [910, 940]]) {
    for (const m of [SIZES]) assert.ok(R.layout(b, m).seek >= R.layout(a, m).seek, `${a} -> ${b}`);
  }
  for (let w = 360; w < 2000; w += 1) assert.ok(R.seekWant(w + 1) >= R.seekWant(w), `seekWant ${w}`);
  // A page scrollbar appearing makes the bar 15 px narrower than the window: the seek bar goes by the window
  for (const m of [SIZES]) {
    for (let w = 600; w <= 2000; w += 10) assert.ok(R.layout(w - 15, m, w).seek >= R.layout(w - 10, m, w - 10).seek, `scrollbar at ${w}`);
  }
  assert.deepStrictEqual([R.seekWant(900), R.seekWant(1100), R.seekWant(1600), R.seekWant(2000)], [160, 200, 450, 560]);
});

test('previewAt: the time under the pointer and the nearest of the five hover frames (the same rule as the player)', () => {
  const DockGeom = require('../player-lib/player/dock-geometry.js');
  const p = R.previewAt(150, 100, 400, 200, DockGeom.scrubFrameIndex);
  assert.deepStrictEqual([p.frac, p.t, p.x], [0.125, 25, 50]);
  assert.strictEqual(p.idx, DockGeom.scrubFrameIndex(25, 200));
  assert.strictEqual(R.previewAt(50, 100, 400, 200).t, 0, 'left of the bar: the start');
  assert.strictEqual(R.previewAt(900, 100, 400, 200).t, 200, 'right of it: the end');
  for (let t = 0; t <= 300; t += 7) {
    const x = 100 + (t / 300) * 400;
    assert.strictEqual(R.previewAt(x, 100, 400, 300).idx, DockGeom.scrubFrameIndex(t, 300), `the built-in rule matches at ${t}`);
  }
  assert.deepStrictEqual(R.previewAt(150, 100, 0, 200), { frac: 0, t: 0, x: 0, idx: 0 }, 'an unmeasured bar');
});

test('thumbSrc: the still is the grid tile URL (the library row version), the vault-mode copy first, nothing without a picture', () => {
  const url = (r) => (r.thumb_version ? `/thumb/${r.id}?v=${r.thumb_version}` : `/thumb/${r.id}`);
  const canShow = (r) => r.media_type !== 'document' && r.id !== 99;
  // Stage's own row may be bare (adopted after a reload): the library row carries the version
  assert.strictEqual(R.thumbSrc({ id: 5, media_type: 'video' }, { libRow: { id: 5, thumb_version: 1234, media_type: 'video' }, url, canShow }), '/thumb/5?v=1234');
  assert.strictEqual(R.thumbSrc({ id: 5, media_type: 'video' }, { url, canShow }), '/thumb/5', 'not loaded in the library: the plain URL');
  assert.strictEqual(R.thumbSrc({ id: 5, media_type: 'video' }, { libRow: { id: 6, thumb_version: 9 }, url, canShow }), '/thumb/5', 'another file row is not used');
  assert.strictEqual(R.thumbSrc({ id: 5, media_type: 'video' }, { url, canShow, blob: 'blob:x' }), 'blob:x');
  assert.strictEqual(R.thumbSrc({ id: 99, media_type: 'video' }, { url, canShow }), '', 'the server said it has no picture');
  assert.strictEqual(R.thumbSrc(null, { url }), '');
  const sc = read('player-lib/stage-control.js');
  assert.match(sc, /StageBarRules\.thumbSrc\(row, \{ libRow, canShow: canShowThumb, url: thumbUrl, blob \}\)/);
});

test('css: equal side columns around the middle; the still shows the Stage icon (not a black box) while its thumbnail is still being made', () => {
  const css = read('css/stage-remote.css');
  assert.match(css, /grid-template-columns: minmax\(0, 1fr\) var\(--sb-mid, auto\) minmax\(0, 1fr\);/);
  assert.match(css, /\.stage-bar\.sb-uncentered \{ grid-template-columns: minmax\(0, 1fr\) auto auto; \}/);
  assert.match(css, /\.sb-thumb:not\(\.thumb-fallback\) img:not\(\[hidden\]\) \+ \.sb-thumb-ic \{ display: none; \}/);
  assert.doesNotMatch(css.slice(css.indexOf('.sb-thumb {'), css.indexOf('}', css.indexOf('.sb-thumb {'))), /background: #000/);
  assert.match(css, /body\.pm-thumbs #stageBarThumbImg,\s*body\.pm-thumbs \.sb-preview img \{ filter: blur\(14px\); \}/);
  const bar = read('player-lib/stage-bar.js');
  assert.match(bar, /img\.src = typeof scrubUrl === 'function' \? scrubUrl\(v\.id, p\.idx\)/, 'the player hover frames, not a second system');
  assert.match(bar, /v\.mediaType === 'video' && hoverOn/, 'videos only, and only with hover frames on');
  assert.doesNotMatch(read('db-viewer.html'), /id="stageBarSeek"[^>]*title=/, 'no tooltip over the hover frame');
});

test('reserve: the bar\'s own height while shown (rounded up), nothing once hidden', () => {
  assert.strictEqual(R.reserve(true, 75), 75);
  assert.strictEqual(R.reserve(true, 74.2), 75);
  assert.strictEqual(R.reserve(false, 75), 0);
  assert.strictEqual(R.reserve(true, 0), 0);
  assert.strictEqual(R.reserve(true, undefined), 0);
});

/* ── The view ───────────────────────────────────────────────────────────── */

const playing = { hasFile: true, filename: 'clip.mp4', mediaType: 'video', t: 65, d: 300, paused: false, volume: 0.8, muted: false, repeat: 'off', upNext: 0 };

test('view: a video on Stage: its name, On Stage (live), the times, the seek bar, Pause', () => {
  const v = R.view(playing);
  assert.strictEqual(v.title, 'clip.mp4');
  assert.deepStrictEqual(v.pill, { word: 'On Stage', live: true });
  assert.strictEqual(v.note, '');
  assert.deepStrictEqual([v.seek.now, v.seek.end, v.seek.enabled], ['1:05', '5:00', true]);
  assert.ok(Math.abs(v.seek.fraction - 65 / 300) < 1e-9);
  assert.deepStrictEqual(v.play, { paused: false, label: 'Pause' });
  assert.deepStrictEqual([v.volume.silent, v.volume.value, v.volume.title], [false, 0.8, 'Mute Stage']);
  assert.strictEqual(v.front, 'Bring Stage to the front');
  assert.strictEqual(R.view({ ...playing, t: 3725, d: 7200 }).seek.now, '1:02:05');
  assert.strictEqual(R.view({ ...playing, fmt: (s) => `${s}s` }).seek.now, '65s', 'the page\'s own formatter when given');
});

test('view: privacy mode hides the name ("this file"), and a file with no name says the same', () => {
  assert.strictEqual(R.view({ ...playing, namesHidden: true }).title, 'this file');
  assert.strictEqual(R.view({ ...playing, filename: '' }).title, 'this file');
});

test('view: the status pill and line: Holding, Finished, Locked; a note; getting ready', () => {
  const held = R.view({ ...playing, hold: true, paused: true, t: 83 });
  assert.deepStrictEqual(held.pill, { word: 'Holding', live: false });
  assert.strictEqual(held.note, 'Holding. Paused at 1:23. Press Hold again to come back.');
  assert.strictEqual(held.play.label, 'Play');
  assert.match(held.hold.title, /^Holding: Stage is black and silent/);
  assert.strictEqual(R.view({ ...playing, finished: true }).pill.word, 'Finished');
  const locked = R.view({ ...playing, locked: true, hold: true });
  assert.deepStrictEqual([locked.pill.word, locked.note, locked.seek.enabled], ['Locked', 'Stage went black. Unlock to carry on.', false]);
  assert.strictEqual(R.view({ ...playing, note: 'Skipped “x.mp4”: it can’t be played.' }).note, 'Skipped “x.mp4”: it can’t be played.');
  assert.strictEqual(R.view({ ...playing, loading: true }).note, 'Getting ready…');
  assert.strictEqual(R.view({ ...playing, loading: true, note: 'End of the list.' }).note, 'End of the list.', 'a note says more than getting ready');
});

test('view: nothing on Stage yet: "Stage is open", what to do, nothing to press but the bar\'s own buttons', () => {
  const v = R.view({ hasFile: false, repeat: 'off' });
  assert.strictEqual(v.title, 'Stage is open');
  assert.strictEqual(v.note, 'Play a file to show it there.');
  assert.deepStrictEqual([v.hasFile, v.seek.enabled, v.seek.now, v.seek.end, v.play.paused], [false, false, '', '', true]);
  assert.strictEqual(R.view({ hasFile: false, basic: true }).note, 'Play a video to show it there.');
});

test('view: a picture: no seek, its countdown on the right (paused or running), none while held', () => {
  const pic = { ...playing, mediaType: 'image', t: 3, d: 8, pictureLive: true };
  const v = R.view(pic);
  assert.deepStrictEqual([v.seek.enabled, v.seek.now, v.seek.end], [false, '', 'next in 5 s']);
  assert.strictEqual(R.view({ ...pic, paused: true }).seek.end, 'paused · 5 s left');
  assert.strictEqual(R.view({ ...pic, hold: true }).seek.end, '');
  assert.strictEqual(R.view({ ...pic, pictureLive: false }).seek.end, '', 'not reported by Stage yet');
  assert.match(R.view({ ...pic, hold: true }).note, /^Holding\. Press Hold again/, 'no "Paused at" for a picture');
});

test('view: Basic Stage: Hold pauses and mutes (it says it cannot go black); the volume is the page\'s', () => {
  const b = { ...playing, basic: true, volumeMax: 1.5, volume: 1.2 };
  const v = R.view(b);
  assert.match(v.hold.title, /Basic Stage can’t go black/);
  assert.deepStrictEqual([v.volume.max, v.volume.value, v.volume.title], [1.5, 1.2, 'Mute']);
  assert.strictEqual(R.view({ ...b, hold: true }).note, 'Holding: paused and muted. Press Hold again to come back.');
  assert.strictEqual(R.view({ ...b, muted: true }).volume.title, 'Unmute');
  assert.strictEqual(v.front, 'Show the picture-in-picture window');
});

test('view: volume, Repeat and Up next', () => {
  assert.deepStrictEqual(R.view({ ...playing, muted: true }).volume, { silent: true, value: 0, max: 1, title: 'Unmute Stage' });
  assert.strictEqual(R.view({ ...playing, volume: 0 }).volume.silent, true);
  assert.deepStrictEqual(R.view({ ...playing, repeat: 'one' }).repeat, { mode: 'one', title: 'Repeat this file. Click to turn repeat off', label: 'Repeat this file' });
  assert.strictEqual(R.view({ ...playing, repeat: 'odd' }).repeat.mode, 'off');
  assert.deepStrictEqual(R.view({ ...playing, upNext: 1 }).upNext, { count: 1, label: 'Up next, 1 file' });
  assert.deepStrictEqual(R.view({ ...playing, upNext: 3 }).upNext, { count: 3, label: 'Up next, 3 files' });
  assert.deepStrictEqual(R.view(playing).upNext, { count: 0, label: 'Up next' });
});

test('copy: the bar\'s words have no dashes', () => {
  const src = read('player-lib/stage-bar.js');
  const strings = src.match(/'[^'\n]*'|`[^`\n]*`/g) || [];
  for (const s of strings) assert.doesNotMatch(s, /—|–/, s);
  const html = read('db-viewer.html');
  const bar = html.slice(html.indexOf('id="stageBar"'), html.indexOf('<!-- Jump back to the top'));
  assert.doesNotMatch(bar, /—|–/);
});

/* ── The bar on a fake page: room kept and given back, the Flow hook ───── */

function fakePage({ focusInMini = false, pmNames = false } = {}) {
  const els = {};
  const classes = (set) => ({
    add: (...c) => c.forEach(x => set.add(x)), remove: (...c) => c.forEach(x => set.delete(x)),
    contains: (c) => set.has(c), toggle: (c, on) => { if (on === undefined ? !set.has(c) : on) set.add(c); else set.delete(c); },
  });
  const el = (id, extra = {}) => {
    const set = new Set();
    els[id] = { id, hidden: true, textContent: '', style: {}, dataset: {}, attrs: {}, classList: classes(set), _cls: set,
      setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; },
      addEventListener() {}, querySelector: () => null, contains: () => false, matches: () => false,
      getBoundingClientRect: () => ({ left: 0, top: 925, right: 1600, bottom: 1000, width: 1600, height: 75 }),
      ...extra };
    return els[id];
  };
  const focused = [];
  el('stageBar', { clientWidth: 900, offsetHeight: 74.4, focus() { focused.push('stageBar'); } });
  el('stageBarFlow');
  el('stageBarTitle');
  const miniBtn = { id: 'miniStageBtn', blur() { focused.push('blur miniStageBtn'); } };
  el('miniPlayer', { contains: (x) => x === miniBtn });
  const rootProps = {};
  const bodySet = new Set(pmNames ? ['pm-names'] : []);
  const placed = [];
  const ctx = {
    console, Math, JSON, String, Number, Object, Array, Set, Map,
    document: {
      getElementById: (id) => els[id] || null,
      activeElement: focusInMini ? miniBtn : null,
      body: { classList: classes(bodySet) },
      documentElement: { style: { setProperty: (k, v) => { rootProps[k] = v; }, removeProperty: (k) => { delete rootProps[k]; } } },
    },
    vaultPlaceToasts: () => placed.push('toasts'),
    miniLayout: () => placed.push('mini'),
  };
  ctx.window = ctx;
  ctx.innerWidth = 900;
  vm.createContext(ctx);
  vm.runInContext(`${read('player-lib/stage-bar.js')}\nglobalThis.__sb = StageBar;`, ctx);
  return { SB: ctx.__sb, els, rootProps, bodySet, placed, focused };
}

test('show keeps the bar\'s height free (body.stage-bar-on, --stagebar-h) and fits it to its width; hide gives the room back and puts the mini player back', () => {
  const p = fakePage();
  p.SB.show();
  assert.strictEqual(p.SB.shown(), true);
  assert.strictEqual(p.els.stageBar.hidden, false);
  assert.ok(p.bodySet.has('stage-bar-on'));
  assert.strictEqual(p.rootProps['--stagebar-h'], '75px');
  assert.ok(p.els.stageBar._cls.has('sb-no-skip') && p.els.stageBar._cls.has('sb-no-label') && p.els.stageBar._cls.has('sb-no-volslider') && !p.els.stageBar._cls.has('sb-no-repeat'), '900 px: the 10 s buttons, the Up next word and the volume slider go');
  assert.ok(p.placed.includes('toasts'), 'the toasts step over it');
  p.placed.length = 0;
  p.SB.hide();
  assert.strictEqual(p.SB.shown(), false);
  assert.strictEqual(p.els.stageBar.hidden, true);
  assert.ok(!p.bodySet.has('stage-bar-on'));
  assert.ok(!('--stagebar-h' in p.rootProps));
  assert.deepStrictEqual(p.placed, ['mini', 'toasts'], 'the mini player goes back to its corner, then the toasts');
  assert.strictEqual(p.SB.anchorRect('upnext'), null, 'nothing opens from a hidden bar');
});

test('setFlowText: the Flow order hook fills the spot beside the pill, and empties it', () => {
  const p = fakePage();
  p.SB.setFlowText('128 BPM · high');
  assert.deepStrictEqual([p.els.stageBarFlow.textContent, p.els.stageBarFlow.hidden, p.SB.flowText()], ['128 BPM · high', false, '128 BPM · high']);
  p.SB.setFlowText('');
  assert.deepStrictEqual([p.els.stageBarFlow.textContent, p.els.stageBarFlow.hidden], ['', true]);
  p.SB.setFlowText(null);
  assert.strictEqual(p.els.stageBarFlow.hidden, true);
});

/* ── Toasts step over the bar (utils.js) ───────────────────────────────── */

test('a toast that would sit on the Stage bar goes just above it (the mini player under it is not what counts)', () => {
  const vh = 1000;
  const mk = (id, r, extra = {}) => ({ id, style: {}, hidden: false, offsetHeight: r.bottom - r.top, classList: { contains: (c) => (extra.cls || []).includes(c) },
    getBoundingClientRect() { const b = parseFloat(this.style.bottom); const h = r.bottom - r.top; return Number.isFinite(b) ? { ...r, top: vh - b - h, bottom: vh - b } : r; }, ...extra });
  const bar = mk('stageBar', { left: 0, right: 1600, top: 925, bottom: 1000 });
  const toast = mk('toast', { left: 1300, right: 1560, top: 924, bottom: 968 }, { cls: ['active'] });
  const mini = mk('miniPlayer', { left: 1100, right: 1580, top: 700, bottom: 970 }, { cls: ['active'] });
  const bodyCls = new Set(['stage-bar-on']);
  const els = { stageBar: bar, toast, miniPlayer: mini };
  const ctx = {
    console, Math, JSON, String, Number, Object, Array, Set, Map, parseFloat,
    window: { innerWidth: 1600, innerHeight: vh },
    document: {
      getElementById: (id) => els[id] || null, addEventListener() {}, querySelector: () => null,
      body: { classList: { contains: (c) => bodyCls.has(c) } },
      documentElement: { style: { setProperty() {} } },
    },
    getComputedStyle: (el) => ({ bottom: el.style.bottom || '32px', left: 'auto', right: '56px' }),
  };
  vm.createContext(ctx);
  vm.runInContext(read('player-lib/utils.js'), ctx);
  ctx.vaultToastsClearOfMini(null, toast);
  assert.strictEqual(toast.style.bottom, `${vh - 925 + 10}px`, 'just above the bar');
  // Without the bar the mini player is what counts again
  bodyCls.delete('stage-bar-on');
  bar.hidden = true;
  toast.style = {};
  ctx.vaultToastsClearOfMini(null, toast);
  assert.strictEqual(toast.style.bottom, `${vh - 700 + 10}px`, 'above the mini player');
});

/* ── The page's seams (source) ──────────────────────────────────────────── */

test('markup: the bar has every control, the Flow spot, and loads before stage-control.js; the mini player lost its Stage dressing', () => {
  const html = read('db-viewer.html');
  for (const id of ['stageBar', 'stageBarFront', 'stageBarTitle', 'stageBarPill', 'stageBarNote', 'stageBarFlow', 'stageBarPrev', 'stageBarBack',
    'stageBarPlay', 'stageBarFwd', 'stageBarNext', 'stageBarSeek', 'stageBarNow', 'stageBarEnd', 'stageBarUpNext', 'stageBarUpNextCount',
    'stageBarRepeat', 'stageBarHold', 'stageBarMute', 'stageBarVol', 'stageBarMenu', 'stageBarClose']) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  assert.match(html, /<span class="stagebar-flow" id="stageBarFlow" hidden><\/span>/);
  assert.match(html, /id="stageBarSeek" role="slider" tabindex="0"/, 'the seek bar takes the keyboard');
  assert.ok(html.indexOf('player-lib/stage-bar.js') > 0 && html.indexOf('player-lib/stage-bar.js') < html.indexOf('player-lib/stage-control.js'));
  for (const gone of ['miniStagePill', 'miniHoldBtn', 'miniRepeatBtn', 'mini-stage-only', 'mini-stage-hide']) assert.ok(!html.includes(gone), gone);
  const sc = read('player-lib/stage-control.js');
  for (const gone of ['miniStagePill', 'miniHoldBtn', 'miniStageStill', 'mini-stage-basic', 'miniPlayerTitle']) assert.ok(!sc.includes(gone), `stage-control.js still has ${gone}`);
  assert.ok(!/mini-stage/.test(read('css/stage-remote.css')), 'the mini player\'s Stage dressing is gone');
});

test('css: the mini player hides under the bar; the page, the dock, the rail, the Wall, the selection bar and the Top pill move up by its height', () => {
  const css = read('css/stage-remote.css');
  assert.match(css, /body\.stage-bar-on #miniPlayer \{\s*visibility: hidden !important;\s*pointer-events: none !important;/);
  assert.match(css, /body\.stage-bar-on \{ padding-bottom: var\(--stagebar-h, 0px\); \}/);
  for (const sel of ['.library-dock', '.filter-rail', '.wall-root']) assert.ok(css.includes(`body.stage-bar-on ${sel}`), sel);
  assert.match(css, /body\.stage-bar-on \.selection-bar,\s*body\.stage-bar-on \.scroll-top-pill \{ bottom: calc\(18px \+ var\(--stagebar-h, 0px\)\); \}/);
  for (const c of ['sb-no-skip .sb-skip', 'sb-no-label .sb-un-label', 'sb-no-volslider .sb-vol-slider', 'sb-no-thumb .sb-thumb']) assert.ok(css.includes(c), c);
});

test('Up next, the Stage menu and the tips open above the bar while it shows; the X closes Stage and stops', () => {
  const un = read('player-lib/up-next.js');
  assert.match(un, /const r = sb \? sb\.anchorRect\('upnext'\) : mini\.getBoundingClientRect\(\);/);
  assert.match(un, /if \(!miniOpen\(\) && !stageBar\(\)\) return;/, 'opens from the bar even before Basic plays a video');
  assert.match(un, /stageBar\(\)\.contains\(document\.activeElement\)/, 'U with the bar in hand: the file playing');
  const sc = read('player-lib/stage-control.js');
  assert.match(sc, /placeNear\(el, 'menu'\)/);
  assert.match(sc, /placeNear\(el, 'tips'\)/);
  assert.match(sc, /if \(remoteShown \|\| basic\) \{ b\.show\(\); paint\(\); \} else \{ b\.hide\(\); ratePin\(null\); \}/);
  assert.match(sc, /Press the picture on the Stage bar to show Stage\./);
  const bar = read('player-lib/stage-bar.js');
  assert.match(bar, /case 'close': if \(SC\) SC\.closeStageAndStop\(\); break;/);
  assert.match(bar, /\$\('stageBarMenu'\)\?\.addEventListener\('contextmenu', \(e\) => act\('menu', e\)\);/, 'right-click opens the menu too');
});

test('opening Stage from the mini player\'s own Stage button: focus leaves the now hidden button for the bar, so Space cannot press it unseen', () => {
  const p = fakePage({ focusInMini: true });
  p.SB.show();
  assert.deepStrictEqual(p.focused, ['blur miniStageBtn', 'stageBar']);
  const q = fakePage();
  q.SB.show();
  assert.deepStrictEqual(q.focused, [], 'focus elsewhere is left alone');
  assert.match(read('db-viewer.html'), /id="stageBar" role="region" aria-label="Stage" tabindex="-1"/, 'the bar can take focus');
});

test('privacy mode: the bar title has no name in its tooltip (only what a click does), and the CSS blurs it like the players\' titles', () => {
  const p = fakePage({ pmNames: true });
  p.SB.paint(R.view({ ...playing, namesHidden: false }));
  assert.strictEqual(p.els.stageBarTitle.title, 'Show this file in the library', 'no name in the tooltip even from a stale view, only what a click does');
  const q = fakePage();
  q.SB.paint(R.view(playing));
  assert.strictEqual(q.els.stageBarTitle.title, 'clip.mp4\nShow this file in the library');
  assert.match(read('css/stage-remote.css'), /body\.pm-names #stageBarTitle \{\s*filter: blur\(7px\);/);
});

test('a narrow bar has Repeat and Hold in the Stage menu instead; dropped() says which', () => {
  const p = fakePage();
  p.els.stageBar.clientWidth = 390;
  p.SB.show();
  assert.deepStrictEqual({ ...p.SB.dropped() }, { countEnds: true, countTime: true, count: true, skip: true, unLabel: true, volSlider: true, thumb: true, times: true, repeat: true, hold: true, back: true, backLabel: true });
  for (const c of ['sb-no-times', 'sb-no-repeat', 'sb-no-hold']) assert.ok(p.els.stageBar._cls.has(c), c);
  p.SB.hide();
  assert.deepStrictEqual({ ...p.SB.dropped() }, {}, 'nothing while hidden');
  const sc = read('player-lib/stage-control.js');
  assert.match(sc, /dropped\.repeat \? .*data-stage-act="repeat"/);
  assert.match(sc, /dropped\.hold \? .*data-stage-act="hold"/);
  assert.match(sc, /else if \(act === 'repeat'\) \{ if \(typeof cycleRepeatMode === 'function'\) cycleRepeatMode\(\); \}\s*else if \(act === 'hold'\) toggleHold\(\);/);
  assert.match(read('css/stage-remote.css'), /\.stage-bar\.sb-no-repeat #stageBarRepeat,\s*\.stage-bar\.sb-no-hold #stageBarHold \{ display: none; \}/);
});

test('one paint per Stage report; Basic volume and mute repaint by hand (a gain change fires no volumechange)', () => {
  const sc = read('player-lib/stage-control.js');
  const status = sc.slice(sc.indexOf('function onStatus('), sc.indexOf('function onStarted('));
  assert.strictEqual((status.match(/\bpaint\(\)/g) || []).length, 1, 'only the "still the file before" branch paints itself');
  assert.match(status, /fire\('timeupdate'\);\s*\/\/ draws the bar/);
  assert.match(sc, /proxy\.addEventListener\('timeupdate', \(\) => paint\(\)\);/);
  const bar = read('player-lib/stage-bar.js');
  assert.match(bar, /miniSetVolume\(slider\.value\);\s*\/\/[^\n]*\n\s*if \(typeof StageControl !== 'undefined'\) StageControl\.paintVolume\(\);/);
  assert.match(bar, /miniToggleMute\(\);\s*if \(SC\) SC\.paintVolume\(\);/);
});

/* ── Basic Stage and privacy (stage-control.js in a VM, a fake page) ────── */

/** stage-control.js in a VM, Basic Stage (no mpv), a video in the mini player. */
function basicVm(extra = {}) {
  let observer = null;
  const classes = new Set(['layout-modern']);
  const body = { classList: {
    contains: (c) => classes.has(c),
    add: (...c) => { c.forEach(x => classes.add(x)); if (observer) observer(); },
    remove: (...c) => { c.forEach(x => classes.delete(x)); if (observer) observer(); },
    toggle: (c, on) => { if (on) body.classList.add(c); else body.classList.remove(c); },
  } };
  const doc = {
    body, pictureInPictureEnabled: true, pictureInPictureElement: null,
    exitPictureInPicture: () => { doc.pictureInPictureElement = null; return Promise.resolve(); },
    addEventListener() {}, removeEventListener() {},
    querySelectorAll: () => [],
    createElement: () => ({ addEventListener() {}, setAttribute() {}, querySelector: () => null, hidden: true, style: {} }),
  };
  class FakeVideo extends EventTarget {
    constructor() { super(); this.tagName = 'VIDEO'; this.readyState = 4; this.paused = true; this.muted = false; this.currentTime = 12; this.duration = 30; }
    requestPictureInPicture() { doc.pictureInPictureElement = this; return Promise.resolve(); }
    pause() { this.paused = true; }
    play() { this.paused = false; return Promise.resolve(); }
  }
  const video = new FakeVideo();
  const mini = { classList: { contains: (c) => c === 'active' } };
  doc.getElementById = (id) => (id === 'miniPlayer' ? mini : null);
  doc.querySelector = (q) => (q === '#miniPlayerMedia video' ? video : null);
  const painted = [];
  const cmds = [];
  const toasts = [];
  const ctx = {
    document: doc, window: { addEventListener() {} }, console, setTimeout, clearTimeout, setInterval: () => 0, Promise, JSON, Math, Date, Error, Event, EventTarget,
    MutationObserver: class { constructor(fn) { observer = fn; } observe() {} },
    HTMLMediaElement: FakeVideo,
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    requestAnimationFrame: (fn) => fn(),
    showToast: (m) => toasts.push(String(m)),
    currentMediaState: { type: 'video', miniMode: true, currentMediaData: { id: 4, filename: 'secret.mp4', media_type: 'video' } },
    minimizePlayer() {},
    StageBarRules: R,
    StageBar: { show() {}, hide() {}, shown: () => true, anchorRect: () => null, paint: (v) => painted.push(v) },
    ...extra,
    fetch: async (url, o) => {
      if (url === '/api/stage/cmd') cmds.push(JSON.parse(o.body));
      if (url === '/api/stage/state') return { ok: true, status: 200, json: async () => ({ open: false, mpv: { found: false, choice: 'basic' }, settings: { tips: false } }) };
      return { ok: true, status: 200, json: async () => ({}) };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(`${read('player-lib/stage-rules.js')}\n${read('player-lib/stage-control.js')}\nglobalThis.__sc = StageControl;`, ctx);
  return { ctx, SC: ctx.__sc, body, painted, cmds, toasts };
}

async function openBasic(p) {
  await new Promise(r => setTimeout(r, 10));
  await p.SC.openStage();
  await new Promise(r => setTimeout(r, 30));
  assert.strictEqual(p.SC._state().basic, true);
}

test('Basic Stage: turning privacy names on while held repaints the bar ("this file"), and sends nothing to the server', async () => {
  const p = basicVm();
  const { ctx, body, painted, cmds } = p;
  await openBasic(p);
  ctx.__sc.toggleHold();                          // held (paused): no video event will repaint
  assert.strictEqual(painted.at(-1).title, 'secret.mp4');
  const before = painted.length;
  body.classList.add('pm-names');
  assert.ok(painted.length > before, 'painted again');
  assert.strictEqual(painted.at(-1).title, 'this file');
  body.classList.remove('pm-names');
  assert.strictEqual(painted.at(-1).title, 'secret.mp4');
  assert.deepStrictEqual(cmds, [], 'Basic has no server session');
});

/* ── Basic Stage and a video this browser cannot play ──────────────────── */

function deadVm({ dir = 'next', source = 'auto', moves = true } = {}) {
  const calls = [];
  const lib = { 10: { id: 10, filename: 'rx-xvid-mp3.avi', media_type: 'video' } };
  const p = basicVm({
    lastQueueDir: dir,
    lastPlaySource: source,
    Library: { row: (id) => lib[id] || null },
    queueNav: (fn) => fn(),
    queueMove: async (d) => { calls.push(`move ${d}`); return moves; },
    playNextMediaOrWrap: async () => { calls.push('next or wrap'); return moves; },
    closeMediaPlayer: () => calls.push('close'),
    noteSkippedThisSession: (row, why) => calls.push(`noted ${row.filename}: ${why}`),
    isKnownBadMedia: (row) => !!(row && row.playback_failed),
  });
  return { ...p, calls, lib };
}

test('Basic Stage: a video that fails to play is stepped over (the next one plays, the window stays), said once, and marked so the queue walks past it after', async () => {
  const p = deadVm();
  await openBasic(p);
  const dead = { id: 10, filename: 'rx-xvid-mp3.avi', media_type: 'video' };
  assert.strictEqual(p.SC.basicMediaFailed(dead), true, 'handled: the player does not give up (which closed the mini player and Stage)');
  await new Promise(r => setTimeout(r, 0));
  assert.deepStrictEqual(p.calls, ['next or wrap', 'noted rx-xvid-mp3.avi: it can’t be played here']);
  assert.strictEqual(p.toasts.at(-1), 'Skipped “rx-xvid-mp3.avi”: it can’t be played here.');
  assert.strictEqual(p.lib[10].playback_failed, 1, 'the library row is marked: Previous and Next step over it now');
  assert.deepStrictEqual([p.SC._state().basic, p.SC._state().open], [true, true], 'Stage stays open');
});

test('Basic Stage: a video that fails after Previous is stepped over backwards; with nothing left Stage closes and says why; mpv Stage is not affected', async () => {
  const back = deadVm({ dir: 'prev' });
  await openBasic(back);
  back.SC.basicMediaFailed({ id: 10, filename: 'x.avi', media_type: 'video' });
  await new Promise(r => setTimeout(r, 0));
  assert.strictEqual(back.calls[0], 'move prev');
  const end = deadVm({ moves: false });
  await openBasic(end);
  end.SC.basicMediaFailed({ id: 10, filename: 'x.avi', media_type: 'video' });
  await new Promise(r => setTimeout(r, 0));
  assert.deepStrictEqual(end.calls, ['next or wrap', 'close']);
  assert.strictEqual(end.toasts.at(-1), 'Skipped “x.avi”: it can’t be played here. Nothing more that Basic Stage can play.');
  const off = deadVm();
  assert.strictEqual(off.SC.basicMediaFailed({ id: 10 }), false, 'not Basic: the player handles it as always');
});

test('Basic Stage: a video already known not to play here is not tried: a pick of it is refused with the same words, the list walks past it', async () => {
  const p = deadVm();
  await openBasic(p);
  p.lib[10].playback_failed = 1;
  assert.strictEqual(p.SC.intercept({ id: 10, filename: 'rx-xvid-mp3.avi', media_type: 'video' }, { source: 'user' }), true);
  assert.strictEqual(p.toasts.at(-1), 'Skipped “rx-xvid-mp3.avi”: it can’t be played here.');
  assert.strictEqual(p.SC.intercept({ id: 4, filename: 'fine.mp4', media_type: 'video' }, {}), false, 'a good video plays');
  // A hands-free move names the next file by path only: it is judged on its own row, never the dead file still playing
  p.ctx.currentMediaState.playbackMediaId = 10;
  assert.strictEqual(p.SC.intercept({ filepath: 'C:\\v\\next.mp4', filename: 'next.mp4', media_type: 'video' }, { source: 'auto' }), false);
  const core = read('player-lib/player/player-core.js');
  const err = core.slice(core.indexOf('function handleMediaError('), core.indexOf('function highlightCard('));
  assert.ok(err.indexOf('StageControl.basicMediaFailed') > 0 && err.indexOf('StageControl.basicMediaFailed') < err.indexOf('giveUp();'), 'asked before the player gives up');
  assert.match(core, /async function queueMove\(dir, auto\) \{\s*lastQueueDir = dir;/);
  assert.match(core, /if \(row && !isKnownBadMedia\(row\)\) return i;/, 'the queue walk (Next and Previous) passes over known-bad files');
});

/* ── Back to Stage and the track count ─────────────────────────────────── */

/* The layout before the countdown (f159670), to hold the new one against:
   the count's time dropped after the 10 s buttons and the Up next word, and
   a count with no track count (the time alone) was never on the bar. */
function oldLayout(width, sizes) {
  const m = { ...R.NOMINAL, ...sizes };
  const show = { countTime: true, count: true, skip: true, unLabel: true, volSlider: true, times: true, repeat: true, hold: true };
  let right = m.right, ctrls = m.ctrls, times = m.times;
  const seek = R.seekWant(width);
  const space = () => width - m.pad - 2 * m.gap - 2 * right;
  const need = () => Math.max(ctrls, seek + times);
  for (const k of ['skip', 'unLabel', 'countTime', 'count', 'volSlider', 'times', 'repeat', 'hold']) {
    if (space() >= need()) break;
    show[k] = false;
    if (k === 'skip') ctrls -= m.skip;
    else if (k === 'times') times = 0;
    else if (k === 'count') right -= Math.max(0, m.count - m.countTime);
    else right -= m[k];
  }
  return show;
}

// Measured on the page: "Track 12 of 40" 92 px, " · 2:14:30 left" 92, " · ends 10:42 PM" 104, plus the cluster's 6 px gap.
const TRACK = 92, TIME = 92, ENDS = 104;
const withCount = ({ track, time, ends }, base = SIZES) => {
  const count = (track ? TRACK : 0) + (time ? TIME : 0) + (ends ? ENDS : 0);
  return count ? { right: base.right + count + 6, count: count + 6, countTrack: track ? TRACK : 0, countTime: time ? TIME : 0, countEnds: ends ? ENDS : 0 } : {};
};

test('layout: the time left and its end time come last and only where they fit, at the cost of the Up next word and (the time left only) the volume slider at most, never the 10 s buttons', () => {
  assert.deepStrictEqual(R.DROP_ORDER, ['skip', 'unLabel', 'count', 'volSlider', 'times', 'repeat', 'hold']);
  assert.deepStrictEqual(R.TIME_PIECES, ['countTime', 'countEnds']);
  for (const [look, base] of [['Modern', SIZES]]) {
    for (const track of [true, false]) {
      const full = { ...base, ...withCount({ track, time: true, ends: true }, base) };
      const before = { ...base, ...withCount({ track, time: false, ends: false }, base) };   // what the bar held with no time in it
      const old = { ...base, ...withCount({ track, time: true, ends: false }, base) };       // before the countdown, with the time
      let prev = null;
      for (let w = 360; w <= 2600; w += 5) {
        const l = R.layout(w, full);
        const at = `${look} ${track ? 'track + time' : 'time only'} ${w}`;
        const o = track ? oldLayout(w, old) : oldLayout(w, before);
        const shows = l.show.countTime;
        // No piece the bar had before the countdown is lost unless the time shows; the only ones the time
        // may cost are the Up next word and the volume slider (its button stays). (With a track count the
        // time itself now gives way to the 10 s buttons.)
        for (const k of ['skip', 'count', 'times', 'repeat', 'hold']) {
          if (!track && k === 'count') continue;
          assert.ok(!(o[k] && !l.show[k]), `${at}: ${k} lost`);
        }
        if (o.unLabel && !l.show.unLabel) assert.ok(shows, `${at}: the Up next word lost for nothing`);
        if (o.volSlider && !l.show.volSlider) assert.ok(shows, `${at}: the volume slider lost for nothing`);
        // Once the time shows, a wider bar shows it too (it used to go between about 1330 and 1580 px).
        if (prev && prev.show.countTime) assert.ok(shows, `${at}: the time went as the bar widened`);
        if (!track) assert.strictEqual(l.show.count, shows, `${at}: the time alone is the count`);
        if (shows && !l.show.skip) assert.ok(!R.layout(w, before).show.skip, `${at}: the 10 s buttons went for the time`);
        if (l.show.countEnds) assert.ok(shows, `${at}: no end time without the time`);
        // Everything that shows fits.
        let right = full.right;
        if (!l.show.countEnds) right -= full.countEnds;
        if (!l.show.countTime) right -= full.countTime + (track ? 0 : 6);
        if (track && !l.show.count) right -= TRACK + 6;
        for (const k of ['unLabel', 'volSlider', 'repeat', 'hold']) if (!l.show[k]) right -= full[k];
        if (l.mid != null) assert.ok(l.side >= right - 1e-9, `${at}: ${l.side} >= ${right}`);
        if (prev && prev.show.countEnds) assert.ok(l.show.countEnds, `${at}: the end time went as the bar widened`);
        prev = l;
      }
      assert.ok(R.layout(2600, full).show.countEnds, `${look}: a wide bar shows it all`);
    }
  }
  // Measured in Chrome: a file on mpv Stage with the time left and no track count, Back to Stage
  // and Up next showing. The time showed up to about 1320 px (the volume slider was gone anyway),
  // then not until about 1580: a bar just wide enough to keep the slider had no room for the time.
  const MEASURED = { right: 634.234375, count: 144.765625, countTrack: 0, countTime: 55.4375, countEnds: 83.328125, unLabel: 54.484375, volSlider: 76, repeat: 38, hold: 38, ctrls: 190, skip: 76, times: 87.96875, pad: 28, gap: 14 };
  let first = null;
  for (let w = 1000; w <= 2560; w += 1) {
    const l = R.layout(w, MEASURED, w);
    if (l.show.countTime && first == null) first = w;
    if (first != null) assert.ok(l.show.countTime, `measured ${w}: the time shows (it did from ${first})`);
  }
  assert.ok(first != null && first <= 1300, `the time shows from ${first}`);
  // The verifier's case: a time alone between about 980 and 1200 px cost the 10 s buttons and the Up next word.
  const M = { ...SIZES, ...withCount({ track: false, time: true, ends: true }) };
  for (let w = 980; w <= 1200; w += 5) {
    const l = R.layout(w, M);
    assert.ok(l.show.skip || !R.layout(w, SIZES).show.skip, `${w}: the 10 s buttons kept`);
    if (!l.show.countTime) assert.deepStrictEqual({ ...l.show, count: 0, countTime: 0, countEnds: 0 }, { ...R.layout(w, SIZES).show, count: 0, countTime: 0, countEnds: 0 }, `${w}: no time, the bar as it was`);
  }
  assert.strictEqual(R.layout(R.BACK_LABEL_WIDTH, M).show.backLabel, true);
  assert.strictEqual(R.layout(R.BACK_LABEL_WIDTH - 1, M).show.backLabel, false, 'narrower: just the arrow');
  const css = read('css/stage-remote.css');
  assert.match(css, /\.stage-bar\.sb-no-counttime \.sb-count-time,\s*\.stage-bar\.sb-no-count \.sb-count \{ display: none; \}/);
  assert.match(css, /\.stage-bar\.sb-no-backlabel \.sb-return-label,\s*\.stage-bar\.sb-no-backlabel \.sb-show-label \{ display: none; \}/);
});

test('Preview: beside the pill while a file is on Stage, the same chip as Back to Stage, its words and its place by the same widths', () => {
  const base = { hasFile: true, id: 7, filename: 'a.mp4', mediaType: 'video', t: 1, d: 10, repeat: 'off', upNext: 0 };
  assert.deepStrictEqual(R.view(base).preview, { show: true, title: 'Show the file on Stage in the preview' });
  assert.strictEqual(R.view({ ...base, hasFile: false, id: null }).preview.show, false, 'nothing on Stage');
  assert.strictEqual(R.view({ ...base, locked: true }).preview.show, false, 'locked');
  assert.strictEqual(R.view({ ...base, id: null }).preview.show, false, 'no id to show');
  // Words on a wide bar, the icon below BACK_LABEL_WIDTH (the same flag as Back to Stage),
  // and with the bar not centred both go into the Stage menu (show.back).
  const html = read('db-viewer.html');
  assert.match(html, /<button type="button" class="sb-chip sb-show" id="stageBarPreview" data-sb-act="preview"[^>]*hidden><span class="vi-w" data-vi="eye" aria-hidden="true">[^<]+<\/span><span class="sb-show-label">Preview<\/span><\/button>/);
  assert.ok(html.indexOf('id="stageBarPill"') < html.indexOf('id="stageBarPreview"') && html.indexOf('id="stageBarPreview"') < html.indexOf('id="stageBarReturn"'), 'after the pill, before Back to Stage (which comes and goes)');
  const css = read('css/stage-remote.css');
  assert.match(css, /\.stage-bar\.sb-no-back #stageBarReturn,\s*\.stage-bar\.sb-no-back #stageBarPreview \{ display: none; \}/);
  const sc = read('player-lib/stage-control.js');
  assert.match(sc, /const previewItem = dropped\.back && v && v\.preview && v\.preview\.show \? .*data-stage-act="preview".*Preview/);
  assert.match(sc, /\$\{previewItem\}\$\{backItem\}/, 'beside Back to Stage in the menu');
  assert.match(sc, /else if \(act === 'preview'\) \{ const id = stageFileId\(\); if \(id && typeof StagePreview !== 'undefined'\) StagePreview\.previewPlaying\(id\); \}/);
  assert.match(read('player-lib/stage-bar.js'), /case 'preview': if \(last && last\.id && typeof StagePreview !== 'undefined'\) StagePreview\.previewPlaying\(last\.id\); break;/);
  // Every bar wide enough for the words and centred has a left side for the still, the pill and both chips.
  for (let w = R.BACK_LABEL_WIDTH; w <= 2000; w += 10) {
    const l = R.layout(w, SIZES);
    assert.ok(l.mid != null && l.side >= 330, `${w}: left side ${l.side}`);
  }
});

test('view: Back to Stage, the track count and Basic\'s reopen button; a lock hides them all; plain words, no em dashes', () => {
  const base = { hasFile: true, filename: 'a.mp4', mediaType: 'video', t: 1, d: 10, repeat: 'off', upNext: 0 };
  const v = R.view({ ...base, back: true, backTitle: 'Back to “Mix”, where Stage is playing from', countTrack: 'Track 12 of 40', countTime: '2:14:30 left' });
  assert.deepStrictEqual(v.back, { show: true, title: 'Back to “Mix”, where Stage is playing from' });
  assert.deepStrictEqual(v.count, { track: 'Track 12 of 40', time: '2:14:30 left', ends: '' });
  assert.strictEqual(v.reopen.show, false);
  const locked = R.view({ ...base, locked: true, back: true, countTrack: 'Track 1 of 2' });
  assert.deepStrictEqual([locked.back.show, locked.count.track], [false, '']);
  const pip = R.view({ ...base, basic: true, pipClosed: true });
  assert.deepStrictEqual([pip.reopen.show, pip.reopen.label, pip.pill.word, pip.pill.live, pip.note], [true, 'Picture-in-picture closed, click to reopen', 'Not showing', false, '']);
  const html = read('db-viewer.html');
  assert.match(html, /id="stageBarReturn" data-sb-act="return"[^>]*hidden>.*↩.*Back to Stage/);
  assert.match(html, /id="stageBarReopen" data-sb-act="reopen" hidden>Picture-in-picture closed, click to reopen</);
  // Too narrow to centre: Back to Stage is in the Stage menu instead.
  assert.match(read('player-lib/stage-control.js'), /dropped\.back && canGoBack\(\) \? .*data-stage-act="return"/);
  assert.match(read('player-lib/stage-control.js'), /else if \(act === 'return'\) backToStage\(\);/);
  // The count sits left of + Tag.
  assert.ok(html.indexOf('id="stageBarCount"') < html.indexOf('id="stageBarTag"'));
  assert.ok(html.indexOf('<script src="./player-lib/stage-count.js"') < html.indexOf('<script src="./player-lib/flow.js"'), 'loads before flow.js and stage-control.js');
  for (const f of ['player-lib/stage-bar.js', 'player-lib/stage-control.js', 'player-lib/stage-count.js']) assert.ok(!read(f).includes('—'), `${f}: no em dash`);
});

/** Basic Stage playing collection 7 (ids 1, 2, 3); the page can browse elsewhere. */
function sourceVm() {
  const lists = { 7: { ids: Uint32Array.from([1, 2, 3]), types: Uint8Array.from([1, 1, 1]) }, 9: { ids: Uint32Array.from([5, 6]), types: Uint8Array.from([1, 1]) }, null: { ids: Uint32Array.from([1, 2, 3, 5, 6]), types: Uint8Array.from([1, 1, 1, 1, 1]) } };
  const rows = { 1: { id: 1, media_type: 'video', duration_seconds: 60 }, 2: { id: 2, media_type: 'video', duration_seconds: 120 }, 3: { id: 3, media_type: 'video', duration_seconds: 30 } };
  const calls = [];
  const lib = {
    TYPE_NAMES: ['', 'video', 'audio', 'image', 'gif', 'mix', 'document'],
    cid: 7,
    get spec() { return { collectionId: lib.cid }; },
    get ids() { return lists[lib.cid].ids; },
    get types() { return lists[lib.cid].types; },
    known: () => true, length: () => lists[lib.cid].ids.length,
    indexOf: (id) => lists[lib.cid].ids.indexOf(id),
    waitIds: async () => lists[lib.cid].ids,
    row: (id) => rows[id] || null,
    rowAt: (i) => rows[lists[lib.cid].ids[i]] || null,
    idAt: (i) => lists[lib.cid].ids[i],
    typeAt: () => 'video',
    fetchRows: async (ids) => ids.map(id => rows[id] || null),
  };
  const p = basicVm({
    Library: lib, StageCount: require('../player-lib/stage-count.js'),
    currentTab: 'collections', activeCollectionId: 7,
    getCollectionById: (id) => ({ 7: { id: 7, name: 'Mix' }, 9: { id: 9, name: 'Other' } }[id] || null),
    listAnchorIndex: () => 0,
    switchTab: (t) => { calls.push(`tab ${t}`); p.ctx.currentTab = t; },
    openCollection: async (id) => { calls.push(`open ${id}`); p.ctx.activeCollectionId = id; lib.cid = id; },
    revealMediaIndex: (i) => calls.push(`reveal ${i}`),
    highlightCard: (i) => calls.push(`light ${i}`),
  });
  p.ctx.currentMediaState.currentIndex = 0;
  p.ctx.currentMediaState.currentMediaData = { id: 1, filename: 'one.mp4', media_type: 'video' };
  return { ...p, lib, calls };
}

test('the list Stage plays from: kept while the user browses elsewhere (the queue walks it), Back to Stage returns to it and lights the file up', async () => {
  const p = sourceVm();
  await openBasic(p);
  p.SC.fileOpened({});
  assert.strictEqual(p.SC.queueList(), null, 'on the list: the grid\'s own');
  p.SC.paintVolume();
  assert.strictEqual(p.painted.at(-1).back.show, false, 'no Back to Stage while looking at it');
  const cnt = p.painted.at(-1).count;
  assert.deepStrictEqual({ track: cnt.track, time: cnt.time }, { track: 'Track 1 of 3', time: '2:48 left' }, 'the rest of this one (30 - 12 s) and the two after (120 + 30 s)');
  // Another collection: the queue keeps walking collection 7's order.
  p.ctx.activeCollectionId = 9; p.lib.cid = 9;
  const L = p.SC.queueList();
  assert.deepStrictEqual([L.length(), L.indexOf(2), L.typeAt(2), L.idAt(1)], [3, 1, 'video', 2]);
  p.SC.paintVolume();
  assert.deepStrictEqual({ ...p.painted.at(-1).back }, { show: true, title: 'Back to “Mix”, where Stage is playing from' });
  assert.strictEqual(p.painted.at(-1).count.track, 'Track 1 of 3', 'still collection 7\'s count');
  // In the middle of switching back (the grid still shows 9): still the kept list.
  p.ctx.activeCollectionId = 7;
  assert.ok(p.SC.queueList(), 'not the grid until it holds the collection');
  p.ctx.activeCollectionId = 9;
  await p.SC.backToStage();
  await new Promise(r => setTimeout(r, 200));
  assert.deepStrictEqual(p.calls, ['open 7', 'reveal 0', 'light 0']);
  assert.strictEqual(p.SC.queueList(), null);
  p.SC.paintVolume();
  assert.strictEqual(p.painted.at(-1).back.show, false);
  // From the Library tab: back switches tabs first.
  p.ctx.currentTab = 'library'; p.ctx.activeCollectionId = null; p.lib.cid = null;
  p.calls.length = 0;
  await p.SC.backToStage();
  assert.deepStrictEqual(p.calls.slice(0, 2), ['tab collections', 'open 7']);
});

test('the list Stage plays from: a file from outside any list leaves none (no Back to Stage, the queue on screen as before); closing Stage forgets it', async () => {
  const p = sourceVm();
  await openBasic(p);
  p.SC.fileOpened({});
  p.ctx.currentMediaState.currentIndex = -1;
  p.SC.fileOpened({ fromUpNext: true });
  p.ctx.activeCollectionId = 9; p.lib.cid = 9;
  assert.ok(p.SC.queueList(), 'Up next between list files keeps the list');
  p.SC.fileOpened({});
  assert.strictEqual(p.SC.queueList(), null, 'a file from nowhere: no list kept');
  p.SC.paintVolume();
  assert.strictEqual(p.painted.at(-1).back.show, false);
  // Kept list, then Stage closes.
  p.ctx.activeCollectionId = 7; p.lib.cid = 7; p.ctx.currentMediaState.currentIndex = 0;
  p.SC.fileOpened({});
  p.SC.miniClosing();
  p.ctx.activeCollectionId = 9; p.lib.cid = 9;
  assert.strictEqual(p.SC.queueList(), null);
});

test('the list Stage plays from: an Up next file that is also on screen (the Library tab) never takes it over, ended on its own or by Next', async () => {
  for (const auto of [true, false]) {
    const p = sourceVm();
    await openBasic(p);
    p.SC.fileOpened({});
    // Away on the Library tab, which holds every file (the Up next one too).
    p.ctx.currentTab = 'library'; p.ctx.activeCollectionId = null; p.lib.cid = null;
    // The Up next file plays: it is in the Library's results, so it has a place on screen.
    p.ctx.currentMediaState.currentIndex = 3;
    p.SC.fileOpened({ fromUpNext: true, auto });
    const L = p.SC.queueList();
    assert.ok(L, `${auto ? 'ended' : 'Next'}: still collection 7's list`);
    assert.strictEqual(L.length(), 3);
    p.SC.paintVolume();
    assert.strictEqual(p.painted.at(-1).back.show, true, 'Back to Stage still there');
    assert.strictEqual(p.painted.at(-1).count.track, 'Track 2 of 4', 'the Up next file is a track between collection 7 files');
  }
  // Both ways reach fileOpened with fromUpNext (player-core.js).
  const core = read('player-lib/player/player-core.js');
  assert.match(core, /StageControl\.fileOpened\(\{ inStageList, fromUpNext, keep: keepAnchor, auto: source === 'auto' \}\)/);
  assert.match(core, /playMedia\(\{ id: row\.id, filepath: row\.filepath, filename: row\.filename, media_type: row\.media_type \},\s*\{ source: 'auto', fromUpNext: true \}\);/);
});

/* ── The file on Stage's favorite and rating, after its name ───────────── */

const known = { ...playing, id: 7, rate: { starred: false, rating: 0 } };

test('rateView: shown for a file whose row is known, also in privacy mode and on Basic Stage; hidden with no file, no id, locked, or the row not known', () => {
  assert.strictEqual(R.rateView(known).show, true);
  assert.strictEqual(R.rateView({ ...known, namesHidden: true }).show, true, 'privacy mode: they say nothing of the name');
  assert.strictEqual(R.rateView({ ...known, basic: true }).show, true);
  assert.strictEqual(R.rateView({ ...known, hasFile: false }).show, false, 'no file on Stage');
  assert.strictEqual(R.rateView({ ...known, id: null }).show, false);
  assert.strictEqual(R.rateView({ ...known, locked: true }).show, false, 'locked');
  assert.strictEqual(R.rateView({ ...known, rate: null }).show, false, 'row not known yet (or not in the library): nothing, never a guess');
  const hidden = R.rateView({ ...known, locked: true, rate: { starred: true, rating: 4 } });
  assert.deepStrictEqual([hidden.starred, hidden.rating], [false, 0], 'a hidden view carries no values');
  assert.strictEqual(R.view(known).rate.show, true, 'view() carries it');
  assert.strictEqual(R.view({ ...known, hasFile: false }).rate.show, false);
});

test('rateView: the app\'s words: Add to / Remove from favorites, n/5, and Clear rating on the star that is the rating now (a click there sends 0)', () => {
  const none = R.rateView(known);
  assert.strictEqual(none.fave.title, 'Add to favorites');
  assert.deepStrictEqual(none.stars.map(s => [s.title, s.sends, s.filled]), [['1/5', 1, false], ['2/5', 2, false], ['3/5', 3, false], ['4/5', 4, false], ['5/5', 5, false]]);
  assert.deepStrictEqual([none.pick.label, none.pick.text, none.value], ['Not rated. Click to rate', 'Rate', 'Not rated']);
  const four = R.rateView({ ...known, rate: { starred: 1, rating: 4 } });
  assert.strictEqual(four.starred, true);
  assert.strictEqual(four.fave.title, 'Remove from favorites');
  assert.deepStrictEqual(four.stars.map(s => [s.title, s.sends, s.filled]), [['1/5', 1, true], ['2/5', 2, true], ['3/5', 3, true], ['Clear rating', 0, true], ['5/5', 5, false]]);
  assert.deepStrictEqual([four.pick.label, four.pick.text, four.value], ['Rating: 4 of 5. Click to change', '4', '4/5']);
  assert.strictEqual(R.rateView({ ...known, rate: { rating: 9 } }).rating, 5, 'kept in 0 to 5');
  assert.strictEqual(R.rateView({ ...known, rate: { rating: 'x' } }).rating, 0);
  for (const s of [none, four]) for (const t of [s.fave.title, s.pick.label, ...s.stars.map(x => x.title)]) assert.doesNotMatch(t, /—|–/);
});

test('starsFit: five stars from 880 px, "★ 4" and its picker below; the fold changes nothing else the bar drops', () => {
  assert.strictEqual(R.STARS_WIDTH, 880);
  assert.strictEqual(R.starsFit(880), true);
  assert.strictEqual(R.starsFit(879), false);
  assert.strictEqual(R.starsFit(0), false);
  for (const w of [879, 880]) {
    const l = R.layout(w, SIZES);
    assert.deepStrictEqual(Object.keys(l.show).sort(), Object.keys(ALL).sort(), `${w}: no new piece in the plan`);
  }
  assert.deepStrictEqual(R.layout(879, SIZES).show, R.layout(880, SIZES).show, 'the same pieces either side of the fold');
});

/** The bar on a fake page with the rating controls in it. */
function ratePage(width) {
  const p = fakePage();
  const mk = (id, extra = {}) => {
    const set = new Set();
    const e = { id, hidden: true, textContent: '', title: '', dataset: {}, attrs: {}, style: {}, _cls: set,
      classList: { add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c), toggle: (c, on) => { if (on === undefined ? !set.has(c) : on) set.add(c); else set.delete(c); } },
      setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k]; }, addEventListener() {}, contains: () => false, focus() {}, ...extra };
    p.els[id] = e;
    return e;
  };
  const stars = [1, 2, 3, 4, 5].map(n => mk(`s${n}`, { textContent: '☆', dataset: { rate: String(n) } }));
  const popStars = [1, 2, 3, 4, 5].map(n => mk(`p${n}`, { textContent: '☆', dataset: { rate: String(n) } }));
  mk('stageBarRate');
  mk('stageBarFave');
  mk('stageBarStars', { querySelectorAll: () => stars });
  const pkStar = { textContent: '☆' };
  const pkNum = { textContent: 'Rate' };
  mk('stageBarRatePick', { querySelector: (s) => (s === '.pk-star' ? pkStar : s === '.pk-num' ? pkNum : null) });
  mk('stageBarRatePop');
  mk('stageBarRatePopStars', { querySelectorAll: () => popStars });
  mk('stageBarRatePopValue');
  p.els.stageBar.clientWidth = width;
  return { ...p, stars, popStars, pkStar, pkNum };
}

test('paint: the heart and stars follow the view; a view with the row not known hides them; the bar folds to "★ 4" below 880 px', () => {
  const p = ratePage(1500);
  p.SB.show();
  assert.ok(!p.els.stageBar._cls.has('sb-no-stars'), '1500: five stars');
  p.SB.paint(R.view({ ...known, rate: { starred: true, rating: 3 } }));
  assert.strictEqual(p.els.stageBarRate.hidden, false);
  assert.ok(p.els.stageBarFave._cls.has('on'));
  assert.deepStrictEqual([p.els.stageBarFave.attrs['aria-pressed'], p.els.stageBarFave.title], ['true', 'Remove from favorites']);
  assert.deepStrictEqual(p.stars.map(s => [s.textContent, s._cls.has('filled'), s.title, s.dataset.rate]),
    [['★', true, '1/5', '1'], ['★', true, '2/5', '2'], ['★', true, 'Clear rating', '0'], ['☆', false, '4/5', '4'], ['☆', false, '5/5', '5']]);
  assert.deepStrictEqual([p.pkStar.textContent, p.pkNum.textContent, p.els.stageBarRatePick.title], ['★', '3', 'Rating: 3 of 5. Click to change']);
  // The next file, its row not known yet: hidden at once, no values from the last file shown
  p.SB.paint(R.view({ ...known, id: 8, rate: null }));
  assert.strictEqual(p.els.stageBarRate.hidden, true);
  p.SB.paint(R.view({ ...known, id: 8, rate: { starred: false, rating: 0 } }));
  assert.strictEqual(p.els.stageBarRate.hidden, false);
  assert.ok(!p.els.stageBarFave._cls.has('on'));
  assert.ok(p.stars.every(s => s.textContent === '☆' && !s._cls.has('filled')));
  p.SB.paint(R.view({ ...known, locked: true }));
  assert.strictEqual(p.els.stageBarRate.hidden, true, 'locked');
  const q = ratePage(879);
  q.SB.show();
  assert.ok(q.els.stageBar._cls.has('sb-no-stars'), '879: the "★ 4" button');
  q.els.stageBar.clientWidth = 880;
  q.SB.relayout();
  assert.ok(!q.els.stageBar._cls.has('sb-no-stars'), '880: five stars');
});

test('markup and CSS: the heart, the stars and the picker button on the name\'s row, a row no taller than the name; the picker outside the bar', () => {
  const html = read('db-viewer.html');
  const bar = html.slice(html.indexOf('id="stageBar"'), html.indexOf('<!-- Jump back to the top'));
  assert.match(bar, /<div class="sb-line">\s*<!--[^>]*-->\s*<button type="button" class="sb-title" id="stageBarTitle" data-sb-act="find">/, 'the name first, still a button that finds the tile');
  assert.match(bar, /<span class="sb-rate" id="stageBarRate" hidden>/, 'hidden until a file\'s row is known');
  assert.match(bar, /id="stageBarFave" data-sb-act="fave" title="Add to favorites" aria-label="Add to favorites" aria-pressed="false"><span class="vi-w" data-vi="heart">/);
  for (let n = 1; n <= 5; n++) assert.ok(bar.includes(`data-sb-act="rate" data-rate="${n}" title="${n}/5"`), `star ${n}`);
  assert.match(bar, /id="stageBarRatePick" data-sb-act="ratepick" title="Not rated\. Click to rate"[^>]*aria-haspopup="dialog" aria-expanded="false"/);
  assert.match(bar, /class="sb-rate-pop" id="stageBarRatePop" role="dialog" aria-label="Rating" hidden/);
  const css = read('css/stage-remote.css');
  assert.match(css, /\.sb-line \{ display: flex; align-items: center; gap: 8px; min-width: 0; height: 1\.35em; \}/, 'as tall as the name\'s line: the bar keeps its height');
  assert.match(css, /\.sb-line > \.sb-title \{ flex: 0 1 auto; \}/, 'the name gives up width first');
  assert.match(css, /\.sb-fave\.on \.vi-heart \{ color: var\(--danger, #ef4444\); fill: currentColor; \}/, 'the red heart of the grid and the preview');
  assert.match(css, /\.sb-star\.filled \{ color: var\(--yellow-soft\); \}/, 'the preview pane\'s star colour');
  assert.match(css, /\.stage-bar\.sb-no-stars #stageBarStars \{ display: none; \}\s*\.stage-bar\.sb-no-stars #stageBarRatePick \{ display: inline-flex; \}/);
  const rules = css.slice(css.indexOf('.sb-line {'), css.indexOf('.sb-note {'));
  for (const c of rules.match(/#[0-9a-f]{3,8}\b|rgba?\(/gi) || []) assert.ok(['#ef4444', '#818cf8'].includes(c), `only tokens (and the fallbacks the bar already uses): ${c}`);
});

test('the bar\'s keys: a mouse click leaves no focus (Space, N and P go to Stage), the picker button keeps it; Space presses a focused heart or star', () => {
  const src = read('player-lib/stage-bar.js');
  assert.match(src, /b\.dataset\.sbAct !== 'log' && b\.dataset\.sbAct !== 'ratepick'\) b\.blur\(\);/);
  assert.match(src, /\$\('stageBarRate'\)\?\.addEventListener\('keydown', \(e\) => \{\s*if \(e\.key === ' ' && e\.target\.closest && e\.target\.closest\('button'\)\) e\.stopPropagation\(\);/);
  assert.match(src, /else if \(e\.key === 'Escape'\) \{ e\.preventDefault\(\); e\.stopPropagation\(\); closeRatePop\(\{ focus: true \}\); return; \}/, 'Escape closes the picker, focus back on its button');
  assert.match(src, /case 'fave': if \(SC && SC\.rateFave && last && last\.rate && last\.rate\.show\) SC\.rateFave\(\); break;/);
});

/* stage-control.js on a fake page (the pattern of test/stage-toy-ui.test.js
   controlPage): the bar's rate follows the file on Stage and the library. */
function rateControlPage({ rows }) {
  const views = [];
  const posts = [];
  const streams = [];
  const winListeners = {};
  const calls = { pin: [], fetch: [], star: [], rating: [] };
  class FakeEventSource {
    constructor() { this.on = {}; this.readyState = 1; streams.push(this); }
    addEventListener(name, fn) { this.on[name] = fn; }
    close() { this.readyState = 2; }
    emit(name, data) { if (this.on[name]) this.on[name]({ data: JSON.stringify(data) }); }
  }
  FakeEventSource.CLOSED = 2;
  const cls = () => { const s = new Set(); return { contains: (c) => s.has(c), add: (c) => s.add(c), remove: (c) => s.delete(c), toggle() {} }; };
  const els = { miniPlayer: { classList: cls(), getBoundingClientRect: () => ({ left: 0, top: 400, right: 300, bottom: 600, width: 300, height: 200 }) }, miniPlayerMedia: { innerHTML: '' } };
  const cache = new Map(rows.map(r => [r.id, r]));
  let fetchGate = null;
  const lib = {
    length: () => 1, idAt: () => 101, indexOf: () => 0, ids: Uint32Array.from([101]),
    row: (id) => cache.get(id) || null,
    rowAt: () => cache.get(101) || { id: 101, filename: '101.mp4', media_type: 'video' },
    rowsForRange: async () => [],
    needsFetch: (id) => !cache.has(id),
    pin: (owner, ids) => calls.pin.push([owner, ids]),
    fetchRows: async (ids) => { calls.fetch.push(ids); if (fetchGate) await fetchGate.promise; return ids.map(id => cache.get(id) || null); },
  };
  const StageBar = new Proxy({ paint: (v) => views.push(v) }, { get: (o, k) => (k in o ? o[k] : () => {}) });
  const ctx = {
    document: {
      body: { classList: cls(), appendChild() {} }, addEventListener() {}, removeEventListener() {},
      documentElement: { clientWidth: 1200, clientHeight: 800 }, activeElement: null,
      getElementById: (id) => els[id] || null, querySelector: () => null, querySelectorAll: () => [],
      createElement: () => ({ style: {}, addEventListener() {}, setAttribute() {}, querySelector: () => null }),
    },
    window: { addEventListener: (n, fn) => { (winListeners[n] = winListeners[n] || []).push(fn); }, dispatchEvent() {} },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    console: { ...console, warn() {} }, setTimeout: (fn, ms) => { const h = setTimeout(fn, ms); h.unref(); return h; }, clearTimeout, setInterval: () => 0, clearInterval() {},
    Promise, JSON, Math, Date, Error, TypeError, Event, EventTarget, Map, Set, Uint32Array, Uint8Array, Array,
    MutationObserver: class { observe() {} }, EventSource: FakeEventSource,
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    showToast() {}, showErrorToast() {},
    currentMediaState: { type: 'video', currentIndex: 0 }, Library: lib,
    UpNext: { items: () => [], count: () => 0, ids: () => [], take: async () => {}, add() {}, playerChanged() {}, closePopover() {} },
    listAnchorIndex: () => 0, repeatMode: () => 'off', noteFileOpened() {}, queueNav: (fn) => fn(), miniPlayerOpen() {},
    StageBar, StageBarRules: R, requestAnimationFrame: () => 0,
    toggleStar: (fp) => { calls.star.push(fp); const r = [...cache.values()].find(x => x.filepath === fp); r.user_starred = r.user_starred ? 0 : 1; },
    setRating: (fp, n) => { calls.rating.push([fp, n]); const r = [...cache.values()].find(x => x.filepath === fp); r.user_rating = n; },
    fetch: async (url, o = {}) => {
      if (o.body) posts.push({ url, body: JSON.parse(o.body) });
      const answer = url === '/api/stage/state' ? { open: false, mpv: { found: true, choice: 'mpv' }, settings: { tips: false } }
        : url === '/api/stage/open' ? { ok: true, mode: 'mpv' } : { ok: true };
      return { ok: true, status: 200, json: async () => answer };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(`${read('player-lib/stage-rules.js')}\n${read('player-lib/stage-subs.js')}\n${read('player-lib/stage-toy.js')}\n${read('player-lib/stage-control.js')}\nglobalThis.__sc = StageControl;`, ctx);
  const stream = () => streams[streams.length - 1];
  const sync = (id, key) => stream().emit('sync', { open: true, volume: 1, current: { key, id, filename: `${id}.mp4`, media_type: 'video' }, status: { key, t: 3, d: 30, paused: false, state: 'playing' } });
  return {
    SC: ctx.__sc, views, calls, cache, winListeners, stream, sync,
    gate() { let open; fetchGate = { promise: new Promise(r => { open = r; }) }; return () => { fetchGate = null; open(); }; },
    async open() { await tick(10); await ctx.__sc.openStage(); sync(101, 'k1'); await tick(150); },
    rowUpdated(id) { for (const fn of winListeners['vault:row-updated'] || []) fn({ detail: { id } }); },
  };
}
const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));

test('page, mpv Stage: the bar shows the file on Stage\'s heart and rating, pinned in the row cache; the next file shows its own at once, or nothing until its row is fetched', async () => {
  const p = rateControlPage({ rows: [
    { id: 101, filepath: 'C:/v/101.mp4', filename: '101.mp4', media_type: 'video', user_starred: 1, user_rating: 4 },
    { id: 102, filepath: 'C:/v/102.mp4', filename: '102.mp4', media_type: 'video', user_starred: 0, user_rating: 2 },
  ] });
  await p.open();
  let r = p.views.at(-1).rate;
  assert.deepStrictEqual([r.show, r.starred, r.rating], [true, true, 4]);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(p.calls.pin.at(-1))), ['stage', [101]], 'the file on Stage stays in the cache and is refetched on a change elsewhere');
  // Stage moves on to a file whose row is cached: its values in the first paint
  p.sync(102, 'k2');
  await tick(20);
  r = p.views.at(-1).rate;
  assert.deepStrictEqual([r.show, r.starred, r.rating], [true, false, 2]);
  assert.ok(p.views.filter(v => v.id === 102).every(v => v.rate.rating === 2), 'never the last file\'s values on the new one');
  // A file the cache does not have (another filter, another tab): nothing until its row comes
  const release = p.gate();
  p.sync(103, 'k3');
  await tick(20);
  assert.ok(p.views.filter(v => v.id === 103).every(v => !v.rate.show), 'hidden while its row is fetched');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(p.calls.fetch.at(-1))), [103]);
  p.cache.set(103, { id: 103, filepath: 'C:/v/103.mp4', filename: '103.mp4', media_type: 'video', user_starred: 1, user_rating: 5 });
  release();
  await tick(20);
  r = p.views.at(-1).rate;
  assert.deepStrictEqual([r.show, r.starred, r.rating], [true, true, 5], 'drawn as soon as it is known');
});

test('page: the bar\'s heart and stars save through notes.js (the grid, the preview and the table follow); a change elsewhere repaints the bar; a lock hides them (removal: the real-Library tests below)', async () => {
  const p = rateControlPage({ rows: [{ id: 101, filepath: 'C:/v/101.mp4', filename: '101.mp4', media_type: 'video', user_starred: 0, user_rating: 0 }] });
  await p.open();
  p.SC.rateFave();
  assert.deepStrictEqual(p.calls.star, ['C:/v/101.mp4']);
  assert.strictEqual(p.views.at(-1).rate.starred, true, 'drawn at once');
  p.SC.rateSet(3);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(p.calls.rating)), [['C:/v/101.mp4', 3]]);
  assert.strictEqual(p.views.at(-1).rate.rating, 3);
  p.SC.rateSet(9);
  assert.strictEqual(p.calls.rating.length, 1, 'out of range: nothing');
  // Changed in the grid or the preview pane (the row is patched, vault:row-updated)
  p.cache.get(101).user_rating = 1;
  const n = p.views.length;
  p.rowUpdated(101);
  assert.strictEqual(p.views.length, n + 1, 'repainted, even while paused');
  assert.strictEqual(p.views.at(-1).rate.rating, 1);
  p.rowUpdated(555);
  assert.strictEqual(p.views.length, n + 1, 'another file: no paint');
  p.stream().emit('locked', {});
  assert.strictEqual(p.views.at(-1).rate.show, false, 'locked: drawn at once without them');
  p.SC.rateFave();
  assert.strictEqual(p.calls.star.length, 1, 'locked: no save');
});

/* The real page's pieces together: player-lib/library.js (the row cache,
   version polling, forget), player-lib/notes.js (toggleStar, setRating,
   postFlags) and stage-control.js, against a fake server that keeps the
   rows. Only the bar's drawing (StageBar) and the server are stand-ins. */
function realPage() {
  const views = [];
  const toasts = [];
  const streams = [];
  const winListeners = {};
  const posts = [];
  const server = {
    version: 1,
    rows: new Map([101, 102].map((id) => [id, { id, filepath: `C:/v/${id}.mp4`, filename: `${id}.mp4`, media_type: 'video', user_starred: 0, user_rating: 0 }])),
  };
  class FakeEventSource {
    constructor() { this.on = {}; this.readyState = 1; streams.push(this); }
    addEventListener(name, fn) { this.on[name] = fn; }
    close() { this.readyState = 2; }
    emit(name, data) { if (this.on[name]) this.on[name]({ data: JSON.stringify(data) }); }
  }
  FakeEventSource.CLOSED = 2;
  const cls = () => { const s = new Set(); return { contains: (c) => s.has(c), add: (c) => s.add(c), remove: (c) => s.delete(c), toggle() {} }; };
  const els = { miniPlayer: { classList: cls(), getBoundingClientRect: () => ({ left: 0, top: 400, right: 300, bottom: 600, width: 300, height: 200 }) }, miniPlayerMedia: { innerHTML: '' } };
  const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const StageBar = new Proxy({ paint: (v) => views.push(v) }, { get: (o, k) => (k in o ? o[k] : () => {}) });
  const ctx = {
    document: {
      hidden: false,
      body: { classList: cls(), appendChild() {} }, addEventListener() {}, removeEventListener() {},
      documentElement: { clientWidth: 1200, clientHeight: 800 }, activeElement: null,
      getElementById: (id) => els[id] || null, querySelector: () => null, querySelectorAll: () => [],
      createElement: () => ({ style: {}, addEventListener() {}, setAttribute() {}, querySelector: () => null }),
    },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    console: { ...console, warn() {}, error() {}, log() {} },
    setTimeout: (fn, ms) => { const h = setTimeout(fn, ms); h.unref(); return h; }, clearTimeout, setInterval: () => 0, clearInterval() {},
    Promise, JSON, Math, Date, Error, TypeError, Event, EventTarget, Map, Set, Uint32Array, Uint8Array, DataView, Array, Object, Number, String, RegExp, parseInt,
    MutationObserver: class { observe() {} }, EventSource: FakeEventSource,
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    CSS: { escape: (x) => x }, escapeHtml: (x) => String(x),
    showToast: (t) => toasts.push(t), showErrorToast() {}, renderResults() {},
    currentMediaState: { type: 'video', currentIndex: 0 },
    UpNext: { items: () => [], count: () => 0, ids: () => [], take: async () => {}, add() {}, playerChanged() {}, closePopover() {} },
    listAnchorIndex: () => 0, repeatMode: () => 'off', noteFileOpened() {}, queueNav: (fn) => fn(), miniPlayerOpen() {},
    StageBar, StageBarRules: R, requestAnimationFrame: () => 0,
    fetch: async (url, o = {}) => {
      const body = o.body ? JSON.parse(o.body) : null;
      if (body) posts.push({ url, body });
      const flags = /^\/api\/media\/(\d+)\/flags$/.exec(url);
      if (flags) {
        const r = server.rows.get(Number(flags[1]));
        if (!r) return json(400, { error: 'no valid fields or row not found' });
        Object.assign(r, body);
        server.version++;
        return json(200, { ...r });
      }
      if (url === '/api/media/rows') return json(200, { rows: body.ids.map((id) => server.rows.get(id)).filter(Boolean).map((r) => ({ ...r })) });
      if (url === '/api/library/query') return json(200, { qid: 'q1', version: server.version, complete: true, page: { ids: [...server.rows.keys()], rows: [...server.rows.values()].map((r) => ({ ...r })) } });
      if (url === '/api/library/version') return json(200, { version: server.version, index: { state: 'ready' } });
      if (url === '/api/stage/state') return json(200, { open: false, mpv: { found: true, choice: 'mpv' }, settings: { tips: false } });
      if (url === '/api/stage/open') return json(200, { ok: true, mode: 'mpv' });
      if (url === '/api/stage/cmd') return json(200, { ok: true });
      return json(404, {});
    },
  };
  ctx.window = {
    addEventListener: (n, fn) => { (winListeners[n] = winListeners[n] || []).push(fn); },
    dispatchEvent: (e) => { for (const fn of winListeners[e.type] || []) fn(e); return true; },
  };
  vm.createContext(ctx);
  vm.runInContext(`${read('player-lib/library.js')}\n${read('player-lib/notes.js')}\n${read('player-lib/stage-rules.js')}\n${read('player-lib/stage-subs.js')}\n${read('player-lib/stage-toy.js')}\n${read('player-lib/stage-control.js')}\nglobalThis.__sc = StageControl; globalThis.__lib = Library;`, ctx);
  const stream = () => streams[streams.length - 1];
  return {
    SC: ctx.__sc, Library: ctx.__lib, views, toasts, posts, server, stream,
    rate: () => views.at(-1).rate,
    async open() {
      await ctx.__lib.query({});
      await tick(10);
      await ctx.__sc.openStage();
      stream().emit('sync', { open: true, volume: 1, current: { key: 'k1', id: 101, filename: '101.mp4', media_type: 'video' }, status: { key: 'k1', t: 3, d: 30, paused: true, state: 'paused' } });
      await tick(150);
    },
  };
}

test('real page: a heart and a rating click on the bar save through notes.js (postFlags, the flags route) and show at once', async () => {
  const p = realPage();
  await p.open();
  assert.strictEqual(p.rate().show, true);
  p.SC.rateFave();
  assert.strictEqual(p.rate().starred, true, 'drawn at once');
  p.SC.rateSet(4);
  assert.strictEqual(p.rate().rating, 4);
  await tick(50);
  const flags = p.posts.filter((x) => x.url === '/api/media/101/flags').map((x) => x.body);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(flags)), [{ user_starred: 1 }, { user_rating: 4 }]);
  assert.deepStrictEqual([p.server.rows.get(101).user_starred, p.server.rows.get(101).user_rating], [1, 4]);
  assert.deepStrictEqual([p.Library.row(101).user_starred, p.Library.row(101).user_rating], [1, 4], 'the row every view draws from');
  // The current star again clears it (the bar sends 0)
  const clear = p.rate().stars[3];
  assert.strictEqual(clear.sends, 0);
  p.SC.rateSet(clear.sends);
  await tick(50);
  assert.strictEqual(p.server.rows.get(101).user_rating, 0);
  assert.strictEqual(p.rate().rating, 0);
});

test('real page: removed with the app\'s own Remove from library (Library.forget): the heart and stars go at once', async () => {
  const p = realPage();
  await p.open();
  assert.strictEqual(p.rate().show, true);
  p.server.rows.delete(101);
  p.Library.forget([101]);
  assert.strictEqual(p.rate().show, false);
});

test('real page: removed by another window: the version poll finds it gone and the heart and stars go', async () => {
  const p = realPage();
  await p.open();
  assert.strictEqual(p.rate().show, true);
  p.server.rows.delete(101);
  p.server.version++;
  await p.Library.checkServer();
  await tick(30);
  assert.strictEqual(p.rate().show, false, 'gone');
  // and they stay gone on later polls (the server's gone list is cleared on every change)
  p.server.version++;
  await p.Library.checkServer();
  await tick(30);
  p.SC.paintVolume();
  assert.strictEqual(p.rate().show, false);
});

test('real page: a save refused because the file is gone (no poll yet): the toast as before, the heart and stars go, no lit heart', async () => {
  const p = realPage();
  await p.open();
  p.server.rows.delete(101);
  p.SC.rateFave();
  await tick(60);
  assert.deepStrictEqual(p.toasts, ['⚠ Save failed: Server returned 400']);
  assert.strictEqual(p.rate().show, false);
  assert.strictEqual(p.Library.row(101), null, 'out of the cache');
});

test('rateFits: below 780 px the heart and the rating are not shown at all (the name keeps its room); the bar says so with sb-no-rate', () => {
  assert.strictEqual(R.RATE_MIN_WIDTH, 780);
  assert.strictEqual(R.rateFits(780), true);
  assert.strictEqual(R.rateFits(779), false);
  assert.ok(R.RATE_MIN_WIDTH < R.STARS_WIDTH, 'the "★ n" form has a stretch of its own');
  for (const w of [779, 780]) assert.deepStrictEqual(Object.keys(R.layout(w, SIZES).show).sort(), Object.keys(ALL).sort(), `${w}: nothing else changes`);
  const p = ratePage(779);
  p.SB.show();
  assert.ok(p.els.stageBar._cls.has('sb-no-rate') && p.els.stageBar._cls.has('sb-no-stars'));
  p.els.stageBar.clientWidth = 780;
  p.SB.relayout();
  assert.ok(!p.els.stageBar._cls.has('sb-no-rate') && p.els.stageBar._cls.has('sb-no-stars'), '780: the "★ n" button');
  assert.match(read('css/stage-remote.css'), /\.stage-bar\.sb-no-rate #stageBarRate \{ display: none; \}/);
});

test('the picker and the keys: a mouse pick (or a mouse click that closes it) leaves no focus on the bar; Tab or Shift+Tab out of it closes it', () => {
  const src = read('player-lib/stage-bar.js');
  const pick = src.slice(src.indexOf("pop.addEventListener('click'"), src.indexOf("pop.addEventListener('keydown'"));
  assert.match(pick, /const mouse = e\.detail > 0;\s*closeRatePop\(\{ focus: !mouse \}\);\s*if \(mouse\) blurBar\(\);/);
  assert.match(src, /case 'ratepick':\s*if \(ratePopOpen\(\)\) \{\s*const mouse = !!\(e && e\.detail > 0\);\s*closeRatePop\(\{ focus: !mouse \}\);\s*if \(mouse\) blurBar\(\);/);
  assert.match(src, /else if \(e\.key === 'Tab'\) \{[\s\S]{0,200}setTimeout\(\(\) => \{ if \(ratePopOpen\(\) && !pop\.contains\(document\.activeElement\)\) closeRatePop\(\); \}, 0\);/);
  assert.match(src, /const want = focus === undefined \? inside : focus;/);
});
