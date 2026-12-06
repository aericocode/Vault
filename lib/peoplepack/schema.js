/**
 * People packs: what is inside the lock, and the rules for reading it
 * (.notes/PEOPLE_PACK_SECURITY.md section 3). A pack comes from another
 * person, so everything here is untrusted until it has passed these checks.
 * Pure functions, no I/O.
 *
 *   encode(pack)   -> Buffer   the exporter's path; runs the same rules, then
 *                              decodes its own output, so Vault never writes a
 *                              pack it would refuse
 *   decode(buffer) -> pack     the importer's path (in the worker)
 *
 * Plaintext = sections, each  type u8 | length u32 BE | bytes:
 *   1  manifest, UTF-8 JSON, required, first, 2 B .. 32 MiB
 *   2  vectors, optional, at most once, a whole number of records
 *   3  pictures, optional, at most once, after the manifest (and after the
 *      vectors when there are any), a whole number of records
 * Any other type, a repeat, a section out of that order, or a length past
 * the end is refused. No padding.
 *
 * Picture record, 27,652 bytes: person u32 BE | 96 x 96 RGB, 8 bits per
 * channel, row-major, no padding (27,648 bytes). RAW PIXELS, never an image
 * file: the receiver never runs an image decoder on another person's bytes;
 * Vault's own JPEG encoder (lib/faces/jpeg.js) makes the picture it shows.
 * At most one per person, in strictly increasing person order (so no
 * repeats), person in range, at most LIMITS.people records. Every byte
 * value is a valid pixel: what the picture shows cannot be checked here.
 * No compression.
 *
 * Manifest (unknown top-level keys refused; unknown keys inside a record are
 * dropped, never stored):
 *   { "format": "vault-people-pack", "schemaVersion": 1, "label"?: text,
 *     "people":  [ { name, aliases?[], urls?[], description?, born?, yearStart?, yearEnd? } ],
 *     "studios": [ { name, aliases?[], urls?[], description?, yearStart?, yearEnd? } ],
 *     "memberships": [ { person, studio, yearStart?, yearEnd? } ] }
 * person / studio are positions in those lists. Nothing carries a database
 * id, path, file name, count, date or app version of the sender.
 *
 * Vector record, 2,054 bytes:
 *   person u32 BE | model u8 (1 IR-50, 2 IR-101) | kind u8 (0 mean, 1 sub-mean)
 *   | 512 x float32 LE
 * The receiver maps the model code to its own model id; a pack never names one.
 *
 * The decoded pack (every array and record frozen; vectors are Float32Array):
 *   { label: string|null,
 *     people:  [{ name, aliases: string[], urls: string[], description, born, yearStart, yearEnd }],
 *     studios: [{ name, aliases: string[], urls: string[], description, yearStart, yearEnd }],
 *     memberships: [{ person, studio, yearStart, yearEnd }],
 *     vectors: [{ person, model: 'adaface-ir50-webface4m'|'adaface-ir101-webface12m',
 *                 kind: 'mean'|'sub-mean', vector: Float32Array(512) }],
 *     pictures: [{ person, width: 96, height: 96, rgb: Uint8Array(27648) }] }
 * Every rgb is a view into ONE ArrayBuffer that holds only the pictures (a
 * copy, never the plaintext, which the worker wipes), so a structured clone
 * or a transfer moves count x 27,648 bytes once.
 * Names are already through cleanLabel, aliases and urls are exactly what
 * detail-fields cleanAliases / cleanUrls keep (so cleanAliases(aliases) ===
 * aliases.join('\n')), and a record is a valid readDetails body as it stands.
 */

const details = require('../detail-fields');
const { PackError } = require('./format');

const FORMAT = 'vault-people-pack';
const SCHEMA_VERSION = 1;

const SECTION_MANIFEST = 1;
const SECTION_VECTORS = 2;
const SECTION_PICTURES = 3;
const SECTION_HEAD = 5;
// Sections in the only order a pack may hold them (each optional but the manifest).
const SECTION_ORDER = Object.freeze([SECTION_MANIFEST, SECTION_VECTORS, SECTION_PICTURES]);

const PICTURE_SIDE = 96;
const PICTURE_PIXELS = PICTURE_SIDE * PICTURE_SIDE * 3;   // 27,648
const PICTURE_RECORD = 4 + PICTURE_PIXELS;               // 27,652

