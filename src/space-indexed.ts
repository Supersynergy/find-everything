import { Database } from "bun:sqlite";
import { createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { INDEX_DIR } from "./engine";
import { volumeInfo } from "./space-scan";

export interface IndexedFolderRow {
  path: string;
  name: string;
  isDir: boolean;
  bytes: number;
  files: number;
  share: number;
  staleBytes: number;
  newestMtimeMs: number;
  category: string;
}

export interface IndexedFileRow {
  path: string;
  name: string;
  parent: string;
  bytes: number;
  mtimeMs: number;
  ext: string;
  category: string;
  ageDays?: number;
}

export interface CategoryBucket {
  id: string;
  label: string;
  bytes: number;
  files: number;
  share: number;
  searchQuery: string;
}

export interface ExtensionBucket {
  ext: string;
  bytes: number;
  files: number;
  share: number;
}

export interface BloatItem {
  id: string;
  title: string;
  path: string;
  kind: "cache" | "build" | "installer" | "logs" | "trash";
  safety: "safe_cache" | "safe_rebuild" | "review";
  bytes: number;
  files: number;
  reason: string;
  cleanCommand?: string;
  trashable: boolean;
}

export interface DuplicateFileEntry {
  path: string;
  mtimeMs: number;
  keepRecommended: boolean;
}

export interface VerifiedDuplicateGroup {
  hash: string;
  sizeBytes: number;
  copies: number;
  reclaimableBytes: number;
  name: string;
  ext: string;
  verification: "sha256" | "sampled";
  files: DuplicateFileEntry[];
}

export interface IndexedSpaceReport {
  root: string;
  source: "index";
  indexName: string;
  elapsedMs: number;
  minFileBytes: number;
  staleDays: number;
  pumAvailable: boolean;
  volume: {
    totalBytes: number;
    availableBytes: number;
    usedBytes: number;
    freeBytes: number;
  };
  summary: {
    totalBytes: number;
    fileCount: number;
    folderCount: number;
    largestFileBytes: number;
    bloatBytes: number;
    staleBytes: number;
    duplicateWasteBytes: number;
    duplicateGroups: number;
  };
  folders: IndexedFolderRow[];
  largest: IndexedFileRow[];
  categories: CategoryBucket[];
  extensions: ExtensionBucket[];
  stale: IndexedFileRow[];
  bloat: BloatItem[];
  duplicates: VerifiedDuplicateGroup[];
  duplicatesTruncated: boolean;
  duplicatesReadBytes: number;
}

export interface IndexedAnalyzeOptions {
  scope?: string;
  mode?: "overview" | "folders" | "largest" | "bloat" | "duplicates" | "types" | "stale";
  minDupBytes?: number;
  readBudgetBytes?: number;
  staleDays?: number;
  minFileBytes?: number;
}

const CATEGORY_MAP: Array<{ id: string; label: string; query: string; exts: Set<string> }> = [
  {
    id: "models",
    label: "AI Models & ML",
    query: "ext:gguf;safetensors;onnx;pt;pth;ckpt;mlmodel;tflite;h5;mlx",
    exts: new Set(["gguf", "safetensors", "onnx", "pt", "pth", "ckpt", "mlmodel", "mlpackage", "tflite", "pb", "h5", "mlx", "weights"]),
  },
  {
    id: "video",
    label: "Video",
    query: "type:video",
    exts: new Set(["mp4", "m4v", "mov", "mkv", "avi", "webm", "wmv", "flv", "f4v", "ogv", "3gp", "mts", "m2ts", "mpeg", "mpg", "vob", "mxf", "prores", "r3d", "braw", "hevc", "av1"]),
  },
  {
    id: "audio",
    label: "Audio",
    query: "type:audio",
    exts: new Set(["mp3", "wav", "wave", "aac", "flac", "m4a", "m4b", "ogg", "oga", "opus", "aif", "aiff", "caf", "wma", "mid", "midi", "alac", "weba", "ac3", "dts", "mka", "wv", "ape", "dsf"]),
  },
  {
    id: "archives",
    label: "Archives & Disk Images",
    query: "type:zip",
    exts: new Set(["zip", "tar", "tgz", "gz", "bz2", "tbz2", "xz", "txz", "zst", "zstd", "lz4", "br", "rar", "7z", "cab", "iso", "img", "dmg", "pkg", "mpkg", "vmdk", "qcow2", "raw", "sparseimage", "sparsebundle"]),
  },
  {
    id: "images",
    label: "Images",
    query: "type:image",
    exts: new Set(["png", "jpg", "jpeg", "jfif", "gif", "webp", "svg", "heic", "heif", "avif", "jxl", "tif", "tiff", "bmp", "ico", "icns", "psd", "psb", "ai", "eps", "cr2", "cr3", "nef", "arw", "dng", "exr", "hdr"]),
  },
  {
    id: "docs",
    label: "Documents & PDFs",
    query: "type:doc",
    exts: new Set(["pdf", "txt", "md", "markdown", "mdx", "rtf", "doc", "docx", "pages", "numbers", "key", "xls", "xlsx", "ppt", "pptx", "csv", "tsv", "epub", "mobi", "azw3", "djvu", "odt", "ods", "odp", "tex"]),
  },
  {
    id: "code",
    label: "Code & Databases",
    query: "type:code",
    exts: new Set(["ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "swift", "rs", "go", "c", "h", "cpp", "cc", "hpp", "java", "kt", "rb", "php", "sh", "zsh", "sql", "sqlite", "sqlite3", "db", "duckdb", "parquet", "json", "jsonl", "yaml", "yml", "toml", "xml", "html", "css", "scss", "wasm", "dylib", "so", "a", "o"]),
  },
  {
    id: "apps",
    label: "Apps & Bundles",
    query: "type:app",
    exts: new Set(["app", "ipa", "apk", "appimage", "prefpane", "qlgenerator", "framework", "kext"]),
  },
];

const EXT_TO_CATEGORY = new Map<string, { id: string; label: string; query: string }>();
for (const cat of CATEGORY_MAP) {
  for (const ext of cat.exts) EXT_TO_CATEGORY.set(ext, { id: cat.id, label: cat.label, query: cat.query });
}

function fileExt(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  const ext = name.slice(dot + 1).toLowerCase();
  return ext.length <= 14 ? ext : "";
}

function categoryForExt(ext: string): { id: string; label: string; query: string } {
  return EXT_TO_CATEGORY.get(ext) ?? { id: "other", label: "Other Files", query: "" };
}

function resolveSearchDb(preferredScope?: string): { dbPath: string; indexName: string } {
  const candidates = [preferredScope, "all", "everything", "home", "base"].filter(
    (s): s is string => !!s && /^[a-z0-9._-]+$/i.test(s)
  );
  const seen = new Set<string>();
  for (const name of candidates) {
    if (seen.has(name)) continue;
    seen.add(name);
    const p = path.join(INDEX_DIR, `search-${name}.sqlite`);
    if (fs.existsSync(p) && fs.statSync(p).size > 4096) return { dbPath: p, indexName: name };
  }
  throw new Error("No prepared Find Everything search index found. Run a quick index update first.");
}

function openReadonlyDb(dbPath: string): Database {
  const db = new Database(dbPath);
  db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 3000; PRAGMA temp_store = MEMORY;");
  return db;
}

function hasPumBinary(): boolean {
  const candidates = [
    path.join(os.homedir(), ".cargo/bin/pum"),
    "/opt/homebrew/bin/pum",
    "/usr/local/bin/pum",
  ];
  return candidates.some((p) => fs.existsSync(p));
}

function quickDirSize(dirPath: string, maxFiles = 15000, maxMs = 120): { bytes: number; files: number } {
  if (!fs.existsSync(dirPath)) return { bytes: 0, files: 0 };
  const deadline = performance.now() + maxMs;
  let bytes = 0;
  let files = 0;
  const stack = [dirPath];
  while (stack.length > 0 && files < maxFiles && performance.now() < deadline) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files >= maxFiles || performance.now() >= deadline) break;
      const full = path.join(cur, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(full);
          bytes += st.size;
          files++;
        } catch {
          // ignore unreadable/vanished
        }
      }
    }
  }
  return { bytes, files };
}

