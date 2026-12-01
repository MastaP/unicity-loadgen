# Unattended load generator service — design

Date: 2026-12-01

## Why

The page (`index.html`, see `DESIGN.md`) needs an open browser tab. The same load
should also run unattended for days or weeks on testnet and/or mainnet, to keep the
networks utilized and the gateway's metrics fed with full request cycles (submission,
then inclusion proof). Nobody watches it live: it is started and left alone. Its logs
are for checking afterwards what it did and what the gateway answered.

## Goals

- `docker compose up -d` in the repo starts two services from one image: `testnet` and
  `mainnet`.
- API keys come from a `.env` file next to `compose.yaml`: `TESTNET_API_KEY` and
  `MAINNET_API_KEY`. A service whose key is missing or empty logs one line saying so and
  exits, and stays down: no restart loop.
- Each service generates the same load as the page with period 0 (runs until stopped):
  the same commitments (fresh random key pair, random source state and transaction hash,
  signed with the SDK), sends at random gaps drawn from a min–max range (added
  2026-12-01; first version used a fixed interval), a random count per send drawn from a
  min–max range, then polls `get_inclusion_proof.v2` every second until the proof is
  present or 60 s pass. Proofs are discarded.
- Per-network load settings in `.env`, with defaults.
- Logs with rotation and retention (decided: the service writes its own files, see
  Approaches): one file per network per UTC day in `./logs` on the host, earlier days
  gzipped, files older than `LOG_RETENTION_DAYS` (default 14) deleted. The same lines go
  to stdout for a quick `docker compose logs -f`.
- Runs unattended through gateway outages, rate limiting, a rejected or expired key,
  crashes and host reboots.
- Also runnable without Docker, with the same environment variables (e.g.
  `node bin/loadgen.mjs`).

## Non-goals

- Prometheus or any metrics endpoint, dashboards, alerting (explicitly declined).
- Shard targeting (always all shards), a run period, several keys per network.
- Changes to the page's behaviour.

## Anti-goals

- A restart or retry loop that hammers the gateway or floods the logs (missing key, bad
  configuration, rejected key).
- Logs that grow without bound, or that vanish on `docker compose down` or a rebuild.
- Requests that differ from the page's: the service reuses `src/commitment.js`,
  `src/gateway.js`, `src/engine.js` and `src/stats.js` rather than reimplementing them.
- API keys in logs, in the image, or in git. A log line may show at most the key's last
  4 characters.

## Constraints

- The shared modules already run unchanged on Node 22 (the unit tests run them there):
  they need only `fetch`, `AbortSignal.any/timeout`, `performance.now` and
  `globalThis.crypto`.
- No new runtime dependencies: production dependencies stay the SDK alone. esbuild and
  playwright-core remain dev-only and stay out of the image.
- Gateway behaviour as described in `DESIGN.md` (401, 402, 429 with or without
  `Retry-After`, 503, `X-RateLimit-Remaining`).
- Docker restart policies do not filter by exit code: `on-failure` restarts on any
  non-zero exit, `unless-stopped`/`always` restart even after exit 0. "Stays down" and
  "comes back after a crash or reboot" must both come out of the choice of exit codes.
- Volume: about 150 bytes per send line; at one send per second that is ~13 MB per
  network per day uncompressed, roughly a tenth of that gzipped.

## Approaches considered (logging)

1. **The service writes its own daily files to a mounted `./logs` folder (chosen).**
   Retention by days, logs survive `down` and rebuilds, readable with ordinary tools on
   the host. Costs ~60 lines of code and care over folder permissions.
2. Docker's `local` log driver with size limits (e.g. 50 MB × 5): no code, but retention
   is by size, and the logs live with the container, so `down` or a rebuild after a code
   change discards them.
3. A logging library (pino with a rolling transport): adds runtime dependencies to do
   what (1) does in a few lines. Dropped.

## Behaviour

### Configuration

Inside the container (and for the plain Node command):

