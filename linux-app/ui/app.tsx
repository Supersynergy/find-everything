// Main window; mirrors SearchView, RootView and the AppKit key handling in main.swift.
import { render } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { backend } from './backend';
import { FileIcon, Icon } from './icons';
import { baseName, dirName, isTextFile, model, scopeLabel, SYSTEM_SCOPES, useModel, type Item, type Model } from './model';
import * as Q from './query';
import { Settings } from './settings';
import { Storage } from './storage';
import { applyTheme } from './theme';

const px = (n: number) => `${n}px`; // Preact 11 no longer appends units to numbers
const toolbarButton = (label: string, title: string, icon: string, onClick: () => void, active = false, disabled = false) =>
  <button class={'tool' + (active ? ' active' : '')} aria-label={label} title={title} disabled={disabled} onClick={onClick}><Icon name={icon} filled={icon === 'star' && active} /></button>;

const scopeIcon = (s: string) => s === 'all' ? 'globe' : s === 'home' ? 'home' : s === 'downloads' ? 'download' : s === 'documents' ? 'doc' : s === 'applications' ? 'app' : s === 'everything' ? 'stack' : 'folder';
const compactCount = (n?: number) => !n ? '' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n);

function ScopePopover({ m }: { m: Model }) {
  const [confirm, setConfirm] = useState<string>();
  const system = [...SYSTEM_SCOPES, ...(m.savedScopes.includes('everything') ? ['everything'] : [])];
  const folders = m.savedScopes.filter(s => s !== 'everything');
  const row = (s: string, removable: boolean, hint = '') => {
    const info = m.info(s), indexed = !!info?.exists;
    const path = info?.paths[0]?.replace(m.env.home, '~');
    return <div class={'scope-row' + (m.scope === s ? ' selected' : '')} key={s}>
      <button class="scope-main" aria-label={scopeLabel(s)} onClick={() => m.selectScope(s)}>
        <span class={'dot' + (indexed ? ' on' : '')} /><Icon name={scopeIcon(s)} size={12} />
        <span class="scope-name">{scopeLabel(s)}{m.scope === s && <span class="here"><Icon name="check" size={10} /></span>}{removable && path && <small>{path}</small>}</span>
        <span class="muted">{compactCount(info?.count) || (indexed ? '' : 'empty')}</span><span class="muted mono">{hint}</span>
      </button>
      {indexed && <button class="mini" aria-label={'Refresh ' + scopeLabel(s)} title={`Smart refresh ${scopeLabel(s)} without full rebuild`} disabled={m.indexing} onClick={() => { m.set({ showScopes: false }); m.refreshScope(s); }}><Icon name="sync" size={11} /></button>}
      {removable && <button class="mini" aria-label={'Remove ' + s} title="Remove from Find Everything (files on disk stay untouched)" disabled={m.indexing} onClick={() => setConfirm(s)}><Icon name="close" size={10} /></button>}
      {confirm === s && <div class="confirm"><span>De-index? Original files stay safe.</span><button onClick={() => setConfirm(undefined)}>Cancel</button><button class="danger" onClick={() => m.deindexScope(s, false)}>Remove</button></div>}
    </div>;
  };
  return <div class="popover scopes">
    <header><b>Search Scopes</b><span class="muted">{m.indexed.length} indexed</span></header>
    <div class="scroll">
      <h6>SYSTEM</h6>
      {system.map(s => row(s, s === 'everything', ({ home: 'Ctrl+1', downloads: 'Ctrl+2', documents: 'Ctrl+3', applications: 'Ctrl+4', all: 'Ctrl+5' } as Record<string, string>)[s]))}
      <h6>FOLDERS & PROJECTS{folders.length > 0 && <span>× removes index only</span>}</h6>
      {folders.length ? folders.map(s => row(s, true)) : <p class="muted pad">No custom folders yet. Click below to add any folder or project.</p>}
    </div>
    <footer>
      <button class="accent-soft" disabled={m.indexing} onClick={() => m.indexFolder()}><Icon name="plus" /> Add Folder or Project…</button>
      <div class="row"><button class="grow" disabled={m.indexing} onClick={() => m.extendWithFolder()}>Extend current…</button><button onClick={() => m.set({ showScopes: false, showOptions: true, settingsPage: 'Indexes' })}>Manage…</button></div>
    </footer>
  </div>;
}

function Toolbar({ m }: { m: Model }) {
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => { if (input.current) input.current.value = m.query; }, [m.queryRevision]);
  useEffect(() => { input.current?.focus(); }, []);
  const favorites = Q.value('favorites', m.query) === 'true';
  return <div class="toolbar">
    <label class="searchbox">
      <Icon name="search" />
      <input id="search" ref={input} aria-label="Search files and folders" placeholder="Search files, folders or filters…" spellcheck={false} autocomplete="off"
        onInput={e => m.setQuery(e.currentTarget.value)} onFocus={() => { if (m.resultsFocused) m.set({ resultsFocused: false }); }} />
      {m.query && <button class="mini" aria-label="Clear search" title="Clear search · Esc" onClick={() => m.clearQuery()}><Icon name="clear" /></button>}
    </label>
    <div class="anchor">
      <button class="scope-button" aria-label={'Search scope: ' + scopeLabel(m.scope)} title="Switch, refresh, add, or remove search scopes · Ctrl+1–5" onClick={() => m.set({ showScopes: !m.showScopes })}>
        <Icon name={scopeIcon(m.scope)} size={12} /><span>{scopeLabel(m.scope)}</span><small>{compactCount(m.info(m.scope)?.count)}</small><Icon name="chevrons" size={10} />
      </button>
      {m.showScopes && <ScopePopover m={m} />}
    </div>
    <span class="rule" />
    <button class={'tool text' + (m.includesContents ? ' active' : '')} aria-label="Include file contents" title="Also search indexed text inside files · Ctrl+Shift+I" onClick={() => m.setIncludeContents(!m.includesContents)}>
      <Icon name={m.includesContents ? 'contents' : 'doc'} /> {m.includesContents ? 'Names + contents' : 'Names'}
    </button>
    <div class="anchor">
      {toolbarButton('Saved searches', 'Saved searches & bookmarks', 'bookmark', () => m.set({ showSaved: !m.showSaved }), m.saved.length > 0)}
      {m.showSaved && <div class="popover menu right">
        <button onClick={() => { m.saveSearch(); m.set({ showSaved: false }); }}>Save current search</button>
        {m.saved.length > 0 && <hr />}
        {m.saved.map(s => <div class="row" key={s.id}><button class="grow" onClick={() => m.openSaved(s)}>{s.query || s.index + ' · All files'}</button><button class="mini" aria-label={`Remove saved search ${s.query}`} title="Delete saved search" onClick={() => m.removeSaved(s)}><Icon name="close" size={10} /></button></div>)}
      </div>}
    </div>
    {toolbarButton(m.showSortBar ? 'Collapse sort bar' : 'Expand sort bar', 'Sort options · Ctrl+Shift+S', 'sort', () => m.set({ showSortBar: !m.showSortBar }), m.showSortBar || !!Q.value('sort', m.query))}
    <span class={favorites ? 'fav-on' : ''}>{toolbarButton('Filter favorites', 'Favorites only · combine with other filters', 'star', () => m.setOption('favorites', favorites ? undefined : 'true'), favorites)}</span>
    <span class="rule" />
    {m.indexing || m.syncing ? <button class="tool" aria-label="Smart catch-up index" disabled><span class="spinner" /></button> : toolbarButton('Smart catch-up index', `Smart catch-up ${scopeLabel(m.scope)}`, 'sync', () => m.refreshScope(m.scope))}
    {toolbarButton('Index folder or project', 'Add a folder or project index', 'folderPlus', () => m.indexFolder(), false, m.indexing)}
    {toolbarButton(m.showDetail ? 'Hide preview pane' : 'Show preview pane', 'Toggle preview pane · Ctrl+D', 'sidebar', () => m.toggleDetail(), m.showDetail)}
    {toolbarButton(m.windowMode ? 'Switch to popup mode' : 'Switch to window mode', 'Switch window / popup · Ctrl+Shift+W', m.windowMode ? 'compress' : 'window', () => m.toggleWindowMode())}
    {toolbarButton('Storage Inspector', 'Storage Inspector — Disk usage, duplicates & safe cleanup · Ctrl+Alt+S', 'drive', () => m.set({ showStorage: true }))}
    {toolbarButton('Search options', 'Settings & De-index · Ctrl+,', 'gear', () => m.set({ showOptions: !m.showOptions }), m.showOptions)}
  </div>;
}

