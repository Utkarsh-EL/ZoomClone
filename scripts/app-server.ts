import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFile, mkdir } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";
import { BackendStack } from "./backend-stack.ts";
import { DEFAULT_CONFIG, LIMITS, PRESETS, configHints, validateConfig } from "./backend-state.ts";
import { HELP, parseCommand } from "./command-console.ts";
import { secret } from "./demo-state.ts";

/** Loopback application server: administration is available before any
 * backend exists. Admin API needs the admin capability; each client home
 * needs only its own client capability and can only create/join for itself. */
const ASSETS: Record<string, [string, string]> = {
  "/": ["app.html", "text/html; charset=utf-8"], "/app.css": ["app.css", "text/css; charset=utf-8"], "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/home": ["home.html", "text/html; charset=utf-8"], "/home.js": ["home.js", "text/javascript; charset=utf-8"],
};
function body(request: IncomingMessage, limit = 16384): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0;
    request.on("data", (chunk: Buffer) => { size += chunk.length; if (size > limit) { reject(new Error("BODY_TOO_LARGE")); request.destroy(); } else chunks.push(chunk); });
    request.once("end", () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); } catch { reject(new Error("INVALID_JSON")); } });
    request.once("error", reject);
  });
}
const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

export class AppServer {
  readonly token = secret();
  stack?: BackendStack;
  private startOperation?: { id: string; promise: Promise<void> };
  private chain: Promise<unknown> = Promise.resolve();
  server!: Server; port = 0;
  readonly root: string;
  readonly onExit: () => void;
  constructor(root: string, onExit: () => void) { this.root = root; this.onExit = onExit; }
  get adminUrl() { return `http://127.0.0.1:${this.port}/#${this.token}`; }
  homeUrl(clientId: string) { const c = this.stack!.client(clientId); return `http://127.0.0.1:${this.port}/home#${c.id}.${c.capability}`; }
  private serialize<T>(work: () => Promise<T>): Promise<T> { const next = this.chain.then(work); this.chain = next.catch(() => {}); return next; }
  private running() { if (!this.stack || this.stack.phase !== "running") throw new Error("BACKEND_NOT_RUNNING"); return this.stack; }

  async listen() {
    this.server = createServer((request, response) => { void this.handle(request, response); });
    this.server.maxConnections = 64; this.server.headersTimeout = 5000; this.server.requestTimeout = 300000;
    await new Promise<void>((resolve, reject) => { this.server.once("error", reject); this.server.listen(0, "127.0.0.1", resolve); });
    this.port = (this.server.address() as { port: number }).port;
  }
  close() { this.server.closeAllConnections(); this.server.close(); }

