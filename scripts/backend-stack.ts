import { randomUUID } from "node:crypto";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Database, createPool } from "../storage/database.ts";
import { MeetingStore } from "../storage/meeting-store.ts";
import { StorageInspector } from "../storage/inspector.ts";
import { HelperClient, type HelperStatus, type MetadataState, type Configuration } from "../coordination/helper-client.ts";
import { LeaderRoute } from "../coordination/helper-route.ts";
import { RecoveryController, matches, ownerFor } from "../coordination/recovery-controller.ts";
import { RemoteRuntime, availableRuntimes } from "../coordination/runtime-rpc.ts";
import { discoveryTransport } from "../coordination/discovery-rpc.ts";
import { discoveryId } from "../coordination/discovery-id.ts";
import { StorageLab } from "./storage-lab.ts";
import { DemoChild } from "./demo-child.ts";
import { helperPath, projectRoot } from "./coordinator-build.ts";
import { localPort } from "./local-port.ts";
import { until } from "./coordinator-lab.ts";
import { secret, writeJSON } from "./demo-state.ts";
import { boundedCommand } from "./bounded-command.ts";
import { ensureMediaImage } from "./media-image.ts";
import { prepareDemoJournal } from "./demo-journal.ts";
import { SessionJournal } from "../client/session-journal.ts";
import { existsSync } from "node:fs";
import { ConnectionDebounce, Timeline, countKinds, feed, lamportCheck, pairMessages, parseRecords, tailLines, traceRoute, type TimelineEntry } from "./admin-observer.ts";
import { DEMO_MEETING_TITLE, DEMO_PEOPLE } from "./backend-state.ts";
import { LIMITS, activeNodes, addNode, meetingCode, newState, saveState, validName, validTitle, validateConfig,
  type BackendConfig, type BackendState, type ClientRecord, type MeetingRecord, type NodeRecord, type NodeRole } from "./backend-state.ts";

type Runtime = { process: DemoChild; remote?: RemoteRuntime; route?: { runtimeId: string; incarnation: string; address: string; token: string } };
type Peer = { process: DemoChild; address: string; config: any };
type Helper = { process: DemoChild; client: HelperClient };
type Media = { container: string; control: string; running: boolean };
type ClientProc = { process: DemoChild; url: string; meetingId: string; revision: number };

/** A fresh, configurable backend: Raft consensus nodes, Chord discovery peers,
 * meeting servers, media nodes and PostgreSQL. Meetings and clients exist only
 * after explicit operations. Every lifecycle action goes through the same
 * Raft/SQL/media fences as the original demo. */
export class BackendStack {
  phase: "starting" | "running" | "stopping" | "stopped" | "failed" | "cleanup-incomplete" = "starting";
  progress: string[] = []; failure: string | null = null;
  state!: BackendState;
  readonly timeline = new Timeline(600);
  readonly root: string; readonly runId: string;
  private mediaImage = "";
  private storage?: StorageLab; private db?: Database; private pool?: ReturnType<typeof createPool>;
  store?: MeetingStore; private inspector?: StorageInspector; private runtimeURL = "";
  private helpers = new Map<string, Helper>();
  private peers = new Map<string, Peer>();
  private runtimes = new Map<string, Runtime>();
  private media = new Map<string, Media>();
  private clients = new Map<string, ClientProc>();
  private abort = new AbortController();
  private loops: Promise<void>[] = [];
  private cleanup: string[] = [];
  private meetingErrors = new Map<string, string>();
  private observed: any;
  private stopped?: Promise<string[]>;

  constructor(root: string, runId: string) { this.root = root; this.runId = runId; }
  private check() { this.abort.signal.throwIfAborted(); }
  private note(kind: TimelineEntry["kind"], text: string) { this.timeline.add({ time: new Date().toISOString(), kind, text }); }
  private step(text: string) { this.progress.push(text); this.note("info", text); }
  private save() { return saveState(this.root, this.state); }
  private docker(args: string[], env?: Record<string, string>) {
    const timeoutMs = args[0] === "build" ? 300000 : args[0] === "compose" && args.includes("up") ? 80000 : 15000;
    return boundedCommand("docker", args, { env, signal: this.abort.signal.aborted ? undefined : this.abort.signal, timeoutMs });
  }
  private spawn(name: string, script: string, key: string, config: object) {
    return new DemoChild(process.execPath, [script], { [key]: JSON.stringify(config), ZOOM_PARENT_LIFETIME: "stdin" }, join(this.root, "logs", `${name}.jsonl`));
  }
  node(id: string): NodeRecord { const n = this.state.nodes.find(n => n.id === id || n.name === id); if (!n) throw new Error("UNKNOWN_NODE"); return n; }
  private live(role: NodeRole) { return activeNodes(this.state, role); }

  // ---------------------------------------------------------------- startup
  async start(input: BackendConfig) {
    const config = validateConfig(input);
    try {
      await mkdir(join(this.root, "logs"), { recursive: true, mode: 0o700 });
      if ((await readdir(this.root)).some(f => f !== "logs")) throw new Error("RUN_DIRECTORY_NOT_EMPTY");
      this.step("Starting PostgreSQL (fresh volume for this run)");
      this.storage = new StorageLab();
      this.state = newState(this.runId, this.storage.clusterId, this.storage.root, config);
      await this.save();
      await this.storage.start({ run: (args, env) => this.docker(args, env) }); this.check();
      const probe = createPool(this.storage.url, 1);
      try { await until("PostgreSQL endpoint", async () => { this.check(); try { await probe.query("SELECT 1"); return true; } catch { return undefined; } }, 20000); }
      finally { await probe.end(); }
      this.db = await Database.open({ connectionString: this.storage.url, clusterId: this.state.clusterId, initialize: true });
      const role = await this.db.pool.query("SELECT format('ALTER ROLE zoom_runtime LOGIN PASSWORD %L', $1::text) AS sql", [this.state.runtimePassword]);
      await this.db.pool.query(role.rows[0].sql);
      const runtimeURL = new URL(this.storage.url); runtimeURL.username = "zoom_runtime"; runtimeURL.password = this.state.runtimePassword;
      this.runtimeURL = runtimeURL.href; this.pool = createPool(this.runtimeURL); this.store = new MeetingStore(this.db, this.pool);
      const inspectorPassword = secret();
      const inspectorRole = await this.db.pool.query("SELECT format('ALTER ROLE zoom_inspector LOGIN PASSWORD %L', $1::text) AS sql", [inspectorPassword]);
      await this.db.pool.query(inspectorRole.rows[0].sql);
      const inspectorURL = new URL(this.storage.url); inspectorURL.username = "zoom_inspector"; inspectorURL.password = inspectorPassword;
      this.inspector = new StorageInspector(inspectorURL.href, this.state.clusterId);

      this.step(`Starting ${config.consensusNodes} consensus node(s) (Raft voters, quorum ${Math.floor(config.consensusNodes / 2) + 1})`);
      for (let i = 0; i < config.consensusNodes; i++) {
        const n = addNode(this.state, "consensus", { address: `127.0.0.1:${await localPort()}` }); n.dataDir = join(this.root, n.name);
      }
      await this.save();
      const bootstrap = join(this.root, "bootstrap.json");
      await writeJSON(bootstrap, this.live("consensus").map(n => ({ id: n.id, address: n.address })));
      for (const n of this.live("consensus")) { this.check(); await this.startHelper(n, ["--new", "--bootstrap", bootstrap]); }
      await this.leader();

      this.step(`Starting ${config.discoveryPeers} discovery peer(s) (Chord ring)`);
      for (let i = 0; i < config.discoveryPeers; i++) { this.check(); const n = addNode(this.state, "discovery"); await this.save(); await this.startPeer(n, i === 0); }

      this.step(`Starting ${config.mediaServers} media server(s) (idle SFU nodes)`);
      await this.ensureMediaImage();
      for (let i = 0; i < config.mediaServers; i++) { this.check(); const n = addNode(this.state, "media"); await this.save(); await this.startMedia(n); }

      this.step(`Starting ${config.meetingServers} meeting server(s)`);
      for (let i = 0; i < config.meetingServers; i++) { this.check(); const n = addNode(this.state, "runtime"); await this.save(); await this.startRuntime(n); }

      this.loops.push(this.recoverLoop(), this.announceLoop(), this.observeLoop());
      this.phase = "running";
      this.step("Backend ready. It has no meetings or clients yet.");
    } catch (error) {
      this.failure = error instanceof Error ? error.message : "BACKEND_STARTUP_FAILED"; this.phase = "failed"; throw error;
    }
  }

