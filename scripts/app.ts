import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AppServer } from "./app-server.ts";
import { appRoot } from "./backend-state.ts";
import { readJSON, writeJSON } from "./demo-state.ts";
import { claimDemoLock, releaseDemoOwnership } from "./demo-lock.ts";
import { projectRoot } from "./coordinator-build.ts";

/** Application launcher. `start` opens administration first; the backend is
 * created only when Backend Setup → Start is chosen. Every Start is fresh. */
async function serve(root: string) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const runId = randomUUID(), lockPath = join(root, "supervisor.lock");
  await claimDemoLock(lockPath, { runId, pid: process.pid });
  let exiting = false;
  const app = new AppServer(root, () => { void exit(); });
  async function exit() {
    if (exiting) return; exiting = true;
    const result = await app.stop(false);
    app.close();
    const released = await releaseDemoOwnership(root, runId, result.cleanupErrors).catch(() => false);
    if (!released) console.error(JSON.stringify({ event: "app.cleanup-incomplete", cleanupErrors: result.cleanupErrors }));
    process.exit(released ? 0 : 1);
  }
  await app.listen();
  await writeJSON(join(root, "control.json"), { port: app.port, token: app.token, runId });
  console.log(JSON.stringify({ event: "app.listening", port: app.port, time: new Date().toISOString() }));
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { void exit(); });
}

async function request(root: string, path: string, body?: object) {
  const control = await readJSON(join(root, "control.json"));
  if (!control) return undefined;
  const response = await fetch(`http://127.0.0.1:${control.port}/api/${path}`, { method: body ? "POST" : "GET", redirect: "error",
    headers: { Authorization: `Bearer ${control.token}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(path === "stop" ? 240000 : 300000) });
  const value = await response.json() as any;
  if (!response.ok) throw new Error(value.error ?? "APP_CONTROL_FAILED");
  return { ...value, adminUrl: `http://127.0.0.1:${control.port}/#${control.token}` };
}
function openUrl(url: string) {
  const command = process.platform === "win32" ? "rundll32.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(command, [...(process.platform === "win32" ? ["url.dll,FileProtocolHandler"] : []), url], { windowsHide: true, detached: true, stdio: "ignore" });
  child.on("error", () => {}); child.unref();
}

async function main() {
  const root = appRoot(), args = process.argv.slice(2), action = args[0] ?? "status", json = args.includes("--json");
  if (action === "serve") return serve(root);
  let current: any;
  try { current = await request(root, "overview"); } catch { current = undefined; }
  const lock = await readJSON(join(root, "supervisor.lock"));
  if (action === "start") {
    if (!current) {
      if (lock) throw new Error("APP_LOCK_EXISTS_OWNERSHIP_RECOVERY_REQUIRED_SEE_SUPERVISOR_LOG");
      await mkdir(root, { recursive: true, mode: 0o700 });
      for (const script of ["scripts/coordinator-build.ts", "scripts/media-build.ts"]) execFileSync(process.execPath, [script], { cwd: projectRoot, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
      const log = await open(join(root, "supervisor.log"), "a", 0o600);
      try {
        const child = spawn(process.execPath, ["scripts/app.ts", "serve"], { cwd: projectRoot, windowsHide: true, detached: true, env: { ...process.env, ZOOM_APP_ROOT: root }, stdio: ["ignore", log.fd, log.fd] });
        child.on("error", () => {}); child.unref();
      } finally { await log.close(); }
      const deadline = performance.now() + 30000;
      while (!current && performance.now() < deadline) { await delay(200); current = await request(root, "overview").catch(() => undefined); }
      if (!current) throw new Error("APP_START_TIMEOUT_SEE " + join(root, "supervisor.log"));
    }
    // Optional headless start for tests and scripted demos.
    const preset = args.find(a => a.startsWith("--backend="));
    if (preset) {
      const [d, c, r, m] = preset.slice(10).split(",").map(Number);
      await request(root, "start", { operationId: randomUUID(), config: { discoveryPeers: d, consensusNodes: c, meetingServers: r, mediaServers: m } });
      const deadline = performance.now() + 300000;
      while (performance.now() < deadline) { current = await request(root, "overview"); if (["running", "failed"].includes(current.phase)) break; await delay(300); }
      if (current.phase !== "running") throw new Error("BACKEND_START_FAILED: " + (current.failure ?? current.phase));
    }
    if (!args.includes("--no-open")) openUrl(current.adminUrl);
  } else if (action === "stop") {
    if (!current) { if (lock) throw new Error("APP_UNREACHABLE_SHUTDOWN_UNCONFIRMED_SEE_SUPERVISOR_LOG"); current = { phase: "stopped" }; }
    else { current = await request(root, "stop", { exit: true }); }
  } else if (action === "open") { if (!current) throw new Error("APP_NOT_RUNNING"); openUrl(current.adminUrl); }
  else if (action !== "status") throw new Error("Usage: app.ts start [--backend=D,C,S,M] [--no-open] | status | open | stop [--json]");
  if (!current) current = { phase: lock ? "unreachable" : "stopped" };
  if (json) console.log(JSON.stringify(current));
  else {
    console.log(`Application ${current.phase}${current.runId ? ` · run ${current.runId.slice(0, 8)}` : ""}`);
    if (current.adminUrl) console.log(`Administration: ${current.adminUrl}`);
    if (current.raft) console.log(`Raft leader ${current.raft.leader ?? "none"} · quorum ${current.raft.reachableVoters}/${current.raft.voters} · meetings ${current.meetings.length} · clients ${current.clients.length}`);
    for (const e of current.cleanupErrors ?? []) console.log("Cleanup incomplete: " + e);
  }
  if (action === "stop" && current.cleanupErrors?.length) process.exitCode = 1;
}
try { await main(); } catch (error) { console.error(error instanceof Error ? error.message : "APP_FAILED"); process.exitCode = 1; }
