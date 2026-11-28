/**
 * Settings › Stage as tabs (player-lib/stage-settings-ui.js), run in a VM:
 * Window, On screen, Sound and Flow order in both looks, every row drawn on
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

function load({ modern = true, store = {}, throwing = false, fetch = undefined } = {}) {
  const ctx = {
    console, Math, JSON, Array, Object, String, Number, Boolean, Map, Set, RegExp, Promise, Error,
    fetch, document: { activeElement: null },
    localStorage: throwing
      ? { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } }
      : { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
  };
  ctx.window = ctx;
  ctx.isModernLayout = () => modern;
  vm.createContext(ctx);
  vm.runInContext(`${read('player-lib/settings-kit.js')}\n${read('player-lib/stage-countdown.js')}\n${read('player-lib/stage-settings-ui.js')}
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
      pic: {
        state: (s) => _stPicState({ ...STAGE_SETTINGS_DEFAULTS, ...s }),
        item: (s, id) => _stPicItemPatch({ ...STAGE_SETTINGS_DEFAULTS, ...s }, id),
        nothing: (s) => _stPicNothingPatch({ ...STAGE_SETTINGS_DEFAULTS, ...s }),
        hint: (s) => _stPicHint(_stPicState({ ...STAGE_SETTINGS_DEFAULTS, ...s })),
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
  screen: ['stagePicture', 'stageWarnings', 'stageCountdown', 'stageCountdownLook', 'stagePictureWhen', 'stageImageSeconds', 'stageCursor', 'stageShowName', 'stageProgressAlways'],
  sound: ['stageMuteVault', 'stageEvenLoudness'],
  flow: ['stageFlowMeasure', 'stageFlowEdges', 'stageFlowShuffle'],
};

for (const modern of [true, false]) {
  const look = modern ? 'Modern' : 'Classic';

  test(`${look}: four tabs, each row on its own tab, the others hidden, Lanes below them all`, () => {
    const t = load({ modern });
    const html = t.html();
    assert.match(html, /<div class="settings-seg stage-tabs" role="tablist" aria-label="Stage settings">/);
    const tabs = [...html.matchAll(/role="tab" id="stageTab-(\w+)"[^>]*aria-controls="stageTabPanel-\1" aria-selected="(true|false)" tabindex="(0|-1)">([^<]+)</g)];
    assert.deepStrictEqual(tabs.map(m => m[4]), ['Window', 'On screen', 'Sound', 'Flow order']);
    assert.deepStrictEqual(tabs.map(m => m[2]), ['true', 'false', 'false', 'false'], 'Window first');
    assert.deepStrictEqual(tabs.map(m => m[3]), ['0', '-1', '-1', '-1'], 'one tab in the Tab order');
    const p = panels(html);
    assert.deepStrictEqual(Object.keys(p), ['window', 'screen', 'sound', 'flow']);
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
    if (modern) assert.match(html, /<section class="settings-card stage-set-card" data-sfind="stage">/);
    else assert.match(html, /<h3 class="settings-h" data-sfind="stage">/);
  });

  test(`${look}: the Countdown pill has Set up beside it, which opens the countdown's three rows, closed at first`, () => {
    const t = load({ modern });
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

  test(`${look}: "On the Stage picture" draws the mockup's two rows of pills, the format choice beside Time, and the note`, () => {
    const t = load({ modern });
    const html = panels(t.html()).screen.html;
    const pills = [...html.matchAll(/data-stage-pic="(\w+)" aria-pressed="(true|false)">([^<]+)</g)].map(m => [m[1], m[2], m[3]]);
    assert.deepStrictEqual(pills, [['name', 'true', 'Name'], ['time', 'true', 'Time'], ['line', 'true', 'Line'], ['countdown', 'false', 'Countdown'], ['nothing', 'false', 'Nothing']]);
    assert.match(html, /<span class="stage-pic-fmt" role="group" aria-label="How the time shows" data-stage-pic-fmts><button type="button" data-stage-pic-fmt="both" title="Time played and length" aria-pressed="false">6:22 \/ 15:12<\/button><button type="button" data-stage-pic-fmt="left" title="Time left in the file" aria-pressed="true">8:50 left<\/button><\/span>/);
    const when = [...html.matchAll(/data-stage-pic-when="(\w+)" aria-pressed="(true|false)">([^<]+)</g)].map(m => [m[1], m[2], m[3]]);
    assert.deepStrictEqual(when, [['pictureStart', 'true', 'As a file starts'], ['pictureAlways', 'false', 'Always'], ['pictureMouse', 'true', 'When the mouse moves']]);
    assert.match(html, /data-stage-pic-wrap="pictureStart">[\s\S]*?data-stage-num="pictureSeconds" value="3" aria-label="Seconds they show"/, 'the seconds box sits in the pill');
    assert.match(html, /data-stage-pic-hint>Always keeps the time and line on; the name still fades, so it follows the other two\. The countdown keeps its own timing\.</);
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
}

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
  const fetch = (url, opts) => new Promise((resolve) => {
    answers.push(() => {
      server = { ...server, ...JSON.parse(opts.body) };
      resolve({ ok: true, json: async () => ({ ...server }) });
    });
  });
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
  assert.match(panels(t.html()).screen.html, /aria-expanded="false" hidden>Set up</, 'closed, with the pill off: no Set up');
  // A switch turned on in those rows lights the pill (it is on when either is).
  assert.strictEqual(t.pic.state({ countdownOn: true }).items.countdown, true);
});

test('pills: the hint under When, as the mockup words it', () => {
  const t = load();
  assert.strictEqual(t.pic.hint({ pictureNothing: true }), 'Nothing is on, so When does not matter. Click a pill above to bring something back.');
  assert.strictEqual(t.pic.hint({ pictureStart: false, pictureMouse: false }), 'None picked: the name, time and line never show. The countdown keeps its own timing.');
  assert.strictEqual(t.pic.hint({ pictureAlways: true, pictureName: false }), 'Always: the time and line stay on, so the other two pills do not matter. The countdown keeps its own timing.');
  assert.strictEqual(t.pic.hint({}), 'Always keeps the time and line on; the name still fades, so it follows the other two. The countdown keeps its own timing.');
  assert.strictEqual(t.pic.state({ pictureAlways: true, pictureName: false }).moot, true);
  assert.strictEqual(t.pic.state({ pictureAlways: true }).moot, false);
});

test('the remembered tab opens; a stored value that is no tab, or storage that throws, opens Window', () => {
  const store = { vault_stage_settings_tab: 'sound' };
  let p = panels(load({ store }).html());
  assert.strictEqual(p.sound.hidden, false);
  assert.strictEqual(p.window.hidden, true);
  assert.match(load({ store, modern: false }).html(), /id="stageTab-sound"[^>]*aria-selected="true"/);
  p = panels(load({ store: { vault_stage_settings_tab: 'nope' } }).html());
  assert.strictEqual(p.window.hidden, false);
  p = panels(load({ throwing: true }).html());
  assert.strictEqual(p.window.hidden, false);
  assert.strictEqual(load().key, 'vault_stage_settings_tab');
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
