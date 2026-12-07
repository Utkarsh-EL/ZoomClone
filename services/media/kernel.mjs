// Private transient SFU effect executor. Only host MediaRoom adapters may call
// /v1/control; only the supervisor may call /v1/admin. Browser traffic
// terminates at the secured participant attachment.
//
// One media node hosts isolated rooms: each meeting has its own router, peer
// map, owner/grant fence, caller replay fence and capability token. A room's
// token selects the room, so no packet can name another meeting's room.
// Legacy single-room provisioning (MEDIA_MEETING_ID/MEDIA_CALLERS/MEDIA_TOKEN)
// still creates one room at startup for the original demo launcher.
import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createWorker } from 'mediasoup';
import { ControlWire } from './coordination/wire.ts';
import { KernelFence } from './media/kernel-fence.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_ROOMS = 16;
const wire = new ControlWire({ clusterId: process.env.MEDIA_CLUSTER_ID, nodeId: process.env.MEDIA_NODE_ID, incarnation: randomUUID() });
const epoch = wire.identity.incarnation;
const adminToken = Buffer.from(process.env.MEDIA_ADMIN_TOKEN ?? '');
const worker = await createWorker({ logLevel: 'error' });
worker.on('died', () => process.exit(1));
const webRtcServer = await worker.createWebRtcServer({ listenInfos: ['udp', 'tcp'].map(protocol => ({ protocol, ip: '0.0.0.0', announcedAddress: process.env.MEDIA_ANNOUNCED_ADDRESS ?? '127.0.0.1', port: Number(process.env.MEDIA_PORT) })) });
const mediaCodecs = [
  { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 },
  { kind: 'video', mimeType: 'video/VP8', clockRate: 90000, parameters: {} },
];
const rooms = new Map(); // meetingId -> room

function sameToken(a, b) { return a.length === b.length && timingSafeEqual(a, b); }
async function createRoom(meetingId, token, callers) {
  if (!UUID.test(meetingId) || typeof token !== 'string' || Buffer.byteLength(token) < 64 || !Array.isArray(callers)) throw new Error('INVALID_MEDIA_PROVISIONING');
  const existing = rooms.get(meetingId);
  if (existing) {
    if (!sameToken(existing.token, Buffer.from(token))) throw new Error('ROOM_EXISTS');
    existing.fence.setCallers(callers); return existing; // idempotent retry
  }
  if (rooms.size >= MAX_ROOMS) throw new Error('MEDIA_NODE_FULL');
  for (const other of rooms.values()) if (sameToken(other.token, Buffer.from(token))) throw new Error('TOKEN_REUSED');
  const fence = new KernelFence({ epoch, meetingId, callers });
  const router = await worker.createRouter({ mediaCodecs });
  const room = { meetingId, token: Buffer.from(token), fence, router, peers: new Map(), owner: undefined, holder: null, grantVersion: -1, tail: Promise.resolve() };
  rooms.set(meetingId, room);
  return room;
}
function closePeer(room, id) { const p = room.peers.get(id); if (p) { p.send.close(); p.recv.close(); room.peers.delete(id); } }
function removeRoom(meetingId) { const room = rooms.get(meetingId); if (!room) return false; for (const id of [...room.peers.keys()]) closePeer(room, id); room.router.close(); rooms.delete(meetingId); return true; }
function transportOptions(t) { return { id: t.id, iceParameters: t.iceParameters, iceCandidates: t.iceCandidates, dtlsParameters: t.dtlsParameters }; }
const ownerKey = o => JSON.stringify([o.meetingId, o.generation, o.runtimeId, o.incarnation, o.attemptId]);

