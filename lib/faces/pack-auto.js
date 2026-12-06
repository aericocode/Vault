/**
 * People packs: "Name sure matches" (owner, 2026-12-05: "would have thought
 * that the fingerprinting would make it so these would auto blend"). On by
 * default per pack (people_packs.name_sure, chosen in the look step,
 * switchable in the Settings card). With it OFF a pack's fingerprints only
 * ever make questions, exactly as before (pack-refs.js).
 *
 * With it ON, a fingerprint that passed the hub check (set_aside IS NULL)
 * names faces by itself under the rule Vault uses for its own faces, never a
 * looser one:
 *
 *   a. Arriving faces (the sorting job, people-sort.js header). Own faces
 *      decide first: the job decides with PLAIN centroids, every face counted
 *      in its plain home (the person it would be in had no pack named
 *      anything: its own person, or for a face with a LIVE record, see
 *      LIVE_SQL, the record's from_person, which may have no row: a
 *      "ghost"). That is the decision of the same library with no pack. A
 *      plain join into a real person is an ordinary join, never recorded.
 *      A plain join into a ghost goes where the ghost's faces are (pack
 *      person P), recorded, when allowJoin still allows it; else the ghost
 *      gets its row and the face goes there. Only a face the plain decision
 *      would start a person with may take the pack path: the best pack person
 *      by their pack centroid normalise(n x all own faces + REF_WEIGHT x
 *      packMean) (refs of packs with it on), at the join bar, joinMargin
 *      above every other person (the higher of their plain and pack
 *      centroids), at the people bar against P's own faces when P has any,
 *      and allowJoin (P named and shown, a pack with it on still has refs for
 *      P in that model, no Undo block for that face and P, no reject, no
 *      "different" answer, the within-file rule below). Recorded with a new
 *      ghost as its plain home. Unclear faces never take it.
 *
 *   b. Unnamed people already in the library, at the end of the user's own
 *      "Check fingerprints" (fp-check.js), never at import and never by
 *      itself: mergeSteps. An unnamed person U merges into pack person P when
 *        - U is untouched (eligibleSql: no name, not hidden, not favourite,
 *          no chosen cover, no other names, links, description, notes, born
 *          or years, no studio, no "Same person?" answer at all, no "Not this
 *          person" reject against U, no face of U placed or confirmed by the
 *          user (person_locked / confirmed), no hidden face, no face in
 *          another model, no pack refs);
 *        - cos(U's own centroid, P's join vector) >= the join bar (mightLikely
 *          = joinNamed for the model) and at least the join margin
 *          (mightMargin = joinMargin) above U's best OTHER person: every other
 *          pack person (their join vectors) and every other person in the
 *          library, hidden people included, as the sorting job's margin;
 *        - no reject of P against a face of U, no block from an Undo, and
 *          P is named, shown and still has refs of a pack with it on;
 *        - the per-person cap (CAP_PER_PERSON unnamed people per pack person
 *          per check, best scores first) and the within-file rule hold;
 *        - the ones taken for P look like one person: each at the model's
 *          people bar against every other one taken and against P's own
 *          faces. If not, none is merged into P in this check (counted as
 *          different).
 *      The rest stay questions. Every P's vector is read BEFORE any merge of
 *      the check, so one merge never makes the next one easier (no chaining).
 *
 *   c. Never across models (refs are compared only in their model, U's faces
 *      must all be in the library's model), never from pending or set-aside
 *      refs (loadMeans), never into a hidden person.
 *
 * The within-file rule (lib/faces/analyze.js): within one file, faces of one
 * person are grouped into ONE face group (frames merged at GROUP_THRESHOLD,
 * near-duplicate groups that never share a frame merged too), so two face
 * groups of the same file are two different people. A pack-caused join or
 * merge that would put two face groups of one file in a person is refused
 * (left as a question), against the person's existing faces and the other
 * faces merged in the same check.
 *
 * Provenance, face_pack_auto (lib/database.js): one row per (group, pack)
 * for every pack with it on that held refs for the person in that model when
 * the face was named (several packs: recorded against each of them; any of
 * them undone puts the face back). how 'joined' | 'merged'; from_person =
 * the face's plain home (U for a merge, the ghost for an arrival); for
 * 'merged' prev = U's timestamps and the group's marks, so undo recreates U
 * with the same id (face_people is AUTOINCREMENT: ids are never reused, so
 * the id is free) and the exact grouping.
 *
 * Undo (undoPackTx: "Undo these names" and Take out). A recorded face the
 * user acted on since stays and is counted as kept. Acted on means any of:
 * the face is no longer in the person it was named into (moved, "Not this
 * person", merged away with its person), it is person_locked or confirmed
 * (the user added, moved or confirmed it, answered "Is this X?" Yes, or
 * chose it as the cover), it is hidden, or the person's name changed since
 * it was named (LIVE_SQL is the same rule). A merge of whole people ("Same
 * person?" Yes, "Might also be" Yes, Merge) is not a decision about each
 * face: it locks the survivor's faces except the live ones, and when the
 * pack person is merged away their live records follow the faces to the
 * survivor (liveBeforeMerge / mergeFollowTx). A live face whose plain home
 * is itself one of the merged people is locked like the rest: with no pack
 * that merge would have brought it in too.
 * Every other face goes back into its plain home, made again with the same
 * id when it has no row (a merged one with its old marks): exactly the
 * grouping without the pack, so no sorting run is started. A block row stops
 * any pack from naming that face into that person again.
 *
 * Exported fingerprints (lib/peoplepack/export.js): a person's own-model
 * fingerprint is computed from their face groups, however they were named.
 * They are the receiver's own files. See PEOPLE_PACK_SECURITY "As built" for
 * what that means for a name spreading.
 */

