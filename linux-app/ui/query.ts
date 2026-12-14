// Port of SearchQueryOptions / ResultColumn from app/Sources/FindEverything/Presentation.swift.
const FILTER_KEYS = new Set(['name','ext','in','type','is','kind','size','dm','modified','sort','content','duration','channels','samplerate','width','height','favorites','fav','view','omit','learn','audio','video','image','case','word']);
const FAVORITES = new Set(['is:favorite','is:favorites','type:favorite','type:favorites']);

export function tokens(query: string): string[] {
  const result: string[] = [];
  let word = '', quoted = false, escaped = false, depth = 0;
  for (const c of query) {
    if (c === '"' && !escaped) quoted = !quoted;
    if (!quoted) { if (c === '(') depth++; if (c === ')') depth = Math.max(0, depth - 1); }
    if (/\s/.test(c) && !quoted && depth === 0) { if (word) { result.push(word); word = ''; } }
    else word += c;
    escaped = c === '\\' && !escaped;
  }
  if (word) result.push(word);
  return result;
}
export function value(key: string, query: string): string | undefined {
  const all = tokens(query).reverse();
  if (key === 'favorites') {
    for (const t of all) {
      const v = t.toLowerCase();
      if (FAVORITES.has(v)) return 'true';
      if (v.startsWith('favorites:') || v.startsWith('fav:')) return ['true','yes','1'].includes(v.split(':').pop()!) ? 'true' : 'false';
    }
    return undefined;
  }
  return all.find(t => t.toLowerCase().startsWith(key + ':'))?.slice(key.length + 1);
}
export function setting(key: string, next: string | undefined, query: string): string {
  const keys = key === 'type' ? ['type','is','kind'] : key === 'dm' ? ['dm','modified'] : [key];
  const parts = tokens(query).filter(t => {
    const v = t.toLowerCase();
    if (FAVORITES.has(v)) return key !== 'favorites';
    if (key === 'favorites' && v.startsWith('fav:')) return false;
    return !keys.some(k => v.startsWith(k + ':'));
  });
  if (next !== undefined) parts.push(key + ':' + next);
  return parts.join(' ');
}
export function replacingText(text: string, query: string): string {
  const filters = tokens(query).filter(t => t.startsWith('!') || (t.includes(':') && FILTER_KEYS.has(t.slice(0, t.indexOf(':')).toLowerCase())));
  return [...filters, text].join(' ');
}
export const quoted = (v: string) => JSON.stringify(v);
/** The scope has a saved path list but its fast lookup is missing or unfinished (e.g. preparation was interrupted). */
export const needsPreparation = (error: string) => /fe prepare --index|^Search exceeded \d+ seconds/.test(error);
export function unquoted(v: string | undefined): string {
  if (!v) return '';
  if (!v.startsWith('"')) return v;
  try { return JSON.parse(v); } catch { return v; }
}
export const restricting = (query: string, folder: string) => setting('in', quoted(folder.endsWith('/') ? folder : folder + '/'), query);
export function incompleteHint(query: string): string | undefined {
  let q = false, escaped = false, depth = 0;
  for (const c of query) {
    if (c === '"' && !escaped) q = !q;
    if (!q) { if (c === '(') depth++; if (c === ')') depth--; }
    escaped = c === '\\' && !escaped;
  }
  if (q) return 'Close the quote to apply this search';
  return depth > 0 ? 'Close ) to apply these filters' : undefined;
}
export function normalizedExtension(raw: string): string | undefined {
  let v = raw.trim().toLowerCase();
  if (v.startsWith('.')) v = v.slice(1);
  return v.length <= 64 && /^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(v) ? v : undefined;
}
export function extensionFilter(input: string): string | undefined {
  const parts = input.split(/[\s,;]+/).filter(Boolean);
  if (!parts.length || parts.length > 100) return undefined;
  const values: string[] = [];
  for (const part of parts) {
    const v = normalizedExtension(part);
    if (!v) return undefined;
    if (!values.includes(v)) values.push(v);
  }
  const joined = values.join(';');
  return joined.length <= 2048 ? joined : undefined;
}

