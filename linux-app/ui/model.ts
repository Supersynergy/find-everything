// Application state and actions; the Linux counterpart of `Model` in main.swift.
import { useLayoutEffect, useReducer } from 'preact/hooks';
import { backend, listen, type DesktopApp, type Env, type Stat } from './backend';
import * as Q from './query';
import { DEFAULT_THEME, isLegacyDefault, type ThemeSettings } from './theme';

export const PAGE = 200;
// The service drops requests older than the client's newest one, so every window needs its own id.
const CLIENT = 'linux-' + crypto.randomUUID().slice(0, 12);
export interface Item { path: string; name: string; size?: number; mtime?: number; dir?: boolean }
export interface ScopeInfo { name: string; paths: string[]; count?: number; stale: boolean; exists: boolean }
export interface SavedSearch { id: string; query: string; index: string }
export interface Display extends ThemeSettings { themeVersion?: number; hiddenFilters: string[]; appearance: 'system' | 'light' | 'dark'; compact: boolean; showPath: boolean; showType: boolean; showSize: boolean; showModified: boolean; showIcons: boolean; stripedRows: boolean; groupResults: boolean; habitRanking: boolean; rememberHistory: boolean; fontSize: number; debounceMs: number; nameColumnWidth: number; showQuickFilters: boolean; autoCatchUpMinutes: number }
export interface IndexProgress { phase: 'scan' | 'prepare' | 'complete'; files: number; bytesRead?: number; totalBytes?: number; paused: boolean }
export interface Dialog { title: string; message?: string; ok?: string; cancel?: string; danger?: boolean; checkbox?: string; rows?: [string, string][]; options?: { label: string; value: string }[]; done: (result: { ok: boolean; checked: boolean; choice?: string }) => void }
interface Reply { paths: string[]; properties?: { path: string; size?: number; mtime?: number; dir?: number }[]; coverage?: { matched: number | null; metadataUnknown?: number | null }; snapshotId?: string; warnings?: string[]; normalizedQuery?: string; provisional?: boolean; partial?: object; previous?: object; lookupUnavailable?: string; complete?: boolean; semantic?: boolean }
export interface Action { title: string; hint: string; run: () => void; needsItem?: boolean }

const DEFAULT_DISPLAY: Display = { ...DEFAULT_THEME, themeVersion: 2, hiddenFilters: [], appearance: 'system', compact: true, showPath: true, showType: true, showSize: true, showModified: true, showIcons: true, stripedRows: true, groupResults: false, habitRanking: true, rememberHistory: true, fontSize: 13, debounceMs: 0, nameColumnWidth: 240, showQuickFilters: true, autoCatchUpMinutes: 15 };
const DEFAULT_VIEW: Q.ViewOptions = { includeFileContents: false, hideSystem: false, hideGenerated: false, hideHidden: false, hideNoise: false, refreshSeconds: 5, autoplayPreview: false, cacheMiB: 32, keyboardHints: true };
export const SYSTEM_SCOPES = ['all', 'home', 'downloads', 'documents', 'applications'];
const BUILTIN = [...SYSTEM_SCOPES, 'custom'];
/** Broad built-in scopes hold whole projects; their document text means PDFs and Office files, not every source file. */
export function contentIndexArgs(scope: string, ocr: boolean): string[] {
  const kinds = SYSTEM_SCOPES.includes(scope) || scope === 'everything' ? 'documents' : 'all';
  return ['content', 'index', '--index', scope, '--max-files', '500', '--seconds', '30', '--json', '--kinds', kinds, ...(ocr ? ['--ocr', '--ocr-pages', '32'] : [])];
}
export const scopeLabel = (s: string) => s === 'all' ? 'All (/)' : BUILTIN.includes(s) ? s[0].toUpperCase() + s.slice(1) : s;
export const baseName = (p: string) => p.replace(/\/+$/, '').split('/').pop() || p;
export const dirName = (p: string) => p.replace(/\/+$/, '').replace(/\/[^/]*$/, '') || '/';
const TEXT_EXTS = new Set('md txt swift ts tsx js jsx json py sh zsh bash yml yaml xml csv log conf cfg ini toml html css rb go rs c h cpp java sql env plist gitignore editorconfig lock diff patch tex rtf desktop service'.split(' '));
export const isTextFile = (p: string) => TEXT_EXTS.has(p.split('.').pop()!.toLowerCase());
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

export class Model {
  env: Env = { home: '/', fe: '', feFound: true, tools: [], dataDir: '', session: '' };
  ready = false;
  display: Display = { ...DEFAULT_DISPLAY };
  view: Q.ViewOptions = { ...DEFAULT_VIEW };
  opening: Record<string, string> = {};
  openingNames: Record<string, string> = {};
  saved: SavedSearch[] = [];
  windowMode = true;
  showTaskbar = true;
  showDetail = false;
  autoUpdate = false;
  scope = 'home';

  query = '';
  total = 0;
  provisional = false;
  private confirmedEmpty = false;
  enter() {
    if (this.searching || this.indexing || this.hint) return;
    if (this.total) return this.openSelection();
    if (this.confirmedEmpty && !this.provisional && !this.error && !this.actionError && this.query.trim().length > 1) return this.searchWeb();
  }
  retrySearch() { this.error = undefined; this.search(true, this.provisional); }
  searching = false;
  pages = new Map<number, Item[]>();
  snapshot?: string;
  lastMs = 0;
  note = '';
  unknownProperties = 0;
  error?: string;
  actionError?: string;
  hint?: string;
  selected = 0;
  rows = new Set<number>([0]);
  anchor = 0;
  resultsFocused = false;
  scrollRequest = 0;
  queryRevision = 0;

  scopes: ScopeInfo[] = [];
  pins = new Set<string>();
  history: string[] = [];
  opens: Record<string, number> = {};
  private histPos = -1;
  private histDraft = '';
  private cleared = '';

  showOptions = false;
  settingsPage = 'Appearance';
  showStorage = false;
  showHelp = false;
  showAbout = false;
  showScopes = false;
  showSaved = false;
  showSortBar = false;
  columnFilter?: Q.Column;
  quickLook?: string[];
  quickIndex = 0;
  context?: { x: number; y: number; apps?: DesktopApp[] };
  dialog?: Dialog;
  actions?: { menu: 'root' | 'openWith' | 'scopes'; sel: number; filter: string };
  private openWithApps: DesktopApp[] = [];

  indexing = false;
  indexingStatus = 'Building index…';
  indexingTarget = '';
  progress?: IndexProgress;
  syncing = false;
  syncNote = '';
  liveNote = 'Checking automatic updates…';
  liveProblem?: string;
  private liveRevision?: string;
  exclusions: string[] = [];
  toast = '';
  private toastTimer?: number;

  private generation = 0;
  private fetching = new Set<number>();
  private debounce?: number;
  private catchUpTimer?: number;
  private pollTimer?: number;
  private polling = false;
  private retryRevision?: string;
  private retryAfter = 0;
  private lastCatchUp = Date.now();
  private cancelled = false;
  private listeners = new Set<() => void>();

