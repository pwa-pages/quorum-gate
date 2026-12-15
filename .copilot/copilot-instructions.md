# QuorumGate — Copilot Instructions

## Principles

- Prioritize correctness, security, simplicity and maintainability.
- Prefer correctness over availability.
- Keep resource consumption and external dependencies minimal.
- Do not introduce functionality beyond the requested scope.
- QuorumGate is a quorum-based RPC verification gateway, not a blockchain node or cryptographic proof verification system.

## Architecture

- Respect existing Nx project boundaries.
- Keep core consensus logic independent of transport, persistence, monitoring and application infrastructure.
- Place blockchain-specific behaviour in dedicated blockchain libraries.
- Keep the application composition root focused on wiring components.
- Do not pass database connections, semaphores or other infrastructure through unrelated business logic.
- Keep responsibilities cohesive and dependencies explicit.

## Code quality

- Prefer simple, readable and cohesive implementations.
- Aim for files below 300 lines where practical; review files exceeding 500 lines.
- Do not split cohesive functionality solely to satisfy line-count targets.
- Avoid excessive fragmentation, unnecessary abstractions and speculative extensibility.
- Remove superseded implementations instead of maintaining parallel execution paths.
- Maintain strict TypeScript and ESLint compliance.
- Do not suppress errors or weaken validation to make builds pass.
- Prefer existing dependencies and native platform functionality.
- Obtain approval before introducing new dependencies.

## Consensus invariants

- Each enabled endpoint has exactly one equal vote.
- Quorum is a strict majority of all enabled endpoints.
- Failures, timeouts and cancellations must never reduce the required quorum.
- Invalid responses must not contribute votes.
- Consensus failure must fail closed.
- Never fabricate successful responses or silently fall back to a single provider.
- Return an original, unmodified response selected deterministically from the applicable winning group.
- Normalize copies exclusively for comparison.
- Preserve array ordering, value types and missing versus null properties.
- Normalization exceptions must be narrowly scoped, justified, documented and tested.
- Preserve blockchain-specific consensus semantics.
- Never change consensus behaviour as a side effect of unrelated work.

## RPC and security

- Treat incoming requests and upstream responses as untrusted.
- Preserve strict JSON parsing, duplicate-key rejection and numeric precision validation.
- Preserve exact JSON-RPC request-response correlation, including batches.
- Enforce request sizes, response sizes, concurrency limits and timeouts.
- Preserve read-only RPC method restrictions and management authentication.
- Keep developer functionality disabled by default.
- Never expose credentials or authentication tokens in logs or diagnostics.
- Do not introduce caching, automatic retries, provider weighting or dynamic quorum reduction without approval.

## Monitoring

- Preserve the memory-first monitoring architecture.
- Keep memory usage, queues and diagnostics bounded.
- Persist monitoring periodically in batches, not per RPC request.
- Prevent duplicate persistence and double counting.
- Preserve startup restoration, graceful shutdown, historical queries and retention.
- Never persist full successful RPC response bodies.
- Monitoring failures must not compromise RPC correctness.
- Do not reintroduce obsolete monitoring persistence implementations.

## Database

- Use native node:sqlite without additional migration frameworks.
- Maintain separate permanent configuration and disposable monitoring databases.
- Track independent schema versions using PRAGMA user_version.
- Review schema versions whenever persisted structures or stored data formats change.
- Increase the corresponding version when a database update is required.
- Configuration migrations must be forward-only, transactional and preserve user configuration.
- Back up existing configuration before migration.
- Never modify previously released configuration migrations.
- Never automatically reset permanent configuration.
- Incompatible monitoring schemas may be recreated; log and document the reset.
- Preserve monitoring history when a compatible migration is straightforward.
- Reject unsupported newer schema versions.
- Abort startup safely when configuration migration fails.
- Maintain automated migration and compatibility tests.
- Database schema versions are independent of npm versions.

## Testing and validation

- Test behaviour and invariants rather than implementation details.
- Add regression tests for bug fixes and security-critical changes.
- Do not remove or weaken tests to conceal failures.
- Run applicable tests, type checking, strict linting and production builds.
- Never bypass release quality gates.
- Report actual validation results, including interrupted or blocked commands.

## Packaging and documentation

- Preserve independent gateway and dashboard npm packages.
- Production execution must not depend on Nx development servers or hot reload.
- Preserve trusted publishing, staged approval and npm provenance.
- Do not publish packages or create release tags without explicit approval.
- Keep documentation consistent with actual implementation.
- Document consensus limitations, normalization exceptions and database compatibility changes.
- Never claim cryptographic verification or professional security auditing without justification.

## Working practices

- Inspect existing implementations and production call sites before making substantial changes.
- Propose significant architectural or security-sensitive changes before implementation unless explicitly authorized.
- Preserve existing user changes and unrelated functionality.
- Avoid unrelated refactoring and unnecessary compatibility layers.
- Do not perform destructive Git or configuration operations without approval.
- Report important decisions, removed functionality, validation results and unresolved issues.
- Explicitly report changes affecting consensus or database compatibility.
- Never claim work is complete when required implementation or validation remains unfinished.

QuorumGate should become simpler, more reliable and easier to maintain as it evolves.
