# QuorumGate — Copilot Instructions

## Engineering principles

- Prioritize correctness, security, simplicity and maintainability. Prefer correctness over availability.
- Keep resource consumption and external dependencies minimal. Do not introduce functionality beyond the requested scope.
- Optimize for human comprehension, independent review and long-term maintenance.
- QuorumGate is a quorum-based RPC verification gateway, not a blockchain node or a cryptographic proof verification system.
- Preserve existing user changes and unrelated functionality. Do not perform destructive Git or configuration operations without approval.

## Architecture and code structure

- Respect existing Nx project boundaries. Keep core consensus logic independent of transport, persistence, monitoring and application infrastructure; place blockchain-specific behaviour in dedicated blockchain libraries.
- Use a consistent component-oriented architecture. Prefer cohesive classes where operations share dependencies, configuration, state or lifecycle responsibilities; encapsulate operations in their responsible component rather than scattering them across unrelated functions.
- Use explicit constructor injection for long-lived dependencies and construct and wire them once in composition roots. Inject only dependencies a component requires, keep dependencies and implementation details private where appropriate, and avoid drilling dependencies through multiple layers of functions.
- Keep method parameters focused on operation-specific input. Avoid excessive parameter lists and large context objects that conceal excessive dependencies. Do not introduce DI frameworks, service locators or service containers.
- Keep request-specific mutable state local to each execution. Never store it in shared service instance properties. Preserve resource ownership, lifecycle management and concurrency safety.
- Keep composition roots focused on component construction, dependency wiring and lifecycle; keep substantial business logic, metrics collection, error handling and infrastructure implementation in responsible components. Preserve clear resource ownership and ensure reliable cleanup during startup failures and graceful shutdown.
- Keep route handlers focused on HTTP transport and request delegation; avoid embedding substantial request processing in nested route callbacks. Keep HTTP framework dependencies out of business logic wherever practical.
- Separate request parsing, orchestration, validation, verification, upstream execution, diagnostics, monitoring and persistence into cohesive responsibilities. Keep monitoring and diagnostics observational; they must not control business decisions.
- Reuse existing components across production and developer tooling where appropriate. Reuse production validation, normalization and consensus logic in developer tooling without duplicating consensus behaviour; keep developer execution orchestration separate where requirements differ.
- Prefer composition over inheritance and cohesive, typed operation results over independently mutated local variables. Keep the main execution flow readable from top to bottom at a consistent level of abstraction.
- Prefer pure standalone functions for stateless calculations, validation, normalization and transformations. Do not introduce classes merely to wrap individual stateless functions.
- Do not add unnecessary interfaces, abstract base classes, trivial wrappers, speculative abstractions or excessive fragmentation. Do not merely relocate monolithic functions into new files or classes. Extract a module or component only when it represents a meaningful responsibility or boundary.
- Structure code around responsibilities, not file size. Aim for files below 300 lines where practical and review files exceeding 500 lines, but do not split cohesive functionality solely to meet line counts. Keep related functionality together and extract within the same file when sufficient. Avoid monolithic functions, deeply nested functions, callbacks or conditionals, and excessive mutable local state. Prefer clearly named focused operations and early returns where they improve readability.
- Remove superseded implementations instead of keeping parallel execution paths. Maintain strict TypeScript and ESLint compliance; do not suppress errors or weaken validation to pass checks. Prefer existing dependencies and native platform functionality; obtain approval before adding dependencies.

## Refactoring discipline

- Treat structural refactoring as behaviour-preserving work, not an opportunity to optimize or redesign. Preserve algorithms, data structures, execution order, error semantics, resource ownership, edge cases and observable behaviour.
- If an improvement requires a behavioural change, do not implement it as part of a structural refactor; report it separately and obtain approval first.
- For broad requests, maintain a plan covering the entire requested scope and track reviewed, modified and remaining components. Work incrementally in cohesive, independently verifiable steps. Do not silently narrow scope or stop after the first extraction; review all requested areas and modify only where justified.
- Inspect implementations and production call sites and understand complete execution flows before changing critical components. Compare changed files with their pre-change state, preserve user work and inspect actual diffs for unintended behaviour changes.
- Add targeted regression or characterization tests when coverage is insufficient for critical refactoring. Passing tests alone do not prove behavioural equivalence; report remaining uncertainty.
- Propose significant architectural or security-sensitive changes before implementation unless explicitly authorized.
- Do not combine structural changes with optimizations, feature work, unrelated bug fixes or compatibility changes. Avoid unrelated refactoring and unnecessary compatibility layers.

## Consensus invariants

- Each enabled endpoint has exactly one equal vote. The configured quorum must be greater than half of all enabled endpoints and no greater than their total number.
- Failures, timeouts and cancellations never reduce the required quorum. Invalid responses never contribute votes. Consensus failure fails closed.
- Never fabricate successful responses or silently fall back to a single provider.
- Return an original, unmodified response selected deterministically according to the applicable strategy. Normalize copies exclusively for comparison.
- Preserve array ordering, value types, and missing versus null properties. Normalization exceptions must be narrowly scoped, justified, documented and tested.
- Preserve blockchain-specific consensus semantics. Never change consensus behaviour as a side effect of unrelated work. Keep critical consensus paths straightforward to understand and independently review.