function QuickFilters({ m }: { m: Model }) {
  const active = (k: string, v: string) => Q.value(k, m.query)?.toLowerCase() === v;
  const any = Q.CHIPS.some(([, k, v]) => active(k, v)) || Q.value('in', m.query) !== undefined || Q.value('favorites', m.query) === 'true';
  return <div class="chips">
    <div class="chip-scroll">{Q.CHIPS.filter(([label]) => !m.display.hiddenFilters.includes(label)).map(([label, k, v]) => <button key={label} class={'chip' + (active(k, v) ? ' active' : '')} aria-label={'Filter: ' + label} onClick={() => m.setOption(k, active(k, v) ? undefined : v)}>{label}</button>)}</div>
    {any && <button class="chip reset" title="Clear active quick filters and keep your search words" onClick={() => m.replaceQuery(['sort','dm','ext','type','size','favorites','in'].reduce((q, k) => Q.setting(k, undefined, q), m.query))}>Reset</button>}
  </div>;
}

function FilterPopover({ m, column }: { m: Model; column: Q.Column }) {
  const key = column === 'type' ? 'ext' : Q.columnKey(column);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  // Before paint, so a late reset can never erase what is already being typed.
  useLayoutEffect(() => { setDraft(Q.unquoted(Q.value(key, m.query))); setError(''); }, [column, Q.value(key, m.query)]);
  const title = { name: 'Filename contains', path: 'Folder or path contains', type: 'Extensions · mp3, wav, flac', size: 'Size · 1m..10m or >=500k', modified: 'Changed within · 14d' }[column];
  const apply = () => {
    let v = draft.trim();
    if (!v) return;
    if (column === 'type') {
      const ext = Q.extensionFilter(v);
      if (!ext) return setError('Use extensions such as mp3, wav or flac');
      v = ext; m.query = Q.columnClear('type', m.query);
    }
    m.setOption(key, column === 'name' || column === 'path' ? Q.quoted(v) : v);
  };
  const check = (label: string, k: string, on: string) => <label class="check"><input type="checkbox" checked={Q.value(k, m.query) === on} onChange={e => m.setOption(k, e.currentTarget.checked ? on : undefined)} /> {label}</label>;
  return <div class="popover filters">
    <div class="row">{Q.COLUMNS.map(c => <button key={c} class={'tab' + (c === column ? ' active' : '')} aria-label={Q.columnTitle(c) + ' filter row'} onClick={() => m.set({ columnFilter: c })}>{Q.columnTitle(c)}</button>)}
      <span class="grow" /><button class="mini" aria-label="Collapse filter bar" onClick={() => m.set({ columnFilter: undefined })}><Icon name="up" /></button></div>
    {Q.PRESETS[column] && <div class="row wrap">{Q.PRESETS[column]!.map(([label, v]) => <button key={v} class={Q.value(Q.columnKey(column), m.query) === v ? 'active' : ''} onClick={() => { if (column === 'type') m.query = Q.setting('ext', undefined, m.query); m.setOption(Q.columnKey(column), v); }}>{label}</button>)}</div>}
    <div class="row"><span class="field">{title}</span><input class="grow" aria-label={title} value={draft} onInput={e => setDraft(e.currentTarget.value)} onKeyDown={e => { if (e.key === 'Enter') apply(); }} />
      <button onClick={apply} disabled={!draft.trim()}>Apply</button>
      {column === 'path' && <button disabled={!m.current} onClick={() => m.searchInFolder().then(() => m.set({ columnFilter: 'path' }))}>Selected folder</button>}
      <button aria-label={`Clear ${Q.columnTitle(column)} filter row`} disabled={!Q.columnFilters(column, m.query).length} onClick={() => m.replaceQuery(Q.columnClear(column, m.query))}>Clear</button></div>
    {(error || m.error) && <div class="error">{error || m.error}</div>}
    <div class="row"><button disabled={!m.query} title="Search the entire current text literally" onClick={() => m.replaceQuery('literal:' + Q.quoted(m.query))}>Literal text</button>
      <label class="check">Case <select aria-label="Case" value={Q.value('case', m.query) ?? 'smart'} onChange={e => m.setOption('case', e.currentTarget.value)}><option value="smart">Smart</option><option value="yes">Match</option><option value="no">Ignore</option></select></label>
      {check('Whole words', 'word', 'yes')}</div>
    <div class="row">{check('Favorites only', 'favorites', 'true')}{check('All indexed files', 'view', 'all')}</div>
  </div>;
}

function columnsTemplate(m: Model) {
  const d = m.display;
  // The Name column gives way in the narrow popup instead of pushing Size and Modified out of the window.
  const name = d.compact && d.showPath ? `minmax(110px,${d.nameColumnWidth}px) minmax(120px,1fr)` : 'minmax(96px,1fr)';
  return [d.showIcons ? (d.compact ? '16px' : '24px') : '16px', name, d.showType ? '48px' : '', d.showSize ? '68px' : '', d.showModified ? '72px' : ''].filter(Boolean).join(' ');
}