const BUILD_DIR_PATTERNS: Array<{ segment: string; title: string; reason: string }> = [
  { segment: "/node_modules/", title: "node_modules", reason: "JavaScript dependencies — rebuildable with npm/bun/pnpm install" },
  { segment: "/target/", title: "Rust target/", reason: "Rust build artifacts — rebuildable with cargo build" },
  { segment: "/.next/", title: "Next.js .next/", reason: "Next.js build cache — regenerated on next build" },
  { segment: "/deriveddata/", title: "Xcode DerivedData", reason: "Xcode build intermediates — safely regenerated by Xcode" },
  { segment: "/.venv/", title: "Python .venv", reason: "Python virtualenv — rebuildable from requirements/pyproject" },
  { segment: "/venv/", title: "Python venv", reason: "Python virtualenv — rebuildable from requirements/pyproject" },
  { segment: "/__pycache__/", title: "Python __pycache__", reason: "Python bytecode cache — regenerated automatically" },
  { segment: "/pods/", title: "CocoaPods Pods/", reason: "iOS/macOS Pods — rebuildable with pod install" },
  { segment: "/.gradle/", title: "Gradle cache", reason: "Gradle build cache — regenerated automatically" },
  { segment: "/dist/", title: "dist/ build output", reason: "Compiled distribution output — rebuildable from source" },
  { segment: "/.turbo/", title: "Turborepo .turbo", reason: "Turborepo local cache — regenerated automatically" },
  { segment: "/.parcel-cache/", title: "Parcel cache", reason: "Parcel bundler cache — regenerated automatically" },
];

