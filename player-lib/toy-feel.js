/* =========================================================================
   TOY FEEL - how the beats become a toy's strength, one copy for every place
   that drives a toy: the player's toy panel (player-lib/lovense/lovense-sync.js,
   loaded with a <script> tag before it) and the server's Stage driver
   (lib/toys/stage-driver.js, loaded with require). Pure maths: no DOM, no
   network, no timers.

     beats (seconds, sorted)  ->  envelope 0..1 on a 50 ms grid
       energy: each beat decays over up to 0.45 s (shorter when the next
               beat is closer), with a sustain floor (0.12) from a beat to the
               next one (at most 4 s), so the song keeps "humming"
       pulse:  each beat decays over 0.22 s, nothing between beats
     envelope at a time       ->  linear between grid points, 0 outside
     envelope value e         ->  strength 0..20: 0 when e <= 0.02, else
                                  round(min + e x (max - min)), clamped
     the time sampled         ->  playback time + leadMs / 1000 x speed

   The numbers are exactly the ones the player's toy panel has always used;
   test/toy-feel.test.js holds a frozen copy of the old code and compares.
   ========================================================================= */
'use strict';

const ToyFeel = (() => {
  const ENV_STEP = 0.05;          // envelope grid (s)
  const FLOOR = 0.12;             // sustain floor between beats (energy)
  const MODES = Object.freeze(['energy', 'pulse']);
  const LEVEL_MAX = 20;           // Lovense strength 0..20
  const QUIET = 0.02;             // an envelope at or below this is silence (0)
  const DEFAULTS = Object.freeze({ min: 2, max: 20, leadMs: 120, mode: 'energy', floor: FLOOR });

  /**
   * How long the envelope runs: the file's length when known, else the last
   * beat plus 5 s (the player's rule; nothing is above 0 later than 4 s after
   * the last beat).
   */
  function envelopeDuration(duration, beats) {
    if (duration && isFinite(duration)) return duration;
    return beats && beats.length ? beats[beats.length - 1] + 5 : 0;
  }

  /**
   * beats -> Float32Array of 0..1 on the ENV_STEP grid.
   * @param {number[]} beats     seconds, sorted
   * @param {object} o
   * @param {number} o.duration  seconds the envelope covers (envelopeDuration)
   * @param {string} o.mode      'energy' | 'pulse'
   * @param {number} [o.floor]   sustain floor (energy), default FLOOR
   */
  function buildEnvelope(beats, { duration, mode, floor = FLOOR } = {}) {
    const dur = duration;
    const n = Math.max(1, Math.ceil(dur / ENV_STEP) + 1);
    const env = new Float32Array(n);
    const decayFor = (gap) => mode === 'pulse'
      ? 0.22
      : Math.max(0.15, Math.min(gap || 0.45, 0.45));

    for (let b = 0; b < beats.length; b++) {
      const t = beats[b];
      const gap = (beats[b + 1] ?? t + 1) - t;
      const decay = decayFor(gap);
      const i0 = Math.max(0, Math.round(t / ENV_STEP));
      const i1 = Math.min(n - 1, Math.ceil((t + decay * 1.6) / ENV_STEP));
      for (let i = i0; i <= i1; i++) {
        const age = i * ENV_STEP - t;
        const k = Math.exp(-3.2 * Math.max(0, age) / decay);
        if (k > env[i]) env[i] = k;
      }
      // Sustain floor from this beat toward the next (energy mode only)
      if (mode === 'energy') {
        const f = floor;
        const e1 = Math.min(n - 1, Math.ceil(Math.min(t + 4, beats[b + 1] ?? t + 4) / ENV_STEP));
        for (let i = i0; i <= e1; i++) if (env[i] < f) env[i] = f;
      }
    }
    return env;
  }

  /** The envelope at time t (s): linear between grid points, 0 before 0 and past the end. */
  function sample(env, t) {
    if (!env || t < 0) return 0;
    const i = t / ENV_STEP;
    const lo = Math.floor(i);
    if (lo >= env.length) return 0;
    const a = env[lo], b = env[Math.min(env.length - 1, lo + 1)];
    return a + (b - a) * (i - lo);
  }

  /** An envelope value -> a strength 0..20 between min and max. */
  function strengthFor(e, min, max) {
    return e <= QUIET ? 0
      : Math.max(0, Math.min(LEVEL_MAX, Math.round(min + e * (max - min))));
  }

  /** The time to sample: playback time plus the lead, scaled by the speed. */
  function leadTime(t, leadMs, speed) {
    return t + (leadMs / 1000) * (speed || 1);
  }

  /** All three: the strength to hold now for playback time t at speed. */
  function strengthAt(env, t, { min, max, leadMs }, speed) {
    return strengthFor(sample(env, leadTime(t, leadMs, speed)), min, max);
  }

  return { ENV_STEP, FLOOR, MODES, LEVEL_MAX, QUIET, DEFAULTS, envelopeDuration, buildEnvelope, sample, strengthFor, leadTime, strengthAt };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = ToyFeel;
if (typeof self !== 'undefined') self.ToyFeel = ToyFeel;
