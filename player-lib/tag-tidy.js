/**
 * Tidy up tags: the window where look-alike tags are reviewed and merged
 * (server: lib/tag-tidy.js, server/tags-routes.js; styles: css/tag-tidy.css).
 * Opened from Settings > Library and files, and from the "Tidy up tags" link
 * by a file's tags (window.openTagTidy()).
 *
 * Undo after a merge, a split, Keep apart or Review again goes by the token the
 * server gave (POST /api/tags/undo), so the rules come back exactly.
 *
 * Tabs: To review (groups Vault found, as a list), Merged (with Split again),
 * Kept apart (with Review again) and All tags (search, tick two or more to
 * merge them by hand). The window sits on the share dialog shell
 * (player-lib/share-ui.js shareModal). Every tag and file name is escaped.
 */

const TT_KINDS = {
  mine: ['Picked by you', 'Tags you chose to merge.'],
  spelling: ['Same word, written differently', 'Look them over, then merge them one by one or all at once.'],
  same: ['Probably the same', 'Different words that look like one tag. A quick look is enough.'],
  together: ['Often used together, may mean different things', 'Vault never merges these unless you say so.'],
};
const TT_KIND_ORDER = ['mine', 'spelling', 'same', 'together'];
const TT_TABS = [['review', 'To review'], ['merged', 'Merged'], ['apart', 'Kept apart'], ['all', 'All tags']];
const TT_PAGE = 40;          // groups drawn at once on To review
const TT_ALL_PAGE = 100;     // tags asked for at once on All tags
const TT_NAME_MAX = 100;     // the server's cap for one tag
const TT_PICK_MAX = 50;      // the server's cap for one merge
const TT_POLL_MS = 1200;
const TT_JOB_MS = 600;
const TT_SLOW_MS = 1500;     // work that ends sooner than this shows nothing

/* ── Small pieces ──────────────────────────────────────────────────────── */

function ttEsc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function ttNum(n) { return (Number(n) || 0).toLocaleString('en-US'); }
function ttFiles(n) { return Number(n) === 1 ? '1 file' : `${ttNum(n)} files`; }
/** A tag as the server compares it: trimmed, single spaces, lowercase. */
function ttNorm(v) { return String(v == null ? '' : v).trim().replace(/\s+/g, ' ').toLowerCase(); }
function ttIcon(name, fallback) {
  return typeof vaultIcon === 'function' ? vaultIcon(name) : fallback;
}
function ttSameSet(a, b) {
  const x = [...new Set((a || []).map(ttNorm))].sort();
  const y = [...new Set((b || []).map(ttNorm))].sort();
  return x.length === y.length && x.every((t, i) => t === y[i]);
}

/* ── One group: what stays, what goes ──────────────────────────────────── */

/** The name that stays: one typed by the user, a member they clicked, or the most used. */
function ttKeepOf(g, ui) {
  const u = ui || {};
  if (u.custom) return u.custom;
  if (u.keep && g.tags.some(t => t.tag === u.keep)) return u.keep;
  return g.keep;
}
/** The members that will be merged away: not the one that stays, not the ones left out. */
function ttGoing(g, ui) {
  const keep = ttKeepOf(g, ui);
  const out = (ui && ui.out) || [];
  return g.tags.filter(t => t.tag !== keep && !out.includes(t.tag));
}

/** What is known about a typed name that is not in the group: null until the server answered. */
function ttCustomInfo(ui) {
  const u = ui || {};
  return u.custom && u.info && u.info.name === u.custom ? u.info : null;
}
/** The name files really get: a typed name that was merged away earlier points to what it became. */
function ttFinalOf(g, ui) {
  const info = ttCustomInfo(ui);
  return info && info.into ? info.into : ttKeepOf(g, ui);
}

function ttSaysHtml(g, ui) {
  const fin = ttFinalOf(g, ui);
  const all = ttGoing(g, ui);
  if (!all.length) return 'Nothing left to merge. Put a tag back in, or keep them apart.';
  const going = all.filter(t => t.tag !== fin);
  const info = ttCustomInfo(ui);
  const why = info && info.into ? ` <b>${ttEsc(info.name)}</b> was merged into <b>${ttEsc(info.into)}</b> earlier, so files get <b>${ttEsc(info.into)}</b>.` : '';
  if (!going.length) return `These files already have <b>${ttEsc(fin)}</b>.${why}`;
  const files = going.reduce((n, t) => n + (Number(t.files) || 0), 0);
  let h = `${going.map(t => `<b>${ttEsc(t.tag)}</b>`).join(', ')} will become <b>${ttEsc(fin)}</b>. Changes up to ${ttFiles(files)}.${why}`;
  if (g.kind === 'together' && Number(g.both) > 0) h += ` ${Number(g.both) === 1 ? '1 file has' : `${ttNum(g.both)} files have`} both tags.`;
  return h;
}

function ttChipsHtml(g, ui) {
  const u = ui || {};
  const keep = ttKeepOf(g, u);
  const out = u.out || [];
  const gid = ttEsc(g.id);
  let h = '';
  if (u.custom && !g.tags.some(t => t.tag === u.custom)) {
    // A typed name: new, already a tag (with its files), or merged away earlier (then files get what it became).
    const info = ttCustomInfo(u);
    let note = 'checking';
    if (info) {
      note = info.into ? `merged into ${info.into} earlier`
        : info.files != null ? `already a tag, ${ttFiles(info.files)}`
          : info.isNew ? 'new name' : '';
    }
    h += `<span class="tt-m tt-keep"><span class="tt-m-new">${ttEsc(u.custom)}${note ? `<span class="tt-n">${ttEsc(note)}</span>` : ''}</span></span>`;
  }
  for (const t of g.tags) {
    const name = ttEsc(t.tag);
    const k = t.tag === keep;
    const o = !k && out.includes(t.tag);
    h += `<span class="tt-m${k ? ' tt-keep' : o ? ' tt-out' : ''}">`
      + `<button type="button" data-tt="keep" data-g="${gid}" data-t="${name}" data-k="keep|${gid}|${name}" aria-pressed="${k}" title="${k ? 'This name stays' : 'Keep this name instead'}">`
      + `<span class="tt-m-name">${name}</span><span class="tt-n">${k ? 'stays, ' : ''}${ttNum(t.files)}</span></button>`;
    if (!k) {
      h += `<button type="button" class="tt-x" data-tt="out" data-g="${gid}" data-t="${name}" data-k="out|${gid}|${name}" aria-label="${o ? 'Put back' : 'Leave out'} ${name}" title="${o ? 'Put back' : 'Leave this one out'}">`
        + `${o ? ttIcon('plus', '+') : ttIcon('close', '&times;')}</button>`;
    }
    h += '</span>';
  }
  return `<div class="tt-mem">${h}</div>`;
}