  subscribe(f: () => void) { this.listeners.add(f); return () => { this.listeners.delete(f); }; }
  emit() { for (const f of this.listeners) f(); }
  set(patch: Partial<Model>) { Object.assign(this, patch); this.emit(); }

  async start() {
    try {
      this.env = await backend.env();
      await this.loadSettings();
      await listen('index-progress', line => { try { this.progress = JSON.parse(line); this.emit(); } catch { /* ignore partial line */ } });
      await listen('shown', () => this.focusSearch(true));
      await listen('tray', id => {
        if (id === 'catch-up') this.refreshScope(this.scope);
        if (id === 'add-folder') this.indexFolder();
        if (id === 'settings') this.set({ showOptions: true });
        if (id === 'mode') this.toggleWindowMode();
      });
      await backend.windowMode(!this.windowMode, this.showTaskbar);
      this.ready = true;
      this.emit();
      await this.present();
      if (!this.setupNeeded) {
        await this.loadPins();
        await this.loadIndexes();
        await backend.setLive(this.autoUpdate);
        document.addEventListener('visibilitychange', this.visibilityChanged);
        this.schedule();
        this.search();
      }
    } catch (e) { this.error = message(e); this.ready = true; this.emit(); await this.present(); }
    this.emit();
  }
  /** The window starts hidden: show it only once the search field exists and has focus, so nothing typed is lost. */
  private async present() {
    if (typeof document === 'undefined') return;
    for (let i = 0; i < 120 && !document.querySelector('#search'); i++) await new Promise(r => setTimeout(r, 16));
    document.querySelector<HTMLInputElement>('#search')?.focus();
    await backend.window('show').catch(() => {});
  }
  get setupNeeded() { const t = this.env.tools; return !this.env.feFound || !(t.includes('fd') || t.includes('fdfind')) || !t.includes('rg') || !t.includes('fzf'); }

  private async loadSettings() {
    const parse = async <T>(name: string, fallback: T): Promise<T> => { try { return JSON.parse(await backend.loadData(name) ?? '') as T; } catch { return fallback; } };
    const s = await parse<any>('ui-settings.json', {});
    this.display = { ...DEFAULT_DISPLAY, ...s.display };
    if (s.display?.themeVersion === undefined && isLegacyDefault(s.display ?? {})) this.display = { ...this.display, ...DEFAULT_THEME };
    this.view = { ...DEFAULT_VIEW, ...s.view };
    this.opening = s.opening ?? {};
    this.openingNames = s.openingNames ?? {};
    this.saved = s.saved ?? [];
    this.windowMode = s.windowMode ?? true;
    this.showTaskbar = s.showTaskbar ?? true;
    this.showDetail = s.showDetail ?? false;
    this.autoUpdate = s.autoUpdate ?? false;
    this.scope = s.scope ?? 'home';
    this.history = await parse<string[]>('history.json', []);
    this.opens = await parse<Record<string, number>>('opens.json', {});
  }
  persist() {
    const { display, view, opening, openingNames, saved, windowMode, showTaskbar, showDetail, autoUpdate, scope } = this;
    backend.saveData('ui-settings.json', JSON.stringify({ display, view, opening, openingNames, saved, windowMode, showTaskbar, showDetail, autoUpdate, scope })).catch(e => this.fail(message(e)));
    this.emit();
  }
  setDisplay(patch: Partial<Display>) {
    const before = this.display;
    this.display = { ...before, ...patch };
    this.persist();
    if (before.autoCatchUpMinutes !== this.display.autoCatchUpMinutes) this.schedule();
    if (before.habitRanking !== this.display.habitRanking) {
      backend.fe(['learn', this.display.habitRanking ? 'enable' : 'disable']).catch(e => this.fail(message(e))).finally(() => this.search(true));
    }
  }
  setView(patch: Partial<Q.ViewOptions>) {
    const before = Q.effectiveQuery(this.view, '', true);
    this.view = { ...this.view, ...patch };
    this.persist();
    if (before !== Q.effectiveQuery(this.view, '', true)) this.search(true);
    if (patch.refreshSeconds) this.schedule();
  }
  private visibilityChanged = () => {
    this.schedule();
    if (!document.hidden) void this.poll();
  };
  private schedule() {
    clearTimeout(this.catchUpTimer); clearInterval(this.pollTimer);
    if (document.hidden) return;
    this.scheduleCatchUp();
    if (this.autoUpdate) this.pollTimer = window.setInterval(() => this.poll(), Math.max(1, this.view.refreshSeconds || 5) * 1000);
  }
  private scheduleCatchUp(retry = false) {
    const interval = this.display.autoCatchUpMinutes * 60000;
    if (!(interval > 0) || document.hidden) return;
    this.catchUpTimer = window.setTimeout(async () => {
      if (document.hidden) return;
      if (this.indexing || this.syncing || this.searching || this.needsIndex) return this.scheduleCatchUp(true);
      this.lastCatchUp = Date.now();
      await this.catchUp(this.scope, true);
      clearTimeout(this.catchUpTimer);
      this.scheduleCatchUp();
    }, retry ? 30000 : Math.max(0, interval - (Date.now() - this.lastCatchUp)));
  }
  private async poll() {
    if (this.polling || (this.provisional && !this.error) || !this.autoUpdate || this.searching || this.indexing || document.hidden) return;
    const scope = this.scope, note = this.liveNote, problem = this.liveProblem, pins = this.pins;
    const active = () => this.autoUpdate && !document.hidden && this.scope === scope;
    this.polling = true;
    try {
      const u = await backend.api(`/v1/updates?index=${encodeURIComponent(scope)}`);
      if (!active()) return;
      // The service revision does not include pins edited in another window.
      await this.loadPins();
      if (!active()) return;
      this.liveProblem = u.problem ?? undefined;
      this.liveNote = u.watching ? (u.pending > 0 ? 'Updating changed file properties…' : 'Automatic updates active') : 'Automatic updates unavailable; reopen the app to retry';
      const revision = scope + u.revision;
      if (this.liveRevision === undefined) this.liveRevision = revision;
      if (this.liveRevision !== revision) this.confirmedEmpty = false;
      if (this.liveRevision !== revision && !this.searching && !this.indexing && !this.needsIndex) {
        if (revision !== this.retryRevision || Date.now() >= this.retryAfter) {
          clearTimeout(this.debounce);
          this.fetching.clear();
          await this.runSearch(++this.generation, true, revision);
          return;
        }
        this.liveNote = note;
      }
    } catch (e) {
      if (!active()) return;
      this.liveNote = 'Automatic updates unavailable: ' + message(e);
    } finally { this.polling = false; }
    if (note !== this.liveNote || problem !== this.liveProblem || pins.size !== this.pins.size || [...pins].some(p => !this.pins.has(p))) this.emit();
  }
  setAutoUpdate(on: boolean) {
    this.autoUpdate = on;
    this.schedule();
    this.liveNote = on ? 'Starting automatic updates…' : 'Automatic updates paused';
    this.persist();
    backend.setLive(on).catch(e => this.fail(message(e)));
  }

