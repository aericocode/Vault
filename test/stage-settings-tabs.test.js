/**
 * Settings › Stage as tabs (player-lib/stage-settings-ui.js), run in a VM:
 * Window, On screen, Sound and Flow order, every row drawn on
 * its tab (the others [hidden]), the last tab remembered per browser,
 * Countdown and warnings as one row whose three rows open in place, the
 * summary it shows when closed, the short Player line when mpv is fine, and
 * Settings search picking the tab a row is on.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

function load({ store = {}, throwing = false, fetch = undefined, doc = {} } = {}) {
  const ctx = {
    console, Math, JSON, Array, Object, String, Number, Boolean, Map, Set, RegExp, Promise, Error,
    fetch, document: { activeElement: null, ...doc },
    localStorage: throwing
      ? { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } }
      : { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(`${read('player-lib/settings-kit.js')}\n${read('player-lib/stage-toy.js')}\n${read('player-lib/stage-countdown.js')}\n${read('player-lib/track-progress.js')}\n${read('player-lib/stage-settings-ui.js')}
${read('player-lib/stream-tags-settings.js')}
    ;globalThis.__t = {
      html: () => stageSettingsHtml(),
      set: (s) => { _stageSettings = { ...STAGE_SETTINGS_DEFAULTS, ...s }; },
      mpv: (m) => { _stageMpv = m; },
      mpvHtml: () => _stageMpvHtml(),
      tabs: STAGE_TABS, key: STAGE_TAB_KEY,
      now: () => _stageSettings,
      save: (patch) => _stageSettingsSave(patch, { querySelectorAll: () => [], querySelector: () => null }),
      cdOpen: (v) => { _stageCdOpen = v; },
      heard: (patch) => stageSettingsHeard(patch),
      wire: (root) => stageSettingsWire(root),
      select: (root, id) => _stageTabSelect(root, id, false),
      pic: {
        state: (s) => _stPicState({ ...STAGE_SETTINGS_DEFAULTS, ...s }),
        item: (s, id) => _stPicItemPatch({ ...STAGE_SETTINGS_DEFAULTS, ...s }, id),
        nothing: (s) => _stPicNothingPatch({ ...STAGE_SETTINGS_DEFAULTS, ...s }),
        hint: (s) => _stPicHint(_stPicState({ ...STAGE_SETTINGS_DEFAULTS, ...s })),
        when: (s, k) => _stPicWhenPatch({ ...STAGE_SETTINGS_DEFAULTS, ...s }, k),
        moment: (m) => { _stagePreviewMoment = m; },
        rows: (s) => _stagePictureRows({ ...STAGE_SETTINGS_DEFAULTS, ...s }),
        num: (raw, min, max) => _stNumValue(raw, min, max),
      },
    };`, ctx);
  return ctx.__t;
}

/** Each tab panel's markup, by tab id, with whether it is hidden. */
function panels(html) {
  const out = {};
  const re = /<div class="stage-tab-panel" role="tabpanel" id="stageTabPanel-(\w+)" data-stage-panel="\w+" aria-labelledby="stageTab-\w+"( hidden)?>/g;
  const marks = [...html.matchAll(re)];
  marks.forEach((m, i) => {
    const end = i + 1 < marks.length ? marks[i + 1].index : html.indexOf('data-sfind="stageLanes"') > 0 ? html.indexOf('data-sfind="stageLanes"') : html.length;
    out[m[1]] = { hidden: !!m[2], html: html.slice(m.index, end) };
  });
  return out;
}

const sfinds = (s) => [...s.matchAll(/data-sfind="([^"]+)"/g)].map(m => m[1]);

const WANT = {
  window: ['stagePlayer', 'stageOpenSize', 'stageWindowName', 'stageHwDecoding', 'stageSetLog', 'stageTips'],
  screen: ['stagePicture', 'stageSubtitles', 'stageWarnings', 'stageCountdown', 'stageCountdownLook', 'stagePictureWhen', 'stageImageSeconds', 'stageCursor', 'stageShowName', 'stageProgressAlways'],
  sound: ['stageMuteVault', 'stageEvenLoudness'],
  flow: ['stageFlowMeasure', 'stageFlowEdges', 'stageFlowShuffle'],
};