  private async handle(request: IncomingMessage, response: import("node:http").ServerResponse) {
    const host = `127.0.0.1:${this.port}`, origin = `http://${host}`;
    const send = (status: number, value: unknown, type = "application/json") => {
      if (response.headersSent) return;
      response.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'" });
      response.end(typeof value === "string" ? value : JSON.stringify(value));
    };
    try {
      if (request.headers.host !== host) return send(403, { error: "HOST_MISMATCH" });
      if (request.headers.origin !== undefined && request.headers.origin !== origin) return send(403, { error: "ORIGIN_MISMATCH" });
      const url = new URL(request.url ?? "/", origin), asset = ASSETS[url.pathname];
      if (asset && request.method === "GET") return send(200, await readFile(new URL("../client/" + asset[0], import.meta.url), "utf8"), asset[1]);
      const auth = (request.headers.authorization ?? "").replace(/^Bearer /, "");
      if (url.pathname.startsWith("/client-api/")) return send(200, await this.clientApi(url.pathname.slice(12), request, auth));
      if (!url.pathname.startsWith("/api/")) return send(404, { error: "NOT_FOUND" });
      if (!same(auth, this.token)) return send(403, { error: "UNAUTHORIZED" });
      const path = url.pathname.slice(5);
      if (request.method === "GET") {
        if (path === "setup") return send(200, { presets: PRESETS, limits: LIMITS, defaults: DEFAULT_CONFIG, phase: this.stack?.phase ?? "setup" });
        if (path === "overview") return send(200, this.stack ? await this.stack.overview() : { phase: "setup" });
        if (path === "timeline") return send(200, { entries: this.stack?.timeline.since(Number(url.searchParams.get("after") ?? 0) || 0) ?? [] });
        if (path === "logs") return send(200, await this.running().logs(url.searchParams.get("source") ?? "all", Number(url.searchParams.get("limit") ?? 200) || 200));
        if (path === "communication") return send(200, await this.running().communication());
        if (path === "hints") return send(200, { hints: configHints(validateConfig(JSON.parse(url.searchParams.get("config") ?? "{}"))) });
        return send(404, { error: "NOT_FOUND" });
      }
      if (request.method !== "POST") return send(405, { error: "METHOD_NOT_ALLOWED" });
      const input = await body(request);
      if (path === "start") return send(200, await this.start(input));
      if (path === "stop") return send(200, await this.stop(input.exit === true));
      if (path === "node") return send(200, await this.serialize(() => this.node(input)));
      if (path === "meeting") return send(200, await this.serialize(() => this.meeting(input, "admin")));
      if (path === "client") return send(200, await this.serialize(() => this.client(input)));
      if (path === "console") return send(200, await this.console(String(input.command ?? "")));
      if (path === "sql") return send(200, await this.running().sql(String(input.sql ?? "")));
      if (path === "lookup") return send(200, await this.running().traceLookup(input.from ? String(input.from) : undefined, input.namespace === "meeting" ? "meeting" : "service", String(input.name ?? "")));
      return send(404, { error: "NOT_FOUND" });
    } catch (error) {
      send(400, { error: (error instanceof Error ? error.message : "FAILED").slice(0, 500) });
    }
  }