function ttRenameHtml(g, ui) {
  const gid = ttEsc(g.id);
  if (ui && ui.naming) {
    return `<form class="tt-name" data-tt-form="name" data-g="${gid}">
      <input type="text" class="tt-input" data-k="name|${gid}" aria-label="Another name" maxlength="${TT_NAME_MAX}" autocomplete="off" value="${ttEsc(ttKeepOf(g, ui))}">
      <button type="submit" class="vault-btn" data-k="nameok|${gid}">Use this name</button></form>`;
  }
  return `<button type="button" class="share-link-btn tt-link" data-tt="naming" data-g="${gid}" data-k="naming|${gid}">Use another name</button>`;
}

/** Example files of a "together" group: a small picture and the name; a click opens the file. */
function ttExamplesHtml(g) {
  const list = Array.isArray(g.examples) ? g.examples.slice(0, 4) : [];
  if (g.kind !== 'together' || !list.length) return '';
  const items = list.map((f) => {
    const id = Number(f.id) || 0;
    const name = ttEsc(f.filename);
    const img = typeof thumbImgAttrs === 'function' ? thumbImgAttrs({ id }) : `src="/thumb/${id}"`;
    return `<button type="button" class="tt-ex-file" data-tt="file" data-id="${id}" data-k="file|${ttEsc(g.id)}|${id}" title="Open ${name}">`
      + `<span class="tt-ex-pic"><img ${img} alt="" loading="lazy" decoding="async"></span><span class="tt-ex-name">${name}</span></button>`;
  }).join('');
  return `<div class="tt-ex"><span class="tt-small tt-ex-head">Files with both tags</span><div class="tt-ex-list">${items}</div></div>`;
}

function ttGroupHtml(g, ui) {
  const gid = ttEsc(g.id);
  const can = ttGoing(g, ui).length > 0;
  return `<div class="tt-card tt-g" data-group="${gid}">
    <div class="tt-g-main">${ttChipsHtml(g, ui)}
      <div class="tt-row tt-g-say"><p class="tt-say">${ttSaysHtml(g, ui)}</p>${ttRenameHtml(g, ui)}</div>
      ${ttExamplesHtml(g)}</div>
    <div class="tt-row tt-g-btns">
      <button type="button" class="vault-btn" data-tt="apart" data-g="${gid}" data-k="apart|${gid}">Keep apart</button>
      <button type="button" class="vault-btn${g.kind === 'together' ? '' : ' vault-btn-primary'}" data-tt="merge" data-g="${gid}" data-k="merge|${gid}"${can ? '' : ' disabled'}>Merge</button>
    </div></div>`;
}

/* ── The four tabs ─────────────────────────────────────────────────────── */

/** Every group on To review, in the order drawn: the user's picks, then the server's by kind. */
function ttAllGroups(st) {
  const hidden = st.hidden || {};
  const server = ((st.data && st.data.groups) || []).filter(g => !hidden[g.id]);
  const all = [...(st.mine || []), ...server];
  return TT_KIND_ORDER.flatMap(k => all.filter(g => g.kind === k));
}

function ttReviewHtml(st) {
  const groups = ttAllGroups(st);
  const d = st.data || {};
  if (!groups.length) {
    if (d.state === 'working') return '<div class="tt-card tt-empty"><h4>Looking through your tags</h4><p>This can take a while on a big library. You can close this window and come back.</p></div>';
    if (!(d.counts && d.counts.tags)) return '<div class="tt-card tt-empty"><h4>No tags yet</h4><p>Tags show up here after a scan.</p></div>';
    return '<div class="tt-card tt-empty"><h4>All tidy</h4><p>New look-alikes will show up here after a scan.</p></div>';
  }
  const shown = groups.slice(0, st.shown || TT_PAGE);
  let h = '';
  for (const k of TT_KIND_ORDER) {
    const list = shown.filter(g => g.kind === k);
    if (!list.length) continue;
    const mergeable = groups.filter(g => g.kind === k && ttGoing(g, st.ui[g.id]).length);
    h += `<div class="tt-kind"><h4>${TT_KINDS[k][0]}</h4><span class="tt-small">${TT_KINDS[k][1]}</span>`
      + (mergeable.length > 1 ? `<button type="button" class="vault-btn tt-push" data-tt="mergeAll" data-kind="${k}" data-k="mergeAll|${k}">Merge all ${ttNum(mergeable.length)}</button>` : '')
      + '</div>';
    h += list.map(g => ttGroupHtml(g, st.ui[g.id])).join('');
  }
  if (groups.length > shown.length) {
    h += `<div class="tt-more"><button type="button" class="vault-btn" data-tt="more" data-k="more">Load more</button>
      <span class="tt-small">${ttNum(shown.length)} of ${ttNum(groups.length)} shown</span></div>`;
  } else if (d.moreGroups) {
    h += '<p class="tt-small tt-more-note">There are more look-alikes than fit in this list. Merge some or keep them apart, and the next ones show up.</p>';
  }
  return h;
}

function ttMergedHtml(st) {
  const m = st.merges;
  if (m.err) return ttErrorHtml(m.err);
  if (!m.loaded) return '<div class="tt-card tt-empty"><p>Loading.</p></div>';
  if (!m.list.length) return '<div class="tt-card tt-empty"><p>Nothing merged yet.</p></div>';
  let h = m.list.map((x) => {
    const from = Array.isArray(x.from) ? x.from : [];
    const first = from.length ? ttEsc(from[0]) : '';
    // The end of the chain: this name may itself have been merged into another one later.
    const fin = ttMergeFinal(x, m.finals);
    const later = fin && fin !== x.to ? `<b>${ttEsc(x.to)}</b> was later merged into <b>${ttEsc(fin)}</b>. ` : '';
    return `<div class="tt-card tt-g" data-merge="${Number(x.id) || 0}">
      <div class="tt-g-main"><p class="tt-line">${from.map(t => `<s>${ttEsc(t)}</s>`).join(', ')} ${from.length === 1 ? 'is' : 'are'} now <b>${ttEsc(x.to)}</b></p>
        <p class="tt-small">${x.kind === 'spelling' ? 'Merged automatically. ' : ''}${later}${first && fin ? `If a scan says ${first} again, Vault saves ${ttEsc(fin)}. ` : ''}${Number(x.files) > 0 ? `Changed ${ttFiles(x.files)}.` : ''}</p></div>
      <div class="tt-row tt-g-btns"><button type="button" class="vault-btn" data-tt="split" data-id="${Number(x.id) || 0}" data-k="split|${Number(x.id) || 0}">Split again</button></div></div>`;
  }).join('');
  if (m.total > m.list.length) {
    h += `<div class="tt-more"><button type="button" class="vault-btn" data-tt="moreMerged" data-k="moreMerged">Load more</button>
      <span class="tt-small">${ttNum(m.list.length)} of ${ttNum(m.total)} shown</span></div>`;
  }
  return h;
}

/** The name a merge ends at today: what the server sent, else what was looked up, else null (not known yet). */
function ttMergeFinal(x, finals) {
  if (x && typeof x.final === 'string' && x.final) return x.final;
  return finals && finals.has(x.to) ? finals.get(x.to) : null;
}

