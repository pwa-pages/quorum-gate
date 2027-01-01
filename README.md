# QuorumGate

QuorumGate is a lightweight, self-hosted blockchain API gateway. Its BSC handler
forwards approved read-only methods to all enabled endpoints, groups their
validated responses, and returns an original response from a group only when
the configured quorum agrees. It is not a full node or a cryptographically
verified light client.

## Rosen Bridge

QuorumGate was initially developed with Rosen Bridge in mind and is actively
used by its developer for Rosen Bridge BSC watchers.

For background information, operational experience, RPC provider selection,
recommended quorum configurations, future plans and community involvement,
see [QuorumGate and Rosen Bridge](./ROSEN_BRIDGE.md).

## Architecture

- `apps/gateway`: one Fastify server for `/rpc/:listenerSlug`,
  `/rest/:listenerSlug/*`, the management REST API, and production dashboard assets.
- `apps/dashboard`: Angular management dashboard; it uses relative `/api`
  requests and polls monitoring data.
- `libs/shared-types`: DTOs shared between the browser and server.
- `libs/core`: strict JSON tree/path utilities, deterministic comparison and
  infrastructure-independent quorum decisions.
- `libs/blockchain`: blockchain-independent JSON-RPC contracts and handler registry.
- `libs/blockchain-bsc`: the BSC JSON-RPC handler.
- `libs/blockchain-ergo`: the Ergo REST operation catalogue and handler.
- `apps/gateway/src/app/repository.ts`: prepared SQLite statements and a
  versioned migration, using Node's built-in `node:sqlite` module.

Each listener has independent endpoints, quorum and timeout configuration.
Runtime listener configuration is saved transactionally in SQLite and an
immutable in-memory snapshot is used for each in-flight RPC request. Monitoring
collects bounded metadata in memory and never changes a verification decision.

## Prerequisites and setup

Use Node.js 24.15+ in the 24.x line and npm. The gateway uses Node's built-in
SQLite API; Node may display its experimental-module warning depending on the
release.

```sh
npm ci
```

Set a high-entropy management bearer token using either
`managementApi.bearerToken` in `quorumgate.json`, or the
`QUORUMGATE_API_TOKEN` environment variable. Configured tokens must contain at
least 32 characters. The committed default has no token, so management
requests return HTTP 503 until authentication is configured.

```sh
export QUORUMGATE_API_TOKEN="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64url"))')"
```

Edit [quorumgate.json](./quorumgate.json) or start with another file:

```sh
npx nx serve gateway --args="--config ./quorumgate.example.json"
```

The supported settings and example values are in
[quorumgate.example.json](./quorumgate.example.json). Defaults bind to
`localhost:8080`, store SQLite data in `./data/quorumgate.sqlite`,
cap JSON requests at 1 MiB, batches at 100 entries and upstream
responses at 4 MiB, and cap concurrent upstream requests at 32.
Relative database paths are resolved relative to the selected configuration
file. Invalid/unknown settings fail startup. `--config` may be supplied once.

The configured `databasePath` stores permanent listener and provider
configuration. The gateway derives a separate monitoring database beside it
by appending `.monitoring.sqlite` (for example,
`./data/quorumgate.sqlite.monitoring.sqlite`). Configuration and monitoring
schemas use independent SQLite `user_version` values, both starting at version
1.

On the first upgrade from a beta database, the gateway validates saved
listener configuration and creates a SQLite backup at
`<databasePath>.pre-schema-v1.bak` before adoption. It preserves listener and
provider configuration exactly, removes obsolete migration metadata, and
intentionally discards historical monitoring data rather than converting it.
If validation or adoption fails, startup stops; adoption is transactional and
can be retried. Future configuration schema changes use forward-only
transactional migrations; startup refuses a configuration database newer than
the running gateway. Monitoring history is disposable and its database is
reset, with an explicit warning, if its schema is incompatible.

