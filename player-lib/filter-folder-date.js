/* =========================================================================
   FOLDER AND DATE ADDED - two filters with pickers of their own.

   Both are plain values in #filterState, like every other filter:
     filterFolder  a folder's full path ('' for any); its subfolders count too
     filterAdded   '' for any time, a preset ('today', '7d', '30d', '365d'), or
                   'YYYY-MM-DD..YYYY-MM-DD' with either side left out
   A preset is kept as the preset, so a saved search for the last 7 days
   means the 7 days before the day it is opened.

   filter-chips.js opens the two pickers, filters.js turns the values into the
   query (addedFilterSpec), saved-searches.js stores them.
   ========================================================================= */

const ADDED_PRESETS = [
  { value: '',      label: 'Any time' },
  { value: 'today', label: 'Today',          days: 1 },
  { value: '7d',    label: 'Last 7 days',    days: 7 },
  { value: '30d',   label: 'Last 30 days',   days: 30 },
  { value: '365d',  label: 'Last 12 months', days: 365 },
];

/** 'YYYY-MM-DD..YYYY-MM-DD' → { from, to } ('' where open), or null. */
function addedDates(value) {
  const m = /^(\d{4}-\d{2}-\d{2})?\.\.(\d{4}-\d{2}-\d{2})?$/.exec(String(value || ''));
  return m && (m[1] || m[2]) ? { from: m[1] || '', to: m[2] || '' } : null;
}

/**
 * A Date added value as query fields: whole days on this computer's clock, as
 * the UTC moments the library stores. {} when nothing is set.
 */
function addedFilterSpec(value, now) {
  const utc = (d) => {
    const s = Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 19).replace('T', ' ');
    return /^\d{4}-\d{2}-\d{2} /.test(s) ? s : '';
  };
  const midnight = (text, plus) => {
    const [y, m, d] = text.split('-').map(Number);
    return utc(new Date(y, m - 1, d + plus));
  };
  const out = {};
  const preset = ADDED_PRESETS.find(p => p.days && p.value === value);
  if (preset) {
    const t = now || new Date();
    out.addedFrom = utc(new Date(t.getFullYear(), t.getMonth(), t.getDate() - (preset.days - 1)));
    return out;
  }
  const dates = addedDates(value);
  if (!dates) return out;
  const from = dates.from && midnight(dates.from, 0);
  const before = dates.to && midnight(dates.to, 1);   // the last day counts whole
  if (from) out.addedFrom = from;
  if (before) out.addedBefore = before;
  return out;
}

/** The words on a set Date added chip. */
function addedLabel(value) {
  const preset = ADDED_PRESETS.find(p => p.value === value);
  if (preset) return preset.label;
  const dates = addedDates(value);
  if (!dates) return String(value);
  const day = (text) => {
    const [y, m, d] = text.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  };
  if (dates.from && dates.from === dates.to) return day(dates.from);
  if (dates.from && dates.to) return `${day(dates.from)} to ${day(dates.to)}`;
  return dates.from ? `since ${day(dates.from)}` : `up to ${day(dates.to)}`;
}

/** The words on a set Folder chip: the folder's own name (the title has the path). */
function folderLabel(folder) {
  const parts = String(folder).split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || String(folder);
}

function openAddedPopover(anchor) {
  const cur = fchipValue('added');
  const dates = addedDates(cur) || { from: '', to: '' };
  openFilterPopover(anchor, {
    title: 'Date added',
    items: [],
    body: `
      <div class="fpop-pills" role="group" aria-label="Date added presets">
        ${ADDED_PRESETS.map(p => `
          <button type="button" class="fpop-pill${p.value === cur ? ' is-on' : ''}"
                  data-added-preset="${p.value}">${p.label}</button>`).join('')}
      </div>
      <div class="fpop-dates">
        <label>From <input type="date" id="fpopAddedFrom" max="9999-12-31" value="${dates.from}"></label>
        <label>To <input type="date" id="fpopAddedTo" max="9999-12-31" value="${dates.to}"></label>
      </div>
      <button type="button" class="fpop-use" id="fpopAddedUse">Use these dates</button>`,
    wireBody: (el, api) => {
      const from = el.querySelector('#fpopAddedFrom');
      const to = el.querySelector('#fpopAddedTo');
      const use = el.querySelector('#fpopAddedUse');
      const read = () => {
        let [a, b] = [from.value, to.value];
        if (a && b && a > b) [a, b] = [b, a];
        return addedDates(`${a}..${b}`) ? `${a}..${b}` : '';
      };
      const paint = () => { use.disabled = !read(); };
      const apply = (value) => { api.close(); fchipSet('added', value); };
      paint();
      [from, to].forEach(i => {
        i.addEventListener('input', paint);
        i.addEventListener('keydown', (e) => { if (e.key === 'Enter' && read()) { e.preventDefault(); apply(read()); } });
      });
      use.addEventListener('click', () => apply(read()));
      el.querySelectorAll('[data-added-preset]').forEach(btn =>
        btn.addEventListener('click', () => apply(btn.dataset.addedPreset)));
      el.querySelector('.fpop-pill')?.classList.add('fpop-focusable');
    },
  });
}

/* ── The folder picker ──────────────────────────────────────────────────
   Opens on the tops of the library, or beside the folder that is set. A
   row's name picks that folder; its arrow looks inside. Typing (or pasting a
   path, quotes and all) searches every folder. */

async function fetchFolders(params) {
  const resp = await fetch(`/api/library/folders?${new URLSearchParams(params)}`);
  if (!resp.ok) throw new Error(`Server returned ${resp.status}`);
  return resp.json();
}

