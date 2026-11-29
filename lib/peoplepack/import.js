/**
 * People packs: bring a pack into the library, and take it out again
 * (PEOPLE_PACK_SPEC section 3.3). Stage 1: names, other names, details,
 * studios and memberships.
 *
 *   preview(pack)                  -> what would happen; never writes
 *   apply(pack, choices, { label }) -> one transaction; { packId, counts }
 *   removePack(packId)             -> one transaction; { counts }
 *   listPacks()                    -> { packs }
 *   holdUpload / openPending / pending / dropPending: the one pack being
 *       looked at, in memory only (never on disk), 15 minutes at most.
 *
 * Never overwrite: a pack row linked to one of the receiver's own only fills
 * empty fields (description, born, years) and appends other names and links
 * it lacks, through the shared detail helpers. The receiver's name changes
 * only when they chose "use the pack's name" for that row; notes, favorite,
 * hidden and cover are never touched.
 *
 * Provenance (people_pack_changes, lib/database.js): every row a pack
 * created and every alias, link, field, name and membership it added to an
 * existing row, so Take out removes exactly that.
 *
 * "Edited since" (Take out keeps the row): a person or studio the pack
 * created stays when, since the import, its updated_at moved (any edit in
 * Faces or Studios: name, details, favorite, hidden, a merge into it, a
 * studio cover), or it has any face group (a person), or files (a studio),
 * or it has studio memberships the pack did not add, or another pack has
 * since added to it. Filling a linked row does not move updated_at, so a
 * pack that changed nothing else comes out leaving every row as it was.
 * A created person that is gone (for one, merged into the person a face was
 * named as) counts as kept: what it carried belongs to that person now.
 * A created person the receiver answered a question about (a "Same person?"
 * No, a "Not this person") stays too, so the answer does: Take out removes
 * the refs and the open questions, never an answer. That person is then a
 * named person with no faces and no refs, the same state as a person a
 * names-only pack brought in: not in the Faces grid or its counts, offered
 * in name pickers, and the same pack again links to them by name (the
 * answer still holds, so the question is not asked again). With no answer,
 * Take out still removes the person and the library is as before.
 *
 * Taking the pack's name drops that name from the row's other names (a name
 * is never also its own other name): change 'alias-moved', value = the other
 * name as it was stored, prev = its place in the list. Take out puts it back
 * in that place once the row's name no longer is that name.
 *
 * Stage 2, face fingerprints (lib/faces/pack-refs.js has the matching rule):
 *   - preview: with face search on and a library model the pack has
 *     fingerprints for, each pack person's mean is compared with the
 *     receiver's person centroids (own faces only, visible people) at the
 *     "Same person?" bar: faceMatch = the receiver's NAMED person it fits
 *     (>= suggest and suggestMargin over the next named person), looksLike =
 *     the receiver's UNNAMED people at >= suggest. Rows: same face with
 *     another name -> 'look' (reason 'same-face', default link, keeping the
 *     receiver's name); same name but both have faces and they score under
 *     suggest -> 'look' (reason 'faces-disagree', default skip: two shown
 *     people cannot share a name in Faces, see classify); same name and the
 *     face fits someone else -> 'look' (reason 'face-elsewhere', default
 *     link by name). Otherwise as stage 1. preview.faces says why faces were
 *     not compared (search off, older model, the pack is for the other
 *     model); fingerprints are still kept unless choices.keepFingerprints is
 *     false.
 *   - apply: every vector (both models) of every person added or linked is
 *     stored in face_pack_refs with the pack id; never for skipped people.
 *     A vector the person already has (same model, kind and bytes) is not
 *     stored twice, so the same pack again adds nothing. Refs are stored
 *     'pending' (never compared) in apply's transaction, and the hub check
 *     (hub-check.js) runs right after it: it sets aside hub and twin people
 *     (counts.setAside) and lets the rest take part; refs it cannot check
 *     yet stay pending (counts.fingerprintsWaiting). The server runs the
 *     check in slices and answers after APPLY_WAIT_MS at most, with
 *     counts.fingerprintsChecking true when it is still going. People whose
 *     refs start taking part are marked in face_meta pack_rescore in the
 *     transaction that activates them, and the sorting job scores them.
 *   - preview: the server's previewAsync runs in slices with one overall
 *     budget (PREVIEW_BUDGET_MS, faces.partial past it).
 *   - removePack / removeAllFingerprints: the refs go; questions a person
 *     with no faces of their own had (only refs could make them) go at once,
 *     everyone else's are scored again. Answered questions stay answered.
 */

const crypto = require('crypto');
const database = require('../database');
const details = require('../detail-fields');
const packRefs = require('../faces/pack-refs');
const { peopleThresholds } = require('../faces/thresholds');

const PENDING_MS = 15 * 60 * 1000;
const ACTIONS_PERSON = Object.freeze(['new', 'link', 'use-pack-name', 'apart', 'skip']);
const ACTIONS_STUDIO = Object.freeze(['new', 'link', 'use-pack-name', 'skip']);
const DEFAULT_LABEL = 'People pack';

function httpError(status, code, message, extra = {}) {
  return Object.assign(new Error(message), { status, code }, extra);
}
const nowIso = () => new Date().toISOString();
// Faces' own name key (lib/faces/people.js nameKey); matching uses labelKey.
const faceNameKey = (name) => String(name).trim().toLowerCase();
const urlList = (v) => String(v || '').split('\n').map(s => s.trim()).filter(Boolean);
const key = (s) => details.labelKey(s);

function bumpFaces() {
  try { require('../faces/store').bumpPeople(); } catch { /* faces not loaded: nothing cached */ }
}

/* ── The receiver's library, indexed for matching ──────────────────────── */

/** name key -> rows, alias key -> rows, for people (named only) or studios. */
function indexRows(rows) {
  const byName = new Map();
  const byAlias = new Map();
  const push = (map, k, r) => { if (!map.has(k)) map.set(k, []); map.get(k).push(r); };
  for (const r of rows) {
    push(byName, key(r.name), r);
    for (const a of new Set(details.aliasList(r.aliases).map(key))) push(byAlias, a, r);
  }
  return { byName, byAlias };
}

function libraryPeople(db) {
  return indexRows(db.prepare(`SELECT id, name, aliases, urls, description, born, year_start, year_end, hidden
    FROM face_people WHERE name IS NOT NULL ORDER BY id`).all().filter(r => key(r.name)));
}

function libraryStudios(db) {
  return indexRows(db.prepare('SELECT id, name, aliases, urls, description, year_start, year_end FROM studios ORDER BY id').all());
}

/**
 * Library rows a pack record may be: same name (labelKey), the pack's name is
 * one of their other names, or their name is one of the pack's other names.
 * Exact name matches first, then by id. A face match (faceMatch) is added
 * by classify with why: 'face'.
 */
function matchesFor(rec, index) {
  const out = new Map();
  const add = (rows, why) => { for (const r of rows || []) if (!out.has(r.id)) out.set(r.id, { row: r, why }); };
  add(index.byName.get(key(rec.name)), 'name');
  add(index.byAlias.get(key(rec.name)), 'their-alias');
  for (const a of rec.aliases) add(index.byName.get(key(a)), 'pack-alias');
  return [...out.values()];
}