Live RPC monitoring is collected in memory and exposed through the management
API and dashboard. The store keeps up to 1,000 recent records per listener and
10,000 globally, 2,048 latest provider health entries, and 200 failure
diagnostics. At most 32 providers per request are included in provider
statistics and diagnostics; health tracks contacted providers up to its global
limit and ignores cancelled requests. Identifiers over 128 characters are
rejected by monitoring, and method and provider names are limited to 128
characters. Limits can evict data before a listener reaches 1,000 records.
Live listener statistics describe the retained in-memory window, not lifetime totals.
Detailed quorum timing and configuration revision are not collected, and
unavailable timing values are not estimated. Failure diagnostics use the
existing credential and payload redaction and size limits. New monitoring
records, provider health, and performance rollup changes are written to the
separate monitoring database in a single transaction every 30 seconds and on
graceful shutdown. Recent
persisted records and provider health are restored into memory at startup.
Historical requests use SQLite and combine persisted aggregates with unflushed
in-memory events without counting persisted events twice.

The gateway API is available at `http://localhost:8080`. In another terminal,
run the Angular development server:

```sh
npx nx serve dashboard
```

It listens on port 4200 and proxies `/api` requests to the gateway. Enter the
management token in the dashboard; it is kept in tab-scoped session storage.
Dashboard screens have their own routes: `/` lists listeners, `/listeners/new`
creates one, `/listeners/:id` manages it, and `/listeners/:id/edit` and
`/listeners/:id/history` open its editor and request history. Endpoint
editors are under `/listeners/:id/endpoints/`. These routes support direct links
and browser navigation.
The **Config** menu opens `/config`, a JSON editor for the complete listener
configuration. It displays endpoint usernames, passwords, and bearer tokens in
plain text; restrict access to the management dashboard accordingly. Saving
validates and atomically replaces the whole listener set, including deletions.
If another change occurred since loading, reload before saving; reloading
discards unsaved edits. Use HTTPS when accessing the dashboard over a network.
The listener list, listener health, and request history refresh every
eight seconds while their respective pages are open.

## Listener management

The management API lives under `/api` and requires
`Authorization: Bearer <token>` (except `/api/health`). It supports:

- `GET /api/blockchains`, `GET /api/listeners`
- `GET /api/metrics` for process event-loop and RPC HTTP timing metrics
- `POST /api/listeners`, `GET|PUT|DELETE /api/listeners/:id`
- `POST /api/listeners/:id/enabled`
- `POST /api/listeners/:id/endpoints`,
  `PUT|DELETE /api/listeners/:id/endpoints/:endpointId`
- `POST /api/listeners/:id/endpoints/:endpointId/test`
- `GET /api/listeners/:id/health` and `/monitoring`
- `GET|POST /api/listeners/export` and `/import`
- `GET|PUT /api/listener-config` for the dashboard's unredacted JSON editor
  (responses are marked `Cache-Control: no-store`)

Listener PUTs and import operations replace listener and endpoint
configuration atomically. Disabled listeners can be saved incomplete. An
enabled listener's quorum must be greater than half of all enabled endpoints
and no greater than their number (for five endpoints, 3, 4, or 5). Failed,
invalid, and timed-out responses never lower this threshold.

The SQLite migration removes legacy endpoint roles without changing listeners,
endpoint enabled states, quorums, or credentials. Existing enabled listeners
whose quorum is no longer valid are flagged in the dashboard and in the
`quorumValid` API field; their RPC calls fail closed until the configuration is
corrected. Other listeners remain manageable.

Exports use version 2 and omit credentials. Version 1 imports explicitly remove
legacy endpoint roles; imports with an invalid active quorum are rejected.
Import preserves saved credentials when listener and endpoint IDs match. If an
export indicates that credentials exist but no matching saved credentials are
available, import is rejected rather than silently removing authentication;
provide credentials in the import or configure the endpoint separately.
Editing a saved credential leaves it in place when its field is blank;
selecting “None” removes it.

### Developer Playground

Set `developerMode: true` in `quorumgate.json` to enable the developer-only
Playground. The dashboard then shows two menu items under **Developer**, and
the authenticated `/api/developer/playground/*` routes are registered only while
developer mode is enabled. The playground is excluded from production
verification monitoring and uses its own bounded upstream concurrency.

- **Playground runs** (`/developer/playground`) sends requests directly to the
  selected providers and compares their answers.
- **Production tests** (`/developer/production`) sends requests through the
  listener's production path.

