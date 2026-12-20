export const DEFAULT_CATEGORIES = [
  { id: 'personal', name: '개인' },
  { id: 'work', name: '업무' },
  { id: 'other', name: '기타' },
];

export function validCategoryId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id);
}

export function normalizeCategories(values) {
  const seen = new Set();
  const result = [];
  for (const value of Array.isArray(values) ? values : []) {
    if (!validCategoryId(value?.id) || seen.has(value.id) || typeof value.name !== 'string' || !value.name.trim()) continue;
    seen.add(value.id);
    result.push({ id: value.id, name: value.name.trim().slice(0, 40) });
  }
  return result.length ? result : DEFAULT_CATEGORIES.map(value => ({ ...value }));
}
