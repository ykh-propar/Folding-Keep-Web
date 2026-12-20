import { normalize } from './store.js';

function validate(value) {
  if (value?.version !== 1 || !Array.isArray(value.notes)) throw new Error('백업 형식이 올바르지 않습니다.');
  const ids = new Set();
  return value.notes.map((entry) => {
    if (typeof entry?.id !== 'string' || !entry.id || ids.has(entry.id)) throw new Error('백업 메모 ID가 올바르지 않습니다.');
    ids.add(entry.id);
    const note = normalize(entry.note);
    return { id: entry.id, note, rev: Number.isFinite(entry.rev) ? entry.rev : 0, deleted: entry.deleted === true, dirty: false };
  }).filter((r) => !r.deleted);
}

export async function upload(store, drive, onRecovered) {
  const folder = await drive.ensureFolder();
  const file = await drive.findDataFile(folder.id);
  const previous = file ? await drive.download(file.id) : null;
  const remote = file ? validate(previous) : [];
  if (previous?.categoryState?.updated > store.categoryState().updated && Array.isArray(previous.categoryState.categories)) {
    store.applyCategoryState(previous.categoryState);
  }
  const records = store.all();
  const localIds = new Set(records.map((r) => r.id));
  const populatedCategories = new Set(records
    .filter((r) => !r.deleted && !r.note.trashed)
    .map((r) => r.note.category));
  const recovered = [];
  for (const incoming of remote) {
    const target = store.resolveCategory(incoming.note.category);
    const record = target ? { ...incoming, note: { ...incoming.note, category: target } } : incoming;
    // Keep records already present locally, including local trash and tombstones.
    if (localIds.has(record.id)) continue;
    if (populatedCategories.has(record.note.category)) {
      store.put({ ...record, note: { ...record.note, trashed: true } });
      recovered.push(record);
    } else {
      // An empty local tab is a first-time restore, not a deletion conflict.
      store.put(record);
    }
  }
  if (recovered.length) onRecovered?.(recovered);
  store.ensureCategories();

  const mergedRecords = store.all();
  const notes = mergedRecords.filter((r) => !r.deleted && !r.note.trashed).map((r) => ({
    id: r.id, note: normalize(r.note), rev: r.rev, deleted: false,
  }));
  const categoryState = store.categoryState();
  const snapshot = { version: 1, updated: Date.now(), categoryState, notes };
  const byId = new Map(remote.map((r) => [r.id, r]));
  const unchanged = file && JSON.stringify(previous.categoryState) === JSON.stringify(categoryState) && previous.notes.length === notes.length && notes.every(({ id, note, rev }) => {
    const old = byId.get(id);
    return old && old.rev === rev && JSON.stringify(old.note) === JSON.stringify(note);
  });
  if (!file) {
    await drive.createDataFile(folder.id, snapshot);
  } else if (!unchanged) {
    await drive.createBackupFile(folder.id, {
      ...previous, notes: previous.notes.filter((r) => !r.deleted && !r.note.trashed),
    });
    await drive.updateDataFile(file.id, snapshot);
  }
  for (const record of mergedRecords) {
    if (!record.dirty) continue;
    const current = store.get(record.id);
    if (current?.rev === record.rev) store.put({ ...current, dirty: false });
  }
}

export async function download(store, drive, confirmReplace, backupId = null) {
  const folder = backupId ? null : await drive.findFolder();
  const file = backupId ? { id: backupId } : folder ? await drive.findDataFile(folder.id) : null;
  if (!file) throw new Error('Google Drive에 저장된 메모가 없습니다.');
  const data = await drive.download(file.id);
  const records = validate(data);
  if (!confirmReplace(records.length)) return false;
  // Validate the entire backup before touching device data; roll back write failures.
  const previous = store.all();
  const previousCategories = store.categoryState();
  try {
    if (Array.isArray(data.categoryState?.categories)) {
      store.setCategories(data.categoryState.categories, Number.isFinite(data.categoryState.updated) ? data.categoryState.updated : 0, data.categoryState.redirects ?? {});
    }
    for (const record of records) store.put(record);
    const ids = new Set(records.map((r) => r.id));
    for (const record of previous) if (!ids.has(record.id)) store.remove(record.id);
    store.setFolded(previous.map((r) => r.id), false);
    store.ensureCategories();
  } catch (error) {
    store.setCategories(previousCategories.categories, previousCategories.updated, previousCategories.redirects);
    for (const record of previous) store.put(record);
    const ids = new Set(previous.map((r) => r.id));
    for (const record of records) if (!ids.has(record.id)) store.remove(record.id);
    throw error;
  }
  return true;
}