Both show one compact row per method or operation; selecting its name opens a
side panel to edit the request for the next run. **Analyze** opens the run
alongside the operation list, without leaving the page. Its header names the run type, listener, start time,
providers, quorum and run id. For each request in the run it shows **Responses**,
**Request**, **Consensus** and, for direct comparisons, **Differences**. A
production run lists the response returned to the client and the body each
provider sent; providers that failed, or had not answered when the request
finished, have none. Responses keep their exact numeric text, and bodies omitted
because of response size limits or a contained provider credential are marked.
The 20 most recent runs, including their response bodies, are stored in this
browser's IndexedDB and can be removed with **Clear**. The **Export** menu
provides results with full responses or a compact analysis.

The playground has one comparison execution mode. It sends the exact request once
to each selected provider, preserves raw responses, and validates and normalizes
them using the production handler. BSC compares successful JSON-RPC `result`
responses. Ergo compares successful REST responses and HTTP 404 responses
using their status and JSON content. Other provider errors remain visible but
are excluded from comparisons.
Unlike normal production execution, it waits for every selected provider rather
than stopping when a verification decision can be made. This comparison is
isolated from production history, health and performance statistics.

The BSC catalogue covers current chain and network identifiers, block height,
sync status, latest account and contract state, a latest WBNB `symbol()` call,
gas estimation and gas price, historical blocks, transactions and receipts,
recent logs, and negative lookup cases. The exploratory `eth_call`,
`eth_estimateGas`, `eth_gasPrice`, `eth_getBlockReceipts` and `net_version`
cases are not enabled for production and display "Not implemented" for
consensus. After comparison, the playground evaluates production-supported
requests with their production consensus strategy, including valid JSON-RPC
errors as production does. The evaluation quorum defaults to the listener's
configured quorum when valid for the selected providers, otherwise to their
strict majority. Change it in Advanced settings to reevaluate the collected
responses without another RPC request. Consensus rejection does not change the
comparison result, and remaining differences are still shown when consensus is
accepted.
During comparison and production test runs, completed test cases appear
individually as results become available; the final response still contains the
complete batch.

Production tests exercise the configured listener using its enabled providers and
configured quorum, rather than the Playground's provider selection or evaluation
quorum. Ergo production tests use the REST listener and are recorded in normal
production monitoring. Only quorum-verified Ergo operations can be tested;
transaction submission is never included. The `x-quorumgate-verification`
response header identifies accepted and rejected Ergo quorum decisions,
including quorum-verified HTTP 404 responses.

REST monitoring records include the incoming path and attempted upstream URLs,
independently of diagnostics, although the history page does not display them.
Sensitive components are redacted:
listener slugs, provider hostnames and base paths, string path parameters,
provider query values, and any request parameter matching known credentials.
Redirect targets are redacted; requests not attempted have no upstream URL.

For Ergo `GET /info`, Quorum-Relative Minimum waits for all providers, finds
the quorum-th highest reported height, and selects the lowest height no more
than two blocks behind it. This conservative policy preserves slightly lagging
providers while reducing the influence of severely lagging providers. Two
blocks correspond to approximately four minutes of expected Ergo block
production; this is an initial operational policy, not a statistically derived
threshold. The returned body is the selected provider's unchanged response.
Height-based selection does not establish agreement on block identity,
guarantee indexed transaction availability, or verify other response fields.
The response includes
`x-quorumgate-verification-scope: fullHeight-selection`.

For Ergo `POST /blockchain/transaction/byAddress`, an explicit `limit=0`
selects a transaction count after all providers finish or time out. Responses
must have an empty `items` array, a non-negative safe-integer `total`, and a
quorum agreeing on status and every other field. Within that group, counts
above the quorum-th highest count plus 100 are excluded; a quorum must remain,
and the highest eligible count is returned unchanged. The 100-item tolerance
reflects Rosen's scanner page size, not a proof of transaction availability.
The selected total is not independently verified, and coordinated or modest
over-reporting remains possible.

With an omitted limit (defaulting to 5) or explicit `limit>0`, the same
operation requires structural agreement except for the top-level `total`;
nested totals, transaction contents, ordering, and status still matter.
Numbers are compared losslessly and the selected provider's original response
is returned. Verification-scope headers distinguish count selection and page
comparison from full structural agreement.

