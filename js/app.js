import { APP_ICON } from './icon.js';
import { CLIENT_ID } from './config.js';
import { createStore, emptyNote, isBlank, newId, toText, COLORS, CATEGORIES, MAX_INDENT } from './store.js';
import { upload, download } from './sync.js';
import { planImport, applyImport } from './import.js';
import * as gdrive from './drive.js';
import { bindCategoryManager } from './category-ui.js';
import { INKS, formatRange, sliceRuns, styleAt, styledNodes, updateRuns } from './text-format.js';

const $ = (sel) => document.querySelector(sel);
const store = createStore(localStorage);
// Web Locks coordinates tabs on supported browsers. Keep operations serialized
// within this page when the browser does not provide the API.
let lockQueue = Promise.resolve();
function withLock(name, action) {
  if (navigator.locks) return navigator.locks.request(name, action);
  const result = lockQueue.then(action);
  lockQueue = result.catch(() => {});
  return result;
}

const ITEM_FOLDED_KEY = 'ck:item-folded';
const THEME_KEY = 'ck:theme';
const THEME_IDS = ['white', 'yellow', 'sky', 'mint', 'lavender', 'blush', 'rose', 'teal', 'slateblue', 'forest', 'violet', 'navy', 'charcoal', 'black'];
const LEGACY_THEME_IDS = { ivory: 'white', peach: 'blush', sage: 'forest', lemon: 'charcoal', slate: 'black' };

function applyTheme(theme) {
  const migrated = LEGACY_THEME_IDS[theme] || theme;
  const selected = THEME_IDS.includes(migrated) ? migrated : 'white';
  document.documentElement.dataset.theme = selected;
  if (theme && theme !== selected) localStorage.setItem(THEME_KEY, selected);
  return selected;
}

applyTheme(localStorage.getItem(THEME_KEY));

// 두 손가락 제스처는 앱 스크롤로 사용하지 않는다.
document.addEventListener('touchstart', (event) => {
  if (event.touches.length > 1 && event.cancelable) event.preventDefault();
}, { passive: false });
document.addEventListener('touchmove', (event) => {
  if (event.touches.length > 1 && event.cancelable) event.preventDefault();
}, { passive: false });

function itemFoldedSet() {
  try { return new Set(JSON.parse(localStorage.getItem(ITEM_FOLDED_KEY) ?? '[]')); } catch { return new Set(); }
}

function isItemFolded(id, index) {
  return itemFoldedSet().has(`${id}:${index}`);
}

function toggleItemFold(id, index) {
  const set = itemFoldedSet();
  const key = `${id}:${index}`;
  if (set.has(key)) set.delete(key); else set.add(key);
  localStorage.setItem(ITEM_FOLDED_KEY, JSON.stringify([...set]));
}

let view = 'notes'; // notes | archive | trash
let category = 'other'; // personal | work | other
let query = '';
let editing = null; // { id, note, rev, isNew }
let editorFocusIndex = 0;
let editorFocusTarget = 'item';
let user = null; // { id, email }
let syncing = false;
let syncTimer = null;
let syncAgain = false;
let compareDrive = true;
const AUTO_LOGIN_KEY = 'ck:drive-connected';

/** 사용자 입력은 항상 textContent로 넣는다. */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter(Boolean));
  return node;
}

function toast(message, duration = 4000) {
  const t = $('#toast');
  t.textContent = message;
  t.hidden = false;
  clearTimeout(t.timer);
  t.timer = setTimeout(() => { t.hidden = true; }, duration);
}

/* ---------- 저장 ---------- */

function commit(id, note) {
  try {
    const rec = store.save(id, { ...note, category: CATEGORIES.includes(note.category) ? note.category : category, updated: Date.now() });
    scheduleSync();
    return rec;
  } catch {
    toast('브라우저 저장 공간에 쓰지 못했습니다.');
    return null;
  }
}

function change(id, patch) {
  const rec = store.get(id);
  if (!rec) return;
  commit(id, { ...rec.note, ...patch });
  render();
}

function destroy(ids) {
  ids.forEach((id) => store.markDeleted(id));
  scheduleSync();
  render();
}

const trash = (id) => {
  change(id, { trashed: true, pinned: false });
  toast('메모를 휴지통으로 옮겼습니다.');
};

async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // https나 localhost가 아닌 주소 등 Clipboard API를 쓸 수 없는 경우
    const area = el('textarea', { value: text, readOnly: true });
    const focused = document.activeElement;
    (document.querySelector('dialog[open]') ?? document.body).append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    focused?.focus();
    return ok;
  }
}

function noteToMarkdown(note) {
  const title = note.title.trim();
  const items = note.items.filter((i) => i.text.trim()).map((i) =>
    `${'  '.repeat(i.indent ?? 0)}- [${i.done ? 'x' : ' '}] ${i.text.trim().replace(/@@/g, '\n')}`);
  return [title ? `# ${title}` : '', ...items].filter(Boolean).join('\n');
}

function duplicateNote(id) {
  const source = store.get(id)?.note;
  if (!source) return;
  const timestamp = Date.now();
  const duplicate = {
    ...structuredClone(source),
    pinned: false,
    archived: false,
    trashed: false,
    created: timestamp,
    updated: timestamp,
    order: timestamp,
  };
  const duplicateId = newId();
  if (!commit(duplicateId, duplicate)) return;
  category = duplicate.category;
  view = 'notes';
  query = '';
  $('#search').value = '';
  render();
  toast('메모를 복사해 새 메모를 만들었습니다.');
}

const checkedCount = (note) => note.items.filter((i) => i.done).length;

/** 체크한 줄을 지운 목록. 취소하면 null */
function withoutChecked(note) {
  if (!confirm(`체크한 ${checkedCount(note)}줄을 삭제할까요? 삭제한 줄은 복원할 수 없습니다.`)) return null;
  return note.items.filter((i) => !i.done);
}

/** 같은 구역(고정/기타) 안에서 위(-1) 또는 아래(+1)로 옮긴다. */
function move(ids, from, delta) {
  const list = ids.map((id) => store.get(id));
  if (list.some((r) => !r)) return render();
  // 순서 값이 겹치면 벌려 놓은 뒤 자리를 바꾼다.
  const orders = list.map((r) => r.note.order);
  for (let k = 1; k < orders.length; k++) orders[k] = Math.min(orders[k], orders[k - 1] - 1);
  const to = from + delta;
  [list[from], list[to]] = [list[to], list[from]];
  list.forEach((r, k) => {
    if (r.note.order !== orders[k]) commit(r.id, { ...r.note, order: orders[k] });
  });
  render();
  // 연속해서 누를 수 있게 포커스를 유지한다.
  const moved = document.querySelector(`[data-id="${CSS.escape(ids[from])}"]`);
  const same = moved?.querySelector(delta < 0 ? '.up' : '.down');
  (same?.disabled ? moved.querySelector(delta < 0 ? '.down' : '.up') : same)?.focus();
}

let titleDrag = null;
let suppressTitleClickUntil = 0;
document.addEventListener('click', (event) => {
  if (Date.now() < suppressTitleClickUntil && event.target.closest('.drag-handle')) {
    event.preventDefault(); event.stopImmediatePropagation();
  }
}, true);
function startTitleDrag(event, id) {
  if (!event.isPrimary || event.button !== 0 || event.target.closest('button')) return;
  cancelTitleDrag();
  event.currentTarget.setPointerCapture(event.pointerId);
  const drag = { id, pointerId: event.pointerId, x: event.clientX, y: event.clientY, lastY: event.clientY, scrolling: false, ready: false, active: false, target: null, timer: null };
  drag.timer = setTimeout(() => { drag.ready = true; }, 500);
  titleDrag = drag;
}