const database = require('../database');
const packRefs = require('./pack-refs');
const { peopleThresholds } = require('./thresholds');

// Unnamed people one pack person may take in through one "Check fingerprints".
// A pack person that matches more is unusual (the sorting job puts most
// faces of one person together, so an honest pack person meets a few
// unnamed people): past it the rest stay questions.
const CAP_PER_PERSON = 25;
// Dot products per scan pass in mergeSteps (as hub-check HUB_MAX_DOTS): more
// pack people make more passes; more candidates than the margin pass can
// afford are left as questions.
const MERGE_MAX_DOTS = 50e6;

const nowIso = () => new Date().toISOString();

/* ── Joins (people-sort.js) ────────────────────────────────────────────── */

/**
 * A record is LIVE while the face is still where the pack put it and the
 * user has not acted on it (see the header): in that person, not locked,
 * not confirmed, not hidden, and the person's name is the one it was named
 * under. Exactly the faces Undo would put back. `a` = face_pack_auto, `lg`
 * its face group, `lp` the person.
 */
const LIVE_SQL = `JOIN face_groups lg ON lg.id = a.group_id AND lg.cluster_id = a.person_id
  AND lg.person_locked = 0 AND lg.confirmed = 0 AND lg.hidden = 0
  JOIN face_people lp ON lp.id = a.person_id AND lp.name_key IS a.name_key`;

/**
 * Every face with a live record: Map<groupId, { from, person }>, from = the
 * person the face would be in without any pack (its plain home, see the
 * header; null only for rows of an earlier build), person = where it is.
 */
function liveHomes(db) {
  const out = new Map();
  for (const r of db.prepare(`SELECT a.group_id AS g, a.person_id AS p, MIN(a.from_person) AS f FROM face_pack_auto a ${LIVE_SQL}
    GROUP BY a.group_id, a.person_id`).iterate()) {
    out.set(r.g, { from: r.f == null ? null : r.f, person: r.p });
  }
  return out;
}

/** Which of these person ids have a row (the rest are plain homes with no row: see the header). */
function existingIds(db, ids) {
  const out = new Set();
  const list = [...new Set(ids)].filter(Number.isInteger);
  for (let i = 0; i < list.length; i += 500) {
    const chunk = list.slice(i, i + 500);
    for (const r of db.prepare(`SELECT id FROM face_people WHERE id IN (${chunk.map(() => '?').join(',')})`).all(...chunk)) out.add(r.id);
  }
  return out;
}

