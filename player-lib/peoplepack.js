/* =========================================================================
   PEOPLE PACKS, the page side (.notes/PEOPLE_PACK_SPEC.md sections 3.2, 3.3, 5, 7).
   Names, other names, details, studios and who belongs to which, and (when
   ticked) face fingerprints: off by default, a notice and an "I understand"
   tick before saving, the library password again when the library has one.
   Opening shows what the fingerprints would do; matches arrive in Faces as
   questions, and with "Name sure matches" (on by default, per pack, owner
   2026-12-05) the sure ones are named by themselves after Check
   fingerprints, with Undo these names per pack. The card can remove all imported fingerprints, and
   Faces says "From a people pack" for someone known only from one
   (peoplepackFromPack).

   - Settings > Private sharing: the "People packs" card (Make a pack, Open a
     pack, Packs you added with Take out). settings.js draws it after the
     Share privately part (peoplepackSettingsHtml) and wires it
     (peoplepackSettingsWire).
   - Make a pack: 1 Choose (people, what goes in), 2 Lock and save (name,
     password, Save pack as), then where it was saved.
   - Open a pack: 1 Open (file, password), 2 Look (what would happen, row by
     row), 3 Add (what was added, Undo).
   - Entry points in the Faces tab (Share people) and Studios (Share studios)
     open the same windows (peoplepackShareMenu).

   Server: /api/peoplepacks* (server/peoplepack-routes.js). Errors come back
   as { error, code } with error already plain words.

   A PACK IS A STRANGER'S INPUT. Its label, names, other names, links and
   descriptions are drawn only through ppEsc or textContent, and links are
   text, never anchors.

   SECRETS. A pack password lives only in its window's field and goes when
   the window closes (shareModal empties every field). Nothing is stored.

   Needs share-ui.js (shareModal, shareFocus, shareCopyText, shareSecretField,
   shareWireShowButtons) and settings-kit.js. Load after share-settings-ui.js,
   before settings.js.
   ========================================================================= */

const PP_LIST_STEP = 100;                     // rows drawn at a time in a long list
const PP_LABEL_MAX = 80;                      // lib/peoplepack/schema.js LIMITS.label
const PP_PASSWORD_MAX = 256;                  // lib/peoplepack/format.js PASSWORD_MAX
const PP_FILE_MAX = 256 * 1024 * 1024;        // lib/peoplepack MAX_FILE
const PP_EXT = '.vaultpeople';

/* FACE MODELS AT EXPORT (owner, 2026-11-29): Standard, Best, or Both, works
   for everyone. The library's own model is ready at once; the other one
   needs its model file (the consent dialog and the face model download run
   first, never without a yes) and a one-time re-read of up to 12 files per
   person (POST /api/peoplepacks/prepare, progress from GET, Cancel). Both is
   picked when the other model is already downloaded, else the library's
   own. With a library password, it is asked once: the prepare checks it and
   answers a grant that the save sends instead. */
const PP_FP_POLL_MS = 1000;
/** Pack model codes (lib/faces/pack-refs.js PACK_MODELS) as the face model names Settings uses. */
const PP_MODEL_NAMES = { 'adaface-ir50-webface4m': 'Standard', 'adaface-ir101-webface12m': 'Best' };
const ppModelName = (code) => PP_MODEL_NAMES[code] || 'your';

const ppEsc = (s) => (typeof escapeHtml === 'function' ? escapeHtml(String(s == null ? '' : s)) : String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
const ppNum = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const ppPlural = (n, one, many) => `${ppNum(n).toLocaleString()} ${ppNum(n) === 1 ? one : many}`;
const ppToast = (msg, type) => { if (typeof showToast === 'function') showToast(msg, type ? { type } : undefined); };

/* ── Server calls ──────────────────────────────────────────────────────── */

function ppError(message, code = null, status = 0) {
  return Object.assign(new Error(message), { code, status });
}

/**
 * One request to /api/peoplepacks. body: an object (sent as JSON), or with
 * raw a File or Blob (sent as its bytes). Resolves with the answer; a failed
 * answer throws an Error with the server's own words and its code.
 */
async function ppApi(method, url, body, { raw = false, background = false } = {}) {
  const headers = {};
  let payload;
  if (raw) { headers['Content-Type'] = 'application/octet-stream'; payload = body; }
  else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  if (background) headers['X-Vault-Background'] = '1';
  let resp;
  try { resp = await fetch(url, { method, headers, body: payload, cache: 'no-store' }); }
  catch { throw ppError('Could not reach Vault. Is it still running?', 'NETWORK'); }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    let msg = typeof data.error === 'string' && data.error ? data.error : 'Something went wrong with the people pack. Try again.';
    if (resp.status === 423) msg = 'Vault is locked. Unlock it first.';
    throw ppError(msg, data.code || null, resp.status);
  }
  return data;
}

/* ── Small pieces ──────────────────────────────────────────────────────── */

/** Two letters for the round badge: first letters of the first two words. */
function ppInitials(name) {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  const first = (w) => (w ? Array.from(w)[0] : '');
  return (first(words[0]) + first(words[1])).toUpperCase() || '?';
}

/** "2009 to 2017", "2024 to now", "2012", or ''. */
function ppYears(a, b) {
  if (a && b) return a === b ? String(a) : `${a} to ${b}`;
  if (a) return `${a} to now`;
  return '';
}

/** "14 November" (this year) or "14 November 2025". */
function ppDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'some time ago';
  const o = { day: 'numeric', month: 'long' };
  if (d.getFullYear() !== new Date().getFullYear()) o.year = 'numeric';
  try { return d.toLocaleDateString(undefined, o); } catch { return d.toDateString(); }
}

/** "1.1 MB", "640 KB". */
function ppSize(bytes) {
  const b = ppNum(bytes);
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  if (b >= 1024) return `${Math.max(1, Math.round(b / 1024))} KB`;
  return `${b} bytes`;
}

function ppSteps(labels, current) {
  return `<ol class="pp-steps" aria-label="Steps">${labels.map((l, i) =>
    `<li${i === current ? ' aria-current="step"' : ''}>${ppEsc(`${i + 1} ${l}`)}</li>`).join('')}</ol>`;
}

/** The window's head: its title (aria-labelledby), the steps, and Close. */
function ppHeadHtml(titleId, title, steps, current) {
  const x = typeof vaultIcon === 'function' ? vaultIcon('close') : '';
  return `
    <div class="share-head pp-head">
      <div class="share-head-text">
        <h3 id="${titleId}" data-pp-title>${ppEsc(title)}</h3>
      </div>
      <div class="pp-head-right">
        <div data-pp-steps>${ppSteps(steps, current)}</div>
        <button type="button" class="share-x" data-pp-close aria-label="Close" title="Close">${x || '&times;'}</button>
      </div>
    </div>`;
}

/** An error line under a field (or at the foot): plain words, or hidden. */
function ppSetErr(el, msg) {
  if (!el) return;
  el.textContent = msg || '';
  el.hidden = !msg;
  const field = el.dataset && el.dataset.ppFor ? document.getElementById(el.dataset.ppFor) : null;
  if (field) { if (msg) field.setAttribute('aria-invalid', 'true'); else field.removeAttribute('aria-invalid'); }
}

/** "Show 100 more (240 left)", or '' when everything is drawn. */
function ppMoreButtonHtml(attr, shown, total) {
  const left = total - shown;
  if (left <= 0) return '';
  return `<button type="button" class="vault-btn pp-more-btn" ${attr}>Show ${Math.min(PP_LIST_STEP, left).toLocaleString()} more (${left.toLocaleString()} left)</button>`;
}

/** Faces and Studios lists may have changed under a pack: draw them again. */
function ppAfterLibraryChange() {
  try {
    if (typeof ftOnTab === 'function' && ftOnTab() && typeof FT !== 'undefined') {
      if (FT.mode === 'studios' && typeof ST !== 'undefined' && ST.studioId == null && typeof stLoadList === 'function') stLoadList();
      else if (FT.mode !== 'studios' && FT.personId == null && typeof ftLoadPeople === 'function') ftLoadPeople();
    }
  } catch { /* the tab draws itself again when it is opened */ }
}

/* ── Settings > Private sharing: the People packs card ─────────────────── */

let _ppPacks = null;          // GET /api/peoplepacks answer (packs), null until it came
let _ppListError = '';

/** One line under a pack's label: "Added 14 November. 171 people, 24 studios." */
function ppPackLine(p) {
  const c = (p && p.counts) || {};
  const people = ppNum(c.people && c.people.added) + ppNum(c.people && c.people.linked);
  const studios = ppNum(c.studios && c.studios.added) + ppNum(c.studios && c.studios.linked);
  const parts = [];
  if (people) parts.push(ppPlural(people, 'person', 'people'));
  if (studios) parts.push(ppPlural(studios, 'studio', 'studios'));
  if (!people && studios) parts.push('no people');
  const what = parts.length ? parts.join(', ') : 'Other names and links only';
  const fp = ppNum(p && p.fingerprints);
  const pics = ppNum(c.pictures);
  return `Added ${ppDate(p && p.addedAt)}. ${what}.${fp ? ` ${ppPlural(fp, 'face fingerprint', 'face fingerprints')}.` : ''}`
    + (pics ? ` ${ppPlural(pics, 'face picture', 'face pictures')}.` : '');
}

/* FACE PICTURES (owner, 2026-12-05). A pack may carry a small face picture
   per person (96 x 96 pixels, about 28 KB each in the file). Make a pack:
   one tick, off by default, with the warning that it is a crop from one of
   your files. Open a pack: the picture beside each person who has one and a
   tick to keep them (on by default), used only for people with no face of
   their own. Every image URL comes from the server (a picture token and a
   row number, or a person id) and is checked against PP_PIC_URL before it
   is drawn; nothing from a pack's text ever goes into one. */
const PP_PIC_BYTES = 27652;                  // lib/peoplepack/schema.js PICTURE_RECORD
const PP_PIC_URL = /^\/api\/(?:peoplepacks\/import\/picture\/[A-Za-z0-9_-]{16,64}\/\d{1,5}|faces\/names\/\d{1,10}\/picture\?v=\d{1,12})$/;

/** A fixed-size picture beside a name (empty alt: the name is next to it), or ''. */
function ppPicHtml(url) {
  if (typeof url !== 'string' || !PP_PIC_URL.test(url)) return '';
  return `<img class="pp-pic" src="${ppEsc(url)}" alt="" width="40" height="40" loading="lazy" decoding="async">`;
}

/** "about 2.8 MB" for n pictures, in the same units as the tick's "about 28 MB for every 1,000 people". */
function ppPicSizeText(n) {
  const b = ppNum(n) * PP_PIC_BYTES;
  if (b >= 1e6) return `about ${(b / 1e6).toFixed(1)} MB`;
  return `about ${Math.max(1, Math.round(b / 1e3))} KB`;
}

/* Imported fingerprints (GET /api/peoplepacks/fingerprints): the card's
   "Remove all imported fingerprints" row, and the people they belong to,
   so Faces can say "From a people pack" for someone with no faces yet. */
let _ppFp = null;              // { total, people, packs, personIds } or null until it came
let _ppFpIds = null;           // Set of person ids holding an imported fingerprint
let _ppFpLoading = null;       // the request on its way

/** Fetch the fingerprints summary again (after an import, a Take out, a remove). */
function peoplepackLoadPackPeople({ fresh = false } = {}) {
  if (_ppFpLoading) return _ppFpLoading;
  if (_ppFp && !fresh) return Promise.resolve(_ppFp);
  _ppFpLoading = ppApi('GET', '/api/peoplepacks/fingerprints', undefined, { background: true })
    .then((r) => {
      _ppFp = { total: ppNum(r.total), people: ppNum(r.people), packs: Array.isArray(r.packs) ? r.packs : [],
        waiting: ppNum(r.waiting), setAside: { people: ppNum(r.setAside && r.setAside.people), fingerprints: ppNum(r.setAside && r.setAside.fingerprints) } };
      _ppFpIds = new Set((Array.isArray(r.personIds) ? r.personIds : []).map(Number));
      return _ppFp;
    })
    .catch(() => _ppFp)
    .finally(() => { _ppFpLoading = null; });
  return _ppFpLoading;
}

/** A person whose face fingerprints came from a people pack (known once the summary came). */
function peoplepackFromPack(personId) {
  return !!(_ppFpIds && _ppFpIds.has(Number(personId)));
}

/** Whether the summary has come at least once (Faces asks before it draws the hint). */
function peoplepackPackPeopleKnown() {
  return _ppFpIds != null;
}

/** "Remove all imported fingerprints": only while there are some. */
function ppFpRowHtml(fp) {
  if (!fp || !ppNum(fp.total)) return '';
  return `
    <div class="pp-fprow">
      <div class="pp-pack-text">
        <div class="pp-pack-name">Imported face fingerprints</div>
        <div class="pp-pack-line">${ppEsc(`${ppPlural(fp.total, 'fingerprint', 'fingerprints')} for ${ppPlural(fp.people, 'person', 'people')}, kept apart from the faces Vault found in your own files.`)}</div>
      </div>
      <button type="button" class="settings-btn settings-btn-quiet" data-pp-act="fpremove">Remove all imported fingerprints</button>
    </div>`;
}

/** The "Packs you added" list. */
function ppPackListHtml(packs, error = '') {
  if (error) return `<p class="settings-note pp-empty">${ppEsc(error)}</p>`;
  if (packs == null) return '<p class="settings-note pp-empty">Looking for packs you added.</p>';
  if (!packs.length) return '<p class="settings-note pp-empty">No packs added yet. A pack you open and add shows here, so you can take it out again.</p>';
  return `<ul class="pp-packs">${packs.map(p => `
    <li class="pp-pack">
      <div class="pp-pack-text">
        <div class="pp-pack-name">${ppEsc(p.label)}</div>
        <div class="pp-pack-line">${ppEsc(ppPackLine(p))}</div>
        ${ppNameSureRowHtml(p)}
      </div>
      <button type="button" class="settings-btn settings-btn-quiet" data-pp-takeout="${ppNum(p.id)}" aria-label="Take out ${ppEsc(p.label)}">Take out</button>
    </li>`).join('')}</ul>`;
}

/** "Named by this pack: 12 faces in 3 people", or ''. */
function ppNamedLine(p) {
  const n = (p && p.named) || {};
  if (!ppNum(n.faces)) return '';
  return `Named by this pack: ${ppPlural(n.faces, 'face', 'faces')} in ${ppPlural(n.people, 'person', 'people')}`;
}

/**
 * A pack row's Name sure matches switch (only for a pack with fingerprints),
 * and what it named with "Undo these names" (lib/faces/pack-auto.js).
 */
function ppNameSureRowHtml(p) {
  if (!p || (!ppNum(p.fingerprints) && !ppNum(p.named && p.named.faces))) return '';
  const id = ppNum(p.id);
  const line = ppNamedLine(p);
  const sw = ppNum(p.fingerprints)
    ? `<label class="pp-ns-sw"><input type="checkbox" data-pp-nssw="${id}"${p.nameSure ? ' checked' : ''} aria-label="${ppEsc(`Name sure matches from ${p.label}`)}"><span class="settings-switch" aria-hidden="true"></span><span aria-hidden="true">Name sure matches</span></label>`
    : '';
  const undo = line
    ? `<span class="pp-pack-line pp-ns-named">${ppEsc(line)}</span><button type="button" class="share-link-btn" data-pp-undonames="${id}" aria-label="${ppEsc(`Undo the names from ${p.label}`)}">Undo these names</button>`
    : '';
  return `<div class="pp-ns-row">${sw}${undo}</div>`;
}

const PP_UNDO_NAMES_MSG = 'Vault takes the faces this pack named by itself back out of those people. Faces you moved or confirmed one by one since stay where they are, and so do the names you gave. Name sure matches is switched off for this pack, so its matches only show up as Same person? questions from now on.';

