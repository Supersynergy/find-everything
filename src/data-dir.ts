import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Per-user app data. Linux follows the XDG base directory rules; an existing older folder wins. */
export function dataDir(): string {
  const legacy = path.join(os.homedir(), "Library/Application Support/FindEverything");
  if (process.platform !== "linux" || fs.existsSync(legacy)) return legacy;
  const xdg = process.env.XDG_DATA_HOME;
  return path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), ".local/share"), "find-everything");
}