/** Packs with "name sure matches" on that hold refs taking part for this person in this pack model. */
function packsFor(db, pid, packModel) {
  if (!packModel) return [];
  return db.prepare(`SELECT DISTINCT r.pack_id AS p FROM face_pack_refs r JOIN people_packs k ON k.id = r.pack_id AND k.name_sure = 1
    WHERE r.person_id = ? AND r.model = ? AND r.kind = 'mean' AND r.set_aside IS NULL ORDER BY r.pack_id`).all(pid, packModel).map(r => r.p);
}

/** Two face groups of one file never go in one person by a pack (the within-file rule, see the header). */
function sameFileTaken(db, gid, pid) {
  return !!db.prepare(`SELECT 1 FROM face_groups o WHERE o.cluster_id = ? AND o.id != ?
    AND o.media_id = (SELECT media_id FROM face_groups WHERE id = ?) LIMIT 1`).get(pid, gid, gid);
}

/**
 * May a pack put this face in pack person `pid` (see the header, a)? Inside
 * the sorting job's transaction. `from`: the face's plain home when it is
 * one already (a person with no row whose faces this pack put in pid).
 * @returns {number[]|null} the packs to record it against, or null (refused).
 */
function allowJoin(db, gid, pid, libModel, from = null) {
  const p = db.prepare('SELECT name, hidden FROM face_people WHERE id = ?').get(pid);
  if (!p || p.name == null || p.hidden) return null;
  const packs = packsFor(db, pid, packRefs.packModelOf(libModel));
  if (!packs.length) return null;
  if (db.prepare('SELECT 1 FROM face_pack_auto_blocks WHERE group_id = ? AND person_id = ?').get(gid, pid)) return null;
  if (db.prepare('SELECT 1 FROM face_person_rejects WHERE group_id = ? AND person_id = ?').get(gid, pid)) return null;
  if (from != null && db.prepare("SELECT 1 FROM face_pair_decisions WHERE a = ? AND b = ? AND decision = 'different'")
    .get(Math.min(from, pid), Math.max(from, pid))) return null;
  if (sameFileTaken(db, gid, pid)) return null;
  return packs;
}

function recordRows(db, gid, pid, packs, how, { from = null, prev = null, at = nowIso() } = {}) {
  const key = db.prepare('SELECT name_key FROM face_people WHERE id = ?').get(pid);
  const ins = db.prepare(`INSERT INTO face_pack_auto (group_id, pack_id, person_id, how, from_person, prev, name_key, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(group_id, pack_id) DO UPDATE SET person_id = excluded.person_id,
    how = excluded.how, from_person = excluded.from_person, prev = excluded.prev, name_key = excluded.name_key, at = excluded.at`);
  for (const pk of packs) ins.run(gid, pk, pid, how, from, prev == null ? null : JSON.stringify(prev), key ? key.name_key : null, at);
}

/** An arriving face a pack put in pid (allowJoin's packs); from = its plain home. Inside the sorting job's transaction. */
function recordJoin(db, gid, pid, packs, from) {
  recordRows(db, gid, pid, packs, 'joined', { from });
}

/* ── Unnamed people, at the end of "Check fingerprints" ────────────────── */

/**
 * The untouched-unnamed-person rule (see the header, b). ? = person id,
 * then the library model twice.
 */
const ELIGIBLE_SQL = `SELECT 1 FROM face_people p WHERE p.id = ?
  AND p.name IS NULL AND p.hidden = 0 AND p.favorite = 0 AND p.cover_group_id IS NULL
  AND p.aliases IS NULL AND p.urls IS NULL AND p.description IS NULL AND p.notes IS NULL
  AND p.born IS NULL AND p.year_start IS NULL AND p.year_end IS NULL
  AND NOT EXISTS (SELECT 1 FROM studio_people s WHERE s.person_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM face_pair_decisions d WHERE d.a = p.id OR d.b = p.id)
  AND NOT EXISTS (SELECT 1 FROM face_person_rejects r WHERE r.person_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM face_pack_refs f WHERE f.person_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM face_groups g WHERE g.cluster_id = p.id
    AND (g.person_locked != 0 OR g.confirmed != 0 OR g.hidden != 0 OR g.model != ?))
  AND EXISTS (SELECT 1 FROM face_groups g WHERE g.cluster_id = p.id AND g.model = ?)`;

