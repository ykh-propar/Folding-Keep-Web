// 내보낸 JSON 불러오기. 같은 메모는 파일 내용으로 덮어쓴다.
import { normalize, newId } from './store.js';
import { normalizeCategories } from './categories.js';

/** ID가 달라도 제목, 항목 내용, 체크 상태가 같으면 같은 메모로 본다(빈 줄 무시). */
const key = (n) => JSON.stringify([
  n.category, n.trashed, n.title.trim(),
  n.items.filter((i) => i.text.trim()).map((i) => [i.text.trimEnd(), i.done]),
]);

const isNote = (v) =>
  !!v && typeof v === 'object' && (typeof v.title === 'string' || Array.isArray(v.items));
const isId = (v) => typeof v === 'string' && /^[A-Za-z0-9-]+$/.test(v);

/** 저장하지 않고 무엇을 덮어쓰고 추가할지 계산한다. */
export function planImport(store, text) {
  let data;
  try {
    data = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    throw new Error('JSON 파일을 읽을 수 없습니다.');
  }
  const categoryState = Array.isArray(data?.categoryState?.categories) ? data.categoryState : null;
  if (!Array.isArray(data)) {
    if (data?.version !== 2 || !Array.isArray(data.notes)) throw new Error('Folding Keep에서 내보낸 파일이 아닙니다.');
    data = data.notes.map(entry => ({ ...entry.note, id: entry.id }));
  }

  // 파일 안에서 ID가 겹치면 마지막 것을 쓴다.
  const entries = new Map();
  let invalid = 0;
  for (const raw of data) {
    if (!isNote(raw)) { invalid++; continue; }
    const id = isId(raw.id) ? raw.id : null;
    entries.set(id ?? Symbol(), { id, note: normalize(raw) });
  }

  const existing = new Map(store.all().filter((r) => !r.deleted).map((r) => [r.id, r]));
  const overwrite = [];
  const rest = [];
  // 1순위: 같은 ID
  for (const entry of entries.values()) {
    if (existing.delete(entry.id)) overwrite.push(entry);
    else rest.push(entry);
  }
  // 2순위: 같은 내용. 기존 메모 하나는 한 번만 짝짓는다.
  const byKey = new Map();
  for (const r of existing.values()) {
    const k = key(r.note);
    byKey.set(k, [...(byKey.get(k) ?? []), r.id]);
  }
  const add = [];
  for (const { id, note } of rest) {
    const match = byKey.get(key(note))?.shift();
    if (match) overwrite.push({ id: match, note });
    else add.push({ id: id ?? newId(), note });
  }
  return { overwrite, add, invalid, categoryState };
}

export function applyImport(store, { overwrite, add, categoryState }) {
  if (categoryState) {
    const incoming = normalizeCategories(categoryState.categories);
    const ids = new Set(incoming.map(c => c.id));
    store.setCategories([...incoming, ...store.categoryState().categories.filter(c => !ids.has(c.id))]);
  }
  for (const { id, note } of [...overwrite, ...add]) store.overwrite(id, note);
  store.ensureCategories();
}