  // ------------------------------------------------------------ node starts
  private helperClient(n: NodeRecord) {
    return new HelperClient({ clusterId: this.state.clusterId, nodeId: this.state.controllerId, helperId: n.id, address: n.address!, token: this.state.helperToken, timeoutMs: 1000 });
  }
  private async startHelper(n: NodeRecord, extra: string[] = []) {
    const args = ["--cluster", this.state.clusterId, "--id", n.id, "--listen", n.address!, "--data", n.dataDir!, ...extra];
    const process = new DemoChild(helperPath, args, { ZOOM_CLUSTER_TOKEN: this.state.helperToken }, join(this.root, "logs", `${n.name}.jsonl`));
    const existing = this.helpers.get(n.id);
    this.helpers.set(n.id, { process, client: existing?.client ?? this.helperClient(n) });
    await process.event("helper.started");
  }
  private helperRoutes() { return this.live("consensus").filter(n => n.status === "configured").map(n => ({ helperId: n.id, address: n.address! })); }
  /** Raft writes go only to a helper that just passed a leader read barrier.
   * A plain LeaderRoute sends writes to its first helper, which may be a follower. */
  async apply<T = { code: string; generation?: number; revision?: number }>(command: object): Promise<T> {
    let last: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      const leader = await this.leader();
      try { return await leader.call<T>("apply", { command: command as any }); }
      catch (error) { last = error; if (!/not the leader|leadership/i.test(String(error))) throw error; await delay(300); }
    }
    throw last;
  }
  route() {
    const clients = this.live("consensus").map(n => this.helpers.get(n.id)?.client).filter((c): c is HelperClient => !!c);
    return new LeaderRoute(clients.slice(0, 9));
  }
  async leader(timeout = 15000) {
    return until("Raft leader with a fresh read barrier", async () => {
      this.check();
      for (const n of this.live("consensus")) {
        const h = this.helpers.get(n.id); if (!h?.process.alive) continue;
        try { const s = await h.client.call<HelperStatus>("status"); if (s.role === "Leader") { await h.client.call("read"); return h.client; } } catch {}
      }
      return undefined;
    }, timeout);
  }
  private announcement() {
    return { namespace: "service" as const, name: "coordinators", generation: this.state.announcementGeneration, value: { helpers: this.helperRoutes() } };
  }
  private discoveryOptions() {
    const bootstraps = [...this.peers.values()].filter(p => p.process.alive).map(p => p.address).slice(0, 3);
    return { bootstraps, token: this.state.discoveryToken, timeoutMs: 2000 };
  }
  private async startPeer(n: NodeRecord, initialize = false) {
    const prior = this.peers.get(n.id)?.config;
    const bootstraps = this.discoveryOptions().bootstraps.filter(a => a !== n.address);
    const config: any = { clusterId: this.state.clusterId, nodeId: n.id, address: n.address ?? "127.0.0.1:0", token: this.state.discoveryToken,
      ...(initialize ? { initialize: true } : { bootstraps }), announcements: [this.announcement()] };
    if (!initialize && !bootstraps.length) throw new Error("NO_LIVE_DISCOVERY_PEER_TO_JOIN");
    const process = this.spawn(n.name, "scripts/discovery-peer.ts", "ZOOM_DISCOVERY_CONFIG", config);
    const peer = { process, address: n.address ?? "", config: prior ?? config }; this.peers.set(n.id, peer);
    peer.address = (await process.event("discovery.started")).address;
    if (!n.address) { n.address = peer.address; await this.save(); }
  }
  private async ensureMediaImage() {
    this.mediaImage = await ensureMediaImage(args => this.docker(args), () => this.step("Building the SFU image for this code version (several minutes, once per code change)"));
  }
  private mediaName(n: NodeRecord) { return `zoom-app-${this.runId.slice(0, 8)}-${n.name}`; }
  private async startMedia(n: NodeRecord) {
    if (!n.controlPort) { n.controlPort = await localPort(); n.mediaPort = await localPort(true); await this.save(); }
    const container = this.mediaName(n), control = `http://127.0.0.1:${n.controlPort}`;
    let prior: any;
    try { prior = JSON.parse(await this.docker(["inspect", container]))[0]; } catch (error) { if (!/no such/i.test(String(error))) throw error; }
    if (prior) { if (prior.Config?.Labels?.["org.zoomclone.app"] !== this.state.clusterId) throw new Error("MEDIA_CONTAINER_NOT_OWNED"); await this.docker(["rm", "--force", container]); }
    this.media.set(n.id, { container, control, running: true });
    await this.docker(["run", "--detach", "--name", container, "--label", `org.zoomclone.app=${this.state.clusterId}`,
      "--publish", `127.0.0.1:${n.controlPort}:8080/tcp`, "--publish", `127.0.0.1:${n.mediaPort}:${n.mediaPort}/udp`, "--publish", `127.0.0.1:${n.mediaPort}:${n.mediaPort}/tcp`,
      ...["MEDIA_CLUSTER_ID", "MEDIA_NODE_ID", "MEDIA_ADMIN_TOKEN", "MEDIA_PORT"].flatMap(k => ["--env", k]), this.mediaImage],
      { MEDIA_CLUSTER_ID: this.state.clusterId, MEDIA_NODE_ID: n.id, MEDIA_ADMIN_TOKEN: this.state.mediaAdminToken, MEDIA_PORT: String(n.mediaPort) });
    await until(`${n.name} admin endpoint`, async () => { try { await this.mediaAdmin(n.id, { op: "status" }); return true; } catch { return undefined; } }, 20000);
  }
  async mediaAdmin(nodeId: string, body: object): Promise<any> {
    const m = this.media.get(nodeId); if (!m) throw new Error("UNKNOWN_MEDIA_NODE");
    const response = await fetch(m.control + "/v1/admin", { method: "POST", redirect: "error", signal: AbortSignal.timeout(3000),
      headers: { Authorization: `Bearer ${this.state.mediaAdminToken}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const value = await response.json().catch(() => ({})) as any;
    if (!response.ok) throw new Error(value.error ?? "MEDIA_ADMIN_FAILED");
    return value;
  }
  private async startRuntime(n: NodeRecord) {
    const current = await this.route().call<MetadataState>("read");
    const process = this.spawn(n.name, "scripts/meeting-runtime.ts", "ZOOM_RUNTIME_CONFIG", {
      clusterId: this.state.clusterId, runtimeId: n.id, expectedRevision: current.runtimes[n.id]?.revision ?? 0,
      address: "127.0.0.1:0", token: this.state.runtimeToken, callers: [this.state.controllerId], helpers: this.helperRoutes(), helperToken: this.state.helperToken,
      discovery: this.discoveryOptions(), helperTimeoutMs: 800, connectionString: this.storage!.url, runtimeConnectionString: this.runtimeURL,
      participants: { address: "127.0.0.1:0", token: this.state.participantToken, timeoutMs: 10000 }, media: { routes: [] } });
    const runtime: Runtime = { process }; this.runtimes.set(n.id, runtime);
    const started = await process.event("runtime.started");
    runtime.route = { runtimeId: n.id, incarnation: started.incarnation, address: started.participantAddress, token: this.state.participantToken };
    runtime.remote = new RemoteRuntime({ clusterId: this.state.clusterId, runtimeId: n.id, incarnation: started.incarnation, address: started.address, token: this.state.runtimeToken,
      identity: { clusterId: this.state.clusterId, nodeId: this.state.controllerId, incarnation: this.runId }, timeoutMs: 1000 });
    await until(`${n.name} registration`, async () => await runtime.remote!.available() ? true : undefined);
    // Hot provisioning: every open meeting's room becomes usable on this incarnation.
    for (const m of this.state.meetings.filter(m => m.status === "open" || m.status === "creating")) await this.installRoute(n.id, m).catch(() => {});
  }
  private liveRuntimes() { return [...this.runtimes.entries()].filter(([id, r]) => r.process.alive && r.route && this.node(id).status !== "retired"); }
  private routesForClients() { return this.liveRuntimes().map(([, r]) => r.route!); }

  // ---------------------------------------------------------- media rooms
  private callers() { return this.liveRuntimes().map(([id, r]) => ({ nodeId: id, incarnation: r.route!.incarnation })); }
  private mediaRoute(m: MeetingRecord, runtimeName: string) {
    const node = this.node(m.mediaNodeId!), media = this.media.get(node.id)!;
    return { meetingId: m.id, address: media.control, nodeId: node.id, token: m.roomToken, observationPath: join(this.root, "media", `${runtimeName}-${m.id}.json`) };
  }
  private async installRoute(runtimeId: string, m: MeetingRecord) {
    if (!m.mediaNodeId) return;
    const r = this.runtimes.get(runtimeId); if (!r?.remote) return;
    await r.remote.installMediaRoute(this.mediaRoute(m, this.node(runtimeId).name));
  }
  private async createRoom(m: MeetingRecord) {
    const callers = this.callers(); if (!callers.length) throw new Error("NO_MEETING_SERVER");
    await this.mediaAdmin(m.mediaNodeId!, { op: "create-room", meetingId: m.id, token: m.roomToken, callers });
  }
  /** Caller incarnations changed (server added/restarted): refresh rooms and client routes. */
  private async refreshRoutes() {
    const callers = this.callers();
    for (const m of this.state.meetings.filter(m => m.status === "open" && m.mediaNodeId)) {
      if (!this.media.get(m.mediaNodeId!)?.running || !callers.length) continue;
      await this.mediaAdmin(m.mediaNodeId!, { op: "set-callers", meetingId: m.id, callers }).catch(e => this.note("fault", `Media caller refresh failed for ${m.title}: ${e.message}`));
    }
    const routes = this.routesForClients();
    if (!routes.length) return;
    for (const [id, c] of this.clients) if (c.process.alive) await c.process.request("routes", { routes }).catch(e => this.note("fault", `Route refresh failed for client ${this.client(id).name}: ${e.message}`));
  }
  private pickMediaNode() {
    const nodes = this.live("media").filter(n => this.media.get(n.id)?.running);
    if (!nodes.length) return null;
    const load = (n: NodeRecord) => this.state.meetings.filter(m => m.mediaNodeId === n.id && m.status !== "closed").length;
    return nodes.sort((a, b) => load(a) - load(b))[0];
  }

  // ---------------------------------------------------------------- loops
  private async recoverLoop() {
    const controllers = new Map<HelperClient, RecoveryController>();
    while (!this.abort.signal.aborted) {
      try {
        const client = await this.leader(3000);
        let worker = controllers.get(client);
        if (!worker) { worker = new RecoveryController(client, this.store!, { clusterId: this.state.clusterId, suspicionMs: 1500 }); controllers.set(client, worker); }
        const metadata = await client.call<MetadataState>("read");
        const available = await availableRuntimes(this.liveRuntimes().map(([, r]) => r.remote!));
        for (const meeting of Object.values(metadata.meetings).filter(m => !m.closed).sort((a, b) => a.id.localeCompare(b.id))) {
          if (this.abort.signal.aborted) break;
          try { await worker.tick(meeting.id, available); this.meetingErrors.delete(meeting.id); }
          catch (error) { this.meetingErrors.set(meeting.id, error instanceof Error ? error.message : "RECOVERY_FAILED"); }
        }
        this.failure = null;
      } catch (error) { if (!this.abort.signal.aborted) this.failure = error instanceof Error ? error.message : "RECOVERY_UNAVAILABLE"; }
      await delay(200, undefined, { signal: this.abort.signal }).catch(() => {});
    }
  }
  /** Coordinator routes are hints in the Chord ring. Membership changes publish
   * a higher generation; stale peers' older announcements cannot replace it. */
  private async announceLoop() {
    while (!this.abort.signal.aborted) {
      await this.publishCoordinators().catch(() => {});
      await delay(5000, undefined, { signal: this.abort.signal }).catch(() => {});
    }
  }
  private async discoveryCall(address: string, body: object) {
    const transport = discoveryTransport({ clusterId: this.state.clusterId, nodeId: this.state.controllerId, incarnation: this.runId }, this.state.discoveryToken);
    return transport(address, body, AbortSignal.timeout(1500)) as Promise<any>;
  }
  async publishCoordinators() {
    const hint = { generation: this.state.announcementGeneration, value: { helpers: this.helperRoutes() }, expiresAt: Date.now() + 30000 };
    const owner = await this.resolveOwner("service", "coordinators");
    await this.discoveryCall(owner.address, { operation: "put", namespace: "service", name: "coordinators", hint });
    const status = await this.discoveryCall(owner.address, { operation: "status" });
    for (const s of status.successors ?? []) await this.discoveryCall(s.address, { operation: "put", namespace: "service", name: "coordinators", hint }).catch(() => {});
  }
  private async resolveOwner(namespace: "service" | "meeting", name: string) {
    const trace = await this.traceLookup(undefined, namespace, name);
    if (!trace.ownerAddress) throw new Error("DISCOVERY_UNAVAILABLE");
    return { address: trace.ownerAddress };
  }
  private async observeLoop() {
    const debounce = new ConnectionDebounce();
    while (!this.abort.signal.aborted) {
      try {
        const next = debounce.apply(await this.overview());
        for (const e of diffBackend(this.observed, next)) this.timeline.add(e);
        this.observed = next;
      } catch {}
      await delay(800, undefined, { signal: this.abort.signal }).catch(() => {});
    }
  }

  // ------------------------------------------------------------- overview
  private names() {
    const names = new Map<string, string>([[this.state.controllerId, "supervisor"]]);
    for (const n of this.state.nodes) names.set(n.id, n.name);
    for (const c of this.state.clients) for (const s of c.sessions) if (s.participantId) names.set(s.participantId, c.name);
    return names;
  }
  async overview() {
    if (!this.state || this.phase !== "running" || !this.store) return { phase: this.phase, runId: this.runId, progress: this.progress, failure: this.failure, observedAt: new Date().toISOString() } as any;
    const names = this.names(), name = (id?: string | null) => (id && names.get(id)) ?? (id ? id.slice(0, 8) : null);
    let metadata: MetadataState | undefined, configuration: Configuration | undefined, raftError: string | null = null;
    try { metadata = await this.route().call<MetadataState>("read"); } catch (e) { raftError = e instanceof Error ? e.message : "RAFT_UNAVAILABLE"; }
    const consensus = await Promise.all(this.state.nodes.filter(n => n.role === "consensus").map(async n => {
      const h = this.helpers.get(n.id), base = { id: n.id, name: n.name, status: n.status, address: n.address, alive: !!h?.process.alive };
      if (!h?.process.alive) return { ...base, role: n.status === "retired" ? "Retired" : "Crashed" };
      try {
        const s = await h.client.call<HelperStatus>("status"); configuration ??= s.configuration;
        const member = s.configuration.servers.find(x => x.ID === n.id);
        return { ...base, role: s.role, term: Number(s.term), commit: s.commit, applied: s.applied, leader: name(s.leaderId), suffrage: member ? (member.Suffrage === 0 ? "Voter" : "Nonvoter") : "Not a member" };
      } catch { return { ...base, role: "Unreachable" }; }
    }));
    const leader = consensus.filter((c: any) => c.role === "Leader").sort((a: any, b: any) => b.term - a.term)[0] as any;
    const voters = configuration?.voters ?? this.live("consensus").length, quorum = configuration?.quorum ?? Math.floor(voters / 2) + 1;
    const reachableVoters = consensus.filter((c: any) => c.alive && c.suffrage === "Voter" && c.role !== "Unreachable").length;
    const raft = { leader: leader?.name ?? null, term: leader?.term ?? 0, voters, quorum, reachableVoters, hasQuorum: !!leader && reachableVoters >= quorum, configurationIndex: configuration?.index ?? null, error: raftError };
    const discovery = await Promise.all(this.state.nodes.filter(n => n.role === "discovery").map(async n => {
      const p = this.peers.get(n.id), base = { id: n.id, name: n.name, status: n.status, address: p?.address ?? n.address, alive: !!p?.process.alive };
      // A crashed peer keeps its last known ring position, so the diagram does not move it.
      if (!p?.process.alive) return { ...base, ringId: this.ringIds.get(n.id) ?? null };
      try {
        const s = await this.discoveryCall(p.address, { operation: "status" });
        this.ringIds.set(n.id, s.self.id);
        return { ...base, ringId: s.self.id, predecessor: name(s.predecessor?.nodeId), successors: (s.successors ?? []).map((x: any) => name(x.nodeId)), fingers: (s.fingers ?? []).map((x: any) => name(x.nodeId)).filter((x: any) => x !== n.name) };
      } catch { return { ...base, ringId: this.ringIds.get(n.id) ?? null, error: "UNREACHABLE" }; }
    }));
    const sql = new Map<string, any>();
    await Promise.all(this.state.meetings.map(async m => { try { sql.set(m.id, await this.store!.observe(m.id)); } catch {} }));
    const meetings = this.state.meetings.map(m => {
      const md = metadata?.meetings[m.id], a = md?.assignment, s = sql.get(m.id);
      const consistent = !!md && !!s && a?.phase === "READY" && s.phase === "ACTIVE" && matches(s, ownerFor(this.state.clusterId, md));
      const members = s ? Object.values(s.state.members as Record<string, any>).filter((x: any) => x.joined).length : 0;
      return { id: m.id, code: m.code, title: m.title, createdAt: m.createdAt, createdBy: m.createdBy, status: m.status, closed: !!md?.closed || s?.phase === "CLOSED",
        generation: md?.generation ?? null, assignmentPhase: a?.phase ?? null, owner: name(a?.runtimeId), sqlPhase: s?.phase ?? null, sqlGeneration: s ? Number(s.generation) : null,
        sqlOwner: name(s?.runtimeId), eventSeq: s?.watermark ?? 0, consistent, members, holder: name(s?.state?.holder?.participantId), queue: (s?.state?.queue ?? []).length,
        media: m.mediaNodeId ? name(m.mediaNodeId) : null, error: this.meetingErrors.get(m.id) ?? null };
    });
    const runtimes = this.state.nodes.filter(n => n.role === "runtime").map(n => {
      const r = this.runtimes.get(n.id), owned = meetings.filter(m => !m.closed && m.owner === n.name && m.consistent);
      return { id: n.id, name: n.name, status: n.status, alive: !!r?.process.alive, incarnation: r?.route?.incarnation ?? null,
        registeredRevision: metadata?.runtimes[n.id]?.revision ?? null, retired: !!metadata?.runtimes[n.id]?.retired, owned: owned.map(m => ({ title: m.title, generation: m.generation })) };
    });
    const media = await Promise.all(this.state.nodes.filter(n => n.role === "media").map(async n => {
      const m = this.media.get(n.id), base = { id: n.id, name: n.name, status: n.status, running: !!m?.running };
      if (!m?.running) return { ...base, reachable: false, rooms: [] };
      try { const s = await this.mediaAdmin(n.id, { op: "status" }); return { ...base, reachable: true, rooms: s.rooms.map((r: any) => ({ ...r, title: this.state.meetings.find(x => x.id === r.meetingId)?.title ?? r.meetingId.slice(0, 8) })) }; }
      catch { return { ...base, reachable: false, rooms: [] }; }
    }));
    const clients = await Promise.all(this.state.clients.map(async c => {
      const p = this.clients.get(c.id), session = c.sessions.at(-1), meeting = session && this.state.meetings.find(m => m.id === session.meetingId);
      let view: any;
      if (p?.process.alive) { try { view = await p.process.request("view", { limit: 1 }); } catch {} }
      return { id: c.id, name: c.name, alive: !!p?.process.alive, joined: !!session, meeting: meeting?.title ?? null, meetingCode: meeting?.code ?? null, displayName: session?.displayName ?? null,
        connection: p?.process.alive ? view?.connection ?? "starting" : session ? (this.sessionLeft(c, session) ? "left" : "stopped") : "not joined", cursor: view?.cursor?.seq ?? null,
        left: p?.process.alive ? !!view?.left : !!session && this.sessionLeft(c, session), url: p?.process.alive ? p.url : null, participantId: session?.participantId ?? null };
    }));
    let storage: any = { reachable: false };
    try { await this.inspector!.query("SELECT 1"); storage = { reachable: true }; } catch (e) { storage = { reachable: false, error: e instanceof Error ? e.message : "UNREACHABLE" }; }
    return { phase: this.phase, runId: this.runId, clusterId: this.state.clusterId, config: this.state.config, scenario: this.scenario, raft, consensus, discovery, runtimes, media, meetings, clients, storage,
      recoveryError: this.failure, progress: this.progress, observedAt: new Date().toISOString() };
  }

  // ----------------------------------------------------- meeting lifecycle
  async createMeeting(titleInput: unknown, createdBy = "admin") {
    const title = validTitle(titleInput);
    if (this.state.meetings.filter(m => m.status !== "closed").length >= 16) throw new Error("MEETING_CAPACITY_REACHED");
    const route = this.route(), metadata = await route.call<MetadataState>("read");
    const taken = new Set(Object.values(metadata.meetings).map(m => m.code));
    const mediaNode = this.pickMediaNode();
    const m: MeetingRecord = { id: randomUUID(), code: meetingCode(title, c => taken.has(c)), title, createdAt: new Date().toISOString(), createdBy,
      mediaNodeId: mediaNode?.id ?? null, roomToken: secret(), status: "creating" };
    // Persist the original IDs before reservation so a lost reply retries the same meeting.
    this.state.meetings.push(m); await this.save();
    const result = await this.apply({ id: m.id, kind: "reserve", meetingId: m.id, code: m.code });
    if (result.code !== "OK") { m.status = "closed"; await this.save(); throw new Error(result.code); }
    if (m.mediaNodeId) {
      await this.createRoom(m);
      for (const [id] of this.liveRuntimes()) await this.installRoute(id, m);
    }
    this.note("change", `Meeting "${title}" reserved in Raft as ${m.code}${mediaNode ? ` with a room on ${mediaNode.name}` : " (no media server available)"}`);
    const ready = await until(`meeting ${m.code} ready`, async () => {
      const o = (await this.overview()).meetings.find((x: any) => x.id === m.id);
      return o?.consistent ? o : undefined;
    }, 30000);
    m.status = "open"; await this.save();
    return { id: m.id, code: m.code, title: m.title, generation: ready.generation, owner: ready.owner };
  }
  async closeMeeting(idOrCode: string) {
    const m = this.meeting(idOrCode); if (m.status === "closed") return { closed: true };
    m.status = "closing"; await this.save();
    const route = this.route();
    const closed = await this.apply({ id: m.id.replace(/^.{8}/, "c105ed00"), kind: "close", meetingId: m.id });
    if (closed.code !== "OK") throw new Error(closed.code);
    // SQL terminal fence at a higher generation seals the last owner's writes.
    const md = (await route.call<MetadataState>("read")).meetings[m.id];
    const sql = await this.store!.observe(m.id).catch(() => undefined);
    if (sql && sql.phase !== "CLOSED") {
      const a = md.assignment;
      await this.store!.close({ clusterId: this.state.clusterId, meetingId: m.id, generation: Math.max(md.generation, Number(sql.generation)) + 1,
        runtimeId: a?.runtimeId ?? this.state.controllerId, incarnation: a?.incarnation ?? this.runId, attemptId: randomUUID() });
    }
    for (const [id, r] of this.liveRuntimes()) await r.remote!.removeMediaRoute(m.id).catch(() => { void id; });
    if (m.mediaNodeId && this.media.get(m.mediaNodeId)?.running) await this.mediaAdmin(m.mediaNodeId, { op: "remove-room", meetingId: m.id }).catch(() => {});
    // Clients of a closed meeting have nothing left to reconnect to: stop their
    // agents (journals and history stay on disk; the client can join another meeting).
    for (const [, c] of this.clients) if (c.meetingId === m.id && c.process.alive) await c.process.stop(true, true).catch(() => {});
    m.status = "closed"; await this.save();
    this.note("change", `Meeting "${m.title}" closed: Raft tombstone and SQL CLOSED fence; history retained`);
    return { closed: true };
  }
  meeting(idOrCode: string) {
    const m = this.state.meetings.find(m => m.id === idOrCode || m.code === idOrCode || m.title === idOrCode);
    if (!m) throw new Error("UNKNOWN_MEETING"); return m;
  }

  // ------------------------------------------------------ client lifecycle
  client(idOrName: string): ClientRecord {
    const c = this.state.clients.find(c => c.id === idOrName || c.name === idOrName); if (!c) throw new Error("UNKNOWN_CLIENT"); return c;
  }
  async createClient(nameInput: unknown) {
    const name = validName(nameInput);
    if (this.state.clients.length >= 32) throw new Error("CLIENT_CAPACITY_REACHED");
    if (this.state.clients.some(c => c.name.toLowerCase() === name.toLowerCase())) throw new Error("CLIENT_NAME_TAKEN");
    const c: ClientRecord = { id: randomUUID(), name, capability: secret(), createdAt: new Date().toISOString(), sessions: [] };
    this.state.clients.push(c); await this.save();
    this.note("change", `Client ${name} created`);
    return c;
  }
  /** Supplied by the application server: the private Client Home link handed to a client's meeting page. */
  homeUrlFor?: (clientId: string) => string;
  /** The course demo scenario (meeting + four clients) when the Start asked for it. */
  scenario: { kind: "demo"; status: "creating" | "ready" | "failed"; meetingId: string | null; error: string | null } | null = null;
  async demoScenario() {
    this.scenario = { kind: "demo", status: "creating", meetingId: null, error: null };
    try {
      this.step(`Course demo: creating "${DEMO_MEETING_TITLE}" and joining ${DEMO_PEOPLE.join(", ")}`);
      const meeting = await this.createMeeting(DEMO_MEETING_TITLE, "demo");
      this.scenario.meetingId = meeting.id;
      for (const name of DEMO_PEOPLE) {
        const client = this.state.clients.find(c => c.name === name) ?? await this.createClient(name);
        await this.joinMeeting(client.id, meeting.code, name);
      }
      this.scenario.status = "ready";
      this.step(`Course demo ready: meeting code ${meeting.code}`);
    } catch (error) {
      this.scenario.status = "failed"; this.scenario.error = error instanceof Error ? error.message : "DEMO_SCENARIO_FAILED";
      this.note("fault", `Course demo setup failed: ${this.scenario.error}`);
      throw error;
    }
  }
  private ringIds = new Map<string, string>();
  private sessionPath(c: ClientRecord, session: ClientRecord["sessions"][number]) { return join(this.root, "clients", `${c.id}-${session.revision}.sqlite`); }
  /** Whether this session's journal holds a durable leave. Checked only while its agent is stopped. */
  private sessionLeft(c: ClientRecord, session: ClientRecord["sessions"][number]) {
    if (session.left) return true;
    const path = this.sessionPath(c, session);
    if (this.clients.get(c.id)?.process.alive || !existsSync(path)) return false;
    try {
      const journal = SessionJournal.open(path, { clusterId: this.state.clusterId, meetingId: session.meetingId, name: session.displayName });
      try { session.left = journal.left; } finally { journal.close(); }
    } catch { return false; }
    return !!session.left;
  }
  async joinMeeting(clientId: string, code: string, displayNameInput: unknown) {
    const c = this.client(clientId), displayName = validName(displayNameInput ?? c.name);
    const metadata = await this.route().call<MetadataState>("read");
    const md = Object.values(metadata.meetings).find(m => m.code === String(code).trim().toLowerCase());
    if (!md) throw new Error("UNKNOWN_MEETING_CODE");
    if (md.closed) throw new Error("MEETING_CLOSED");
    const current = this.clients.get(c.id);
    if (current?.process.alive) {
      if (current.meetingId === md.id) return { url: current.url, meetingId: md.id };
      throw new Error("CLIENT_ALREADY_IN_A_MEETING_LEAVE_FIRST");
    }
    // A journal stays bound to one meeting/participant forever; another target gets a new revision.
    let session = c.sessions.at(-1);
    // After a durable leave the old journal is finished: rejoining the same meeting uses a new participant identity.
    if (session && session.meetingId === md.id && this.sessionLeft(c, session)) session = undefined;
    if (!session || session.meetingId !== md.id) {
      session = { meetingId: md.id, revision: c.sessions.length, participantId: null, displayName }; c.sessions.push(session); await this.save();
    }
    return this.startClient(c, session);
  }
  private async startClient(c: ClientRecord, session: ClientRecord["sessions"][number]) {
    const routes = this.routesForClients(); if (!routes.length) throw new Error("NO_MEETING_SERVER_AVAILABLE");
    await mkdir(join(this.root, "clients"), { recursive: true, mode: 0o700 });
    const sessionPath = this.sessionPath(c, session);
    const target = { clusterId: this.state.clusterId, meetingId: session.meetingId, name: session.displayName };
    const participantId = prepareDemoJournal(sessionPath, target, session.participantId);
    if (!session.participantId) { session.participantId = participantId; await this.save(); }
    const process = this.spawn(`client-${c.name.replace(/[^A-Za-z0-9-]/g, "_")}`, "scripts/participant-agent.ts", "ZOOM_PARTICIPANT_CONFIG", {
      sessionPath, target, helpers: this.helperRoutes(), helperToken: this.state.helperToken, discovery: this.discoveryOptions(),
      routes, helperTimeoutMs: 800, timeoutMs: 5000, intervalMs: 200, browser: { address: "127.0.0.1:0", ...(this.homeUrlFor ? { homeUrl: this.homeUrlFor(c.id) } : {}) }, media: { bundlePath: join(projectRoot, ".local", "media-lab.js") } });
    const record: ClientProc = { process, url: "", meetingId: session.meetingId, revision: session.revision }; this.clients.set(c.id, record);
    record.url = (await process.event("participant.started")).browser.url;
    this.note("change", `${c.name} joined ${this.meeting(session.meetingId).title} (journal revision ${session.revision})`);
    return { url: record.url, meetingId: session.meetingId };
  }
  async clientAction(idOrName: string, action: string, input: any = {}) {
    const c = this.client(idOrName), p = this.clients.get(c.id);
    switch (action) {
      case "stop": { if (!p?.process.alive) throw new Error("CLIENT_NOT_RUNNING"); const forced = await p.process.stop(true, true); return { stopped: true, forced }; }
      case "crash": { if (!p?.process.alive) throw new Error("CLIENT_NOT_RUNNING"); await this.kill(p.process); return { crashed: true }; }
      case "restart": {
        if (p?.process.alive) throw new Error("CLIENT_ALREADY_RUNNING");
        const session = c.sessions.at(-1); if (!session) throw new Error("CLIENT_HAS_NOT_JOINED");
        if (this.sessionLeft(c, session)) throw new Error("CLIENT_LEFT_THE_MEETING_JOIN_AGAIN");
        return this.startClient(c, session);
      }
      case "leave": {
        if (!p?.process.alive) throw new Error("CLIENT_NOT_RUNNING");
        return p.process.request("submit", { operation: { type: "leave" } });
      }
      case "send": {
        if (!p?.process.alive) throw new Error("CLIENT_NOT_RUNNING");
        const content = String(input.message ?? "").trim(); if (!content || content.length > 2000) throw new Error("MESSAGE_1_TO_2000_CHARACTERS");
        return p.process.request("submit", { operation: { type: "chat", content } });
      }
      case "view": { if (!p?.process.alive) throw new Error("CLIENT_NOT_RUNNING"); return p.process.request("view", { limit: 20 }); }
      case "remove": {
        if (p?.process.alive) await p.process.stop(true, true);
        this.clients.delete(c.id); this.state.clients = this.state.clients.filter(x => x.id !== c.id); await this.save();
        this.note("change", `Client ${c.name} removed (journal kept on disk)`); return { removed: true };
      }
      default: throw new Error("UNKNOWN_CLIENT_ACTION");
    }
  }

  // ------------------------------------------------------- node lifecycle
  private async kill(child: DemoChild) { if (!child.alive) throw new Error("ALREADY_STOPPED"); child.child.kill("SIGKILL"); await child.closed; await child.stop(false, true); }
  private capacity(role: NodeRole) { if (this.live(role).length >= LIMITS.liveMax) throw new Error(`AT_MOST_${LIMITS.liveMax}_${role.toUpperCase()}_NODES`); }
  async addNode(role: NodeRole) {
    this.capacity(role);
    if (role === "discovery") { const n = addNode(this.state, "discovery"); await this.save(); await this.startPeer(n); this.note("change", `${n.name} joined the Chord ring`); return n; }
    if (role === "media") { const n = addNode(this.state, "media"); await this.save(); await this.startMedia(n); this.note("change", `${n.name} started (idle; new meetings may use it)`); return n; }
    if (role === "runtime") {
      const n = addNode(this.state, "runtime"); await this.save(); await this.startRuntime(n); await this.refreshRoutes();
      this.note("change", `${n.name} registered in Raft and joined the spare pool`); return n;
    }
    // Consensus: start unbootstrapped, admit as nonvoter, catch up, then promote.
    const n = addNode(this.state, "consensus", { address: `127.0.0.1:${await localPort()}`, status: "adding" }); n.dataDir = join(this.root, n.name); await this.save();
    await this.startHelper(n, ["--new"]);
    const leader = await this.leader();
    let configuration = await leader.call<Configuration>("configuration");
    await leader.call("add-nonvoter", { nodeId: n.id, address: n.address, expectedIndex: configuration.index });
    this.note("info", `${n.name} admitted as a nonvoter; catching up from the leader's log`);
    configuration = await leader.call<Configuration>("configuration");
    await leader.call("promote", { nodeId: n.id, address: n.address, expectedIndex: configuration.index });
    n.status = "configured"; this.state.announcementGeneration++; await this.save();
    await this.publishCoordinators().catch(() => {});
    this.note("change", `${n.name} promoted to voter (${configuration.voters + 1} voters, quorum ${Math.floor((configuration.voters + 1) / 2) + 1})`);
    return n;
  }
  async removeNode(id: string) {
    const n = this.node(id); if (n.status === "retired") throw new Error("ALREADY_RETIRED");
    if (this.live(n.role).length <= 1) throw new Error(`CANNOT_REMOVE_LAST_${n.role.toUpperCase()}_NODE`);
    if (n.role === "consensus") {
      const leader = await this.leader();
      const configuration = await leader.call<Configuration>("configuration");
      const wasLeader = (await leader.call<HelperStatus>("status")).id === n.id;
      n.status = "draining"; await this.save();
      await leader.call("remove", { nodeId: n.id, expectedIndex: configuration.index });
      if (wasLeader) await until("new Raft leader after leader removal", async () => { for (const m of this.live("consensus")) { if (m.id === n.id) continue; const h = this.helpers.get(m.id); try { const s = await h!.client.call<HelperStatus>("status"); if (s.role === "Leader") return true; } catch {} } return undefined; }, 15000);
      const h = this.helpers.get(n.id); if (h?.process.alive) await h.process.stop(false, true);
      n.status = "retired"; this.state.announcementGeneration++; await this.save();
      await this.publishCoordinators().catch(() => {});
      this.note("change", `${n.name} removed from the Raft configuration and stopped`); return { retired: n.name };
    }
    if (n.role === "discovery") {
      const p = this.peers.get(n.id); n.status = "draining"; await this.save();
      // Hints are replicated on successors; republish ours after departure.
      if (p?.process.alive) await p.process.stop(true, true);
      n.status = "retired"; await this.save(); await this.publishCoordinators().catch(() => {});
      this.note("change", `${n.name} left the Chord ring`); return { retired: n.name };
    }
    if (n.role === "runtime") {
      const metadata = await this.route().call<MetadataState>("read"), registered = metadata.runtimes[n.id];
      if (!registered) throw new Error("RUNTIME_NOT_REGISTERED");
      const others = this.liveRuntimes().filter(([rid]) => rid !== n.id);
      if (!others.length) throw new Error("NO_OTHER_MEETING_SERVER_FOR_DRAIN");
      n.status = "draining"; await this.save();
      const result = await this.apply({ id: randomUUID(), kind: "retire", runtimeId: n.id, expectedRevision: registered.revision });
      if (result.code !== "OK") throw new Error(result.code);
      this.note("info", `${n.name} retired in Raft; its meetings move to other servers under higher generations`);
      await until(`${n.name} owns no meetings`, async () => {
        const md = await this.route().call<MetadataState>("read");
        const owned = Object.values(md.meetings).filter(m => !m.closed && m.assignment?.runtimeId === n.id);
        return owned.length === 0 && Object.values(md.meetings).filter(m => !m.closed).every(m => m.assignment?.phase === "READY") ? true : undefined;
      }, 30000);
      const r = this.runtimes.get(n.id); if (r?.process.alive) await r.process.stop(true, true);
      n.status = "retired"; await this.save(); await this.refreshRoutes();
      this.note("change", `${n.name} drained and stopped`); return { retired: n.name };
    }
    // Media: move each room to another running media node, then stop this one.
    const target = this.live("media").find(x => x.id !== n.id && this.media.get(x.id)?.running);
    if (!target) throw new Error("NO_OTHER_MEDIA_SERVER_FOR_DRAIN");
    n.status = "draining"; await this.save();
    for (const m of this.state.meetings.filter(m => m.mediaNodeId === n.id && m.status !== "closed")) {
      m.mediaNodeId = target.id; m.roomToken = secret(); await this.save();
      await this.createRoom(m);
      for (const [rid, r] of this.liveRuntimes()) { await r.remote!.removeMediaRoute(m.id).catch(() => {}); await this.installRoute(rid, m); }
      if (this.media.get(n.id)?.running) await this.mediaAdmin(n.id, { op: "remove-room", meetingId: m.id }).catch(() => {});
      this.note("change", `Media for "${m.title}" moved ${n.name} → ${target.name}; browsers rebuild their transports`);
    }
    await this.stopMedia(n); n.status = "retired"; await this.save();
    this.note("change", `${n.name} drained and stopped`); return { retired: n.name };
  }
  private async stopMedia(n: NodeRecord) {
    const m = this.media.get(n.id); if (!m?.running) return;
    const inspect = JSON.parse(await this.docker(["inspect", m.container]))[0];
    if (inspect.Config?.Labels?.["org.zoomclone.app"] !== this.state.clusterId) throw new Error("MEDIA_CONTAINER_NOT_OWNED");
    await this.docker(["rm", "--force", m.container]); m.running = false;
  }
  async crashNode(id: string) {
    const n = this.node(id); if (n.status === "retired") throw new Error("NODE_RETIRED");
    if (n.role === "consensus") { const h = this.helpers.get(n.id); if (!h) throw new Error("UNKNOWN_NODE"); await this.kill(h.process); }
    else if (n.role === "discovery") { const p = this.peers.get(n.id); if (!p) throw new Error("UNKNOWN_NODE"); await this.kill(p.process); }
    else if (n.role === "runtime") { const r = this.runtimes.get(n.id); if (!r) throw new Error("UNKNOWN_NODE"); await this.kill(r.process); }
    else await this.stopMedia(n);
    this.note("fault", `${n.name} crashed (SIGKILL / container removed, no drain)`);
    return { crashed: n.name };
  }
  async restartNode(id: string) {
    const n = this.node(id); if (n.status === "retired") throw new Error("NODE_RETIRED");
    if (n.role === "consensus") { if (this.helpers.get(n.id)?.process.alive) throw new Error("ALREADY_RUNNING"); await this.startHelper(n); }
    else if (n.role === "discovery") { if (this.peers.get(n.id)?.process.alive) throw new Error("ALREADY_RUNNING"); await this.startPeer(n); }
    else if (n.role === "runtime") { if (this.runtimes.get(n.id)?.process.alive) throw new Error("ALREADY_RUNNING"); await this.startRuntime(n); await this.refreshRoutes(); }
    else {
      if (this.media.get(n.id)?.running) throw new Error("ALREADY_RUNNING");
      await this.startMedia(n);
      // Fresh SFU epoch: rebuild this node's rooms with their saved capabilities.
      for (const m of this.state.meetings.filter(m => m.mediaNodeId === n.id && m.status === "open")) await this.createRoom(m);
    }
    this.note("recovery", `${n.name} restarted${n.role === "runtime" ? " with a new incarnation (spare; never reclaims ownership automatically)" : ""}`);
    return { restarted: n.name };
  }

  // ------------------------------------------------------- observability
  async traceLookup(fromId: string | undefined, namespace: "meeting" | "service", key: string) {
    const names = this.names(), name = (id: string) => names.get(id) ?? id.slice(0, 8);
    const peers = this.state.nodes.filter(n => n.role === "discovery" && this.peers.get(n.id)?.process.alive);
    const origin = fromId ? peers.find(n => n.id === fromId || n.name === fromId) : peers[0];
    if (!origin) throw new Error("PEER_UNAVAILABLE");
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(key)) throw new Error("INVALID_LOOKUP_NAME");
    const ringKey = discoveryId(this.state.clusterId, namespace, key).toString(16).padStart(32, "0");
    // Routes around peers that do not answer, like DiscoveryNode.find (see traceRoute).
    const trace = await traceRoute((address, body) => this.discoveryCall(address, body), { address: this.peers.get(origin.id)!.address, nodeId: origin.id }, ringKey, namespace, key, name);
    return { key, namespace, ringKey, ...trace };
  }
  async sql(text: string) { if (!this.inspector) throw new Error("DATABASE_UNAVAILABLE"); return this.inspector.query(text); }
  logSources() {
    return [...this.state.nodes.map(n => n.name), ...this.state.clients.map(c => `client-${c.name.replace(/[^A-Za-z0-9-]/g, "_")}`)];
  }
  /** Bounded, normalized log page. Secrets and capability URLs are redacted. */
  async logs(source: string | undefined, limit = 200) {
    const all = this.logSources(), sources = source && source !== "all" ? all.filter(s => s === source) : all;
    if (source && source !== "all" && source !== "supervisor" && !sources.length) throw new Error("UNKNOWN_LOG_SOURCE");
    const records = (await Promise.all(sources.map(async s => parseRecords(s, await tailLines(join(this.root, "logs", `${s}.jsonl`), 48 * 1024))))).flat();
    // Renewals arrive twice a second per meeting: keep only the latest per meeting and source.
    const lastRenewal = new Map<string, unknown>();
    for (const r of records) if (r.line.event === "runtime.renewed") lastRenewal.set(r.source + r.line.meetingId, r);
    const rows = records.filter(r => !(r.line.event === "send" || r.line.event === "receive") || (source && source !== "all"))
      .filter(r => r.line.event !== "runtime.renewed" || lastRenewal.get(r.source + r.line.meetingId) === r)
      .map(r => ({ time: r.line.time ?? null, lamport: r.line.lamport ?? null, source: r.source, event: r.line.event ?? (r.line.id ? "reply" : "record"),
        detail: redact(JSON.stringify(Object.fromEntries(Object.entries(r.line).filter(([k]) => !["time", "lamport", "event", "clusterId", "incarnation", "nodeId"].includes(k))))).slice(0, 300) }))
      .filter(r => r.time).sort((a, b) => String(a.time).localeCompare(String(b.time)));
    const supervisor = this.timeline.since().map(e => ({ time: e.time, lamport: null, source: "supervisor", event: e.kind, detail: e.text }));
    const merged = (source && source !== "all" && source !== "supervisor" ? rows : [...rows, ...supervisor]).sort((a, b) => String(a.time).localeCompare(String(b.time)));
    return { rows: merged.slice(-Math.min(Math.max(1, limit), 1000)), truncated: merged.length > limit, sources: ["all", "supervisor", ...all] };
  }
  async communication() {
    const sources = this.state.nodes.filter(n => n.role === "consensus").map(n => n.name);
    const records = (await Promise.all(sources.map(async s => parseRecords(s, await tailLines(join(this.root, "logs", `${s}.jsonl`), 160 * 1024))))).flat();
    const messages = pairMessages(records);
    return { messages: feed(messages, 60), counts: countKinds(messages), lamport: lamportCheck(messages) };
  }

  // ----------------------------------------------------------------- stop
  cancel() { this.abort.abort(); }
  stop(): Promise<string[]> {
    return this.stopped ??= (async () => {
      this.phase = "stopping"; this.abort.abort(); await Promise.allSettled(this.loops);
      const stop = async (name: string, child: DemoChild, graceful = true) => {
        try { const forced = await child.stop(graceful, true); if (forced && graceful) this.cleanup.push(name + ": forced shutdown"); }
        catch { this.cleanup.push(name + ": shutdown failed; see logs"); }
      };
      await Promise.all([...this.clients].map(([id, c]) => stop("client " + id.slice(0, 8), c.process)));
      await Promise.all([...this.runtimes].map(([id, r]) => stop(this.node(id).name, r.process)));
      await Promise.all([...this.peers].map(([id, p]) => stop(this.node(id).name, p.process)));
      await Promise.all([...this.helpers].map(([id, h]) => stop(this.node(id).name, h.process, false)));
      for (const n of this.state?.nodes.filter(n => n.role === "media") ?? []) { try { await this.stopMedia(n); } catch { this.cleanup.push(n.name + ": owned media cleanup failed"); } }
      await this.inspector?.close().catch(() => {});
      await this.pool?.end().catch(() => { this.cleanup.push("runtime pool close failed"); });
      await this.db?.close().catch(() => { this.cleanup.push("admin pool close failed"); });
      try { await this.storage?.stopAsync((args, env) => boundedCommand("docker", args, { env, timeoutMs: 60000 })); } catch { this.cleanup.push("storage stop failed; volume retained"); }
      this.phase = this.cleanup.length ? "cleanup-incomplete" : "stopped";
      if (this.state) await this.save().catch(() => {});
      await writeJSON(join(this.root, "last-stop.json"), { phase: this.phase, runId: this.runId, cleanupErrors: this.cleanup, observedAt: new Date().toISOString() }).catch(() => {});
      return this.cleanup;
    })();
  }
}

export function redact(text: string): string {
  return text.replace(/[a-f0-9]{64}/gi, "[redacted]").replace(/#[A-Za-z0-9_-]{32,}/g, "#[redacted]").replace(/postgresql:\/\/[^"\s]+/g, "postgresql://[redacted]");
}

/** Snapshot diff for the multi-node, multi-meeting backend. */
export function diffBackend(prev: any, next: any): TimelineEntry[] {
  if (!prev || !next?.raft) return [];
  const out: TimelineEntry[] = [], time = new Date().toISOString(), push = (kind: TimelineEntry["kind"], text: string) => out.push({ time, kind, text });
  const by = (list: any[] = []) => new Map(list.map(x => [x.id, x]));
  for (const group of ["consensus", "discovery", "runtimes", "clients"]) {
    const before = by(prev[group]);
    for (const now of next[group] ?? []) {
      const was = before.get(now.id); if (!was) continue;
      if (was.alive && !now.alive && now.status !== "retired") push("fault", `${now.name} stopped responding`);
      if (!was.alive && now.alive) push("recovery", `${now.name} is running`);
      if (group === "clients" && now.alive && was.connection !== now.connection && was.alive) push(now.connection === "connected" ? "recovery" : "change", `${now.name}: ${was.connection} → ${now.connection}`);
    }
  }
  if (prev.raft.leader !== next.raft.leader) push(next.raft.leader ? "recovery" : "fault", next.raft.leader ? `Raft leader is ${next.raft.leader} (term ${next.raft.term})` : `No Raft leader (was ${prev.raft.leader}); election in progress`);
  const pq = prev.raft.reachableVoters >= prev.raft.quorum, nq = next.raft.reachableVoters >= next.raft.quorum;
  if (pq !== nq) push(nq ? "recovery" : "fault", `Raft quorum ${nq ? "restored" : "lost"}: ${next.raft.reachableVoters}/${next.raft.voters} voters reachable, need ${next.raft.quorum}`);
  if (prev.raft.voters !== next.raft.voters) push("change", `Raft voters ${prev.raft.voters} → ${next.raft.voters} (quorum ${next.raft.quorum})`);
  const meetings = by(prev.meetings);
  for (const m of next.meetings ?? []) {
    const was = meetings.get(m.id); if (!was) continue;
    if (was.generation && m.generation && was.generation !== m.generation) push("change", `"${m.title}": ownership generation ${was.generation} → ${m.generation} (${m.owner})`);
    if (was.consistent !== m.consistent && !m.closed) push(m.consistent ? "recovery" : "fault", `"${m.title}": ${m.consistent ? `serving on ${m.owner}` : "paused while ownership recovers"}`);
  }
  return out;
}