const LIMITS = Object.freeze({
  plaintext: 256 * 1024 * 1024,
  manifest: 32 * 1024 * 1024,
  depth: 6,
  people: 10000,
  studios: 5000,
  memberships: 50000,
  personName: 120,                 // lib/faces/people.js MAX_NAME
  studioName: details.MAX_NAME,    // 200, lib/studios.js
  alias: details.MAX_NAME,         // 200 each
  aliases: 20,                     // per record; joined also <= 5,000 (cleanAliases)
  url: 2000,                       // detail-fields MAX_URL
  urls: 10,                        // per record; joined also <= 5,000 (cleanUrls)
  description: details.MAX_TEXT,   // 5,000
  label: 80,
  vectors: 80000,                  // people x 2 models x 4
  subMeans: 3,                     // per person per model, plus one mean
  pictures: 10000,                 // = people: at most one per person (the size caps bite first, see PEOPLE_PACK_SECURITY)
});

const DIM = 512;
const RECORD = 4 + 1 + 1 + DIM * 4;
const NORM_TOLERANCE = 0.01;
// A sub-mean must sit near its own mean: cosine at least this. Above both
// keepers' join bars (0.402 IR-50, 0.394 IR-101, lib/faces/models.js), so a
// sub-mean is always something Vault itself would put in that person, with a
// margin. Centroids of one person's faces sit well above it; a junk or "hub"
// vector aimed elsewhere does not.
const SUB_MEAN_MIN_COS = 0.5;

const MODELS = Object.freeze({ 1: 'adaface-ir50-webface4m', 2: 'adaface-ir101-webface12m' });
const MODEL_CODES = Object.freeze({ 'adaface-ir50-webface4m': 1, 'adaface-ir101-webface12m': 2 });
const KINDS = Object.freeze({ 0: 'mean', 1: 'sub-mean' });
const KIND_CODES = Object.freeze({ mean: 0, 'sub-mean': 1 });

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const TOP_KEYS = new Set(['format', 'schemaVersion', 'label', 'people', 'studios', 'memberships']);

const MESSAGES = Object.freeze({
  PACK_INVALID: 'This people pack has something in it that Vault cannot accept, so nothing was imported.',
  PACK_EMPTY: 'This people pack has no people or studios in it.',
  PACK_UNSUPPORTED: 'This people pack was made in a way this Vault cannot open. If it came from a newer Vault, update Vault and try again.',
});
const EXPORT_MESSAGE = 'Vault could not put this into a people pack.';

/** `where` is a path like people[3].urls[1] plus what is wrong; never a value from the pack. */
function invalid(where, code = 'PACK_INVALID') {
  return new PackError(code, MESSAGES[code], where);
}

const own = (o, k) => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
// Text, and no lone surrogate halves (JSON "\ud800" parses; SQLite and the page would mangle it).
const isText = (v) => typeof v === 'string' && v.isWellFormed();
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);

/* ── JSON pre-scan ─────────────────────────────────────────────────────── */

/**
 * One pass over the text before JSON.parse: nesting depth, and every object
 * key checked for __proto__ / constructor / prototype and for repeats
 * (JSON.parse would silently keep the last). Strings are skipped with their
 * escapes; a key is decoded with JSON.parse so an escaped spelling of
 * __proto__ is caught too.
 * Malformed text is left for JSON.parse to refuse: for valid JSON this scan
 * sees every key.
 */
function scanJson(text, maxDepth) {
  const stack = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 0x22) {                                  // "
      let j = i + 1;
      while (j < n) {
        const d = text.charCodeAt(j);
        if (d === 0x5c) j += 2;                        // backslash escape
        else if (d === 0x22) break;
        else j++;
      }
      if (j >= n) throw invalid('manifest: unterminated text');
      const top = stack[stack.length - 1];
      if (top && top.keys && top.expectKey) {
        let key;
        try { key = JSON.parse(text.slice(i, j + 1)); } catch { throw invalid('manifest: bad key'); }
        if (FORBIDDEN_KEYS.has(key)) throw invalid('manifest: forbidden key');
        if (top.keys.has(key)) throw invalid('manifest: repeated key');
        top.keys.add(key);
        top.expectKey = false;
      }
      i = j + 1;
      continue;
    }
    if (c === 0x7b || c === 0x5b) {                    // { [
      stack.push(c === 0x7b ? { keys: new Set(), expectKey: true } : { keys: null });
      if (stack.length > maxDepth) throw invalid('manifest: nested too deep');
    } else if (c === 0x7d || c === 0x5d) {             // } ]
      stack.pop();
    } else if (c === 0x2c) {                           // ,
      const top = stack[stack.length - 1];
      if (top && top.keys) top.expectKey = true;
    }
    i++;
  }
}

