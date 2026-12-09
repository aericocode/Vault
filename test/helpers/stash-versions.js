/**
 * Stash databases in the shape of older and newer Stash releases, for
 * test/stash-versions.test.js.
 *
 * Each shape starts from the schema 85 fixture (test/helpers/stash-fixture.js,
 * Stash 0.31.1 as found in a real stash-go.sqlite) plus the tables of that
 * dump the fixture leaves out, then walks Stash's migrations back (or on) one
 * by one. Every step below is hand-written from the migration it reverses
 * (stashapp/stash pkg/sqlite/migrations/NN_*.up.sql, read on GitHub); only the
 * changes to tables and columns are reversed, not indexes, foreign keys or
 * NOT NULL details, which a reader does not see.
 *
 * Release -> schema (appSchemaVersion in pkg/sqlite/database.go at the tag):
 *   v0.24.x 54   v0.25.x 55   v0.26.x 58   v0.27.0 67   v0.27.1-2 68
 *   v0.28.x-v0.29.x 72   v0.30.x 75   v0.31.x 85   v0.32.0 86   develop 88
 */

'use strict';

const path = require('path');
const { makeStash } = require('./stash-fixture');

/* Tables of the real schema 85 dump that the fixture does not make. */
const EXTRA_85 = `
CREATE TABLE "galleries" (\`id\` integer not null primary key autoincrement, \`folder_id\` integer, \`title\` varchar(255), \`date\` date,
  \`details\` text, \`studio_id\` integer, \`rating\` tinyint, \`organized\` boolean not null default '0', \`created_at\` datetime not null,
  \`updated_at\` datetime not null, \`code\` text, \`photographer\` text, "date_precision" TINYINT);
CREATE TABLE \`galleries_files\` (\`gallery_id\` integer NOT NULL, \`file_id\` integer NOT NULL, \`primary\` boolean NOT NULL, PRIMARY KEY(\`gallery_id\`, \`file_id\`));
CREATE TABLE "galleries_images" (\`gallery_id\` integer NOT NULL, \`image_id\` integer NOT NULL, \`cover\` BOOLEAN NOT NULL DEFAULT 0, PRIMARY KEY(\`gallery_id\`, \`image_id\`));
CREATE TABLE "galleries_tags" (\`gallery_id\` integer NOT NULL, \`tag_id\` integer NOT NULL, PRIMARY KEY(\`gallery_id\`, \`tag_id\`));
CREATE TABLE \`gallery_custom_fields\` (\`gallery_id\` integer NOT NULL, \`field\` varchar(64) NOT NULL, \`value\` BLOB NOT NULL, PRIMARY KEY (\`gallery_id\`, \`field\`));
CREATE TABLE \`gallery_urls\` (\`gallery_id\` integer NOT NULL, \`position\` integer NOT NULL, \`url\` varchar(255) NOT NULL, PRIMARY KEY(\`gallery_id\`, \`position\`, \`url\`));
CREATE TABLE \`group_custom_fields\` (\`group_id\` integer NOT NULL, \`field\` varchar(64) NOT NULL, \`value\` BLOB NOT NULL, PRIMARY KEY (\`group_id\`, \`field\`));
CREATE TABLE "group_urls" ("group_id" integer NOT NULL, \`position\` integer NOT NULL, \`url\` varchar(255) NOT NULL, PRIMARY KEY("group_id", \`position\`, \`url\`));
CREATE TABLE \`groups_relations\` (\`containing_id\` integer not null, \`sub_id\` integer not null, \`order_index\` integer not null, \`description\` varchar(255),
  primary key (\`containing_id\`, \`sub_id\`), check (\`containing_id\` != \`sub_id\`));
CREATE TABLE "groups_tags" ("group_id" integer NOT NULL, \`tag_id\` integer NOT NULL, PRIMARY KEY("group_id", \`tag_id\`));
CREATE TABLE \`image_custom_fields\` (\`image_id\` integer NOT NULL, \`field\` varchar(64) NOT NULL, \`value\` BLOB NOT NULL, PRIMARY KEY (\`image_id\`, \`field\`));
CREATE TABLE \`image_files\` (\`file_id\` integer NOT NULL primary key, \`format\` varchar(255) NOT NULL, \`width\` tinyint NOT NULL, \`height\` tinyint NOT NULL);
CREATE TABLE \`performer_stash_ids\` (\`performer_id\` integer, \`endpoint\` varchar(255), \`stash_id\` varchar(36), \`updated_at\` datetime not null default '1970-01-01T00:00:00Z');
CREATE TABLE "performers_galleries" (\`performer_id\` integer NOT NULL, \`gallery_id\` integer NOT NULL, PRIMARY KEY(\`gallery_id\`, \`performer_id\`));
CREATE TABLE "performers_tags" (\`performer_id\` integer NOT NULL, \`tag_id\` integer NOT NULL, PRIMARY KEY(\`performer_id\`, \`tag_id\`));
CREATE TABLE "scene_markers_tags" (\`scene_marker_id\` integer, \`tag_id\` integer, PRIMARY KEY(\`scene_marker_id\`, \`tag_id\`));
CREATE TABLE "scene_stash_ids" (\`scene_id\` integer NOT NULL, \`endpoint\` varchar(255) NOT NULL, \`stash_id\` varchar(36) NOT NULL,
  \`updated_at\` datetime not null default '1970-01-01T00:00:00Z', PRIMARY KEY(\`scene_id\`, \`endpoint\`));
CREATE TABLE "scenes_galleries" (\`scene_id\` integer NOT NULL, \`gallery_id\` integer NOT NULL, PRIMARY KEY(\`scene_id\`, \`gallery_id\`));
CREATE TABLE \`studio_custom_fields\` (\`studio_id\` integer NOT NULL, \`field\` varchar(64) NOT NULL, \`value\` BLOB NOT NULL, PRIMARY KEY (\`studio_id\`, \`field\`));
CREATE TABLE \`studio_stash_ids\` (\`studio_id\` integer, \`endpoint\` varchar(255), \`stash_id\` varchar(36), \`updated_at\` datetime not null default '1970-01-01T00:00:00Z');
CREATE TABLE \`studios_tags\` (\`studio_id\` integer NOT NULL, \`tag_id\` integer NOT NULL, PRIMARY KEY(\`studio_id\`, \`tag_id\`));
CREATE TABLE \`tag_custom_fields\` (\`tag_id\` integer NOT NULL, \`field\` varchar(64) NOT NULL, \`value\` BLOB NOT NULL, PRIMARY KEY (\`tag_id\`, \`field\`));
CREATE TABLE \`tag_stash_ids\` (\`tag_id\` integer, \`endpoint\` varchar(255), \`stash_id\` varchar(36), \`updated_at\` datetime not null default '1970-01-01T00:00:00Z');
CREATE TABLE \`video_captions\` (\`file_id\` integer NOT NULL, \`language_code\` varchar(255) NOT NULL, \`filename\` varchar(255) NOT NULL,
  \`caption_type\` varchar(255) NOT NULL, primary key (\`file_id\`, \`language_code\`, \`caption_type\`));
CREATE TABLE \`video_files\` (\`file_id\` integer NOT NULL primary key, \`duration\` float NOT NULL, \`video_codec\` varchar(255) NOT NULL,
  \`format\` varchar(255) NOT NULL, \`audio_codec\` varchar(255) NOT NULL, \`width\` tinyint NOT NULL, \`height\` tinyint NOT NULL,
  \`frame_rate\` float NOT NULL, \`bit_rate\` integer NOT NULL, \`interactive\` boolean not null default '0', \`interactive_speed\` int);
`;