/** Ask, then undo what a pack named by itself. */
async function ppUndoNames(id, btn) {
  const pack = (_ppPacks || []).find(p => p.id === id);
  const n = pack && pack.named ? ppNum(pack.named.faces) : 0;
  if (btn) btn.disabled = true;
  const ok = typeof vaultConfirm === 'function'
    ? await vaultConfirm(PP_UNDO_NAMES_MSG, { title: `Undo ${n ? ppPlural(n, 'name', 'names') : 'the names'} from ${pack ? pack.label : 'this pack'}?`,
      okLabel: 'Undo these names', cancelLabel: 'Keep them', danger: true })
    : false;
  if (btn && btn.isConnected) btn.disabled = false;
  if (!ok) return;
  try {
    const r = await ppApi('POST', `/api/peoplepacks/${ppNum(id)}/undo-names`, {});
    const c = (r && r.counts) || {};
    ppToast(`Put back ${ppPlural(c.restored, 'face', 'faces')}.${ppNum(c.kept) ? ` Kept ${ppPlural(c.kept, 'face', 'faces')} you changed since.` : ''}`, 'success');
  } catch (err) {
    ppToast(err.message, 'error');
  }
  await ppRefreshList();
  ppAfterLibraryChange();
  const next = document.querySelector(`#ppCard [data-pp-nssw="${ppNum(id)}"]`) || document.querySelector('#ppCard [data-pp-act="open"]');
  if (next && (!document.activeElement || document.activeElement === document.body)) shareFocus(next);
}

/** The switch: save it; on failure put it back as it was. */
async function ppSetNameSure(id, input) {
  const on = !!input.checked;
  input.disabled = true;
  try {
    await ppApi('POST', `/api/peoplepacks/${ppNum(id)}/name-sure`, { on });
    const pack = (_ppPacks || []).find(p => p.id === id);
    if (pack) pack.nameSure = on;
    ppToast(on ? 'Sure matches from this pack are named by themselves now.' : 'Matches from this pack are only asked about now. Faces it already named stay.', 'success');
  } catch (err) {
    input.checked = !on;
    ppToast(err.message, 'error');
  } finally {
    if (input.isConnected) input.disabled = false;
  }
}

/** The card (settings.js RENDERERS.sharing, after Share privately). */
function peoplepackSettingsHtml() {
  const row = settingsRowHtml;
  const body = `
      <p class="settings-note pp-card-desc">A people pack is one locked file with names and studios, and face fingerprints if you choose. It holds none of your photos or videos and nothing about your files. Give it to a friend and their Vault can name the same people.</p>`
    + row({ title: 'Make a pack', desc: 'Choose people and studios, set a password, save one file.',
      control: '<button type="button" class="settings-btn" data-pp-act="make">Make a pack</button>' })
    + row({ title: 'Open a pack', desc: 'Vault shows what is inside before anything is added. Nothing is fetched for you: you choose the file.',
      control: '<button type="button" class="settings-btn settings-btn-quiet" data-pp-act="open">Open a pack</button>' })
    + `
      <div class="pp-added">
        <h4 class="pp-added-h">Packs you added</h4>
        <div data-pp-list>${ppPackListHtml(_ppPacks, _ppListError)}</div>
        <p class="settings-note">Taking a pack out removes what it added. Names you gave and changes you made since then stay.</p>
        <div data-pp-fpcrow>${ppFpcRowHtml()}</div>
        <div data-pp-fprow>${ppFpRowHtml(_ppFp)}</div>
      </div>`;
  return settingsCardHtml({ title: 'People packs', sfind: 'peoplePacks', id: 'ppCard', body });
}

function ppPaintList() {
  const host = typeof document !== 'undefined' && document.querySelector('#ppCard [data-pp-list]');
  if (host) host.innerHTML = ppPackListHtml(_ppPacks, _ppListError);
  const fp = typeof document !== 'undefined' && document.querySelector('#ppCard [data-pp-fprow]');
  if (fp) fp.innerHTML = ppFpRowHtml(_ppFp);
  const fpc = typeof document !== 'undefined' && document.querySelector('#ppCard [data-pp-fpcrow]');
  if (fpc) fpc.innerHTML = ppFpcRowHtml();
}

async function ppRefreshList() {
  const fpDone = peoplepackLoadPackPeople({ fresh: true });
  const fpcDone = ppFpcLoad({ paint: false });
  try {
    const r = await ppApi('GET', '/api/peoplepacks', undefined, { background: true });
    _ppPacks = Array.isArray(r.packs) ? r.packs : [];
    _ppListError = '';
  } catch (err) {
    _ppListError = err.status === 423 ? '' : 'Vault could not list the packs you added. Open this page again to retry.';
  }
  await fpDone;
  await fpcDone;
  ppPaintList();
  ppFpcPaint();
  ppFpcFollow();
}

const PP_FP_REMOVE_MSG = 'Vault removes every face fingerprint that came from a people pack. Names, other names and studios from packs stay, and so do questions you already answered in Faces. Questions only those fingerprints raised go away. Faces a pack already named stay named: use Undo these names on the pack for those.';

/** Ask, then remove every imported fingerprint. */
async function ppRemoveAllFingerprints(btn) {
  if (btn) btn.disabled = true;
  const n = _ppFp ? ppNum(_ppFp.total) : 0;
  const ok = typeof vaultConfirm === 'function'
    ? await vaultConfirm(PP_FP_REMOVE_MSG, { title: `Remove ${n ? ppPlural(n, 'imported fingerprint', 'imported fingerprints') : 'all imported fingerprints'}?`, okLabel: 'Remove fingerprints', cancelLabel: 'Keep them', danger: true })
    : false;
  if (btn && btn.isConnected) btn.disabled = false;
  if (!ok) return;
  try {
    const r = await ppApi('DELETE', '/api/peoplepacks/fingerprints');
    const c = (r && r.counts) || {};
    ppToast(`Removed ${ppPlural(c.fingerprints, 'face fingerprint', 'face fingerprints')}. Names and studios stay.`, 'success');
  } catch (err) {
    ppToast(err.message, 'error');
  }
  await ppRefreshList();
  ppAfterLibraryChange();
  const next = document.querySelector('#ppCard [data-pp-act="open"]');
  if (next && (!document.activeElement || document.activeElement === document.body)) shareFocus(next);
}

/** Wire the card (settings.js calls this each time the Private sharing page is shown). */
function peoplepackSettingsWire(root) {
  if (!root) return;
  if (!root._ppWired) {
    root._ppWired = true;
    root.addEventListener('click', (e) => {
      const b = e.target.closest && e.target.closest('[data-pp-act], [data-pp-takeout], [data-pp-undonames]');
      if (!b || b.disabled || !b.closest('#ppCard')) return;
      if (b.dataset.ppAct === 'make') peoplepackOpenMake();
      else if (b.dataset.ppAct === 'open') peoplepackOpenImport();
      else if (b.dataset.ppAct === 'fpremove') ppRemoveAllFingerprints(b);
      else if (b.dataset.ppTakeout) ppTakeOut(Number(b.dataset.ppTakeout), b);
      else if (b.dataset.ppUndonames) ppUndoNames(Number(b.dataset.ppUndonames), b);
    });
    root.addEventListener('change', (e) => {
      const t = e.target;
      if (!t || !t.matches || !t.matches('[data-pp-nssw]') || !t.closest('#ppCard')) return;
      ppSetNameSure(Number(t.dataset.ppNssw), t);
    });
  }
  ppRefreshList();
}

/** The toast after Take out (or Undo): what went, and what stayed. */
function ppTakeOutWords(c = {}) {
  const pr = ppNum(c.people && c.people.removed), sr = ppNum(c.studios && c.studios.removed);
  const pk = ppNum(c.people && c.people.kept), sk = ppNum(c.studios && c.studios.kept);
  const removed = [];
  if (pr) removed.push(ppPlural(pr, 'person', 'people'));
  if (sr) removed.push(ppPlural(sr, 'studio', 'studios'));
  if (ppNum(c.fingerprints)) removed.push(ppPlural(c.fingerprints, 'face fingerprint', 'face fingerprints'));
  const list = removed.length > 2 ? `${removed.slice(0, -1).join(', ')} and ${removed[removed.length - 1]}` : removed.join(' and ');
  let s = removed.length ? `Pack taken out: ${list} removed.` : 'Pack taken out.';
  const kept = [];
  if (pk) kept.push(ppPlural(pk, 'person', 'people'));
  if (sk) kept.push(ppPlural(sk, 'studio', 'studios'));
  if (kept.length) s += ` Kept ${kept.join(' and ')} you used or changed since.`;
  return s;
}

const PP_TAKEOUT_MSG = 'Vault removes the people and studios this pack added, the other names, links and details it filled in, and its face fingerprints. People and studios you used or changed since then stay, and so do names you gave. Faces the pack named by itself go back to being unnamed, unless you changed them since.';

/** Ask, then take a pack out. Resolves true when it went. */
async function ppConfirmTakeOut(id, label) {
  const ok = typeof vaultConfirm === 'function'
    ? await vaultConfirm(PP_TAKEOUT_MSG, { title: `Take out ${label || 'this pack'}?`, okLabel: 'Take out', cancelLabel: 'Keep it', danger: true })
    : false;
  if (!ok) return false;
  try {
    const r = await ppApi('DELETE', `/api/peoplepacks/${ppNum(id)}`);
    ppToast(ppTakeOutWords(r.counts), 'success');
  } catch (err) {
    ppToast(err.message, 'error');
    return false;
  } finally {
    ppRefreshList();
    ppAfterLibraryChange();
  }
  return true;
}

async function ppTakeOut(id, btn) {
  const pack = (_ppPacks || []).find(p => p.id === id);
  if (btn) btn.disabled = true;
  const gone = await ppConfirmTakeOut(id, pack ? pack.label : '');
  if (btn && btn.isConnected) btn.disabled = false;
  if (!gone) return;
  await ppRefreshList();
  // The row went with its button: the focus goes to the next Take out, else to Open a pack.
  const next = document.querySelector('#ppCard [data-pp-takeout]') || document.querySelector('#ppCard [data-pp-act="open"]');
  if (next && (!document.activeElement || document.activeElement === document.body)) shareFocus(next);
}

/* ── Check fingerprints (lib/peoplepack/fp-check.js) ──────────────────── */
/* Adding a pack never looks through your faces: its fingerprints wait,
   never compared, until the user presses Check fingerprints. One control,
   shown in three places: the Added step of Open a pack, the People packs
   card in Settings, and a small window from the Faces home pill
   (peoplepackOpenFpCheck). Each place is a [data-pp-fpc-host] element that
   ppFpcPaint draws from the last status. Progress is followed only while a
   place is on screen. Server: /api/peoplepacks/fingerprints/check. */
const PP_FPC_POLL_MS = 1000;
const PP_FPC_QUESTION_TRIES = 15;   // after a check: look for its questions this many times
const PP_FPC_WHERE = 'You can check them later in Settings, Private sharing, under People packs, or from Faces.';
let _ppFpc = null;        // the last GET /api/peoplepacks/fingerprints/check answer
let _ppFpcErr = '';       // a refusal or an error: one plain sentence
let _ppFpcTimer = null;
let _ppFpcTries = 0;

/** "Checked. ..." after a check ran to the end. questions: open questions now (the status's count). */
function ppFpcDoneLine(last, questions = 0) {
  const n = ppNum(last && last.setAside && last.setAside.people);
  const named = (last && last.named) || {};
  const nf = ppNum(named.faces);
  const parts = [];
  if (nf) {
    // Name sure matches (lib/faces/pack-auto.js): what this check named by itself.
    const q = ppNum(questions);
    parts.push(`Named ${ppPlural(nf, 'face', 'faces')} in ${ppPlural(named.people, 'person', 'people')}.`
      + (q ? ` ${q === 1 ? '1 more is waiting as a question' : `${q.toLocaleString()} more are waiting as questions`}.` : ''));
    if (ppNum(named.capped)) parts.push('Some people matched more of your unnamed people than Vault names in one go, so the rest wait as questions.');
    if (ppNum(named.sameFile)) parts.push('Some matches wait as questions because two faces in one file would have gone to the same person.');
  }
  // Unnamed people that matched one pack person but not each other: none of them was named.
  const nd = ppNum(named.different);
  if (nd) parts.push(nd === 1 ? '1 unnamed person looked like a different person and is waiting as a question.'
    : `${nd.toLocaleString()} unnamed people looked like different people and are waiting as questions.`);
  if (!n) return parts.length ? `Checked. None were set aside. ${parts.join(' ')}` : 'Checked. None were set aside. Matches show up in Faces as Same person? questions.';
  return `Checked. ${n === 1 ? "1 person's fingerprints were" : `${n.toLocaleString()} people's fingerprints were`} set aside because they looked like too many different people. They are not used.${parts.length ? ` ${parts.join(' ')}` : ''}`;
}

/** The one line the control shows, plain words. */
function ppFpcLine(s, err = '') {
  if (err) return err;
  if (!s) return '';
  if (s.running) {
    if (s.message) return s.message;
    const of = ppNum(s.total) ? ` ${ppNum(s.done).toLocaleString()} of ${ppPlural(s.total, 'person', 'people')} done.` : '';
    return `Checking the face fingerprints against the faces in your library.${of}`;
  }
  if (s.message) return s.message;   // stopped part way, say because face search went off
  if (ppNum(s.waiting) > 0) {
    return `${ppPlural(s.waiting, 'face fingerprint is', 'face fingerprints are')} waiting. Vault has not looked through your faces yet.`;
  }
  if (s.last && s.last.finished) return ppFpcDoneLine(s.last, s.questions);
  return '';
}

/**
 * The control: its line, a progress bar while it runs, and its buttons.
 * kind: 'done' (the Added step: Check fingerprints now and Later), 'card'
 * (Settings), 'modal' (from Faces). later: the user pressed Later.
 */
function ppFpcHtml(s, { kind = 'modal', later = false, err = '' } = {}) {
  const card = kind === 'card';
  const btn = card ? 'settings-btn' : 'vault-btn';
  const primary = card ? 'settings-btn' : 'vault-btn vault-btn-primary';
  const quiet = card ? 'settings-btn settings-btn-quiet' : 'vault-btn';
  const btns = [];
  if (s && s.running) {
    btns.push(s.paused === 'you'
      ? `<button type="button" class="${primary}" data-pp-fpc="start">Carry on</button>`
      : `<button type="button" class="${quiet}" data-pp-fpc="pause">Pause</button>`);
  } else if (s && ppNum(s.waiting) > 0 && !later) {
    btns.push(`<button type="button" class="${primary}" data-pp-fpc="start">${kind === 'done' ? 'Check fingerprints now' : 'Check fingerprints'}</button>`);
    if (kind === 'done') btns.push(`<button type="button" class="${btn}" data-pp-fpc="later">Later</button>`);
  }
  const total = s ? ppNum(s.total) : 0;
  const pct = total > 0 ? Math.round((Math.min(ppNum(s.done), total) / total) * 100) : 0;
  const bar = s && s.running && total > 0
    ? `<div class="pp-bar" role="progressbar" aria-label="Face fingerprints checked" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i style="width:${pct}%"></i></div>` : '';
  const head = card ? `<div class="pp-pack-name">Face fingerprints waiting: ${ppNum(s && s.waiting).toLocaleString()}</div>` : '';
  return `${head}<p class="pp-fpc-line" role="status" aria-live="polite">${ppEsc(ppFpcLine(s, err))}</p>${bar}${btns.length ? `<div class="pp-fpc-btns">${btns.join('')}</div>` : ''}`;
}

/** The Settings card's row: while fingerprints wait, a check runs, or one ran; with the set-aside count. */
function ppFpcRowHtml() {
  const s = _ppFpc;
  const waiting = s ? ppNum(s.waiting) : ppNum(_ppFp && _ppFp.waiting);
  if (!(waiting > 0 || (s && s.running) || (s && s.last))) return '';
  const aside = ppNum(_ppFp && _ppFp.setAside && _ppFp.setAside.people);
  const asideLine = aside && !(s && s.running)
    ? `<div class="pp-pack-line">${ppEsc(`Set aside: ${ppPlural(aside, "person's fingerprints", "people's fingerprints")}, because they looked like too many different people. They are not used.`)}</div>` : '';
  return `
    <div class="pp-fprow pp-fpc-row">
      <div class="pp-pack-text">
        <div class="pp-fpc" data-pp-fpc-host="card">${ppFpcHtml(s || { waiting }, { kind: 'card', err: _ppFpcErr })}</div>
        ${asideLine}
      </div>
    </div>`;
}

/** Draw every place the control shows; the focus stays on its button. */
function ppFpcPaint() {
  if (typeof document === 'undefined') return;
  for (const host of document.querySelectorAll('[data-pp-fpc-host]')) {
    const kind = host.dataset.ppFpcHost;
    const hadFocus = host.contains(document.activeElement) && document.activeElement !== host;
    host.innerHTML = ppFpcHtml(_ppFpc, { kind, later: host.dataset.later === '1', err: _ppFpcErr });
    if (hadFocus) {
      const b = host.querySelector('[data-pp-fpc]');
      if (b) b.focus(); else { host.tabIndex = -1; host.focus(); }
    }
  }
  if (_ppOpen) ppDoneAnswer(_ppOpen);
}