window.addEventListener('pointermove', (event) => {
  if (event.pointerId !== titleDrag?.pointerId) return;
  const distance = Math.hypot(event.clientX - titleDrag.x, event.clientY - titleDrag.y);
  if (titleDrag.scrolling || (!titleDrag.ready && distance > 6)) {
    clearTimeout(titleDrag.timer);
    titleDrag.scrolling = true;
    window.scrollBy(0, titleDrag.lastY - event.clientY);
    titleDrag.lastY = event.clientY;
    return;
  }
  if (!titleDrag.ready) {
    if (distance > 6) cancelTitleDrag();
    return;
  }
  if (!titleDrag.active && distance < 10) return;
  if (!titleDrag.active) {
    titleDrag.active = true;
    document.querySelector(`[data-id="${CSS.escape(titleDrag.id)}"]`)?.classList.add('dragging');
  }
  const under = document.elementFromPoint(event.clientX, event.clientY);
  const category = under?.closest('#category-tabs [data-category]');
  const cardTarget = under?.closest('.card[data-id]');
  document.querySelectorAll('.drop-target').forEach((node) => node.classList.remove('drop-target'));
  titleDrag.target = category ? { type: 'category', value: category.dataset.category }
    : cardTarget && cardTarget.dataset.id !== titleDrag.id ? { type: 'card', value: cardTarget.dataset.id, after: event.clientY > cardTarget.getBoundingClientRect().top + cardTarget.offsetHeight / 2 } : null;
  if (titleDrag.target) (category ?? cardTarget)?.classList.add('drop-target');
  event.preventDefault();
});

function cancelTitleDrag() {
  if (!titleDrag) return;
  clearTimeout(titleDrag.timer);
  titleDrag = null;
  document.querySelectorAll('.dragging, .drop-target').forEach((node) => node.classList.remove('dragging', 'drop-target'));
}

function finishTitleDrag(event) {
  if (event.pointerId !== titleDrag?.pointerId) return;
  const drag = titleDrag;
  if (drag.scrolling || drag.ready) suppressTitleClickUntil = Date.now() + 400;
  cancelTitleDrag();
  if (!drag.active || !drag.target) return;
  const record = store.get(drag.id);
  if (!record) return;
  if (drag.target.type === 'category') {
    if (record.note.category !== drag.target.value) {
      commit(record.id, { ...record.note, category: drag.target.value, order: Date.now() });
      render();
      const targetTab = document.querySelector(`#category-tabs [data-category="${CSS.escape(drag.target.value)}"]`);
      targetTab?.classList.remove('move-notice');
      void targetTab?.offsetWidth;
      targetTab?.classList.add('move-notice');
      setTimeout(() => targetTab?.classList.remove('move-notice'), 1200);
      toast('노트를 이동했습니다.');
    }
    return;
  }
  const target = store.get(drag.target.value);
  if (!target || target.note.category !== record.note.category || target.note.archived !== record.note.archived || target.note.trashed !== record.note.trashed || target.note.pinned !== record.note.pinned) return;
  const ids = store.all().filter((r) => !r.deleted && r.note.category === category && r.note.archived === (view === 'archive') && r.note.trashed === (view === 'trash') && r.note.pinned === record.note.pinned).sort((a, b) => b.note.order - a.note.order).map((r) => r.id);
  const from = ids.indexOf(record.id);
  const targetIndex = ids.indexOf(target.id);
  if (from < 0 || targetIndex < 0) return;
  ids.splice(from, 1);
  const insertionIndex = ids.indexOf(target.id) + (drag.target.after ? 1 : 0);
  ids.splice(insertionIndex, 0, record.id);
  ids.forEach((id, index) => {
    const item = store.get(id);
    const order = ids.length - index;
    if (item.note.order !== order) commit(id, { ...item.note, order });
  });
  render();
}
window.addEventListener('pointerup', finishTitleDrag);
window.addEventListener('pointercancel', cancelTitleDrag);
window.addEventListener('blur', cancelTitleDrag);

function indentButtons(level, shift) {
  const make = (delta, mark, label, className) => button(mark, () => shift(delta), {
    className, ariaLabel: label, title: label,
    disabled: delta < 0 ? level <= 0 : level >= MAX_INDENT,
  });
  return el('span', { className: 'indent' },
    make(-1, '◀', '내어쓰기', 'out'), make(1, '▶', '들여쓰기', 'in'));
}

const setIndent = (row, level) => row.style.setProperty('--indent', level);

function shiftCardLine(id, index, delta) {
  const note = store.get(id)?.note;
  if (!note?.items[index]) return render();
  change(id, {
    items: note.items.map((it, j) => (j === index ? { ...it, indent: (it.indent ?? 0) + delta } : it)),
  });
  // 연속해서 누를 수 있게 포커스를 유지한다.
  const group = document.querySelector(`[data-id="${CSS.escape(id)}"] li[data-index="${index}"] .indent`);
  const same = group?.querySelector(delta < 0 ? '.out' : '.in');
  (same?.disabled ? group.querySelector(delta < 0 ? '.in' : '.out') : same)?.focus();
}

/* ---------- 목록 ---------- */

const button = (label, onclick, extra = {}) =>
  el('button', {
    type: 'button', textContent: label, ...extra,
    onclick: (e) => { e.stopPropagation(); onclick(e); },
  });