test(`four tabs, each row on its own tab, the others hidden, Lanes below them all (the toy moved to Settings › Toys)`, () => {
  const t = load();
  const html = t.html();
  assert.match(html, /<div class="settings-seg stage-tabs" role="tablist" aria-label="Stage settings">/);
  const tabs = [...html.matchAll(/role="tab" id="stageTab-(\w+)"[^>]*aria-controls="stageTabPanel-\1" aria-selected="(true|false)" tabindex="(0|-1)">([^<]+)</g)];
  assert.deepStrictEqual(tabs.map(m => m[4]), ['Window', 'On screen', 'Sound', 'Flow order']);
  assert.deepStrictEqual(tabs.map(m => m[2]), ['true', 'false', 'false', 'false'], 'Window first');
  assert.deepStrictEqual(tabs.map(m => m[3]), ['0', '-1', '-1', '-1'], 'one tab in the Tab order');
  const p = panels(html);
  assert.deepStrictEqual(Object.keys(p), ['window', 'screen', 'sound', 'flow']);
  // Nothing of the toy is left on the Stage page: no address box, no Test, no copy from the player.
  assert.ok(!/data-stage-toy|stageToy|Lovense Remote address|Use the toy already set up/.test(html), 'no toy rows on Settings › Stage');
  for (const [id, want] of Object.entries(WANT)) {
    assert.deepStrictEqual(sfinds(p[id].html), want, `${id}: its rows, in order`);
    assert.strictEqual(p[id].hidden, id !== 'window', `${id}: hidden unless picked`);
  }
  // The XWayland row's place (filled in later by _stageMpvPaint) is on Window.
  assert.ok(p.window.html.includes('data-stage-xwayland-row'));
  // Every Stage anchor in Settings search is drawn (XWayland only on Linux Wayland).
  const search = [...read('player-lib/settings-search.js').matchAll(/page: 'stage', id: '(\w+)'/g)].map(m => m[1]);
  for (const id of search) assert.ok(sfinds(html).includes(id), `${id} on the page`);
  // Lanes and stream tags come after the tabs, outside them.
  assert.ok(html.indexOf('data-sfind="stageLanes"') > html.indexOf('id="stageTabPanel-flow"'));
  assert.match(html, /<section class="settings-card stage-set-card" data-sfind="stage">/);
});

test(`the Countdown pill has Set up beside it, which opens the countdown's three rows, closed at first`, () => {
  const t = load();
  t.set({ countdownOn: true, countdownMinutes: 10, warnOn: true, warnMinutes: [30, 15, 10] });
  const html = panels(t.html()).screen.html;
  assert.match(html, /<button type="button" class="stage-pic-chip" data-stage-pic="countdown" aria-pressed="true">Countdown<\/button><button type="button" class="stage-pic-link" data-stage-cd-toggle aria-controls="stageCdMore" aria-expanded="false">Set up<\/button>/);
  const more = html.slice(html.indexOf('id="stageCdMore"'));
  assert.match(more, /^id="stageCdMore" data-stage-cd-more hidden>/);
  assert.deepStrictEqual(sfinds(more).slice(0, 3), ['stageWarnings', 'stageCountdown', 'stageCountdownLook']);
  // Each keeps its own switch and the warnings keep their error line.
  for (const k of ['warnOn', 'countdownOn']) assert.ok(more.includes(`data-stage-setting="${k}"`), k);
  assert.ok(more.includes('data-stage-warn-err role="alert" hidden'));
  assert.ok(!/data-stage-setting="(countdown|warnings)Enabled"|data-stage-cd-switch/.test(html), 'no made-up master switch');
  // Countdown off: no Set up to see.
  t.set({});
  assert.match(panels(t.html()).screen.html, /data-stage-cd-toggle aria-controls="stageCdMore" aria-expanded="false" hidden>Set up</);
});