/** Something ties U and P apart: a reject of P on a face of U, or a block from an Undo. */
const APART_SQL = `SELECT 1 FROM face_groups g WHERE g.cluster_id = ? AND (
  EXISTS (SELECT 1 FROM face_person_rejects r WHERE r.group_id = g.id AND r.person_id = ?)
  OR EXISTS (SELECT 1 FROM face_pack_auto_blocks b WHERE b.group_id = g.id AND b.person_id = ?)) LIMIT 1`;

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/**
 * Merge untouched unnamed people into pack people (see the header, b), as a
 * generator in the hub check's slices (it never yields with a statement open
 * or inside a transaction). stats (optional): namedFaces, namedPeople are
 * added to as merges are written.
 * @returns {{ checked: boolean, faces: number, people: number, merged: number,
 *   capped: number, sameFile: number, different: number, left: number, persons: number[], auto: number[] }}
 *   faces / people: face groups named, pack people who got them; merged:
 *   unnamed people merged; capped / sameFile / different / left: unnamed
 *   people that cleared the bar but stay questions (over the cap, the
 *   within-file rule, not looking like one person, past the comparison
 *   budget); persons: pack people who took faces; auto: every pack person
 *   with refs of a pack with it on now
 */
function* mergeSteps(db, clock, stats = null) {
  const out = { checked: false, faces: 0, people: 0, merged: 0, capped: 0, sameFile: 0, different: 0, left: 0, persons: [], auto: [] };
  const hub = require('../peoplepack/hub-check');
  const store = require('./store');
  const state = packRefs.faceState();
  const libModel = state.model;
  const packModel = libModel ? packRefs.packModelOf(libModel) : null;
  if (!state.on || !packModel || hub.switchRunning(db)) return out;
  const means = packRefs.loadMeans(db, { auto: true }).get(libModel);
  if (!means || !means.size) return out;
  out.checked = true;
  out.auto = [...means.keys()];
  const th = peopleThresholds(libModel);
  const bar = Math.max(th.mightLikely, th.joinNamed);
  const margin = Math.max(th.mightMargin, th.joinMargin);

  // 1. Each pack person's join vector: their own faces in this model blended
  // with their auto mean, as the sorting job's join centroid.
  const own = db.prepare(`SELECT g.id, v.embedding FROM face_groups g JOIN face_vectors v ON v.group_id = g.id
    WHERE g.cluster_id = ? AND g.model = ? AND g.hidden = 0 ORDER BY g.id, v.id`);
  const P = [];   // { pid, q }
  const ownOf = new Map();   // pid -> P's own faces' centroid (normalised), when P has faces here
  for (const [pid, ref] of means) {
    let sum = null, n = 0, gid = null, gs = null;
    const flush = () => {
      if (!gs) return;
      const l = Math.sqrt(dot(gs, gs)) || 1;
      if (!sum) sum = new Float32Array(gs.length);
      if (gs.length === sum.length) { for (let k = 0; k < gs.length; k++) sum[k] += gs[k] / l; n++; }
      gs = null;
    };
    for (const r of own.all(pid, libModel)) {
      if (r.id !== gid) { flush(); gid = r.id; }
      const e = store.decodeEmbedding(r.embedding);
      if (!gs) gs = new Float32Array(e.length);
      if (e.length === gs.length) for (let k = 0; k < e.length; k++) gs[k] += e[k];
    }
    flush();
    if (sum && sum.length !== ref.length) continue;   // another vector length: refs never mix models
    P.push({ pid, q: packRefs.blend(sum, n, ref) });
    if (sum && n > 0) {
      const l = Math.sqrt(dot(sum, sum));
      if (l > 0) ownOf.set(pid, sum.map(x => x / l));
    }
    if (clock.due()) yield;
  }
  if (!P.length) return out;
  const isP = new Set(P.map(p => p.pid));

  // 2. Unnamed people (shown ones only) against every pack person: those whose
  // best pack person clears the bar. Pack people in batches that fit the budget.
  const unnamedCount = Math.max(1, db.prepare(`SELECT COUNT(DISTINCT g.cluster_id) AS n FROM face_groups g
    JOIN face_people p ON p.id = g.cluster_id AND p.name IS NULL AND p.hidden = 0 WHERE g.model = ? AND g.hidden = 0`).get(libModel).n);
  const batch = Math.max(1, Math.floor(MERGE_MAX_DOTS / unnamedCount));
  // Two numbers per unnamed person; a centroid is kept only once it clears the bar.
  const best = new Map();   // U -> { vec|null, to, score, second }
  for (let at = 0; at < P.length; at += batch) {
    const part = P.slice(at, at + batch);
    yield* hub.scanSteps(db, libModel, (pid, name, vec) => {
      let b = best.get(pid);
      if (!b) { b = { vec: null, to: null, score: -Infinity, second: -1 }; best.set(pid, b); }
      for (const p of part) {
        const s = dot(vec, p.q);
        if (s > b.score) { if (b.score !== -Infinity) b.second = b.score; b.score = s; b.to = p.pid; } else if (s > b.second) b.second = s;
      }
      if (b.score >= bar && !b.vec) b.vec = vec;
    }, clock, { named: false });
  }
  let cands = [...best].filter(([, b]) => b.vec && b.score >= bar && b.score - b.second >= margin)
    .map(([u, b]) => ({ u, ...b }));
  best.clear();
  if (!cands.length) return out;

  // 3. Untouched ones only; their faces and files, read once.
  const eligible = db.prepare(ELIGIBLE_SQL);
  const apart = db.prepare(APART_SQL);
  const groupsOf = db.prepare('SELECT id, media_id FROM face_groups WHERE cluster_id = ? ORDER BY id');
  const kept = [];
  for (const c of cands) {
    if (!eligible.get(c.u, libModel, libModel) || apart.get(c.u, c.to, c.to)) continue;
    const gs = groupsOf.all(c.u);
    c.groups = gs.map(g => g.id);
    c.media = gs.map(g => g.media_id);
    kept.push(c);
    if (clock.due()) yield;
  }
  cands = kept;
  if (!cands.length) return out;

  // 4. The margin over every other person in the library (hidden people
  // too, as the sorting job's margin): one more pass, within the budget.
  const everyone = Math.max(1, db.prepare(`SELECT COUNT(DISTINCT cluster_id) AS n FROM face_groups
    WHERE model = ? AND hidden = 0 AND cluster_id IS NOT NULL`).get(libModel).n);
  const room = Math.max(1, Math.floor(MERGE_MAX_DOTS / everyone));
  cands.sort((a, b) => (b.score - a.score) || (a.u - b.u));
  if (cands.length > room) { out.left += cands.length - room; cands = cands.slice(0, room); }
  for (const c of cands) c.other = -1;
  yield* hub.scanSteps(db, libModel, (pid, name, vec) => {
    if (isP.has(pid)) return;   // pack people were compared through their join vectors (step 2)
    for (const c of cands) {
      if (c.u === pid) continue;
      const s = dot(c.vec, vec);
      if (s > c.other) c.other = s;
    }
  }, clock, { named: null, withHidden: true });

  // 5. Per pack person: best first, the cap, the within-file rule.
  const { joinOk } = require('./people-sort');
  const byP = new Map();
  for (const c of cands) {
    const second = Math.max(c.second, c.other);
    if (!joinOk({ pid: c.to, score: c.score, second }, true, th) || c.score < bar || c.score - second < margin) continue;
    if (!byP.has(c.to)) byP.set(c.to, []);
    byP.get(c.to).push(c);
  }
  const filesOf = db.prepare('SELECT DISTINCT media_id AS m FROM face_groups WHERE cluster_id = ?');
  const plan = [];   // [pid, cands]
  for (const [pid, list] of byP) {
    const files = new Set(filesOf.all(pid).map(r => r.m));
    const take = [];
    for (const c of list) {
      if (take.length >= CAP_PER_PERSON) { out.capped++; continue; }
      const mine = new Set(c.media);
      if (mine.size !== c.media.length || c.media.some(m => files.has(m))) { out.sameFile++; continue; }
      for (const m of c.media) files.add(m);
      take.push(c);
    }
    // They must look like one person: each against every other one taken
    // and against P's own faces, at the model's people bar. Otherwise none
    // of them is merged in this check (a fingerprint that is the average of
    // several strangers would pull in all of them).
    const ownC = ownOf.get(pid);
    let same = true;
    for (let i = 0; same && i < take.length; i++) {
      if (ownC && dot(take[i].vec, ownC) < th.people) same = false;
      for (let j = 0; same && j < i; j++) if (dot(take[i].vec, take[j].vec) < th.people) same = false;
    }
    if (!same) { out.different += take.length; continue; }
    if (take.length) plan.push([pid, take]);
  }

  // 6. Write, one transaction per pack person, everything checked again inside it.
  const groupNow = db.prepare('SELECT id FROM face_groups WHERE cluster_id = ? ORDER BY id');
  const pRow = db.prepare('SELECT name, hidden FROM face_people WHERE id = ?');
  const uRow = db.prepare('SELECT created_at, updated_at FROM face_people WHERE id = ?');
  const gRow = db.prepare('SELECT person_locked, confirmed, recheck_ask, recheck_from, sort_held FROM face_groups WHERE id = ?');
  const move = db.prepare('UPDATE face_groups SET cluster_id = ? WHERE id = ? AND cluster_id = ?');
  const persons = new Set();
  for (const [pid, take] of plan) {
    const at = nowIso();
    const done = db.transaction(() => {
      const p = pRow.get(pid);
      if (!p || p.name == null || p.hidden) return 0;
      const packs = packsFor(db, pid, packModel);
      if (!packs.length) return 0;
      let faces = 0;
      for (const c of take) {
        if (!eligible.get(c.u, libModel, libModel) || apart.get(c.u, pid, pid)) continue;
        const now = groupNow.all(c.u).map(r => r.id);
        if (now.length !== c.groups.length || now.some((id, i) => id !== c.groups[i])) continue;   // changed since it was read
        const pt = uRow.get(c.u);
        for (const gid of c.groups) {
          const g = gRow.get(gid);
          recordRows(db, gid, pid, packs, 'merged', { from: c.u, at,
            prev: { g: { person_locked: g.person_locked, confirmed: g.confirmed, recheck_ask: g.recheck_ask, recheck_from: g.recheck_from },
              p: { created_at: pt.created_at, updated_at: pt.updated_at } } });
          move.run(pid, gid, c.u);
          faces++;
        }
        // Faces the join re-check took out of P are back in it: nothing left to offer (as a merge does).
        db.prepare(`UPDATE face_groups SET recheck_from = NULL WHERE cluster_id = ? AND recheck_from = ?
          AND id IN (${c.groups.map(() => '?').join(',')})`).run(pid, pid, ...c.groups);
        store.pruneEmptyPeople(db, [c.u]);   // U has no face left: it goes, with its open questions
        out.merged++;
      }
      if (faces) packRefs.addRescore(db, [pid]);
      return faces;
    })();
    if (done) {
      out.faces += done;
      persons.add(pid);
      if (stats) { stats.namedFaces = (stats.namedFaces || 0) + done; stats.namedPeople = persons.size; }
      store.bumpPeople();
    }
    if (clock.due()) yield;
  }
  out.people = persons.size;
  out.persons = [...persons];
  return out;
}

