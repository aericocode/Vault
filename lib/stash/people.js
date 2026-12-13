/**
 * Import from Stash, the people part (STASH_IMPORT_SPEC row "People"): the
 * handler plugged into the engine's people seam (job.setPeopleHandler, see
 * index.js for ctx), and the Look's new / existing counts.
 *
 * Only performers with at least one matched Vault file come in. Each lands on
 * the Vault person of the same name (ensurePerson: an existing one, hidden
 * ones included, is reused exactly as it is) or a new one made from the
 * Stash details, and is linked to every matched file through the explicit
 * person-to-file link (lib/faces/file-links.js, source 'stash').
 *
 * Import log rows (stash_import_items, per Stash library):
 *   person          performer id -> the Vault person it landed on (created or
 *                   reused). A re-run uses this person even if the user renamed
 *                   them; a person the user deleted since is not made again
 *                   and gets no new links.
 *   person-created  performer id -> the person this import made (for the picture).
 *   person-picture  performer id -> the picture row stored, or null when the
 *                   picture was looked at and not used (not a picture Vault
 *                   reads, or the person had a face or a picture by then).
 *
 * Pictures: a person this import made, who has a Stash picture and still no
 * face and no picture, gets it as their picture: decoded by ffmpeg pinned to
 * the format the bytes start like (frames.decodeImageBuffer, as studio
 * covers), re-encoded by Vault's own JPEG encoder and stored the way people
 * pack pictures are (lib/faces/pack-pictures.js) with pack_id 0, which no
 * pack ever has (people_packs ids start at 1), so no pack's Take out removes
 * it. Shown only while the person has no face (people.js pictureUrlOf).
 *
 * Every write is a short transaction with the log row that records it, and
 * ctx.tick() runs between them: a cancel or lock leaves a consistent
 * library and a second Add finishes the job. Nothing here starts background
 * work (no face scan, no name matching, no sorting).
 */

'use strict';

const database = require('../database');
const details = require('../detail-fields');
const { usableFormat, DECODE } = require('./picture');

const MAX_NAME = 120;           // file-links.js / people.js cleanName
const LINK_BATCH = 500;         // files linked per transaction
const STASH_PICTURE_PACK = 0;   // face_pack_pictures.pack_id for pictures from Stash (never a real pack)
const PICTURE_SIDE = 256;

let hooks = { decode: null };

const oneLine = (v) => String(v).replace(/\s+/g, ' ').trim();
const present = (v) => v != null && oneLine(v) !== '';

/** Vault's name for a performer: Stash name, plus " (disambiguation)" when set. null: no usable name. */
function vaultName(p) {
  const base = details.cleanLabel(p && p.name != null ? p.name : '');
  if (!base) return null;
  const dis = details.cleanLabel(p.disambiguation != null ? p.disambiguation : '');
  if (!dis) return base.length > MAX_NAME ? base.slice(0, MAX_NAME).trim() : base;
  const suffix = ` (${dis})`;
  if (base.length + suffix.length <= MAX_NAME) return base + suffix;
  // Too long: keep the disambiguation whole when it is short, so two long
  // names that differ only by it stay two people.
  if (suffix.length <= MAX_NAME / 2) return base.slice(0, MAX_NAME - suffix.length).trim() + suffix;
  return (base + suffix).slice(0, MAX_NAME).trim();
}