function detectKnownCacheBloat(root: string): BloatItem[] {
  const home = os.homedir();
  const rootNorm = root === "/" ? "/" : root.replace(/\/+$/, "");
  const inScope = (target: string) =>
    rootNorm === "/" || target === rootNorm || target.startsWith(rootNorm + "/");

  // XDG locations on Linux, Library locations on macOS.
  const linux = process.platform === "linux";
  const where = (mac: string, other: string) => path.join(home, linux ? other : mac);

  const specs: Array<{
    id: string;
    title: string;
    path: string;
    kind: BloatItem["kind"];
    safety: BloatItem["safety"];
    reason: string;
    cleanCommand?: string;
    trashable: boolean;
  }> = [
    {
      id: "cache-homebrew",
      title: "Homebrew Download Cache",
      path: where("Library/Caches/Homebrew", ".cache/Homebrew"),
      kind: "cache",
      safety: "safe_cache",
      reason: "Old Homebrew bottles & downloads — 100% safe to prune",
      cleanCommand: "brew cleanup --prune=all",
      trashable: true,
    },
    {
      id: "cache-bun",
      title: "Bun Package Cache",
      path: path.join(home, ".bun/install/cache"),
      kind: "cache",
      safety: "safe_cache",
      reason: "Cached npm tarballs downloaded by Bun — regenerated on demand",
      cleanCommand: "bun pm cache rm",
      trashable: true,
    },
    {
      id: "cache-npm",
      title: "npm Package Cache",
      path: path.join(home, ".npm/_cacache"),
      kind: "cache",
      safety: "safe_cache",
      reason: "Cached npm packages — safely regenerated on install",
      cleanCommand: "npm cache clean --force",
      trashable: true,
    },
    {
      id: "cache-pnpm",
      title: "pnpm Content Store",
      path: where("Library/pnpm/store", ".local/share/pnpm/store"),
      kind: "cache",
      safety: "safe_cache",
      reason: "Unreferenced pnpm packages — prune removes only unused entries",
      cleanCommand: "pnpm store prune",
      trashable: false,
    },
    {
      id: "cache-uv",
      title: "uv Python Cache",
      path: path.join(home, ".cache/uv"),
      kind: "cache",
      safety: "safe_cache",
      reason: "Downloaded Python wheels cached by uv — 100% safe to clear",
      cleanCommand: "uv cache clean",
      trashable: true,
    },
    {
      id: "cache-pip",
      title: "pip Wheel Cache",
      path: where("Library/Caches/pip", ".cache/pip"),
      kind: "cache",
      safety: "safe_cache",
      reason: "Downloaded Python wheels cached by pip — 100% safe to clear",
      cleanCommand: "pip cache purge",
      trashable: true,
    },
    {
      id: "cache-cargo",
      title: "Cargo Crate Cache",
      path: path.join(home, ".cargo/registry/cache"),
      kind: "cache",
      safety: "safe_cache",
      reason: "Downloaded Rust crate archives — re-downloaded if needed",
      trashable: true,
    },
    {
      id: "cache-xcode-derived",
      title: "Xcode DerivedData",
      path: path.join(home, "Library/Developer/Xcode/DerivedData"),
      kind: "build",
      safety: "safe_rebuild",
      reason: "Xcode compiled build caches & indexes — safely regenerated",
      trashable: true,
    },
    {
      id: "cache-playwright",
      title: "Playwright Browser Binaries",
      path: where("Library/Caches/ms-playwright", ".cache/ms-playwright"),
      kind: "cache",
      safety: "safe_rebuild",
      reason: "Downloaded Chromium/Firefox/WebKit test browsers — reinstallable via playwright install",
      trashable: true,
    },
    {
      id: "cache-trash",
      title: linux ? "Trash" : "macOS Trash",
      path: where(".Trash", ".local/share/Trash"),
      kind: "trash",
      safety: "review",
      reason: linux ? "Files already moved to Trash — empty it in your file manager to reclaim immediately" : "Files already moved to Trash — empty in Finder to reclaim immediately",
      trashable: false,
    },
  ];

  const items: BloatItem[] = [];
  for (const spec of specs) {
    if (!inScope(spec.path)) continue;
    const { bytes, files } = quickDirSize(spec.path);
    if (bytes >= 10 * 1024 * 1024) {
      items.push({ ...spec, bytes, files });
    }
  }
  return items;
}