/** Fetch the status (and draw it, unless paint is false). */
async function ppFpcLoad({ paint = true } = {}) {
  try {
    _ppFpc = await ppApi('GET', '/api/peoplepacks/fingerprints/check', undefined, { background: true });
  } catch { /* keep the last one */ }
  if (paint) { ppFpcPaint(); ppFpcFollow(); }
  return _ppFpc;
}

/** While a check runs (and a little after, for its questions), poll; only while a place shows it. */
function ppFpcFollow() {
  clearTimeout(_ppFpcTimer);
  _ppFpcTimer = null;
  if (typeof document === 'undefined' || !document.querySelector('[data-pp-fpc-host]')) return;
  const s = _ppFpc;
  const lookForQuestions = s && !s.running && s.last && s.last.finished && !(ppNum(s.questions) > 0)
    && _ppFpcTries > 0 && _ppOpen && _ppOpen.step === 'done';
  if (!s || (!s.running && !lookForQuestions)) return;
  _ppFpcTimer = setTimeout(async () => {
    _ppFpcTimer = null;
    const was = !!(_ppFpc && _ppFpc.running);
    if (!was) _ppFpcTries--;
    await ppFpcLoad({ paint: false });
    if (was && _ppFpc && !_ppFpc.running) {
      _ppFpcTries = PP_FPC_QUESTION_TRIES;   // the sorting job makes the questions now
      ppRefreshList();
      ppAfterLibraryChange();
      if (typeof ftLoadWaitingCount === 'function') ftLoadWaitingCount(true);
    }
    ppFpcPaint();
    ppFpcFollow();
  }, PP_FPC_POLL_MS);
}

/** A button of the control: start (or carry on), pause, later. */
async function ppFpcAct(act, host) {
  if (act === 'later') {
    if (host) host.dataset.later = '1';
    ppFpcPaint();
    const close = _ppOpen && !_ppOpen.m.closed ? _ppOpen.m.q('[data-pp-panel="done"] [data-pp-close]') : null;
    if (close) shareFocus(close);
    return;
  }
  _ppFpcErr = '';
  try {
    _ppFpc = await ppApi('POST', act === 'pause' ? '/api/peoplepacks/fingerprints/check/pause' : '/api/peoplepacks/fingerprints/check');
  } catch (err) {
    _ppFpcErr = err.message;
  }
  ppFpcPaint();
  ppFpcFollow();
}

/** The small window the Faces home pill opens: the same control. */
function peoplepackOpenFpCheck() {
  const x = typeof vaultIcon === 'function' ? vaultIcon('close') : '';
  const m = shareModal({ id: 'ppFpcDlg', labelledBy: 'ppFpcTitle', cls: 'pp-dlg pp-fpc-dlg', outside: true, html: `
    <div class="share-head pp-head">
      <div class="share-head-text"><h3 id="ppFpcTitle">Face fingerprints</h3></div>
      <div class="pp-head-right"><button type="button" class="share-x" data-pp-fpc-close aria-label="Close" title="Close">${x || '&times;'}</button></div>
    </div>
    <p class="vault-modal-hint">Fingerprints from people packs wait until you check them. Checking compares each one with the faces in your library and sets aside any that look like too many different people. The rest can then raise Same person? questions in Faces. For packs where you chose Name sure matches, a face is named by itself only when the match is as strong as Vault needs for your own faces.</p>
    <div class="share-box pp-fpc" data-pp-fpc-host="modal"></div>
    <div class="vault-modal-actions"><button type="button" class="vault-btn" data-pp-fpc-close>Close</button></div>` });
  m.box.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('[data-pp-fpc-close]')) m.close(); });
  _ppFpcErr = '';
  ppFpcPaint();
  ppFpcLoad();
  shareFocus(m.q('[data-pp-fpc]') || m.q('[data-pp-fpc-close]'));
  return m;
}

// One listener for every place the control shows (the card, the windows).
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('click', (e) => {
    const b = e.target && e.target.closest ? e.target.closest('[data-pp-fpc]') : null;
    if (!b || b.disabled) return;
    ppFpcAct(b.dataset.ppFpc, b.closest('[data-pp-fpc-host]'));
  });
}

/* ── Entry points: Faces (Share people) and Studios (Share studios) ───── */

/** The small menu under a Share people / Share studios button. */
function peoplepackShareMenu(anchor, { studios = false } = {}) {
  const make = () => { try { anchor.focus({ preventScroll: true }); } catch { /* gone */ } peoplepackOpenMake({ allStudios: studios }); };
  const open = () => { try { anchor.focus({ preventScroll: true }); } catch { /* gone */ } peoplepackOpenImport(); };
  if (typeof facesMenu !== 'function') { make(); return; }
  const r = anchor.getBoundingClientRect();
  facesMenu(r.left, r.bottom + 4, [
    { label: 'Make a people pack', run: make },
    { label: 'Open a people pack', run: open },
  ], anchor);
}

/* ── Make a pack ───────────────────────────────────────────────────────── */

let _ppMake = null;   // the open window's state, or null

/** The people the list shows now (search and pill). */
function ppMakeShown(st) {
  const q = st.q.trim().toLowerCase();
  return (st.people || []).filter(p => (st.filter !== 'studio' || p.studios > 0)
    && (!q || String(p.name).toLowerCase().includes(q)));
}

/** "2 other names, 3 studios, in 41 files" for one person in the picker. */
function ppCandidateLine(p) {
  const parts = [];
  if (p.aliases) parts.push(ppPlural(p.aliases, 'other name', 'other names'));
  parts.push(p.studios ? ppPlural(p.studios, 'studio', 'studios') : 'No studio');
  parts.push(p.files ? `in ${ppPlural(p.files, 'file', 'files')}` : 'in no files yet');
  return parts.join(', ');
}

/** Fingerprints are ticked and can be made in this library. */
const ppFpOn = (st) => !!(st && st.fingerprints && st.fp && st.fp.available);

/** The picker row's small line; with fingerprints on, people seen in too few files say "name only". */
function ppMakeRowLine(p, st) {
  const line = ppCandidateLine(p);
  return ppFpOn(st) && !p.fingerprint ? `${line}. Too few for a fingerprint: name only` : line;
}

/** Why fingerprints cannot be made here (fingerprints.available false). */
function ppFpOffText() {
  const s = typeof facesStatus !== 'undefined' ? facesStatus : null;
  if (s && !s.enabled) return 'Face search is off, so this library has no face fingerprints to share. Turn it on in Settings, Face search.';
  return 'This library uses an older face model, which cannot make fingerprints. To share them, switch model in Settings, Face search.';
}

/**
 * The face models the candidates listed: { mine, other }, each
 * { id (pack model code), label, name ('ir50'|'ir101'), downloaded, bytes } or null.
 */
function ppFpModels(st) {
  const list = st && st.fp && Array.isArray(st.fp.models) ? st.fp.models : [];
  return { mine: list.find(m => m && m.mine) || null, other: list.find(m => m && !m.mine) || null };
}

/** 260701576 bytes -> 261 (MB, as Settings says it). */
const ppMB = (m) => Math.round(ppNum(m && m.bytes) / 1e6);

/** The choice: 'mine' | 'other' | 'both' (only what this library can offer). */
function ppFpChoice(st) {
  const { other } = ppFpModels(st);
  return other ? (['mine', 'other', 'both'].includes(st.fpChoice) ? st.fpChoice : 'mine') : 'mine';
}

/** Both when the other model is already downloaded, else the library's own (owner, 2026-11-29). */
function ppFpDefaultChoice(st) {
  const { other } = ppFpModels(st);
  return other && other.downloaded ? 'both' : 'mine';
}

/** Pack model codes the choice asks for, the library's own first. */
function ppFpCodes(st) {
  const { mine, other } = ppFpModels(st);
  const c = ppFpChoice(st);
  const codes = [];
  if (mine && c !== 'other') codes.push(mine.id);
  if (other && c !== 'mine') codes.push(other.id);
  return codes;
}

/** Fingerprints are on and the choice needs the other model (a prepare). */
const ppFpNeedsOther = (st) => ppFpOn(st) && !!ppFpModels(st).other && ppFpChoice(st) !== 'mine';

/** About how many files the other model still reads for the chosen people (candidates' otherFiles). */
function ppFpOtherFiles(st) {
  let n = 0;
  for (const p of st.people || []) if (st.chosen.has(p.id)) n += ppNum(p.otherFiles);
  return n;
}

/** The plain line under each choice. */
function ppFpLine(st, which) {
  const { mine, other } = ppFpModels(st);
  if (which === 'mine' || !other) return 'The one your library uses. Ready now.';
  const n = ppFpOtherFiles(st);
  const reads = n ? `reads about ${ppPlural(n, 'of your files', 'of your files')} again. Only the first time.` : '';
  const files = reads.replace(/^reads about 1 of your files/, 'reads 1 of your files');
  const download = `the ${other.label} face model (${ppMB(other)} MB download, you are asked first)`;
  if (which === 'other') {
    if (!other.downloaded) return `Needs ${download}${files ? ` and ${files}` : '.'}`;
    return files ? `Vault ${files}` : 'Ready now.';
  }
  const mineText = `${mine ? mine.label : 'Your model'} is ready now.`;
  if (!other.downloaded) return `${mineText} ${other.label} needs its face model (${ppMB(other)} MB download, you are asked first)${files ? ` and ${files}` : '.'}`;
  return files ? `${mineText} For ${other.label}, Vault ${files}` : 'Both are ready now.';
}

/** Step 1's Face fingerprints part (in [data-pp-stage2-choose]). */
function ppFpChooseHtml(st) {
  const fp = st.fp || {};
  const on = ppFpOn(st);
  const min = ppNum(fp.minFiles) || 3;
  const { mine, other } = ppFpModels(st);
  const choice = ppFpChoice(st);
  // Standard first, then Best, then Both, whichever the library uses.
  const rows = [mine && { value: 'mine', m: mine }, other && { value: 'other', m: other }].filter(Boolean)
    .sort((a, b) => (a.m.label === 'Standard' ? -1 : b.m.label === 'Standard' ? 1 : 0));
  const radio = (value, label) => `<label class="share-tick"><input type="radio" name="ppFpMode" value="${value}" data-pp-fp-mode${choice === value ? ' checked' : ''}><span>${ppEsc(label)}<small data-pp-fp-line="${value}">${ppEsc(ppFpLine(st, value))}</small></span></label>`;
  return `
    <label class="share-tick"><input type="checkbox" data-pp-fp-tick${on ? ' checked' : ''}${fp.available ? '' : ' disabled'} aria-describedby="ppFpHelp${fp.available ? '' : ' ppFpOff'}"><span>Face fingerprints<small id="ppFpHelp">So your friend's Vault can find these people in their files by itself. Made only for people seen in ${min} or more of your files.</small></span></label>
    ${fp.available ? '' : `<p class="share-mut share-small pp-fp-off" id="ppFpOff">${ppEsc(ppFpOffText())}</p>`}
    <fieldset class="pp-fs pp-fp-models" data-pp-fp-models${on ? '' : ' hidden'}>
      <legend>Face model</legend>
      ${rows.map(r => radio(r.value, r.m.label)).join('')}
      ${other ? radio('both', 'Both, works for everyone') : ''}
      <p class="share-mut share-small">Your friend needs fingerprints for the face model their Vault uses. If you both use the same one, that one is enough.</p>
    </fieldset>`;
}

/** The lines under the choices follow the people chosen. */
function ppFpPaintLines(st) {
  if (!st.m) return;
  st.m.qa('[data-pp-fp-line]').forEach((el) => { el.textContent = ppFpLine(st, el.dataset.ppFpLine); });
}

/** Chosen people who get a fingerprint, and who get their name only. */
function ppFpChosen(st) {
  let yes = 0, no = 0;
  for (const p of st.people || []) if (st.chosen.has(p.id)) { if (p.fingerprint) yes++; else no++; }
  return { yes, no };
}

/** Step 2's notice, its tick and (when asked for) the library password. */
function ppFpLockHtml(st) {
  const libPass = !!(st.fp && st.fp.needsLibraryPassword);
  return `
    <div class="share-box pp-fp-note" role="group" aria-labelledby="ppFpNoteH">
      <h4 id="ppFpNoteH">This pack holds face fingerprints</h4>
      <p>A face fingerprint is a list of numbers that lets a computer recognise a person's face. It is not a photo, but anyone who has this file and its password can use it to find these people in other photos and videos, and with effort to make a picture that looks like them.</p>
      <p>Only include people who appear publicly, and only give the pack to someone you trust. Vault never sends it anywhere: you pass the file along yourself.</p>
      <label class="share-tick"><input type="checkbox" id="ppFpOk" data-pp-fp-ok aria-describedby="ppFpOkErr"><span>I understand, and the people in this pack are fine to share.</span></label>
      <div class="pp-field-err" id="ppFpOkErr" data-pp-for="ppFpOk" role="alert" hidden></div>
    </div>
    ${libPass ? `<div class="vault-field">
      <label class="vault-label" for="ppLibPass">Your library password</label>
      <div class="share-pw-row">
        <input type="password" id="ppLibPass" class="vault-input" autocomplete="off" spellcheck="false" autocapitalize="off"
               aria-describedby="ppLibPassErr ppLibPassNote" data-1p-ignore data-lpignore="true" data-bwignore data-form-type="other">
        <button type="button" class="vault-btn" data-sh-show="ppLibPass" aria-pressed="false">Show</button>
      </div>
      <div class="pp-field-err" id="ppLibPassErr" data-pp-for="ppLibPass" role="alert" hidden></div>
      <div class="vault-field-note" id="ppLibPassNote">Asked again because face fingerprints are sensitive.</div>
    </div>` : ''}`;
}

/** Draw step 2's fingerprint part for the current choice (shown only with fingerprints on). */
function ppMakePaintLock(st) {
  const host = st.m.q('[data-pp-stage2-lock]');
  if (!host) return;
  const on = ppFpOn(st);
  host.hidden = !on;
  host.innerHTML = on ? ppFpLockHtml(st) : '';
  if (on && typeof shareWireShowButtons === 'function') shareWireShowButtons(host);
}

function ppMakeRowsHtml(st) {
  const shown = ppMakeShown(st);
  if (!st.people.length) return '<p class="pp-list-note">You have no named people yet. You can still make a pack of all your studios.</p>';
  if (!shown.length) return '<p class="pp-list-note">No one matches.</p>';
  return shown.slice(0, st.shown).map(p => `
    <label class="pp-row">
      <input type="checkbox" data-pp-pick="${ppNum(p.id)}"${st.chosen.has(p.id) ? ' checked' : ''}>
      <span class="pp-av" aria-hidden="true">${ppEsc(ppInitials(p.name))}</span>
      <span class="pp-row-text"><span class="pp-name">${ppEsc(p.name)}</span><small>${ppEsc(ppMakeRowLine(p, st))}</small></span>
    </label>`).join('') + ppMoreButtonHtml('data-pp-more', Math.min(st.shown, shown.length), shown.length);
}

/** "214 of 248 chosen". */
function ppChosenText(st) {
  const total = (st.people || []).length;
  return `${st.chosen.size.toLocaleString()} of ${total.toLocaleString()} chosen`;
}

/** Chosen people who have a face picture to give (candidates' picture flag). */
function ppPicChosen(st) {
  let n = 0;
  for (const p of st.people || []) if (st.chosen.has(p.id) && p.picture === true) n++;
  return n;
}

/** The line under the pictures tick: the added size for the current choice (only while ticked). */
function ppPicSizeLine(st) {
  if (!st.pictures) return '';
  const n = ppPicChosen(st);
  if (!n) return 'None of the chosen people have a face picture yet, so the pack gets none.';
  return `Adds ${ppPicSizeText(n)} for ${ppPlural(n, 'picture', 'pictures')}.`;
}

function ppPicPaint(st) {
  const el = st.m && st.m.q('[data-pp-pic-size]');
  if (!el) return;
  el.textContent = ppPicSizeLine(st);
  el.hidden = !st.pictures;
}