  // ---------- scopes ----------
  get indexed() { return this.scopes.filter(s => s.exists).map(s => s.name); }
  get needsIndex() { return this.scopes.length > 0 && !this.indexed.includes(this.scope); }
  get savedScopes() { return this.scopes.map(s => s.name).filter(n => !BUILTIN.includes(n)); }
  get availableScopes() { return [...BUILTIN.filter(s => s !== 'custom'), ...this.savedScopes]; }
  info(name: string) { return this.scopes.find(s => s.name === name); }
  async loadIndexes() {
    try {
      this.scopes = await backend.feJson<ScopeInfo[]>(['indexes', '--json']);
      const existing = this.indexed;
      if (!existing.includes(this.scope) && existing.length) this.scope = existing.includes('everything') ? 'everything' : existing[0];
      this.error = undefined;
    } catch (e) { this.error = message(e); }
    this.emit();
  }
  selectScope(s: string) { this.scope = s; this.showScopes = false; this.persist(); this.search(true); }
  cycleScope(d: number) { const all = this.availableScopes; this.selectScope(all[(all.indexOf(this.scope) + d + all.length) % all.length]); }

  // ---------- search ----------
  get includesContents() { const m = Q.value('match', this.query)?.toLowerCase(); return m && ['names', 'paths', 'contents'].includes(m) ? m === 'contents' : this.view.includeFileContents; }
  setIncludeContents(on: boolean) {
    if (Q.value('match', this.query) !== undefined) this.query = Q.setting('match', undefined, this.query);
    this.view = { ...this.view, includeFileContents: on };
    this.persist(); this.search(true); this.focusSearch();
  }
  setQuery(q: string) { if (q === this.query) return; this.query = q; if (this.history[this.histPos] !== q.trim()) this.histPos = -1; this.search(); this.emit(); }
  replaceQuery(q: string) { this.query = q; this.queryRevision++; this.search(true); this.emit(); }
  setOption(key: string, v: string | undefined) { this.replaceQuery(Q.setting(key, v, this.query)); }
  clearQuery() { if (this.query) { this.cleared = this.query; this.histPos = -1; this.replaceQuery(''); } this.focusSearch(); }
  restoreCleared() { if (this.query || !this.cleared) return false; const q = this.cleared; this.cleared = ''; this.replaceQuery(q); return true; }
  historyMove(d: 1 | -1) {
    if (d === 1) { if (this.histPos === -1) { if (!this.history.length) return; this.histDraft = this.query; } if (this.histPos < this.history.length - 1) this.histPos++; }
    else { if (this.histPos < 0) return; this.histPos--; }
    const pos = this.histPos;
    this.replaceQuery(pos === -1 ? this.histDraft : this.history[pos]);
    this.histPos = pos;
  }
  private remember(q: string) {
    const t = q.trim();
    if (!this.display.rememberHistory || t.length < 2) return;
    this.history = [t, ...this.history.filter(h => h !== t)].slice(0, 30);
    backend.saveData('history.json', JSON.stringify(this.history));
  }