test(`"On the Stage picture" draws three rows of pills (Show, Appear, Stay on after), the format choice beside Time, the preview and the note`, () => {
  const t = load();
  const html = panels(t.html()).screen.html;
  // The three rows, each with its short label to the left.
  assert.deepStrictEqual([...html.matchAll(/<span class="stage-pic-label" id="\w+">([^<]+)<\/span><span class="stage-pic-chips" role="group" aria-label="([^"]+)">/g)].map(m => [m[1], m[2]]),
    [['Show', 'What Stage draws on the picture'], ['Appear', 'When the name, time and line appear'], ['Stay on after', 'What stays on after the moment ends']]);
  const pills = [...html.matchAll(/data-stage-pic="(\w+)" aria-pressed="(true|false)">([^<]+)</g)].map(m => [m[1], m[2], m[3]]);
  assert.deepStrictEqual(pills, [['name', 'true', 'Name'], ['time', 'true', 'Time'], ['line', 'true', 'Line'], ['countdown', 'false', 'Countdown'], ['nothing', 'false', 'Nothing']]);
  assert.match(html, /<span class="stage-pic-fmt" role="group" aria-label="How the time shows" data-stage-pic-fmts><button type="button" data-stage-pic-fmt="both" title="Time played and length" aria-pressed="false">6:22 \/ 15:12<\/button><button type="button" data-stage-pic-fmt="left" title="Time left in the file" aria-pressed="true">8:50 left<\/button><\/span>/);
  const when = [...html.matchAll(/data-stage-pic-when="(\w+)" aria-pressed="(true|false)"[^>]*>([^<]+)</g)].map(m => [m[1], m[2], m[3]]);
  assert.deepStrictEqual(when, [['pictureStart', 'true', 'As a file starts'], ['pictureMouse', 'true', 'When the mouse moves'], ['pictureStayTime', 'false', 'Time'], ['pictureStayLine', 'false', 'Line']]);
  assert.ok(!/Always|pictureAlways/.test(t.pic.rows({})), 'no Always pill, no Always hint');
  assert.match(html, /data-stage-pic-wrap="pictureStart">[\s\S]*?data-stage-num="pictureSeconds" value="3" aria-label="Seconds they show"/, 'the seconds box sits in the pill');
  assert.match(html, /data-stage-pic-hint hidden><\/span>/, 'nothing to say: no hint');
  // The preview: three moments to pick, the picture drawn under the pills.
  assert.match(html, /<div class="stage-pv"><span class="stage-pv-moments" role="group" aria-label="Moment to preview"><button type="button" data-stage-pv-moment="start" aria-pressed="true">File starts<\/button><button type="button" data-stage-pv-moment="rest" aria-pressed="false">Playing, at rest<\/button><button type="button" data-stage-pv-moment="mouse" aria-pressed="false">Mouse moves<\/button><\/span><div class="stage-pv-box" data-stage-pv><div class="stage-pv-pic" role="img"/);
  assert.ok(html.indexOf('data-stage-pv>') > html.indexOf('data-stage-pic-when="pictureStayLine"'), 'below the rows');
  assert.ok(html.includes('These apply to Stage only. The main player and the Wall keep their own behavior. Full Stage only: Basic Stage is the browser’s picture-in-picture window and shows the video alone.'));
  assert.ok(html.includes('In the player and on the Wall'));
  assert.ok(!/<select[^>]*data-stage-(pic|sel="picture)/.test(html), 'no dropdowns');
  // Time off: the format choice hides. Nothing on: every pill shows off, Nothing on.
  t.set({ pictureTime: false });
  assert.match(panels(t.html()).screen.html, /data-stage-pic-fmts hidden>/);
  t.set({ pictureNothing: true, countdownOn: true });
  const nothing = panels(t.html()).screen.html;
  assert.deepStrictEqual([...nothing.matchAll(/data-stage-pic="(\w+)" aria-pressed="true"/g)].map(m => m[1]), ['nothing']);
  assert.match(nothing, /stage-pic-chip stage-pic-with on dim" data-stage-pic-wrap/, 'When does not matter: dimmed');
});

test('pills: the state, from the settings (Nothing hides what is stored; the countdown pill is the warnings or the clock)', () => {
  const t = load();
  let st = t.pic.state({});
  assert.deepStrictEqual(JSON.parse(JSON.stringify(st.items)), { name: true, time: true, line: true, countdown: false });
  assert.strictEqual(st.nothing, false);
  assert.strictEqual(t.pic.state({ warnOn: true }).items.countdown, true);
  assert.strictEqual(t.pic.state({ countdownOn: true }).items.countdown, true);
  st = t.pic.state({ pictureNothing: true, warnOn: true });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(st.items)), { name: false, time: false, line: false, countdown: false });
  assert.strictEqual(st.nothing, true);
  // Every pill turned off by hand reads as Nothing too.
  assert.strictEqual(t.pic.state({ pictureName: false, pictureTime: false, pictureLine: false }).nothing, true);
  assert.strictEqual(t.pic.state({ pictureTimeFormat: 'both' }).format, 'both');
  assert.strictEqual(t.pic.state({ pictureTimeFormat: 'x' }).format, 'left');
});

test('pills: Nothing clears all four with one click; again brings back the set that was on', () => {
  const t = load();
  let s = { pictureName: true, pictureTime: false, pictureLine: true, warnOn: true, countdownOn: false };
  const on = t.pic.nothing(s);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(on)), { pictureNothing: true });
  s = { ...s, ...on };
  assert.strictEqual(t.pic.state(s).nothing, true);
  const back = t.pic.nothing(s);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(back)), { pictureNothing: false });
  s = { ...s, ...back };
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.pic.state(s).items)), { name: true, time: false, line: true, countdown: true }, 'as it was, warnings only kept');
  assert.strictEqual(s.countdownOn, false);
  // All four turned off by hand, then Nothing: the name, time and line come back.
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.pic.nothing({ pictureName: false, pictureTime: false, pictureLine: false }))),
    { pictureNothing: false, pictureName: true, pictureTime: true, pictureLine: true });
  // Nothing over a set with nothing stored on: the same.
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.pic.nothing({ pictureNothing: true, pictureName: false, pictureTime: false, pictureLine: false }))),
    { pictureNothing: false, pictureName: true, pictureTime: true, pictureLine: true });
});