function ttApartHtml(st) {
  const a = st.apart;
  if (a.err) return ttErrorHtml(a.err);
  if (!a.loaded) return '<div class="tt-card tt-empty"><p>Loading.</p></div>';
  if (!a.list.length) return '<div class="tt-card tt-empty"><p>Nothing here yet. Groups you keep apart are listed here.</p></div>';
  const shown = a.list.slice(0, a.shown || TT_PAGE);
  let h = shown.map(x => `<div class="tt-card tt-g" data-apart="${Number(x.id) || 0}">
      <div class="tt-g-main"><p class="tt-line"><b>${(x.tags || []).map(ttEsc).join(', ')}</b></p>
        <p class="tt-small">${x.source === 'split' ? 'You split these again. Vault won\'t merge or suggest them again.' : 'Vault won\'t suggest this again.'}</p></div>
      <div class="tt-row tt-g-btns"><button type="button" class="vault-btn" data-tt="reopen" data-id="${Number(x.id) || 0}" data-k="reopen|${Number(x.id) || 0}">Review again</button></div></div>`).join('');
  if (a.list.length > shown.length) {
    h += `<div class="tt-more"><button type="button" class="vault-btn" data-tt="moreApart" data-k="moreApart">Load more</button>
      <span class="tt-small">${ttNum(shown.length)} of ${ttNum(a.list.length)} shown</span></div>`;
  }
  return h;
}

function ttAllListHtml(st) {
  const a = st.all;
  if (a.err) return ttErrorHtml(a.err);
  if (!a.loaded) return '<p class="tt-small">Loading.</p>';
  let h = '';
  if (a.mergedInto) h += `<p class="tt-small tt-merged-into"><b>${ttEsc(ttNorm(a.q))}</b> was merged into <b>${ttEsc(a.mergedInto)}</b>.</p>`;
  if (!a.list.length) return `${h}<p class="tt-small">${a.q ? 'No tag matches.' : (a.working ? 'Vault is still counting your tags.' : 'No tags yet. Tags show up here after a scan.')}</p>`;
  h += `<div class="tt-list">${a.list.map((t, i) => `<label><input type="checkbox" data-tt-pick="${i}" data-k="pick|${ttEsc(t.tag)}"${a.picked.has(t.tag) ? ' checked' : ''}>`
    + `<span class="tt-list-name">${ttEsc(t.tag)}</span><span class="tt-small">${ttNum(t.files)}</span></label>`).join('')}</div>`;
  if (a.total > a.list.length) {
    h += `<div class="tt-more"><button type="button" class="vault-btn" data-tt="moreAll" data-k="moreAll">Load more</button>
      <span class="tt-small">${ttNum(a.list.length)} of ${ttNum(a.total)} shown</span></div>`;
  }
  return h;
}

/** The ticked tags, above the list: they stay ticked through a search, so each can be seen and unticked here. */
function ttPickedHtml(st) {
  const picked = [...st.all.picked.entries()];
  if (!picked.length) return '';
  return `<div class="tt-picked" role="group" aria-label="Ticked tags"><span class="tt-small">Ticked</span>${picked.map(([tag, files]) => {
    const name = ttEsc(tag);
    return `<span class="tt-m"><span class="tt-m-new">${name}<span class="tt-n">${ttNum(files)}</span></span>`
      + `<button type="button" class="tt-x" data-tt="unpick" data-t="${name}" data-k="unpick|${name}" aria-label="Untick ${name}" title="Untick">${ttIcon('close', '&times;')}</button></span>`;
  }).join('')}</div>`;
}

function ttPickBtnText(n) { return n > 1 ? `Merge ${ttNum(n)} tags` : 'Merge'; }

function ttAllHtml(st) {
  const a = st.all;
  const n = a.picked.size;
  return `<div class="tt-row tt-all-top">
      <input type="text" class="tt-input tt-q" data-tt-q data-k="q" placeholder="Search tags" aria-label="Search tags" autocomplete="off" maxlength="200" value="${ttEsc(a.q)}">
      <button type="button" class="vault-btn vault-btn-primary" data-tt="mergePick" data-k="mergePick"${n > 1 ? '' : ' disabled'}>${ttPickBtnText(n)}</button>
      <span class="tt-small">Tick two or more tags to merge them yourself.</span></div>
    <div data-tt-picked>${ttPickedHtml(st)}</div>
    <div data-tt-all-list>${ttAllListHtml(st)}</div>`;
}

function ttErrorHtml(err) {
  const locked = !!err && (err.status === 423 || err.code === 'VAULT_LOCKED');
  const msg = locked ? 'Vault is locked. Unlock it, then try again.' : ((err && err.message) || 'Something went wrong. Try again.');
  return `<div class="tt-card tt-empty tt-error" role="alert"><h4>${locked ? 'Vault is locked' : 'Tags could not be loaded'}</h4>
    <p>${ttEsc(msg)}</p><p><button type="button" class="vault-btn" data-tt="retry" data-k="retry">Try again</button></p></div>`;
}

function ttTabCounts(st) {
  const c = (st.data && st.data.counts) || {};
  const hidden = Object.keys(st.hidden || {}).length;
  return {
    review: Math.max(0, (Number(c.review) || 0) - hidden) + (st.mine || []).length,
    merged: Number(c.merged) || 0,
    apart: Number(c.apart) || 0,
    all: Number(c.tags) || 0,
  };
}

function ttTabsHtml(st) {
  const counts = ttTabCounts(st);
  return TT_TABS.map(([k, name]) => `<button type="button" data-tt="tab" data-t="${k}" data-k="tab|${k}" aria-pressed="${st.tab === k}">${name}`
    + `${st.data ? ` <span class="tt-small">${ttNum(counts[k])}</span>` : ''}</button>`).join('');
}

/**
 * What is running: a merge, a split, or the count of the tags. ttDraw shows it
 * over the bottom edge of the window, and only when the work takes a while, so
 * nothing on the page moves for it.
 */
function ttStatusHtml(st) {
  const d = st.data || {};
  let text = '';
  let p = null;
  if (st.job) {
    const what = st.job.kind === 'split' ? 'Splitting' : st.job.kind === 'spelling' ? 'Merging spelling differences' : 'Merging';
    p = st.job;
    text = Number(p.total) > 0 ? `${what}. ${ttNum(p.done)} of ${ttNum(p.total)} files checked.` : `${what}.`;
  } else if (st.batch) {
    p = st.batch;
    text = `Merging. ${ttNum(p.done)} of ${ttNum(p.total)} groups done.`;
  } else if (!st.busy && d.state === 'working') {
    p = d.progress || null;
    text = p && Number(p.total) > 0
      ? `Vault is going through your tags. ${ttNum(p.done)} of ${ttNum(p.total)} files checked. The list may be a little behind.`
      : 'Vault is going through your tags. The list may be a little behind.';
  }
  if (!text) return '';
  const pct = p && Number(p.total) > 0 ? Math.max(0, Math.min(100, Math.round((Number(p.done) || 0) * 100 / Number(p.total)))) : null;
  return `<p class="tt-small tt-status-text">${ttEsc(text)}</p>`
    + `<div class="tt-bar${pct == null ? ' tt-bar-busy' : ''}"${pct == null ? '' : ` role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"`}><i style="width:${pct == null ? 30 : pct}%"></i></div>`;
}