function Columns({ m }: { m: Model }) {
  const d = m.display;
  const sort = Q.value('sort', m.query);
  const heading = (c: Q.Column) => {
    const filtered = Q.columnFilters(c, m.query).length > 0;
    const direction = Q.SORTS[c].findIndex(s => s[1] === sort);
    return <div class={'heading ' + c}>
      <button aria-label={'Sort by ' + Q.columnTitle(c)} title={`Sort by ${Q.columnTitle(c)} · click again to reverse · right-click to filter`} onClick={() => m.setOption('sort', Q.nextSort(c, m.query))} onContextMenu={e => { e.preventDefault(); m.set({ columnFilter: c }); }}>
        {Q.columnTitle(c)} <span class="arrow">{direction < 0 ? '↕' : (c === 'modified' ? direction === 0 : direction === 1) ? '↓' : '↑'}</span>{filtered && <i />}
      </button>
      {c === 'name' && d.compact && d.showPath && <span class="resize" title="Drag to resize Name column · double-click to reset" onDblClick={() => m.setDisplay({ nameColumnWidth: 240 })}
        onPointerDown={e => {
          const start = e.clientX, width = d.nameColumnWidth;
          const move = (ev: PointerEvent) => { m.display = { ...m.display, nameColumnWidth: Math.round(Math.min(560, Math.max(120, width + ev.clientX - start))) }; m.emit(); };
          const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); m.persist(); };
          addEventListener('pointermove', move); addEventListener('pointerup', up);
        }} />}
    </div>;
  };
  const active = Q.COLUMNS.filter(c => Q.columnFilters(c, m.query).length);
  const favorites = Q.value('favorites', m.query) === 'true';
  let folder = Q.unquoted(Q.value('in', m.query)).trim();
  if (folder.startsWith('~')) folder = folder.replace('~', m.env.home);
  const parts = folder.startsWith('/') ? folder.split('/').filter(Boolean) : [];
  const go = (target: string) => m.replaceQuery(Q.restricting(m.query, target));
  return <div class={'columns' + (m.showDetail && m.current && m.total ? ' with-preview' : '')}>
    <div class="grid" style={{ gridTemplateColumns: columnsTemplate(m) }}>
      <div class="anchor"><button class="mini" aria-label={m.columnFilter ? 'Collapse filter bar' : 'Expand filter bar'} title="Filters · Ctrl+Shift+3" onClick={() => m.set({ columnFilter: m.columnFilter ? undefined : 'name' })}><Icon name="filter" /></button>
        {m.columnFilter && <FilterPopover m={m} column={m.columnFilter} />}</div>
      {heading('name')}
      {d.compact && d.showPath && heading('path')}
      {d.showType && heading('type')}{d.showSize && heading('size')}{d.showModified && heading('modified')}
    </div>
    {folder.startsWith('/') && <div class="crumbs"><Icon name="folder" size={11} />
      <button onClick={() => go('/')}>/</button>
      {parts.map((p, i) => <><span class="muted">›</span><button onClick={() => go('/' + parts.slice(0, i + 1).join('/'))}>{p}</button></>)}
      {parts.length > 1 && <button aria-label="Parent folder" title="Step up to parent folder" onClick={() => go('/' + parts.slice(0, -1).join('/'))}>↖</button>}
      <button aria-label="Exit folder filter" onClick={() => m.replaceQuery(Q.columnClear('path', m.query))}><Icon name="clear" size={11} /></button></div>}
    {(active.length > 0 || favorites) && <div class="active-filters">
      {favorites && <button aria-label="Clear favorites filter" onClick={() => m.setOption('favorites', undefined)}>★ Favorites ×</button>}
      {active.map(c => <button key={c} aria-label={`Clear ${Q.columnTitle(c)} filter`} onClick={() => m.replaceQuery(Q.columnClear(c, m.query))}>{Q.columnTitle(c)}: {Q.columnSummary(c, m.query)} ×</button>)}
      <span class="grow" /><button class="link" onClick={() => m.replaceQuery(Q.setting('favorites', undefined, Q.COLUMNS.reduce((q, c) => Q.columnClear(c, q), m.query)))}>Clear filters</button>
    </div>}
  </div>;
}

function SortBar({ m }: { m: Model }) {
  return <div class="sortbar"><b>Sort</b><div class="chip-scroll">
    {Q.COLUMNS.flatMap(c => Q.SORTS[c].map(([label, v]) => <button key={v} class={Q.value('sort', m.query) === v ? 'active' : ''} onClick={() => m.setOption('sort', v)}>{Q.columnTitle(c)} · {label}</button>))}
  </div><button class="link" onClick={() => m.setOption('sort', undefined)}>Default</button><button class="mini" aria-label="Collapse sort bar" onClick={() => m.set({ showSortBar: false })}><Icon name="up" /></button></div>;
}

function groupOf(m: Model, item: Item) { return m.pins.has(item.path) ? 'FAVORITES' : m.opens[item.path] ? 'RECENT' : 'RESULTS'; }

