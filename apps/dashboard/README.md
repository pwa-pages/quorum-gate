# QuorumGate Dashboard

The QuorumGate Dashboard is a browser-based management interface for the
separately installed [QuorumGate Gateway](https://www.npmjs.com/package/@pebblerye/quorum-gate).
It serves the dashboard and proxies management API requests to the gateway.

**Beta:** This software is under active development; behavior and configuration
may change between releases.

## Features

- Configure BSC listeners, upstream providers, quorum, and timeouts.
- View listener health, verification history, and available failure diagnostics.
- Inspect monitoring and performance data and manage configuration.

The gateway provides RPC quorum verification, **not independent blockchain
validation**. Agreement between providers is not a cryptographic proof of
correctness or a guarantee of chain finality.

## Requirements and installation

Use Node.js 24.15 or later in the 24.x line and npm. Install both packages:

```sh
npm install -g @pebblerye/quorum-gate@beta @pebblerye/quorum-gate-dashboard@beta
```

The dashboard requires a running gateway. The gateway can also be used without
the dashboard.

## Get started

Start the gateway in one terminal with a high-entropy management token of at
least 32 characters:

```sh
export QUORUMGATE_API_TOKEN="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64url"))')"
quorum-gate
```

In another terminal, start the dashboard:

```sh
quorum-gate-dashboard
```

Open [http://127.0.0.1:4200](http://127.0.0.1:4200), enter the same management
token, and configure a listener and its providers. The dashboard uses the
gateway management API; RPC clients should connect directly to the gateway's
`/rpc/<listener-slug>` endpoint, not the dashboard.

The standalone dashboard reads `./quorumgate-dashboard.json` when present and
uses the defaults below when the file is absent. To use a different file, start
it with `--config`:

```sh
quorum-gate-dashboard --config ./dashboard.json
```

For example, `quorumgate-dashboard.json` can contain:

```json
{
  "host": "127.0.0.1",
  "port": 4200,
  "gatewayUrl": "http://localhost:8080"
}
```

`gatewayUrl` must be an HTTP(S) origin without credentials, a path, query, or
fragment. The Angular development server uses its configured proxy and does
not load the standalone dashboard configuration file.

## Security and limitations

The dashboard server does not provide TLS or its own authentication. The
gateway authenticates management requests with the configured bearer token,
which the dashboard stores in tab-scoped session storage. Protect access to
the dashboard and management API with appropriate network controls and a
trusted TLS terminator when accessing them remotely. Gateway configuration and
database files may contain plaintext credentials; protect those files and
backups.

Only selected BSC methods are supported. Monitoring and failure diagnostics
are subject to gateway settings and retention limits.

See the [GitHub repository](https://github.com/pwa-pages/quorum-gate) for
gateway configuration, supported methods, security guidance, and complete
documentation.

## License

MIT. See the [license](https://github.com/pwa-pages/quorum-gate/blob/main/LICENSE).