function ttBodyHtml(st) {
  if (st.err) return ttErrorHtml(st.err);
  if (!st.data) return '<div class="tt-card tt-empty"><p>Loading.</p></div>';
  if (st.tab === 'merged') return ttMergedHtml(st);
  if (st.tab === 'apart') return ttApartHtml(st);
  if (st.tab === 'all') return ttAllHtml(st);
  return ttReviewHtml(st);
}

function ttShellHtml(st) {
  return `
    <div class="share-head tt-head">
      <div class="share-head-text"><h3 id="ttTitle" tabindex="-1">Tidy up tags</h3>
        <p class="tt-say">Some of your tags look like the same thing. Pick the name that stays. Your files are not changed, only their tags in Vault.</p></div>
      <button type="button" class="share-x" data-tt="close" aria-label="Close" title="Close">${ttIcon('close', '&times;')}</button>
    </div>
    <label class="tt-auto"><input type="checkbox" data-tt-auto data-k="auto"${st.data && st.data.autoSpelling === false ? '' : ' checked'}${st.data ? '' : ' disabled'}>
      <span>Merge spelling differences automatically<br><span class="tt-small">Like beach and beaches, or close up and close-up. Tags with different words always wait here for you.</span></span></label>
    <div class="tt-tabs" data-tt-tabs>${ttTabsHtml(st)}</div>
    <div class="tt-body" data-tt-body>${ttBodyHtml(st)}</div>
    <div class="tt-status" data-tt-status aria-live="polite"></div>`;
}

function ttNewState() {
  return {
    tab: 'review', data: null, err: null, ui: {}, hidden: {}, mine: [], mineSeq: 0, shown: TT_PAGE,
    merges: { list: [], total: 0, loaded: false, err: null, finals: new Map() },
    apart: { list: [], loaded: false, err: null, shown: TT_PAGE },
    all: { q: '', list: [], total: 0, loaded: false, err: null, picked: new Map(), mergedInto: null, working: false, seq: 0 },
    busy: false, job: null, timer: null, qTimer: null, peek: false, back: null, m: null, focusBack: null,
  };
}

/** The group made from the tags ticked on All tags: the most used name stays. */
function ttMineGroup(st, picked) {
  const tags = [...picked.entries()].map(([tag, files]) => ({ tag, files: Number(files) || 0 }))
    .sort((a, b) => b.files - a.files || (a.tag < b.tag ? -1 : 1));
  st.mineSeq = (st.mineSeq || 0) + 1;
  return { id: `mine-${st.mineSeq}`, kind: 'mine', tags, keep: tags[0].tag };
}

/** A typed name for a group: '' when unusable, else { keep } (a member) or { custom }. */
function ttTypedName(g, value) {
  const v = ttNorm(value).slice(0, TT_NAME_MAX);
  if (!v) return null;
  return g.tags.some(t => t.tag === v) ? { keep: v, custom: null } : { keep: null, custom: v };
}

/* ── Talking to the server ─────────────────────────────────────────────── */

async function ttApi(method, url, body) {
  const init = { method, cache: 'no-store', headers: {} };
  if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  let resp;
  try { resp = await fetch(url, init); }
  catch { throw Object.assign(new Error('Could not reach Vault. Is it still running?'), { code: 'NETWORK' }); }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    let msg = 'Something went wrong with the tags. Try again.';
    // The server's own words when they are a sentence for a person (the 400s of a merge, an Undo that is too late).
    if ((resp.status === 400 || resp.status === 409) && typeof data.error === 'string' && /^[A-Z].*\.$/.test(data.error)) msg = data.error;
    if (resp.status === 404) msg = 'That is no longer there.';
    if (resp.status === 423) msg = 'Vault is locked. Unlock it first.';
    throw Object.assign(new Error(msg), { code: data.code || null, status: resp.status });
  }
  return data;
}

const ttSleep = (ms) => new Promise(r => setTimeout(r, ms));

/** Wait for the running merge or split, telling onTick how far it is. */
async function ttFollowJob(first, onTick) {
  let job = first;
  for (let i = 0; i < 100000 && job && job.running; i++) {
    if (onTick) onTick(job);
    await ttSleep(TT_JOB_MS);
    job = await ttApi('GET', '/api/tags/job');
  }
  if (onTick) onTick(null);
}

/**
 * The automatic spelling merges after the checkbox was switched on: the list
 * and the counts are read again as they go, until Vault is done.
 */
async function ttFollowSpelling(st, onTick) {
  if (onTick) onTick({ running: true, kind: 'spelling', done: 0, total: 0 });
  let quiet = 0;
  for (let i = 0; i < 100000 && quiet < 2; i++) {
    await ttSleep(TT_JOB_MS);
    if (!st.m || st.m.closed) return;
    const [job, data] = await Promise.all([ttApi('GET', '/api/tags/job'), ttApi('GET', '/api/tags/tidy')]);
    if (!st.m || st.m.closed) return;
    const going = !!(job && job.running) || data.state === 'working';
    quiet = going ? 0 : quiet + 1;
    st.data = data;
    st.job = job && job.running ? job : { running: true, kind: 'spelling', done: 0, total: 0 };
    ttDraw(st);
  }
}

/** After tags changed on files: the grid, the counts and an open file's details read again. */
function ttAfterChange() {
  try {
    if (typeof Library !== 'undefined' && Library && typeof Library.invalidateRows === 'function') Library.invalidateRows();
    if (typeof applyFilters === 'function') applyFilters({ keepPage: true });
    if (typeof Library !== 'undefined' && Library && typeof Library.refreshFacets === 'function') Library.refreshFacets();
  } catch { /* the grid reads again when it is next drawn */ }
  try { window.dispatchEvent(new CustomEvent('vault:tags-changed')); } catch { /* no listeners */ }
}

function ttToast(msg, type) {
  if (typeof showToast === 'function') showToast(msg, type ? { type } : undefined);
}
function ttUndoToast(msg, undo) {
  if (typeof showUndoToast === 'function') showUndoToast(ttEsc(msg), undo, 9000);
  else ttToast(msg);
}
function ttFail(err, st) {
  if (st && st.m && !st.m.closed && err && (err.status === 423 || err.code === 'VAULT_LOCKED')) { st.err = err; return; }
  ttToast((err && err.message) || 'Something went wrong with the tags. Try again.', 'error');
}

/**
 * Undo: every change of rules (merge, split, keep apart, review again) answers
 * with a token, and POST /api/tags/undo { token } puts the rules it touched
 * back exactly. Several tokens (Merge all) are undone last first. When the
 * rules changed since, the server says so in a sentence (409), which is shown.
 */
async function ttUndoTokens(tokens, onTick) {
  for (const token of [...tokens].reverse()) {
    const r = await ttApi('POST', '/api/tags/undo', { token });
    await ttFollowJob(r.job, onTick);
  }
}

