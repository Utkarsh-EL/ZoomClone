import { open } from "node:fs/promises";

/** Pure helpers behind the admin dashboard: log tails, message pairing and
 * snapshot diffs. Observations only; nothing here grants authority. */

export async function tailLines(path: string, maxBytes = 96 * 1024): Promise<string[]> {
  let handle;
  try { handle = await open(path, "r"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - maxBytes), length = size - start;
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    const lines = buffer.toString("utf8").split("\n");
    if (start > 0) lines.shift(); // first line may be partial
    return lines.filter(Boolean);
  } finally { await handle.close(); }
}

export interface LogRecord { source: string; line: any }
export function parseRecords(source: string, lines: string[]): LogRecord[] {
  const records: LogRecord[] = [];
  for (const text of lines) { try { const line = JSON.parse(text); if (line && typeof line === "object") records.push({ source, line }); } catch { /* non-JSON diagnostics */ } }
  return records;
}

export interface Message { time: string; from: string; to: string; kind: string; sendLamport: number | null; receiveLamport: number | null; requestId: string }

/** Pairs stamped send/receive records by request ID across component logs.
 * Requests whose sender does not write a message log (supervisor, runtimes)
 * appear with from="client". */
export function pairMessages(records: LogRecord[]): Message[] {
  const sends = new Map<string, LogRecord>(), receives = new Map<string, LogRecord>();
  for (const r of records) {
    const { event, requestId, kind } = r.line;
    if (typeof requestId !== "string" || typeof kind !== "string") continue;
    const key = requestId + "|" + kind;
    if (event === "send") sends.set(key, r); else if (event === "receive") receives.set(key, r);
  }
  const messages: Message[] = [];
  for (const [key, receive] of receives) {
    const send = sends.get(key);
    messages.push({ time: receive.line.time, from: send?.source ?? (receive.line.kind.endsWith(".reply") ? "?" : "client"), to: receive.source,
      kind: receive.line.kind, sendLamport: send ? Number(send.line.lamport) : Number(receive.line.remoteLamport ?? NaN) || null,
      receiveLamport: Number(receive.line.lamport), requestId: receive.line.requestId });
  }
  for (const [key, send] of sends) if (!receives.has(key)) {
    messages.push({ time: send.line.time, from: send.source, to: send.line.kind.endsWith(".reply") ? "client" : "?", kind: send.line.kind,
      sendLamport: Number(send.line.lamport), receiveLamport: null, requestId: send.line.requestId });
  }
  return messages.sort((a, b) => String(a.time).localeCompare(String(b.time)));
}

/** Lamport receive rule check: every paired receive is numbered after its send. */
export function lamportCheck(messages: Message[]) {
  let checked = 0, violations = 0;
  for (const m of messages) {
    if (m.sendLamport === null || m.receiveLamport === null || m.from === "client" || m.from === "?") continue;
    checked++; if (!(m.receiveLamport > m.sendLamport)) violations++;
  }
  return { checked, violations };
}

export function countKinds(messages: Message[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const m of messages) counts[m.kind] = (counts[m.kind] ?? 0) + 1;
  return counts;
}

/** Keeps the feed readable: every non-heartbeat message, plus a few appends. */
export function feed(messages: Message[], limit = 60): Message[] {
  const interesting = messages.filter(m => !m.kind.startsWith("raft.append"));
  const appends = messages.filter(m => m.kind.startsWith("raft.append")).slice(-8);
  return [...interesting.slice(-limit), ...appends].sort((a, b) => String(a.time).localeCompare(String(b.time))).slice(-limit);
}

export interface TimelineEntry { time: string; kind: "fault" | "recovery" | "change" | "action" | "info"; text: string }

