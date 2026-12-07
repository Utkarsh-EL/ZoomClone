# ZoomClone

A distributed meeting system that runs as separate processes on one computer. Three Raft coordinator replicas hold the meeting metadata, four Chord peers provide service discovery, two meeting runtimes compete to own a meeting, PostgreSQL stores meeting state transactionally, and four participant agents join, chat, share a screen in turn and recover from crashes. A mediasoup SFU carries audio and video.

## One launcher, one Administration page

There is one backend and one admin UI, the **Administration** page. Two ways in:

```powershell
npm run demo:start   # the course demo: a backend plus a meeting with Alice, Bob, Charlie and Outsider joined
npm run app          # Backend Setup: pick a preset (Course Demo is one) or your own counts, then Start
npm run demo:stop    # same as npm run app:stop
```

From the Administration page you can add and remove nodes live, create concurrent meetings from the dashboard or a client's home page, crash, restart or drain any node, trace Chord lookups, watch Lamport-stamped messages, query PostgreSQL read-only and use the restricted command console. See the [application guide](docs/application.md).

## Required software

| Software | Version | Used for |
| --- | --- | --- |
| Node.js and npm | 24.16 or newer | Every TypeScript service, the demo launcher and the tests. Node runs the `.ts` files directly. |
| Go | 1.26 or newer | Builds the Raft coordinator in `services/coordinator`. |
| Docker Desktop | Running, Linux containers | PostgreSQL 18 and the media SFU. |
| Chrome or Edge | Current | Participant pages and the browser tests. |
| C compiler (gcc) | Any that Go's race detector accepts | Only for `npm run test:consensus`. |

Windows is the tested platform.

## Install dependencies

```powershell
npm install
npm run build:coordinator
```

`build:coordinator` compiles the Go coordinator to `.local/bin/`. The first build downloads Go modules.

## Run the demo

```powershell
npm run demo:start
npm run demo:status
npm run demo:stop
```

`demo:start` builds the coordinator and the browser media bundle, starts the application supervisor, and starts a fresh backend with the **Course Demo** preset: PostgreSQL and the SFU in Docker, three consensus nodes, four discovery peers, two meeting servers and one media server. It then creates the meeting "Course Demo", joins Alice, Bob, Charlie and Outsider, and opens the Administration page plus one meeting page per client. The first start builds the SFU image and can take several minutes. Later starts take well under a minute. Add `-- --no-open` to print the URLs instead of opening them.

Meeting pages connect audio and video by default, so **Unmute** and **Start Video** work right away (the browser asks for permission the first time). **Leave** sends a client back to its Client Home, where it can create or join another meeting.

`demo:status` prints the state of every component:

```text
Application running · run e0a0187c · demo meeting course-demo-8060 generation 1
Administration: http://127.0.0.1:...
Raft leader consensus-2 · quorum 3/3 · meetings 1 · clients 4
consensus-1: Follower · term 2 · applied 2827 · commit 2827
consensus-2: Leader · term 2 · applied 2828 · commit 2828
consensus-3: Follower · term 2 · applied 2827 · commit 2827
Alice: connected · http://127.0.0.1:...
```