/* ── Field rules (shared by encode and decode) ─────────────────────────── */

/**
 * Code points that are letters or symbols by Unicode category but draw as
 * nothing: the Hangul fillers (U+115F, U+1160, U+3164, U+FFA0, also
 * Default_Ignorable below) and the braille blank U+2800. Built from code
 * points so no escape in this file can be rewritten into the character.
 */
const BLANK_LOOKING = String.fromCodePoint(0x115f, 0x1160, 0x3164, 0xffa0, 0x2800);
/**
 * One visible character: a letter, number, punctuation or symbol that is not
 * Default_Ignorable (zero-width, variation selectors, fillers, tags) and not
 * blank-looking. Marks (combining accents), spaces, separators, control,
 * format, private-use and unassigned code points never count on their own.
 */
const VISIBLE_CHAR = new RegExp(`(?![\\p{Default_Ignorable_Code_Point}${BLANK_LOOKING}])[\\p{L}\\p{N}\\p{P}\\p{S}]`, 'u');
const hasVisible = (s) => VISIBLE_CHAR.test(s);

function cleanName(v, where, max) {
  if (!isText(v)) throw invalid(`${where}: name must be text`);
  const s = details.cleanLabel(v);
  if (!s) throw invalid(`${where}: name is empty`);
  if (!hasVisible(s)) throw invalid(`${where}: name has nothing visible`);
  if (s.length > max) throw invalid(`${where}: name too long`);
  return s;
}

/**
 * Free text: NFC; line breaks kept as \n and tabs kept; every other control
 * character and every format character (bidi overrides, zero-width) removed.
 * Shown only through the escaping helpers, never as HTML.
 */
function cleanDescription(v, where) {
  if (v === undefined || v === null) return null;
  if (!isText(v)) throw invalid(`${where}: description must be text`);
  if (v.length > LIMITS.description) throw invalid(`${where}: description too long`);
  const s = v.normalize('NFC')
    .replace(/\r\n?|[\p{Zl}\p{Zp}]/gu, '\n')
    .replace(/[\p{Cf}]|(?![\n\t])\p{Cc}/gu, '')
    .trim();
  return s || null;
}

function cleanAliases(v, where) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw invalid(`${where}: aliases must be a list`);
  if (v.length > LIMITS.aliases) throw invalid(`${where}: too many aliases`);
  for (const a of v) {
    if (!isText(a)) throw invalid(`${where}: alias must be text`);
    const c = details.cleanLabel(a);
    if (c.length > LIMITS.alias) throw invalid(`${where}: alias too long`);
    // Empty after cleaning is dropped (as detail-fields does); text that is
    // there but draws as nothing would show a blank other name, so refused.
    if (c && !hasVisible(c)) throw invalid(`${where}: alias has nothing visible`);
  }
  let joined;
  try { joined = details.cleanAliases(v); } catch { throw invalid(`${where}: aliases too long`); }
  return details.aliasList(joined);
}

/** Labels like localhost, router or nas.local name machines on the receiver's own network. */
const LOCAL_SUFFIX = /(^|\.)(localhost|local|localdomain|internal|intranet|lan|home|corp|home\.arpa|arpa)$/;

/**
 * A link a stranger may hand over: detail-fields validUrl (whole http(s)
 * address, no spaces, quotes, angle brackets, backtick, control or format
 * characters), plus: no user name or password, no backslash, and the host
 * must be a public-looking name: no IP address in any spelling (URL turns
 * 0x7f.1 or 2130706433 into 127.0.0.1 first), no localhost, no single-label
 * name and no local-network suffix. So a planted router or Vault address
 * is never one click away. DNS that points a public name at a private
 * address cannot be checked here; Vault never opens these links itself.
 */
