# screeps-world-ai

CPU-efficient, task-and-operation-driven Screeps World bot built with **TypeScript**, **Vite**, and **Node.js 24**, featuring a closed-loop **RawMemory + CLI** control plane so both an AI agent and a human player can observe telemetry, inspect source-mapped errors, and issue strategic operations or tactical tasks.

## Key Features

- **Closed-Loop Agent & Player Control Plane**:
  - `RawMemory` segmented telemetry (stats, live state snapshots, event log, error log, and command inbox).
  - CLI (`npm run cli`) for inspecting room snapshots, reading offline source-mapped stack traces (`dist/main.umd.cjs.map` resolved locally at zero in-game CPU cost), executing console commands, and managing operations/tasks.
  - Identical in-game console API under `global.bot`.
- **CPU-Efficient 3-Layer Architecture**:
  - **RoomIntel**: Single-pass per-tick & heap-cached room scanning (zero redundant `room.find()` calls).
  - **OperationManager**: Strategic layer persisted in `Memory.operations` (`defend_room`, `remote_mine`, `fortify_target`, `manual_task`).
  - **TaskQueue & Stateless Executors**: Data-only task descriptors with capability matching and task commitment (no thrashing).
- **Top-Player Defense Doctrine (Width-3 Rampart Shell)**:
  - Iterative BFS flood-fill from room exits (`PerimeterAnalyzer`) to identify outside border tiles (`CostMatrix = 255`), outermost ramparts, and perimeter leaks.
  - Wall-builders maintain inner walls/ramparts up to `1,000,000` hits and continuously reinforce outer ramparts.
  - Active melee defenders patrol inside the rampart shell (`PathFinder.search` avoiding border tiles); towers **never waste energy** on player creeps autonomously and fire burst damage into the exact target **only** when `creep.attack(target) === OK`.
  - Against **NPC Invaders**, all towers focus-fire a single target, prioritizing healers (`HEAL` parts) first.
- **Integrated Prometheus Exporter**:
  - `npm run stats` exposes `/metrics` and `/health` from Segment `0`.

## RawMemory Segment Registry

| Segment | Name | Purpose |
| :--- | :--- | :--- |
| `0` | `STATS` | Prometheus metrics JSON (`BotStats`) |
| `1` | `STATE_SNAPSHOT` | Full colony, threat, defense, operation, and task summary (`BotSnapshot`) |
| `2` | `EVENTS` | Ring-buffer operational events (`tick\|level\|category\|room\|message`) |
| `3` | `ERRORS` | Ring-buffer runtime errors with bundled `line:col` for offline sourcemap decoding |
| `4` | `COMMAND_INBOX` | Batch commands pushed from CLI and acknowledged via `lastAckSeq` |

## Setup

```bash
npm install
cp .env.example .env
# Edit .env and set SCREEPS_TOKEN, SCREEPS_SHARD, SCREEPS_BRANCH
```

## Scripts

```bash
npm run typecheck      # Strict TypeScript check (bot + CLI scripts)
npm test               # Run Vitest unit tests
npm run build          # Typecheck + build dist/main.umd.cjs + sourcemap
npm run deploy:remote  # Build & upload to screeps.com
npm run deploy:ptr     # Build & upload to PTR
npm run deploy:local   # Build & copy to local Screeps client
npm run cli -- --help  # Inspect state, logs, defense, ops, tasks, or run console commands
npm run stats          # Start Prometheus /metrics exporter on STATS_PORT (default 3000)
```

## Project Structure

```text
src/
  constants/   # Segment IDs, priorities
  types/       # Strict contracts shared between runtime & CLI
  core/        # Kernel scheduler, RoomIntel heap cache, Memory GC
  telemetry/   # Segment 0 stats & Segment 1/2/3 logging
  control/     # CommandProcessor (Segment 4 + global.bot) & OperationManager
  tasks/       # TaskQueue, TaskMatcher & stateless task executors
  colony/      # ColonyPlanner, SpawnManager, LinkController
  defense/     # PerimeterAnalyzer (BFS), ActiveDefender, TowerController
  movement/    # CostMatrixCache & MoveHelper
scripts/
  deploy.ts    # Build artifact uploader
  cli.ts       # Agent & human CLI with offline sourcemap resolution
  stats-server.ts # Integrated Prometheus exporter
tests/         # Vitest unit tests for pure logic
```