/* Forward from 85. */
const UP = {
  86: ['ALTER TABLE scenes ADD COLUMN production_date date', 'ALTER TABLE scenes ADD COLUMN production_date_precision TINYINT'],
  87: ['ALTER TABLE files ADD COLUMN missing_since datetime', 'ALTER TABLE folders ADD COLUMN missing_since datetime'],
  88: ["ALTER TABLE scene_stash_ids ADD COLUMN fingerprints_pending boolean not null default '0'"],
};

/* Back from 85: DOWN[n] turns schema n into schema n - 1. */
const DOWN = {
  // 85 performer_career_dates: career_start/end became dates with a precision.
  85: ['ALTER TABLE performers DROP COLUMN career_start_precision', 'ALTER TABLE performers DROP COLUMN career_end_precision'],
  // 84 folder_basename
  84: ['ALTER TABLE folders DROP COLUMN basename'],
  83: ['DROP TABLE image_custom_fields'],
  82: ['DROP TABLE group_custom_fields'],
  81: ['DROP TABLE gallery_custom_fields'],
  80: ['ALTER TABLE studios DROP COLUMN organized'],
  79: ['DROP TABLE scene_custom_fields'],
  // 78 performer_career_dates (years): career_length text before.
  78: ['ALTER TABLE performers DROP COLUMN career_start', 'ALTER TABLE performers DROP COLUMN career_end', 'ALTER TABLE performers ADD COLUMN career_length varchar(255)'],
  77: ['DROP TABLE tag_custom_fields'],
  76: ['DROP TABLE studio_custom_fields'],
  // 75 date_precision
  75: ['scenes', 'images', 'galleries', 'groups'].map((t) => `ALTER TABLE "${t}" DROP COLUMN date_precision`)
    .concat(['ALTER TABLE performers DROP COLUMN birthdate_precision', 'ALTER TABLE performers DROP COLUMN death_date_precision']),
  74: ['DROP TABLE tag_stash_ids'],
  // 73 studio_urls: studios.url before.
  73: ['DROP TABLE studio_urls', 'ALTER TABLE studios ADD COLUMN url varchar(255)'],
  72: ['ALTER TABLE tags DROP COLUMN sort_name'],
  71: ['DROP TABLE performer_custom_fields'],
  70: ['ALTER TABLE scene_markers DROP COLUMN end_seconds'],
  69: ['performer_stash_ids', 'scene_stash_ids', 'studio_stash_ids'].map((t) => `ALTER TABLE ${t} DROP COLUMN updated_at`),
  68: [],   // an index only
  67: ['DROP TABLE groups_relations'],
  66: ['ALTER TABLE galleries_images DROP COLUMN cover'],
  // 65 movie_group_rename
  65: [
    'ALTER TABLE "groups" RENAME TO movies', 'ALTER TABLE movies RENAME COLUMN description TO synopsis',
    'ALTER TABLE group_urls RENAME TO movie_urls', 'ALTER TABLE movie_urls RENAME COLUMN group_id TO movie_id',
    'ALTER TABLE groups_tags RENAME TO movies_tags', 'ALTER TABLE movies_tags RENAME COLUMN group_id TO movie_id',
    'ALTER TABLE groups_scenes RENAME TO movies_scenes', 'ALTER TABLE movies_scenes RENAME COLUMN group_id TO movie_id',
  ],
  64: [],   // NOT NULL on scenes_view_dates / scenes_o_dates scene_id, an index
  63: ['DROP TABLE studios_tags'],
  // 62 performer_urls: url, twitter, instagram columns before.
  62: ['DROP TABLE performer_urls', 'ALTER TABLE performers ADD COLUMN url varchar(255)',
    'ALTER TABLE performers ADD COLUMN twitter varchar(255)', 'ALTER TABLE performers ADD COLUMN instagram varchar(255)'],
  61: ['DROP TABLE movies_tags'],
  60: [],   // data only: default filters (name '') still in saved_filters before
  // 59 movie_urls: movies.url before.
  59: ['DROP TABLE movie_urls', 'ALTER TABLE movies ADD COLUMN url varchar(255)'],
  58: [],   // config.yml only
  57: ['ALTER TABLE tags DROP COLUMN favorite'],
  56: ['ALTER TABLE studios DROP COLUMN favorite'],
  // 55 manual_history: counters on the scene row before.
  55: ['DROP TABLE scenes_view_dates', 'DROP TABLE scenes_o_dates', 'ALTER TABLE scenes ADD COLUMN o_counter tinyint not null default 0',
    'ALTER TABLE scenes ADD COLUMN play_count tinyint not null default 0', 'ALTER TABLE scenes ADD COLUMN last_played_at datetime'],
};