test('pills: a pill turns its thing on or off; turning one on leaves Nothing with only that one on', () => {
  const t = load();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.pic.item({}, 'name'))), { pictureName: false });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.pic.item({ pictureTime: false }, 'time'))), { pictureTime: true });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.pic.item({}, 'line'))), { pictureLine: false });
  // Countdown: on and off for both the clock and the warnings.
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.pic.item({}, 'countdown'))), { warnOn: true, countdownOn: true });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.pic.item({ warnOn: true }, 'countdown'))), { warnOn: false, countdownOn: false, pictureCountdownWas: 'warn' });
  // From Nothing: only the pill clicked is on.
  const hidden = { pictureNothing: true, pictureName: true, pictureTime: true, pictureLine: true, warnOn: true, countdownOn: false };
  let s = { ...hidden, ...t.pic.item(hidden, 'time') };
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.pic.state(s).items)), { name: false, time: true, line: false, countdown: false });
  assert.strictEqual(s.pictureNothing, false);
  // From Nothing to the countdown: the warnings or clock kept as they were.
  s = { ...hidden, ...t.pic.item(hidden, 'countdown') };
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.pic.state(s).items)), { name: false, time: false, line: false, countdown: true });
  assert.deepStrictEqual([s.warnOn, s.countdownOn], [true, false]);
  const bare = { ...hidden, warnOn: false };
  s = { ...bare, ...t.pic.item(bare, 'countdown') };
  assert.deepStrictEqual([s.warnOn, s.countdownOn], [true, true]);
});

test('pills: Countdown off then on brings back exactly the ones that were on; neither before: both', () => {
  const t = load();
  for (const [warnOn, countdownOn, was] of [[true, false, 'warn'], [false, true, 'clock'], [true, true, 'both']]) {
    let s = { warnOn, countdownOn };
    const off = t.pic.item(s, 'countdown');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(off)), { warnOn: false, countdownOn: false, pictureCountdownWas: was });
    s = { ...s, ...off };
    const on = t.pic.item(s, 'countdown');
    assert.deepStrictEqual([on.warnOn, on.countdownOn], [warnOn, countdownOn], was);
  }
  // Never on: both, as the mockup says.
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.pic.item({}, 'countdown'))), { warnOn: true, countdownOn: true });
  // Leaving Nothing by another pill keeps which were on for the Countdown pill later.
  const hidden = { pictureNothing: true, warnOn: false, countdownOn: true };
  let s = { ...hidden, ...t.pic.item(hidden, 'name') };
  assert.deepStrictEqual([s.warnOn, s.countdownOn, s.pictureCountdownWas], [false, false, 'clock']);
  s = { ...s, ...t.pic.item(s, 'countdown') };
  assert.deepStrictEqual([s.warnOn, s.countdownOn], [false, true]);
});

test('pills: two quick clicks both count (the page changes at once); the server answer settles it; a failed save is taken back', async () => {
  const answers = [];
  let server = null;
  // TrackProgress reads the settings once as the page loads (a GET): not a save.
  const fetch = (url, opts) => (!opts ? Promise.resolve({ ok: false, json: async () => null }) : new Promise((resolve) => {
    answers.push(() => {
      server = { ...server, ...JSON.parse(opts.body) };
      resolve({ ok: true, json: async () => ({ ...server }) });
    });
  }));
  const t = load({ fetch });
  t.set({});
  server = { ...t.now() };
  const p1 = t.save(t.pic.item(t.now(), 'name'));
  assert.strictEqual(t.now().pictureName, false, 'off at once');
  const p2 = t.save(t.pic.item(t.now(), 'name'));
  assert.strictEqual(t.now().pictureName, true, 'the second click works from the first');
  answers[0]();
  await p1;
  assert.strictEqual(t.now().pictureName, true, 'the first answer does not undo the second click still on its way');
  answers[1]();
  await p2;
  assert.strictEqual(t.now().pictureName, true);
  assert.strictEqual(server.pictureName, true);
  // Nothing twice, quickly: on, then back.
  const n1 = t.save(t.pic.nothing(t.now()));
  const n2 = t.save(t.pic.nothing(t.now()));
  answers[2](); answers[3]();
  await n1; await n2;
  assert.strictEqual(t.now().pictureNothing, false);
  assert.strictEqual(server.pictureNothing, false);

  // A save the server refuses is taken back.
  const bad = load({ fetch: async () => ({ ok: false, status: 400, json: async () => ({ error: 'no' }) }) });
  bad.set({});
  const p = bad.save(bad.pic.item(bad.now(), 'line'));
  assert.strictEqual(bad.now().pictureLine, false);
  await p;
  assert.strictEqual(bad.now().pictureLine, true, 'back as it was');
  const gone = load({ fetch: async () => { throw new Error('offline'); } });
  gone.set({});
  await gone.save(gone.pic.nothing(gone.now()));
  assert.strictEqual(gone.now().pictureNothing, false);
});

