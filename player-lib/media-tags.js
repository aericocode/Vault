/* =========================================================================
   MEDIA TAGS - a file's tags in two groups, "My tags" and "AI tags"
   (.notes/TAG_CLEANUP_SPEC.md, Screens 2; mockup tag-cleanup.html, layout B).

   Drawn wherever a file's tags can be changed: the Info panel's Details tab
   (detail-view.js renderDetailPanel, so the library's details window and
   the player's side panel) and the preview pane (dock-edit.js). Tiles, the
   table and the popover keep showing the row's own `tags`, the effective
   list, which the server keeps in step.

     MediaTags.html(media, { variant })   the widget, for a render function
     MediaTags.stale(id)                  the file's tags changed elsewhere
     MediaTags.refresh()                  every tag may have changed (a merge)
     MediaTags.clear()                    the vault locked: lists and widgets are emptied

   A click on a tag opens its small menu under the group:
     own tag  Remove from this file
     AI tag   Make it my tag / Remove, and don't add it again
   "Add a tag" opens a box with suggestions (GET /api/tags?q=). A name that
   was merged away offers the name it became. Removed AI tags are listed
   behind "Show", each with "allow again".

   One request per file at a time: a second click while one is on its way is
   dropped. Every reply is filed under the id it was asked for, never under
   whatever the panel shows by then. Only the widget's own markup is redrawn,
   so the panel keeps its scroll position and a half-typed note.

   Top level declares one object; the markup builders are pure and tested in
   test/media-tags-ui.test.js.
   ========================================================================= */