function sampleFingerprint(filePath: string, size: number, chunkSize = 65536): { hash: string; bytesRead: number } | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const h = createHash("sha256");
    let bytesRead = 0;
    const c1 = Math.min(chunkSize, size);
    const b1 = Buffer.allocUnsafe(c1);
    const r1 = fs.readSync(fd, b1, 0, c1, 0);
    h.update(b1.subarray(0, r1));
    bytesRead += r1;
    if (size > chunkSize * 2) {
      const midOffset = Math.floor(size / 2 - chunkSize / 2);
      const b2 = Buffer.allocUnsafe(chunkSize);
      const r2 = fs.readSync(fd, b2, 0, chunkSize, midOffset);
      h.update(b2.subarray(0, r2));
      bytesRead += r2;
    }
    if (size > chunkSize) {
      const tailLen = Math.min(chunkSize, size - c1);
      const b3 = Buffer.allocUnsafe(tailLen);
      const r3 = fs.readSync(fd, b3, 0, tailLen, size - tailLen);
      h.update(b3.subarray(0, r3));
      bytesRead += r3;
    }
    return { hash: h.digest("hex"), bytesRead };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function fullSha256(filePath: string, maxBytes: number): { hash: string; bytesRead: number } | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const h = createHash("sha256");
    const buf = Buffer.allocUnsafe(256 * 1024);
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) return null;
      h.update(buf.subarray(0, n));
    }
    return { hash: h.digest("hex"), bytesRead: total };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function findVerifiedDuplicates(
  db: Database,
  prefixKey: string,
  hiKey: string,
  isRootSlash: boolean,
  minDupBytes: number,
  readBudgetBytes: number,
  maxGroups = 60
): { groups: VerifiedDuplicateGroup[]; truncated: boolean; readBytes: number; totalWasteBytes: number } {
  const sizeGroups = isRootSlash
    ? (db
        .query(
          `SELECT f.size AS size, COUNT(*) AS c
           FROM files f INDEXED BY file_size
           WHERE f.size >= ? AND f.dir = 0
           GROUP BY f.size
           HAVING c > 1
           ORDER BY (c - 1) * f.size DESC
           LIMIT ?`
        )
        .all(minDupBytes, maxGroups * 2) as Array<{ size: number; c: number }>)
    : (db
        .query(
          `SELECT f.size AS size, COUNT(*) AS c
           FROM files f INDEXED BY file_size
           JOIN directories d ON d.id = f.parent
           WHERE f.size >= ? AND f.dir = 0 AND +d.pathKey >= ? AND +d.pathKey < ?
           GROUP BY f.size
           HAVING c > 1
           ORDER BY (c - 1) * f.size DESC
           LIMIT ?`
        )
        .all(minDupBytes, prefixKey, hiKey, maxGroups * 2) as Array<{ size: number; c: number }>);

  const fetchPaths = isRootSlash
    ? db.query(
        `SELECT d.path || f.name AS fullPath, f.mtime AS mtime
         FROM files f INDEXED BY file_size
         JOIN directories d ON d.id = f.parent
         WHERE f.size = ? AND f.dir = 0
         LIMIT 64`
      )
    : db.query(
        `SELECT d.path || f.name AS fullPath, f.mtime AS mtime
         FROM files f INDEXED BY file_size
         JOIN directories d ON d.id = f.parent
         WHERE f.size = ? AND f.dir = 0 AND +d.pathKey >= ? AND +d.pathKey < ?
         LIMIT 64`
      );

  const groups: VerifiedDuplicateGroup[] = [];
  let readBytes = 0;
  let truncated = false;

  for (const sg of sizeGroups) {
    if (groups.length >= maxGroups) break;
    if (readBytes >= readBudgetBytes) {
      truncated = true;
      break;
    }
    const rawRows = (isRootSlash
      ? fetchPaths.all(sg.size)
      : fetchPaths.all(sg.size, prefixKey, hiKey)) as Array<{ fullPath: string; mtime: number | null }>;

    // Filter to existing regular files & deduplicate hardlinks (same dev:ino)
    const liveFiles: Array<{ path: string; mtimeMs: number }> = [];
    const seenInodes = new Set<string>();
    for (const r of rawRows) {
      try {
        const st = fs.lstatSync(r.fullPath);
        if (!st.isFile() || st.size !== sg.size) continue;
        const inodeKey = `${st.dev}:${st.ino}`;
        if (seenInodes.has(inodeKey)) continue;
        seenInodes.add(inodeKey);
        liveFiles.push({ path: r.fullPath, mtimeMs: st.mtimeMs });
      } catch {
        continue;
      }
    }
    if (liveFiles.length < 2) continue;

    // Stage 1: ultra-fast 8 KB head+tail fingerprint
    const preBuckets = new Map<string, Array<{ path: string; mtimeMs: number }>>();
    for (const lf of liveFiles) {
      const fp = sampleFingerprint(lf.path, sg.size, 4096);
      if (!fp) continue;
      readBytes += fp.bytesRead;
      const arr = preBuckets.get(fp.hash);
      if (arr) arr.push(lf);
      else preBuckets.set(fp.hash, [lf]);
    }

    // Stage 2: full SHA-256 for files <= 16 MiB, or 192 KB 3-point sample for huge files (> 16 MiB)
    const FULL_HASH_LIMIT = 16 * 1024 * 1024;
    for (const bucket of preBuckets.values()) {
      if (bucket.length < 2) continue;
      const useFullHash = sg.size <= FULL_HASH_LIMIT && readBytes + sg.size * bucket.length <= readBudgetBytes;
      const exactBuckets = new Map<string, Array<{ path: string; mtimeMs: number }>>();
      for (const lf of bucket) {
        if (sg.size <= 12288) {
          // Already read 100% of file in Stage 1!
          const res = fullSha256(lf.path, sg.size);
          if (!res) continue;
          const arr = exactBuckets.get(res.hash);
          if (arr) arr.push(lf);
          else exactBuckets.set(res.hash, [lf]);
          continue;
        }
        if (useFullHash) {
          const remaining = readBudgetBytes - readBytes;
          if (remaining < sg.size) {
            truncated = true;
            break;
          }
          const res = fullSha256(lf.path, remaining);
          if (!res) continue;
          readBytes += res.bytesRead;
          const arr = exactBuckets.get(res.hash);
          if (arr) arr.push(lf);
          else exactBuckets.set(res.hash, [lf]);
        } else {
          const res = sampleFingerprint(lf.path, sg.size, 65536);
          if (!res) continue;
          readBytes += res.bytesRead;
          const arr = exactBuckets.get(res.hash);
          if (arr) arr.push(lf);
          else exactBuckets.set(res.hash, [lf]);
        }
      }

      for (const [hash, files] of exactBuckets.entries()) {
        if (files.length < 2) continue;
        // Recommend keeping the shortest path (or newest if equal depth)
        files.sort((a, b) => a.path.length - b.path.length || b.mtimeMs - a.mtimeMs);
        const name = path.basename(files[0].path);
        groups.push({
          hash,
          sizeBytes: sg.size,
          copies: files.length,
          reclaimableBytes: sg.size * (files.length - 1),
          name,
          ext: fileExt(name),
          verification: useFullHash || sg.size <= 12288 ? "sha256" : "sampled",
          files: files.map((f, idx) => ({
            path: f.path,
            mtimeMs: f.mtimeMs,
            keepRecommended: idx === 0,
          })),
        });
      }
    }
  }

  groups.sort((a, b) => b.reclaimableBytes - a.reclaimableBytes);
  const totalWasteBytes = groups.reduce((acc, g) => acc + g.reclaimableBytes, 0);
  return { groups, truncated, readBytes, totalWasteBytes };
}