  search(force = false, preserve = false) {
    clearTimeout(this.debounce);
    const generation = ++this.generation;
    this.fetching.clear();
    this.confirmedEmpty = false;
    if (!preserve) {
      this.provisional = false; this.error = undefined;
      this.pages.clear(); this.total = 0; this.rows.clear(); this.snapshot = undefined;
    }
    this.hint = Q.incompleteHint(this.query);
    if (this.indexing && !preserve) { this.emit(); return; }
    if (this.hint) { this.searching = true; this.emit(); return; }
    if (!preserve) { this.searching = true; this.queryChanged = true; }
    this.debounce = window.setTimeout(() => this.runSearch(generation, preserve), force ? 0 : this.display.debounceMs);
    this.emit();
  }
  private route(query: string, offset: number, generation: number, preview = false) {
    const p = new URLSearchParams({ q: Q.effectiveQuery(this.view, query, this.display.habitRanking), index: this.scope, limit: String(PAGE), offset: String(offset), client: CLIENT, generation: String(generation) });
    if (preview) p.set('phase', 'preview');
    return '/v1/search?' + p;
  }
  private items(reply: Reply): Item[] {
    const props = new Map((reply.properties ?? []).map(p => [p.path, p]));
    return reply.paths.map(path => { const p = props.get(path); return { path, name: baseName(path), size: p?.size ?? undefined, mtime: p?.mtime ?? undefined, dir: p?.dir == null ? undefined : p.dir === 1 }; });
  }
  private async hydrate(offset: number, generation: number) {
    const page = this.pages.get(offset);
    const missing = page?.filter(i => i.size === undefined || i.dir === undefined) ?? [];
    if (!missing.length) return;
    const stats = new Map((await backend.stat(missing.map(i => i.path))).map(s => [s.path, s]));
    if (generation !== this.generation) return;
    for (const item of missing) { const s = stats.get(item.path); if (s?.exists) { item.size ??= s.size; item.mtime ??= s.mtime; item.dir ??= s.dir; } }
    this.emit();
  }
  private async runSearch(generation: number, preserve: boolean, revision?: string) {
    const started = performance.now();
    this.confirmedEmpty = false;
    const text = this.query.trim();
    try {
      if (/^[~/]/.test(text)) {
        const expanded = text.replace(/^~/, this.env.home);
        const [s] = await backend.stat([expanded]);
        if (s.exists) {
          if (generation !== this.generation) return;
          this.pages = new Map([[0, [{ path: expanded, name: baseName(expanded), size: s.size, mtime: s.mtime, dir: s.dir }]]]);
          if (revision) this.liveRevision = revision;
          this.finish(1, undefined, started);
          return;
        }
      }
      if (this.needsIndex) {
        this.pages.clear(); this.error = `${scopeLabel(this.scope)} has no saved index. Choose an indexed scope or create this index explicitly.`;
        this.finish(0, undefined, started, true);
        return;
      }
      const offset = preserve ? Math.floor(this.selected / PAGE) * PAGE : 0;
      let reply = await backend.api<Reply>(this.route(text, offset, generation, !preserve));
      if (generation !== this.generation) return;
      if (!preserve && reply.provisional && !reply.partial && !reply.previous && (!reply.lookupUnavailable || reply.lookupUnavailable === 'catch-up')) {
        this.publish(reply, offset, started, true);
        reply = await backend.api<Reply>(this.route(text, offset, generation));
        if (generation !== this.generation) return;
      }
      if (reply.lookupUnavailable || reply.partial || reply.previous || reply.provisional) {
        if (revision) { this.retryRevision = revision; this.retryAfter = Date.now() + 15000; }
        if (reply.paths.length || !this.provisional) this.publish(reply, offset, started, true, preserve || this.provisional);
        this.error = reply.lookupUnavailable ? (reply.warnings?.[0] ?? 'Search lookup unavailable. Retry the search.')
          : reply.previous ? 'Showing an earlier index. Retry when the current index is ready.'
          : reply.partial ? 'Showing a partial index. Retry when indexing finishes.' : 'Only preview results available. Retry the search.';
        this.emit();
        return;
      }
      this.publish(reply, offset, started, false, preserve || (this.provisional && this.total > 0));
      if (revision) { this.liveRevision = revision; this.retryRevision = undefined; }
      this.preparedAutomatically.delete(this.scope);
      await this.hydrate(offset, generation);
    } catch (e) {
      if (generation !== this.generation) return;
      if (revision) { this.retryRevision = revision; this.retryAfter = Date.now() + 15000; }
      if (this.provisional) this.error = message(e);
      else if (preserve) this.liveNote = 'Background refresh failed: ' + message(e);
      else if (Q.needsPreparation(message(e)) && !this.indexing && !this.preparedAutomatically.has(this.scope)) {
        // Finish the interrupted preparation instead of telling the user to run a command; it resumes where it
        // stopped, shows its progress, and searches again when done.
        this.pages.clear(); this.total = 0; this.searching = false;
        void this.prepare(false, true);
        return;
      }
      else { this.error = message(e); this.pages.clear(); this.total = 0; }
      this.searching = false;
      this.emit();
    }
  }
  private publish(reply: Reply, offset: number, started: number, provisional: boolean, preserve = false) {
    // Provisional and live results can reorder or remove rows. Never carry a selection
    // forward by row number: file actions must still target the paths the user selected.
    const keep = preserve && !this.queryChanged && !(this.provisional && !this.total);
    const selectedPaths = keep ? new Set(Array.from(this.rows, row => this.item(row)?.path)) : undefined;
    const selectedPath = keep ? this.current?.path : undefined;
    const anchorPath = keep ? this.item(this.anchor)?.path : undefined;
    if (this.snapshot !== reply.snapshotId) this.pages.clear();
    this.snapshot = reply.snapshotId;
    const items = this.items(reply);
    this.pages.set(offset, items);
    if (selectedPaths) {
      const restored = new Set<number>();
      let focus: number | undefined, anchor: number | undefined;
      for (const [page, cached] of this.pages) for (const [index, item] of cached.entries()) {
        if (!selectedPaths.has(item.path)) continue;
        const row = page + index;
        restored.add(row);
        if (item.path === selectedPath) focus = row;
        if (item.path === anchorPath) anchor = row;
      }
      this.rows = restored;
      this.selected = focus ?? restored.values().next().value ?? 0;
      this.anchor = anchor ?? this.selected;
    }
    this.unknownProperties = reply.coverage?.metadataUnknown ?? 0;
    this.confirmedEmpty = !provisional && !offset && !reply.paths.length && reply.coverage?.matched === 0 && !this.unknownProperties && reply.complete !== false;
    let note = (reply.warnings ?? []).join(' ');
    if (reply.normalizedQuery && reply.normalizedQuery !== this.query) note = `${reply.normalizedQuery}  ${note}`;
    this.note = note;
    this.error = undefined;
    this.provisional = provisional;
    this.finish(reply.coverage?.matched ?? offset + reply.paths.length, reply.snapshotId, started, false, provisional, keep);
  }
  private finish(total: number, snapshot: string | undefined, started: number, keepError = false, provisional = false, keepSelection = false) {
    this.total = total; this.snapshot = snapshot; this.searching = false; this.provisional = provisional;
    if (!keepError) this.error = undefined;
    this.lastMs = Math.round(performance.now() - started);
    if (this.selected >= total || !provisional) { this.selected = Math.min(this.selected, Math.max(0, total - 1)); }
    if (!provisional && !keepSelection && !this.rows.has(this.selected)) { this.rows = new Set(total ? [this.selected] : []); }
    if (this.queryChanged) { this.queryChanged = false; this.selected = 0; this.anchor = 0; this.rows = new Set(total ? [0] : []); this.scrollRequest++; }
    this.emit();
  }
  private queryChanged = false;
  item(row: number): Item | undefined { return this.pages.get(Math.floor(row / PAGE) * PAGE)?.[row % PAGE]; }
  get current() { return this.rows.has(this.selected) ? this.item(this.selected) : undefined; }
  async need(first: number, last: number) {
    if (this.searching || this.provisional) return;
    const generation = this.generation;
    for (let offset = Math.floor(first / PAGE) * PAGE; offset <= last && offset < this.total; offset += PAGE) {
      if (this.pages.has(offset) || this.fetching.has(offset)) continue;
      this.fetching.add(offset);
      try {
        const reply = await backend.api<Reply>(this.route(this.query.trim(), offset, generation));
        if (generation !== this.generation) return;
        if (reply.snapshotId !== this.snapshot) { this.search(true, true); return; }
        this.pages.set(offset, this.items(reply));
        // Keep RAM bounded: drop pages far from the viewport.
        for (const key of this.pages.keys()) if (this.pages.size > this.view.cacheMiB * 4 && Math.abs(key - offset) > 20 * PAGE) this.pages.delete(key);
        this.emit();
        await this.hydrate(offset, generation);
      } catch (e) { this.liveNote = 'Results unavailable: ' + message(e); }
      finally { this.fetching.delete(offset); }
    }
  }
  refreshResults() { if (!this.indexing) this.search(true, false); }

  // ---------- focus and selection ----------
  focusSearch(selectAll = false) {
    this.resultsFocused = false;
    const input = document.querySelector<HTMLInputElement>('#search');
    input?.focus();
    if (selectAll) input?.select();
    this.emit();
  }
  focusResults() { this.resultsFocused = true; document.querySelector<HTMLElement>('#results')?.focus(); this.emit(); }
  select(row: number, scroll = true) {
    if (!this.total) return;
    this.selected = Math.max(0, Math.min(row, this.total - 1));
    this.anchor = this.selected;
    this.rows = new Set([this.selected]);
    this.actionError = undefined;
    if (scroll) this.scrollRequest++;
    if (this.quickLook && this.current) this.quickLook = [this.current.path];
    this.need(this.selected, this.selected);
    this.emit();
  }
  selectRange(row: number) {
    const target = Math.max(0, Math.min(row, this.total - 1));
    const [a, b] = [Math.min(this.anchor, target), Math.max(this.anchor, target)];
    this.rows = new Set(Array.from({ length: Math.min(b - a + 1, 1000) }, (_, i) => a + i));
    this.selected = target; this.scrollRequest++; this.emit();
  }
  toggleRow(row: number) {
    if (this.rows.has(row)) { if (this.rows.size > 1) this.rows.delete(row); } else if (this.rows.size < 1000) this.rows.add(row);
    this.rows = new Set(this.rows);
    this.selected = this.rows.has(row) ? row : Math.max(...this.rows);
    this.anchor = this.selected; this.emit();
  }
  selectAllResults() {
    const count = Math.min(this.total, 1000);
    if (!count) return;
    this.rows = new Set(Array.from({ length: count }, (_, i) => i));
    this.selected = 0; this.anchor = 0; this.resultsFocused = true;
    this.flash(`Selected ${count} file${count === 1 ? '' : 's'}`);
  }
  private async selection(): Promise<Item[]> {
    const rows = [...this.rows].sort((a, b) => a - b);
    if (!rows.length || !this.total) return [];
    for (const row of rows) if (!this.item(row)) await this.need(row, row);
    const found = rows.map(r => this.item(r));
    if (found.some(i => !i)) { this.fail('Results or selection changed; select files again'); return []; }
    return found as Item[];
  }
  get selectionSummary() {
    let bytes = 0, known = 0;
    for (const r of this.rows) { const s = this.item(r)?.size; if (s !== undefined) { bytes += s; known++; } }
    return `${this.rows.size} selected${known ? ' · ' + Q.humanSize(bytes) : ''}`;
  }

