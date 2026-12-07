import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { request } from "node:http";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
/** Real processes, PostgreSQL and SFU. Exercises the Milestone 5 dashboard:
 * replication/leader failover, runtime takeover and SQL fencing, spare
 * replenishment and repeated takeover, Chord repair/lookup, read-only SQL. */
test("admin dashboard observes and drives Raft failover, meeting takeover, Chord repair and read-only SQL", { timeout: 420000 }, async () => {
  const root = join(process.cwd(), ".local", "demo-rehearsals", randomUUID());
  async function command(...args: string[]) {
    const result = await run(process.execPath, ["scripts/demo.ts", ...args, "--json", "--no-open"], { windowsHide: true,
      env: { ...process.env, ZOOM_DEMO_ROOT: root }, timeout: 300000, maxBuffer: 2 * 1024 * 1024 });
    return JSON.parse(result.stdout.trim());
  }
  try {
    const started = await command("start"); assert.equal(started.ready, true);
    const url = new URL(started.adminUrl), token = url.hash.slice(1), origin = url.origin;
    assert.match(token, /^[a-f0-9]{64}$/);
    const api = async (path: string, body?: object) => {
      const response = await fetch(origin + "/api/" + path, { method: body ? "POST" : "GET", headers: { Authorization: "Bearer " + token, Origin: origin, "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
      const value = await response.json() as any; if (!response.ok) throw new Error(value.error); return value;
    };
    const until = async <T>(what: string, check: (o: any) => T | undefined, ms = 30000): Promise<T> => {
      const end = Date.now() + ms;
      while (Date.now() < end) { const o = await api("overview"); const v = check(o); if (v !== undefined) return v; await delay(300); }
      throw new Error("Timed out waiting for " + what);
    };

    // Static page is public; API requires the token and same-origin POSTs.
    const page = await fetch(origin + "/"); assert.equal(page.status, 200); assert.match(await page.text(), /Milestone 5 Lab/);
    assert.equal((await fetch(origin + "/api/overview")).status, 403);
    assert.equal((await fetch(origin + "/api/action", { method: "POST", headers: { Authorization: "Bearer " + token, Origin: "http://evil.example" }, body: "{}" })).status, 403);
    const rebound = await new Promise<number>((resolve, reject) => request({ host: "127.0.0.1", port: url.port, path: "/api/overview",
      headers: { Authorization: "Bearer " + token, Host: "localhost:" + url.port } }, r => { r.resume(); resolve(r.statusCode!); }).on("error", reject).end());
    assert.equal(rebound, 403, "DNS-rebinding style Host is refused");

    const first = await until("consistent meeting", o => o.meeting.consistent && o.raft.leader ? o : undefined);
    assert.equal(first.raft.voters, 3); assert.equal(first.raft.quorum, 2);
    assert.equal(first.discovery.length, 4);

    // Replication: crash the Raft leader; a new leader is elected and metadata survives.
    const leaderIndex = first.consensus.findIndex((c: any) => c.role === "Leader") + 1;
    await api("action", { action: "crash-consensus", target: leaderIndex });
    const elected = await until("new Raft leader", o => o.raft.leader && o.raft.leader !== first.raft.leader && o.meeting.generation === first.meeting.generation ? o : undefined);
    assert.ok(elected.raft.term > first.raft.term);
    await api("action", { action: "restart-consensus", target: leaderIndex });
    await until("restarted voter rejoins as follower", o => o.consensus[leaderIndex - 1].role === "Follower" ? true : undefined);

    // Failover: crash the owning meeting server; the spare takes over under a higher generation.
    const ownerIndex = first.runtimes.findIndex((r: any) => r.owner) + 1;
    await api("action", { action: "crash-server", target: ownerIndex });
    const takeover = await until("takeover", o => o.meeting.consistent && o.meeting.generation > first.meeting.generation ? o : undefined);
    assert.equal(takeover.meeting.sqlGeneration, takeover.meeting.generation);
    assert.notEqual(takeover.meeting.owner, first.meeting.owner);

    // Replenish the spare and fail over again onto the restarted server.
    await api("action", { action: "restart-server", target: ownerIndex });
    const again = await api("overview"); const secondOwner = again.runtimes.findIndex((r: any) => r.owner) + 1;
    await api("action", { action: "crash-server", target: secondOwner });
    const back = await until("second takeover", o => o.meeting.consistent && o.meeting.generation > takeover.meeting.generation ? o : undefined);
    assert.equal(back.runtimes[ownerIndex - 1].owner, true);
    await until("clients reconnected", o => o.participants.every((p: any) => p.connection === "connected") ? true : undefined);

    // Chord: crash a peer, the ring repairs, lookups still resolve; restart rejoins.
    // Find a key whose route from peer-1 goes through (or ends at) peer-2.
    let probe = "";
    for (let i = 0; i < 64 && !probe; i++) {
      const t = await api("lookup", { from: 1, namespace: "meeting", name: `probe-${i}` });
      if (t.hops.some((h: any) => h.next === "peer-2" || h.owner === "peer-2")) probe = `probe-${i}`;
    }
    assert.ok(probe, "no probe key routes through peer-2");
    await api("action", { action: "crash-peer", target: 2 });
    // Before the ring repairs, traces that reach peer-2 must route around it.
    for (const [from, namespace, name] of [[1, "meeting", probe], [1, "service", "coordinators"], [3, "service", "coordinators"], [4, "service", "coordinators"]] as const) {
      const early = await api("lookup", { from, namespace, name });
      if (process.env.ADMIN_TRACE) console.log("TRACE", from, name, JSON.stringify(early.hops));
      assert.ok(early.owner && early.owner !== "peer-2", JSON.stringify(early.hops));
      for (const [i, hop] of early.hops.entries()) if (hop.unreachable) { assert.equal(hop.peer, "peer-2"); assert.equal(early.hops[i + 1]?.retried, true); }
    }
    await until("ring repair", o => o.discovery.filter((p: any) => p.alive).every((p: any) => !p.successors?.includes("peer-2") || p.successors[0] !== "peer-2") ? true : undefined);
    const lookup = await api("lookup", { from: 1, namespace: "service", name: "coordinators" });
    assert.ok(lookup.owner && lookup.owner !== "peer-2"); assert.ok(lookup.record?.value?.helpers?.length === 3);
    await api("action", { action: "restart-peer", target: 2 });
    await until("peer rejoins", o => o.discovery.filter((p: any) => p.successors?.[0] === "peer-2").length === 1 ? true : undefined);

    // Read-only SQL: data visible, credentials hidden, writes rejected by privileges.
    const fence = await api("sql", { sql: "SELECT generation, phase FROM zoom.inspect_ownership" });
    assert.equal(Number(fence.rows[0].generation), back.meeting.generation); assert.equal(fence.rows[0].phase, "ACTIVE");
    await assert.rejects(api("sql", { sql: "SELECT * FROM zoom.participant_credentials" }), /permission denied/);
    await assert.rejects(api("sql", { sql: "WITH d AS (DELETE FROM zoom.inspect_events RETURNING seq) SELECT count(*) FROM d" }), /permission denied|read-only/);
    await assert.rejects(api("sql", { sql: "DELETE FROM zoom.inspect_events" }), /Read-only queries only/);

    const timeline = (await api("timeline")).entries.map((e: any) => e.text).join("\n");
    assert.match(timeline, /Raft leader is consensus-\d \(term \d+\)/);
    assert.match(timeline, /generation \d+ → \d+; Raft assigned server-\d/);
    const comms = await api("communication");
    assert.ok(comms.lamport.checked > 0); assert.equal(comms.lamport.violations, 0);
    assert.ok(comms.counts["raft.append"] > 0);

    const stopped = await command("stop"); assert.equal(stopped.phase, "stopped"); assert.deepEqual(stopped.cleanupErrors, []);
  } finally { await command("stop").catch(() => {}); }
});
