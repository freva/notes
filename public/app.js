// The sidebar, the note tree and the save loop. The editor is src/editor.js,
// bundled to public/editor/ and exposed as NotesEditor.

const editor = document.getElementById('editor');
const editorWrap = document.getElementById('editor-wrap');
const treeEl = document.getElementById('tree');
const newNoteBtn = document.getElementById('new-note');
const topbarTitle = document.getElementById('topbar-title');
const modifiedEl = document.getElementById('modified');

// Chords are written as CodeMirror writes them: 'Mod' is Cmd on a Mac, Ctrl elsewhere.
const IS_MAC = /Mac|iP(hone|ad|od)/.test(navigator.platform || navigator.userAgent);

const KEY_LABELS = IS_MAC
  ? { Mod: '⌘', Alt: '⌥', Shift: '⇧', ArrowUp: '↑', ArrowDown: '↓' }
  : { Mod: 'Ctrl', Alt: 'Alt', Shift: 'Shift', ArrowUp: '↑', ArrowDown: '↓' };

let currentNotePath = null;
// mtime of the file when this tab last read or wrote it.
let currentNoteMtime = null;
let treeData = [];
let saveTimer = null;
let lastSavedContent = '';
const expandedFolders = new Set();

NotesEditor.configure({ onChange: scheduleSave });

const parentOf = (path) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';

// ---------------- Context folder ----------------
//
// Where a new note goes unless you pick a folder: the folder of the note opened
// or the folder clicked, whichever was last. '' is the notes root.

let contextFolder = '';

function setContextFolder(path) {
  contextFolder = path;
  for (const el of treeEl.querySelectorAll('.tree-entry.context')) el.classList.remove('context');
  if (path) {
    const entry = treeEl.querySelector(`.tree-entry[data-type="folder"][data-path="${CSS.escape(path)}"]`);
    if (entry) entry.classList.add('context');
  }
  newNoteBtn.title = contextFolder
    ? `New note in ${contextFolder} (${KEY_LABELS.Mod}+${KEY_LABELS.Alt}+N)`
    : `New note (${KEY_LABELS.Mod}+${KEY_LABELS.Alt}+N)`;
}

// ---------------- Current note ----------------

/// The one place currentNotePath is assigned, so the title and URL follow it.
/// `push` adds a history entry; any other path change replaces the URL.
function setCurrentNote(path, { push = false } = {}) {
  currentNotePath = path;
  if (path) setContextFolder(parentOf(path));
  const name = path ? path.split('/').pop().replace(/\.md$/, '') : null;
  document.title = name ? `${name} - Notes` : 'Notes';
  topbarTitle.textContent = name || 'Notes';
  syncUrl(path, push);
}

const MODIFIED_FORMAT = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23',
});

/// The one place currentNoteMtime is assigned, so the time shown follows it.
function setNoteMtime(mtime) {
  currentNoteMtime = mtime;
  modifiedEl.hidden = !mtime;
  modifiedEl.textContent = mtime ? `Modified ${MODIFIED_FORMAT.format(mtime)}` : '';
}

// ---------------- URL ----------------
//
// The open note is the URL, /n/<path>, so reloads, bookmarks and back and
// forward work. No note is /.

const NOTE_URL_PREFIX = '/n/';

function noteFromUrl() {
  if (!location.pathname.startsWith(NOTE_URL_PREFIX)) return null;
  const path = decodeURIComponent(location.pathname.slice(NOTE_URL_PREFIX.length));
  return path || null;
}

function urlFor(path) {
  if (!path) return '/';
  // Per segment, so slashes stay and spaces, # and ? are escaped.
  return NOTE_URL_PREFIX + path.split('/').map(encodeURIComponent).join('/');
}

function syncUrl(path, push) {
  if (noteFromUrl() === (path || null)) return;
  if (push) history.pushState(null, '', urlFor(path));
  else history.replaceState(null, '', urlFor(path));
}

/// Opens the note the URL names, if it still exists or has unsaved edits kept for it.
async function openNoteFromUrl() {
  const path = noteFromUrl();
  if (!path) return;
  if (!findNote(path) && readStash(path) === null) {
    setCurrentNote(null);
    return;
  }
  await openNote(path, { push: false });
}

// Not pushed, or every step back would add a step forward.
window.addEventListener('popstate', async () => {
  const path = noteFromUrl();
  if (!path) {
    if (!currentNotePath) return;
    if (await leaveCurrentNote()) await closeNote();
    else syncUrl(currentNotePath, false); // Back already moved the URL.
  } else if (path !== currentNotePath) {
    await openNote(path, { push: false });
  }
});