test('pills: countdown rows opened with the pill off (Settings search) show Done; with Nothing on they say Nothing hides them', () => {
  const t = load();
  t.set({});
  t.cdOpen(true);
  let html = panels(t.html()).screen.html;
  assert.match(html, /data-stage-cd-toggle aria-controls="stageCdMore" aria-expanded="true">Done</, 'Done is there, not hidden');
  assert.match(html, /id="stageCdMore" data-stage-cd-more>/, 'the rows are open');
  assert.match(html, /data-stage-cd-nothing hidden>/);
  t.set({ pictureNothing: true, warnOn: true });
  html = panels(t.html()).screen.html;
  assert.match(html, /data-stage-cd-nothing>Nothing is on, so the countdown and warnings do not show on Stage\. Click Nothing again to bring back what was on\.</);
  t.cdOpen(false);
  assert.match(panels(t.html()).screen.html, /aria-expanded="false">Set up</, 'closed under Nothing with the warnings stored: Set up stays where it was');
  t.set({});
  assert.match(panels(t.html()).screen.html, /aria-expanded="false" hidden>Set up</, 'closed, with the pill off: no Set up');
  // A switch turned on in those rows lights the pill (it is on when either is).
  assert.strictEqual(t.pic.state({ countdownOn: true }).items.countdown, true);
});

test('pills: turning Nothing on or off moves no pill, so a second click lands on Nothing again', () => {
  const t = load();
  // What sits before Nothing in the Show row, and whether each is hidden.
  const before = (s) => {
    const h = t.pic.rows(s);
    const row = h.slice(h.indexOf('id="stagePicShow"'), h.indexOf('data-stage-pic="nothing"'));
    return [...row.matchAll(/<(button|span) [^>]*?(data-stage-pic(?:-fmts)?(?:="\w+")?|data-stage-cd-toggle)[^>]*>/g)].map(m => `${m[2]}${/ hidden>$/.test(m[0]) ? ' hidden' : ''}`);
  };
  for (const s of [{}, { countdownOn: true }, { warnOn: true, pictureTime: false }, { pictureName: false }]) {
    assert.deepStrictEqual(before({ ...s, pictureNothing: true }), before(s), JSON.stringify(s));
  }
  // Under Nothing the format pills show dimmed.
  assert.match(t.pic.rows({ pictureNothing: true }), /class="stage-pic-fmt dim"[^>]*data-stage-pic-fmts>/);
});

test('pills: no check marks, so a pill is as wide pressed as not; Appear and Stay on after share one line', () => {
  const css = read('css/stage-remote.css');
  // Nothing drawn before or after a pill's words by its pressed state.
  for (const sel of ['.stage-pic-chip', '.stage-pic-with', '.stage-pic-in', '.stage-pic-fmt', '.stage-pv-moments', '.stage-pic-nothing']) {
    const re = new RegExp(`${sel.replace(/[.-]/g, (c) => `\\${c}`)}[^{,]*::(before|after)`);
    assert.ok(!re.test(css), `${sel}: no ::before or ::after`);
  }
  // Pressed changes only colors: no padding, border width, font size or weight per pressed state.
  for (const m of css.matchAll(/([^{}]*(?:aria-pressed="true"|\.on)[^{}]*)\{([^}]*)\}/g)) {
    if (!/stage-pic|stage-pv/.test(m[1])) continue;
    assert.ok(!/(^|[;\s])(padding|border-width|font-size|font-weight|letter-spacing|content)\s*:/.test(m[2]), `${m[1].trim()}: ${m[2].trim()}`);
  }
  const t = load();
  assert.ok(!t.pic.rows({}).includes('✓'));
  assert.match(t.pic.rows({}), /<div class="stage-pic-when"><div class="stage-pic-line"><span class="stage-pic-label" id="stagePicAppear">Appear<\/span>[\s\S]*?<\/div><div class="stage-pic-line"><span class="stage-pic-label" id="stagePicStay">Stay on after<\/span>/);
});

test('the seconds box: cleared or not a number keeps the value it had; a number is kept in range', () => {
  const t = load();
  for (const bad of ['', '   ', 'abc', null, undefined, 'NaN']) assert.strictEqual(t.pic.num(bad, 1, 30), null, String(bad));
  assert.strictEqual(t.pic.num('7', 1, 30), 7);
  assert.strictEqual(t.pic.num('0', 1, 30), 1);
  assert.strictEqual(t.pic.num('99', 1, 30), 30);
  assert.strictEqual(t.pic.num('4.6', 1, 30), 5);
  const src = read('player-lib/stage-settings-ui.js');
  assert.match(src, /if \(v === null\) \{ el\.value = String\(_stageSettings\[el\.dataset\.stageNum\]\); return; \}/, 'the old value comes back, nothing saved');
});