/* A Stash newer than Vault knows: more columns and tables everywhere. */
const NEWER = [
  'ALTER TABLE scenes ADD COLUMN future_scene_col text', 'ALTER TABLE files ADD COLUMN future_file_col text',
  'ALTER TABLE folders ADD COLUMN future_folder_col text', 'ALTER TABLE performers ADD COLUMN future_performer_col text',
  'ALTER TABLE tags ADD COLUMN future_tag_col text', 'ALTER TABLE studios ADD COLUMN future_studio_col text',
  'ALTER TABLE "groups" ADD COLUMN future_group_col text', 'ALTER TABLE saved_filters ADD COLUMN future_filter_col text',
  'ALTER TABLE scene_markers ADD COLUMN future_marker_col text', 'ALTER TABLE scenes_files ADD COLUMN future_link_col text',
  'ALTER TABLE images ADD COLUMN future_image_col text', 'ALTER TABLE scenes_view_dates ADD COLUMN future_view_col text',
  'CREATE TABLE future_things (id integer primary key, scene_id integer, thing text)',
  'CREATE TABLE performer_future_links (performer_id integer, url text)',
];

const T = '2026-01-02T03:04:05Z';

/**
 * A Stash database in the shape of `schema` (54..88), with that number in
 * schema_migrations unless `label` says another (a shape test: an older
 * shape let past the version gate, to see whether the reader copes).
 * newer: add NEWER on top (with label for the version number).
 * stamp: created_at of folders and files (Vault tells Stash libraries apart by it).
 */
