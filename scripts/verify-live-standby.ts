import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

// Host acceptance against the installed, signed bundle, not a CI fixture binary.
async function verifyInstalledJournal(): Promise<void> {
  const cli = process.env.FE_TEST_CLI ?? join(homedir(), "Applications/Find Everything.app/Contents/Helpers/fe");
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "fe-standby-test-")));
  const root = join(sandbox, "files"), cache = join(sandbox, "cache");
  const env = {
    ...process.env,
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
    assert.equal(await child.exited, 0, await details);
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
    console.log(JSON.stringify({ passed: true, stoppedWorkers: [first.pid, second.pid], replayed: ["create", "delete"], snapshotUnchanged: true }));
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

await verifyInstalledJournal();