/** Run an Undo from its toast: in the open window when there is one, and read everything again after. */
async function ttUndo(tokens, done) {
  const cur = _ttOpen && _ttOpen.m && !_ttOpen.m.closed ? _ttOpen : null;
  let fine = true;
  if (cur && !cur.busy) fine = await ttBusy(cur, (tick) => ttUndoTokens(tokens, tick));
  else { try { await ttUndoTokens(tokens, null); } catch (err) { fine = false; ttFail(err, null); } }
  ttAfterChange();
  if (fine && done) ttToast(done);
  if (cur) await ttRefresh(cur);
  return fine;
}

/* ── The window ────────────────────────────────────────────────────────── */

let _ttOpen = null;   // the open window's state, or null

function ttDraw(st, part) {
  const m = st.m;
  if (!m || m.closed) return;
  const box = m.box;
  const body = m.q('[data-tt-body]');
  const title = m.q('#ttTitle');
  const tabs = m.q('[data-tt-tabs]');
  const act = document.activeElement;
  // Where the focus is in the list, so it can go back there after the list is drawn again.
  let memo = null;
  if (act && (body.contains(act) || tabs.contains(act))) {
    const card = act.closest('.tt-card');
    memo = {
      key: act.dataset ? act.dataset.k : null,
      cardAt: card ? [...body.querySelectorAll('.tt-card')].indexOf(card) : -1,
      typed: act.tagName === 'INPUT' && act.type === 'text' ? { v: act.value, a: act.selectionStart, b: act.selectionEnd } : null,
    };
  }

  const status = m.q('[data-tt-status]');
  if (status) {
    let html = ttStatusHtml(st);
    if (!html) {
      clearTimeout(st.slowTimer);
      st.slowSince = null;
    } else if (st.slowSince == null) {
      st.slowSince = Date.now();
      st.slowTimer = setTimeout(() => ttDraw(st, 'status'), TT_SLOW_MS);
      html = '';
    } else if (Date.now() - st.slowSince < TT_SLOW_MS - 20) html = '';
    status.innerHTML = html ? `<div class="tt-status-box">${html}</div>` : '';
  }
  if (part !== 'status') {
    tabs.innerHTML = ttTabsHtml(st);
    body.innerHTML = ttBodyHtml(st);
    if (typeof hydrateThumbs === 'function') hydrateThumbs(body);
    const auto = m.q('[data-tt-auto]');
    if (auto && st.data) { auto.checked = st.data.autoSpelling !== false; auto.disabled = false; }
  }
  const frozen = !!(st.busy || st.job);
  body.classList.toggle('tt-busy', frozen);
  if (frozen) body.setAttribute('inert', ''); else body.removeAttribute('inert');
  body.setAttribute('aria-busy', frozen ? 'true' : 'false');

  const focus = (el) => { if (el && document.activeElement !== el) { try { el.focus({ preventScroll: true }); } catch { /* gone */ } } };
  if (frozen) {
    // The list is held still while tags change: the focus waits on the title, not on the page behind.
    if (memo) { st.back = memo; focus(title); }
    return;
  }
  const now = document.activeElement;
  const lost = !now || now === document.body || now === title || !now.isConnected;
  let want = null;
  if (st.back && lost) want = st.back;
  else if (memo && !act.isConnected) want = memo;
  st.back = null;
  if (!want) return;
  // Back to where it was; when that is gone, to the card in its place, else the open tab.
  let next = want.key ? [...tabs.querySelectorAll('[data-k]'), ...body.querySelectorAll('[data-k]')].find(n => n.dataset.k === want.key && !n.disabled) : null;
  if (next && want.typed && next.tagName === 'INPUT') {
    if (want.key !== 'q') next.value = want.typed.v;
    try { next.setSelectionRange(want.typed.a, want.typed.b); } catch { /* not a text field */ }
  }
  if (!next && want.cardAt >= 0) {
    const cards = body.querySelectorAll('.tt-card');
    const c = cards[Math.min(want.cardAt, cards.length - 1)];
    next = c ? c.querySelector('button:not(:disabled)') : null;
  }
  focus(next || m.q(`[data-tt="tab"][data-t="${st.tab}"]`) || title);
}

function ttClose(st) {
  clearTimeout(st.timer);
  clearTimeout(st.qTimer);
  clearTimeout(st.slowTimer);
  if (st.m && !st.m.closed) st.m.close();
  if (_ttOpen === st) _ttOpen = null;
  document.body.classList.remove('tt-open');
  // Opened from a link that was drawn again meanwhile (a file's tags): the focus goes to the link as it is now.
  if (typeof st.focusBack === 'function') {
    let el = null;
    try { el = st.focusBack(); } catch { /* gone */ }
    st.focusBack = null;
    if (el && el.isConnected && document.activeElement !== el) { try { el.focus({ preventScroll: true }); } catch { /* gone */ } }
  }
}

/** The vault locks: the window goes, and nothing of it (tag names, an Undo that names a tag) stays in the page. */
function closeTagTidy() {
  const st = _ttOpen;
  if (st) { st.focusBack = null; ttClose(st); }
  if (typeof document === 'undefined') return;
  const left = document.getElementById('ttDlg');
  if (left) left.remove();
  document.body.classList.remove('tt-open');
}

/** Read the first page again; while Vault still counts, ask again in a moment. */
async function ttLoad(st, { quiet = false } = {}) {
  clearTimeout(st.timer);
  let data;
  try { data = await ttApi('GET', '/api/tags/tidy'); }
  catch (err) {
    if (!st.m || st.m.closed) return;
    st.err = err;
    ttDraw(st);
    return;
  }
  if (!st.m || st.m.closed) return;
  const same = quiet && !st.err && st.data && JSON.stringify({ ...st.data, progress: 0 }) === JSON.stringify({ ...data, progress: 0 });
  st.err = null;
  st.data = data;
  // What was settled here and is gone from the list no longer needs remembering.
  const ids = new Set((data.groups || []).map(g => g.id));
  for (const id of Object.keys(st.hidden)) if (!ids.has(id)) delete st.hidden[id];
  for (const id of Object.keys(st.ui)) if (!ids.has(id) && !st.mine.some(g => g.id === id)) delete st.ui[id];
  ttDraw(st, same ? 'status' : undefined);
  if (data.state === 'working') st.timer = setTimeout(() => { if (!st.busy && !st.job) ttLoad(st, { quiet: true }); else ttLoad.again(st); }, TT_POLL_MS);
}
ttLoad.again = (st) => { clearTimeout(st.timer); st.timer = setTimeout(() => ttLoad(st, { quiet: true }), TT_POLL_MS); };

async function ttLoadMerges(st, more) {
  const m = st.merges;
  try {
    const r = await ttApi('GET', `/api/tags/merges?offset=${more ? m.list.length : 0}`);
    m.list = more ? m.list.concat(r.merges || []) : (r.merges || []);
    m.total = Number(r.total) || 0;
    m.err = null;
  } catch (err) { m.err = err; }
  m.loaded = true;
  if (!more) m.finals = new Map();
  if (st.tab === 'merged') ttDraw(st);
  await ttLoadFinals(st);
}

/**
 * Where each merge ends today. The list gives the name a merge was made to;
 * when that name was merged again later, GET /api/tags?q= says what it became.
 */
