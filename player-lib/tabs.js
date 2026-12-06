/* =========================================================================
   TABS - Library | Collections | Faces | Editor | Games top-level views.

   Library, Collections and Faces share the existing search/grid machinery
   (#mainContainer); the tab only changes what the grid shows:
     - library:     media tiles, no collection cards
     - collections: collection cards (or an open collection's members)
     - faces:       people (#facesView), or an open person's files (faces-tab.js)
   Editor is its own container (#editorContainer) rendered by editor.js.
   Games is its own container (#gamesContainer) rendered by games.js.
   ========================================================================= */

let currentTab = 'library';

/**
 * Show a tab. A tab the user hid (player-lib/tab-visibility.js) is not
 * opened: Vault stays where it is and says how to show it. Returns false
 * then, so a caller with more to do there can stop.
 */
function switchTab(tab) {
  if (typeof vaultTabBlocked === 'function' && vaultTabBlocked(tab)) return false;
  if (tab === currentTab) {
    if (tab === 'editor' && typeof renderEditor === 'function') renderEditor();
    if (tab === 'games' && typeof renderGames === 'function') renderGames();
    return;
  }
  const prev = currentTab;
  currentTab = tab;
  // Away from the Library's first screen: what waited for its pictures goes now.
  if (tab !== 'library' && typeof Library !== 'undefined' && Library.firstPicturesShown) Library.firstPicturesShown();

  document.querySelectorAll('.app-tab').forEach(b =>
    b.classList.toggle('active', b.dataset.tab === tab));

  const main = document.getElementById('mainContainer');
  const editor = document.getElementById('editorContainer');
  const games = document.getElementById('gamesContainer');

  // Leaving a feature view pauses it (keeps its state/DOM), like a stopped tape
  if (prev === 'editor' && typeof editorPauseIfActive === 'function') editorPauseIfActive();
  if (prev === 'games' && typeof gamesPauseIfActive === 'function') gamesPauseIfActive();
  if (prev === 'faces' && typeof facesTabLeave === 'function') facesTabLeave();
  if (prev === 'wall' && typeof wallLeave === 'function') wallLeave();
  if (prev === 'library' && typeof facesLibraryLeave === 'function') facesLibraryLeave();

  // Show exactly one container
  const wall = document.getElementById('wallContainer');
  if (main) main.style.display = (tab === 'editor' || tab === 'games' || tab === 'wall') ? 'none' : '';
  if (editor) editor.style.display = tab === 'editor' ? '' : 'none';
  if (games) games.style.display = tab === 'games' ? '' : 'none';
  if (wall) wall.style.display = tab === 'wall' ? '' : 'none';

  if (tab === 'wall') {
    if (typeof wallEnter === 'function') wallEnter();
  } else if (tab === 'editor') {
    if (typeof renderEditor === 'function') renderEditor();
  } else if (tab === 'games') {
    if (typeof renderGames === 'function') renderGames();
  } else {
    // library / collections / faces share #mainContainer. Faces sets its
    // classes first, so the filters below already know what the grid is for.
    if (tab === 'faces' && typeof facesTabEnter === 'function') facesTabEnter();
    // Switching between them closes any open collection
    if (typeof closeCardMenu === 'function') closeCardMenu();
    if (typeof activeCollectionId !== 'undefined' && activeCollectionId != null) {
      if (typeof closeCollection === 'function') closeCollection(); // re-applies filters
    } else if (typeof applyFilters === 'function') {
      applyFilters();
    }
    // Show/hide the Collections-tab breadcrumb + New actions for the new tab
    if (typeof renderCollectionsTabBar === 'function') renderCollectionsTabBar();
  }
  // The Collections tab has its own Filters choice (player-lib/filter-rail.js).
  if (typeof railSync === 'function') railSync();
  if (typeof renderSelectionBar === 'function') renderSelectionBar();
  try { localStorage.setItem('viewer_tab', tab); } catch {}
  return true;
}

/** Restore last tab on boot (library stays the default landing view). */
document.addEventListener('DOMContentLoaded', () => {
  let saved = null;
  try { saved = localStorage.getItem('viewer_tab'); } catch {}
  // A tab hidden since is not restored (and not reported): Library it is.
  const hidden = typeof vaultTabHidden === 'function' && vaultTabHidden(saved);
  if ((saved === 'collections' || saved === 'faces') && !hidden) switchTab(saved);
  // Editor is not restored — it needs a mix/queue context to be useful
});
