/**
 * Import from Stash (STASH_IMPORT_SPEC). The pieces:
 *   source.js  find Stash, open a database or a backup zip read-only, pictures
 *   zip.js     the backup reader (only the database and blobs/ab/cd/<md5>)
 *   read.js    everything an import needs, in grouped reads
 *   oshash.js  Stash's file fingerprint
 *   match.js   path -> learned folder mapping -> size + oshash
 *   decide.js  what one file would get (the Look counts and the Add writes)
 *   filters.js saved filters -> saved searches, or why not
 *   plan.js    the Look summary and the plan
 *   apply.js   the Add writes, in short transactions
 *   log.js     the import log (a second run adds only what is new)
 *   job.js     the one job the routes drive (server/stash-routes.js)
 *
 * PEOPLE SEAM: people are written by another module, plugged in with
 * setPeopleHandler(async (ctx) => summary). ctx:
 *   db          the Vault connection
 *   sourceKey   which Stash library (for the module's own log rows)
 *   performers  every Stash performer: all performers columns as read
 *               (name, disambiguation, gender, birthdate, birthdate_precision,
 *               ... image_blob), plus aliasList[], urlList[],
 *               customFields[{ field, value }], imageBlob (md5 or null)
 *   links       [{ mediaId, performerIds[] }]: per matched Vault file, the
 *               Stash performers in it
 *   readBlob    (md5) -> Promise<Buffer|null>: a performer's picture
 *   tick        await it between steps (yields; throws when canceled or locked)
 *   progress    (done, total)
 *   log         { item(kind, key), setItem(kind, key, vaultId) }: the import
 *               log's per-library table, for "added before" checks
 * Whatever it returns becomes the result's `people`.
 */

'use strict';

const job = require('./job');

module.exports = {
  setPeopleHandler: job.setPeopleHandler,
  job,
  source: require('./source'),
};
