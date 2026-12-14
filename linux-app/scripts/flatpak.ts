// Builds the Flatpak bundle (one per architecture) from the binaries linux-app/scripts/build.ts made.
//   bun linux-app/scripts/flatpak.ts [arm64|amd64 ...]   (default: this machine's architecture)
// Needs: build.ts run first, and the AppImage builder image (for the Ubuntu 22.04 tools).
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';

const app = path.resolve(import.meta.dir, '..'), root = path.dirname(app);
const version = (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {version: string}).version;
const archs = process.argv.slice(2).length ? process.argv.slice(2) : [process.arch === 'arm64' ? 'arm64' : 'amd64'];
const docker = process.env.FE_DOCKER_CONTEXT ?? 'orbstack';
const run = (cmd: string, args: string[], cwd = root) => execFileSync(cmd, args, {cwd, stdio: ['ignore', 'inherit', 'inherit'], timeout: 3_600_000});
const out = path.join(root, 'release-artifacts/flatpak');
fs.mkdirSync(out, {recursive: true});

for (const arch of archs) {
  const bin = path.join(root, `release-artifacts/linux-app/bin-${arch}`);
  if (!fs.existsSync(path.join(bin, 'find-everything'))) throw new Error(`Run linux-app/scripts/build.ts ${arch} first`);
  const work = path.join(root, `release-artifacts/flatpak-payload/${arch}`);
  fs.rmSync(work, {recursive: true, force: true});
  fs.mkdirSync(path.join(work, 'fe'), {recursive: true});
  fs.mkdirSync(path.join(work, 'files'), {recursive: true});
  // Same flags as the packages: never load .env or bunfig.toml from the folder being searched.
  run(process.execPath, ['build', '--compile', `--target=${arch === 'arm64' ? 'bun-linux-arm64' : 'bun-linux-x64-baseline'}`,
    '--no-compile-autoload-dotenv', '--no-compile-autoload-bunfig', './src/cli.ts', '--outfile', path.join(work, 'fe/fe')]);
  const platform = ['--context', docker, 'run', '--rm', '--platform', `linux/${arch}`];
  run('docker', [...platform, '-v', `${bin}:/in:ro`, '-v', `${path.join(work, 'fe')}:/fe:ro`, '-v', `${root}:/root:ro`, '-v', `${path.join(work, 'files')}:/out`,
    '-v', `${path.join(app, 'scripts/flatpak-payload.sh')}:/payload.sh:ro`, `find-everything-appimage-builder:${arch}`, 'bash', '/payload.sh']);

  const image = `find-everything-flatpak-builder:${arch}`;
  run('docker', ['--context', docker, 'build', '--platform', `linux/${arch}`, '-t', image, path.join(app, 'docker/flatpak')]);
  const pack = path.join(work, 'packaging');
  fs.mkdirSync(pack);
  for (const f of fs.readdirSync(path.join(app, 'packaging/flatpak'))) fs.copyFileSync(path.join(app, 'packaging/flatpak', f), path.join(pack, f));
  fs.copyFileSync(path.join(app, 'src-tauri/icons/icon.png'), path.join(pack, 'icon.png'));
  run('docker', [...platform, '--privileged', '--init', '-v', `${pack}:/in:ro`, '-v', `${path.join(work, 'files')}:/payload:ro`, '-v', `${out}:/out`,
    ...(arch === (process.arch === 'arm64' ? 'arm64' : 'amd64') ? [] : ['-e', 'FE_FLATPAK_MANUAL=1']),
    '-v', `${path.join(app, 'scripts/flatpak.sh')}:/flatpak.sh:ro`, image, 'bash', '/flatpak.sh', version]);
}
const sums = fs.readdirSync(out).filter(n => n.endsWith('.flatpak')).sort()
  .map(n => `${createHash('sha256').update(fs.readFileSync(path.join(out, n))).digest('hex')}  ${n}`);
fs.writeFileSync(path.join(out, 'SHA256SUMS-flatpak.txt'), sums.join('\n') + '\n');
console.log(sums.join('\n'));
