// Installs the built packages in a fresh container and drives the real window.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {contrast} from '../ui/theme';
import {NAME, calls, choose, clearCalls, click, clickAndVanish, launchAgain, launchDetached, clipboard, connect, covered, docker, exists, failures, find, js, keys, mapped, pointer, query, reset, results, screenshot, selectedPaths, setQuery, settled, sh, step, steps, text, trayClick, type, until} from './driver';

const app = path.resolve(import.meta.dir, '..'), root = path.dirname(app);
const out = path.join(root, 'release-artifacts/linux-app'), cli = path.join(root, 'release-artifacts/linux');
const shots = path.join(out, 'screenshots');
fs.rmSync(shots, {recursive: true, force: true});
fs.mkdirSync(shots, {recursive: true});
process.env.FE_UI_SHOTS = shots;
// FE_UI_ARCH tests the other architecture under emulation.
const arch = process.env.FE_UI_ARCH ?? (process.arch === 'arm64' ? 'arm64' : 'amd64');
const image = `find-everything-ui-test:${arch}`;
const pick = (dir: string, prefix: string) => fs.readdirSync(dir).find(n => n.startsWith(prefix) && n.endsWith(`_${arch}.deb`))!;
const H = '/home/t', D = H + '/Documents';

// ---------- fixtures ----------
function pdf(line: string) {
  const objects = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>', '<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 144]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    `<</Length ${line.length + 32}>>stream\nBT /F1 24 Tf 10 80 Td (${line}) Tj ET\nendstream`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((o, i) => { const at = body.length; body += `${i + 1} 0 obj${o}endobj\n`; return at; });
  const xref = body.length;
  body += `xref\n0 6\n0000000000 65535 f \n${offsets.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('')}trailer<</Root 1 0 R/Size 6>>\nstartxref\n${xref}\n%%EOF\n`;
  return body;
}
function wav(seconds: number) {
  const rate = 8000, data = Buffer.alloc(rate * seconds * 2), head = Buffer.alloc(44);
  for (let i = 0; i < rate * seconds; i++) data.writeInt16LE(Math.round(8000 * Math.sin(i / 3)), i * 2);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fe-ui-'));
const file = (rel: string, body: string | Buffer) => { const f = path.join(tmp, rel); fs.mkdirSync(path.dirname(f), {recursive: true}); fs.writeFileSync(f, body); };
file('Documents/Finance/Invoice 2026-001.pdf', pdf('quarterly revenue report'));
file('Documents/Finance/Invoice-2026-002.pdf', pdf('second invoice'));
file('Documents/Finance/Invoice draft.pdf', pdf('draft'));
file('Documents/Notes/notes.md', '# Notes\nhello from the notes file\n');
file('Documents/Notes/memo.txt', 'a memo\n');
file('Documents/Media/tone.wav', wav(1));
file('Documents/Media/photo.png', fs.readFileSync(path.join(app, 'src-tauri/icons/icon.png')));
file('Documents/Media/model.gguf', 'GGUF');
file('Documents/Archive/backup.zip', 'PK');
file('Documents/Archive/setup.desktop', '[Desktop Entry]\n');
file('Documents/Code/app.py', 'print("hi")\n');
file('Documents/Code/node_modules/pkg/index.js', 'module.exports=1\n');
file('Documents/Dupes/copy-a.bin', Buffer.alloc(300_000, 7));
file('Documents/Dupes/copy-b.bin', Buffer.alloc(300_000, 7));
file('Documents/Old/old report.txt', 'old\n');
file('Downloads/installer file.deb', 'x');
file('Extra/alpha/readme.txt', 'alpha\n');
file('More/beta/outside.txt', 'beta\n');

// ---------- container ----------
try { docker(['rm', '-f', NAME]); } catch { /* not running */ }
docker(['build', '--platform', `linux/${arch}`, '-t', image, path.join(app, 'test')]);
docker(['run', '-d', '--init', '--name', NAME, '-p', `127.0.0.1:${process.env.FE_UI_PORT ?? 4455}:4455`, '-v', `${out}:/pkg:ro`, '-v', `${cli}:/cli:ro`, '--platform', `linux/${arch}`, image, 'sleep', '3600']);
sh(`apt-get install -y -qq /cli/${pick(cli, 'find-everything_')} /pkg/${pick(out, 'find-everything-app_')} >/tmp/install.log 2>&1 || { tail -30 /tmp/install.log; exit 1; }`, 'root');
sh('apt-get install -y -qq tesseract-ocr tesseract-ocr-eng ffmpeg poppler-utils >/tmp/tools.log 2>&1', 'root');
const missing = sh('ldd /usr/bin/find-everything /usr/lib/find-everything/fe-events | grep "not found" || true', 'root').trim();
if (missing) throw new Error('Missing libraries after package install: ' + missing);
docker(['cp', tmp + '/.', `${NAME}:${H}`]);
fs.rmSync(tmp, {recursive: true, force: true});
// Record launches of external programs instead of running them.
sh(`mkdir -p /stubs; for n in xdg-open gtk-launch xdg-email x-terminal-emulator dbus-send pip pum; do printf '#!/bin/sh\\necho "$(basename "$0") $PWD $*" >> /tmp/calls.log\\n' > /stubs/$n; done
printf '#!/bin/sh\\n[ -f /tmp/slow ] && case "$1" in space|properties|content) sleep 3;; esac\\nexec /usr/bin/fe "$@"\\n' > /stubs/fe-slow; chmod 755 /stubs/*; cp /stubs/pum /stubs/pip /usr/local/bin/ # run_clean uses a login shell, which resets PATH
printf '[Desktop Entry]\\nType=Application\\nName=Fake Editor\\nExec=true %%f\\nMimeType=application/pdf;text/plain;text/markdown;\\n' > /usr/share/applications/fake-editor.desktop`, 'root');
sh(`chown -R t:t ${H}; : > /tmp/calls.log; chmod 666 /tmp/calls.log; chown t /tmp/calls.log`, 'root');
sh(`set -e
truncate -s 110M "${D}/Media/video.mp4"; touch -d '200 days ago' "${D}/Old/old report.txt"; mkdir -p ${H}/.cache/pip && head -c 12000000 /dev/zero > ${H}/.cache/pip/wheel
fe index --index documents >/dev/null 2>&1; fe index --index home >/dev/null 2>&1; fe prepare --index documents >/dev/null 2>&1; fe properties --index documents --max-files 1000 >/dev/null 2>&1
mkdir -p ${H}/.local/share/find-everything; echo '{"scope":"documents","autoUpdate":false,"display":{"autoCatchUpMinutes":0}}' > ${H}/.local/share/find-everything/ui-settings.json; echo > /tmp/pick`);
docker(['exec', '-d', '-u', 't', '-e', `HOME=${H}`, NAME, 'bash', '-c',
  `Xvfb :99 -screen 0 1280x800x24 >/tmp/x.log 2>&1 & sleep 1; export DISPLAY=:99 PATH=/stubs:$PATH FE_UI_PICK=/tmp/pick FE_KEEP_VISIBLE=1 FE_BIN=/stubs/fe-slow TAURI_AUTOMATION=true TAURI_WEBVIEW_AUTOMATION=true LANG=C.UTF-8 XDG_SESSION_TYPE=x11 NO_AT_BRIDGE=1;
   exec dbus-run-session -- bash -c 'echo $DBUS_SESSION_BUS_ADDRESS > /tmp/dbus; openbox >/tmp/wm.log 2>&1 & exec WebKitWebDriver --host=all --port=4455 >/tmp/driver.log 2>&1'`]);
// A folder inside Documents that appears after indexing, for extend / de-index.
const addBeta = () => sh(`mkdir -p "${D}/Beta" && echo beta > "${D}/Beta/extra-file.txt"`);
const folder = (dir: string) => sh(`echo '${dir}' > /tmp/pick`);

const fileExists = (p: string) => sh(`test -e "${p}" && echo yes || true`).includes('yes');
const toast = (needle: string, ms = 15000) => until(`message "${needle}"`, async () => (await text('.footer')).includes(needle), ms);
const dialog = (name: string) => until('dialog ' + name, () => exists(`[role=dialog][aria-label="${name}"]`));
const queryHas = async (token: string) => until('query has ' + token, async () => (await query()).includes(token));
const has = (name: string) => until('result ' + name, async () => (await results()).some(p => p.endsWith('/' + name)));
const lacks = (name: string) => until('no result ' + name, async () => !(await results()).some(p => p.endsWith('/' + name)));
const clip = (needle: string, target?: string) => until(`clipboard "${needle}"`, () => clipboard(target).includes(needle));
const called = (needle: string) => until(`external call "${needle}"`, () => calls().includes(needle));
const settings = async (page: string) => { await click('Search options'); await click(page, '.settings'); };
const checked = (label: string) => js<boolean>(`const l = [...document.querySelectorAll('.settings label')].find(e => e.innerText.trim() === arguments[0]); return l.querySelector('input').checked`, label);
const toggleBoth = async (label: string, effect: () => Promise<boolean>) => {
  const before = await effect(), box = await checked(label);
  await click(label, '.settings');
  await until(label + ' flips', async () => (await checked(label)) !== box);
  await until(label + ' effect', async () => (await effect()) !== before);
  await Bun.sleep(700); // window mode resizes the window; let the layout settle
  await click(label, '.settings');
  await until(label + ' restored', async () => (await effect()) === before);
};
const menu = async (title: string, item: string) => { await click(title, '.menubar'); await click(item, '.menubar .menu'); };
const vanish = async (title: string, item: string) => { await click(title, '.menubar'); await clickAndVanish(item, '.menubar .menu'); };
async function fresh(q = '', first?: string) {
  await reset();
  // A step that failed halfway must not leave later ones in popup mode.
  if (await exists('.app[data-mode=popup]')) { await keys('Control', 'Shift', 'w'); await until('window mode', () => exists('.app[data-mode=window]')); }
  // Earlier steps may have switched scope (adding a folder selects it); every step starts in Documents.
  if (!(await exists('[aria-label="Search scope: Documents"]'))) { await keys('Control', '3'); await find('Search scope: Documents'); }
  await setQuery(q); await settled();
  if (first) { await has(first); await pointer(`.result[data-path$="/${first}"]`, 0); await until('selected ' + first, async () => (await selectedPaths()).some(p => p.endsWith('/' + first))); }
  await clearCalls();
}
const action = async (title: string) => { await keys('Control', 'k'); await click(title, '.actions'); };
const context = async (name: string, item: string) => { await pointer(`.result[data-path$="/${name}"]`, 2); await click(item, '.context'); };

try {
  await connect();
  await until('window', () => exists('#search'), 30_000);
  await settled();

  await step('Open', async () => {
    await setQuery('invoice'); await has('Invoice 2026-001.pdf'); await settled();
    await screenshot(shots + '/main.png');
    await clearCalls();
    await pointer('.result[data-path$="/Invoice-2026-002.pdf"]', 2);
    await click('Open', '.context');
    await called('Invoice-2026-002.pdf');
  });

  // ---------- quick filters ----------
  const chips: [string, string, string?][] = [['Newest', 'sort:new'], ['Today', 'dm:today'], ['7 Days', 'dm:7d'], ['Apps', 'type:app'], ['Docs', 'type:doc', 'Invoice-2026-002.pdf'], ['Images', 'type:image', 'photo.png'], ['Audio', 'type:audio', 'tone.wav'], ['Video', 'type:video', 'video.mp4'], ['Code', 'type:code', 'app.py'], ['Archives', 'type:zip', 'backup.zip'], ['Models', 'type:model', 'model.gguf'], ['>100 MB', 'size:>100m', 'video.mp4'], ['Largest', 'sort:big', 'video.mp4'], ['Stale >90d', 'dm:>90d', 'old report.txt']];
  await fresh();
  for (const [label, token, expected] of chips) await step(label, async () => {
    await setQuery(''); await settled();
    await click('Filter: ' + label); await queryHas(token); await settled();
    if (expected) await has(expected);
    if (await exists('.banner')) throw new Error(await text('.banner'));
    await click('Filter: ' + label);
    await until('chip off', async () => !(await query()).includes(token));
  });

  // ---------- sort bar, columns, filter popover ----------
  await step(['Toggle Sort Bar', 'Default'], async () => {
    await fresh('invoice');
    await menu('View', 'Toggle Sort Bar');
    await click('Size · Largest first', '.sortbar'); await queryHas('sort:big');
    await click('Default', '.sortbar'); await until('sort removed', async () => !(await query()).includes('sort:'));
    await menu('View', 'Toggle Sort Bar'); await until('sort bar closed', async () => !(await exists('.sortbar')));
  });
  await step(['Path', 'Type', 'Size', 'Modified'], async () => {
    await fresh('invoice');
    for (const [column, token] of [['Name', 'sort:name'], ['Path', 'sort:path'], ['Type', 'sort:type'], ['Size', 'sort:small'], ['Modified', 'sort:new']]) {
      await click('Sort by ' + column); await queryHas(token); await settled();
    }
  });
  await step(['Apply', 'Clear'], async () => {
    await fresh();
    await click('Expand filter bar');
    await type('Filename contains', 'memo'); await click('Apply', '.filters'); await queryHas('name:"memo"'); await has('memo.txt');
    await click('Clear Name filter row', '.filters'); await until('cleared', async () => !(await query()).includes('name:'));
  });
  await step(['Literal text', 'Case', 'Whole words', 'Favorites only', 'All indexed files', 'Selected folder'], async () => {
    await fresh('invoice', 'Invoice-2026-002.pdf');
    await click('Expand filter bar');
    await choose('Case', 'yes'); await queryHas('case:yes');
    await click('Whole words', '.filters'); await queryHas('word:yes');
    await click('All indexed files', '.filters'); await queryHas('view:all');
    await click('Favorites only', '.filters'); await queryHas('favorites:true');
    await fresh('invoice', 'Invoice-2026-002.pdf');
    await click('Expand filter bar'); await click('Path filter row'); await click('Selected folder', '.filters'); await queryHas('Finance/');
    await fresh('a!b'); await click('Expand filter bar'); await click('Literal text', '.filters'); await queryHas('literal:"a!b"');
  });

  // ---------- menu bar ----------
  const pdfName = 'Invoice-2026-002.pdf';
  const onPdf = () => fresh('invoice', pdfName);
  await step('About Find Everything', async () => { await fresh(); await menu('Find Everything', 'About Find Everything'); await dialog('About Find Everything'); });
  await step('Settings…', async () => { await fresh(); await menu('Find Everything', 'Settings…'); await dialog('Settings'); });
  await step('Smart Catch-Up Current Index', async () => { await fresh(); sh(`echo new > "${D}/Notes/fresh-catchup.txt"`); await menu('Find Everything', 'Smart Catch-Up Current Index'); await toast('Documents'); await setQuery('fresh-catchup'); await has('fresh-catchup.txt'); });
  await step('Hide Find Everything', async () => { await fresh(); await vanish('Find Everything', 'Hide Find Everything'); await until('hidden', () => !mapped()); launchAgain('--toggle'); await until('shown', () => mapped()); });
  await step('Close Window', async () => { await fresh(); await vanish('File', 'Close Window'); await until('hidden', () => !mapped()); launchAgain(); await until('shown', () => mapped()); });
  await step('Open Selected', async () => { await onPdf(); await menu('File', 'Open Selected'); await called(pdfName); });
  await step('Open Containing Folder', async () => { await onPdf(); await menu('File', 'Open Containing Folder'); await called(`xdg-open`); await called(`${D}/Finance`); });
  await step('Show in File Manager', async () => { await onPdf(); await menu('File', 'Show in File Manager'); await called('ShowItems'); });
  await step('Quick Look Preview', async () => { await onPdf(); await menu('File', 'Quick Look Preview'); await dialog('Quick Look'); await until('rendered page', () => exists('.quicklook img')); await screenshot(shots + '/quicklook.png'); await keys('Escape'); await until('closed', async () => !(await exists('.quicklook'))); });
  await step('Open in Terminal', async () => { await onPdf(); await menu('File', 'Open in Terminal'); await called(`x-terminal-emulator ${D}/Finance`); });
  await step('Add Folder or Project to Index…', async () => { await fresh(); folder(`${H}/Extra/alpha`); await menu('File', 'Add Folder or Project to Index…'); await click('Index Folder', '.modal'); await toast('Indexed alpha'); await has('readme.txt'); });
  await step('Extend Current Index with Folder…', async () => { addBeta(); await fresh(); folder(`${D}/Beta`); await menu('File', 'Extend Current Index with Folder…'); await toast('Extended'); await setQuery('extra-file'); await has('extra-file.txt'); });
  await step('De-index Folder…', async () => { await fresh(); folder(`${D}/Beta`); await menu('File', 'De-index Folder…'); await toast('De-indexed'); await setQuery('extra-file'); await lacks('extra-file.txt'); });
  await step(['Undo', 'Redo'], async () => { await fresh(); await setQuery('invoice'); await settled(); await click('Clear search'); await until('empty', async () => (await query()) === ''); await menu('Edit', 'Undo'); await until('restored', async () => (await query()) === 'invoice'); await menu('Edit', 'Redo'); });
  await step(['Cut', 'Paste'], async () => { await fresh('memo'); await keys('Control', 'a'); await menu('Edit', 'Cut'); await until('cut', async () => (await query()) === ''); await clip('memo'); await menu('Edit', 'Paste'); await until('pasted', async () => (await query()) === 'memo'); });
  await step(['Copy', 'Select All'], async () => { await fresh('photo'); await menu('Edit', 'Select All'); await menu('Edit', 'Copy'); await clip('photo'); });
  await step('Copy Selected Path(s)', async () => { await onPdf(); await menu('Edit', 'Copy Selected Path(s)'); await clip(`${D}/Finance/${pdfName}`); });
  await step('Copy Selected Name(s)', async () => { await onPdf(); await menu('Edit', 'Copy Selected Name(s)'); await clip(pdfName); });
  await step('Copy Details (Name · Size · Date · Path)', async () => { await onPdf(); await menu('Edit', 'Copy Details (Name · Size · Date · Path)'); await clip('Name\tSize\tModified\tPath'); });
  await step('Copy Quoted Shell Paths', async () => { await onPdf(); await menu('Edit', 'Copy Quoted Shell Paths'); await clip(`'${D}/Finance/${pdfName}'`); });
  await step('Copy as Markdown Links', async () => { await onPdf(); await menu('Edit', 'Copy as Markdown Links'); await clip(`[${pdfName}](file://`); });
  await step('Select All Results', async () => { await fresh('invoice'); await menu('Edit', 'Select All Results'); await toast('3 selected'); });
  await step('Focus Search', async () => { await onPdf(); await menu('Edit', 'Focus Search'); await until('focused', () => js(`return document.activeElement.id === 'search'`)); });
  await step('Search in Selected Folder', async () => { await onPdf(); await menu('Edit', 'Search in Selected Folder'); await queryHas(`in:"${D}/Finance/"`); });
  await step('Toggle Preview Pane', async () => { await onPdf(); await menu('View', 'Toggle Preview Pane'); await until('pane', () => exists('main .preview')); await screenshot(shots + '/preview.png'); await menu('View', 'Toggle Preview Pane'); await until('pane gone', async () => !(await exists('main .preview'))); });
  await step('Toggle Quick Filter Bar', async () => { await fresh(); await menu('View', 'Toggle Quick Filter Bar'); await until('chips gone', async () => !(await exists('.chips'))); await menu('View', 'Toggle Quick Filter Bar'); await until('chips', () => exists('.chips')); });
  await step('Toggle Compact Rows', async () => { await fresh('invoice'); const h = () => js<number>(`return document.querySelector('.result').offsetHeight`); const before = await h(); await menu('View', 'Toggle Compact Rows'); await until('taller', async () => (await h()) > before); await menu('View', 'Toggle Compact Rows'); await until('back', async () => (await h()) === before); });
  await step('Toggle Names + Contents', async () => { await fresh(); await menu('View', 'Toggle Names + Contents'); await until('on', async () => (await text('.toolbar')).includes('Names + contents')); await menu('View', 'Toggle Names + Contents'); await until('off', async () => !(await text('.toolbar')).includes('Names + contents')); });
  await step('Favorites Only', async () => { await fresh(); await menu('View', 'Favorites Only'); await queryHas('favorites:true'); });
  await step('Refresh Results', async () => { await fresh('invoice'); await menu('View', 'Refresh Results'); await settled(); await has(pdfName); });
  await step('Smart Filter Presets', async () => { await fresh(); await click('View', '.menubar'); await find('Smart Filter Presets', '.menubar .menu'); });
  for (const [label, token] of [['Largest Files (>100 MB)', 'size:>100m sort:big'], ['Stale Files (>90 Days)', 'dm:>90d sort:big'], ['AI Models (GGUF, SafeTensors, ONNX)', 'type:model sort:big'], ['Modified Today', 'dm:today sort:new'], ['All PDFs (ext:pdf)', 'ext:pdf sort:new']])
    await step(label, async () => { await fresh(); await menu('View', label); await until('preset', async () => (await query()) === token); });
  await step('De-index Selected Folder', async () => { sh(`mkdir -p "${D}/Tmp1" && echo 1 > "${D}/Tmp1/tmp-one.txt" && fe extend "${D}/Tmp1" --index documents >/dev/null`); await fresh('tmp-one', 'tmp-one.txt'); await menu('Index', 'De-index Selected Folder'); await toast('De-indexed'); await lacks('tmp-one.txt'); });
  await step('De-index Current Scope…', async () => { await fresh(); await menu('Index', 'De-index Current Scope…'); await click('Cancel', '.modal'); await has(pdfName).catch(() => {}); await setQuery('invoice'); await has(pdfName); });
  for (const [label, scope] of [['Switch Scope: Home', 'Home'], ['Switch Scope: Downloads', 'Downloads'], ['Switch Scope: Documents', 'Documents'], ['Switch Scope: Applications', 'Applications'], ['Switch Scope: All (/)', 'All (/)']])
    await step(label, async () => { await fresh(); await menu('Index', label); await find('Search scope: ' + scope); await menu('Index', 'Switch Scope: Documents'); });
  await step('Rebuild Current Index', async () => { await fresh(); sh(`echo r > "${D}/Notes/rebuilt-file.txt"`); await menu('Index', 'Rebuild Current Index'); await toast('Search index ready', 30000); await setQuery('rebuilt-file'); await has('rebuilt-file.txt'); });
  await step('Manage Indexes & Exclusions…', async () => { await fresh(); await menu('Index', 'Manage Indexes & Exclusions…'); await until('indexes page', async () => (await text('.settings')).includes('De-index & exclusions')); });
  await step('Zoom', async () => { await fresh(); const w = () => js<number>('return innerWidth'); const before = await w(); await menu('Window', 'Zoom'); await until('maximized', async () => (await w()) > before); await menu('Window', 'Zoom'); await until('restored', async () => (await w()) === before); });
  await step('Minimize', async () => { await fresh(); await vanish('Window', 'Minimize'); await until('minimized', () => !mapped()); launchAgain(); await until('shown', () => mapped()); });
  await step(['Keyboard Shortcuts', 'Action Panel'], async () => { await fresh(); await menu('Help', 'Keyboard Shortcuts'); await dialog('Keyboard Shortcuts'); await keys('Escape'); await menu('Help', 'Action Panel'); await until('panel', () => exists('.actions')); });

  // ---------- action panel ----------
  await step('Search in This Folder', async () => { await onPdf(); await action('Search in This Folder'); await queryHas('Finance/'); });
  await step('Open With…', async () => { await onPdf(); await action('Open With…'); await click('Fake Editor', '.actions'); await called(`gtk-launch`); await called('fake-editor'); });
  await step('Switch Window / Popup', async () => { await fresh(); await action('Switch Window / Popup'); await until('popup', () => exists('.app[data-mode=popup]')); await keys('Control', 'Shift', 'w'); await until('window', () => exists('.app[data-mode=window]')); });
  await step(['Copy Path(s)', 'Copy Name(s)'], async () => { await onPdf(); await action('Copy Path(s)'); await clip(`${D}/Finance/${pdfName}`); await action('Copy Name(s)'); await until('name only', () => clipboard().trim() === pdfName); });
  await step('Copy File(s)', async () => { await onPdf(); await action('Copy File(s)'); await clip(`file://${D}/Finance/${pdfName}`, 'text/uri-list'); });
  await step('Copy Contents', async () => { await fresh('notes', 'notes.md'); await action('Copy Contents'); await clip('hello from the notes file'); });
  await step('Duplicate', async () => { await fresh('memo', 'memo.txt'); await action('Duplicate'); await until('copy', () => fileExists(`${D}/Notes/memo copy.txt`)); });
  await step('Compress', async () => { await fresh('photo', 'photo.png'); await action('Compress'); await until('zip', () => fileExists(`${D}/Media/photo.png.zip`)); });
  await step('Share…', async () => { await onPdf(); await action('Share…'); await called('xdg-email'); });
  await step('Get Info', async () => { await onPdf(); await action('Get Info'); await dialog(pdfName); await until('details', async () => (await text('.modal')).includes('Permissions')); await click('Done', '.modal'); });
  await step('Switch Scope', async () => { await fresh(); await action('Switch Scope'); await click('Home', '.actions'); await find('Search scope: Home'); await keys('Control', '3'); await find('Search scope: Documents'); });
  await step('Toggle Details', async () => { await onPdf(); await action('Toggle Details'); await until('pane', () => exists('main .preview')); await action('Toggle Details'); });
  await step('Storage Inspector…', async () => { await fresh(); await action('Storage Inspector…'); await dialog('Storage Inspector'); });
  await step('Index Media Properties', async () => { await fresh(); await action('Index Media Properties'); await toast('files checked', 40000); await setQuery('audio: duration:<2s'); await has('tone.wav'); });
  await step('Copy Performance Diagnostics', async () => { await fresh('invoice'); await action('Copy Performance Diagnostics'); await clip('lastSearchMs'); });
  await step('Smart Catch-Up Index', async () => { await fresh(); await action('Smart Catch-Up Index'); await toast('Documents'); });
  await step('Extend Index with Folder…', async () => { await fresh(); folder(`${D}/Notes`); await action('Extend Index with Folder…'); await toast('Extended'); });
  await step('De-index This Folder', async () => { sh(`mkdir -p "${D}/Tmp2" && echo 2 > "${D}/Tmp2/tmp-two.txt" && fe extend "${D}/Tmp2" --index documents >/dev/null`); await fresh('tmp-two', 'tmp-two.txt'); await action('De-index This Folder'); await toast('De-indexed'); await lacks('tmp-two.txt'); });
  await step('Rebuild Index', async () => { await fresh(); await action('Rebuild Index'); await toast('Search index ready', 30000); });
  await step('Index Folder or Project…', async () => { await fresh(); folder(`${H}/More/beta`); await action('Index Folder or Project…'); await click('Index Folder', '.modal'); await toast('Indexed beta'); });
  await step('Reload Saved Indexes', async () => { await fresh(); sh(`mkdir -p ${H}/gamma && echo g > ${H}/gamma/g.txt && fe index --path ${H}/gamma --name gamma >/dev/null 2>&1`); await action('Reload Saved Indexes'); await click('Search scope: Documents'); await find('gamma', '.scopes'); });
  await step('Move to Trash', async () => { await fresh('memo copy', 'memo copy.txt'); await action('Move to Trash'); await until('gone', () => !fileExists(`${D}/Notes/memo copy.txt`)); if (!fileExists(`${H}/.local/share/Trash/files/memo copy.txt`)) throw new Error('not in XDG trash'); });

  // ---------- context menu ----------
  await step(['Open With', 'Other…'], async () => { await onPdf(); await context(pdfName, 'Open With'); await click('Other…', '.context'); await dialog('Open with'); await click('Cancel', '.modal'); });
  await step('Quick Look', async () => { await onPdf(); await context(pdfName, 'Quick Look'); await dialog('Quick Look'); });
  await step('Show in Finder', async () => { await onPdf(); await context(pdfName, 'Show in File Manager'); await called('ShowItems'); covered.add('Show in File Manager'); });
  await step('Filter by Selected File Types', async () => { await fresh('invoice'); await pointer(`.result[data-path$="/${pdfName}"]`, 0); await pointer('.result[data-path$="/Invoice draft.pdf"]', 0, 'Control'); await until('two selected', async () => (await selectedPaths()).length === 2); await toast('2 selected'); await context(pdfName, 'Filter by Selected File Types'); await queryHas('ext:pdf'); });

  // ---------- settings ----------
  await step(['Settings section', 'Mode'], async () => { await fresh(); await click('Search options'); await find('Settings section', '.settings'); await click('Dark', '.settings'); await until('dark', () => js(`return document.documentElement.dataset.theme === 'dark'`)); await screenshot(shots + '/settings-dark.png'); await click('System', '.settings'); });
  const look = (selector: string) => () => exists(selector);
  for (const [label, effect] of [
    ['Compact rows', () => js<boolean>(`return (document.querySelector('.result')?.offsetHeight ?? 0) < 36`)], ['Quick filter bar', look('.chips')], ['Alternating row backgrounds', look('.result.stripe')], ['File icons', look('.result .fileicon')],
    ['Keyboard hints', look('.footer .hints')], ['Path', look('.heading.path')], ['Type', look('.heading.type')], ['Size', look('.heading.size')], ['Modified', look('.heading.modified')], ['Preview pane', look('main .preview')], ['Window mode', look('.app[data-mode=window]')],
  ] as [string, () => Promise<boolean>][]) await step(label, async () => { await fresh('invoice'); await settings('Appearance'); await toggleBoth(label, effect); });
  const saved = () => JSON.parse(sh(`cat ${H}/.local/share/find-everything/ui-settings.json`));
  const stored = (what: string, check: (s: any) => boolean) => until('saved ' + what, () => check(saved()));
  await step(['Autoplay audio/video previews', 'Show app in taskbar'], async () => {
    await fresh(); await settings('Appearance');
    await click('Autoplay audio/video previews', '.settings'); await stored('autoplay', s => s.view.autoplayPreview === true);
    await click('Show app in taskbar', '.settings'); await stored('taskbar', s => s.showTaskbar === false);
    await click('Show app in taskbar', '.settings');
  });
  await step(['Typing delay', 'Quiet result updates', 'Result cache'], async () => {
    await fresh(); await settings('Search');
    await choose('Typing delay', '120'); await stored('delay', s => s.display.debounceMs === 120); await choose('Typing delay', '0');
    await choose('Quiet result updates', '1'); await stored('refresh', s => s.view.refreshSeconds === 1);
    await choose('Result cache', '64'); await stored('cache', s => s.view.cacheMiB === 64);
  });
  await step(['Learn from successful file opens', 'Reset learned search preferences', 'Group pinned and recent results', 'Remember new searches'], async () => {
    await fresh('invoice'); await settings('Search');
    await click('Group pinned and recent results', '.settings'); await until('group header', () => exists('.result .group'));
    await click('Group pinned and recent results', '.settings');
    await click('Remember new searches', '.settings'); await stored('history off', s => s.display.rememberHistory === false); await click('Remember new searches', '.settings');
    await click('Learn from successful file opens', '.settings'); await stored('learning off', s => s.display.habitRanking === false); await click('Learn from successful file opens', '.settings');
    await click('Reset learned search preferences', '.settings'); await toast('reset');
  });
  await step(['Hide system folders', 'Hide generated files and build/cache folders', 'Hide dotfiles and hidden folders', 'Hide logs, lockfiles and compiled artifacts', 'Show all indexed files'], async () => {
    sh(`mkdir -p "${D}/Code/coverage" && echo b > "${D}/Code/coverage/vis-bundle.js" && echo d > "${D}/Notes/.vis-dot.txt" && echo l > "${D}/Notes/vis-trace.log" && fe extend "${D}/Code" "${D}/Notes" --index documents >/dev/null`);
    await fresh('vis-'); await has('vis-bundle.js'); await has('.vis-dot.txt'); await has('vis-trace.log'); await settings('Search');
    await click('Hide generated files and build/cache folders', '.settings'); await lacks('vis-bundle.js');
    await click('Hide dotfiles and hidden folders', '.settings'); await lacks('.vis-dot.txt');
    await click('Hide logs, lockfiles and compiled artifacts', '.settings'); await lacks('vis-trace.log');
    await click('Hide system folders', '.settings'); await stored('system hidden', s => s.view.hideSystem === true);
    await click('Show all indexed files', '.settings'); await has('vis-bundle.js'); await has('.vis-dot.txt'); await has('vis-trace.log');
  });
  await step('Save current search', async () => { await fresh('invoice'); await settings('Search'); await click('Save current search', '.settings'); await stored('search', s => s.saved.some((x: any) => x.query === 'invoice')); await click('Remove saved search invoice', '.settings'); await stored('removed', s => !s.saved.length); await fresh('memo'); await keys('Control', 'Shift', 'd'); await click('Saved searches'); await find('memo', '.menu'); });
  await step(['Choose app…', 'Use system default'], async () => {
    await fresh('invoice'); await settings('Opening'); await type('File extension', 'pdf'); await click('Choose app…', '.settings');
    await dialog('Choose an app for .pdf'); await choose('Choose an app for .pdf', 'fake-editor.desktop'); await click('Choose App', '.modal');
    await stored('preference', s => s.opening.pdf === 'fake-editor.desktop');
    await onPdf(); await keys('Enter'); await called('gtk-launch'); await called('fake-editor');
    await fresh(); await settings('Opening'); await click('Use system default for pdf', '.settings'); await stored('default', s => !s.opening.pdf);
  });
  await step(['Current index', 'Smart catch-up', 'Periodic smart catch-up'], async () => {
    await fresh(); await settings('Indexes'); await choose('Current index', 'home'); await find('Search scope: Home'); await choose('Current index', 'documents');
    await choose('Periodic smart catch-up', '30'); await stored('periodic', s => s.display.autoCatchUpMinutes === 30); await choose('Periodic smart catch-up', '0');
    await click('Smart catch-up', '.settings'); await toast('Documents');
  });
  await step('Extend with folder…', async () => { await fresh(); await settings('Indexes'); folder(`${D}/Notes`); await click('Extend with folder…', '.settings'); await toast('Extended'); });
  await step('Prepare fast search', async () => { await fresh(); await settings('Indexes'); await click('Prepare fast search', '.settings'); await toast('Search index ready', 30000); });
  await step(['Cache file size and date', 'Stop'], async () => {
    await fresh(); sh('touch /tmp/slow'); await settings('Indexes'); await click('Cache file size and date', '.settings'); await click('Stop', 'main'); sh('rm -f /tmp/slow'); await until('stopped', async () => !(await exists('.footer .indexing')));
    await fresh(); await settings('Indexes'); await click('Cache file size and date', '.settings'); await toast('Search index ready', 30000);
  });
  await step('Combine saved indexes', async () => { await fresh(); await settings('Indexes'); await click('Combine saved indexes', '.settings'); await toast('Combined search ready', 60000); await find('Search scope: everything'); await keys('Control', '3'); });
  await step('Merge saved changes (resume)', async () => { await fresh(); await settings('Indexes'); await click('Merge saved changes (resume)', '.settings'); await toast('Saved', 40000); });
  await step(['De-index folder…', 'Restore'], async () => {
    await fresh(); await settings('Indexes'); folder(`${D}/Code`); await click('De-index folder…', '.settings'); await toast('De-indexed');
    await settings('Indexes'); await click(`Restore ${D}/Code`, '.settings'); await toast('Restored', 20000); await setQuery('app.py'); await has('app.py');
  });
  await step('De-index current scope…', async () => { await fresh(); await settings('Indexes'); await click('De-index current scope…', '.settings'); await click('Cancel', '.modal'); });
  await step(['Index document contents', 'Clear cached document text'], async () => {
    await fresh(); await settings('Indexes'); await click('Index document contents', '.settings'); await toast('Document index saved', 60000);
    await setQuery('content:"quarterly revenue"'); await has('Invoice 2026-001.pdf');
    await fresh(); await settings('Indexes'); await click('Clear cached document text', '.settings'); await toast('Cached document text cleared');
  });
  await step('Index with local OCR', async () => {
    sh(`pdftoppm -png -r 150 -singlefile "${D}/Finance/Invoice 2026-001.pdf" "${D}/Media/scan" && fe extend "${D}/Media" --index documents >/dev/null`);
    await fresh(); await settings('Indexes'); await click('Index with local OCR', '.settings'); await toast('ocument index', 120000);
    await setQuery('content:"quarterly" ext:png'); await has('scan.png');
  });
  await step(['Add folder or project…', 'Rebuild current index', 'Rebuild with all accessible files', 'Current search details'], async () => {
    await fresh(); await settings('Indexes'); folder(`${H}/More/beta`); await click('Add folder or project…', '.settings'); await click('Cancel', '.modal');
    await click('Current search details', '.settings');
    await click('Rebuild current index', '.settings'); await toast('Search index ready', 30000);
    await settings('Indexes'); await click('Rebuild with all accessible files', '.settings'); await toast('Search index ready', 30000);
  });
  await step(['Read file properties', 'Recheck unknown audio', 'Analyze matching sounds', 'Set up local sound model'], async () => {
    await fresh(); await settings('Audio'); await click('Read file properties', '.settings'); await toast('files checked', 40000);
    await settings('Audio'); await click('Recheck unknown audio', '.settings'); await toast('files checked', 40000);
    // Without the downloaded model both must say what is missing instead of doing nothing.
    await settings('Audio'); await click('Analyze matching sounds', '.settings'); await until('needs setup', async () => /setup|sound/i.test(await text('.banner')), 20000);
    await fresh(); await settings('Audio'); await click('Set up local sound model', '.settings'); await until('setup reports', async () => /Bun|Node|Sound|sound/i.test((await text('.banner')) + (await text('.footer'))), 40000);
  });
  await step('All keyboard shortcuts', async () => { await fresh(); await settings('Help'); await click('All keyboard shortcuts', '.settings'); await dialog('Keyboard Shortcuts'); });

  // ---------- scope picker ----------
  await step(['Add Folder or Project…', 'Extend current…', 'Manage…', 'Cancel', 'Remove'], async () => {
    await fresh(); folder(`${H}/Extra/alpha`); await click('Search scope: Documents'); await screenshot(shots + '/scopes.png');
    await click('Add Folder or Project…', '.scopes'); await click('Index Folder', '.modal'); await toast('Indexed');
    await fresh(); folder(`${D}/Notes`);
    await click('Search scope: Documents'); await click('Extend current…', '.scopes'); await toast('Extended');
    await fresh(); await click('Search scope: Documents'); await click('Manage…', '.scopes'); await dialog('Settings');
    await fresh(); await click('Search scope: Documents'); await click('Remove gamma', '.scopes'); await click('Cancel', '.scopes .confirm'); await click('Remove gamma', '.scopes'); await click('Remove', '.scopes .confirm'); await toast('Removed gamma');
    if (!fileExists(`${H}/gamma/g.txt`)) throw new Error('original file was deleted');
  });

  // ---------- storage inspector ----------
  const storage = async () => { await fresh(); await click('Storage Inspector'); await dialog('Storage Inspector'); await until('report', () => exists('.cards'), 30000); };
  await step(['Analyze', 'Mode', 'View', 'Volume Capacity', 'Search This Folder in Main Window'], async () => {
    await storage(); await find('Mode', '.storage');
    await type('Folder path', D, '.storage'); await click('Analyze', '.storage'); await until('folders', async () => (await text('.storage-body')).includes('Finance'));
    await screenshot(shots + '/storage.png');
    await click('Treemap view', '.storage'); await until('treemap', () => exists('.tile')); await click('List view', '.storage'); covered.add('View');
    await click('Volume', '.storage'); await until('capacity', async () => (await text('.storage-body')).includes('Volume Capacity'));
    await click('Search This Folder in Main Window', '.storage'); await queryHas('sort:big');
  });
  await step(['Safe Clean', 'PUM Health', 'Refresh', 'Dismiss'], async () => {
    await storage(); await type('Folder path', H, '.storage'); await click('Analyze', '.storage'); await click('Cleanup', '.storage'); await clearCalls();
    await click('Safe Clean', '.storage'); await click('Run Cleanup', '.modal'); await called('pip'); await click('Dismiss', '.storage');
    await click('PUM Health', '.storage'); await click('Refresh', '.pum'); await called('pum');
  });
  await step(['Trash', 'Done'], async () => {
    await storage(); await type('Folder path', D, '.storage'); await click('Analyze', '.storage'); await click('Duplicates', '.storage');
    await click('10KiB', '.storage'); await until('group', async () => (await text('.storage-body')).includes('Trash 1 Extra'), 20000);
    await click('Trash 1 Extra', '.storage'); await click('Move to Trash', '.modal'); await until('one copy left', () => Number(sh(`ls "${D}/Dupes" | wc -l`)) === 1);
    await click('Done', '.storage'); await until('closed', async () => !(await exists('.storage')));
  });
  await step(['Choose…', 'Analyze Now', 'Stop'], async () => {
    sh('touch /tmp/slow'); await fresh(); await click('Storage Inspector'); await click('Stop', '.storage'); sh('rm -f /tmp/slow');
    await click('Analyze Now', '.storage'); await until('report', () => exists('.cards'), 30000);
    folder(`${D}/Notes`); await click('Choose…', '.storage'); await until('chosen', async () => (await text('.storage-body')).includes('notes.md'));
  });

  // ---------- keyboard ----------
  await step('keyboard navigation', async () => {
    await fresh('invoice'); await keys('ArrowDown'); await keys('ArrowDown'); const second = (await selectedPaths())[0];
    await keys('Shift', 'ArrowDown'); await until('range', async () => (await selectedPaths()).length === 2);
    await keys('Space'); await dialog('Quick Look'); await keys('Escape'); await keys('Escape'); await keys('Escape');
    await until('cleared', async () => (await query()) === ''); await keys('Control', 'z'); await until('restored', async () => (await query()) === 'invoice');
    if (!second) throw new Error('no selection');
  });

  // ---------- live updates through inotify ----------
  await step(['Keep indexes up to date', 'Update details'], async () => {
    await fresh(); await settings('Indexes'); await click('Keep indexes up to date', '.settings'); await stored('live', s => s.autoUpdate === true);
    await until('active', async () => (await text('.settings')).includes('Automatic updates active'), 30000);
    await click('Close settings'); await setQuery('live-created'); await settled();
    sh(`echo x > "${D}/Notes/live-created.txt"`); await has('live-created.txt');
    sh(`rm "${D}/Notes/live-created.txt"`); await lacks('live-created.txt');
    sh(`rm -rf ${H}/Extra/alpha`); await settings('Indexes'); await choose('Current index', 'alpha'); await until('problem', () => find('Update details', '.settings', 500), 30000); await click('Update details', '.settings');
    await click('Keep indexes up to date', '.settings'); await stored('live off', s => s.autoUpdate === false); await choose('Current index', 'documents');
  });

  // ---------- look, theme editor and layout (measured, because a screenshot can lag behind the window) ----------
  const cssVar = (name: string) => js<string>(`return getComputedStyle(document.documentElement).getPropertyValue(arguments[0]).trim()`, name);
  const box = (selector: string) => js<number[]>(`const r = document.querySelector(arguments[0]).getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round)`, selector);
  /** Header cells that do not sit above their row cells. */
  const misaligned = () => js<string[]>(`const row = document.querySelector('.result[data-path]'); if (!row) return ['no rows'];
    return ['path','type','size','modified'].flatMap(c => { const h = document.querySelector('.columns .heading.' + c).getBoundingClientRect(), r = row.querySelector('.' + c).getBoundingClientRect();
      const edge = c === 'size' || c === 'modified' ? 'right' : 'left'; return Math.abs(h[edge] - r[edge]) > 2 ? [c + ' header ' + Math.round(h[edge]) + ' row ' + Math.round(r[edge])] : []; })`);
  const aligned = async (when: string) => { await until('rows', () => exists('.result[data-path]')); await Bun.sleep(200); const off = await misaligned(); if (off.length) throw new Error(`${when}: ${off.join(', ')}`); };
  await step('Column headers stay aligned', async () => {
    await fresh(); await aligned('long list');
    await fresh('invoice'); await aligned('short list');
    await fresh('invoice', pdfName); await keys('Control', 'd'); await until('pane', () => exists('main .preview'));
    await aligned('with preview pane');
    await until('size shown', () => js(`const d = document.querySelectorAll('main .preview dd'); return /\\d/.test(d[1].textContent) && /\\d/.test(d[2].textContent)`));
    await until('page rendered', () => js(`const i = document.querySelector('main .preview img'); return !!i && i.complete && i.naturalWidth > 0`));
    await Bun.sleep(600); await screenshot(shots + '/preview.png');
    await keys('Control', 'd'); await until('pane gone', async () => !(await exists('main .preview')));
  });
  await step('Settings content is not cut off', async () => {
    await fresh(); await settings('Appearance');
    for (const page of ['Appearance', 'Search', 'Opening', 'Indexes', 'Audio', 'Help']) {
      await click(page, '.settings'); await Bun.sleep(250);
      const cut = await js<string[]>(`const s = document.querySelector('.settings .scroll'), edge = s.getBoundingClientRect().left + s.clientWidth + 1;
        return [...s.querySelectorAll('button,input,select,.mono,p,code')].filter(e => e.getClientRects().length && e.getBoundingClientRect().right > edge).map(e => (e.getAttribute('aria-label') || e.textContent).slice(0, 30))`);
      const spills = await js<string[]>(`return [...document.querySelectorAll('.settings button')].filter(e => e.getClientRects().length && e.scrollWidth > e.clientWidth + 1).map(e => e.textContent.slice(0, 20))`);
      if (cut.length || spills.length) throw new Error(`${page} cut off: ${[...cut, ...spills].join(' | ')}`);
    }
  });
  await step('Popup keeps every control visible', async () => {
    await fresh(); await keys('Control', 'Shift', 'w'); await until('popup', () => exists('.app[data-mode=popup]'));
    await until('window resized', () => js(`return innerWidth < 760`)); await Bun.sleep(700);
    const outside = await js<string[]>(`return [...document.querySelectorAll('.toolbar button, .searchbox, .columns .heading, .footer button, .result[data-path]:first-child > *')]
      .filter(e => e.getClientRects().length && e.getBoundingClientRect().right > innerWidth + 1).map(e => e.getAttribute('aria-label') || e.className || e.textContent.slice(0, 20))`);
    await screenshot(shots + '/popup.png');
    await keys('Control', 'Shift', 'w'); await until('window', () => exists('.app[data-mode=window]'));
    if (outside.length) throw new Error('outside the popup: ' + outside.join(' | '));
  });
  await step(['Color theme', 'Customize colors and corners', 'Accent color', 'Gradient color', 'Background tint', 'Corner radius'], async () => {
    await fresh('invoice', pdfName); await settings('Appearance');
    await click('Walnut', '.settings'); await stored('preset', s => s.display.themeAccent === '#70523f' && s.display.themeAccent2 === '#a78871' && s.display.gradientOutlines === false);
    await until('preset applied', async () => (await cssVar('--glow')) === '#70523f' && (await cssVar('--accent2')) === '#a78871');
    await until('preset marked', () => js(`return document.querySelector('.swatch.chosen')?.textContent.trim() === 'Walnut'`));
    await click('Customize colors and corners', '.settings');
    // A very light accent must still give readable white text on filled controls.
    await click('Gradient outlines', '.settings');
    await type('Accent color', '#ffe600', '.settings'); await type('Gradient color', '#a7f3d0', '.settings');
    await stored('custom colors', s => s.display.themeAccent === '#ffe600' && s.display.themeAccent2 === '#a7f3d0');
    for (const name of ['--accent', '--accent-end']) { const c = await cssVar(name); if (contrast(c, '#ffffff') < 4.5) throw new Error(`${name} ${c} is unreadable behind white text`); }
    if (await js(`return !!document.querySelector('.swatch.chosen')`)) throw new Error('custom colors still show a preset as chosen');
    await type('Background tint', '12', '.settings'); await stored('tint', s => s.display.themeTint === 12);
    await type('Corner radius', '14', '.settings'); await stored('radius', s => s.display.themeRadius === 14);
    await until('radius applied', () => js(`return getComputedStyle(document.querySelector('.searchbox')).borderTopLeftRadius === '14px'`));
    await click('Olive', '.settings'); await stored('olive', s => s.display.themeAccent === '#596039' && s.display.themeTint === 0);
    await type('Background tint', '12', '.settings');
    await reset(); await until('theme survives a restart of the window', async () => (await cssVar('--glow')) === '#596039' && (await cssVar('--tint')) === '12%');
  });
  await step(['Gradient outlines', 'Reset theme'], async () => {
    await fresh(); await settings('Appearance'); await click('Customize colors and corners', '.settings');
    const edge = () => js<string>(`return getComputedStyle(document.querySelector('.searchbox')).backgroundImage`);
    if ((await edge()).includes('gradient')) throw new Error('gradient outline by default');
    const before = await box('.searchbox');
    await click('Gradient outlines', '.settings'); await until('gradient', async () => (await edge()).includes('gradient'));
    if (String(await box('.searchbox')) !== String(before)) throw new Error(`outline toggle moved the layout: ${before} -> ${await box('.searchbox')}`);
    await click('Reset theme', '.settings'); await stored('defaults', s => s.display.themeAccent === '#345e50' && s.display.themeTint === 0 && s.display.themeRadius === 9 && s.display.gradientOutlines === false);
    await until('solid again', async () => !(await edge()).includes('gradient'));
    await click('Close settings', '.settings'); await until('closed', async () => !(await exists('.settings')));
    await fresh('invoice', pdfName); await Bun.sleep(600); await screenshot(shots + '/theme-light.png');
    await settings('Appearance'); await click('Dark', '.settings'); await until('dark', () => js(`return document.documentElement.dataset.theme === 'dark'`));
    await Bun.sleep(600); await screenshot(shots + '/theme-dark.png'); await click('System', '.settings');
  });
  await step('Quick filters', async () => {
    await fresh(); await settings('Appearance');
    await click('Quick filters', '.settings'); await click('Apps', '.settings details.quick-filters');
    await stored('hidden chip', s => s.display.hiddenFilters.includes('Apps'));
    await until('chip gone', async () => !(await exists('.chips [aria-label="Filter: Apps"]')));
    await click('Apps', '.settings details.quick-filters'); await until('chip back', () => exists('.chips [aria-label="Filter: Apps"]'));
  });

  // ---------- tray menu ----------
  await step('Show Find Everything', async () => { await fresh(); await vanish('Find Everything', 'Hide Find Everything'); await until('hidden', () => !mapped()); trayClick('Show Find Everything'); await until('shown', () => mapped()); });
  await step('Settings & De-index…', async () => { await fresh(); trayClick('Settings & De-index…'); await dialog('Settings'); });
  await step('Smart Catch-Up Index', async () => { await fresh(); trayClick('Smart Catch-Up Index'); await toast('Documents'); });
  await step('Add Folder or Project…', async () => { await fresh(); folder(`${H}/More/beta`); trayClick('Add Folder or Project…'); await dialog('Index a folder or project'); await click('Cancel', '.modal'); });
  await step('Switch Window / Popup', async () => { await fresh(); trayClick('Switch Window / Popup'); await until('popup', () => exists('.app[data-mode=popup]')); trayClick('Switch Window / Popup'); await until('window', () => exists('.app[data-mode=window]')); });
  await step('Quit Find Everything', async () => { await fresh(); await keys('Control', 'k'); await clickAndVanish('Quit Find Everything', '.actions'); await until('process gone', () => !sh('pgrep -x find-everything || true').trim()); });
  await step('Quit Find Everything', async () => { launchDetached(); await until('relaunched', () => !!sh('pgrep -x find-everything || true').trim() && mapped()); await Bun.sleep(2000); trayClick('Quit Find Everything'); await until('process gone', () => !sh('pgrep -x find-everything || true').trim()); });
} finally {
  fs.writeFileSync(path.join(out, 'covered.json'), JSON.stringify([...covered].sort(), null, 1));
  if (!process.env.FE_UI_KEEP) try { docker(['rm', '-f', NAME]); } catch { /* already gone */ }
}
console.log(`window test: ${steps() - failures.length}/${steps()} steps passed on ${arch}`);
for (const f of failures) console.log('  FAIL ' + f);
process.exit(failures.length ? 1 : 0);
