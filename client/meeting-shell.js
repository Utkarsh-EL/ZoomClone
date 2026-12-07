// Presentation-only shell for the meeting window: drawers, chat channels,
// participant tiles and elapsed time. It never submits commands itself; every
// action still goes through the original controls and ParticipantModel.
const $ = id => document.getElementById(id);
const drawers = ["people", "chat", "more"];
function open(name) {
  for (const d of drawers) {
    const el = $("drawer-" + d), button = document.querySelector(`[data-drawer="${d}"]`), show = d === name && el.hidden;
    el.hidden = !show; button.setAttribute("aria-expanded", String(show)); button.classList.toggle("on", show);
  }
  document.body.classList.toggle("drawer-open", drawers.some(d => !$("drawer-" + d).hidden));
}
for (const button of document.querySelectorAll("[data-drawer]")) button.addEventListener("click", () => open(button.dataset.drawer));
for (const button of document.querySelectorAll("[data-close]")) button.addEventListener("click", () => open(null));
for (const link of document.querySelectorAll("[data-open]")) link.addEventListener("click", () => { if ($("drawer-" + link.dataset.open).hidden) open(link.dataset.open); });
document.addEventListener("keydown", e => { if (e.key === "Escape" && document.body.classList.contains("drawer-open")) open(null); });
$("leave-cancel").addEventListener("click", () => {});

// Chat channels: Everyone plus one button per private group in the existing
// group selector. Selecting a channel only changes what is shown; drafts stay
// in their own composer (group drafts are kept per group by group-controls).
let channel = "everyone";
function showChannel(next) {
  channel = next;
  $("everyone-pane").hidden = next !== "everyone"; $("group-section").hidden = next === "everyone";
  $("channel-everyone").setAttribute("aria-selected", String(next === "everyone"));
  for (const b of $("channel-groups").children) b.setAttribute("aria-selected", String(b.dataset.group === next));
  if (next !== "everyone" && next !== "new" && $("group-select").value !== next) { $("group-select").value = next; $("group-select").dispatchEvent(new Event("change")); }
  $("chat-title").textContent = next === "everyone" ? "Meeting Chat" : next === "new" ? "New Group" : "Group Chat";
}
$("channel-everyone").addEventListener("click", () => showChannel("everyone"));
$("channel-add").addEventListener("click", () => { showChannel("new"); $("group-details").open = true; $("group-name").focus(); });
// Group details (create, select, invite, membership) can be hidden to leave room for the chat.
// The choice is remembered for this tab; an invitation or an error opens them again.
const details = $("group-details");
if (sessionStorage.getItem("zoomGroupDetails") === "closed") details.open = false;
const detailsHint = () => { $("group-details-hint").textContent = details.open ? "Hide" : "Show"; };
details.addEventListener("toggle", () => { sessionStorage.setItem("zoomGroupDetails", details.open ? "open" : "closed"); detailsHint(); });
new MutationObserver(() => { if (!$("group-join").hidden || !$("group-error").hidden) details.open = true; }).observe($("group-section"), { attributes: true, subtree: true, attributeFilter: ["hidden"] });
detailsHint();
function syncChannels() {
  const options = [...$("group-select").options].filter(o => o.value && !$("group-select").disabled);
  const signature = options.map(o => o.value + o.textContent).join("|");
  if ($("channel-groups").dataset.signature === signature) return;
  $("channel-groups").dataset.signature = signature;
  $("channel-groups").replaceChildren(...options.map(o => {
    const b = document.createElement("button"); b.setAttribute("role", "tab"); b.dataset.group = o.value; b.textContent = o.textContent.replace(/\s*\(.*\)$/, "");
    b.title = o.textContent; b.setAttribute("aria-selected", String(channel === o.value)); b.addEventListener("click", () => showChannel(o.value)); return b;
  }));
  if (channel === "new" && options.length) showChannel($("group-select").value || options[0].value);
}
new MutationObserver(syncChannels).observe($("group-select"), { childList: true, subtree: true, attributes: true });

// Participant tiles from the roster (initials only; real video appears in #remote-media).
function syncTiles() {
  const names = [...$("roster").querySelectorAll("li:not(.empty)")].map(li => li.textContent.replace(/\s+/g, " ").trim());
  const signature = names.join("|");
  if ($("tiles").dataset.signature === signature) return;
  $("tiles").dataset.signature = signature;
  $("tiles").replaceChildren(...names.map(text => {
    const you = /(\(you\)|You)$/.test(text), name = text.replace(/\s*(\(you\)|You)$/, "").trim();
    const tile = document.createElement("div"); tile.className = "tile";
    const avatar = document.createElement("span"); avatar.className = "avatar"; const words = name.split(/\s+/).filter(Boolean); avatar.textContent = (words.length > 1 ? words.map(w => w[0]).join("") : name).slice(0, 2).toUpperCase();
    const label = document.createElement("span"); label.className = "name"; label.textContent = name + (you ? " (You)" : "");
    tile.append(avatar, label); return tile;
  }));
  document.body.style.setProperty("--tiles", String(Math.max(1, Math.ceil(Math.sqrt(names.length || 1)))));
}
new MutationObserver(syncTiles).observe($("roster"), { childList: true, subtree: true, characterData: true });

const started = Date.now();
setInterval(() => { const s = Math.floor((Date.now() - started) / 1000); $("elapsed").textContent = `In this window for ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; }, 1000);
// Uncertainty must stay visible: surface it even with drawers closed.
new MutationObserver(() => { if (!$("uncertainty").hidden) document.body.classList.add("needs-review"); else document.body.classList.remove("needs-review"); }).observe($("uncertainty"), { attributes: true });
syncTiles(); syncChannels(); showChannel("everyone");
