import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve, relative, isAbsolute } from "node:path";
import { projectRoot } from "./coordinator-build.ts";
import { secret, writeJSON } from "./demo-state.ts";
import { UUID_PATTERN } from "../coordination/wire.ts";

/** Fresh-only application backend: every Start allocates a new run namespace.
 * Nothing here reopens or imports an earlier run. */

export type NodeRole = "discovery" | "consensus" | "runtime" | "media";
export const ROLES: readonly NodeRole[] = ["discovery", "consensus", "runtime", "media"];
export interface BackendConfig { discoveryPeers: number; consensusNodes: number; meetingServers: number; mediaServers: number }
export const LIMITS = { min: 1, max: 5, liveMax: 7 } as const;
export const DEFAULT_CONFIG: BackendConfig = { discoveryPeers: 4, consensusNodes: 3, meetingServers: 2, mediaServers: 1 };
export const DEMO_PEOPLE = ["Alice", "Bob", "Charlie", "Outsider"] as const;
export const DEMO_MEETING_TITLE = "Course Demo";
/** A preset with `scenario: "demo"` also creates the course demo meeting and joins its four clients. */
export const PRESETS: { id: string; label: string; config: BackendConfig; note: string; scenario?: "demo" }[] = [
  { id: "demo", label: "Course Demo", config: DEFAULT_CONFIG, scenario: "demo", note: "Assignment Demo counts, plus a meeting with Alice, Bob, Charlie and Outsider already joined. npm run demo:start opens this." },
  { id: "assignment", label: "Assignment Demo", config: DEFAULT_CONFIG, note: "4 peers for P2P lookup, 3 voters (tolerates 1 failure), a spare meeting server." },
  { id: "resilient", label: "Fault Tolerant", config: { discoveryPeers: 5, consensusNodes: 5, meetingServers: 3, mediaServers: 2 }, note: "5 voters tolerate 2 failures; 2 spare meeting servers." },
  { id: "minimal", label: "Minimal", config: { discoveryPeers: 1, consensusNodes: 1, meetingServers: 1, mediaServers: 1 }, note: "Smallest working backend. No failure tolerance." },
];
const FIELD: Record<keyof BackendConfig, NodeRole> = { discoveryPeers: "discovery", consensusNodes: "consensus", meetingServers: "runtime", mediaServers: "media" };

export function validateConfig(input: unknown): BackendConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("INVALID_BACKEND_CONFIG");
  const value = input as Record<string, unknown>;
  const keys = Object.keys(FIELD) as (keyof BackendConfig)[];
  if (Object.keys(value).some(k => !(keys as string[]).includes(k))) throw new Error("INVALID_BACKEND_CONFIG");
  const config = {} as BackendConfig;
  for (const key of keys) {
    const n = value[key];
    if (typeof n !== "number" || !Number.isInteger(n) || n < LIMITS.min || n > LIMITS.max) throw new Error(`INVALID_${key.toUpperCase()}_COUNT`);
    config[key] = n;
  }
  return config;
}

/** Plain-language consequences of a configuration, shown under the setup form. */
export function configHints(config: BackendConfig): string[] {
  const hints: string[] = [];
  const quorum = Math.floor(config.consensusNodes / 2) + 1, tolerated = config.consensusNodes - quorum;
  if (config.discoveryPeers < 4) hints.push(`The assignment's P2P evidence asks for at least 4 discovery peers; ${config.discoveryPeers} still runs.`);
  if (tolerated === 0) hints.push(`${config.consensusNodes} consensus node${config.consensusNodes > 1 ? "s" : ""} need${config.consensusNodes > 1 ? "" : "s"} all ${quorum} for quorum: no consensus node can fail.`);
  if (config.consensusNodes % 2 === 0) hints.push(`${config.consensusNodes} voters tolerate the same ${tolerated} failure${tolerated === 1 ? "" : "s"} as ${config.consensusNodes - 1}.`);
  if (config.meetingServers === 1) hints.push("With one meeting server there is no spare for failover.");
  return hints;
}

