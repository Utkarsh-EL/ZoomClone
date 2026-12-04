import { participantToken, participantURL } from "../coordination/participant-protocol.ts";
import { ControlWire, UUID_PATTERN } from "../coordination/wire.ts";
import { kernelClient } from "./kernel-client.ts";
import { observeEffects } from "./observations.ts";
import { RuntimeMedia } from "./runtime-media.ts";

export interface MediaRoute { meetingId: string; address: string; nodeId: string; token: string; observationPath: string }

/** Validates one supervisor-provisioned route. One SFU node address may serve
 * several meetings: each meeting has its own room capability token. */
export function mediaRouteEffect(route: MediaRoute, wire: ControlWire) {
  const url = new URL(route.address);
  participantURL(url.host); participantToken(route.token);
  if (url.protocol !== "http:" || url.pathname !== "/" || url.search || url.hash || url.username || url.password
    || !UUID_PATTERN.test(route.nodeId) || !UUID_PATTERN.test(route.meetingId) || !route.observationPath || typeof route.observationPath !== "string") throw new Error("INVALID_MEDIA_ROUTES");
  return { meetingId: route.meetingId, effect: observeEffects(route.observationPath, kernelClient({ ...route, identity: wire.identity }, wire)) };
}

export function provisionMedia(routes: MediaRoute[], wire: ControlWire): RuntimeMedia {
  const meetings = new Set<string>(), observations = new Set<string>(), tokens = new Set<string>();
  return new RuntimeMedia(routes.map(route => {
    if (meetings.has(route.meetingId) || observations.has(route.observationPath) || tokens.has(route.token)) throw new Error("INVALID_MEDIA_ROUTES");
    meetings.add(route.meetingId); observations.add(route.observationPath); tokens.add(route.token);
    return mediaRouteEffect(route, wire);
  }));
}