/* ── What linking would add ────────────────────────────────────────────── */

/**
 * The fill for one library row from one pack record: other names and links
 * it lacks (each kept only while the stored text still fits), and empty
 * fields the pack has. finalName: the row's name after the import (the
 * pack's, for "use the pack's name"); the name it drops becomes another name.
 * @returns {{ aliases: string[], urls: string[], fields: { description?, born?, years? } }}
 */
function planFill(row, rec, { born = false, finalName = row.name } = {}) {
  const have = details.aliasList(row.aliases);
  const seen = new Set([...have.map(key), key(finalName)]);
  const aliases = [];
  for (const s of [row.name, rec.name, ...rec.aliases]) {
    const k = key(s);
    if (!k || seen.has(k)) continue;
    try { details.cleanAliases([...have, ...aliases, s]); } catch { continue; }
    seen.add(k);
    aliases.push(s);
  }
  const haveUrls = urlList(row.urls);
  const urls = [];
  for (const u of rec.urls || []) {
    if (haveUrls.includes(u) || urls.includes(u)) continue;
    try { details.cleanUrls([...haveUrls, ...urls, u]); } catch { continue; }
    urls.push(u);
  }
  const fields = {};
  if (row.description == null && rec.description != null) fields.description = rec.description;
  if (born && row.born == null && rec.born != null) fields.born = rec.born;
  if (row.year_start == null && row.year_end == null && rec.yearStart != null) fields.years = [rec.yearStart, rec.yearEnd];
  return { aliases, urls, fields };
}

/** Other names equal (labelKey) to the name a rename gives the row: they go. */
function namesToDrop(row, finalName) {
  if (finalName === row.name) return [];
  const k = key(finalName);
  return details.aliasList(row.aliases).map((a, i) => ({ value: a, at: i })).filter(x => key(x.value) === k);
}

const isEmptyFill = (f) => !f.aliases.length && !f.urls.length && !Object.keys(f.fields).length;

/* ── Faces (stage 2) ───────────────────────────────────────────────────── */

const LOOKS_LIKE_IDS = 50;          // unnamed ids listed per row (the count is exact)
// The whole face comparison of a preview (named pass, then unnamed pass)
// stops here on a huge library (faces.partial). Wall time, slices included.
const PREVIEW_BUDGET_MS = 8000;
// How long the apply route waits for the hub check before it answers with
// counts.fingerprintsChecking (the check goes on in the background).
const APPLY_WAIT_MS = 10000;
const MODEL_LABEL = Object.freeze({ 'adaface-ir50-webface4m': 'Standard', 'adaface-ir101-webface12m': 'Best' });

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/** Fingerprints in the pack, per pack person: Map<index, Map<model, { mean, subs }>>. */
function vectorsByPerson(pack) {
  const out = new Map();
  for (const v of pack.vectors || []) {
    if (!out.has(v.person)) out.set(v.person, new Map());
    const m = out.get(v.person);
    if (!m.has(v.model)) m.set(v.model, { mean: null, subs: [] });
    if (v.kind === 'mean') m.get(v.model).mean = v.vector; else m.get(v.model).subs.push(v.vector);
  }
  return out;
}

/** Why faces were not compared, in words the page can show (null: they were, or nothing to compare). */
function faceNote(state, packModels, myPackModel) {
  if (!packModels.size) return null;
  if (!state.on) return 'Face search is off, so faces were not compared. The fingerprints are kept and start working when you turn face search on.';
  if (!state.model) return 'The face model is not ready, so faces were not compared. The fingerprints are kept for later.';
  if (!myPackModel) return 'Your library uses the older face model, so faces were not compared. The fingerprints start working after you switch to the Standard or Best face model.';
  if (!packModels.has(myPackModel)) {
    const theirs = [...packModels].map(m => MODEL_LABEL[m] || m).join(' and ');
    return `This pack only has fingerprints for the ${theirs} face model and you use ${MODEL_LABEL[myPackModel] || myPackModel}. They are kept and start working if you switch.`;
  }
  return null;
}

/**
 * Compare the pack's means for the library's model with the receiver's
 * people. Reads only. A generator: the server drives it in slices
 * (previewAsync), preview() runs it straight through.
 *
 * Two streamed passes over the receiver's people in this model (hub-check.js
 * scanSteps, shared with the hub check; a person's centroid is the
 * normalised sum of its group means, as the sorting job builds it), each
 * person compared with every pack mean as it goes by and then dropped:
 *   1. named people: the best and second best per mean, and the score of
 *      each person the row may be by name (classify's candidates);
 *   2. unnamed people: the ones each mean clears the suggest bar for.
 * One overall budget (clock.over, PREVIEW_BUDGET_MS): past it in pass 1 no
 * row is compared (names only), past it in pass 2 looksLike counts what was
 * reached. Either way faces.partial.
 * @returns {{ state, usable, note, partial, byPerson,
 *   rows: Map<index, { match, looksLike, scoreOf(id) }>, looksLikeUnnamed }}
 */
function* faceMatchesSteps(db, pack, pIndex, clock) {
  const state = packRefs.faceState();
  const byPerson = vectorsByPerson(pack);
  const packModels = new Set((pack.vectors || []).map(v => v.model));
  const myPackModel = state.model ? packRefs.packModelOf(state.model) : null;
  const usable = !!(state.on && myPackModel && packModels.has(myPackModel));
  const out = { state, myPackModel, packModels, usable, note: faceNote(state, packModels, myPackModel), partial: false,
    byPerson, rows: new Map(), looksLikeUnnamed: 0 };
  if (!usable) return out;
  const th = peopleThresholds(state.model);
  const means = [];   // [index, vec]
  for (const [i, m] of byPerson) if (m.get(myPackModel) && m.get(myPackModel).mean) means.push([i, m.get(myPackModel).mean]);
  if (!means.length) return out;
  const hub = require('./hub-check');
  const stop = () => clock.over();

  // 1. Named people.
  const want = means.map(([i]) => new Set(matchesFor(pack.people[i], pIndex).map(m => m.row.id)));
  const best = means.map(() => ({ id: null, name: null, s1: -Infinity, s2: -Infinity, scores: new Map() }));
  const named = yield* hub.scanSteps(db, state.model, (pid, name, vec) => {
    for (let k = 0; k < means.length; k++) {
      const s = dot(means[k][1], vec);
      const b = best[k];
      if (want[k].has(pid)) b.scores.set(pid, s);
      if (s > b.s1) { b.s2 = b.s1; b.s1 = s; b.id = pid; b.name = name; } else if (s > b.s2) b.s2 = s;
    }
  }, clock, { named: true, stop });
  if (named.stopped) { out.partial = true; return out; }

  // 2. Unnamed people.
  const looks = means.map(() => ({ count: 0, ids: [] }));
  const anyLooks = new Set();
  const unnamed = yield* hub.scanSteps(db, state.model, (pid, name, vec) => {
    for (let k = 0; k < means.length; k++) {
      if (dot(means[k][1], vec) < th.suggest) continue;
      const l = looks[k];
      l.count++;
      if (l.ids.length < LOOKS_LIKE_IDS) l.ids.push(pid);
      anyLooks.add(pid);
    }
  }, clock, { named: false, stop });
  if (unnamed.stopped) out.partial = true;

  means.forEach(([i], k) => {
    const b = best[k];
    const second = b.s2 === -Infinity ? -1 : b.s2;
    const match = b.id != null && b.s1 >= th.suggest && b.s1 - second >= th.suggestMargin
      ? { id: b.id, name: b.name, score: Math.round(b.s1 * 10000) / 10000 } : null;
    if (b.id != null) b.scores.set(b.id, b.s1);
    out.rows.set(i, {
      match,
      looksLike: { count: looks[k].count, ids: looks[k].ids },
      scoreOf: (id) => (b.scores.has(id) ? b.scores.get(id) : null),
      suggest: th.suggest,
    });
  });
  out.looksLikeUnnamed = anyLooks.size;
  return out;
}