/** Virtual list: only visible rows exist; very long result sets scale the scrollbar. */
function Table({ m }: { m: Model }) {
  const host = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(400);
  const d = m.display;
  const rowHeight = Math.round((d.compact ? 28 : 44) + (d.fontSize - 13) * 2);
  const full = m.total * rowHeight, limit = 8_000_000;
  const scale = full > limit ? (full - height) / (limit - height) : 1;
  const virtualTop = top * scale;
  const first = Math.max(0, Math.floor(virtualTop / rowHeight) - 4);
  const last = Math.min(m.total - 1, Math.ceil((virtualTop + height) / rowHeight) + 4);
  useEffect(() => { const o = new ResizeObserver(([e]) => setHeight(e.contentRect.height)); o.observe(host.current!); return () => o.disconnect(); }, []);
  useEffect(() => { if (last >= first) m.need(first, last); }, [first, last, m.snapshot, m.provisional, m.searching]);
  useLayoutEffect(() => {
    const el = host.current!;
    const y = m.selected * rowHeight;
    if (y < el.scrollTop * scale) el.scrollTop = y / scale;
    else if (y + rowHeight > el.scrollTop * scale + el.clientHeight) el.scrollTop = (y + rowHeight - el.clientHeight) / scale;
    setTop(el.scrollTop);
  }, [m.scrollRequest]);
  const rows = [];
  for (let row = first; row <= last; row++) {
    const item = m.item(row);
    const selected = m.rows.has(row);
    const y = row * rowHeight - virtualTop + top;
    if (!item) { rows.push(<div class="result placeholder" key={row} style={{ top: px(y), height: px(rowHeight) }}>…</div>); continue; }
    const folder = item.dir === true;
    const directory = dirName(item.path).replace(m.env.home, '~');
    const group = d.groupResults && d.habitRanking ? groupOf(m, item) : undefined;
    const previous = row > 0 ? m.item(row - 1) : undefined;
    rows.push(<div key={row} role="option" aria-selected={selected} data-path={item.path} class={'result grid' + (selected ? ' selected' : '') + (row % 2 && d.stripedRows ? ' stripe' : '')} style={{ top: px(y), height: px(rowHeight), gridTemplateColumns: columnsTemplate(m) }}
      onMouseDown={e => {
        if (e.button === 2) { if (!m.rows.has(row)) m.select(row, false); return; }
        m.resultsFocused = true;
        if (e.altKey) { m.select(row, false); m.searchInFolder(); }
        else if (e.ctrlKey || e.metaKey) m.toggleRow(row);
        else if (e.shiftKey) m.selectRange(row);
        else m.select(row, false);
      }}
      onDblClick={() => m.openSelection()}
      onContextMenu={e => { e.preventDefault(); m.set({ context: { x: e.clientX, y: e.clientY }, resultsFocused: true }); }}>
      {group && (!previous || groupOf(m, previous) !== group) && <span class="group">{group}</span>}
      {d.showIcons ? <FileIcon name={item.name} dir={folder} size={d.compact ? 16 : 24} /> : <span />}
      {d.compact && d.showPath ? <><span class="name">{m.pins.has(item.path) && <em aria-label="Favorite">★</em>}{item.name}</span><span class="path">{directory}</span></>
        : <span class="stack"><span class="name">{m.pins.has(item.path) && <em aria-label="Favorite">★</em>}{item.name}</span>{!d.compact && d.showPath && <span class="path">{directory}</span>}</span>}
      {d.showType && <span class="type">{folder ? 'Folder' : item.name.includes('.') ? item.name.split('.').pop()!.toUpperCase() : ''}</span>}
      {d.showSize && <span class="size">{folder || item.size === undefined ? '—' : Q.humanSize(item.size)}</span>}
      {d.showModified && <span class="modified" title={item.mtime ? new Date(item.mtime).toLocaleString() : 'Modification date is not indexed'}>{item.mtime ? Q.relTime(item.mtime) : '—'}</span>}
    </div>);
  }
  return <div id="results" ref={host} class="table" role="listbox" aria-label="Results" aria-multiselectable tabIndex={-1} onScroll={e => setTop(e.currentTarget.scrollTop)}>
    <div style={{ height: px(Math.min(full, limit)), position: 'relative' }}>{rows}</div>
  </div>;
}

function Preview({ m, path, large = false }: { m: Model; path: string; large?: boolean }) {
  const [state, setState] = useState<{ url?: string | null; text?: string | null; size?: number; mtime?: number; dir?: boolean }>({});
  useEffect(() => {
    let live = true;
    setState({});
    (async () => {
      const [s] = await backend.stat([path]);
      // Size and date first; a PDF page or a large image can take a moment.
      if (live) setState({ size: s.size, mtime: s.mtime, dir: s.dir });
      const url = s.dir ? null : await backend.mediaUrl(path).catch(() => null);
      const text = !url && !s.dir && isTextFile(path) ? await backend.readText(path, 100_000).catch(() => null) : null;
      if (live) setState({ url, text: text?.slice(0, large ? 40000 : 6000), size: s.size, mtime: s.mtime, dir: s.dir });
    })().catch(() => {});
    return () => { live = false; };
  }, [path]);
  const ext = path.split('.').pop()!.toLowerCase();
  const audio = ['mp3','wav','ogg','opus','flac','m4a','aac'].includes(ext), video = ['mp4','m4v','mov','webm'].includes(ext);
  return <div class={'preview' + (large ? ' large' : '')}>
    {state.url ? audio ? <audio controls autoplay={m.view.autoplayPreview} src={state.url} /> : video ? <video controls autoplay={m.view.autoplayPreview} src={state.url} /> : <img src={state.url} alt={baseName(path)} />
      : <FileIcon name={baseName(path)} dir={state.dir} size={48} />}
    <h3>{baseName(path)}</h3>
    <dl><dt>PATH</dt><dd>{path}</dd><dt>SIZE</dt><dd>{state.size === undefined ? '—' : Q.humanSize(state.size)}</dd><dt>MODIFIED</dt><dd>{state.mtime ? new Date(state.mtime).toLocaleString() : '—'}</dd></dl>
    {state.text && <pre>{state.text}</pre>}
  </div>;
}

function Footer({ m }: { m: Model }) {
  const p = m.progress;
  const fraction = p?.phase === 'prepare' && p.totalBytes ? Math.min(0.99, (p.bytesRead ?? 0) / p.totalBytes) : undefined;
  const small = (label: string, fn: () => void) => <button class="pill" onClick={fn}>{label}</button>;
  return <div class="footer">
    <button class="mini" aria-label="Search details" title="Search details and index coverage" onClick={() => m.set({ showOptions: true, settingsPage: 'Indexes' })}><Icon name="info" /></button>
    {m.indexing ? <div class="indexing">
      <div class="grow" role="status" aria-label={'Indexing progress for ' + m.indexingTarget}>
        <div class="row"><b>{p ? `${m.indexingTarget} · ${p.paused ? 'Indexing paused' : p.phase === 'scan' ? 'Discovering files' : p.phase === 'prepare' ? 'Preparing search' : 'Index ready'}` : m.indexingStatus}</b><span class="grow" />{p && <span>{p.files.toLocaleString()} files {fraction !== undefined && `${Math.floor(fraction * 100)}%`}</span>}</div>
        <div class={'bar' + (fraction === undefined && !p?.paused ? ' busy' : '')}><i style={{ width: fraction === undefined ? undefined : fraction * 100 + '%' }} /></div>
      </div>
      {p && <button aria-label={p.paused ? 'Continue indexing' : 'Pause indexing'} onClick={() => m.pauseIndexing()}><Icon name={p.paused ? 'play' : 'pause'} size={11} /></button>}
      <button aria-label="Cancel indexing" onClick={() => m.stopIndexing()}><Icon name="stop" size={10} /></button>
    </div> : <>
      {m.syncing ? <span><span class="spinner" /> {m.syncNote}</span>
        : m.rows.size > 1 ? <span class="selection"><b>{m.selectionSummary}</b>{small('Copy Paths', m.copyPaths)}{small('Copy Details', m.copyDetails)}{small('Copy Files', () => m.copyFiles())}{small('Open', () => m.openSelection())}<button class="mini" title="Clear multi-selection" aria-label="Clear multi-selection" onClick={() => m.select(m.selected, false)}><Icon name="clear" size={10} /></button></span>
        : m.hint ? <span>{m.hint}</span> : m.toast ? <span role="status" class="toast">{m.toast}</span>
        : m.view.keyboardHints ? <span class="hints">{m.resultsFocused ? 'Space Preview · ↵ Open · Tab Actions' : '↑↓ Results · Ctrl+F Search · Ctrl+K Actions'}</span> : null}
      <span class="grow" />
      {['new','old'].includes(Q.value('sort', m.query) ?? '') && /reconcil|pending|snapshot is old/i.test(m.note) && <span title={m.note}>Dates may be incomplete</span>}
      {m.current && <button class="mini" aria-label="Search in selected folder" title="Search in selected folder · Alt-Click row · Ctrl+Alt+F" onClick={() => m.searchInFolder()}><Icon name="folder" /></button>}
      <button class="mini" aria-label="Refresh results" title="Refresh results · Ctrl+R" onClick={() => m.refreshResults()}><Icon name="refresh" /></button>
      <span class="count">{m.total ? `${m.total}${m.provisional ? '+' : ''} results · ${m.lastMs}ms` : scopeLabel(m.scope)}</span>
      <button class="mini" aria-label="Search help" title="Keyboard shortcuts Ctrl+/" onClick={() => m.set({ showHelp: true })}><Icon name="help" /></button>
      <button class="mini" aria-label="Actions" title="Actions Ctrl+K" onClick={() => m.openActions()}><Icon name="more" /></button>
    </>}
  </div>;
}

