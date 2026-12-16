import { expect, test } from 'bun:test';
import { backend } from '../ui/backend';
import { Model } from '../ui/model';

const a = '/docs/a.pdf', b = '/docs/b.pdf', c = '/docs/c.txt';
const reply = (paths: string[], provisional = false) => ({
  paths, provisional, snapshotId: provisional ? 'preview' : 'final',
  properties: paths.map(path => ({ path, size: 10, mtime: 1, dir: 0 })),
});

async function selectDuringPreview(finalPaths: string[]) {
  const model = new Model();
  const original = backend.api;
  let release!: (value: ReturnType<typeof reply>) => void;
  const delayed = new Promise<ReturnType<typeof reply>>(resolve => { release = resolve; });
  let previewReady!: () => void;
  const requestedFinal = new Promise<void>(resolve => { previewReady = resolve; });
  backend.api = (async (route: string) => {
    if (route.includes('phase=preview')) return reply([a, b, c], true);
    previewReady();
    return delayed;
  }) as typeof backend.api;
  try {
    const run = (model as unknown as { runSearch(generation: number, preserve: boolean): Promise<void> }).runSearch(0, false);
    await requestedFinal;
    expect(model.provisional).toBe(true);
    model.toggleRow(1);
    expect([...model.rows].map(row => model.item(row)?.path)).toEqual([a, b]);
    release(reply(finalPaths));
    await run;
    expect(model.provisional).toBe(false);
    return model;
  } finally { backend.api = original; }
}

test('late definitive results preserve selected paths when rows reorder', async () => {
  const model = await selectDuringPreview([c, b, a]);
  expect([...model.rows].map(row => model.item(row)?.path).sort()).toEqual([a, b]);
  expect(model.current?.path).toBe(b);
});

test('results do not transfer a selection to unrelated files when selected paths vanish', async () => {
  const model = await selectDuringPreview([c]);
  expect([...model.rows]).toEqual([]);
  expect(model.current).toBeUndefined();
});

test('an unprepared scope resumes its preparation instead of showing a command to run', async () => {
  const model = new Model();
  const saved = { api: backend.api, feJson: backend.feJson };
  const g = globalThis as unknown as { window?: unknown };
  const hadWindow = 'window' in g, oldWindow = g.window;
  g.window = { setTimeout, clearTimeout, setInterval, clearInterval };
  const calls: string[][] = [];
  let prepared!: () => void;
  const preparing = new Promise<void>(resolve => { prepared = resolve; });
  let searches = 0;
  backend.api = (async () => {
    if (searches++ === 0) throw new Error('Complete search exceeded 10 seconds; run fe prepare --index home');
    return reply([a]);
  }) as typeof backend.api;
  backend.feJson = (async (args: string[]) => { calls.push(args); if (args[0] === 'prepare') { prepared(); return { ready: true }; } return []; }) as typeof backend.feJson;
  try {
    await (model as unknown as { runSearch(generation: number, preserve: boolean): Promise<void> }).runSearch(0, false);
    expect(model.error).toBeUndefined();
    await preparing;
    expect(calls.some(args => args[0] === 'prepare' && args.includes('--index'))).toBe(true);
    // The finished job reports and searches again; that search now succeeds.
    for (let i = 0; i < 500 && (searches < 2 || model.searching || !model.toast); i++) await Bun.sleep(2);
    expect(model.toast).toBe('Search index ready');
    expect(searches).toBeGreaterThanOrEqual(2);
    expect(model.error).toBeUndefined();
    clearTimeout((model as unknown as { toastTimer: ReturnType<typeof setTimeout> }).toastTimer);
  } finally {
    Object.assign(backend, saved);
    if (hadWindow) g.window = oldWindow; else delete g.window;
  }
});

test('a slow search on a prepared scope shows its error instead of preparing in a loop', async () => {
  const model = new Model();
  const saved = { api: backend.api, feJson: backend.feJson };
  const g = globalThis as unknown as { window?: unknown };
  const hadWindow = 'window' in g, oldWindow = g.window;
  g.window = { setTimeout, clearTimeout, setInterval, clearInterval };
  let prepares = 0, searches = 0;
  backend.api = (async () => { searches++; throw new Error('Search exceeded 12 seconds'); }) as typeof backend.api;
  backend.feJson = (async (args: string[]) => { if (args[0] === 'prepare') { prepares++; return { ready: true, reused: true }; } return []; }) as typeof backend.feJson;
  try {
    await (model as unknown as { runSearch(generation: number, preserve: boolean): Promise<void> }).runSearch(0, false);
    for (let i = 0; i < 500 && !model.error; i++) await Bun.sleep(2);
    expect(model.error).toBe('Search exceeded 12 seconds');
    expect(prepares).toBe(1);
    expect(searches).toBe(2);
    clearTimeout((model as unknown as { toastTimer: ReturnType<typeof setTimeout> }).toastTimer);
  } finally {
    Object.assign(backend, saved);
    if (hadWindow) g.window = oldWindow; else delete g.window;
  }
});

