/**
 * Small Stash databases for the import tests, built from Stash's own schema
 * (the CREATE TABLE statements below are copied from Stash 0.31.1, schema
 * 85, as found in a real stash-go.sqlite), and a tiny zip writer that can
 * also write the hostile zips the backup reader must refuse.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const Database = require('better-sqlite3');

const SCHEMA = `
CREATE TABLE \`blobs\` (\`checksum\` varchar(255) NOT NULL PRIMARY KEY, \`blob\` blob);
CREATE TABLE \`files\` (
  \`id\` integer not null primary key autoincrement, \`basename\` varchar(255) NOT NULL, \`zip_file_id\` integer,
  \`parent_folder_id\` integer not null, \`size\` integer NOT NULL, \`mod_time\` datetime not null,
  \`created_at\` datetime not null, \`updated_at\` datetime not null, CHECK (\`basename\` != ''));
CREATE TABLE \`files_fingerprints\` (\`file_id\` integer NOT NULL, \`type\` varchar(255) NOT NULL, \`fingerprint\` blob NOT NULL,
  PRIMARY KEY (\`file_id\`, \`type\`, \`fingerprint\`));
CREATE TABLE "folders" (\`id\` integer not null primary key autoincrement, \`basename\` varchar(255) NOT NULL, \`path\` varchar(255) NOT NULL,
  \`parent_folder_id\` integer, \`zip_file_id\` integer, \`mod_time\` datetime not null, \`created_at\` datetime not null, \`updated_at\` datetime not null);
CREATE TABLE "groups" (\`id\` integer not null primary key autoincrement, \`name\` varchar(255) not null, \`aliases\` varchar(255),
  \`duration\` integer, \`date\` date, \`rating\` tinyint, \`studio_id\` integer, \`director\` varchar(255), "description" text,
  \`created_at\` datetime not null, \`updated_at\` datetime not null, \`front_image_blob\` varchar(255), \`back_image_blob\` varchar(255), "date_precision" TINYINT);
CREATE TABLE "groups_scenes" ("group_id" integer, \`scene_id\` integer, \`scene_index\` tinyint, PRIMARY KEY("group_id", \`scene_id\`));
CREATE TABLE \`image_urls\` (\`image_id\` integer NOT NULL, \`position\` integer NOT NULL, \`url\` varchar(255) NOT NULL, PRIMARY KEY(\`image_id\`, \`position\`, \`url\`));
CREATE TABLE "images" (\`id\` integer not null primary key autoincrement, \`title\` varchar(255), \`rating\` tinyint, \`studio_id\` integer,
  \`o_counter\` tinyint not null default 0, \`organized\` boolean not null default '0', \`created_at\` datetime not null, \`updated_at\` datetime not null,
  \`date\` date, \`code\` text, \`photographer\` text, \`details\` text, "date_precision" TINYINT);
CREATE TABLE \`images_files\` (\`image_id\` integer NOT NULL, \`file_id\` integer NOT NULL, \`primary\` boolean NOT NULL, PRIMARY KEY(\`image_id\`, \`file_id\`));
CREATE TABLE "images_tags" (\`image_id\` integer, \`tag_id\` integer, PRIMARY KEY(\`image_id\`, \`tag_id\`));
CREATE TABLE \`performer_aliases\` (\`performer_id\` integer NOT NULL, \`alias\` varchar(255) NOT NULL, PRIMARY KEY(\`performer_id\`, \`alias\`));
CREATE TABLE \`performer_custom_fields\` (\`performer_id\` integer NOT NULL, \`field\` varchar(64) NOT NULL, \`value\` BLOB NOT NULL, PRIMARY KEY (\`performer_id\`, \`field\`));
CREATE TABLE \`performer_urls\` (\`performer_id\` integer NOT NULL, \`position\` integer NOT NULL, \`url\` varchar(255) NOT NULL, PRIMARY KEY(\`performer_id\`, \`position\`, \`url\`));
CREATE TABLE "performers" (\`id\` integer not null primary key autoincrement, \`name\` varchar(255) not null, \`disambiguation\` varchar(255),
  \`gender\` varchar(20), \`birthdate\` date, \`birthdate_precision\` TINYINT, \`ethnicity\` varchar(255), \`country\` varchar(255),
  \`eye_color\` varchar(255), \`height\` int, \`measurements\` varchar(255), \`fake_tits\` varchar(255), \`tattoos\` varchar(255),
  \`piercings\` varchar(255), \`favorite\` boolean not null default '0', \`created_at\` datetime not null, \`updated_at\` datetime not null,
  \`details\` text, \`death_date\` date, \`death_date_precision\` TINYINT, \`hair_color\` varchar(255), \`weight\` integer, \`rating\` tinyint,
  \`ignore_auto_tag\` boolean not null default '0', \`penis_length\` float, \`circumcised\` varchar[10], \`career_start\` date,
  \`career_start_precision\` TINYINT, \`career_end\` date, \`career_end_precision\` TINYINT, \`image_blob\` varchar(255));
CREATE TABLE "performers_images" (\`performer_id\` integer, \`image_id\` integer, PRIMARY KEY(\`image_id\`, \`performer_id\`));
CREATE TABLE "performers_scenes" (\`performer_id\` integer, \`scene_id\` integer, PRIMARY KEY (\`scene_id\`, \`performer_id\`));
CREATE TABLE "saved_filters" (\`id\` integer not null primary key autoincrement, \`name\` varchar(510) not null, \`mode\` varchar(255) not null,
  \`find_filter\` blob, \`object_filter\` blob, \`ui_options\` blob);
CREATE TABLE \`scene_custom_fields\` (\`scene_id\` integer NOT NULL, \`field\` varchar(64) NOT NULL, \`value\` BLOB NOT NULL, PRIMARY KEY (\`scene_id\`, \`field\`));
CREATE TABLE "scene_markers" (\`id\` INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, \`title\` VARCHAR(255) NOT NULL, \`seconds\` FLOAT NOT NULL,
  \`primary_tag_id\` INTEGER NOT NULL, \`scene_id\` INTEGER NOT NULL, \`created_at\` DATETIME NOT NULL, \`updated_at\` DATETIME NOT NULL, end_seconds FLOAT);
CREATE TABLE \`scene_urls\` (\`scene_id\` integer NOT NULL, \`position\` integer NOT NULL, \`url\` varchar(255) NOT NULL, PRIMARY KEY(\`scene_id\`, \`position\`, \`url\`));
CREATE TABLE "scenes" (\`id\` integer not null primary key autoincrement, \`title\` varchar(255), \`details\` text, \`date\` date, \`rating\` tinyint,
  \`studio_id\` integer, \`organized\` boolean not null default '0', \`created_at\` datetime not null, \`updated_at\` datetime not null,
  \`code\` text, \`director\` text, \`resume_time\` float not null default 0, \`play_duration\` float not null default 0,
  \`cover_blob\` varchar(255), "date_precision" TINYINT);
CREATE TABLE \`scenes_files\` (\`scene_id\` integer NOT NULL, \`file_id\` integer NOT NULL, \`primary\` boolean NOT NULL, PRIMARY KEY(\`scene_id\`, \`file_id\`));
CREATE TABLE "scenes_o_dates" (\`scene_id\` integer not null, \`o_date\` datetime not null);
CREATE TABLE "scenes_tags" (\`scene_id\` integer, \`tag_id\` integer, PRIMARY KEY(\`scene_id\`, \`tag_id\`));
CREATE TABLE "scenes_view_dates" (\`scene_id\` integer not null, \`view_date\` datetime not null);
CREATE TABLE schema_migrations (version uint64,dirty bool);
CREATE TABLE "studio_aliases" (\`studio_id\` integer NOT NULL, \`alias\` varchar(255) NOT NULL, PRIMARY KEY(\`studio_id\`, \`alias\`));
CREATE TABLE \`studio_urls\` (\`studio_id\` integer NOT NULL, \`position\` integer NOT NULL, \`url\` varchar(255) NOT NULL, PRIMARY KEY(\`studio_id\`, \`position\`, \`url\`));
CREATE TABLE "studios" (\`id\` INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, \`name\` VARCHAR(255) NOT NULL, \`parent_id\` INTEGER DEFAULT NULL,
  \`created_at\` DATETIME NOT NULL, \`updated_at\` DATETIME NOT NULL, \`details\` TEXT, \`rating\` TINYINT,
  \`ignore_auto_tag\` BOOLEAN NOT NULL DEFAULT FALSE, \`image_blob\` VARCHAR(255), \`favorite\` boolean not null default '0', \`organized\` boolean not null default '0');
CREATE TABLE \`tag_aliases\` (\`tag_id\` integer NOT NULL, \`alias\` varchar(255) NOT NULL, PRIMARY KEY(\`tag_id\`, \`alias\`));
CREATE TABLE \`tags\` (\`id\` integer not null primary key autoincrement, \`name\` varchar(255), \`created_at\` datetime not null, \`updated_at\` datetime not null,
  \`ignore_auto_tag\` boolean not null default '0', \`description\` text, \`image_blob\` varchar(255), \`favorite\` boolean not null default '0', \`sort_name\` varchar(255));
CREATE TABLE tags_relations (parent_id integer, child_id integer, primary key (parent_id, child_id));
`;

const T = '2026-01-02T03:04:05Z';

/**
 * A Stash database at `file`, schema `version` (85 unless said).
 * @returns builder: { db, folder(path), file(folderId, basename, size, oshash?), scene(fields, fileIds),
 *   image(fields, fileIds), tag(name), studio(fields), performer(fields), group(name, [[sceneId, index]]),
 *   filter(name, mode, find, object), plays(sceneId, dates), os(sceneId, dates), close() }
 */