Discovery keeps the configured historical reference for block and transaction
cases separate from a recent logs reference, initially about ten blocks behind
the current height. It searches up to five earlier blocks for a matching log and
verifies an empty-topic query; cases needing unavailable data remain unavailable.
The nonexistent-block-number case uses the discovered current height plus
1,000,000 blocks and stays fixed until requests are regenerated through discovery.
Run discovery again to explicitly refresh the recent reference. Discovery also
refreshes the historical reference in the usual way (or uses the supplied
historical height override).

Useful settings are `playgroundReferenceHeightOffset` (default 300),
`playgroundMaxResponseBytes`, `playgroundMaxConcurrency`, and
`playgroundMaxRetainedBytes`. Reference discovery and execution require explicit
provider selection. BSC test definitions live in
`libs/blockchain-bsc/src/lib/bsc-playground.ts`; add another test by adding a
declarative catalogue entry. Ergo REST requests use the shared operation catalogue.
Discovery supplies a reference height and header ID and attempts to obtain sample
transaction, box, token and address data. Cases with missing examples still run
with placeholders and may need editing. For `checkBytes`, discovery serializes
an available signed mempool transaction and verifies its transaction ID; if no
usable transaction is available, the request needs a valid byte string supplied
manually. Mempool state can change before the check runs. A discovered header can
belong to a fork; discovery does not verify the selected chain. A provider must have extra
indexing enabled for indexed operations; request input and node availability can
still affect results.
Exported fixtures use schema version 3 and contain
raw provider response strings, request metadata, discovery metadata, durations,
HTTP statuses and incomplete-response indicators. Provider credentials and URLs
are not included. Exports also include the current consensus evaluation and
the available per-quorum decisions.
Production test details and analysis exports include provider statuses and
agreement groups from the actual production request, even without a separate
Playground comparison. Test results and full-response exports also include
provider response bodies (`providerResponses`), within the Playground size
limits; the compact analysis does not. They are not written to listener history,
where request diagnostics remain controlled by the listener's diagnostic
response setting.

The BSC listener URL is `/rpc/<slug>` and the Ergo listener URL is
`/rest/<slug>` on the same HTTP port as the management API. For example, an
Ergo listener with slug `ergo` exposes `/rest/ergo/info`. The previous
`/ergo/<slug>` route is no longer supported; update client URLs accordingly.
`GET /api/metrics` reports process-lifetime event-loop utilization, sampled
event-loop delay (20 ms resolution), RPC HTTP request counts and durations, and
monitoring fields including in-memory eviction and persistence queue metrics.
HTTP duration is measured by Fastify
through its response completion hook, not until the client receives the bytes.
Upstream metrics include current active and queued requests, queue capacity,
rejections and cancellations, average and maximum queue wait (including
cancelled queued attempts), and process-lifetime slot utilization. These
measurements do not change the configured concurrency limits.
The production semaphore is global across listeners and protocols; its queue
holds at most four times the configured concurrent-upstream limit. A full
queue rejects new attempts rather than dispatching them. Slow providers and
strategies that wait for every provider can therefore delay unrelated requests.
Cancelled REST reads release their queued or active work. Use the upstream
queue and utilization metrics together with provider latency and client retry
rates to diagnose sustained overload before changing limits.
History `durationMs` measures an individual verification entry and excludes
request parsing before entry processing, diagnostics creation and persistence,
and response transmission. Batch entries have independent verification times;
the HTTP metric covers the entire request instead.
Individual JSON-RPC requests and batches are supported. `maxBatchSize` limits
the number of entries in a batch; empty or oversized batches are rejected.
Entries are verified independently and share the listener deadline and global
upstream concurrency limit. Notifications are processed without a response;
notification-only batches receive HTTP 204.
The BSC handler is selected by the listener's
`blockchain` identifier; endpoint selection and request parameters are never
rewritten. Its approved methods are:

