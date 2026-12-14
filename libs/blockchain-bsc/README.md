# blockchain-bsc

The BSC JSON-RPC handler, implementing the shared blockchain contracts.

## Normalization rules

### `result.size` exclusion for block methods

Live testing has shown that BSC RPC providers can report different
`result.size` values for the same historical block, even when the rest of the
normalized response is identical. Observed discrepancies range from a single
byte to hundreds of thousands of bytes, and persist whether full transaction
objects or only transaction hashes are requested via the block's boolean
parameter. `size` is derived, provider-computed encoding metadata rather than
part of a block's canonical identity, so `BscRpcHandler.normalizationRules`
returns an exact-path rule — `$.result.size` — for `eth_getBlockByNumber` and
`eth_getBlockByHash` only.

The rule is applied through the existing generic `JsonNormalizationRule`
mechanism in [`@quorum-gate/core`](../core/README.md); no BSC-specific logic
exists in the normalization engine or consensus strategy. It removes the
`size` property only from the normalized copy used for quorum comparison:

- The upstream response forwarded to the caller, and the response persisted to
  history, are never modified and still contain each provider's original
  `size` value.
- The rule targets the exact JSON path `result.size` and does not recurse;
  properties named `size` nested elsewhere (for example on an individual
  transaction object) are still compared with strict equality.
- Every other property of the block — hash, parent hash, state root,
  timestamp, transactions (contents, hashes and order), and so on — remains
  subject to strict equality; no numeric tolerance is introduced.
- Null block results (block not found) and JSON-RPC error responses are
  handled safely: the shared normalization engine (`modifyJsonPath` in
  `@quorum-gate/core`) treats a removal rule whose path does not resolve to an
  existing, structurally compatible location as a no-op instead of throwing,
  so these responses normalize and compare exactly as before.
- Existing response validation (`validateResponse`) is unaffected and still
  runs before normalization; this rule cannot be used to bypass validation of
  malformed responses.

When response diagnostics are enabled, the gateway records which JSON paths
were excluded by normalization (`excludedPaths` in `VerificationDiagnostics`)
alongside each endpoint's preserved original response, so an intentionally
excluded `size` discrepancy can be distinguished from an actual response
disagreement.

#### Security note

The `size` returned for a BSC block is provider-supplied metadata and is
**not quorum-verified**. See [SECURITY.md](../../SECURITY.md) for the
project-wide security model.

#### Rosen Bridge scanner compatibility

The project's documentation requests checking the
[rosen-bridge/scanner](https://github.com/rosen-bridge/scanner) project,
which consumes EVM-compatible chains such as BSC, for any dependency on block
`size`. Its EVM network connector
(`packages/scanners/evm-scanner/lib/evmRpcNetwork.ts`) only reads `hash`,
`number` (height), `parentHash`, `timestamp`, and the transaction
count/list (`block.length` / `block.prefetchedTransactions`) from the block
object returned by `ethers`'s `JsonRpcProvider.getBlock`; it does not read or
depend on `size`. This finding is based on the public source as of this
writing and should be re-verified against the version actually deployed, but
no reliance on `size` was found.

## Running unit tests

Run `nx test blockchain-bsc` to execute the unit tests via [Jest](https://jestjs.io).