function makeStash(file, { version = 85, dirty = false } = {}) {
  const db = new Database(file);
  db.exec(SCHEMA);
  db.prepare('INSERT INTO schema_migrations (version, dirty) VALUES (?, ?)').run(version, dirty ? 1 : 0);
  const ins = (table, row) => {
    const cols = Object.keys(row);
    return Number(db.prepare(`INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
      .run(...cols.map((c) => (typeof row[c] === 'boolean' ? (row[c] ? 1 : 0) : row[c]))).lastInsertRowid);
  };
  const b = {
    db,
    folder(p) { return ins('folders', { basename: path.basename(p) || p, path: p, mod_time: T, created_at: T, updated_at: T }); },
    file(folderId, basename, size, oshash = null) {
      const id = ins('files', { basename, parent_folder_id: folderId, size, mod_time: T, created_at: T, updated_at: T });
      if (oshash) ins('files_fingerprints', { file_id: id, type: 'oshash', fingerprint: oshash });
      return id;
    },
    scene(fields = {}, fileIds = []) {
      const { tags = [], performers = [], urls = [], markers = [], custom = {}, plays = [], os = [], ...cols } = fields;
      const id = ins('scenes', { created_at: T, updated_at: T, ...cols });
      fileIds.forEach((f, i) => ins('scenes_files', { scene_id: id, file_id: f, primary: i === 0 }));
      for (const t of tags) ins('scenes_tags', { scene_id: id, tag_id: t });
      for (const p of performers) ins('performers_scenes', { scene_id: id, performer_id: p });
      urls.forEach((u, i) => ins('scene_urls', { scene_id: id, position: i, url: u }));
      for (const m of markers) ins('scene_markers', { scene_id: id, title: m.title || '', seconds: m.seconds, end_seconds: m.end ?? null, primary_tag_id: m.tagId, created_at: T, updated_at: T });
      for (const [k, v] of Object.entries(custom)) ins('scene_custom_fields', { scene_id: id, field: k, value: v });
      b.plays(id, plays);
      b.os(id, os);
      return id;
    },
    plays(sceneId, dates) { for (const d of dates) ins('scenes_view_dates', { scene_id: sceneId, view_date: d }); },
    os(sceneId, dates) { for (const d of dates) ins('scenes_o_dates', { scene_id: sceneId, o_date: d }); },
    image(fields = {}, fileIds = []) {
      const { tags = [], performers = [], ...cols } = fields;
      const id = ins('images', { created_at: T, updated_at: T, ...cols });
      fileIds.forEach((f, i) => ins('images_files', { image_id: id, file_id: f, primary: i === 0 }));
      for (const t of tags) ins('images_tags', { image_id: id, tag_id: t });
      for (const p of performers) ins('performers_images', { image_id: id, performer_id: p });
      return id;
    },
    tag(name, sortName = null) { return ins('tags', { name, sort_name: sortName, created_at: T, updated_at: T }); },
    studio(fields = {}) {
      const { aliases = [], urls = [], ...cols } = fields;
      const id = ins('studios', { created_at: T, updated_at: T, ...cols });
      for (const a of aliases) ins('studio_aliases', { studio_id: id, alias: a });
      urls.forEach((u, i) => ins('studio_urls', { studio_id: id, position: i, url: u }));
      return id;
    },
    performer(fields = {}) {
      const { aliases = [], urls = [], custom = {}, ...cols } = fields;
      const id = ins('performers', { created_at: T, updated_at: T, ...cols });
      for (const a of aliases) ins('performer_aliases', { performer_id: id, alias: a });
      urls.forEach((u, i) => ins('performer_urls', { performer_id: id, position: i, url: u }));
      for (const [k, v] of Object.entries(custom)) ins('performer_custom_fields', { performer_id: id, field: k, value: v });
      return id;
    },
    group(name, scenes = []) {
      const id = ins('groups', { name, created_at: T, updated_at: T });
      for (const [sceneId, index] of scenes) ins('groups_scenes', { group_id: id, scene_id: sceneId, scene_index: index });
      return id;
    },
    filter(name, mode, find = {}, object = {}) {
      return ins('saved_filters', { name, mode, find_filter: JSON.stringify(find), object_filter: JSON.stringify(object), ui_options: '{}' });
    },
    blob(md5, bytes) { ins('blobs', { checksum: md5, blob: bytes }); },
    close() { db.close(); },
  };
  return b;
}

/* ── zips ─────────────────────────────────────────────────────────────── */

/**
 * entries: [{ name, data: Buffer|string, method?: 0|8, crc?: number (override, to damage it) }]
 * opts.claimEntries: write this entry count in the end record (a lie)
 */
function makeZip(file, entries, { claimEntries = null } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '');
    const method = e.method === undefined ? 8 : e.method;
    const comp = method === 8 ? zlib.deflateRawSync(data) : data;
    const crc = e.crc !== undefined ? e.crc : zlib.crc32(data);
    const name = Buffer.from(e.name, 'utf8');
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x800, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc >>> 0, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    locals.push(lh, name, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x800, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc >>> 0, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  const n = claimEntries == null ? entries.length : Math.min(claimEntries, 0xFFFF);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(n, 8); end.writeUInt16LE(n, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  const parts = [...locals, cd];
  if (claimEntries != null && claimEntries > 0xFFFF) {
    // zip64 end record + locator claiming that many entries.
    const e64 = Buffer.alloc(56);
    e64.writeUInt32LE(0x06064b50, 0); e64.writeBigUInt64LE(44n, 4); e64.writeUInt16LE(45, 12); e64.writeUInt16LE(45, 14);
    e64.writeBigUInt64LE(BigInt(claimEntries), 24); e64.writeBigUInt64LE(BigInt(claimEntries), 32);
    e64.writeBigUInt64LE(BigInt(cd.length), 40); e64.writeBigUInt64LE(BigInt(offset), 48);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0); loc.writeBigUInt64LE(BigInt(offset + cd.length), 8); loc.writeUInt32LE(1, 16);
    end.writeUInt16LE(0xFFFF, 8); end.writeUInt16LE(0xFFFF, 10);
    parts.push(e64, loc);
  }
  parts.push(end);
  fs.writeFileSync(file, Buffer.concat(parts));
}

/**
 * Remove a test's temp folder, retrying while Windows still holds a file in
 * it (a database or a thumbnail being written as the test ends), and once
 * more when the process exits (work started in a setImmediate may finish
 * after the after-hook).
 */
function cleanTemp(dir) {
  const rm = () => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* tried */ } };
  rm();
  process.once('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* tried */ } });
}

module.exports = { makeStash, makeZip, cleanTemp, SCHEMA };