function linkifiedText(text) {
  const parts = String(text).replace(/@@/g, '\n').split(/(https?:\/\/[^\s<]+)/g);
  return parts.map((part) => {
    if (!/^https?:\/\//i.test(part)) return document.createTextNode(part);
    const a = el('a', { href: part, textContent: part, target: '_blank', rel: 'noopener noreferrer' });
    a.onclick = (e) => e.stopPropagation();
    return a;
  });
}

function card({ id, note }, folded, ids, index) {
  const content = [];
  const lines = note.items.map((item, i) => ({ item, i }));
  if (lines.length) {
    const hasChildren = (position) => {
      const level = lines[position].item.indent ?? 0;
      for (let j = position + 1; j < lines.length; j++) {
        const nextLevel = lines[j].item.indent ?? 0;
        if (nextLevel <= level) return false;
        return true;
      }
      return false;
    };
    const hiddenByParent = (position) => {
      let level = lines[position].item.indent ?? 0;
      for (let j = position - 1; j >= 0; j--) {
        const parentLevel = lines[j].item.indent ?? 0;
        if (parentLevel < level) {
          if (isItemFolded(id, lines[j].i)) return true;
          level = parentLevel;
        }
      }
      return false;
    };
    const visibleLines = lines.filter((_, position) => !hiddenByParent(position));
    content.push(el('ul', {}, ...visibleLines.map(({ item, i }) => {
      const position = lines.findIndex((line) => line.i === i);
      const collapsible = hasChildren(position);
      const foldButton = collapsible && !note.trashed
        ? button(isItemFolded(id, i) ? '▸' : '▾', () => { toggleItemFold(id, i); render(); }, { className: 'item-fold', ariaLabel: 'Toggle child items' })
        : el('span', { className: 'item-fold spacer', ariaHidden: 'true' });
      const box = el('input', {
        type: 'checkbox', checked: item.done, disabled: note.trashed, ariaLabel: item.text.trim() || '빈 항목',
        onclick: (e) => e.stopPropagation(),
        onchange: () => change(id, {
          items: note.items.map((it, j) => (j === i ? { ...it, done: box.checked } : it)),
        }),
      });
      const label = el('span', {}, ...styledNodes(item.text, item.runs, linkifiedText));
      const row = el('li', { className: item.done ? 'done' : '' }, foldButton, box, label);
      row.dataset.index = i;
      setIndent(row, item.indent);
      return row;
    })));
  }
  if (!content.length) content.push(el('p', { className: 'muted', textContent: '빈 노트' }));

  const actions = note.trashed
    ? [
      button('복원', () => change(id, { trashed: false })),
      button('영구 삭제', () => confirm('이 노트를 영구 삭제할까요?') && destroy([id])),
    ]
    : [
      button(note.pinned ? '고정 해제' : '고정', () => change(id, { pinned: !note.pinned, archived: false })),
      button(note.archived ? '보관 해제' : '보관', () => change(id, { archived: !note.archived, pinned: false })),
      button('복사', async () => {
        const copied = await writeClipboard(toText(note));
        toast(copied ? '복사되었습니다.' : '복사에 실패했습니다.', 3000);
      }),
      button('삭제', () => trash(id)),
      checkedCount(note) > 0 && button('체크 삭제', () => {
        const latest = store.get(id)?.note;
        const items = latest && withoutChecked(latest);
        if (items) change(id, { items });
      }),
    ];

  // 제목이 없으면 첫 줄을 접었을 때의 제목으로 보여 준다.
  const firstTextLine = lines.find(({ item }) => item.text.trim());
  const firstLine = firstTextLine?.item.text;
  const heading = el('h3', {
    textContent: note.title || firstLine || '빈 노트',
    className: note.title ? '' : 'untitled',
  });
  if (note.title) heading.replaceChildren(...styledNodes(note.title, note.titleRuns, linkifiedText));
  else if (firstTextLine) heading.replaceChildren(...styledNodes(firstLine, firstTextLine.item.runs, linkifiedText));
  const body = el('div', { className: 'body' }, ...content);
  const toggle = button('', () => {
    const next = !node.classList.contains('folded');
    store.setFolded([id], next);
    if (query.trim()) return render();
    showFold(next);
    updateFoldAll();
  }, { className: 'fold' });
  const head = el('div', { className: 'head drag-handle' }, toggle, heading,
    // 휴지통과 검색 결과에서는 순서를 바꾸지 않는다.
    !note.trashed && !query.trim() && el('div', { className: 'move' },
      button('▲', () => move(ids, index, -1), { className: 'up', ariaLabel: '위로', title: '위로', disabled: index === 0 }),
      button('▼', () => move(ids, index, 1), { className: 'down', ariaLabel: '아래로', title: '아래로', disabled: index === ids.length - 1 })));
  head.addEventListener('pointerdown', (event) => startTitleDrag(event, id));
  const showFold = (value) => {
    node.classList.toggle('folded', value);
    toggle.textContent = value ? '▸' : '▾';
    toggle.ariaLabel = value ? '펼치기' : '접기';
    toggle.ariaExpanded = String(!value);
  };
  const node = el('article', { className: 'card', tabIndex: 0 },
    head, body, el('footer', { className: 'card-actions' }, ...actions.filter(Boolean)));
  // 검색 중에는 일치하는 내용이 보이도록 펼친다.
  showFold(folded && !query.trim());
  toggle.hidden = !!query.trim();
  node.dataset.id = id;
  node.dataset.color = note.color;
  if (!note.trashed) {
    node.onclick = () => openEditor(id);
    node.onkeydown = (e) => { if (e.key === 'Enter' && e.target === node) { e.preventDefault(); openEditor(id); } };
  }
  return node;
}

let visibleIds = [];

function updateFoldAll() {
  const folded = store.folded();
  const b = $('#fold-all');
  b.hidden = !visibleIds.length || !!query.trim();
  b.textContent = visibleIds.every((id) => folded.has(id)) ? '모두 펼치기' : '모두 접기';
}

function render() {
  store.ensureCategories();
  if (!CATEGORIES.includes(category)) category = CATEGORIES[0];
  const tabs = $('#category-tabs');
  const categories = store.categoryState().categories;
  const signature = JSON.stringify(categories);
  if (tabs.dataset.signature !== signature) {
    tabs.replaceChildren(...categories.map(c => {
      const tab = el('button', { type: 'button', textContent: c.name });
      tab.dataset.category = c.id;
      return tab;
    }));
    tabs.dataset.signature = signature;
  }
  if (tabs.dataset.selected !== category) {
    const selected = [...tabs.children].find(tab => tab.dataset.category === category);
    if (selected) {
      const bounds = tabs.getBoundingClientRect();
      const item = selected.getBoundingClientRect();
      if (item.left < bounds.left) tabs.scrollLeft += item.left - bounds.left;
      else if (item.right > bounds.right) tabs.scrollLeft += item.right - bounds.right;
    }
    tabs.dataset.selected = category;
  }
  const q = query.trim().toLowerCase();
  const records = store.all()
    .filter((r) => !r.deleted)
    .filter(({ note: n }) => n.category === category)
    .filter(({ note: n }) => (view === 'trash' ? n.trashed : !n.trashed && n.archived === (view === 'archive')))
    .filter(({ note: n }) => !q || [n.title, ...n.items.map((i) => i.text)]
      .join('\n').toLowerCase().includes(q))
    .sort((a, b) => b.note.order - a.note.order || a.id.localeCompare(b.id));

  const pinned = records.filter((r) => r.note.pinned);
  const others = records.filter((r) => !r.note.pinned);
  const board = $('#board');
  board.replaceChildren();
  const folded = store.folded();
  const section = (title, list) => {
    if (!list.length) return;
    if (title) board.append(el('h2', { textContent: title }));
    board.append(el('div', { className: 'grid' }, ...list.map((r, i) =>
      card(r, folded.has(r.id), list.map((x) => x.id), i))));
  };
  section(pinned.length ? '고정됨' : '', pinned);
  section(pinned.length ? '기타' : '', others);
  if (!records.length) {
    const emptyMessages = { notes: '노트를 추가해 보세요', archive: '보관된 노트가 없습니다', trash: '휴지통이 비어 있습니다' };
    const message = q ? '검색 결과가 없습니다' : emptyMessages[view];
    const emptyView = el('div', { className: 'empty empty-with-icon' },
      el('p', { textContent: message }),
      !q && view === 'notes' && el('img', { className: 'app-icon', src: APP_ICON, alt: 'Folding Keep Memo 앱 아이콘' }));
    board.append(emptyView);
  }

  visibleIds = records.map((r) => r.id);
  updateFoldAll();
  $('#empty-trash').hidden = view !== 'trash' || !records.length || !!q;
  document.querySelectorAll('nav button[data-view]').forEach((b) =>
    b.setAttribute('aria-current', String(b.dataset.view === view)));
  document.querySelectorAll('#category-tabs button[data-category]').forEach((b) =>
    b.setAttribute('aria-current', String(b.dataset.category === category)));

}

/* ---------- 편집기 ---------- */

function openEditor(id) {
  const rec = id && store.get(id);
  editing = rec
    ? { id, note: structuredClone(rec.note), rev: rec.rev, isNew: false }
    : { id: newId(), note: { ...emptyNote(), category }, rev: 0, isNew: true };
  editorFocusIndex = 0;
  editorFocusTarget = 'item';
  drawEditor();
  $('#editor').showModal();
  if (editing.isNew) focusItem(0);
}

window.openWidgetNote = (id, index) => {
  const record = store.get(id);
  if (!record || record.deleted) return;
  if ($('#editor').open && editing?.id !== id) closeEditor();
  category = record.note.category;
  view = record.note.trashed ? 'trash' : record.note.archived ? 'archive' : 'notes';
  query = '';
  $('#search').value = '';
  render();
  if (!$('#editor').open) openEditor(id);
  $('#e-close').focus({ preventScroll: true });
};

function edited() {
  // Keep editor changes in memory until the user saves.
}

const grow = (area) => {
  area.style.height = 'auto';
  const mirror = area.closest('.has-format')?.querySelector('.format-mirror');
  area.style.height = Math.max(area.scrollHeight, mirror?.scrollHeight ?? 0) + 'px';
};

function focusItem(index, caret) {
  editorFocusIndex = index;
  const area = $('#e-items').children[index]?.querySelector('textarea');
  if (!area) return;
  area.focus();
  const at = caret ?? area.value.length;
  area.setSelectionRange(at, at);
  updateEditorIndentControls();
}

function updateEditorIndentControls() {
  const item = editing?.note.items[editorFocusIndex];
  const outdent = $('#e-outdent');
  const indent = $('#e-indent');
  const levelLabel = $('#e-indent-level');
  if (!item || !outdent || !indent) return;
  if (editorFocusTarget === 'title') {
    outdent.disabled = true;
    indent.disabled = true;
    levelLabel.textContent = '제목';
    return;
  }
  const level = item.indent ?? 0;
  outdent.disabled = level <= 0;
  indent.disabled = level >= MAX_INDENT;
  levelLabel.textContent = `${level} 단계`;
}

function formatTarget() {
  if (!editing) return null;
  const title = editorFocusTarget === 'title';
  const item = title ? editing.note : editing.note.items[editorFocusIndex];
  const field = title ? $('#e-title') : $('#e-items').children[editorFocusIndex]?.querySelector('textarea');
  if (!item || !field) return null;
  if (document.activeElement !== field) return null;
  const text = title ? item.title : item.text;
  const key = title ? 'titleRuns' : 'runs';
  const selected = field.selectionEnd > field.selectionStart;
  return { item, key, text, start: selected ? field.selectionStart : 0, end: selected ? field.selectionEnd : text.length, title };
}

function refreshTextFormat() {
  const target = formatTarget();
  const tools = $('#e-text-format');
  const style = target ? styleAt(target.item[target.key], target.start) : {};
  tools.querySelectorAll('[data-format]').forEach(btn => {
    const key = btn.dataset.format;
    btn.disabled = !target?.text.length;
    btn.setAttribute('aria-pressed', String(style[key] ?? (key === 'bold' && !!target?.title)));
  });
  tools.querySelectorAll('[data-size]').forEach(btn => {
    btn.disabled = !target?.text.length;
    if (btn.dataset.size === 'normal') btn.removeAttribute('aria-pressed');
    else btn.setAttribute('aria-pressed', String(style.size === btn.dataset.size));
  });
  $('#e-ink').disabled = !target?.text.length;
  $('#e-ink .ink-swatch').dataset.ink = style.color || 'default';
  if (!target) closeInkPicker();
}

function closeInkPicker() {
  $('#e-ink-options').hidden = true;
  $('#e-ink').setAttribute('aria-expanded', 'false');
}

function updateFormattedCaret(field) {
  const wrapper = field?.closest('.format-field');
  if (!wrapper) return;
  let caret = wrapper.querySelector('.format-caret');
  const mirror = wrapper.querySelector('.format-mirror');
  const hide = () => {
    wrapper.classList.remove('has-custom-caret');
    if (caret) caret.hidden = true;
  };
  if (!wrapper.classList.contains('has-format') || document.activeElement !== field ||
      field.selectionStart !== field.selectionEnd) return hide();
  const walker = document.createTreeWalker(mirror, NodeFilter.SHOW_TEXT);
  let node, last = null, offset = field.selectionStart;
  while ((node = walker.nextNode())) {
    last = node;
    if (offset < node.length) break;
    offset -= node.length;
  }
  if (!node && last) { node = last; offset = last.length; }
  if (!node) return hide();
  const range = document.createRange();
  range.setStart(node, Math.min(offset, node.length));
  range.collapse(true);
  const rect = range.getBoundingClientRect();
  const bounds = wrapper.getBoundingClientRect();
  if (!rect.height || rect.left < bounds.left || rect.left > bounds.right ||
      rect.bottom <= bounds.top || rect.top >= bounds.bottom) return hide();
  if (!caret) {
    caret = document.createElement('span');
    caret.className = 'format-caret';
    caret.setAttribute('aria-hidden', 'true');
    wrapper.append(caret);
  }
  caret.style.left = (rect.left - bounds.left) + 'px';
  caret.style.top = Math.max(0, rect.top - bounds.top) + 'px';
  caret.style.height = Math.min(rect.height, bounds.bottom - rect.top) + 'px';
  caret.hidden = false;
  wrapper.classList.add('has-custom-caret');
}

function bindFormattedTap(field) {
  let down = null;
  field.addEventListener('pointerdown', event => {
    down = { x: event.clientX, y: event.clientY, time: Date.now() };
  });
  field.addEventListener('pointerup', event => {
    const wrapper = field.closest('.format-field');
    const tap = down;
    down = null;
    if (!tap || !wrapper?.classList.contains('has-format') || Date.now() - tap.time > 400 ||
        Math.hypot(event.clientX - tap.x, event.clientY - tap.y) > 8) return;
    const mirror = wrapper.querySelector('.format-mirror');
    const fieldEvents = field.style.pointerEvents;
    mirror.style.pointerEvents = 'auto';
    mirror.style.zIndex = '3';
    field.style.pointerEvents = 'none';
    const hit = document.caretRangeFromPoint?.(event.clientX, event.clientY);
    let offset = null;
    if (hit && mirror.contains(hit.startContainer)) {
      const prefix = document.createRange();
      prefix.selectNodeContents(mirror);
      prefix.setEnd(hit.startContainer, hit.startOffset);
      offset = Math.min(field.value.length, prefix.toString().length);
    }
    field.style.pointerEvents = fieldEvents;
    mirror.style.pointerEvents = '';
    mirror.style.zIndex = '';
    if (offset !== null) requestAnimationFrame(() => {
      if (document.activeElement !== field || field.selectionStart !== field.selectionEnd) return;
      field.setSelectionRange(offset, offset);
      updateFormattedCaret(field);
    });
  });
}

function paintEditorField(field, text, runs) {
  const wrapper = field?.closest('.format-field');
  if (!wrapper) return;
  const mirror = wrapper.querySelector('.format-mirror');
  const visible = !!runs?.length && !!text;
  wrapper.classList.toggle('has-format', visible);
  wrapper.classList.toggle('size-h1', !!runs?.some(run => run.style.size === 'h1'));
  wrapper.classList.toggle('size-h2', !!runs?.some(run => run.style.size === 'h2'));
  mirror.replaceChildren(...(visible ? styledNodes(text, runs, value => [document.createTextNode(value)]) : []));
  if (visible && text.endsWith('\n')) mirror.append(document.createTextNode('\u200b'));
  mirror.scrollLeft = field.scrollLeft;
  mirror.scrollTop = field.scrollTop;
  if (field.isConnected && field.tagName === 'TEXTAREA') grow(field);
  updateFormattedCaret(field);
}

function paintFocusedField() {
  const title = editorFocusTarget === 'title';
  const field = title ? $('#e-title') : $('#e-items').children[editorFocusIndex]?.querySelector('textarea');
  const item = title ? editing?.note : editing?.note.items[editorFocusIndex];
  if (item) paintEditorField(field, title ? item.title : item.text, title ? item.titleRuns : item.runs);
}

function applyTextFormat(key, value) {
  const target = formatTarget();
  if (!target || target.start === target.end) return;
  target.item[target.key] = formatRange(target.item[target.key], target.text.length, target.start, target.end, key, value);
  edited();
  paintFocusedField();
  refreshTextFormat();
}

function setItemText(item, value) {
  item.runs = updateRuns(item.runs, item.text, value);
  item.text = value;
}

async function copyFocusedEditorContent() {
  if (!editing) return;
  const text = editorFocusTarget === 'title'
    ? noteToMarkdown(editing.note)
    : String(editing.note.items[editorFocusIndex]?.text ?? '').replace(/@@/g, '\n');
  if (!text.trim()) return;
  const ok = await writeClipboard(text);
  toast(ok ? '복사되었습니다.' : '복사에 실패했습니다.', 3000);
}

function shiftEditorItem(delta) {
  const item = editing?.note.items[editorFocusIndex];
  if (!item) return;
  const current = item.indent ?? 0;
  const next = Math.max(0, Math.min(MAX_INDENT, current + delta));
  if (next === current) return;
  const area = $('#e-items').children[editorFocusIndex]?.querySelector('textarea');
  const caret = area?.selectionStart;
  item.indent = next;
  edited();
  drawEditor(editorFocusIndex, caret);
}

function drawEditor(focusIndex, caret) {
  const { note } = editing;
  // 내용이 없어도 바로 입력할 수 있게 빈 줄을 하나 둔다.
  if (!note.items.length) note.items.push({ text: '', done: false, indent: 0 });
  $('#editor').dataset.color = note.color;
  $('#e-category').replaceChildren(...store.categoryState().categories.map(c => new Option(c.name, c.id)));
  $('#e-category').value = note.category || category;
  const color = COLORS.includes(note.color) ? note.color : 'default';
  const colorLabels = { default: '기본', red: '빨강', orange: '주황', yellow: '노랑', green: '초록', teal: '청록', blue: '파랑', purple: '보라', pink: '분홍', gray: '회색' };
  $('#e-color-preview').dataset.color = color;
  $('#e-color-trigger').setAttribute('aria-label', `메모 색상: ${colorLabels[color]}`);
  $('#e-color-options').querySelectorAll('[role="option"]').forEach((option) => {
    option.setAttribute('aria-selected', String(option.dataset.value === color));
  });
  $('#e-title').value = note.title;
  paintEditorField($('#e-title'), note.title, note.titleRuns);
  $('#e-items').replaceChildren(...note.items.map(itemRow));
  refreshTextFormat();
  requestAnimationFrame(() => $('#e-items').querySelectorAll('textarea').forEach(grow));
  updateEditorIndentControls();
  if (focusIndex !== undefined) focusItem(focusIndex, caret);
}

function itemRow(item, i) {
  const { note } = editing;
  const drop = (focus) => { note.items.splice(i, 1); edited(); drawEditor(focus); };
  const check = el('input', {
    type: 'checkbox', checked: item.done, ariaLabel: '완료',
    onchange: () => { item.done = check.checked; edited(); drawEditor(); },
  });
  // 여러 줄이 들어오면 줄마다 항목을 나눈다.
  const setLines = (value) => {
    const [first, ...rest] = value.split(/\r?\n/);
    setItemText(item, first);
    text.value = first;
    note.items.splice(i + 1, 0, ...rest.map((t) => ({ text: t, done: false, indent: item.indent })));
    edited();
    if (rest.length) setTimeout(() => editing?.note === note && drawEditor(i + rest.length));
    else grow(text);
  };
  const text = el('textarea', {
    rows: 1, value: item.text, ariaLabel: '항목 내용',
    oninput: () => {
      if (text.value.includes('\n')) return setLines(text.value);
      setItemText(item, text.value);
      edited();
      grow(text);
      paintEditorField(text, item.text, item.runs);
      refreshTextFormat();
    },
    onpaste: (e) => {
      const pasted = e.clipboardData.getData('text/plain');
      e.preventDefault();
      const normalizedPaste = pasted.replace(/\r\n?/g, '\n').replace(/\n/g, '@@');
      const start = text.selectionStart;
      const end = text.selectionEnd;
      setItemText(item, item.text.slice(0, start) + normalizedPaste + item.text.slice(end));
      text.value = item.text;
      text.setSelectionRange(start + normalizedPaste.length, start + normalizedPaste.length);
      edited();
      grow(text);
      paintEditorField(text, item.text, item.runs);
      refreshTextFormat();
    },
    onkeydown: (e) => {
      if (e.isComposing || e.keyCode === 229) return; // 한글 조합 중
      if (e.key === 'Enter') { // 커서 위치에서 줄 나누기
        e.preventDefault();
        const tail = item.text.slice(text.selectionEnd);
        item.text = item.text.slice(0, text.selectionStart);
        note.items.splice(i + 1, 0, { text: tail, done: false, indent: item.indent });
        edited();
        drawEditor(i + 1, 0);
      }
      if (e.key === 'Backspace' && !text.value && note.items.length > 1) { e.preventDefault(); drop(Math.max(0, i - 1)); }
    },
  });
  text.onfocus = () => { editorFocusTarget = 'item'; editorFocusIndex = i; updateEditorIndentControls(); refreshTextFormat(); };
  const field = el('div', { className: 'format-field' }, el('div', { className: 'format-mirror', ariaHidden: 'true' }), text);
  bindFormattedTap(text);
  paintEditorField(text, item.text, item.runs);
  text.addEventListener('scroll', () => {
    const mirror = field.querySelector('.format-mirror');
    mirror.scrollLeft = text.scrollLeft;
    mirror.scrollTop = text.scrollTop;
    updateFormattedCaret(text);
  });
  const row = el('li', { className: item.done ? 'done' : '' }, check, field);
  // Enter creates the next checklist item; Shift+Enter inserts a line break in this item.
  text.onkeydown = (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    const shiftPressed = e.shiftKey || e.getModifierState?.('Shift') === true;
    if (e.key === 'Enter' && shiftPressed) {
      e.preventDefault();
      const start = text.selectionStart;
      const end = text.selectionEnd;
      setItemText(item, item.text.slice(0, start) + '\n' + item.text.slice(end));
      text.value = item.text;
      text.setSelectionRange(start + 1, start + 1);
      edited();
      grow(text);
      paintEditorField(text, item.text, item.runs);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const start = text.selectionStart, end = text.selectionEnd;
      const tail = item.text.slice(end);
      const tailRuns = sliceRuns(item.runs, end, item.text.length);
      item.runs = sliceRuns(item.runs, 0, start);
      item.text = item.text.slice(0, start);
      note.items.splice(i + 1, 0, { text: tail, done: false, indent: item.indent, runs: tailRuns });
      edited();
      drawEditor(i + 1, 0);
      return;
    }
    if (e.key === 'Backspace' && !text.value && note.items.length > 1) {
      e.preventDefault();
      drop(Math.max(0, i - 1));
    }
  };
  // 입력 중인 키보드가 닫히지 않도록 전체를 다시 그리지 않는다.
  const shift = (delta) => {
    item.indent = (item.indent ?? 0) + delta;
    edited();
    setIndent(row, item.indent);
    const next = indentButtons(item.indent, shift);
    const focused = document.activeElement?.className;
    row.querySelector('.indent').replaceWith(next);
    grow(text);
    if (focused === 'out' || focused === 'in') {
      (next.querySelector(`.${focused}:enabled`) ?? next.querySelector('button:enabled'))?.focus();
    }
  };
  setIndent(row, item.indent ?? 0);
  const handle = el('button', { type: 'button', className: 'item-drag-handle', textContent: '::', ariaLabel: '상하 이동 및 좌우 들여쓰기 조절' });
  let destination = i;
  let dragStart = null;
  let dragAxis = null;
  let previewIndent = item.indent ?? 0;
  handle.onpointerdown = (event) => {
    if (event.button !== 0) return;
    event.preventDefault(); event.stopPropagation();
    destination = i;
    dragStart = { x: event.clientX, y: event.clientY, indent: item.indent ?? 0 };
    dragAxis = null;
    previewIndent = dragStart.indent;
    editorFocusTarget = 'item';
    editorFocusIndex = i;
    updateEditorIndentControls();
    refreshTextFormat();
    handle.setPointerCapture(event.pointerId);
    row.classList.add('item-dragging');
  };
  handle.onpointermove = (event) => {
    if (!dragStart || !handle.hasPointerCapture(event.pointerId)) return;
    const dx = event.clientX - dragStart.x;
    const dy = event.clientY - dragStart.y;
    if (!dragAxis) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 12) return;
      dragAxis = Math.abs(dx) > Math.abs(dy) ? 'horizontal' : 'vertical';
    }
    if (dragAxis === 'horizontal') {
      const steps = Math.trunc(dx / 24);
      previewIndent = Math.max(0, Math.min(MAX_INDENT, dragStart.indent + steps));
      setIndent(row, previewIndent);
      $('#e-indent-level').textContent = previewIndent + ' 단계';
      return;
    }
    const rows = [...$('#e-items').children];
    destination = rows.reduce((best, node, index) => {
      const rect = node.getBoundingClientRect();
      return Math.abs(event.clientY - (rect.top + rect.height / 2)) < best.distance
        ? { index, distance: Math.abs(event.clientY - (rect.top + rect.height / 2)) } : best;
    }, { index: i, distance: Infinity }).index;
    rows.forEach((node, index) => node.classList.toggle('item-drop-target', index === destination));
  };
  const endDrag = (event, apply) => {
    if (!row.classList.contains('item-dragging')) return;
    $('#e-items').querySelectorAll('li').forEach(node => node.classList.remove('item-dragging', 'item-drop-target'));
    if (dragAxis === 'horizontal') {
      const next = apply ? previewIndent : (dragStart?.indent ?? 0);
      setIndent(row, next);
      if (apply && next !== (item.indent ?? 0)) {
        item.indent = next;
        edited();
      }
      dragStart = null;
      updateEditorIndentControls();
      return;
    }
    dragStart = null;
    if (!apply || destination === i) return;
    const [moved] = note.items.splice(i, 1);
    note.items.splice(destination, 0, moved);
    editorFocusTarget = 'item'; editorFocusIndex = destination;
    edited(); drawEditor();
  };
  handle.onpointerup = event => endDrag(event, true);
  handle.onpointercancel = event => endDrag(event, false);
  handle.onlostpointercapture = event => endDrag(event, false);
  row.prepend(handle);
  row.append(button('×', () => drop(), { ariaLabel: '항목 삭제' }));
  return row;
}