/** The request body for POST /api/peoplepacks/export (password added by the caller). */
function ppExportBody(st, { label = '', password = '', path, libraryPassword } = {}) {
  const ids = ppChosenIds(st);
  const codes = ppFpCodes(st);
  const fingerprints = ppFpOn(st) ? (codes.length ? codes : 'mine') : 'none';
  const body = {
    personIds: ids,
    options: { details: !!st.details, studios: !!st.allStudios, label: String(label || '').trim(), fingerprints, pictures: !!st.pictures },
    password,
  };
  if (fingerprints !== 'none') {
    // The prepare's grant stands in for the library password (asked once); else
    // the password, only when typed: never stored, the field is emptied after each try.
    if (st.grant) body.fingerprintGrant = st.grant;
    else if (libraryPassword) body.libraryPassword = libraryPassword;
  }
  if (path !== undefined) body.path = path;
  return body;
}

/** The chosen people's ids, in list order. */
function ppChosenIds(st) {
  return (st.people || []).filter(p => st.chosen.has(p.id)).map(p => p.id);
}

/** Step 2's summary sentence. */
function ppMakeSummary(st) {
  const n = st.chosen.size;
  const who = n ? ppPlural(n, 'person', 'people') : 'No people';
  const details = n ? (st.details ? ', with their links, description, birth date and active years' : ', names and other names only') : '';
  const studios = st.allStudios ? 'All your studios, and who belongs to which.' : (n ? 'The studios these people belong to.' : 'No studios.');
  let fp = '';
  if (ppFpOn(st) && n) {
    const { yes, no } = ppFpChosen(st);
    const { mine, other } = ppFpModels(st);
    const choice = ppFpChoice(st);
    const model = choice === 'both' ? 'both face models, Standard and Best'
      : `the ${(choice === 'other' ? other && other.label : mine && mine.label) || ppModelName(st.fp.model)} face model`;
    fp = yes
      ? ` Face fingerprints for ${yes === n ? (n === 1 ? 'this person' : `all ${n.toLocaleString()}`) : `${yes.toLocaleString()} of them`}, for ${model}.${no ? ` ${ppPlural(no, 'person is', 'people are')} in too few files and ${no === 1 ? 'goes' : 'go'} in by name only.` : ''}`
      : ' None of these people are in enough files for a face fingerprint, so the pack holds names only.';
  }
  let pics = '';
  if (st.pictures && n) {
    const k = ppPicChosen(st);
    pics = k ? ` A small face picture for ${k === n ? (n === 1 ? 'this person' : `all ${n.toLocaleString()}`) : `${k.toLocaleString()} of them`}, which adds ${ppPicSizeText(k)}.`
      : ' None of these people have a face picture yet.';
  }
  return `${who}${details}. ${studios}${fp}${pics}`;
}

/** The lines after a pack was saved. */
function ppSavedLines(counts = {}) {
  const lines = [
    `<li><b>${ppNum(counts.people).toLocaleString()}</b> ${ppNum(counts.people) === 1 ? 'person' : 'people'}</li>`,
    `<li><b>${ppNum(counts.studios).toLocaleString()}</b> ${ppNum(counts.studios) === 1 ? 'studio' : 'studios'}</li>`,
  ];
  if (ppNum(counts.memberships)) lines.push(`<li><b>${ppNum(counts.memberships).toLocaleString()}</b> ${ppNum(counts.memberships) === 1 ? 'studio membership' : 'studio memberships'}</li>`);
  if (ppNum(counts.fingerprints)) {
    lines.push(`<li><b>${ppNum(counts.fingerprints).toLocaleString()}</b> ${ppEsc(`${ppNum(counts.fingerprints) === 1 ? 'face fingerprint' : 'face fingerprints'} for ${ppPlural(counts.fingerprintPeople, 'person', 'people')}`)}</li>`);
  }
  // Per face model: who got a fingerprint, and who did not.
  for (const m of Array.isArray(counts.models) ? counts.models : []) {
    if (!m || typeof m !== 'object') continue;
    const got = ppNum(m.people), none = ppNum(m.none), unread = ppNum(m.unreadable);
    let text = `${m.label === 'Best' ? 'Best' : 'Standard'} face model: ${got ? `${ppPlural(got, 'person', 'people')} got a fingerprint` : 'nobody got a fingerprint'}`;
    if (none) {
      text += `, ${none.toLocaleString()} did not`;
      text += unread ? ` (${unread === none ? '' : `${unread.toLocaleString()} of them: `}too few of their files could be read again)` : ' (in too few files)';
    }
    lines.push(`<li>${ppEsc(`${text}.`)}</li>`);
  }
  if (ppNum(counts.pictures)) lines.push(`<li><b>${ppNum(counts.pictures).toLocaleString()}</b> ${ppNum(counts.pictures) === 1 ? 'face picture' : 'face pictures'}</li>`);
  if (ppNum(counts.merged) > 0) lines.push(`<li>${ppEsc(`${ppPlural(counts.merged, 'person', 'people')} with the same name ${ppNum(counts.merged) === 1 ? 'was' : 'were'} combined`)}</li>`);
  return lines.join('');
}

/* Face fingerprints: the choice in [data-pp-stage2-choose] (step 1, under
   What goes in, drawn once the candidates came), the notice, its tick and the
   library password in [data-pp-stage2-lock] (step 2, only with them on). */
function ppMakeHtml(st) {
  return `
    ${ppHeadHtml('ppMakeTitle', 'Make a people pack', ['Choose', 'Lock and save'], 0)}
    <div class="pp-panel" data-pp-panel="choose">
      <div class="pp-sec-head"><h4>People</h4><p class="share-mut pp-count" data-pp-count aria-live="polite"></p></div>
      <div class="pp-tools">
        <label class="pp-search"><span class="share-sr">Find a person</span>
          <input type="search" class="vault-input" data-pp-q placeholder="Find a person" autocomplete="off" spellcheck="false"></label>
        <div class="pp-pills" role="group" aria-label="Show">
          <button type="button" class="pp-pill" data-pp-filter="all" aria-pressed="true">All named</button>
          <button type="button" class="pp-pill" data-pp-filter="studio" aria-pressed="false">In a studio</button>
        </div>
      </div>
      <div class="pp-allnone">
        <button type="button" class="share-link-btn" data-pp-all="1">Choose all shown</button>
        <button type="button" class="share-link-btn" data-pp-all="0">Choose none shown</button>
      </div>
      <div class="pp-list" data-pp-rows role="group" aria-label="People"><p class="pp-list-note">Getting your people.</p></div>
      <p class="share-mut share-small">People without a name and people you have hidden are never put in a pack.</p>
      <h4 class="pp-h">What goes in</h4>
      <div class="share-box pp-opts">
        <label class="share-tick"><input type="checkbox" checked disabled><span>Names and other names<small>Always included.</small></span></label>
        <label class="share-tick"><input type="checkbox" data-pp-details${st.details ? ' checked' : ''}><span>Links, description, birth date and active years</span></label>
        <fieldset class="pp-fs">
          <legend>Studios, and who belongs to which</legend>
          <label class="share-tick"><input type="radio" name="ppStudios" value="mine" data-pp-studios${st.allStudios ? '' : ' checked'}><span>The studios of the people you chose</span></label>
          <label class="share-tick"><input type="radio" name="ppStudios" value="all" data-pp-studios${st.allStudios ? ' checked' : ''}><span>All my studios<small>Also studios none of these people belong to. With no people chosen, the pack holds only studios.</small></span></label>
        </fieldset>
        <label class="share-tick"><input type="checkbox" data-pp-pictures${st.pictures ? ' checked' : ''} aria-describedby="ppPicHelp ppPicSize"><span>A small face picture of each person<small id="ppPicHelp">Taken from one of your files, so someone who has the same file could recognise it. Makes the pack bigger: about 28 MB for every 1,000 people.</small></span></label>
        <p class="share-mut share-small pp-pic-size" id="ppPicSize" data-pp-pic-size aria-live="polite" hidden></p>
        <div data-pp-stage2-choose hidden></div>
      </div>
      <p class="share-mut share-small">Never in a pack: your files, file names, folders, notes, ratings, favorites, hidden people, or what you watched.</p>
      <div class="vault-modal-err" role="alert" data-pp-err-choose hidden></div>
      <div class="vault-modal-actions">
        <button type="button" class="vault-btn" data-pp-close>Cancel</button>
        <button type="button" class="vault-btn vault-btn-primary" data-pp-next>Next</button>
      </div>
    </div>
    <div class="pp-panel" data-pp-panel="lock" hidden>
      <p class="share-box pp-summary" data-pp-summary></p>
      <div data-pp-stage2-lock hidden></div>
      <div class="vault-field">
        <label class="vault-label" for="ppLabel">Name of the pack</label>
        <input type="text" id="ppLabel" class="vault-input" maxlength="${PP_LABEL_MAX}" autocomplete="off" spellcheck="false" aria-describedby="ppLabelNote ppLabelErr">
        <div class="pp-field-err" id="ppLabelErr" data-pp-for="ppLabel" role="alert" hidden></div>
        <div class="vault-field-note" id="ppLabelNote">Your friend sees this name. Leave it empty if you prefer.</div>
      </div>
      <div class="vault-field">
        <label class="vault-label" for="ppPass">Password for this pack</label>
        <div class="share-pw-row">
          <input type="text" id="ppPass" class="vault-input share-mono" autocomplete="off" spellcheck="false" autocapitalize="off" autocorrect="off"
                 maxlength="${PP_PASSWORD_MAX}" aria-describedby="ppPassErr ppPassNote" data-share-mask data-1p-ignore data-lpignore="true" data-bwignore data-form-type="other">
          <button type="button" class="vault-btn" data-pp-suggest>Suggest one</button>
          <button type="button" class="vault-btn" data-pp-copy>Copy</button>
        </div>
        <div class="pp-field-err" id="ppPassErr" data-pp-for="ppPass" role="alert" hidden></div>
        <div class="vault-field-note" id="ppPassNote">At least 12 characters. This is not your library password: make a new one for this pack. Tell your friend the password a different way than you send the file, for example by voice. Vault cannot recover it, and the file gives no hint.</div>
      </div>
      <div class="share-box pp-prep" data-pp-prep hidden></div>
      <p class="share-mut share-small" data-pp-busy aria-live="polite" hidden></p>
      <div class="vault-modal-err" role="alert" data-pp-err-lock hidden></div>
      <div class="vault-modal-actions pp-actions-split">
        <button type="button" class="vault-btn" data-pp-back>Back</button>
        <span class="share-sp"></span>
        <button type="button" class="vault-btn" data-pp-close>Cancel</button>
        <button type="button" class="vault-btn vault-btn-primary" data-pp-save>Save pack as</button>
      </div>
    </div>
    <div class="pp-panel" data-pp-panel="done" hidden>
      <div class="share-box"><div class="share-label">Saved to</div><div class="pp-path share-mono" data-pp-path data-share-private></div></div>
      <ul class="pp-result" data-pp-saved></ul>
      <p class="vault-modal-hint">Give the file to your friend yourself, and tell them the password a different way, for example by voice.</p>
      <div class="vault-modal-actions">
        <button type="button" class="vault-btn vault-btn-primary" data-pp-close>Close</button>
      </div>
    </div>`;
}

function ppMakeSetStep(st, step) {
  st.step = step;
  const m = st.m;
  m.qa('[data-pp-panel]').forEach((p) => { p.hidden = p.dataset.ppPanel !== step; });
  m.q('[data-pp-steps]').innerHTML = step === 'done' ? '' : ppSteps(['Choose', 'Lock and save'], step === 'choose' ? 0 : 1);
  m.q('[data-pp-title]').textContent = step === 'done' ? 'Pack saved' : 'Make a people pack';
}