async function ttLoadFinals(st) {
  const m = st.merges;
  const finals = m.finals;
  const need = [...new Set(m.list.filter(x => !(typeof x.final === 'string' && x.final)).map(x => x.to))].filter(t => typeof t === 'string' && !finals.has(t));
  if (!need.length) return;
  await Promise.all(need.map(async (t) => {
    try {
      const r = await ttApi('GET', `/api/tags?limit=1&q=${encodeURIComponent(t)}`);
      finals.set(t, r.mergedInto || t);
    } catch { /* that row says nothing about a later scan */ }
  }));
  if (m.finals === finals && st.tab === 'merged' && st.m && !st.m.closed && !st.busy) ttDraw(st);
}

/** What the server knows about a typed name: { name, files } (a tag), { name, into } (merged away) or { name, isNew }. */
async function ttLookupName(name) {
  const want = ttNorm(name);
  try {
    for (let offset = 0; offset < 1000; offset += 200) {
      const r = await ttApi('GET', `/api/tags?limit=200&offset=${offset}&q=${encodeURIComponent(want)}`);
      if (r.mergedInto) return { name, into: r.mergedInto };
      const hit = (r.tags || []).find(t => ttNorm(t.tag) === want);
      if (hit) return { name, files: Number(hit.files) || 0 };
      if (offset + 200 >= (Number(r.total) || 0)) return { name, isNew: true };
    }
  } catch { /* said below: nothing is claimed */ }
  return { name };
}

async function ttLoadApart(st) {
  const a = st.apart;
  try {
    const r = await ttApi('GET', '/api/tags/apart');
    a.list = r.apart || [];
    a.err = null;
  } catch (err) { a.err = err; }
  a.loaded = true;
  if (st.tab === 'apart') ttDraw(st);
}

async function ttLoadAll(st, more) {
  const a = st.all;
  const seq = ++a.seq;
  const q = a.q.trim();
  try {
    const r = await ttApi('GET', `/api/tags?limit=${TT_ALL_PAGE}&offset=${more ? a.list.length : 0}${q ? `&q=${encodeURIComponent(q)}` : ''}`);
    if (seq !== a.seq) return;   // a newer search is on its way
    a.list = more ? a.list.concat(r.tags || []) : (r.tags || []);
    a.total = Number(r.total) || 0;
    a.mergedInto = r.mergedInto || null;
    a.working = r.state === 'working';
    a.err = null;
  } catch (err) { if (seq !== a.seq) return; a.err = err; }
  a.loaded = true;
  if (st.tab !== 'all' || !st.m || st.m.closed) return;
  // Only the list is drawn again, so the search field keeps what is being typed.
  const list = st.m.q('[data-tt-all-list]');
  if (!list) ttDraw(st);
  else {
    // A row or Load more may hold the focus while the list is drawn again: it stays on that row, else the search field.
    const act = document.activeElement;
    const key = act && list.contains(act) ? (act.dataset.k || '') : null;
    list.innerHTML = ttAllListHtml(st);
    if (key !== null) {
      const next = [...list.querySelectorAll('[data-k]')].find(n => n.dataset.k === key) || st.m.q('[data-tt-q]');
      if (next) { try { next.focus({ preventScroll: true }); } catch { /* gone */ } }
    }
  }
  ttDrawPicked(st);
}

/** The ticked tags above the list and the Merge button, after a tick changed. */
function ttDrawPicked(st) {
  if (!st.m || st.m.closed) return;
  const strip = st.m.q('[data-tt-picked]');
  if (strip) strip.innerHTML = ttPickedHtml(st);
  const btn = st.m.q('[data-tt="mergePick"]');
  if (btn) { btn.disabled = st.all.picked.size < 2; btn.textContent = ttPickBtnText(st.all.picked.size); }
}

/** After Load more: the focus lands on the first new row, not on the page behind. */
function ttFocusNew(st, sel, at) {
  if (!st.m || st.m.closed) return;
  const body = st.m.q('[data-tt-body]');
  const row = body.querySelectorAll(sel)[at];
  let el = row ? (row.matches('input, button') ? row : row.querySelector('button:not(:disabled), input:not(:disabled)')) : null;
  if (!el) el = body.querySelector('[data-tt="retry"]') || st.m.q(`[data-tt="tab"][data-t="${st.tab}"]`);
  if (el) { try { el.focus({ preventScroll: true }); } catch { /* gone */ } }
  if (row && typeof row.scrollIntoView === 'function') { try { row.scrollIntoView({ block: 'nearest' }); } catch { /* fine */ } }
}

function ttLoadTab(st) {
  if (st.tab === 'merged') return ttLoadMerges(st);
  if (st.tab === 'apart') return ttLoadApart(st);
  if (st.tab === 'all') return ttLoadAll(st);
  return null;
}

async function ttRefresh(st) {
  if (!st.m || st.m.closed) return;
  await ttLoad(st);
  await ttLoadTab(st);
}

/** Run something that changes tags: the list is held still, then read again. */
async function ttBusy(st, fn) {
  if (st.busy) return false;
  st.busy = true;
  ttDraw(st, 'status');
  let ok = true;
  try { await fn((job) => { st.job = job; ttDraw(st, 'status'); }); }
  catch (err) { ok = false; ttFail(err, st); }
  st.busy = false;
  st.job = null;
  st.batch = null;
  return ok;
}

/**
 * Merge one or more groups. jobs: [{ gid, keep, from: [names] }];
 * message(kept) gives the toast, kept being the names files really got.
 */
async function ttMerge(st, jobs, message) {
  const tokens = [];
  const kept = [];
  let made = 0;
  const ok = await ttBusy(st, async (tick) => {
    for (const [i, j] of jobs.entries()) {
      if (jobs.length > 1) { st.batch = { done: i, total: jobs.length }; ttDraw(st, 'status'); }
      let r;
      try { r = await ttApi('POST', '/api/tags/merge', { tags: [j.keep, ...j.from], keep: j.keep }); }
      catch (err) {
        // Groups can share tags: an earlier merge of this run may have done this one already.
        if (jobs.length < 2 || !made || err.code !== 'NOTHING_TO_MERGE') throw err;
        st.hidden[j.gid] = true;
        continue;
      }
      made++;
      if (r.undo) tokens.push(r.undo);
      kept.push(typeof r.keep === 'string' && r.keep ? r.keep : j.keep);
      if (String(j.gid).startsWith('mine-')) st.mine = st.mine.filter(g => g.id !== j.gid); else st.hidden[j.gid] = true;
      delete st.ui[j.gid];
      await ttFollowJob(r.job, tick);
    }
  });
  if (made) {
    ttAfterChange();
    const words = ok ? message(kept) : `${message(kept)}. The rest could not be merged.`;
    // Undo only when every merge that was made can be taken back exactly.
    if (tokens.length === made) ttUndoToast(words, () => ttUndo(tokens, made === 1 ? 'Merge undone' : 'Merges undone'));
    else ttToast(words);
  }
  await ttRefresh(st);
}

function ttGroupById(st, gid) {
  return ttAllGroups(st).find(g => g.id === gid) || null;
}