/* ── Preview ───────────────────────────────────────────────────────────── */

function candidateOut(db, m, rec, { born, people }) {
  const out = {
    id: m.row.id, name: m.row.name, why: m.why,
    adds: planFill(m.row, rec, { born }),
  };
  if (people) {
    out.hidden = !!m.row.hidden;
    out.files = db.prepare(`SELECT COUNT(DISTINCT g.media_id) AS n FROM face_groups g JOIN media m ON m.id = g.media_id
      WHERE g.cluster_id = ? AND g.hidden = 0 AND m.user_trashed = 0 AND g.model = m.faces_model`).get(m.row.id).n;
  }
  return out;
}

/**
 * One pack row against the library.
 * status: 'new' (nothing matches) | 'have' (exactly one row with the same
 * name, and nothing else) | 'look' (a match by other names, or more than one
 * row). Default: new -> add it; have -> link; look -> link to the first
 * candidate (the same-name one when there is one). Linking only ever fills
 * and appends, and the pack can be taken out, so the default for a row the
 * user did not look at is the one that loses nothing.
 */
/** Someone in Faces already holds this name (Faces' name key, as NAME_TAKEN). */
function personNameTaken(db, name, exceptId = 0) {
  return !!db.prepare('SELECT 1 FROM face_people WHERE name_key = ? AND id != ? LIMIT 1').get(faceNameKey(name), exceptId);
}

/**
 * face (people, stage 2): this row's faceMatches entry, or undefined when
 * faces were not compared for it. Adds faceMatch / looksLike / reason and a
 * faceScore on each candidate (null: that person has no face to compare).
 */
function classify(db, rec, index, { born, people, face }) {
  const matches = matchesFor(rec, index);
  if (face && face.match && !matches.some(m => m.row.id === face.match.id)) {
    const row = db.prepare(`SELECT id, name, aliases, urls, description, born, year_start, year_end, hidden
      FROM face_people WHERE id = ?`).get(face.match.id);
    if (row) matches.push({ row, why: 'face' });
  }
  const exact = matches.filter(m => m.why === 'name');
  let status = 'new';
  if (matches.length) status = exact.length === 1 && matches.length === 1 ? 'have' : 'look';
  const candidates = matches.map(m => candidateOut(db, m, rec, { born, people }));
  let choice = status === 'new' ? { action: 'new' } : { action: 'link', id: candidates[0].id };
  // A studio name is unique: with a same-name studio there is no "add as new".
  // A person's too, by Faces' own rule: a rename to a name a shown person has
  // is refused (lib/faces/people.js NAME_TAKEN), and a person nobody sees
  // (say one known only from a pack) is merged into whoever takes its name
  // next (nameHolders). So two people with one name cannot stay apart in
  // Faces, and with someone already called exactly that there is no "add as
  // new" or "keep them apart", even when the faces disagree (stage 2).
  const canAddNew = people ? !personNameTaken(db, rec.name) : !exact.length;
  if (!people) return { status, choice, candidates, canAddNew };

  let reason = null;
  if (face) {
    for (const c of candidates) {
      const s = face.scoreOf(c.id);
      c.faceScore = s == null ? null : Math.round(s * 10000) / 10000;
    }
    const same = exact.length === 1 ? candidates.find(c => c.id === exact[0].row.id) : null;
    if (same && same.faceScore != null && same.faceScore < face.suggest) {
      // Same name, both have faces, and they do not look alike: never linked unasked.
      status = 'look'; reason = 'faces-disagree'; choice = { action: 'skip' };
    } else if (same && face.match && face.match.id !== same.id) {
      status = 'look'; reason = 'face-elsewhere';   // default stays: link by name
    } else if (!exact.length && face.match) {
      status = 'look'; reason = 'same-face'; choice = { action: 'link', id: face.match.id };   // keep my name
    }
  }
  return {
    status, choice, candidates, canAddNew, reason,
    faceMatch: face && face.match ? { ...face.match } : null,
    looksLike: face ? { count: face.looksLike.count, ids: [...face.looksLike.ids] } : { count: 0, ids: [] },
  };
}

/**
 * What importing this pack would do, row by row. Writes nothing. A
 * generator (see faceMatchesSteps); it yields only between rows and passes,
 * never with a statement open.
 * @returns {{ label, counts, people: object[], studios: object[], memberships }}
 */
function* previewSteps(pack, clock) {
  const db = database.get();
  const pIndex = libraryPeople(db);
  const sIndex = libraryStudios(db);
  const faces = yield* faceMatchesSteps(db, pack, pIndex, clock);
  const people = [];
  for (let i = 0; i < pack.people.length; i++) {
    const rec = pack.people[i];
    const models = faces.byPerson.get(i);
    people.push({
      index: i, name: rec.name, aliases: [...rec.aliases], urls: [...rec.urls],
      description: rec.description, born: rec.born, yearStart: rec.yearStart, yearEnd: rec.yearEnd,
      fingerprint: {
        models: models ? [...models.keys()].sort() : [],
        forMyModel: !!(models && faces.myPackModel && models.has(faces.myPackModel)),
      },
      ...classify(db, rec, pIndex, { born: true, people: true, face: faces.rows.get(i) }),
    });
    if (clock.due()) yield;
  }
  const studios = [];
  for (let i = 0; i < pack.studios.length; i++) {
    const rec = pack.studios[i];
    studios.push({
      index: i, name: rec.name, aliases: [...rec.aliases], urls: [...rec.urls],
      description: rec.description, yearStart: rec.yearStart, yearEnd: rec.yearEnd,
      ...classify(db, rec, sIndex, { born: false, people: false }),
    });
    if (clock.due()) yield;
  }
  // Memberships the default choices would add.
  const has = db.prepare('SELECT 1 FROM studio_people WHERE studio_id = ? AND person_id = ?');
  let wouldAdd = 0;
  for (let k = 0; k < pack.memberships.length; k++) {
    const m = pack.memberships[k];
    if (k % 500 === 499 && clock.due()) yield;
    const p = people[m.person].choice, s = studios[m.studio].choice;
    if (p.action === 'skip' || s.action === 'skip') continue;
    if (p.action === 'link' && s.action === 'link' && has.get(s.id, p.id)) continue;
    wouldAdd++;
  }
  const tally = (rows) => ({
    total: rows.length,
    new: rows.filter(r => r.status === 'new').length,
    have: rows.filter(r => r.status === 'have').length,
    look: rows.filter(r => r.status === 'look').length,
  });
  const vecs = pack.vectors || [];
  return {
    label: pack.label,
    counts: {
      people: tally(people), studios: tally(studios), memberships: { total: pack.memberships.length, wouldAdd },
      fingerprints: {
        inPack: vecs.length,
        forMyModel: faces.myPackModel ? vecs.filter(v => v.model === faces.myPackModel).length : 0,
        people: faces.byPerson.size,
        peopleForMyModel: people.filter(p => p.fingerprint.forMyModel).length,
      },
      faceMatches: people.filter(p => p.faceMatch).length,
      looksLikeUnnamed: faces.looksLikeUnnamed,
    },
    // compared: faces were compared; note: why not, for the page to show.
    faces: {
      searchOn: !!faces.state.on, model: faces.myPackModel, compared: faces.usable && faces.rows.size > 0,
      note: faces.note, partial: faces.partial,
    },
    people,
    studios,
    memberships: pack.memberships.map(m => ({ person: m.person, studio: m.studio, yearStart: m.yearStart, yearEnd: m.yearEnd })),
  };
}

