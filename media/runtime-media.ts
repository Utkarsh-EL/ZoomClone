import { MediaRoom, type MediaContext, type MediaRequest } from "./room.ts";
import { UUID_PATTERN } from "../coordination/wire.ts";

type Route = { meetingId: string; effect(request: MediaRequest): Promise<unknown> };

/** Only explicitly provisioned meetings allocate a room. No browser field can
 * select an SFU address/capability or create an unbounded room registry.
 * A runtime may start with no rooms; the supervisor installs a route per
 * meeting through the authenticated runtime control channel. */
export class RuntimeMedia {
  private readonly rooms = new Map<string, MediaRoom>();
  constructor(routes: Route[]) {
    if (routes.length > 128) throw new Error("INVALID_MEDIA_ROUTES");
    for (const route of routes) this.install(route);
  }
  has(meetingId: string): boolean { return this.rooms.has(meetingId); }
  get size(): number { return this.rooms.size; }
  /** Idempotent per meeting: an installed room keeps its serialized state. */
  install(route: Route): boolean {
    if (!UUID_PATTERN.test(route.meetingId)) throw new Error("INVALID_MEDIA_ROUTES");
    if (this.rooms.has(route.meetingId)) return false;
    if (this.rooms.size >= 128) throw new Error("INVALID_MEDIA_ROUTES");
    this.rooms.set(route.meetingId, new MediaRoom(route.effect));
    return true;
  }
  async remove(meetingId: string): Promise<boolean> {
    const room = this.rooms.get(meetingId); if (!room) return false;
    this.rooms.delete(meetingId); await room.close(); return true;
  }
  handle(meetingId: string, context: MediaContext, request: MediaRequest): Promise<unknown> {
    const room = this.rooms.get(meetingId);
    if (!room) return Promise.reject(new Error("MEDIA_UNPROVISIONED"));
    return room.handle(context, request);
  }
  async close(): Promise<void> {
    const results = await Promise.allSettled([...this.rooms.values()].map(room => room.close()));
    const failed = results.find(result => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }
}