function importUrlProblem(s) {
  if (!details.validUrl(s)) return 'not a whole http(s) address';
  if (s.includes('\\')) return 'backslash';
  const authority = s.replace(/^https?:\/\//i, '').split(/[/?#]/)[0];
  if (authority.includes('@')) return 'user name in link';
  let u;
  try { u = new URL(s); } catch { return 'does not parse'; }
  if (u.username || u.password) return 'user name in link';
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return 'no host';
  if (host.startsWith('[') || /^[\d.]+$/.test(host)) return 'ip address host';   // IPv6 keeps its brackets
  if (!host.includes('.')) return 'single-label host';
  if (LOCAL_SUFFIX.test(host)) return 'local network host';
  return null;
}

function cleanUrls(v, where) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw invalid(`${where}: urls must be a list`);
  if (v.length > LIMITS.urls) throw invalid(`${where}: too many links`);
  const out = [];
  for (let i = 0; i < v.length; i++) {
    if (!isText(v[i])) throw invalid(`${where}.urls[${i}]: link must be text`);
    const s = v[i].trim();
    if (!s) continue;
    if (s.length > LIMITS.url) throw invalid(`${where}.urls[${i}]: link too long`);
    const problem = importUrlProblem(s);
    if (problem) throw invalid(`${where}.urls[${i}]: ${problem}`);
    if (!out.includes(s)) out.push(s);
  }
  // The stored form must fit too (5,000 characters joined).
  try { details.cleanUrls(out); } catch { throw invalid(`${where}: links too long`); }
  return out;
}

function cleanYears(rec, where) {
  const ys = own(rec, 'yearStart');
  const ye = own(rec, 'yearEnd');
  // readDetails runs cleanYear on each and the end-needs-start, end-not-before-start check.
  try {
    const p = details.readDetails({ yearStart: ys === undefined ? null : ys, yearEnd: ye === undefined ? null : ye }, null);
    return { yearStart: p.year_start, yearEnd: p.year_end };
  } catch { throw invalid(`${where}: years`); }
}

function cleanBornField(v, where) {
  if (v === undefined) return null;
  try { return details.cleanBorn(v); } catch { throw invalid(`${where}: born`); }
}

function cleanPerson(rec, i) {
  const where = `people[${i}]`;
  if (!isPlainObject(rec)) throw invalid(`${where}: not a record`);
  const { yearStart, yearEnd } = cleanYears(rec, where);
  return Object.freeze({
    name: cleanName(own(rec, 'name'), where, LIMITS.personName),
    aliases: Object.freeze(cleanAliases(own(rec, 'aliases'), where)),
    urls: Object.freeze(cleanUrls(own(rec, 'urls'), where)),
    description: cleanDescription(own(rec, 'description'), where),
    born: cleanBornField(own(rec, 'born'), where),
    yearStart,
    yearEnd,
  });
}

function cleanStudio(rec, i) {
  const where = `studios[${i}]`;
  if (!isPlainObject(rec)) throw invalid(`${where}: not a record`);
  const { yearStart, yearEnd } = cleanYears(rec, where);
  return Object.freeze({
    name: cleanName(own(rec, 'name'), where, LIMITS.studioName),
    aliases: Object.freeze(cleanAliases(own(rec, 'aliases'), where)),
    urls: Object.freeze(cleanUrls(own(rec, 'urls'), where)),
    description: cleanDescription(own(rec, 'description'), where),
    yearStart,
    yearEnd,
  });
}

const isIndex = (v, len) => Number.isInteger(v) && v >= 0 && v < len;

/**
 * The manifest object (parsed JSON, or the exporter's input) checked and
 * rebuilt from known fields only. Duplicate names inside one pack (by
 * labelKey) are refused, not merged: fingerprints and memberships point at
 * positions, so merging could join two people's faces under one name. The
 * exporter has to settle duplicates before encode.
 */
