# QuorumGate Gateway

QuorumGate is a self-hosted JSON-RPC gateway that compares responses from
multiple upstream providers and returns a response when the configured quorum
agrees. It currently supports selected read-only BSC methods.

**Beta:** This software is under active development; behavior and configuration
may change between releases.

## Features

- Independent listeners with configurable providers, quorum, and timeouts.
- JSON-RPC requests and batches, with bounded request and response sizes.
- Authenticated management API, monitoring history, and failure diagnostics.
- SQLite persistence with configurable retention.

QuorumGate provides **RPC quorum verification, not independent blockchain
validation**. It is not a full node or a cryptographically verified light
client. Agreeing providers can still return the same incorrect result; quorum
does not guarantee chain finality.

## Requirements and installation

Use Node.js 24.15 or later in the 24.x line and npm. The gateway uses Node's
built-in SQLite API.

```sh
npm install -g @pebblerye/quorum-gate@beta
```

The optional [dashboard package](https://www.npmjs.com/package/@pebblerye/quorum-gate-dashboard)
provides a browser interface for configuring and monitoring the gateway. The
gateway works independently of it.

## Start the gateway

Set a high-entropy management token of at least 32 characters and start the
gateway:

```sh
export QUORUMGATE_API_TOKEN="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64url"))')"
quorum-gate
```

The gateway listens on `http://localhost:8080` by default. It reads
`./quorumgate.json` if present, or uses defaults if the file is absent. To use
a different file, run `quorum-gate --config ./quorumgate.json`. Relative
database paths are resolved relative to the selected configuration file.

The configured `databasePath` stores permanent listener and provider
configuration. The gateway derives a separate monitoring database beside it
by appending `.monitoring.sqlite` (for example,
`./data/quorumgate.sqlite.monitoring.sqlite`). Configuration and monitoring
schemas use independent SQLite `user_version` values, both starting at version
1.

On the first upgrade from a beta database, the gateway validates every saved
listener configuration and creates a SQLite backup at
`<databasePath>.pre-schema-v1.bak` before adoption. It preserves listener and
provider configuration exactly, removes obsolete migration metadata, and
intentionally discards historical monitoring data rather than converting it.
If validation or adoption fails, startup stops; adoption is transactional and
can be retried. Future configuration schema changes use forward-only
transactional migrations; startup refuses a configuration database newer than
the running gateway. Monitoring history is disposable and its database is
reset, with an explicit warning, if its schema is incompatible.

Monitoring database work runs in a dedicated worker thread. Events are buffered
in memory and normally flushed every 30 seconds and on graceful shutdown. If
the worker exits unexpectedly or stops responding, the gateway logs the error
and continues serving RPC requests without restarting the worker. Monitoring
database queries fail until the gateway is restarted; the bounded pending queue
can eventually drop events. A batch that was not acknowledged may or may not
have reached the database and is not automatically replayed.

For example, `quorumgate.json` can contain:

```json
{
  "host": "localhost",
  "port": 8080,
  "databasePath": "./data/quorumgate.sqlite",
  "managementApi": {
    "allowPrivateUpstreams": false
  }
}
```

`QUORUMGATE_API_TOKEN` overrides `managementApi.bearerToken` in the
configuration file. Without a token, management requests return HTTP 503.
Use the dashboard or authenticated management API to create a listener and
configure its BSC providers. An enabled listener's quorum must be greater than
half of its enabled providers and no greater than their number.

Once a listener is enabled, send supported JSON-RPC requests to its slug:

```sh
curl http://localhost:8080/rpc/my-listener \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}'
```

Replace `my-listener` with the configured listener slug. The management API
uses the token as a bearer credential; `/api/health` is unauthenticated.

## Security and limitations

- Use independently operated providers where practical; quorum agreement is
  only as trustworthy as the participating providers.
- The server uses plain HTTP. Keep the management API off untrusted networks
  and use network controls and a trusted TLS terminator for remote access.
- The configuration and SQLite database can contain plaintext credentials.
  Restrict access to them and their backups.
- Private upstream addresses are blocked by default. Enable
  `managementApi.allowPrivateUpstreams` only when needed and trusted.
- Monitoring and diagnostics are bounded and retained according to their
  configured limits; diagnostic response collection is a per-listener option
  and is disabled by default.

See the [GitHub repository](https://github.com/pwa-pages/quorum-gate) for the
supported RPC methods, configuration reference, retention details, and
security guidance.

## License

MIT. See the [license](https://github.com/pwa-pages/quorum-gate/blob/main/LICENSE).