function closeEditor() {
  if (!editing) return;
  editing = null;
  if ($('#editor').open) $('#editor').close();
  render();
}

function saveEditor() {
  if (!editing) return;
  const { id, note } = editing;
  const rec = commit(id, note);
  if (!rec) return;
  editing = null;
  if ($('#editor').open) $('#editor').close();
  render();
}

/** 동기화로 열려 있는 노트가 바뀌었으면 편집기에 반영한다. */
function refreshEditor() {
  if (!editing) return;
  const rec = store.get(editing.id);
  if (!rec) {
    if (editing.rev) { editing.isNew = false; closeEditor(); toast('다른 곳에서 삭제된 노트입니다.'); }
    return;
  }
  if (rec.deleted || rec.rev === editing.rev) return;
  editing.note = structuredClone(rec.note);
  editing.rev = rec.rev;
  drawEditor();
}

function bindEditor() {
  bindFormattedTap($('#e-title'));
  const formatTools = $('#e-text-format');
  const inkButton = $('#e-ink');
  const inkOptions = $('#e-ink-options');
  const inkLabels = { default: '기본색', red: '빨강', orange: '주황', green: '초록', teal: '청록', blue: '파랑', purple: '보라', pink: '분홍', gray: '회색' };
  // Keep the text field focused while using the formatting toolbar.
  formatTools.addEventListener('pointerdown', event => {
    if (event.target.closest('button')) event.preventDefault();
  });
  formatTools.addEventListener('mousedown', event => {
    if (event.target.closest('button')) event.preventDefault();
  });
  inkOptions.replaceChildren(...INKS.map(ink => {
    const option = button('', () => {
      applyTextFormat('color', ink);
      closeInkPicker();
    }, { className: 'ink-option', ariaLabel: inkLabels[ink], title: inkLabels[ink] });
    const swatch = el('span', { className: 'ink-swatch', ariaHidden: 'true' });
    swatch.dataset.ink = ink;
    option.append(swatch);
    return option;
  }));
  inkButton.onclick = () => {
    const open = inkOptions.hidden;
    inkOptions.hidden = !open;
    inkButton.setAttribute('aria-expanded', String(open));
  };
  document.addEventListener('pointerdown', event => {
    if (!event.target.closest('.ink-picker')) closeInkPicker();
  });
  formatTools.querySelectorAll('[data-format]').forEach(btn => {
    btn.addEventListener('mousedown', event => event.preventDefault());
    btn.onclick = () => {
      const target = formatTarget();
      if (!target) return;
      const key = btn.dataset.format;
      const current = styleAt(target.item[target.key], target.start)[key] ?? (key === 'bold' && target.title);
      applyTextFormat(key, !current);
    };
  });
  formatTools.querySelectorAll('[data-size]').forEach(btn => {
    btn.addEventListener('mousedown', event => event.preventDefault());
    btn.onclick = () => applyTextFormat('size', btn.dataset.size);
  });
  $('#editor').addEventListener('focusout', event => setTimeout(() => {
    updateFormattedCaret(event.target);
    refreshTextFormat();
  }, 0));
  $('#editor').addEventListener('focusin', event => updateFormattedCaret(event.target));
  $('#e-title').addEventListener('scroll', event => {
    event.target.closest('.format-field').querySelector('.format-mirror').scrollLeft = event.target.scrollLeft;
    updateFormattedCaret(event.target);
  });
  document.addEventListener('selectionchange', () => {
    if (editing && ($('#editor').contains(document.activeElement))) {
      refreshTextFormat();
      updateFormattedCaret(document.activeElement);
    }
  });
  $('#e-category').onchange = (e) => { editing.note.category = CATEGORIES.includes(e.target.value) ? e.target.value : category; edited(); render(); };
  const colorLabels = { default: '기본', red: '빨강', orange: '주황', yellow: '노랑', green: '초록', teal: '청록', blue: '파랑', purple: '보라', pink: '분홍', gray: '회색' };
  const colorOptions = $('#e-color-options');
  colorOptions.replaceChildren(...COLORS.map((color) => {
    const option = button('', () => {
      if (!editing) return;
      editing.note.color = color;
      $('#editor').dataset.color = color;
      $('#e-color-preview').dataset.color = color;
      $('#e-color-trigger').setAttribute('aria-label', `메모 색상: ${colorLabels[color]}`);
      $('#e-color-trigger').setAttribute('aria-expanded', 'false');
      colorOptions.hidden = true;
      colorOptions.querySelectorAll('[role="option"]').forEach((item) => {
        item.setAttribute('aria-selected', String(item.dataset.value === color));
      });
      edited();
    }, { className: 'color-choice', title: colorLabels[color] });
    option.dataset.value = color;
    option.setAttribute('role', 'option');
    option.setAttribute('aria-label', colorLabels[color]);
    option.setAttribute('aria-selected', 'false');
    const dot = el('span', { className: 'color-dot' });
    dot.dataset.color = color;
    option.append(dot);
    return option;
  }));
  $('#e-color-trigger').onclick = () => {
    const open = colorOptions.hidden;
    colorOptions.hidden = !open;
    $('#e-color-trigger').setAttribute('aria-expanded', String(open));
    if (open) {
      const triggerBounds = $('#e-color-trigger').getBoundingClientRect();
      const top = Math.max(8, Math.min(triggerBounds.bottom + 6, window.innerHeight - colorOptions.offsetHeight - 8));
      colorOptions.style.top = `${top}px`;
    }
  };
  $('#editor').addEventListener('click', (event) => {
    if (!event.target.closest('#e-color-picker')) {
      colorOptions.hidden = true;
      $('#e-color-trigger').setAttribute('aria-expanded', 'false');
    }
  });
  $('#editor').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      colorOptions.hidden = true;
      $('#e-color-trigger').setAttribute('aria-expanded', 'false');
    }
  });
  $('#e-title').onfocus = () => { editorFocusTarget = 'title'; updateEditorIndentControls(); refreshTextFormat(); };
  $('#e-title').oninput = (e) => {
    editing.note.titleRuns = updateRuns(editing.note.titleRuns, editing.note.title, e.target.value);
    editing.note.title = e.target.value;
    edited();
    paintFocusedField();
    refreshTextFormat();
  };
  $('#e-add').onclick = () => {
    editing.note.items.push({ text: '', done: false, indent: editing.note.items.at(-1)?.indent ?? 0 });
    edited();
    drawEditor(editing.note.items.length - 1);
  };
  $('#e-outdent').onclick = () => shiftEditorItem(-1);
  $('#e-indent').onclick = () => shiftEditorItem(1);
  $('#e-copy-focused').onclick = copyFocusedEditorContent;
  $('#e-close').onclick = closeEditor;
  $('#e-save').onclick = saveEditor;
  $('#editor').addEventListener('close', () => {
    if (!$('#editor').open) closeEditor();
  });
  $('#editor').addEventListener('cancel', (e) => e.preventDefault());
  $('#editor').addEventListener('click', (e) => { if (e.target === $('#editor')) e.preventDefault(); });
}