/** A Stash date at its precision (0 day, 1 month, 2 year; none: as precise as written). */
function datePart(value, precision) {
  if (!present(value)) return null;
  const m = /^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?/.exec(oneLine(value));
  if (!m) return null;
  const p = precision == null ? 0 : Number(precision);
  if (p >= 2 || !m[2]) return m[1];
  if (p === 1 || !m[3]) return `${m[1]}-${m[2]}`;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

const yearOf = (value) => {
  const m = present(value) ? /^(\d{4})/.exec(oneLine(value)) : null;
  return m ? Number(m[1]) : null;
};

const GENDER = {
  MALE: 'Male', FEMALE: 'Female',
  TRANSGENDER_MALE: 'Transgender man', TRANSGENDER_FEMALE: 'Transgender woman',
  INTERSEX: 'Intersex', NON_BINARY: 'Non-binary',
};
const plainEnum = (v) => {
  const s = oneLine(v);
  if (GENDER[s.toUpperCase()]) return GENDER[s.toUpperCase()];
  if (!/^[A-Z_]+$/.test(s)) return s;
  const w = s.toLowerCase().replace(/_/g, ' ');
  return w.charAt(0).toUpperCase() + w.slice(1);
};

let regionNames = null;
function countryName(v) {
  const s = oneLine(v);
  if (!/^[A-Za-z]{2}$/.test(s)) return s;
  try {
    if (!regionNames) regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
    const n = regionNames.of(s.toUpperCase());
    return n && n.toUpperCase() !== s.toUpperCase() ? n : s;
  } catch { return s; }
}

const num = (v) => {
  if (!present(v)) return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 10) / 10 : null;
};
const withUnit = (v, unit) => {
  if (!present(v)) return null;
  const n = num(v);
  return n != null ? `${n} ${unit}` : oneLine(v);   // an older Stash kept some as text
};

const CIRCUMCISED = { CUT: 'Yes', UNCUT: 'No' };

/** Two plain years ("2010 - 2018", "2010-2018", "2010 to 2018"), or null. */
function twoYears(text) {
  const m = /^\s*(\d{4})\s*(?:-|–|—|to)\s*(\d{4})\s*$/i.exec(String(text));
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return b >= a ? [a, b] : null;
}

// Columns handled by name, or left out (rating, Stash ids, timestamps, auto tag, the picture).
const HANDLED = new Set([
  'id', 'name', 'disambiguation', 'gender', 'birthdate', 'birthdate_precision', 'ethnicity', 'country', 'eye_color',
  'height', 'height_cm', 'measurements', 'fake_tits', 'tattoos', 'piercings', 'favorite', 'details', 'death_date',
  'death_date_precision', 'hair_color', 'weight', 'penis_length', 'circumcised', 'career_start', 'career_start_precision',
  'career_end', 'career_end_precision', 'career_length', 'image_blob', 'aliases', 'url', 'twitter', 'instagram', 'checksum',
  'rating', 'rating100', 'ignore_auto_tag', 'created_at', 'updated_at',
  'aliasList', 'urlList', 'customFields', 'imageBlob',
]);
const LEFT_OUT = /(^id$|_id$|_at$|_blob$|_precision$|^rating|^ignore_)/;

/**
 * What a new Vault person gets from a Stash performer (ensurePerson's
 * details). null: no usable name.
 */