const MediaTags = (() => {
  const TAG_MAX = 100;          // lib/tag-tidy.js TAG_MAX
  const SUGGEST_MORE = 4;       // rows under the first one
  const SUGGEST_WAIT_MS = 150;

  const WORDS = {
    MINE: 'My tags',
    AI: 'AI tags',
    ADD: 'Add a tag',
    TYPE: 'Type a tag',
    NONE: 'None yet',
    REMOVE: 'Remove from this file',
    OWN: 'Make it my tag',
    BLOCK: 'Remove, and don\'t add it again',
    TIDY: 'Tidy up tags',
    SHOW: 'Show',
    HIDE: 'Hide',
    LOADING: 'Loading tags',
    LOAD_FAILED: 'This file\'s tags could not be loaded.',
    LOCKED: 'The library is locked. Unlock it to change tags.',
    GONE: 'This file is no longer in the library.',
    RETRY: 'Try again',
    HAVE: 'Already one of your tags',
    TOO_LONG: `That tag is too long. Use ${TAG_MAX} characters or fewer.`,
    BAD_TAG: 'That cannot be used as a tag.',
    NOT_AI: 'The AI no longer gives this file that tag.',
  };

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const low = (s) => String(s).toLowerCase();
  const files = (n) => `${(Number(n) || 0).toLocaleString('en-US')} ${Number(n) === 1 ? 'file' : 'files'}`;

  /** Typed text as a tag name: trimmed, single spaces, at most 100 characters. */
  function clean(text) {
    const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    return s.length > TAG_MAX ? [...s].slice(0, TAG_MAX).join('').trim() : s;
  }

  const list = (v) => (Array.isArray(v) ? v.filter((t) => typeof t === 'string' && t) : []);

  /** The server's { own, ai, removed } as three clean lists. */
  function shape(body) {
    const b = body && typeof body === 'object' ? body : {};
    return { own: list(b.own), ai: list(b.ai), removed: list(b.removed) };
  }

  /** The row's own list, for before the three lists arrive. */
  function rowTags(media) {
    let a = media && media.tags;
    if (typeof a === 'string') { try { a = JSON.parse(a); } catch { a = null; } }
    return list(a);
  }

  /* ── Suggestions (pure) ──────────────────────────────────────────────── */

  /**
   * The rows under the Add box for typed text `q`.
   *   reply: GET /api/tags?q= ({ tags: [{ tag, files }], mergedInto? }), or
   *          null before it arrives (then only the typed name is offered)
   *   own:   the file's own tags (never offered again)
   * Returns [{ tag, label, note }]; the first row is what Enter adds.
   */
  function suggestions(q, reply, own) {
    const typed = clean(q);
    if (!typed) return [];
    const mine = new Set(list(own).map(low));
    const tags = reply && Array.isArray(reply.tags) ? reply.tags.filter((t) => t && typeof t.tag === 'string') : [];
    const merged = reply && typeof reply.mergedInto === 'string' && reply.mergedInto ? reply.mergedInto : null;
    const out = [];
    const exact = tags.find((t) => low(t.tag) === low(merged || typed));
    const first = merged || (exact ? exact.tag : typed);
    if (!mine.has(low(first))) {
      if (merged) out.push({ tag: merged, label: merged, note: `${typed} was merged into this` });
      else if (exact) out.push({ tag: exact.tag, label: exact.tag, note: files(exact.files) });
      else out.push({ tag: typed, label: `Add "${typed}"`, note: reply ? 'new tag' : '' });
    }
    let more = 0;
    for (const t of tags) {
      if (more >= SUGGEST_MORE) break;
      if (low(t.tag) === low(first) || mine.has(low(t.tag))) continue;
      out.push({ tag: t.tag, label: t.tag, note: files(t.files) });
      more++;
    }
    return out;
  }

  function suggestHtml(items, active, typed, sid = 'mtSug') {
    if (!items.length) return typed ? `<div class="mt-sug-none">${WORDS.HAVE}</div>` : '';
    return items.map((it, i) => `<div class="mt-sug-item${i === active ? ' is-active' : ''}" role="option" id="${sid}-${i}" data-mt-act="pick" data-mt-i="${i}" aria-selected="${i === active}">`
      + `<span class="mt-sug-text">${esc(it.label)}</span><span class="mt-sug-note">${esc(it.note)}</span></div>`).join('');
  }

  /* ── Markup (pure) ───────────────────────────────────────────────────── */

  const icon = (name) => (typeof vaultIcon === 'function' ? vaultIcon(name) : '');

  function chip(tag, kind, ui) {
    const open = ui.sel === tag;
    return `<button type="button" class="mt-tag mt-tag-${kind}${open ? ' is-open' : ''}" data-mt-act="sel" data-mt-tag="${esc(tag)}"`
      + ` aria-expanded="${open}" title="${kind === 'own' ? 'Your tag' : 'Added by the AI'}">${esc(tag)}</button>`;
  }

  function menuHtml(tag, kind) {
    const t = esc(tag);
    const item = (act, words) => `<button type="button" class="mt-menu-item" data-mt-act="${act}" data-mt-tag="${t}">${words}</button>`;
    return kind === 'own'
      ? `<div class="mt-menu" role="group" aria-label="${t}"><p class="mt-note"><b>${t}</b>: your tag. Scans never change it.</p>${item('remove', WORDS.REMOVE)}</div>`
      : `<div class="mt-menu" role="group" aria-label="${t}"><p class="mt-note"><b>${t}</b>: added by the AI. A rescan can change it.</p>${item('own', WORDS.OWN)}${item('remove', WORDS.BLOCK)}</div>`;
  }

  /**
   * The widget's inside.
   *   st: { own, ai, removed } or null (not loaded), plus st.error / st.busy
   *   ui: { sel, adding, text, gone, items, active }
   *   o:  { variant: 'panel' | 'dock', tidy: show the Tidy up tags link, fallback: the row's own list }
   */
  function innerHtml(st, ui, o) {
    ui = ui || {};
    o = o || {};
    const lbl = o.variant === 'dock' ? 'dock-label mt-lbl' : 'mpp-lbl mt-lbl';
    const head = (words, extra) => (o.variant === 'dock'
      ? `<div class="${lbl}"><span>${words}</span>${extra}</div>`
      : `<h3 class="${lbl}"><span>${words}</span>${extra}</h3>`);
    const none = `<span class="field-empty mt-none">${WORDS.NONE}</span>`;
    const tidy = o.tidy ? `<button type="button" class="mt-link" data-mt-act="tidy">${WORDS.TIDY}</button>` : '';

    // Not loaded: the row's list, not clickable (it cannot be told whose each tag is yet).
    if (!st || !st.loaded) {
      const plain = list(o.fallback).map((t) => `<span class="mt-tag mt-tag-ai mt-tag-wait">${esc(t)}</span>`).join('');
      const why = st && st.error
        ? `<p class="mt-note mt-warn" role="alert">${esc(st.error)}${st.retry ? ` <button type="button" class="mt-link" data-mt-act="retry">${WORDS.RETRY}</button>` : ''}</p>`
        : `<p class="mt-note mt-wait" role="status">${WORDS.LOADING}</p>`;
      return `<div class="mt-group">${head(WORDS.MINE, '')}<div class="mt-tags">${none}</div></div>`
        + `<div class="mt-group">${head(WORDS.AI, tidy)}<div class="mt-tags">${plain || none}</div></div>${why}`;
    }

    const selOwn = st.own.includes(ui.sel);
    const selAi = !selOwn && st.ai.includes(ui.sel);
    const addBtn = `<button type="button" class="mt-link" data-mt-act="adding" aria-expanded="${!!ui.adding}">${WORDS.ADD}</button>`;
    const typed = clean(ui.text);
    const items = ui.items || [];
    const sid = `mtSug${o.uid || ''}`;       // one list per widget on the page
    const add = ui.adding ? `<div class="mt-add">
        <input type="text" class="mt-input m-field" maxlength="${TAG_MAX}" autocomplete="off" spellcheck="false" placeholder="${WORDS.TYPE}"
          aria-label="${WORDS.ADD}" role="combobox" aria-expanded="${!!typed}" aria-controls="${sid}" aria-autocomplete="list"
          value="${esc(ui.text || '')}">
        <div class="mt-sug" id="${sid}" role="listbox" aria-label="Tags"${typed ? '' : ' hidden'}>${suggestHtml(items, ui.active || 0, typed, sid)}</div>
      </div>` : '';
    const n = st.removed.length;
    const gone = n ? `<div class="mt-gone"><p class="mt-note">${n} AI ${n === 1 ? 'tag' : 'tags'} you removed won't come back.
        <button type="button" class="mt-link" data-mt-act="gone" aria-expanded="${!!ui.gone}">${ui.gone ? WORDS.HIDE : WORDS.SHOW}</button></p>
      ${ui.gone ? `<div class="mt-tags">${st.removed.map((t) => `<button type="button" class="mt-tag mt-tag-gone" data-mt-act="restore" data-mt-tag="${esc(t)}">${esc(t)}: allow again</button>`).join('')}</div>` : ''}</div>` : '';

    return `<div class="mt-group">${head(WORDS.MINE, addBtn)}
        <div class="mt-tags">${st.own.map((t) => chip(t, 'own', ui)).join('') || none}</div>
        ${selOwn ? menuHtml(ui.sel, 'own') : ''}${add}</div>
      <div class="mt-group">${head(WORDS.AI, tidy)}
        <div class="mt-tags">${st.ai.map((t) => chip(t, 'ai', ui)).join('') || none}</div>
        ${selAi ? menuHtml(ui.sel, 'ai') : ''}</div>${gone}`;
  }

  /* ── What undoes a change (pure) ─────────────────────────────────────── */

  /** The ops that put `tag` back where it was in `before`, given `after`. */
  function undoOps(before, after, tag) {
    const has = (l) => list(l).some((t) => low(t) === low(tag));
    if (has(before.own)) return has(after.own) ? [] : ['add'];
    if (has(before.ai)) return has(after.own) ? ['remove', 'restore'] : has(after.removed) ? ['restore'] : [];
    if (has(before.removed)) return has(after.removed) ? [] : ['remove'];
    return has(after.own) ? ['remove'] : [];
  }

  /** The words for a change that worked. */
  function doneWords(op, tag) {
    if (op === 'add') return `Added ${tag} as your tag`;
    if (op === 'own') return `${tag} is your tag now`;
    if (op === 'restore') return `Scans can add ${tag} again`;
    return null;      // remove: depends on whose tag it was (removeWords)
  }
  const removeWords = (tag, wasAi) => (wasAi ? `Removed ${tag}. Scans won't add it again.` : `Removed ${tag}`);

  /** The words for a change the server turned down. */
  function failWords(status, code) {
    if (status === 423 || code === 'VAULT_LOCKED') return WORDS.LOCKED;
    if (status === 404) return WORDS.GONE;
    if (code === 'TAG_TOO_LONG') return WORDS.TOO_LONG;
    if (code === 'BAD_TAG') return WORDS.BAD_TAG;
    if (code === 'NOT_AN_AI_TAG') return WORDS.NOT_AI;
    return null;
  }

  /* ── State ───────────────────────────────────────────────────────────── */

  // id -> { loaded, own, ai, removed, sig, error, retry, busy, loading, ver }
  const cache = new Map();
  const entry = (id) => {
    let st = cache.get(id);
    if (!st) { st = { loaded: false, own: [], ai: [], removed: [], sig: null, ver: 0 }; cache.set(id, st); }
    return st;
  };
  const rowOf = (id) => (typeof getMediaById === 'function' ? getMediaById(id) : null);
  const sigOf = (media) => (media && media.tags != null ? String(media.tags) : '');
  const canTidy = () => typeof window !== 'undefined' && typeof window.openTagTidy === 'function';

  function hostHtml(media, o = {}) {
    const id = Number(media.id);
    const st = cache.get(id);
    const variant = o.variant === 'dock' ? 'dock' : 'panel';
    schedule();
    return `<div class="mt mt-${variant}" data-mt-id="${id}" data-mt-variant="${variant}"${st && st.busy ? ' aria-busy="true"' : ''}>`
      + innerHtml(st, null, { variant, tidy: canTidy(), fallback: rowTags(media) }) + '</div>';
  }

  /** An empty widget for a file: filled once it is on the page. Its markup never
   *  changes, so a surface that compares markup (the preview pane) leaves it alone. */
  function shellHtml(id, o = {}) {
    const variant = o.variant === 'dock' ? 'dock' : 'panel';
    schedule();
    return `<div class="mt mt-${variant}" data-mt-id="${Number(id)}" data-mt-variant="${variant}"></div>`;
  }

  /* ── Painting ────────────────────────────────────────────────────────── */

  const hostsOf = (id) => (typeof document === 'undefined' ? []
    : [...document.querySelectorAll(`.mt[data-mt-id="${Number(id)}"]`)]);
  let _uid = 0;
  const uiOf = (host) => (host._mt || (host._mt = { sel: null, adding: false, text: '', gone: false, items: [], active: 0, seq: 0, uid: ++_uid }));

  /** Redraw one widget, keeping the focus and the caret where they were. */
  function paint(host) {
    const id = Number(host.dataset.mtId);
    const st = cache.get(id);
    const ui = uiOf(host);
    if (st && st.loaded && ui.sel && !st.own.includes(ui.sel) && !st.ai.includes(ui.sel)) ui.sel = null;
    const a = document.activeElement;
    const had = a && host.contains(a) ? {
      input: a.matches('.mt-input'), start: a.selectionStart, end: a.selectionEnd,
      act: a.dataset.mtAct, tag: a.dataset.mtTag,
    } : null;
    host.innerHTML = innerHtml(st, ui, { variant: host.dataset.mtVariant, tidy: canTidy(), fallback: rowTags(rowOf(id)), uid: ui.uid });
    if (st && st.busy) host.setAttribute('aria-busy', 'true'); else host.removeAttribute('aria-busy');
    if (!had) return;
    let next = null;
    if (had.input) next = host.querySelector('.mt-input');
    else if (had.act) {
      next = [...host.querySelectorAll(`[data-mt-act="${had.act}"]`)].find((el) => (el.dataset.mtTag || '') === (had.tag || ''));
    }
    // What had the focus is gone (its tag moved or left): stay in the widget.
    if (!next) next = host.querySelector('.mt-input, [data-mt-act="adding"], .mt-tag[data-mt-act]');
    if (!next) return;
    next.focus({ preventScroll: true });
    if (had.input && next.matches('.mt-input') && had.start != null) {
      try { next.setSelectionRange(had.start, had.end); } catch { /* not a text box */ }
    }
  }

  const paintAll = (id) => hostsOf(id).forEach(paint);

  /* ── Loading ─────────────────────────────────────────────────────────── */

  async function load(id) {
    const st = entry(id);
    if (st.loading) return;
    st.loading = true;
    const ver = st.ver;
    const sig = sigOf(rowOf(id));
    let fail = null;
    try {
      const resp = await fetch(`/api/media/${id}/tags`, { headers: { 'X-Vault-Background': '1' }, cache: 'no-store' });
      const body = await resp.json().catch(() => null);
      if (!resp.ok || !body) {
        fail = { error: failWords(resp.status, body && body.code) || WORDS.LOAD_FAILED, retry: resp.status !== 404 && resp.status !== 423 };
      } else if (st.ver === ver) {
        // (A change of ours that landed meanwhile is newer than this answer.)
        Object.assign(st, shape(body), { loaded: true, sig, error: null, retry: false });
      }
    } catch {
      fail = { error: WORDS.LOAD_FAILED, retry: true };
    }
    st.loading = false;
    if (st.dropped) return;       // the vault locked meanwhile: nothing is drawn
    if (fail && st.ver === ver) {
      // A list already shown stays (it may be a little old); the next change or look loads again.
      if (!st.loaded) Object.assign(st, fail);
      else st.sig = sig;
    }
    paintAll(id);
    // The row moved on while this was on its way: once more.
    if (!fail && st.ver === ver && sigOf(rowOf(id)) !== sig) load(id);
  }

  /** Load a file's lists when they are not here, or the row's tags moved on since. */
  function ensure(id) {
    const st = entry(id);
    if (st.busy || st.loading) return;
    if (st.error && !st.loaded) return;                 // waits for Try again (or the next open)
    if (!st.loaded || st.sig !== sigOf(rowOf(id))) load(id);
  }

  let _scheduled = false;
  /** After a render function put widgets on the page: fill and load them. */
  function schedule() {
    if (_scheduled || typeof document === 'undefined') return;
    _scheduled = true;
    Promise.resolve().then(() => { _scheduled = false; mount(); });
  }

  function mount() {
    const seen = new Set();
    document.querySelectorAll('.mt[data-mt-id]').forEach((host) => {
      const id = Number(host.dataset.mtId);
      if (!host.firstElementChild) paint(host);
      if (seen.has(id)) return;
      seen.add(id);
      const st = cache.get(id);
      // A failed load is tried again each time the file is opened afresh.
      if (st && st.error && !st.loaded && !st.loading) { st.error = null; st.retry = false; paintAll(id); }
      ensure(id);
    });
    // Lists of files nobody is looking at any more are let go.
    if (cache.size > 200) for (const id of [...cache.keys()]) if (!seen.has(id) && !cache.get(id).busy) cache.delete(id);
  }

  /** The file's tags changed somewhere else (a rescan): load them again. */
  function stale(id) {
    const st = cache.get(Number(id));
    if (!st) return;
    st.sig = null;
    if (hostsOf(id).length) ensure(Number(id));
  }

  /** Any tag may have changed (a merge, a split): every list is loaded again. */
  function refresh() {
    for (const st of cache.values()) st.sig = null;
    if (typeof document !== 'undefined') mount();
  }

  /**
   * The vault locks: every list held here is dropped and every widget on the
   * page is emptied, so no tag name stays behind the lock screen. An answer
   * still on its way is not filed (its entry is no longer the one in use).
   */
  function clear() {
    for (const st of cache.values()) { st.ver++; st.dropped = true; }
    cache.clear();
    if (typeof document === 'undefined') return;
    document.querySelectorAll('.mt[data-mt-id]').forEach((host) => {
      if (host._mt) clearTimeout(host._mt.timer);
      host._mt = null;
      host.innerHTML = '';
      host.removeAttribute('aria-busy');
    });
  }

  /* ── Changing ────────────────────────────────────────────────────────── */

  async function send(id, op, tag) {
    const resp = await Library.ownWrite(fetch(`/api/media/${id}/tags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op, tag }),
    }));
    const body = await resp.json().catch(() => null);
    if (!resp.ok || !body) {
      const err = new Error((body && body.error) || `Server returned ${resp.status}`);
      err.status = resp.status;
      err.code = body && body.code;
      if (!body || !body.error) err.name = 'HttpError';
      throw err;
    }
    return body;
  }

  /** File a reply under its id: the lists, the row, the grid. */
  function land(id, body) {
    const st = entry(id);
    st.ver++;
    Object.assign(st, shape(body), { loaded: true, error: null, retry: false });
    const item = rowOf(id);
    if (body.row && item) {
      for (const k of ['embedding', 'audio_transcription']) delete body.row[k];
      Object.assign(item, body.row);
      st.sig = sigOf(item);
      Library.patchRow(item);
    } else {
      st.sig = null;
    }
  }

  /**
   * One change (or a few in a row, for Undo) to one file's tags. Resolves to
   * whether it was made. Dropped while another change to the same file is on
   * its way, so a double click cannot do a thing twice.
   */
  async function change(id, ops, tag, words) {
    const st = entry(id);
    if (st.busy) return false;
    const before = { own: st.own.slice(), ai: st.ai.slice(), removed: st.removed.slice() };
    st.busy = true;
    hostsOf(id).forEach((h) => h.setAttribute('aria-busy', 'true'));
    let ok = true;
    let made = 0;
    try {
      for (const op of ops) { land(id, await send(id, op, tag)); made++; }
    } catch (err) {
      ok = false;
      const say = failWords(err.status, err.code);
      if (say) showToast(say, { type: 'error' });
      else showErrorToast(err, 'changing the tag');
      // Whatever the server holds now is what shows.
      if (err.status) st.sig = null;
    }
    st.busy = false;
    if (st.dropped) return false;  // the vault locked meanwhile
    if (made && typeof renderResults === 'function') renderResults();
    paintAll(id);
    if (!ok) { if (st.sig === null && hostsOf(id).length) load(id); return false; }
    if (words) {
      const undo = undoOps(before, st, tag);
      if (undo.length && typeof showUndoToast === 'function') {
        showUndoToast(esc(words), () => { change(id, undo, tag, null).then((did) => { if (did) showToast('Undone'); }); });
      } else {
        showToast(words);
      }
    }
    return true;
  }

  function act(host, op, tag) {
    const id = Number(host.dataset.mtId);
    const st = entry(id);
    if (!st.loaded || st.busy) return Promise.resolve(false);
    const wasAi = st.ai.some((t) => low(t) === low(tag));
    const words = op === 'remove' ? removeWords(tag, wasAi) : doneWords(op, tag);
    const ui = uiOf(host);
    if (ui.sel === tag) ui.sel = null;
    return change(id, [op], tag, words);
  }

  /* ── The Add box ─────────────────────────────────────────────────────── */

  function paintSuggest(host) {
    const ui = uiOf(host);
    const box = host.querySelector('.mt-sug');
    const input = host.querySelector('.mt-input');
    if (!box || !input) return;
    const typed = clean(ui.text);
    if (ui.active >= ui.items.length) ui.active = 0;
    box.innerHTML = suggestHtml(ui.items, ui.active, typed, box.id);
    box.hidden = !typed;
    input.setAttribute('aria-expanded', String(!!typed));
    if (ui.items.length) input.setAttribute('aria-activedescendant', `${box.id}-${ui.active}`);
    else input.removeAttribute('aria-activedescendant');
  }

  function typedChanged(host, input) {
    const ui = uiOf(host);
    const id = Number(host.dataset.mtId);
    ui.text = input.value;
    ui.active = 0;
    const typed = clean(ui.text);
    const seq = ++ui.seq;
    clearTimeout(ui.timer);
    ui.reply = null;
    ui.items = suggestions(typed, null, entry(id).own);
    paintSuggest(host);
    if (!typed) return;
    ui.timer = setTimeout(async () => {
      let reply = null;
      try {
        const resp = await fetch(`/api/tags?q=${encodeURIComponent(typed)}&limit=${SUGGEST_MORE + 4}`,
          { headers: { 'X-Vault-Background': '1' }, cache: 'no-store' });
        if (resp.ok) reply = await resp.json();
      } catch { /* the typed name can still be added */ }
      if (seq !== ui.seq || !host.isConnected) return;
      // Asked and no answer: the typed name stays the only row.
      ui.reply = reply || { tags: [] };
      const picked = ui.items[ui.active] && ui.active > 0 ? ui.items[ui.active].tag : null;
      ui.items = suggestions(typed, reply, entry(id).own);
      const keep = picked ? ui.items.findIndex((it) => it.tag === picked) : 0;
      ui.active = keep > 0 ? keep : 0;
      paintSuggest(host);
    }, SUGGEST_WAIT_MS);
  }

  function addPicked(host, i) {
    const ui = uiOf(host);
    const it = ui.items[i == null ? ui.active : i];
    const id = Number(host.dataset.mtId);
    if (!it || entry(id).busy) return;
    const typed = ui.text;
    ui.seq++;
    clearTimeout(ui.timer);
    ui.text = '';
    ui.items = [];
    ui.active = 0;
    const input = host.querySelector('.mt-input');
    if (input) input.value = '';
    paintSuggest(host);
    act(host, 'add', it.tag).then((ok) => {
      // Not added: the typed text comes back, if the box is still there and empty.
      if (ok || !host.isConnected) return;
      const box = host.querySelector('.mt-input');
      if (box && !box.value) { box.value = typed; typedChanged(host, box); }
    });
  }

  function closeAdd(host) {
    const ui = uiOf(host);
    ui.seq++;
    clearTimeout(ui.timer);
    Object.assign(ui, { adding: false, text: '', items: [], active: 0 });
  }

  /* ── Wiring ──────────────────────────────────────────────────────────── */

  function onClick(e) {
    const el = e.target.closest && e.target.closest('[data-mt-act]');
    const host = el && el.closest('.mt');
    if (!host) return;
    const ui = uiOf(host);
    const a = el.dataset.mtAct;
    const tag = el.dataset.mtTag;
    const id = Number(host.dataset.mtId);
    if (a === 'sel') {
      ui.sel = ui.sel === tag ? null : tag;
      paint(host);
      // Straight to the menu, so Enter and the arrow keys work on it.
      if (ui.sel) host.querySelector('.mt-menu-item')?.focus({ preventScroll: true });
    } else if (a === 'adding') {
      if (ui.adding) closeAdd(host); else ui.adding = true;
      ui.sel = null;
      paint(host);
      if (ui.adding) host.querySelector('.mt-input')?.focus({ preventScroll: true });
    } else if (a === 'pick') {
      addPicked(host, Number(el.dataset.mtI));
      host.querySelector('.mt-input')?.focus({ preventScroll: true });
    } else if (a === 'gone') {
      ui.gone = !ui.gone;
      paint(host);
    } else if (a === 'retry') {
      const st = entry(id);
      st.error = null;
      st.retry = false;
      paintAll(id);
      load(id);
    } else if (a === 'tidy') {
      // The link is drawn again when tags change, so the window is told how to find it when it closes.
      if (canTidy()) {
        const variant = host.dataset.mtVariant;
        window.openTagTidy({
          focusBack: () => [...document.querySelectorAll(`.mt[data-mt-id="${id}"] [data-mt-act="tidy"]`)]
            .sort((x, y) => (y.closest('.mt').dataset.mtVariant === variant) - (x.closest('.mt').dataset.mtVariant === variant))[0] || null,
        });
      }
    } else if (a === 'remove' || a === 'own' || a === 'restore') {
      act(host, a, tag);
    }
  }

  function onKeydown(e) {
    const t = e.target;
    const host = t && t.closest && t.closest('.mt');
    if (!host) return;
    const ui = uiOf(host);
    if (t.matches('.mt-input')) {
      // Typing here is typing: no shortcut of the library, the player or the pane hears it.
      e.stopPropagation();
      if (e.isComposing) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        addPicked(host);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const n = ui.items.length;
        if (!n) return;
        e.preventDefault();
        ui.active = (ui.active + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
        paintSuggest(host);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeAdd(host);
        paint(host);
        host.querySelector('[data-mt-act="adding"]')?.focus({ preventScroll: true });
      }
      return;
    }
    if (e.key === 'Escape' && (ui.sel || ui.adding)) {
      // Closes the tag's menu (or the Add box) only: the window behind stays open.
      e.preventDefault();
      e.stopPropagation();
      const was = ui.sel;
      ui.sel = null;
      if (!was) closeAdd(host);
      paint(host);
      const back = was
        ? [...host.querySelectorAll('[data-mt-act="sel"]')].find((el) => el.dataset.mtTag === was)
        : host.querySelector('[data-mt-act="adding"]');
      back?.focus({ preventScroll: true });
      return;
    }
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && t.matches('.mt-menu-item')) {
      const items = [...host.querySelectorAll('.mt-menu-item')];
      e.preventDefault();
      e.stopPropagation();
      items[(items.indexOf(t) + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus({ preventScroll: true });
    }
  }

  function init() {
    if (typeof document === 'undefined' || typeof window === 'undefined' || init.done) return;
    init.done = true;
    // Capture, all of them: the details window keeps clicks inside it to itself
    // (they never bubble to the document), and Escape must be heard here before
    // the details window, the player and the pane hear it.
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKeydown, true);
    document.addEventListener('input', (e) => {
      const host = e.target.matches && e.target.matches('.mt-input') && e.target.closest('.mt');
      if (host) typedChanged(host, e.target);
    }, true);
    // A click on a suggestion must not take the caret out of the box.
    document.addEventListener('mousedown', (e) => {
      if (e.target.closest && e.target.closest('.mt-sug')) e.preventDefault();
    }, true);
    // The row changed (a scan landed, a merge, an edit in another window).
    window.addEventListener('vault:row-updated', (e) => {
      const id = e.detail && e.detail.id;
      if (id != null && cache.has(id) && hostsOf(id).length) ensure(id);
    });
    // Tags were merged or split again (Tidy up tags, player-lib/tag-tidy.js).
    window.addEventListener('vault:tags-changed', refresh);
  }
  init();

  return {
    WORDS, TAG_MAX,
    html: hostHtml, shell: shellHtml, stale, refresh, mount, clear,
    _pure: { esc, clean, shape, rowTags, suggestions, suggestHtml, innerHtml, menuHtml, undoOps, doneWords, removeWords, failWords },
    _cache: cache,
    _test: { entry, load, ensure, change, act, uiOf },
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = MediaTags;
if (typeof window !== 'undefined') window.MediaTags = MediaTags;
