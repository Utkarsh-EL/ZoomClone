import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AppServer } from "./app-server.ts";
import { DEFAULT_CONFIG, appRoot } from "./backend-state.ts";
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

/** Demo-shaped summary used by `npm run demo:*` and the rehearsal test. */
function summary(current: any) {
  const demoMeeting = current.scenario?.meetingId ? current.meetings?.find((m: any) => m.id === current.scenario.meetingId) : undefined;
  return { ...current,
    ready: current.phase === "running" && (!current.scenario || current.scenario.status === "ready") && (!demoMeeting || demoMeeting.consistent),
    generation: demoMeeting?.generation ?? null, meetingCode: demoMeeting?.code ?? null,
    counts: { helpers: current.consensus?.filter((c: any) => c.alive).length ?? 0, discoveryPeers: current.discovery?.filter((d: any) => d.alive).length ?? 0,
      runtimes: current.runtimes?.filter((r: any) => r.alive).length ?? 0, media: current.media?.filter((m: any) => m.running).length ?? 0 },
    participants: (current.clients ?? []).map((c: any) => ({ name: c.name, participantId: c.participantId, url: c.url, connection: c.connection, left: c.left })) };
}
const DEMO_ACTIONS = ["fail-runtime", "fail-helper", "restart-helper", "lookup", "fail-participant", "restart-participant", "new-participant"];

