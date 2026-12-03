# ZoomClone

A local distributed meeting project built around Raft coordinator metadata, PostgreSQL meeting state, one fenced runtime per meeting, and namespaced 128-bit Chord discovery. Durable participant agents join, chat and reconnect/replay over the production WebSocket gateway. CLI and the secured loopback participant UI share one session, with roster, paged history, pending outcomes, share queue and local capture-owner controls. [Production media composition](docs/production-media.md) provides supervised microphone/camera/display/playback through provisioned runtimes/SFUs with fresh SQL authorization. Invite-only group chats support create/invite/accept/send/earlier history/leave with membership-based pub/sub. Meeting-code entry, disconnect grace and broader deployment remain unfinished.

## Application (admin-first, fresh backend)

```powershell
npm run app        # opens Administration → Backend Setup → Start
npm run app:stop
```

Choose independent counts of discovery peers, consensus nodes, meeting servers and media servers (1–5 each), then add/remove nodes live, create concurrent meetings from the dashboard or a client's home page, crash/restart/drain any node and use the restricted command console. See the [application guide](docs/application.md).

## Single-computer demo

With Node.js, Go, Docker Desktop running and `npm install` completed:

```powershell
npm run demo:start
npm run demo:status
npm run demo:stop
```

Start opens four participant pages plus the [Milestone 5 admin dashboard](docs/milestone-5-dashboard.md) (`npm run demo:admin` reopens it) and retains identities/history across stop/start. The dashboard shows Raft roles/terms/commit indexes, the Raft assignment next to the PostgreSQL owner fence, the Chord ring with traced lookups, Lamport-stamped messages, a fault/recovery timeline and a read-only SQL panel, with crash/restart buttons for every node type. `npm run demo:fail-runtime` demonstrates automatic takeover; `npm run demo:restart-participant -- Bob` recovers Bob's journal. See the [tested launch and rehearsal procedure](docs/single-computer-demo.md) for media, private pub/sub, fault controls and honest limits. `npm run demo:rehearse` automates the actual process/browser flow with synthetic media devices.

Start with the [current handoff](docs/superpowers/handoffs/2026-11-25-distributed-meeting-redesign.md) for implemented behavior, evidence, limitations, and the exact next action. The [current design](docs/superpowers/specs/2026-11-21-distributed-meeting-redesign.md) describes the intended product.

## Setup

Install Node.js 24.16 or newer, npm dependencies, Go 1.26 or newer for coordinator helpers, and Docker Desktop for PostgreSQL integration checks.

```sh
npm install
npm run build:coordinator
npm test
npm run typecheck
```

TypeScript entry points use Node's built-in TypeScript support. PostgreSQL provisioning and credentials are documented in the storage and runtime guides; see `.env.example` and `compose.yaml`.

## Backend entry points

| Command | Purpose |
| --- | --- |
| `npm run start:discovery` | Run a configured discovery peer using protected `ZOOM_DISCOVERY_CONFIG` JSON. |
| `node scripts/meeting-runtime.ts` | Run a configured meeting runtime using protected `ZOOM_RUNTIME_CONFIG` JSON. |
| `npm run start:participant` | Run a durable participant agent with JSON-lines CLI using protected `ZOOM_PARTICIPANT_CONFIG` JSON. |
| `npm run demo:coordinator` | Run the checked Raft coordinator process scenario. |

See [participant sessions](docs/client-sessions.md) for runtime/agent configuration and CLI examples. The retired TCP participant/server, 16-bit overlay, ring election/file locks, still-frame video page and their demos are available in Git history before the legacy retirement commit.

## Verification

| Command | Coverage |
| --- | --- |
| `npm test` | Current TypeScript backend, wire, discovery, engine and runtime adapter tests. |
| `npm run typecheck` | TypeScript checks for current source, scripts and tests. |
| `npm run test:browser` | Native Chromium UI controls, history/reload, shared CLI identity/pending work, uncertainty, share/leave and capture leases. |
| `npm run test:media` | Production media UI controls, native two-browser capture/playback, SQL/runtime/lease/epoch fences, supervised SFU restart, directed takeover/isolation, leave and shutdown drain; build its Docker image first. |
| `npm run test:coordinator` | Raft dependency safety regressions, helper suite, vet, build and process scenario. |
| `npm run test:consensus` | Additional dependency/helper race and process checks. |
| `npm run test:storage` | Real PostgreSQL fencing, transactions, inspection and restart tests. |
| `npm run test:recovery` | Storage checks plus crash/lost-reply ownership recovery. |
| `npm run test:admin` | Real-process dashboard check: Raft leader crash/restart, two meeting takeovers, Chord repair/lookup, read-only SQL and access control. |
| `npm run test:app` | Full application: fresh backend with even voters, two concurrent meetings on isolated SFU rooms, takeover, live consensus/discovery membership, server/media drains, close and fresh relaunch. |
| `npm run test:runtimes` | Storage/recovery, discovered runtimes and production participant restart/takeover/replay checks. |

## Current implementation guides

- [Coordinator foundation](docs/coordinator-foundation.md)
- [Raft consensus repair and provenance](docs/consensus-safety.md)
- [PostgreSQL durability and fencing](docs/postgresql-fencing.md)
- [Ownership activation and recovery](docs/ownership-activation.md)
- [Authenticated runtimes and renewal](docs/remote-runtimes.md)
- [128-bit Chord discovery and helper routing](docs/chord-discovery.md)
- [Durable participant sessions and production replay](docs/client-sessions.md)
- [Bounded capture/SFU feasibility](docs/media-feasibility.md)
- [Provisioned production media composition](docs/production-media.md)
- [Assignment requirements](docs/assignment-reqs.txt)

Checkpoint evidence under `evidence/` records the code and checks at each checkpoint. Older milestone evidence and superseded design records are historical; they do not establish the current backend's guarantees.