export async function analyzeIndexedSpace(
  rawRoot: string,
  opts: IndexedAnalyzeOptions = {}
): Promise<IndexedSpaceReport> {
  const started = performance.now();
  const expanded = rawRoot.startsWith("~") ? path.join(os.homedir(), rawRoot.slice(1)) : rawRoot;
  const resolved = path.resolve(expanded);
  const isRootSlash = resolved === "/";
  const prefixPath = isRootSlash ? "/" : resolved.replace(/\/+$/, "") + "/";
  const prefixKey = prefixPath.normalize("NFC").toLowerCase();
  const hiKey = isRootSlash ? "\uffff" : prefixKey.slice(0, -1) + "0";

  const mode = opts.mode ?? "overview";
  const staleDays = opts.staleDays ?? 90;
  const staleCutoffMs = Date.now() - staleDays * 86400 * 1000;
  // Adaptive threshold: 256 KiB for broad roots (captures >99% of bytes in <150ms), 0 for targeted folders
  const isBroadRoot = isRootSlash || resolved === os.homedir() || resolved.split("/").length <= 3;
  const minFileBytes = opts.minFileBytes ?? (isBroadRoot ? 256 * 1024 : 0);

  const { dbPath, indexName } = resolveSearchDb(opts.scope);
  const db = openReadonlyDb(dbPath);

  try {
    const vol = await volumeInfo(resolved).catch(() => ({
      path: resolved,
      totalBytes: 0,
      availableBytes: 0,
      usedBytes: 0,
      freeBytes: 0,
    }));

    const rows = (isRootSlash
      ? db
          .query(
            `SELECT f.size AS size, f.mtime AS mtime, d.path AS dirPath, f.name AS name
             FROM files f INDEXED BY file_size
             JOIN directories d ON d.id = f.parent
             WHERE f.size >= ? AND f.dir = 0`
          )
          .all(minFileBytes)
      : db
          .query(
            `SELECT f.size AS size, f.mtime AS mtime, d.path AS dirPath, f.name AS name
             FROM files f INDEXED BY file_size
             JOIN directories d ON d.id = f.parent
             WHERE f.size >= ? AND f.dir = 0 AND +d.pathKey >= ? AND +d.pathKey < ?`
          )
          .all(minFileBytes, prefixKey, hiKey)) as Array<{
      size: number;
      mtime: number | null;
      dirPath: string;
      name: string;
    }>;

    let totalBytes = 0;
    let fileCount = 0;
    let staleBytes = 0;
    let largestFileBytes = 0;

    const folderMap = new Map<
      string,
      { name: string; isDir: boolean; bytes: number; files: number; staleBytes: number; newestMtimeMs: number; ext: string }
    >();
    const categoryMap = new Map<string, { id: string; label: string; query: string; bytes: number; files: number }>();
    const extMap = new Map<string, { bytes: number; files: number }>();
    const buildBloatMap = new Map<string, { title: string; path: string; reason: string; bytes: number; files: number }>();
    const installerBloat: BloatItem[] = [];
    const logBloat: BloatItem[] = [];

    const topLargest: IndexedFileRow[] = [];
    const topStale: IndexedFileRow[] = [];

    const prefixLen = prefixPath.length;

    for (const r of rows) {
      const sz = r.size || 0;
      if (sz <= 0) continue;
      totalBytes += sz;
      fileCount++;
      if (sz > largestFileBytes) largestFileBytes = sz;

      const mtimeMs = r.mtime ? (r.mtime > 1e12 ? r.mtime : r.mtime * 1000) : 0;
      const isStale = mtimeMs > 0 && mtimeMs < staleCutoffMs;
      if (isStale) staleBytes += sz;

      const ext = fileExt(r.name);
      const cat = categoryForExt(ext);

      // Category rollup
      const cEntry = categoryMap.get(cat.id);
      if (cEntry) {
        cEntry.bytes += sz;
        cEntry.files++;
      } else {
        categoryMap.set(cat.id, { id: cat.id, label: cat.label, query: cat.query, bytes: sz, files: 1 });
      }

      // Extension rollup
      const eKey = ext || "(no ext)";
      const eEntry = extMap.get(eKey);
      if (eEntry) {
        eEntry.bytes += sz;
        eEntry.files++;
      } else {
        extMap.set(eKey, { bytes: sz, files: 1 });
      }

      // Immediate child folder/file rollup
      const relDir = r.dirPath.slice(prefixLen);
      let childPath: string;
      let childName: string;
      let isDir: boolean;
      if (!relDir) {
        childPath = r.dirPath + r.name;
        childName = r.name;
        isDir = false;
      } else {
        const slashIdx = relDir.indexOf("/");
        childName = slashIdx >= 0 ? relDir.slice(0, slashIdx) : relDir;
        childPath = prefixPath + childName;
        isDir = true;
      }
      const fEntry = folderMap.get(childPath);
      if (fEntry) {
        fEntry.bytes += sz;
        fEntry.files++;
        if (isStale) fEntry.staleBytes += sz;
        if (mtimeMs > fEntry.newestMtimeMs) fEntry.newestMtimeMs = mtimeMs;
      } else {
        folderMap.set(childPath, {
          name: childName,
          isDir,
          bytes: sz,
          files: 1,
          staleBytes: isStale ? sz : 0,
          newestMtimeMs: mtimeMs,
          ext: isDir ? "" : ext,
        });
      }

      // Top largest tracking (keep top 100)
      if (topLargest.length < 100 || sz > topLargest[topLargest.length - 1].bytes) {
        const item: IndexedFileRow = {
          path: r.dirPath + r.name,
          name: r.name,
          parent: r.dirPath.replace(/\/+$/, "") || "/",
          bytes: sz,
          mtimeMs,
          ext,
          category: cat.label,
        };
        topLargest.push(item);
        if (topLargest.length > 140) {
          topLargest.sort((a, b) => b.bytes - a.bytes);
          topLargest.length = 100;
        }
      }

      // Top stale tracking (>= 5 MB and untouched >= staleDays)
      if (isStale && sz >= 5 * 1024 * 1024) {
        if (topStale.length < 80 || sz > topStale[topStale.length - 1].bytes) {
          topStale.push({
            path: r.dirPath + r.name,
            name: r.name,
            parent: r.dirPath.replace(/\/+$/, "") || "/",
            bytes: sz,
            mtimeMs,
            ext,
            category: cat.label,
            ageDays: Math.floor((Date.now() - mtimeMs) / 86400000),
          });
          if (topStale.length > 120) {
            topStale.sort((a, b) => b.bytes - a.bytes);
            topStale.length = 80;
          }
        }
      }

      // Bloat detection from indexed paths
      const lowerDir = r.dirPath.toLowerCase();
      for (const pat of BUILD_DIR_PATTERNS) {
        const idx = lowerDir.indexOf(pat.segment);
        if (idx >= 0) {
          const bloatRoot = r.dirPath.slice(0, idx + pat.segment.length - 1);
          const b = buildBloatMap.get(bloatRoot);
          if (b) {
            b.bytes += sz;
            b.files++;
          } else {
            buildBloatMap.set(bloatRoot, {
              title: `${pat.title} (${path.basename(path.dirname(bloatRoot))})`,
              path: bloatRoot,
              reason: pat.reason,
              bytes: sz,
              files: 1,
            });
          }
          break;
        }
      }

      if ((ext === "dmg" || ext === "pkg" || ext === "mpkg" || ext === "iso") && sz >= 25 * 1024 * 1024) {
        installerBloat.push({
          id: `inst-${r.dirPath}${r.name}`,
          title: r.name,
          path: r.dirPath + r.name,
          kind: "installer",
          safety: "review",
          bytes: sz,
          files: 1,
          reason: "Disk image / installer — usually safe to trash after installation",
          trashable: true,
        });
      } else if (ext === "log" && sz >= 20 * 1024 * 1024) {
        logBloat.push({
          id: `log-${r.dirPath}${r.name}`,
          title: r.name,
          path: r.dirPath + r.name,
          kind: "logs",
          safety: "safe_cache",
          bytes: sz,
          files: 1,
          reason: "Large log file (>= 20 MB) — safe to archive or trash",
          trashable: true,
        });
      }
    }

    topLargest.sort((a, b) => b.bytes - a.bytes);
    topLargest.length = Math.min(topLargest.length, 80);

    topStale.sort((a, b) => b.bytes - a.bytes);
    topStale.length = Math.min(topStale.length, 60);

    const denom = Math.max(1, totalBytes);
    const folders: IndexedFolderRow[] = [...folderMap.entries()]
      .map(([p, v]) => ({
        path: p,
        name: v.name,
        isDir: v.isDir,
        bytes: v.bytes,
        files: v.files,
        share: v.bytes / denom,
        staleBytes: v.staleBytes,
        newestMtimeMs: v.newestMtimeMs,
        category: v.isDir ? "Folder" : categoryForExt(v.ext).label,
      }))
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 80);

    const categories: CategoryBucket[] = [...categoryMap.values()]
      .map((c) => ({
        id: c.id,
        label: c.label,
        bytes: c.bytes,
        files: c.files,
        share: c.bytes / denom,
        searchQuery: c.query,
      }))
      .sort((a, b) => b.bytes - a.bytes);

    const extensions: ExtensionBucket[] = [...extMap.entries()]
      .map(([ext, v]) => ({ ext, bytes: v.bytes, files: v.files, share: v.bytes / denom }))
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 35);

    // Merge bloat items: live known caches + indexed build dirs + top installers + top logs
    const bloat: BloatItem[] = [...detectKnownCacheBloat(resolved)];
    const seenBloatPaths = new Set(bloat.map((b) => b.path));
    for (const b of buildBloatMap.values()) {
      if (b.bytes < 15 * 1024 * 1024 || seenBloatPaths.has(b.path)) continue;
      seenBloatPaths.add(b.path);
      bloat.push({
        id: `build-${b.path}`,
        title: b.title,
        path: b.path,
        kind: "build",
        safety: "safe_rebuild",
        bytes: b.bytes,
        files: b.files,
        reason: b.reason,
        trashable: true,
      });
    }
    installerBloat.sort((a, b) => b.bytes - a.bytes);
    for (const item of installerBloat.slice(0, 25)) {
      if (!seenBloatPaths.has(item.path)) {
        seenBloatPaths.add(item.path);
        bloat.push(item);
      }
    }
    logBloat.sort((a, b) => b.bytes - a.bytes);
    for (const item of logBloat.slice(0, 15)) {
      if (!seenBloatPaths.has(item.path)) {
        seenBloatPaths.add(item.path);
        bloat.push(item);
      }
    }
    bloat.sort((a, b) => b.bytes - a.bytes);
    const bloatBytes = bloat.reduce((acc, b) => acc + b.bytes, 0);

    // Duplicates: run full verified scan in duplicates mode, or fast top-30 preview in overview!
    const runDups = mode === "duplicates" || mode === "overview";
    const minDupBytes = opts.minDupBytes ?? (mode === "duplicates" ? 100 * 1024 : 512 * 1024);
    const readBudgetBytes = opts.readBudgetBytes ?? (mode === "duplicates" ? 512 * 1024 * 1024 : 128 * 1024 * 1024);
    const dupRes = runDups
      ? findVerifiedDuplicates(
          db,
          prefixKey,
          hiKey,
          isRootSlash,
          minDupBytes,
          readBudgetBytes,
          mode === "duplicates" ? 80 : 25
        )
      : { groups: [], truncated: false, readBytes: 0, totalWasteBytes: 0 };

    return {
      root: resolved,
      source: "index",
      indexName,
      elapsedMs: Math.round(performance.now() - started),
      minFileBytes,
      staleDays,
      pumAvailable: hasPumBinary(),
      volume: {
        totalBytes: vol.totalBytes,
        availableBytes: vol.availableBytes,
        usedBytes: vol.usedBytes,
        freeBytes: vol.freeBytes,
      },
      summary: {
        totalBytes,
        fileCount,
        folderCount: folderMap.size,
        largestFileBytes,
        bloatBytes,
        staleBytes,
        duplicateWasteBytes: dupRes.totalWasteBytes,
        duplicateGroups: dupRes.groups.length,
      },
      folders,
      largest: topLargest,
      categories,
      extensions,
      stale: topStale,
      bloat: bloat.slice(0, 80),
      duplicates: dupRes.groups,
      duplicatesTruncated: dupRes.truncated,
      duplicatesReadBytes: dupRes.readBytes,
    };
  } finally {
    db.close();
  }
}