test('pills: the hint shows only when both Appear pills are off and nothing stays on', () => {
  const t = load();
  const never = 'Neither moment is picked and nothing stays on, so the name, time and line never show.';
  assert.strictEqual(t.pic.hint({ pictureStart: false, pictureMouse: false }), never);
  assert.strictEqual(t.pic.hint({}), '');
  assert.strictEqual(t.pic.hint({ pictureStart: false }), '');
  assert.strictEqual(t.pic.hint({ pictureMouse: false }), '');
  // A Stay pill that applies: that item shows at rest, so no hint.
  assert.strictEqual(t.pic.hint({ pictureStart: false, pictureMouse: false, pictureStayLine: true }), '');
  assert.strictEqual(t.pic.hint({ pictureStart: false, pictureMouse: false, pictureStayTime: true }), '');
  // A Stay pill whose item is off in Show does not apply: the hint is back.
  assert.strictEqual(t.pic.hint({ pictureStart: false, pictureMouse: false, pictureStayLine: true, pictureLine: false }), never);
  // Nothing on, or Show empty: nothing to say here (the Nothing pill says it).
  assert.strictEqual(t.pic.hint({ pictureStart: false, pictureMouse: false, pictureNothing: true }), '');
  assert.strictEqual(t.pic.hint({ pictureStart: false, pictureMouse: false, pictureName: false, pictureTime: false, pictureLine: false }), '');
  const html = t.pic.rows({ pictureStart: false, pictureMouse: false });
  assert.ok(html.includes(`data-stage-pic-hint>${never}</span>`));
});

test('pills: Appear pills each switch on their own; a Stay pill is dimmed and does nothing while its item is off in Show, and keeps its value', () => {
  const t = load();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.pic.when({}, 'pictureStart'))), { pictureStart: false });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.pic.when({ pictureStart: false }, 'pictureStart'))), { pictureStart: true });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.pic.when({}, 'pictureMouse'))), { pictureMouse: false });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.pic.when({ pictureStart: false }, 'pictureMouse'))), { pictureMouse: false }, 'both may be off');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.pic.when({}, 'pictureStayTime'))), { pictureStayTime: true });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.pic.when({ pictureStayLine: true }, 'pictureStayLine'))), { pictureStayLine: false });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.pic.when({ pictureStayLine: true }, 'pictureStayTime'))), { pictureStayTime: true }, 'the two are independent');
  // Item off: inert, nothing saved.
  assert.strictEqual(t.pic.when({ pictureTime: false }, 'pictureStayTime'), null);
  assert.strictEqual(t.pic.when({ pictureLine: false, pictureStayLine: true }, 'pictureStayLine'), null);
  assert.strictEqual(t.pic.when({ pictureNothing: true }, 'pictureStayTime'), null);
  assert.strictEqual(t.pic.when({}, 'pictureAlways'), null, 'no such pill');
  // Drawn dimmed, marked disabled, saying why; its stored value still shows.
  const html = t.pic.rows({ pictureLine: false, pictureStayLine: true, pictureStayTime: true });
  assert.match(html, /class="stage-pic-chip dim" data-stage-pic-when="pictureStayLine" aria-pressed="true" aria-disabled="true" aria-describedby="pictureStayLineWhy" title="Turn on Line in Show first">Line<\/button><span class="stage-pic-why" id="pictureStayLineWhy" hidden>Turn on Line in Show first<\/span>/,
    'the reason reaches a screen reader as its description, not only as a tooltip');
  assert.match(html, /class="stage-pic-chip" data-stage-pic-when="pictureStayTime" aria-pressed="true" title="Keep the time on while the file plays">Time</);
  // Name never stays: no Name pill in Stay on after.
  assert.ok(!/data-stage-pic-when="pictureStayName"/.test(html));
  const st = t.pic.state({ pictureLine: false, pictureStayLine: true });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(st.stayLive)), { pictureStayTime: true, pictureStayLine: false });
  assert.strictEqual(st.stay.pictureStayLine, true);
});

test('preview: the picture for each moment, the time in the chosen words, and the quiet note when nothing is drawn', () => {
  const t = load();
  const pv = (s, m) => { t.pic.moment(m); const h = t.pic.rows(s); return h.slice(h.indexOf('data-stage-pv>'), h.indexOf('stage-pic-note')); };
  // Defaults: the name, time and line as a file starts and on a mouse move; nothing at rest.
  for (const m of ['start', 'mouse']) {
    const h = pv({}, m);
    assert.match(h, /<div class="stage-pv-line"><i style="width:41\.9%"><\/i><\/div><div class="stage-pv-name"><span class="stage-pv-n">File name<\/span><span class="stage-pv-t">8:50<\/span><\/div>/, m);
    assert.match(h, /<span class="stage-pv-note" hidden>Nothing on the picture<\/span>/);
    assert.match(t.pic.rows({}), new RegExp(`data-stage-pv-moment="${m}" aria-pressed="true"`), 'the picked moment pressed');
  }
  assert.match(pv({}, 'rest'), /<div class="stage-pv-pic" role="img" aria-label="Nothing on the picture"><\/div><span class="stage-pv-note">Nothing on the picture<\/span>/);
  // Played and length; Stay Line at rest: the line alone.
  assert.match(pv({ pictureTimeFormat: 'both' }, 'start'), /<span class="stage-pv-t">6:22 \/ 15:12<\/span>/);
  const rest = pv({ pictureStayLine: true }, 'rest');
  assert.ok(rest.includes('stage-pv-line') && !rest.includes('stage-pv-name'));
  // Stay Time at rest: the time without the name.
  assert.match(pv({ pictureStayTime: true }, 'rest'), /<div class="stage-pv-name"><span class="stage-pv-t">8:50<\/span><\/div>/);
  // The countdown at any moment while on.
  assert.match(pv({ countdownOn: true, warnOn: true, countdownCorner: 'top-left' }, 'rest'), /<div class="stage-pv-cd stage-pv-top-left stage-pv-cd-medium"><span class="stage-pv-c">4:59<\/span><\/div>/);
  assert.match(pv({ warnOn: true, countdownSize: 'large' }, 'rest'), /<div class="stage-pv-cd stage-pv-top-right stage-pv-cd-large"><span class="stage-pv-c">10 minutes left<\/span><\/div>/);
  // Stay Time: the time first, then the name, as Stage draws it.
  assert.match(pv({ pictureStayTime: true }, 'start'), /<div class="stage-pv-name"><span class="stage-pv-t">8:50<\/span><span class="stage-pv-n">File name<\/span><\/div>/);
  // Nothing: empty, with the note, whatever is stored.
  assert.match(pv({ pictureNothing: true, countdownOn: true, pictureStayLine: true }, 'start'), /aria-label="Nothing on the picture"><\/div><span class="stage-pv-note">/);
  t.pic.moment('start');
});

