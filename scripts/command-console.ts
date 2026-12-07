/** Restricted admin console. A strict allowlisted grammar that maps to the
 * same typed operations as the dashboard buttons. No shell, no pipes, no
 * redirects, no substitutions, no file access. */

export type ConsoleOperation =
  | { kind: "help" } | { kind: "status" }
  | { kind: "node"; action: "add"; role: "discovery" | "consensus" | "runtime" | "media" }
  | { kind: "node"; action: "remove" | "crash" | "restart"; target: string }
  | { kind: "meeting"; action: "create"; title: string } | { kind: "meeting"; action: "close"; target: string }
  | { kind: "client"; action: "create"; name: string }
  | { kind: "client"; action: "join"; target: string; code: string; displayName?: string }
  | { kind: "client"; action: "send"; target: string; message: string }
  | { kind: "client"; action: "leave" | "stop" | "crash" | "restart" | "remove"; target: string }
  | { kind: "lookup"; namespace: "service" | "meeting"; name: string; from?: string }
  | { kind: "sql"; query: string };

export const HELP = [
  "status",
  "node add discovery|consensus|server|media",
  "node remove|crash|restart <node>          e.g. node crash consensus-1",
  "meeting create \"<title>\"",
  "meeting close <code>",
  "client create <name>",
  "client join <client> <code> [\"display name\"]",
  "client send <client> \"<message>\"",
  "client leave|stop|crash|restart|remove <client>",
  "lookup service|meeting <name> [from <peer>]",
  "sql <read-only query>",
].join("\n");

const ROLE: Record<string, "discovery" | "consensus" | "runtime" | "media"> = {
  discovery: "discovery", peer: "discovery", consensus: "consensus", raft: "consensus", server: "runtime", runtime: "runtime", media: "media", sfu: "media" };

/** Splits on spaces; double quotes group words; backslash escapes a quote. */
export function tokenize(input: string): string[] {
  if (typeof input !== "string") throw new Error("COMMAND_REQUIRED");
  if (input.length > 2000) throw new Error("COMMAND_TOO_LONG");
  if (/[\u0000-\u0008\u000b-\u001f]/.test(input)) throw new Error("CONTROL_CHARACTERS_NOT_ALLOWED");
  const tokens: string[] = []; let current = "", quoted = false, has = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "\\" && quoted && input[i + 1] === "\"") { current += "\""; i++; continue; }
    if (ch === "\"") { quoted = !quoted; has = true; continue; }
    if (!quoted && /\s/.test(ch)) { if (has || current) tokens.push(current); current = ""; has = false; continue; }
    current += ch; has = true;
  }
  if (quoted) throw new Error("UNTERMINATED_QUOTE");
  if (has || current) tokens.push(current);
  if (tokens.length > 32) throw new Error("TOO_MANY_ARGUMENTS");
  return tokens;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/;
function target(value: string | undefined): string {
  if (!value || !NAME.test(value)) throw new Error("TARGET_NAME_REQUIRED");
  return value;
}

export function parseCommand(input: string): ConsoleOperation {
  const raw = input.trim();
  if (/^sql\s/i.test(raw)) return { kind: "sql", query: raw.slice(4).trim() };
  // Everything except the sql passthrough rejects shell metacharacters outright.
  if (/[|&;<>`$]/.test(raw.replace(/"[^"]*"/g, ""))) throw new Error("SHELL_SYNTAX_NOT_SUPPORTED");
  const [verb, action, ...rest] = tokenize(raw);
  const lower = verb?.toLowerCase(), act = action?.toLowerCase();
  if (!lower) throw new Error("COMMAND_REQUIRED");
  if (lower === "help" && !action) return { kind: "help" };
  if (lower === "status" && !action) return { kind: "status" };
  if (lower === "node") {
    if (act === "add" && rest.length === 1 && ROLE[rest[0].toLowerCase()]) return { kind: "node", action: "add", role: ROLE[rest[0].toLowerCase()] };
    if ((act === "remove" || act === "crash" || act === "restart") && rest.length === 1) return { kind: "node", action: act, target: target(rest[0]) };
  }
  if (lower === "meeting") {
    if (act === "create" && rest.length === 1 && rest[0].trim()) return { kind: "meeting", action: "create", title: rest[0] };
    if (act === "close" && rest.length === 1) return { kind: "meeting", action: "close", target: target(rest[0]) };
  }
  if (lower === "client") {
    if (act === "create" && rest.length === 1) return { kind: "client", action: "create", name: target(rest[0]) };
    if (act === "join" && (rest.length === 2 || rest.length === 3)) return { kind: "client", action: "join", target: target(rest[0]), code: target(rest[1]), ...(rest[2] ? { displayName: rest[2] } : {}) };
    if (act === "send" && rest.length === 2 && rest[1].trim()) return { kind: "client", action: "send", target: target(rest[0]), message: rest[1] };
    if ((act === "leave" || act === "stop" || act === "crash" || act === "restart" || act === "remove") && rest.length === 1) return { kind: "client", action: act, target: target(rest[0]) };
  }
  if (lower === "lookup" && (act === "service" || act === "meeting") && (rest.length === 1 || (rest.length === 3 && rest[1].toLowerCase() === "from")))
    return { kind: "lookup", namespace: act, name: target(rest[0]), ...(rest[2] ? { from: target(rest[2]) } : {}) };
  throw new Error("UNKNOWN_COMMAND (type help)");
}
