/* =========================================================================
   IMPORT FROM STASH, the page side (.notes/STASH_IMPORT_SPEC.md "Screen",
   mockup board 6). One window with three steps, like opening a people pack:

   - Open: Vault looks for Stash on this computer (GET /api/stash/find) and
     offers what it found; "Choose a file" takes a Stash database or a Stash
     backup (POST /api/stash/pick; off Windows with no desktop dialog the
     server answers { fallback } and Vault's own folder browser asks).
   - Look: the job reads and matches (polled), then the counts, the folders
     Stash has that Vault does not, and one tick per kind of data.
   - Add: POST /api/stash/apply with the ticks, polled, then a summary.

   Settings > Library and files has the entry row (settings.js draws it and
   calls stashImportOpen). Server: /api/stash/* (server/stash-routes.js).
   Errors come back as { error, code } with error already plain words.

   EVERYTHING FROM STASH IS THE USER'S DATA, NOT OURS: file and folder
   paths, tag, studio, group and filter names and the reasons a filter does
   not fit go through siEsc (or textContent) before they reach the page.

   Nothing here starts an AI scan or any other background work. Files that
   are in Stash but not in Vault are listed with their folders and a plain
   instruction to add them with Add folder and come back: Add folder starts
   the AI scan the library is set to, and this window never does.

   Needs share-ui.js (shareModal, shareFocus) and settings-kit.js.
   ========================================================================= */

const SI_POLL_MS = 300;
/* Under a Stash folder on a network share that Vault did not open by itself
   (lib/stash/plan.js: a Stash library names its own folders, and opening a
   share sends your Windows sign-in to that computer). */
const SI_NET_NOTE = 'This is a network folder. Vault does not open network folders just because a Stash library names them. If it is yours, show Vault where it is.';
/** POST /api/stash/apply options keys (server/stash-routes.js, lib/stash/apply.js). */
const SI_OPTION_KEYS = ['detailsNote', 'tagsNote', 'quickNotes', 'rating', 'views', 'resume', 'finishers',
  'studios', 'groups', 'savedSearches', 'people'];

const siEsc = (s) => (typeof escapeHtml === 'function' ? escapeHtml(String(s == null ? '' : s)) : String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
const siNum = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const siN = (v) => siNum(v).toLocaleString();
const siPlural = (n, one, many) => `${siN(n)} ${siNum(n) === 1 ? one : many}`;

/* ── Server calls ──────────────────────────────────────────────────────── */

function siError(message, code = null, status = 0) {
  return Object.assign(new Error(message), { code, status });
}

/** One request to /api/stash. A failed answer throws with the server's own words and code. */
async function siApi(method, url, body) {
  const init = { method, cache: 'no-store', headers: {} };
  if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  let resp;
  try { resp = await fetch(url, init); }
  catch { throw siError('Could not reach Vault. Is it still running?', 'NETWORK'); }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    let msg = typeof data.error === 'string' && data.error ? data.error : 'Something went wrong while importing from Stash. Try again.';
    if (resp.status === 423) msg = 'Vault is locked. Unlock it first.';
    throw siError(msg, data.code || null, resp.status);
  }
  return data;
}

/* ── Small pieces ──────────────────────────────────────────────────────── */

/** A typed path without one pair of wrapping quotes (Windows "Copy as path") or the spaces around it. */
function siUnquote(s) {
  const t = String(s == null ? '' : s).trim();
  if (t.length >= 2 && ((t[0] === '"' && t[t.length - 1] === '"') || (t[0] === "'" && t[t.length - 1] === "'"))) return t.slice(1, -1).trim();
  return t;
}

/** The folder a path is in (either slash). */
function siFolderOf(p) {
  const s = String(p || '');
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i > 0 ? s.slice(0, i) : s;
}

