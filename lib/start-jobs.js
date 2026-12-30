'use strict';
/**
 * The once-per-library and once-per-run jobs of the quiet start
 * (lib/settle.js), and when they are asked for. server/index.js wires them.
 *
 * Each is asked for at a start that is not locked AND at every unlock, and
 * asks itself whether it is still due, so a lock that drops it (settle.end)
 * before or while it runs never loses it: the next unlock asks again.
 *
 * - type-repair: lib/media-type-repair.js, due while the library has no flag.
 * - self-heal: lib/self-heal.js startup run, once per run of Vault; a run a
 *   lock stopped counts as not done. A pass still winding down from a lock
 *   when the next one starts is waited for, so two never overlap and the
 *   unlock that came meanwhile is not lost.
 * - gamify-profile: lib/gamify-library.js, the library profile the quest
 *   board reads (a pass over the whole media table), due while the stored
 *   one is missing or older than its refresh time. The quest board asks for
 *   it quietly too (quests.ensureQuests); a lock drops it and answers its
 *   waiters null. Only while gamify is on.
 * - tag-tidy: lib/tag-tidy.js, the merges a restart or a lock left unfinished
 *   and the first spelling tidy of a library. It runs in its own short
 *   slices and stops by itself at a lock, so the settle job only starts it.
 */

function wireTypeRepair({ settle, onChange, isLocked, getDb, extensions, repair = require('./media-type-repair'), warn = console.warn }) {
  const ask = () => {
    let conn;
    try { conn = isLocked() ? null : getDb(); } catch { conn = null; }
    try { if (!conn || !repair.due(conn)) return; } catch { return; }
    settle.after('type-repair', ({ alive }) => repair.runOnce(() => {
      try { return isLocked() ? null : getDb(); } catch { return null; }
    }, extensions, { alive }).catch((err) => warn(`[Import] media-type repair skipped: ${err.message}`)));
  };
  onChange((e) => { if (e === 'unlocked') ask(); });
  if (!isLocked()) ask();
  return { ask };
}

function wireSelfHeal({ settle, onChange, isLocked, run, warn = console.warn }) {
  let done = false;
  let current = null;            // the pass running now, if any
  const job = async ({ alive }) => {
    if (current) await current;  // a pass a lock stopped may still be winding down
    if (done || !alive()) return;
    current = Promise.resolve()
      .then(() => run({ reason: 'startup', startup: true, alive }))
      .then((out) => {
        if (out && out.stopped) return false;
        done = true;
        return true;
      })
      .catch((err) => { warn(`[Self-heal] skipped: ${err.message}`); done = true; return true; })
      .finally(() => { current = null; });
    const finished = await current;
    // Stopped by a lock, and unlocked again already: ask again in this session.
    if (!finished && !isLocked()) ask();
  };
  const ask = () => { if (!done) settle.after('self-heal', job); };
  onChange((e) => { if (e === 'unlocked') ask(); });
  if (!isLocked()) ask();
  return { ask, status: () => ({ done, running: !!current }) };
}

function wireGamifyProfile({ settle, onChange, isLocked, enabled, library = require('./gamify-library'), warn = console.warn }) {
  library.setStartGate((name, job) => settle.after(name, job));
  const ask = () => {
    if (!enabled()) return;
    try { if (!isLocked()) library.askIfDue(); } catch (err) { warn(`[gamify] library profile not asked for: ${err.message}`); }
  };
  onChange((e) => {
    if (e === 'locking' || e === 'locked') library.dropQueued();
    else if (e === 'unlocked') ask();
  });
  if (!isLocked()) ask();
  return { ask };
}

function wireTagTidy({ settle, onChange, isLocked, tidy = require('./tag-tidy'), warn = console.warn }) {
  const ask = () => settle.after('tag-tidy', () => {
    try { if (!isLocked()) tidy.start(); } catch (err) { warn(`[tags] tidy not started: ${err.message}`); }
  });
  onChange((e) => {
    if (e === 'locking' || e === 'locked') tidy.onLock();
    else if (e === 'unlocked') ask();
  });
  if (!isLocked()) ask();
  return { ask };
}

module.exports = { wireTypeRepair, wireSelfHeal, wireGamifyProfile, wireTagTidy };