function findNote(path, items = treeData) {
  for (const item of items) {
    if (item.type === 'folder') {
      const found = findNote(path, item.children);
      if (found) return found;
    } else if (item.path === path) {
      return item;
    }
  }
  return null;
}

// ---------------- Server, and signing in again ----------------
//
// The login proxy redirects a request without a valid session to the login page
// on another origin, which fetch cannot follow. The server never redirects an
// API call, so a redirect means the session lapsed: the page reloads through the
// login, and unsaved edits are kept in localStorage to save once the note is open.

const STASH_PREFIX = 'notes:unsaved:';
const RELOAD_KEY = 'notes:signin-reload';
let signedOut = false;

async function api(url, options = {}) {
  const res = await fetch(url, { ...options, redirect: 'manual' });
  if (res.type !== 'opaqueredirect') return res;
  onSignedOut();
  // Never settles: the page is on its way out, and every caller would otherwise
  // report a failure, or carry on as though the request had gone through.
  return new Promise(() => {});
}

function onSignedOut() {
  if (signedOut) return;
  signedOut = true;
  clearTimeout(saveTimer);
  saveTimer = null;
  // Reload only if the edits can be kept over it, and not within a minute of the
  // last reload: one that lands back here signed out would loop forever.
  let last = 0;
  try { last = Number(sessionStorage.getItem(RELOAD_KEY)) || 0; } catch {}
  if (canStash() && Date.now() - last > 60_000) {
    try { sessionStorage.setItem(RELOAD_KEY, String(Date.now())); } catch {}
    location.reload();
    return;
  }
  showStatus('Signed out — changes are not being saved.', {
    label: 'Sign in',
    onClick: () => location.reload(),
  });
}

function canStash() {
  try {
    localStorage.setItem(STASH_PREFIX, '');
    localStorage.removeItem(STASH_PREFIX);
    return true;
  } catch {
    return false;
  }
}

/// The edits kept for `path` as { content, mtime }, mtime being that of the file
/// they were made to. Null when there are none.
function readStash(path) {
  let raw = null;
  try { raw = localStorage.getItem(STASH_PREFIX + path); } catch {}
  if (raw === null) return null;
  try {
    const stash = JSON.parse(raw);
    if (typeof stash?.content === 'string') return stash;
  } catch {}
  return { content: raw, mtime: null }; // Kept by a version that stored only the text.
}

function writeStash(path, content, mtime) {
  try { localStorage.setItem(STASH_PREFIX + path, JSON.stringify({ content, mtime })); } catch {}
}

function clearStash(path) {
  try { localStorage.removeItem(STASH_PREFIX + path); } catch {}
}

// ---------------- Status ----------------

const statusEl = document.getElementById('status');
const statusText = document.getElementById('status-text');
const statusButton = document.getElementById('status-action');

function showStatus(text, action = null) {
  statusText.textContent = text;
  statusButton.hidden = !action;
  if (action) {
    statusButton.textContent = action.label;
    statusButton.onclick = action.onClick;
  }
  statusEl.hidden = false;
}

function hideStatus() {
  statusEl.hidden = true;
}

// ---------------- Save & load ----------------

const SAVE_RETRY_MS = 5000;

function scheduleSave() {
  if (!currentNotePath) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNote, 800);
}

// What the last save sent, whether or not its response arrived.
let lastSentContent = null;
let saving = false;
// The file changed under the edits on screen, so they cannot be saved.
let conflict = false;
let saveQueue = Promise.resolve();

/// One save at a time: each names the version the one before it produced.
function saveNote() {
  saveTimer = null;
  saveQueue = saveQueue.then(writeNote);
  return saveQueue;
}