## RPC and security

- Treat incoming requests and upstream responses as untrusted.
- Preserve strict JSON parsing, duplicate-key rejection, numeric precision validation and exact JSON-RPC request-response correlation, including batches.
- Enforce request and response size limits, concurrency limits and timeouts. Preserve request execution order, concurrency, deadlines and cancellation semantics during refactoring.
- Preserve read-only RPC method restrictions and management authentication. Keep developer functionality disabled by default.
- Never expose credentials or authentication tokens in logs or diagnostics. Preserve security boundaries and safe defaults.
- Do not introduce caching, automatic retries, provider weighting or dynamic quorum reduction without approval.
- Surface failures using established logging and error handling; do not silently ignore invalid input or produce success-shaped fallbacks.

## Configuration

- Treat public configuration as a compatibility-sensitive interface. Prefer consistent conventions across gateway and dashboard; use JSON files for persistent startup settings and environment variables where appropriate, particularly for secrets.
- Do not create environment variable equivalents for every property without concrete need. Keep discovery, precedence, defaults and validation explicit and documented.
- Validate configuration at startup with actionable errors; never silently ignore invalid configuration.
- Prefer optional new properties with safe defaults. Preserve existing configuration files and deployment mechanisms. Do not rename, remove, relocate or change the meaning of existing properties or security-sensitive defaults without approval.
- Keep startup configuration, secrets, persistent listener configuration and monitoring data logically separated. Keep generic configuration independent of individual blockchains where practical, and do not add speculative properties.
- Document approved configuration changes and required upgrade steps.

## Monitoring and persistence

- Preserve the memory-first monitoring architecture. Keep memory use, queues and diagnostics bounded.
- Persist monitoring periodically in batches, not per RPC request. Prevent duplicate persistence and double counting.
- Preserve startup restoration, graceful shutdown, historical queries and retention.
- Never persist full successful RPC response bodies. Monitoring failures must not compromise RPC correctness.
- Keep monitoring implementation details out of consensus and verification logic. Do not reintroduce obsolete persistence implementations.

## Database and migrations

- Use native `node:sqlite` without additional migration frameworks. Keep permanent configuration and disposable monitoring databases separate.
- Track independent schema versions using `PRAGMA user_version`; review versions whenever persisted structures or stored data formats change and increment the corresponding version when required.
- Configuration migrations are forward-only, transactional and preserve user configuration. Back up existing configuration before migration. Never modify previously released configuration migrations or automatically reset permanent configuration.
- Incompatible monitoring schemas may be recreated; log and document the reset. Preserve monitoring history when a compatible migration is straightforward.
- Reject unsupported newer schema versions. Abort startup safely when configuration migration fails.
- Maintain automated migration and compatibility tests. Database schema versions are independent of npm versions.

## Testing and validation

- Test behaviour and invariants, not implementation details. Add regression tests for bug fixes and security-critical changes; preserve existing behavioural coverage during refactoring.
- Test resource ownership, startup failures and shutdown when changing application lifecycle code. Test configuration defaults, validation, precedence and backward compatibility when changing configuration handling.
- Do not remove or weaken tests to conceal failures. Run applicable tests, type checking, strict linting and production builds. Never bypass release quality gates.
- Inspect actual saved source files and Git diffs before validation, and confirm intended changes are present. Validate the final on-disk implementation; do not rely on cached results as evidence of a fresh run when verifying a refactor.
- If relevant source files change after validation, repeat affected checks. Report actual results, including interrupted or blocked commands.

## Packaging and documentation

- Preserve independent gateway and dashboard npm packages. Production execution must not depend on Nx development servers or hot reload.
- Preserve trusted publishing, staged approval and npm provenance. Do not publish packages or create release tags without explicit approval.
- Keep documentation consistent with implementation. Document consensus limitations, normalization exceptions, configuration changes and database compatibility changes.
- Never claim cryptographic verification or professional security auditing without justification.

## Working practices and reporting

- Determine task-specific changes from the pre-task working-tree state and the final saved source files. Inspect final diffs and Git status, including relevant untracked files, before reporting.
- Report only changes present in the final saved implementation and validated in that state. Do not claim intended, attempted, reverted or unsaved work as completed.
- Report important decisions, removed functionality, actual validation results and unresolved issues. Explicitly identify changes affecting consensus, security, configuration or database compatibility.
- For broad work, report the exact modified paths and relevant components, reviewed areas that needed no change, remaining architectural concerns, and unresolved issues or uncertainty.
- If unexpected modifications or missing changes are detected, stop modifying files, investigate read-only and report the evidence and uncertainty. Do not attribute them without evidence or silently restore, overwrite or revert them.
- Never claim completion while required implementation, review or validation remains unfinished.

QuorumGate should become simpler, more reliable, easier to understand and easier to maintain as it evolves.