`demo:stop` drains and stops everything. Every start is a fresh backend: identities and history do not carry over a stop and start (the old run's files stay under `.local/app/runs/`). Use `demo:stop` rather than killing the launcher.

The [demo guide](docs/single-computer-demo.md) has the full walkthrough with media, screen sharing and private groups.

### Demo commands

| Command | What it does |
| --- | --- |
| `npm run demo:start` / `demo:status` / `demo:stop` | Start, inspect and stop the whole system. |
| `npm run demo:open` | Open the four meeting pages again. |
| `npm run demo:admin` | Open the Administration page again. |
| `npm run demo:lookup` | Resolve the coordinator service record through the Chord ring and print the key and the result. |
| `npm run demo:fail-helper` | Crash the Raft leader. The other two replicas elect a new leader. |
| `npm run demo:restart-helper` | Restart the crashed replica and wait until it has caught up. |
| `npm run demo:fail-runtime` | Crash the runtime that owns the meeting. The spare runtime takes over. |
| `npm run demo:fail-participant -- Bob` | Crash Bob's participant agent. |
| `npm run demo:restart-participant -- Bob` | Restart Bob with the same identity, history and pending commands. |
| `npm run demo:new-participant -- Bob` | Join Bob to the demo meeting again; after he has left it, he gets a new identity. |

## Services and how to start each one

The application generates the configuration and credentials and starts all of these. Each one can also be started on its own. Configuration is passed as JSON in an environment variable so that credentials never appear on a command line.

| Service | Count in the demo | Start it alone | Configuration reference |
| --- | --- | --- | --- |
| Raft coordinator (Go) | 3 | `.local/bin/coordinator --cluster <uuid> --id <uuid> --listen 127.0.0.1:<port> --data <dir>` with `ZOOM_CLUSTER_TOKEN` set. Add `--new --bootstrap <file>` on first start. | [Coordinator foundation](docs/coordinator-foundation.md) |
| Chord discovery peer | 4 | `npm run start:discovery` with `ZOOM_DISCOVERY_CONFIG` | [Chord discovery](docs/chord-discovery.md) |
| Meeting runtime | 2 | `node scripts/meeting-runtime.ts` with `ZOOM_RUNTIME_CONFIG` | [Remote runtimes](docs/remote-runtimes.md) |
| Participant agent | 4 | `npm run start:participant` with `ZOOM_PARTICIPANT_CONFIG` | [Participant sessions](docs/client-sessions.md) |
| PostgreSQL | 1 | `node scripts/storage-lab.ts new` (uses `compose.yaml`) | [PostgreSQL fencing](docs/postgresql-fencing.md) |
| Media SFU | 1 | Built from `services/media/Dockerfile` and started by the demo | [Production media](docs/production-media.md) |

Every process writes JSON lines to `.local/app/runs/<run-id>/logs/`, one file per process. The Administration page shows them under **Logs**, and the paired messages between consensus nodes under **Messages**. The coordinator logs record every message sent and received with a wall-clock time and a Lamport timestamp. The participant logs record each status change with its Lamport time.

## What Milestone 5 adds

| Requirement | Implementation | Where to see it |
| --- | --- | --- |
| Replicated dataset | The coordinator metadata (meeting reservations, registered runtimes, which runtime owns each meeting, and the ownership generation) is a replicated state machine on three coordinator processes. Each replica keeps its own durable log and snapshots. | The consensus rows in `demo:status` and each consensus node's page in Administration. Equal applied indexes mean equal data. The indexes rise even when idle, because every status read goes through a Raft read barrier and the owner renews about twice a second. |
| Consistency strategy | Quorum. A change commits only after a majority of replicas have stored it, through Raft leader-based log replication. Reads go through the leader after it confirms it still leads, so they never return stale data. A minority cannot commit. | `services/coordinator`, [Coordinator foundation](docs/coordinator-foundation.md) |
| Transaction | Every participant command (join, chat, request or release the screen-share turn, private group changes) runs in one PostgreSQL transaction that locks the meeting row, authenticates the sender, returns the stored result if the command ID was already executed, updates the meeting state, appends the event and stores the result. All of it commits or none of it does. Requesting the share turn is a reservation of a single slot with a first-come queue. | `MeetingStore.execute` in `storage/meeting-store.ts`, `tests/storage.test.ts`, `tests/group-storage.test.ts` |
| Multi-step operation | Giving a meeting to a runtime spans Raft and PostgreSQL in six recorded stages (assigned, created, fenced, intent, active, ready). A coordinator that crashes after any stage resumes from that stage. | `coordination/recovery-controller.ts`, `tests/recovery.test.ts`, [Ownership activation](docs/ownership-activation.md) |
| Fault detection | The owning runtime renews its ownership through Raft about twice a second. The controller on the Raft leader suspects an owner whose renewals stop for 1.5 seconds in the demo. Raft replicas detect a dead leader by missed heartbeats. Participants detect a lost runtime when their connection drops. | `runtime.renewed` lines in the runtime logs, `demo:fail-runtime`, `demo:fail-helper` |
| Recovery and failover | Runtime crash: the controller assigns the meeting to the spare runtime with a higher generation, PostgreSQL rejects any write from the old owner, and participants reconnect and replay the events they missed. Leader crash: the remaining replicas elect a leader and the restarted replica catches up from the log. Participant crash: the agent restarts from its local journal with the same identity. | `demo:fail-runtime`, `demo:fail-helper`, `demo:restart-helper`, `demo:restart-participant` |

### Failure and recovery walkthrough

```powershell
npm run demo:start
npm run demo:fail-helper          # leader crashes: 2/3 helpers, a different replica leads, term increases
npm run demo:restart-helper       # 3/3 helpers, applied indexes converge
npm run demo:fail-runtime         # owner crashes: generation increases, runtimes 1/2, participants stay connected
npm run demo:fail-participant -- Bob
npm run demo:restart-participant -- Bob
npm run demo:stop
```

After `demo:fail-runtime`, restart the crashed meeting server from the Administration page (Meeting Servers, then Actions, then Restart). It rejoins as the new spare without disturbing the clients, so you can show a second takeover.

## The complete system by milestone

| Milestone | In this system |
| --- | --- |
| 1. Architecture | Fourteen cooperating processes (three coordinators, four discovery peers, two runtimes, four participant agents, the launcher) plus PostgreSQL and the SFU in containers. Request and response between every pair, with per-process logs. |
| 2. Communication | Authenticated JSON request and response over HTTP between coordinators, runtimes and discovery peers. Participants use a WebSocket connection to the runtime. Publish and subscribe: meeting events go to every participant, and invite-only private groups deliver only to their members. Every message is JSON and logged with a timestamp. |
| 3. Peer-to-peer | A Chord ring with 128-bit identifiers, finger tables, join, and repair of the ring when a peer leaves or crashes. Services publish records on the ring and other processes find them by lookup. `demo:lookup` shows one lookup. |
| 4. Coordination | A Lamport clock on every message between services. Leader election by Raft. Mutual exclusion on the shared screen: one presenter at a time with a first-come queue, serialized by a row lock in PostgreSQL. Meeting events carry a per-meeting sequence number that gives every participant the same order. |
| 5. Replication, transactions, fault tolerance | The table in the previous section. |

The code for the earlier milestones as they were submitted is on the `milestone-1` to `milestone-4` branches. This branch replaced the ring election and the lock service from Milestone 4 with Raft and the PostgreSQL row lock.

## Reproduce the test cases

Run `npm install` and `npm run build:coordinator` first. Docker must be running for every command below the first two.

| Command | Needs | Covers |
| --- | --- | --- |
| `npm test` | Node | Unit tests for the clocks, the wire format, Chord (including lookup traces that route around a crashed peer), the meeting and group engines, the runtime adapters, the participant session and the launcher controls. |
| `npm run typecheck` | Node | TypeScript checks for source, scripts and tests. |
| `npm run test:coordinator` | Go | Raft safety regressions, the coordinator suite, and a five-process scenario with a leader crash, an election, snapshot catch-up and a full restart. |
| `npm run test:storage` | Docker | PostgreSQL transactions, fencing of a stale owner, rollback, and restart. |
| `npm run test:recovery` | Go, Docker | The storage tests plus ownership recovery after a crash at each activation stage. |
| `npm run test:runtimes` | Go, Docker | The recovery tests plus discovered runtimes, runtime takeover and participant replay as real processes. |
| `npm run test:groups` | Go, Docker, browser | Four browser sessions with private group publish and subscribe. |
| `npm run test:browser` | Browser | The participant page controls. |
| `npm run test:app` | Go, Docker | The full application: a fresh backend with even voters, two concurrent meetings in isolated SFU rooms, takeover, live consensus and discovery membership, a lookup traced around a crashed peer, read-only SQL, server and media drains, close and a fresh relaunch. |
| `npm run test:media` | Go, Docker, browser | Two-browser capture and playback through the SFU, and media takeover. |
| `npm run test:consensus` | Go, gcc | The full Raft and coordinator suites under the race detector. |
| `npm run demo:rehearse` | Go, Docker, browser | The course demo (`demo:start`) in real browsers with synthetic camera and microphone: media connecting by default, chat, the share queue, private groups, runtime takeover, participant crash and restart, leaving back to Client Home and rejoining. |

Recorded results and logs from earlier runs are under `evidence/`.

## Limitations

- Only the coordinator metadata is replicated. PostgreSQL and the SFU are single instances, so chat history is durable but not replicated, and losing PostgreSQL stops the meeting.
- Three coordinator replicas tolerate one crash. Two crashes stop metadata changes until one returns.
- Everything runs on localhost. Processes trust any holder of the shared cluster token. There is no TLS and no support for separate hosts.
- The coordinator uses a locally patched copy of HashiCorp Raft 1.8.0 in `third_party/hashicorp-raft`. [Its notes](third_party/hashicorp-raft/FORK.md) list the changes.
- Killing the demo launcher instead of running `demo:stop` leaves a lock that must be cleared by hand.
- Joining by meeting code and a grace period for brief disconnects are not implemented. Participants enter through the generated pages.

## Implementation guides

- [Demo walkthrough](docs/single-computer-demo.md)
- [Coordinator foundation](docs/coordinator-foundation.md)
- [Raft changes and their tests](docs/consensus-safety.md)
- [PostgreSQL durability and fencing](docs/postgresql-fencing.md)
- [Ownership activation and recovery](docs/ownership-activation.md)
- [Runtimes and renewal](docs/remote-runtimes.md)
- [Chord discovery](docs/chord-discovery.md)
- [Participant sessions and replay](docs/client-sessions.md)
- [Media](docs/production-media.md)
- [Assignment requirements](docs/assignment-reqs.txt)
