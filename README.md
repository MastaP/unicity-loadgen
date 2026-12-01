# Unicity load generator

A single self-contained web page (`index.html`) that sends random, correctly signed
commitments to a Unicity network through its gateway, then fetches each one's inclusion
proof, so the gateway's metrics see the full request cycle.

Use it to see when an API key gets rate limited, to put steady load on a network, and to
check that the network status page reflects the load.

## Use

Open it at **https://mastap.github.io/unicity-loadgen/**, or open `index.html` from a
checkout in a browser (straight from disk is fine; no server needed).

1. Pick **Testnet** (`gateway.testnet2.unicity.network`) or **Mainnet**
   (`gateway.mainnet.unicity.network`) and enter that network's API key. Each network
   keeps its own key in this browser's local storage. Keys never leave the browser except
   as the `X-API-Key` header to that network's gateway. Local storage is per origin, and
   on GitHub Pages every project page of the same owner shares `mastap.github.io`; use the
   file from disk if that matters for your key.
2. Untick shards to aim the load at some of them only (all are ticked by default).
3. Set the **period** (minutes; 0 runs until you stop it), the shortest and longest gap
   between sends, and the range of commitments per send. Each gap is picked at random
   from its range (a shortest gap of 0 allows back-to-back sends), and each send picks a
   random count from its range (a lower count of 0 lets some sends carry nothing).
4. **Start**. Mainnet asks for confirmation first: accepted mainnet commitments are permanent.

**Stop** stops new sends and waits for proofs still due; **Stop now** drops them. A 401
(bad key) or 402 (expired subscription) stops the run by itself.

Keep the tab open during a run. The pace is driven from a worker, so it holds in a
background tab.

## What it shows

- Totals: sent, accepted, included, rate-limited (429), errors, proofs pending, proof timeouts.
- Rate limit: the last `X-RateLimit-Remaining` and `Retry-After`, and whether the key is
  throttled or blocked (a 429 without `Retry-After`).
- Timing: submit round trip and accepted→proof time (p50/p95).
- Accepted, included and rate-limited per second over the last five minutes.
- Per shard: accepted in the last 10 s / 60 s, total, included, proof latency.
- Everything that was not accepted, by cause, and a log of the last 200 events.

A burst of "Network error" under heavy load can be the gateway shedding the browser's CORS
preflight (`OPTIONS`) with a 503: the browser then reports a failed fetch, not the 503.

## How a commitment is made

Each commitment has a fresh secp256k1 key pair, a random source state hash and a random
transaction hash, signed and encoded with `@unicitylabs/state-transition-sdk` (bundled into
the page), and is sent as `certification_request` with `X-API-Key` and `X-State-ID`. To aim
at a shard, the source state is re-rolled until the state ID's leading bits match a ticked
shard prefix from `GET /config/shards`. After acceptance, `get_inclusion_proof.v2` is
called a second later and then every second until the proof is there (or 60 s pass); the
proof is decoded only to see that it exists, then dropped.

## Run unattended (Docker)

The same load can run without a browser, for days, as two services (one per network)
that log what they do:

```sh
cp .env.example .env      # fill in TESTNET_API_KEY and/or MAINNET_API_KEY
docker compose up -d --build
docker compose logs -f    # or read ./logs
```

- **Keys and settings** come from `.env` (see `.env.example`): one key per network, and per
  network the gap range between sends and the commitments-per-send range (defaults:
  testnet 1–5 every 0–2 s, mainnet 1–2 every 0–20 s, i.e. one send per 1 s / 10 s on
  average; a lower count of 0 makes some sends, at random, carry nothing). An older
  `*_INTERVAL_SEC` still works as a fixed gap. A network whose key is empty logs why and
  exits; it stays down.
  There is no confirmation for mainnet: a mainnet key in `.env` is the go-ahead, and every
  accepted mainnet commitment is permanent.
- **What it does:** exactly what the page does, with no end time: sends on a fixed
  schedule, polls each accepted commitment's proof until it is included (or 60 s pass),
  keeps going through rate limiting and gateway errors. A rejected key (401) or expired
  subscription (402) pauses sending; it re-checks with one commitment every 5 minutes and
  resumes by itself once the key works again.
- **Logs:** one line per send, a summary per minute (counts, proof time, quota left),
  and a line whenever something changes (rate limiting starts or ends, key rejected or
  accepted again) or a commitment has a problem (with its state ID; at most 10 such lines
  a minute, the rest counted). The key never appears beyond its last 4 characters.
  Files: `logs/<network>-YYYY-MM-DD.log` (UTC days); earlier days are gzipped, and files
  older than `LOG_RETENTION_DAYS` (default 14) are deleted. About 13 MB a day per network
  at one send per second, a tenth of that once gzipped.
- **Restarts:** a crash is restarted by Docker. `docker compose stop` stops cleanly (proofs
  already due get 10 s) and keeps the service down, but only until Docker itself restarts
  (for example on a reboot), when it comes back like after a crash. To turn a network off
  for good, empty its key and run `docker compose up -d` again, or
  `docker compose rm -sf mainnet`.
- **File ownership:** the containers run as `LOADGEN_UID:LOADGEN_GID` (default 1000:1000) so
  the files in `./logs` belong to you; set both in `.env` if `id -u` / `id -g` differ. With
  rootless Docker set both to 0 (the container's root is your own user). If `./logs` cannot
  be written, the service says so in `docker compose logs` and exits.

Without Docker: `NETWORK=testnet API_KEY=… npm run service` (same variables as the
container; logs go to `./logs`, or `LOG_DIR`). Exit codes: 0 when there is nothing to run,
130/143 when stopped by a signal, 1 on a crash.

## Develop

```sh
npm ci
npm run build          # src/ → index.html
npm test               # unit tests (page and service)
npm run test:live      # live checks against both gateways (read-only on mainnet)
npm run test:browser   # drives index.html in headless Chromium
```

`LOADGEN_TESTNET_KEY=<key>` makes `test:live` and `test:browser` also submit to testnet and
wait for the proofs. `test:browser` uses the newest Playwright-managed Chromium in
`~/.cache/ms-playwright` (or `CHROMIUM=/path/to/chrome`); supply missing system libraries
with `LD_LIBRARY_PATH` if needed. `test/fixtures/make-certified.mjs` regenerates the
certified-proof fixture.

`index.html` is a build output but is committed, so the page can be used without building.
GitHub Pages serves it as is from the root of `main` (`.nojekyll` turns off Jekyll), so
rebuild and commit it with any change to `src/`. The build appends the license notices of
the bundled packages as an HTML comment.
See `DESIGN.md` for the reasoning behind the behaviour.
