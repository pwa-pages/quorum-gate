# Security policy

Report suspected vulnerabilities privately through the repository's GitHub
security advisory reporting feature. Do not include sensitive details in public
issues.

QuorumGate is an early implementation and should not be treated as a full-node
or light-client security boundary. Its quorum is based on independent RPC
responses, not cryptographic proofs. Protect the management token, SQLite
database, configuration file, and backups. Upstream authentication values are
stored in plaintext.

The management API is disabled until a bearer token is configured. Configure a
random token with at least 32 characters and keep the API on a trusted network.
Private upstream addresses are blocked unless an administrator explicitly
enables `managementApi.allowPrivateUpstreams`. The gateway binds to localhost
by default and does not provide TLS; use trusted transport security before
exposing it remotely.

For BSC `eth_getBlockByNumber` and `eth_getBlockByHash`, the `result.size`
field is excluded from quorum comparison because upstream providers return
inconsistent, provider-computed values for it even for an otherwise identical
block. Treat a returned block's `size` as unverified, provider-supplied
metadata: it reflects only the single provider whose response was selected,
not agreement across endpoints. Every other field of the response, including
the block's hash, parent hash, state root, timestamp, and transactions, is
still quorum-verified with strict equality.

See [README.md](./README.md) for implemented safeguards, supported methods, and
known limitations.