| Variable | Meaning | Default |
|---|---|---|
| `NETWORK` | `testnet` or `mainnet` | required |
| `API_KEY` | that network's SGW key | required (empty = not running) |
| `INTERVAL_MIN_SEC`, `INTERVAL_MAX_SEC` | gap before each send, drawn uniformly from the range, fractional allowed | testnet 0–2, mainnet 0–20 |
| `INTERVAL_SEC` | earlier fixed interval; sets both ends where they are not given | unset |
| `COUNT_MIN`, `COUNT_MAX` | commitments per send, inclusive range | testnet 1–5, mainnet 1–2 |
| `LOG_DIR` | where log files go | `/logs` in the image, `./logs` otherwise |
| `LOG_RETENTION_DAYS` | days of log files kept, whole number ≥ 1 | 14 |

`compose.yaml` maps the `.env` names onto these per service (`TESTNET_API_KEY` →
`API_KEY` for `testnet`, `MAINNET_INTERVAL_MIN_SEC` → `INTERVAL_MIN_SEC` for `mainnet`, and so
on); `LOG_RETENTION_DAYS` is shared. A committed `.env.example` lists every variable;
`.env` is gitignored. Validation uses the page's limits: 0 ≤ shortest gap ≤ longest gap,
longest gap ≥ 0.05 s; counts whole
numbers, 0 ≤ min ≤ max ≤ 10,000 and max ≥ 1. A pick of 0 skips that send: nothing is
submitted, no send line is written, and send numbers count only sends that carried
something.

### Exit codes and restarts

Compose uses `restart: on-failure`. The exit code decides what happens next:

- **0, stays down:** nothing a restart could fix. Missing key, invalid configuration, log
  folder not writable. The reason goes to stdout (and to the log file when possible).
- **Non-zero, comes back:** an unexpected crash (uncaught error), restarted with Docker's
  back-off. On SIGTERM or SIGINT the service exits with 143 or 130 (the conventional
  "terminated by signal" codes), so containers stopped by a Docker daemon shutdown or
  host reboot are started again afterwards.

Consequence (found in review, accepted): a manual `docker compose stop` also exits 143,
and Docker ignores the restart policy of a manually stopped container only until the
daemon restarts. So a stopped service comes back after a reboot. The process cannot tell
the two SIGTERMs apart. The alternative, `restart: unless-stopped` with a missing key
idling instead of exiting, would break the explicit "missing key: shuts down"
requirement. The off switch is therefore the user's own model: empty the key and
`up -d` (or `docker compose rm -sf <service>`); the README and `compose.yaml` say so.

