// Text styles use UTF-16 offsets, matching textarea selectionStart/selectionEnd.
export const INKS = ['default', 'red', 'orange', 'green', 'teal', 'blue', 'purple', 'pink', 'gray'];
const KEYS = ['bold', 'italic', 'underline'];

function cleanStyle(value = {}) {
  const style = {};
  for (const key of KEYS) if (typeof value?.[key] === 'boolean') style[key] = value[key];
  if (INKS.includes(value?.color) && value.color !== 'default') style.color = value.color;
  if (['h1', 'h2'].includes(value?.size)) style.size = value.size;
  return style;
}

export function cleanRuns(runs, length) {
  if (!Array.isArray(runs)) return [];
  let end = 0;
  const result = [];
  for (const run of runs) {
    if (!Number.isInteger(run?.start) || !Number.isInteger(run?.end)) continue;
    const start = Math.max(end, 0, run.start);
    const next = Math.min(length, run.end);
    const style = cleanStyle(run.style);
    if (next <= start || !Object.keys(style).length) continue;
    result.push({ start, end: next, style });
    end = next;
  }
  return result;
}

function segments(runs, length) {
  const result = [];
  let pos = 0;
  for (const run of cleanRuns(runs, length)) {
    if (pos < run.start) result.push({ start: pos, end: run.start, style: {} });
    result.push(run);
    pos = run.end;
  }
  if (pos < length) result.push({ start: pos, end: length, style: {} });
  return result;
}

function compact(parts) {
  const out = [];
  for (const part of parts) {
    const style = cleanStyle(part.style);
    if (part.end <= part.start || !Object.keys(style).length) continue;
    const last = out.at(-1);
    if (last?.end === part.start && JSON.stringify(last.style) === JSON.stringify(style)) last.end = part.end;
    else out.push({ ...part, style });
  }
  return out;
}

export function styleAt(runs, position) {
  return runs?.find(run => run.start <= position && position < run.end)?.style ?? {};
}

export function formatRange(runs, length, start, end, key, value) {
  const parts = [];
  for (const part of segments(runs, length)) {
    const a = Math.max(start, part.start), b = Math.min(end, part.end);
    if (a >= b) { parts.push(part); continue; }
    parts.push({ ...part, end: a }, { start: a, end: b, style: { ...part.style, [key]: value } }, { ...part, start: b });
  }
  return compact(parts);
}

// Keep styles attached to unchanged text during typing, paste and deletion.
export function updateRuns(runs, before, after) {
  let a = 0, tail = 0;
  while (a < before.length && a < after.length && before[a] === after[a]) a++;
  while (tail < before.length - a && tail < after.length - a && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const oldEnd = before.length - tail, delta = after.length - before.length;
  const parts = [];
  for (const run of cleanRuns(runs, before.length)) {
    if (run.start < a) parts.push({ ...run, end: Math.min(run.end, a) });
    if (run.end > oldEnd) parts.push({ ...run, start: Math.max(run.start, oldEnd) + delta, end: run.end + delta });
  }
  if (after.length > a + tail && a > 0) {
    const style = styleAt(runs, a - 1);
    if (Object.keys(style).length) parts.push({ start: a, end: after.length - tail, style });
  }
  return compact(parts.sort((x, y) => x.start - y.start));
}

export function sliceRuns(runs, start, end) {
  return compact((runs ?? []).map(run => ({ start: Math.max(start, run.start) - start, end: Math.min(end, run.end) - start, style: run.style })));
}

export function styledNodes(text, runs, renderText) {
  return segments(runs, text.length).flatMap(part => {
    const nodes = renderText(text.slice(part.start, part.end));
    if (!Object.keys(part.style).length) return nodes;
    const span = document.createElement('span');
    const { bold, italic, underline, color, size } = part.style;
    if (bold !== undefined) span.style.fontWeight = bold ? '700' : '400';
    if (italic !== undefined) span.style.fontStyle = italic ? 'italic' : 'normal';
    if (underline !== undefined) span.style.textDecoration = underline ? 'underline' : 'none';
    if (color) span.dataset.ink = color;
    if (size) span.style.fontSize = size === 'h1' ? '1.6em' : '1.3em';
    span.append(...nodes);
    return [span];
  });
}