export interface NodeRecord {
  id: string; role: NodeRole; name: string; status: "configured" | "adding" | "draining" | "retired";
  address?: string; dataDir?: string; controlPort?: number; mediaPort?: number;
}
export interface MeetingRecord {
  id: string; code: string; title: string; createdAt: string; createdBy: string;
  mediaNodeId: string | null; roomToken: string; status: "creating" | "open" | "closing" | "closed";
}
export interface ClientRecord {
  id: string; name: string; capability: string; createdAt: string;
  /** `left` is cached once the journal records a durable leave; a later join of the same meeting gets a new identity. */
  sessions: { meetingId: string; revision: number; participantId: string | null; displayName: string; left?: boolean }[];
}
export interface BackendState {
  version: 1; runId: string; clusterId: string; config: BackendConfig; createdAt: string;
  storageRoot: string; controllerId: string;
  helperToken: string; discoveryToken: string; runtimeToken: string; participantToken: string; runtimePassword: string; mediaAdminToken: string;
  announcementGeneration: number;
  nodes: NodeRecord[]; meetings: MeetingRecord[]; clients: ClientRecord[];
  counters: Record<NodeRole, number>;
}

export function appRoot(): string {
  const root = resolve(process.env.ZOOM_APP_ROOT ?? join(projectRoot, ".local", "app"));
  const inside = relative(resolve(projectRoot, ".local"), root);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) throw new Error("APP_ROOT_MUST_BE_INSIDE_PROJECT_LOCAL");
  return root;
}

export const ROLE_LABEL: Record<NodeRole, string> = { discovery: "peer", consensus: "consensus", runtime: "server", media: "media" };
export function newState(runId: string, clusterId: string, storageRoot: string, config: BackendConfig): BackendState {
  return { version: 1, runId, clusterId, config, createdAt: new Date().toISOString(), storageRoot, controllerId: randomUUID(),
    helperToken: secret(), discoveryToken: secret(), runtimeToken: secret(), participantToken: secret(), runtimePassword: secret(), mediaAdminToken: secret(),
    announcementGeneration: 1, nodes: [], meetings: [], clients: [], counters: { discovery: 0, consensus: 0, runtime: 0, media: 0 } };
}
export function addNode(state: BackendState, role: NodeRole, extra: Partial<NodeRecord> = {}): NodeRecord {
  const index = ++state.counters[role];
  const node: NodeRecord = { id: randomUUID(), role, name: `${ROLE_LABEL[role]}-${index}`, status: "configured", ...extra };
  if (state.nodes.some(n => n.id === node.id || (n.address && n.address === node.address))) throw new Error("DUPLICATE_NODE_IDENTITY");
  state.nodes.push(node); return node;
}
export function activeNodes(state: BackendState, role: NodeRole): NodeRecord[] { return state.nodes.filter(n => n.role === role && n.status !== "retired"); }

const CODE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export function meetingCode(title: string, taken: (code: string) => boolean): string {
  const base = title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20) || "meeting";
  for (let i = 0; i < 50; i++) {
    const code = `${base}-${Math.floor(1000 + Math.random() * 9000)}`.replace(/^-/, "");
    if (CODE.test(code) && !taken(code)) return code;
  }
  throw new Error("NO_FREE_MEETING_CODE");
}
export function validTitle(title: unknown): string {
  if (typeof title !== "string") throw new Error("MEETING_TITLE_REQUIRED");
  const t = title.trim().replace(/\s+/g, " ");
  if (!t || t.length > 60) throw new Error("MEETING_TITLE_1_TO_60_CHARACTERS");
  return t;
}
export function validName(name: unknown): string {
  if (typeof name !== "string") throw new Error("NAME_REQUIRED");
  const t = name.trim().replace(/\s+/g, " ");
  if (!t || t.length > 40 || /[\u0000-\u001f]/.test(t)) throw new Error("NAME_1_TO_40_CHARACTERS");
  return t;
}

export async function saveState(root: string, state: BackendState) { await writeJSON(join(root, "backend.json"), state); }
export async function loadState(root: string): Promise<BackendState> {
  const state = JSON.parse(await readFile(join(root, "backend.json"), "utf8"));
  if (state.version !== 1 || !UUID_PATTERN.test(state.runId) || !UUID_PATTERN.test(state.clusterId) || !Array.isArray(state.nodes)) throw new Error("INCOMPATIBLE_OR_DAMAGED_BACKEND_MANIFEST");
  validateConfig(state.config);
  return state;
}
