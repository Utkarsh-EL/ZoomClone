import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConnectionDebounce, diffOverview, feed, lamportCheck, pairMessages, parseRecords, tailLines, Timeline, traceRoute } from "../scripts/admin-observer.ts";
import { checkReadOnlySql } from "../storage/inspector.ts";

test("tailLines drops a partial first line and tolerates a missing file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "admin-tail-"));
  try {
    const path = join(dir, "log.jsonl");
    await writeFile(path, ['{"a":1}', '{"b":2}', '{"c":3}'].join("\n") + "\n");
    assert.deepEqual(await tailLines(path, 1024), ['{"a":1}', '{"b":2}', '{"c":3}']);
    assert.deepEqual(await tailLines(path, 12), ['{"c":3}']);
    assert.deepEqual(await tailLines(join(dir, "missing")), []);
  } finally { await rm(dir, { recursive: true }); }
});

test("messages pair by request ID and the Lamport receive rule is checked", () => {
  const records = [
    ...parseRecords("consensus-1", [JSON.stringify({ event: "send", kind: "raft.vote", requestId: "r1", lamport: 10, time: "t1" }), "not json"]),
    ...parseRecords("consensus-2", [JSON.stringify({ event: "receive", kind: "raft.vote", requestId: "r1", lamport: 11, remoteLamport: 10, time: "t2" }),
      JSON.stringify({ event: "receive", kind: "control", requestId: "r2", lamport: 4, remoteLamport: 3, time: "t3" })]),
  ];
  const messages = pairMessages(records);
  assert.deepEqual(messages.map(m => [m.from, m.to, m.kind, m.sendLamport, m.receiveLamport]),
    [["consensus-1", "consensus-2", "raft.vote", 10, 11], ["client", "consensus-2", "control", 3, 4]]);
  assert.deepEqual(lamportCheck(messages), { checked: 1, violations: 0 });
  const bad = pairMessages([...parseRecords("a", [JSON.stringify({ event: "send", kind: "x", requestId: "q", lamport: 9, time: "1" })]),
    ...parseRecords("b", [JSON.stringify({ event: "receive", kind: "x", requestId: "q", lamport: 9, time: "2" })])]);
  assert.deepEqual(lamportCheck(bad), { checked: 1, violations: 1 });
});

test("feed keeps elections and control traffic but samples heartbeats", () => {
  const messages = Array.from({ length: 50 }, (_, i) => ({ time: String(i).padStart(3, "0"), from: "a", to: "b", kind: i === 25 ? "raft.vote" : "raft.append", sendLamport: i, receiveLamport: i + 1, requestId: String(i) }));
  const shown = feed(messages, 20);
  assert.ok(shown.some(m => m.kind === "raft.vote"));
  assert.equal(shown.filter(m => m.kind === "raft.append").length, 8);
});

const base = {
  raft: { leader: "consensus-1", term: 2, voters: 3, quorum: 2, reachableVoters: 3 },
  meeting: { generation: 1, assignmentPhase: "READY", ownerName: "server-1", sqlPhase: "ACTIVE", sqlGeneration: 1, consistent: true },
  consensus: [{ name: "consensus-1", alive: true }], runtimes: [{ name: "server-1", alive: true }, { name: "server-2", alive: true }],
  discovery: [], participants: [{ name: "Alice", alive: true, connection: "connected" }], media: { status: "listening" },
};
test("snapshot diffs describe crashes, elections, quorum and takeover", () => {
  assert.deepEqual(diffOverview(undefined, base), []);
  const crashed = structuredClone(base);
  crashed.consensus[0].alive = false; crashed.raft = { ...crashed.raft, leader: null as any, reachableVoters: 2 };
  const texts = diffOverview(base, crashed).map(e => e.kind + ":" + e.text);
  assert.ok(texts.some(t => t.startsWith("fault:consensus-1 stopped")));
  assert.ok(texts.some(t => /election in progress among 2\/3/.test(t)));
  assert.ok(!texts.some(t => /quorum lost/.test(t)), "2 of 3 still meets quorum");
  const lost = structuredClone(crashed); lost.raft.reachableVoters = 1;
  assert.ok(diffOverview(crashed, lost).some(e => /quorum lost: 1\/3/.test(e.text)));
  const takeover = structuredClone(base);
  takeover.runtimes[0].alive = false; takeover.meeting = { ...takeover.meeting, generation: 2, ownerName: "server-2" };
  const t = diffOverview(base, takeover).map(e => e.text);
  assert.ok(t.includes("server-1 stopped responding (process exited)"));
  assert.ok(t.some(x => /generation 1 → 2; Raft assigned server-2/.test(x)));
  // An unreadable Raft state is unknown, not a change to generation 0.
  const unknown = structuredClone(base); (unknown.meeting as any) = { raftError: "TIMEOUT", sqlPhase: "ACTIVE", sqlGeneration: 1, consistent: true };
  assert.ok(!diffOverview(base, unknown).some(e => /generation/.test(e.text)));
  assert.ok(!diffOverview(unknown, base).some(e => /generation/.test(e.text)));
});