function ppMakePaintList(st) {
  const m = st.m;
  m.q('[data-pp-count]').textContent = st.people ? ppChosenText(st) : '';
  const rows = m.q('[data-pp-rows]');
  if (st.loadError) {
    rows.innerHTML = `<p class="pp-list-note">${ppEsc(st.loadError)} <button type="button" class="share-link-btn" data-pp-reload>Try again</button></p>`;
    return;
  }
  if (!st.people) return;
  rows.innerHTML = ppMakeRowsHtml(st);
  const filtered = !!st.q.trim() || st.filter !== 'all';
  m.q('[data-pp-all="1"]').textContent = filtered ? 'Choose all shown' : 'Choose all';
  m.q('[data-pp-all="0"]').textContent = filtered ? 'Choose none shown' : 'Choose none';
  m.qa('[data-pp-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.ppFilter === st.filter)));
}

async function ppMakeLoad(st) {
  st.loadError = '';
  try {
    const r = await ppApi('GET', '/api/peoplepacks/candidates', undefined, { background: true });
    st.people = Array.isArray(r.people) ? r.people : [];
    // All named, not hidden people ticked by default (pick 3).
    st.chosen = new Set(st.people.map(p => p.id));
    const f = r.fingerprints && typeof r.fingerprints === 'object' ? r.fingerprints : {};
    const models = (Array.isArray(f.models) ? f.models : []).filter(x => x && typeof x === 'object' && typeof x.id === 'string')
      .map(x => ({ id: x.id, label: x.label === 'Best' ? 'Best' : 'Standard', name: x.name === 'ir101' ? 'ir101' : 'ir50',
        mine: !!x.mine, downloaded: !!x.downloaded, bytes: ppNum(x.bytes) }));
    st.fp = { available: !!f.available, model: f.model || null, minFiles: ppNum(f.minFiles) || 3, needsLibraryPassword: !!f.needsLibraryPassword, models };
    if (!st.fpChoice) st.fpChoice = ppFpDefaultChoice(st);
  } catch (err) {
    st.loadError = err.message;
  }
  if (st.m.closed) return;
  ppMakePaintList(st);
  ppMakePaintChoose(st);
}

/** Step 1's Face fingerprints part, once Vault said whether it can make them. */
function ppMakePaintChoose(st) {
  const host = st.m.q('[data-pp-stage2-choose]');
  if (!host || !st.fp) return;
  host.innerHTML = ppFpChooseHtml(st);
  host.hidden = false;
}

async function ppSuggestPassword(st, { quiet = false } = {}) {
  const field = st.m.q('#ppPass');
  try {
    const r = await ppApi('GET', '/api/peoplepacks/password');
    if (st.m.closed) return;
    field.value = r.password || '';
    ppSetErr(st.m.q('#ppPassErr'), '');
  } catch (err) {
    if (!quiet && !st.m.closed) ppSetErr(st.m.q('#ppPassErr'), err.message);
  }
}

/* ── Fingerprints for the other face model (step 2's progress row) ──────
   st.prep: null (not needed) or { phase, ... }:
     'download'  { received, total }  the face model is downloading
     'password'  waiting for the library password and Get fingerprints
     'starting'  the prepare request is on its way
     'running'   { done, total, startedAt }  files being read again
     'ready'     { skipped }  every chosen person's vectors are there
     'stopped'   { message }  canceled, locked, face search off, ...
     'error'     { message }
   Save pack as waits for 'ready'. */

const ppSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** "about 10 minutes left" from the pace so far, or ''. */
function ppEta(p) {
  const done = ppNum(p.done), total = ppNum(p.total);
  if (!done || !p.startedAt || done >= total) return '';
  const s = ((Date.now() - p.startedAt) / done) * (total - done) / 1000;
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'less than a minute left';
  const m = Math.round(s / 60);
  return m >= 90 ? `about ${Math.round(m / 60)} hours left` : `about ${m === 1 ? '1 minute' : `${m} minutes`} left`;
}

/** The progress row for st.prep (escaped; numbers only from the server). */
function ppPrepHtml(st) {
  const p = st.prep;
  if (!p) return '';
  const other = ppFpModels(st).other || { label: 'Best' };
  const head = (left, right = '') => `<div class="pp-prep-head"><span>${ppEsc(left)}</span><span class="share-mut">${ppEsc(right)}</span></div>`;
  const bar = (done, total, label) => {
    const pct = total > 0 ? Math.max(0, Math.min(100, Math.round((done / total) * 100))) : 0;
    return `<div class="pp-bar" role="progressbar" aria-label="${ppEsc(label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i style="width:${pct}%"></i></div>`;
  };
  const title = `Getting fingerprints for the ${other.label} model`;
  const line = (t) => `<p class="share-mut share-small">${ppEsc(t)}</p>`;
  if (p.phase === 'download') {
    const mb = (b) => Math.round(ppNum(b) / 1e6).toLocaleString();
    return head(`Downloading the ${other.label} face model`, p.total ? `${mb(p.received)} of ${mb(p.total)} MB` : '')
      + bar(ppNum(p.received), ppNum(p.total), 'Download') + line('Vault downloads it once. You can keep using Vault meanwhile. Your library keeps its own face model.');
  }
  if (p.phase === 'password') {
    const n = ppFpOtherFiles(st);
    return head(title) + line(`Type your library password above, then press Get fingerprints.${n ? ` Vault reads about ${ppPlural(n, 'of your files', 'of your files')} again, only the first time.` : ''}`)
      + '<div class="pp-prep-actions"><button type="button" class="vault-btn" data-pp-prep-go>Get fingerprints</button></div>';
  }
  if (p.phase === 'starting') return head(title, 'Starting') + bar(0, 1, 'Starting');
  if (p.phase === 'running') {
    const eta = ppEta(p);
    return head(title, `${ppNum(p.done).toLocaleString()} of ${ppPlural(p.total, 'file', 'files')}${eta ? `, ${eta}` : ''}`)
      + bar(ppNum(p.done), ppNum(p.total), `${ppNum(p.done)} of ${ppNum(p.total)} files`)
      + line('You can keep using Vault. The pack can be saved when this is done. Files that have moved or gone are skipped, and those people get fingerprints for your model only.')
      + '<div class="pp-prep-actions"><button type="button" class="vault-btn" data-pp-prep-cancel>Cancel</button></div>';
  }
  if (p.phase === 'ready') {
    const skipped = ppNum(p.skipped);
    return head(`Fingerprints for the ${other.label} model are ready`)
      + (skipped ? line(`${ppPlural(skipped, 'file', 'files')} had moved, gone or could not be read and ${skipped === 1 ? 'was' : 'were'} skipped.`) : '');
  }
  return head(p.phase === 'stopped' ? `Fingerprints for the ${other.label} model are not ready` : 'Something went wrong')
    + line(p.message || 'Try again.')
    + '<div class="pp-prep-actions"><button type="button" class="vault-btn" data-pp-prep-go>Get fingerprints</button></div>';
}

/** Draw the progress row and whether Save pack as can be pressed. */
function ppPrepPaint(st) {
  const host = st.m && st.m.q('[data-pp-prep]');
  if (!host) return;
  const needed = ppFpNeedsOther(st) && !!st.prep;
  host.hidden = !needed;
  host.innerHTML = needed ? ppPrepHtml(st) : '';
  const save = st.m.q('[data-pp-save]');
  if (save && !st.busy) save.disabled = ppFpNeedsOther(st) && !(st.prep && st.prep.phase === 'ready');
}

/** What the prepare is for: these people and these models (a change means a new prepare). */
const ppPrepKey = (st) => JSON.stringify([ppChosenIds(st), ppFpCodes(st)]);

/**
 * Ask, then download the other face model through Face search's own flow
 * (the consent key, POST /api/faces/models/download, its progress in
 * /api/faces/status). Resolves true once the file is here. Never downloads
 * without a yes in this dialog.
 */
async function ppPrepDownload(st) {
  const other = ppFpModels(st).other;
  const mine = ppFpModels(st).mine;
  const mb = ppMB(other);
  const note = typeof FACES_RESEARCH_NOTE === 'string' ? `\n\nThis model ${FACES_RESEARCH_NOTE}` : '';
  const opts = {
    title: `Download the ${other.label} face model (${mb} MB)?`,
    message: `Vault downloads it once (about ${mb} MB) from Hugging Face. It runs on this computer only, and your photos and videos are never uploaded.\n\n`
      + `Your library keeps using ${mine ? mine.label : 'its face model'}. Vault uses ${other.label} only to make fingerprints for people packs.${note}`,
    yes: 'Download',
  };
  const ok = typeof facesConsentModal === 'function' ? await facesConsentModal(opts)
    : (typeof vaultConfirm === 'function' ? !!(await vaultConfirm(opts.message, { title: opts.title, okLabel: opts.yes, cancelLabel: 'Not now' })) : false);
  if (st.m.closed) return false;
  if (!ok) {
    st.prep = null;
    ppMakeSetStep(st, 'choose');
    ppSetErr(st.m.q('[data-pp-err-choose]'), `Nothing was downloaded. Choose ${mine ? mine.label : 'your own model'} to make the pack without the ${other.label} face model.`);
    return false;
  }
  try {
    const key = `face:keeper-${other.name}`;
    if (typeof facesAllowKeys === 'function') await facesAllowKeys([key]);
    else await ppApi('POST', '/api/settings/model-downloads', { key, allow: true });
    st.prep = { phase: 'download', received: 0, total: other.bytes };
    ppPrepPaint(st);
    await ppApi('POST', '/api/faces/models/download', { model: other.name });
    for (;;) {
      await ppSleep(PP_FP_POLL_MS);
      if (st.m.closed) return false;
      const s = await ppApi('GET', '/api/faces/status', undefined, { background: true });
      const d = s && s.download;
      const fm = s && s.faceModels && s.faceModels[other.name];
      if (fm && fm.present) { other.downloaded = true; ppFpPaintLines(st); return true; }
      if (!d || !d.running) throw ppError(d && d.error ? `The download did not finish: ${d.error}` : 'The download did not finish. Try again.');
      st.prep = { phase: 'download', received: ppNum(d.received), total: ppNum(d.total) || other.bytes };
      ppPrepPaint(st);
    }
  } catch (err) {
    if (st.m.closed) return false;
    st.prep = { phase: 'error', message: err.message || 'The download did not finish. Try again.' };
    ppPrepPaint(st);
    return false;
  }
}

/** Follow the running prepare until it ends (one at a time per window). */
async function ppPrepPoll(st, jobId) {
  if (st.polling === jobId) return;
  st.polling = jobId;
  try {
    for (;;) {
      await ppSleep(PP_FP_POLL_MS);
      if (st.m.closed || st.polling !== jobId || !st.prep || st.prep.phase !== 'running') return;
      let r;
      try { r = await ppApi('GET', '/api/peoplepacks/prepare', undefined, { background: true }); }
      catch (err) { st.prep = { phase: 'stopped', message: err.message }; ppPrepPaint(st); return; }
      if (st.m.closed || !st.prep || st.prep.phase !== 'running') return;
      if (!ppPrepTake(st, r && r.job, jobId)) return;
    }
  } finally {
    if (st.polling === jobId) st.polling = null;
  }
}

/** Apply a job status to st.prep; false once the job has ended. */
function ppPrepTake(st, job, jobId) {
  if (!job || job.id !== jobId) { st.prep = { phase: 'stopped', message: 'Getting fingerprints stopped. Press Get fingerprints to go on.' }; ppPrepPaint(st); return false; }
  const files = job.files || {};
  if (job.state === 'running') {
    st.prep = { phase: 'running', done: ppNum(files.done), total: ppNum(files.total), startedAt: st.prep && st.prep.startedAt || Date.now(), jobId };
    ppPrepPaint(st);
    return true;
  }
  if (job.state === 'done') {
    const s = job.skipped || {};
    // Read once more: files that changed meanwhile need another pass.
    st.prep = { phase: 'starting' };
    ppPrepPaint(st);
    ppPrepStart(st, { skipped: ppNum(s.missing) + ppNum(s.unreadable) + ppNum(s.nomatch) });
    return false;
  }
  st.prep = { phase: 'stopped', message: job.message || 'Getting fingerprints stopped.' };
  ppPrepPaint(st);
  return false;
}

/**
 * Get the other model's vectors ready for the chosen people: download the
 * model first if needed (asking), ask the library password when the library
 * has one (once: the answer's grant goes with the save), then start or
 * follow the prepare. Safe to call again.
 */
async function ppPrepStart(st, { skipped = 0 } = {}) {
  const m = st.m;
  if (!ppFpNeedsOther(st)) { st.prep = null; ppPrepPaint(st); return; }
  const key = ppPrepKey(st);
  if (st.prepKey !== key) { st.prepKey = key; st.grant = null; }
  const other = ppFpModels(st).other;
  if (!other.downloaded && !(await ppPrepDownload(st))) return;
  if (m.closed || ppPrepKey(st) !== key) return;
  const libEl = m.q('#ppLibPass');
  let libraryPassword = '';
  if (st.fp.needsLibraryPassword && !st.grant) {
    libraryPassword = libEl ? libEl.value : '';
    if (!libraryPassword) { st.prep = { phase: 'password' }; ppPrepPaint(st); return; }
    libEl.value = '';
  }
  const body = { personIds: ppChosenIds(st), models: ppFpCodes(st) };
  if (libraryPassword) body.libraryPassword = libraryPassword;
  if (st.grant) body.fingerprintGrant = st.grant;
  libraryPassword = '';
  st.prep = { phase: 'starting' };
  ppPrepPaint(st);
  let r;
  try { r = await ppApi('POST', '/api/peoplepacks/prepare', body); }
  catch (err) {
    if (m.closed) return;
    if (ppExportErrorPlace(err) === 'libpass') {
      st.prep = { phase: 'password' };
      ppPrepPaint(st);
      ppSetErr(m.q('#ppLibPassErr'), err.code === 'NEED_LIBRARY_PASSWORD' ? 'Type your library password.' : err.message);
      const lib = m.q('#ppLibPass');
      if (lib) lib.focus();
      return;
    }
    st.prep = { phase: err.code === 'VAULT_LOCKED' || err.status === 423 ? 'stopped' : 'error', message: err.message };
    ppPrepPaint(st);
    return;
  }
  if (m.closed || ppPrepKey(st) !== key) return;
  if (r.grant) {
    st.grant = r.grant;
    ppSetErr(m.q('#ppLibPassErr'), '');
    const lib = m.q('#ppLibPass');
    if (lib) { lib.disabled = true; lib.placeholder = 'Checked'; }
    const note = m.q('#ppLibPassNote');
    if (note) note.textContent = 'Checked. You do not need to type it again for this pack.';
  }
  if (r.needsDownload) { other.downloaded = false; ppFpPaintLines(st); return ppPrepStart(st, { skipped }); }
  if (r.ready) { st.prep = { phase: 'ready', skipped }; ppPrepPaint(st); return; }
  if (r.job && r.job.state === 'running') {
    st.prep = { phase: 'running', done: ppNum(r.job.files && r.job.files.done), total: ppNum(r.job.files && r.job.files.total), startedAt: Date.now(), jobId: r.job.id };
    ppPrepPaint(st);
    ppPrepPoll(st, r.job.id);
    return;
  }
  st.prep = { phase: 'stopped', message: (r.job && r.job.message) || 'Getting fingerprints did not start. Try again.' };
  ppPrepPaint(st);
}

/** Cancel in the progress row (and when the window closes while it runs). */
async function ppPrepCancel(st, { quiet = false } = {}) {
  if (!st.prep || st.prep.phase !== 'running') return;
  st.polling = null;
  if (!quiet) { st.prep = { phase: 'stopped', message: 'Stopped. Press Get fingerprints to go on, or go Back and choose another face model.' }; ppPrepPaint(st); }
  try { await ppApi('POST', '/api/peoplepacks/prepare/cancel', {}, { background: quiet }); } catch { /* it stops with the window anyway */ }
}

const PP_PASSWORD_CODES = ['PACK_NO_PASSWORD', 'PACK_PASSWORD_TOO_SHORT', 'PACK_PASSWORD_TOO_LONG', 'PACK_PASSWORD_BAD_CHARS'];
const PP_LIB_PASSWORD_CODES = ['NEED_LIBRARY_PASSWORD', 'WRONG_LIBRARY_PASSWORD'];

/**
 * Where an export error goes: 'libpass' (under the library password field),
 * 'pass', 'label', or 'foot'. Too many library password tries (429) go under
 * that field too, with the server's own words.
 */
function ppExportErrorPlace(err) {
  if (!err) return 'foot';
  if (PP_LIB_PASSWORD_CODES.includes(err.code) || (err.status === 429 && err.code !== 'PACK_BUSY')) return 'libpass';
  if (PP_PASSWORD_CODES.includes(err.code)) return 'pass';
  if (err.code === 'BAD_LABEL') return 'label';
  return 'foot';
}

async function ppMakeSave(st) {
  if (st.busy) return;
  const m = st.m;
  const labelEl = m.q('#ppLabel');
  const passEl = m.q('#ppPass');
  const errs = { label: m.q('#ppLabelErr'), pass: m.q('#ppPassErr'), foot: m.q('[data-pp-err-lock]'),
    ok: m.q('#ppFpOkErr'), lib: m.q('#ppLibPassErr') };
  Object.values(errs).forEach(e => ppSetErr(e, ''));
  const fpOn = ppFpOn(st);
  const okTick = m.q('[data-pp-fp-ok]');
  if (fpOn && okTick && !okTick.checked) {
    ppSetErr(errs.ok, 'Tick this to save a pack with face fingerprints, or go Back and untick Face fingerprints.');
    okTick.focus();
    return;
  }
  if (ppFpNeedsOther(st) && !(st.prep && st.prep.phase === 'ready')) {
    ppSetErr(errs.foot, 'The fingerprints are not ready yet. Wait for them, or go Back and choose another face model.');
    return;
  }
  const libEl = fpOn && !st.grant ? m.q('#ppLibPass') : null;
  if (libEl && !libEl.value) { ppSetErr(errs.lib, 'Type your library password.'); libEl.focus(); return; }
  if (!passEl.value) { ppSetErr(errs.pass, 'Type a password, or press Suggest one.'); passEl.focus(); return; }
  // Read once and emptied at once: the library password lives only in this call.
  let libraryPassword = libEl ? libEl.value : '';
  if (libEl) libEl.value = '';
  const busyLine = m.q('[data-pp-busy]');
  const buttons = m.qa('[data-pp-save], [data-pp-back], [data-pp-suggest]');
  const saveBtn = m.q('[data-pp-save]');
  st.busy = true;
  buttons.forEach(b => { b.disabled = true; });
  saveBtn.textContent = 'Saving...';
  busyLine.textContent = 'Waiting for the save window. It may be behind this window.';
  busyLine.hidden = false;
  const send = (path) => ppApi('POST', '/api/peoplepacks/export', ppExportBody(st, { label: labelEl.value, password: passEl.value, path, libraryPassword }));
  let r = null;
  let err = null;
  try {
    r = await send();
    // Off Windows with no desktop dialog: Vault's own folder browser, then the same body with path.
    if (r && r.fallback && !m.closed) {
      const p = window.vaultFsPicker ? await window.vaultFsPicker.fromReply(r, { kind: 'peoplepack' }) : null;
      r = p == null ? { canceled: true } : await send(p);
    }
  } catch (e) {
    err = e;
  }
  libraryPassword = '';
  st.busy = false;
  if (m.closed) return;
  buttons.forEach(b => { b.disabled = false; });
  saveBtn.textContent = 'Save pack as';
  busyLine.hidden = true;
  ppPrepPaint(st);
  if (err) {
    const place = ppExportErrorPlace(err);
    if (err.code === 'NEED_PREPARE') {
      // Files changed since the prepare: read what is missing, then Save again.
      st.prep = { phase: 'starting' };
      ppPrepPaint(st);
      ppPrepStart(st);
      ppSetErr(errs.foot, err.message);
      return;
    }
    if (place === 'libpass' && st.grant) {
      // The prepare's check ran out (15 minutes, or Vault locked): ask again.
      st.grant = null;
      const lib = m.q('#ppLibPass');
      if (lib) { lib.disabled = false; lib.placeholder = ''; }
    }
    if (place === 'libpass') {
      // Asked for although the candidates did not say so: show the field now.
      if (!m.q('#ppLibPass') && st.fp) { st.fp.needsLibraryPassword = true; ppMakePaintLock(st); m.q('[data-pp-fp-ok]').checked = true; }
      const lib = m.q('#ppLibPass');
      ppSetErr(m.q('#ppLibPassErr'), err.code === 'NEED_LIBRARY_PASSWORD' ? 'Type your library password.' : err.message);
      if (lib) lib.focus();
    } else if (place === 'pass') { ppSetErr(errs.pass, err.message); passEl.focus(); }
    else if (place === 'label') { ppSetErr(errs.label, err.message); labelEl.focus(); }
    else ppSetErr(errs.foot, err.message);
    return;
  }
  if (!r || r.canceled) {
    busyLine.textContent = 'Not saved. Press Save pack as when you are ready.';
    busyLine.hidden = false;
    return;
  }
  st.grant = null;   // used up by the save
  m.q('[data-pp-path]').textContent = String(r.path || '');
  m.q('[data-pp-saved]').innerHTML = ppSavedLines(r.counts || {});
  // The password is not needed on this page any more.
  passEl.value = '';
  ppMakeSetStep(st, 'done');
  shareFocus(m.q('[data-pp-panel="done"] [data-pp-close]'));
}

function ppMakeNext(st) {
  const err = st.m.q('[data-pp-err-choose]');
  if (!st.people) { ppSetErr(err, 'Your people are still loading. Try again in a moment.'); return; }
  if (!st.chosen.size && !st.allStudios) {
    ppSetErr(err, 'Choose at least one person, or pick All my studios for a pack with studios only.');
    return;
  }
  ppSetErr(err, '');
  st.m.q('[data-pp-summary]').textContent = ppMakeSummary(st);
  const key = ppPrepKey(st);
  // A new choice (people or models) needs its own prepare (and its own password check).
  if (st.prepKey !== key) { st.prep = null; st.grant = null; }
  ppMakePaintLock(st);
  ppMakeSetStep(st, 'lock');
  const pass = st.m.q('#ppPass');
  if (!pass.value) ppSuggestPassword(st, { quiet: true });
  shareFocus(st.m.q('#ppLabel'));
  if (ppFpNeedsOther(st) && !(st.prep && ['running', 'ready', 'download', 'starting'].includes(st.prep.phase))) {
    st.prep = { phase: 'starting' };
    ppPrepStart(st);
  }
  ppPrepPaint(st);
}

/** Open the Make a pack window. allStudios: start with All my studios picked (Share studios). */
function peoplepackOpenMake({ allStudios = false } = {}) {
  if (_ppMake && !_ppMake.m.closed) { shareFocus(_ppMake.m.q('[data-pp-title]')); return _ppMake; }
  const st = { step: 'choose', people: null, chosen: new Set(), q: '', filter: 'all', shown: PP_LIST_STEP,
    details: true, allStudios: !!allStudios, busy: false, loadError: '', m: null,
    // Face fingerprints: off until ticked (spec section 5); fp is the candidates' fingerprints part.
    // fpChoice: 'mine' | 'other' | 'both', set when the candidates come (ppFpDefaultChoice).
    // prep: the other model's progress row; grant: the prepare's library password check (memory only).
    fp: null, fingerprints: false, fpChoice: null, prep: null, prepKey: null, grant: null, polling: null,
    // Face pictures: off until ticked (owner, 2026-12-05).
    pictures: false };
  const close = () => {
    if (st.busy) return;
    // Closing gives the pack up: a re-read still running stops (what it read stays cached).
    if (st.prep && st.prep.phase === 'running') ppPrepCancel(st, { quiet: true });
    st.grant = null;
    st.m.close();
    if (_ppMake === st) _ppMake = null;
  };
  st.m = shareModal({ id: 'ppMakeDlg', labelledBy: 'ppMakeTitle', cls: 'pp-dlg', onEsc: close, html: ppMakeHtml(st) });
  _ppMake = st;
  const m = st.m;
  const rows = m.q('[data-pp-rows]');
  const q = m.q('[data-pp-q]');
  q.addEventListener('input', () => { st.q = q.value; st.shown = PP_LIST_STEP; ppMakePaintList(st); });
  m.box.addEventListener('change', (e) => {
    const t = e.target;
    if (t.matches('[data-pp-pick]')) {
      const id = Number(t.dataset.ppPick);
      if (t.checked) st.chosen.add(id); else st.chosen.delete(id);
      m.q('[data-pp-count]').textContent = ppChosenText(st);
      ppFpPaintLines(st);
      ppPicPaint(st);
    } else if (t.matches('[data-pp-details]')) st.details = t.checked;
    else if (t.matches('[data-pp-pictures]')) { st.pictures = t.checked; ppPicPaint(st); }
    else if (t.matches('[data-pp-studios]')) st.allStudios = t.value === 'all' && t.checked;
    else if (t.matches('[data-pp-fp-tick]')) {
      st.fingerprints = t.checked;
      const models = m.q('[data-pp-fp-models]');
      if (models) models.hidden = !ppFpOn(st);
      ppMakePaintList(st);   // "name only" on the rows follows the tick
    } else if (t.matches('[data-pp-fp-mode]') && t.checked) st.fpChoice = ['mine', 'other', 'both'].includes(t.value) ? t.value : 'mine';
    else if (t.matches('[data-pp-fp-ok]')) ppSetErr(m.q('#ppFpOkErr'), '');
  });
  m.box.addEventListener('click', (e) => {
    const t = e.target.closest('button');
    if (!t || t.disabled) return;
    if (t.matches('[data-pp-close]')) close();
    else if (t.matches('[data-pp-filter]')) { st.filter = t.dataset.ppFilter; st.shown = PP_LIST_STEP; ppMakePaintList(st); }
    else if (t.matches('[data-pp-all]')) {
      const on = t.dataset.ppAll === '1';
      for (const p of ppMakeShown(st)) { if (on) st.chosen.add(p.id); else st.chosen.delete(p.id); }
      ppMakePaintList(st);
      ppFpPaintLines(st);
      ppPicPaint(st);
    } else if (t.matches('[data-pp-more]')) {
      st.shown += PP_LIST_STEP;
      const at = rows.querySelectorAll('.pp-row').length;
      ppMakePaintList(st);
      const next = rows.querySelectorAll('.pp-row input')[at];
      if (next) next.focus();
    } else if (t.matches('[data-pp-reload]')) { rows.innerHTML = '<p class="pp-list-note">Getting your people.</p>'; ppMakeLoad(st); }
    else if (t.matches('[data-pp-next]')) ppMakeNext(st);
    else if (t.matches('[data-pp-back]')) { ppMakeSetStep(st, 'choose'); shareFocus(q); }
    else if (t.matches('[data-pp-suggest]')) ppSuggestPassword(st);
    else if (t.matches('[data-pp-copy]')) { const v = m.q('#ppPass').value; if (v) shareCopyText(v, 'Password copied'); }
    else if (t.matches('[data-pp-save]')) ppMakeSave(st);
    else if (t.matches('[data-pp-prep-go]')) ppPrepStart(st);
    else if (t.matches('[data-pp-prep-cancel]')) ppPrepCancel(st);
  });
  m.q('#ppPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); ppMakeSave(st); } });
  m.box.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.target.id !== 'ppLibPass') return;
    e.preventDefault();
    // Waiting for the password to start the re-read: Enter starts it.
    if (st.prep && st.prep.phase === 'password') ppPrepStart(st); else ppMakeSave(st);
  });
  ppMakePaintList(st);
  ppMakeLoad(st);
  shareFocus(q);
  return st;
}

