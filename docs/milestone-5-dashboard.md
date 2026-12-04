# Milestone 5 admin dashboard

The dashboard makes the Milestone 5 behaviour visible in one browser page while the existing single-computer demo runs. It does not replace the demo launcher, the participant pages or any safety mechanism: every button calls the same supervisor operations, Raft commands and PostgreSQL fences as the CLI.

## Start it

```powershell
npm install
npm run demo:start          # opens the four participant pages and the dashboard
npm run demo:admin          # re-opens the dashboard later
npm run demo:status         # prints the dashboard URL among the other status lines
npm run demo:stop
```

The URL looks like `http://127.0.0.1:PORT/#<64 hex characters>`. The fragment is a per-run token. The page moves it into session storage and removes it from the address bar. Anyone without the token gets `403` from every `/api` route. The server is loopback-only, checks the exact `Host` header and accepts POSTs only from its own origin.

## What each panel shows

| Panel | Milestone 5 requirement | What to point at |
| --- | --- | --- |
| Consensus nodes | Replication, consistency strategy | Three Raft voters with role, term and commit/applied index. Quorum is a majority (2 of 3). Crash the leader: a follower wins a new term within about a second and the commit index keeps advancing. Restart it: it rejoins as a follower and catches up from the leader's log. |
| Meeting ownership | Consistency, fault detection, failover | Left: the replicated Raft assignment (owner, generation, phase, renewal revision). Right: the PostgreSQL owner fence. "✓ agree" means the owner may serve. Crash the owner: renewals stop, the coordinator detects the missed renewal, installs a higher generation in SQL (fencing the old owner) and activates the spare. |
| Discovery peers | P2P lookup (video requirement) | 128-bit Chord ring drawn from each peer's real ring ID. Solid arrows are successors and dashed lines are finger shortcuts. **Trace lookup** follows real `route` replies hop by hop and prints the stored record. Crash a peer to watch successor lists repair. |
| Clients and media | Main workflow, recovery | Participant connection and event cursor. Crash a client, then restart it: it reuses its durable journal, so it keeps the same identity and history. Crash the SFU: chat keeps working, and media returns after a restart. |
| Fault and recovery timeline | Fault detection and recovery | Changes the supervisor detected by polling Raft, SQL and the processes. It also records every dashboard action with its duration. |
| Messages between services | Communication, coordination | Raft `append`/`vote` and control messages from component logs, paired by request ID, with send and receive Lamport times. The header confirms that no receive was numbered before its send. |
| Database | Transaction design | Read-only SQL through the restricted `zoom_inspector` role. Presets show the owner fence, the screen-share holder and queue, and the events per generation (the takeover appears as a new generation continuing the same sequence). **Try a write** shows PostgreSQL rejecting a write. |

## Actions

| Button | Effect | Notes |
| --- | --- | --- |
| Consensus → Crash / Restart | SIGKILL the Go Raft helper / start it again with the same durable ID and data directory | A restart never re-bootstraps. With two of three voters crashed there is no quorum: the owner cannot renew and the meeting pauses. Restarting one voter restores progress. |
| Meeting server → Crash | SIGKILL a runtime | Crashing the owner triggers takeover by the spare. Crashing the spare first leaves no capacity, and the meeting reports unavailable. |
| Meeting server → Restart | Starts the runtime again with a **new incarnation** in the spare pool | It never regains ownership automatically. The SFU caller list and the clients' route lists are fixed when those processes start, so this action also restarts the SFU and reconnects every client with its existing journal. Pages get new URLs, which appear in the Clients panel. Repeat the crash to show a second takeover. |
| Peer → Crash / Restart | SIGKILL a Chord peer / start it again with the same node ID and port | Lookups keep resolving through successor lists while the ring repairs. |
| Client → Crash / Restart | SIGKILL a participant agent / start it on its existing journal | Pending command IDs and the cursor survive. Capture never restarts without browser interaction. |
| SFU → Crash / Restart | Removes / recreates the owned media container | Chat and meeting state are unaffected. Pages rebuild their media transports. |

## Suggested video sequence (about 8 minutes)

1. `npm run demo:start`. Arrange Alice, Bob and the dashboard side by side.
2. **Main workflow:** Alice and Bob connect media, chat, request and pass the screen-share turn, and use a private group (see the [demo guide](single-computer-demo.md)).
3. **P2P lookup:** trace `service/coordinators` from peer-1, then `meeting/assignment-demo` from another peer. Point out the hops and the finger lines.
4. **Communication and coordination:** in the message panel, show Raft appends and the Lamport receive check. Crash the Raft leader, watch the election in the timeline, then restart it.
5. **Replication:** with the leader restarted as a follower, show its commit index catching up.
6. **Transaction:** run the *Screen-share holder & queue* and *Recent events* presets while Alice and Bob hand over the share turn. Holder, queue, grant version, event and outcome change together in one SQL transaction.
7. **Failure and recovery:** crash the owning meeting server. The timeline shows detection, generation N→N+1 and SQL `RECOVERING → ACTIVE`. Then show *Events per generation*, and that chat continues in the pages with no lost history.
8. Restart the crashed server, crash the new owner, and show the second takeover.
9. `npm run demo:stop`.

## Checks

```powershell
npm test                 # includes tests/admin-observer.test.ts
npm run typecheck
npm run test:admin       # real processes, PostgreSQL and SFU: Raft leader crash/restart, two takeovers,
                         # Chord crash/repair/lookup, read-only SQL and access checks (about 30–60 s)
npm run test:demo        # existing launcher test, unchanged behaviour
```