function ActionPanel({ m }: { m: Model }) {
  const a = m.actions!;
  useLayoutEffect(() => { document.querySelector('.actions .selected')?.scrollIntoView({ block: 'nearest' }); }, [a.sel]);
  return <div class="overlay right" onMouseDown={e => { if (e.target === e.currentTarget) m.set({ actions: undefined }); }}>
    <div class="actions" role="menu">
      <h6>{a.filter ? 'FILTER: ' + a.filter.toUpperCase() : a.menu === 'root' ? 'ACTIONS' : a.menu === 'openWith' ? '← OPEN WITH' : '← SCOPE'}</h6>
      <div class="scroll">{m.actionItems.map((item, i) => <button role="menuitem" key={item.title} class={i === a.sel ? 'selected' : ''} onClick={() => { a.sel = i; m.runAction(i); }}><span>{item.title}</span>{item.hint && <kbd>{item.hint}</kbd>}</button>)}</div>
      {!m.actionItems.length && <p class="muted pad">No matches</p>}
    </div>
  </div>;
}

const HELP: [string, string][] = [
  ['Navigate', '↑ ↓ · Ctrl+N Ctrl+P · PgUp PgDn · Home End'], ['History', 'Alt+↑ / Alt+↓ past queries · Ctrl+⌫ clear line · Ctrl+Z restore'], ['Path', 'Shift+Tab parent dir · Ctrl+L / Ctrl+F search field'],
  ['Open', '↵ open · Ctrl+↵ folder · Alt+↵ reveal · Space / Ctrl+Y preview'], ['Actions', 'Ctrl+K or Tab · type to filter · → submenu · ← back'], ['File', 'Ctrl+C path · Ctrl+Shift+C name · Ctrl+Alt+C file'], ['File 2', 'Ctrl+I info · Ctrl+P pin · Ctrl+⌫ trash'],
  ['Tools', 'Ctrl+T terminal · Ctrl+R refresh results · Ctrl+Shift+R rebuild index'], ['Scope', 'Ctrl+1–Ctrl+5 · Ctrl+Alt+← Ctrl+Alt+→ cycle'], ['Query', 'ext:md · *.pdf · type:image · !tmp · "exact" · a|b'], ['Query 2', 'audio: duration:<1s · channels:1 · samplerate:>=44.1k'],
  ['Describe', '(kurze düstere Lasersounds) · local audio ranking'], ['Options', 'Ctrl+, · automatic updates · details · audio tools'], ['Panel', 'Ctrl+Shift+W window / popup · Alt+Space toggle · Ctrl+W hide'],
];

/** Clipboard commands for the search field; webviews block scripted paste. */
async function editSearch(m: Model, action: 'cut' | 'copy' | 'paste') {
  const input = document.querySelector<HTMLInputElement>('#search')!;
  const start = input.selectionStart ?? 0, end = input.selectionEnd ?? 0;
  if (action !== 'paste') { if (end > start) await backend.copyText(input.value.slice(start, end)); else return; }
  if (action !== 'copy') { input.setRangeText(action === 'cut' ? '' : (await backend.readClipboard() ?? ''), start, end, 'end'); m.setQuery(input.value); }
  input.focus();
}