/* ── Open a pack ───────────────────────────────────────────────────────── */

let _ppOpen = null;   // the open window's state, or null

/** A pack row's choice as the select's value: "new", "skip", "apart", "link:12", "use-pack-name:12". */
function ppDefaultValue(row) {
  const c = row && row.choice;
  if (!c) return 'skip';
  return c.id != null ? `${c.action}:${c.id}` : c.action;
}

function ppParseValue(v) {
  const s = String(v);
  const i = s.indexOf(':');
  return i < 0 ? { action: s } : { action: s.slice(0, i), id: Number(s.slice(i + 1)) };
}

/**
 * The choices a "Need a look" row offers: per library row it may be, the same
 * one keeping the receiver's name (and, when the names differ, the same one
 * taking the pack's name); for people, keep them apart when Vault allows a
 * new person; always skip. Studios have no "apart".
 */
function ppChoiceOptions(row, kind) {
  const person = kind === 'people';
  const cands = (row && row.candidates) || [];
  const many = cands.length > 1;
  const opts = [];
  for (const c of cands) {
    const who = many ? `Same as ${c.name}` : (person ? 'Same person' : 'Same studio');
    if (c.name === row.name) { opts.push({ value: `link:${c.id}`, label: who }); continue; }
    opts.push({ value: `link:${c.id}`, label: `${who}, keep my name` });
    opts.push({ value: `use-pack-name:${c.id}`, label: `${who}, use the pack's name` });
  }
  if (person && row.canAddNew) opts.push({ value: 'apart', label: 'Keep them apart' });
  opts.push({ value: 'skip', label: person ? 'Skip this person' : 'Skip this studio' });
  return opts;
}

/** Why a row needs a look, in plain words. */
function ppWhyLine(row, kind) {
  const c = (row && row.candidates) || [];
  const person = kind === 'people';
  if (person && row.reason) {
    // Faces were compared (stage 2): say what the faces said.
    const fm = row.faceMatch;
    const byId = (id) => c.find(x => x.id === id);
    const same = c.find(x => x.why === 'name') || c[0];
    const hid = (x) => (x && x.hidden ? ' (hidden in Faces)' : '');
    if (row.reason === 'same-face' && fm) return `Same face as your person "${fm.name}"${hid(byId(fm.id))}`;
    if (row.reason === 'faces-disagree' && same) return `You have a "${same.name}" too, but the faces do not match${hid(same)}`;
    if (row.reason === 'face-elsewhere' && fm) {
      return same && same.id !== fm.id
        ? `You have a "${same.name}" too${hid(same)}, but this face looks like your person "${fm.name}"${hid(byId(fm.id))}`
        : `This face looks like your person "${fm.name}"${hid(byId(fm.id))}`;
    }
  }
  if (!c.length) return '';
  if (c.length > 1) {
    const names = c.slice(0, 3).map(x => `"${x.name}"`).join(', ');
    return `Could be ${c.length} ${person ? 'people' : 'studios'} you have: ${names}${c.length > 3 ? ' and more' : ''}`;
  }
  const one = c[0];
  const yours = person ? 'your person' : 'your studio';
  const hidden = person && one.hidden ? ' (hidden in Faces)' : '';
  if (one.why === 'their-alias') return `"${row.name}" is another name of ${yours} "${one.name}"${hidden}`;
  if (one.why === 'pack-alias') return `The pack lists "${one.name}" as another name of "${row.name}"${hidden}`;
  return `You have a "${one.name}" too${hidden}`;
}

/** Studios each pack person belongs to, by pack index. */
function ppMemberCounts(preview) {
  const out = new Map();
  for (const m of (preview && preview.memberships) || []) out.set(m.person, (out.get(m.person) || 0) + 1);
  return out;
}

/** "1 other name, 2 studios, 3 links, 2009 to 2017" for a pack row. */
function ppRowFacts(row, studios = 0) {
  const parts = [];
  if (row.aliases && row.aliases.length) parts.push(ppPlural(row.aliases.length, 'other name', 'other names'));
  if (studios) parts.push(ppPlural(studios, 'studio', 'studios'));
  if (row.urls && row.urls.length) parts.push(ppPlural(row.urls.length, 'link', 'links'));
  const y = ppYears(row.yearStart, row.yearEnd);
  if (y) parts.push(y);
  return parts.join(', ');
}

/** A new person's small line: their facts, "fingerprints", and how many unnamed people they look like. */
function ppNewPersonLine(row, studios = 0) {
  let s = ppRowFacts(row, studios);
  const fp = row.fingerprint && Array.isArray(row.fingerprint.models) && row.fingerprint.models.length;
  if (fp) s = s ? `${s}, fingerprints` : 'Fingerprints';
  const n = ppNum(row.looksLike && row.looksLike.count);
  if (n > 0) s = `${s ? `${s}. ` : ''}Looks like ${n.toLocaleString()} of your unnamed people`;
  return s;
}

/** The models a pack has fingerprints for, as names ("Standard and Best"), from its people rows. */
function ppPackModels(preview) {
  const set = new Set();
  for (const r of (preview && preview.people) || []) for (const mdl of (r.fingerprint && r.fingerprint.models) || []) set.add(mdl);
  const names = [...set].map(c => PP_MODEL_NAMES[c]).filter(Boolean).sort((a, b) => (a === 'Standard' ? -1 : b === 'Standard' ? 1 : 0));
  return names.join(' and ');
}

/**
 * The look step's fingerprint lines: what the pack has and which this Vault
 * uses, or why faces were not compared (faces.note), and "partly compared".
 * @returns {{ main: string, partial: string }} plain text ('' when nothing to say)
 */
function ppFpLookText(preview) {
  const c = (preview && preview.counts && preview.counts.fingerprints) || {};
  const faces = (preview && preview.faces) || {};
  if (!ppNum(c.inPack)) return { main: '', partial: '' };
  const models = ppPackModels(preview);
  let main = `The pack has face fingerprints for ${ppPlural(c.people, 'person', 'people')}${models ? `, for the ${models} face model${models.includes(' and ') ? 's' : ''}` : ''}.`;
  if (faces.note) main += ` ${faces.note}`;
  else if (faces.model && ppNum(c.forMyModel)) {
    const mine = ppModelName(faces.model);
    const others = ppNum(c.inPack) > ppNum(c.forMyModel);
    main += others
      ? ` Your Vault uses ${mine}, so those are the ones it will use. The others are kept in case you switch model.`
      : ` Your Vault uses ${mine} too, so it can use them.`;
  }
  const partial = faces.partial ? 'Partly compared: Vault stopped comparing faces at its time limit. Faces it did not reach are still checked after you add the pack.' : '';
  return { main, partial };
}

/** A fold with what the pack says about one row. Links are text, never anchors. */
function ppDetailsHtml(row) {
  const items = [];
  if (row.aliases && row.aliases.length) items.push(`<dt>Other names</dt><dd>${row.aliases.map(ppEsc).join(', ')}</dd>`);
  if (row.urls && row.urls.length) items.push(`<dt>Links</dt><dd>${row.urls.map(u => `<span class="pp-link">${ppEsc(u)}</span>`).join('')}</dd>`);
  if (row.born) items.push(`<dt>Born</dt><dd>${ppEsc(row.born)}</dd>`);
  const y = ppYears(row.yearStart, row.yearEnd);
  if (y) items.push(`<dt>Active</dt><dd>${ppEsc(y)}</dd>`);
  if (row.description) items.push(`<dt>Description</dt><dd class="pp-desc">${ppEsc(row.description)}</dd>`);
  if (!items.length) return '';
  return `<details class="pp-more"><summary>What the pack says</summary><dl>${items.join('')}</dl></details>`;
}

/**
 * The choices to send with Add to my library, from the preview and what was
 * picked on the page (values: { people: Map, studios: Map } of pack index to
 * a select value). A value the row does not offer falls back to its default.
 */
function ppBuildChoices(preview, values = {}) {
  const out = { people: {}, studios: {} };
  for (const kind of ['people', 'studios']) {
    const picked = values[kind] || new Map();
    for (const row of (preview && preview[kind]) || []) {
      const def = ppDefaultValue(row);
      let v = picked.has(row.index) ? picked.get(row.index) : def;
      const ok = v === def
        || (row.status === 'new' && v === 'skip')
        || (row.status === 'look' && ppChoiceOptions(row, kind).some(o => o.value === v));
      if (!ok) v = def;
      out[kind][row.index] = ppParseValue(v);
    }
  }
  return out;
}

/** The choices for Add to my library: the rows' choices, and whether to keep the fingerprints (default yes). */
function ppApplyChoices(st) {
  return { ...ppBuildChoices(st.preview, st.values), keepFingerprints: st.keepFp !== false, keepPictures: st.keepPic !== false,
    nameSureMatches: ppNameSureWhyNot(st) === '' && st.nameSure !== false };
}

/* NAME SURE MATCHES (owner, 2026-12-05; lib/faces/pack-auto.js). On by
   default. With it on, a fingerprint that passed Check fingerprints names a
   face by itself only at the bar Vault uses for its own faces; weaker
   matches stay questions. Undo per pack in the Settings card. */
const PP_NS_LINE = 'A face is named by itself only when the match is as strong as Vault needs for your own faces. Weaker matches are still asked. You can undo these later in Settings, Private sharing.';

/** Why the tick cannot be used for this pack now ('' when it can). */
function ppNameSureWhyNot(st) {
  const pv = (st && st.preview) || {};
  const c = (pv.counts && pv.counts.fingerprints) || {};
  // Only when this Vault's face model is known and the pack has none for it.
  // Face search off or no model yet: the choice is kept and works once the
  // fingerprints are checked (the look step's note says why they were not compared).
  if (!ppNum(c.inPack) || (pv.faces && pv.faces.model && !ppNum(c.forMyModel))) {
    return 'This pack has no face fingerprints for the face model your Vault uses, so it cannot name anyone.';
  }
  if (st.keepFp === false) return 'Keep the face fingerprints to use this.';
  return '';
}