  // ---------- feedback ----------
  flash(text: string) {
    this.toast = text; clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => { this.toast = ''; this.emit(); }, 1600);
    this.emit();
  }
  fail(text: string) { this.actionError = text; this.flash(text); }
  private async guard(action: () => Promise<unknown>) { try { await action(); } catch (e) { this.fail(message(e)); } }
  ask(dialog: Omit<Dialog, 'done'>): Promise<{ ok: boolean; checked: boolean; choice?: string }> {
    return new Promise(resolve => { this.dialog = { ...dialog, done: r => { this.dialog = undefined; this.emit(); resolve(r); } }; this.emit(); });
  }

  // ---------- file actions ----------
  openSelection(app?: string) {
    return this.guard(async () => {
      const items = await this.selection();
      if (!items.length) return;
      const query = this.query;
      const groups = new Map<string, string[]>();
      for (const item of items) {
        const ext = Object.keys(this.opening).filter(e => item.name.toLowerCase().endsWith('.' + e)).sort((a, b) => b.length - a.length)[0];
        const target = app ?? (ext ? this.opening[ext] : '');
        groups.set(target, [...(groups.get(target) ?? []), item.path]);
      }
      for (const [target, paths] of groups) await backend.open(paths, target || undefined);
      this.remember(query);
      for (const item of items) this.opens[item.path] = Date.now() / 1000;
      this.opens = Object.fromEntries(Object.entries(this.opens).sort((a, b) => b[1] - a[1]).slice(0, 150));
      await backend.saveData('opens.json', JSON.stringify(this.opens));
      if (items.length === 1 && this.display.habitRanking && query.trim()) await backend.fe(['learn', 'open', items[0].path, '--query', query, '--index', this.scope]);
      if (!this.windowMode) await backend.window('hide');
    });
  }
  private async folderOf(item: Item) { const dir = item.dir ?? (await backend.stat([item.path]))[0].dir; return dir ? item.path.replace(/\/+$/, '') || '/' : dirName(item.path); }
  openFolder() { return this.guard(async () => { if (this.rows.size > 1) return this.reveal(); if (this.current) await backend.open([await this.folderOf(this.current)]); }); }
  reveal(path?: string) { return this.guard(async () => backend.reveal(path ? [path] : (await this.selection()).map(i => i.path))); }
  searchInFolder() {
    return this.guard(async () => {
      if (!this.current) return;
      this.columnFilter = undefined; this.actions = undefined;
      this.replaceQuery(Q.restricting(this.query, await this.folderOf(this.current)));
      this.focusSearch();
    });
  }
  terminal() { return this.guard(async () => { if (this.current) await backend.terminal(await this.folderOf(this.current)); }); }
  preview() {
    return this.guard(async () => {
      if (this.quickLook) { this.set({ quickLook: undefined }); return; }
      const items = await this.selection();
      if (items.length) this.set({ quickLook: items.map(i => i.path), quickIndex: 0 });
    });
  }
  private copy(build: (items: Item[]) => string, done: (n: number) => string) {
    return this.guard(async () => { const items = await this.selection(); if (!items.length) return; await backend.copyText(build(items)); this.flash(done(items.length)); });
  }
  copyPaths = () => this.copy(i => i.map(x => x.path).join('\n'), n => n === 1 ? 'Path copied' : `Copied ${n} paths`);
  copyNames = () => this.copy(i => i.map(x => x.name).join('\n'), n => n === 1 ? 'Name copied' : `Copied ${n} names`);
  copyShellPaths = () => this.copy(i => i.map(x => `'${x.path.replaceAll("'", "'\\''")}'`).join(' '), n => `Copied ${n} shell path${n === 1 ? '' : 's'}`);
  copyMarkdown = () => this.copy(i => i.map(x => `[${x.name}](file://${x.path.split('/').map(encodeURIComponent).join('/')})`).join('\n'), n => `Copied ${n} Markdown link${n === 1 ? '' : 's'}`);
  copyDetails = () => this.copy(items => {
    const lines = ['Name\tSize\tModified\tPath'];
    let total = 0;
    for (const i of items) { total += i.size ?? 0; lines.push(`${i.name}\t${i.size === undefined ? '-' : Q.humanSize(i.size)}\t${i.mtime ? new Date(i.mtime).toISOString().slice(0, 16).replace('T', ' ') : '-'}\t${i.path}`); }
    if (items.length > 1 && total) lines.push(`Total (${items.length} items)\t${Q.humanSize(total)}\t\t`);
    return lines.join('\n');
  }, n => `Copied details for ${n} item${n === 1 ? '' : 's'}`);
  copyFiles() { return this.guard(async () => { const items = await this.selection(); if (!items.length) return; await backend.copyFiles(items.map(i => i.path)); this.flash(items.length === 1 ? 'File copied' : `Copied ${items.length} files`); }); }
  copyContents() {
    return this.guard(async () => {
      const item = this.current;
      const text = item && isTextFile(item.path) ? await backend.readText(item.path, 4_000_000) : null;
      if (text === null) return this.flash('No text content');
      await backend.copyText(text); this.flash('Contents copied');
    });
  }
  duplicate() { return this.guard(async () => { if (this.current) { await backend.duplicate(this.current.path); this.flash('Duplicated'); this.search(true, true); } }); }
  compress() { return this.guard(async () => { if (this.current) { this.flash('Compressing…'); await backend.compress(this.current.path); this.flash('Compressed'); this.search(true, true); } }); }
  share() { return this.guard(async () => { if (this.current) await backend.share(this.current.path); }); }
  getInfo() {
    return this.guard(async () => {
      if (!this.current) return;
      const [s]: Stat[] = await backend.stat([this.current.path]);
      await this.ask({ title: this.current.name, ok: 'Done', rows: [['Path', s.path], ['Kind', s.dir ? 'Folder' : 'File'], ['Size', s.exists ? `${Q.humanSize(s.size)} (${s.size} bytes)` : '—'], ['Modified', s.mtime ? new Date(s.mtime).toLocaleString() : '—'], ['Permissions', s.mode.toString(8)], ['Owner (uid)', String(s.owner)]] });
    });
  }
  trash() {
    return this.guard(async () => {
      const items = await this.selection();
      if (!items.length) return;
      if (items.length > 1 && !(await this.ask({ title: `Move ${items.length} selected items to Trash?`, message: 'You can restore them from the Trash if needed.', ok: 'Move to Trash', cancel: 'Cancel', danger: true })).ok) return;
      const moved = await backend.trash(items.map(i => i.path));
      this.flash(moved === 1 ? 'Moved to Trash' : `Moved ${moved} items to Trash`);
      if (!this.needsIndex) await backend.fe(['extend', ...new Set(items.map(i => dirName(i.path))), '--index', this.scope, '--json']).catch(() => {});
      this.search(true);
    });
  }
  togglePin() {
    return this.guard(async () => {
      if (!this.current) return;
      const remove = this.pins.has(this.current.path);
      const reply = await backend.feJson<{ paths: string[] }>(['favorites', remove ? 'remove' : 'add', '--json', '--', this.current.path]);
      this.pins = new Set(reply.paths);
      this.flash(remove ? 'Removed from favorites' : 'Added to favorites');
      this.search(true, true);
    });
  }
  async loadPins() { try { this.pins = new Set(JSON.parse(await backend.loadData('pins.json') ?? '[]')); } catch { this.pins = new Set(); } }
  filterByTypes() {
    return this.guard(async () => {
      const exts = [...new Set((await this.selection()).map(i => i.name.includes('.') ? Q.normalizedExtension(i.name.split('.').pop()!) : undefined).filter(Boolean) as string[])].sort();
      if (!exts.length) return this.fail('Selected items have no file extensions');
      this.query = Q.columnClear('type', this.query);
      this.columnFilter = 'type';
      this.setOption('ext', exts.join(';'));
    });
  }
  searchWeb() { return this.guard(() => backend.openUrl('https://duckduckgo.com/?q=' + encodeURIComponent(this.query))); }

  // ---------- saved searches ----------
  saveSearch() {
    if (this.saved.some(s => s.query === this.query && s.index === this.scope)) return this.flash('Search already saved');
    if (this.saved.length >= 32) return this.flash('32 saved searches; remove one in settings');
    this.saved = [...this.saved, { id: crypto.randomUUID(), query: this.query, index: this.scope }];
    this.persist(); this.flash('Search saved');
  }
  openSaved(s: SavedSearch) { if (!this.availableScopes.includes(s.index)) { this.error = 'Saved index is unavailable: ' + s.index; return this.emit(); } this.showOptions = false; this.showSaved = false; this.scope = s.index; this.persist(); this.replaceQuery(s.query); }
  removeSaved(s: SavedSearch) { this.saved = this.saved.filter(x => x.id !== s.id); this.persist(); }

  // ---------- indexing ----------
  private async job(status: string, target: string, work: () => Promise<string | void>, withProgress = false) {
    if (this.indexing) return;
    this.cancelled = false;
    Object.assign(this, { indexing: true, indexingStatus: status, indexingTarget: target, progress: withProgress ? { phase: 'scan', files: 0, paused: false } : undefined, error: undefined, showOptions: false, showScopes: false });
    this.emit();
    let done: string | void = undefined;
    try { done = await work(); }
    catch (e) { if (!this.cancelled) this.error = message(e); }
    this.indexing = false; this.progress = undefined; this.indexingStatus = 'Building index…';
    await this.loadIndexesKeepingError();
    if (done) this.flash(done);
    if (!this.error) this.search(true);
    this.emit();
  }
  private async loadIndexesKeepingError() { const e = this.error; await this.loadIndexes(); if (e) this.error = e; }
  stopIndexing() { this.cancelled = true; backend.jobSignal('index', 'stop'); }
  pauseIndexing() { if (this.progress && this.progress.phase !== 'complete') backend.jobSignal('index', 'pause'); }
  async indexFolder() {
    if (this.indexing) return;
    this.showScopes = false;
    const folders = await backend.pickFolders('Index a folder or project');
    if (!folders.length) return;
    const choice = await this.ask({ title: 'Index a folder or project', message: `${folders.join('\n')}\n\nInclude hidden, ignored and generated files, or select project source only. Explicit exclusions and permissions still apply.`, checkbox: 'Respect .gitignore and .ignore (project source only)', ok: 'Index Folder', cancel: 'Cancel' });
    if (!choice.ok) return;
    const stem = baseName(folders[0]).toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, 40) || 'folder';
    let name = stem;
    for (let i = 2; this.availableScopes.includes(name); i++) name = `${stem}-${i}`;
    await this.job('Building index…', name, async () => {
      await backend.fe(['index', '--name', name, '--preset', choice.checked ? 'project' : 'folder', '--json', '--progress-json', ...(choice.checked ? [] : ['--exhaustive']), ...folders.flatMap(f => ['--path', f])], 'index');
      this.scope = name; this.persist();
      return `Indexed ${name}`;
    }, true);
  }
  rebuild(exhaustive = false) {
    return this.job('Building index…', scopeLabel(this.scope), async () => {
      await backend.fe(['index', '--index', this.scope, '--progress-json', ...(exhaustive ? ['--exhaustive'] : [])], 'index');
      return 'Search index ready';
    }, true);
  }
  /** Scopes whose fast lookup was finished automatically after a failed search; cleared when a search there succeeds.
   *  A slow query on an already prepared scope then shows its error instead of preparing and searching in a loop. */
  private preparedAutomatically = new Set<string>();
  prepare(properties = false, automatic = false) {
    const scope = this.scope;
    return this.job(properties ? 'Caching file size and date…' : 'Preparing fast lookup from saved paths…', scopeLabel(this.scope), async () => {
      let inspected = 0;
      for (let i = 0; i < 100 && !this.cancelled; i++) {
        const r = await backend.feJson([properties ? 'properties' : 'prepare', '--index', this.scope, '--seconds', '20', '--max-files', '10000', '--json'], 'index');
        inspected += r.inspected ?? 0;
        if (properties) { this.indexingStatus = `Caching file size and date · ${inspected} checked…`; this.emit(); }
        if (properties ? r.pending === 0 : r.ready === true) { if (automatic && !properties) this.preparedAutomatically.add(scope); return 'Search index ready'; }
      }
      return 'Progress saved; continue in settings';
    });
  }
  combine() { return this.job('Combining saved indexes · no folder scan…', 'everything', async () => { await backend.fe(['combine', '--name', 'everything', '--replace', '--seconds', '300', '--json'], 'index'); this.scope = 'everything'; this.persist(); return 'Combined search ready'; }); }
  compact() {
    return this.job('Combining saved changes · Stop keeps progress', scopeLabel(this.scope), async () => {
      for (let i = 0; i < 10 && !this.cancelled; i++) {
        const r = await backend.feJson(['compact', '--index', this.scope, '--rows', '1000000', '--seconds', '30', '--json'], 'index');
        this.indexingStatus = `${r.rows ?? 0} saved paths combined · journal gaps remain visible`; this.emit();
        if (!r.resumable) return 'Saved changes combined; review remaining coverage warnings';
      }
      return 'Saved progress retained; run again to continue';
    });
  }
  contents(mode: 'index' | 'ocr' | 'clear') {
    return this.job(mode === 'clear' ? 'Clearing cached document text…' : 'Indexing document contents · Stop keeps saved progress', scopeLabel(this.scope), async () => {
      let pending = 0;
      for (let i = 0; i < (mode === 'clear' ? 1 : 10) && !this.cancelled; i++) {
        const r = await backend.feJson(mode === 'clear' ? ['content', 'clear', '--index', this.scope, '--json']
          : contentIndexArgs(this.scope, mode === 'ocr'), 'index');
        pending = r.pending ?? 0;
        this.indexingStatus = `${r.indexed ?? 0} documents indexed · ${r.skipped ?? 0} skipped · Stop keeps saved progress`; this.emit();
        if (!pending) break;
      }
      return mode === 'clear' ? 'Cached document text cleared; original files unchanged' : pending ? 'Partial document index saved. Run again to continue.' : 'Document index saved; check search coverage';
    });
  }
  enrich(repair = false) {
    return this.job('Reading media metadata…', scopeLabel(this.scope), async () => {
      let processed = 0;
      for (let i = 0; i < 10 && !this.cancelled; i++) {
        const r = await backend.feJson([repair ? 'repair-media' : 'enrich', '--json', '--index', this.scope, '--kind', 'media', '--max-files', '10000', '--seconds', '30'], 'index');
        const probed = r[repair ? 'inspected' : 'probed'] ?? 0;
        processed += probed;
        if (!r.pending || !probed) break;
      }
      return `${processed} files checked`;
    });
  }
  sounds(setup = false) {
    const intent = this.query;
    return this.job(setup ? 'Installing local sound model (163 MB)…' : 'Analyzing sounds · 5 minutes maximum…', scopeLabel(this.scope), async () => {
      if (setup) { await backend.fe(['semantic', 'setup'], 'index'); return 'Sound model ready'; }
      let processed = 0;
      for (let i = 0; i < 10 && !this.cancelled; i++) {
        const r = await backend.feJson(['semantic', 'index', '--index', this.scope, '--query', intent, '--max-files', '10000', '--seconds', '30', '--json'], 'index');
        processed += r.analyzed ?? 0;
        if (!r.pending || !r.analyzed) break;
      }
      return `${processed} sounds analyzed`;
    });
  }
  catchUp(scope = this.scope, silent = false) {
    return this.guard(async () => {
      if (this.indexing || this.syncing) return;
      this.syncing = true; this.syncNote = `Syncing ${scopeLabel(scope)}…`; this.emit();
      try {
        const r = await backend.feJson(['catch-up', 'auto', '--index', scope, '--json']);
        const text = r.contents;
        if (r.recorded > 0) await this.loadIndexes();
        if (scope === this.scope && (r.recorded > 0 || text?.processed > 0)) this.search(true, true);
        if (!silent) {
          if (text?.error) this.fail('Document refresh failed: ' + text.error);
          else if (text?.pending) this.flash('Document refresh incomplete. Run Smart Catch-Up again to continue.');
          else if (r.remainingRoots?.length) this.flash('Folder sync incomplete. Run Smart Catch-Up again to continue.');
          else if (r.recorded > 0) this.flash(r.synced ? `Synced ${r.recorded} recent paths in ${scopeLabel(scope)}` : `Recorded ${r.recorded} paths (${r.remainingBehind ?? 0} pending sync)`);
          else if (text?.processed > 0) this.flash(`Checked ${text.processed} documents in ${scopeLabel(scope)}`);
          else this.flash(`${scopeLabel(scope)} is up to date`);
        }
      } finally { this.syncing = false; this.syncNote = ''; this.emit(); }
    });
  }
  refreshScope(scope: string) {
    if (this.syncing) return;
    const folder = !BUILTIN.includes(scope) && scope !== 'everything';
    const paths = this.info(scope)?.paths.filter(p => p !== '/') ?? [];
    if (!folder || !paths.length) return this.catchUp(scope);
    return this.job(`Smart refreshing ${scope}…`, scope, async () => {
      const r = await backend.feJson(['extend', ...paths, '--index', scope, '--json'], 'index');
      const summary = `Refreshed ${scope}: +${r.added ?? 0} · ${r.updated ?? 0} updated · ${r.removed ?? 0} pruned`;
      if (this.cancelled) return;
      try {
        const status = await backend.feJson(['content', 'status', '--index', scope, '--json'], 'index');
        if (this.cancelled) return;
        if (status.exists) {
          const text = await backend.feJson(['content', 'refresh', '--index', scope, '--max-files', '500', '--seconds', '20', '--json'], 'index');
          if (this.cancelled) return;
          if (text.pending) return summary + ' · Document refresh incomplete. Refresh again to continue.';
        }
        return summary;
      } catch (e) {
        if (!this.cancelled) return summary + ' · Document refresh failed: ' + message(e);
      }
    });
  }
  async extendWithFolder() {
    if (this.indexing) return;
    this.showScopes = false;
    const folders = await backend.pickFolders(`Extend or refresh folders in ${scopeLabel(this.scope)}`);
    if (!folders.length) return;
    await this.job(`Extending ${scopeLabel(this.scope)} with ${folders.length} folder(s)…`, scopeLabel(this.scope), async () => {
      const r = await backend.feJson(['extend', ...folders, '--index', this.scope, '--json'], 'index');
      return `Extended ${this.scope}: +${r.added ?? 0} added · ${r.updated ?? 0} updated · ${r.removed ?? 0} pruned`;
    });
  }
  async deindexFolder(fromSelection = false) {
    if (this.indexing) return;
    let targets: string[];
    if (fromSelection && this.current) {
      const folder = await this.folderOf(this.current);
      if (folder === '/') return this.flash('Cannot de-index root /; use De-index Scope instead');
      targets = [folder];
    } else targets = await backend.pickFolders(`De-index folders from ${scopeLabel(this.scope)}`);
    if (!targets.length) return;
    await this.job(`De-indexing ${targets.length} folder(s)…`, scopeLabel(this.scope), async () => {
      const r = await backend.feJson(['deindex', ...targets, '--index', this.scope, '--json'], 'index');
      this.exclusions = r.exclusions ?? this.exclusions;
      return `De-indexed ${r.removedFiles ?? 0} entries (files untouched)`;
    });
  }
  restoreExcluded(folder: string) {
    return this.job(`Restoring ${baseName(folder)}…`, scopeLabel(this.scope), async () => {
      const r = await backend.feJson(['deindex', 'restore', folder, '--index', this.scope, '--json'], 'index');
      this.exclusions = r.exclusions ?? [];
      const x = await backend.feJson(['extend', folder, '--index', this.scope, '--json'], 'index').catch(() => undefined);
      const n = (x?.added ?? 0) + (x?.updated ?? 0);
      return n ? `Restored & indexed ${n} paths` : `Removed exclusion for ${baseName(folder)}`;
    });
  }
  async deindexScope(scope: string, confirm = true) {
    if (this.indexing) return;
    if (confirm && !(await this.ask({ title: `De-index “${scopeLabel(scope)}”?`, message: `This deletes only Find Everything's index cache for “${scope}” to free disk space. Your original files on disk are never modified or deleted.`, ok: 'De-index Scope', cancel: 'Cancel', danger: true })).ok) return;
    await this.job(`Removing index ${scopeLabel(scope)}…`, scopeLabel(scope), async () => {
      const r = await backend.feJson(['deindex', 'scope', '--index', scope, '--json'], 'index');
      return `Removed ${scopeLabel(scope)} · freed ${Q.humanSize(r.freedBytes ?? 0)} (files untouched)`;
    });
  }
  loadExclusions() {
    const index = this.scope;
    backend.feJson(['deindex', 'list', '--index', index, '--json']).then(r => { if (index === this.scope) { this.exclusions = r.exclusions ?? []; this.emit(); } }).catch(() => {});
  }
  resetLearning() { return this.guard(async () => { await backend.fe(['learn', 'reset']); this.flash('Learned search preferences reset'); this.search(true); }); }

  // ---------- opening preferences ----------
  async chooseOpeningApp(ext: string) {
    const apps = await backend.appsFor();
    const r = await this.ask({ title: `Choose an app for .${ext}`, ok: 'Choose App', cancel: 'Cancel', options: apps.map(a => ({ label: a.name, value: a.id })) });
    if (!r.ok || !r.choice) return;
    this.opening = { ...this.opening, [ext]: r.choice };
    this.openingNames = { ...this.openingNames, [r.choice]: apps.find(a => a.id === r.choice)!.name };
    this.persist();
  }
  async chooseAppForSelection() {
    const apps = await backend.appsFor();
    const r = await this.ask({ title: 'Open with', ok: 'Open', cancel: 'Cancel', options: apps.map(a => ({ label: a.name, value: a.id })) });
    if (r.ok && r.choice) await this.openSelection(r.choice);
  }

  // ---------- window ----------
  toggleWindowMode() { this.windowMode = !this.windowMode; this.persist(); backend.windowMode(!this.windowMode, this.showTaskbar).catch(e => this.fail(message(e))); }
  setTaskbar(on: boolean) { this.showTaskbar = on; this.persist(); backend.windowMode(!this.windowMode, on).catch(e => this.fail(message(e))); }
  toggleDetail() { this.showDetail = !this.showDetail; this.persist(); }
  preset(query: string) { this.replaceQuery(query); }
  quit() { backend.window('quit'); }
  hide() { backend.window('hide'); }
  diagnostics() { return this.guard(async () => { await backend.copyText(JSON.stringify({ lastSearchMs: this.lastMs, mode: this.windowMode ? 'window' : 'popup', resultCount: this.total })); this.flash('Diagnostics copied'); }); }

  // ---------- action panel ----------
  openActions() { this.set({ actions: { menu: 'root', sel: 0, filter: '' }, showHelp: false }); }
  get actionItems(): Action[] {
    const a = this.actions;
    if (!a) return [];
    const match = (list: Action[]) => list.filter(x => x.title.toLowerCase().includes(a.filter.toLowerCase()));
    if (a.menu === 'openWith') return match(this.openWithApps.map(app => ({ title: app.name, hint: '↵', run: () => { this.actions = undefined; this.openSelection(app.id); } })));
    if (a.menu === 'scopes') return match(this.availableScopes.map(s => ({ title: scopeLabel(s), hint: '', run: () => { this.actions = undefined; this.selectScope(s); } })));
    const pinned = this.current && this.pins.has(this.current.path);
    const item = (title: string, hint: string, run: () => void): Action => ({ title, hint, run, needsItem: true });
    const global = (title: string, hint: string, run: () => void): Action => ({ title, hint, run });
    return match([
      item('Open', '↵', () => this.openSelection()),
      item('Open Containing Folder', 'Ctrl+↵', () => this.openFolder()),
      item('Search in This Folder', 'Ctrl+Alt+F', () => this.searchInFolder()),
      item('Show in File Manager', 'Ctrl+O', () => this.reveal()),
      item('Open With…', '→', async () => { this.openWithApps = await backend.appsFor(this.current!.path); this.set({ actions: { menu: 'openWith', sel: 0, filter: '' } }); }),
      item('Open in Terminal', 'Ctrl+T', () => this.terminal()),
      item('Quick Look Preview', 'Space', () => this.preview()),
      global('Focus Search', 'Ctrl+F', () => this.focusSearch(true)),
      item(pinned ? 'Remove from favorites' : 'Add to favorites', 'Ctrl+P', () => this.togglePin()),
      item('Copy Path(s)', 'Ctrl+C', () => this.copyPaths()),
      item('Copy Name(s)', 'Ctrl+Shift+C', () => this.copyNames()),
      item('Copy Details (Name · Size · Date · Path)', 'Ctrl+Alt+Shift+C', () => this.copyDetails()),
      item('Copy Quoted Shell Paths', '', () => this.copyShellPaths()),
      item('Copy as Markdown Links', '', () => this.copyMarkdown()),
      item('Copy File(s)', 'Ctrl+Alt+C', () => this.copyFiles()),
      item('Copy Contents', '', () => this.copyContents()),
      item('Select All Results', 'Ctrl+Alt+A', () => this.selectAllResults()),
      item('Duplicate', '', () => this.duplicate()),
      item('Compress', '', () => this.compress()),
      item('Share…', '', () => this.share()),
      item('Get Info', 'Ctrl+I', () => this.getInfo()),
      global('Switch Scope', '→', () => this.set({ actions: { menu: 'scopes', sel: 0, filter: '' } })),
      global('Toggle Details', 'Ctrl+D', () => this.toggleDetail()),
      global('Switch Window / Popup', 'Ctrl+Shift+W', () => this.toggleWindowMode()),
      global('Storage Inspector…', 'Ctrl+Alt+S', () => this.set({ showStorage: true })),
      global('Index Media Properties', '', () => this.enrich()),
      global('Copy Performance Diagnostics', '', () => this.diagnostics()),
      global('Refresh Results', 'Ctrl+R', () => this.refreshResults()),
      global('Smart Catch-Up Index', '', () => this.catchUp()),
      global('Extend Index with Folder…', '', () => this.extendWithFolder()),
      item('De-index This Folder', '', () => this.deindexFolder(true)),
      global('Rebuild Index', 'Ctrl+Shift+R', () => this.rebuild()),
      global('Index Folder or Project…', '', () => this.indexFolder()),
      global('Reload Saved Indexes', '', () => this.loadIndexes()),
      global('Keyboard Shortcuts', 'Ctrl+/', () => this.set({ showHelp: true })),
      item('Move to Trash', 'Ctrl+⌫', () => this.trash()),
      global('Quit Find Everything', 'Ctrl+Q', () => this.quit()),
    ]);
  }
  runAction(i: number) {
    const action = this.actionItems[i];
    if (!action || (action.needsItem && !this.current)) return;
    const menu = this.actions?.menu;
    const stays = action.title === 'Open With…' || action.title === 'Switch Scope';
    if (!stays && menu === 'root') this.actions = undefined;
    action.run();
    this.emit();
  }
}

export const model = new Model();
export function useModel(): Model {
  const [, update] = useReducer((n: number) => n + 1, 0);
  // Subscribe during commit: a deferred effect can miss the change that ends startup.
  useLayoutEffect(() => { const off = model.subscribe(() => update(undefined)); update(undefined); return off; }, []);
  return model;
}