/* ---------- 동기화와 계정 ---------- */

let signingIn = false;
function status() {
  const connected = gdrive.hasToken();
  const authAvailable = !!CLIENT_ID;
  const pending = store.all().filter((r) => r.dirty).length;
  let text;
  if (!authAvailable) text = '로컬 전용';
  else if (syncing) text = '동기화 중…';
  else if (!connected) text = pending ? `연결 안 됨 · 미저장 ${pending}개` : '연결 안 됨';
  else if (!navigator.onLine) text = '오프라인';
  else text = pending ? `대기 ${pending}개` : 'Drive에 저장됨';
  if (authAvailable && !connected) text = 'Google 로그인 필요';
  $('#status').textContent = text;
  $('#status').title = user?.email ?? '';
  $('#login').hidden = connected;
  $('#login').disabled = signingIn;
  $('#login').textContent = signingIn ? '로그인 중…' : 'Google 로그인';
  $('#logout').hidden = !connected;
  $('#logout').disabled = syncing;
  $('#sync-indicator').hidden = !syncing;
}

function scheduleSync(delay = 900) {
  status();
  clearTimeout(syncTimer);
  if (syncing) {
    syncAgain = true;
    return;
  }
  if (!navigator.onLine || signingIn) return;
  if (!compareDrive && !store.all().some((record) => record.dirty)) return;
  if (!gdrive.hasToken()) return;
  syncTimer = setTimeout(() => {
    if (editing) return scheduleSync();
    runSync('upload', { automatic: true });
  }, delay);
}

