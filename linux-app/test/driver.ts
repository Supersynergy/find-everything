// Minimal W3C WebDriver client plus helpers that act on the real window by visible label.
import {execFileSync} from 'node:child_process';

export const NAME = 'find-everything-ui-test';
const DOCKER = ['--context', process.env.FE_DOCKER_CONTEXT ?? 'orbstack'];
export const docker = (args: string[], input?: Buffer) => execFileSync('docker', [...DOCKER, ...args], {encoding: 'utf8', input, timeout: 900_000, stdio: ['pipe', 'pipe', 'pipe']});
export const sh = (script: string, user = 't') => docker(['exec', '-u', user, '-e', 'DISPLAY=:99', '-e', 'HOME=' + (user === 't' ? '/home/t' : '/root'), NAME, 'bash', '-c', script]);

const PORT = Number(process.env.FE_UI_PORT ?? 4455);
let session = '';
async function wd(method: string, route: string, body?: unknown): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${PORT}${route}`, {method, headers: {'content-type': 'application/json'}, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000)});
  const json: any = await res.json();
  if (!res.ok) throw new Error(`${route}: ${json.value?.error} ${json.value?.message ?? ''}`.slice(0, 300));
  return json.value;
}
export async function connect() {
  for (let i = 0; ; i++) {
    try { await wd('GET', '/status'); break; }
    catch (e) { if (i > 100) throw e; await Bun.sleep(200); }
  }
  const value = await wd('POST', '/session', {capabilities: {alwaysMatch: {'webkitgtk:browserOptions': {binary: '/usr/bin/find-everything', args: ['--automation']}}}});
  session = value.sessionId;
}
export const js = <T = any>(script: string, ...args: unknown[]): Promise<T> => wd('POST', `/session/${session}/execute/sync`, {script, args});
export const screenshot = async (file: string) => Bun.write(file, Buffer.from(await wd('GET', `/session/${session}/screenshot`), 'base64'));

export async function until<T>(what: string, check: () => T | Promise<T>, ms = 25_000): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try { const v = await check(); if (v) return v; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error(`timed out: ${what}${last ? ' (' + (last as Error).message + ')' : ''}`);
    await Bun.sleep(100);
  }
}

const FIND = `const [label, scope] = arguments;
const root = scope ? document.querySelector(scope) : document;
if (!root) return null;
const text = e => { const c = e.cloneNode(true); c.querySelectorAll('kbd,small,svg,em,option,select').forEach(x => x.remove()); return c.textContent.replace(/[▸]/g, '').replace(/\\s+/g, ' ').trim(); };
const all = [...root.querySelectorAll('button,summary,label,input,select,h6,[role=tablist]')].filter(e => e.getClientRects().length);
return all.find(e => e.getAttribute('aria-label') === label) || all.find(e => text(e) === label) || all.find(e => e.getAttribute('title') === label) || null;`;
const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';
export async function find(label: string, scope?: string, ms = 20000): Promise<string> {
  const el = await until(`element "${label}"${scope ? ' in ' + scope : ''}`, () => js(FIND, label, scope ?? null), ms);
  return el[ELEMENT];
}
export async function click(label: string, scope?: string) {
  const id = await find(label, scope);
  await wd('POST', `/session/${session}/element/${id}/click`, {});
}
/** For clicks that hide or close the window: WebDriver would wait for a frame that never comes. */
export async function clickAndVanish(label: string, scope: string) {
  await find(label, scope);
  await js(`const el = (function () { ${FIND} }).apply(null, arguments); setTimeout(() => el.click(), 100);`, label, scope);
}
export const launchDetached = () => docker(['exec', '-d', '-u', 't', '-e', 'DISPLAY=:99', '-e', 'HOME=/home/t', NAME, 'bash', '-c', 'DBUS_SESSION_BUS_ADDRESS=$(cat /tmp/dbus) PATH=/stubs:$PATH FE_KEEP_VISIBLE=1 exec find-everything >/tmp/relaunch.log 2>&1']);
export const launchAgain = (args = '') => sh(`DBUS_SESSION_BUS_ADDRESS=$(cat /tmp/dbus) PATH=/stubs:$PATH timeout 10 find-everything ${args} >/dev/null 2>&1 || true`);
/** The tray menu as a desktop shell sees it (com.canonical.dbusmenu on the session bus). */
const TRAY = '/org/ayatana/NotificationItem/tray_icon_tray_app_main/Menu';
function tray(method: string, args: string) {
  return sh(`export DBUS_SESSION_BUS_ADDRESS=$(cat /tmp/dbus) LANG=C.UTF-8
    for n in $(gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus --method org.freedesktop.DBus.ListNames | grep -oE "':[0-9.]+'" | tr -d "'"); do
      timeout 5 gdbus call --session --dest $n --object-path ${TRAY} --method com.canonical.dbusmenu.${method} ${args} 2>/dev/null && exit 0
    done; exit 1`);
}
export function trayClick(label: string) {
  const layout = tray('GetLayout', `0 -- -1 "['label']"`);
  const entry = [...layout.matchAll(/\((\d+), \{'label': <'([^']*)'>/g)].find(m => m[2] === label);
  if (!entry) throw new Error(`tray menu has no "${label}": ${layout.slice(0, 400)}`);
  tray('Event', `${entry[1]} clicked "<''>" 0`);
}
export async function pointer(selector: string, button: 0 | 2, modifier?: 'Control' | 'Shift') {
  const el = await until('element ' + selector, () => js('return document.querySelector(arguments[0])', selector));
  const key = modifier ? KEYS[modifier] : undefined;
  const mouse = [{type: 'pointerMove', duration: 0, origin: el, x: 0, y: 0}, {type: 'pointerDown', button}, {type: 'pointerUp', button}];
  const actions: object[] = [{type: 'pointer', id: 'mouse', parameters: {pointerType: 'mouse'}, actions: key ? [{type: 'pause', duration: 0}, ...mouse, {type: 'pause', duration: 0}] : mouse}];
  if (key) actions.push({type: 'key', id: 'keys', actions: [{type: 'keyDown', value: key}, {type: 'pause'}, {type: 'pause'}, {type: 'pause'}, {type: 'keyUp', value: key}]});
  await wd('POST', `/session/${session}/actions`, {actions});
}
const KEYS: Record<string, string> = {Control: '', Alt: '', Shift: '', Enter: '', Escape: '', ArrowDown: '', ArrowUp: '', ArrowRight: '', ArrowLeft: '', Tab: '', Backspace: '', Home: '', End: '', Space: ''};
/** One key chord, e.g. keys('Control', 'k'). */
export async function keys(...chord: string[]) {
  const values = chord.map(k => KEYS[k] ?? k);
  await wd('POST', `/session/${session}/actions`, {actions: [{type: 'key', id: 'keys', actions: [...values.map(value => ({type: 'keyDown', value})), ...[...values].reverse().map(value => ({type: 'keyUp', value}))]}]});
}
/** Sets a field the way typing does. (WebKitWebDriver drops capitals when it types them under Xvfb.) */
export async function type(label: string, text: string, scope?: string) {
  await find(label, scope);
  await js(`const el = (function () { ${FIND} }).apply(null, arguments); el.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, arguments[2]); el.dispatchEvent(new Event('input', {bubbles: true}));`, label, scope ?? null, text);
  await Bun.sleep(100);
}
export const choose = async (label: string, value: string) => {
  await until('select ' + label, () => js(`const s = [...document.querySelectorAll('select')].find(e => e.getAttribute('aria-label') === arguments[0]);
    if (!s) return false; s.value = arguments[1]; s.dispatchEvent(new Event('change', {bubbles: true})); return s.value === arguments[1];`, label, value));
};

export const query = () => js<string>(`return document.querySelector('#search').value`);
export const setQuery = async (q: string) => { await js(`const i = document.querySelector('#search'); i.focus(); i.value = arguments[0]; i.dispatchEvent(new Event('input', {bubbles: true}));`, q); };
export const results = () => js<string[]>(`return [...document.querySelectorAll('.result[data-path]')].map(e => e.dataset.path)`);
export const selectedPaths = () => js<string[]>(`return [...document.querySelectorAll('.result.selected')].map(e => e.dataset.path)`);
export const text = (selector = 'body') => js<string>(`return document.querySelector(arguments[0])?.innerText ?? ''`, selector);
export const exists = (selector: string) => js<boolean>(`return !!document.querySelector(arguments[0])`, selector);
export const clipboard = (target = 'UTF8_STRING') => sh(`timeout 3 xclip -o -selection clipboard -t ${target} 2>/dev/null || true`);
export const calls = () => sh('cat /tmp/calls.log 2>/dev/null || true');
export const clearCalls = () => sh(': > /tmp/calls.log');
export const mapped = () => sh(`xwininfo -root -tree | awk '/"Find Everything"/{print $1}' | while read id; do xwininfo -id $id | grep -q IsViewable && echo yes; done; true`).includes('yes');

export const covered = new Set<string>();
export const failures: string[] = [];
let count = 0;
/** Runs one behaviour; its labels count as covered only if every check inside passes. */
export async function step(labels: string | string[], run: () => Promise<void>) {
  const list = Array.isArray(labels) ? labels : [labels];
  // FE_UI_ONLY=regex runs a subset while debugging; the acceptance check always runs everything.
  if (process.env.FE_UI_ONLY && !new RegExp(process.env.FE_UI_ONLY).test(list.join(' + '))) return;
  count++;
  try { await run(); for (const l of list) covered.add(l); }
  catch (e) {
    failures.push(`${list.join(' + ')}: ${(e as Error).message}`);
    console.log('  FAIL ' + failures.at(-1));
    if ((e as Error).message.includes('window ready')) console.log(sh('ps -eo pid,stat,wchan:24,etime,args | grep -E "fe |fe-slow|find-everything|WebKit" | grep -v grep || true'), (await text('body').catch(() => '')).slice(0, 300));
    if (!mapped()) launchAgain();
    await screenshot(`${process.env.FE_UI_SHOTS}/fail-${failures.length}.png`).catch(() => {});
    await reset().catch(() => {});
  }
}
export const steps = () => count;
/** Reloads the window: closes every overlay while keeping the persisted settings. */
export async function reset() {
  await js('window.__stale = true; location.reload()');
  try { await until('window ready', () => js(`return !window.__stale && !!document.querySelector('#search')`), 20_000); }
  catch (e) {
    console.log(sh('ps -eo pid,ppid,stat,wchan:24,etime,args | grep -E "fe |fe-slow|find-everything|WebKit" | grep -v grep || true'));
    console.log('page:', (await text('body').catch(String)).slice(0, 200));
    console.log('invoke:', await js(`return new Promise(done => { setTimeout(() => done('no answer'), 3000); window.__TAURI__.core.invoke('env_info').then(() => done('ok'), x => done(String(x))); })`).catch(String));
    throw e;
  }
  await settled();
}
export async function settled() {
  await Bun.sleep(150);
  await until('search settled', () => js(`const t = document.body.innerText; return !t.includes('Searching…') && !document.querySelector('.footer .indexing')`), 30_000);
  await Bun.sleep(100);
}
