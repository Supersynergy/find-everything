// Storage Inspector; mirrors SpaceInspector.swift on top of `fe space analyze`.
import { useEffect, useState } from 'preact/hooks';
import { backend } from './backend';
import { Icon } from './icons';
import { baseName, type Model } from './model';
import { humanSize, relTime } from './query';

const count = (n: number, noun: string) => `${n.toLocaleString()} ${noun}${n === 1 ? '' : 's'}`;

interface Row { path: string; name: string; isDir: boolean; bytes: number; files: number; share: number; staleBytes: number; category: string }
interface FileRow { path: string; name: string; parent: string; bytes: number; mtimeMs: number; category: string; ageDays?: number }
interface Report {
  indexName: string; elapsedMs: number; pumAvailable: boolean;
  volume: { totalBytes: number; availableBytes: number; usedBytes: number; freeBytes: number };
  summary: { totalBytes: number; fileCount: number; folderCount: number; bloatBytes: number; duplicateWasteBytes: number; duplicateGroups: number; staleBytes: number };
  folders: Row[]; largest: FileRow[]; stale: FileRow[]; duplicatesReadBytes: number;
  categories: { id: string; label: string; bytes: number; files: number; share: number; searchQuery: string }[];
  extensions: { ext: string; bytes: number; files: number; share: number }[];
  bloat: { id: string; title: string; path: string; safety: string; bytes: number; files: number; reason: string; cleanCommand?: string; trashable: boolean }[];
  duplicates: { hash: string; sizeBytes: number; copies: number; reclaimableBytes: number; name: string; verification: string; files: { path: string; keepRecommended: boolean }[] }[];
}
const MODES: [string, string][] = [['folders', 'Folders'], ['bloat', 'Cleanup'], ['duplicates', 'Duplicates'], ['largest', 'Largest'], ['types', 'Types'], ['stale', 'Stale'], ['volume', 'Volume']];
const percent = (s: number) => s > 0 && s < 0.001 ? '<0.1%' : (s * 100).toFixed(1) + '%';