Checked on a Docker 29.10.1 daemon (in `docker:dind`, restarted gracefully), each
container with `restart: on-failure`: one running at the restart (exit 143 on the
daemon's SIGTERM) came back; one stopped by hand beforehand (exit 143) also came back;
one that had exited 0 stayed down. Crash restart and manual stop were also exercised
with the real compose file on the build machine.

### Startup

1. Read and validate the configuration; on a missing key or invalid value, log why and
   exit 0.
2. Open the log folder; if it cannot be written, say so on stdout and exit 0.
3. Log one startup line: network, gateway URL, settings, key's last 4 characters.
4. Fetch `GET /config/shards`. On failure, log it and retry every 30 s; never exit for it.
5. Start a run (`LoadRun`, period 0) driven by a timer ticking every ~20 ms.

The key is not checked at startup beyond being present: the first send reveals a 401.

### Rejected key or expired subscription (401 / 402)

The engine stops the run, as on the page. The service logs it, waits 5 minutes, then
starts a new run in probe mode: one commitment, and no others until it is answered.
Accepted: full sends resume. 401/402 again: the run stops and the cycle repeats. Anything
else (network error, 503, 429): inconclusive, the next probe goes 5 minutes later. So a
lapsed subscription costs one request per 5 minutes and resumes by itself after renewal.

429 does not stop anything: the schedule continues and rate limiting is logged as a
state change.

### Stopping

On SIGTERM/SIGINT: stop sending, give proofs already due up to 10 s, then drop the rest,
write a final summary line (totals since start), flush and close the log file, exit
143/130. Compose sets `stop_grace_period: 20s` so Docker does not kill it first.

### What gets logged

Plain text, one line per entry: UTC ISO timestamp, network, message. Examples:

```
2026-12-01T10:15:00.004Z testnet start: https://gateway.testnet2.unicity.network · 1–5 every 1s · key …f590 · 8 shards
2026-12-01T10:15:02.120Z testnet send #4812: 3 sent → 3 accepted
2026-12-01T10:15:03.050Z testnet send #4813: 4 sent → 2 accepted, 2 rate-limited
2026-12-01T10:16:00.000Z testnet minute: sent 182 · accepted 182 · included 180 · 429 0 · errors 0 · proof p50 2.0s p95 2.1s · quota 599,214
2026-12-01T10:17:31.404Z testnet rate limited: 429, Retry-After 5s (throttled)
2026-12-01T10:18:02.410Z testnet rate limiting over
2026-12-01T10:20:44.902Z testnet proof timeout: #9120 shard 101 state 0x70ab…
```

- **Start**, as above.
- **Per send**, once all of that send's submissions have answered: sent, accepted,
  rate-limited, errors by cause.
- **Per minute**: totals for the minute, proofs included, proof time p50/p95, last
  `X-RateLimit-Remaining`.
- **State changes**: rate limiting starts (throttled with `Retry-After`, or blocked) and
  ends; key rejected / still rejected / accepted again; shard config failed / loaded.
- **Individual problems**, with enough to chase them in the gateway's logs: proof
  timeouts, shard mismatches and submission errors carry the commitment number, shard
  and state ID; error details are shortened.
- **Stop**: reason and totals since start.

Individual successful proofs are not logged one by one; they are counted in the minute
line.

### Log files

- Name: `<network>-YYYY-MM-DD.log`, dated by the UTC date of the lines inside. Both
  services share the folder; each only ever touches its own network's files.
- The first line after UTC midnight opens the new day's file. The previous file is
  closed, gzipped to `.log.gz`, and the original removed.
- On startup, any earlier day's `.log` left uncompressed (service down at midnight, or
  killed during compression) is compressed, replacing a partial `.gz`.
- Retention: on startup and at each rotation, delete this network's files dated more
  than `LOG_RETENTION_DAYS` days before today.
- A failed write (e.g. disk full) does not stop the load: the line still goes to stdout,
  the failure is reported on stdout once, and writing is retried on the next line.
- Docker's own copy of stdout is capped (`local` driver, 10 MB × 3) so it cannot grow
  either.
- Permissions: the container runs as `${LOADGEN_UID:-1000}:${LOADGEN_GID:-1000}` and the
  repo ships `logs/.gitkeep`, so `./logs` already exists, owned by whoever cloned the
  repo, and files on the host belong to that user. Other UIDs set `LOADGEN_UID` /
  `LOADGEN_GID` in `.env`; rootless Docker sets both to 0 (container root maps to the
  user).

### Image

`node:22-alpine`; `npm ci --omit=dev`; copies `src/` and `service/` only; runs as a
non-root user. `.dockerignore` admits only the package files, `src/` and `service/`.
The two services build from the same context without a shared `image:` name (two
services tagging one name collide at export); the second build is served from cache.

## Testing

- **Unit (fake clock, temp folder, fake transport):** configuration parsing (missing key,
  each invalid value, defaults); the log writer (rotation across UTC midnight, gzip,
  retention boundary, leftover uncompressed files, write failure); the service loop
  (per-send line once all answers are in, minute line, rate-limit start/end, 401 → wait 5
  min → new run → recovery, SIGTERM → drain → exit code).
- **Docker, against testnet:** build the image; with a temporary `.env` holding only the
  testnet key: `mainnet` exits 0 and stays down; `testnet` writes send and minute lines to
  `./logs` and its proofs come back included; `docker compose stop` keeps it down; killing
  the process inside the container gets it restarted. Daemon-restart behaviour (Exit
  codes and restarts) is checked with a Docker daemon restart if this machine allows it;
  otherwise that gap is reported, not assumed.
- Nothing is sent to mainnet by any test.

## Left to the builder

- File and module names (`bin/loadgen.mjs` is a suggestion), npm script names, exact log
  wording.
- How per-send lines are grouped: tagging the engine's events with their send number (an
  engine change, covered by tests) or tracking it in the service.
- Whether the page and the service share the settings validation through a common
  module or each keep their own copy of the limits.
- README section on running the service.