  /** A repeated or lost Start reply resolves the original operation ID. */
  async start(input: any) {
    const operationId = String(input.operationId ?? "");
    if (!/^[0-9a-f-]{36}$/.test(operationId)) throw new Error("OPERATION_ID_REQUIRED");
    if (this.startOperation) {
      if (this.startOperation.id !== operationId && this.stack && !["stopped"].includes(this.stack.phase)) throw new Error("BACKEND_ALREADY_STARTED");
      if (this.startOperation.id === operationId) return { operationId, runId: this.stack!.runId, phase: this.stack!.phase };
    }
    if (this.stack && this.stack.phase === "cleanup-incomplete") throw new Error("PREVIOUS_BACKEND_CLEANUP_INCOMPLETE_SEE_LOGS");
    const config = validateConfig(input.config);
    if (input.scenario !== undefined && input.scenario !== "demo") throw new Error("UNKNOWN_SCENARIO");
    const runId = randomUUID(), root = join(this.root, "runs", runId);
    await mkdir(root, { recursive: true, mode: 0o700 });
    this.stack = new BackendStack(root, runId);
    this.stack.homeUrlFor = id => this.homeUrl(id);
    const stack = this.stack;
    const promise = stack.start(config).catch(async () => { await stack.stop().catch(() => {}); stack.phase = "failed"; })
      // The course demo's meeting and clients go through the same serialized path as admin actions.
      .then(() => { if (input.scenario === "demo" && stack.phase === "running") return this.serialize(() => stack.demoScenario()).catch(() => {}); });
    this.startOperation = { id: operationId, promise };
    return { operationId, runId, phase: this.stack.phase };
  }
  async stop(exit = false) {
    const stack = this.stack;
    if (stack && !["stopped", "failed", "cleanup-incomplete"].includes(stack.phase)) { stack.cancel(); await this.startOperation?.promise.catch(() => {}); await this.chain.catch(() => {}); }
    const cleanupErrors = stack ? await stack.stop() : [];
    if (exit) setTimeout(() => this.onExit(), 50);
    return { phase: stack?.phase ?? "stopped", runId: stack?.runId ?? null, cleanupErrors };
  }
  private async node(input: any) {
    const stack = this.running();
    if (input.action === "add") return stack.addNode(input.role);
    if (input.action === "remove") return stack.removeNode(String(input.id));
    if (input.action === "crash") return stack.crashNode(String(input.id));
    if (input.action === "restart") return stack.restartNode(String(input.id));
    throw new Error("UNKNOWN_NODE_ACTION");
  }
  private async meeting(input: any, by: string) {
    const stack = this.running();
    if (input.action === "create") return stack.createMeeting(input.title, by);
    if (input.action === "close") return stack.closeMeeting(String(input.id));
    throw new Error("UNKNOWN_MEETING_ACTION");
  }
  private async client(input: any) {
    const stack = this.running();
    if (input.action === "create") { const c = await stack.createClient(input.name); return { id: c.id, name: c.name, homeUrl: this.homeUrl(c.id) }; }
    if (input.action === "home") return { homeUrl: this.homeUrl(String(input.id)) };
    if (input.action === "join") return stack.joinMeeting(String(input.id), String(input.code ?? ""), input.displayName);
    return stack.clientAction(String(input.id), String(input.action), input);
  }
  async console(command: string) {
    const op = parseCommand(command), stack = () => this.running();
    switch (op.kind) {
      case "help": return { output: HELP };
      case "status": {
        const o: any = await stack().overview();
        return { output: [`phase ${o.phase} · Raft leader ${o.raft.leader ?? "none"} term ${o.raft.term} · quorum ${o.raft.reachableVoters}/${o.raft.voters} (need ${o.raft.quorum})`,
          ...o.meetings.map((m: any) => `meeting ${m.code} "${m.title}" ${m.closed ? "closed" : m.consistent ? `serving on ${m.owner} gen ${m.generation}` : "recovering"} · ${m.members} joined`),
          ...o.clients.map((c: any) => `client ${c.name}: ${c.connection}${c.meeting ? ` in "${c.meeting}"` : ""}`)].join("\n") };
      }
      case "node":
        return { output: JSON.stringify(await this.serialize(() => this.node(op.action === "add" ? { action: "add", role: op.role } : { action: op.action, id: op.target }))) };
      case "meeting":
        return { output: JSON.stringify(await this.serialize(() => this.meeting(op.action === "create" ? { action: "create", title: op.title } : { action: "close", id: op.target }, "console"))) };
      case "client": {
        const input: any = op.action === "create" ? { action: "create", name: op.name } : { action: op.action, id: stack().client(op.target).id };
        if (op.action === "join") { input.code = op.code; input.displayName = op.displayName; }
        if (op.action === "send") input.message = op.message;
        return { output: JSON.stringify(await this.serialize(() => this.client(input))) };
      }
      case "lookup": { const t = await stack().traceLookup(op.from, op.namespace, op.name); return { output: [...t.hops.map((h: any) => `${h.peer} → ${h.owner ? `owner ${h.owner}` : h.next ?? h.result}`), `resolved at ${t.owner ?? "none"}`].join("\n") }; }
      case "sql": { const r = await stack().sql(op.query); return { output: [r.columns.join(" | "), ...r.rows.map((row: any) => r.columns.map((c: string) => typeof row[c] === "object" ? JSON.stringify(row[c]) : String(row[c])).join(" | "))].join("\n") }; }
    }
  }

  /** Client home: create/join for that client only. */
  private async clientApi(path: string, request: IncomingMessage, auth: string) {
    const [clientId, capability] = auth.split(".");
    const stack = this.running();
    const c = stack.state.clients.find(x => x.id === clientId);
    if (!c || !capability || !same(capability, c.capability)) throw new Error("UNAUTHORIZED");
    if (path === "state" && request.method === "GET") {
      const o: any = await stack.overview(), me = o.clients.find((x: any) => x.id === c.id);
      return { name: c.name, joined: me?.joined ?? false, meeting: me?.meeting ?? null, meetingCode: me?.meetingCode ?? null, url: me?.url ?? null, connection: me?.connection ?? null };
    }
    if (request.method !== "POST") throw new Error("METHOD_NOT_ALLOWED");
    const input = await body(request);
    if (path === "create") return this.serialize(async () => {
      const m = await stack.createMeeting(input.title, c.name);
      return { ...(await stack.joinMeeting(c.id, m.code, input.displayName ?? c.name)), code: m.code };
    });
    if (path === "join") return this.serialize(() => stack.joinMeeting(c.id, String(input.code ?? ""), input.displayName ?? c.name));
    throw new Error("NOT_FOUND");
  }
}
