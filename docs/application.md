# Admin/client application

This is the full application from the [admin/client plan](superpowers/plans/2026-11-26-admin-client-application.md). It is the only launcher and the **Administration** page is the only admin UI. Every **Start** creates a fresh backend with independent counts. The **Course Demo** preset (what `npm run demo:start` uses) also creates a meeting and joins Alice, Bob, Charlie and Outsider; with any other preset, meetings and clients exist only after you create them, from the dashboard, the restricted console or a client's home page.

## Run it

```powershell
npm install
npm run demo:start   # the course demo: backend + "Course Demo" meeting + four clients, opens every page
npm run app          # builds the helper and media bundle, starts the supervisor, opens Administration
npm run app:status   # prints the admin URL and a one-line summary
npm run app:open     # reopens Administration
npm run app:stop     # stops the backend and the supervisor (exact owned processes and containers only)
```

1. **Backend Setup.** Pick a preset (Course Demo, Assignment Demo, Fault Tolerant, Minimal) or type four independent counts (1–5 each): Discovery Peers, Consensus Nodes, Meeting Servers and Media Servers. Even voter counts are allowed. Each hint below the form explains a consequence of the counts, for example that 2 voters need both for quorum. Choose **Start** and watch each step appear.
2. **Running Lab.** The collapsible sidebar lists Meetings, Clients, Discovery Peers, Consensus Nodes, Meeting Servers, Media Servers and Storage.
   - **+** adds an item. A **−** appears when you hover over or focus a row, and it highlights the whole row.
   - **Lab Overview** at the top of the sidebar (or **← Lab Overview** above any item) shows the Raft summary, the Chord ring and the fault and recovery timeline.
   - Select a row to see its **Overview** and **Actions** tabs.
   - The page refreshes every 1.5 s by updating values in place, so selected text, scroll positions, typed input, SQL results and lookup traces stay put.
   - The bottom panel shows **Logs**, which follow the selected item unless you pick another source, **Messages** (request/reply pairs between consensus nodes with their Lamport times and a check of Lamport's receive rule) and the **Command Console**. **Expand** enlarges the bottom panel.
   - The Chord ring draws peers in ring-ID order, evenly spaced, so an added peer appears between its real predecessor and successor. A crashed peer keeps its place and turns red. A lookup traced right after a crash shows the dead hop in red and the retry from the previous peer.
3. **Clients.** Add a client with Clients **+**, then open **Actions → Open Client Home**. The home page has two choices, **Create Meeting** and **Join Meeting**. Joining opens the meeting window. **Leave** in the meeting window returns the client to its Client Home; joining the same meeting again gives it a new participant identity.
4. **Meeting window.** Light mode, with participant tiles and received video.
   - Audio and video connect by default: the page claims this tab's capture lease (if no other tab of this client holds it) and connects to the SFU, so Unmute and Start Video work right away. The first click anywhere on the page starts playback of received audio (browsers require a click). **More → Disconnect Media** turns this off for the tab.
   - The left of the bottom bar has Unmute and Start Video. The right has Leave, as an icon with its label underneath.
   - The centre group is Request Share, Share Screen, People, Chat and More. It stays centred, and the share control keeps a fixed width; your queue position appears under its icon.
   - **Chat** has channel buttons: Everyone, one per private group, and **+** to create a group. Group messages look like Everyone messages (name above the text). **Group details** (create, select, invite, membership) folds away with **Hide** so the chat has the room; an invitation reopens it.
   - **More** holds the title, elapsed time, connection details, media setup, pending and outcomes, and logs.

## What each control does

| Target | + / Add | − (graceful) | Crash / Restart |
| --- | --- | --- | --- |
| Discovery peer | Joins the live Chord ring with a new stable ID | Leaves the ring (refuses the last peer). Successors already hold replicated hints, and the supervisor republishes the coordinator hint | SIGKILL / rejoin with the same ID and port |
| Consensus node | Starts an unbootstrapped helper, admits it as a **nonvoter** through the leader at the expected configuration index, waits for catch-up, then **promotes** it | Commits a Raft configuration change, then stops the process. A removed leader is followed by a confirmed new leader. Refuses the last voter | SIGKILL keeps the voter in the configuration (quorum math unchanged) / restart with the same durable ID and data |
| Meeting server | Registers in Raft and joins the spare pool. Rooms and client routes are refreshed | **Drain**: a Raft `retire` command excludes the server from assignment, every owned meeting moves under a higher generation (the SQL fence seals the old owner), then the process stops. Refuses without another server | SIGKILL triggers takeover / restart gives a new incarnation in the spare pool and never reclaims ownership automatically |
| Media server | Starts an idle SFU node | Moves each room to another node with a new room capability, reinstalls runtime routes, then stops. Refuses without another node | Removes the container (chat continues) / restarts and rebuilds its rooms under a fresh epoch |
| Meeting | Raft reservation, an isolated SFU room and hot route install, then the normal CANDIDATE → INTENT → ACTIVE → READY activation | **Close**: a Raft tombstone (`close`), a SQL fence moved to terminal `CLOSED` at a higher generation, routes and the room removed, client agents stopped. History stays and the code is never reused | n/a |
| Client | Creates a client record and a private Client Home link | Removes the record and stops the process (the journal file stays). **Leave Meeting** is a separate durable leave | Kill or restart the exact agent on the same journal (same identity and original commands) |
| Storage | n/a | n/a | One owned PostgreSQL. The read-only SQL panel uses the restricted `zoom_inspector` role |

## Engineering choices

- **Independent counts, fresh runs.** Each Start uses `.local/app/runs/<run-id>/` with its own Compose project, Raft directories, journals and media containers. Nothing from an earlier run is loaded. An uncertain supervisor lock still blocks a new launch, exactly like the demo.
- **Multi-meeting.** The recovery loop ticks every non-closed meeting in Raft, and errors are isolated per meeting. A server can own several meetings. Owner is shown per meeting, and Leader per Raft node.
- **One media node, many rooms.** `services/media/kernel.mjs` now holds a room registry. Each room has its own mediasoup router, peer map, owner/grant fence, caller replay fence (`KernelFence`) and capability token. The token selects the room, so a packet cannot name another meeting's room, and a guessed producer ID from another room fails at `router.canConsume`. The supervisor manages rooms over a separate admin token (`/v1/admin`). The legacy single-room environment still works for `npm run demo:*`.
- **Hot routes.** Runtimes start with an empty media registry. The supervisor installs per-meeting routes over the authenticated runtime RPC (`media-route` / `media-unroute`). Participant agents accept a trusted `routes` refresh on their local stdin control, so a new or restarted runtime is reachable without restarting clients. Raft READY assignment and fresh gateway authority are still required.
- **Raft metadata.** The Raft metadata gained two commands. `close` tombstones a meeting: no assign, intent, ready or renew afterwards, and its code stays taken. `retire` permanently excludes a runtime from assignment and re-registration, and the recovery controller drains a retired owner immediately. Both are covered by Go unit tests, including snapshot round-trips.
- **Console.** An allowlisted grammar (`help`, `status`, `node add|remove|crash|restart`, `meeting create|close`, `client create|join|send|leave|stop|crash|restart|remove`, `lookup`, `sql`). It dispatches the same operations as the buttons. Pipes, redirects, `;`, `$()` and backticks are rejected.
- **Logs.** Normalized, bounded records (200 by default) from the selected node or client, plus the supervisor timeline. Renewal heartbeats are collapsed, and 64-hex secrets, capability fragments and connection strings are redacted.

## Checks

```powershell
npm test                     # includes backend-state and command-console unit tests
npm run typecheck
npm run test:coordinator     # Go metadata tests include close/retire
npm run test:app             # real processes + PostgreSQL + SFU nodes; about 20–60 s
npm run demo:rehearse        # the course demo in real browsers with synthetic devices; about 1 minute
```

`test:app` covers the following:
- Admin opens before any backend exists, with bad-count, foreign-Origin and wrong-capability rejections.
- An even voter count (2) with 2 media servers.
- A lost Start reply resolving the same run.
- Two concurrent meetings, one created from the admin and one from a client home, each in its own SFU room.
- Crashing the server that owns both meetings, then a takeover of both.
- Consensus 2 → 3 → 2 with leader removal.
- A discovery peer added and another removed, with the republished coordinator hint.
- Draining a meeting server, and moving rooms off a media server.
- A lookup traced right after a peer in its path crashes still resolves, retrying from the previous peer.
- The read-only SQL role rejects a write.
- Closing one meeting while the other continues (CLOSED fence, code not reusable).
- Shell syntax rejected by the console.
- Stop, then a fresh 1/1/1/1 relaunch with a new cluster ID and zero meetings.

## Suggested video sequence (about 7 minutes)

1. `npm run demo:start`. Arrange Alice, Bob and the Administration page side by side.
2. **Main workflow:** Alice and Bob unmute and start video, chat, request and pass the screen-share turn, and use a private group (Chat **+**).
3. **P2P lookup:** on Lab Overview, trace `service / coordinators`; point out the hops and the orange path. Crash a peer that appeared in the middle of the path (Discovery Peers → peer → Actions → Crash) and trace again right away: the dead hop shows in red, the previous peer is asked again, and the lookup still resolves. Restart the peer.
4. **Communication and coordination:** open **Messages**: Raft request/reply pairs with send and receive Lamport times, and the receive-rule check. Crash the Raft leader (Consensus Nodes → leader → Crash); the timeline shows the election. Restart it.
5. **Replication:** on the restarted node's page, its commit and applied indexes catch up with the leader. The indexes rise even when idle: every status read goes through a Raft read barrier (a log entry a majority must store) and the owner renews about twice a second. Equal applied indexes, not a fixed number, show the replicas agree.
6. **Transaction:** Storage → PostgreSQL → **Share Queues** and **Events** while Alice and Bob hand over the share turn. Holder, queue, grant version, event and outcome change together in one SQL transaction.
7. **Failure and recovery:** crash the meeting server marked **Owner**. The timeline shows detection and generation N→N+1; the meeting page shows SQL fence and Raft assignment agreeing again, and chat continues with no lost history. Restart the crashed server: it rejoins as the spare without disturbing the clients, so a second takeover is possible.
8. `npm run demo:stop`.

## Known limits (honest list)

- Discovery departure does not transfer hints over a new RPC. It relies on successor replication and the supervisor's republish (a new generation every 5 s). A lookup can miss briefly during ring repair.
- Every Start is a fresh backend: unlike the old fixed demo launcher, a stop and start does not resume earlier identities or history (the old run stays on disk under `.local/app/runs/`).
- Storage has no crash/restart button. Use Stop/Start, or Docker, for the PostgreSQL restart scenario. The original demo docs cover it.
- If the supervisor itself dies abruptly, the lock is kept and recovery is manual, by design, as in the demo.
- The meeting-window layout was checked with screenshots at 1300, 390 and 320 px. No automated pixel-centring test was added.
- Media verification here used Chrome's fake devices: four clients in two meetings on one media node each received exactly their own meeting's two sources with decoded frames. Physical devices and audible output still need a short check on the presentation machine.
