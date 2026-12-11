// Builds the universal Linux package (one AppImage per architecture) in Docker.
//   bun linux-app/scripts/appimage.ts [arm64|amd64 ...]   (default: this machine's architecture)
// Needs the builder image from build.ts.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';

const app = path.resolve(import.meta.dir, '..'), root = path.dirname(app);
const version = (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {version: string}).version;
const archs = process.argv.slice(2).length ? process.argv.slice(2) : [process.arch === 'arm64' ? 'arm64' : 'amd64'];
const docker = process.env.FE_DOCKER_CONTEXT ?? 'orbstack';
const run = (cmd: string, args: string[], cwd = root) => execFileSync(cmd, args, {cwd, stdio: ['ignore', 'inherit', 'inherit'], timeout: 3_600_000});
const out = path.join(root, 'release-artifacts/appimage');
fs.mkdirSync(out, {recursive: true});

const dist = path.join(app, 'dist');
fs.rmSync(dist, {recursive: true, force: true});
fs.mkdirSync(dist);
run(process.execPath, ['install', '--cwd', app, '--frozen-lockfile']);
run(process.execPath, ['build', 'ui/app.tsx', '--outfile', 'dist/app.js', '--minify', '--target', 'browser'], app);
fs.copyFileSync(path.join(app, 'ui/styles.css'), path.join(dist, 'app.css'));
fs.copyFileSync(path.join(app, 'ui/index.html'), path.join(dist, 'index.html'));

for (const arch of archs) {
  const payload = path.join(root, `release-artifacts/appimage-payload/${arch}`);
  fs.rmSync(payload, {recursive: true, force: true});
  fs.mkdirSync(path.join(payload, 'runtime'), {recursive: true});
  // Same flags as the packages: never load .env or bunfig.toml from the folder being searched.
  run(process.execPath, ['build', '--compile', `--target=${arch === 'arm64' ? 'bun-linux-arm64' : 'bun-linux-x64-baseline'}`,
    '--no-compile-autoload-dotenv', '--no-compile-autoload-bunfig', './src/cli.ts', '--outfile', path.join(payload, 'fe')]);
  for (const f of ['worker.mjs', 'package.json', 'bun.lock', 'setup.sh']) fs.copyFileSync(path.join(root, 'runtime', f), path.join(payload, 'runtime', f));
  for (const f of ['LICENSE', 'THIRD-PARTY-NOTICES.md']) fs.copyFileSync(path.join(root, f), path.join(payload, f));

  const image = `find-everything-appimage-builder:${arch}`;
  run('docker', ['--context', docker, 'build', '--platform', `linux/${arch}`, '--build-arg', `BASE=find-everything-builder:${arch}`, '-t', image, path.join(app, 'docker/appimage')]);
  run('docker', ['--context', docker, 'run', '--rm', '--init', '--platform', `linux/${arch}`, '--name', `find-everything-appimage-${arch}`,
    '-v', `${app}:/app:ro`, '-v', `${payload}:/payload:ro`, '-v', `${out}:/out`,
    '-v', `find-everything-target-${arch}:/target`, '-v', `find-everything-cargo-${arch}:/usr/local/cargo/registry`, '-v', `find-everything-tauri-${arch}:/root/.cache/tauri`,
    image, 'bash', '/app/scripts/appimage.sh', version]);
}
const sums = fs.readdirSync(out).filter(n => n.endsWith('.AppImage') && n.includes(`-${version}-`)).sort()
  .map(n => `${createHash('sha256').update(fs.readFileSync(path.join(out, n))).digest('hex')}  ${n}`);
fs.writeFileSync(path.join(out, 'SHA256SUMS-appimage.txt'), sums.join('\n') + '\n');
console.log(sums.join('\n'));