async function writeNote() {
  if (!currentNotePath || !NotesEditor.isLoaded()) return;
  const content = NotesEditor.getMarkdown();
  if (content === lastSavedContent) return;
  const pathBeingSaved = currentNotePath;
  const sentBefore = lastSentContent;
  saving = true;
  try {
    let res = await putNote(pathBeingSaved, content);
    if (res.status === 409) {
      const mtime = await unchangedMtime(pathBeingSaved, [lastSavedContent, sentBefore, content]);
      if (currentNotePath !== pathBeingSaved) return; // Deleted or closed meanwhile.
      if (mtime !== null) {
        setNoteMtime(mtime);
        res = await putNote(pathBeingSaved, content);
      }
    }
    if (res.status === 409) {
      if (currentNotePath === pathBeingSaved) onConflict();
      return;
    }
    if (!res.ok) throw new Error(`Save failed: ${res.status}`);
    const data = await res.json();
    lastSavedContent = content;
    clearStash(pathBeingSaved);
    conflict = false;
    hideStatus();
    if (currentNotePath === pathBeingSaved) {
      setNoteMtime(data.mtime);
      if (data.path && data.path !== pathBeingSaved) setCurrentNote(data.path);
    }
    await loadTree();
  } catch (err) {
    console.error('Save error:', err);
    showStatus('Not saved — could not reach the server. Retrying…');
    // Unless typing during the request already scheduled one.
    if (!saveTimer) saveTimer = setTimeout(saveNote, SAVE_RETRY_MS);
  } finally {
    saving = false;
  }
}

function putNote(path, content, keepalive = false) {
  lastSentContent = content;
  return api('/api/note', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, content, mtime: currentNoteMtime }),
    keepalive,
  });
}