/** "1.2 GB", "48.0 MB", "640 KB". */
function siSize(bytes) {
  const b = siNum(bytes);
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(1)} GB`;
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  if (b >= 1024) return `${Math.max(1, Math.round(b / 1024))} KB`;
  return `${b} bytes`;
}

/** "8 December 2026". */
function siDate(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return '';
  try { return d.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' }); } catch { return d.toDateString(); }
}

function siSteps(current) {
  return `<ol class="si-steps" aria-label="Steps">${['Open', 'Look', 'Add'].map((l, i) =>
    `<li${i === current ? ' aria-current="step"' : ''}>${i + 1} ${l}</li>`).join('')}</ol>`;
}

/** What the job is doing, in plain words. */
const SI_PHASES = {
  reading: 'Reading your Stash library',
  matching: 'Finding your Stash files in Vault',
  hashing: 'Looking for files that were renamed or moved',
  planning: 'Working out what to bring in',
  studios: 'Adding studios',
  files: 'Adding notes, ratings and views to your files',
  quickNotes: 'Adding quick notes',
  groups: 'Making collections from your groups',
  savedSearches: 'Adding saved searches',
  people: 'Adding people',
  pictures: 'Adding pictures',
  adding: 'Adding the files to Vault',
};

/** { text, pct } for the progress line: pct is null when the total is not known. */
function siPhaseText(job) {
  const j = job || {};
  let text = SI_PHASES[j.phase] || (j.state === 'applying' ? 'Adding to your library' : 'Reading your Stash library');
  const p = j.progress || {};
  const total = siNum(p.total);
  const done = Math.min(siNum(p.done), total);
  if (total > 0) text += `: ${siN(done)} of ${siN(total)}`;
  return { text: `${text}.`, pct: total > 0 ? Math.round((done / total) * 100) : null };
}

function siProgressHtml(job) {
  const { text, pct } = siPhaseText(job);
  return `<p class="si-prog-text">${siEsc(text)}</p>
    <div class="si-bar${pct == null ? ' si-bar-busy' : ''}" role="progressbar" aria-label="${siEsc(text)}"${pct == null ? '' : ` aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"`}><i style="width:${pct == null ? 100 : pct}%"></i></div>`;
}

/* ── Step 1: Open ──────────────────────────────────────────────────────── */

const SI_HINT = 'Stash keeps its library in a file called stash-go.sqlite. It is in the .stash folder in your home folder, '
  + 'or in the folder where the Stash program is. '
  + 'If Stash runs in Docker or on another computer, open Stash, go to Settings, Tasks and press Download backup. '
  + 'That gives you one file with everything. Choose that file here.';

/** The "Found Stash on this computer" box: null = still looking, [] = none. */
function siFoundHtml(found, chosen = 0) {
  if (found == null) return '<p class="share-mut si-found-wait">Looking for Stash on this computer.</p>';
  if (!found.length) return '<p class="share-mut">Vault did not find Stash on this computer.</p>';
  const line = (f) => {
    const bits = [`In ${f.path ? siFolderOf(f.path) : 'your .stash folder'}`, siSize(f.size)];
    const d = siDate(f.modified);
    if (d) bits.push(`last changed ${d}`);
    return bits.join(', ');
  };
  const many = found.length > 1;
  const rows = found.map((f, i) => many
    ? `<label class="share-tick si-found-pick"><input type="radio" name="siFound" value="${siNum(f.index)}"${i === chosen ? ' checked' : ''} data-si-foundpick="${i}">
        <span><span class="si-file-name">${siEsc(f.name)}</span><small>${siEsc(line(f))}</small></span></label>`
    : `<div class="si-file"><span class="si-file-name">${siEsc(f.name)}</span><small>${siEsc(line(f))}</small></div>`).join('');
  return `<div class="si-found">
      <h4 class="si-h">${many ? `Found Stash on this computer ${found.length} times` : 'Found Stash on this computer'}</h4>
      ${many ? '<p class="share-mut share-small">Pick the one you use.</p>' : ''}
      ${rows}
      <div class="si-found-act"><button type="button" class="vault-btn vault-btn-primary" data-si-use>Use this Stash</button></div>
    </div>`;
}

function siOpenHtml() {
  const x = typeof vaultIcon === 'function' ? vaultIcon('close') : '';
  return `
    <div class="share-head si-head">
      <div class="share-head-text"><h3 id="siTitle" data-si-title>Import from Stash</h3></div>
      <div class="si-head-right">
        <div data-si-steps>${siSteps(0)}</div>
        <button type="button" class="share-x" data-si-close aria-label="Close" title="Close">${x || '&times;'}</button>
      </div>
    </div>
    <div class="si-panel" data-si-panel="open">
      <div class="share-box" data-si-found>${siFoundHtml(null)}</div>
      <div class="share-box si-choose">
        <div class="si-choose-text">
          <span class="si-file-name" data-si-choose-head>Or choose a file</span>
          <small>A Stash database (stash-go.sqlite) or a Stash backup.</small>
        </div>
        <button type="button" class="vault-btn" data-si-pick>Choose a file</button>
      </div>
      <p class="share-mut share-small si-hint">${siEsc(SI_HINT)}</p>
      <div class="si-imports" data-si-imports hidden></div>
      <p class="share-mut share-small" data-si-busy aria-live="polite" hidden></p>
      <div class="vault-modal-err" role="alert" data-si-err-open hidden></div>
      <div class="vault-modal-actions">
        <button type="button" class="vault-btn" data-si-close>Cancel</button>
      </div>
    </div>
    <div class="si-panel" data-si-panel="look" hidden>
      <div class="si-prog" data-si-prog-look aria-live="polite"></div>
      <div data-si-look></div>
      <div class="vault-modal-err" role="alert" data-si-err-look hidden></div>
      <div class="vault-modal-actions si-look-actions">
        <span class="si-act-hint" data-si-apply-hint hidden></span>
        <button type="button" class="vault-btn" data-si-cancel-look>Cancel</button>
        <button type="button" class="vault-btn vault-btn-primary" data-si-apply hidden>Add to my library</button>
      </div>
    </div>
    <div class="si-panel" data-si-panel="add" hidden>
      <div class="si-prog" data-si-prog-add aria-live="polite"></div>
      <div data-si-done></div>
      <div class="vault-modal-actions">
        <button type="button" class="vault-btn" data-si-stop>Cancel</button>
        <button type="button" class="vault-btn" data-si-again hidden>Run it again</button>
        <button type="button" class="vault-btn vault-btn-primary" data-si-close-done hidden>Close</button>
      </div>
    </div>`;
}

/* ── Take out: what was brought in before ─────────────────────────────── */

/** "a", "a and b", "a, b and c". */
function siAnd(list) {
  return list.length > 2 ? `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}` : list.join(' and ');
}

/** The imports Vault remembers (GET /api/stash/imports), each with a quiet Take out. */
function siImportsHtml(list, status = null) {
  const items = Array.isArray(list) ? list : [];
  if (!items.length) return '';
  const li = items.map((imp, i) => {
    const name = imp.name ? String(imp.name) : 'a Stash library';
    const when = siDate(imp.lastAt);
    // files: the files that got details from Stash (lib/stash/takeout.js listImports), not the files added to Vault.
    const bits = [`${siPlural(imp.files, 'file', 'files')} got details from Stash`];
    if (siNum(imp.people) > 0) bits.push(`${siPlural(imp.people, 'person', 'people')} came over`);
    let line = `Brought in from ${name}${when ? `, last on ${when}` : ''}: ${bits.join(', and ')}`;
    // Its last Add stopped before the end (Cancel, a lock, Vault closed while it ran).
    if (imp.unfinished && !imp.takeoutStopped && !imp.takingOut) line += '. The last import stopped part way. Run the import again to finish it';
    // Being taken out right now (server/stash-routes.js markUnfinished): not "stopped".
    if (imp.takingOut) line += '. It is being taken out now.';
    // A take-out of it was stopped part way (the window closed, Cancel, a lock): say so, offer to finish.
    else if (imp.takeoutStopped) line += '. Taking it out was stopped part way.';
    else line += '.';
    const label = imp.takeoutStopped && !imp.takingOut ? 'Finish taking out' : 'Take out';
    return `<li><span>${siEsc(line)}</span>
        <button type="button" class="share-link-btn si-takeout-btn" data-si-takeout="${i}" aria-label="${siEsc(`${label} ${name}`)}">${label}</button></li>`;
  }).join('');
  return `<p class="share-mut share-small si-imports-head">Brought in before</p><ul class="si-imports-list">${li}</ul>
    ${status ? `<p class="share-mut share-small" data-si-takeout-status aria-live="polite">${siEsc(status)}</p>` : '<p class="share-mut share-small" data-si-takeout-status aria-live="polite" hidden></p>'}`;
}

/** What a take-out removes (from a preview or a result), in plain words. */
function siTakeOutLists(c) {
  const x = c || {};
  const g = (k, f = 'removed') => siNum(x[k] && x[k][f]);
  const removed = [];
  const add = (n, one, many) => { if (n > 0) removed.push(siPlural(n, one, many)); };
  add(g('notes'), 'note', 'notes');
  add(g('ratings'), 'rating', 'ratings');
  add(g('resume'), 'resume point', 'resume points');
  if (g('studioOnFiles') > 0) removed.push(`the studio on ${siPlural(g('studioOnFiles'), 'file', 'files')}`);
  add(siNum(x.views && x.views.plays), 'view', 'views');
  add(siNum(x.finishers && x.finishers.count), 'finisher', 'finishers');
  add(g('people'), 'person', 'people');
  add(siNum(x.links && x.links.removed), 'link between people and files', 'links between people and files');
  add(g('studios'), 'studio', 'studios');
  add(g('collections'), 'collection', 'collections');
  if (g('folder') > 0) removed.push('the Stash groups folder');
  add(g('savedSearches'), 'saved search', 'saved searches');
  add(g('quickNotes'), 'quick note', 'quick notes');
  const kept = [];
  const keep = (n, one, many) => { if (n > 0) kept.push(siPlural(n, one, many)); };
  keep(g('notes', 'kept'), 'note', 'notes');
  keep(g('ratings', 'kept'), 'rating', 'ratings');
  keep(g('resume', 'kept'), 'resume point', 'resume points');
  keep(g('studioOnFiles', 'kept'), 'studio choice', 'studio choices');
  keep(g('people', 'kept'), 'person', 'people');
  keep(g('studios', 'kept'), 'studio', 'studios');
  keep(g('collections', 'kept'), 'collection', 'collections');
  if (g('folder', 'kept') > 0) kept.push('the Stash groups folder');
  keep(g('savedSearches', 'kept'), 'saved search', 'saved searches');
  keep(g('quickNotes', 'kept'), 'quick note', 'quick notes');
  return { removed, kept };
}

/** The confirm's words, from the preview. */
function siTakeOutMessage(preview) {
  const { removed, kept } = siTakeOutLists(preview);
  let msg = removed.length
    ? `Vault removes what this import brought in and you have not changed since: ${siAnd(removed)}.`
    : 'Nothing from this import is left to take out. Vault forgets it, so importing it again later starts fresh.';
  msg += ' Files stay in your library, also the ones it added to Vault.';
  if (kept.length) msg += ` Things you changed since stay: ${siAnd(kept)}.`;
  return msg;
}

/** The line after a take-out. */
function siTakeOutDone(result) {
  const { removed, kept } = siTakeOutLists(result);
  let msg = removed.length ? `Taken out: ${siAnd(removed)}.` : 'Taken out. Nothing was left to remove.';
  if (kept.length) msg += ` Kept ${siAnd(kept)} you changed since.`;
  return msg;
}

async function siLoadImports(st, status = null) {
  let list = [];
  try { list = (await siApi('GET', '/api/stash/imports')).imports || []; } catch { list = []; }
  if (st.m.closed) return;
  st.imports = list;
  const box = st.m.q('[data-si-imports]');
  box.innerHTML = siImportsHtml(list, status);
  box.hidden = !list.length && !status;
  if (!list.length && status) box.innerHTML = `<p class="share-mut share-small" data-si-takeout-status aria-live="polite">${siEsc(status)}</p>`;
}

function siTakeOutStatus(st, text) {
  const el = st.m.q('[data-si-takeout-status]');
  if (el) { el.textContent = text || ''; el.hidden = !text; }
}

/** Follow the one job until it is in one of these states. */
async function siWaitJob(st, states) {
  for (;;) {
    if (st.m.closed) return null;
    const { job } = await siApi('GET', '/api/stash/job');
    st.job = job;
    if (job) st.jobId = job.id;
    if (!job || states.includes(job.state)) return job;
    if (job.state === 'takingOut' && job.progress && job.progress.total) {
      const words = { files: 'files', links: 'links', people: 'people', studios: 'studios', collections: 'collections', log: 'the import log' }[job.phase] || 'things';
      siTakeOutStatus(st, `Taking out: ${siN(job.progress.done)} of ${siN(job.progress.total)} ${words}.`);
    }
    await new Promise((r) => { st.timer = setTimeout(r, 300); });
  }
}

/** Take out: look first (writes nothing), ask with the counts, then take it out. */
async function siTakeOutGo(st, i, btn) {
  const imp = (st.imports || [])[i];
  if (!imp || st.busy) return;
  const name = imp.name ? String(imp.name) : 'this Stash import';
  st.m.qa('[data-si-takeout]').forEach((b) => { b.disabled = true; });
  siBusy(st, true);
  siTakeOutStatus(st, 'Looking at what it would take out.');
  try {
    await siApi('POST', '/api/stash/takeout/preview', { source: imp.source });
    st.owned = true;
    let job = await siWaitJob(st, ['previewed', 'failed', 'canceled']);
    if (!job || job.state !== 'previewed') throw siError((job && job.error && job.error.message) || 'Vault could not look at this import. Try again.');
    const ok = typeof vaultConfirm === 'function'
      ? await vaultConfirm(siTakeOutMessage(job.takeout && job.takeout.preview), { title: `Take out ${name}?`, okLabel: 'Take out', cancelLabel: 'Keep it', danger: true })
      : false;
    if (!ok) {
      try { await siApi('POST', '/api/stash/close', { id: job.id }); } catch { /* nothing held */ }
      siTakeOutStatus(st, '');
      return;
    }
    await siApi('POST', '/api/stash/takeout', { source: imp.source });
    st.owned = true;   // started here: closing this window stops it
    siTakeOutStatus(st, 'Taking out.');
    job = await siWaitJob(st, ['done', 'failed', 'canceled']);
    if (!job) return;
    let line;
    if (job.state === 'done') line = siTakeOutDone(job.takeout && job.takeout.result);
    else {
      const why = job.state === 'canceled' && !(job.error && job.error.code === 'VAULT_LOCKED') ? 'Stopped.' : ((job.error && job.error.message) || 'Something went wrong while taking it out.');
      line = `${why} What was taken out so far stays out. Take it out again to finish.`;
    }
    siSeen(job, true);
    try { await siApi('POST', '/api/stash/close', { id: job.id }); } catch { /* nothing held */ }
    st.job = null;
    siAfterAdd();
    await siLoadImports(st, line);
  } catch (e) {
    if (!st.m.closed) siTakeOutStatus(st, e.message);
    // Another import runs (another window): show it here instead.
    if (!st.m.closed && e.code === 'STASH_BUSY') { siBusy(st, false); if (await siResume(st)) return; }
  } finally {
    if (!st.m.closed) {
      siBusy(st, false);
      st.m.qa('[data-si-takeout]').forEach((b) => { b.disabled = false; });
      const next = st.m.q('[data-si-takeout]') || st.m.q('[data-si-use]') || st.m.q('[data-si-pick]');
      if (next && (!btn || !btn.isConnected)) shareFocus(next);
    }
  }
}

/* ── Step 2: Look ──────────────────────────────────────────────────────── */

/** The checkbox rows, from the Look. Each row's keys are the apply options it switches. */
function siRows(look) {
  const L = look || {};
  const w = L.would || {};
  const st = L.studios || {};
  const pe = L.people || {};
  const sf = L.savedFilters || {};
  const fit = (sf.fit || []).length;
  const allFilters = fit + (sf.noFit || []).length;
  const top = (L.topTags || []).map(t => t.name).filter(Boolean);
  const qn = L.quickNotes || {};

  const viewsBits = [];
  if (siNum(w.plays) > 0) viewsBits.push(siPlural(w.plays, 'view', 'views'));
  if (siNum(w.resume) > 0) viewsBits.push(siPlural(w.resume, 'resume point', 'resume points'));
  if (siNum(w.finishes) > 0) viewsBits.push(siPlural(w.finishes, 'finisher', 'finishers'));

  const sc = L.scenes || {};
  const im = L.images || {};
  const noneFound = !!(L.scenes || L.images) && !siNum(sc.matched) && !siNum(im.matched);
  // The people an Add would bring in or change now (upToDate: already in Vault with all their files).
  const peopleIn = siPeopleIn(pe);
  const peopleNow = noneFound ? 0 : Number.isFinite(pe.upToDate) ? Math.max(0, peopleIn - siNum(pe.upToDate)) : peopleIn;
  let peopleLine = 'Each person is linked to their files. New people get their details from Stash.';
  if (noneFound && siNum(pe.performers) > 0) {
    // Nothing found in Vault yet: people come with their files.
    peopleLine = `${siPlural(pe.performers, 'person is', 'people are')} in this Stash. People come over once their files are in Vault.`;
  } else if (L.people && Number.isFinite(L.people.new) && Number.isFinite(L.people.existing)) {
    peopleLine = peopleIn > 0 && peopleNow === 0
      ? (peopleIn === 1 ? '1 person, already in Vault with all their files.' : `${siN(peopleIn)} people, all already in Vault with all their files.`)
      : `${siN(pe.new)} new, ${siN(pe.existing)} you already have. Each one is linked to their files.`;
    if (siNum(pe.removed) > 0) peopleLine += ` ${siPlural(pe.removed, 'person', 'people')} you removed ${siNum(pe.removed) === 1 ? 'stays' : 'stay'} removed.`;
  }
  // Groups: new collections plus ones an earlier run made that get new files (lib/stash/plan.js).
  const gr = L.groups || {};
  const grKnown = Number.isFinite(gr.new);
  const groupsNow = grKnown ? siNum(gr.new) + siNum(gr.grow) : siNum(gr.count);
  let groupsLine = 'In a folder called Stash groups, in their Stash order.';
  if (grKnown && siNum(gr.count) > 0 && groupsNow === 0 && siNum(gr.already) > 0) {
    groupsLine = siNum(gr.already) === 1 ? '1 group, already in Vault as a collection.' : `${siN(gr.already)} groups, all already in Vault as collections.`;
  } else if (grKnown && siNum(gr.grow) > 0) {
    groupsLine += ` ${siPlural(gr.grow, 'collection', 'collections')} already in Vault ${siNum(gr.grow) === 1 ? 'gets' : 'get'} new files.`;
  }
  if (grKnown && siNum(gr.deleted) > 0) groupsLine += ` ${siPlural(gr.deleted, 'collection', 'collections')} you deleted ${siNum(gr.deleted) === 1 ? 'stays' : 'stay'} deleted.`;
  // Saved filters: the ones that fit and are not in Vault yet.
  // have: in Vault already; deleted: brought in before and deleted by you since (stays deleted, as collections).
  const have = (sf.fit || []).filter((f) => f && f.have).length;
  const gone = (sf.fit || []).filter((f) => f && f.deleted).length;
  const fitNew = Math.max(0, fit - have - gone);
  let filtersLine = allFilters ? `${siN(fit)} of ${siN(allFilters)} fit and become saved searches.` : 'There are no saved filters in this Stash.';
  if (have > 0) {
    filtersLine += have === fit
      ? (fit === 1 ? ' That one is already in Vault.' : ` Those ${siN(fit)} are already in Vault.`)
      : ` ${siN(have)} of those ${siN(fit)} ${have === 1 ? 'is' : 'are'} already in Vault.`;
  }
  if (gone > 0) filtersLine += ` ${siPlural(gone, 'saved search', 'saved searches')} you deleted ${gone === 1 ? 'stays' : 'stay'} deleted.`;
  const studioBits = [];
  if (siNum(st.new) > 0) studioBits.push(`${siPlural(st.new, 'new studio', 'new studios')}`);
  if (siNum(st.existing) > 0) studioBits.push(`${siN(st.existing)} you already have`);
  if (siNum(st.deleted) > 0) studioBits.push(`${siPlural(st.deleted, 'studio', 'studios')} you deleted, left deleted`);
  if (siNum(w.studio) > 0) studioBits.push(`${siPlural(w.studio, 'file gets', 'files get')} a studio`);

  return [
    { id: 'details', keys: ['detailsNote'], title: 'Notes and details',
      line: 'Title, details, date, links and markers become one note per file. Marker times stay clickable.',
      count: siNum(w.detailsNote), badge: siPlural(w.detailsNote, 'file', 'files') },
    { id: 'rating', keys: ['rating'], title: 'Ratings',
      line: 'Stash ratings become 1 to 5 stars, on files you have not rated.',
      count: siNum(w.rating), badge: siPlural(w.rating, 'file', 'files') },
    { id: 'views', keys: ['views', 'resume', 'finishers'], title: 'Views, resume points and finishers',
      line: 'Added to what Vault already counted. Your O counter becomes finishers.',
      count: siNum(w.views) + siNum(w.resume) + siNum(w.finishers), badge: viewsBits.join(', ') },
    { id: 'tags', keys: ['tagsNote'], title: 'Tags',
      line: `${top.length ? `As one note per file, for example: ${top.slice(0, 4).join(', ')}.` : 'As one note per file.'} ${SI_TAGS_WHERE}`,
      count: siNum(w.tagsNote), badge: siPlural(w.tagsNote, 'file', 'files') },
    { id: 'quick', keys: ['quickNotes'], sub: true,
      title: `Also add my ${top.length && top.length < 10 ? top.length : 10} most used tags as quick notes`,
      line: (qn.names || []).length ? (qn.names || []).join(', ') : top.length ? 'They are already quick notes.' : 'Your most used tags, once files are found.',
      count: siNum(qn.new), badge: siPlural(qn.new, 'new', 'new') },
    { id: 'people', keys: ['people'], title: 'People', line: peopleLine,
      // The people an Add brings in or links to more files; one you removed is not one of them.
      count: peopleNow, badge: siPlural(peopleNow, 'person', 'people'), already: peopleIn > 0 && peopleNow === 0 },
    { id: 'studios', keys: ['studios'], title: 'Studios',
      line: studioBits.length ? `${studioBits.join(', ')}. A file only gets a studio when it has none.` : 'A file only gets a studio when it has none.',
      count: siNum(st.new) + siNum(w.studio), badge: siPlural(st.used, 'studio', 'studios') },
    { id: 'groups', keys: ['groups'], title: 'Groups as collections', line: groupsLine,
      count: groupsNow, badge: siPlural(groupsNow, 'group', 'groups'), already: grKnown && groupsNow === 0 && siNum(gr.already) > 0 },
    { id: 'filters', keys: ['savedSearches'], title: 'Saved filters', line: filtersLine,
      count: fitNew, badge: siPlural(fitNew, 'search', 'searches'), already: have > 0 && fitNew === 0 },
  ];
}

/** Where the tags go and how to find them (the Library's Tags filter is a different thing). */
const SI_TAGS_WHERE = 'They are in each file\'s notes, not in the Tags filter. Type a tag name in the library search to find its files.';
const SI_TAGS_DONE = 'Your Stash tags are in each file\'s notes, not in the Tags filter. Type a tag name in the library search to find its files.';

/** The options sent with Add: every key, true only for ticked rows that have something to bring. */
function siOptions(rows, ticked) {
  const out = {};
  for (const k of SI_OPTION_KEYS) out[k] = false;
  for (const r of rows) {
    const on = r.count > 0 && (!ticked || ticked[r.id] !== false);
    for (const k of r.keys) out[k] = on;
  }
  return out;
}

function siRowHtml(r, ticked) {
  const none = r.count <= 0;
  const on = !none && (!ticked || ticked[r.id] !== false);
  return `<label class="si-row${r.sub ? ' si-row-sub' : ''}${none ? ' is-none' : ''}">
      <input type="checkbox" data-si-row="${r.id}"${on ? ' checked' : ''}${none ? ' disabled' : ''}>
      <span class="si-row-text"><span class="si-row-title">${siEsc(r.title)}</span><small>${siEsc(r.line)}</small></span>
      <span class="si-badge">${none ? (r.already ? 'Already in Vault' : 'Nothing to bring') : siEsc(r.badge)}</span>
    </label>`;
}

/** An example folder in this server's style (player-lib/platform-words.js). */
function siExamplePath() {
  return typeof vaultServerPlatform === 'function' && vaultServerPlatform() !== 'win32' ? '/home/you/Videos' : 'D:\\Media';
}

/**
 * The "not in Vault yet" box: how many, how many are on this computer (Add
 * them to Vault, no AI scan), the Stash folders that are not on this computer
 * (Where is this folder?), the folders placed by hand and how well they fit.
 * added: the job's last "Add them to Vault" counts, or null.
 */
function siMissingHtml(niv0, hand, added, { first = false } = {}) {
  // Counted in files (niv.files, lib/stash/plan.js), as "Add them to Vault" and its result count;
  // an older Look without them counts Stash scenes and images.
  const niv = { ...niv0, ...(niv0.files || {}) };
  // Files in Vault's trash, or in Vault for another Stash entry, are not "not in Vault yet".
  const n = Math.max(0, siNum(niv.count) - siNum(niv.inTrash) - siNum(niv.inVault));
  const addable = siNum(niv.addable);
  const unreachable = siNum(niv.unreachable);
  let h = '<div class="share-box si-missing">';
  if (added) {
    const bits = [`${siPlural(added.files, 'file was', 'files were')} added to Vault`];
    if (siNum(added.already)) bits.push(`${siPlural(added.already, 'was', 'were')} there already`);
    if (siNum(added.missing)) bits.push(`${siPlural(added.missing, 'was', 'were')} gone from the disk`);
    h += `<p class="si-added" role="status">${siEsc(added.canceled
      ? `Stopped. ${bits.join(', ')} before that. They stay in Vault. Look again to count them.`
      : `${bits.join(', ')}. The counts above include them now.`)}</p>`;
    if (added.canceled) h += '<div class="si-btns"><button type="button" class="vault-btn" data-si-relook>Look again</button></div>';
  }
  if (n > 0) h += `<p class="si-lead">${siEsc(`${siPlural(n, 'file is', 'files are')} in Stash but not in Vault yet.`)}</p>`;
  if (addable > 0) {
    const faces = siFacesOffer();
    const where = addable === n ? (n === 1 ? 'It is on this computer.' : 'All of them are on this computer.') : `${siN(addable)} of them ${addable === 1 ? 'is' : 'are'} on this computer.`;
    // What the button does, in a few words (it adds files; Add to my library brings details).
    const one = addable === 1;
    const what = `Add ${one ? 'it' : 'them'} to Vault adds ${one ? 'the file' : 'the files'} to your library. ${one ? 'It stays' : 'They stay'} where ${one ? 'it is' : 'they are'} on your disk: nothing is copied or moved. `
      + `No AI scan${faces ? ' or face search' : ''} runs now. You can scan ${one ? 'it' : 'them'} later.`;
    h += `<div class="si-addrow${first ? ' si-addrow-first' : ''}">
        <div class="si-addrow-text">${first ? `<span class="si-step1">${siEsc('Step 1: add the files to Vault.')}</span>` : ''}<span>${siEsc(where)}</span>
          <small>${siEsc(what)}</small>
          ${faces ? `<label class="si-facesopt"><input type="checkbox" data-si-addfaces> Also look for faces in ${addable === 1 ? 'this file' : 'these files'}</label>` : ''}</div>
        <button type="button" class="vault-btn ${first ? 'vault-btn-primary' : 'si-btn-strong'}" data-si-addmissing>Add ${addable === 1 ? 'it' : 'them'} to Vault</button>
      </div>`;
  }
  if (unreachable > 0) {
    const list = niv.unreachableFolders || [];
    const more = siNum(niv.moreUnreachable);
    const lead = unreachable === n ? (n === 1 ? 'It is' : 'They are') : `${siPlural(unreachable, 'of them is', 'of them are')}`;
    h += `<p>${siEsc(`${lead} in Stash folders that are not on this computer. That happens when Stash runs in Docker or on another computer. Show Vault where each folder is here, and it looks there.`)}</p>
      <ul class="si-folders si-where">${list.map((f, i) => `<li>
          <div class="si-where-row"><code>${siEsc(f.folder)}</code><span>${siEsc(siPlural(f.count, 'file', 'files'))}</span></div>
          ${f.notChecked ? `<p class="share-mut share-small si-netnote">${siEsc(SI_NET_NOTE)}</p>` : ''}
          <div class="si-btns">
            <button type="button" class="vault-btn" data-si-where="${i}">Where is this folder?</button>
            <button type="button" class="share-link-btn" data-si-type="${i}">Type the path</button>
          </div>
          <div class="si-typed" data-si-typed="${i}" hidden>
            <input type="text" class="vault-input" spellcheck="false" autocomplete="off" aria-label="${siEsc(`Where ${f.folder} is on this computer`)}" placeholder="${siEsc(siExamplePath())}" data-si-typed-input="${i}">
            <button type="button" class="vault-btn" data-si-typed-use="${i}">Use this folder</button>
          </div>
        </li>`).join('')}</ul>
      ${more > 0 ? `<p class="share-mut share-small">${siEsc(`And ${siPlural(more, 'more folder', 'more folders')}.`)}</p>` : ''}`;
  }
  if (hand.length) {
    h += `<ul class="si-folders si-hand">${hand.map((m, i) => {
      const fit = siNum(m.total) && siNum(m.found) === 0
        ? `None of its ${siPlural(m.total, 'file is', 'files are')} there. Check the folder.`
        : `${siN(m.found)} of ${siPlural(m.total, 'file', 'files')} found there.`;
      // The ones not found there: say why they may be missing, plainly.
      const off = siNum(m.found) > 0 ? Math.max(0, siNum(m.total) - siNum(m.found)) : 0;
      const offLine = off > 0
        ? `${off === 1 ? 'The other file is' : `The other ${siN(off)} files are`} not in that folder. Stash still lists ${off === 1 ? 'it, but it was' : 'them, but they were'} probably moved, renamed or deleted since.`
        : '';
      return `<li class="${siNum(m.found) === 0 ? 'is-off' : ''}">
          <div>Stash's <code>${siEsc(m.from)}</code> is your <code>${siEsc(m.to)}</code>. <b>${siEsc(fit)}</b></div>
          ${offLine ? `<p class="share-mut share-small si-handoff">${siEsc(offLine)}</p>` : ''}
          <div class="si-btns">
            <button type="button" class="share-link-btn" data-si-change="${i}">Change</button>
            <button type="button" class="share-link-btn" data-si-forget="${i}">Forget</button>
          </div>
        </li>`;
    }).join('')}</ul>`;
  }
  if (siNum(niv.missing) > 0) h += `<p class="share-mut share-small">${siEsc(`${siPlural(niv.missing, 'file was', 'files were')} not found where Stash keeps ${siNum(niv.missing) === 1 ? 'it' : 'them'}. ${siNum(niv.missing) === 1 ? 'It was' : 'They were'} deleted or moved.`)}</p>`;
  if (siNum(niv.unsupported) > 0) h += `<p class="share-mut share-small">${siEsc(`${siPlural(niv.unsupported, 'file is', 'files are')} a kind of file Vault does not import.`)}</p>`;
  if (siNum(niv.inTrash) > 0) h += `<p class="share-mut share-small si-intrash">${siEsc(`${siPlural(niv.inTrash, 'file is', 'files are')} in Vault's trash. Vault leaves ${siNum(niv.inTrash) === 1 ? 'it' : 'them'} alone.`)}</p>`;
  if (siNum(niv.inVault) > 0) h += `<p class="share-mut share-small si-invault">${siEsc(`${siPlural(niv.inVault, 'file is', 'files are')} in Vault already, found for another Stash entry.`)}</p>`;
  const folders = niv.folders || [];
  if (folders.length && n > 0) {
    const more = siNum(niv.moreFolders);
    h += `<details class="si-fold"><summary>Where they are in Stash</summary>
        <ul class="si-folders">${folders.map(f => `<li><code>${siEsc(f.folder)}</code><span>${siEsc(siPlural(f.count, 'file', 'files'))}</span></li>`).join('')}</ul>
        ${more > 0 ? `<p class="share-mut share-small">${siEsc(`And ${siPlural(more, 'more folder', 'more folders')}.`)}</p>` : ''}
      </details>`;
  }
  return `${h}</div>`;
}

/** "Stash scenes", "Stash images" or "Stash scenes and images" (the tiles count those, not files). */
function siItemWord(n, sc, im) {
  const one = n === 1;
  if (!siNum(im.total)) return one ? 'Stash scene' : 'Stash scenes';
  if (!siNum(sc.total)) return one ? 'Stash image' : 'Stash images';
  return one ? 'Stash scene or image' : 'Stash scenes and images';
}

/**
 * "Also look for faces in these files" is offered only when it can do
 * something: Face search on, set up, and finding faces in new imports
 * (what the box asks the import to let follow). Off by default every time.
 */
function siFacesOffer() {
  try {
    return typeof facesReady === 'function' && facesReady()
      && typeof facesStatus !== 'undefined' && !!(facesStatus && facesStatus.autoIndex);
  } catch { return false; }
}

/**
 * Adding the files is the first thing to do: there are files on this
 * computer to add, and more of them than files already found in Vault (an
 * empty Vault, or one that has only a few). Then "Add them to Vault" is the
 * main button and says it is step 1; "Add to my library" stays usable.
 */
function siFirstStep(look) {
  const L = look || {};
  const niv = L.notInVault || {};
  const addable = siNum(niv.files ? niv.files.addable : niv.addable);
  const inVault = siNum(L.scenes && L.scenes.files) + siNum(L.images && L.images.files);
  return addable > 0 && addable > inVault;
}

/** The few words beside Add to my library; while adding the files is step 1, this is step 2. */
function siApplyHint(first) {
  return first
    ? 'Step 2, after that: Add to my library copies the ticked details from Stash to your files in Vault.'
    : 'Add to my library copies the ticked details from Stash to your files in Vault.';
}

/** Said on the Look (and with a result) when this Stash has pictures Vault cannot reach. */
const SI_NO_PICTURES = 'Vault cannot reach the pictures of studios and people in this Stash: Stash keeps them in a separate folder, not in the library file Vault opened. '
  + 'To bring them too, in Stash open Settings, then Tasks, and choose Download backup. Then choose that backup file here.';

/** This Stash has studio or people pictures, and none can be reached from what was opened (lib/stash/source.js blobs.storage). */
function siPicturesOut(look) {
  const s = (look && look.stash) || {};
  const c = s.pictureCount || {};
  return s.pictures === 'none' && (siNum(c.studios) + siNum(c.people)) > 0;
}

/** Everything the Look step shows once the job is ready. */
function siLookHtml(look, ticked, added = null) {
  const L = look || {};
  const sc = L.scenes || {};
  const im = L.images || {};
  const found = siNum(sc.matched) + siNum(im.matched);
  const moved = siNum(sc.byMapping) + siNum(sc.byHash) + siNum(im.byMapping) + siNum(im.byHash);
  const niv = L.notInVault || {};
  const missing = Math.max(0, siNum(niv.count) - siNum(niv.inTrash) - siNum(niv.inVault));
  // The tile counts files, as the box under it and "Add them to Vault" do (niv.files, lib/stash/plan.js).
  const nf = niv.files || null;
  const missingFiles = nf ? Math.max(0, siNum(nf.count) - siNum(nf.inTrash) - siNum(nf.inVault)) : missing;
  let h = '';

  if (L.stash && L.stash.newer) {
    h += '<p class="share-mut share-small si-note">This Stash is newer than Vault knows. Vault tries anyway, and only reads it.</p>';
  }
  h += `<div class="si-tiles">
      <div><b>${siN(found)}</b><span>${siEsc(siItemWord(found, sc, im))} found in your library</span></div>
      ${moved > 0 ? `<div><b>${siN(moved)}</b><span>of those found under a new name or folder</span></div>` : ''}
      <div><b>${siN(missingFiles)}</b><span>${nf ? `${missingFiles === 1 ? 'file' : 'files'} not in Vault yet` : 'not in Vault yet'}</span></div>
    </div>`;
  const vaultFiles = siNum(sc.files) + siNum(im.files);
  if (vaultFiles > found) {
    h += `<p class="share-mut share-small si-filesnote">${siEsc(`They are ${siPlural(vaultFiles, 'file', 'files')} in Vault: a Stash scene can have more than one file.`)}</p>`;
  }
  // Pictures Vault cannot reach (a Stash database picked on its own that keeps them in a folder elsewhere).
  if (siPicturesOut(L)) h += `<p class="share-mut share-small si-note si-nopics">${siEsc(SI_NO_PICTURES)}</p>`;
  if (siNum(im.total) > 0) {
    const line = (k, label) => `<tr><th scope="row">${label}</th><td>${siN(k.total)}</td><td>${siN(k.matched)}</td><td>${siN(siNum(k.byMapping) + siNum(k.byHash))}</td><td>${siN(k.notInVault)}</td></tr>`;
    h += `<details class="si-fold"><summary>Videos and images counted separately</summary>
        <table class="si-split"><thead><tr><th></th><th scope="col">In Stash</th><th scope="col">Found</th><th scope="col">New name or folder</th><th scope="col">Not in Vault yet</th></tr></thead>
        <tbody>${line(sc, 'Videos')}${line(im, 'Images')}</tbody></table>
      </details>`;
  }
  const maps = L.mappings || [];
  if (maps.length) {
    const moreMaps = maps.length - Math.min(3, maps.length) + siNum(L.moreMappings);
    h += `<p class="share-mut si-map">${maps.slice(0, 3).map(m => `Stash's <code>${siEsc(m.from)}</code> is your <code>${siEsc(m.to)}</code>.`).join(' ')}${moreMaps > 0 ? ` And ${siPlural(moreMaps, 'more folder', 'more folders')}.` : ''}</p>`;
  }
  const first = siFirstStep(L);
  if (missing > 0 || siNum(niv.inTrash) > 0 || siNum(niv.inVault) > 0 || (L.handMappings || []).length || added) h += siMissingHtml(niv, L.handMappings || [], added, { first });

  const rows = siRows(L);
  if (!siNum(sc.total) && !siNum(im.total)) {
    h += '<p class="si-note">This Stash library has no videos or images in it, so there is nothing to bring in.</p>';
  } else if (found === 0) {
    h += siNum(niv.addable) > 0
      ? '<p class="si-note">Add the files to Vault first. Then Add to my library brings in their notes, ratings, views, people, studios and groups.</p>'
      : '<p class="si-note">None of the files in this Stash are in Vault yet, so there is nothing to bring in for them. Studios, groups and people come with files.</p>';
  } else if (!rows.some(r => r.count > 0)) {
    // Something you deleted since an earlier import stays deleted: then not "everything is in Vault".
    const gone = siNum(L.groups && L.groups.deleted) + siNum(L.studios && L.studios.deleted) + siNum(L.people && L.people.removed)
      + ((L.savedFilters && L.savedFilters.fit) || []).filter((f) => f && f.deleted).length;
    h += gone > 0
      ? '<p class="si-note">Nothing new to bring in. What you deleted after an earlier import stays deleted, so adding again changes nothing.</p>'
      : '<p class="si-note">Everything from this Stash is already in Vault. Adding again changes nothing.</p>';
  }
  h += `<div class="si-rows">${rows.map(r => siRowHtml(r, ticked)).join('')}</div>`;
  const noFit = (L.savedFilters && L.savedFilters.noFit) || [];
  if (noFit.length) {
    h += `<details class="si-fold si-nofit"><summary>${siEsc(`See the ${noFit.length === 1 ? 'one' : siN(noFit.length)} that ${noFit.length === 1 ? 'does' : 'do'} not fit`)}</summary>
        <ul>${noFit.map(f => `<li><b>${siEsc(f.name)}</b><span>${siEsc(f.reason)}</span></li>`).join('')}</ul>
      </details>`;
  }
  h += '<p class="share-mut share-small si-promise">Vault never replaces a rating, note or studio you already set. Your Stash library is only read, never changed.</p>';
  return h;
}

/* ── Step 3: Add ───────────────────────────────────────────────────────── */

/** What was added, one plain line each. [] when nothing was. */
function siResultLines(result) {
  const r = result || {};
  const out = [];
  const add = (n, text) => { if (siNum(n) > 0) out.push(text); };
  const dn = r.detailsNotes || {};
  const tn = r.tagsNotes || {};
  const v = r.views || {};
  const fi = r.finishers || {};
  const st = r.studios || {};
  const co = r.collections || {};
  const ss = r.savedSearches || {};
  add(r.files, `${siPlural(r.files, 'file', 'files')} got something new.`);
  add(dn.added, `${siPlural(dn.added, 'note', 'notes')} with titles, details and markers.`);
  add(dn.updated, `${siPlural(dn.updated, 'details note', 'details notes')} brought up to date with Stash.`);
  add(tn.added, `${siPlural(tn.added, 'note', 'notes')} with tags.`);
  add(tn.updated, `${siPlural(tn.updated, 'tags note', 'tags notes')} brought up to date with Stash.`);
  add(r.ratings, `${siPlural(r.ratings, 'rating', 'ratings')}.`);
  add(v.plays, `${siPlural(v.plays, 'view', 'views')} on ${siPlural(v.files, 'file', 'files')}.`);
  add(r.resume, `${siPlural(r.resume, 'resume point', 'resume points')}.`);
  add(fi.count, `${siPlural(fi.count, 'finisher', 'finishers')} on ${siPlural(fi.files, 'file', 'files')}.`);
  add(st.created, `${siPlural(st.created, 'new studio', 'new studios')}.`);
  add(st.files, `${siPlural(st.files, 'file', 'files')} put in a studio.`);
  add(st.pictures, `${siPlural(st.pictures, 'studio picture', 'studio pictures')}.`);
  add(st.picturesFailed, `${siPlural(st.picturesFailed, 'studio picture', 'studio pictures')} could not be used.`);
  const p = r.people;
  if (p && typeof p === 'object') {
    const links = p.links || {};
    const pics = p.pictures || {};
    add(p.created, `${siPlural(p.created, 'new person', 'new people')}.`);
    add(p.reused, `${siPlural(p.reused, 'person', 'people')} you already had, linked to more files.`);
    add(links.added, `${siPlural(links.added, 'link', 'links')} between people and files.`);
    add(pics.added, `${siPlural(pics.added, 'picture', 'pictures')} of people.`);
    add(pics.failed, `${siPlural(pics.failed, 'picture', 'pictures')} of people could not be used.`);
  }
  add(co.created, `${siPlural(co.created, 'collection', 'collections')} made from groups, in the Stash groups folder.`);
  add(co.updated, `${siPlural(co.updated, 'collection', 'collections')} got new files.`);
  add(ss.added, `${siPlural(ss.added, 'saved search', 'saved searches')}.`);
  add(r.quickNotes, `${siPlural(r.quickNotes, 'quick note', 'quick notes')}.`);
  return out;
}

/** The people the Look will bring in: new + already yours when it says, else everyone with a file. */
function siPeopleIn(pe) {
  return Number.isFinite(pe.new) && Number.isFinite(pe.existing) ? siNum(pe.new) + siNum(pe.existing) : siNum(pe.withFiles);
}

/** Lines about what was skipped: shown under the summary, also when nothing was added. */
function siSkippedLines(result) {
  const r = result || {};
  const out = [];
  const already = (r.savedSearches && r.savedSearches.already) || [];
  if (already.length) out.push(`You already have saved searches called ${already.join(', ')}, so those were left alone.`);
  // People left out are not something added: a quiet line each, with the reason.
  const p = r.people && typeof r.people === 'object' ? r.people : null;
  if (p && siNum(p.leftOut) > 0) {
    const why = p.leftOutWhy && typeof p.leftOutWhy === 'object' ? p.leftOutWhy : null;
    if (why) {
      if (siNum(why.removed) > 0) out.push(`${siPlural(why.removed, 'person', 'people')} you removed ${siNum(why.removed) === 1 ? 'stays' : 'stay'} removed.`);
      if (siNum(why.noFile) > 0) out.push(`${siPlural(why.noFile, 'person', 'people')} in Stash ${siNum(why.noFile) === 1 ? 'has' : 'have'} no file in Vault, so ${siNum(why.noFile) === 1 ? 'was' : 'were'} left out.`);
      if (siNum(why.noName) > 0) out.push(`${siPlural(why.noName, 'person', 'people')} in Stash ${siNum(why.noName) === 1 ? 'has' : 'have'} no name Vault can use, so ${siNum(why.noName) === 1 ? 'was' : 'were'} left out.`);
    } else {
      out.push(`${siPlural(p.leftOut, 'person was', 'people were')} left out.`);
    }
  }
  if (siNum(r.gone) > 0) out.push(`${siPlural(r.gone, 'file was', 'files were')} no longer in Vault, so ${siNum(r.gone) === 1 ? 'it was' : 'they were'} skipped.`);
  return out;
}

/** The Add step once it stopped: done, canceled or failed. */
function siDoneHtml(job) {
  const j = job || {};
  const lines = siResultLines(j.result);
  const skipped = siSkippedLines(j.result);
  const list = (arr) => `<ul class="si-result">${arr.map(l => `<li>${siEsc(l)}</li>`).join('')}</ul>`;
  let h = '';
  if (j.state === 'done') {
    h += lines.length
      ? list(lines)
      : '<p class="si-lead">Nothing new to add. Everything from this Stash is already in your library.</p>';
  } else {
    let why;
    if (j.state === 'canceled' && !(j.error && j.error.code === 'VAULT_LOCKED')) why = 'Stopped.';
    else why = (j.error && j.error.message) || 'Something went wrong while importing from Stash.';
    h += `<p class="si-lead">${siEsc(why)} Nothing is lost: what was added so far stays. Run it again and it carries on where it stopped, without adding anything twice.</p>`;
    if (lines.length) h += `<p class="share-mut share-small">Added before it stopped:</p>${list(lines)}`;
  }
  if (skipped.length) h += `<div class="share-mut share-small">${list(skipped)}</div>`;
  const r = j.result || {};
  const picsFailed = siNum(r.studios && r.studios.picturesFailed) + siNum(r.people && r.people.pictures && r.people.pictures.failed);
  if (picsFailed > 0 && siPicturesOut(j.look)) {
    h += `<p class="share-mut share-small si-nopics">${siEsc(`${picsFailed === 1 ? 'That picture' : 'Those pictures'} could not be used because Stash keeps its pictures in a separate folder, not in the library file Vault opened. `
      + 'To bring the pictures of people, in Stash open Settings, then Tasks, and choose Download backup. Then choose that backup file here and add again.')}</p>`;
  }
  // Where the tags went: the Library's Tags filter is a different thing, so say where to find them.
  const tn = r.tagsNotes || {};
  if (j.state === 'done' && siNum(tn.added) + siNum(tn.updated) > 0) h += `<p class="share-mut share-small si-tagswhere">${siEsc(SI_TAGS_DONE)}</p>`;
  return h;
}

/* ── After an Add: draw again what the import may have changed ─────────── */

function siAfterAdd() {
  try {
    if (typeof Library !== 'undefined' && Library && typeof Library.invalidateRows === 'function') Library.invalidateRows();
    if (typeof applyFilters === 'function') applyFilters({ keepPage: true });
    if (typeof Library !== 'undefined' && Library && typeof Library.refreshFacets === 'function') Library.refreshFacets();
  } catch { /* the grid reads again when it is next drawn */ }
  try { if (typeof loadSavedSearches === 'function') loadSavedSearches().then(() => { if (typeof renderSavedSearches === 'function') renderSavedSearches(); }).catch(() => {}); } catch { /* next start */ }
  try { if (typeof loadNoteSnippets === 'function') loadNoteSnippets(); } catch { /* next start */ }
  try { if (typeof loadCollections === 'function') loadCollections().catch(() => {}); } catch { /* next start */ }
  try { if (typeof facesRefreshStatus === 'function') facesRefreshStatus({ background: true }).catch?.(() => {}); } catch { /* next start */ }
  try {
    // Faces and Studios lists, when one is on screen (as after a people pack).
    if (typeof ftOnTab === 'function' && ftOnTab() && typeof FT !== 'undefined') {
      if (FT.mode === 'studios' && typeof ST !== 'undefined' && ST.studioId == null && typeof stLoadList === 'function') stLoadList();
      else if (FT.mode !== 'studios' && FT.personId == null && typeof ftLoadPeople === 'function') ftLoadPeople();
    }
  } catch { /* the tab draws itself again when it is opened */ }
}

/* ── The window ────────────────────────────────────────────────────────── */

let _siOpen = null;   // the open window's state, or null

function siSetStep(st, step) {
  st.step = step;
  const m = st.m;
  m.qa('[data-si-panel]').forEach((p) => { p.hidden = p.dataset.siPanel !== step; });
  m.q('[data-si-steps]').innerHTML = siSteps({ open: 0, look: 1, add: 2 }[step]);
  let title = 'Import from Stash';
  if (step === 'look') title = 'Bring in your Stash library';
  else if (step === 'add') {
    const j = st.job || {};
    if (j.state === 'done') title = siResultLines(j.result).length ? 'Added to your library' : 'Nothing new to add';
    else if (j.state === 'applying') title = 'Adding to your library';
    else title = 'The import stopped';
  }
  m.q('[data-si-title]').textContent = title;
}

function siSetErr(el, msg) {
  if (!el) return;
  el.textContent = msg || '';
  el.hidden = !msg;
}

/** Back to Open with a message (a Look that failed or was stopped). */
function siBackToOpen(st, msg) {
  st.job = null;
  siSetStep(st, 'open');
  siSetErr(st.m.q('[data-si-err-open]'), msg);
  siBusy(st, false);
  shareFocus(st.m.q('[data-si-use]') || st.m.q('[data-si-pick]'));
}

function siBusy(st, on, text = '') {
  st.busy = on;
  const b = st.m.q('[data-si-busy]');
  b.textContent = text;
  b.hidden = !text;
  st.m.qa('[data-si-use], [data-si-pick], [data-si-foundpick], [data-si-takeout]').forEach((el) => { el.disabled = on; });
}

async function siLoadFound(st) {
  let found = [];
  try { found = (await siApi('GET', '/api/stash/find')).found || []; }
  catch (e) { if (!st.m.closed) siSetErr(st.m.q('[data-si-err-open]'), e.message); }
  if (st.m.closed) return;
  st.found = found;
  st.chosen = 0;
  st.m.q('[data-si-found]').innerHTML = siFoundHtml(found, 0);
  // Nothing found: Choose a file is the way on, so it is the main button.
  st.m.q('[data-si-pick]').classList.toggle('vault-btn-primary', !found.length);
  // With nothing found above it, there is no "or".
  st.m.q('[data-si-choose-head]').textContent = found.length ? 'Or choose a file' : 'Choose a file';
  if (st.step === 'open') shareFocus(st.m.q('[data-si-use]') || st.m.q('[data-si-pick]'));
}

/** Start the Look (POST /api/stash/open) and follow it. */
async function siOpenGo(st, from) {
  if (st.busy) return;
  siSetErr(st.m.q('[data-si-err-open]'), '');
  siBusy(st, true, 'Opening your Stash library.');
  let r;
  try { r = await siApi('POST', '/api/stash/open', from); }
  catch (e) {
    if (st.m.closed) return;
    siBusy(st, false);
    // An import already runs (started in another window): show it here, with its Cancel.
    if (e.code === 'STASH_BUSY' && await siResume(st)) {
      if (!st.m.closed && st.step === 'look') siSetErr(st.m.q('[data-si-err-look]'), SI_BUSY_HERE);
      return;
    }
    siSetErr(st.m.q('[data-si-err-open]'), e.message);
    if (e.code === 'STASH_NOT_FOUND_AGAIN') siLoadFound(st);
    return;
  }
  if (st.m.closed) return;
  siBusy(st, false);
  st.from = from;
  st.owned = true;   // this window started the job
  st.ticked = {};
  st.m.q('[data-si-look]').innerHTML = '';
  st.m.q('[data-si-apply]').hidden = true;
  siSetErr(st.m.q('[data-si-err-look]'), '');
  siSetStep(st, 'look');
  siTake(st, r.job);
  siPoll(st);
}

async function siPickGo(st) {
  if (st.busy) return;
  siSetErr(st.m.q('[data-si-err-open]'), '');
  const btn = st.m.q('[data-si-pick]');
  siBusy(st, true, 'Waiting for the file picker. It may be behind this window.');
  btn.textContent = 'Waiting for the file picker...';
  let r = null, err = null;
  try {
    r = await siApi('POST', '/api/stash/pick', {});
    if (r && r.fallback && typeof window !== 'undefined' && window.vaultFsPicker) {
      // Vault's own folder browser, showing every file: a Stash backup is
      // named stash-go.sqlite.<date>_<time>, which no extension filter shows.
      const p = await window.vaultFsPicker.fromReply({ ...r, ext: '' }, { kind: 'stash' });
      r = p ? await siApi('POST', '/api/stash/pick', { path: p }) : { canceled: true };
    } else if (r && r.fallback) {
      r = null;
      err = siError('This copy of Vault cannot open a file picker here.');
    }
  } catch (e) { err = e; }
  if (st.m.closed) return;
  btn.textContent = 'Choose a file';
  siBusy(st, false);
  if (err) { siSetErr(st.m.q('[data-si-err-open]'), err.message); return; }
  if (!r || r.canceled) {
    if (r && r.timeout) siSetErr(st.m.q('[data-si-err-open]'), 'The file picker was open for a long time, so Vault closed it. Choose a file again.');
    shareFocus(btn);
    return;
  }
  if (r.picked) siOpenGo(st, { from: 'picked' });
}

/** Take a job answer: draw the step it belongs to. */
function siTake(st, job) {
  if (st.m.closed) return;
  st.job = job;
  if (job) st.jobId = job.id;   // the job this window shows: closing it stops and closes only this one
  const m = st.m;
  if (!job) { siBackToOpen(st, 'The import was closed, maybe in another window. Open it again.'); return; }
  const s = job.state;
  if (s === 'opening' || s === 'looking' || s === 'adding') {
    if (st.step !== 'look') siSetStep(st, 'look');
    m.q('[data-si-prog-look]').innerHTML = siProgressHtml(job);
    m.q('[data-si-prog-look]').hidden = false;
    // A look again (files added, a folder placed): the counts are drawn anew when it is ready.
    m.q('[data-si-look]').hidden = true;
    m.q('[data-si-apply]').hidden = true;
    m.q('[data-si-apply-hint]').hidden = true;
    st.lookShown = false;
    return;
  }
  // A look again or "Add them to Vault" that stopped keeps its Look (job.action, lib/stash/job.js).
  const lookStopped = (s === 'canceled' || s === 'failed') && job.look && (st.step === 'look' || (job.action && job.action !== 'apply'));
  if (s === 'ready' || lookStopped) {
    // Ready, or an Add that never started (refused) from a finished Look.
    m.q('[data-si-prog-look]').hidden = true;
    if (st.step !== 'look') siSetStep(st, 'look');
    if (!st.lookShown) {
      const look = m.q('[data-si-look]');
      look.innerHTML = siLookHtml(job.look, st.ticked, job.added);
      look.hidden = false;
      st.lookShown = true;
      siApplyEnabled(st);
      // Files to add first (an empty Vault): Add them to Vault is the main button, this one stays usable.
      const first = siFirstStep(job.look);
      m.q('[data-si-apply]').classList.toggle('vault-btn-primary', !first);
      m.q('[data-si-apply]').hidden = false;
      m.q('[data-si-apply-hint]').textContent = siApplyHint(first);
      m.q('[data-si-apply-hint]').hidden = false;
      siSetErr(m.q('[data-si-err-look]'), s === 'failed' && job.error ? job.error.message : (st.pendingErr || ''));
      st.pendingErr = null;
      // Files were just added: the library shows them.
      if (job.added && siNum(job.added.files) > 0 && st.addedSeen !== job.added) { st.addedSeen = job.added; siAfterAdd(); }
      shareFocus(m.q(st.focusAfter || (first ? '[data-si-addmissing]' : '[data-si-apply]')) || m.q('[data-si-apply]'));
      st.focusAfter = null;
    }
    return;
  }
  if ((s === 'canceled' || s === 'failed') && !job.look) {
    // The Look stopped: nothing was changed.
    const msg = s === 'canceled' && !(job.error && job.error.code === 'VAULT_LOCKED')
      ? 'Stopped. Nothing was changed.'
      : (job.error && job.error.message) || 'Something went wrong while reading Stash.';
    siBackToOpen(st, msg);
    return;
  }
  // The Add: running, or stopped (done, canceled, failed).
  if (st.step !== 'add') siSetStep(st, 'add');
  const prog = m.q('[data-si-prog-add]');
  const running = s === 'applying';
  prog.hidden = !running;
  if (running) prog.innerHTML = siProgressHtml(job);
  m.q('[data-si-done]').innerHTML = running ? '' : siDoneHtml(job);
  m.q('[data-si-stop]').hidden = !running;
  m.q('[data-si-again]').hidden = running || s === 'done';
  m.q('[data-si-close-done]').hidden = running;
  siSetStep(st, 'add');
  if (!running && !st.finishedShown) {
    st.finishedShown = true;
    siSeen(job, true);
    if (siResultLines(job.result).length) siAfterAdd();
    shareFocus(m.q('[data-si-close-done]'));
  }
}

const siRunning = (job) => !!job && ['opening', 'looking', 'adding', 'applying', 'previewing', 'takingOut'].includes(job.state);

/* ── Coming back to a job: the window shows what runs or just finished ── */

const SI_SEEN_KEY = 'vault.stashImport.seen';
const SI_BUSY_HERE = 'An import from Stash was already running, so Vault shows it here.';
let _siSeenMem = '';

/** Has this finished job's result been shown (mark: it is being shown now)? Per job and finish time. */
function siSeen(job, mark = false) {
  const key = job && job.id ? `${job.id}|${job.finishedAt || ''}` : '';
  if (mark) {
    _siSeenMem = key;
    try { localStorage.setItem(SI_SEEN_KEY, key); } catch { /* the memory copy does */ }
    return true;
  }
  let seen = _siSeenMem;
  try { seen = localStorage.getItem(SI_SEEN_KEY) || seen; } catch { /* the memory copy */ }
  return !!key && seen === key;
}

/** A take-out that runs (started in another window or before a reload): follow it on the Open step. */
async function siTakeOutWatch(st, job) {
  st.job = job;
  st.jobId = job.id;
  siBusy(st, true);
  const name = job.takeout && job.takeout.name ? job.takeout.name : 'an earlier import';
  siTakeOutStatus(st, `Taking out ${name}.`);
  let line = '';
  try {
    const end = await siWaitJob(st, ['previewed', 'done', 'failed', 'canceled']);
    if (!end || end.state === 'previewed') line = '';
    else if (end.state === 'done') { siSeen(end, true); line = siTakeOutDone(end.takeout && end.takeout.result); }
    else {
      siSeen(end, true);
      const why = end.state === 'canceled' && !(end.error && end.error.code === 'VAULT_LOCKED') ? 'Stopped.' : ((end.error && end.error.message) || 'Something went wrong while taking it out.');
      line = `${why} What was taken out so far stays out. Take it out again to finish.`;
    }
  } catch (e) { line = e.message; }
  if (st.m.closed) return;
  siBusy(st, false);
  if (line) siAfterAdd();
  await siLoadImports(st, line || null);
}

/**
 * When the window opens (or Open is refused as busy): ask the server for its
 * one job and show it. Opening, looking, adding files or adding to the
 * library: its progress, with Cancel. Ready: the Look. Finished and not shown
 * yet: the result. A take-out: its progress on the Open step. -> true when a
 * job is shown, false to stay on Open.
 */
async function siResume(st) {
  let job = null;
  try { job = (await siApi('GET', '/api/stash/job')).job; } catch { return false; }
  // Something was started here meanwhile: that is what this window shows.
  if (st.m.closed || !job || st.step !== 'open' || st.busy) return false;
  const s = job.state;
  if (job.kind === 'takeout') {
    if (s === 'previewing' || s === 'takingOut') { await siLoadImports(st); siTakeOutWatch(st, job); return true; }
    if ((s === 'done' || s === 'failed' || s === 'canceled') && !siSeen(job)) {
      siSeen(job, true);
      const line = s === 'done' ? siTakeOutDone(job.takeout && job.takeout.result)
        : `${(job.error && job.error.message) || 'Taking it out stopped.'} What was taken out so far stays out. Take it out again to finish.`;
      await siLoadImports(st, line);
    }
    return false;
  }
  const finished = s === 'done' || s === 'failed' || s === 'canceled';
  if (finished && !job.look) return false;                                  // a Look that stopped: nothing changed
  if (finished && job.action === 'apply' && siSeen(job)) return false;      // its result was shown already
  st.lookShown = false;
  st.finishedShown = false;
  siTake(st, job);
  siPoll(st);
  return true;
}

/** Follow the job while it runs (GET /api/stash/job every SI_POLL_MS). */
function siPoll(st) {
  clearTimeout(st.timer);
  if (st.m.closed || !siRunning(st.job)) return;
  st.timer = setTimeout(async () => {
    if (st.m.closed) return;
    let r;
    try { r = await siApi('GET', '/api/stash/job'); }
    catch (e) {
      if (st.m.closed) return;
      if (e.status === 423) {
        st.job = null;
        if (st.step === 'add') {
          st.m.q('[data-si-prog-add]').hidden = true;
          st.m.q('[data-si-done]').innerHTML = `<p class="si-lead">${siEsc('Vault was locked, so the import stopped. Nothing is lost: unlock Vault and run Import from Stash again. It carries on where it stopped.')}</p>`;
          st.m.q('[data-si-stop]').hidden = true;
          st.m.q('[data-si-close-done]').hidden = false;
          st.m.q('[data-si-title]').textContent = 'The import stopped';
        } else siBackToOpen(st, e.message);
        return;
      }
      siPoll(st);   // a network blip: ask again
      return;
    }
    const job = r.job;
    if (job && st.job && job.id !== st.job.id) { siBackToOpen(st, 'Another window started an import from Stash. Open it again here when it is done.'); return; }
    siTake(st, job);
    siPoll(st);
  }, SI_POLL_MS);
}

function siApplyEnabled(st) {
  const look = st.job && st.job.look;
  const opts = siOptions(siRows(look), st.ticked);
  const any = Object.values(opts).some(Boolean);
  const btn = st.m.q('[data-si-apply]');
  btn.disabled = !any;
  btn.title = any ? '' : 'Tick at least one thing to bring in.';
}

async function siApplyGo(st, { again = false } = {}) {
  if (st.busy || !st.job) return;
  const opts = again && st.lastOptions ? st.lastOptions : siOptions(siRows(st.job.look), st.ticked);
  st.lastOptions = opts;
  st.busy = true;
  const err = st.m.q(again ? '[data-si-done]' : '[data-si-err-look]');
  if (!again) siSetErr(err, '');
  let r = null, e = null;
  try { r = await siApi('POST', '/api/stash/apply', { options: opts }); } catch (x) { e = x; }
  st.busy = false;
  if (st.m.closed) return;
  if (e) {
    if (e.code === 'STASH_NO_JOB' || e.code === 'STASH_NO_PLAN') { siBackToOpen(st, `${e.message}`); return; }
    if (again) err.insertAdjacentHTML('beforeend', `<p class="vault-modal-err" role="alert">${siEsc(e.message)}</p>`);
    else siSetErr(err, e.message);
    return;
  }
  st.finishedShown = false;
  st.owned = true;   // this window started the Add
  siTake(st, r.job);
  siPoll(st);
}

/** Stop a running job (POST /api/stash/cancel); the poll shows where it stopped. */
async function siCancelGo(st) {
  if (!siRunning(st.job)) return;
  const look = st.step === 'look';
  const btn = st.m.q(look ? '[data-si-cancel-look]' : '[data-si-stop]');
  btn.disabled = true;
  btn.textContent = 'Stopping...';
  try { await siApi('POST', '/api/stash/cancel', {}); } catch { /* the poll tells */ }
  if (st.m.closed) return;
  btn.disabled = false;
  btn.textContent = 'Cancel';
}

/** A job route that starts work on the open library (add-missing, mapping, look): follow it. */
async function siJobGo(st, url, body, errAt = '[data-si-err-look]') {
  if (st.busy) return;
  siSetErr(st.m.q(errAt), '');
  st.busy = true;
  let r = null, e = null;
  try { r = await siApi('POST', url, body); } catch (x) { e = x; }
  st.busy = false;
  if (st.m.closed) return;
  if (e) {
    if (e.code === 'STASH_NO_JOB' || e.code === 'STASH_NO_PLAN') { siBackToOpen(st, e.message); return; }
    siSetErr(st.m.q(errAt), e.message);
    return;
  }
  st.owned = true;   // this window started this step
  siTake(st, r.job);
  siPoll(st);
}

/** The Stash folder a "Where is this folder?" control is for. */
function siUnreachable(st, i) {
  const l = st.job && st.job.look && st.job.look.notInVault && st.job.look.notInVault.unreachableFolders;
  return l && l[i] ? l[i].folder : null;
}

/** Ask for a folder (the folder picker, or Vault's own browser off Windows), then place `from` there. */
async function siWhereGo(st, from, btn, { orForget = false } = {}) {
  if (st.busy || !from) return;
  siSetErr(st.m.q('[data-si-err-look]'), '');
  const was = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Waiting for the folder picker...'; }
  let to = null, err = null;
  try {
    let r = await siApi('POST', '/api/import/pick-folder', {});
    if (r && r.fallback) {
      if (typeof window !== 'undefined' && window.vaultFsPicker) {
        const p = await window.vaultFsPicker.fromReply(r, { kind: 'stashFolder' });
        r = p ? { path: p } : { canceled: true };
      } else r = { canceled: true };
    }
    if (r && !r.canceled && r.path) to = r.path;
  } catch (e) { err = e; }
  if (st.m.closed) return;
  if (btn) { btn.disabled = false; btn.textContent = was; }
  if (err) {
    // No picker here: typing the path still works.
    const msg = `${err.message} You can type the path instead.`;
    if (orForget) { st.pendingErr = msg; await siJobGo(st, '/api/stash/mapping', { from, to: null }); }
    else siSetErr(st.m.q('[data-si-err-look]'), msg);
    return;
  }
  if (to) siJobGo(st, '/api/stash/mapping', { from, to });
}

/** Open the Import from Stash window (Settings > Library and files). */
function stashImportOpen() {
  if (_siOpen && !_siOpen.m.closed) { shareFocus(_siOpen.m.q('[data-si-title]')); return _siOpen; }
  const st = {
    step: 'open', found: null, chosen: 0, from: null, job: null, jobId: null, owned: false, ticked: {}, lookShown: false,
    finishedShown: false, lastOptions: null, busy: false, timer: null, m: null,
  };
  st.close = () => {
    clearTimeout(st.timer);
    const wasRunning = siRunning(st.job);
    const id = st.jobId;
    st.m.close();
    if (_siOpen === st) _siOpen = null;
    // Only a job this window started or showed: a job another window runs is left alone.
    if (!id) return;
    // A job this window only came back to (another window's, or its own before a reload)
    // keeps running when the window closes: only its Cancel button stops it.
    if (wasRunning && !st.owned) return;
    // Stop what runs, then forget the Stash library on the server (and a backup's temp copy).
    // { id }: the server does nothing when its job is another one by now.
    (async () => {
      if (wasRunning) { try { await siApi('POST', '/api/stash/cancel', { id }); } catch { /* close stops it too */ } }
      try { await siApi('POST', '/api/stash/close', { id }); } catch { /* locked or gone: nothing held */ }
    })();
  };
  st.m = shareModal({ id: 'siDlg', labelledBy: 'siTitle', cls: 'si-dlg', onEsc: st.close, html: siOpenHtml() });
  _siOpen = st;
  const m = st.m;
  m.box.addEventListener('change', (e) => {
    const t = e.target;
    if (t.matches && t.matches('[data-si-foundpick]')) { st.chosen = Number(t.dataset.siFoundpick) || 0; return; }
    if (t.matches && t.matches('[data-si-row]')) {
      st.ticked[t.dataset.siRow] = t.checked;
      siApplyEnabled(st);
    }
  });
  m.box.addEventListener('keydown', (e) => {
    const t = e.target;
    if (e.key === 'Enter' && t.matches && t.matches('[data-si-typed-input]')) {
      e.preventDefault();
      const b = m.q(`[data-si-typed-use="${t.dataset.siTypedInput}"]`);
      if (b) b.click();
    }
  });
  m.box.addEventListener('click', (e) => {
    const t = e.target.closest('button');
    if (!t || t.disabled) return;
    if (t.matches('[data-si-close], [data-si-close-done]')) st.close();
    else if (t.matches('[data-si-use]')) {
      const f = (st.found || [])[st.chosen] || (st.found || [])[0];
      if (f) siOpenGo(st, { from: 'found', index: siNum(f.index) });
    } else if (t.matches('[data-si-pick]')) siPickGo(st);
    else if (t.matches('[data-si-takeout]')) siTakeOutGo(st, Number(t.dataset.siTakeout), t);
    else if (t.matches('[data-si-cancel-look]')) {
      if (siRunning(st.job)) siCancelGo(st);
      else st.close();
    } else if (t.matches('[data-si-apply]')) siApplyGo(st);
    else if (t.matches('[data-si-stop]')) siCancelGo(st);
    else if (t.matches('[data-si-again]')) siApplyGo(st, { again: true });
    else if (t.matches('[data-si-addmissing]')) {
      st.focusAfter = '[data-si-apply]';
      const box = m.q('[data-si-addfaces]');
      siJobGo(st, '/api/stash/add-missing', { faces: !!(box && box.checked) });
    }
    else if (t.matches('[data-si-relook]')) siJobGo(st, '/api/stash/look', {});
    else if (t.matches('[data-si-where]')) siWhereGo(st, siUnreachable(st, Number(t.dataset.siWhere)), t);
    else if (t.matches('[data-si-type]')) {
      const box = m.q(`[data-si-typed="${Number(t.dataset.siType)}"]`);
      if (box) { box.hidden = false; shareFocus(box.querySelector('input')); }
    } else if (t.matches('[data-si-typed-use]')) {
      const i = Number(t.dataset.siTypedUse);
      const input = m.q(`[data-si-typed-input="${i}"]`);
      const to = input ? siUnquote(input.value) : '';
      if (!to) { siSetErr(m.q('[data-si-err-look]'), 'Type the folder path first.'); if (input) input.focus(); return; }
      siJobGo(st, '/api/stash/mapping', { from: siUnreachable(st, i), to });
    } else if (t.matches('[data-si-change]')) {
      const hm = ((st.job && st.job.look && st.job.look.handMappings) || [])[Number(t.dataset.siChange)];
      // With no folder picker here, forgetting it brings back Type the path.
      if (hm) siWhereGo(st, hm.from, t, { orForget: true });
    } else if (t.matches('[data-si-forget]')) {
      const hm = ((st.job && st.job.look && st.job.look.handMappings) || [])[Number(t.dataset.siForget)];
      if (hm) siJobGo(st, '/api/stash/mapping', { from: hm.from, to: null });
    }
  });
  siLoadFound(st);
  // A job that runs or just finished (another window, a reload) is shown instead of the Open step.
  (async () => { await siLoadImports(st); await siResume(st); })();
  return st;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    SI_OPTION_KEYS, SI_PHASES, siRows, siOptions, siLookHtml, siResultLines, siSkippedLines, siDoneHtml,
    siFoundHtml, siPhaseText, siOpenHtml, siFolderOf, siApi, siMissingHtml, siFacesOffer,
    siImportsHtml, siTakeOutMessage, siTakeOutDone, siTakeOutLists,
    siUnquote, siFirstStep, siPicturesOut, siSeen, siResume, siApplyHint, SI_NO_PICTURES, SI_TAGS_WHERE, SI_TAGS_DONE,
  };
}
