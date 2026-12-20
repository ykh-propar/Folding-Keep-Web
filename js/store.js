import { cleanRuns } from './text-format.js';
import { DEFAULT_CATEGORIES, normalizeCategories, validCategoryId } from './categories.js';
// 로컬 저장소. 노트마다 별도의 키를 써서 탭끼리 서로 덮어쓰지 않게 한다.
// 레코드: { id, note, rev, dirty, deleted, fileId, md5, base }
// base: 마지막으로 동기화된 내용(변경이 있을 때만). 이동과 내용 수정을 합치는 데 쓴다.
const PREFIX = 'ck:note:';
const OWNER = 'ck:owner';
const FOLDED = 'ck:folded';

export const COLORS = ['default', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink', 'gray'];
export const CATEGORIES = DEFAULT_CATEGORIES.map(category => category.id);
const CATEGORY_STATE = 'ck:categories';

export const MAX_INDENT = 4;
const indent = (v) => (Number.isInteger(v) ? Math.min(Math.max(v, 0), MAX_INDENT) : 0);

export const newId = () => crypto.randomUUID();

export function emptyNote() {
  const now = Date.now();
  return {
    title: '', items: [], category: 'other', color: 'default',
    pinned: false, archived: false, trashed: false, created: now, updated: now,
    order: now, // 클수록 위에 표시
  };
}

/** 클립보드용 텍스트: 제목 다음에 줄마다 체크 표시와 들여쓰기. 빈 줄은 뺀다. */
export function toText(note) {
  const lines = note.items
    .filter((i) => i.text.trim())
    .map((i) => `${'  '.repeat(i.indent ?? 0)}${i.done ? '[x]' : '[ ]'} ${i.text}`);
  return [note.title.trim(), ...lines].filter(Boolean).join('\n');
}

/** 외부(Drive)에서 온 데이터를 항상 정해진 모양으로 맞춘다. */
export function normalize(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('잘못된 노트 형식');
  const base = emptyNote();
  const str = (v) => (typeof v === 'string' ? v : '');
  const num = (v, d) => (Number.isFinite(v) ? v : d);
  let items = Array.isArray(raw.items)
    ? raw.items.map((i) => {
      const runs = cleanRuns(i?.runs, str(i?.text).length);
      return { text: str(i?.text), done: i?.done === true, indent: indent(i?.indent), ...(runs.length ? { runs } : {}) };
    })
    : [];
  // 이전 버전의 텍스트 메모(body)는 줄마다 하나의 항목으로 바꾼다.
  if (!items.length) {
    items = str(raw.body).split(/\r?\n/).filter((s) => s.trim()).map((text) => ({ text, done: false, indent: 0 }));
  }
  return {
    title: str(raw.title),
    ...(cleanRuns(raw.titleRuns, str(raw.title).length).length ? { titleRuns: cleanRuns(raw.titleRuns, str(raw.title).length) } : {}),
    items,
    category: validCategoryId(raw.category) ? raw.category : 'other',
    color: COLORS.includes(raw.color) ? raw.color : 'default',
    pinned: raw.pinned === true,
    archived: raw.archived === true,
    trashed: raw.trashed === true,
    created: num(raw.created, base.created),
    updated: num(raw.updated, base.updated),
    order: num(raw.order, num(raw.created, base.order)),
  };
}

export const isBlank = (n) => !n.title.trim() && !n.items.some((i) => i.text.trim());

export function createStore(storage) {
  const categoryState = () => {
    let state;
    try { state = JSON.parse(storage.getItem(CATEGORY_STATE)); } catch { /* use defaults */ }
    const redirects = {};
    for (const [from, to] of Object.entries(state?.redirects ?? {})) {
      if (validCategoryId(from) && validCategoryId(to) && from !== to) redirects[from] = to;
    }
    return { updated: Number.isFinite(state?.updated) ? state.updated : 0, categories: normalizeCategories(state?.categories), redirects };
  };
  const setCategories = (categories, updated = Date.now(), redirects = categoryState().redirects) => {
    const normalized = normalizeCategories(categories);
    const active = new Set(normalized.map(c => c.id));
    const safeRedirects = {};
    for (const [from, to] of Object.entries(redirects ?? {})) {
      if (validCategoryId(from) && validCategoryId(to) && !active.has(from) && from !== to) safeRedirects[from] = to;
    }
    const state = { updated, categories: normalized, redirects: safeRedirects };
    storage.setItem(CATEGORY_STATE, JSON.stringify(state));
    CATEGORIES.splice(0, CATEGORIES.length, ...state.categories.map(c => c.id));
    return state;
  };
  CATEGORIES.splice(0, CATEGORIES.length, ...categoryState().categories.map(c => c.id));
  const read = (id) => {
    const s = storage.getItem(PREFIX + id);
    if (!s) return null;
    try {
      const rec = JSON.parse(s);
      return { ...rec, note: normalize(rec.note) };
    } catch { return null; }
  };
  const write = (rec) => storage.setItem(PREFIX + rec.id, JSON.stringify(rec));
  const keys = () => {
    const out = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k.startsWith(PREFIX)) out.push(k);
    }
    return out;
  };

  const folded = () => {
    try { return new Set(JSON.parse(storage.getItem(FOLDED)) ?? []); } catch { return new Set(); }
  };

  return {
    categoryState,
    setCategories,
    refreshCategories() {
      CATEGORIES.splice(0, CATEGORIES.length, ...categoryState().categories.map(c => c.id));
    },
    resolveCategory(id) {
      const state = categoryState();
      const active = new Set(state.categories.map(c => c.id));
      const seen = new Set();
      while (!active.has(id) && state.redirects[id] && !seen.has(id)) {
        seen.add(id);
        id = state.redirects[id];
      }
      return active.has(id) ? id : null;
    },
    applyCategoryState(state) {
      setCategories(state.categories, Number.isFinite(state.updated) ? state.updated : 0, state.redirects ?? {});
      for (const record of this.all()) {
        const target = this.resolveCategory(record.note.category);
        if (!record.deleted && target && target !== record.note.category) {
          this.save(record.id, { ...record.note, category: target, updated: Date.now() });
        }
      }
    },
    categoryName: id => categoryState().categories.find(c => c.id === id)?.name ?? id,
    ensureCategories() {
      const state = categoryState();
      const known = new Set(state.categories.map(c => c.id));
      for (const record of this.all()) {
        if (record.deleted) continue;
        const id = record.note.category;
        if (validCategoryId(id) && !known.has(id)) {
          known.add(id);
          state.categories.push({ id, name: id });
        }
      }
      if (state.categories.length !== categoryState().categories.length) setCategories(state.categories, state.updated);
    },
    /** 접힌 노트 ID. 기기별 화면 설정이라 Drive에는 올리지 않는다. */
    folded,
    setFolded(ids, value) {
      const set = folded();
      ids.forEach((id) => (value ? set.add(id) : set.delete(id)));
      storage.setItem(FOLDED, JSON.stringify([...set]));
    },
    get: read,
    put: write,
    remove: (id) => storage.removeItem(PREFIX + id),
    all: () => keys().map((k) => read(k.slice(PREFIX.length))).filter(Boolean),

    /** 사용자의 변경: rev를 올리고 업로드 대상으로 표시한다. */
    save(id, note) {
      const prev = read(id);
      const rec = {
        fileId: null, md5: null, ...prev,
        id, note: normalize(note), rev: (prev?.rev ?? 0) + 1, dirty: true, deleted: false,
        base: prev?.dirty ? prev.base : prev?.note,
      };
      write(rec);
      return rec;
    },

    /** 불러오기: Drive의 내용이 달라도 충돌 사본 없이 덮어쓴다. */
    overwrite(id, note) {
      write({ ...this.save(id, note), force: true });
    },

    /** 영구 삭제: Drive에 반영될 때까지 표식을 남긴다. */
    markDeleted(id) {
      const rec = read(id);
      if (rec) write({ ...rec, deleted: true, dirty: true, rev: rec.rev + 1 });
    },

    owner: () => storage.getItem(OWNER),
    setOwner: (v) => storage.setItem(OWNER, v),
    clear() {
      keys().forEach((k) => storage.removeItem(k));
      storage.removeItem(OWNER);
      storage.removeItem(FOLDED);
      storage.removeItem(CATEGORY_STATE);
      CATEGORIES.splice(0, CATEGORIES.length, ...DEFAULT_CATEGORIES.map(c => c.id));
    },
  };
}