export function Storage({ m }: { m: Model }) {
  const initial = m.current ? (m.current.dir ? m.current.path : m.current.path.replace(/\/[^/]*$/, '') || '/') : m.env.home;
  const [root, setRoot] = useState(initial);
  const [draft, setDraft] = useState(initial);
  const [mode, setMode] = useState('folders');
  const [map, setMap] = useState(false);
  const [minDup, setMinDup] = useState('100KiB');
  const [days, setDays] = useState(90);
  const [filter, setFilter] = useState('');
  const [expanded, setExpanded] = useState('');
  const [report, setReport] = useState<Report>();
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pum, setPum] = useState<string>();

  async function run(next: { root?: string; mode?: string; minDup?: string; days?: number } = {}) {
    const r = (next.root ?? root).replace(/^~/, m.env.home), md = next.mode ?? mode;
    if (!r.startsWith('/')) return setError('Choose an absolute folder path.');
    setRoot(r); setDraft(r); setRunning(true); setError('');
    const api = ['folders', 'volume', 'types'].includes(md) ? 'overview' : md;
    try {
      const args = ['space', 'analyze', r, '--mode', api, '--stale-days', String(next.days ?? days), '--json'];
      const min = (next.minDup ?? minDup).trim();
      if (min) args.push('--min-size', min);
      setReport(await backend.feJson<Report>(args, 'space'));
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    setRunning(false);
  }
  useEffect(() => { run(); return () => { backend.jobSignal('space', 'stop'); }; }, []);
  const open = (next: string) => { setMode(next); if (next === 'duplicates' || next === 'stale') run({ mode: next }); };

  async function trash(title: string, paths: string[]) {
    const answer = await m.ask({ title: 'Move to Trash?', message: `Move ${paths.length === 1 ? `"${title}"` : `${paths.length} items (${title})`} to the Trash? You can restore them anytime from Trash.`, ok: 'Move to Trash', cancel: 'Cancel', danger: true });
    if (!answer.ok) return;
    try { const n = await backend.trash(paths); setNotice(`Moved ${n} item(s) to the Trash (reversible).`); run(); }
    catch (e) { setError(String(e)); }
  }
  async function clean(title: string, command: string) {
    if (!(await m.ask({ title: `Clean ${title}?`, message: `This runs the official safe cache command:\n\n${command}\n\nOnly cached/regenerable files are cleared.`, ok: 'Run Cleanup', cancel: 'Cancel' })).ok) return;
    setNotice(`Running: ${command}…`);
    try { await backend.runClean(command); setNotice('Done: ' + command); run(); }
    catch (e) { setError(String(e)); }
  }
  const checkPum = () => { setPum('Checking installed toolchains…'); backend.pumStatus().then(out => setPum(out.trim() || 'pum returned no output.')).catch(e => setPum(String(e))); };
  const reveal = (path: string) => <button class="mini" title="Show in File Manager" aria-label={'Show ' + baseName(path)} onClick={() => backend.reveal([path])}><Icon name="folder" /></button>;
  const bin = (title: string, paths: string[]) => <button class="mini danger-text" title="Move to Trash" aria-label={'Trash ' + title} onClick={() => trash(title, paths)}><Icon name="trash" /></button>;
  const bar = (share: number) => <span class="share"><i style={{ width: Math.min(100, share * 100) + '%' }} /></span>;
  const card = (title: string, value: string, subtitle: string, target: string) => <button class={'card' + (mode === target ? ' active' : '')} onClick={() => open(target)}><small>{title}</small><b>{value}</b><small>{subtitle}</small></button>;
  const crumbs = [['/', '/'], ...root.split('/').filter(Boolean).map((p, i, all) => [p, '/' + all.slice(0, i + 1).join('/')])];
  const quick: [string, string][] = [['Home', m.env.home], ['Downloads', m.env.home + '/Downloads'], ['Documents', m.env.home + '/Documents'], ['Apps', '/usr/share/applications'], ['All (/)', '/']];

  function content(r: Report) {
    if (mode === 'folders') {
      const rows = r.folders.filter(f => f.name.toLowerCase().includes(filter.toLowerCase()));
      return <>
        <div class="row"><input class="grow" aria-label="Filter visible folders" placeholder="Filter visible folders…" value={filter} onInput={e => setFilter(e.currentTarget.value)} /><span class="muted">Click any folder to drill down instantly</span></div>
        {map ? <div class="treemap">{rows.slice(0, 18).map((f, i) => <button key={f.path} class={'tile c' + (i % 8)} style={{ flexGrow: Math.max(1, f.bytes) }} title={`${f.path} · ${humanSize(f.bytes)}`} onClick={() => f.isDir ? run({ root: f.path }) : backend.reveal([f.path])}><b>{f.name}</b><span>{humanSize(f.bytes)}</span><small>{percent(f.share)}</small></button>)}</div>
          : <ul>{rows.map(f => <li key={f.path}><Icon name={f.isDir ? 'folder' : 'doc'} /><span class="grow"><button class="link" onClick={() => f.isDir ? run({ root: f.path }) : backend.reveal([f.path])}>{f.name}</button>{f.staleBytes > f.bytes / 2 && f.bytes >= 50 << 20 && <em>Mostly stale</em>}<small>{count(f.files, 'file')}{f.isDir ? '' : ' · ' + f.category}</small></span>{bar(f.share)}<span class="num">{percent(f.share)}</span><span class="num">{humanSize(f.bytes)}</span>{reveal(f.path)}{bin(f.name, [f.path])}</li>)}</ul>}
      </>;
    }
    if (mode === 'bloat') return <>
      <div class="row"><span class="grow">Safe-first cleanup: nothing is deleted automatically. All actions require confirmation.</span><b>Total detected: {humanSize(r.summary.bloatBytes)}</b></div>
      {!r.bloat.length ? <div class="empty">No major caches, build artifacts, or installers detected in this scope.</div> : <ul>{r.bloat.map(b => <li key={b.id}><em class={b.safety}>{b.safety === 'safe_cache' ? 'Safe Cache' : b.safety === 'safe_rebuild' ? 'Rebuildable' : 'Review'}</em><span class="grow"><b>{b.title}</b><small>{b.reason}</small><small class="mono">{b.path}</small></span><span class="num">{humanSize(b.bytes)}</span>
        {b.cleanCommand ? <button title={'Runs: ' + b.cleanCommand} onClick={() => clean(b.title, b.cleanCommand!)}>Safe Clean</button> : b.trashable && <button onClick={() => trash(b.title, [b.path])}>Trash</button>}{reveal(b.path)}</li>)}</ul>}
    </>;
    if (mode === 'duplicates') return <>
      <div class="row"><span class="muted">Min. file size:</span>{['10KiB', '100KiB', '1MiB', '10MiB', '50MiB'].map(p => <button key={p} class={minDup === p ? 'active' : ''} onClick={() => { setMinDup(p); run({ minDup: p }); }}>{p}</button>)}
        <input aria-label="Custom" placeholder="Custom" value={minDup} onInput={e => setMinDup(e.currentTarget.value)} onKeyDown={e => { if (e.key === 'Enter') run(); }} /><span class="grow" /><span class="muted">Read: {humanSize(r.duplicatesReadBytes)} · {r.duplicates.length} verified groups</span></div>
      {!r.duplicates.length ? <div class="empty">No verified duplicates found above {minDup}.<small>Try lowering Min. file size (e.g. 10KiB) to catch smaller duplicate files.</small></div> : <ul>{r.duplicates.map(g => { const id = g.hash + g.sizeBytes + g.name; const extras = g.files.filter(f => !f.keepRecommended).map(f => f.path); return <li key={id} class="column">
        <div class="row"><span class="grow"><b>{g.name}</b> {g.copies}× {humanSize(g.sizeBytes)} <em>{g.verification === 'sha256' ? 'SHA-256' : '3-Point Sample'}</em><small>Reclaimable: {humanSize(g.reclaimableBytes)} (keeping 1 copy)</small></span>
          <button onClick={() => trash(`${g.copies - 1} duplicate copies of ${g.name}`, extras)}>Trash {g.copies - 1} Extra</button><button class="mini" aria-label="Show copies" onClick={() => setExpanded(expanded === id ? '' : id)}><Icon name={expanded === id ? 'up' : 'down'} /></button></div>
        {(expanded === id || g.files.length <= 3) && g.files.map(f => <div class="row" key={f.path}><em class={f.keepRecommended ? 'safe_cache' : 'review'}>{f.keepRecommended ? 'KEEP' : 'EXTRA'}</em><code class="grow">{f.path}</code>{reveal(f.path)}{!f.keepRecommended && bin(baseName(f.path), [f.path])}</div>)}
      </li>; })}</ul>}
    </>;
    if (mode === 'largest' || mode === 'stale') {
      const files = mode === 'largest' ? r.largest : r.stale;
      const max = Math.max(1, files[0]?.bytes ?? 1);
      return <>
        {mode === 'stale' && <div class="row"><span class="muted">Not modified for</span>{[30, 90, 180, 365].map(d => <button key={d} class={days === d ? 'active' : ''} onClick={() => { setDays(d); run({ days: d }); }}>{d} days</button>)}<span class="grow" /><span>{humanSize(r.summary.staleBytes)}</span></div>}
        <ul>{files.map(f => <li key={f.path}><span class="grow"><b>{f.name}</b> <em>{f.category}</em><small class="mono">{f.parent}</small></span>{mode === 'stale' && <span class="num">{relTime(f.mtimeMs)}</span>}{bar(f.bytes / max)}<span class="num">{humanSize(f.bytes)}</span>{reveal(f.path)}{bin(f.name, [f.path])}</li>)}</ul>
      </>;
    }
    if (mode === 'types') return <div class="split">
      <ul><li><b>Categories</b></li>{r.categories.map(c => <li key={c.id}><span class="grow"><button class="link" title="Search this category in the main window" onClick={() => { m.set({ showStorage: false }); m.replaceQuery(c.searchQuery); }}>{c.label}</button><small>{c.files.toLocaleString()} files</small></span>{bar(c.share)}<span class="num">{humanSize(c.bytes)}</span></li>)}</ul>
      <ul><li><b>Extensions</b></li>{r.extensions.map(x => <li key={x.ext}><span class="grow">{x.ext || '(none)'}<small>{count(x.files, 'file')}</small></span>{bar(x.share)}<span class="num">{humanSize(x.bytes)}</span></li>)}</ul>
    </div>;
    const v = r.volume, used = v.totalBytes ? v.usedBytes / v.totalBytes : 0;
    return <div class="volume"><h3>Volume Capacity</h3><div class="share wide"><i style={{ width: used * 100 + '%' }} /></div><dl><dt>Total</dt><dd>{humanSize(v.totalBytes)}</dd><dt>Used</dt><dd>{humanSize(v.usedBytes)}</dd><dt>Available</dt><dd>{humanSize(v.availableBytes)}</dd><dt>Free</dt><dd>{humanSize(v.freeBytes)}</dd></dl>
      <button onClick={() => { m.set({ showStorage: false }); m.replaceQuery(`in:"${root.endsWith('/') ? root : root + '/'}" sort:big`); }}>Search This Folder in Main Window</button></div>;
  }

  return <div class="overlay center dim"><div class="storage" role="dialog" aria-label="Storage Inspector">
    <div class="row"><Icon name="drive" /><h2>Storage Inspector</h2>{report && <span class="muted">Index: {report.indexName} · {report.elapsedMs} ms</span>}{running && <span class="spinner" />}<span class="grow" />
      {report?.pumAvailable && <button onClick={checkPum}>PUM Health</button>}
      <button onClick={() => { m.set({ showStorage: false }); m.focusSearch(); }}>Done</button></div>
    {pum && <div class="pum"><div class="row"><b class="grow">PUM Package Health (Read-Only)</b><button onClick={checkPum}>Refresh</button><button onClick={() => setPum(undefined)}>Dismiss</button></div><pre>{pum}</pre></div>}
    <div class="row"><input class="grow" aria-label="Folder path" value={draft} onInput={e => setDraft(e.currentTarget.value)} onKeyDown={e => { if (e.key === 'Enter') run({ root: draft }); }} />
      <button onClick={async () => { const [f] = await backend.pickFolders('Choose a folder'); if (f) run({ root: f }); }}>Choose…</button>
      {running ? <button onClick={() => backend.jobSignal('space', 'stop')}>Stop</button> : <button class="primary" onClick={() => run({ root: draft })}>Analyze</button>}</div>
    <div class="row crumbs">{crumbs.map(([label, path]) => <button key={path} class="link" onClick={() => run({ root: path })}>{label}</button>)}<span class="grow" />{quick.map(([label, path]) => <button key={label} class={root === path ? 'active' : ''} onClick={() => run({ root: path })}>{label}</button>)}</div>
    {report && <div class="cards">
      {card('Analyzed Size', humanSize(report.summary.totalBytes), `${count(report.summary.fileCount, 'file')} · ${count(report.summary.folderCount, 'item')}`, 'folders')}
      {card('Reclaimable Bloat', humanSize(report.summary.bloatBytes), `${report.bloat.length} caches, builds & installers`, 'bloat')}
      {card('Verified Duplicates', humanSize(report.summary.duplicateWasteBytes), `${report.summary.duplicateGroups} groups · safe keep-1`, 'duplicates')}
      {card('Disk Available', humanSize(report.volume.availableBytes), `of ${humanSize(report.volume.totalBytes)}`, 'volume')}
    </div>}
    <div class="row"><div class="segmented grow" role="tablist" aria-label="Mode">{MODES.map(([id, label]) => <button role="tab" key={id} aria-selected={mode === id} class={mode === id ? 'active' : ''} onClick={() => open(id)}>{label}</button>)}</div>
      {mode === 'folders' && <div class="segmented"><button class={map ? '' : 'active'} aria-label="List view" onClick={() => setMap(false)}>List</button><button class={map ? 'active' : ''} aria-label="Treemap view" onClick={() => setMap(true)}>Map</button></div>}</div>
    {notice && <div class="banner ok"><span class="grow">{notice}</span><button onClick={() => setNotice('')}>Dismiss</button></div>}
    {error && <div class="banner" role="alert"><span class="grow">{error}</span><button onClick={() => setError('')}>Dismiss</button></div>}
    <div class="storage-body">{report ? content(report) : running ? <div class="empty">Analyzing indexed storage…<small>Instant SQLite index aggregation</small></div> : <div class="empty">Ready to inspect disk usage<button class="primary" onClick={() => run()}>Analyze Now</button></div>}</div>
  </div></div>;
}
