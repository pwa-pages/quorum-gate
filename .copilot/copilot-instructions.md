# QuorumGate — Copilot Instructions

## Principles

- Prioritize correctness, security, simplicity and maintainability.
- Prefer correctness over availability.
- Keep resource consumption and external dependencies minimal.
- Do not introduce functionality beyond the requested scope.
- Optimize code for human comprehension, independent review and long-term maintenance.
- QuorumGate is a quorum-based RPC verification gateway, not a blockchain node or cryptographic proof verification system.

## Architecture

- Respect existing Nx project boundaries.
- Keep core consensus logic independent of transport, persistence, monitoring and application infrastructure.
- Place blockchain-specific behaviour in dedicated blockchain libraries.
- Keep responsibilities cohesive and dependencies explicit.
- Separate orchestration from implementation details.
- Keep business logic independent of HTTP framework objects.
- Do not pass database connections, semaphores or other infrastructure through unrelated business logic.
- Reuse existing components instead of introducing parallel implementations.
- Introduce architectural boundaries only when they serve a concrete purpose.

## Code quality and structure

- Prefer simple, readable and cohesive implementations.
- Structure code around responsibilities, not merely around file size.
- Aim for files below 300 lines where practical; review files exceeding 500 lines.
- Do not split cohesive functionality solely to satisfy line-count targets.
- Avoid large monolithic functions that combine multiple responsibilities, even when the containing file is relatively small.
- Avoid deeply nested functions, callbacks, conditionals and excessive mutable local state.
- Keep the main execution flow readable from top to bottom at a consistent level of abstraction.
- Prefer clearly named, focused functions that express intent rather than exposing implementation details in orchestration code.
- Prefer early returns where they improve readability.
- Prefer cohesive, typed results over collections of independently mutated local variables.
- Keep related functionality together. Extract functions within the same file when sufficient.
- Extract separate modules only when they represent a meaningful responsibility or architectural boundary.
- Do not improve apparent structure by simply moving large monolithic functions into other files.
- Avoid excessive fragmentation, unnecessary abstractions, trivial wrappers and speculative extensibility.
- Remove superseded implementations instead of maintaining parallel execution paths.
- Maintain strict TypeScript and ESLint compliance.
- Do not suppress errors or weaken validation to make builds pass.
- Prefer existing dependencies and native platform functionality.
- Obtain approval before introducing new dependencies.

## Refactoring discipline

- Treat structural refactoring as behaviour-preserving work, not an opportunity to optimize or redesign existing implementations.
- Preserve algorithms, data structures, execution order, error semantics, resource ownership and observable behaviour, including edge cases.
- If a structural improvement requires a behavioural change, report it separately and obtain approval before implementing it.
- For broad refactoring requests, maintain a plan covering the entire requested scope and track reviewed, modified and remaining components.
- Do not silently narrow the scope or stop after the first successful extraction. Review all requested areas, but modify only where improvements are justified.
- Work incrementally in cohesive, independently verifiable steps.
- Compare each changed file against its pre-refactoring state, preserving any existing user changes.
- Review actual diffs for unintended behavioural changes, not merely file size or test results.
- Add targeted regression or characterization tests when existing coverage is insufficient for a critical refactoring.
- Passing tests alone does not establish behavioural equivalence; report any remaining uncertainty.

## Composition roots

- Keep composition roots focused on component construction, dependency wiring and application lifecycle.
- Keep initialization and dependency wiring explicit and readable.
- Delegate implementation details to the components responsible for them.
- Do not embed substantial business logic, metrics collection, error handling or infrastructure implementation inside composition roots.
- Preserve clear resource ownership.
- Ensure reliable cleanup during startup failures and graceful shutdown.
- Do not introduce dependency injection frameworks or unnecessary service containers.

## Routes and request processing

- Keep route handlers focused on transport concerns and request delegation.
- Separate HTTP handling, request parsing, validation, verification, diagnostics and monitoring where appropriate.
- Keep the complete request execution flow straightforward to follow.
- Avoid embedding substantial request processing inside nested route callbacks.
- Keep verification results explicit and consistently typed.
- Monitoring and diagnostics should observe business results rather than control business decisions.
- Reuse production validation, normalization and consensus logic in developer tooling.
- Keep developer execution orchestration separate where its requirements differ from production.
- Do not duplicate consensus logic between production routes and the RPC Playground.
- Preserve existing behaviour during structural refactoring.

## Consensus invariants