test('broad scopes prepare document text from PDFs and Office files, own folders from every text file', async () => {
  const { contentIndexArgs } = await import('../ui/model');
  expect(contentIndexArgs('home', false).slice(-2)).toEqual(['--kinds', 'documents']);
  expect(contentIndexArgs('everything', false)).toContain('documents');
  expect(contentIndexArgs('my-project', true)).toEqual(expect.arrayContaining(['--kinds', 'all', '--ocr']));
});

test('catch-up refreshes the active selection once for text-only edits, not for idle or other scopes', async () => {
  const model = new Model(), original = backend.feJson;
  model.query = 'content:comet'; model.rows = new Set([0, 1]);
  const searches: boolean[][] = [];
  model.search = (force = false, preserve = false) => { searches.push([force, preserve]); };
  model.flash = text => { model.toast = text; };
  let contents: object = { processed: 1 };
  const remainingRoots: string[] = [];
  backend.feJson = (async () => ({ recorded: 0, contents, remainingRoots })) as typeof backend.feJson;
  try {
    await model.catchUp(model.scope, true);
    expect(searches).toEqual([[true, true]]);
    await model.catchUp('downloads');
    contents = { processed: 0 }; await model.catchUp();
    contents = { pending: 1 }; await model.catchUp();
    expect(model.toast).toContain('incomplete');
    contents = { error: 'locked' }; await model.catchUp();
    expect(model.actionError).toContain('locked');
    expect(model.toast).not.toContain('up to date');
    expect(searches).toHaveLength(1);
    remainingRoots.push('/docs'); contents = { processed: 1 }; await model.catchUp();
    expect(model.toast).toContain('Folder sync incomplete');
    expect(searches).toHaveLength(2);
  } finally { backend.feJson = original; }
});

test('smart folder refresh only updates previously prepared text and remains bounded', async () => {
  const model = new Model(), original = backend.feJson;
  model.scope = 'reports';
  model.scopes = [{ name: 'reports', paths: ['/reports'], exists: true, stale: false }];
  model.flash = text => { model.toast = text; };
  let searches = 0, exists = false;
  model.search = () => { searches++; };
  const calls: string[][] = [];
  backend.feJson = (async (args: string[]) => {
    calls.push(args);
    if (args[0] === 'indexes') return model.scopes;
    if (args[1] === 'status') return { exists };
    return { pending: 1 };
  }) as typeof backend.feJson;
  try {
    await model.refreshScope('reports');
    expect(calls.map(args => args[1])).toEqual(['/reports', 'status', '--json']);
    exists = true;
    await model.refreshScope('reports');
    expect(calls.filter(args => args[1] === 'refresh')).toEqual([['content', 'refresh', '--index', 'reports', '--max-files', '500', '--seconds', '20', '--json']]);
    expect(model.toast).toContain('incomplete');
    expect(searches).toBe(2);
  } finally { backend.feJson = original; }
});

test('idle timers stop when hidden or paused; visible polling coalesces and recovers after failure', async () => {
  const model = new Model(), saved = { api: backend.api, loadData: backend.loadData };
  const m = model as unknown as { schedule(): void; visibilityChanged(): void; poll(): Promise<void> };
  const g = globalThis as any;
  const old = { window: g.window, document: g.document };
  let reads = 0, renders = 0, searches = 0, revision = 1, fail = false, pinData = '[]';
  const timers: ReturnType<typeof setTimeout>[] = [];
  g.window = { setTimeout, setInterval: (fn: () => void, ms: number) => {
    const timer = setInterval(fn, ms); timers.push(timer); return timer;
  } };
  g.document = { hidden: false };
  model.display.autoCatchUpMinutes = 0;
  model.subscribe(() => { renders++; });
  backend.api = (async (url: string) => {
    if (url.startsWith('/v1/search')) {
      if (++searches === 1) throw new Error('search unavailable');
      return reply([b]);
    }
    reads++; if (fail) throw new Error('offline'); return { watching: true, revision };
  }) as typeof backend.api;
  backend.loadData = async () => pinData;
  try {
    model.autoUpdate = false; m.schedule(); expect(timers.length).toBe(0);
    model.autoUpdate = true; m.schedule(); expect(timers.length).toBe(1);
    await Promise.all([m.poll(), m.poll()]); expect(reads).toBe(1);
    await m.poll(); expect(renders).toBe(1); expect(searches).toBe(0);
    pinData = '["/docs/a.pdf"]'; await m.poll(); expect(renders).toBe(2);
    fail = true; await m.poll(); fail = false; revision++;
    g.document.hidden = true; m.visibilityChanged(); await m.poll();
    expect(reads).toBe(4); expect(timers[0].hasRef()).toBe(false);
    g.document.hidden = false; m.visibilityChanged(); await Bun.sleep(0);
    expect(searches).toBe(1); expect(reads).toBe(5);
    expect(model.liveNote).toContain('search unavailable');
    await m.poll(); expect(searches).toBe(1);
    (model as any).retryAfter = 0;
    await m.poll(); expect(searches).toBe(2); expect(model.item(0)?.path).toBe(b);
    await m.poll(); expect(searches).toBe(2);
    model.autoUpdate = false; m.schedule(); expect(timers[1].hasRef()).toBe(false);
    const scheduled: { fn: () => Promise<void>; delay: number }[] = [];
    g.window.setTimeout = (fn: () => Promise<void>, delay: number) => { scheduled.push({ fn, delay }); };
    model.display.autoCatchUpMinutes = 15; (model as any).lastCatchUp = 0;
    let syncs = 0;
    model.catchUp = async () => { syncs++; };
    model.searching = true; m.schedule(); expect(scheduled[0].delay).toBe(0);
    await scheduled[0].fn(); expect(syncs).toBe(0); expect(scheduled[1].delay).toBe(30000);
    model.searching = false; await scheduled[1].fn(); expect(syncs).toBe(1);
    expect(scheduled[2].delay).toBeGreaterThan(800000);
  } finally {
    timers.forEach(clearInterval); Object.assign(backend, saved);
    for (const [k,v] of Object.entries(old)) if (v === undefined) delete g[k]; else g[k] = v;
  }
});

