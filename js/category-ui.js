export function bindCategoryManager({ store, newId, onChange, notify }) {
  const $ = selector => document.querySelector(selector);
  const dialog = $('#category-dialog');
  const list = $('#category-list');
  let draft = [], moved = new Map();
  const button = (text, label, action) => {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = text;
    element.setAttribute('aria-label', label);
    element.onclick = action;
    return element;
  };
  function draw() {
    list.replaceChildren();
    draft.forEach((category, index) => {
      const row = document.createElement('div');
      row.className = 'category-row';
      const name = document.createElement('input');
      name.value = category.name;
      name.maxLength = 40;
      name.setAttribute('aria-label', '탭 이름');
      name.oninput = () => { category.name = name.value; };
      const up = button('▲', '위로', () => {
        [draft[index - 1], draft[index]] = [draft[index], draft[index - 1]];
        draw();
      });
      const down = button('▼', '아래로', () => {
        [draft[index + 1], draft[index]] = [draft[index], draft[index + 1]];
        draw();
      });
      up.disabled = index === 0;
      down.disabled = index === draft.length - 1;
      const remove = button('×', '탭 삭제', () => {
        list.querySelectorAll('.category-move').forEach(node => node.remove());
        const move = document.createElement('div');
        move.className = 'category-move';
        const label = document.createElement('span');
        label.textContent = '메모 이동 위치';
        const select = document.createElement('select');
        select.setAttribute('aria-label', '메모 이동 위치');
        draft.filter(c => c.id !== category.id).forEach(c => select.add(new Option(c.name || c.id, c.id)));
        move.append(label, select, button('삭제', '탭 삭제 확인', () => {
          moved.set(category.id, select.value);
          draft = draft.filter(c => c.id !== category.id);
          draw();
        }), button('취소', '삭제 취소', () => move.remove()));
        row.after(move);
      });
      remove.disabled = draft.length <= 1;
      row.append(name, up, down, remove);
      list.append(row);
    });
  }
  $('#manage-categories').onclick = () => {
    draft = store.categoryState().categories.map(c => ({ ...c }));
    moved = new Map();
    draw();
    dialog.showModal();
  };
  $('#category-close').onclick = () => dialog.close();
  $('#category-add').onclick = () => {
    draft.push({ id: newId(), name: '' });
    draw();
    list.lastElementChild?.querySelector('input')?.focus();
  };
  $('#category-save').onclick = () => {
    if (draft.some(c => !c.name.trim())) return notify('탭 이름을 입력해 주세요.');
    const categories = draft.map(c => ({ ...c, name: c.name.trim() }));
    const resolve = id => {
      const seen = new Set();
      while (moved.has(id) && !seen.has(id)) { seen.add(id); id = moved.get(id); }
      return id;
    };
    for (const record of store.all()) {
      const target = resolve(record.note.category);
      if (!record.deleted && target !== record.note.category) store.save(record.id, { ...record.note, category: target, updated: Date.now() });
    }
    const redirects = { ...store.categoryState().redirects };
    for (const [from] of moved) redirects[from] = resolve(from);
    store.setCategories(categories, Date.now(), redirects);
    dialog.close();
    onChange(resolve);
  };
}