/** preview, straight through (tests, scripts). The server uses previewAsync. */
function preview(pack) {
  const hub = require('./hub-check');
  return hub.runSync(previewSteps(pack, hub.makeClock({ budgetMs: PREVIEW_BUDGET_MS })));
}

/**
 * preview in slices of about 30 ms with a turn of the event loop between
 * them (playback and every other request keep going on a big library).
 * @param {object} pack
 * @param {{ stats?: object }} [opts] stats: { slices, longestMs } are added to
 * @returns {Promise<object>} as preview
 */
function previewAsync(pack, { stats = null } = {}) {
  const hub = require('./hub-check');
  const clock = hub.makeClock({ sliced: true, budgetMs: PREVIEW_BUDGET_MS });
  return hub.runSliced(previewSteps(pack, clock), clock, stats);
}

/* ── Apply ─────────────────────────────────────────────────────────────── */

const badChoice = (message) => httpError(400, 'BAD_CHOICE', message);

/**
 * choices: { people?: { [packIndex]: choice }, studios?: { ... } } (an array
 * by pack index works too). choice: { action, id? }. A row left out gets its
 * preview default.
 */
function readChoices(raw, rows, allowed, what) {
  const list = raw == null ? {} : raw;
  if (typeof list !== 'object') throw badChoice(`choices.${what} must be a list or an object`);
  return rows.map((row) => {
    const c = Object.prototype.hasOwnProperty.call(list, row.index) ? list[row.index] : row.choice;
    if (!c || typeof c !== 'object' || !allowed.includes(c.action)) {
      throw badChoice(`choices.${what}[${row.index}].action must be one of ${allowed.join(', ')}`);
    }
    if (c.action === 'link' || c.action === 'use-pack-name') {
      if (!Number.isInteger(c.id) || c.id <= 0) throw badChoice(`choices.${what}[${row.index}].id must be an id`);
      if (!row.candidates.some(x => x.id === c.id)) {
        throw badChoice(`choices.${what}[${row.index}].id is not one of the rows this one may be`);
      }
      return { action: c.action, id: c.id };
    }
    return { action: c.action };
  });
}

function makeRecorder(db, packId) {
  const ins = db.prepare(`INSERT INTO people_pack_changes (pack_id, target, row_id, person_id, change, field, value, prev)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  return (target, rowId, change, { personId = null, field = null, value = null, prev = null } = {}) =>
    ins.run(packId, target, rowId, personId, change, field, value, prev);
}

/** Write a fill (planFill) into one row and record each part. */
function writeFill(db, table, target, row, fill, record, counts) {
  const patch = {};
  const drop = fill.drop || [];
  if (fill.aliases.length || drop.length) {
    const kept = details.aliasList(row.aliases).filter((a, i) => !drop.some(d => d.at === i));
    patch.aliases = details.cleanAliases([...kept, ...fill.aliases]);
  }
  if (fill.urls.length) patch.urls = details.cleanUrls([...urlList(row.urls), ...fill.urls]);
  for (const f of ['description', 'born']) if (fill.fields[f] !== undefined) patch[f] = fill.fields[f];
  if (fill.fields.years) [patch.year_start, patch.year_end] = fill.fields.years;
  const cols = Object.keys(patch);
  if (!cols.length) return;
  // updated_at stays: a fill is not the receiver's edit (see the header).
  db.prepare(`UPDATE ${table} SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map(c => patch[c]), row.id);
  for (const d of drop) record(target, row.id, 'alias-moved', { value: d.value, prev: String(d.at) });
  for (const a of fill.aliases) { record(target, row.id, 'alias', { value: a }); counts.aliases++; }
  for (const u of fill.urls) { record(target, row.id, 'url', { value: u }); counts.links++; }
  for (const f of ['description', 'born']) {
    if (fill.fields[f] !== undefined) { record(target, row.id, 'field', { field: f, value: fill.fields[f] }); counts.fields++; }
  }
  if (fill.fields.years) { record(target, row.id, 'field', { field: 'years', value: JSON.stringify(fill.fields.years) }); counts.fields++; }
}

const joinOrNull = (list) => (list.length ? list.join('\n') : null);

function applyPerson(db, rec, choice, record, counts, stamp) {
  const c = counts.people;
  if (choice.action === 'skip') { c.skipped++; return null; }
  if (choice.action === 'new' || choice.action === 'apart') {
    // Stage 1: no face data to tell two people with one name apart (classify).
    if (personNameTaken(db, rec.name)) throw httpError(409, 'NAME_TAKEN', `Someone in Faces is already called ${rec.name}. Link to them instead.`);
    const aliases = rec.aliases.filter(a => key(a) !== key(rec.name));
    const id = Number(db.prepare(`INSERT INTO face_people (name, name_key, aliases, urls, description, born, year_start, year_end,
      favorite, hidden, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`)
      .run(rec.name, faceNameKey(rec.name), joinOrNull(aliases), joinOrNull(rec.urls), rec.description, rec.born,
        rec.yearStart, rec.yearEnd, stamp, stamp).lastInsertRowid);
    record('person', id, 'created', { value: stamp });
    c.added++;
    return id;
  }
  const row = db.prepare('SELECT * FROM face_people WHERE id = ?').get(choice.id);
  if (!row || row.name == null) throw httpError(409, 'GONE', 'Someone you chose to link to is no longer in Faces. Open the pack again.');
  let finalName = row.name;
  if (choice.action === 'use-pack-name' && row.name !== rec.name) {
    if (personNameTaken(db, rec.name, row.id)) throw httpError(409, 'NAME_TAKEN', `Someone else in Faces is already called ${rec.name}.`);
    finalName = rec.name;
  }
  const fill = { ...planFill(row, rec, { born: true, finalName }), drop: namesToDrop(row, finalName) };
  if (finalName !== row.name) {
    db.prepare('UPDATE face_people SET name = ?, name_key = ? WHERE id = ?').run(finalName, faceNameKey(finalName), row.id);
    record('person', row.id, 'name', { value: finalName, prev: row.name });
    c.renamed++;
  }
  writeFill(db, 'face_people', 'person', row, fill, record, counts);
  c.linked++;
  return row.id;
}