async function main() {
  const root = appRoot(), args = process.argv.slice(2), action = args[0] ?? "status", json = args.includes("--json");
  const positional = args.slice(1).filter(a => !a.startsWith("--"));
  if (action === "serve") return serve(root);
  let current: any;
  try { current = await request(root, "overview"); } catch { current = undefined; }
  const lock = await readJSON(join(root, "supervisor.lock"));
  const until = async (label: string, check: (o: any) => boolean, ms = 120000) => {
    const deadline = performance.now() + ms;
    while (performance.now() < deadline) { current = await request(root, "overview"); if (check(current)) return current; await delay(300); }
    throw new Error(`TIMED_OUT_WAITING_FOR_${label.toUpperCase().replace(/[^A-Z]+/g, "_")}`);
  };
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
    // Headless start: --scenario=demo (the course demo) or --backend=D,C,S,M (counts only).
    const demo = args.includes("--scenario=demo"), counts = args.find(a => a.startsWith("--backend="));
    if ((demo || counts) && current.phase !== "running") {
      const [d, c, r, m] = counts ? counts.slice(10).split(",").map(Number) : [DEFAULT_CONFIG.discoveryPeers, DEFAULT_CONFIG.consensusNodes, DEFAULT_CONFIG.meetingServers, DEFAULT_CONFIG.mediaServers];
      await request(root, "start", { operationId: randomUUID(), config: { discoveryPeers: d, consensusNodes: c, meetingServers: r, mediaServers: m }, ...(demo ? { scenario: "demo" } : {}) });
      await until("backend", o => ["running", "failed"].includes(o.phase), 300000);
      if (current.phase !== "running") throw new Error("BACKEND_START_FAILED: " + (current.failure ?? current.phase));
    }
    if (demo) {
      if (!current.scenario) throw new Error("BACKEND_ALREADY_RUNNING_WITHOUT_THE_DEMO_STOP_IT_FIRST");
      await until("demo scenario", o => o.scenario?.status !== "creating", 180000);
      if (current.scenario.status !== "ready") throw new Error("DEMO_SETUP_FAILED: " + current.scenario.error);
      await until("demo clients", o => summary(o).participants.every((p: any) => p.url || p.left), 60000);
      // Best effort: give the four agents a moment to finish connecting before the pages open.
      await until("demo clients connected", o => summary(o).participants.every((p: any) => p.connection === "connected" || p.left), 30000).catch(() => {});
    }
    if (!args.includes("--no-open")) { openUrl(current.adminUrl); if (demo) for (const p of summary(current).participants) if (p.url) openUrl(p.url); }
  } else if (action === "stop") {
    if (!current) { if (lock) throw new Error("APP_UNREACHABLE_SHUTDOWN_UNCONFIRMED_SEE_SUPERVISOR_LOG"); current = { phase: "stopped" }; }
    else { current = await request(root, "stop", { exit: true }); }
  } else if (action === "open") {
    if (!current) throw new Error("APP_NOT_RUNNING");
    if (args.includes("--clients")) { for (const p of summary(current).participants) if (p.url) openUrl(p.url); } else openUrl(current.adminUrl);
  } else if (DEMO_ACTIONS.includes(action)) {
    if (current?.phase !== "running") throw new Error("APP_NOT_RUNNING");
    const meeting = current.meetings.find((m: any) => m.id === current.scenario?.meetingId) ?? current.meetings.find((m: any) => !m.closed);
    const nodeId = (group: string, name: string | null | undefined) => current[group].find((n: any) => n.name === name)?.id;
    if (action === "lookup") { const trace = await request(root, "lookup", { namespace: "service", name: positional[0] ?? "coordinators" }); console.log(JSON.stringify(trace, null, json ? 0 : 2)); return; }
    if (action === "fail-runtime") {
      if (!meeting?.owner) throw new Error("NO_MEETING_OWNER");
      const generation = meeting.generation;
      await request(root, "node", { action: "crash", id: nodeId("runtimes", meeting.owner) });
      await until("takeover", o => { const m = o.meetings.find((x: any) => x.id === meeting.id); return m?.consistent && m.generation > generation; });
      await until("clients reconnected", o => summary(o).participants.every((p: any) => p.connection === "connected" || p.left || !p.url), 30000).catch(() => {});
    } else if (action === "fail-helper") {
      const leader = current.raft.leader; if (!leader) throw new Error("NO_RAFT_LEADER");
      await request(root, "node", { action: "crash", id: nodeId("consensus", leader) });
      await until("new Raft leader", o => !!o.raft.leader && o.raft.leader !== leader);
    } else if (action === "restart-helper") {
      for (const n of current.consensus.filter((c: any) => !c.alive)) await request(root, "node", { action: "restart", id: n.id });
      await until("replicas caught up", o => { const applied = o.consensus.map((c: any) => Number(c.applied)); return !!o.raft.leader && o.consensus.every((c: any) => c.alive) && applied.every(Number.isFinite) && Math.max(...applied) - Math.min(...applied) <= 2; });
    } else {
      const name = positional[0]; if (!name) throw new Error(`Usage: app.ts ${action} <Name>`);
      if (action === "fail-participant") await request(root, "client", { action: "crash", id: name });
      else if (action === "restart-participant") await request(root, "client", { action: "restart", id: name });
      else {
        if (!meeting) throw new Error("NO_OPEN_MEETING");
        if (!current.clients.some((c: any) => c.name === name)) await request(root, "client", { action: "create", name });
        const client = (await request(root, "overview")).clients.find((c: any) => c.name === name);
        await request(root, "client", { action: "join", id: client.id, code: meeting.code });
      }
      current = await request(root, "overview");
      const p = summary(current).participants.find((x: any) => x.name === name);
      if (action !== "fail-participant" && p?.url && !args.includes("--no-open")) openUrl(p.url);
    }
    current = await request(root, "overview");
  }
  else if (action !== "status") throw new Error("Usage: app.ts start [--scenario=demo | --backend=D,C,S,M] [--no-open] | status | open [--clients] | stop | " + DEMO_ACTIONS.map(a => a.endsWith("participant") ? `${a} <Name>` : a).join(" | ") + " [--json]");
  if (!current) current = lock ? { phase: "unreachable", ready: false, cleanupErrors: ["Supervisor is unreachable; its lock is kept. See supervisor.log before recovering ownership."] } : { phase: "stopped" };
  else current = summary(current);
  if (json) console.log(JSON.stringify(current));
  else {
    console.log(`Application ${current.phase}${current.runId ? ` · run ${current.runId.slice(0, 8)}` : ""}${current.meetingCode ? ` · demo meeting ${current.meetingCode} generation ${current.generation}` : ""}`);
    if (current.adminUrl) console.log(`Administration: ${current.adminUrl}`);
    if (current.raft) console.log(`Raft leader ${current.raft.leader ?? "none"} · quorum ${current.raft.reachableVoters}/${current.raft.voters} · meetings ${current.meetings.length} · clients ${current.clients.length}`);
    for (const c of current.consensus ?? []) console.log(`${c.name}: ${c.alive ? c.role : "crashed"} · term ${c.term ?? "?"} · applied ${c.applied ?? "?"} · commit ${c.commit ?? "?"}`);
    for (const p of current.participants ?? []) console.log(`${p.name}: ${p.connection}${p.url ? ` · ${p.url}` : ""}`);
    for (const e of current.cleanupErrors ?? []) console.log("Cleanup incomplete: " + e);
  }
  if (action === "stop" && current.cleanupErrors?.length) process.exitCode = 1;
}
try { await main(); } catch (error) { console.error(error instanceof Error ? error.message : "APP_FAILED"); process.exitCode = 1; }
