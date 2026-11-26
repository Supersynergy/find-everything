import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { socketRequest } from "../src/socket";

// Host acceptance against the installed, signed bundle, not a CI fixture binary.
async function verifyInstalledJournal(): Promise<void> {
  const cli = process.env.FE_TEST_CLI ?? join(homedir(), "Applications/Find Everything.app/Contents/Helpers/fe");
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "fe-standby-test-")));
  const root = join(sandbox, "files"), cache = join(sandbox, "cache");
  // Keep Unix sockets under the macOS path length limit.
  const runtime = mkdtempSync("/tmp/fe-window-test-");
  const env = {
    ...process.env, TMPDIR: runtime,
    FE_CONFIG_DIR: join(sandbox, "config"),
    FE_DATA_DIR: cache,
    FE_FAVORITES_FILE: join(sandbox, "pins.json"),
    FE_LEARNING_FILE: join(sandbox, "learning.json"),
    FE_EVENTS_HELPER: join(cli, "../fe-events"),
    FE_INDEX_GUARDIAN: join(cli, "../fe-events"),
  };
  const run = (...args: string[]) => execFileSync(cli, args, { env, encoding: "utf8", timeout: 8000 });
  const journal = (sql: string): unknown => {
    const db = new Database(join(cache, "live.sqlite"), { readonly: true });
    try { return db.query(sql).get(); } finally { db.close(); }
  };
  async function window(): Promise<{ pid: number; problem: string | null }> {
    const child = Bun.spawn([process.execPath, "scripts/live-standby.ts", cli, "4"], { env, stderr: "pipe" });
    const details = new Response(child.stderr).text();
    try {
      let socket: string | undefined;
      const until = performance.now() + 3500;
      while (performance.now() < until && child.exitCode === null) {
        socket = readdirSync(runtime).map(dir => join(runtime,dir,"s")).find(p => existsSync(p+".json"));
        if(socket)break;
        await Bun.sleep(25);
      }
      assert.ok(socket, "standby socket ready before deadline");
      const state = await socketRequest(socket,"/health");
      assert.equal(state.search.starts,0,"journal-only mode does not start a search reader");
      assert.equal(state.search.pid,null,"journal-only window has no idle reader");
    } finally {
      assert.equal(await child.exited, 0, await details);
    }
    const scope = journal("SELECT pid, problem FROM scopes WHERE name='demo'") as { pid: number; problem: string | null };
    assert.ok(scope.pid > 1);
    assert.throws(() => process.kill(scope.pid, 0), { code: "ESRCH" }, "journal worker exited");
    assert.equal(scope.problem, null, "native FSEvents journal was healthy");
    return scope;
  }

  try {
    mkdirSync(root);
    const before = join(root, "before.txt"), after = join(root, "after-standby.txt");
    writeFileSync(before, "before");
    run("index", root, "--name", "demo", "--json");
    const snapshot = join(cache, "index-demo.txt"), bytes = readFileSync(snapshot), stamp = statSync(snapshot).mtimeMs;
    writeFileSync(join(root, "first-window.txt"), "establish a durable cursor");
    const first = await window();
    const cursor = "SELECT cursor FROM streams WHERE cursor IS NOT NULL";
    const checkpoint = journal(cursor);
    assert.ok(checkpoint, "first window committed its journal cursor");
    rmSync(before);
    writeFileSync(after, "changed while no journal worker was running");
    assert.deepEqual(journal(cursor), checkpoint, "no process commits filesystem events in standby");
    assert.equal((JSON.parse(run("search", "after-standby", "--index", "demo", "--snapshot", "--json")) as { paths: string[] }).paths.length, 0);

    const second = await window();
    assert.notEqual(second.pid, first.pid);
    assert.notDeepEqual(journal(cursor), checkpoint);
    const paths = (q: string) => (JSON.parse(run("search", q, "--index", "demo", "--snapshot", "--json")) as { paths: string[] }).paths;
    assert.deepEqual(paths("after-standby"), [after]);
    assert.deepEqual(paths("before"), []);
    assert.deepEqual(readFileSync(snapshot), bytes);
    assert.equal(statSync(snapshot).mtimeMs, stamp);
    console.log(JSON.stringify({ passed: true, stoppedWorkers: [first.pid, second.pid], replayed: ["create", "delete"], snapshotUnchanged: true, idleSearchReaders: 0 }));
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
    rmSync(runtime, { recursive: true, force: true });
  }
}

await verifyInstalledJournal();