function cleanManifest(m) {
  if (!isPlainObject(m)) throw invalid('manifest: not an object');
  for (const k of Object.keys(m)) if (!TOP_KEYS.has(k)) throw invalid('manifest: unknown top-level key');
  if (own(m, 'format') !== FORMAT) throw invalid('manifest: format');
  const ver = own(m, 'schemaVersion');
  if (!Number.isInteger(ver) || ver < 1) throw invalid('manifest: schemaVersion');
  if (ver > SCHEMA_VERSION) throw invalid(`manifest: schemaVersion ${ver}`, 'PACK_UNSUPPORTED');

  let label = own(m, 'label');
  if (label === undefined || label === null) label = null;
  else {
    if (!isText(label)) throw invalid('label: must be text');
    label = details.cleanLabel(label) || null;
    if (label && label.length > LIMITS.label) throw invalid('label: too long');
    // Like an empty label (after the length check, so an over-long one is still refused).
    if (label && !hasVisible(label)) label = null;
  }

  const list = (key, max) => {
    const v = own(m, key);
    if (!Array.isArray(v)) throw invalid(`${key}: must be a list`);
    if (v.length > max) throw invalid(`${key}: too many`);
    return v;
  };
  const rawPeople = list('people', LIMITS.people);
  const rawStudios = list('studios', LIMITS.studios);
  const rawMembers = list('memberships', LIMITS.memberships);
  if (!rawPeople.length && !rawStudios.length) throw invalid('manifest: nothing in it', 'PACK_EMPTY');

  const people = rawPeople.map(cleanPerson);
  const studios = rawStudios.map(cleanStudio);
  for (const [name, rows] of [['people', people], ['studios', studios]]) {
    const seen = new Map();
    rows.forEach((r, i) => {
      const k = details.labelKey(r.name);
      if (seen.has(k)) throw invalid(`${name}[${i}]: same name as ${name}[${seen.get(k)}]`);
      seen.set(k, i);
    });
  }

  const pairs = new Set();
  const memberships = rawMembers.map((rec, i) => {
    const where = `memberships[${i}]`;
    if (!isPlainObject(rec)) throw invalid(`${where}: not a record`);
    const person = own(rec, 'person');
    const studio = own(rec, 'studio');
    if (!isIndex(person, people.length)) throw invalid(`${where}: person out of range`);
    if (!isIndex(studio, studios.length)) throw invalid(`${where}: studio out of range`);
    const pair = `${person}:${studio}`;
    if (pairs.has(pair)) throw invalid(`${where}: repeated`);
    pairs.add(pair);
    const { yearStart, yearEnd } = cleanYears(rec, where);
    return Object.freeze({ person, studio, yearStart, yearEnd });
  });

  return { label, people: Object.freeze(people), studios: Object.freeze(studios), memberships: Object.freeze(memberships) };
}

/* ── Vectors ───────────────────────────────────────────────────────────── */

/**
 * One fingerprint: exactly 512 finite numbers, not all zero, length 1 within
 * 0.01; re-normalised in float64 and kept as float32.
 * @param {ArrayLike<number>} values
 */
function cleanVector(values, where) {
  if (!values || values.length !== DIM) throw invalid(`${where}: wrong length`);
  let sum = 0;
  for (let k = 0; k < DIM; k++) {
    const x = values[k];
    if (typeof x !== 'number' || !Number.isFinite(x)) throw invalid(`${where}: not a finite number`);
    sum += x * x;
  }
  const norm = Math.sqrt(sum);
  if (norm === 0) throw invalid(`${where}: all zeros`);
  if (Math.abs(norm - 1) > NORM_TOLERANCE) throw invalid(`${where}: length is not 1`);
  const out = new Float32Array(DIM);    // its own buffer, so a structured clone copies 2 KB, not the pack
  for (let k = 0; k < DIM; k++) out[k] = values[k] / norm;
  return out;
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let k = 0; k < DIM; k++) { dot += a[k] * b[k]; na += a[k] * a[k]; nb += b[k] * b[k]; }
  return dot / Math.sqrt(na * nb);
}

/** True when a sub-mean is close enough to its mean to be the same person (exporters filter with this). */
function subMeanFits(mean, sub) {
  return cosine(mean, sub) >= SUB_MEAN_MIN_COS;
}

/**
 * Per person and model: at most one mean and three sub-means, every
 * sub-mean near that mean, no sub-means without a mean.
 * @param {{person:number, model:string, kind:string, vector:Float32Array}[]} vectors
 */
function checkVectorSets(vectors) {
  const sets = new Map();
  vectors.forEach((v, i) => {
    const key = `${v.person}:${v.model}`;
    let s = sets.get(key);
    if (!s) sets.set(key, s = { mean: null, subs: [] });
    if (v.kind === 'mean') {
      if (s.mean) throw invalid(`vectors[${i}]: second mean for one person and model`);
      s.mean = v.vector;
    } else {
      if (s.subs.length >= LIMITS.subMeans) throw invalid(`vectors[${i}]: too many sub-means`);
      s.subs.push({ i, vector: v.vector });
    }
  });
  for (const s of sets.values()) {
    if (!s.subs.length) continue;
    if (!s.mean) throw invalid(`vectors[${s.subs[0].i}]: sub-mean without a mean`);
    for (const sub of s.subs) if (!subMeanFits(s.mean, sub.vector)) throw invalid(`vectors[${sub.i}]: sub-mean far from its mean`);
  }
}