/* ── A user's merge (people.js mergeInto) ──────────────────────────────── */

/**
 * Before a user's merge moves anything, inside its transaction: the live
 * records of faces in the people being merged (`into` and `from`, people
 * with a row) whose plain home is not one of those people. Those faces stay
 * the pack's: not locked by the merge, their records follow them
 * (mergeFollowTx). A live face whose plain home is one of the merged people
 * is left out: with no pack the same merge brings it in, so it is locked as
 * every other face of the survivor.
 * @returns {{ keep: Set<number>, rows: Array<[number, number]> }} keep: group
 *   ids; rows: [group_id, pack_id] of their live records
 */
function liveBeforeMerge(db, into, from) {
  const ids = [into, ...from];
  const merged = new Set(ids);
  const rows = db.prepare(`SELECT a.group_id AS g, a.pack_id AS k, a.from_person AS f FROM face_pack_auto a ${LIVE_SQL}
    WHERE a.person_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids));
  const home = new Set(rows.filter(r => r.f != null && merged.has(r.f)).map(r => r.g));
  const rest = rows.filter(r => !home.has(r.g));
  return { keep: new Set(rest.map(r => r.g)), rows: rest.map(r => [r.g, r.k]) };
}

/**
 * After the merge moved the faces, before the survivor's name is written:
 * the kept live records now name `into` under its final name key (`key`),
 * so they stay live and Undo still puts the faces back in their plain home.
 * A plain home that was merged away is now the survivor (with no pack its
 * faces would be there). Undo's blocks follow the person, as "Not this
 * person" rejects do.
 */
function mergeFollowTx(db, into, from, live, key) {
  const upd = db.prepare('UPDATE face_pack_auto SET person_id = ?, name_key = ? WHERE group_id = ? AND pack_id = ?');
  for (const [g, k] of live.rows) upd.run(into, key ?? null, g, k);
  if (!from.length) return;
  const list = JSON.stringify(from);
  db.prepare('UPDATE face_pack_auto SET from_person = ? WHERE from_person IN (SELECT value FROM json_each(?))').run(into, list);
  db.prepare(`INSERT OR IGNORE INTO face_pack_auto_blocks (group_id, person_id, pack_id, at)
    SELECT group_id, ?, pack_id, at FROM face_pack_auto_blocks WHERE person_id IN (SELECT value FROM json_each(?))`).run(into, list);
  db.prepare('DELETE FROM face_pack_auto_blocks WHERE person_id IN (SELECT value FROM json_each(?))').run(list);
}

/* ── Undo ──────────────────────────────────────────────────────────────── */

/**
 * Put back what a pack named (see the header), inside the caller's
 * transaction. @returns {{ restored: number, kept: number, people: number[],
 *   from: number[] }} restored / kept: faces; people: pack people who lost
 *   faces; from: the plain homes the faces went back to (made again when
 *   they had no row)
 */
function undoPackTx(db, packId) {
  const out = { restored: 0, kept: 0, people: [], from: [] };
  const rows = db.prepare('SELECT * FROM face_pack_auto WHERE pack_id = ? ORDER BY group_id').all(packId);
  if (!rows.length) return out;
  const group = db.prepare('SELECT id, cluster_id, person_locked, confirmed, hidden FROM face_groups WHERE id = ?');
  const person = db.prepare('SELECT name_key FROM face_people WHERE id = ?');
  const exists = db.prepare('SELECT 1 FROM face_people WHERE id = ?');
  const dropOne = db.prepare('DELETE FROM face_pack_auto WHERE group_id = ? AND pack_id = ?');
  const dropAll = db.prepare('DELETE FROM face_pack_auto WHERE group_id = ?');
  const block = db.prepare('INSERT OR IGNORE INTO face_pack_auto_blocks (group_id, person_id, pack_id, at) VALUES (?, ?, ?, ?)');
  const back = db.prepare(`UPDATE face_groups SET cluster_id = ?, person_locked = ?, confirmed = ?, recheck_ask = ?, recheck_from = ?, sort_held = 0
    WHERE id = ? AND cluster_id = ?`);
  const insNew = db.prepare('INSERT INTO face_people (created_at, updated_at) VALUES (?, ?)');
  const people = new Set(), from = new Set();
  const at = nowIso();
  for (const r of rows) {
    const g = group.get(r.group_id);
    if (!g) { dropAll.run(r.group_id); continue; }   // the face is gone (file deleted)
    const p = person.get(r.person_id);
    // The same rule as LIVE_SQL (the sorting job's plain homes).
    const acted = g.cluster_id !== r.person_id || g.person_locked || g.confirmed || g.hidden
      || !p || (p.name_key ?? null) !== (r.name_key ?? null);
    if (acted) { out.kept++; dropOne.run(r.group_id, packId); continue; }
    let prev = {};
    try { prev = JSON.parse(r.prev || '{}') || {}; } catch { prev = {}; }
    const pg = r.how === 'merged' ? (prev.g || {}) : {};
    // Back to its plain home: the person it would be in without the pack,
    // made again with the same id when it has no row (ids are never reused).
    let home = Number.isInteger(r.from_person) ? r.from_person : null;
    if (home != null && !exists.get(home)) {
      const pt = prev.p || {};
      db.prepare('INSERT INTO face_people (id, created_at, updated_at) VALUES (?, ?, ?)')
        .run(home, pt.created_at || r.at || at, pt.updated_at || r.at || at);
    }
    if (home == null) home = Number(insNew.run(at, at).lastInsertRowid);   // a row of an earlier build: a person of its own
    back.run(home, pg.person_locked ? 1 : 0, pg.confirmed ? 1 : 0, pg.recheck_ask ?? null, pg.recheck_from ?? null,
      r.group_id, r.person_id);
    from.add(home);
    block.run(r.group_id, r.person_id, packId, at);
    dropAll.run(r.group_id);   // no pack names it any more
    people.add(r.person_id);
    out.restored++;
  }
  out.people = [...people];
  out.from = [...from];
  // Their "Same person?" questions follow on the sorting job's next run.
  packRefs.addRescore(db, [...people, ...from]);
  return out;
}

/**
 * After an undo committed: caches only. No sorting run is started: every
 * face put back is already in its plain home, and the people whose
 * questions change wait in face_meta pack_rescore for the job's next run.
 */
function afterUndo() {
  try { require('./store').bumpPeople(); } catch { /* faces not loaded */ }
  try { require('./candidates').reset(); } catch { /* not loaded */ }
}

/**
 * POST /api/peoplepacks/:id/undo-names: put back what this pack named and
 * switch "name sure matches" off for it, in one transaction.
 * @returns {{ counts: { restored, kept }, nameSure: false }}
 */
function undoNames(packId) {
  const db = database.get();
  if (!db.prepare('SELECT 1 FROM people_packs WHERE id = ?').get(packId)) {
    throw Object.assign(new Error('That people pack is not in this library.'), { status: 404, code: 'NOT_FOUND' });
  }
  const res = db.transaction(() => {
    const r = undoPackTx(db, packId);
    db.prepare('UPDATE people_packs SET name_sure = 0 WHERE id = ?').run(packId);
    return r;
  })();
  afterUndo(res);
  return { counts: { restored: res.restored, kept: res.kept }, nameSure: false };
}

/**
 * POST /api/peoplepacks/:id/name-sure { on }: the pack's setting. Nothing is
 * started: the sorting job reads the new centroids on its next run (the
 * people counter moves so it rebuilds them), and unnamed people are merged
 * only at the end of a "Check fingerprints".
 */
function setNameSure(packId, on) {
  const db = database.get();
  if (typeof on !== 'boolean') throw Object.assign(new Error('on must be true or false'), { status: 400, code: 'BAD_INPUT' });
  const n = db.prepare('UPDATE people_packs SET name_sure = ? WHERE id = ?').run(on ? 1 : 0, packId).changes;
  if (!n) throw Object.assign(new Error('That people pack is not in this library.'), { status: 404, code: 'NOT_FOUND' });
  packRefs.dropped();
  return { id: packId, nameSure: on };
}

/** Faces each pack named that Undo would put back (live records): Map<packId, { faces, people }>. */
function namedCounts(db = database.get()) {
  return new Map(db.prepare(`SELECT a.pack_id AS k, COUNT(DISTINCT a.group_id) AS faces, COUNT(DISTINCT a.person_id) AS people
    FROM face_pack_auto a ${LIVE_SQL} GROUP BY a.pack_id`).all()
    .map(r => [r.k, { faces: r.faces, people: r.people }]));
}

/** Faces of this person a pack named that Undo would put back (the person page's line). */
function namedInPerson(db, pid) {
  return db.prepare(`SELECT COUNT(DISTINCT a.group_id) AS n FROM face_pack_auto a ${LIVE_SQL}
    WHERE a.person_id = ?`).get(pid).n;
}

module.exports = {
  CAP_PER_PERSON, MERGE_MAX_DOTS, ELIGIBLE_SQL, LIVE_SQL,
  liveHomes, existingIds, packsFor, allowJoin, recordJoin, sameFileTaken, mergeSteps, liveBeforeMerge, mergeFollowTx,
  undoPackTx, afterUndo, undoNames, setNameSure,
  namedCounts, namedInPerson,
};