function personDetails(p) {
  const name = vaultName(p);
  if (!name) return null;
  const notes = [];
  const line = (label, v) => { if (present(v)) notes.push(`${label}: ${oneLine(v)}`); };

  line('Gender', present(p.gender) ? plainEnum(p.gender) : null);
  line('Height', withUnit(p.height != null ? p.height : p.height_cm, 'cm'));
  line('Weight', withUnit(p.weight, 'kg'));
  line('Country', present(p.country) ? countryName(p.country) : null);
  line('Ethnicity', present(p.ethnicity) ? plainEnum(p.ethnicity) : null);
  line('Hair', present(p.hair_color) ? plainEnum(p.hair_color) : null);
  line('Eyes', present(p.eye_color) ? plainEnum(p.eye_color) : null);
  line('Tattoos', p.tattoos);
  line('Piercings', p.piercings);
  line('Died', datePart(p.death_date, p.death_date_precision));
  line('Breast implants', p.fake_tits);
  line('Penis length', withUnit(p.penis_length, 'cm'));
  line('Circumcised', present(p.circumcised) ? (CIRCUMCISED[oneLine(p.circumcised).toUpperCase()] || plainEnum(p.circumcised)) : null);

  // Years active: date columns (newer Stash), or a career length that is plainly two years.
  let yearStart = yearOf(p.career_start);
  let yearEnd = yearOf(p.career_end);
  if (yearStart == null && yearEnd == null && present(p.career_length)) {
    const yy = twoYears(p.career_length);
    if (yy) [yearStart, yearEnd] = yy;
    else line('Career', p.career_length);
  }
  if (yearEnd != null && (yearStart == null || yearEnd < yearStart)) {
    // Vault's years need a start and an end that is not before it: keep what Stash said in notes.
    line('Career ended', datePart(p.career_end, p.career_end_precision) || yearEnd);
    yearEnd = null;
  }

  // Links Vault cannot keep as links (not whole web addresses, as an older Stash kept twitter handles).
  const urls = Array.isArray(p.urlList) ? p.urlList.filter(present).map(oneLine) : [];
  const otherLinks = urls.filter((u) => !details.validUrl(u));
  if (otherLinks.length) line('Other links', otherLinks.join(', '));

  // Any other column a newer Stash adds that holds the user's text or numbers.
  for (const [k, v] of Object.entries(p)) {
    if (HANDLED.has(k) || LEFT_OUT.test(k) || v == null || typeof v === 'object' || typeof v === 'boolean') continue;
    if (!present(v)) continue;
    const label = k.replace(/_/g, ' ');
    line(label.charAt(0).toUpperCase() + label.slice(1), v);
  }

  for (const c of p.customFields || []) {
    if (present(c.field) && present(c.value)) notes.push(`${oneLine(c.field)}: ${oneLine(c.value)}`);
  }

  const out = { name };
  if (Array.isArray(p.aliasList) && p.aliasList.length) out.aliases = p.aliasList;
  const goodUrls = urls.filter((u) => details.validUrl(u));
  if (goodUrls.length) out.urls = goodUrls;
  const born = datePart(p.birthdate, p.birthdate_precision);
  if (born) out.born = born;
  if (present(p.details)) out.description = String(p.details).trim();
  if (p.favorite === 1 || p.favorite === true || p.favorite === '1') out.favorite = true;
  if (yearStart != null) out.yearStart = yearStart;
  if (yearEnd != null) out.yearEnd = yearEnd;
  if (present(p.measurements)) out.measurements = oneLine(p.measurements);
  if (notes.length) out.notes = notes.join('\n');
  return out;
}

/** Performer id -> matched Vault file ids, in performer id order. */
function filesByPerformer(links) {
  const m = new Map();
  for (const l of links || []) {
    for (const pid of l.performerIds || []) {
      let a = m.get(pid);
      if (!a) m.set(pid, a = []);
      a.push(l.mediaId);
    }
  }
  return new Map([...m].sort((a, b) => a[0] - b[0]).map(([k, v]) => [k, [...new Set(v)]]));
}

/**
 * The Look's people counts: of the performers with a matched file, how many
 * would make a new Vault person and how many land on one that exists (by
 * name, or the person an earlier run brought in). Read only. A performer
 * whose person the user deleted since an earlier run is in neither (not
 * brought in again). Two performers that come to the same new name count
 * one new and one existing (they share the person).
 */
async function lookCounts(db, sourceKey, performers, withFiles, tick = async () => {}, { links = null, pictures = false } = {}) {
  const log = require('./log');
  const keys = new Map();   // name key -> person id
  for (const r of db.prepare('SELECT id, name FROM face_people WHERE name IS NOT NULL').iterate()) {
    const k = details.labelKey(r.name);
    if (!keys.has(k)) keys.set(k, r.id);
  }
  const alive = db.prepare('SELECT 1 FROM face_people WHERE id = ?');
  const linked = db.prepare('SELECT 1 FROM media_people WHERE person_id = ? AND media_id = ?');
  const files = links ? filesByPerformer(links) : null;
  // An existing person an Add would change nothing for: every file already
  // linked, and no picture still to bring (one this import made, not tried yet).
  const settled = (pid, personId) => {
    if (!files) return false;
    if ((files.get(pid) || []).some((m) => !linked.get(personId, m))) return false;
    const p = performers.get(pid);
    if (pictures && p && p.imageBlob && log.item(db, sourceKey, 'person-created', pid) != null
      && log.item(db, sourceKey, 'person-picture', pid) === undefined) return false;
    return true;
  };
  let fresh = 0;
  let existing = 0;
  let removed = 0;
  let upToDate = 0;
  for (const id of [...withFiles].sort((a, b) => a - b)) {
    await tick();
    const logged = log.item(db, sourceKey, 'person', id);
    if (logged !== undefined) {
      if (logged != null && alive.get(logged)) { existing++; if (settled(id, logged)) upToDate++; }
      else removed++;   // brought in before, removed by the user since: stays removed
      continue;
    }
    const name = vaultName(performers.get(id));
    if (!name) continue;
    const k = details.labelKey(name);
    if (keys.has(k)) {
      existing++;
      const pid = keys.get(k);
      if (pid != null && settled(id, pid)) upToDate++;
    } else { fresh++; keys.set(k, null); }
  }
  return { new: fresh, existing, removed, ...(files ? { upToDate } : {}) };
}