function readVectors(buf, peopleCount) {
  if (buf.length === 0 || buf.length % RECORD !== 0) throw invalid('vectors: section length');
  const count = buf.length / RECORD;
  if (count > LIMITS.vectors) throw invalid('vectors: too many');
  const out = [];
  const tmp = new Float64Array(DIM);
  for (let i = 0; i < count; i++) {
    const at = i * RECORD;
    const where = `vectors[${i}]`;
    const person = buf.readUInt32BE(at);
    const model = MODELS[buf[at + 4]];
    const kind = KINDS[buf[at + 5]];
    if (!isIndex(person, peopleCount)) throw invalid(`${where}: person out of range`);
    if (!model) throw invalid(`${where}: unknown model code`);
    if (!kind) throw invalid(`${where}: unknown kind`);
    for (let k = 0; k < DIM; k++) tmp[k] = buf.readFloatLE(at + 6 + k * 4);
    out.push({ person, model, kind, vector: cleanVector(tmp, where) });
  }
  checkVectorSets(out);
  return out.map(Object.freeze);
}

/** The exporter's vector list, same rules as readVectors. */
function cleanVectorInput(list, peopleCount) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw invalid('vectors: must be a list');
  if (list.length > LIMITS.vectors) throw invalid('vectors: too many');
  const out = list.map((v, i) => {
    const where = `vectors[${i}]`;
    if (!isPlainObject(v)) throw invalid(`${where}: not a record`);
    const person = own(v, 'person');
    const model = own(v, 'model');
    const kind = own(v, 'kind');
    if (!isIndex(person, peopleCount)) throw invalid(`${where}: person out of range`);
    if (typeof model !== 'string' || !Object.prototype.hasOwnProperty.call(MODEL_CODES, model)) throw invalid(`${where}: unknown model`);
    if (typeof kind !== 'string' || !Object.prototype.hasOwnProperty.call(KIND_CODES, kind)) throw invalid(`${where}: unknown kind`);
    const values = own(v, 'vector');
    if (!(values instanceof Float32Array || values instanceof Float64Array || Array.isArray(values))) throw invalid(`${where}: vector must be numbers`);
    return { person, model, kind, vector: cleanVector(values, where) };
  });
  checkVectorSets(out);
  return out;
}

/* ── Pictures ──────────────────────────────────────────────────────────── */

/**
 * The pictures section: whole records, at most one per person in strictly
 * increasing person order, every person in range, at most LIMITS.pictures.
 * The pixels are copied into one ArrayBuffer of their own (the plaintext is
 * wiped after decode); each rgb is a view into it.
 */
function readPictures(buf, peopleCount) {
  if (buf.length === 0 || buf.length % PICTURE_RECORD !== 0) throw invalid('pictures: section length');
  const count = buf.length / PICTURE_RECORD;
  if (count > LIMITS.pictures) throw invalid('pictures: too many');
  let last = -1;
  for (let i = 0; i < count; i++) {
    const person = buf.readUInt32BE(i * PICTURE_RECORD);
    if (!isIndex(person, peopleCount)) throw invalid(`pictures[${i}]: person out of range`);
    if (person <= last) throw invalid(`pictures[${i}]: person repeated or out of order`);
    last = person;
  }
  const store = new Uint8Array(count * PICTURE_PIXELS);
  const out = [];
  for (let i = 0; i < count; i++) {
    const at = i * PICTURE_RECORD;
    const rgb = store.subarray(i * PICTURE_PIXELS, (i + 1) * PICTURE_PIXELS);
    rgb.set(buf.subarray(at + 4, at + PICTURE_RECORD));
    out.push(Object.freeze({ person: buf.readUInt32BE(at), width: PICTURE_SIDE, height: PICTURE_SIDE, rgb }));
  }
  return out;
}