test('Enter stays local until a confirmed zero; timeout retains preview and Retry requests only exact results', async () => {
  const model = new Model(), saved = backend.api, g = globalThis as any, old = g.window;
  g.window = { setTimeout, clearTimeout };
  const phases: string[] = [];
  let web = 0, opened = 0;
  model.query = 'comet'; model.searchWeb = async () => { web++; }; model.openSelection = async () => { opened++; };
  const run = () => (model as any).runSearch(0, false);
  try {
    for (const status of [{ partial: {} }, { previous: {} }, { lookupUnavailable: 'busy' }, { lookupUnavailable: 'prepare' }]) {
      backend.api = (async () => ({ ...reply([]), ...status })) as typeof backend.api;
      await run(); model.enter(); expect(model.provisional).toBe(true); expect(model.error).toBeTruthy();
    }
    backend.api = (async (url: string) => {
      phases.push(url.includes('phase=preview') ? 'preview' : 'exact');
      if (phases.length === 1) return reply([], true);
      if (phases.length === 2) { model.enter(); return reply([a], true); }
      if (phases.length === 3) throw new Error('Search exceeded 12 seconds');
      return { ...reply([]), coverage: { matched: 0 }, complete: true };
    }) as typeof backend.api;
    await run(); expect(web).toBe(0);
    expect(model.provisional).toBe(true); expect(model.item(0)?.path).toBe(a);
    const retry = async (target: number) => {
      await new Promise<void>(resolve => {
        const unsubscribe = model.subscribe(() => {
          if (phases.length === target && (model.error === 'Search exceeded 12 seconds' || !model.provisional)) { unsubscribe(); resolve(); }
        });
        model.retrySearch();
      });
    };
    await retry(3);
    expect(model.error).toBe('Search exceeded 12 seconds'); expect(model.total).toBe(1);
    model.enter(); expect(opened).toBe(1);
    await retry(4); expect(model.provisional).toBe(false); model.enter();
    expect(web).toBe(1); expect(phases).toEqual(['preview', 'exact', 'exact', 'exact']);
    model.setQuery('next'); model.enter(); expect(web).toBe(1); expect(model.current).toBeUndefined();
    clearTimeout((model as any).debounce);
  } finally { backend.api = saved; if (old === undefined) delete g.window; else g.window = old; }
});

test('a live update revokes zero immediately; a retry after an empty preview restores keyboard focus', async () => {
  const model = new Model(), saved = backend.api;
  model.query = 'comet'; model.autoUpdate = true;
  let web = 0, requests = 0;
  model.searchWeb = async () => { web++; };
  const m = model as any, g = globalThis as any, old = g.document;
  g.document = { hidden: false };
  model.loadPins = async () => {};
  try {
    backend.api = (async () => ({ ...reply([]), coverage: { matched: 0 }, complete: true })) as typeof backend.api;
    await m.runSearch(0, false); model.enter(); expect(web).toBe(1);
    backend.api = (async () => { model.enter(); throw new Error('offline'); }) as typeof backend.api;
    await m.runSearch(0, true, 'home1'); model.enter(); expect(web).toBe(1);
    m.liveRevision = 'home1';
    backend.api = (async (url: string) => {
      if (url.startsWith('/v1/updates')) return { watching: true, revision: 2 };
      requests++; return { ...reply([]), partial: {} };
    }) as typeof backend.api;
    await m.poll(); await m.poll(); expect(requests).toBe(1);
    expect(model.provisional).toBe(true);
    backend.api = (async () => reply([a])) as typeof backend.api;
    await m.runSearch(m.generation, true);
    expect(model.current?.path).toBe(a); expect([...model.rows]).toEqual([0]);
  } finally { backend.api = saved; if (old === undefined) delete g.document; else g.document = old; }
});