test('the remembered tab opens; a stored value that is no tab, or storage that throws, opens Window', () => {
  const store = { vault_stage_settings_tab: 'sound' };
  let p = panels(load({ store }).html());
  assert.strictEqual(p.sound.hidden, false);
  assert.strictEqual(p.window.hidden, true);
  assert.match(load({ store }).html(), /id="stageTab-sound"[^>]*aria-selected="true"/);
  p = panels(load({ store: { vault_stage_settings_tab: 'nope' } }).html());
  assert.strictEqual(p.window.hidden, false);
  p = panels(load({ throwing: true }).html());
  assert.strictEqual(p.window.hidden, false);
  assert.strictEqual(load().key, 'vault_stage_settings_tab');
});

test('every tab is remembered; the Toy tab an earlier build stored opens Window (the toy is on Settings › Toys now)', () => {
  for (const id of ['window', 'screen', 'sound', 'flow']) {
    const html = load({ store: { vault_stage_settings_tab: id } }).html();
    const p = panels(html);
    for (const k of Object.keys(p)) assert.strictEqual(p[k].hidden, k !== id, `${id} stored: ${k}`);
    assert.match(html, new RegExp(`id="stageTab-${id}"[^>]*aria-selected="true"`));
  }
  const p = panels(load({ store: { vault_stage_settings_tab: 'toy' } }).html());
  assert.strictEqual(p.window.hidden, false, 'toy stored: Window');
  assert.ok(!('toy' in p));
  // Picking a tab is stored under the same key; the old Toy tab cannot be picked.
  const store = {};
  const t = load({ store });
  const btn = (id) => ({ dataset: { stageTab: id }, setAttribute() {}, focus() {} });
  const root = { querySelectorAll: (sel) => (sel === '[data-stage-tab]' ? ['window', 'flow'].map(btn) : []) };
  t.select(root, 'flow');
  assert.strictEqual(store.vault_stage_settings_tab, 'flow');
  t.select(root, 'toy');
  assert.strictEqual(store.vault_stage_settings_tab, 'flow', 'not a tab any more');
});

test('Player: one short line when mpv is fine; the full words when it is missing, chosen wrong, Basic, or the desktop places Stage', () => {
  const t = load();
  t.mpv({ found: true, path: 'C:\\Program Files\\mpv\\mpv.exe', version: 'v0.41.0', source: 'found', choice: 'mpv', platform: 'win32' });
  const ok = t.mpvHtml();
  assert.match(ok, /mpv v0\.41\.0 found\. Stage uses mpv, its own window \(the full Stage\)\./);
  assert.match(ok, /class="stage-mpv-line stage-mpv-where" title="C:\\Program Files\\mpv\\mpv\.exe">/);
  assert.ok(!ok.includes('mpv found: '));
  t.mpv({ found: false, platform: 'win32', choice: 'basic' });
  assert.match(t.mpvHtml(), /mpv was not found\.[\s\S]*Stage uses: Basic \(picture-in-picture\)[\s\S]*from mpv\.io/);
  t.mpv({ found: true, path: '/usr/bin/mpv', version: '0.37', chosenProblem: 'it is not mpv', choice: 'mpv', platform: 'linux' });
  assert.match(t.mpvHtml(), /mpv found: [\s\S]*The mpv you chose can’t be used: it is not mpv/);
  t.mpv({ found: true, path: '/usr/bin/mpv', choice: 'basic', platform: 'linux' });
  assert.match(t.mpvHtml(), /mpv found: [\s\S]*Stage uses: Basic/);
  t.mpv({ found: true, path: '/usr/bin/mpv', choice: 'mpv', platform: 'linux', display: { wayland: true, placement: false } });
  assert.match(t.mpvHtml(), /mpv found: [\s\S]*may not open where you last left it/);
});