/** 로그인한 계정이 이 브라우저의 노트 주인과 같은지 확인 */
async function checkAccount() {
  user = await gdrive.whoAmI();
  const owner = store.owner();
  if (owner && owner !== user.id) {
    const ok = confirm(`${user.email} 계정으로 연결할까요? 기기의 메모는 유지됩니다.`);
    if (!ok) { localStorage.removeItem(AUTO_LOGIN_KEY); gdrive.forgetToken(); user = null; return false; }
  }
  store.setOwner(user.id);
  localStorage.setItem(AUTO_LOGIN_KEY, '1');
  return true;
}

async function runSync(direction, { automatic = false } = {}) {
  if (automatic && $('#drive-backup-dialog').open) return;
  if (syncing) {
    if (automatic) syncAgain = true;
    return;
  }
  if (!gdrive.hasToken() || !navigator.onLine) {
    toast(!navigator.onLine ? '인터넷 연결을 확인해 주세요.' : 'Google 로그인을 다시 해 주세요.');
    return status();
  }
  if (editing) return toast('메모 편집창을 닫고 다시 시도해 주세요.');
  syncing = true;
  status();
  if (!automatic) toast(direction === 'upload' ? 'Drive에 저장 준비 중…' : 'Drive 백업을 확인하는 중…');
  try {
    await withLock('ck-sync', async () => {
      if (!user && !(await checkAccount())) return;
      if (direction === 'upload') {
        const count = store.all().filter((r) => !r.deleted && !r.note.trashed).length;
        if (!automatic && !confirm('휴지통을 제외한 기기 메모 ' + count + '개로 Drive를 덮어쓸까요?')) return;
        await upload(store, gdrive.drive, (records) => {
          render();
          const tabs = [...new Set(records.map(r => store.categoryName(r.note.category)))];
          alert('Drive에만 있는 메모 ' + records.length + '개를 이 기기의 휴지통에 보관했습니다.\n' +
            tabs.join('·') + ' 탭의 휴지통에서 복원할 수 있습니다.');
        });
        compareDrive = false;
        const visibleNotes = store.all().filter((r) => !r.deleted && !r.note.trashed && !r.note.archived);
        if (!visibleNotes.some((r) => r.note.category === category)) {
          category = visibleNotes[0]?.note.category ?? category;
          view = 'notes';
        }
        render();
        if (!automatic) toast('Drive에 메모 ' + count + '개를 저장했습니다.');
      } else {
        const result = await download(store, gdrive.drive, (count) =>
          confirm('Drive 메모 ' + count + '개로 현재 기기의 전체 메모를 덮어쓸까요?\n현재 기기에만 있는 메모는 사라집니다.'));
        if (!result) return;
        localStorage.removeItem(ITEM_FOLDED_KEY);
        const records = store.all().filter((r) => !r.deleted);
        query = '';
        $('#search').value = '';
        const first = records.find((r) => !r.note.trashed && !r.note.archived) ?? records[0];
        category = first?.note.category ?? category;
        view = first?.note.trashed ? 'trash' : first?.note.archived ? 'archive' : 'notes';
        render();
        toast('메모 ' + records.length + '개를 불러왔습니다.');
      }
    });
  } catch (e) {
    toast(e.message);
  } finally {
    syncing = false;
    status();
    if (syncAgain) {
      syncAgain = false;
      scheduleSync();
    }
  }
}

