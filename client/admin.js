// Milestone 5 admin dashboard. All values come from the supervisor's read-only
// observation endpoints; buttons call the same fenced supervisor operations as
// the CLI. Text is always inserted with textContent, never as HTML.

const token = (() => {
  const fromHash = location.hash.slice(1);
  if (/^[a-f0-9]{64}$/.test(fromHash)) { sessionStorage.setItem("zoomAdminToken", fromHash); history.replaceState(null, "", location.pathname); return fromHash; }
  return sessionStorage.getItem("zoomAdminToken") ?? "";
})();

const $ = (id) => document.getElementById(id);
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v; else if (k.startsWith("on")) el.addEventListener(k.slice(2), v); else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
const svg = (tag, attrs = {}) => { const el = document.createElementNS("http://www.w3.org/2000/svg", tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); return el; };
const kv = (label, value) => h("span", { class: "kv" }, label + " ", h("b", {}, value ?? "—"));
const short = (id) => (id ? String(id).slice(0, 8) : "—");
const clock = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : d.toLocaleTimeString([], { hour12: false }); };

async function api(path, body) {
  const response = await fetch("/api/" + path, { method: body ? "POST" : "GET", headers: { Authorization: "Bearer " + token, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, cache: "no-store" });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(value.error ?? `HTTP ${response.status}`);
  return value;
}
function toast(text, bad = false) {
  const el = h("div", { class: "toast" + (bad ? " bad" : "") }, text); document.body.append(el); setTimeout(() => el.remove(), bad ? 6000 : 3500);
}

const busy = new Set();
function actionButton(label, action, target, { danger = false, disabled = false, confirm: ask } = {}) {
  const key = action + ":" + (target ?? "");
  const button = h("button", { type: "button", class: (danger ? "danger" : "") + (busy.has(key) ? " busy" : ""), disabled: disabled || busy.size > 0 }, busy.has(key) ? label + "…" : label);
  button.addEventListener("click", async () => {
    if (ask && !window.confirm(ask)) return;
    busy.add(key); render();
    try { await api("action", { action, target }); toast(`${label} ${target ?? ""}: done`); }
    catch (error) { toast(`${label} ${target ?? ""}: ${error.message}`, true); }
    finally { busy.delete(key); await refresh(); }
  });
  return button;
}

let overview = null, comms = null, lastLookup = null, timelineSeq = 0;
const timelineEntries = [];

function renderChips() {
  const chips = $("chips"); chips.replaceChildren();
  if (!overview) return chips.append(h("span", { class: "chip warn" }, "Connecting…"));
  const r = overview.raft ?? {}, m = overview.meeting ?? {};
  chips.append(
    h("span", { class: "chip " + (overview.phase === "running" ? "ok" : "warn") }, overview.phase === "running" ? "Running" : overview.phase),
    h("span", { class: "chip " + (r.hasQuorum ? "ok" : "bad") }, `Raft quorum ${r.reachableVoters ?? 0}/${r.voters ?? 0} (need ${r.quorum ?? "?"})`),
    h("span", { class: "chip " + (m.consistent ? "ok" : "bad") }, m.consistent ? `Meeting serving · gen ${m.generation}` : "Meeting paused / recovering"),
    h("span", { class: "chip " + (overview.media?.status === "listening" ? "ok" : "bad") }, "SFU " + (overview.media?.status ?? "?")),
    h("span", { class: "chip" }, "Observed " + clock(overview.observedAt)));
}

function renderConsensus() {
  const box = $("consensus"); box.replaceChildren();
  for (const [i, c] of (overview?.consensus ?? []).entries()) {
    const down = !c.alive || c.role === "Unreachable";
    box.append(h("div", { class: "tile" + (c.role === "Leader" ? " leader" : "") + (down ? " down" : "") },
      h("div", { class: "name" }, c.name, h("span", { class: "badge " + (c.role === "Leader" ? "leader" : down ? "down" : "") }, c.role)),
      kv("Term", c.term), kv("Commit / applied", c.commit !== undefined ? `${c.commit} / ${c.applied}` : null), kv("Address", c.address),
      h("div", { class: "actions" },
        actionButton("Crash", "crash-consensus", i + 1, { danger: true, disabled: !c.alive }),
        actionButton("Restart", "restart-consensus", i + 1, { disabled: c.alive }))));
  }
  const r = overview?.raft ?? {};
  $("quorum-note").textContent = r.voters
    ? `${r.voters} voters, majority quorum ${r.quorum}. Up to ${r.voters - r.quorum} can fail and the cluster still commits. ${r.hasQuorum ? `Leader: ${r.leader}, term ${r.term}.` : "No quorum: no new assignments or takeovers can commit until enough voters return."}`
    : "";
}

function renderOwnership() {
  const m = overview?.meeting ?? {}, box = $("ownership"); box.replaceChildren();
  const raft = h("div", { class: "side" }, h("h3", {}, "Raft assignment (replicated)"), kv("Meeting", m.code), kv("Owner", m.ownerName), kv("Generation", m.generation),
    kv("Phase", m.assignmentPhase), kv("Renewal revision", m.renewalRevision), m.raftError ? h("span", { class: "kv" }, "⚠ " + m.raftError) : null);
  const sql = h("div", { class: "side" }, h("h3", {}, "PostgreSQL owner fence"), kv("Phase", m.sqlPhase), kv("Owner", m.sqlOwner), kv("Generation", m.sqlGeneration),
    kv("Event seq", m.eventSeq), m.sqlError ? h("span", { class: "kv" }, "⚠ " + m.sqlError) : null);
  box.append(raft, h("div", { class: "link " + (m.consistent ? "ok" : "bad") }, m.consistent ? "✓ agree" : "✗ differ"), sql);
  const rt = $("runtimes"); rt.replaceChildren();
  for (const [i, r] of (overview?.runtimes ?? []).entries()) {
    rt.append(h("div", { class: "tile" + (r.owner ? " owner" : "") + (!r.alive ? " down" : "") },
      h("div", { class: "name" }, r.name, h("span", { class: "badge " + (r.owner ? "owner" : !r.alive ? "down" : "") }, r.owner ? "Owner" : r.alive ? "Spare" : "Crashed")),
      kv("Incarnation", short(r.incarnation)), kv("Registered revision", r.registeredRevision),
      h("div", { class: "actions" },
        actionButton("Crash", "crash-server", i + 1, { danger: true, disabled: !r.alive }),
        actionButton("Restart", "restart-server", i + 1, { disabled: r.alive, confirm: "Restarting a meeting server also restarts the SFU and every client so they learn its new route. Every open participant page stops working and must be reopened at its new URL (listed in the Clients panel). Continue?" }))));
  }
}

function ringAngle(hex) { if (!hex) return 0; const top = Number(BigInt("0x" + hex) >> 96n); return (top / 2 ** 32) * Math.PI * 2 - Math.PI / 2; }
function renderRing() {
  const peers = overview?.discovery ?? [], el = $("ring"); el.replaceChildren();
  const defs = svg("defs");
  for (const [id, color] of [["arrow", "#2463d4"], ["arrow-hop", "#e08a00"]]) {
    const marker = svg("marker", { id, viewBox: "0 0 10 10", refX: "9", refY: "5", markerWidth: "6", markerHeight: "6", orient: "auto-start-reverse" });
    marker.append(svg("path", { d: "M 0 0 L 10 5 L 0 10 z", fill: color })); defs.append(marker);
  }
  el.append(defs, svg("circle", { class: "circle", cx: 160, cy: 160, r: 120 }));
  const pos = new Map();
  for (const p of peers) {
    const known = p.ringId ?? pos.get(p.name);
    const a = ringAngle(known ?? null) || (peers.indexOf(p) / Math.max(1, peers.length)) * Math.PI * 2;
    pos.set(p.name, { x: 160 + 120 * Math.cos(a), y: 160 + 120 * Math.sin(a), a, p });
  }
  const line = (from, to, cls) => { if (!from || !to || from === to) return; const dx = to.x - from.x, dy = to.y - from.y, d = Math.hypot(dx, dy) || 1;
    el.append(svg("line", { class: cls, x1: from.x + dx / d * 12, y1: from.y + dy / d * 12, x2: to.x - dx / d * 13, y2: to.y - dy / d * 13 })); };
  for (const [name, at] of pos) {
    for (const f of new Set(at.p.fingers ?? [])) if (f !== at.p.successors?.[0]) line(at, pos.get(f), "finger");
    line(at, pos.get(at.p.successors?.[0]), "succ");
  }
  if (lastLookup) {
    // Draw only the route that worked; unreachable attempts are listed in text.
    const path = []; for (const hop of lastLookup.hops) if (!hop.unreachable && path.at(-1) !== hop.peer) path.push(hop.peer);
    if (lastLookup.owner && path.at(-1) !== lastLookup.owner) path.push(lastLookup.owner);
    for (let i = 1; i < path.length; i++) line(pos.get(path[i - 1]), pos.get(path[i]), "hop");
    const a = ringAngle(lastLookup.ringKey); el.append(svg("circle", { class: "key", cx: 160 + 120 * Math.cos(a), cy: 160 + 120 * Math.sin(a), r: 5 }));
  }
  for (const [name, at] of pos) {
    el.append(svg("circle", { class: "node" + (at.p.alive ? "" : " down"), cx: at.x, cy: at.y, r: 11 }));
    const t = svg("text", { x: at.x + (Math.cos(at.a) >= 0 ? 15 : -15), y: at.y + 4, "text-anchor": Math.cos(at.a) >= 0 ? "start" : "end" }); t.textContent = name; el.append(t);
  }
  const box = $("discovery"); box.replaceChildren();
  for (const [i, p] of peers.entries()) {
    box.append(h("div", { class: "tile" + (!p.alive ? " down" : "") },
      h("div", { class: "name" }, p.name, h("span", { class: "badge " + (!p.alive ? "down" : "") }, p.alive ? (p.error ? "?" : "up") : "Crashed")),
      kv("Ring ID", p.ringId ? p.ringId.slice(0, 6) + "…" : null), kv("Next", p.successors?.[0]), kv("Prev", p.predecessor),
      kv("Fingers", (p.fingers ?? []).join(", ") || null),
      h("div", { class: "actions" }, actionButton("Crash", "crash-peer", i + 1, { danger: true, disabled: !p.alive }), actionButton("Restart", "restart-peer", i + 1, { disabled: p.alive }))));
  }
  const from = $("lookup-from"), keep = from.value; from.replaceChildren(...peers.map((p, i) => h("option", { value: i + 1 }, p.name))); if (keep) from.value = keep;
}

function renderParticipants() {
  const box = $("participants"); box.replaceChildren();
  for (const p of overview?.participants ?? []) {
    const down = !p.alive;
    box.append(h("div", { class: "tile" + (down ? " down" : "") },
      h("div", { class: "name" }, p.name, h("span", { class: "badge " + (p.connection === "connected" ? "ok" : down ? "down" : "") }, down ? "Crashed" : p.connection)),
      kv("Event cursor", p.cursor), p.left ? h("span", { class: "kv" }, "Left the meeting") : null,
      h("div", { class: "actions" },
        p.url && p.alive ? h("a", { href: p.url, target: "_blank", rel: "noopener" }, "Open page") : null,
        actionButton("Crash", "crash-client", p.name, { danger: true, disabled: down }),
        actionButton("Restart", "restart-client", p.name, { disabled: !down }))));
  }
  const media = overview?.media ?? {}, up = media.status === "listening", m = $("media"); m.replaceChildren();
  m.append(h("div", { class: "tile" + (up ? "" : " down") }, h("div", { class: "name" }, "Media SFU", h("span", { class: "badge " + (up ? "ok" : "down") }, media.status ?? "?")),
    h("span", { class: "kv" }, "Chat and meeting state keep working while media is down."),
    h("div", { class: "actions" }, actionButton("Crash", "crash-media", undefined, { danger: true, disabled: !up }), actionButton("Restart", "restart-media", undefined, { disabled: up }))));
}

function renderTimeline() {
  const list = $("timeline"), atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 30;
  list.replaceChildren(...timelineEntries.slice(-200).map(e => h("li", { class: e.kind }, h("time", {}, clock(e.time)), h("span", {}, e.text))));
  if (atBottom) list.scrollTop = list.scrollHeight;
}

function renderComms() {
  if (!comms) return;
  $("lamport-check").textContent = `Lamport-stamped, paired by request ID · ${comms.lamport.checked} paired messages checked, ${comms.lamport.violations} receive-before-send violations`;
  $("counts").replaceChildren(...Object.entries(comms.counts).sort((a, b) => b[1] - a[1]).map(([k, n]) => h("span", {}, `${k} ×${n}`)));
  $("feed").replaceChildren(...comms.messages.slice().reverse().map(m => h("tr", {}, h("td", {}, clock(m.time)), h("td", {}, m.from), h("td", {}, m.to), h("td", {}, m.kind), h("td", {}, m.sendLamport ?? ""), h("td", {}, m.receiveLamport ?? ""))));
}

function render() {
  $("banner").hidden = !overview?.recoveryError; $("banner").textContent = overview?.recoveryError ? "Recovery loop reported: " + overview.recoveryError : "";
  renderChips(); renderConsensus(); renderOwnership(); renderRing(); renderParticipants();
}

let refreshing = false;
async function refresh() {
  if (refreshing) return; refreshing = true;
  try {
    overview = await api("overview");
    const t = await api("timeline?after=" + timelineSeq);
    for (const e of t.entries) { timelineEntries.push(e); timelineSeq = Math.max(timelineSeq, e.seq); }
    render(); renderTimeline();
  } catch (error) { $("banner").hidden = false; $("banner").textContent = "Supervisor unreachable: " + error.message + ". The lab may have been stopped."; }
  finally { refreshing = false; }
}
async function refreshComms() { try { comms = await api("communication"); renderComms(); } catch {} }

$("lookup-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const list = $("lookup-result"); list.replaceChildren(h("li", {}, "Tracing…"));
  try {
    lastLookup = await api("lookup", { from: Number($("lookup-from").value), namespace: $("lookup-namespace").value, name: $("lookup-name").value.trim() });
    list.replaceChildren(
      h("li", {}, `Key ${lastLookup.namespace}/${lastLookup.key} hashes to ring position ${lastLookup.ringKey.slice(0, 8)}…`),
      ...lastLookup.hops.map(x => h("li", { class: x.unreachable ? "bad" : "" }, x.unreachable ? `${x.peer}: ${x.result}`
        : (x.retried ? "(retry) " : "") + (x.owner ? `${x.peer}: key falls between me and my successor → owner is ${x.owner}` : x.next ? `${x.peer}: forwards to ${x.next} (closest preceding finger or successor)` : `${x.peer}: no route`))),
      h("li", {}, lastLookup.owner
        ? `Resolved at ${lastLookup.owner} in ${lastLookup.hops.filter(x => !x.unreachable).length} answered hop(s)${lastLookup.excluded?.length ? `, routing around ${lastLookup.excluded.join(", ")}` : ""}. Record: ${lastLookup.record ? JSON.stringify(lastLookup.record.value).slice(0, 160) : "none stored (lookup still routed)"}`
        : `Lookup did not resolve${lastLookup.excluded?.length ? ` (unreachable: ${lastLookup.excluded.join(", ")})` : ""}`));
    renderRing();
  } catch (error) { list.replaceChildren(h("li", {}, "Lookup failed: " + error.message)); }
});