function MenuBar({ m }: { m: Model }) {
  const [open, setOpen] = useState<string>();
  const items: Record<string, ([string, string, () => void] | null)[]> = {
    'Find Everything': [['About Find Everything', '', () => m.set({ showAbout: true })], null, ['Settings…', 'Ctrl+,', () => m.set({ showOptions: true })], ['Smart Catch-Up Current Index', '', () => m.refreshScope(m.scope)], ['Switch Window / Popup', 'Ctrl+Shift+W', () => m.toggleWindowMode()], null, ['Hide Find Everything', 'Ctrl+W', () => m.hide()], ['Quit Find Everything', 'Ctrl+Q', () => m.quit()]],
    File: [['Open Selected', '↵', () => m.openSelection()], ['Open Containing Folder', 'Ctrl+↵', () => m.openFolder()], ['Show in File Manager', 'Ctrl+O', () => m.reveal()], ['Quick Look Preview', 'Ctrl+Y', () => m.preview()], ['Open in Terminal', 'Ctrl+T', () => m.terminal()], null, ['Add Folder or Project to Index…', '', () => m.indexFolder()], ['Extend Current Index with Folder…', '', () => m.extendWithFolder()], ['De-index Folder…', '', () => m.deindexFolder()], null, ['Close Window', 'Ctrl+W', () => m.hide()]],
    Edit: [['Undo', 'Ctrl+Z', () => { m.restoreCleared() || document.execCommand('undo'); }], ['Redo', 'Ctrl+Shift+Z', () => document.execCommand('redo')], null, ['Cut', 'Ctrl+X', () => editSearch(m, 'cut')], ['Copy', 'Ctrl+C', () => editSearch(m, 'copy')], ['Paste', 'Ctrl+V', () => editSearch(m, 'paste')], ['Select All', 'Ctrl+A', () => m.focusSearch(true)], null, ['Copy Selected Path(s)', '', m.copyPaths], ['Copy Selected Name(s)', 'Ctrl+Shift+C', m.copyNames], ['Copy Details (Name · Size · Date · Path)', '', m.copyDetails], ['Copy Quoted Shell Paths', '', m.copyShellPaths], ['Copy as Markdown Links', '', m.copyMarkdown], ['Copy File(s)', 'Ctrl+Alt+C', () => m.copyFiles()], null, ['Select All Results', 'Ctrl+Alt+A', () => m.selectAllResults()], ['Focus Search', 'Ctrl+F', () => m.focusSearch(true)], ['Search in Selected Folder', 'Ctrl+Alt+F', () => m.searchInFolder()]],
    View: [['Toggle Preview Pane', 'Ctrl+D', () => m.toggleDetail()], ['Toggle Quick Filter Bar', '', () => m.setDisplay({ showQuickFilters: !m.display.showQuickFilters })], ['Toggle Sort Bar', 'Ctrl+Shift+S', () => m.set({ showSortBar: !m.showSortBar })], ['Toggle Compact Rows', '', () => m.setDisplay({ compact: !m.display.compact })], ['Toggle Names + Contents', 'Ctrl+Shift+I', () => m.setIncludeContents(!m.includesContents)], ['Favorites Only', '', () => m.setOption('favorites', Q.value('favorites', m.query) === 'true' ? undefined : 'true')], null, ['Refresh Results', 'Ctrl+R', () => m.refreshResults()], ['Storage Inspector…', 'Ctrl+Alt+S', () => m.set({ showStorage: true })], null,
      ['Smart Filter Presets', 'heading', () => {}], ['Largest Files (>100 MB)', '', () => m.preset('size:>100m sort:big')], ['Stale Files (>90 Days)', '', () => m.preset('dm:>90d sort:big')], ['AI Models (GGUF, SafeTensors, ONNX)', '', () => m.preset('type:model sort:big')], ['Modified Today', '', () => m.preset('dm:today sort:new')], ['All PDFs (ext:pdf)', '', () => m.preset('ext:pdf sort:new')]],
    Index: [['Smart Catch-Up Index', '', () => m.catchUp()], ['Extend Index with Folder…', '', () => m.extendWithFolder()], ['Add Folder or Project…', '', () => m.indexFolder()], null, ['De-index Selected Folder', '', () => m.deindexFolder(true)], ['De-index Folder…', '', () => m.deindexFolder()], ['De-index Current Scope…', '', () => m.deindexScope(m.scope)], null, ...SYSTEM_SCOPES.slice(1).concat('all').map((s, i): [string, string, () => void] => ['Switch Scope: ' + scopeLabel(s), 'Ctrl+' + (i + 1), () => m.selectScope(s)]), null, ['Rebuild Current Index', 'Ctrl+Shift+R', () => m.rebuild()], ['Manage Indexes & Exclusions…', '', () => m.set({ showOptions: true, settingsPage: 'Indexes' })]],
    Window: [['Minimize', '', () => { backend.window('minimize'); }], ['Zoom', '', () => { backend.window('zoom'); }], null, ['Switch Window / Popup', '', () => m.toggleWindowMode()]],
    Help: [['Keyboard Shortcuts', 'Ctrl+/', () => m.set({ showHelp: true })], ['Action Panel', 'Ctrl+K', () => m.openActions()]],
  };
  return <nav class="menubar">{Object.entries(items).map(([title, list]) => <div class="anchor" key={title}>
    <button class={open === title ? 'active' : ''} onMouseDown={e => e.preventDefault()} onClick={() => setOpen(open === title ? undefined : title)} onMouseEnter={() => open && setOpen(title)}>{title}</button>
    {open === title && <><div class="backdrop" onMouseDown={() => setOpen(undefined)} /><div class="popover menu" role="menu">{list.map((entry, i) => entry ? entry[1] === 'heading' ? <h6 key={entry[0]}>{entry[0]}</h6> : <button role="menuitem" key={entry[0]} onMouseDown={e => e.preventDefault()} onClick={() => { setOpen(undefined); entry[2](); }}><span>{entry[0]}</span><kbd>{entry[1]}</kbd></button> : <hr key={i} />)}</div></>}
  </div>)}</nav>;
}

function ContextMenu({ m }: { m: Model }) {
  const c = m.context!;
  const [apps, setApps] = useState<{ id: string; name: string }[]>();
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { const el = ref.current!; el.style.left = Math.max(4, Math.min(c.x, innerWidth - el.offsetWidth - 4)) + 'px'; el.style.top = Math.max(4, Math.min(c.y, innerHeight - el.offsetHeight - 4)) + 'px'; });
  const count = m.rows.size, s = count > 1 ? 's' : '';
  const entry = (label: string, run: () => void) => <button role="menuitem" onClick={() => { m.set({ context: undefined }); run(); }}>{label}</button>;
  return <div class="overlay" onMouseDown={e => { if (e.target === e.currentTarget) m.set({ context: undefined }); }}>
    <div class="popover menu context" ref={ref} role="menu">
      {apps ? <>
        <button onClick={() => setApps(undefined)}>← Open With</button><hr />
        {apps.map(a => entry(a.name, () => m.openSelection(a.id)))}
        <hr />{entry('Other…', () => m.chooseAppForSelection())}
      </> : <>
        {entry(count > 1 ? `Open ${count} Items` : 'Open', () => m.openSelection())}
        <button role="menuitem" onClick={() => backend.appsFor(m.current?.path).then(setApps)}>Open With ▸</button>
        {entry('Quick Look', () => m.preview())}
        {entry('Open Containing Folder', () => m.openFolder())}
        {entry('Show in File Manager', () => m.reveal())}<hr />
        {entry('Copy Path' + s, m.copyPaths)}{entry('Copy Name' + s, m.copyNames)}{entry('Copy Details (Name · Size · Date · Path)', m.copyDetails)}{entry('Copy Shell Path' + s, m.copyShellPaths)}{entry('Copy Markdown Link' + s, m.copyMarkdown)}{entry('Copy File' + s, () => m.copyFiles())}<hr />
        {count > 1 ? <>{entry('Filter by Selected File Types', () => m.filterByTypes())}{entry(`Move ${count} Items to Trash`, () => m.trash())}</> : <>
          {entry('Search in This Folder', () => m.searchInFolder())}{entry('De-index This Folder', () => m.deindexFolder(true))}{entry('Open in Terminal', () => m.terminal())}{entry('Copy Contents', () => m.copyContents())}{entry('Duplicate', () => m.duplicate())}{entry('Compress', () => m.compress())}{entry('Share…', () => m.share())}{entry('Get Info', () => m.getInfo())}<hr />{entry('Move to Trash', () => m.trash())}
        </>}
      </>}
    </div>
  </div>;
}