/** The folder a path sits in ('' at the top). */
function folderParent(folder) {
  const m = /^(.*)[\\/][^\\/]+$/.exec(folder);
  if (!m) return '';
  return /^[a-z]:$/i.test(m[1]) ? `${m[1]}\\` : m[1];
}

function openFolderPopover(anchor) {
  const cur = fchipValue('folder');
  openFilterPopover(anchor, {
    title: 'Folder',
    items: [],
    body: `
      <input type="text" class="fpop-search" id="fpopFolderSearch" placeholder="Type or paste a folder"
             autocomplete="off" spellcheck="false" aria-label="Type or paste a folder">
      <div class="fpop-folder-at" id="fpopFolderAt" hidden></div>
      <div class="fpop-folders" id="fpopFolders" aria-live="polite"></div>
      <div class="fpop-note">Files in subfolders are included.</div>`,
    wireBody: (el, api) => {
      const input = el.querySelector('#fpopFolderSearch');
      const at = el.querySelector('#fpopFolderAt');
      const list = el.querySelector('#fpopFolders');
      let rows = [];
      let where = '';      // the folder looked into
      let up = '';         // where Back goes from there
      let seq = 0;
      let timer = null;

      const paint = (data, searching) => {
        rows = data.folders;
        if (!searching) up = data.up || '';
        at.hidden = searching || !where;
        if (!at.hidden) {
          at.innerHTML = `<button type="button" class="fpop-folder-up" data-folder-up title="Back" aria-label="Back">‹</button>
            <span class="fpop-folder-path" title="${escapeHtml(where)}"><bdi>${escapeHtml(where)}</bdi></span>`;
        }
        const any = cur && !searching && !where
          ? '<div class="fpop-folder"><button type="button" class="fpop-folder-main" data-folder-any><span class="fpop-opt-label">Any folder</span></button></div>' : '';
        list.innerHTML = any + rows.map((f, i) => `
          <div class="fpop-folder${f.path === cur ? ' is-on' : ''}">
            <button type="button" class="fpop-folder-main" data-folder-pick="${i}" title="${escapeHtml(f.path)}"
                    aria-pressed="${f.path === cur ? 'true' : 'false'}">
              <span class="fpop-folder-text"><span class="fpop-opt-label">${escapeHtml(f.name)}</span>
                ${searching || !where ? `<span class="fpop-folder-path"><bdi>${escapeHtml(f.path)}</bdi></span>` : ''}</span>
              <span class="fpop-opt-count">${Number(f.count).toLocaleString()}</span>
            </button>
            ${f.subfolders ? `<button type="button" class="fpop-folder-in" data-folder-in="${i}"
              title="Look inside" aria-label="Look inside ${escapeHtml(f.name)}">›</button>` : ''}
          </div>`).join('')
          + (rows.length ? '' : `<div class="fpop-empty">${searching ? 'No folder matches that.' : 'No folders here.'}</div>`)
          + (data.total > rows.length ? `<div class="fpop-empty">${(data.total - rows.length).toLocaleString()} more. Type to find them.</div>` : '');
        list.scrollTop = 0;
        list.querySelector('.is-on')?.scrollIntoView({ block: 'nearest' });
        _fpopReposition();
      };

      const load = async (params, searching) => {
        const mine = ++seq;
        try {
          const data = await fetchFolders(params);
          if (mine !== seq || !el.isConnected) return null;
          paint(data, searching);
          return data;
        } catch {
          if (mine === seq && el.isConnected) {
            rows = [];
            list.innerHTML = '<div class="fpop-empty">The folders could not be read. Try again in a moment.</div>';
          }
          return null;
        }
      };
      const look = (folder) => { where = folder; return load(folder ? { under: folder } : {}, false); };
      const pick = (value) => { api.close(); fchipSet('folder', value); };

      list.innerHTML = '<div class="fpop-empty">Reading the folders…</div>';
      const beside = cur ? folderParent(cur) : '';
      look(beside).then((data) => {
        // Set to a folder the library no longer has: start at the top.
        if (data && beside && where === beside && !data.folders.length) look('');
      });

      input.addEventListener('input', () => {
        clearTimeout(timer);
        const q = input.value.trim();
        timer = setTimeout(() => (q ? load({ q }, true) : look(where)), 150);
      });
      el.addEventListener('click', (e) => {
        const t = (sel) => e.target.closest(sel);
        let b;
        if ((b = t('[data-folder-in]'))) {
          const f = rows[Number(b.dataset.folderIn)];
          clearTimeout(timer);
          input.value = '';
          look(f.path).then(() => list.querySelector('.fpop-folder-main')?.focus());
        } else if (t('[data-folder-up]')) {
          look(up).then(() => input.focus());
        } else if (t('[data-folder-any]')) pick('');
        else if ((b = t('[data-folder-pick]'))) pick(rows[Number(b.dataset.folderPick)].path);
      });
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.target === input) {
          e.preventDefault();
          const q = input.value.trim();
          if (!q) return;
          clearTimeout(timer);
          // What is on screen may be for an earlier letter: ask, then take the first.
          load({ q }, true).then(data => { if (data && data.folders.length) pick(data.folders[0].path); });
          return;
        }
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        e.preventDefault();
        const all = [...list.querySelectorAll('.fpop-folder-main')];
        const i = all.indexOf(e.target.closest('.fpop-folder')?.querySelector('.fpop-folder-main'));
        const next = i + (e.key === 'ArrowDown' ? 1 : -1);
        if (next < 0) input.focus();
        else all[Math.min(next, all.length - 1)]?.focus();
      });
    },
  });
}