async function connectDrive(silent = false) {
  if (!CLIENT_ID) return toast('Google 연결을 위해 web/js/config.js에 웹 클라이언트 ID를 설정해 주세요.');
  if (signingIn || syncing || gdrive.hasToken()) return;
  signingIn = true;
  status();
  try {
    await gdrive.signIn(CLIENT_ID, silent);
    user = null;
    if (!(await checkAccount())) return;
    compareDrive = true;
  } catch (e) {
    gdrive.forgetToken();
    user = null;
    toast(e.message);
    return;
  } finally {
    signingIn = false;
    status();
  }
  scheduleSync(0);
}

function bindAccount() {
  $('#login').onclick = () => connectDrive();
  $('#logout').onclick = async () => {
    if (syncing) return toast('동기화가 끝난 뒤 다시 눌러 주세요.');
    if (!confirm('Google 계정 연결을 해제할까요? 기기의 메모는 유지됩니다.')) return;
    clearTimeout(syncTimer);
    localStorage.removeItem(AUTO_LOGIN_KEY);
    gdrive.revoke();
    // 다른 탭의 동기화가 끝난 뒤에 지운다.
    // Keep device notes when disconnecting.
    user = null;
    render();
    status();
  };
}

/* ---------- 내보내기와 불러오기 ---------- */