export type Column = 'name' | 'path' | 'type' | 'size' | 'modified';
export const COLUMNS: Column[] = ['name','path','type','size','modified'];
export const columnTitle = (c: Column) => c[0].toUpperCase() + c.slice(1);
const KEYS: Record<Column, string[]> = { name: ['name'], path: ['in'], type: ['type','is','kind','ext'], size: ['size'], modified: ['dm','modified'] };
export const columnKey = (c: Column) => KEYS[c][0];
export const SORTS: Record<Column, [string, string][]> = {
  name: [['A → Z','name'],['Z → A','name-desc']],
  path: [['A → Z','path'],['Z → A','path-desc']],
  type: [['A → Z','type'],['Z → A','type-desc']],
  size: [['Smallest first','small'],['Largest first','big']],
  modified: [['Newest first','new'],['Oldest first','old']],
};
export const PRESETS: Partial<Record<Column, [string, string][]>> = {
  type: [['Audio','audio'],['Documents','doc'],['Code','code'],['Images','image'],['Videos','video'],['Archives','zip'],['Apps','app'],['Hidden','hidden']],
  size: [['Empty · 0 B','=0'],['Under 1 MB','<1m'],['1–10 MB','1m..10m'],['10–100 MB','10m..100m'],['Over 100 MB','>100m'],['Over 1 GB','>1g']],
  modified: [['Last 24 hours','today'],['Last 7 days','week'],['Last 31 days','month'],['Last year','year']],
};
export const nextSort = (c: Column, query: string) => value('sort', query) === SORTS[c][0][1] ? SORTS[c][1][1] : SORTS[c][0][1];
export const columnFilters = (c: Column, query: string) => tokens(query).filter(t => {
  const v = t.toLowerCase();
  if (c === 'type' && FAVORITES.has(v)) return false;
  return KEYS[c].some(k => v.startsWith(k + ':'));
});
export const columnSummary = (c: Column, query: string) => columnFilters(c, query).map(t => unquoted(t.slice(t.indexOf(':') + 1))).join(', ');
export const columnClear = (c: Column, query: string) => KEYS[c].reduce((q, k) => setting(k, undefined, q), query);

export interface ViewOptions { includeFileContents: boolean; hideSystem: boolean; hideGenerated: boolean; hideHidden: boolean; hideNoise: boolean; refreshSeconds: number; autoplayPreview: boolean; cacheMiB: number; keyboardHints: boolean }
export function effectiveQuery(o: ViewOptions, query: string, learning: boolean): string {
  let base = query;
  if (value('view', query) === undefined) {
    if (value('omit', query) !== undefined) base = query + ' view:smart';
    else {
      const kinds = [o.hideSystem && 'system', o.hideGenerated && 'generated', o.hideHidden && 'hidden', o.hideNoise && 'noise'].filter(Boolean);
      base = query + ' view:smart omit:' + (kinds.length ? kinds.join(';') : 'none');
    }
  }
  const scoped = value('match', query) === undefined ? base + (o.includeFileContents ? ' match:contents' : ' match:names') : base;
  return learning ? scoped : scoped + ' learn:off';
}

export function humanSize(v: number): string {
  const u = ['B','KB','MB','GB','TB'];
  let x = v, i = 0;
  while (x >= 1024 && i < u.length - 1) { x /= 1024; i++; }
  return i === 0 ? `${Math.round(x)} ${u[i]}` : `${x.toFixed(1)} ${u[i]}`;
}
export function relTime(ms: number, now = Date.now()): string {
  const s = (now - ms) / 1000;
  if (s < -60) return 'future';
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`;
  if (s < 31 * 86400) return `${Math.floor(s / (7 * 86400))}w`;
  return new Date(ms).toISOString().slice(0, 10);
}

/** Quick filter bar: label, query key, value. */
export const CHIPS: [string, string, string][] = [['Newest','sort','new'],['Today','dm','today'],['7 Days','dm','7d'],['Apps','type','app'],['Docs','type','doc'],['Images','type','image'],['Audio','type','audio'],['Video','type','video'],['Code','type','code'],['Archives','type','zip'],['Models','type','model'],['>100 MB','size','>100m'],['Largest','sort','big'],['Stale >90d','dm','>90d']];
