import type { Pool } from "pg";
import { UUID_PATTERN } from "../coordination/wire.ts";
import { createPool, transaction } from "./database.ts";

export const INSPECTION_VIEWS = [
  "zoom.inspect_ownership", "zoom.inspect_state", "zoom.inspect_events", "zoom.inspect_outcomes",
  "zoom.inspect_media_intentions", "zoom.inspect_groups", "zoom.inspect_group_members", "zoom.inspect_group_events",
] as const;

/** Rejects obviously non-query text early. Not a permission boundary. */
export function checkReadOnlySql(sql: string): string {
  if (typeof sql !== "string") throw new Error("SQL text required");
  const text = sql.trim().replace(/;\s*$/, "");
  if (!text) throw new Error("SQL text required");
  if (Buffer.byteLength(text) > 4000) throw new Error("SQL text too long (4000 bytes)");
  if (text.includes(";")) throw new Error("One statement only");
  const first = text.replace(/^(\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/, "").split(/\s|\(/)[0].toUpperCase();
  if (!["SELECT", "WITH", "TABLE", "VALUES", "EXPLAIN"].includes(first))
    throw new Error("Read-only queries only (SELECT, WITH, TABLE, VALUES, EXPLAIN)");
  return text;
}

/** Approved views only, through the restricted zoom_inspector role. */
export class StorageInspector {
  private readonly pool: Pool;
  private readonly clusterId: string;
  constructor(connectionString: string, clusterId: string) {
    if (!UUID_PATTERN.test(clusterId)) throw new Error("Cluster UUID required");
    this.clusterId = clusterId;
    this.pool = createPool(connectionString, 2);
  }
  async read(meetingId: string, limit = 100) {
    if (!UUID_PATTERN.test(meetingId)) throw new Error("Meeting UUID required");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error("Inspection limit must be 1–100");
    return transaction(
      this.pool,
      async (client) => {
        await client.query(
          "SET LOCAL statement_timeout='500ms'; SET LOCAL lock_timeout='100ms'; SET LOCAL idle_in_transaction_session_timeout='750ms'; SET LOCAL transaction_timeout='1500ms'",
        );
        const identity = await client.query(
          "SELECT cluster_id FROM zoom.inspect_identity",
        );
        if (
          identity.rowCount !== 1 ||
          identity.rows[0].cluster_id !== this.clusterId
        )
          throw new Error("Inspection cluster mismatch");
        const fence = await client.query(
          "SELECT * FROM zoom.inspect_ownership WHERE meeting_id=$1",
          [meetingId],
        );
        if (!fence.rowCount) throw new Error("Meeting unavailable");
        const rows = await client.query(
          "SELECT state FROM zoom.inspect_state WHERE meeting_id=$1",
          [meetingId],
        );
        if (!rows.rowCount) throw new Error("Durable state missing");
        const events = await client.query(
          "SELECT * FROM zoom.inspect_events WHERE meeting_id=$1 ORDER BY seq DESC LIMIT $2",
          [meetingId, limit],
        );
        const outcomes = await client.query(
          "SELECT * FROM zoom.inspect_outcomes WHERE meeting_id=$1 ORDER BY participant_id,command_id LIMIT $2",
          [meetingId, limit],
        );
        const owner = fence.rows[0];
        const result = {
          ownership: {
            ...owner,
            generation: Number(owner.generation),
            seq: Number(owner.seq),
          },
          state: rows.rows[0].state,
          events: events.rows,
          outcomes: outcomes.rows,
          observedAt: new Date().toISOString(),
          limit,
        };
        if (Buffer.byteLength(JSON.stringify(result)) > 1024 * 1024)
          throw new Error("Inspection result exceeds byte bound");
        return result;
      },
      true,
    );
  }
  /** Admin SQL panel. Safety comes from the zoom_inspector role (SELECT on
   * approved views only, read-only default), a READ ONLY transaction, the
   * extended protocol (one statement) and short timeouts; the keyword check
   * below only gives a friendlier error. */
  async query(sql: string, maxRows = 200) {
    const text = checkReadOnlySql(sql);
    if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > 500)
      throw new Error("Row limit must be 1–500");
    return transaction(
      this.pool,
      async (client) => {
        await client.query(
          "SET LOCAL statement_timeout='1000ms'; SET LOCAL lock_timeout='100ms'; SET LOCAL idle_in_transaction_session_timeout='1500ms'; SET LOCAL transaction_timeout='2500ms'",
        );
        const started = performance.now();
        const result = await client.query({ text, values: [], queryMode: "extended" } as any);
        const rows = result.rows.slice(0, maxRows);
        let json = JSON.stringify(rows);
        let kept = rows.length;
        while (Buffer.byteLength(json) > 256 * 1024 && kept > 1) {
          kept = Math.floor(kept / 2);
          json = JSON.stringify(rows.slice(0, kept));
        }
        return {
          columns: result.fields.map((f: { name: string }) => f.name),
          rows: rows.slice(0, kept),
          rowCount: result.rowCount ?? result.rows.length,
          truncated: kept < result.rows.length,
          elapsedMs: Math.round(performance.now() - started),
          observedAt: new Date().toISOString(),
        };
      },
      true,
    );
  }
  async close(): Promise<void> {
    await this.pool.end();
  }
}