test("connection debounce hides one-poll flickers but reports lasting changes", () => {
  const d = new ConnectionDebounce(), at = (connection: string) => ({ participants: [{ name: "Alice", alive: true, connection }] });
  assert.equal(d.apply(at("connected")).participants[0].connection, "connected");
  assert.equal(d.apply(at("authority unavailable")).participants[0].connection, "connected");
  assert.equal(d.apply(at("connected")).participants[0].connection, "connected");
  d.apply(at("reconnecting"));
  assert.equal(d.apply(at("reconnecting")).participants[0].connection, "reconnecting");
});

test("timeline is bounded and resumable by sequence", () => {
  const t = new Timeline(3);
  for (let i = 0; i < 5; i++) t.add({ time: "", kind: "info", text: String(i) });
  assert.deepEqual(t.since().map(e => e.text), ["2", "3", "4"]);
  assert.deepEqual(t.since(4).map(e => e.text), ["4"]);
});

test("SQL panel pre-check accepts queries and rejects statements early", () => {
  assert.equal(checkReadOnlySql("  SELECT 1;  "), "SELECT 1");
  assert.equal(checkReadOnlySql("-- note\nWITH x AS (SELECT 1) SELECT * FROM x"), "-- note\nWITH x AS (SELECT 1) SELECT * FROM x");
  for (const bad of ["", "DELETE FROM zoom.events", "SELECT 1; DROP TABLE x", "update t set a=1", "x".repeat(5000)])
    assert.throws(() => checkReadOnlySql(bad));
});

test("traceRoute asks the previous peer again when a hop or the owner does not answer", async () => {
  const peer = (n: string) => ({ address: `addr-${n}`, nodeId: `id-${n}`, id: n });
  const dead = new Set(["c", "e"]), calls: string[] = [];
  // a → c (dead) is retried at a with c excluded → b → owner e (dead) is retried at b → owner d.
  const call = async (address: string, body: any) => {
    const self = address.slice(5); calls.push(`${self}:${body.operation}:${body.failed?.join("|") ?? ""}`);
    if (dead.has(self)) throw new Error("ECONNREFUSED");
    if (body.operation === "get") return { value: { at: self } };
    const failed = new Set(body.failed);
    if (self === "a") return { owner: null, candidates: ["c", "b"].filter(n => !failed.has(`id-${n}`)).map(peer) };
    if (self === "b") return { owner: failed.has("id-e") ? peer("d") : peer("e"), candidates: [] };
    throw new Error("unexpected");
  };
  const trace = await traceRoute(call, peer("a"), "00", "service", "coordinators", id => id.slice(3));
  assert.equal(trace.owner, "d");
  assert.deepEqual(trace.record, { value: { at: "d" } });
  assert.deepEqual(trace.excluded, ["c", "e"]);
  assert.deepEqual(trace.hops.map((h: any) => [h.peer, !!h.unreachable, h.next ?? h.owner, !!h.retried]),
    [["a", false, "c", false], ["c", true, undefined, false], ["a", false, "b", true], ["b", false, "e", false], ["e", true, undefined, false], ["b", false, "d", true]]);
  assert.match(trace.hops[1].result, /asking a again/); assert.match(trace.hops[4].result, /owner did not answer.*asking b again/);
  assert.deepEqual(calls, ["a:route:", "c:route:", "a:route:id-c", "b:route:id-c", "e:get:", "b:route:id-c|id-e", "d:get:"]);
});

test("traceRoute stops when the starting peer does not answer", async () => {
  const trace = await traceRoute(async () => { throw new Error("down"); }, { address: "x", nodeId: "id-x" }, "00", "service", "k", id => id);
  assert.equal(trace.owner, null); assert.deepEqual(trace.excluded, ["id-x"]); assert.equal(trace.hops.length, 1);
});
