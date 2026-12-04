import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CONFIG, LIMITS, PRESETS, addNode, configHints, meetingCode, newState, validName, validTitle, validateConfig } from "../scripts/backend-state.ts";
import { KernelFence } from "../media/kernel-fence.ts";
import { RuntimeMedia } from "../media/runtime-media.ts";
import { ParticipantRoutes } from "../client/participant-transport.ts";
import { redact } from "../scripts/backend-stack.ts";
import { randomUUID } from "node:crypto";

test("backend config accepts independent counts 1–5 (including even and 1/2/5) and rejects everything else", () => {
  assert.deepEqual(validateConfig(DEFAULT_CONFIG), { discoveryPeers: 4, consensusNodes: 3, meetingServers: 2, mediaServers: 1 });
  for (const n of [1, 2, 5]) for (const key of Object.keys(DEFAULT_CONFIG)) validateConfig({ ...DEFAULT_CONFIG, [key]: n });
  for (const bad of [0, 6, 2.5, -1, "3", null]) assert.throws(() => validateConfig({ ...DEFAULT_CONFIG, consensusNodes: bad }), /CONSENSUSNODES_COUNT/);
  assert.throws(() => validateConfig({ ...DEFAULT_CONFIG, extra: 1 }), /INVALID_BACKEND_CONFIG/);
  assert.throws(() => validateConfig([4, 3, 2, 1]), /INVALID_BACKEND_CONFIG/);
  for (const p of PRESETS) validateConfig(p.config);
  assert.equal(LIMITS.min, 1); assert.equal(LIMITS.max, 5);
});

test("hints explain quorum and P2P consequences; fulfilled hints are hidden", () => {
  assert.deepEqual(configHints(DEFAULT_CONFIG), []);
  const one = configHints({ discoveryPeers: 1, consensusNodes: 1, meetingServers: 1, mediaServers: 1 }).join("\n");
  assert.match(one, /at least 4 discovery peers/); assert.match(one, /no consensus node can fail/); assert.match(one, /no spare/);
  assert.match(configHints({ ...DEFAULT_CONFIG, consensusNodes: 2 }).join("\n"), /2 consensus nodes need all 2/);
  assert.match(configHints({ ...DEFAULT_CONFIG, consensusNodes: 4 }).join("\n"), /4 voters tolerate the same 1 failure as 3/);
});

test("fresh state allocates unique identities and refuses duplicate endpoints", () => {
  const a = newState(randomUUID(), randomUUID(), "/x", DEFAULT_CONFIG), b = newState(randomUUID(), randomUUID(), "/y", DEFAULT_CONFIG);
  assert.notEqual(a.controllerId, b.controllerId); assert.notEqual(a.helperToken, b.helperToken);
  assert.equal(a.nodes.length, 0); assert.equal(a.meetings.length, 0); assert.equal(a.clients.length, 0);
  const n1 = addNode(a, "consensus", { address: "127.0.0.1:1000" }), n2 = addNode(a, "consensus", { address: "127.0.0.1:1001" });
  assert.equal(n1.name, "consensus-1"); assert.equal(n2.name, "consensus-2");
  assert.throws(() => addNode(a, "consensus", { address: "127.0.0.1:1000" }), /DUPLICATE_NODE_IDENTITY/);
  assert.equal(addNode(a, "runtime").name, "server-1"); assert.equal(addNode(a, "discovery").name, "peer-1"); assert.equal(addNode(a, "media").name, "media-1");
});

test("meeting codes, titles and names are validated", () => {
  const taken = new Set<string>();
  for (let i = 0; i < 20; i++) { const code = meetingCode("Project Catch-Up!", c => taken.has(c)); assert.match(code, /^project-catch-up-\d{4}$/); assert.ok(!taken.has(code)); taken.add(code); }
  assert.match(meetingCode("日本語", () => false), /^meeting-\d{4}$/);
  assert.equal(validTitle("  Weekly   Sync "), "Weekly Sync");
  for (const bad of ["", " ", "x".repeat(61), 3]) assert.throws(() => validTitle(bad));
  assert.equal(validName("Ada Lovelace"), "Ada Lovelace");
  for (const bad of ["", "a".repeat(41), "bad\u0001name", null]) assert.throws(() => validName(bad));
});

