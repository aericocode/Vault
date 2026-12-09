/**
 * Time slices for the import's long loops (the lib/faces/name-match.js
 * SLICE_MS pattern): work for at most SLICE_MS, then yield to the event
 * loop, so a 100,000 scene Stash library never holds the server. A cancel
 * is noticed at every tick.
 */

'use strict';

const SLICE_MS = 25;

class Canceled extends Error {
  constructor(reason = 'canceled') {
    super('The import was stopped.');
    this.code = 'STASH_CANCELED';
    this.reason = reason;
  }
}

let defaultYield = () => new Promise((resolve) => setImmediate(resolve));

/**
 * @param {{ sliceMs?: number, yieldFn?: Function, cancelled?: () => (false|string) }} opts
 *   cancelled returns false, or the reason ('canceled', 'locked')
 * @returns {(force?: boolean) => Promise<void>} tick: yields when the slice is used up (or force)
 */
function makeTicker({ sliceMs = SLICE_MS, yieldFn = null, cancelled = () => false } = {}) {
  let since = Date.now();
  const y = yieldFn || defaultYield;
  const check = () => {
    const why = cancelled();
    if (why) throw new Canceled(typeof why === 'string' ? why : 'canceled');
  };
  return async function tick(force = false) {
    check();
    if (force || Date.now() - since >= sliceMs) {
      await y();
      since = Date.now();
      check();
    }
  };
}

module.exports = {
  SLICE_MS, Canceled, makeTicker,
  _setYieldForTest(fn) { defaultYield = fn || (() => new Promise((resolve) => setImmediate(resolve))); },
};