`eth_blockNumber`, `eth_chainId`, `eth_getBalance`, `eth_getBlockByHash`,
`eth_getBlockByNumber`, `eth_getBlockTransactionCountByHash`,
`eth_getBlockTransactionCountByNumber`, `eth_getCode`, `eth_getLogs`,
`eth_getStorageAt`,
`eth_getTransactionByBlockHashAndIndex`,
`eth_getTransactionByBlockNumberAndIndex`, `eth_getTransactionByHash`,
`eth_getTransactionCount`, `eth_getTransactionReceipt`, and `eth_syncing`.

For `eth_getBalance`, `eth_getTransactionCount`, `eth_getCode`, and
`eth_getStorageAt`, only the `latest` state tag (or an omitted optional tag)
is accepted; historical, pending, and block-object selectors are rejected
without rewriting. Pending block and log queries are also rejected. Historical
block, transaction, receipt, and log queries remain supported.

All enabled endpoints are eligible to receive the same incoming request. The
global upstream concurrency limit is shared fairly across concurrent RPC
requests; excess endpoints wait for a slot. One overall listener timeout
includes time spent waiting. Except for BSC `eth_blockNumber`, valid responses are normalized using the blockchain handler's rules and grouped
by structural equality. When a group reaches quorum, the response from the
lexicographically smallest endpoint ID in that group is returned unmodified.
After a group reaches quorum, outstanding work is cancelled unless it could
still yield a lower-ID response for deterministic selection. Work is also
cancelled when no group can possibly reach quorum. If no group reaches quorum,
a JSON-RPC verification error is returned.
Monitoring records each group's size and endpoint names, and distinguishes
successful responses, invalid responses, rate limits, HTTP errors, transport failures,
timeouts, cancellation and work not dispatched. Group sizes describe responses
actually received, not cancelled work. Disagreements count valid responses
outside the largest group, even when no quorum is reached; ties are broken
deterministically by endpoint ID. Disagreement does not establish that an endpoint is incorrect.
New failure records include bounded, credential-redacted endpoint reasons even
when payload diagnostics are disabled. History separates gateway queue
rejections and insufficient valid responses from provider disagreements, and
labels REST HTTP status codes separately from JSON-RPC error codes. Older
records may not contain enough information to determine whether a provider was
contacted.
For BSC `eth_blockNumber`, the handler waits for all endpoints or the deadline,
then selects the quorum-th highest valid hexadecimal height. It returns an
original response for that height, breaking ties by endpoint ID. Errors and
malformed heights do not vote, and the configured quorum is never reduced.
History records the strategy, valid vote count, decision, reported heights,
selected height and number of endpoints at or above it. Exact-response groups
remain separate from height support; different heights are not disagreements.
Height support does not establish agreement on block contents or canonical
identity. Subsequent block requests still use strict equality.
For BSC `eth_getBlockByNumber` and `eth_getBlockByHash`, the handler excludes
the exact `result.size` field from comparison before grouping: upstream
providers have been observed to report different `size` values (from a single
byte to hundreds of thousands of bytes) for the same historical block,
regardless of whether full transactions or only transaction hashes were
requested. `size` is provider-computed encoding metadata, not part of a
block's canonical identity, so it is dropped only from the normalized
comparison copy before grouping; every other field, including nested
properties also named `size` (for example on individual transactions), is
still compared with strict equality. The upstream response returned to the
caller is never modified and still contains the selected provider's original
`size` value. This exclusion is
**not quorum-verified**: the returned block's reported size reflects only the
single provider whose response was selected, not agreement across endpoints.
Legacy SQLite history and diagnostics are not included in live monitoring
responses. Protect management access and the database as usual. Listener
diagnostic settings determine whether new request and response diagnostics are
collected for successful and failed requests. JSON payloads can contain sensitive
data: protect management access and the database. Payloads that may contain
endpoint credentials or authorization headers are omitted.

### Monitoring retention and historical queries

In-memory history is bounded by the store limits above. The persistence queue
is separately bounded to 10,000 events and 16 MiB of serialized data; when
full, new persistence entries are dropped and logged without affecting RPC
verification or the in-memory window. `/api/metrics` exposes `pending`,
`pendingBytes`, `persistenceDropped`, `persistenceFailures`, `storageBytes`,
and `storageOverBudget` in its
monitoring section. Failed flushes retain the queue for retry. An abrupt
shutdown can lose pending data; a failed graceful-shutdown flush is logged.

