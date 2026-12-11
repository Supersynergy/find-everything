// Thin typed wrapper over the Tauri commands in src-tauri/src/main.rs.
declare global { interface Window { __TAURI__: { core: { invoke: (cmd: string, args?: object) => Promise<any> }; event: { listen: (name: string, cb: (e: { payload: any }) => void) => Promise<() => void> } } } }

const invoke = <T>(cmd: string, args?: object): Promise<T> => window.__TAURI__.core.invoke(cmd, args);
export const listen = (name: string, cb: (payload: any) => void) => window.__TAURI__.event.listen(name, e => cb(e.payload));

export interface Env { home: string; fe: string; feFound: boolean; tools: string[]; dataDir: string; session: string; launcher?: string }
export interface Stat { path: string; exists: boolean; dir: boolean; size: number; mtime: number; mode: number; owner: number }
export interface DesktopApp { id: string; name: string }

export const backend = {
  env: () => invoke<Env>('env_info'),
  async fe(args: string[], job?: string): Promise<string> {
    const out = await invoke<{ code: number; stdout: string; stderr: string }>('fe', { args, job });
    if (out.code !== 0) throw new Error(out.stderr.trim() || `Index or search failed (${out.code}). Retry or check fe status.`);
    return out.stdout;
  },
  async feJson<T = any>(args: string[], job?: string): Promise<T> { return JSON.parse(await backend.fe(args, job)); },
  jobSignal: (job: string, action: 'pause' | 'stop') => invoke<boolean>('job_signal', { job, action }),
  setLive: (live: boolean) => invoke<void>('set_live', { live }),
  api: <T = any>(route: string) => invoke<T>('api', { route }),
  stat: (paths: string[]) => invoke<Stat[]>('stat', { paths }),
  readText: (path: string, limit: number) => invoke<string | null>('read_text', { path, limit }),
  mediaUrl: (path: string) => invoke<string | null>('media_url', { path }),
  open: (paths: string[], app?: string) => invoke<void>('open_paths', { paths, app }),
  openUrl: (url: string) => invoke<void>('open_url', { url }),
  appsFor: (path?: string) => invoke<DesktopApp[]>('apps_for', { path }),
  reveal: (paths: string[]) => invoke<void>('reveal', { paths }),
  trash: (paths: string[]) => invoke<number>('trash_paths', { paths }),
  duplicate: (path: string) => invoke<string>('duplicate', { path }),
  compress: (path: string) => invoke<string>('compress', { path }),
  share: (path: string) => invoke<void>('share', { path }),
  terminal: (dir: string) => invoke<void>('terminal', { dir }),
  copyFiles: (paths: string[]) => invoke<void>('copy_files', { paths }),
  copyText: (value: string) => invoke<void>('copy_text', { value }),
  readClipboard: () => invoke<string | null>('read_clipboard'),
  runClean: (command: string) => invoke<string>('run_clean', { command }),
  pumStatus: () => invoke<string>('pum_status'),
  loadData: (name: string) => invoke<string | null>('load_data', { name }),
  saveData: (name: string, value: string) => invoke<void>('save_data', { name, value }),
  pickFolders: (title: string) => invoke<string[]>('pick_folders', { title }),
  windowMode: (popup: boolean, taskbar: boolean) => invoke<void>('window_mode', { popup, taskbar }),
  window: (action: 'hide' | 'show' | 'minimize' | 'zoom' | 'quit') => invoke<void>('window_action', { action }),
};