/** The exporter's picture list, same rules as readPictures. */
function cleanPictureInput(list, peopleCount) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw invalid('pictures: must be a list');
  if (list.length > LIMITS.pictures) throw invalid('pictures: too many');
  let last = -1;
  return list.map((p, i) => {
    const where = `pictures[${i}]`;
    if (!isPlainObject(p)) throw invalid(`${where}: not a record`);
    const person = own(p, 'person');
    if (!isIndex(person, peopleCount)) throw invalid(`${where}: person out of range`);
    if (person <= last) throw invalid(`${where}: person repeated or out of order`);
    last = person;
    if (own(p, 'width') !== PICTURE_SIDE || own(p, 'height') !== PICTURE_SIDE) throw invalid(`${where}: size`);
    const rgb = own(p, 'rgb');
    if (!(rgb instanceof Uint8Array) || rgb.length !== PICTURE_PIXELS) throw invalid(`${where}: pixels`);
    return { person, rgb };
  });
}

/* ── Sections ──────────────────────────────────────────────────────────── */

function readSections(buf) {
  const found = new Map();
  let at = 0;
  let rank = -1;
  while (at < buf.length) {
    if (buf.length - at < SECTION_HEAD) throw invalid('sections: cut short');
    const type = buf[at];
    const len = buf.readUInt32BE(at + 1);
    at += SECTION_HEAD;
    if (len > buf.length - at) throw invalid('sections: length past the end');
    const r = SECTION_ORDER.indexOf(type);
    if (r < 0) throw invalid(`sections: unknown type ${type}`);
    if (found.has(type)) throw invalid(`sections: type ${type} repeated`);
    if (found.size === 0 && type !== SECTION_MANIFEST) throw invalid('sections: manifest must come first');
    if (r < rank) throw invalid(`sections: type ${type} out of order`);
    rank = r;
    found.set(type, buf.subarray(at, at + len));
    at += len;
  }
  if (!found.has(SECTION_MANIFEST)) throw invalid('sections: no manifest');
  return found;
}

function parseManifest(bytes) {
  if (bytes.length > LIMITS.manifest) throw invalid('manifest: too big');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes); } catch { throw invalid('manifest: not UTF-8'); }
  scanJson(text, LIMITS.depth);
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw invalid('manifest: not JSON'); }
  return parsed;
}

/**
 * Read and check a decrypted pack.
 * @param {Buffer|Uint8Array} buffer plaintext from format.open
 * @returns {Readonly<object>} the pack, shape in the header comment
 * @throws {PackError} PACK_INVALID | PACK_EMPTY | PACK_UNSUPPORTED, with `reason`
 */
function decode(buffer) {
  if (!(buffer instanceof Uint8Array)) throw invalid('not a buffer');
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.length);
  if (buf.length > LIMITS.plaintext) throw invalid('plaintext too big');
  const sections = readSections(buf);
  const m = cleanManifest(parseManifest(sections.get(SECTION_MANIFEST)));
  const vecBytes = sections.get(SECTION_VECTORS);
  const vectors = vecBytes ? readVectors(vecBytes, m.people.length) : [];
  const picBytes = sections.get(SECTION_PICTURES);
  const pictures = picBytes ? readPictures(picBytes, m.people.length) : [];
  return Object.freeze({
    label: m.label,
    people: m.people,
    studios: m.studios,
    memberships: m.memberships,
    vectors: Object.freeze(vectors),
    pictures: Object.freeze(pictures),
  });
}

/** The manifest JSON bytes encode writes for a cleaned manifest (cleanManifest's shape). */
function manifestBytes(m) {
  const manifest = { format: FORMAT, schemaVersion: SCHEMA_VERSION };
  if (m.label) manifest.label = m.label;
  manifest.people = m.people.map(compact);
  manifest.studios = m.studios.map(compact);
  manifest.memberships = m.memberships.map(compact);
  return Buffer.from(JSON.stringify(manifest), 'utf8');
}

/**
 * The plaintext length encode would produce for an exporter's pack whose
 * records are already clean (export.js builds them that way), without
 * writing the vectors or pictures: what the exporter checks against the
 * file cap before anything is sealed.
 * @param {{ label?, people, studios, memberships, vectors?, pictures? }} pack
 * @returns {number}
 */