function applyStudio(db, rec, choice, record, counts, stamp) {
  const c = counts.studios;
  if (choice.action === 'skip') { c.skipped++; return null; }
  const taken = (k, exceptId = 0) => db.prepare('SELECT id FROM studios WHERE name_key = ? AND id != ?').get(k, exceptId);
  if (choice.action === 'new') {
    if (taken(key(rec.name))) throw httpError(409, 'NAME_TAKEN', `There is already a studio called ${rec.name}. Link to it instead.`);
    const aliases = rec.aliases.filter(a => key(a) !== key(rec.name));
    const id = Number(db.prepare(`INSERT INTO studios (name, name_key, aliases, urls, description, year_start, year_end,
      favorite, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`)
      .run(rec.name, key(rec.name), joinOrNull(aliases), joinOrNull(rec.urls), rec.description, rec.yearStart, rec.yearEnd,
        stamp, stamp).lastInsertRowid);
    record('studio', id, 'created', { value: stamp });
    c.added++;
    return id;
  }
  const row = db.prepare('SELECT * FROM studios WHERE id = ?').get(choice.id);
  if (!row) throw httpError(409, 'GONE', 'A studio you chose to link to is no longer there. Open the pack again.');
  let finalName = row.name;
  if (choice.action === 'use-pack-name' && row.name !== rec.name) {
    if (taken(key(rec.name), row.id)) throw httpError(409, 'NAME_TAKEN', `There is already a studio called ${rec.name}.`);
    finalName = rec.name;
  }
  const fill = { ...planFill(row, rec, { finalName }), drop: namesToDrop(row, finalName) };
  if (finalName !== row.name) {
    db.prepare('UPDATE studios SET name = ?, name_key = ? WHERE id = ?').run(finalName, key(finalName), row.id);
    record('studio', row.id, 'name', { value: finalName, prev: row.name });
    c.renamed++;
  }
  writeFill(db, 'studios', 'studio', row, fill, record, counts);
  c.linked++;
  return row.id;
}

const emptyCounts = () => ({
  people: { added: 0, linked: 0, renamed: 0, skipped: 0 },
  studios: { added: 0, linked: 0, renamed: 0, skipped: 0 },
  memberships: 0, aliases: 0, links: 0, fields: 0,
  fingerprints: 0, fingerprintPeople: 0,
  setAside: { people: 0, fingerprints: 0 }, fingerprintsWaiting: 0, fingerprintsChecking: false,
});

/**
 * Store the pack's fingerprints for the people it added or linked (pack
 * index -> person id, null = skipped), both models, tagged with the pack.
 * Inside apply's transaction. @returns {number[]} people who got a ref
 */
function storeRefs(db, pack, personIds, packId, counts) {
  const has = db.prepare('SELECT 1 FROM face_pack_refs WHERE person_id = ? AND model = ? AND kind = ? AND vector = ? LIMIT 1');
  // Stored 'pending': never compared until the hub check passed them (hub-check.js).
  const ins = db.prepare("INSERT INTO face_pack_refs (pack_id, person_id, model, kind, vector, set_aside) VALUES (?, ?, ?, ?, ?, 'pending')");
  const got = new Set();
  for (const v of pack.vectors || []) {
    const pid = personIds[v.person];
    if (pid == null || !packRefs.PACK_MODELS.includes(v.model) || !packRefs.KINDS.includes(v.kind)) continue;
    const blob = packRefs.encodeVector(v.vector);
    if (has.get(pid, v.model, v.kind, blob)) continue;   // the same pack again: nothing new
    ins.run(packId, pid, v.model, v.kind, blob);
    counts.fingerprints++;
    got.add(pid);
  }
  counts.fingerprintPeople = got.size;
  return [...got];
}

/**
 * Bring the pack in, as chosen, in one transaction: names, details,
 * studios, memberships and the fingerprints as 'pending' refs (never
 * compared until the hub check passes them). The hub check is not run here:
 * apply (straight through) or finishApply (in slices, for the server) runs
 * it after the commit. A crash in between leaves pending refs, which the
 * sorting job's next rebuild checks (pack-refs.settlePending). Nothing
 * changed at all (say the same pack again): no pack is recorded, packId null.
 * Throws (and writes nothing) on a bad choice or a name taken meanwhile.
 * @param {object} pack decoded pack (openPack)
 * @param {{ people?, studios?, keepFingerprints?: boolean }} choices see
 *   readChoices; keepFingerprints (default true) false = store no fingerprints
 * @param {{ label?: string, preview?: object }} opts label: the name the
 *   pack list shows; preview: the one the receiver looked at (its rows and
 *   candidates are what the choices refer to), else made now (straight through)
 * @returns {{ packId: number|null, label: string, counts, refPeople: number[] }}
 *   for finishApply; refPeople: people who got a ref
 */
function applyStore(pack, choices = {}, { label, preview: shown = null } = {}) {
  if (choices === null || typeof choices !== 'object' || Array.isArray(choices)) throw badChoice('choices must be an object');
  if (choices.keepFingerprints !== undefined && typeof choices.keepFingerprints !== 'boolean') {
    throw badChoice('choices.keepFingerprints must be true or false');
  }
  const keepFingerprints = choices.keepFingerprints !== false;
  const pv = shown || preview(pack);
  const pc = readChoices(choices.people, pv.people, ACTIONS_PERSON, 'people');
  const sc = readChoices(choices.studios, pv.studios, ACTIONS_STUDIO, 'studios');
  const name = (typeof label === 'string' && details.cleanLabel(label).slice(0, 80)) || pack.label || DEFAULT_LABEL;
  const db = database.get();
  const stamp = nowIso();
  const counts = emptyCounts();
  let refPeople = [];
  const packId = db.transaction(() => {
    const id = Number(db.prepare('INSERT INTO people_packs (label, added_at, counts) VALUES (?, ?, ?)').run(name, stamp, '{}').lastInsertRowid);
    const record = makeRecorder(db, id);
    const people = pack.people.map((rec, i) => applyPerson(db, rec, pc[i], record, counts, stamp));
    const studios = pack.studios.map((rec, i) => applyStudio(db, rec, sc[i], record, counts, stamp));
    const ins = db.prepare(`INSERT OR IGNORE INTO studio_people (studio_id, person_id, year_start, year_end, created_at)
      VALUES (?, ?, ?, ?, ?)`);
    for (const m of pack.memberships) {
      const p = people[m.person], s = studios[m.studio];
      if (p == null || s == null) continue;
      if (ins.run(s, p, m.yearStart, m.yearEnd, stamp).changes) {
        record('member', s, 'added', { personId: p });
        counts.memberships++;
      }
    }
    if (keepFingerprints) refPeople = storeRefs(db, pack, people, id, counts);
    counts.fingerprintsWaiting = counts.fingerprints;   // all pending until the check
    const changed = db.prepare('SELECT COUNT(*) AS n FROM people_pack_changes WHERE pack_id = ?').get(id).n + counts.fingerprints;
    if (!changed) {
      db.prepare('DELETE FROM people_packs WHERE id = ?').run(id);
      return null;
    }
    db.prepare('UPDATE people_packs SET counts = ? WHERE id = ?').run(JSON.stringify(counts), id);
    return id;
  })();
  bumpFaces();
  return { packId, label: name, counts, refPeople: packId == null ? [] : refPeople };
}