/** The "Name sure matches for me" tick: on by default, off and greyed with a reason when it cannot work. */
function ppNameSureTickHtml(st) {
  const why = ppNameSureWhyNot(st);
  const on = !why && st.nameSure !== false;
  return `<label class="share-tick pp-ns-tick${why ? ' is-disabled' : ''}"><input type="checkbox" data-pp-namesure${on ? ' checked' : ''}${why ? ' disabled' : ''} aria-describedby="ppNsLine${why ? ' ppNsWhy' : ''}"><span>Name sure matches for me<small id="ppNsLine">${ppEsc(PP_NS_LINE)}</small>${why ? `<small class="pp-ns-why" id="ppNsWhy">${ppEsc(why)}</small>` : ''}</span></label>`;
}

/** What "You already have" would gain: other names, links and empty details filled. */
function ppHaveAdds(rows) {
  const t = { aliases: 0, urls: 0, fields: 0 };
  for (const r of rows) {
    const c = (r.candidates || [])[0];
    const a = c && c.adds;
    if (!a) continue;
    t.aliases += (a.aliases || []).length;
    t.urls += (a.urls || []).length;
    t.fields += Object.keys(a.fields || {}).length;
  }
  return t;
}

function ppHaveText(rows, { compared = false } = {}) {
  const t = ppHaveAdds(rows);
  const parts = [];
  if (t.aliases) parts.push(ppPlural(t.aliases, 'other name', 'other names'));
  if (t.urls) parts.push(ppPlural(t.urls, 'link', 'links'));
  if (t.fields) parts.push(ppPlural(t.fields, 'empty detail', 'empty details'));
  if (rows.some(r => r.fingerprint && r.fingerprint.models && r.fingerprint.models.length)) parts.push('their face fingerprints');
  const adds = parts.length
    ? `The pack only adds what you do not have: ${parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0]}.`
    : 'The pack has nothing to add to them.';
  const same = compared ? 'Same name, and the face matches where both have one.' : 'Same name.';
  return `${same} Your names, links, descriptions and notes stay exactly as they are. ${adds}`;
}

