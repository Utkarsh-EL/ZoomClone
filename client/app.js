// Administration UI. All state comes from the supervisor; actions call the same
// operations as the restricted console. Text is inserted with textContent only.
const token = (() => {
  const hash = location.hash.slice(1);
  if (/^[a-f0-9]{64}$/.test(hash)) { sessionStorage.setItem("zoomAppToken", hash); history.replaceState(null, "", location.pathname); return hash; }
  return sessionStorage.getItem("zoomAppToken") ?? "";
})();
const $ = id => document.getElementById(id);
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
const clock = iso => { const d = new Date(iso); return isNaN(d) ? "" : d.toLocaleTimeString([], { hour12: false }); };
const title = s => String(s).replace(/(^|[-\s])([a-z])/g, (_, a, b) => a + b.toUpperCase());
async function api(path, body) {
  const response = await fetch("/api/" + path, { method: body ? "POST" : "GET", cache: "no-store", headers: { Authorization: "Bearer " + token, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(value.error ?? `HTTP ${response.status}`);
  return value;
}
function toast(text, bad = false) { const el = h("div", { class: "toast" + (bad ? " bad" : ""), role: "status" }, text); document.body.append(el); setTimeout(() => el.remove(), bad ? 7000 : 3500); }

let setup = null, overview = null, selected = { kind: "lab", id: null }, tab = "overview", busy = 0, logSource = "selected", consoleHistory = [];
const collapsedGroups = new Set(JSON.parse(sessionStorage.getItem("zoomCollapsed") ?? "[]"));
let lastLookup = null;

async function act(label, work, { confirm: ask } = {}) {
  if (ask && !window.confirm(ask)) return;
  busy++; render();
  try { const r = await work(); toast(label + ": done"); return r; }
  catch (error) { toast(label + ": " + error.message, true); }
  finally { busy--; await refresh(); }
}
const button = (label, onclick, { danger, disabled, primary, title: tip } = {}) => h("button", { type: "button", class: danger ? "danger" : primary ? "primary" : "", disabled: disabled || busy > 0, title: tip, onclick }, label);

// ---------------------------------------------------------------- setup view
function renderSetup() {
  $("setup").hidden = false; $("lab").hidden = true; $("crumb").textContent = "Backend Setup"; $("top-actions").replaceChildren();
  const preset = $("preset");
  if (!preset.options.length) {
    preset.append(h("option", { value: "manual" }, "Manual Setup"), ...setup.presets.map(p => h("option", { value: p.id }, p.label)));
    const saved = JSON.parse(sessionStorage.getItem("zoomSetup") ?? "null") ?? setup.defaults;
    for (const k of Object.keys(setup.defaults)) $(k).value = saved[k];
    preset.addEventListener("change", () => {
      const p = setup.presets.find(x => x.id === preset.value);
      if (p) for (const [k, v] of Object.entries(p.config)) $(k).value = v;
      $("preset-note").textContent = p ? p.note : "No meetings or clients. Add them after starting.";
      updateHints();
    });
    for (const k of Object.keys(setup.defaults)) $(k).addEventListener("input", () => { preset.value = "manual"; $("preset-note").textContent = "No meetings or clients. Add them after starting."; updateHints(); });
    updateHints();
  }
}
function config() { return Object.fromEntries(Object.keys(setup.defaults).map(k => [k, Number($(k).value)])); }
async function updateHints() {
  const c = config(), list = $("hints"); sessionStorage.setItem("zoomSetup", JSON.stringify(c));
  const bad = Object.entries(c).filter(([, v]) => !Number.isInteger(v) || v < setup.limits.min || v > setup.limits.max);
  if (bad.length) { list.replaceChildren(...bad.map(([k]) => h("li", {}, `${title(k.replace(/([A-Z])/g, " $1").toLowerCase())}: whole number from ${setup.limits.min} to ${setup.limits.max}.`))); $("start").disabled = true; return; }
  $("start").disabled = false;
  try { const r = await api("hints?config=" + encodeURIComponent(JSON.stringify(c))); list.replaceChildren(...r.hints.map(x => h("li", {}, x))); } catch { list.replaceChildren(); }
}
$("start").addEventListener("click", async () => {
  // The operation ID survives reloads: a lost reply resolves the same Start.
  const operationId = sessionStorage.getItem("zoomStartOp") ?? crypto.randomUUID(); sessionStorage.setItem("zoomStartOp", operationId);
  $("start").disabled = true; $("setup-error").hidden = true;
  try { await api("start", { operationId, config: config() }); await refresh(); }
  catch (error) { $("setup-error").hidden = false; $("setup-error").textContent = error.message; $("start").disabled = false; }
});
function renderStarting() {
  renderSetup(); $("start").disabled = true; const list = $("progress"); list.hidden = false;
  list.replaceChildren(...(overview.progress ?? []).map(p => h("li", {}, p)));
  if (overview.phase === "failed") { $("setup-error").hidden = false; $("setup-error").textContent = "Startup failed: " + (overview.failure ?? "see logs") + ". Owned resources were stopped; start again for a new empty backend."; sessionStorage.removeItem("zoomStartOp"); $("start").disabled = false; }
}

// ------------------------------------------------------------------ lab view
const GROUPS = [
  { key: "meetings", label: "Meetings", kind: "meeting", add: "meeting" },
  { key: "clients", label: "Clients", kind: "client", add: "client" },
  { key: "discovery", label: "Discovery Peers", kind: "node", add: "discovery" },
  { key: "consensus", label: "Consensus Nodes", kind: "node", add: "consensus" },
  { key: "runtimes", label: "Meeting Servers", kind: "node", add: "runtime" },
  { key: "media", label: "Media Servers", kind: "node", add: "media" },
  { key: "storage", label: "Storage", kind: "storage" },
];
function items(group) {
  if (group.key === "storage") return [{ id: "postgres", name: "PostgreSQL", state: overview.storage.reachable ? "ok" : "down" }];
  const list = (overview[group.key] ?? []).filter(x => x.status !== "retired" && !(group.key === "meetings" && x.closed && x.status === "closed" && false));
  return list.map(x => {
    let state = "ok", hint = "";
    if (group.key === "meetings") { state = x.closed ? "off" : x.consistent ? "ok" : "warn"; }
    else if (group.key === "clients") { state = !x.alive ? "off" : x.connection === "connected" ? "ok" : "warn"; }
    else if (group.key === "consensus") { state = !x.alive ? "down" : x.role === "Unreachable" ? "warn" : "ok"; if (x.role === "Leader") hint = "Leader"; }
    else if (group.key === "runtimes") { state = !x.alive ? "down" : "ok"; if (x.owned?.length) hint = "Owner"; }
    else if (group.key === "media") { state = x.running ? (x.reachable ? "ok" : "warn") : "down"; }
    else state = x.alive ? "ok" : "down";
    return { id: x.id, name: group.key === "meetings" ? x.title : x.name, state, hint, raw: x };
  });
}
function renderTree() {
  const tree = $("tree"); tree.replaceChildren();
  for (const g of GROUPS) {
    const list = items(g), collapsed = collapsedGroups.has(g.key);
    const head = h("div", { class: "group-head" },
      h("button", { class: "toggle", type: "button", "aria-expanded": String(!collapsed), onclick: () => { collapsed ? collapsedGroups.delete(g.key) : collapsedGroups.add(g.key); sessionStorage.setItem("zoomCollapsed", JSON.stringify([...collapsedGroups])); renderTree(); } },
        h("span", { class: "caret" }, "▾"), h("span", { class: "group-name" }, g.label), h("span", { class: "count" }, list.length)),
      g.add ? h("button", { class: "add", type: "button", title: `Add ${g.label.replace(/s$/, "")}`, "aria-label": `Add ${g.label.replace(/s$/, "")}`, disabled: busy > 0, onclick: () => addItem(g) }, "+") : null);
    const rows = h("div", { class: "rows" }, list.map(item => {
      const sel = selected.id === item.id;
      const minus = g.key === "storage" ? null : h("button", { class: "minus", type: "button", "aria-label": `Remove ${item.name}`, title: removeLabel(g, item), disabled: busy > 0,
        onmouseenter: e => e.target.closest(".row").classList.add("minus-hover"), onmouseleave: e => e.target.closest(".row").classList.remove("minus-hover"),
        onfocus: e => e.target.closest(".row").classList.add("minus-hover"), onblur: e => e.target.closest(".row").classList.remove("minus-hover"),
        onclick: e => { e.stopPropagation(); removeItem(g, item); } }, "−");
      return h("div", { class: "row" + (sel ? " selected" : ""), tabindex: "0", role: "button", "aria-pressed": String(sel),
        onclick: () => select(g.kind === "node" ? "node" : g.kind, item.id), onkeydown: e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); select(g.kind === "node" ? "node" : g.kind, item.id); } } },
        h("span", { class: "dot " + (item.state === "ok" ? "" : item.state) }), h("span", { class: "label" }, item.name), item.hint ? h("span", { class: "hint" + (item.hint === "Leader" ? " leader" : "") }, item.hint) : null, minus);
    }));
    tree.append(h("div", { class: "group" + (collapsed ? " collapsed-group" : "") }, head, rows));
  }
}
function removeLabel(g, item) {
  return g.key === "meetings" ? "Close meeting" : g.key === "clients" ? "Remove client (stops its process; journal kept)" : g.key === "runtimes" ? "Drain and remove" : g.key === "media" ? "Move rooms and remove" : g.key === "consensus" ? "Remove from Raft configuration" : "Leave the ring";
}
function addItem(g) {
  if (g.add === "meeting") { const t = prompt("Meeting title"); if (t) act("Create meeting", async () => { const m = await api("meeting", { action: "create", title: t }); selected = { kind: "meeting", id: m.id }; }); return; }
  if (g.add === "client") { const n = prompt("Client name"); if (n) act("Create client", async () => { const c = await api("client", { action: "create", name: n }); selected = { kind: "client", id: c.id }; }); return; }
  act(`Add ${g.label.replace(/s$/, "").toLowerCase()}`, () => api("node", { action: "add", role: g.add }));
}
function removeItem(g, item) {
  if (g.key === "meetings") return act("Close meeting", () => api("meeting", { action: "close", id: item.id }), { confirm: `Close "${item.name}"? Its code cannot be reused; history is kept.` });
  if (g.key === "clients") return act("Remove client", () => api("client", { action: "remove", id: item.id }), { confirm: `Remove client ${item.name}? Its process stops; durable meeting membership is unchanged (use Leave Meeting for that).` });
  act("Remove " + item.name, () => api("node", { action: "remove", id: item.id }), { confirm: `${removeLabel(g, item)}: ${item.name}?` });
}
function select(kind, id) { selected = { kind, id }; tab = "overview"; render(); refreshLogs(); }