const publicResult = (stored) => ({ packId: stored.packId, label: stored.label, counts: JSON.parse(JSON.stringify(stored.counts)) });

/**
 * The hub check's outcome into the counts (out: checkPack's result, or null
 * when it failed), kept with the pack too (people_packs.counts) so the pack
 * list says what the check decided even when the page stopped waiting.
 */
function settleCounts(stored, out) {
  const c = stored.counts;
  if (out && !out.failed) c.setAside = { people: out.setAside.people, fingerprints: out.setAside.fingerprints };
  c.fingerprintsChecking = false;
  try {
    const db = database.get();
    c.fingerprintsWaiting = db.prepare("SELECT COUNT(*) AS n FROM face_pack_refs WHERE pack_id = ? AND set_aside = 'pending'").get(stored.packId).n;
    db.prepare('UPDATE people_packs SET counts = ? WHERE id = ?').run(JSON.stringify(c), stored.packId);
  } catch { /* locked or closed: the Settings card reads the refs themselves */ }
}

/**
 * Bring the pack in and run the hub check straight through (tests,
 * scripts). The server uses applyStore + finishApply (applyAsync), which
 * never holds the event loop for long.
 * @returns {{ packId: number|null, label: string, counts }}
 *   counts.setAside: what the check set aside; counts.fingerprintsWaiting:
 *   refs it could not check yet (no face model, the other model, a switch
 *   under way); counts.fingerprintsChecking: always false here
 */
function apply(pack, choices = {}, opts = {}) {
  const stored = applyStore(pack, choices, opts);
  if (stored.packId != null && stored.counts.fingerprints) {
    let out = null;
    try { out = require('./hub-check').checkPackSync(database.get(), { packId: stored.packId }); } catch (err) {
      console.warn(`[people pack] fingerprint check failed, kept for later: ${err && err.message}`);
    }
    settleCounts(stored, out);
  }
  return publicResult(stored);
}

/**
 * The hub check on what applyStore stored, in slices, waiting up to waitMs
 * for it. Done in time: counts as apply gives them. Not done in time:
 * counts.fingerprintsChecking true, counts.setAside what is known (nothing
 * yet), counts.fingerprintsWaiting the pack's refs still pending; the check
 * goes on in the background and writes its outcome into the pack's counts
 * (listPacks) and the refs (fingerprintsSummary). Pending refs are never
 * compared meanwhile.
 * @returns {Promise<{ packId: number|null, label: string, counts }>}
 */
async function finishApply(stored, { waitMs = APPLY_WAIT_MS, stats = null } = {}) {
  if (stored.packId == null || !stored.counts.fingerprints) return publicResult(stored);
  const run = require('./hub-check').checkPack(database.get(), { packId: stored.packId, stats })
    .then((out) => { settleCounts(stored, out); return true; });
  let timer = null;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), waitMs);
    if (timer.unref) timer.unref();
  });
  const done = await Promise.race([run, late]);
  clearTimeout(timer);
  if (done) return publicResult(stored);
  stored.counts.fingerprintsChecking = true;
  try {
    stored.counts.fingerprintsWaiting = database.get()
      .prepare("SELECT COUNT(*) AS n FROM face_pack_refs WHERE pack_id = ? AND set_aside = 'pending'").get(stored.packId).n;
  } catch { /* keep the stored count */ }
  const out = publicResult(stored);
  stored.counts.fingerprintsChecking = false;   // settleCounts writes the final counts later
  return out;
}

/** applyStore then finishApply. */
function applyAsync(pack, choices = {}, opts = {}) {
  return finishApply(applyStore(pack, choices, opts), opts);
}

/* ── Take out ──────────────────────────────────────────────────────────── */

/** Another pack has added to this row (or to its memberships). */
function otherPackUses(db, packId, target, rowId) {
  if (target === 'person') {
    return !!db.prepare(`SELECT 1 FROM people_pack_changes WHERE pack_id != ?
      AND ((target = 'person' AND row_id = ?) OR (target = 'member' AND person_id = ?)) LIMIT 1`).get(packId, rowId, rowId)
      || !!db.prepare('SELECT 1 FROM face_pack_refs WHERE pack_id != ? AND person_id = ? LIMIT 1').get(packId, rowId);
  }
  return !!db.prepare(`SELECT 1 FROM people_pack_changes WHERE pack_id != ? AND target IN ('studio', 'member') AND row_id = ? LIMIT 1`)
    .get(packId, rowId);
}

/**
 * The receiver answered a question about this person: "Same person?" No
 * (face_pair_decisions) or "Not this person" on a face (face_person_rejects).
 * Answers outlive Take out (PEOPLE_PACK_SPEC 3.3), and an answer is about a
 * person id, so a person the pack made who holds one stays.
 */
function personAnswered(db, id) {
  return !!db.prepare('SELECT 1 FROM face_pair_decisions WHERE a = ? OR b = ? LIMIT 1').get(id, id)
    || !!db.prepare('SELECT 1 FROM face_person_rejects WHERE person_id = ? LIMIT 1').get(id);
}

function personUsed(db, packId, row, stamp) {
  return row.updated_at !== stamp
    || !!db.prepare('SELECT 1 FROM face_groups WHERE cluster_id = ? LIMIT 1').get(row.id)
    || !!db.prepare('SELECT 1 FROM studio_people WHERE person_id = ? LIMIT 1').get(row.id)
    || personAnswered(db, row.id)
    || otherPackUses(db, packId, 'person', row.id);
}

function studioUsed(db, packId, row, stamp) {
  return row.updated_at !== stamp || row.cover_kind != null
    || !!db.prepare('SELECT 1 FROM media WHERE studio_id = ? LIMIT 1').get(row.id)
    || !!db.prepare('SELECT 1 FROM studio_people WHERE studio_id = ? LIMIT 1').get(row.id)
    || otherPackUses(db, packId, 'studio', row.id);
}

