import { randomUUID } from "node:crypto";
import { Database, createPool } from "../storage/database.ts";
import { MeetingStore } from "../storage/meeting-store.ts";
import { HelperClient } from "./helper-client.ts";
import { DiscoveryClient } from "./discovery-client.ts";
import { DiscoveredHelpers } from "./discovered-helpers.ts";
import { LeaderRoute } from "./helper-route.ts";
import { RuntimeAgent, type RuntimeOptions } from "./runtime-agent.ts";
import { serveRuntime } from "./runtime-rpc.ts";
import { serveParticipants } from "./participant-gateway.ts";
import { ControlWire } from "./wire.ts";
import { mediaRouteEffect, provisionMedia, type MediaRoute } from "../media/provision.ts";
import type { RuntimeMedia } from "../media/runtime-media.ts";

export interface MeetingRuntimeConfig extends Omit<RuntimeOptions, "incarnation"> {
  incarnation?: string;
  address: string;
  token: string;
  callers: string[];
  helpers: { helperId: string; address: string }[];
  discovery?: { bootstraps: string[]; token: string; timeoutMs?: number };
  helperToken: string;
  helperTimeoutMs?: number;
  connectionString: string;
  runtimeConnectionString: string;
  participants?: { address: string; token: string; timeoutMs?: number };
  media?: { routes: MediaRoute[] };
}

/** Composition only: the activation protocol remains in RecoveryController,
 * SQL ownership stays in MeetingStore, and authority stays in RuntimeAuthority. */
export async function startMeetingRuntime(config: MeetingRuntimeConfig, report: (meetingId: string, error?: Error) => void) {
  const identity = { clusterId: config.clusterId, nodeId: config.runtimeId, incarnation: config.incarnation ?? randomUUID() };
  const wire = new ControlWire(identity);
  const helper = config.discovery
    ? new DiscoveredHelpers({ identity, token: config.helperToken, timeoutMs: config.helperTimeoutMs,
      discovery: new DiscoveryClient({ ...config.discovery, identity }, wire) }, wire)
    : new LeaderRoute(config.helpers.map(route => new HelperClient({ ...route, ...identity,
      token: config.helperToken, timeoutMs: config.helperTimeoutMs }, wire)));
  const db = await Database.open({ clusterId: config.clusterId, connectionString: config.connectionString });
  const pool = createPool(config.runtimeConnectionString);
  const store = new MeetingStore(db, pool);
  // Do not copy credentials or endpoint configuration into the public identity.
  const abort = new AbortController();
  let agent: RuntimeAgent | undefined;
  let service: Awaited<ReturnType<typeof serveRuntime>> | undefined;
  let participants: Awaited<ReturnType<typeof serveParticipants>> | undefined;
  let media: RuntimeMedia | undefined;
  try {
    if (config.media) {
      if (!config.participants) throw new Error("MEDIA_REQUIRES_PARTICIPANTS");
      media = provisionMedia(config.media.routes, wire);
    }
    agent = new RuntimeAgent(helper, store, { ...identity, runtimeId: config.runtimeId, expectedRevision: config.expectedRevision,
      intervalMs: config.intervalMs, readinessMs: config.readinessMs, maxMeetings: config.maxMeetings });
    const installed = media;
    service = await serveRuntime(agent, { address: config.address, token: config.token, callers: config.callers, wire,
      ...(installed ? { media: { install: route => installed.install(mediaRouteEffect(route, wire)), remove: meetingId => installed.remove(meetingId) } } : {}) });
    if (config.participants) participants = await serveParticipants(agent, store, { ...config.participants, wire, media });
    const scheduled = agent.run({ signal: abort.signal, report });
    let closing: Promise<void> | undefined;
    const close = () => {
      closing ??= (async () => {
        abort.abort(); agent!.stop();
        try {
          await Promise.all([service!.close(), participants?.close()]); await scheduled.catch(() => {});
          await media?.close();
        }
        finally { await pool.end(); await db.close(); }
      })();
      return closing;
    };
    // Terminal registration/revocation also releases resources when no external
    // supervisor is present. close waits for the raw scheduler, never itself.
    const done = scheduled.then(close, async error => { await close().catch(() => {}); throw error; });
    void done.catch(() => {});
    return { agent, store, address: service.address, participantAddress: participants?.address, done, close };
  } catch (error) {
    abort.abort(); agent?.stop();
    await Promise.allSettled([service?.close(), participants?.close()]);
    await media?.close().catch(() => {});
    await pool.end(); await db.close(); throw error;
  }
}