function Modal({ m }: { m: Model }) {
  const d = m.dialog!;
  const [checked, setChecked] = useState(false);
  const [choice, setChoice] = useState(d.options?.[0]?.value);
  return <div class="overlay center dim"><div class="modal" role="dialog" aria-label={d.title}>
    <h3>{d.title}</h3>
    {d.message && <p>{d.message}</p>}
    {d.rows && <dl>{d.rows.map(([k, v]) => <><dt>{k}</dt><dd>{v}</dd></>)}</dl>}
    {d.options && <select size={10} aria-label={d.title} value={choice} onChange={e => setChoice(e.currentTarget.value)}>{d.options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</select>}
    {d.checkbox && <label class="check"><input type="checkbox" checked={checked} onChange={e => setChecked(e.currentTarget.checked)} /> {d.checkbox}</label>}
    <div class="row end">{d.cancel && <button onClick={() => d.done({ ok: false, checked })}>{d.cancel}</button>}<button class={d.danger ? 'danger' : 'primary'} onClick={() => d.done({ ok: true, checked, choice })}>{d.ok ?? 'OK'}</button></div>
  </div></div>;
}

function handleKey(m: Model, e: KeyboardEvent) {
  const mod = e.ctrlKey || e.metaKey, shift = e.shiftKey, alt = e.altKey;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const combo = [mod && 'C', alt && 'A', shift && 'S'].filter(Boolean).join('') + ':' + (e.code.startsWith('Digit') ? e.code.slice(5) : key);
  const take = () => { e.preventDefault(); e.stopPropagation(); };
  const done = (fn: () => unknown) => { take(); fn(); };
  if (m.dialog) { if (key === 'Escape') done(() => m.dialog!.done({ ok: false, checked: false })); return; }
  if (key === 'Escape') {
    if (m.context) return done(() => m.set({ context: undefined }));
    if (m.quickLook) return done(() => { m.set({ quickLook: undefined }); m.focusResults(); });
    if (m.showAbout) return done(() => m.set({ showAbout: false }));
    if (m.showHelp) return done(() => m.set({ showHelp: false }));
    if (!m.actions) {
      if (m.showStorage) return done(() => { m.set({ showStorage: false }); m.focusSearch(); });
      if (m.showOptions) return done(() => m.set({ showOptions: false }));
      if (m.columnFilter) return done(() => m.set({ columnFilter: undefined }));
      if (m.showScopes || m.showSaved) return done(() => m.set({ showScopes: false, showSaved: false }));
      if (m.showSortBar) return done(() => m.set({ showSortBar: false }));
    }
  }
  const globals: Record<string, () => unknown> = {
    'C:q': () => m.quit(), 'C:w': () => m.hide(), 'CS:w': () => m.toggleWindowMode(), 'C:,': () => m.set({ showOptions: !m.showOptions }), 'CS:d': () => m.saveSearch(),
    'C:l': () => m.focusSearch(true), 'C:f': () => m.focusSearch(true), 'CS:3': () => m.set({ columnFilter: m.columnFilter ? undefined : 'name' }), 'CS:i': () => m.setIncludeContents(!m.includesContents),
    'CA:f': () => m.searchInFolder(), 'CS:s': () => m.set({ showSortBar: !m.showSortBar }), 'CS:p': () => m.setOption('favorites', Q.value('favorites', m.query) === 'true' ? undefined : 'true'),
    'C:k': () => m.actions ? m.set({ actions: undefined }) : m.openActions(), 'CA:s': () => m.set({ showStorage: true }),
  };
  if (globals[combo]) return done(globals[combo]);
  if (m.showStorage || m.showOptions || m.columnFilter) return;
  const target = e.target as HTMLElement;
  if ((target.tagName === 'INPUT' && target.id !== 'search') || target.tagName === 'SELECT') return;
  if (m.showHelp) return done(() => m.set({ showHelp: false }));
  if (combo === 'C:/') return done(() => m.set({ showHelp: true }));
  if (m.quickLook) {
    if (key === ' ') return done(() => { m.set({ quickLook: undefined }); m.focusResults(); });
    if (key === 'ArrowDown' || key === 'ArrowUp') return done(() => {
      const step = key === 'ArrowDown' ? 1 : -1;
      if (m.quickLook!.length > 1) m.set({ quickIndex: (m.quickIndex + step + m.quickLook!.length) % m.quickLook!.length });
      else m.select(m.selected + step);
    });
    return;
  }
  const a = m.actions;
  if (a) {
    take();
    const last = m.actionItems.length - 1;
    if (key === 'Tab') a.menu = 'root', m.actions = undefined;
    else if (key === 'ArrowDown' || combo === 'C:n') a.sel = Math.min(a.sel + 1, last);
    else if (key === 'ArrowUp' || combo === 'C:p') a.sel = Math.max(a.sel - 1, 0);
    else if (key === 'Enter' || key === 'ArrowRight') return m.runAction(a.sel);
    else if (key === 'ArrowLeft') Object.assign(a, a.menu !== 'root' ? { menu: 'root', sel: 0, filter: '' } : {});
    else if (key === 'Escape') { if (a.filter) a.filter = ''; else if (a.menu !== 'root') a.menu = 'root'; else m.actions = undefined; a.sel = 0; }
    else if (key === 'Backspace') { a.filter = a.filter.slice(0, -1); a.sel = 0; }
    else if (!mod && !alt && e.key.length === 1) { a.filter += e.key; a.sel = 0; }
    return m.emit();
  }
  const results = m.resultsFocused;
  const page = Math.max(1, Math.floor((innerHeight - 150) / 28));
  const move = (d: number) => done(() => { const row = results ? m.selected + d : m.selected; m.focusResults(); m.select(row); });
  switch (combo) {
    case 'S:ArrowDown': if (results) done(() => m.selectRange(m.selected + 1)); return;
    case 'S:ArrowUp': if (results) done(() => m.selectRange(m.selected - 1)); return;
    case ': ': if (results) done(() => m.preview()); return;
    case ':ArrowDown': case 'C:n': return move(1);
    case ':ArrowUp': case 'C:p': if (combo === 'C:p' && results) return done(() => m.togglePin()); return move(-1);
    case 'A:ArrowUp': return done(() => m.historyMove(1));
    case 'A:ArrowDown': return done(() => m.historyMove(-1));
    case ':PageUp': return done(() => m.select(m.selected - page));
    case ':PageDown': return done(() => m.select(m.selected + page));
    case ':Home': case 'C:ArrowUp': if (results) done(() => m.select(0)); return;
    case ':End': case 'C:ArrowDown': if (results) done(() => m.select(m.total - 1)); return;
    case ':Enter': return done(() => m.enter());
    case 'C:Enter': return done(() => m.openFolder());
    case 'A:Enter': return done(() => m.current && m.reveal(m.current.path));
    case ':Escape': return done(() => results ? m.focusSearch() : m.query ? m.clearQuery() : m.hide());
    case 'C:z': if (!results && !m.query) done(() => m.restoreCleared()); return;
    case ':ArrowLeft': if (results) done(() => m.focusSearch()); return;
    case ':ArrowRight': if (results) done(() => m.openActions()); return;
    case ':Backspace': if (results) done(() => { m.replaceQuery(m.query.slice(0, -1)); m.focusSearch(); }); return;
    case ':Tab': return done(() => m.openActions());
    case 'S:Tab':
      if (/^[~/]/.test(m.query)) done(() => { let s = m.query.replace(/\/$/, '').replace(/\/[^/]*$/, ''); if (!s) s = '/'; if (s === '~') s = '~/'; m.replaceQuery(s); });
      return;
    case 'C:d': return done(() => m.toggleDetail());
    case 'C:i': return done(() => m.getInfo());
    case 'C:o': return done(() => m.reveal());
    case 'C:c': if (results) done(m.copyPaths); return;
    case 'CS:c': return done(m.copyNames);
    case 'CA:c': return done(() => m.copyFiles());
    case 'CAS:c': return done(() => m.copyContents());
    case 'C:t': return done(() => m.terminal());
    case 'C:y': return done(() => m.preview());
    case 'C:r': return done(() => m.refreshResults());
    case 'CS:r': return done(() => m.rebuild());
    case 'C:Backspace': return done(() => results ? m.trash() : m.clearQuery());
    case 'CA:a': return done(() => m.selectAllResults());
    case 'CA:ArrowRight': return done(() => m.cycleScope(1));
    case 'CA:ArrowLeft': return done(() => m.cycleScope(-1));
    case 'C:1': return done(() => m.selectScope('home'));
    case 'C:2': return done(() => m.selectScope('downloads'));
    case 'C:3': return done(() => m.selectScope('documents'));
    case 'C:4': return done(() => m.selectScope('applications'));
    case 'C:5': return done(() => m.selectScope('all'));
    case 'C:6': return done(() => m.indexFolder());
  }
  if (results && !mod && !alt && e.key.length === 1) done(() => { m.replaceQuery(Q.replacingText(e.key, m.query)); m.focusSearch(); });
}

function Setup({ m }: { m: Model }) {
  return <div class="setup">
    <h2>Find Everything</h2>
    <p>Install fd, ripgrep and fzf with your package manager.<br />This app does not download or run missing tools for you.</p>
    <code>sudo apt install fd-find ripgrep fzf</code><code>sudo dnf install fd-find ripgrep fzf</code>
    <button class="link" onClick={() => backend.openUrl('https://github.com/Supersynergy/find-everything/blob/master/docs/LINUX.md')}>Read setup instructions</button>
    <button class="primary" onClick={() => m.start()}>Check tools again</button>
  </div>;
}

function App() {
  const m = useModel();
  useEffect(() => {
    const keys = (e: KeyboardEvent) => handleKey(model, e);
    addEventListener('keydown', keys, true);
    const noMenu = (e: Event) => { if ((e.target as HTMLElement).tagName !== 'INPUT') e.preventDefault(); };
    addEventListener('contextmenu', noMenu);
    return () => { removeEventListener('keydown', keys, true); removeEventListener('contextmenu', noMenu); };
  }, []);
  useEffect(() => { document.documentElement.dataset.theme = m.display.appearance; document.documentElement.style.setProperty('--font', m.display.fontSize + 'px'); applyTheme(m.display); });
  if (!m.ready) return <div class="empty">Starting…</div>;
  if (m.setupNeeded) return <Setup m={m} />;
  const error = m.actionError ?? m.error;
  return <div class="app" data-mode={m.windowMode ? 'window' : 'popup'}>
    {m.windowMode && <MenuBar m={m} />}
    <Toolbar m={m} />
    {m.display.showQuickFilters && Q.CHIPS.some(([label]) => !m.display.hiddenFilters.includes(label)) && <QuickFilters m={m} />}
    <Columns m={m} />
    {m.showSortBar && <SortBar m={m} />}
    {error && <div class="banner" role="alert"><span class="grow">{error}</span>
      {m.actionError ? <button onClick={() => m.set({ actionError: undefined })}>Dismiss</button>
        : error.includes('semantic setup') ? <button onClick={() => m.sounds(true)}>Set up sound search</button>
        : m.needsIndex ? <><button onClick={() => m.rebuild()}>Index {scopeLabel(m.scope)}</button><button onClick={() => m.indexFolder()}>Index Folder…</button></>
        : <button onClick={() => m.retrySearch()}>Retry</button>}
    </div>}
    <main>
      {m.indexing && !m.progress ? <div class="empty"><span class="spinner" /><p>{m.indexingStatus}</p><button onClick={() => m.stopIndexing()}>Stop</button></div>
        : !m.total ? <div class="empty"><p>{m.indexing ? 'Your files will appear when the index is ready' : m.searching ? 'Searching…' : m.provisional ? (m.error ? 'Search incomplete' : 'Checking all results…') : m.needsIndex ? 'No saved index for this scope' : m.unknownProperties ? 'No matches with known file properties' : 'No matches'}</p>
          {!m.indexing && !m.searching && !m.provisional && !m.error && m.query.length > 1 && <small>{m.unknownProperties ? `Size/date are unknown for ${m.unknownProperties} matching paths. See Search details.` : 'Try a name, ext:pdf, or open search help.'}</small>}</div>
        : <><Table m={m} />{m.showDetail && m.current && <Preview m={m} path={m.current.path} />}</>}
    </main>
    <Footer m={m} />
    {m.showOptions && <Settings m={m} />}
    {m.showStorage && <Storage m={m} />}
    {m.actions && <ActionPanel m={m} />}
    {m.context && <ContextMenu m={m} />}
    {m.quickLook && <div class="overlay center dim" onMouseDown={e => { if (e.target === e.currentTarget) m.set({ quickLook: undefined }); }}><div class="quicklook" role="dialog" aria-label="Quick Look"><Preview m={m} large path={m.quickLook[m.quickIndex] ?? m.quickLook[0]} /></div></div>}
    {m.showHelp && <div class="overlay center" onMouseDown={() => m.set({ showHelp: false })}><div class="help" role="dialog" aria-label="Keyboard Shortcuts"><h6>KEYBOARD SHORTCUTS</h6>{HELP.map(([k, v]) => <div class="row" key={k}><b>{k}</b><span class="muted">{v}</span></div>)}<small class="muted">any key closes</small></div></div>}
    {m.showAbout && <div class="overlay center dim" onMouseDown={() => m.set({ showAbout: false })}><div class="modal about" role="dialog" aria-label="About Find Everything"><h3>Find Everything</h3><p><b>Made by SuperSynergy</b><br />Local-first file search for Linux and macOS<br />© 2026 SuperSynergy · MIT License</p>
      <div class="row"><button class="link" onClick={() => backend.openUrl('https://github.com/Supersynergy')}>github.com/Supersynergy</button><button class="link" onClick={() => backend.openUrl('https://github.com/Supersynergy/find-everything')}>find-everything</button></div></div></div>}
    {m.dialog && <Modal m={m} key={m.dialog.title} />}
  </div>;
}

render(<App />, document.getElementById('root')!);
model.start();