/** Undo one alias / url / field / name change where the row still holds what the pack put there. */
function revertDetail(db, ch) {
  const table = ch.target === 'person' ? 'face_people' : 'studios';
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(ch.row_id);
  if (!row) return false;
  const set = (cols) => {
    const names = Object.keys(cols);
    db.prepare(`UPDATE ${table} SET ${names.map(c => `${c} = ?`).join(', ')} WHERE id = ?`).run(...names.map(c => cols[c]), row.id);
    return true;
  };
  if (ch.change === 'alias') {
    const list = details.aliasList(row.aliases);
    if (!list.includes(ch.value)) return false;
    return set({ aliases: joinOrNull(list.filter(a => a !== ch.value)) });
  }
  if (ch.change === 'url') {
    const list = urlList(row.urls);
    if (!list.includes(ch.value)) return false;
    return set({ urls: joinOrNull(list.filter(u => u !== ch.value)) });
  }
  if (ch.change === 'field') {
    if (ch.field === 'years') {
      if (JSON.stringify([row.year_start, row.year_end]) !== ch.value) return false;
      return set({ year_start: null, year_end: null });
    }
    if (!['description', 'born'].includes(ch.field) || row[ch.field] !== ch.value) return false;
    return set({ [ch.field]: null });
  }
  if (ch.change === 'name') {
    if (row.name !== ch.value || ch.prev == null) return false;
    if (ch.target === 'studio') {
      if (db.prepare('SELECT 1 FROM studios WHERE name_key = ? AND id != ?').get(key(ch.prev), row.id)) return false;
      return set({ name: ch.prev, name_key: key(ch.prev) });
    }
    if (personNameTaken(db, ch.prev, row.id)) return false;
    return set({ name: ch.prev, name_key: faceNameKey(ch.prev) });
  }
  if (ch.change === 'alias-moved') {
    // After the name reverts (removePack's order): back only when the row is
    // no longer called that and has no such other name now.
    const list = details.aliasList(row.aliases);
    if (key(row.name) === key(ch.value) || list.some(a => key(a) === key(ch.value))) return false;
    const at = Math.min(Math.max(Number(ch.prev) || 0, 0), list.length);
    list.splice(at, 0, ch.value);
    try { details.cleanAliases(list); } catch { return false; }   // no longer fits: kept out
    return set({ aliases: joinOrNull(list) });
  }
  return false;
}

/**
 * Take a pack out, in one transaction: its memberships, then the other
 * names, links, fields and names it added (each only where the row still
 * holds exactly what the pack put there), then the people and studios it
 * created that are still untouched (see the header). Rows the receiver has
 * used or edited stay; only their record of the pack goes.
 * @returns {{ counts: { people: { removed, kept }, studios: { removed, kept }, memberships, details: { removed, kept } } }}
 */
function removePack(packId) {
  const db = database.get();
  const pack = db.prepare('SELECT * FROM people_packs WHERE id = ?').get(packId);
  if (!pack) throw httpError(404, 'NOT_FOUND', 'That people pack is not in this library.');
  const counts = { people: { removed: 0, kept: 0 }, studios: { removed: 0, kept: 0 }, memberships: 0, details: { removed: 0, kept: 0 }, fingerprints: 0 };
  let refPeople = [];
  db.transaction(() => {
    // Fingerprints first: a person the pack made is judged on what is left.
    refPeople = db.prepare('SELECT DISTINCT person_id AS p FROM face_pack_refs WHERE pack_id = ?').all(packId).map(r => r.p);
    counts.fingerprints = db.prepare('DELETE FROM face_pack_refs WHERE pack_id = ?').run(packId).changes;
    dropRefOnlyQuestions(db, refPeople);
    packRefs.addRescore(db, refPeople);
    const changes = db.prepare('SELECT * FROM people_pack_changes WHERE pack_id = ? ORDER BY id DESC').all(packId);
    for (const ch of changes.filter(c => c.change === 'added')) {
      counts.memberships += db.prepare('DELETE FROM studio_people WHERE studio_id = ? AND person_id = ?').run(ch.row_id, ch.person_id).changes;
    }
    for (const ch of changes.filter(c => ['alias', 'url', 'field', 'name'].includes(c.change))) {
      if (revertDetail(db, ch)) counts.details.removed++; else counts.details.kept++;
    }
    // Last, and in the order they were taken out: other names a rename dropped.
    for (const ch of changes.filter(c => c.change === 'alias-moved').reverse()) {
      if (revertDetail(db, ch)) counts.details.removed++; else counts.details.kept++;
    }
    for (const ch of changes.filter(c => c.change === 'created')) {
      if (ch.target === 'person') {
        const row = db.prepare('SELECT * FROM face_people WHERE id = ?').get(ch.row_id);
        if (!row || personUsed(db, packId, row, ch.value)) { counts.people.kept++; continue; }
        db.prepare('DELETE FROM face_person_rejects WHERE person_id = ?').run(row.id);
        db.prepare('DELETE FROM face_pair_decisions WHERE a = ? OR b = ?').run(row.id, row.id);
        db.prepare('DELETE FROM face_person_suggestions WHERE a = ? OR b = ?').run(row.id, row.id);
        db.prepare('DELETE FROM face_pack_refs WHERE person_id = ?').run(row.id);   // none left (otherPackUses), kept consistent
        db.prepare('DELETE FROM face_people WHERE id = ?').run(row.id);
        counts.people.removed++;
      } else {
        const row = db.prepare('SELECT * FROM studios WHERE id = ?').get(ch.row_id);
        if (!row || studioUsed(db, packId, row, ch.value)) { counts.studios.kept++; continue; }
        db.prepare('DELETE FROM studios WHERE id = ?').run(row.id);
        counts.studios.removed++;
      }
    }
    db.prepare('DELETE FROM people_pack_changes WHERE pack_id = ?').run(packId);
    db.prepare('DELETE FROM people_packs WHERE id = ?').run(packId);
  })();
  bumpFaces();
  if (refPeople.length) packRefs.changed(refPeople);
  return { counts };
}

/**
 * Unanswered "Same person?" questions of people who have no face groups and
 * no refs left that take part (pending and set-aside refs never compare):
 * only refs could have made them, so they go now (the sorting
 * job re-scores everyone else). Answers live in face_pair_decisions and stay.
 */
function dropRefOnlyQuestions(db, personIds) {
  const bare = db.prepare(`SELECT 1 FROM face_people p WHERE p.id = ?
    AND NOT EXISTS (SELECT 1 FROM face_groups g WHERE g.cluster_id = p.id)
    AND NOT EXISTS (SELECT 1 FROM face_pack_refs r WHERE r.person_id = p.id AND r.set_aside IS NULL)`);
  const del = db.prepare('DELETE FROM face_person_suggestions WHERE a = ? OR b = ?');
  let n = 0;
  for (const pid of personIds) if (bare.get(pid)) n += del.run(pid, pid).changes;
  return n;
}

/**
 * "Remove all imported fingerprints": every pack's refs, in one step. The
 * packs' names, studios and other names stay (Take out removes those).
 * @returns {{ counts: { fingerprints, people } }}
 */
function removeAllFingerprints() {
  const db = database.get();
  let people = [];
  const n = db.transaction(() => {
    people = db.prepare('SELECT DISTINCT person_id AS p FROM face_pack_refs').all().map(r => r.p);
    const removed = db.prepare('DELETE FROM face_pack_refs').run().changes;
    dropRefOnlyQuestions(db, people);
    packRefs.addRescore(db, people);
    return removed;
  })();
  bumpFaces();
  if (people.length) packRefs.changed(people);
  return { counts: { fingerprints: n, people: people.length } };
}

