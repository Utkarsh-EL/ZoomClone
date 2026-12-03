import { randomUUID } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Database, createPool } from "../storage/database.ts";
import { MeetingStore } from "../storage/meeting-store.ts";
import { HelperClient, type HelperStatus, type MetadataState } from "../coordination/helper-client.ts";
import { LeaderRoute } from "../coordination/helper-route.ts";
import { RecoveryController, matches, ownerFor } from "../coordination/recovery-controller.ts";
import { RemoteRuntime, availableRuntimes } from "../coordination/runtime-rpc.ts";
import { StorageLab } from "./storage-lab.ts";
import { DemoChild } from "./demo-child.ts";
import { helperPath, projectRoot } from "./coordinator-build.ts";
import { localPort } from "./local-port.ts";
import { until } from "./coordinator-lab.ts";
import { loadDemoState, people, secret, writeJSON, type DemoState } from "./demo-state.ts";
import { SessionJournal } from "../client/session-journal.ts";
import { prepareDemoJournal, verifyDemoJournal } from "./demo-journal.ts";
import { boundedCommand } from "./bounded-command.ts";
import { DiscoveryClient } from "../coordination/discovery-client.ts";
import { discoveryId, toHex } from "../coordination/discovery-id.ts";
import { StorageInspector } from "../storage/inspector.ts";
import { discoveryTransport } from "../coordination/discovery-rpc.ts";
import { ConnectionDebounce, diffOverview, feed, lamportCheck, countKinds, pairMessages, parseRecords, tailLines, Timeline, traceRoute, type TimelineEntry } from "./admin-observer.ts";