function markdownToNotes(text) {
  const chunks = text.replace(/^\uFEFF/, '').split(/^---\s*$/m).map((v) => v.trim()).filter(Boolean);
  return chunks.map((chunk) => {
    const lines = chunk.split(/\r?\n/);
    const titleIndex = lines.findIndex((line) => /^#\s+/.test(line.trim()));
    const title = titleIndex >= 0 ? lines[titleIndex].trim().replace(/^#\s+/, '') : '';
    const categoryMatch = /<!--\s*(?:folding-keep-memo|simple-keep)-category:\s*([a-zA-Z0-9_-]+)\s*-->/i.exec(chunk);
    const noteCategory = categoryMatch?.[1] ?? 'other';
    const items = lines.slice(titleIndex >= 0 ? titleIndex + 1 : 0)
      .map((line) => /^(\s*)[-*]\s+\[([ xX])\]\s+(.*)$/.exec(line))
      .filter(Boolean)
      .map((m) => ({ text: m[3].trim(), done: m[2].toLowerCase() === 'x', indent: Math.min(4, Math.floor(m[1].length / 2)) }));
    const metadata = lines.slice(0, Math.max(0, titleIndex));
    const trashed = metadata.some((line) => /^<!-- folding-keep(?:-memo)?-trashed: true -->$/.test(line));
    const archived = metadata.some((line) => /^<!-- folding-keep(?:-memo)?-archived: true -->$/.test(line));
    return { ...emptyNote(), category: noteCategory, title, items, trashed, archived };
  });
}

async function importFile(file) {
  try {
    const text = await file.text();
    const importText = /\.(md|markdown)$/i.test(file.name)
      ? JSON.stringify(markdownToNotes(text))
      : text;
    // Drive의 최신 메모를 먼저 받아 와야 같은 메모를 정확히 찾을 수 있다.

    const plan = planImport(store, importText);
    const lines = [
      '같은 메모는 무조건 파일 내용으로 덮어씁니다. 덮어쓴 내용은 복원할 수 없습니다.',
      '',
      `덮어쓰기 ${plan.overwrite.length}개 · 새로 추가 ${plan.add.length}개`,
    ];
    if (plan.invalid) lines.push(`잘못된 항목 ${plan.invalid}개는 제외합니다.`);
    if (CLIENT_ID && !gdrive.hasToken()) {
      lines.push('', 'Drive에 연결되어 있지 않아 이 브라우저의 메모와만 비교합니다.');
    }
    lines.push('', '불러올까요?');
    if (!confirm(lines.join('\n'))) return;
    // 확인하는 사이 바뀌었을 수 있으므로 잠금 안에서 다시 계산한다.
    const done = await withLock('ck-sync', () => {
      const latest = planImport(store, importText);
      applyImport(store, latest);
      return latest;
    });
    toast(`덮어쓰기 ${done.overwrite.length}개 · 새로 추가 ${done.add.length}개를 불러왔습니다.`);
  } catch (e) {
    toast(e.name === 'QuotaExceededError' ? '브라우저 저장 공간이 부족해 일부만 불러왔습니다.' : e.message);
  }
  render();
  scheduleSync();
}

function exportNotes() {
  const includeTrash = $('#backup-trash').checked;
  const notes = store.all().filter(r => !r.deleted && (includeTrash || !r.note.trashed))
    .map(({ id, note }) => ({ id, note }));
  const text = JSON.stringify({ version: 2, categoryState: store.categoryState(), notes }, null, 2);
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json;charset=utf-8' }));
  el('a', { href: url, download: 'folding-keep-backup.json' }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------- 시작 ---------- */

document.querySelectorAll('nav button[data-view]').forEach((b) => {
  b.onclick = () => { view = b.dataset.view; render(); };
});
$('#category-tabs').onclick = event => {
  const tab = event.target.closest('[data-category]');
  if (!tab) return;
  category = tab.dataset.category;
  render();
};
bindCategoryManager({
  store, newId, notify: toast,
  onChange: resolve => {
    category = resolve(category);
    compareDrive = true;
    render();
    scheduleSync();
  },
});
$('#search').oninput = (e) => { query = e.target.value; render(); };
$('#clear-search').onclick = () => { $('#search').value = ''; query = ''; render(); $('#search').focus(); };
$('#new').onclick = () => openEditor();
async function runDriveTransfer(direction) {
  try {
    if (!gdrive.hasToken()) {
      if (signingIn) return toast('Google 로그인 진행 중입니다.');
      signingIn = true;
      status();
      await gdrive.signIn(CLIENT_ID);
      user = null;
      if (!(await checkAccount())) return;
    }
    await runSync(direction);
  } catch (e) {
    toast(e.message);
  } finally {
    signingIn = false;
    status();
  }
}

function openSettings() { $('#settings-dialog').showModal(); }
function closeSettings() { if ($('#settings-dialog').open) $('#settings-dialog').close(); }

async function showDriveBackups() {
  if (!gdrive.hasToken()) return alert('먼저 Google 로그인을 해 주세요.');
  if (syncing || signingIn || editing) return toast('작업이 끝난 뒤 다시 시도해 주세요.');
  const dialog = $('#drive-backup-dialog');
  const list = $('#drive-backup-list');
  list.replaceChildren(el('p', { textContent: '백업 목록을 불러오는 중…' }));
  dialog.showModal();
  clearTimeout(syncTimer);
  syncing = true;
  status();
  try {
    if (!(await checkAccount())) throw new Error('계정 연결이 취소되었습니다.');
    const folder = await gdrive.drive.findFolder();
    const backups = folder ? await gdrive.drive.listBackups(folder.id) : [];
    list.replaceChildren();
    if (!backups.length) list.append(el('p', { textContent: '백업 파일이 없습니다.' }));
    for (const file of backups) {
      const date = new Date(file.createdTime ?? file.modifiedTime);
      const label = Number.isNaN(date.getTime()) ? file.name : date.toLocaleString('ko-KR');
      const choice = el('button', { type: 'button', className: 'backup-choice', textContent: label, title: file.name });
      choice.onclick = async () => {
        if (syncing) return;
        if (!confirm('선택한 백업으로 기기의 전체 노트를 덮어쓸까요? 현재 기기에만 있는 노트는 삭제됩니다.')) return;
        syncing = true;
        status();
        list.querySelectorAll('button').forEach(b => { b.disabled = true; });
        try {
          const restored = await withLock('ck-sync', () => download(store, gdrive.drive, () => true, file.id));
          if (!restored) return;
          compareDrive = false;
          syncAgain = false;
          localStorage.removeItem(ITEM_FOLDED_KEY);
          query = '';
          $('#search').value = '';
          const first = store.all().find(r => !r.deleted && !r.note.trashed);
          category = first?.note.category ?? category;
          view = first?.note.archived ? 'archive' : 'notes';
          render();
          dialog.close();
          closeSettings();
          toast('선택한 Drive 백업을 복원했습니다.');
        } catch (e) {
          list.prepend(el('p', { textContent: e.message }));
        } finally {
          syncing = false;
          status();
          list.querySelectorAll('button').forEach(b => { b.disabled = false; });
        }
      };
      list.append(choice);
    }
  } catch (e) {
    list.replaceChildren(el('p', { textContent: e.message }));
  } finally {
    syncing = false;
    status();
  }
}

function bindSettings() {
  $('#settings-drive-restore').onclick = showDriveBackups;
  $('#backup-close').onclick = () => $('#drive-backup-dialog').close();
  $('#settings').onclick = openSettings;
  $('#settings-close').onclick = closeSettings;
  const themeLabels = { white: '화이트', yellow: '레몬', sky: '스카이 블루', mint: '민트', lavender: '라벤더', blush: '블러시 핑크', rose: '로즈', teal: '틸', slateblue: '슬레이트 블루', forest: '포레스트 그린', violet: '바이올렛', navy: '네이비', charcoal: '차콜', black: '블랙' };
  const themeOptions = $('#theme-options');
  themeOptions.querySelectorAll('.theme-option').forEach((option) => {
    option.textContent = themeLabels[option.dataset.themeValue];
  });
  const setThemeChoice = (theme, persist = false) => {
    const selected = applyTheme(theme);
    $('#theme-trigger-label').textContent = themeLabels[selected];
    themeOptions.querySelectorAll('.theme-option').forEach((option) => {
      option.setAttribute('aria-selected', String(option.dataset.themeValue === selected));
    });
    if (persist) localStorage.setItem(THEME_KEY, selected);
  };
  setThemeChoice(localStorage.getItem(THEME_KEY));
  $('#cycle-theme').onclick = () => {
    const current = THEME_IDS.indexOf(document.documentElement.dataset.theme);
    const next = THEME_IDS[(current + 1) % THEME_IDS.length];
    setThemeChoice(next, true);
    toast(themeLabels[next] + ' 테마', 1500);
  };
  $('#theme-trigger').onclick = () => {
    const open = themeOptions.hidden;
    themeOptions.hidden = !open;
    $('#theme-trigger').setAttribute('aria-expanded', String(open));
  };
  themeOptions.querySelectorAll('.theme-option').forEach((option) => {
    option.onclick = () => {
      setThemeChoice(option.dataset.themeValue, true);
      themeOptions.hidden = true;
      $('#theme-trigger').setAttribute('aria-expanded', 'false');
    };
  });
  $('#settings-dialog').addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !themeOptions.hidden) {
      themeOptions.hidden = true;
      $('#theme-trigger').setAttribute('aria-expanded', 'false');
      event.preventDefault();
    }
  });
  const backupTrash = $('#backup-trash');
  backupTrash.checked = localStorage.getItem('ck:backup-trash') !== 'false';
  backupTrash.onchange = () => localStorage.setItem('ck:backup-trash', String(backupTrash.checked));
  const backupLimit = $('#backup-limit');
  const savedBackupLimit = localStorage.getItem('ck:backup-limit');
  const validBackupLimits = ['5', '10', '20', '30', '50', '100'];
  backupLimit.value = savedBackupLimit === '3' ? '5' : validBackupLimits.includes(savedBackupLimit) ? savedBackupLimit : '5';
  localStorage.setItem('ck:backup-limit', backupLimit.value);
  backupLimit.onchange = () => localStorage.setItem('ck:backup-limit', backupLimit.value);
  $('#settings-dialog').addEventListener('click', (e) => {
    if (!e.target.closest('#theme-picker')) {
      themeOptions.hidden = true;
      $('#theme-trigger').setAttribute('aria-expanded', 'false');
    }
    if (e.target === $('#settings-dialog')) closeSettings();
  });
  $('#settings-export-local').onclick = () => { closeSettings(); exportNotes(); };
  $('#settings-import-local').onclick = () => { closeSettings(); $('#import-file').click(); };
}

function chooseTransfer(direction) {
  const label = direction === 'upload' ? '내보내기' : '불러오기';
  const dialog = $('#transfer-choice');
  $('#transfer-title').textContent = label;
  $('#transfer-local').textContent = '로컬 ' + label;
  $('#transfer-drive').textContent = '구글드라이브 ' + label;
  $('#transfer-local').onclick = () => {
    dialog.close();
    if (direction === 'upload') exportNotes();
    else $('#import-file').click();
  };
  $('#transfer-drive').onclick = async () => {
    dialog.close();
    try {
      if (!gdrive.hasToken()) {
        if (signingIn) return toast('Google 로그인 진행 중입니다.');
        signingIn = true;
        status();
        await gdrive.signIn(CLIENT_ID);
        user = null;
        if (!(await checkAccount())) return;
      }
      await runSync(direction);
    } catch (e) {
      toast(e.message);
    } finally {
      signingIn = false;
      status();
    }
  };
  dialog.showModal();
}
$('#import-file').onchange = (e) => {
  const [file] = e.target.files;
  e.target.value = ''; // 같은 파일을 다시 고를 수 있게
  if (file) importFile(file);
};
$('#fold-all').onclick = () => {
  const folded = store.folded();
  const shouldFold = !visibleIds.every((id) => folded.has(id));
  store.setFolded(visibleIds, shouldFold);

  const itemFolds = itemFoldedSet();
  visibleIds.forEach((id) => {
    const note = store.get(id)?.note;
    if (!note) return;
    note.items.forEach((item, index) => {
      const hasChildren = note.items[index + 1]?.indent > item.indent;
      const key = `${id}:${index}`;
      if (shouldFold && hasChildren) itemFolds.add(key);
      else itemFolds.delete(key);
    });
  });
  localStorage.setItem(ITEM_FOLDED_KEY, JSON.stringify([...itemFolds]));
  render();
};
$('#empty-trash').onclick = () => {
  const selectedCategory = category;
  const label = store.categoryName(selectedCategory);
  const ids = store.all()
    .filter((r) => !r.deleted && r.note.category === selectedCategory && r.note.trashed)
    .map((r) => r.id);
  if (!ids.length) return;
  if (confirm(`${label} 탭의 휴지통 메모 ${ids.length}개를 영구 삭제할까요? 다른 탭의 메모는 유지됩니다.`)) {
    destroy(ids);
  }
};

window.addEventListener('storage', (event) => {
  if (event.key === 'ck:categories') store.refreshCategories();
  if (event.key === THEME_KEY) {
    applyTheme(event.newValue);
    return;
  }
  refreshEditor();
  render();
  scheduleSync();
});
window.addEventListener('online', () => scheduleSync(0));
window.addEventListener('offline', status);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') scheduleSync();
  else status();
});

bindEditor();
bindAccount();
bindSettings();
render();
status();
scheduleSync(0);
if (CLIENT_ID) {
  gdrive.loadGis().catch((e) => toast(e.message));

}
