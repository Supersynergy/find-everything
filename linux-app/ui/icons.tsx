// Small stroke icons standing in for the SF Symbols used by the macOS app.
const PATHS: Record<string, string> = {
  search: 'M7 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10zm3.5-1.5L14 14',
  clear: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM6 6l4 4m0-4-4 4',
  close: 'M4 4l8 8m0-8-8 8',
  doc: 'M4 2h5l3 3v9H4zM9 2v3h3',
  contents: 'M4 2h5l3 3v9H4zM6 7h4M6 9.5h4M6 12h2',
  bookmark: 'M4.5 2h7v12L8 11l-3.5 3z',
  sort: 'M5 13V3M3 5l2-2 2 2M11 3v10M9 11l2 2 2-2',
  star: 'M8 2l1.8 3.8 4.2.5-3.1 2.9.8 4.1L8 11.3l-3.7 2 .8-4.1L2 6.3l4.2-.5z',
  sync: 'M13 7a5 5 0 0 0-9-2M3 9a5 5 0 0 0 9 2M4 2v3h3M12 14v-3H9',
  folderPlus: 'M2 4h4l1.5 1.5H14V13H2zM8 7.5v4M6 9.5h4',
  folder: 'M2 4h4l1.5 1.5H14V13H2z',
  sidebar: 'M2 3h12v10H2zM10 3v10',
  window: 'M2 3h12v10H2zM2 6h12',
  compress: 'M3 6h10M3 10h10M8 2v3M8 11v3',
  drive: 'M2 9h12v4H2zM3.5 9 5 3h6l1.5 6M11.5 11h.5',
  gear: 'M8 10.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4zM8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M12.6 3.4l-1.4 1.4M4.8 11.2l-1.4 1.4',
  filter: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM5 6.5h6M6 8.5h4M7 10.5h2',
  info: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 7v4M8 5v.2',
  help: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM6.2 6.2a1.8 1.8 0 1 1 2.6 1.6c-.6.3-.8.7-.8 1.4M8 11v.2',
  more: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM5 8h.2M8 8h.2M11 8h.2',
  refresh: 'M13 8a5 5 0 1 1-1.6-3.7M11.5 1.5v3h-3',
  up: 'M3 10l5-5 5 5', down: 'M3 6l5 5 5-5', right: 'M6 3l5 5-5 5', check: 'M3 8.5l3 3 7-7',
  pause: 'M5 3v10M11 3v10', play: 'M4 3l9 5-9 5z', stop: 'M4 4h8v8H4z',
  trash: 'M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.7 9h5.6l.7-9',
  globe: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM2 8h12M8 2c2 2 2 10 0 12M8 2C6 4 6 12 8 14',
  home: 'M2.5 8 8 3l5.5 5M4 7v6h8V7',
  download: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 5v5M6 8l2 2 2-2',
  app: 'M3 3h4v4H3zM9 3h4v4H9zM3 9h4v4H3zM9 9h4v4H9z',
  stack: 'M8 2 14 5 8 8 2 5zM2 8l6 3 6-3M2 11l6 3 6-3',
  chevrons: 'M5 6l3-3 3 3M5 10l3 3 3-3',
  plus: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 5v6M5 8h6',
};
export function Icon({ name, size = 14, filled = false }: { name: string; size?: number; filled?: boolean }) {
  return <svg class="icon" width={size} height={size} viewBox="0 0 16 16" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={PATHS[name] ?? PATHS.doc} /></svg>;
}
const GROUPS: [string, string][] = [
  ['pdf', 'pdf'], ['png jpg jpeg gif webp heic tiff bmp svg ico', 'img'], ['mp3 wav aac flac m4a ogg opus aiff', 'aud'], ['mp4 m4v mov mkv webm avi', 'vid'],
  ['zip tar gz zst xz bz2 7z rar deb rpm apk iso', 'zip'], ['ts tsx js jsx py rs go c h cpp java rb swift sh json yml yaml toml html css sql', 'code'], ['doc docx odt rtf md txt pages', 'txt'], ['xls xlsx ods csv', 'tab'],
];
export function FileIcon({ name, dir, size }: { name: string; dir?: boolean; size: number }) {
  if (dir) return <span class="fileicon folder" style={{ width: `${size}px`, height: `${size}px` }}><Icon name="folder" size={size} filled /></span>;
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
  const kind = GROUPS.find(([list]) => list.split(' ').includes(ext))?.[1] ?? 'file';
  return <span class={'fileicon ' + kind} style={{ width: `${size}px`, height: `${size}px` }}>{kind === 'file' ? <Icon name="doc" size={size} /> : <b style={{ fontSize: `${size * 0.42}px` }}>{(kind === 'pdf' ? 'PDF' : ext.slice(0, 3)).toUpperCase()}</b>}</span>;
}
