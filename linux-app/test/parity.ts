// Every menu, action and setting label of the macOS app must be exercised in the Linux window
// (see run.ts) or be listed here with the reason why Linux cannot have it.
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dir, '../..');
const sources = path.join(root, 'app/Sources/FindEverything');
const read = (f: string) => fs.readFileSync(path.join(sources, f), 'utf8');

const patterns: [string, RegExp][] = [
  ['main.swift', /ActItem\(title: *"([^"\\]+)"/g],
  ['main.swift', /menuAction\("([^"\\]+)"/g],
  ['main.swift', /NSMenuItem\(title: *"([^"\\]+)"/g],
  ['VirtualResultTable.swift', /menuItem\("([^"\\]+)"/g],
  ['SearchSettings.swift', /(?:Button|Toggle|Picker|DisclosureGroup)\("([^"\\]+)"/g],
  ['SpaceInspector.swift', /(?:Button|Picker)\("([^"\\]+)"/g],
  ['ScopePicker.swift', /(?:Button|Label)\("([^"\\]+)"/g],
  ['ScopePicker.swift', /label: "([^"\\]+)", icon:/g],
  ['ColumnFilters.swift', /(?:Button|Toggle|Picker)\("([^"\\]+)"/g],
];
export const macLabels = () => [...new Set(patterns.flatMap(([file, re]) => [...read(file).matchAll(re)].map(m => m[1].trim())))].sort();

/** Same function, platform wording. */
export const renamed: Record<string, string> = {
  'Reveal in Finder': 'Show in File Manager',
  'Show in Finder': 'Show in File Manager',
  'Copy File(s) for Finder': 'Copy File(s)',
  'Hide macOS system folders': 'Hide system folders',
  'Show app in Dock': 'Show app in taskbar',
  'APFS Volume Capacity': 'Volume Capacity',
};
/** No Linux equivalent. Each entry is a real limitation and must be told to the user. */
export const impossible: Record<string, string> = {
  'Open macOS privacy settings': 'Linux has no per-app privacy panel; file permissions apply directly.',
  'Hide Others': 'macOS window-server command; Linux desktops manage this themselves.',
  'Show All': 'macOS window-server command.',
  'Bring All to Front': 'macOS window-server command; the app has one window.',
};

if (import.meta.main) {
  const coverageFile = path.join(root, 'release-artifacts/linux-app/covered.json');
  const covered = new Set<string>(JSON.parse(fs.readFileSync(coverageFile, 'utf8')));
  const labels = macLabels();
  const missing = labels.filter(l => !impossible[l] && !covered.has(renamed[l] ?? l));
  console.log(`parity: ${labels.length} macOS labels, ${labels.length - missing.length - Object.keys(impossible).filter(l => labels.includes(l)).length} exercised on Linux, ${Object.keys(impossible).filter(l => labels.includes(l)).length} impossible, ${missing.length} missing`);
  for (const l of missing) console.log('  MISSING ' + l);
  process.exit(missing.length ? 1 : 0);
}