/** Turns two consecutive overview snapshots into human-readable events. */
export function diffOverview(prev: any, next: any, time = new Date().toISOString()): TimelineEntry[] {
  if (!prev) return [];
  const out: TimelineEntry[] = [];
  const push = (kind: TimelineEntry["kind"], text: string) => out.push({ time, kind, text });
  const byName = (list: any[] = []) => new Map(list.map(x => [x.name, x]));
  for (const group of ["consensus", "discovery", "runtimes", "participants"] as const) {
    const before = byName(prev[group]), after = byName(next[group]);
    for (const [name, now] of after) {
      const was = before.get(name); if (!was) continue;
      if (was.alive && !now.alive) push("fault", `${name} stopped responding (process exited)`);
      if (!was.alive && now.alive) push("recovery", `${name} is running again`);
      if (group === "participants" && was.connection !== now.connection) push(now.connection === "connected" ? "recovery" : "change", `${name}: ${was.connection} → ${now.connection}`);
    }
  }
  const pl = prev.raft ?? {}, nl = next.raft ?? {};
  if (pl.leader !== nl.leader || (nl.leader && pl.term !== nl.term)) {
    if (nl.leader) push("recovery", `Raft leader is ${nl.leader} (term ${nl.term})${pl.leader && pl.leader !== nl.leader ? `, previously ${pl.leader}` : ""}`);
    else push("fault", nl.reachableVoters >= nl.quorum
      ? `No Raft leader${pl.leader ? ` (${pl.leader} lost)` : ""}: election in progress among ${nl.reachableVoters}/${nl.voters} voters`
      : `No Raft leader${pl.leader ? ` (${pl.leader} lost)` : ""}`);
  }
  const pq = pl.reachableVoters >= pl.quorum, nq = nl.reachableVoters >= nl.quorum;
  if (pq !== nq) push(nq ? "recovery" : "fault", nq
    ? `Raft quorum restored: ${nl.reachableVoters}/${nl.voters} voters reachable (need ${nl.quorum})`
    : `Raft quorum lost: ${nl.reachableVoters}/${nl.voters} voters reachable (need ${nl.quorum}); no assignment, takeover or renewal can commit`);
  const pm = { ...prev.meeting }, nm = { ...next.meeting };
  // A failed read is "unknown", not a change; compare only observed values.
  if (pm.raftError || nm.raftError) { pm.generation = nm.generation = pm.assignmentPhase = nm.assignmentPhase = undefined; }
  if (pm.sqlError || nm.sqlError) { pm.sqlPhase = nm.sqlPhase = undefined; }
  if (pm.generation !== nm.generation && nm.generation && pm.generation) push("change", `Meeting ownership generation ${pm.generation ?? 0} → ${nm.generation}; Raft assigned ${nm.ownerName ?? "?"}`);
  if (pm.assignmentPhase !== nm.assignmentPhase && nm.assignmentPhase && pm.assignmentPhase) push(nm.assignmentPhase === "READY" ? "recovery" : "change", `Raft assignment phase: ${pm.assignmentPhase ?? "none"} → ${nm.assignmentPhase}`);
  if (pm.sqlPhase !== nm.sqlPhase && nm.sqlPhase && pm.sqlPhase) push(nm.sqlPhase === "ACTIVE" ? "recovery" : "change", `PostgreSQL owner fence: ${pm.sqlPhase ?? "?"} → ${nm.sqlPhase} (generation ${nm.sqlGeneration})`);
  if (pm.consistent !== nm.consistent && nm.consistent !== undefined) push(nm.consistent ? "recovery" : "fault", nm.consistent
    ? "Raft READY assignment and SQL ACTIVE fence agree: meeting is serving"
    : "Raft assignment and SQL fence disagree or are not ready: meeting commands pause");
  if (prev.media?.status !== next.media?.status) push(next.media?.status === "listening" ? "recovery" : "fault", `Media SFU: ${prev.media?.status} → ${next.media?.status}`);
  return out;
}

/** Brief NOT_READY flickers during renewal are normal; only report a client
 * connection state after it is seen in two consecutive observations. */
export class ConnectionDebounce {
  private stable = new Map<string, string>();
  private pending = new Map<string, string>();
  apply(snapshot: any) {
    const copy = structuredClone(snapshot);
    for (const p of copy.participants ?? []) {
      const current = this.stable.get(p.name);
      if (current === undefined || !p.alive) { this.stable.set(p.name, p.connection); continue; }
      if (p.connection === current) { this.pending.delete(p.name); continue; }
      if (this.pending.get(p.name) === p.connection) { this.stable.set(p.name, p.connection); this.pending.delete(p.name); continue; }
      this.pending.set(p.name, p.connection); p.connection = current;
    }
    return copy;
  }
}

/** Bounded in-memory ring buffer. */
export class Timeline {
  private entries: (TimelineEntry & { seq: number })[] = [];
  private seq = 0;
  private readonly limit: number;
  constructor(limit = 400) { this.limit = limit; }
  add(entry: TimelineEntry) { this.entries.push({ ...entry, seq: ++this.seq }); if (this.entries.length > this.limit) this.entries.shift(); }
  since(seq = 0) { return this.entries.filter(e => e.seq > seq); }
}
