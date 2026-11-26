import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

// launchd owns the interval; neither this process nor the journal worker is
// kept alive between runs. The desktop search uses a separate socket.
async function runWindow(cli: string, seconds: number): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "fe-window-"));
  const socket = join(directory, "s");
  try {
    const child = spawn(cli, ["serve", "--live", "--parent", "--socket", socket], {
      stdio: ["ignore", "ignore", "pipe"],
      env: {...process.env, FE_LIVE_STANDBY: "1"},
    });
    let log = "";
    let stopping = false, cancelled = false, ready = false, forced = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { log = (log + chunk).slice(-2048); });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    // Reserve shutdown time inside the existing ceiling. A loaded Mac
    // gets up to eight seconds for SIGTERM without extending the window.
    const shutdownLead = seconds >= 20 ? 5000 : 0;
    const stop = (graceMs: number) => {
      if (stopping || child.exitCode !== null || child.signalCode !== null) return;
      stopping = true;
      ready = existsSync(socket + ".json");
      child.kill("SIGTERM");
      escalation = setTimeout(() => {
        forced = child.kill("SIGKILL");
      }, graceMs);
    };
    const cancel = () => { cancelled = true; stop(3000); };
    process.on("SIGTERM", cancel);
    process.on("SIGINT", cancel);
    const deadline = setTimeout(() => stop(3000 + shutdownLead), seconds * 1000 - shutdownLead);
    try {
      const { code, signal } = await exited;
      if (forced || !stopping || (!ready && !cancelled) || (code !== 143 && signal !== "SIGTERM")) {
        throw new Error(`fe journal window failed (exit ${code ?? signal}): ${log.trim()}`);
      }
    } finally {
      process.off("SIGTERM", cancel);
      process.off("SIGINT", cancel);
      clearTimeout(deadline);
      clearTimeout(escalation);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const [cli = "", duration = ""] = process.argv.slice(2);
const seconds = Number(duration);
if (!isAbsolute(cli) || !Number.isInteger(seconds) || seconds < 1 || seconds > 120) {
  throw new Error("Usage: bun live-standby.ts /absolute/path/to/fe <1–120 seconds>");
}
await runWindow(cli, seconds);