function findSelected() {
  if (selected.kind === "lab") return null;
  if (selected.kind === "storage") return { kind: "storage", raw: overview.storage };
  for (const g of GROUPS) { const x = (overview[g.key] ?? []).find(y => y.id === selected.id); if (x) return { kind: g.key, raw: x }; }
  return null;
}
const kvs = pairs => h("div", { class: "kv" }, pairs.filter(Boolean).map(([k, v]) => h("div", {}, h("span", {}, k), h("b", {}, v ?? "—"))));
function detailShell(name, sub, status, statusClass, overviewBody, actionsBody) {
  const d = $("detail"); d.replaceChildren(...[
    h("div", { class: "detail-head" }, h("div", { class: "title-row" }, h("h2", {}, name), h("span", { class: "status " + (statusClass ?? "") }, status)), h("span", { class: "muted small" }, sub)),
    actionsBody ? h("div", { class: "dtabs", role: "tablist" },
      h("button", { role: "tab", "aria-selected": String(tab === "overview"), onclick: () => { tab = "overview"; render(); } }, "Overview"),
      h("button", { role: "tab", "aria-selected": String(tab === "actions"), onclick: () => { tab = "actions"; render(); } }, "Actions")) : null,
    h("div", { class: "detail-body" }, tab === "actions" && actionsBody ? actionsBody : overviewBody)].filter(Boolean));
}
function renderDetail() {
  const s = findSelected();
  if (!s) return renderLabOverview();
  const x = s.raw;
  if (s.kind === "meetings") {
    const clients = overview.clients.filter(c => c.alive || true);
    const joinName = h("input", { placeholder: "Display name", maxlength: "40", "aria-label": "Display name" });
    const who = h("select", { "aria-label": "Client" }, clients.map(c => h("option", { value: c.id }, c.name)));
    return detailShell(x.title, `Meeting · code ${x.code}`, x.closed ? "Closed" : x.consistent ? "Serving" : "Recovering", x.closed ? "down" : x.consistent ? "" : "warn",
      [kvs([["Meeting code", x.code], ["Owner (meeting server)", x.owner], ["Generation (Raft)", x.generation], ["Raft assignment", x.assignmentPhase], ["SQL owner fence", x.sqlPhase && `${x.sqlPhase} · gen ${x.sqlGeneration}`],
        ["Members joined", x.members], ["Share holder", x.holder ?? "nobody"], ["Share queue", x.queue], ["Media server", x.media ?? "none"], ["Committed events", x.eventSeq], ["Created by", x.createdBy], ["Created", clock(x.createdAt)]]),
       x.error && !x.closed ? h("p", { class: "warnbox" }, "Recovery: " + x.error) : null,
       h("p", { class: "note" }, "Raft replicates the assignment (owner, generation); PostgreSQL's fence row enforces it. Both must agree before the server accepts commands.")],
      x.closed ? h("p", { class: "note" }, "This meeting is closed. Its history remains in PostgreSQL.") :
      [h("div", { class: "inline-form" }, h("span", { class: "small muted" }, "Join with"), who, joinName,
        button("Join", () => act("Join meeting", async () => { const r = await api("client", { action: "join", id: who.value, code: x.code, displayName: joinName.value || undefined }); window.open(r.url, "_blank", "noopener"); }), { disabled: !clients.length })),
       !clients.length ? h("p", { class: "note" }, "Add a client first (Clients +).") : null,
       h("div", { class: "actions" }, button("Copy Code", () => navigator.clipboard?.writeText(x.code).then(() => toast("Copied " + x.code))),
         button("Close Meeting", () => act("Close meeting", () => api("meeting", { action: "close", id: x.id }), { confirm: `Close "${x.title}"? Its code cannot be reused.` }), { danger: true }))]);
  }
  if (s.kind === "clients") {
    const code = h("input", { placeholder: "Meeting code", "aria-label": "Meeting code", list: "codes" }), name = h("input", { placeholder: "Display name", maxlength: "40", "aria-label": "Display name" });
    const msg = h("input", { placeholder: "Message to the meeting", maxlength: "2000", "aria-label": "Message" });
    const codes = h("datalist", { id: "codes" }, overview.meetings.filter(m => !m.closed).map(m => h("option", { value: m.code }, m.title)));
    return detailShell(x.name, x.meeting ? `Client · in ${x.meeting} as ${x.displayName}` : "Client · not in a meeting", x.alive ? title(x.connection) : x.joined ? "Stopped" : "Idle", x.alive ? (x.connection === "connected" ? "" : "warn") : "down",
      [kvs([["Connection", x.connection], ["Meeting", x.meeting], ["Display name", x.displayName], ["Event cursor", x.cursor], ["Left meeting", x.left ? "Yes" : "No"]]),
       h("div", { class: "actions" }, x.url ? h("a", { href: x.url, target: "_blank", rel: "noopener" }, "Open Meeting Page") : null, button("Open Client Home", () => act("Client home", async () => { const r = await api("client", { action: "home", id: x.id }); window.open(r.homeUrl, "_blank", "noopener"); }))),
       h("p", { class: "note" }, "The client agent keeps a durable journal: crash and restart resume the same identity, pending commands and history. Stopping the process is not leaving the meeting.")],
      [h("div", { class: "inline-form" }, codes, code, name, button("Join", () => act("Join", async () => { const r = await api("client", { action: "join", id: x.id, code: code.value, displayName: name.value || undefined }); window.open(r.url, "_blank", "noopener"); }))),
       h("div", { class: "inline-form" }, msg, button("Send", () => act("Send", () => api("client", { action: "send", id: x.id, message: msg.value })), { disabled: !x.alive })),
       h("div", { class: "actions" },
         button("Stop", () => act("Stop client", () => api("client", { action: "stop", id: x.id })), { disabled: !x.alive }),
         button("Crash", () => act("Crash client", () => api("client", { action: "crash", id: x.id })), { danger: true, disabled: !x.alive }),
         button("Restart", () => act("Restart client", () => api("client", { action: "restart", id: x.id })), { disabled: x.alive || !x.joined }),
         button("Leave Meeting", () => act("Leave meeting", () => api("client", { action: "leave", id: x.id }), { confirm: `${x.name} leaves "${x.meeting}" durably. Continue?` }), { danger: true, disabled: !x.alive || x.left }))]);
  }
  if (s.kind === "storage") {
    const q = h("textarea", { rows: "3", spellcheck: "false", "aria-label": "SQL", style: "width:100%;font-family:ui-monospace,Consolas,monospace;font-size:12px;padding:8px;border:1px solid var(--line);border-radius:6px" }, "SELECT code, generation, phase, seq FROM zoom.inspect_ownership");
    const out = h("div", { style: "overflow:auto;max-height:300px" });
    const run = async () => { try { const r = await api("sql", { sql: q.value }); out.replaceChildren(h("p", { class: "note" }, `${r.rowCount} row(s) · ${r.elapsedMs} ms`), h("table", { class: "grid" }, h("tr", {}, r.columns.map(c => h("th", {}, c))), r.rows.map(row => h("tr", {}, r.columns.map(c => h("td", {}, row[c] === null ? "NULL" : typeof row[c] === "object" ? JSON.stringify(row[c]) : String(row[c]))))))); } catch (e) { out.replaceChildren(h("p", { class: "warnbox" }, "Rejected: " + e.message)); } };
    return detailShell("PostgreSQL", "Storage · one owned instance (restart recovery, no replication)", x.reachable ? "Reachable" : "Unreachable", x.reachable ? "" : "down",
      [kvs([["Status", x.reachable ? "Reachable" : x.error], ["Inspector role", "zoom_inspector (read-only views)"]]), q, h("div", { class: "actions" }, button("Run Query", run),
        ...[["Ownership", "SELECT code, generation, phase, seq FROM zoom.inspect_ownership"], ["Events", "SELECT meeting_id, seq, generation, lamport, kind, payload FROM zoom.inspect_events ORDER BY committed_at DESC LIMIT 25"], ["Share Queues", "SELECT meeting_id, state->'holder' AS holder, state->'queue' AS queue, state->'grantVersion' AS grant_version FROM zoom.inspect_state"]].map(([l, sql]) => button(l, () => { q.value = sql; run(); }))), out]);
  }
  // nodes
  const role = s.kind, name = x.name;
  const common = h("div", { class: "actions" },
    button("Crash", () => act("Crash " + name, () => api("node", { action: "crash", id: x.id })), { danger: true, disabled: role === "media" ? !x.running : !x.alive }),
    button("Restart", () => act("Restart " + name, () => api("node", { action: "restart", id: x.id })), { disabled: role === "media" ? x.running : x.alive }),
    button(role === "runtimes" ? "Drain and Remove" : role === "media" ? "Move Rooms and Remove" : role === "consensus" ? "Remove From Raft" : "Leave Ring", () => removeItem(GROUPS.find(g => g.key === role), { id: x.id, name }), { danger: true }));
  if (role === "consensus") return detailShell(name, `Consensus node · Raft ${x.suffrage ?? ""}`, x.alive ? x.role : "Crashed", x.alive ? "" : "down",
    [kvs([["Role", x.role], ["Term", x.term], ["Commit index", x.commit], ["Applied index", x.applied], ["Membership", x.suffrage], ["Address", x.address]]),
     h("p", { class: "note" }, `Cluster: ${overview.raft.voters} voters, quorum ${overview.raft.quorum}. Crash keeps the voter in the configuration; Remove commits a configuration change first.`)], common);
  if (role === "discovery") return detailShell(name, "Discovery peer · Chord", x.alive ? "Running" : "Crashed", x.alive ? "" : "down",
    [kvs([["Ring ID", x.ringId ? x.ringId.slice(0, 12) + "…" : null], ["Predecessor", x.predecessor], ["Successors", (x.successors ?? []).join(", ")], ["Finger targets", (x.fingers ?? []).join(", ")], ["Address", x.address]]), lookupForm(x.name)], common);
  if (role === "runtimes") return detailShell(name, "Meeting server", x.alive ? "Running" : "Crashed", x.alive ? "" : "down",
    [kvs([["Owned meetings", x.owned.length], ["Incarnation", x.incarnation?.slice(0, 8)], ["Registration revision", x.registeredRevision]]),
     h("h3", {}, "Meeting Assignments"), x.owned.length ? h("table", { class: "grid" }, h("tr", {}, h("th", {}, "Meeting"), h("th", {}, "Owner"), h("th", {}, "Generation")), x.owned.map(m => h("tr", {}, h("td", {}, m.title), h("td", {}, name), h("td", {}, m.generation)))) : h("p", { class: "note" }, "Spare: owns no meetings. It takes over if an owner fails.")], common);
  return detailShell(name, "Media server (SFU node)", x.running ? (x.reachable ? "Running" : "Starting") : "Crashed", x.running ? "" : "down",
    [kvs([["Rooms", x.rooms.length]]), x.rooms.length ? h("table", { class: "grid" }, h("tr", {}, h("th", {}, "Meeting room"), h("th", {}, "Peers"), h("th", {}, "Producers"), h("th", {}, "Generation")), x.rooms.map(r => h("tr", {}, h("td", {}, r.title), h("td", {}, r.peers), h("td", {}, r.producers), h("td", {}, r.generation)))) : h("p", { class: "note" }, "Idle. New meetings are placed on the least-loaded media server."),
     h("p", { class: "note" }, "Each meeting has an isolated room (own router, peers, share grant and capability). A crash interrupts media only; chat continues.")], common);
}
function lookupForm(from) {
  const ns = h("select", { "aria-label": "Namespace" }, h("option", { value: "service" }, "service"), h("option", { value: "meeting" }, "meeting"));
  const key = h("input", { value: "coordinators", "aria-label": "Name", maxlength: "64" }); const out = h("ol", { class: "small", style: "margin:0;padding-left:18px" });
  return h("div", { class: "inline-form" }, h("span", { class: "small muted" }, "Trace lookup"), ns, key, button("Trace", async () => {
    try { const t = await api("lookup", { from, namespace: ns.value, name: key.value }); lastLookup = t;
      out.replaceChildren(...t.hops.map(x => h("li", {}, x.owner ? `${x.peer}: owner is ${x.owner}` : x.next ? `${x.peer} → ${x.next}` : `${x.peer}: ${x.result}`)), h("li", {}, t.record ? "record: " + JSON.stringify(t.record.value).slice(0, 120) : "no record stored"));
    } catch (e) { out.replaceChildren(h("li", {}, e.message)); }
  }), out);
}
let timelineEntries = [], timelineSeq = 0;
function ring(peers) {
  const el = svg("svg", { class: "ring", viewBox: "-50 0 420 320", role: "img", "aria-label": "Chord ring" });
  el.append(svg("circle", { class: "circle", cx: 160, cy: 160, r: 120 }));
  const angle = hex => hex ? (Number(BigInt("0x" + hex) >> 96n) / 2 ** 32) * Math.PI * 2 - Math.PI / 2 : 0;
  const pos = new Map(peers.map((p, i) => { const a = p.ringId ? angle(p.ringId) : i; return [p.name, { x: 160 + 120 * Math.cos(a), y: 160 + 120 * Math.sin(a), a, p }]; }));
  const line = (f, t, cls) => { if (!f || !t || f === t) return; const dx = t.x - f.x, dy = t.y - f.y, d = Math.hypot(dx, dy) || 1; el.append(svg("line", { class: cls, x1: f.x + dx / d * 12, y1: f.y + dy / d * 12, x2: t.x - dx / d * 12, y2: t.y - dy / d * 12 })); };
  for (const [, at] of pos) { for (const f of at.p.fingers ?? []) if (f !== at.p.successors?.[0]) line(at, pos.get(f), "finger"); line(at, pos.get(at.p.successors?.[0]), "succ"); }
  if (lastLookup) { const path = lastLookup.hops.map(x => x.peer); if (lastLookup.owner) path.push(lastLookup.owner); for (let i = 1; i < path.length; i++) line(pos.get(path[i - 1]), pos.get(path[i]), "hop"); }
  for (const [name, at] of pos) { el.append(svg("circle", { class: "node" + (at.p.alive ? "" : " down"), cx: at.x, cy: at.y, r: 10 })); const t = svg("text", { x: at.x + (Math.cos(at.a) >= 0 ? 14 : -14), y: at.y + 4, "text-anchor": Math.cos(at.a) >= 0 ? "start" : "end" }); t.textContent = name; el.append(t); }
  return el;
}
function renderLabOverview() {
  const r = overview.raft, peers = overview.discovery.filter(p => p.status !== "retired");
  detailShell("Lab Overview", `Run ${overview.runId.slice(0, 8)} · fresh backend`, "Running", "",
    [kvs([["Raft leader", r.leader ?? "none"], ["Term", r.term], ["Voters / quorum", `${r.voters} / ${r.quorum}`], ["Reachable voters", r.reachableVoters], ["Open meetings", overview.meetings.filter(m => !m.closed).length], ["Clients", overview.clients.length]]),
     h("div", { class: "overview-grid" }, h("div", {}, h("h3", {}, "Chord ring"), ring(peers), lookupForm(peers.find(p => p.alive)?.name)),
       h("div", {}, h("h3", {}, "Fault and recovery timeline"), h("ol", { class: "timeline", id: "timeline" }, timelineEntries.slice(-120).reverse().map(e => h("li", { class: e.kind }, h("time", {}, clock(e.time)), h("span", {}, e.text))))))]);
}
function renderChips() {
  const r = overview.raft, open = overview.meetings.filter(m => !m.closed), serving = open.filter(m => m.consistent).length;
  $("chips").replaceChildren(h("span", { class: "chip ok" }, title(overview.phase)),
    h("span", { class: "chip " + (r.hasQuorum ? "ok" : "bad") }, `Consensus Quorum ${r.reachableVoters} / ${r.voters}`),
    h("span", { class: "chip " + (serving === open.length ? "ok" : "warn") }, `Meetings Serving ${serving} / ${open.length}`),
    h("span", { class: "chip " + (overview.storage.reachable ? "ok" : "bad") }, "Storage"));
}
function renderTop() {
  $("crumb").textContent = "Local Backend";
  $("top-actions").replaceChildren(
    button("Command Console", () => { showPane("console"); $("console-input").focus(); }),
    h("button", { type: "button", class: "stop", disabled: busy > 0, onclick: () => act("Stop backend", async () => { await api("stop", {}); sessionStorage.removeItem("zoomStartOp"); }, { confirm: "Stop the backend? All owned processes stop. The next Start creates a new empty backend." }) }, "Stop Backend"));
}
function renderLogSources() {
  const sel = $("log-source"), keep = logSource;
  const sources = ["selected", "all", "supervisor", ...overview.consensus.map(x => x.name), ...overview.discovery.map(x => x.name), ...overview.runtimes.map(x => x.name), ...overview.media.map(x => x.name), ...overview.clients.map(c => "client-" + c.name.replace(/[^A-Za-z0-9-]/g, "_"))];
  if (sel.options.length !== sources.length) sel.replaceChildren(...sources.map(s => h("option", { value: s }, s === "selected" ? "Selected Item" : s === "all" ? "All Sources" : s)));
  sel.value = keep;
}
function render() {
  if (!overview || overview.phase === "setup" || overview.phase === "stopped" && !overview.raft) { if (setup) renderSetup(); return; }
  if (overview.phase === "starting" || overview.phase === "failed") return renderStarting();
  if (overview.phase === "stopped" || overview.phase === "cleanup-incomplete") {
    $("setup").hidden = false; $("lab").hidden = true; renderSetup(); $("start").disabled = overview.phase !== "stopped";
    $("progress").hidden = false; $("progress").replaceChildren(h("li", {}, overview.phase === "stopped" ? "Previous backend stopped. Start creates a new empty backend." : "Cleanup incomplete; see supervisor log."));
    return;
  }
  $("setup").hidden = true; $("lab").hidden = false;
  renderTop(); renderChips(); renderTree(); renderDetail(); renderLogSources();
}

