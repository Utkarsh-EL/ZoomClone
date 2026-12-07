import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { DemoStack } from "./demo-stack.ts";
import { secret } from "./demo-state.ts";

/** Loopback admin dashboard. Static assets are public (no secrets); every
 * /api request needs the per-run bearer token from the URL fragment, an exact
 * Host and, for POSTs, a same-origin Origin. The browser never receives cluster,
 * database or media credentials. */
export const ADMIN_ACTIONS = ["crash-consensus", "restart-consensus", "crash-peer", "restart-peer", "crash-server", "restart-server",
  "crash-media", "restart-media", "crash-client", "restart-client"] as const;
const ASSETS: Record<string, [string, string]> = {
  "/": ["admin.html", "text/html; charset=utf-8"],
  "/admin.css": ["admin.css", "text/css; charset=utf-8"],
  "/admin.js": ["admin.js", "text/javascript; charset=utf-8"],
};

function body(request: IncomingMessage, limit = 8192): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0;
    request.on("data", (chunk: Buffer) => { size += chunk.length; if (size > limit) { reject(new Error("BODY_TOO_LARGE")); request.destroy(); } else chunks.push(chunk); });
    request.once("end", () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); } catch { reject(new Error("INVALID_JSON")); } });
    request.once("error", reject);
  });
}

export async function startAdminServer(stack: DemoStack, serialize: <T>(work: () => Promise<T>) => Promise<T>): Promise<{ server: Server; url: string; token: string; port: number }> {
  const token = secret(), expected = Buffer.from(`Bearer ${token}`);
  const server = createServer(async (request, response) => {
    const port = (server.address() as { port: number }).port, host = `127.0.0.1:${port}`, origin = `http://${host}`;
    const send = (status: number, value: unknown, type = "application/json") => {
      response.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'" });
      response.end(typeof value === "string" ? value : JSON.stringify(value));
    };
    try {
      if (request.headers.host !== host) return send(403, { error: "HOST_MISMATCH" });
      const url = new URL(request.url ?? "/", origin);
      const asset = ASSETS[url.pathname];
      if (asset && request.method === "GET") return send(200, await readFile(new URL("../client/" + asset[0], import.meta.url), "utf8"), asset[1]);
      if (!url.pathname.startsWith("/api/")) return send(404, { error: "NOT_FOUND" });
      const supplied = Buffer.from(request.headers.authorization ?? "");
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return send(403, { error: "UNAUTHORIZED" });
      if (request.method === "POST" && request.headers.origin !== origin) return send(403, { error: "ORIGIN_MISMATCH" });
      if (request.method === "GET" && url.pathname === "/api/overview") return send(200, await stack.overview());
      if (request.method === "GET" && url.pathname === "/api/communication") return send(200, await stack.communication());
      if (request.method === "GET" && url.pathname === "/api/timeline") return send(200, { entries: stack.timeline.since(Number(url.searchParams.get("after") ?? 0) || 0) });
      if (request.method !== "POST") return send(405, { error: "METHOD_NOT_ALLOWED" });
      const input = await body(request);
      if (url.pathname === "/api/action") {
        if (!(ADMIN_ACTIONS as readonly string[]).includes(input.action)) return send(400, { error: "UNKNOWN_ADMIN_ACTION" });
        const result = await serialize(() => stack.adminAction(input.action, input.target === undefined ? undefined : String(input.target)));
        return send(200, { ok: true, result: result && typeof result === "object" && "phase" in result ? { phase: (result as any).phase, ready: (result as any).ready } : null });
      }
      if (url.pathname === "/api/lookup") {
        const start = Number(input.from ?? 1) - 1, namespace = input.namespace === "service" ? "service" : "meeting";
        return send(200, await stack.traceLookup(start, namespace, String(input.name ?? "")));
      }
      if (url.pathname === "/api/sql") return send(200, await stack.sql(String(input.sql ?? "")));
      return send(404, { error: "NOT_FOUND" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "ADMIN_FAILED";
      if (!response.headersSent) send(400, { error: message.slice(0, 500) });
    }
  });
  server.maxConnections = 32; server.headersTimeout = 5000; server.requestTimeout = 200000;
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = (server.address() as { port: number }).port;
  return { server, port, token, url: `http://127.0.0.1:${port}/#${token}` };
}
