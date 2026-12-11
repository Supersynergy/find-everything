import { test, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareModelFiles } from '../runtime/worker.mjs';

const audio = 'onnx/audio.onnx', text = 'onnx/text.onnx';
const weights = { [audio]: 'audio-model-test', [text]: 'text-model-test' };
const catalog = Object.fromEntries(Object.entries(weights).map(([name, data]) => [name, [data.length, createHash('sha256').update(data).digest('hex')]]));

test('local model-server double: interruption leaves no ready marker, retry reuses verified weights', async () => {
  const runtime = await mkdtemp(join(tmpdir(), 'fe-model-resume-'));
  try {
    const calls: string[] = [];
    await expect(prepareModelFiles(runtime, 'fixture', catalog, async (name: keyof typeof weights) => {
      calls.push(name);
      if (name === text) throw new Error('test connection lost');
      return new Response(weights[name]);
    })).rejects.toThrow('test connection lost');
    expect(await readFile(join(runtime, 'model', audio), 'utf8')).toBe(weights[audio]);
    await expect(readFile(join(runtime, 'ready.json'))).rejects.toHaveProperty('code', 'ENOENT');
    expect(calls).toEqual([audio, text]);
    calls.length = 0;
    const result = await prepareModelFiles(runtime, 'fixture', catalog, async (name: keyof typeof weights) => {
      calls.push(name);
      return new Response(weights[name]);
    });
    expect(result.ready).toBe(true);
    expect(calls).toEqual([text]);
    expect(JSON.parse(await readFile(join(runtime, 'ready.json'), 'utf8')).files[text].bytes).toBe(weights[text].length);
  } finally { await rm(runtime, { recursive: true, force: true }); }
});

test('local model-server double: wrong hash is rejected even at the expected size', async () => {
  const runtime = await mkdtemp(join(tmpdir(), 'fe-model-hash-'));
  try {
    const responses = (name: keyof typeof weights) => new Response(name === audio ? weights[audio] : 'x'.repeat(weights[text].length));
    await expect(prepareModelFiles(runtime, 'fixture', catalog, responses)).rejects.toThrow(`Integrity failure: ${text}`);
    await expect(readFile(join(runtime, 'ready.json'))).rejects.toHaveProperty('code', 'ENOENT');
    await writeFile(join(runtime, 'model', audio), 'x'.repeat(weights[audio].length));
    const calls: string[] = [];
    await prepareModelFiles(runtime, 'fixture', catalog, (name: keyof typeof weights) => {
      calls.push(name);
      return new Response(weights[name]);
    });
    expect(calls).toEqual([audio, text]);
  } finally { await rm(runtime, { recursive: true, force: true }); }
});
