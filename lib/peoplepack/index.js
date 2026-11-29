/**
 * People packs: the one place export and import code should require.
 *
 *   openPack(file, password)  -> Promise<pack>    decrypt + check, in a worker
 *   sealPack(pack, password)  -> Promise<Buffer>  check + encrypt, in a worker
 *   messageFor(err)           -> text to show for any error these throw
 *
 * The pack shape, the caps and the vector rules are in schema.js; the file
 * layout and the password rules in format.js. Errors are PackError with a
 * code (MESSAGES lists every one) and a message already fit to show.
 */

const format = require('./format');
const schema = require('./schema');
const worker = require('./worker');

const MESSAGES = Object.freeze({ ...format.MESSAGES, ...schema.MESSAGES, ...worker.MESSAGES });

/** The plain message for an error from this module; a generic one for anything else. */
function messageFor(err) {
  if (err instanceof format.PackError) return err.message;
  return worker.MESSAGES.PACK_WORKER_FAILED;
}

module.exports = {
  openPack: worker.openPack,
  sealPack: worker.sealPack,
  messageFor,
  PackError: format.PackError,
  MESSAGES,
  LIMITS: schema.LIMITS,
  MAX_FILE: format.MAX_FILE,
  PASSWORD_MIN: format.PASSWORD_MIN,
  PASSWORD_MAX: format.PASSWORD_MAX,
  MODELS: schema.MODELS,
  subMeanFits: schema.subMeanFits,
};