type Runtime = { process: DemoChild; remote: RemoteRuntime; route: { runtimeId: string; incarnation: string; address: string; token: string } };
export class DemoStack {
  phase = "starting"; failure: string | null = null;
  state?: DemoState;
  private storage?: StorageLab;
  private db?: Database;
  private pool?: ReturnType<typeof createPool>;
  private store?: MeetingStore;
  private helpers: { process: DemoChild; client: HelperClient }[] = [];
  private discovery: { process: DemoChild; address: string; config: any }[] = [];
  private runtimeURL = "";
  private inspector?: StorageInspector;
  readonly timeline = new Timeline();
  private observed: any;
  private observerDone?: Promise<void>;
  private runtimes: Runtime[] = [];
  private participants = new Map<string, { process: DemoChild; url: string }>();
  private mediaAddress = "";
  private mediaName = "";
  private mediaOwned = false;
  private controllerAbort = new AbortController();
  private controllerDone?: Promise<void>;
  private stopped?: Promise<string[]>;
  private cleanup: string[] = [];
  private recoveredCrashes: string[] = [];
  readonly root: string; readonly runId: string;
  adminUrl = "";
  constructor(root: string, runId: string) { this.root = root; this.runId = runId; }
  cancel() { this.controllerAbort.abort(); }
  private check() { this.controllerAbort.signal.throwIfAborted(); }
  private async save() { await writeJSON(join(this.root, "demo.json"), this.state); }
  private docker(args: string[], env?: Record<string, string>, signal?: AbortSignal) {
    const timeoutMs = args[0] === "build" ? 240000 : args[0] === "compose" && args.includes("up") ? 80000 : 15000;
    return boundedCommand("docker", args, { env, signal, timeoutMs });
  }
  private spawn(name: string, script: string, key: string, config: object) {
    return new DemoChild(process.execPath, [script], { [key]: JSON.stringify(config), ZOOM_PARENT_LIFETIME: "stdin" }, join(this.root, "logs", `${name}-${this.runId}.jsonl`));
  }
  async start() {
    try {
      this.state = await loadDemoState(this.root);
      if (this.state) for (const name of people) {
        const expected = this.state.participantIds[name];
        if (expected) verifyDemoJournal(join(this.root, `${name}-${this.state.participantRevisions[name]}.sqlite`), expected);
      }
      await mkdir(join(this.root, "logs"), { recursive: true, mode: 0o700 });
      if (!this.state) {
        this.storage = new StorageLab(); await this.storage.start({ run: (args, env) => this.docker(args, env, this.controllerAbort.signal) }); this.check();
        const ports = new Set<number>(); while (ports.size < 3) ports.add(await localPort());
        this.state = { version: 2, protocol: 2, clusterId: this.storage.clusterId, storageRoot: this.storage.root, meetingId: randomUUID(), controllerId: randomUUID(),
          helperToken: secret(), discoveryToken: secret(), runtimeToken: secret(), participantToken: secret(), runtimePassword: secret(), mediaNodeId: randomUUID(), mediaToken: secret(),
          helpers: [...ports].map(port => ({ id: randomUUID(), address: `127.0.0.1:${port}`, initialized: false })), runtimeIds: [randomUUID(), randomUUID()], participantRevisions: Object.fromEntries(people.map(name => [name, 0])), participantIds: Object.fromEntries(people.map(name => [name, null])) };
        await this.save();
      } else {
        this.storage = await StorageLab.resume(this.state.storageRoot);
        if (this.storage.clusterId !== this.state.clusterId) throw new Error("DEMO_STORAGE_CLUSTER_MISMATCH");
        await this.storage.start({ run: (args, env) => this.docker(args, env, this.controllerAbort.signal) }); this.check();
      }
      const state = this.state;
      const probe = createPool(this.storage.url, 1);
      try { await until("published PostgreSQL endpoint", async () => { this.check(); try { await probe.query("SELECT 1"); return true; } catch { return undefined; } }, 15000); }
      finally { await probe.end(); }
      this.db = await Database.open({ connectionString: this.storage.url, clusterId: state.clusterId, initialize: true }); this.check();
      // This credential is provisioned once and reused across ordinary restarts.
      const role = await this.db.pool.query("SELECT format('ALTER ROLE zoom_runtime LOGIN PASSWORD %L', $1::text) AS sql", [state.runtimePassword]);
      await this.db.pool.query(role.rows[0].sql);
      const runtimeURL = new URL(this.storage.url); runtimeURL.username = "zoom_runtime"; runtimeURL.password = state.runtimePassword;
      this.pool = createPool(runtimeURL.href); this.store = new MeetingStore(this.db, this.pool);
      // Dashboard SQL panel: restricted read-only role, fresh credential per supervisor run.
      const inspectorPassword = secret();
      const inspectorRole = await this.db.pool.query("SELECT format('ALTER ROLE zoom_inspector LOGIN PASSWORD %L', $1::text) AS sql", [inspectorPassword]);
      await this.db.pool.query(inspectorRole.rows[0].sql);
      const inspectorURL = new URL(this.storage.url); inspectorURL.username = "zoom_inspector"; inspectorURL.password = inspectorPassword;
      this.inspector = new StorageInspector(inspectorURL.href, state.clusterId);
      const bootstrap = join(this.root, "bootstrap.json"); await writeJSON(bootstrap, state.helpers.map(({ id, address }) => ({ id, address })));
      for (const i of state.helpers.keys()) { this.check(); await this.startHelper(i); }
      await this.leader(); this.check();
      const helperRoutes = state.helpers.map(h => ({ helperId: h.id, address: h.address }));
      for (let i = 0; i < 4; i++) {
        this.check();
        const config = {
          clusterId: state.clusterId, nodeId: randomUUID(), address: "127.0.0.1:0", token: state.discoveryToken,
          ...(i === 0 ? { initialize: true } : { bootstraps: this.discovery.slice(0, 2).map(d => d.address) }),
          announcements: [{ namespace: "service", name: "coordinators", generation: 1, value: { helpers: helperRoutes } }] };
        const process = this.spawn(`discovery-${i + 1}`, "scripts/discovery-peer.ts", "ZOOM_DISCOVERY_CONFIG", config);
        // Register ownership before awaiting readiness, including partial startup failures.
        const item = { process, address: "", config }; this.discovery.push(item); item.address = (await process.event("discovery.started")).address;
        config.address = item.address; // a restart reuses the same identity and port
      }
      this.mediaAddress = `http://127.0.0.1:${await localPort()}`;
      this.mediaName = "zoom-demo-media-" + state.clusterId.slice(0, 8);
      const helper = new LeaderRoute(this.helpers.map(h => h.client));
      const metadata = await helper.call<MetadataState>("read");
      if (!metadata.meetings[state.meetingId]) {
        // First reservation uses an original ID stable across an uncertain reply.
        const result = await helper.call<{ code: string }>("apply", { command: { id: state.meetingId, kind: "reserve", meetingId: state.meetingId, code: "assignment-demo" } });
        if (result.code !== "OK") throw new Error(result.code);
      }
      this.runtimeURL = runtimeURL.href;
      for (const i of state.runtimeIds.keys()) { this.check(); await this.spawnRuntime(i); }
      await this.startMedia(); this.check();
      this.controllerDone = this.recover(); void this.controllerDone.catch(error => { if (!this.controllerAbort.signal.aborted) { this.failure = String(error); this.phase = "degraded"; } });
      await until("ACTIVE demo meeting", async () => {
        const current = await helper.call<MetadataState>("read"), meeting = current.meetings[state.meetingId];
        if (meeting?.assignment?.phase !== "READY") return undefined;
        const sql = await this.store!.observe(state.meetingId);
        return sql.phase === "ACTIVE" && matches(sql, ownerFor(state.clusterId, meeting)) ? true : undefined;
      }, 30000);
      for (const name of people) { this.check(); await this.startParticipant(name); }
      this.phase = "running";
      this.observerDone = this.observe();
      await this.waitReady();
    } catch (error) { this.failure = error instanceof Error ? error.message : "DEMO_STARTUP_FAILED"; this.phase = "failed"; throw error; }
  }
  private async startHelper(i: number) {
    const state = this.state!, h = state.helpers[i], dataDir = join(this.root, `helper-${i + 1}`);
    const exists = await stat(dataDir).then(() => true, e => { if (e.code === "ENOENT") return false; throw e; });
    if (h.initialized && !exists) throw new Error("HELPER_DATA_MISSING_RESTORE_REQUIRED");
    const args = ["--cluster", state.clusterId, "--id", h.id, "--listen", h.address, "--data", dataDir, ...(!exists ? ["--new", "--bootstrap", join(this.root, "bootstrap.json")] : [])];
    const process = new DemoChild(helperPath, args, { ZOOM_CLUSTER_TOKEN: state.helperToken }, join(this.root, "logs", `helper-${i + 1}-${this.runId}.jsonl`));
    const client = new HelperClient({ clusterId: state.clusterId, nodeId: state.controllerId, helperId: h.id, address: h.address, token: state.helperToken, timeoutMs: 1000 });
    this.helpers[i] = { process, client }; await process.event("helper.started"); h.initialized = true; await this.save();
  }
  /** One row per Raft replica. Equal applied indexes mean equal metadata. */
  private replicas() {
    return Promise.all(this.helpers.map(async (h, i) => {
      if (!h.process.alive) return { helper: i + 1, role: "stopped" };
      try { const s = await h.client.call<HelperStatus>("status"); return { helper: i + 1, role: s.role, term: s.term, applied: s.applied, commit: s.commit }; }
      catch { return { helper: i + 1, role: "unreachable" }; }
    }));
  }
  private discoveryOptions() { return { bootstraps: this.discovery.slice(0, 2).map(d => d.address), token: this.state!.discoveryToken, timeoutMs: 2000 }; }
  private async leader() {
    return until("leader with a fresh read barrier", async () => {
      this.check();
      for (const h of this.helpers) {
        if (!h.process.alive) continue;
        try { const status = await h.client.call<HelperStatus>("status"); if (status.role === "Leader") { await h.client.call("read"); return h.client; } } catch {}
      }
      return undefined;
    }, 15000);
  }
  private async recover() {
    const controllers = new Map<HelperClient, RecoveryController>();
    while (!this.controllerAbort.signal.aborted) {
      try {
        const client = await this.leader();
        let worker = controllers.get(client);
        if (!worker) { worker = new RecoveryController(client, this.store!, { clusterId: this.state!.clusterId, suspicionMs: 1500 }); controllers.set(client, worker); }
        const available = await availableRuntimes(this.runtimes.filter(r => r.process.alive && r.remote).map(r => r.remote));
        await worker.tick(this.state!.meetingId, available);
      } catch (error) { if (!this.controllerAbort.signal.aborted) this.failure = error instanceof Error ? error.message : "RECOVERY_UNAVAILABLE"; }
      await delay(200, undefined, { signal: this.controllerAbort.signal }).catch(() => {});
    }
  }
  private async startMedia() {
    const state = this.state!, storage = this.storage!;
    try { await this.docker(["image", "inspect", "zoomclone-media-feasibility:3.32.2"], undefined, this.controllerAbort.signal); }
    catch (error) {
      if (!/no such/i.test(String(error))) throw error;
      await this.docker(["build", "--file", "services/media/Dockerfile", "--tag", "zoomclone-media-feasibility:3.32.2", "."], undefined, this.controllerAbort.signal);
    }
    // A leftover SFU from an interrupted supervisor is replaced only after its
    // exact ownership label matches this durable cluster. Never touch strangers.
    let prior: any;
    try { prior = JSON.parse(await this.docker(["inspect", this.mediaName], undefined, this.controllerAbort.signal))[0]; }
    catch (error) { if (!/no such/i.test(String(error))) throw error; }
    if (prior) {
      if (prior.Config?.Labels?.["org.zoomclone.demo"] !== state.clusterId) throw new Error("MEDIA_CONTAINER_NOT_OWNED");
      await this.docker(["rm", "--force", this.mediaName], undefined, this.controllerAbort.signal);
    }
    const port = await localPort(true), controlPort = new URL(this.mediaAddress).port;
    this.mediaOwned = true;
    await this.docker(["run", "--detach", "--name", this.mediaName, "--label", `org.zoomclone.demo=${state.clusterId}`,
      "--publish", `127.0.0.1:${controlPort}:8080/tcp`, "--publish", `127.0.0.1:${port}:${port}/udp`, "--publish", `127.0.0.1:${port}:${port}/tcp`,
      ...["MEDIA_CLUSTER_ID", "MEDIA_NODE_ID", "MEDIA_MEETING_ID", "MEDIA_CALLERS", "MEDIA_TOKEN", "MEDIA_PORT"].flatMap(key => ["--env", key]), "zoomclone-media-feasibility:3.32.2"],
    { MEDIA_CLUSTER_ID: state.clusterId, MEDIA_NODE_ID: state.mediaNodeId, MEDIA_MEETING_ID: state.meetingId, MEDIA_TOKEN: state.mediaToken, MEDIA_PORT: String(port),
      MEDIA_CALLERS: JSON.stringify(this.runtimes.map(r => ({ nodeId: r.route.runtimeId, incarnation: r.route.incarnation }))) }, this.controllerAbort.signal);
    await until("SFU control listener", async () => await this.mediaRunning() ? true : undefined, 15000);
  }
  private async mediaRunning() {
    try { const response = await fetch(this.mediaAddress + "/v1/control", { signal: AbortSignal.timeout(1200), redirect: "error" }); await response.body?.cancel(); return response.status === 403; } catch { return false; }
  }
  private async startParticipant(name: string) {
    const state = this.state!;
    const sessionPath = join(this.root, `${name}-${state.participantRevisions[name]}.sqlite`);
    const participantId = prepareDemoJournal(sessionPath, { clusterId: state.clusterId, meetingId: state.meetingId, name }, state.participantIds[name]);
    if (!state.participantIds[name]) { state.participantIds[name] = participantId; await this.save(); }
    const process = this.spawn("participant-" + name, "scripts/participant-agent.ts", "ZOOM_PARTICIPANT_CONFIG", {
      sessionPath, target: { clusterId: state.clusterId, meetingId: state.meetingId, name },
      helpers: state.helpers.map(h => ({ helperId: h.id, address: h.address })), helperToken: state.helperToken, discovery: this.discoveryOptions(),
      routes: this.runtimes.map(r => r.route), helperTimeoutMs: 800, timeoutMs: 5000, intervalMs: 200,
      browser: { address: "127.0.0.1:0" }, media: { bundlePath: join(projectRoot, ".local", "media-lab.js") } });
    const participant = { process, url: "" }; this.participants.set(name, participant);
    participant.url = (await process.event("participant.started")).browser.url;
  }
  private async participantView(name: string, process: DemoChild) {
    if (process.alive) return process.request("view", { limit: 1 });
    const state = this.state!, path = join(this.root, `${name}-${state.participantRevisions[name]}.sqlite`);
    await stat(path); // Missing state must never create a replacement identity.
    verifyDemoJournal(path, state.participantIds[name]!);
    const journal = SessionJournal.open(path, { clusterId: state.clusterId, meetingId: state.meetingId, name });
    try { return { ...journal.view(0, 1), connection: journal.left ? "left" : "unavailable" }; }
    finally { journal.close(); }
  }
  async status() {
    const state = this.state;
    const participants = await Promise.all([...this.participants].map(async ([name, p]) => {
      try { const view = await this.participantView(name, p.process); return { name, participantId: view.participantId, connection: view.connection, cursor: view.cursor.seq, url: p.url, left: view.left }; }
      catch { return { name, participantId: null, connection: "unavailable", url: p.url, left: false }; }
    }));
    let generation = 0, owner: string | null = null, active = false, dependencyError: string | null = null;
    if (state && this.store && this.helpers.length) {
      try {
        const metadata = await new LeaderRoute(this.helpers.map(h => h.client)).call<MetadataState>("read"), meeting = metadata.meetings[state.meetingId];
        generation = meeting?.generation ?? 0; owner = meeting?.assignment?.runtimeId ?? null;
        const sql = await this.store.observe(state.meetingId);
        active = meeting?.assignment?.phase === "READY" && sql.phase === "ACTIVE" && matches(sql, ownerFor(state.clusterId, meeting));
      } catch (error) { dependencyError = error instanceof Error ? error.message : "DEPENDENCY_UNAVAILABLE"; }
    }
    const media = this.mediaAddress ? await this.mediaRunning() : false;
    const ready = this.phase === "running" && active && media && participants.length === 4 && participants.every(p => p.connection === "connected" || p.left);
    return { phase: this.phase, ready, runId: this.runId, clusterId: state?.clusterId, meetingId: state?.meetingId, generation, owner,
      helpers: this.helpers.filter(h => h.process.alive).length, replicas: await this.replicas(), discoveryPeers: this.discovery.filter(d => d.process.alive).length,
      runtimes: this.runtimes.filter(r => r.process.alive).length, media: media ? "listening" : "unavailable", participants,
      dependencyError, cleanupErrors: this.cleanup, recoveredCrashes: this.recoveredCrashes, startupError: this.phase === "failed" ? this.failure : null, observedAt: new Date().toISOString(), root: this.root, adminUrl: this.adminUrl };
  }
  async waitReady() { return until("demo readiness (see status/logs)", async () => { this.check(); const status = await this.status(); return status.ready ? status : undefined; }, 30000); }
  async failRuntime() {
    const before = await this.status(); if (!before.owner) throw new Error("NO_ACTIVE_RUNTIME");
    const runtime = this.runtimes.find(r => r.route?.runtimeId === before.owner); if (!runtime?.process.alive) throw new Error("ACTIVE_RUNTIME_UNAVAILABLE");
    if (this.runtimes.filter(r => r.process.alive).length < 2) throw new Error("NO_SPARE_RUNTIME_RESTART_DEMO_FIRST");
    await runtime.process.stop(false);
    return until("takeover after runtime crash", async () => { const status = await this.status(); return status.ready && status.generation > before.generation ? status : undefined; }, 30000);
  }
  /** Crashes the Raft leader. Two of three replicas keep quorum and elect a successor. */
  async failHelper() {
    if (this.helpers.some(h => !h.process.alive)) throw new Error("NO_SPARE_HELPER_RESTART_HELPER_FIRST");
    const leader = await this.leader(), before = (await leader.call<HelperStatus>("status")).id;
    await this.helpers.find(h => h.client === leader)!.process.stop(false);
    return until("election after helper crash", async () => {
      const next = await this.leader(); if ((await next.call<HelperStatus>("status")).id === before) return undefined;
      const status = await this.status(); return status.ready ? status : undefined;
    }, 30000);
  }
  /** Restarts stopped replicas on their retained logs and waits for them to catch up. */
  async restartHelper() {
    const target = Math.max(0, ...(await this.replicas()).map(r => r.commit ?? 0));
    for (const [i, h] of this.helpers.entries()) if (!h.process.alive) await this.startHelper(i);
    return until("restarted helper catch-up", async () => {
      const status = await this.status(); return status.ready && status.replicas.every(r => (r.applied ?? -1) >= target) ? status : undefined;
    }, 30000);
  }
  /** A real Chord lookup through the discovery ring for the coordinator service record. */
  async lookup() {
    const state = this.state!, id = discoveryId(state.clusterId, "service", "coordinators");
    const client = new DiscoveryClient({ identity: { clusterId: state.clusterId, nodeId: state.controllerId, incarnation: this.runId }, ...this.discoveryOptions() });
    return { namespace: "service", name: "coordinators", key: toHex(id), peers: this.discovery.filter(d => d.process.alive).length, hint: await client.lookup("service", "coordinators") };
  }
  async restartParticipant(name: string, fresh = false) {
    if (!(people as readonly string[]).includes(name)) throw new Error("UNKNOWN_DEMO_PARTICIPANT");
    const previous = this.participants.get(name);
    if (fresh) {
      const view = previous ? await this.participantView(name, previous.process) : undefined;
      if (!view?.left) throw new Error("PARTICIPANT_MUST_HAVE_LEFT_BEFORE_NEW_IDENTITY");
      this.state!.participantRevisions[name]++; this.state!.participantIds[name] = null; await this.save();
    }
    if (previous) {
      if (!previous.process.alive) this.recoveredCrashes.push(name + ": recovered after prior process exit; see logs");
      const forced = await previous.process.stop(true, true); if (forced) throw new Error("PARTICIPANT_DRAIN_FORCED_SEE_LOG");
    }
    await this.startParticipant(name); return this.waitReady();
  }
  async failParticipant(name: string) {
    const participant = this.participants.get(name); if (!participant?.process.alive) throw new Error("PARTICIPANT_UNAVAILABLE");
    participant.process.child.kill("SIGKILL"); await participant.process.closed;
    return this.status();
  }
  // ---------------------------------------------------------------------------
  // Admin dashboard support. Every action below reuses the same owned process
  // handles, fences and recovery loop as the CLI; none bypasses Raft or SQL.
  // ---------------------------------------------------------------------------
  private async spawnRuntime(i: number) {
    const state = this.state!, runtimeId = state.runtimeIds[i];
    const helperRoutes = state.helpers.map(h => ({ helperId: h.id, address: h.address }));
    const current = await new LeaderRoute(this.helpers.map(h => h.client)).call<MetadataState>("read");
    const process = this.spawn(`runtime-${i + 1}`, "scripts/meeting-runtime.ts", "ZOOM_RUNTIME_CONFIG", {
      clusterId: state.clusterId, runtimeId, expectedRevision: current.runtimes[runtimeId]?.revision ?? 0,
      address: "127.0.0.1:0", token: state.runtimeToken, callers: [state.controllerId], helpers: helperRoutes, helperToken: state.helperToken,
      discovery: this.discoveryOptions(), helperTimeoutMs: 800, connectionString: this.storage!.url, runtimeConnectionString: this.runtimeURL,
      participants: { address: "127.0.0.1:0", token: state.participantToken, timeoutMs: 10000 },
      media: { routes: [{ meetingId: state.meetingId, address: this.mediaAddress, nodeId: state.mediaNodeId, token: state.mediaToken, observationPath: join(this.root, `media-runtime-${i + 1}.json`) }] } });
    // Track the process before event parsing so cleanup owns failed starts.
    const temporary = { process } as Runtime;
    if (this.runtimes[i]) this.runtimes[i] = temporary; else this.runtimes.push(temporary);
    const started = await process.event("runtime.started");
    temporary.route = { runtimeId, incarnation: started.incarnation, address: started.participantAddress, token: state.participantToken };
    temporary.remote = new RemoteRuntime({ clusterId: state.clusterId, runtimeId, incarnation: started.incarnation, address: started.address, token: state.runtimeToken,
      identity: { clusterId: state.clusterId, nodeId: state.controllerId, incarnation: this.runId }, timeoutMs: 1000 });
    await until("registered demo runtime", async () => await temporary.remote.available() ? true : undefined);
  }
  private note(kind: TimelineEntry["kind"], text: string) { this.timeline.add({ time: new Date().toISOString(), kind, text }); }
  private async observe() {
    const debounce = new ConnectionDebounce();
    while (!this.controllerAbort.signal.aborted) {
      try {
        const next = debounce.apply(await this.overview());
        for (const entry of diffOverview(this.observed, next)) this.timeline.add(entry);
        if (!this.observed) this.note("info", `Observer attached: Raft leader ${next.raft.leader ?? "none"}, meeting owner ${next.meeting.ownerName ?? "none"} (generation ${next.meeting.generation})`);
        this.observed = next;
      } catch { /* the next tick retries; the dashboard shows dependency errors */ }
      await delay(700, undefined, { signal: this.controllerAbort.signal }).catch(() => {});
    }
  }
  private names() {
    const state = this.state!, names = new Map<string, string>([[state.controllerId, "supervisor"]]);
    state.helpers.forEach((h, i) => names.set(h.id, `consensus-${i + 1}`));
    state.runtimeIds.forEach((id, i) => names.set(id, `server-${i + 1}`));
    this.discovery.forEach((d, i) => names.set(d.config.nodeId, `peer-${i + 1}`));
    for (const name of people) if (state.participantIds[name]) names.set(state.participantIds[name]!, name);
    return names;
  }
  private async discoveryCall(address: string, body: object) {
    const state = this.state!;
    const transport = discoveryTransport({ clusterId: state.clusterId, nodeId: state.controllerId, incarnation: this.runId }, state.discoveryToken);
    return transport(address, body, AbortSignal.timeout(1200)) as Promise<any>;
  }
  /** Rich, read-only observation for the dashboard. Labels observation time. */
  async overview() {
    const state = this.state;
    if (!state || !this.store) return { phase: this.phase, observedAt: new Date().toISOString() } as any;
    const names = this.names(), name = (id?: string | null) => (id && names.get(id)) ?? (id ? id.slice(0, 8) : null);
    const consensus = await Promise.all(this.helpers.map(async (h, i) => {
      const base = { name: `consensus-${i + 1}`, id: state.helpers[i].id, address: state.helpers[i].address, alive: h.process.alive };
      if (!h.process.alive) return { ...base, role: "Crashed" };
      try {
        const s = await h.client.call<HelperStatus>("status");
        return { ...base, role: s.role, term: Number(s.term), commit: s.commit, applied: s.applied, leader: name(s.leaderId), voters: s.configuration.voters, quorum: s.configuration.quorum, servers: s.configuration.servers.length };
      } catch (error) { return { ...base, role: "Unreachable", error: error instanceof Error ? error.message : "UNREACHABLE" }; }
    }));
    const leaders = consensus.filter(c => c.role === "Leader"), leader = leaders.sort((a: any, b: any) => b.term - a.term)[0] as any;
    const reference = consensus.find((c: any) => c.voters) as any, voters = reference?.voters ?? state.helpers.length, quorum = reference?.quorum ?? Math.floor(voters / 2) + 1;
    const reachableVoters = consensus.filter(c => c.alive && c.role !== "Unreachable").length;
    const raft = { leader: leader?.name ?? null, term: leader?.term ?? Math.max(0, ...consensus.map((c: any) => c.term ?? 0)), voters, quorum, reachableVoters, hasQuorum: reachableVoters >= quorum && !!leader };
    const discovery = await Promise.all(this.discovery.map(async (d, i) => {
      const base = { name: `peer-${i + 1}`, nodeId: d.config.nodeId, address: d.address, alive: d.process.alive };
      if (!d.process.alive) return base;
      try {
        const s = await this.discoveryCall(d.address, { operation: "status" });
        return { ...base, ringId: s.self.id, predecessor: name(s.predecessor?.nodeId), successors: (s.successors ?? []).map((p: any) => name(p.nodeId)), fingers: (s.fingers ?? []).map((p: any) => name(p.nodeId)) };
      } catch { return { ...base, error: "UNREACHABLE" }; }
    }));
    let meeting: any = { id: state.meetingId, code: "assignment-demo" }, metadata: MetadataState | undefined;
    try {
      metadata = await new LeaderRoute(this.helpers.map(h => h.client)).call<MetadataState>("read");
      const m = metadata.meetings[state.meetingId], a = m?.assignment;
      meeting = { ...meeting, code: m?.code ?? meeting.code, generation: m?.generation ?? 0, assignmentPhase: a?.phase ?? null, owner: a?.runtimeId ?? null, ownerName: name(a?.runtimeId), ownerIncarnation: a?.incarnation ?? null, renewalRevision: a?.renewalRevision ?? null };
    } catch (error) { meeting.raftError = error instanceof Error ? error.message : "RAFT_UNAVAILABLE"; }
    try {
      const sql = await this.store.observe(state.meetingId);
      meeting = { ...meeting, sqlPhase: sql.phase, sqlGeneration: Number(sql.generation), sqlOwner: name(sql.runtimeId), sqlIncarnation: sql.incarnation, eventSeq: Number(sql.watermark ?? 0) };
      const m = metadata?.meetings[state.meetingId];
      meeting.consistent = !!m && m.assignment?.phase === "READY" && sql.phase === "ACTIVE" && matches(sql, ownerFor(state.clusterId, m));
    } catch (error) { meeting.sqlError = error instanceof Error ? error.message : "SQL_UNAVAILABLE"; meeting.consistent = false; }
    const runtimes = this.runtimes.map((r, i) => ({ name: `server-${i + 1}`, runtimeId: state.runtimeIds[i], incarnation: r.route?.incarnation ?? null, alive: r.process.alive,
      owner: !!meeting.owner && meeting.owner === state.runtimeIds[i] && meeting.ownerIncarnation === r.route?.incarnation,
      registeredRevision: metadata?.runtimes[state.runtimeIds[i]]?.revision ?? null }));
    const participants = await Promise.all([...this.participants].map(async ([pname, p]) => {
      try { const view = await this.participantView(pname, p.process); return { name: pname, alive: p.process.alive, connection: view.connection, cursor: view.cursor.seq, url: p.url, left: view.left }; }
      catch { return { name: pname, alive: p.process.alive, connection: "unavailable", url: p.url, left: false }; }
    }));
    const media = { status: this.mediaAddress && await this.mediaRunning() ? "listening" : "unavailable", address: this.mediaAddress };
    return { phase: this.phase, runId: this.runId, clusterId: state.clusterId, raft, consensus, discovery, meeting, runtimes, media, participants,
      database: { reachable: !meeting.sqlError }, recoveryError: this.failure, observedAt: new Date().toISOString() };
  }
  /** Recent stamped messages from component logs, paired by request ID. */
  async communication() {
    const sources: [string, string][] = [
      ...this.helpers.map((h, i) => [`consensus-${i + 1}`, h.process.logPath] as [string, string]),
      ...this.runtimes.map((r, i) => [`server-${i + 1}`, r.process.logPath] as [string, string]),
      ...this.discovery.map((d, i) => [`peer-${i + 1}`, d.process.logPath] as [string, string]),
      ...[...this.participants].map(([n, p]) => [n, p.process.logPath] as [string, string])];
    const records = (await Promise.all(sources.map(async ([source, path]) => parseRecords(source, await tailLines(path, source.startsWith("consensus") ? 160 * 1024 : 32 * 1024))))).flat();
    const messages = pairMessages(records);
    const lifecycle = records.filter(r => typeof r.line.event === "string" && !["send", "receive"].includes(r.line.event) && r.line.event !== "runtime.renewed")
      .map(r => ({ time: r.line.time, source: r.source, event: r.line.event, detail: r.line.connection ?? r.line.code ?? r.line.meetingId ?? "" }))
      .sort((a, b) => String(a.time).localeCompare(String(b.time))).slice(-40);
    const renewals = records.filter(r => r.line.event === "runtime.renewed").slice(-1).map(r => ({ source: r.source, time: r.line.time }));
    return { messages: feed(messages, 80), counts: countKinds(messages), lamport: lamportCheck(messages), lifecycle, lastRenewal: renewals[0] ?? null, observedAt: new Date().toISOString() };
  }
  /** Chord lookup traced hop by hop through real peers' route replies; routes around dead peers. */
  async traceLookup(start: number, namespace: "meeting" | "service", key: string) {
    const state = this.state!, names = this.names(), name = (id: string) => names.get(id) ?? id.slice(0, 8);
    const origin = this.discovery[start]; if (!origin?.process.alive) throw new Error("PEER_UNAVAILABLE");
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(key)) throw new Error("INVALID_LOOKUP_NAME");
    const ringKey = discoveryId(state.clusterId, namespace, key).toString(16).padStart(32, "0");
    const trace = await traceRoute((address, body) => this.discoveryCall(address, body), { address: origin.address, nodeId: origin.config.nodeId }, ringKey, namespace, key, name);
    return { key, namespace, ringKey, ...trace };
  }
  async sql(text: string) { if (!this.inspector) throw new Error("DATABASE_UNAVAILABLE"); return this.inspector.query(text); }
  private index(list: unknown[], value: unknown) {
    const i = Number(value) - 1; if (!Number.isInteger(i) || i < 0 || i >= list.length) throw new Error("UNKNOWN_TARGET"); return i;
  }
  /** Admin fault/recovery actions. Crashes use SIGKILL: no handoff or drain. */
  async adminAction(action: string, target?: string) {
    const started = performance.now();
    const label = target ? `${action} ${target}` : action;
    this.note("action", `Requested: ${label}`);
    try {
      const result = await this.runAdminAction(action, target);
      this.note("action", `Completed: ${label} (${Math.round(performance.now() - started)} ms)`);
      return result ?? { ok: true };
    } catch (error) { this.note("fault", `Failed: ${label}: ${error instanceof Error ? error.message : "ERROR"}`); throw error; }
  }
  private async kill(child: DemoChild) { if (!child.alive) throw new Error("ALREADY_STOPPED"); child.child.kill("SIGKILL"); await child.closed; await child.stop(false, true); }
  private async runAdminAction(action: string, target?: string): Promise<any> {
    if (this.phase !== "running") throw new Error("DEMO_NOT_RUNNING");
    switch (action) {
      case "crash-consensus": { const i = this.index(this.helpers, target); await this.kill(this.helpers[i].process); return; }
      case "restart-consensus": {
        const i = this.index(this.helpers, target); if (this.helpers[i].process.alive) throw new Error("ALREADY_RUNNING");
        await this.startHelper(i); return;
      }
      case "crash-peer": { const i = this.index(this.discovery, target); await this.kill(this.discovery[i].process); return; }
      case "restart-peer": {
        const i = this.index(this.discovery, target), d = this.discovery[i]; if (d.process.alive) throw new Error("ALREADY_RUNNING");
        const alive = this.discovery.filter(p => p.process.alive).map(p => p.address); if (!alive.length) throw new Error("NO_LIVE_BOOTSTRAP_PEER");
        const config = { ...d.config, initialize: undefined, bootstraps: alive.slice(0, 2) }; delete config.initialize;
        d.process = this.spawn(`peer-${i + 1}`, "scripts/discovery-peer.ts", "ZOOM_DISCOVERY_CONFIG", config);
        d.address = (await d.process.event("discovery.started")).address; return;
      }
      case "crash-server": {
        const i = this.index(this.runtimes, target);
        await this.kill(this.runtimes[i].process); return;
      }
      case "restart-server": {
        // A returning server gets a new incarnation and joins the spare pool; it
        // never regains ownership automatically. The SFU's caller list and the
        // clients' route lists are fixed at their start, so both are refreshed.
        const i = this.index(this.runtimes, target); if (this.runtimes[i].process.alive) throw new Error("ALREADY_RUNNING");
        await this.spawnRuntime(i);
        this.note("info", `server-${i + 1} registered with a new incarnation; refreshing SFU callers and client routes`);
        await this.startMedia();
        for (const name of people) {
          const p = this.participants.get(name); if (!p) continue;
          const view = await this.participantView(name, p.process).catch(() => undefined); if (view?.left) continue;
          if (!p.process.alive) this.recoveredCrashes.push(name + ": recovered after prior process exit; see logs");
          await p.process.stop(true, true); await this.startParticipant(name);
        }
        return this.waitReady();
      }
      case "crash-media": {
        if (!this.mediaOwned) throw new Error("ALREADY_STOPPED");
        await this.docker(["rm", "--force", this.mediaName], undefined, this.controllerAbort.signal); this.mediaOwned = false; return;
      }
      case "restart-media": { if (await this.mediaRunning()) throw new Error("ALREADY_RUNNING"); await this.startMedia(); return; }
      case "crash-client": {
        if (!(people as readonly string[]).includes(target ?? "")) throw new Error("UNKNOWN_TARGET");
        const p = this.participants.get(target!); if (!p) throw new Error("UNKNOWN_TARGET"); await this.kill(p.process); return;
      }
      case "restart-client": {
        if (!(people as readonly string[]).includes(target ?? "")) throw new Error("UNKNOWN_TARGET");
        const p = this.participants.get(target!); if (p?.process.alive) throw new Error("ALREADY_RUNNING");
        await this.startParticipant(target!); return;
      }
      default: throw new Error("UNKNOWN_ADMIN_ACTION");
    }
  }
  stop(): Promise<string[]> {
    return this.stopped ??= (async () => {
      this.phase = "stopping"; this.controllerAbort.abort(); await this.controllerDone?.catch(() => {});
      await this.observerDone?.catch(() => {});
      await this.inspector?.close().catch(() => {});
      const stop = async (name: string, child: DemoChild, graceful = true) => {
        try { const forced = await child.stop(graceful); if (forced && graceful) this.cleanup.push(name + ": forced shutdown; external media drain unconfirmed"); }
        catch { this.cleanup.push(name + ": shutdown failed; see logs"); }
      };
      await Promise.all([...this.participants].map(([name, p]) => stop(name, p.process)));
      await Promise.all(this.runtimes.map((r, i) => stop("runtime-" + i, r.process)));
      await Promise.all(this.discovery.map((d, i) => stop("discovery-" + i, d.process)));
      await Promise.all(this.helpers.map((h, i) => stop("helper-" + i, h.process, false)));
      if (this.mediaOwned) {
        try {
          const inspect = JSON.parse(await this.docker(["inspect", this.mediaName]))[0];
          if (inspect.Config?.Labels?.["org.zoomclone.demo"] !== this.state?.clusterId) throw new Error("MEDIA_CONTAINER_NOT_OWNED");
          await this.docker(["rm", "--force", this.mediaName]);
        } catch { this.cleanup.push("media: owned cleanup failed"); }
      }
      await this.pool?.end().catch(() => { this.cleanup.push("runtime pool close failed"); });
      await this.db?.close().catch(() => { this.cleanup.push("admin pool close failed"); });
      try { await this.storage?.stopAsync((args, env) => this.docker(args, env)); } catch { this.cleanup.push("storage stop failed; volume retained"); }
      this.phase = this.cleanup.length ? "cleanup-incomplete" : "stopped";
      await writeJSON(join(this.root, "last-stop.json"), { phase: this.phase, runId: this.runId, cleanupErrors: this.cleanup, observedAt: new Date().toISOString() });
      return this.cleanup;
    })();
  }
}