/* ── The handler ─────────────────────────────────────────────────────── */

function emptySummary() {
  // leftOut is the total; leftOutWhy splits it: noFile (no matched Vault file),
  // removed (the user deleted the person, before this run or during it),
  // noName (no name Vault can use).
  return { created: 0, reused: 0, leftOut: 0, leftOutWhy: { noFile: 0, removed: 0, noName: 0 }, links: { added: 0, already: 0 }, pictures: { added: 0, failed: 0 } };
}

async function decodePicture(buf, format) {
  if (hooks.decode) return hooks.decode(buf, format);
  const frames = require('../faces/frames');
  const { encodeJpeg } = require('../faces/jpeg');
  const packPictures = require('../faces/pack-pictures');
  const frame = await frames.decodeImageBuffer(buf, { maxSide: PICTURE_SIDE, format, timeoutMs: DECODE.timeoutMs });
  return encodeJpeg(frame, packPictures.QUALITY);
}

/**
 * The people seam handler (lib/stash/index.js PEOPLE SEAM for ctx).
 * @returns {{ created, reused, leftOut, links: { added, already }, pictures: { added, failed } }}
 */
async function importPeople(ctx) {
  const { db, performers, tick, progress, log } = ctx;
  const fileLinks = require('../faces/file-links');
  const out = emptySummary();
  const byId = new Map((performers || []).map((p) => [p.id, p]));
  const files = filesByPerformer(ctx.links);
  const leave = (why) => { out.leftOut++; out.leftOutWhy[why]++; };
  for (const id of byId.keys()) if (!files.has(id)) leave('noFile');
  for (const id of [...files.keys()]) if (!byId.has(id)) files.delete(id);

  const alive = db.prepare('SELECT 1 FROM face_people WHERE id = ?');
  const have = db.prepare('SELECT COUNT(*) AS n FROM media_people WHERE person_id = ? AND media_id IN (SELECT value FROM json_each(?))');
  // Links an import made (source 'stash'), this one or another Stash library's: each library
  // records the ones it stands behind, and Take out removes a link only when no other library does.
  const stashLinkedIn = db.prepare("SELECT media_id FROM media_people WHERE person_id = ? AND source = 'stash' AND media_id IN (SELECT value FROM json_each(?))");
  let total = 0;
  for (const ids of files.values()) total += ids.length;
  let done = 0;
  progress(0, total);

  for (const [pid, mediaIds] of files) {
    const logged = log.item('person', pid);
    let personId = null;
    let why = 'noName';
    if (logged !== undefined) {
      why = 'removed';
      // Brought in before: the same person, whatever they are called now; gone if the user deleted them.
      if (logged != null && alive.get(logged)) personId = logged;
    } else {
      const d = personDetails(byId.get(pid));
      if (d) {
        const r = db.transaction(() => {
          const got = fileLinks.ensurePerson(d);
          log.setItem('person', pid, got.id);
          // What the import wrote (Take out keeps a person whose details changed since).
          if (got.created) log.setItem('person-created', pid, got.id, { details: require('./takeout').personDetailsHash(db, got.id) });
          return got;
        })();
        if (r.created) out.created++; else out.reused++;
        personId = r.id;
      }
    }
    if (personId == null) {
      leave(why);
      done += mediaIds.length;
      progress(done, total);
      await tick();
      continue;
    }
    for (let i = 0; i < mediaIds.length; i += LINK_BATCH) {
      const chunk = mediaIds.slice(i, i + LINK_BATCH);
      // The user may remove this person between two chunks (the Faces tab
      // stays usable during an Add): then they are left out, and the Add
      // goes on with the next person.
      const linked = db.transaction(() => {
        if (!alive.get(personId)) return false;
        const json = JSON.stringify(chunk);
        out.links.already += have.get(personId, json).n;
        out.links.added += fileLinks.linkFiles(personId, chunk, 'stash').added;
        // The import links this library stands behind (added now, or by another Stash library before).
        if (log.addLink) for (const r of stashLinkedIn.all(personId, json)) log.addLink(personId, r.media_id);
        return true;
      })();
      if (!linked) {
        leave('removed');
        done += mediaIds.length - i;
        progress(done, total);
        await tick();
        break;
      }
      done += chunk.length;
      progress(done, total);
      await tick();
    }
  }

  await pictures(ctx, files, byId, out);
  return out;
}