SQLite snapshots are limited by `monitoringRetention` and
`monitoringMaxRecords`; diagnostics use `diagnosticRetentionDays`,
`diagnosticMaxRecords`, and `diagnosticMaxBytes`, independently of history.
Diagnostics that fit the byte limit retain JSON payloads; larger diagnostics
are compacted and omit payloads. Rejected structural quorum requests also retain
a bounded, group-balanced comparison of normalized responses when safe to do
so, even when large responses are omitted. The history view identifies the
providers and indicates truncation per group. Sensitive responses are excluded.
Older compacted records cannot be recovered.
Rollups use the configured hourly and daily retention periods. Maintenance runs
in bounded batches at the 30-second flush interval, even when idle. Under
`monitoringStorageBudgetBytes` pressure, the oldest monitoring data is evicted
and aggregate queries report an eviction watermark. The budget counts active
SQLite pages belonging to monitoring tables and indexes, not configuration,
freelist pages, WAL, or filesystem overhead. Eviction may take multiple flushes,
and an unrealistically small budget can be below the minimum schema size;
over-budget conditions are logged. SQLite may retain free pages for reuse rather
than immediately shrink the database file.

These policies do not shorten the bounded in-memory window. Monitoring data in
the legacy `verification_history` schema is maintained and cleared but is not
included in the new historical query results or backfilled into rollups before
retention deletes it. The legacy
`performanceRetentionLimit` and `monitoringQueueSize` settings do not override
the current fixed in-memory and persistence queue limits.
`performanceMonitoringEnabled: false` disables new persisted rollups; live
samples remain available within the in-memory window.

The authenticated management API lists available request diagnostics at
`GET /api/listeners/:id/diagnostics` and retrieves them at
`GET /api/listeners/:id/history/:recordId/diagnostics`. Performance pages can
group retained samples into recent, hourly, or daily buckets. Historical
hourly and daily queries include the entire first bucket intersecting `since`,
and return no percentiles or raw samples because rollups cannot reconstruct
them. Recent time-range queries use individual snapshots and are limited to
10,000 persisted records; narrow the range if the limit is exceeded.
`GET /api/listeners/:id/monitoring?before=<id>` pages through history, 100
records at a time. The history screen uses
`GET /api/listeners/:id/history`, returning `records` and a nullable
`nextCursor`; pass that cursor as `before` to retrieve older records. Optional
`outcome` (`success`, `failed`, or `rejected`), exact `method`, and inclusive
ISO-8601 `since` and `until` filters apply across pending and retained SQLite
history. Records are ordered by descending record ID. The screen keeps a
bounded window of records; return to latest to revisit newer records. Playground
traffic is not included.
The history page's Clear history action, or authenticated
`DELETE /api/listeners/:id/history`, removes all retained history and request
diagnostics for that listener, regardless of active filters. Provider health
and historical performance rollups are retained; recent performance samples
derived from the deleted history are removed.

RPC requests update in-memory history, provider health, diagnostics, counters,
and performance samples. Listener configuration is still persisted separately.
To clear pending, in-memory, and persisted monitoring without deleting
configuration, use the authenticated `DELETE /api/monitoring` endpoint. If
the database clear fails, the endpoint fails and retains the in-memory and
pending data for a later retry.

State-changing methods, unsupported methods, malformed responses and mismatched JSON-RPC IDs are rejected or excluded from
agreement. Responses are compared structurally: object key ordering is ignored,
array ordering and all values are preserved. Numeric JSON values are accepted
only when they are safe integers. No fields or block references are rewritten
in the upstream response itself or in the response returned to the caller;
only the in-memory comparison copy used for grouping is affected by a
handler's normalization rules (currently BSC's `result.size` exclusion, see
above), and no response is cached. Other latest-state methods are compared exactly, so
concurrent head changes can cause a conservative quorum failure.

## Network and storage security

By default, upstream requests to private, loopback, link-local, reserved and
documentation address ranges are blocked. To permit locally operated nodes,
an administrator must explicitly set
`managementApi.allowPrivateUpstreams` to `true`. DNS results are checked and
the selected validated address is pinned for the connection; each redirect is
resolved and checked again. Redirects are limited to three hops, and
credentials are not forwarded across origins.