/**
 * Imported fingerprints for the Settings card, newest pack first.
 * setAside: refs the hub check set aside (never compared; the page says so),
 * as { fingerprints, people } overall and per pack; waiting: refs not
 * checked yet (they start working once checked, see hub-check.js).
 * @returns {{ total, people, setAside: { fingerprints, people }, waiting,
 *   packs: { id, label, addedAt, fingerprints, people, models: { [model]: n }, setAside: { fingerprints, people }, waiting }[],
 *   personIds: number[], setAsidePersonIds: number[] }}  personIds: everyone holding a ref (the page can say
 *   "from a people pack"); setAsidePersonIds: people with a set-aside ref
 */
function fingerprintsSummary() {
  const db = database.get();
  const asideRows = db.prepare(`SELECT pack_id, COUNT(*) AS n, COUNT(DISTINCT person_id) AS people FROM face_pack_refs
    WHERE set_aside IN ('hub', 'twin') GROUP BY pack_id`).all();
  const aside = new Map(asideRows.map(r => [r.pack_id, { fingerprints: r.n, people: r.people }]));
  const waiting = new Map(db.prepare(`SELECT pack_id, COUNT(*) AS n FROM face_pack_refs WHERE set_aside = 'pending' GROUP BY pack_id`)
    .all().map(r => [r.pack_id, r.n]));
  const rows = db.prepare(`SELECT pack_id, model, COUNT(*) AS n, COUNT(DISTINCT person_id) AS people
    FROM face_pack_refs GROUP BY pack_id, model`).all();
  const perPack = new Map(db.prepare('SELECT pack_id, COUNT(DISTINCT person_id) AS people FROM face_pack_refs GROUP BY pack_id')
    .all().map(r => [r.pack_id, r.people]));
  const labels = new Map(db.prepare('SELECT id, label, added_at FROM people_packs').all().map(r => [r.id, r]));
  const packs = new Map();
  for (const r of rows) {
    if (!packs.has(r.pack_id)) {
      const l = labels.get(r.pack_id);
      packs.set(r.pack_id, { id: r.pack_id, label: l ? l.label : null, addedAt: l ? l.added_at : null,
        fingerprints: 0, people: perPack.get(r.pack_id) || 0, models: {},
        setAside: aside.get(r.pack_id) || { fingerprints: 0, people: 0 }, waiting: waiting.get(r.pack_id) || 0 });
    }
    const p = packs.get(r.pack_id);
    p.fingerprints += r.n;
    p.models[r.model] = r.n;
  }
  const personIds = db.prepare('SELECT DISTINCT person_id AS p FROM face_pack_refs ORDER BY person_id').all().map(r => r.p);
  const setAsidePersonIds = db.prepare(`SELECT DISTINCT person_id AS p FROM face_pack_refs WHERE set_aside IN ('hub', 'twin')
    ORDER BY person_id`).all().map(r => r.p);
  return {
    total: rows.reduce((a, r) => a + r.n, 0),
    people: personIds.length,
    setAside: { fingerprints: asideRows.reduce((a, r) => a + r.n, 0), people: setAsidePersonIds.length },
    waiting: [...waiting.values()].reduce((a, n) => a + n, 0),
    setAsidePersonIds,
    packs: [...packs.values()].sort((a, b) => b.id - a.id),
    personIds,
  };
}

/**
 * Imported packs, newest first. fingerprints: the pack's refs still in the
 * library now (Remove all imported fingerprints empties it; counts keeps
 * what the import stored); fingerprintsSetAside: how many of those the hub
 * check set aside.
 * @returns {{ packs: { id, label, addedAt, counts, fingerprints }[] }}
 */
function listPacks() {
  const db = database.get();
  const rows = db.prepare('SELECT * FROM people_packs ORDER BY id DESC').all();
  const refs = new Map(db.prepare('SELECT pack_id, COUNT(*) AS n FROM face_pack_refs GROUP BY pack_id').all().map(r => [r.pack_id, r.n]));
  const aside = new Map(db.prepare(`SELECT pack_id, COUNT(*) AS n FROM face_pack_refs WHERE set_aside IN ('hub', 'twin') GROUP BY pack_id`)
    .all().map(r => [r.pack_id, r.n]));
  return {
    packs: rows.map(r => {
      let counts = {};
      try { counts = JSON.parse(r.counts); } catch { /* shown as no counts */ }
      return { id: r.id, label: r.label, addedAt: r.added_at, counts, fingerprints: refs.get(r.id) || 0,
        fingerprintsSetAside: aside.get(r.id) || 0 };
    }),
  };
}

/* ── The pack being looked at (memory only) ────────────────────────────── */

// One at a time: a new upload replaces the last. Holds the file's bytes
// until it opens, then only the decoded pack. Never written anywhere.
let held = null;   // { token, bytes, pack, expiresAt }
let clock = () => Date.now();
let expiryTimer = null;

const expired = () => httpError(410, 'PACK_EXPIRED', 'This people pack is no longer open. Choose the file again.');

function armExpiry() {
  clearTimeout(expiryTimer);
  if (!held) return;
  expiryTimer = setTimeout(() => { if (held && clock() >= held.expiresAt) dropPending(); else armExpiry(); },
    Math.max(1000, held.expiresAt - clock()));
  if (expiryTimer.unref) expiryTimer.unref();
}

/** Keep an uploaded file's bytes for the password step. @returns {string} token */
function holdUpload(bytes) {
  dropPending();
  held = { token: crypto.randomBytes(24).toString('base64url'), bytes, pack: null, expiresAt: clock() + PENDING_MS };
  armExpiry();
  return held.token;
}

/** The held entry for this token, or 410 PACK_EXPIRED. */
function pending(token) {
  if (!held || typeof token !== 'string' || token.length !== held.token.length
    || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(held.token))) throw expired();
  if (clock() >= held.expiresAt) { dropPending(); throw expired(); }
  return held;
}

/** The file opened: keep only the decoded pack, for another 15 minutes. */
function setOpened(token, pack) {
  const h = pending(token);
  h.bytes = null;
  h.pack = pack;
  h.expiresAt = clock() + PENDING_MS;
  armExpiry();
  return h;
}

/** Forget the held pack (all of it when token is left out). */
function dropPending(token) {
  if (token !== undefined && (!held || held.token !== token)) return false;
  if (held && held.bytes) held.bytes.fill(0);
  held = null;
  clearTimeout(expiryTimer);
  return true;
}

module.exports = {
  preview, previewAsync, apply, applyStore, finishApply, applyAsync, removePack, listPacks, planFill,
  removeAllFingerprints, fingerprintsSummary,
  holdUpload, pending, setOpened, dropPending,
  PENDING_MS, ACTIONS_PERSON, ACTIONS_STUDIO, PREVIEW_BUDGET_MS, APPLY_WAIT_MS,
  _setClockForTest(fn) { clock = fn || (() => Date.now()); },
};
