// Builds the Linux window app in Docker and packages it with nFPM.
//   bun linux-app/scripts/build.ts [arm64|amd64 ...]   (default: this machine's architecture)
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';

const app = path.resolve(import.meta.dir, '..'), root = path.dirname(app);
const version = (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {version: string}).version;
const archs = process.argv.slice(2).length ? process.argv.slice(2) : [process.arch === 'arm64' ? 'arm64' : 'amd64'];
const docker = process.env.FE_DOCKER_CONTEXT ?? 'orbstack';
const run = (cmd: string, args: string[], env: Record<string, string> = {}) =>
  execFileSync(cmd, args, {cwd: root, stdio: ['ignore', 'inherit', 'inherit'], timeout: 3_600_000, env: {...process.env, ...env}});
const out = path.join(root, 'release-artifacts/linux-app');
const nfpm = process.env.NFPM ?? [path.join(process.env.HOME!, '.local/share/find-everything-build/nfpm-2.49.1/nfpm')].find(p => fs.existsSync(p)) ?? 'nfpm';
fs.rmSync(out, {recursive: true, force: true});
fs.mkdirSync(out, {recursive: true});

// 1. Web assets
const dist = path.join(app, 'dist');
fs.rmSync(dist, {recursive: true, force: true});
fs.mkdirSync(dist);
run(process.execPath, ['install', '--cwd', app, '--frozen-lockfile']);
execFileSync(process.execPath, ['build', 'ui/app.tsx', '--outfile', 'dist/app.js', '--minify', '--target', 'browser'], {cwd: app, stdio: 'inherit'});
fs.copyFileSync(path.join(app, 'ui/styles.css'), path.join(dist, 'app.css'));
fs.copyFileSync(path.join(app, 'ui/index.html'), path.join(dist, 'index.html'));

// 2. The CLI package the app depends on
run(process.execPath, ['scripts/release/package-linux.ts'], {NFPM: nfpm});

// 3. Native binaries, built on Ubuntu 22.04 (oldest distribution with webkit2gtk-4.1)
for (const arch of archs) {
  const image = `find-everything-builder:${arch}`;
  run('docker', ['--context', docker, 'build', '--platform', `linux/${arch}`, '-t', image, path.join(app, 'docker')]);
  run('docker', ['--context', docker, 'run', '--rm', '--init', '--platform', `linux/${arch}`,
    '-v', `${app}:/app:ro`, '-v', `find-everything-target-${arch}:/target`, '-v', `find-everything-cargo-${arch}:/usr/local/cargo/registry`, '-v', `${out}:/out`, image, 'bash', '-c',
    'set -e; rm -rf /build; mkdir -p /build; cp -a /app/src-tauri /app/dist /build/; cd /build/src-tauri; rm -rf target gen; ' +
    `CARGO_TARGET_DIR=/target cargo build --release; mkdir -p /out/bin-${arch}; cp /target/release/find-everything /target/release/fe-events /out/bin-${arch}/; cp Cargo.lock /out/Cargo.lock`]);

  // 4. Packages
  const bin = path.join(out, `bin-${arch}`), entry = (src: string, dst: string, mode = 0o644) => ({src, dst, file_info: {mode}});
  const depends = {
    deb: ['libwebkit2gtk-4.1-0', 'libgtk-3-0', 'libgtk-3-bin', 'libayatana-appindicator3-1', 'xdg-utils', 'zip', 'xclip'],
    rpm: ['webkit2gtk4.1', 'gtk3', 'libayatana-appindicator-gtk3', 'xdg-utils', 'zip', 'xclip'],
  };
  for (const format of ['deb', 'rpm'] as const) {
    const config = {
      name: 'find-everything-app', arch, platform: 'linux', version, release: '1',
      maintainer: 'SuperSynergy <noreply@github.com>', vendor: 'SuperSynergy', license: 'MIT', section: 'utils',
      homepage: 'https://github.com/Supersynergy/find-everything',
      description: 'Find Everything window app: instant local file search with filters, preview and storage inspector.',
      depends: [format === 'deb' ? `find-everything (>= ${version})` : `find-everything >= ${version}`, ...depends[format]],
      recommends: format === 'deb' ? ['poppler-utils', 'ffmpeg', 'wl-clipboard', 'tesseract-ocr'] : ['poppler-utils', 'ffmpeg-free', 'wl-clipboard', 'tesseract'],
      contents: [
        entry(path.join(bin, 'find-everything'), '/usr/bin/find-everything', 0o755),
        entry(path.join(bin, 'fe-events'), '/usr/lib/find-everything/fe-events', 0o755),
        entry(path.join(app, 'packaging/find-everything.desktop'), '/usr/share/applications/find-everything.desktop'),
        entry(path.join(app, 'src-tauri/icons/icon.png'), '/usr/share/icons/hicolor/512x512/apps/find-everything.png'),
        entry(path.join(root, 'LICENSE'), format === 'deb' ? '/usr/share/doc/find-everything-app/copyright' : '/usr/share/licenses/find-everything-app/LICENSE'),
      ],
    };
    const file = path.join(out, `nfpm-${arch}-${format}.json`);
    fs.writeFileSync(file, JSON.stringify(config));
    run(nfpm, ['package', '--config', file, '--packager', format, '--target', out + '/'], {SOURCE_DATE_EPOCH: process.env.SOURCE_DATE_EPOCH ?? execFileSync('git', ['log', '-1', '--format=%ct'], {cwd: root, encoding: 'utf8'}).trim()});
    fs.rmSync(file);
  }
}
const sums = fs.readdirSync(out).filter(n => /\.(deb|rpm)$/.test(n)).sort()
  .map(n => `${createHash('sha256').update(fs.readFileSync(path.join(out, n))).digest('hex')}  ${n}`);
fs.writeFileSync(path.join(out, 'SHA256SUMS-app.txt'), sums.join('\n') + '\n');
console.log(sums.join('\n'));