test("kernel fence caller refresh keeps replay marks, admits new incarnations and fences removed ones", () => {
  const meetingId = randomUUID(), epoch = randomUUID(), a = { nodeId: randomUUID(), incarnation: randomUUID() }, b = { nodeId: randomUUID(), incarnation: randomUUID() };
  const fence = new KernelFence({ epoch, meetingId, callers: [a] });
  const packet = (c: typeof a, lamport: number) => ({ ...c, clusterId: randomUUID(), lamport, requestId: randomUUID(), body: { action: "hello" } }) as any;
  fence.accept(packet(a, 5));
  assert.throws(() => fence.accept(packet(b, 1)), /UNAUTHORIZED/);
  fence.setCallers([a, b]);
  assert.throws(() => fence.accept(packet(a, 5)), /STALE_MEDIA_CONTROL/, "unchanged caller keeps its high-water mark");
  fence.accept(packet(b, 1));
  fence.setCallers([b]);
  assert.throws(() => fence.accept(packet(a, 9)), /UNAUTHORIZED/, "a removed incarnation is fenced");
  assert.throws(() => fence.setCallers([]), /INVALID_MEDIA_PROVISIONING/);
});

test("runtime media starts empty and installs one isolated room per meeting idempotently", async () => {
  const media = new RuntimeMedia([]), m1 = randomUUID(), m2 = randomUUID();
  await assert.rejects(media.handle(m1, {} as any, { action: "list" } as any), /MEDIA_UNPROVISIONED/);
  assert.equal(media.install({ meetingId: m1, effect: async () => ({}) }), true);
  assert.equal(media.install({ meetingId: m1, effect: async () => ({}) }), false);
  assert.equal(media.install({ meetingId: m2, effect: async () => ({}) }), true);
  assert.equal(media.size, 2); assert.equal(await media.remove(m1), true); assert.equal(media.has(m1), false); assert.equal(media.has(m2), true);
  assert.throws(() => media.install({ meetingId: "not-a-uuid", effect: async () => ({}) }), /INVALID_MEDIA_ROUTES/);
  await media.close();
});

test("participant route sets are replaceable but validated", () => {
  const route = () => ({ runtimeId: randomUUID(), incarnation: randomUUID(), address: "127.0.0.1:1234", token: "t".repeat(43) });
  const first = route(), routes = new ParticipantRoutes([first]);
  assert.equal(routes.list[0].runtimeId, first.runtimeId);
  const second = route(); routes.replace([first, second]); assert.equal(routes.list.length, 2);
  for (const bad of [[], [{ ...second, runtimeId: "x" }], "nope"]) assert.throws(() => routes.replace(bad as any), /INVALID_PARTICIPANT_ROUTES/);
  assert.equal(routes.list.length, 2, "a rejected refresh leaves the previous set");
});

test("aggregate logs redact secrets and capability URLs", () => {
  const text = redact(JSON.stringify({ token: "a".repeat(64), url: "http://127.0.0.1:5/#" + "B".repeat(43), db: "postgresql://u:p@127.0.0.1/db" }));
  assert.doesNotMatch(text, /a{64}|B{43}|u:p@/); assert.match(text, /\[redacted\]/);
});

test("SFU image tag is a hash of the files baked into the image", async () => {
  const { mediaImageTag, MEDIA_IMAGE_INPUTS } = await import("../scripts/media-image.ts");
  const { mkdtemp, mkdir: mk, writeFile: wf, rm: rmr } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os"); const { join, dirname } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "media-tag-"));
  try {
    for (const f of MEDIA_IMAGE_INPUTS) { await mk(dirname(join(root, f)), { recursive: true }); await wf(join(root, f), "line1\nline2\n"); }
    const a = mediaImageTag(root);
    assert.match(a, /^zoomclone-media:[0-9a-f]{16}$/);
    assert.equal(mediaImageTag(root), a, "deterministic");
    await wf(join(root, "services/media/kernel.mjs"), "line1\r\nline2\r\n");
    assert.equal(mediaImageTag(root), a, "Windows line endings give the same tag");
    await wf(join(root, "services/media/kernel.mjs"), "changed\n");
    assert.notEqual(mediaImageTag(root), a, "changed SFU code gets a new image tag");
  } finally { await rmr(root, { recursive: true }); }
  assert.notEqual(mediaImageTag(), "zoomclone-media-feasibility:3.32.2");
});
