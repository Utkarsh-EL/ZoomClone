import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCommand, tokenize } from "../scripts/command-console.ts";

test("tokenizer groups quoted words and rejects unterminated quotes and control characters", () => {
  assert.deepEqual(tokenize('client send Alice "hello there"'), ["client", "send", "Alice", "hello there"]);
  assert.deepEqual(tokenize('meeting create "Say \\"hi\\""'), ["meeting", "create", 'Say "hi"']);
  assert.deepEqual(tokenize('a "" b'), ["a", "", "b"]);
  assert.throws(() => tokenize('client send Alice "oops'), /UNTERMINATED_QUOTE/);
  assert.throws(() => tokenize("status\u0007"), /CONTROL_CHARACTERS/);
  assert.throws(() => tokenize("x ".repeat(40)), /TOO_MANY_ARGUMENTS/);
  assert.throws(() => tokenize("x".repeat(2001)), /COMMAND_TOO_LONG/);
});

test("console grammar maps to the typed dashboard operations", () => {
  assert.deepEqual(parseCommand("help"), { kind: "help" });
  assert.deepEqual(parseCommand("  status "), { kind: "status" });
  assert.deepEqual(parseCommand("node add server"), { kind: "node", action: "add", role: "runtime" });
  assert.deepEqual(parseCommand("node add raft"), { kind: "node", action: "add", role: "consensus" });
  assert.deepEqual(parseCommand("node crash consensus-1"), { kind: "node", action: "crash", target: "consensus-1" });
  assert.deepEqual(parseCommand('meeting create "Weekly Sync"'), { kind: "meeting", action: "create", title: "Weekly Sync" });
  assert.deepEqual(parseCommand("meeting close weekly-sync-1234"), { kind: "meeting", action: "close", target: "weekly-sync-1234" });
  assert.deepEqual(parseCommand("client create Alice"), { kind: "client", action: "create", name: "Alice" });
  assert.deepEqual(parseCommand('client join Alice weekly-sync-1234 "Alice L"'), { kind: "client", action: "join", target: "Alice", code: "weekly-sync-1234", displayName: "Alice L" });
  assert.deepEqual(parseCommand('client send Bob "hi; there | you"'), { kind: "client", action: "send", target: "Bob", message: "hi; there | you" });
  assert.deepEqual(parseCommand("client crash Bob"), { kind: "client", action: "crash", target: "Bob" });
  assert.deepEqual(parseCommand("lookup service coordinators from peer-2"), { kind: "lookup", namespace: "service", name: "coordinators", from: "peer-2" });
  assert.deepEqual(parseCommand("sql SELECT 1"), { kind: "sql", query: "SELECT 1" });
});

test("console rejects unknown syntax, shell metacharacters and bad targets", () => {
  for (const bad of ["rm -rf /", "node crash x; ls", "node add vm", "node crash", "status now", "client send Bob", "meeting create", "client join Alice",
    "node crash `whoami`", "node crash $(id)", "client crash ../../etc", "node restart a>b", "lookup peer x", ""])
    assert.throws(() => parseCommand(bad), Error, bad);
});