async function execute(room, r) {
  if (r.action === 'hello') return {};
  if (r.action === 'closePeer') { const p = room.peers.get(r.peerId); if (p && ownerKey(p.owner) === ownerKey(r.owner)) closePeer(room, r.peerId); return {}; }
  if (r.action === 'sync') {
    if (!r.owner || !Number.isSafeInteger(r.owner.generation) || !Number.isSafeInteger(r.grantVersion)) throw new Error('INVALID_FENCE');
    const owner = room.owner;
    if (owner && (owner.meetingId !== r.owner.meetingId || owner.generation > r.owner.generation || (owner.generation === r.owner.generation && ownerKey(owner) !== ownerKey(r.owner)))) throw new Error('FENCED');
    if (r.grantVersion < room.grantVersion) throw new Error('STALE_GRANT');
    if (owner && ownerKey(owner) !== ownerKey(r.owner)) for (const id of [...room.peers.keys()]) closePeer(room, id);
    room.owner = r.owner; room.holder = r.holder; room.grantVersion = r.grantVersion;
    for (const [id, p] of room.peers) {
      if (!r.members.includes(p.participantId)) { closePeer(room, id); continue; }
      for (const producer of p.producers.values()) if (producer.appData.source === 'screen' &&
        (room.holder?.participantId !== p.participantId || room.holder.requestId !== producer.appData.requestId || producer.appData.grantVersion !== room.grantVersion)) producer.close();
    }
    return {};
  }
  if (!room.owner || ownerKey(room.owner) !== ownerKey(r.owner)) throw new Error('FENCED');
  if (r.action === 'open') {
    if (!room.peers.has(r.peerId) && room.peers.size >= 8) throw new Error('MEDIA_FULL');
    closePeer(room, r.peerId);
    const send = await room.router.createWebRtcTransport({ webRtcServer, enableUdp: true, enableTcp: true, preferTcp: true });
    let recv;
    try { recv = await room.router.createWebRtcTransport({ webRtcServer, enableUdp: true, enableTcp: true, preferTcp: true }); }
    catch (e) { send.close(); throw e; }
    room.peers.set(r.peerId, { participantId: r.participantId, owner: { ...r.owner }, send, recv, producers: new Map(), consumers: new Map() });
    return { rtpCapabilities: room.router.rtpCapabilities, send: transportOptions(send), recv: transportOptions(recv) };
  }
  const p = room.peers.get(r.peerId);
  if (!p || p.participantId !== r.participantId) throw new Error('MEDIA_REOPEN_REQUIRED');
  if (r.action === 'connect') {
    const t = r.direction === 'send' ? p.send : r.direction === 'recv' ? p.recv : null;
    if (!t) throw new Error('INVALID_DIRECTION');
    await t.connect({ dtlsParameters: r.dtlsParameters }); return {};
  }
  if (r.action === 'produce') {
    if (!['mic', 'camera', 'screen'].includes(r.source) || r.kind !== (r.source === 'mic' ? 'audio' : 'video')) throw new Error('INVALID_MEDIA_SOURCE');
    if (r.source === 'screen' && (room.holder?.participantId !== p.participantId || room.holder.requestId !== r.requestId || room.grantVersion !== r.grantVersion)) throw new Error('STALE_GRANT');
    // Close before replacing, including a revoked tab of the same participant.
    for (const other of room.peers.values()) for (const producer of other.producers.values()) {
      if ((r.source === 'screen' && producer.appData.source === 'screen') || (other === p && producer.appData.source === r.source)) producer.close();
    }
    const producer = await p.send.produce({ kind: r.kind, rtpParameters: r.rtpParameters, appData: { source: r.source, requestId: r.requestId, grantVersion: r.grantVersion } });
    p.producers.set(producer.id, producer); producer.observer.on('close', () => p.producers.delete(producer.id));
    return { id: producer.id };
  }
  if (r.action === 'list') return [...room.peers.values()].flatMap(other => [...other.producers.values()].map(producer => ({ id: producer.id, participantId: other.participantId, source: producer.appData.source })));
  if (r.action === 'closeProducer') { p.producers.get(r.producerId)?.close(); return {}; }
  if (r.action === 'consume') {
    // The router only knows this room's producers: a guessed ID from another room fails here.
    if (p.consumers.size >= 24 || !room.router.canConsume({ producerId: r.producerId, rtpCapabilities: r.rtpCapabilities })) throw new Error('CANNOT_CONSUME');
    const consumer = await p.recv.consume({ producerId: r.producerId, rtpCapabilities: r.rtpCapabilities, paused: true });
    p.consumers.set(consumer.id, consumer);
    const closed = () => { consumer.close(); p.consumers.delete(consumer.id); };
    consumer.on('producerclose', closed); consumer.on('transportclose', closed);
    return { id: consumer.id, producerId: consumer.producerId, kind: consumer.kind, rtpParameters: consumer.rtpParameters };
  }
  if (r.action === 'resume') { const c = p.consumers.get(r.consumerId); if (!c) throw new Error('UNKNOWN_CONSUMER'); await c.resume(); return {}; }
  throw new Error('INVALID_MEDIA_ACTION');
}