/// The file's mtime if a refused save was refused over nothing: the file was only
/// touched, or holds an earlier save from here whose response never arrived. Null
/// if it holds someone else's text or is gone.
async function unchangedMtime(path, ours) {
  const res = await api('/api/note?path=' + encodeURIComponent(path));
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Failed to load note: ${res.status}`);
  const data = await res.json();
  return ours.includes(data.content) ? data.mtime : null;
}

/// Leaves both versions alone: the file as it is and the edits on screen, for the
/// user to sort out. Leaving the note asks first.
function onConflict() {
  conflict = true;
  // The edits are on screen, and kept they would hide the file from a new tab.
  clearStash(currentNotePath);
  showStatus('Not saved — this note was changed or deleted elsewhere.', {
    label: 'Open latest',
    onClick: () => window.open(urlFor(currentNotePath), '_blank'),
  });
}

function clearConflict() {
  if (!conflict) return;
  conflict = false;
  hideStatus();
}

// A new note still unnamed and empty when you leave it is deleted, so ones made by
// accident do not pile up in the tree.
const UNTITLED_RE = /^Untitled( \(\d+\))?\.md$/;

function isDiscardable() {
  if (!currentNotePath || !NotesEditor.isLoaded()) return false;
  if (!UNTITLED_RE.test(currentNotePath.split('/').pop())) return false;
  return NotesEditor.getMarkdown().trim() === '';
}

function discardRequest(path, keepalive = false) {
  return api('/api/note?path=' + encodeURIComponent(path), { method: 'DELETE', keepalive });
}

/// Saves now rather than after the debounce, ahead of anything that depends on
/// the note's path: a save can rename the file.
async function flushCurrentNote() {
  clearTimeout(saveTimer);
  saveTimer = null;
  await saveNote();
}

function hasUnsavedEdits() {
  return !!currentNotePath && NotesEditor.isLoaded() && NotesEditor.getMarkdown() !== lastSavedContent;
}

/// Saves the note on screen, or discards it if it never became anything, before
/// it is replaced. False if the save failed, and the note must stay. Not for a
/// deleted note, which saving would write back.
async function leaveCurrentNote() {
  if (!currentNotePath) return true;
  clearTimeout(saveTimer);
  saveTimer = null;
  if (isDiscardable()) {
    try {
      await discardRequest(currentNotePath);
    } catch (err) {
      console.error('Discard error:', err); // An empty note left behind is harmless.
    }
    return true;
  }
  await saveNote();
  if (!hasUnsavedEdits()) return true;
  return conflict && confirm('Your changes to this note are not saved. Discard them?');
}

/// By currentNotePath, not the tree, whose copy goes stale when a save renames the file.
function isCurrentNote(path) {
  return currentNotePath === path;
}

async function fetchNote(path) {
  const res = await api('/api/note?path=' + encodeURIComponent(path));
  if (!res.ok) throw new Error('Failed to load note');
  return res.json();
}

/// Shows `data`, as /api/note returns it, as the current note with no edits.
/// False when a later load superseded this one.
async function showNote(data) {
  const normalized = await NotesEditor.load(editor, data.content);
  if (normalized === null) return false;
  lastSavedContent = normalized;
  lastSentContent = null;
  clearConflict();
  setNoteMtime(data.mtime);
  editor.classList.add('visible');
  editorWrap.classList.add('has-note');
  return true;
}

// Focusing the editor on a touch screen brings up the keyboard, which is in the
// way when a note is opened to read it.
const IS_TOUCH = matchMedia('(pointer: coarse)').matches;

async function openNote(path, { push = true, focus = !IS_TOUCH } = {}) {
  if (currentNotePath === path) return;
  if (!(await leaveCurrentNote())) {
    syncUrl(currentNotePath, false); // Back/forward already moved the URL.
    return;
  }
  try {
    // Edits kept over a sign-in reload (see api()) are shown and saved as they would
    // have been then, and recreate the file if it was deleted.
    let stash = readStash(path);
    const data = stash && !findNote(path)
      ? { content: '', mtime: null }
      : await fetchNote(path);
    if (stash?.content === data.content) {
      clearStash(path);
      stash = null;
    }
    setCurrentNote(path, { push });
    const shown = stash
      ? { content: stash.content, mtime: data.mtime && (stash.mtime ?? data.mtime) }
      : data;
    if (!(await showNote(shown))) return;
    if (stash) {
      lastSavedContent = null; // The text the edits started from was not kept.
      await saveNote();
    }
    await loadTree();
    if (focus) NotesEditor.focus();
  } catch (err) {
    console.error(err);
    // A history entry whose note is gone: the URL must name the note on screen.
    syncUrl(currentNotePath, false);
  }
}

async function closeNote() {
  setCurrentNote(null);
  setNoteMtime(null);
  lastSavedContent = '';
  clearConflict();
  clearTimeout(saveTimer);
  saveTimer = null;
  await NotesEditor.unload(editor);
  editor.classList.remove('visible');
  editorWrap.classList.remove('has-note');
  if (NARROW.matches) openSidebar();
}

// ---------------- Refresh on return ----------------
//
// Nothing pushes edits made in another tab or on the .md files, so coming back
// to this tab rereads the tree and reloads the note if its file changed.

let refreshing = null;

function refreshFromDisk() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      // Saved first, so the mtime comparison sees this tab's own write and a
      // pending edit is not lost to the reload.
      await flushCurrentNote();
      // A failed save is being retried; reloading would replace its edits.
      if (hasUnsavedEdits()) return;
      await loadTree();
      if (!currentNotePath) return;
      const entry = findNote(currentNotePath);
      if (!entry) {
        // Deleted or renamed elsewhere. Closed, as a save here would recreate it.
        await closeNote();
        return;
      }
      if (entry.mtime !== currentNoteMtime) await reloadCurrentNote();
    } catch (err) {
      console.error('Refresh error:', err);
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

async function reloadCurrentNote() {
  const path = currentNotePath;
  const data = await fetchNote(path);
  if (currentNotePath !== path) return; // switched away while it was in flight
  // Replacing the editor drops focus and the caret; only focus can be given back.
  const hadFocus = editor.contains(document.activeElement);
  if (!(await showNote(data))) return;
  if (hadFocus) NotesEditor.focus();
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refreshFromDisk();
});
// Alt-tabbing back does not change visibility when this window stayed on screen.
// A tab switch fires both events, which `refreshing` folds into one pass.
window.addEventListener('focus', () => { refreshFromDisk(); });

// ---------------- Sidebar / tree ----------------

async function loadTree() {
  const res = await api('/api/tree');
  if (!res.ok) throw new Error(`Failed to load notes: ${res.status}`);
  treeData = await res.json();
  treeEl.innerHTML = '';
  renderTreeLevel(treeData, treeEl, '');
}

function renderTreeLevel(items, container, parentPath) {
  for (const item of items) {
    const entry = document.createElement('div');
    entry.className = 'tree-entry';
    entry.dataset.path = item.path;
    entry.dataset.type = item.type;
    entry.draggable = true;
    if (item.path === currentNotePath) entry.classList.add('active');
    if (item.type === 'folder' && item.path === contextFolder) entry.classList.add('context');

    const icon = document.createElement('span');
    icon.className = 'icon';
    entry.appendChild(icon);

    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = item.type === 'note' ? item.name.replace(/\.md$/, '') : item.name;
    entry.appendChild(name);

    const actions = document.createElement('span');
    actions.className = 'entry-actions';
    entry.appendChild(actions);

    if (item.type === 'folder') {
      const addNoteBtn = mkActionBtn('＋', 'New note here', e => {
        e.stopPropagation();
        createNote(item.path);
      });
      const renameBtn = mkActionBtn('✎', 'Rename', e => {
        e.stopPropagation();
        startRename(entry, item);
      });
      actions.append(addNoteBtn, renameBtn);
    }

    const moveBtn = mkActionBtn('→', 'Move to…', e => {
      e.stopPropagation();
      promptMove(item);
    });
    actions.appendChild(moveBtn);

    const delBtn = mkActionBtn('×', 'Delete', e => {
      e.stopPropagation();
      deleteEntry(item);
    });
    delBtn.classList.add('danger');
    actions.appendChild(delBtn);

    setupDrag(entry, item);
    container.appendChild(entry);

    if (item.type === 'folder') {
      const childContainer = document.createElement('div');
      childContainer.className = 'tree-folder-children';
      const isExpanded = expandedFolders.has(item.path);
      icon.textContent = isExpanded ? '▾' : '▸';
      childContainer.style.display = isExpanded ? '' : 'none';
      renderTreeLevel(item.children, childContainer, item.path);
      container.appendChild(childContainer);
      entry.addEventListener('click', () => {
        const collapsed = childContainer.style.display === 'none';
        childContainer.style.display = collapsed ? '' : 'none';
        icon.textContent = collapsed ? '▾' : '▸';
        if (collapsed) expandedFolders.add(item.path);
        else expandedFolders.delete(item.path);
        setContextFolder(item.path);
      });
      setupDropTarget(entry, item.path);
    } else {
      icon.textContent = '·';
      entry.addEventListener('click', () => {
        closeSidebar();
        openNote(item.path);
      });
    }
  }
}

function mkActionBtn(label, title, onClick) {
  const btn = document.createElement('button');
  btn.className = 'entry-action';
  btn.type = 'button';
  btn.textContent = label;
  btn.title = title;
  btn.addEventListener('click', onClick);
  btn.addEventListener('mousedown', e => e.stopPropagation());
  return btn;
}

function startRename(entry, item) {
  const nameSpan = entry.querySelector('.name');
  const oldName = item.name;
  const input = document.createElement('input');
  input.className = 'rename-input';
  input.value = oldName;
  nameSpan.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async (commit) => {
    if (done) return;
    done = true;
    const newName = input.value.trim();
    const restored = document.createElement('span');
    restored.className = 'name';
    restored.textContent = oldName;
    input.replaceWith(restored);
    if (!commit || !newName || newName === oldName) return;
    try {
      const res = await api('/api/rename', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: item.path, name: newName }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        alert(err.error || 'Rename failed');
        return;
      }
      const data = await res.json();
      if (expandedFolders.has(item.path)) {
        expandedFolders.delete(item.path);
        expandedFolders.add(data.path);
      }
      if (currentNotePath && currentNotePath.startsWith(item.path + '/')) {
        setCurrentNote(data.path + currentNotePath.slice(item.path.length));
      }
      await loadTree();
    } catch (err) {
      alert(err.message);
    }
  };
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('click', e => e.stopPropagation());
}

// ---------------- Drag & drop ----------------

let dragSrcPath = null;

function setupDrag(entry, item) {
  entry.addEventListener('dragstart', e => {
    dragSrcPath = item.path;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', item.path);
    entry.classList.add('dragging');
  });
  entry.addEventListener('dragend', () => {
    dragSrcPath = null;
    entry.classList.remove('dragging');
    document.querySelectorAll('.drop-target').forEach(el => el.classList.remove('drop-target'));
  });
}

function setupDropTarget(folderEntry, folderPath) {
  folderEntry.addEventListener('dragover', e => {
    if (!dragSrcPath || dragSrcPath === folderPath) return;
    if (folderPath.startsWith(dragSrcPath + '/')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    folderEntry.classList.add('drop-target');
  });
  folderEntry.addEventListener('dragleave', () => {
    folderEntry.classList.remove('drop-target');
  });
  folderEntry.addEventListener('drop', async e => {
    e.preventDefault();
    folderEntry.classList.remove('drop-target');
    if (!dragSrcPath || dragSrcPath === folderPath) return;
    await moveEntry(dragSrcPath, folderPath);
  });
}

function setupRootDropTarget() {
  treeEl.addEventListener('dragover', e => {
    if (!dragSrcPath) return;
    if (e.target !== treeEl) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    treeEl.classList.add('drop-target-root');
  });
  treeEl.addEventListener('dragleave', e => {
    if (e.target !== treeEl) return;
    treeEl.classList.remove('drop-target-root');
  });
  treeEl.addEventListener('drop', async e => {
    if (!dragSrcPath) return;
    if (e.target !== treeEl) return;
    e.preventDefault();
    treeEl.classList.remove('drop-target-root');
    await moveEntry(dragSrcPath, '');
  });
}

async function moveEntry(from, to) {
  // Save first: a save landing after the move would write the note back at its
  // old path. Saving can rename the note, so its path is taken again.
  const movingCurrent = isCurrentNote(from);
  if (currentNotePath && (movingCurrent || currentNotePath.startsWith(from + '/'))) {
    await flushCurrentNote();
    if (movingCurrent) from = currentNotePath;
  }
  try {
    const res = await api('/api/move', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert(err.error || 'Move failed');
      return;
    }
    const data = await res.json();
    if (currentNotePath === from || (currentNotePath && currentNotePath.startsWith(from + '/'))) {
      setCurrentNote(data.path + currentNotePath.slice(from.length));
    }
    if (expandedFolders.has(from)) {
      expandedFolders.delete(from);
      expandedFolders.add(data.path);
    }
    if (to !== '') expandedFolders.add(to);
    await loadTree();
  } catch (err) {
    alert(err.message);
  }
}

// ---------------- CRUD helpers ----------------

async function deleteEntry(item) {
  if (!confirm(`Delete ${item.name}? It stays in .trash for 10 days.`)) return;
  const hitsCurrent = currentNotePath === item.path ||
      (item.type === 'folder' && currentNotePath && currentNotePath.startsWith(item.path + '/'));
  // Drop, not flush, a queued save: it would write the note back after the
  // delete, and flushing could rename the file away from item.path.
  if (hitsCurrent) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const res = await api('/api/entry?path=' + encodeURIComponent(item.path), { method: 'DELETE' });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    alert(err.error || 'Delete failed');
    if (hitsCurrent) scheduleSave();
    return;
  }
  if (hitsCurrent) await closeNote();
  expandedFolders.delete(item.path);
  await loadTree();
}

/// Deletes the note on screen as its × in the tree does. By currentNotePath,
/// as the tree's copy is stale after a save renames the file.
function deleteCurrentNote() {
  if (!currentNotePath) return;
  return deleteEntry({
    type: 'note',
    name: currentNotePath.split('/').pop(),
    path: currentNotePath,
  });
}

/// `folder` need not exist yet; the server creates it.
async function createNote(folder = '') {
  const res = await api('/api/note', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ folder }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    alert(err.error || 'Create note failed');
    return;
  }
  const data = await res.json();
  let prefix = '';
  for (const part of data.path.split('/').slice(0, -1)) {
    prefix = prefix ? `${prefix}/${part}` : part;
    expandedFolders.add(prefix);
  }
  await loadTree();
  closeSidebar();
  await openNote(data.path, { focus: true });
}

// ---------------- Folder picker ----------------

function allFolderPaths(items = treeData, out = []) {
  for (const item of items) {
    if (item.type !== 'folder') continue;
    out.push(item.path);
    allFolderPaths(item.children, out);
  }
  return out;
}

async function promptCreateNote() {
  const folder = await PathPrompt.open({
    title: 'New note in…',
    value: contextFolder,
    folders: allFolderPaths(),
  });
  if (folder === null) return;
  await createNote(folder);
}

async function promptMove(item) {
  // Saved before the dialog opens, so a rename from the save cannot leave the
  // dialog naming a file that is gone.
  const current = isCurrentNote(item.path);
  if (current) {
    await flushCurrentNote();
    item = { ...item, path: currentNotePath, name: currentNotePath.split('/').pop() };
  }
  const name = item.type === 'note' ? item.name.replace(/\.md$/, '') : item.name;
  const dest = await PathPrompt.open({
    title: `Move ${name} to…`,
    value: parentOf(item.path),
    folders: allFolderPaths(),
    // The server refuses these too; checking here keeps them off the list.
    validate: (dest) => {
      if (item.type !== 'folder') return null;
      if (dest === item.path || dest.startsWith(item.path + '/')) {
        return 'A folder cannot be moved inside itself';
      }
      return null;
    },
  });
  if (dest === null) return;
  // In case the note was renamed while the dialog was open.
  await moveEntry(current ? currentNotePath : item.path, dest);
}

// ---------------- Note switcher ----------------

function allNotes(items = treeData, out = []) {
  for (const item of items) {
    if (item.type === 'folder') allNotes(item.children, out);
    else out.push(item);
  }
  return out;
}

async function promptSwitchNote() {
  // Saving renames the note after its first line, which the list should show.
  await flushCurrentNote();
  await loadTree();
  const path = await NotePrompt.open({
    // So the first row is always somewhere else to go.
    notes: allNotes().filter(note => note.path !== currentNotePath),
  });
  if (path === null) return;
  await openNote(path);
}

// ---------------- App shortcuts ----------------
//
// Mod-Alt-*, because browsers will not give a page Mod-N or Mod-Shift-N, and
// Mod-Shift-M is Firefox's responsive design mode, which preventDefault cannot stop.
//
// Matched on event.code, as on a Mac Alt-N is a dead key with event.key '˜', and
// on the letter, for layouts that move N.

function isKey(e, code, letter) {
  return e.code === code || e.key.toLowerCase() === letter;
}

function setupAppShortcuts() {
  // Capture phase, so the chord is not swallowed by the editor's own keymap, and
  // never while a dialog is up — the folder picker's input is inside one.
  document.addEventListener('keydown', e => {
    if (!(e.metaKey || e.ctrlKey)) return;
    if (document.querySelector('dialog[open]')) return;

    if (e.altKey && !e.shiftKey && isKey(e, 'KeyN', 'n')) {
      e.preventDefault();
      createNote(contextFolder);
    } else if (e.altKey && e.shiftKey && isKey(e, 'KeyN', 'n')) {
      e.preventDefault();
      promptCreateNote();
    } else if (e.altKey && !e.shiftKey && isKey(e, 'KeyM', 'm')) {
      if (!currentNotePath) return;
      e.preventDefault();
      promptMove({ type: 'note', name: currentNotePath.split('/').pop(), path: currentNotePath });
    } else if (e.altKey && !e.shiftKey && isKey(e, 'KeyO', 'o')) {
      e.preventDefault();
      promptSwitchNote();
    } else if (!e.altKey && e.shiftKey && e.key === 'Backspace') {
      // No isKey: Backspace is in the same place on every layout.
      if (!currentNotePath) return;
      e.preventDefault();
      deleteCurrentNote();
    }
  }, true);
}

// ---------------- Keyboard shortcut help ----------------
//
// Only the help text: keep it in step by hand with src/commands.js, CodeMirror's
// history keymap and setupAppShortcuts.

const SHORTCUT_GROUPS = [
  {
    title: 'Text',
    items: [
      { keys: ['Mod-B'], label: 'Bold' },
      { keys: ['Mod-I'], label: 'Italic' },
      { keys: ['Mod-E'], label: 'Inline code' },
      { keys: ['Mod-Shift-X', 'Mod-Alt-X'], label: 'Strikethrough' },
      { keys: ['Mod-K'], label: 'Link the selection' },
      { keys: ['Mod-Click'], label: 'Open a link' },
      { keys: ['Mod-Z'], label: 'Undo' },
      { keys: ['Mod-Shift-Z', 'Mod-Y'], label: 'Redo' },
    ],
  },
  {
    title: 'Blocks',
    items: [
      { keys: ['Mod-Alt-0'], label: 'Plain paragraph' },
      { keys: ['Mod-Alt-1', 'Mod-Alt-6'], sep: '…', label: 'Heading 1 to 6' },
      { keys: ['Mod-Alt-7'], label: 'Numbered list' },
      { keys: ['Mod-Alt-8'], label: 'Bullet list' },
      { keys: ['Mod-Shift-B'], label: 'Block quote' },
      { keys: ['Mod-Alt-C'], label: 'Code block' },
      { keys: ['Tab', 'Shift-Tab'], label: 'Indent / outdent list item' },
      { keys: ['Alt-ArrowUp', 'Alt-ArrowDown'], label: 'Move line up / down' },
    ],
  },
  {
    title: 'Notes',
    items: [
      { keys: ['Mod-Alt-N'], label: 'New note in the current folder' },
      { keys: ['Mod-Alt-Shift-N'], label: 'New note in…' },
      { keys: ['Mod-Alt-O'], label: 'Switch to another note…' },
      { keys: ['Mod-Alt-M'], label: 'Move this note to…' },
      { keys: ['Mod-Shift-Backspace'], label: 'Delete this note' },
    ],
  },
  {
    title: 'App',
    items: [
      { keys: ['Mod-/'], label: 'Show this list' },
      { keys: ['Escape'], label: 'Close current dialog' },
    ],
  },
];

/// One table for all groups, so the descriptions line up across them.
function renderShortcuts(body) {
  const table = document.createElement('table');
  table.className = 'shortcut-table';

  for (const group of SHORTCUT_GROUPS) {
    const heading = table.insertRow().insertCell();
    heading.className = 'shortcut-group';
    heading.colSpan = 2;
    heading.textContent = group.title;

    for (const item of group.items) {
      const row = table.insertRow();
      const keys = row.insertCell();
      keys.className = 'shortcut-keys';
      item.keys.forEach((chord, i) => {
        if (i > 0) {
          const sep = document.createElement('span');
          sep.className = 'shortcut-sep';
          sep.textContent = item.sep || '/';
          keys.appendChild(sep);
        }
        for (const key of chord.split('-')) {
          const kbd = document.createElement('kbd');
          kbd.textContent = KEY_LABELS[key] || key;
          keys.appendChild(kbd);
        }
      });
      row.insertCell().textContent = item.label;
    }
  }

  body.appendChild(table);
}

const shortcutsDialog = document.getElementById('shortcuts');

function setupShortcutHelp() {
  renderShortcuts(document.getElementById('shortcuts-body'));

  const open = () => { if (!shortcutsDialog.open) shortcutsDialog.showModal(); };
  const showBtn = document.getElementById('show-shortcuts');
  showBtn.title = `Keyboard shortcuts (${IS_MAC ? '⌘/' : 'Ctrl+/'})`;
  showBtn.addEventListener('click', open);
  document.getElementById('close-shortcuts').addEventListener('click', () => shortcutsDialog.close());
  // A click that lands on the dialog itself came down on the backdrop.
  shortcutsDialog.addEventListener('click', e => {
    if (e.target === shortcutsDialog) shortcutsDialog.close();
  });

  // Capture phase, as the link prompt's input stops keydown from propagating.
  // Shift is not checked: Norwegian and German layouts have / on Shift-7.
  document.addEventListener('keydown', e => {
    if (e.key !== '/' || !(e.metaKey || e.ctrlKey) || e.altKey) return;
    e.preventDefault();
    if (shortcutsDialog.open) shortcutsDialog.close();
    else open();
  }, true);
}

// ---------------- Sidebar drawer ----------------
//
// Below 720px (style.css) the sidebar is a drawer, open while the body has
// .sidebar-open. On a wide screen the class does nothing.

const NARROW = matchMedia('(max-width: 720px)');

function openSidebar() { document.body.classList.add('sidebar-open'); }
function closeSidebar() { document.body.classList.remove('sidebar-open'); }

document.getElementById('open-sidebar').addEventListener('click', openSidebar);
document.getElementById('sidebar-backdrop').addEventListener('click', closeSidebar);
document.getElementById('topbar-new-note').addEventListener('click', () => createNote(contextFolder));
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && document.body.classList.contains('sidebar-open') &&
      !document.querySelector('dialog[open]')) {
    closeSidebar();
  }
});

// ---------------- Wiring ----------------

newNoteBtn.addEventListener('click', (e) => {
  if (e.altKey) promptCreateNote();
  else createNote(contextFolder);
});

setContextFolder('');
setupRootDropTarget();
setupAppShortcuts();
setupShortcutHelp();

window.addEventListener('beforeunload', (e) => {
  if (!currentNotePath || !NotesEditor.isLoaded()) return;
  clearTimeout(saveTimer);
  if (signedOut) {
    // For openNote() to save after signing in.
    if (hasUnsavedEdits() && !isDiscardable()) {
      writeStash(currentNotePath, NotesEditor.getMarkdown(), currentNoteMtime);
    }
    return;
  }
  if (isDiscardable()) {
    discardRequest(currentNotePath, true);
    return;
  }
  const content = NotesEditor.getMarkdown();
  if (content === lastSavedContent) return;
  // A save sent now would be refused, so the browser asks whether to leave: over a
  // conflict, or as the save under way is about to change the file's version.
  if (conflict || (saving && content !== lastSentContent)) {
    e.preventDefault();
    if (!conflict) scheduleSave();
    return;
  }
  putNote(currentNotePath, content, true);
});

loadTree().then(openNoteFromUrl).then(() => {
  // Rather than an empty page on a narrow screen.
  if (!currentNotePath && NARROW.matches) openSidebar();
});
