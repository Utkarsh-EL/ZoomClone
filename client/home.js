// Client home: create or join, for this client only. The capability in the
// fragment authorizes nothing beyond this client's own create/join.
const capability = (() => {
  const hash = location.hash.slice(1);
  if (/^[0-9a-f-]{36}\.[a-f0-9]{64}$/.test(hash)) { sessionStorage.setItem("zoomClientCap", hash); history.replaceState(null, "", location.pathname); return hash; }
  return sessionStorage.getItem("zoomClientCap") ?? "";
})();
const $ = id => document.getElementById(id);
let mode = "create";
async function call(path, body) {
  const response = await fetch("/client-api/" + path, { method: body ? "POST" : "GET", cache: "no-store", headers: { Authorization: "Bearer " + capability, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(value.error ?? `HTTP ${response.status}`);
  return value;
}
const messages = { UNKNOWN_MEETING_CODE: "No meeting has that code.", MEETING_CLOSED: "That meeting has ended.", NO_MEETING_SERVER_AVAILABLE: "No meeting server is running right now.",
  CLIENT_ALREADY_IN_A_MEETING_LEAVE_FIRST: "This client is already in another meeting. Leave it first.", BACKEND_NOT_RUNNING: "The backend is not running.", UNAUTHORIZED: "This link is no longer valid." };
function setMode(next) {
  mode = next;
  $("mode-create").setAttribute("aria-pressed", String(mode === "create")); $("mode-join").setAttribute("aria-pressed", String(mode === "join"));
  $("second-name").textContent = mode === "create" ? "Meeting Title" : "Meeting Code";
  $("second").value = ""; $("second").placeholder = mode === "create" ? "Weekly Sync" : "weekly-sync-1234"; $("second").maxLength = mode === "create" ? 60 : 64;
  $("second").focus();
}
$("mode-create").addEventListener("click", () => setMode("create"));
$("mode-join").addEventListener("click", () => setMode("join"));
$("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const status = $("status"), go = $("go"); go.disabled = true; status.className = "status"; status.textContent = mode === "create" ? "Creating meeting…" : "Joining…";
  try {
    const name = $("name").value.trim(), second = $("second").value.trim();
    // Accept a pasted invitation link: the code is its last path segment.
    const code = second.includes("/") ? second.split("/").filter(Boolean).pop() : second;
    const result = mode === "create" ? await call("create", { title: second, displayName: name }) : await call("join", { code: code.toLowerCase(), displayName: name });
    status.textContent = mode === "create" ? `Meeting code ${result.code}. Opening…` : "Opening…";
    location.assign(result.url);
  } catch (error) { status.className = "status bad"; status.textContent = messages[error.message] ?? error.message; go.disabled = false; }
});
if (!capability) { $("status").className = "status bad"; $("status").textContent = "Open this page from the administration Client Home link."; $("go").disabled = true; }
else {
  try {
    const state = await call("state"); $("name").value = state.name;
    if (state.url) { $("status").textContent = `Already in "${state.meeting}". `; const a = document.createElement("a"); a.href = state.url; a.textContent = "Return to meeting"; $("status").append(a); }
  } catch (error) { $("status").className = "status bad"; $("status").textContent = messages[error.message] ?? error.message; }
  setMode("create");
}
