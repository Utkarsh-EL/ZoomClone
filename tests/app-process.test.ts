import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
/** Real processes, PostgreSQL and SFU nodes. Admin-first fresh backend with
 * non-default counts, two concurrent meetings (admin and client home), live
 * membership changes, takeover, drains, close and a fresh second launch. */
test("application: fresh backend, concurrent meetings, live membership, failover, drains, close and fresh relaunch", { timeout: 600000 }, async () => {
  const root = join(process.cwd(), ".local", "app-rehearsals", randomUUID());
  const env = { ...process.env, ZOOM_APP_ROOT: root };
  const cli = async (...args: string[]) => JSON.parse((await run(process.execPath, ["scripts/app.ts", ...args, "--json", "--no-open"], { env, timeout: 400000, maxBuffer: 4 * 1024 * 1024 })).stdout.trim());
  try {
    const idle = await cli("start");
    assert.equal(idle.phase, "setup", "administration opens before any backend exists");
    const control = JSON.parse(await readFile(join(root, "control.json"), "utf8")), origin = `http://127.0.0.1:${control.port}`;
    const api = async (path: string, body?: object, auth = control.token) => {
      const response = await fetch(origin + "/api/" + path, { method: body ? "POST" : "GET", headers: { Authorization: "Bearer " + auth, "Content-Type": "application/json", ...(body ? { Origin: origin } : {}) }, body: body && JSON.stringify(body) });
      const value = await response.json() as any; if (!response.ok) throw new Error(value.error); return value;
    };
    const until = async <T>(what: string, check: (o: any) => T | undefined, ms = 40000): Promise<T> => {
      const end = Date.now() + ms;
      while (Date.now() < end) { const o = await api("overview"); const v = check(o); if (v !== undefined) return v; await delay(300); }
      throw new Error("Timed out waiting for " + what);
    };
    await assert.rejects(api("overview", undefined, "0".repeat(64)), /UNAUTHORIZED/);
    assert.equal((await fetch(origin + "/api/stop", { method: "POST", headers: { Authorization: "Bearer " + control.token, Origin: "http://evil.example" } })).status, 403);
    await assert.rejects(api("start", { operationId: randomUUID(), config: { discoveryPeers: 0, consensusNodes: 2, meetingServers: 2, mediaServers: 2 } }), /DISCOVERYPEERS_COUNT/);

    // Even voter count, two media servers; a lost Start reply resolves the same operation.
    const operationId = randomUUID(), config = { discoveryPeers: 4, consensusNodes: 2, meetingServers: 2, mediaServers: 2 };
    const first = await api("start", { operationId, config }), again = await api("start", { operationId, config });
    assert.equal(again.runId, first.runId);
    await assert.rejects(api("start", { operationId: randomUUID(), config }), /BACKEND_ALREADY_STARTED/);
    const ready = await until("backend running", o => o.phase === "running" ? o : o.phase === "failed" ? (() => { throw new Error(o.failure); })() : undefined, 240000);
    assert.equal(ready.raft.voters, 2); assert.equal(ready.raft.quorum, 2);
    assert.equal(ready.discovery.length, 4); assert.equal(ready.runtimes.length, 2); assert.equal(ready.media.length, 2);
    assert.equal(ready.meetings.length, 0, "a fresh backend has no meetings"); assert.equal(ready.clients.length, 0);

    // Concurrent meetings: one from admin, one from a client home; each on its own media room.
    const planning = await api("meeting", { action: "create", title: "Planning" });
    const alice = await api("client", { action: "create", name: "Alice" }), bob = await api("client", { action: "create", name: "Bob" });
    const [clientId, capability] = new URL(alice.homeUrl).hash.slice(1).split(".");
    const home = async (path: string, body?: object) => { const r = await fetch(origin + "/client-api/" + path, { method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${clientId}.${capability}`, "Content-Type": "application/json", ...(body ? { Origin: origin } : {}) }, body: body && JSON.stringify(body) }); const v = await r.json() as any; if (!r.ok) throw new Error(v.error); return v; };
    await assert.rejects(fetch(origin + "/client-api/state", { headers: { Authorization: `Bearer ${clientId}.${"0".repeat(64)}` } }).then(async r => { const v = await r.json() as any; if (!r.ok) throw new Error(v.error); }), /UNAUTHORIZED/);
    await assert.rejects(api("overview", undefined, capability), /UNAUTHORIZED/, "a client capability is not an admin capability");
    const created = await home("create", { title: "Design Review", displayName: "Alice" });
    assert.match(created.code, /^design-review-\d{4}$/); assert.match(created.url, /^http:\/\/127\.0\.0\.1:\d+\/#/);
    await api("console", { command: `client join Bob ${planning.code}` });
    await api("console", { command: 'client send Alice "hello design"' });
    await assert.rejects(api("client", { action: "join", id: bob.id, code: "no-such-code" }), /CLIENT_ALREADY_IN_A_MEETING|UNKNOWN_MEETING_CODE/);
    const two = await until("two meetings serving with joined clients", o => o.meetings.length === 2 && o.meetings.every((m: any) => m.consistent && m.members === 1)
      && o.clients.every((c: any) => c.connection === "connected") ? o : undefined);
    const rooms = two.media.flatMap((m: any) => m.rooms.map((r: any) => r.title)).sort();
    assert.deepEqual(rooms, ["Design Review", "Planning"], "each meeting has exactly one isolated room");
    assert.notEqual(two.meetings[0].media, two.meetings[1].media, "least-loaded placement spreads rooms over two media servers");
    // The console send returns once the agent has journaled the command; poll until it commits.
    const chats = async () => (await api("sql", { sql: "SELECT m.code, count(e.*) AS chats FROM zoom.inspect_ownership m LEFT JOIN zoom.inspect_events e ON e.meeting_id=m.meeting_id AND e.kind='chat' GROUP BY m.code ORDER BY m.code" })).rows.map((r: any) => [r.code, Number(r.chats)]);
    let privacy = await chats(); for (let i = 0; i < 40 && privacy[0]?.[1] !== 1; i++) { await delay(250); privacy = await chats(); }
    assert.deepEqual(privacy, [[created.code, 1], [planning.code, 0]], "the chat lands only in its own meeting");

    // Failover: crash the server owning both meetings; both move under higher generations.
    const owner = two.runtimes.find((r: any) => r.owned.length)!;
    await api("node", { action: "crash", id: owner.id });
    const moved = await until("takeover of both meetings", o => o.meetings.every((m: any) => m.consistent && m.generation >= 2 && m.owner !== owner.name) ? o : undefined);
    await until("clients reconnected", o => o.clients.every((c: any) => c.connection === "connected") ? true : undefined);
    await api("node", { action: "restart", id: owner.id });

    // Live consensus membership: 2 → 3 voters, then remove the leader → 2.
    await api("console", { command: "node add consensus" });
    const three = await until("three voters", o => o.raft.voters === 3 && o.raft.leader ? o : undefined);
    assert.equal(three.raft.quorum, 2);
    await api("node", { action: "remove", id: three.consensus.find((c: any) => c.role === "Leader").id });
    const back = await until("leader removed, new leader elected", o => o.raft.voters === 2 && o.raft.leader && o.raft.leader !== three.raft.leader ? o : undefined);
    assert.ok(back.meetings.every((m: any) => m.consistent));

    // Discovery: add a peer, a different one leaves; lookups still resolve.
    await api("node", { action: "add", role: "discovery" });
    await api("node", { action: "remove", id: back.discovery[0].id });
    // The ring repairs and the supervisor republishes the coordinator hint (higher generation) within a few seconds.
    let lookup: any; const deadline = Date.now() + 30000;
    while (Date.now() < deadline) { lookup = await api("lookup", { namespace: "service", name: "coordinators" }).catch(() => undefined); if (lookup?.record?.value?.helpers?.length === 2) break; await delay(500); }
    assert.ok(lookup.owner); assert.equal(lookup.record?.value?.helpers?.length, 2, "republished coordinator hint names the current voters");

    // A lookup traced right after a peer in its path crashes routes around it: the
    // previous peer is asked again with the dead peer on the failed list.
    const live = (await api("overview")).discovery.filter((p: any) => p.alive && p.status !== "retired"), from = live[0].name;
    let probe = "", middle = "";
    for (let i = 0; i < 64 && !probe; i++) {
      const t = await api("lookup", { from, namespace: "meeting", name: `probe-${i}` });
      const hop = t.hops.find((h: any) => h.next && h.next !== from && live.some((p: any) => p.name === h.next)); if (hop) { probe = `probe-${i}`; middle = hop.next; }
    }
    assert.ok(probe, "no probe key is forwarded through another peer");
    const victim = live.find((p: any) => p.name === middle);
    await api("node", { action: "crash", id: victim.id });
    const early = await api("lookup", { from, namespace: "meeting", name: probe });
    assert.ok(early.owner && early.owner !== middle, JSON.stringify(early.hops));
    // Only dead peers (the crashed one, or the one that left earlier and still sits in stale fingers) are skipped.
    for (const [i, hop] of early.hops.entries()) if (hop.unreachable) { assert.ok(hop.peer === middle || !live.some((p: any) => p.name === hop.peer), hop.peer); assert.equal(early.hops[i + 1]?.retried, true); }
    await api("node", { action: "restart", id: victim.id });
    await until("peer rejoined", o => o.discovery.find((p: any) => p.id === victim.id)?.successors?.length ? o : undefined);
    await assert.rejects(api("sql", { sql: "WITH d AS (DELETE FROM zoom.inspect_events RETURNING seq) SELECT count(*) FROM d" }), /permission denied|read-only|READ_ONLY/i);

    // Meeting server drain: retire the current owner; meetings move; it stops.
    const busy = (await api("overview")).runtimes.find((r: any) => r.owned.length)!;
    await api("node", { action: "remove", id: busy.id });
    const drained = await until("drained", o => o.meetings.every((m: any) => m.consistent && m.owner !== busy.name) ? o : undefined);
    assert.equal(drained.runtimes.find((r: any) => r.id === busy.id).status, "retired");
    await assert.rejects(api("node", { action: "remove", id: drained.runtimes.find((r: any) => r.status !== "retired").id }), /LAST_RUNTIME|NO_OTHER_MEETING_SERVER/);

    // Media drain: move rooms off one media server onto the other.
    const loaded = drained.media.find((m: any) => m.rooms.length)!;
    await api("node", { action: "remove", id: loaded.id });
    const moved2 = await until("rooms moved", o => o.media.filter((m: any) => m.status !== "retired").every((m: any) => m.rooms.length === 2) ? o : undefined);
    assert.equal(moved2.media.find((m: any) => m.id === loaded.id).status, "retired");

    // Close one meeting; the other continues; the code cannot be reused.
    await api("console", { command: `meeting close ${planning.code}` });
    const closed = await until("closed", o => o.meetings.find((m: any) => m.code === planning.code).closed ? o : undefined);
    assert.ok(closed.meetings.find((m: any) => m.code === created.code).consistent);
    await assert.rejects(api("client", { action: "join", id: bob.id, code: planning.code }), /MEETING_CLOSED/);
    const fence = await api("sql", { sql: `SELECT phase FROM zoom.inspect_ownership WHERE code='${planning.code}'` });
    assert.equal(fence.rows[0].phase, "CLOSED");
    await assert.rejects(api("console", { command: "node crash x; rm -rf /" }), /SHELL_SYNTAX/);
    void moved;

    // Stop, then a new Start gives a new, empty backend.
    const stopped = await api("stop", {}); assert.equal(stopped.phase, "stopped"); assert.deepEqual(stopped.cleanupErrors, []);
    await api("start", { operationId: randomUUID(), config: { discoveryPeers: 1, consensusNodes: 1, meetingServers: 1, mediaServers: 1 } });
    const fresh = await until("fresh backend", o => o.phase === "running" ? o : undefined, 240000);
    assert.notEqual(fresh.runId, first.runId); assert.notEqual(fresh.clusterId, ready.clusterId);
    assert.equal(fresh.meetings.length, 0); assert.equal(fresh.clients.length, 0); assert.equal(fresh.raft.voters, 1);
    const solo = await api("meeting", { action: "create", title: "Solo" }); assert.equal(solo.owner, "server-1");
    const final = await cli("stop"); assert.equal(final.phase, "stopped"); assert.deepEqual(final.cleanupErrors, []);
  } finally { await cli("stop").catch(() => {}); }
});