/** Pictures for the people this import made (any run), once each. */
async function pictures(ctx, files, byId, out) {
  const { db, tick, log } = ctx;
  const todo = [];
  for (const pid of files.keys()) {
    const p = byId.get(pid);
    if (!p || !p.imageBlob) continue;
    const personId = log.item('person-created', pid);
    if (personId == null || log.item('person-picture', pid) !== undefined) continue;
    todo.push({ pid, personId, blob: p.imageBlob });
  }
  if (!todo.length) return;
  const packPictures = require('../faces/pack-pictures');
  const frames = require('../faces/frames');
  const covered = db.prepare(`SELECT 1 FROM face_people p WHERE p.id = ? AND (p.cover_group_id IS NOT NULL
    OR EXISTS (SELECT 1 FROM face_groups g WHERE g.cluster_id = p.id)
    OR EXISTS (SELECT 1 FROM face_pack_pictures x WHERE x.person_id = p.id))`);
  const alive = db.prepare('SELECT 1 FROM face_people WHERE id = ?');
  for (const t of todo) {
    await tick(true);
    if (!alive.get(t.personId)) { log.setItem('person-picture', t.pid, null); continue; }
    if (covered.get(t.personId)) { log.setItem('person-picture', t.pid, null); continue; }
    let buf = null;
    try { buf = await ctx.readBlob(t.blob); } catch (err) { if (err && err.code === 'STASH_CANCELED') throw err; }
    if (!buf) { out.pictures.failed++; continue; }   // not there in this copy (a later run with the pictures may add it)
    // JPEG, PNG or WebP of a size a picture can be (lib/stash/picture.js), and
    // ffmpeg is pinned to that format: never a picture bomb, never a probe.
    const format = frames.sniffBufferFormat(buf) && usableFormat(buf);
    let jpeg = null;
    if (format) {
      try { jpeg = await decodePicture(buf, format); } catch { jpeg = null; }
    }
    // The vault may have locked while ffmpeg ran: tick throws then, before any write.
    await tick(true);
    if (!jpeg) {
      out.pictures.failed++;
      log.setItem('person-picture', t.pid, null);   // the same bytes will not read better next time
      continue;
    }
    // A plain library: ffmpeg writes the file first (Vault never writes a
    // picture file itself), stopped after the same time limit as the decode;
    // the row that points at it lands only once it is whole. No tick between
    // the two, so a cancel never leaves a written file waiting for its row.
    let ticket = null;
    try {
      ticket = await packPictures.prepare(jpeg, { timeoutMs: DECODE.timeoutMs });
    } catch (err) {
      if (err && err.code === 'VAULT_LOCKED') await tick(true);   // locked: stops the import the usual way
      out.pictures.failed++;
      continue;                                       // a later run tries again
    }
    try {
      const stored = db.transaction(() => {
        if (!alive.get(t.personId) || covered.get(t.personId)) { log.setItem('person-picture', t.pid, null); return false; }
        const rowId = packPictures.putTx(db, t.personId, STASH_PICTURE_PACK, jpeg, new Date().toISOString(), ticket);
        log.setItem('person-picture', t.pid, rowId);
        return true;
      })();
      if (stored) {
        out.pictures.added++;
        require('../faces/store').bumpPeople({ membership: false });
      }
    } catch (err) {
      out.pictures.failed++;
      packPictures.sweepSoon();   // bytes written for a row that never committed
    } finally {
      ticket.settle(db);          // no row: its file goes now
    }
  }
}

module.exports = {
  importPeople, lookCounts, personDetails, vaultName, datePart, emptySummary,
  STASH_PICTURE_PACK,
  _setForTest(o = {}) { hooks = { ...hooks, ...o }; },
};
