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