function plaintextSize(pack) {
  const m = { label: pack.label || null, people: pack.people || [], studios: pack.studios || [], memberships: pack.memberships || [] };
  let n = SECTION_HEAD + manifestBytes(m).length;
  const v = (pack.vectors || []).length;
  const p = (pack.pictures || []).length;
  if (v) n += SECTION_HEAD + v * RECORD;
  if (p) n += SECTION_HEAD + p * PICTURE_RECORD;
  return n;
}

/** Records written compactly: empty and null fields left out (decode fills them back). */
function compact(rec) {
  const out = {};
  for (const [k, v] of Object.entries(rec)) {
    if (v === null || (Array.isArray(v) && !v.length)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Build the plaintext of a pack. Same rules as decode, applied to the
 * exporter's input; the result is decoded once more before it is returned.
 * @param {{ label?, people, studios, memberships, vectors? }} pack decoded shape;
 *   vectors may be Float32Array, Float64Array or number arrays of 512
 * @returns {Buffer}
 * @throws {PackError} PACK_INVALID | PACK_EMPTY, message for the exporter, `reason` saying where
 */
function encode(pack) {
  let m, vectors, pictures;
  try {
    if (!isPlainObject(pack)) throw invalid('pack: not an object');
    for (const k of Object.keys(pack)) if (!TOP_KEYS.has(k) && k !== 'vectors' && k !== 'pictures') throw invalid('pack: unknown key');
    m = cleanManifest({
      format: FORMAT, schemaVersion: SCHEMA_VERSION,
      label: own(pack, 'label'), people: own(pack, 'people'), studios: own(pack, 'studios'), memberships: own(pack, 'memberships'),
    });
    vectors = cleanVectorInput(own(pack, 'vectors'), m.people.length);
    pictures = cleanPictureInput(own(pack, 'pictures'), m.people.length);
  } catch (e) {
    if (e instanceof PackError && e.code === 'PACK_INVALID') e.message = EXPORT_MESSAGE;
    throw e;
  }
  const json = manifestBytes(m);
  if (json.length > LIMITS.manifest) throw new PackError('PACK_INVALID', EXPORT_MESSAGE, 'manifest: too big');
  const total = SECTION_HEAD + json.length + (vectors.length ? SECTION_HEAD + vectors.length * RECORD : 0)
    + (pictures.length ? SECTION_HEAD + pictures.length * PICTURE_RECORD : 0);
  if (total > LIMITS.plaintext) throw new PackError('PACK_INVALID', EXPORT_MESSAGE, 'plaintext too big');

  const parts = [];
  const head = (type, len) => { const h = Buffer.alloc(SECTION_HEAD); h[0] = type; h.writeUInt32BE(len, 1); return h; };
  parts.push(head(SECTION_MANIFEST, json.length), json);
  if (vectors.length) {
    const vb = Buffer.alloc(vectors.length * RECORD);
    vectors.forEach((v, i) => {
      const at = i * RECORD;
      vb.writeUInt32BE(v.person, at);
      vb[at + 4] = MODEL_CODES[v.model];
      vb[at + 5] = KIND_CODES[v.kind];
      for (let k = 0; k < DIM; k++) vb.writeFloatLE(v.vector[k], at + 6 + k * 4);
    });
    parts.push(head(SECTION_VECTORS, vb.length), vb);
  }
  if (pictures.length) {
    const pb = Buffer.alloc(pictures.length * PICTURE_RECORD);
    pictures.forEach((p, i) => {
      const at = i * PICTURE_RECORD;
      pb.writeUInt32BE(p.person, at);
      pb.set(p.rgb, at + 4);
    });
    parts.push(head(SECTION_PICTURES, pb.length), pb);
  }
  const out = Buffer.concat(parts);
  try {
    decode(out);
  } catch (e) {
    // Float32 rounding could in theory move a borderline sub-mean; never ship it.
    throw new PackError('PACK_INVALID', EXPORT_MESSAGE, `self-check: ${e.reason || e.message}`);
  }
  return out;
}

module.exports = {
  encode, decode, subMeanFits, importUrlProblem, hasVisible, plaintextSize, EXPORT_MESSAGE,
  FORMAT, SCHEMA_VERSION, LIMITS, MESSAGES, DIM, RECORD, SUB_MEAN_MIN_COS, NORM_TOLERANCE,
  MODELS, KINDS, PICTURE_SIDE, PICTURE_PIXELS, PICTURE_RECORD, SECTION_HEAD,
};