- Each enabled endpoint has exactly one equal vote.
- The configured quorum must be greater than half of all enabled endpoints and no greater than their total number.
- Failures, timeouts and cancellations must never reduce the required quorum.
- Invalid responses must not contribute votes.
- Consensus failure must fail closed.
- Never fabricate successful responses or silently fall back to a single provider.
- Return an original, unmodified response selected deterministically according to the applicable consensus strategy.
- Normalize copies exclusively for comparison.
- Preserve array ordering, value types and missing versus null properties.
- Normalization exceptions must be narrowly scoped, justified, documented and tested.
- Preserve blockchain-specific consensus semantics.
- Never change consensus behaviour as a side effect of unrelated work.
- Critical consensus execution paths must be straightforward to understand and independently review.

## RPC and security

- Treat incoming requests and upstream responses as untrusted.
- Preserve strict JSON parsing, duplicate-key rejection and numeric precision validation.
- Preserve exact JSON-RPC request-response correlation, including batches.
- Enforce request sizes, response sizes, concurrency limits and timeouts.
- Preserve read-only RPC method restrictions and management authentication.
- Keep developer functionality disabled by default.
- Never expose credentials or authentication tokens in logs or diagnostics.
- Preserve security boundaries and safe defaults during refactoring.
- Do not introduce caching, automatic retries, provider weighting or dynamic quorum reduction without approval.

## Configuration

- Treat public configuration as a compatibility-sensitive interface.
- Prefer consistent configuration conventions across gateway and dashboard.
- Prefer JSON configuration files for persistent startup settings.
- Support environment variables where appropriate, particularly for secrets.
- Do not introduce environment variable equivalents for every configuration property without a concrete reason.
- Keep configuration discovery, precedence, defaults and validation explicit and documented.
- Validate configuration at startup and provide actionable error messages.
- Do not silently ignore invalid configuration.
- Prefer optional new configuration properties with sensible and safe defaults.
- Preserve compatibility with existing configuration files and deployment mechanisms.
- Do not rename, remove or relocate existing configuration properties without approval.
- Do not silently change the meaning of existing configuration properties or security-sensitive defaults.
- Keep startup configuration, secrets, persistent listener configuration and monitoring data logically separated.
- Keep generic configuration independent of individual blockchains where practical.
- Do not introduce speculative configuration properties for unimplemented functionality.
- Document configuration changes and required upgrade steps.

## Monitoring

- Preserve the memory-first monitoring architecture.
- Keep memory usage, queues and diagnostics bounded.
- Persist monitoring periodically in batches, not per RPC request.
- Prevent duplicate persistence and double counting.
- Preserve startup restoration, graceful shutdown, historical queries and retention.
- Never persist full successful RPC response bodies.
- Monitoring failures must not compromise RPC correctness.
- Keep monitoring implementation details out of consensus and verification logic.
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
- Preserve existing behavioural coverage during structural refactoring.
- Test resource ownership, startup failures and shutdown behaviour when changing application lifecycle code.
- Test configuration defaults, validation, precedence and backward compatibility when changing configuration handling.
- Do not remove or weaken tests to conceal failures.
- Run applicable tests, type checking, strict linting and production builds.
- Never bypass release quality gates.
- Inspect the actual saved source files and Git diffs before validation; confirm that the intended changes are present.
- Validate the final on-disk implementation. Do not rely on cached results as evidence of a fresh validation run when verifying a refactoring.
- If relevant source files change after validation, repeat the affected checks.
- Report actual validation results, including interrupted or blocked commands.

## Packaging and documentation

- Preserve independent gateway and dashboard npm packages.
- Production execution must not depend on Nx development servers or hot reload.
- Preserve trusted publishing, staged approval and npm provenance.
- Do not publish packages or create release tags without explicit approval.
- Keep documentation consistent with actual implementation.
- Document consensus limitations, normalization exceptions, configuration changes and database compatibility changes.
- Never claim cryptographic verification or professional security auditing without justification.

## Working practices

- Inspect existing implementations and production call sites before making substantial changes.
- Understand the complete execution flow before modifying critical components.
- Propose significant architectural or security-sensitive changes before implementation unless explicitly authorized.
- Preserve existing user changes and unrelated functionality.
- Avoid unrelated refactoring and unnecessary compatibility layers.
- Do not perform destructive Git or configuration operations without approval.
- Report important decisions, removed functionality, validation results and unresolved issues.
- Explicitly report changes affecting consensus, security, configuration or database compatibility.
- Before reporting completion, inspect the final saved files and Git status/diffs, including relevant untracked files. Confirm every claimed modification is present and matches the validated implementation.
- If unexpected modifications or missing changes are detected, stop modifying files, investigate read-only and report the evidence and uncertainty.
- Do not attribute unexpected changes to the user, editor or another process without evidence.
- Never silently restore, overwrite or revert unexpected changes.
- Report reviewed areas, actual changes, remaining work and unresolved issues against the requested scope.
- Never claim work is complete when required implementation, review or validation remains unfinished.

QuorumGate should become simpler, more reliable, easier to understand and easier to maintain as it evolves.