function makeShapedStash(file, schema, { label = schema, newer = false, stamp = T } = {}) {
  const b = makeStash(file, { version: label });
  const db = b.db;
  db.exec(EXTRA_85);
  for (let v = 86; v <= Math.min(schema, 88); v++) for (const s of UP[v]) db.exec(s);
  for (let v = 85; v > schema; v--) for (const s of DOWN[v]) db.exec(s);
  if (newer) for (const s of NEWER) db.exec(s);
  return shapedBuilder(db, schema, stamp);
}

function cols(db, t) { return new Set(db.prepare(`PRAGMA table_info("${t}")`).all().map((c) => c.name)); }
function has(db, t) { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t); }

/** Insert helpers that put each value where this shape keeps it. */
function shapedBuilder(db, schema, stamp) {
  const ins = (table, row) => {
    const c = cols(db, table);
    const keys = Object.keys(row).filter((k) => c.has(k));
    return Number(db.prepare(`INSERT INTO "${table}" (${keys.map((k) => `"${k}"`).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
      .run(...keys.map((k) => (typeof row[k] === 'boolean' ? (row[k] ? 1 : 0) : row[k]))).lastInsertRowid);
  };
  const groupT = has(db, 'groups') ? ['groups', 'groups_scenes', 'group_id'] : ['movies', 'movies_scenes', 'movie_id'];
  const b = {
    db, schema, ins,
    folder(p, parentId = null) {
      return ins('folders', { basename: path.basename(p) || p, path: p, parent_folder_id: parentId, mod_time: T, created_at: stamp, updated_at: T });
    },
    file(folderId, basename, size, { oshash = null, zipFileId = null } = {}) {
      const id = ins('files', { basename, parent_folder_id: folderId, zip_file_id: zipFileId, size, mod_time: T, created_at: stamp, updated_at: T });
      if (oshash) ins('files_fingerprints', { file_id: id, type: 'oshash', fingerprint: oshash });
      return id;
    },
    tag(name, sortName = null) { return ins('tags', { name, sort_name: sortName, created_at: T, updated_at: T }); },
    studio({ aliases = [], urls = [], ...c } = {}) {
      const id = ins('studios', { created_at: T, updated_at: T, ...c, url: urls[0] });
      for (const a of aliases) ins('studio_aliases', { studio_id: id, alias: a });
      if (has(db, 'studio_urls')) urls.forEach((u, i) => ins('studio_urls', { studio_id: id, position: i, url: u }));
      return id;
    },
    /** urls: links; twitter / instagram: handles (the columns before 62, extra links after). */
    performer({ aliases = [], urls = [], twitter = null, instagram = null, custom = {}, ...c } = {}) {
      const old = schema < 62;
      const id = ins('performers', { created_at: T, updated_at: T, ...c, ...(old ? { url: urls[0], twitter, instagram } : {}) });
      for (const a of aliases) ins('performer_aliases', { performer_id: id, alias: a });
      if (!old) {
        // What migration 62 makes of them.
        const all = [...urls, ...(twitter ? [`https://www.twitter.com/${twitter}`] : []), ...(instagram ? [`https://www.instagram.com/${instagram}`] : [])];
        all.forEach((u, i) => ins('performer_urls', { performer_id: id, position: i, url: u }));
      }
      if (has(db, 'performer_custom_fields')) for (const [k, v] of Object.entries(custom)) ins('performer_custom_fields', { performer_id: id, field: k, value: v });
      return id;
    },
    scene(fields = {}, fileIds = []) {
      const { tags = [], performers = [], urls = [], markers = [], plays = [], os = [], ...c } = fields;
      const counters = schema < 55
        ? { play_count: plays.length, last_played_at: plays.length ? [...plays].sort().pop() : null, o_counter: os.length }
        : {};
      const id = ins('scenes', { created_at: T, updated_at: T, ...c, ...counters });
      fileIds.forEach((f, i) => ins('scenes_files', { scene_id: id, file_id: f, primary: i === 0 }));
      for (const t of tags) ins('scenes_tags', { scene_id: id, tag_id: t });
      for (const p of performers) ins('performers_scenes', { scene_id: id, performer_id: p });
      urls.forEach((u, i) => ins('scene_urls', { scene_id: id, position: i, url: u }));
      for (const m of markers) ins('scene_markers', { scene_id: id, title: m.title || '', seconds: m.seconds, end_seconds: m.end ?? null, primary_tag_id: m.tagId, created_at: T, updated_at: T });
      if (schema >= 55) {
        for (const d of plays) ins('scenes_view_dates', { scene_id: id, view_date: d });
        for (const d of os) ins('scenes_o_dates', { scene_id: id, o_date: d });
      }
      return id;
    },
    image(fields = {}, fileIds = []) {
      const { tags = [], performers = [], ...c } = fields;
      const id = ins('images', { created_at: T, updated_at: T, ...c });
      fileIds.forEach((f, i) => ins('images_files', { image_id: id, file_id: f, primary: i === 0 }));
      for (const t of tags) ins('images_tags', { image_id: id, tag_id: t });
      for (const p of performers) ins('performers_images', { image_id: id, performer_id: p });
      return id;
    },
    gallery(fields = {}, imageIds = [], fileIds = []) {
      const id = ins('galleries', { created_at: T, updated_at: T, ...fields });
      for (const i of imageIds) ins('galleries_images', { gallery_id: id, image_id: i });
      fileIds.forEach((f, i) => ins('galleries_files', { gallery_id: id, file_id: f, primary: i === 0 }));
      return id;
    },
    group(name, scenes = []) {
      const id = ins(groupT[0], { name, created_at: T, updated_at: T });
      for (const [sceneId, index] of scenes) ins(groupT[1], { [groupT[2]]: id, scene_id: sceneId, scene_index: index });
      return id;
    },
    filter(name, mode, find = {}, object = {}) {
      return ins('saved_filters', { name, mode, find_filter: JSON.stringify(find), object_filter: JSON.stringify(object), ui_options: '{}' });
    },
    close() { db.close(); },
  };
  return b;
}

module.exports = { makeShapedStash, UP, DOWN, NEWER };