const PRESETS = {
  "Owner fence": "SELECT meeting_id, code, generation, phase, runtime_id, incarnation, seq FROM zoom.inspect_ownership",
  "Screen-share holder & queue": "SELECT state->'holder' AS holder, state->'queue' AS queue, state->'grantVersion' AS grant_version FROM zoom.inspect_state",
  "Recent events": "SELECT seq, generation, lamport, kind, payload, committed_at FROM zoom.inspect_events ORDER BY seq DESC LIMIT 25",
  "Events per generation": "SELECT generation, count(*) AS events, min(seq) AS first_seq, max(seq) AS last_seq FROM zoom.inspect_events GROUP BY generation ORDER BY generation",
  "Stable outcomes": "SELECT participant_id, command_id, outcome FROM zoom.inspect_outcomes ORDER BY (outcome->>'seq')::bigint DESC NULLS LAST LIMIT 25",
  "Media intentions": "SELECT seq, generation, desired FROM zoom.inspect_media_intentions ORDER BY seq DESC LIMIT 20",
  "Private groups": "SELECT g.name, count(m.participant_id) AS members, g.seq AS messages FROM zoom.inspect_groups g LEFT JOIN zoom.inspect_group_members m USING (meeting_id, group_id) GROUP BY g.name, g.seq",
  "Try a write (rejected)": "WITH gone AS (DELETE FROM zoom.inspect_events RETURNING seq) SELECT count(*) FROM gone",
};
$("presets").replaceChildren(...Object.entries(PRESETS).map(([label, sql]) => h("button", { type: "button", onclick: () => { $("sql").value = sql; runSql(); } }, label)));
$("sql").value = PRESETS["Owner fence"];
async function runSql() {
  const status = $("sql-status"), table = $("sql-result"); status.textContent = "Running…";
  try {
    const r = await api("sql", { sql: $("sql").value });
    status.textContent = `${r.rowCount} row(s) in ${r.elapsedMs} ms${r.truncated ? " (truncated)" : ""} · observed ${clock(r.observedAt)}`;
    const cell = (v) => v === null ? "NULL" : typeof v === "object" ? JSON.stringify(v) : String(v);
    table.replaceChildren(h("thead", {}, h("tr", {}, r.columns.map(c => h("th", {}, c)))), h("tbody", {}, r.rows.map(row => h("tr", {}, r.columns.map(c => h("td", { title: cell(row[c]) }, cell(row[c])))))));
  } catch (error) { status.textContent = "Rejected: " + error.message; table.replaceChildren(); }
}
$("sql-form").addEventListener("submit", (event) => { event.preventDefault(); runSql(); });

if (!token) { $("banner").hidden = false; $("banner").textContent = "Missing admin token. Open the dashboard with the URL printed by npm run demo:start or npm run demo:admin."; }
else { await refresh(); await refreshComms(); runSql(); setInterval(refresh, 1000); setInterval(refreshComms, 2500); }