function ttJobOf(st, g) {
  const ui = st.ui[g.id];
  return { gid: g.id, keep: ttKeepOf(g, ui), from: ttGoing(g, ui).map(t => t.tag) };
}

/** An example file: its details open over the page; this window steps aside and comes back after. */
async function ttOpenFile(st, id) {
  let row = null;
  try {
    if (typeof Library !== 'undefined' && Library && typeof Library.fetchRows === 'function') {
      const rows = await Library.fetchRows([id]);
      row = (rows && rows[0]) || null;
    }
  } catch { /* told below */ }
  if (!row && typeof getMediaById === 'function') row = getMediaById(id);
  const ov = document.getElementById('modalOverlay');
  if (!row || !ov || typeof showDetails !== 'function' || !st.m || st.m.closed) { ttToast('That file could not be opened.', 'error'); return; }
  st.peek = true;
  st.m.ov.classList.add('tt-peek');
  showDetails(row);
  const back = () => {
    if (ov.classList.contains('active')) return;
    watch.disconnect();
    st.peek = false;
    if (!st.m || st.m.closed) return;
    st.m.ov.classList.remove('tt-peek');
    const btn = [...st.m.box.querySelectorAll('[data-tt="file"]')].find(n => Number(n.dataset.id) === Number(id));
    try { (btn || st.m.q('#ttTitle')).focus({ preventScroll: true }); } catch { /* gone */ }
  };
  const watch = new MutationObserver(back);
  watch.observe(ov, { attributes: true, attributeFilter: ['class'] });
  const x = ov.querySelector('.modal-close, [onclick*="closeModal"]');
  if (x && typeof x.focus === 'function') { try { x.focus({ preventScroll: true }); } catch { /* fine */ } }
}

function ttWire(st) {
  const m = st.m;
  const box = m.box;

  box.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-tt]');
    if (!b || !box.contains(b) || b.disabled) return;
    const a = b.dataset.tt;
    const g = b.dataset.g ? ttGroupById(st, b.dataset.g) : null;
    const ui = g ? (st.ui[g.id] = st.ui[g.id] || { keep: null, custom: null, out: [], naming: false }) : null;
    if (a === 'close') return ttClose(st);
    if (a === 'retry') { st.err = null; st.merges.err = st.apart.err = st.all.err = null; return ttRefresh(st); }
    if (a === 'tab') {
      st.tab = b.dataset.t;
      ttDraw(st);
      return ttLoadTab(st);
    }
    if (a === 'more' || a === 'moreApart' || a === 'moreMerged') {
      const had = m.q('[data-tt-body]').querySelectorAll('.tt-card.tt-g').length;
      if (a === 'more') { st.shown += TT_PAGE; ttDraw(st); }
      else if (a === 'moreApart') { st.apart.shown += TT_PAGE; ttDraw(st); }
      else await ttLoadMerges(st, true);
      return ttFocusNew(st, '.tt-card.tt-g', had);
    }
    if (a === 'moreAll') {
      const had = st.all.list.length;
      await ttLoadAll(st, true);
      return ttFocusNew(st, '[data-tt-pick]', had);
    }
    if (a === 'unpick') {
      const name = b.dataset.t;
      const chips = [...box.querySelectorAll('[data-tt="unpick"]')];
      const at = chips.indexOf(b);
      st.all.picked.delete(name);
      const tick = [...box.querySelectorAll('[data-tt-pick]')].find(n => n.dataset.k === `pick|${name}`);
      if (tick) tick.checked = false;
      ttDrawPicked(st);
      const left = box.querySelectorAll('[data-tt="unpick"]');
      const next = left[Math.min(at, left.length - 1)] || m.q('[data-tt-q]');
      if (next) { try { next.focus({ preventScroll: true }); } catch { /* gone */ } }
      return undefined;
    }
    if (a === 'file') return ttOpenFile(st, Number(b.dataset.id));
    if (a === 'keep' && g) {
      ui.keep = b.dataset.t; ui.custom = null; ui.out = ui.out.filter(t => t !== b.dataset.t);
      return ttDraw(st);
    }
    if (a === 'out' && g) {
      const t = b.dataset.t;
      ui.out = ui.out.includes(t) ? ui.out.filter(x => x !== t) : [...ui.out, t];
      return ttDraw(st);
    }
    if (a === 'naming' && g) {
      ui.naming = true;
      ttDraw(st);
      const input = [...box.querySelectorAll('.tt-name input')].find(n => n.dataset.k === `name|${g.id}`);
      if (input) { input.focus(); input.select(); }
      return undefined;
    }
    if (a === 'merge' && g) {
      const job = ttJobOf(st, g);
      if (!job.from.length) return undefined;
      return ttMerge(st, [job], (kept) => `Merged ${job.from.length === 1 ? '1 tag' : `${ttNum(job.from.length)} tags`} into ${kept[0] || job.keep}`);
    }
    if (a === 'mergeAll') {
      const kind = b.dataset.kind;
      const find = () => ttAllGroups(st).filter(x => x.kind === kind).map(x => ttJobOf(st, x)).filter(j => j.from.length);
      if (kind === 'together' && typeof vaultConfirm === 'function') {
        const n = find().length;
        if (!await vaultConfirm(
          `These tags may mean different things. Groups that share a tag end up as one tag.\n\nYou can undo this right after.`,
          { title: `Merge all ${ttNum(n)} groups?`, okLabel: 'Merge all' })) return undefined;
      }
      const jobs = find();
      if (!jobs.length || st.busy) return undefined;
      return ttMerge(st, jobs, (kept) => `Merged ${kept.length === 1 ? '1 group' : `${ttNum(kept.length)} groups`}`);
    }
    if (a === 'apart' && g) {
      let made = null;
      const ok = await ttBusy(st, async () => {
        made = await ttApi('POST', '/api/tags/apart', { tags: g.tags.map(t => t.tag) });
        if (g.kind === 'mine') st.mine = st.mine.filter(x => x.id !== g.id); else st.hidden[g.id] = true;
        delete st.ui[g.id];
      });
      if (ok && made) {
        if (made.undo) ttUndoToast('Kept apart', () => ttUndo([made.undo], 'Back on To review'));
        else ttToast('Kept apart');
      }
      return ttRefresh(st);
    }
    if (a === 'split') {
      const id = Number(b.dataset.id);
      const row = st.merges.list.find(x => Number(x.id) === id);
      let out = null;
      const ok = await ttBusy(st, async (tick) => {
        out = await ttApi('POST', `/api/tags/merges/${id}/split`);
        await ttFollowJob(out.job, tick);
      });
      if (ok) {
        ttAfterChange();
        const words = row && row.to ? `${row.to} split again` : 'Split again';
        // Undo puts the merge back as it was, and lifts the "kept apart" the split left.
        if (out && out.undo) ttUndoToast(words, () => ttUndo([out.undo], 'Merged again'));
        else ttToast(words);
      }
      return ttRefresh(st);
    }
    if (a === 'reopen') {
      const id = Number(b.dataset.id);
      let out = null;
      const ok = await ttBusy(st, async () => { out = await ttApi('POST', '/api/tags/apart/remove', { id }); });
      if (ok) {
        st.tab = 'review';
        if (out && out.undo) ttUndoToast('Back on To review', () => ttUndo([out.undo], 'Kept apart again'));
      }
      return ttRefresh(st);
    }
    if (a === 'mergePick') {
      const a2 = st.all;
      if (a2.picked.size < 2) return undefined;
      if (a2.picked.size > TT_PICK_MAX) { ttToast(`Pick ${TT_PICK_MAX} tags or fewer at a time.`, 'error'); return undefined; }
      st.mine.unshift(ttMineGroup(st, a2.picked));
      a2.picked = new Map();
      a2.q = '';
      a2.loaded = false;
      st.tab = 'review';
      st.shown = Math.max(st.shown, TT_PAGE);
      ttDraw(st);
      const first = box.querySelector('.tt-card [data-tt="merge"]');
      if (first) { try { first.focus(); } catch { /* gone */ } }
      return undefined;
    }
    return undefined;
  });

  // An example with no picture (not made yet, or a kind of file without one) shows an empty box.
  box.addEventListener('error', (e) => {
    const t = e.target;
    if (t && t.tagName === 'IMG' && t.closest('.tt-ex-pic')) t.style.display = 'none';
  }, true);

  box.addEventListener('submit', (e) => {
    const f = e.target.closest('[data-tt-form="name"]');
    if (!f) return;
    e.preventDefault();
    const g = ttGroupById(st, f.dataset.g);
    if (!g) return;
    const ui = st.ui[g.id] = st.ui[g.id] || { keep: null, custom: null, out: [], naming: false };
    const typed = ttTypedName(g, f.querySelector('input').value);
    if (typed) {
      ui.keep = typed.keep || ui.keep; ui.custom = typed.custom;
      const name = typed.keep || typed.custom;
      ui.out = ui.out.filter(t => t !== name);
    }
    ui.naming = false;
    if (!ui.custom || !ui.info || ui.info.name !== ui.custom) ui.info = null;
    ttDraw(st);
    const link = [...box.querySelectorAll('[data-tt="naming"]')].find(n => n.dataset.g === g.id);
    if (link) { try { link.focus({ preventScroll: true }); } catch { /* gone */ } }
    // Is the typed name a tag already, or one that was merged away? The chip says so once the server answered.
    if (ui.custom && !ui.info) {
      const name = ui.custom;
      ttLookupName(name).then((info) => {
        if (st.ui[g.id] !== ui || ui.custom !== name || !st.m || st.m.closed) return;
        ui.info = info;
        if (st.tab === 'review') ttDraw(st);
      });
    }
  });

  box.addEventListener('change', async (e) => {
    const t = e.target;
    if (t.matches('[data-tt-auto]')) {
      const on = !!t.checked;
      let out = null;
      const before = Number(st.data && st.data.counts && st.data.counts.merged) || 0;
      const ok = await ttBusy(st, async (tick) => {
        out = await ttApi('POST', '/api/tags/settings', { mergeTagSpellings: on });
        // Switched on: Vault merges the waiting spelling groups now. They stay listed until they are merged.
        if (out.autoSpelling) await ttFollowSpelling(st, tick);
      });
      if (!ok || !out) t.checked = !on;
      else if (out.autoSpelling) ttAfterChange();
      await ttRefresh(st);
      if (ok && out) {
        const n = (Number(st.data && st.data.counts && st.data.counts.merged) || 0) - before;
        ttToast(!out.autoSpelling ? 'Off. Earlier merges stay.'
          : n > 0 ? `On. Vault merged ${n === 1 ? '1 spelling difference' : `${ttNum(n)} spelling differences`}.`
            : 'On. Vault merges spelling differences from now on.');
      }
      return undefined;
    }
    if (t.matches('[data-tt-pick]')) {
      const row = st.all.list[Number(t.dataset.ttPick)];
      if (!row) return undefined;
      if (t.checked) st.all.picked.set(row.tag, row.files); else st.all.picked.delete(row.tag);
      ttDrawPicked(st);
    }
    return undefined;
  });

  box.addEventListener('input', (e) => {
    if (!e.target.matches('[data-tt-q]')) return;
    st.all.q = e.target.value;
    clearTimeout(st.qTimer);
    st.qTimer = setTimeout(() => ttLoadAll(st), 250);
  });
}

