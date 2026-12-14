// Settings popover; same six sections and labels as SearchSettings.swift.
import { useEffect, useState } from 'preact/hooks';
import { backend } from './backend';
import { Icon } from './icons';
import { scopeLabel, type Display, type Model } from './model';
import * as Q from './query';
import { DEFAULT_THEME, earlierTheme, finishTheme, FINISHES, isHex, PRESETS, presetName } from './theme';

const PAGES = ['Appearance', 'Search', 'Opening', 'Indexes', 'Audio', 'Help'];

export function Settings({ m }: { m: Model }) {
  const [ext, setExt] = useState('');
  const [openingError, setOpeningError] = useState('');
  const page = m.settingsPage;
  useEffect(() => { if (page === 'Indexes') m.loadExclusions(); }, [page, m.scope]);
  const toggle = (label: string, checked: boolean, change: (on: boolean) => void, disabled = false) =>
    <label class="check"><input type="checkbox" checked={checked} disabled={disabled} onChange={e => change(e.currentTarget.checked)} /> {label}</label>;
  const display = (label: string, key: keyof Display, disabled = false) => toggle(label, m.display[key] as boolean, on => m.setDisplay({ [key]: on }), disabled);
  const view = (label: string, key: keyof Q.ViewOptions) => toggle(label, m.view[key] as boolean, on => m.setView({ [key]: on }));
  const slider = (label: string, key: 'fontSize' | 'nameColumnWidth', min: number, max: number, step: number) =>
    <label class="row">{label}<input class="grow" type="range" aria-label={label} min={min} max={max} step={step} value={m.display[key]} onInput={e => m.setDisplay({ [key]: Number(e.currentTarget.value) })} /><span class="mono">{m.display[key]} pt</span></label>;
  const select = <T extends string | number>(label: string, value: T, options: [T, string][], change: (v: T) => void) =>
    <label class="row">{label}<select aria-label={label} value={String(value)} onChange={e => change(options.find(o => String(o[0]) === e.currentTarget.value)![0])}>{options.map(([v, text]) => <option key={String(v)} value={String(v)}>{text}</option>)}</select></label>;
  const color = (label: string, key: 'themeAccent' | 'themeAccent2') => <div class="row">
    <span class="field">{label}</span>
    <input type="color" aria-label={label + ' swatch'} value={m.display[key]} onInput={e => m.setDisplay({ [key]: e.currentTarget.value })} />
    <input class="hex mono" aria-label={label} maxLength={7} spellcheck={false} value={m.display[key]} onInput={e => { const v = e.currentTarget.value.trim().toLowerCase(); if (isHex(v)) m.setDisplay({ [key]: v }); }} />
  </div>;
  const range = (label: string, key: 'themeTint' | 'themeRadius', max: number, unit: string) =>
    <label class="row"><span class="field">{label}</span><input class="grow" type="range" aria-label={label} min={0} max={max} step={1} value={m.display[key]} onInput={e => m.setDisplay({ [key]: Number(e.currentTarget.value) })} /><span class="mono">{m.display[key]}{unit}</span></label>;
  const note = (text: string) => <p class="note">{text}</p>;
  const button = (label: string, run: () => void, disabled = false) => <button disabled={disabled} onClick={run}>{label}</button>;
  const busy = m.indexing;

  return <div class="overlay right top" onMouseDown={e => { if (e.target === e.currentTarget) m.set({ showOptions: false }); }}>
    <div class="settings" role="dialog" aria-label="Settings">
      <div class="row"><h2 class="grow">Settings</h2><button class="mini" aria-label="Close settings" onClick={() => m.set({ showOptions: false })}><Icon name="close" /></button></div>
      <div class="segmented" role="tablist" aria-label="Settings section">{PAGES.map(p => <button role="tab" key={p} aria-selected={p === page} class={p === page ? 'active' : ''} onClick={() => m.set({ settingsPage: p })}>{p}</button>)}</div>
      <div class="scroll">
        {page === 'Appearance' && <>
          <div class="row">Mode<div class="segmented grow">{(['system', 'light', 'dark'] as const).map(t => <button key={t} class={m.display.appearance === t ? 'active' : ''} onClick={() => m.setDisplay({ appearance: t })}>{t[0].toUpperCase() + t.slice(1)}</button>)}</div></div>
          <div class="row"><b class="grow">Color theme</b>{button('Reset theme', () => m.setDisplay({ ...DEFAULT_THEME }), presetName(m.display) === 'Sage')}</div>
          <div class="swatches" role="radiogroup" aria-label="Color theme">
            {FINISHES.map(([name, a, b]) => { const chosen = presetName(m.display) === name; return <button key={name} role="radio" aria-checked={chosen} class={'swatch' + (chosen ? ' chosen' : '')}
              onClick={() => m.setDisplay(finishTheme(a, b))}><i style={{ background: a }} />{name}{chosen && <Icon name="check" size={12} />}</button>; })}
          </div>
          <details><summary>Customize colors and corners</summary>
            <div class="stack">
              {color('Accent color', 'themeAccent')}
              {m.display.gradientOutlines && color('Gradient color', 'themeAccent2')}
              {range('Background tint', 'themeTint', 16, ' %')}
              {range('Corner radius', 'themeRadius', 14, ' px')}
              <div class="row">{display('Gradient outlines', 'gradientOutlines')}<span class="grow" />
                <select aria-label="Earlier themes" value="" onChange={e => { const p = PRESETS.find(x => x[0] === e.currentTarget.value); if (p) m.setDisplay(earlierTheme(p[1], p[2], p[3])); }}>
                  <option value="">Earlier themes…</option>{PRESETS.map(([name]) => <option key={name} value={name}>{name}</option>)}</select></div>
            </div>
          </details>
          <hr />
          {slider('Text size', 'fontSize', 12, 17, 1)}
          {slider('Name column', 'nameColumnWidth', 120, 560, 10)}
          {display('Compact rows', 'compact')}{display('Quick filter bar', 'showQuickFilters')}
          <details class="quick-filters"><summary>Quick filters</summary><div class="row wrap">{Q.CHIPS.map(([label]) => <span key={label}>{toggle(label, !m.display.hiddenFilters.includes(label), on => m.setDisplay({ hiddenFilters: on ? m.display.hiddenFilters.filter(l => l !== label) : [...m.display.hiddenFilters, label] }))}</span>)}</div></details>
          {display('Alternating row backgrounds', 'stripedRows')}{display('File icons', 'showIcons')}{view('Keyboard hints', 'keyboardHints')}
          <b>Result columns</b>
          <div class="row">{display('Path', 'showPath')}{display('Type', 'showType')}{display('Size', 'showSize')}{display('Modified', 'showModified')}</div>
          {toggle('Preview pane', m.showDetail, () => m.toggleDetail())}
          {view('Autoplay audio/video previews', 'autoplayPreview')}
          {toggle('Window mode', m.windowMode, () => m.toggleWindowMode())}
          {toggle('Show app in taskbar', m.showTaskbar, on => m.setTaskbar(on))}
          {note('The taskbar setting applies to both window and popup mode. Click a column heading to sort; the filter and sort bars expand separately. Missing file properties stay unknown.')}
        </>}
        {page === 'Search' && <>
          {select('Typing delay', m.display.debounceMs, [0, 60, 120, 200, 350].map(v => [v, v ? v + ' ms' : 'Immediately']), v => m.setDisplay({ debounceMs: v }))}
          {display('Learn from successful file opens', 'habitRanking')}
          {button('Reset learned search preferences', () => m.resetLearning())}
          {note('Local only. Recent repeated selections help matching files, decay over time and never override explicit sorting. Typed searches alone do not train ranking.')}
          {display('Group pinned and recent results', 'groupResults', !m.display.habitRanking)}
          {display('Remember new searches', 'rememberHistory')}
          <hr /><b>Visible results</b>
          {note('The filter bar offers Literal text, Case and Whole words. Literal text preserves ! | * ( ) quotes, emoji and backslashes. Saved searches retain these options.')}
          {button('Show all indexed files', () => m.setView({ hideSystem: false, hideGenerated: false, hideHidden: false, hideNoise: false }))}
          {view('Hide system folders', 'hideSystem')}{view('Hide generated files and build/cache folders', 'hideGenerated')}{view('Hide dotfiles and hidden folders', 'hideHidden')}{view('Hide logs, lockfiles and compiled artifacts', 'hideNoise')}
          {note('Documents, Markdown and media come before JSON/config/code at equal name relevance. View filters keep the saved index intact; view:all reveals indexed paths.')}
          {select('Quiet result updates', m.view.refreshSeconds, [1, 3, 5, 10, 30].map(v => [v, v + ' s']), v => m.setView({ refreshSeconds: v }))}
          {select('Result cache', m.view.cacheMiB, [16, 32, 64].map(v => [v, v + ' MB RAM']), v => m.setView({ cacheMiB: v }))}
          {note('All matches are available in one continuous list. Nearby results stay in RAM. No load-more buttons or extra disk cache.')}
          {note('Use (PDFs größer als 10 MB), (Bilder in Downloads) or (Dateien aus den letzten 7 Tagen). Supported clauses become local filters without an AI model.')}
          <div class="row">{button('Favorites only', () => { m.setOption('favorites', 'true'); m.set({ showOptions: false }); })}<span class="note">Ctrl+P adds or removes the selected file.</span></div>
          <hr /><div class="row"><b class="grow">Saved searches</b>{button('Save current search', () => m.saveSearch())}</div>
          {!m.saved.length && note('Save a query together with its folder or project. Open it from the bookmark menu beside the search field.')}
          {m.saved.map(s => <div class="row" key={s.id}><button class="link grow" onClick={() => m.openSaved(s)}>{s.query || s.index + ' · All files'} <small>{s.index}</small></button><button class="mini" aria-label={'Remove saved search ' + s.query} onClick={() => m.removeSaved(s)}><Icon name="close" size={10} /></button></div>)}
        </>}
        {page === 'Opening' && <>
          <b>Preferred apps for file extensions</b>
          {note('These choices apply only in Find Everything. Other file types use the system default. Right-click a result to choose an app just once.')}
          <div class="row"><input class="grow" aria-label="File extension" placeholder="Extension, e.g. mp3" value={ext} onInput={e => setExt(e.currentTarget.value)} />
            {button('Choose app…', () => { const e = Q.normalizedExtension(ext); if (!e) return setOpeningError('Enter one valid extension, for example mp3.'); setOpeningError(''); setExt(''); m.chooseOpeningApp(e); })}</div>
          {openingError && <div class="error">{openingError}</div>}
          {!Object.keys(m.opening).length && note('Using system defaults for all files.')}
          {Object.keys(m.opening).sort().map(e => <div class="row" key={e}><b>.{e}</b><span class="grow">{m.openingNames[m.opening[e]] ?? m.opening[e]}</span><button aria-label={'Use system default for ' + e} onClick={() => { const next = { ...m.opening }; delete next[e]; m.opening = next; m.persist(); }}>Use system default</button></div>)}
        </>}
        {page === 'Indexes' && <>
          {toggle('Keep indexes up to date', m.autoUpdate, on => m.setAutoUpdate(on))}
          <b>{m.liveNote}</b>
          {m.liveProblem && <><p class="note">Some watched folders need attention. Check the update details before relying on complete coverage.</p><details><summary>Update details</summary><code>{m.liveProblem}</code></details></>}
          {note('inotify reports changed paths while updates run; folders changed in the meantime are re-read on start. Gaps are reported here; they never trigger a hidden full scan.')}
          {select('Current index', m.scope, m.availableScopes.map(s => [s, scopeLabel(s)]), v => m.selectScope(v))}
          {note(((i) => i ? `${i.count ?? 0} base paths · ${i.exists ? (i.stale ? 'older snapshot' : 'snapshot') : 'not indexed'} · ${i.paths.join(', ')} · exclusions / permissions apply` : 'No index summary')(m.info(m.scope)))}
          <div class="row">{button('Smart catch-up', () => { m.set({ showOptions: false }); m.catchUp(); }, busy || m.syncing)}{button('Extend with folder…', () => m.extendWithFolder(), busy)}</div>
          {select('Periodic smart catch-up', m.display.autoCatchUpMinutes, [[0, 'Off'], [15, 'Every 15 min'], [30, 'Every 30 min'], [60, 'Every 60 min']], v => m.setDisplay({ autoCatchUpMinutes: v }))}
          {note('Runs non-blocking in the background and writes nothing to disk when nothing changed.')}
          <div class="row">{button('Prepare fast search', () => m.prepare(), busy)}{button('Cache file size and date', () => m.prepare(true), busy)}</div>
          {button('Combine saved indexes', () => m.combine(), busy)}
          {button('Merge saved changes (resume)', () => m.compact(), busy)}
          {note('Combines the saved index and recorded changes. Lost change history requires an explicit rebuild below.')}
          <hr /><b>De-index & exclusions</b>
          <div class="row">{button('De-index folder…', () => m.deindexFolder(), busy)}{button('De-index current scope…', () => m.deindexScope(m.scope), busy)}</div>
          {!m.exclusions.length && note(`No de-indexed folders in ${scopeLabel(m.scope)}. Right-click any result to de-index its folder.`)}
          {m.exclusions.map(f => <div class="row" key={f}><code class="grow">{f}</code><button aria-label={'Restore ' + f} disabled={busy} onClick={() => m.restoreExcluded(f)}>Restore</button></div>)}
          {note('De-indexing removes paths from Find Everything and excludes them from future scans. Your original files are never modified or deleted.')}
          <hr /><b>Document contents</b><code>content:"quarterly revenue" ext:pdf</code>
          <div class="row wrap">{button('Index document contents', () => m.contents('index'), busy)}{button('Index with local OCR', () => m.contents('ocr'), busy)}{button('Clear cached document text', () => m.contents('clear'), busy)}</div>
          {note('Explicit and local: reads only paths in the selected index. PDFs need poppler-utils; OCR additionally needs tesseract. Cached text is private but not encrypted. Clearing never deletes original files.')}
          <hr />{note('Preparation reuses saved paths without traversing folders. Property indexing checks those paths once and resumes saved progress.')}
          <div class="row">{button('Add folder or project…', () => m.indexFolder(), busy)}{button('Rebuild current index', () => m.rebuild(), busy)}</div>
          {button('Rebuild with all accessible files', () => m.rebuild(true), busy)}
          {note('The inclusive rebuild also searches hidden, ignored and generated files within the selected roots. Explicit exclusions and file permissions still apply.')}
          <details><summary>Current search details</summary><p class="note">{m.note || 'No additional details'}</p></details>
        </>}
        {page === 'Audio' && <>
          <b>Local sound search</b><code>audio: duration:&lt;1s{'\n'}(kurze düstere Lasersounds)</code>
          {note('Duration uses cached file properties. Descriptions rank locally cached audio; results are approximate. Unknown durations are never guessed.')}
          {button('Read file properties', () => m.enrich(), busy)}{button('Recheck unknown audio', () => m.enrich(true), busy)}{button('Analyze matching sounds', () => m.sounds(), busy)}{button('Set up local sound model', () => m.sounds(true), busy)}
          {note('Analysis is explicit and bounded. Existing vectors are reused. Model setup downloads pinned files; normal inference stays local. Needs ffmpeg and a Bun or Node runtime.')}
        </>}
        {page === 'Help' && <>
          <b>Keyboard & access</b>
          <p class="pre">{'Ctrl+, Settings · Space Quick Look · Return Open\nCtrl-click / Shift-click Select multiple · Shift+↑/↓ Extend selection\nCtrl+↵ Open folder · Ctrl+C Copy paths · Right-click more actions\nCtrl+Alt+F Search in the selected folder · keeps other filters'}</p>
          {button('All keyboard shortcuts', () => m.set({ showOptions: false, showHelp: true }))}
          <hr />{note(`Alt+Space shows and hides the window on X11. On Wayland, bind a desktop shortcut to: ${m.env.launcher ?? 'find-everything'} --toggle`)}
          {note('Files outside configured roots, excluded folders and locations without permission are outside the current index.')}
          <hr /><div class="row"><span class="note grow">Find Everything · Made by SuperSynergy</span><button class="link" onClick={() => backend.openUrl('https://github.com/Supersynergy')}>SuperSynergy</button><button class="link" onClick={() => backend.openUrl('https://github.com/Supersynergy/find-everything')}>Repository</button></div>
        </>}
      </div>
    </div>
  </div>;
}