async function admin(body) {
  if (body.op === 'status') return { epoch, rooms: [...rooms.values()].map(room => ({ meetingId: room.meetingId, peers: room.peers.size,
    producers: [...room.peers.values()].reduce((n, p) => n + p.producers.size, 0), generation: room.owner?.generation ?? 0 })) };
  if (body.op === 'create-room') { await createRoom(body.meetingId, body.token, body.callers); return { epoch, created: body.meetingId }; }
  if (body.op === 'set-callers') { const room = rooms.get(body.meetingId); if (!room) throw new Error('UNKNOWN_ROOM'); room.fence.setCallers(body.callers); return { epoch }; }
  if (body.op === 'remove-room') return { epoch, removed: removeRoom(body.meetingId) };
  throw new Error('INVALID_ADMIN_OPERATION');
}

async function readBody(request) {
  let bytes = 0; const chunks = [];
  for await (const chunk of request) { bytes += chunk.length; if (bytes > 1024 * 1024) throw new Error('INPUT_LIMIT'); chunks.push(chunk); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

if (process.env.MEDIA_MEETING_ID) await createRoom(process.env.MEDIA_MEETING_ID, process.env.MEDIA_TOKEN ?? '', JSON.parse(process.env.MEDIA_CALLERS ?? '[]'));
let pending = 0;
const server = createServer(async (request, response) => {
  const supplied = Buffer.from((request.headers.authorization ?? '').replace(/^Bearer /, ''));
  if (request.method === 'POST' && request.url === '/v1/admin') {
    if (adminToken.length < 64 || !sameToken(supplied, adminToken)) { response.writeHead(403).end(); return; }
    try { const value = await admin(await readBody(request)); response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(value)); }
    catch (e) { response.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: /^[A-Z_]+$/.test(e.message) ? e.message : 'MEDIA_ADMIN_FAILED' })); }
    return;
  }
  const room = request.method === 'POST' && request.url === '/v1/control' ? [...rooms.values()].find(r => sameToken(supplied, r.token)) : undefined;
  if (!room) { response.writeHead(403).end(); return; }
  if (pending >= 32) { response.writeHead(503).end(); return; }
  pending++; let packet;
  const deadline = setTimeout(() => request.destroy(), 5000);
  try {
    packet = wire.accept(await readBody(request));
    const work = room.tail.then(() => { room.fence.accept(packet); return execute(room, packet.body); }); room.tail = work.catch(() => {});
    const value = await work;
    response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(wire.reply(packet, { epoch, value })) + '\n');
  } catch (e) {
    if (packet) response.writeHead(200).end(JSON.stringify(wire.reply(packet, null, { code: /^[A-Z_]+$/.test(e.message) ? e.message : 'MEDIA_ERROR', message: 'Media effect failed' })) + '\n');
    else response.writeHead(400).end();
  } finally { clearTimeout(deadline); pending--; }
});
server.headersTimeout = 5000; server.requestTimeout = 5000; server.maxConnections = 64;
server.listen(8080, '0.0.0.0');
process.once('SIGTERM', () => { worker.close(); server.close(() => process.exit()); });