test('short help keeps what you need to act, the full sentence is the tooltip; no em dashes', () => {
  const html = load().html();
  assert.match(html, /title="The graphics card decodes videos[^"]*Takes effect the next time Stage opens\."[\s\S]*Turn it off if the picture looks wrong\. mpv Stage only\. Takes effect the next time Stage opens\./);
  assert.match(html, /Quiet files up, loud files down\. mpv Stage only\./);
  assert.match(html, /Only times show, never a name\. mpv Stage only: Basic shows the time left on its bar\./);
  assert.ok(!read('player-lib/stage-settings-ui.js').includes('—'));
});

test('Settings search: a row on a tab that is not picked picks that tab, then unfolds the countdown rows', () => {
  const src = read('player-lib/settings-search.js');
  const at = src.indexOf("el.closest('[role=\"tabpanel\"][hidden][id]')");
  assert.ok(at > 0, 'reveal looks for a hidden tab panel');
  assert.ok(src.indexOf('[role="tab"][aria-controls="${panel.id}"]') > at, 'and clicks its tab');
  assert.ok(at < src.indexOf("el.closest('[hidden][id]')"), 'before the fold, so the countdown rows open next');
  const ui = read('player-lib/stage-settings-ui.js');
  // The fold's opener is the Set up button: [aria-controls=id][aria-expanded=false].
  assert.match(ui, /data-stage-cd-toggle aria-controls="stageCdMore" aria-expanded=/);
  assert.match(ui, /if \(tab\) \{ _stageTabSelect\(root, tab\.dataset\.stageTab, false\); return; \}/);
});

test('Show the Stage tips again: the row and its search entry say they show once, the next time Stage opens', () => {
  const t = load();
  t.set({ tips: true });
  const html = panels(t.html()).window.html;
  assert.match(html, /Show the Stage tips again/);
  assert.match(html, /How to share it in Discord\. They show once, the next time Stage opens\./);
  assert.ok(!/Tips when Stage opens/.test(html), 'the old title is gone');
  const entry = /\{ page: 'stage', id: 'stageTips', label: '([^']+)',\s*desc: '([^']+)',\s*keywords: \[([^\]]+)\] \}/.exec(read('player-lib/settings-search.js'));
  assert.ok(entry, 'the search entry is there');
  assert.strictEqual(entry[1], 'Show the Stage tips again');
  assert.strictEqual(entry[2], 'How to share Stage in Discord. They show once, the next time Stage opens.');
  for (const k of ['tips', 'discord', 'again', 'once']) assert.ok(entry[3].includes(`'${k}'`), k);
  assert.ok(!/—/.test(entry[0]));
});

test('Show the Stage tips again: the switch goes off when the tips turn themselves off, on screen and when Settings opens again', async () => {
  // Stage's tips saved tips off on this page: an open Stage page shows the switch off at once.
  const sw = { dataset: { stageSetting: 'tips' }, checked: true };
  const body = { querySelector: (sel) => (sel === '[data-stage-setting]' ? sw : null), querySelectorAll: (sel) => (sel === '[data-stage-setting]' ? [sw] : []) };
  const t = load({ doc: { getElementById: (id) => (id === 'settingsBody' ? body : null) } });
  t.set({ tips: true });
  t.heard({ tips: false });
  assert.strictEqual(t.now().tips, false);
  assert.strictEqual(sw.checked, false, 'the switch on screen is off');
  // Another page (or tab) turned them off: Settings › Stage reads them again each time it is drawn.
  let server = { tips: true };
  const fetch = async (url) => ({ ok: true, status: 200, json: async () => (url === '/api/stage/settings' ? { ...server } : {}) });
  const u = load({ fetch, doc: { getElementById: () => null } });
  const root = { addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] };
  u.wire(root);
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(u.now().tips, true, 'first read');
  server = { tips: false };
  u.wire(root);
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(u.now().tips, false, 'read again when the page shows again');
});

test('Show the Stage tips again: a read still on its way when the tips turn themselves off does not turn the switch back on', async () => {
  // Settings › Stage starts reading (the server still says tips on), Stage opens and
  // the tips save off, then the older read answers: the switch stays off.
  let answer;
  const fetch = (url) => (url === '/api/stage/settings'
    ? new Promise((resolve) => { answer = () => resolve({ ok: true, status: 200, json: async () => ({ tips: true }) }); })
    : Promise.resolve({ ok: true, status: 200, json: async () => ({}) }));
  const t = load({ fetch, doc: { getElementById: () => null } });
  t.set({ tips: true });
  const root = { addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] };
  t.wire(root);
  t.heard({ tips: false });
  answer();
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(t.now().tips, false, 'the older read does not win');
});