/** The result lines after Add to my library. */
function ppAppliedLines(counts = {}) {
  const p = counts.people || {};
  const s = counts.studios || {};
  const lines = [];
  lines.push(`<li><b>${ppNum(p.added).toLocaleString()}</b> new ${ppNum(p.added) === 1 ? 'person' : 'people'}</li>`);
  if (ppNum(p.linked)) {
    lines.push(`<li><b>${ppNum(p.linked).toLocaleString()}</b> ${ppNum(p.linked) === 1 ? 'person' : 'people'} you already had. Nothing of yours was replaced.</li>`);
  }
  if (ppNum(p.renamed)) lines.push(`<li>${ppEsc(`${ppPlural(p.renamed, 'person', 'people')} took the pack's name, as you chose`)}</li>`);
  lines.push(`<li><b>${ppNum(s.added).toLocaleString()}</b> new ${ppNum(s.added) === 1 ? 'studio' : 'studios'}, ${ppNum(s.linked).toLocaleString()} you already had</li>`);
  const filled = [];
  if (ppNum(counts.aliases)) filled.push(ppPlural(counts.aliases, 'other name', 'other names'));
  if (ppNum(counts.links)) filled.push(ppPlural(counts.links, 'link', 'links'));
  if (ppNum(counts.fields)) filled.push(ppPlural(counts.fields, 'empty detail', 'empty details'));
  if (filled.length) lines.push(`<li>${ppEsc(`${filled.join(', ')} added where they were missing`)}</li>`);
  if (ppNum(counts.memberships)) lines.push(`<li><b>${ppNum(counts.memberships).toLocaleString()}</b> ${ppNum(counts.memberships) === 1 ? 'studio membership' : 'studio memberships'}</li>`);
  const fp = ppNum(counts.fingerprints);
  if (fp) lines.push(`<li><b>${fp.toLocaleString()}</b> ${fp === 1 ? 'face fingerprint' : 'face fingerprints'}, kept apart from the faces Vault found in your own files</li>`);
  const pics = ppNum(counts.pictures);
  if (pics) lines.push(`<li><b>${pics.toLocaleString()}</b> ${pics === 1 ? 'face picture' : 'face pictures'}, for people who have no face of their own yet</li>`);
  // Adding checks nothing: the fingerprints wait for Check fingerprints (the block under this list).
  const skipped = ppNum(p.skipped) + ppNum(s.skipped);
  if (skipped) lines.push(`<li>${ppEsc(`${skipped.toLocaleString()} skipped, as you chose`)}</li>`);
  return lines.join('');
}

/**
 * Whether the added step offers "Answer in Faces": a fingerprint check has
 * finished and there are questions it could have made, face search is on
 * and the Faces tab is shown. check: GET /api/peoplepacks/fingerprints/check.
 */
function ppCanAnswerInFaces(check) {
  if (!check || check.running || !check.last || !check.last.finished || !(ppNum(check.questions) > 0)) return false;
  if (typeof facesReady !== 'function' || !facesReady()) return false;
  return !(typeof vaultTabHidden === 'function' && vaultTabHidden('faces'));
}

/** Close the window and open the "Same person?" questions in Faces, the way the Faces tab's Review all does. */
async function ppAnswerInFaces(st) {
  if (typeof vaultTabBlocked === 'function' && vaultTabBlocked('faces')) return;
  st.close();
  if (typeof window.vaultCloseSettings === 'function') window.vaultCloseSettings();
  if (typeof ftOnTab === 'function' && ftOnTab()) {
    if (typeof FT !== 'undefined' && FT.mode === 'studios' && typeof ftSetMode === 'function') ftSetMode('people');
    else if (typeof FT !== 'undefined' && FT.personId != null && typeof ftClosePerson === 'function') ftClosePerson();
  } else if (typeof switchTab === 'function') switchTab('faces');
  // The sorting job scores the pack's people in the background: questions may take a moment.
  let r = null;
  try { r = await ppApi('GET', '/api/faces/review?limit=1', undefined, { background: true }); } catch { /* the strip shows them when they come */ }
  if (!r || !ppNum(r.total)) {
    ppToast('No questions yet. They show up at the top of Faces, under Same person?, as Vault compares the faces.');
    return;
  }
  if (typeof facesPairsReviewOpen === 'function') facesPairsReviewOpen(null);
  else if (typeof ftOpenReview === 'function') ftOpenReview();
}

function ppOpenHtml() {
  return `
    ${ppHeadHtml('ppOpenTitle', 'Open a people pack', ['Open', 'Look', 'Add'], 0)}
    <div class="pp-panel" data-pp-panel="open">
      <div class="share-box pp-file">
        <div class="pp-file-text">
          <div class="pp-file-name" data-pp-fname>No file chosen yet</div>
          <div class="share-mut share-small" data-pp-fsize>A people pack ends in ${PP_EXT}.</div>
        </div>
        <button type="button" class="vault-btn" data-pp-choose>Choose a file</button>
        <input type="file" accept="${PP_EXT}" data-pp-file hidden tabindex="-1" aria-hidden="true">
      </div>
      <div class="pp-field-err" id="ppFileErr" role="alert" hidden></div>
      <div class="vault-field">
        <label class="vault-label" for="ppOpenPass">Password for this pack</label>
        <div class="share-pw-row">
          <input type="password" id="ppOpenPass" class="vault-input share-mono" autocomplete="off" spellcheck="false" autocapitalize="off"
                 maxlength="${PP_PASSWORD_MAX}" aria-describedby="ppOpenPassErr ppOpenPassNote" data-1p-ignore data-lpignore="true" data-bwignore data-form-type="other">
          <button type="button" class="vault-btn" data-sh-show="ppOpenPass" aria-pressed="false">Show</button>
        </div>
        <div class="pp-field-err" id="ppOpenPassErr" data-pp-for="ppOpenPass" role="alert" hidden></div>
        <div class="vault-field-note" id="ppOpenPassNote">This is the password the two of you agreed on, not your library password.</div>
      </div>
      <p class="share-box">A pack comes from another person. Vault reads only plain facts from it (names, links, numbers), shows you everything first, and adds nothing until you say so. You can take a pack out again later.</p>
      <p class="share-mut share-small" data-pp-busy aria-live="polite" hidden></p>
      <div class="vault-modal-actions">
        <button type="button" class="vault-btn" data-pp-close>Cancel</button>
        <button type="button" class="vault-btn vault-btn-primary" data-pp-open>Open</button>
      </div>
    </div>
    <div class="pp-panel" data-pp-panel="look" hidden>
      <div data-pp-look></div>
      <div class="vault-modal-err" role="alert" data-pp-err-look hidden></div>
      <div class="vault-modal-actions pp-actions-split">
        <p class="share-mut share-small pp-foot-note">You can take this pack out again in Settings, Private sharing.</p>
        <button type="button" class="vault-btn" data-pp-close>Cancel</button>
        <button type="button" class="vault-btn vault-btn-primary" data-pp-apply>Add to my library</button>
      </div>
    </div>
    <div class="pp-panel" data-pp-panel="done" hidden>
      <div class="share-box"><ul class="pp-result" data-pp-applied></ul></div>
      <div class="share-box pp-fpc" data-pp-fpc-host="done" hidden></div>
      <p class="vault-modal-hint" data-pp-fpc-where hidden>${ppEsc(PP_FPC_WHERE)}</p>
      <p class="vault-modal-hint" data-pp-faces-note hidden>After you run Check fingerprints, matches wait for you in Faces as "Same person?" questions. From then on, new files are checked against these people as Vault finds faces in them.</p>
      <p class="vault-modal-hint" data-pp-done-note>Changed your mind? Undo takes out everything this pack added. Later you can do the same in Settings, Private sharing, under Packs you added.</p>
      <div class="vault-modal-actions pp-actions-split">
        <button type="button" class="vault-btn" data-pp-undo>Undo</button>
        <span class="share-sp"></span>
        <button type="button" class="vault-btn" data-pp-close>Close</button>
        <button type="button" class="vault-btn vault-btn-primary" data-pp-answer hidden>Answer in Faces</button>
      </div>
    </div>`;
}

/** A row's picture from the pack (people only; a server-issued URL), else the initials badge. */
function ppRowAvatar(row, kind) {
  const pic = kind === 'people' && row.picture === true ? ppPicHtml(row.pictureUrl) : '';
  return pic || `<span class="pp-av${kind === 'studios' ? ' pp-av-studio' : ''}" aria-hidden="true">${ppEsc(ppInitials(row.name))}</span>`;
}

function ppLookRowHtml(row, kind, st) {
  const v = st.values[kind].get(row.index) ?? ppDefaultValue(row);
  const opts = ppChoiceOptions(row, kind).map(o =>
    `<option value="${ppEsc(o.value)}"${o.value === v ? ' selected' : ''}>${ppEsc(o.label)}</option>`).join('');
  const what = kind === 'people' ? 'person' : 'studio';
  return `
    <div class="pp-row pp-look">
      ${ppRowAvatar(row, kind)}
      <div class="pp-row-text">
        <span class="pp-name">${ppEsc(row.name)}${kind === 'studios' ? ' <span class="pp-tag">Studio</span>' : ''}</span>
        <small>${ppEsc(ppWhyLine(row, kind))}</small>
        ${ppDetailsHtml(row)}
      </div>
      <label class="pp-sel"><span class="share-sr">${ppEsc(`What to do with the ${what} ${row.name}`)}</span>
        <select class="vault-input share-sel" data-pp-choice="${kind}:${ppNum(row.index)}">${opts}</select></label>
    </div>`;
}

function ppNewRowHtml(row, kind, st) {
  const v = st.values[kind].get(row.index) ?? ppDefaultValue(row);
  const facts = kind === 'people' ? ppNewPersonLine(row, st.members.get(row.index) || 0) : ppRowFacts(row, 0);
  return `
    <div class="pp-row pp-new">
      <label class="pp-row-pick">
        <input type="checkbox" data-pp-tick="${kind}:${ppNum(row.index)}"${v === 'skip' ? '' : ' checked'}>
        ${ppRowAvatar(row, kind)}
        <span class="pp-row-text"><span class="pp-name">${ppEsc(row.name)}</span>${facts ? `<small>${ppEsc(facts)}</small>` : ''}</span>
      </label>
      ${ppDetailsHtml(row)}
    </div>`;
}

function ppHaveRowHtml(row) {
  const c = (row.candidates || [])[0];
  return `
    <div class="pp-row pp-have">
      <span class="pp-av pp-av-studio" aria-hidden="true">${ppEsc(ppInitials(row.name))}</span>
      <span class="pp-row-text"><span class="pp-name">${ppEsc(row.name)}</span>${c && c.name !== row.name ? `<small>${ppEsc(`Your studio "${c.name}"`)}</small>` : ''}</span>
    </div>`;
}

/** One capped list: its rows so far and a Show more button. */
function ppCappedHtml(list, key, st, rowHtml) {
  const shown = st.shown[key] || PP_LIST_STEP;
  return list.slice(0, shown).map(rowHtml).join('') + ppMoreButtonHtml(`data-pp-showmore="${key}"`, Math.min(shown, list.length), list.length);
}

/** Step 2: everything the pack would do, from the preview. */
function ppLookHtml(st) {
  const pv = st.preview;
  const people = pv.people || [];
  const studios = pv.studios || [];
  const look = [...people.filter(r => r.status === 'look').map(r => ['people', r]), ...studios.filter(r => r.status === 'look').map(r => ['studios', r])];
  const have = people.filter(r => r.status === 'have');
  const fresh = people.filter(r => r.status === 'new');
  const sNew = studios.filter(r => r.status === 'new');
  const sHave = studios.filter(r => r.status === 'have');
  const sub = [ppPlural(people.length, 'person', 'people'), ppPlural(studios.length, 'studio', 'studios')].join(', ');
  const fpText = ppFpLookText(pv);
  const unnamed = ppNum(pv.counts && pv.counts.looksLikeUnnamed);
  let h = `<p class="vault-modal-hint">${ppEsc(sub)}.</p>
    ${fpText.main ? `<p class="share-mut share-small pp-fp-line" data-pp-fpline>${ppEsc(fpText.main)}</p>` : ''}
    ${fpText.partial ? `<p class="share-mut share-small pp-fp-line" data-pp-partial>${ppEsc(fpText.partial)}</p>` : ''}
    <div class="pp-tiles">
      <div><b>${fresh.length.toLocaleString()}</b><span>new people</span></div>
      <div><b>${have.length.toLocaleString()}</b><span>you already have</span></div>
      <div><b>${look.length.toLocaleString()}</b><span>need a look</span></div>
      ${unnamed > 0 ? `<div><b>${unnamed.toLocaleString()}</b><span>of your unnamed people look like someone here</span></div>` : ''}
    </div>`;

  if (look.length) {
    h += `<div class="pp-sec-head"><h4>Need a look (${look.length.toLocaleString()})</h4><p class="share-mut share-small">Nothing here is changed until you choose.</p></div>
      <div class="pp-list pp-list-open" data-pp-sec="look">${ppCappedHtml(look, 'look', st, ([k, r]) => ppLookRowHtml(r, k, st))}</div>`;
  }
  if (have.length) {
    h += `<div class="pp-sec-head"><h4>You already have (${have.length.toLocaleString()})</h4></div>
      <p class="share-mut share-small">${ppEsc(ppHaveText(have, { compared: !!(pv.faces && pv.faces.compared) }))}</p>`;
  }
  if (fresh.length) {
    h += `<div class="pp-sec-head"><h4>New people (${fresh.length.toLocaleString()})</h4><p class="share-mut share-small">All chosen. Untick anyone you do not want.</p></div>
      <div class="pp-allnone">
        <button type="button" class="share-link-btn" data-pp-tickall="people:1">Choose all</button>
        <button type="button" class="share-link-btn" data-pp-tickall="people:0">Choose none</button>
      </div>
      <div class="pp-list pp-list-open" data-pp-sec="new">${ppCappedHtml(fresh, 'new', st, r => ppNewRowHtml(r, 'people', st))}</div>`;
  }
  if (studios.length) {
    const sLook = studios.length - sNew.length - sHave.length;
    let line = `${sNew.length.toLocaleString()} new, ${sHave.length.toLocaleString()} you already have.`;
    if (sHave.length) line += ` For ${sHave.length === 1 ? 'that one' : `those ${sHave.length.toLocaleString()}`}, only missing other names and links are added.`;
    if (sLook) line += ` ${ppPlural(sLook, 'studio needs', 'studios need')} a look, above.`;
    h += `<div class="pp-sec-head"><h4>Studios (${studios.length.toLocaleString()})</h4></div>
      <p class="share-mut share-small">${ppEsc(line)}</p>`;
    if (sNew.length || sHave.length) {
      h += `<details class="pp-fold" data-pp-studiofold><summary>Show the studios</summary>
        ${sNew.length ? `<div class="pp-sec-head"><h5>New studios (${sNew.length.toLocaleString()})</h5></div>
        <div class="pp-allnone">
          <button type="button" class="share-link-btn" data-pp-tickall="studios:1">Choose all</button>
          <button type="button" class="share-link-btn" data-pp-tickall="studios:0">Choose none</button>
        </div>
        <div class="pp-list pp-list-open" data-pp-sec="snew">${ppCappedHtml(sNew, 'snew', st, r => ppNewRowHtml(r, 'studios', st))}</div>` : ''}
        ${sHave.length ? `<div class="pp-sec-head"><h5>Studios you already have (${sHave.length.toLocaleString()})</h5></div>
        <div class="pp-list pp-list-open" data-pp-sec="shave">${ppCappedHtml(sHave, 'shave', st, r => ppHaveRowHtml(r))}</div>` : ''}
      </details>`;
    }
  }
  if (pv.memberships && pv.memberships.length) {
    h += '<p class="share-mut share-small">The pack also says who belongs to which studio. Those memberships are added for the people and studios you keep.</p>';
  }
  if (ppNum(pv.counts && pv.counts.fingerprints && pv.counts.fingerprints.inPack)) {
    // Keep them (questions), and "Name sure matches" (owner, 2026-12-05: on by default).
    h += `<div class="share-box pp-opts">
        <label class="share-tick"><input type="checkbox" data-pp-keepfp${st.keepFp === false ? '' : ' checked'}><span>Keep the face fingerprints from this pack<small>Matches show up in Faces as Same person? questions, unless you let Vault name the sure ones below.</small></span></label>
        <div data-pp-nshost>${ppNameSureTickHtml(st)}</div>
      </div>`;
  }
  if (ppNum(pv.counts && pv.counts.pictures && pv.counts.pictures.inPack)) {
    h += `<div class="share-box pp-opts">
        <label class="share-tick"><input type="checkbox" data-pp-keeppic${st.keepPic === false ? '' : ' checked'}><span>Keep the face pictures from this pack<small>Used only for people who have no face of their own yet.</small></span></label>
      </div>`;
  }
  return h;
}

function ppOpenSetStep(st, step) {
  st.step = step;
  const m = st.m;
  m.qa('[data-pp-panel]').forEach((p) => { p.hidden = p.dataset.ppPanel !== step; });
  const i = { open: 0, look: 1, done: 2 }[step];
  m.q('[data-pp-steps]').innerHTML = ppSteps(['Open', 'Look', 'Add'], i);
  const title = step === 'open' ? 'Open a people pack'
    : step === 'look' ? ((st.preview && st.preview.label) || 'People pack')
      : (st.applied && st.applied.packId == null ? 'Nothing to add' : 'Added to your library');
  m.q('[data-pp-title]').textContent = title;
}

function ppOpenPaintFile(st) {
  const m = st.m;
  m.q('[data-pp-fname]').textContent = st.file ? st.file.name : 'No file chosen yet';
  m.q('[data-pp-fsize]').textContent = st.file ? ppSize(st.file.size) : `A people pack ends in ${PP_EXT}.`;
  m.q('[data-pp-choose]').textContent = st.file ? 'Choose another file' : 'Choose a file';
}

function ppOpenFilePicked(st, file) {
  const m = st.m;
  ppSetErr(m.q('#ppFileErr'), '');
  ppSetErr(m.q('#ppOpenPassErr'), '');
  // A new file replaces the one held on the server.
  if (st.token) { ppApi('POST', '/api/peoplepacks/import/cancel', { token: st.token }).catch(() => {}); st.token = null; }
  st.file = null;
  if (file && file.size > PP_FILE_MAX) ppSetErr(m.q('#ppFileErr'), 'That file is too big for a people pack (256 MB at most).');
  else if (file && !file.size) ppSetErr(m.q('#ppFileErr'), 'That file is empty.');
  else st.file = file || null;
  ppOpenPaintFile(st);
  if (st.file) shareFocus(m.q('#ppOpenPass'));
}

const PP_FILE_CODES = ['PACK_NOT_A_PACK', 'PACK_TOO_BIG', 'PACK_UNSUPPORTED', 'PACK_DAMAGED', 'PACK_INVALID', 'PACK_EMPTY'];

async function ppOpenGo(st) {
  if (st.busy) return;
  const m = st.m;
  const pass = m.q('#ppOpenPass');
  const fileErr = m.q('#ppFileErr');
  const passErr = m.q('#ppOpenPassErr');
  ppSetErr(fileErr, '');
  ppSetErr(passErr, '');
  if (!st.file) { ppSetErr(fileErr, 'Choose the pack file first.'); shareFocus(m.q('[data-pp-choose]')); return; }
  if (!pass.value) { ppSetErr(passErr, 'Type the password for this pack.'); pass.focus(); return; }
  const busy = m.q('[data-pp-busy]');
  const buttons = m.qa('[data-pp-open], [data-pp-choose]');
  st.busy = true;
  buttons.forEach(b => { b.disabled = true; });
  busy.hidden = false;
  let err = null;
  try {
    if (!st.token) {
      busy.textContent = 'Reading the file.';
      const up = await ppApi('POST', '/api/peoplepacks/import/upload', st.file, { raw: true });
      st.token = up.token;
    }
    busy.textContent = 'Unlocking the pack. This takes a moment.';
    const r = await ppApi('POST', '/api/peoplepacks/import/open', { token: st.token, password: pass.value });
    if (!m.closed) {
      st.preview = r.preview;
      st.token = r.token || st.token;
    }
  } catch (e) {
    err = e;
  }
  st.busy = false;
  if (m.closed) return;
  buttons.forEach(b => { b.disabled = false; });
  busy.hidden = true;
  if (err) {
    if (err.code === 'PACK_EXPIRED' || err.code === 'ALREADY_OPEN') {
      st.token = null;
      st.file = null;
      ppOpenPaintFile(st);
      ppSetErr(fileErr, err.code === 'PACK_EXPIRED' ? err.message : 'Choose the file again.');
      shareFocus(m.q('[data-pp-choose]'));
    } else if (err.code === 'PACK_BAD_PASSWORD_OR_DAMAGED') {
      // The file stays on the server: another password can be tried at once.
      ppSetErr(passErr, `${err.message} Check the password with the person who made the pack.`);
      pass.focus();
      pass.select();
    } else if (PP_PASSWORD_CODES.includes(err.code)) {
      ppSetErr(passErr, err.message);
      pass.focus();
    } else {
      if (PP_FILE_CODES.includes(err.code)) { st.token = null; st.file = null; ppOpenPaintFile(st); }
      ppSetErr(fileErr, err.message);
    }
    return;
  }
  // The password is not needed on this page any more.
  pass.value = '';
  ppLookStart(st);
}

function ppLookStart(st) {
  st.values = { people: new Map(), studios: new Map() };
  st.keepFp = true;
  st.keepPic = true;
  st.nameSure = true;
  st.shown = {};
  st.members = ppMemberCounts(st.preview);
  st.m.q('[data-pp-look]').innerHTML = ppLookHtml(st);
  ppOpenSetStep(st, 'look');
  shareFocus(st.m.q('[data-pp-panel="look"] select') || st.m.q('[data-pp-apply]'));
}

/** Draw one capped list again (Show more, Choose all) and keep the others. */
function ppRepaintSection(st, key) {
  const host = st.m.q(`[data-pp-sec="${key}"]`);
  if (!host) return;
  const pv = st.preview;
  const people = pv.people || [];
  const studios = pv.studios || [];
  const lists = {
    look: () => [...people.filter(r => r.status === 'look').map(r => ['people', r]), ...studios.filter(r => r.status === 'look').map(r => ['studios', r])],
    new: () => people.filter(r => r.status === 'new'),
    snew: () => studios.filter(r => r.status === 'new'),
    shave: () => studios.filter(r => r.status === 'have'),
  };
  const rowHtml = {
    look: ([k, r]) => ppLookRowHtml(r, k, st),
    new: r => ppNewRowHtml(r, 'people', st),
    snew: r => ppNewRowHtml(r, 'studios', st),
    shave: r => ppHaveRowHtml(r),
  };
  host.innerHTML = ppCappedHtml(lists[key](), key, st, rowHtml[key]);
}

async function ppApplyGo(st) {
  if (st.busy) return;
  const m = st.m;
  const err = m.q('[data-pp-err-look]');
  ppSetErr(err, '');
  const btn = m.q('[data-pp-apply]');
  st.busy = true;
  btn.disabled = true;
  btn.textContent = 'Adding...';
  let r = null, e = null;
  try {
    r = await ppApi('POST', '/api/peoplepacks/import/apply', { token: st.token, choices: ppApplyChoices(st) });
  } catch (x) { e = x; }
  st.busy = false;
  if (m.closed) return;
  btn.disabled = false;
  btn.textContent = 'Add to my library';
  if (e) {
    if (e.code === 'PACK_EXPIRED' || e.code === 'NOT_OPEN') {
      st.token = null;
      st.file = null;
      st.preview = null;
      ppOpenPaintFile(st);
      ppOpenSetStep(st, 'open');
      ppSetErr(m.q('#ppFileErr'), e.code === 'PACK_EXPIRED' ? e.message : 'Open the pack again.');
      shareFocus(m.q('[data-pp-choose]'));
    } else ppSetErr(err, e.message);
    return;
  }
  st.token = null;   // the server dropped it
  st.applied = r;
  m.q('[data-pp-faces-note]').textContent = r.nameSure
    ? 'After you run Check fingerprints, sure matches are named by themselves and other matches wait for you in Faces as "Same person?" questions. From then on, new files are checked against these people as Vault finds faces in them.'
    : 'After you run Check fingerprints, matches wait for you in Faces as "Same person?" questions. From then on, new files are checked against these people as Vault finds faces in them.';
  m.q('[data-pp-applied]').innerHTML = r.packId == null
    ? '<li>Nothing was added. Your library already has everything in this pack, or you skipped the rest.</li>'
    : ppAppliedLines(r.counts || {});
  m.q('[data-pp-undo]').hidden = r.packId == null;
  m.q('[data-pp-done-note]').hidden = r.packId == null;
  // Nothing was compared: the fingerprints wait for Check fingerprints now or later.
  const waiting = r.packId != null ? ppNum(r.counts && r.counts.fingerprintsWaiting) : 0;
  const host = m.q('[data-pp-fpc-host="done"]');
  host.hidden = !waiting;
  host.dataset.later = '';
  m.q('[data-pp-fpc-where]').hidden = !waiting;
  if (waiting) { _ppFpc = { waiting, running: false, paused: null, done: 0, total: 0, last: null, questions: 0 }; _ppFpcErr = ''; }
  const closeBtn = m.q('[data-pp-panel="done"] [data-pp-close]');
  ppDoneAnswer(st);
  ppOpenSetStep(st, 'done');
  ppFpcPaint();
  shareFocus(waiting ? (host.querySelector('[data-pp-fpc="start"]') || closeBtn) : closeBtn);
  ppRefreshList();
  ppAfterLibraryChange();
}

/** The added step's Answer in Faces: only once a check finished and made questions. */
function ppDoneAnswer(st) {
  if (!st || !st.m || st.m.closed || st.step === 'open' || st.step === 'look') return;
  const m = st.m;
  const answer = !!(st.applied && st.applied.packId != null) && ppCanAnswerInFaces(_ppFpc);
  const btn = m.q('[data-pp-answer]');
  if (!btn) return;
  const was = !btn.hidden;
  btn.hidden = !answer;
  m.q('[data-pp-faces-note]').hidden = !answer;
  // One primary button: Answer in Faces, else Check fingerprints now while it is offered, else Close.
  const checkOffered = !!m.q('[data-pp-fpc-host="done"]:not([hidden]) [data-pp-fpc="start"]');
  m.q('[data-pp-panel="done"] [data-pp-close]').classList.toggle('vault-btn-primary', !answer && !checkOffered);
  if (answer && !was && (!document.activeElement || document.activeElement === document.body)) shareFocus(btn);
}

async function ppUndoGo(st) {
  if (st.busy || !st.applied || st.applied.packId == null) return;
  st.busy = true;
  const ok = await ppConfirmTakeOut(st.applied.packId, st.applied.label);
  st.busy = false;
  if (ok && !st.m.closed) st.close();
}

/** Open the Open a pack window. */
function peoplepackOpenImport() {
  if (_ppOpen && !_ppOpen.m.closed) { shareFocus(_ppOpen.m.q('[data-pp-title]')); return _ppOpen; }
  const st = { step: 'open', file: null, token: null, preview: null, values: null, shown: {}, members: new Map(), busy: false, applied: null, m: null };
  st.close = () => {
    if (st.busy) return;
    // A pack still held on the server goes with the window.
    if (st.token) ppApi('POST', '/api/peoplepacks/import/cancel', { token: st.token }).catch(() => {});
    st.token = null;
    st.m.close();
    if (_ppOpen === st) _ppOpen = null;
  };
  st.m = shareModal({ id: 'ppOpenDlg', labelledBy: 'ppOpenTitle', cls: 'pp-dlg', onEsc: st.close, html: ppOpenHtml() });
  _ppOpen = st;
  const m = st.m;
  if (typeof shareWireShowButtons === 'function') shareWireShowButtons(m.box);
  const fileInput = m.q('[data-pp-file]');
  fileInput.addEventListener('change', () => {
    const f = fileInput.files && fileInput.files[0];
    fileInput.value = '';   // picking the same file again still fires change
    if (f) ppOpenFilePicked(st, f);
  });
  m.q('#ppOpenPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); ppOpenGo(st); } });
  m.box.addEventListener('change', (e) => {
    const t = e.target;
    if (t.matches && t.matches('[data-pp-keepfp]')) {
      st.keepFp = t.checked;
      const ns = m.q('[data-pp-nshost]');   // Name sure matches needs the fingerprints
      if (ns) ns.innerHTML = ppNameSureTickHtml(st);
      return;
    }
    if (t.matches && t.matches('[data-pp-namesure]')) { st.nameSure = t.checked; return; }
    if (t.matches && t.matches('[data-pp-keeppic]')) { st.keepPic = t.checked; return; }
    const tick = t.closest && t.closest('[data-pp-tick]');
    const sel = t.closest && t.closest('[data-pp-choice]');
    const ref = (tick || sel) && (tick || sel).dataset[tick ? 'ppTick' : 'ppChoice'].split(':');
    if (!ref || !st.values) return;
    const [kind, idx] = [ref[0], Number(ref[1])];
    if (!st.values[kind]) return;
    st.values[kind].set(idx, tick ? (t.checked ? 'new' : 'skip') : t.value);
  });
  m.box.addEventListener('click', (e) => {
    const t = e.target.closest('button');
    if (!t || t.disabled) return;
    if (t.matches('[data-pp-close]')) st.close();
    else if (t.matches('[data-pp-choose]')) fileInput.click();
    else if (t.matches('[data-pp-open]')) ppOpenGo(st);
    else if (t.matches('[data-pp-apply]')) ppApplyGo(st);
    else if (t.matches('[data-pp-undo]')) ppUndoGo(st);
    else if (t.matches('[data-pp-answer]')) ppAnswerInFaces(st);
    else if (t.matches('[data-pp-showmore]')) {
      const key = t.dataset.ppShowmore;
      const host = st.m.q(`[data-pp-sec="${key}"]`);
      const at = host ? host.querySelectorAll('.pp-row').length : 0;
      st.shown[key] = (st.shown[key] || PP_LIST_STEP) + PP_LIST_STEP;
      ppRepaintSection(st, key);
      const next = host && host.querySelectorAll('.pp-row')[at];
      const f = next && next.querySelector('input, select, summary');
      if (f) f.focus();
    } else if (t.matches('[data-pp-tickall]')) {
      const [kind, on] = t.dataset.ppTickall.split(':');
      for (const r of (st.preview[kind] || []).filter(x => x.status === 'new')) st.values[kind].set(r.index, on === '1' ? 'new' : 'skip');
      ppRepaintSection(st, kind === 'people' ? 'new' : 'snew');
    }
  });
  shareFocus(m.q('[data-pp-choose]'));
  return st;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { ppChoiceOptions, ppBuildChoices, ppApplyChoices, ppPackLine, ppTakeOutWords, ppExportBody, ppFpLookText,
    ppExportErrorPlace, peoplepackSettingsHtml, peoplepackFromPack, ppFpcHtml, ppFpcLine, ppFpcRowHtml, ppCanAnswerInFaces };
}