/** Open the window (or bring the open one forward). opts.tab: 'review' | 'merged' | 'apart' | 'all'. */
function openTagTidy(opts) {
  if (_ttOpen && _ttOpen.m && !_ttOpen.m.closed) {
    try { _ttOpen.m.q('#ttTitle').focus({ preventScroll: true }); } catch { /* gone */ }
    return _ttOpen;
  }
  if (typeof shareModal !== 'function') return null;
  const st = ttNewState();
  if (opts && TT_TABS.some(t => t[0] === opts.tab)) st.tab = opts.tab;
  if (opts && typeof opts.focusBack === 'function') st.focusBack = opts.focusBack;
  const onEsc = () => {
    // A file opened from here closes first; a name being typed is dropped next; then the window.
    if (st.peek) { if (typeof closeModal === 'function') closeModal(); return; }
    const act = document.activeElement;
    const form = act && act.closest ? act.closest('[data-tt-form="name"]') : null;
    if (form && st.ui[form.dataset.g]) {
      const gid = form.dataset.g;
      st.ui[gid].naming = false;
      ttDraw(st);
      const link = [...st.m.box.querySelectorAll('[data-tt="naming"]')].find(n => n.dataset.g === gid);
      if (link) { try { link.focus({ preventScroll: true }); } catch { /* gone */ } }
      return;
    }
    ttClose(st);
  };
  st.m = shareModal({ id: 'ttDlg', labelledBy: 'ttTitle', cls: 'tt-dlg', onEsc, html: ttShellHtml(st) });
  _ttOpen = st;
  document.body.classList.add('tt-open');
  ttWire(st);
  try { st.m.q('#ttTitle').focus({ preventScroll: true }); } catch { /* gone */ }
  (async () => { await ttLoad(st); await ttLoadTab(st); })();
  return st;
}

if (typeof window !== 'undefined') { window.openTagTidy = openTagTidy; window.closeTagTidy = closeTagTidy; }

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    TT_KINDS, TT_TABS, TT_PAGE, TT_PICK_MAX, TT_NAME_MAX,
    ttEsc, ttNum, ttFiles, ttNorm, ttSameSet, ttKeepOf, ttGoing, ttSaysHtml, ttChipsHtml, ttRenameHtml, ttExamplesHtml,
    ttGroupHtml, ttAllGroups, ttReviewHtml, ttMergedHtml, ttApartHtml, ttAllHtml, ttAllListHtml, ttErrorHtml,
    ttTabCounts, ttTabsHtml, ttStatusHtml, ttBodyHtml, ttShellHtml, ttNewState, ttMineGroup, ttTypedName,
    ttCustomInfo, ttFinalOf, ttMergeFinal, ttPickedHtml, ttLookupName, ttLoadFinals,
    ttApi, ttUndoTokens, ttUndo, ttMerge, ttFollowSpelling, openTagTidy, closeTagTidy,
  };
}