The bearer token and optional upstream credentials are stored in plaintext in
the JSON configuration and SQLite database. Restrict filesystem access and
protect backups. The built-in listener is plain HTTP; use a trusted TLS
terminator and network controls when exposing the dashboard or API beyond
localhost. Avoid exposing the management API to untrusted networks.

Quorum agreement is not a cryptographic proof of correctness. A compromised
set of sufficiently many agreeing endpoints can return the same incorrect
result. QuorumGate does not lower thresholds, bypass verification, cache results,
or guarantee chain finality. The initial
automated tests use simulated upstreams; live public-provider compatibility has
not been tested.

## Build, tests and lint

```sh
npx nx run-many -t build -p gateway dashboard --parallel=1
npx nx run-many -t test -p gateway core blockchain blockchain-bsc shared-types dashboard --parallel=1
npx nx run-many -t lint -p gateway core blockchain blockchain-bsc shared-types dashboard --parallel=1
npx prettier --check .
```

Production serves the compiled dashboard from Fastify on the same port:

```sh
npx nx run-many -t build -p gateway dashboard --parallel=1
NODE_ENV=production node dist/apps/gateway/main.js --config ./quorumgate.json
```

To build and run the standalone production dashboard:

```sh
npx nx build dashboard --configuration=production
sh scripts/run-dashboard-prod.sh
```

The dashboard's Nx `build` target first compiles Angular via `build-browser`,
then copies `server.cjs`, `package.json`, and `LICENSE` into
`dist/apps/dashboard`, alongside `browser/`. The output is ready for startup
and `npm pack ./dist/apps/dashboard` without manual copying or a separate
packaging step. Production startup runs the compiled server without hot
reloading or file watching.

## npm packages

The gateway and dashboard can also be distributed and run independently as
`@pebblerye/quorum-gate` and `@pebblerye/quorum-gate-dashboard`. Build both
publishable directories from the workspace:

```sh
npm ci
npm run build:packages
npm pack --dry-run ./dist/apps/gateway
npm pack --dry-run ./dist/apps/dashboard
npm publish ./dist/apps/gateway --access public
npm publish ./dist/apps/dashboard --access public
```

Publishing requires access to the `@pebblerye` npm scope. Bump the versions in
the two application package manifests before publishing a new release. These
packages contain built output; do not publish the source directories directly.

After installing the packages, run their commands in separate terminals:

```sh
npm install -g @pebblerye/quorum-gate @pebblerye/quorum-gate-dashboard
export QUORUMGATE_API_TOKEN="<a high-entropy token of at least 32 characters>"
quorum-gate --config ./quorumgate.json
quorum-gate-dashboard
```

The gateway can also start without `--config`, using `./quorumgate.json` if
present or its defaults otherwise. The standalone dashboard reads
`./quorumgate-dashboard.json` if present or uses its defaults otherwise; use
`quorum-gate-dashboard --config ./dashboard.json` to select another file. Its
configuration supports `host`, `port`, and `gatewayUrl` (an HTTP(S) origin).
The dashboard does not provide TLS or its own authentication; protect it and
the gateway with appropriate network controls and a TLS terminator when
exposed remotely.
The standalone gateway does not require the dashboard package and serves only
its API when the workspace-built dashboard assets are absent.

For an isolated synthetic large-block verification benchmark, run:

```sh
npx esbuild scripts/benchmark-verification.ts --bundle --platform=node --format=cjs \
  --external:jsonc-parser --tsconfig=tsconfig.base.json --outfile="${TMPDIR:-/tmp}/quorumgate-benchmark.cjs"
NODE_PATH="$PWD/node_modules" node "${TMPDIR:-/tmp}/quorumgate-benchmark.cjs" --reuse
```

Omit `--reuse` to time the original text-normalization path. Both modes also
compare complete quorum decisions from the two paths for agreement, mixed
agreement, and rejection. This benchmark uses synthetic data and does not
measure HTTP, SQLite, or a running watcher's throughput.

See [SECURITY.md](./SECURITY.md) for private vulnerability reporting.