// ------------------------------------------------------------ bottom panel
function showPane(which) {
  $("tab-logs").setAttribute("aria-selected", String(which === "logs")); $("tab-console").setAttribute("aria-selected", String(which === "console"));
  $("logs-pane").hidden = which !== "logs"; $("console-pane").hidden = which !== "console"; $("log-source").hidden = which !== "logs";
}
$("tab-logs").addEventListener("click", () => showPane("logs")); $("tab-console").addEventListener("click", () => showPane("console"));
$("expand").addEventListener("click", () => { const g = $("lab-grid"); g.classList.toggle("expanded"); $("expand").textContent = g.classList.contains("expanded") ? "Collapse" : "Expand"; });
$("toggle-sidebar").addEventListener("click", () => { const g = $("lab-grid"); g.classList.toggle("collapsed"); $("toggle-sidebar").textContent = g.classList.contains("collapsed") ? "»" : "Collapse"; $("toggle-sidebar").setAttribute("aria-expanded", String(!g.classList.contains("collapsed"))); });
$("log-source").addEventListener("change", e => { logSource = e.target.value; refreshLogs(); });
function selectedSource() {
  if (logSource !== "selected") return logSource;
  const s = findSelected(); if (!s) return "supervisor";
  if (s.kind === "clients") return "client-" + s.raw.name.replace(/[^A-Za-z0-9-]/g, "_");
  if (s.kind === "meetings" || s.kind === "storage") return "supervisor";
  return s.raw.name;
}
async function refreshLogs() {
  if (!overview || overview.phase !== "running") return;
  try {
    const r = await api("logs?source=" + encodeURIComponent(selectedSource()) + "&limit=200");
    const pane = $("logs-pane"), atBottom = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 30;
    $("logs").replaceChildren(...r.rows.map(x => h("tr", {}, h("td", {}, clock(x.time)), h("td", {}, x.lamport ?? ""), h("td", {}, x.source), h("td", {}, x.event), h("td", {}, x.detail))),
      ...(r.truncated ? [h("tr", {}, h("td", { colspan: "5", class: "muted" }, "Older records truncated."))] : []));
    if (atBottom) pane.scrollTop = pane.scrollHeight;
  } catch {}
}
$("console-form").addEventListener("submit", async e => {
  e.preventDefault(); const input = $("console-input"), command = input.value.trim(); if (!command) return;
  input.value = ""; consoleHistory.push("> " + command); $("console-output").textContent = consoleHistory.slice(-200).join("\n");
  try { const r = await api("console", { command }); consoleHistory.push(r.output); } catch (error) { consoleHistory.push("error: " + error.message); }
  $("console-output").textContent = consoleHistory.slice(-200).join("\n"); $("console-pane").scrollTop = 1e9; await refresh();
});

async function refresh() {
  try {
    overview = await api("overview");
    if (overview.phase === "running") { const t = await api("timeline?after=" + timelineSeq); for (const e of t.entries) { timelineEntries.push(e); timelineSeq = Math.max(timelineSeq, e.seq); } }
    if (selected.kind !== "lab" && !findSelected()) selected = { kind: "lab", id: null };
    // Avoid wiping half-typed forms: re-render the detail only when nothing in it has focus.
    if (!$("detail").contains(document.activeElement) || busy > 0) render(); else { renderChips(); renderTree(); }
  } catch (error) { toast("Supervisor unreachable: " + error.message, true); }
}
if (!token) document.body.prepend(h("p", { class: "warnbox" }, "Missing admin capability. Open the URL printed by npm run app."));
else { setup = await api("setup"); await refresh(); setInterval(refresh, 1500); setInterval(refreshLogs, 2500); showPane("logs"); }
