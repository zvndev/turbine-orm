# Turbine ORM

Postgres-first TypeScript ORM, with optional SQLite/MySQL/SQL Server engines behind subpath exports. Single-query nested relations via `json_agg`. Postgres remains the default and primary target; the other engines share the same typed API but several flagship features stay Postgres-only (see the capability notes for `dialect.ts` in `docs/architecture/engines.md`).

## How work happens here, READ THIS FIRST

Full contract: **`docs/WORKFLOW.md`** (tracked). The non-negotiables, so you do
not have to open it before your first write:

- **`main` is protected and PR-only.** `ci-ok` is the sole required check and
  `enforce_admins` is on, so nobody pushes to `main` directly. Branch, push,
  `gh pr create`, wait for `ci-ok`, merge.
- **Never `--no-verify`. Never `git worktree`. Never force-push `main`.**
- **The tag publishes, not `npm publish`.** Land the release commit via PR, then
  `git tag vX.Y.Z && git push origin vX.Y.Z`; `release.yml` refuses a tag that
  is not on `origin/main`, runs the gates, and publishes the TESTED tarball with
  provenance and `--ignore-scripts`. A local publish is a gated fallback that
  refuses unless CI is green on HEAD.
- **Adding a CI job means adding it to `.github/workflows/gates.yml`, listing
  it in `gates-ok`'s `needs:` AND raising its anti-vacuous floor to match.** A
  test asserts the two are equal. `ci.yml` and `release.yml` both call
  gates.yml, so a tag runs the same matrix as a pull request; `ci-ok` (the
  required check) needs only `gates`.
- **A skipped suite is not a passing suite.** `TURBINE_REQUIRE_ENGINE` is set on
  every database job; an unset `DATABASE_URL` otherwise yields "12 tests, 0
  pass, 0 fail, 12 skipped" and exit 0.
- **Prove your guard fails.** Break the thing it checks, confirm a useful error,
  revert. A guard that has never failed is not known to work. This repo has
  shipped several assertions that were green because they tested nothing.
- **Prefer a mechanism over a correction.** A document edit re-drifts; a guard
  does not.
- **`DATABASE_URL` must be a direct endpoint, never a pooler, and never issue a
  session-level `SET`.**
- **This repo is PUBLIC.** See the `Don't` section at the end of this file.
- **If the plan is wrong, do the right thing and say so.** A recent 14-task plan
  carried eleven defects, all found during implementation and none in review.

## Quick Reference

```bash
npm install           # Install deps
npm run build         # ESM + CJS output (dist/ and dist/cjs/)
npm run typecheck     # tsc --noEmit
npm run test:unit     # Schema builder + migration tests (no DB needed)
npm test              # All tests (needs DATABASE_URL)
npm run lint          # Biome lint
npm run lint:fix      # Biome lint --apply
```

## Architecture

The core insight: instead of N+1 queries for nested relations, Turbine generates a single SQL statement using PostgreSQL's `json_agg` + `json_build_object` with correlated subqueries.

**Dependency graph:** `client.ts` wraps `query/` with connection pooling and transactions. The `query/` module is the heart, it builds all SQL and parses results. `pipeline.ts` batches multiple `DeferredQuery` objects from `query/` into a single round-trip. The CLI (`cli/`) imports `generate.ts`, `introspect.ts`, and `schema-sql.ts`, and since v0.19 the ORM-native Studio (`cli/studio.ts`) also imports `QueryInterface`/`quoteIdent` from `query/`. The CLI still never imports `client.ts` directly, that's the real circular-dependency rule.

**Where the module notes live.** The per-module notes are split by area. Read the file for an area before editing a module in it.

| Area | File | Loaded | Modules |
|---|---|---|---|
| Query builder | `src/query/CLAUDE.md` | automatically, on reading a file in `src/query/` | `query/` and every module in it, plus the json_agg algorithm |
| CLI | `src/cli/CLAUDE.md` | automatically, on reading a file in `src/cli/` | `cli/sql-statements.ts`, `cli/`, plus the CLI architecture |
| Engines and the dialect seam | `docs/architecture/engines.md` | read it yourself | `sql-placeholders.ts`, `adapters/`, `dialect.ts`, `sqlite.ts`, `mysql.ts`, `mssql.ts`, `powdb.ts`, `powql.ts`, `powdb-shared.ts`, `engine-config.ts` |
| Client, connections and transactions | `docs/architecture/runtime.md` | read it yourself | `transaction-client-slot.ts`, `connection-url.ts`, `connection-guard.ts`, `checkout.ts`, `transaction-state.ts`, `transaction-outcome.ts`, `transaction-control.ts`, `global-filters-config.ts`, `supplied-pool-types.ts`, `diagnostics.ts`, `logger.ts`, `log-codes.ts`, `client.ts`, `errors.ts`, `nested-write.ts`, `observe.ts`, `pipeline.ts`, `pipeline-submittable.ts`, `serverless.ts`, errorMessages scoping, `typed-sql.ts`, `realtime.ts`, `seed.ts` |
| Schema, codegen and Prisma migration | `docs/architecture/schema.md` | read it yourself | `schema.ts`, `schema-builder.ts`, `schema-metadata.ts`, `schema-sql.ts`, `introspect.ts`, `generate.ts`, `prisma-compat.ts`, `prisma-schema-fingerprint.ts` |
| Advisors behind `turbine doctor` | `docs/architecture/advisors.md` | read it yourself | `index-advisor.ts`, `plan-divergence.ts`, `plan-flip-probe.ts` |

## Site at site/

This repo ships the library **and** its marketing/docs site. The site lives at `site/` (a standalone Next.js 15 App Router project with its own `package.json` and `node_modules`) and deploys to `turbineorm.dev` via the Vercel project `zvn-dev/turbine-docs`.

- Library work stays in `src/`. Site work stays in `site/`. Don't cross the streams.
- Every release updates **both** surfaces in a single commit: library + `site/` + `CHANGELOG.md` + version bump, landed through a PR. The `vX.Y.Z` tag then publishes to npm via `release.yml`, and Vercel deploys the site from `main` on push.
- Root-level helpers: `npm run site:dev`, `npm run site:build`, `npm run site:deploy`.
- See `AGENTS.md` at the repo root (local-only, untracked) for the full release playbook, the npm publish auth notes, and the verification checklist. Don't duplicate that content here, AGENTS.md is the source of truth.

## Type System

**Per-query plan control** (0.56): `forceCustomPlan?: boolean` on `FindManyArgs` / `FindUniqueArgs` / `CountArgs` / `AggregateArgs` / `GroupByArgs` sends that one statement UNNAMED, resolved at the single execute seam `preparedNameFor` in builder.ts (never per builder: the flag changes no SQL text). The mechanism is the DRIVER's, not a backend one: node-postgres skips `Parse` only for a statement already parsed BY NAME, so an unnamed statement is re-parsed every execution, the unnamed `CachedPlanSource` is replaced each time, and the custom-plan counter never reaches the promotion threshold. It is REFUSED (E003) against a client-level `planCacheMode: 'force_generic_plan'` (measured: that setting governs unnamed statements too), and E017 on any dialect without `supportsPlanCacheMode` plus `PowqlInterface.assertNoForceCustomPlan` for PowDB. Read arg only, writes do not take it.

**Query arg types** (query/types.ts): `WhereClause<T>` supports equality, null checks, operators (`gt`, `gte`, `lt`, `lte`, `not`, `in`, `notIn`, `contains`, `startsWith`, `endsWith`), `mode: 'insensitive'` for ILIKE, `OR`/`AND`/`NOT` combinators, and relation filters (`some`/`every`/`none`). `WithClause` maps relation names to `true | WithOptions`. `WithOptions` supports nested `with`, `where`, `orderBy`, `limit`, `select`, and `omit`.

**Atomic updates** (query/types.ts): `UpdateOperatorInput<V>` supports `set`, `increment`, `decrement`, `multiply`, `divide` for numeric fields. These generate `col = col + $n` style SQL for concurrent safety. `divide` on an integer column truncates on every engine (0.90: MySQL emits `DIV`, and SQLite binds a safe integer as INTEGER).

**Generated types** (generate.ts): The code generator emits three files:
- `types.ts`, Entity interfaces (singularized PascalCase), `*Create` types (optional for PK/default/nullable fields), `*Update` types (all non-PK fields optional), and `*With*` interfaces for each relation.
- `metadata.ts`, Runtime `SchemaMetadata` constant with column maps, relations, indexes.
- `index.ts`, `TurbineClient` subclass with `declare readonly` typed table accessors and a `turbine()` factory function.

**`with` clause inference (shipped since 0.7.1):** `findMany` / `findUnique` / `findFirst` / `findUniqueOrThrow` are generic over `W extends TypedWithClause<R>` and return `Promise<WithResult<T, R, W>[]>`. The recursive `WithResult` mapped type (query/types.ts) walks the `with` literal at arbitrary depth by reading the `RelationDescriptor<Target, Cardinality, TargetRelations>` phantom brand that the code generator emits on `*Relations` interfaces (see `generate.ts` ~line 183). Cardinality (`'many'` vs `'one'`) is re-applied at each level via `ApplyCardinality`, so `users[0].posts[0].comments[0].author.name` autocompletes end-to-end with no manual assertion. Compile-time assertions for this path live in `src/test/with-inference.test.ts`, if inference regresses, `tsx --test` exits non-zero because the test file fails to typecheck. The generated `*With*` interfaces (for annotating variables by hand) still exist for back-compat but are no longer required.

**DeferredQuery<T>** (query/builder.ts): Each `build*()` method returns `{ sql, params, transform, tag }` instead of executing. The `transform` function converts `pg.QueryResult` into the final typed value. Used by `pipeline()` for batching.

## Error System

All errors extend `TurbineError` which carries a `code: TurbineErrorCode` property for programmatic handling.

| Code | Class | When |
|---|---|---|
| E001 | `NotFoundError` | `findUniqueOrThrow`, `findFirstOrThrow`, missing row |
| E002 | `TimeoutError` | Query or transaction exceeds timeout. Carries `outcome`: `'not-executed'` or `'unknown'` (0.90) |
| E003 | `ValidationError` | Unknown column, invalid operator, empty where guard |
| E004 | `ConnectionError` | Pool connection failure. Since 0.90 also pg 42P05 / 26000, a named prepared statement behind a transaction pooler, with the pooler advice |
| E005 | `RelationError` | Unknown relation name in `with` clause |
| E006 | `MigrationError` | Migration file parse error, checksum mismatch |
| E007 | `CircularRelationError` | Nesting depth exceeds 10 |
| E008 | `UniqueConstraintError` | pg 23505, via `wrapPgError()` |
| E009 | `ForeignKeyError` | pg 23503, via `wrapPgError()` |
| E010 | `NotNullViolationError` | pg 23502, via `wrapPgError()` |
| E011 | `CheckConstraintError` | pg 23514, via `wrapPgError()` |
| E012 | `DeadlockError` | pg 40P01, `isRetryable = true as const` |
| E013 | `SerializationFailureError` | pg 40001, `isRetryable = true as const`. Subclass `LockNotAvailableError` (same code, retryable): a `lock` read with `noWait`, or a lock wait past the server's lock timeout (pg 55P03, MySQL 3572 / 1205, SQL Server 1222); on PostgreSQL it aborts the transaction, so take the lock in a nested `tx.$transaction` to recover |
| E014 | `PipelineError` | One or more queries in a pipeline batch failed |
| E015 | `OptimisticLockError` | Version mismatch on `optimisticLock` update |
| E016 | `ExclusionConstraintError` | pg 23P01, via `wrapPgError()` |
| E017 | `UnsupportedFeatureError` | A Postgres-only feature (pgvector, LISTEN/NOTIFY, RLS `sessionContext`) invoked on an engine whose capability flag reports it unsupported, thrown directly, not via `wrapPgError()` |
| E018 | `ReadOnlyError` | A write refused because the database is read-only, `reason: 'snapshot'` (PowDB snapshot serving / client-level `readonly: true` fail-fast) or `'rbac'` (read-only role), or `'transaction'` (PostgreSQL 25006 and MySQL 1792). Thrown by local guards and driver error mapping |
| E019 | `TransactionRolledBackError` | A transaction PostgreSQL rolled back instead of committing (the callback caught a failed statement, or a per-query timeout cancelled one); the first failure is `cause`. Deadlock, serialization and lock-not-available first failures keep their own class. Built by `rolledBackError` in transaction-state.ts; pg 25P02 also maps here via `wrapPgError()` as a fallback |
| E020 | `InvariantError` | Turbine caught a bug in itself before sending a statement it knew was wrong: two internal paths that must agree did not (the SQL-template cache vs a fresh build, `invariant: 'sql-cache-lockstep'`; a cached entry whose param count differs from the params collected, `'sql-cache-param-count'`; a where scope built from an already-quoted reference, `'where-scope-reference'`; a relation payload that does not parse as JSON, `'relation-payload-json'`, both formerly E003; and in powql.ts a relation filter reaching `buildWhere` unresolved, `'powql-relation-filter-unresolved'`, a JSON string operator with no PowQL spelling, `'powql-json-operator'`, and a JSON filter that compiled to no condition, `'powql-json-filter-empty'`, formerly E003 with an `internal:` prefix; since 0.90.1 also any field filter that compiled to no condition, `'powql-filter-empty'`, which used to fall back to an always-false condition that `NOT` turned into every row). Thrown by the always-on cache prechecks in query/builder.ts, `aliasWhereScope` in where.ts, `parseNestedRow` in relations.ts and the three PowQL generator sites. Not retryable, not caused by the arguments; the message names the query shape and no value |
| E021 | `TransactionOutcomeUnknownError` | A transaction's COMMIT got no answer Turbine could read (a `query_timeout`, a lost connection, a driver that refused it), so it may have committed. `completeTransaction` in transaction-outcome.ts, the ONE settlement for `$transaction`, `transaction()` and Turbine's own transactions (`inOneTransaction` / `runInImplicitTx` in query/builder.ts, the sequential pipeline), sends no ROLLBACK after it (a ROLLBACK only reports that no transaction is open) and discards the connection; the hiding failure is `cause`. Gated on `capabilities.classifiesCommitAnswer` (PostgreSQL only). An ERROR answer or the `ROLLBACK` tag is a confirmed rollback instead (`answeredWithError` in transaction-state.ts: severity `ERROR`, or for a non-English severity word a SQLSTATE in class 23, class 40 except 40003, or 57014; FATAL / PANIC are not, a backend can die after its commit). Not retryable, and a read does not settle it. MySQL (`classifiesCommitAnswer: false`) and Neon WS (the PostgreSQL dialect) classify unanswered COMMITs as E021 through their own `TransactionRecovery` policies; answered errors keep their typed class. SQLite and local libSQL return native engine failures. SQL Server and PowDB rethrow the driver's COMMIT error |

`wrapPgError(err)` inspects the pg driver error's `.code` field and wraps it in the appropriate typed error, preserving the original as `.cause`. It is called in `client.ts` (raw queries, transaction pool proxy) and at query execution boundaries in `query/builder.ts`.

## Testing

**Unit tests** run without a database. They use mock schemas from `src/test/helpers.ts` which provides `mockColumn()`, `mockTable()`, and `makeQuery()` (creates a QueryInterface with a null pool for build-only SQL tests).

**Integration tests** need a PostgreSQL instance with seeded data. Set `DATABASE_URL` env var. The small correctness fixture is `src/test/fixtures/seed.sql` (8 users / 10 posts / 20 comments / 5 orgs). The larger benchmark seed lives in `benchmarks/seed-neon.ts` and defaults to 1K users / 10K posts / 50K comments (override via `USERS`/`POSTS_PER_USER`/`COMMENTS_PER_POST`). Tests that require a database are gated via the `skipGate()` helper in `src/test/helpers.ts` when `DATABASE_URL` is absent, each test registers with `{ skip }` so the reporter shows real skipped counts, not silent passes.

**Coverage** is configured in `.c8rc.json`. It covers `src/**` but excludes `src/test/**`, `src/cli/**`, `src/generate.ts`, `src/introspect.ts`, `src/serverless.ts`, `src/index.ts`, and the three type-only modules that emit no runtime code (`src/query/deferred.ts`, `src/engine-config.ts`, `src/pg-types.ts`, each compiles to `export {};` and would only count as permanently-uncovered denominator). `src/query/types.ts` was excluded under that same rationale and no longer is: it carries the `UNSAFE` sentinel and the privilege-option guards, and measured 2026-09-06 it reads 99.67% lines on its own and RAISES the project figure from 96.98 to 97.09, so the exclusion was hiding well-tested runtime code rather than denominator noise. Thresholds: 93% lines, 78% functions, 89% branches, 93% statements. Those are MEASURED floors, re-baselined 2026-08-16 onto a corrected measurement: every earlier figure (75/59/85/75, and before it the aspirational 80/82/82/80 that had been failing continuously, which is how a permanently-red gate got normalized) was read under a broken coverage merge that understated the truth by about 20 points, see `//merge-bug` in `.c8rc.json`. `.c8rc.json` carries the measurements and the rule in its own `//` keys: raise as coverage improves, never lower one without recording why. `src/cli/**` is excluded HERE but has its own per-file gate, `npm run test:coverage:cli`, over 16 files: `cli/studio.ts`, `cli/migrate.ts`, `cli/destructive.ts`, `cli/sql-statements.ts`, `cli/pii-predicate-guard.ts`, `cli/mcp.ts`, `cli/compile-query.ts`, `cli/error-catalog.ts`, `cli/local-server-guard.ts`, `cli/observe.ts`, `cli/index.ts`, `cli/sqlite-tools.ts`, `cli/tool-capabilities.ts`, `cli/tool-command.ts`, `cli/mssql-tools.ts` and `cli/loader.ts`, each with its own floor (`cli/index.ts` is deliberately kept out of the aggregate pass, see `//cli-gate` in `.c8rc.json`); a new test file for any of them must be added to `coverage:cli:collect` in package.json or its coverage does not count. These numbers and this file list are asserted against `.c8rc.json` and package.json by `src/test/docs-claims-sync.test.ts`. THE TWO HALVES ARE SEPARATE, and both are required: a file added to `coverage:cli:collect` with no `coverage:cli:gate:<file>` of its own and no entry in `coverage:cli:gate:aggregate`'s `--include` list is COLLECTED and gated by nothing, i.e. a slower lane enforcing a floor of zero. That is what happened to mcp.ts and error-catalog.ts when they were first added.

## Key Patterns

- **Rules that hold everywhere, whose full notes live in an area file.** Each one is a single line here so it is in front of you whatever you edit:
  - Ask a capability question of `dialect.capabilities`, never of hook presence and never of `dialect.name`. Every engine dialect spreads `postgresDialect`, so an optional hook added there is inherited by all of them (the inheritance trap, `docs/architecture/engines.md`).
  - A privilege option (`includePii`, `skipGlobalFilters`, `allowFullTableScan`) takes only the `UNSAFE` symbol, never `true`, because a request body spread into the args could otherwise turn it on (`docs/architecture/schema.md`, under `schema.ts`).
  - `diagnostics.ts` is the one `NODE_ENV` reader in the library, and only `logger.ts` and `seed.ts` call `console` directly (`docs/architecture/runtime.md`; `src/test/fleet-diagnostics-env-scan.test.ts` enforces both).
- **Streaming has TWO public shapes (0.71).** `findManyStream` yields rows; `findManyStreamBatches` yields `T[]`. They are not stylistic alternatives: `yield parseRow(row)` per row means 50,000 rows is 50,000 promise resolutions and microtask turns, measured at **~7 ms / ~139 ns per row** over a 50K drain, which was the largest single component of the streaming gap. Both share ONE parser-selection site (`makeStreamRowParser`) and one database path (`streamRaw`), so the flatten / positional / PII decisions cannot diverge between them. `findManyStream` deliberately does NOT delegate to the batch method: doing so would parse a batch ahead of the consumer, so a `break` after row 1 would pay for 999 more rows. Its laziness is pinned by a test.
- **Adding a public method to `QueryInterface` fails the build until it is classified (0.90).** It must go in `TABLE_METHODS` (query/table-client.ts) as `read` / `write` / `deferred` / `primary`, or in `SqlInternalMember`, and `PowqlInterface`, which `implements TableClient`, must then have it with a matching signature. `READ_OPERATIONS` in client.ts, which decides what a read replica may serve, is derived from the `read` entries. Both used to be hand-maintained lists that failed SILENTLY: a read missing from `READ_OPERATIONS` just ran on the PRIMARY, and a method missing from `PowqlInterface` was `undefined` at runtime (`findManyStreamBatches` hit both; PowDB's `build*` and `cacheStats` were a `TypeError` until 0.90). `src/test/read-operations-drift.test.ts` stays as the run-time check (a name starting with `find`, or count/aggregate/groupBy, is a read; writes match none of it), with its anti-vacuous assertion, because reflection returning `[]` would make every check pass while testing nothing.
- **Never write a literal NUL byte into source.** `query/builder.ts`'s row-decode cache key uses NUL as its delimiter, correctly, because it is the one byte a Postgres identifier cannot contain even quoted, so no table or column name can forge a collision. Write it as the `\u0000` ESCAPE. A raw NUL makes byte-oriented tools classify the file as binary, and `grep` then reports ZERO matches for a term that is present rather than saying it declined to look. `query/builder.ts` is the largest file under `src/query/` and that silent empty result sent more than one search down the wrong path.
- All SQL identifiers quoted via `quoteIdent()`, doubles internal `"` chars per Postgres rules
- All user values parameterized (`$1, $2, ...`), never string-interpolated
- LIKE patterns escaped via `escapeLike()`, escapes `%`, `_`, `\`
- Empty-where guard blocks accidental mass mutations: update/delete with `{}`, an all-undefined where, or one that folds to always-true (`NOT: { OR: [] }`, `{ id: { notIn: [] } }`, an `OR` with an empty branch, `contains: ''` on a NOT NULL column, see `foldWhere`) throws `ValidationError` unless `allowFullTableScan: UNSAFE` (a literal `true` throws)
- `LRUCache` bounds the SQL template cache at 1,000 entries (Map insertion order for O(1) eviction)
- Module has no side effects, `setTypeParser` for int8 is gated behind a static flag in the TurbineClient constructor
- ESM source with `.js` extensions (NodeNext resolution), CJS output via separate `tsconfig.cjs.json`
- Middleware runs around execution: it can read and log params, time the call and transform the result, but it cannot change the query. `params.args` is a plain copy of the caller's args made on first read (`readOnlyMiddlewareParams`, utils.ts), so reading, spreading, `JSON.stringify` and `structuredClone` work; `next()` compares what it is passed against the caller's original (`assertMiddlewareArgsKept`) and throws a `TypeError` naming the first differing path (`params.args.where.role`), and assigning `params.args` throws at once. A structurally equal copy passes. Deliberately NOT a frozen object: a frozen object ignores writes silently in sloppy-mode code, so a tenant or soft-delete filter written in place would be dropped without a word, which is fail-open

## Common Tasks

**Adding a new query method:**
1. Define the args interface in `query/types.ts` (e.g. `FooArgs<T>`) near the existing arg types.
2. Add a `buildFoo()` method to `QueryInterface` that returns `DeferredQuery<T>`. Build SQL using parameterized queries, push values to `params[]`, reference columns via `this.tableMeta`.
3. Add a `foo()` method that calls `buildFoo()`, executes via `this.execute()`, and applies the transform.
4. Add unit tests in `src/test/` using `makeQuery()` from helpers to verify generated SQL without a database.
5. Add integration tests that run against the seeded database.

**Adding a new error type:**
1. Add the error code constant to `TurbineErrorCode` in errors.ts (e.g. `NEW_ERROR: 'TURBINE_E012'`).
2. Create the error class extending `TurbineError`, passing the code to `super()`.
3. If it maps to a pg error code, add a case to `wrapPgError()`.
4. Export from errors.ts and re-export from the package index.

**Adding a new CLI command:**
1. Add the command to the help text and JSDoc at the top of `cli/index.ts`.
2. Add a case to the main switch in the `run()` function.
3. Implement the handler, using `requireUrl()` for database-requiring commands and the `ui.ts` helpers for output.

**Modifying the code generator:**
1. Edit `generate.ts`. The three generator functions are `generateTypes()`, `generateMetadata()`, and `generateIndex()`.
2. Types are built by iterating `schema.tables` and `table.columns`. Entity names come from `entityName()` (singularized PascalCase via `snakeToPascal(singularize(tableName))`).
3. Test by running `npx turbine generate` against a database and inspecting the output in `generated/turbine/`.

## Don't

- Don't add runtime dependencies beyond `pg`. Root `dependencies` stays exactly `{ pg }`, ONE entry. `@types/pg` lived here until 0.70.0 because the published `.d.ts` files named `pg.Pool` / `pg.PoolClient` / `pg.QueryResult`, and `pg` ships no declarations of its own, so those names made a types-only package a hard requirement for every consumer compiling under `strict`; moving it out without first clearing the declaration surface IS the 0.28.1 regression, which passed every repo gate and broke strangers' `tsc` anyway, because this repo typechecks against its own `devDependencies` and they do not. THE ORDER IS ONE-WAY: clear the surface, then move the dependency. `src/pg-types.ts` is the cleared surface, a ZERO-IMPORT leaf declaring the `PgCompat*` interfaces natively (zero imports so `query/` can name them without an edge back to `client.ts`, see the acyclicity rule below). Two gates keep it cleared, and BOTH are on the publish path, which is the whole point: a `consumer-types` job that installs the real tarball into a project with `pg` but NOT `@types/pg` and typechecks it under `strict` with `skipLibCheck: false` (that flag is load-bearing, measured: with it `true` the gate passes vacuously), plus the cheap text tripwire `scripts/check-no-pg-types.mjs` over every published `.d.ts`. The tripwire is a SCRIPT with one entry point (`npm run check:package-types`) because it started as an inline grep in a single ci.yml job, and ci.yml gates nothing about a release: `publish` in release.yml waits only on the jobs in its own `needs:`, and a local `npm publish` runs neither workflow. So the script is wired into `prepublishOnly` AND into a `consumer-types` job in ci.yml and release.yml alike, and release.yml's `publish` lists that job. `package-types` does not substitute for it: that job compiles with `skipLibCheck: true` and its fixture never touches `db.pool` or `transaction()`, so it passes the v0.28.1 regression (demonstrated, not assumed). The tripwire matches the pg package FAMILY, not the bare name: a leaked `pg/lib/*` or `pg-protocol` specifier (both reachable via `types/pg-internal.d.ts`, which is not published) breaks consumers even WITH `@types/pg` installed. The only sanctioned engine exception: `mysql2`, `mssql`, `@zvndev/powdb-client`, and `@zvndev/powdb-embedded` are **devDependencies + optional `peerDependencies`** (`peerDependenciesMeta.*.optional = true`), loaded lazily via dynamic `import()` from the `mysql`/`mssql`/`powdb` subpaths and never required for Postgres users; SQLite needs nothing at all (it uses the `node:sqlite` builtin). Those peer loads route through `src/optional-peer-import.cts`, the CJS build (`module: CommonJS`) lowers a plain `import()` to `require()`, which cannot load ESM-only peers (e.g. `@zvndev/powdb-client` ≥ 0.9, `ERR_PACKAGE_PATH_NOT_EXPORTED`); the `.cts` helper's NodeNext-built copy at `dist/optional-peer-import.cjs` keeps a REAL `import()` that the lowered copy falls back to. Don't replace it with a bare `import()` in the engine modules.
- Don't use `eval`, `new Function`, or shell interpolation
- Don't `import pg from 'pg'` (or `pg/lib/*`) in any module the serverless entry reaches. Import the driver as `#pg` (package.json `imports`: real `pg` on Node and `workerd`, the `src/pg-edge.ts` shim under `edge-light`/`browser`). A static `pg` import in the shared graph breaks every edge build while every Node gate stays green; `npm run check:edge` is the guard. The CLI and the engine files are Node-only and keep plain `pg`.
- Don't hand a caught error from `catch` to `finally` through a local (`catch (e) { err = wrap(e); throw err } finally { report(err) }`). SWC's minifier, which `next build` runs, drops that assignment. Report from inside the `catch`. `src/test/minified-events.test.ts` runs the event paths through SWC.
- Don't reference internal project names, client names, the applications findings were reported from, or internal planning documents in ANY tracked file, code comments, test names, CHANGELOG, release notes, commit messages, site. This repo is public. Describe changes by what they do, never by who asked for them or where feedback came from. `docs/internal/` and `AGENTS.md` are gitignored (local-only); the pre-commit hook enforces a private blocklist via `scripts/check-private-terms.mjs` + `.private-terms`. Numbered planning labels, home-directory paths and machine checkout identifiers are also rejected in CI. Runtime workers, frozen objects and SQL admission checks remain valid software terminology.
- Don't break the Prisma-like API (`findMany`, `findUnique`, `with`, `where`)
- Don't put user values in SQL strings, always use `$N` parameterization
- Don't import `client.ts` from `query/` or `cli/` (would create a circular dependency). Since 0.65 this is machine-enforced by `scripts/check-import-cycles.mjs` (`npm run check:cycles`, in CI's lint job and prepublishOnly): no value import, static OR dynamic (`await import('../client.js')` fails too since 0.90.1: a non-splitting bundler wraps the whole client graph in lazy-init closures for one, about 1 kB brotli per entry); `import type` and type-position `import('../client.js').X` are allowed. A runtime value query/ needs from client.ts is REGISTERED by client.ts when it is evaluated: `src/transaction-client-slot.ts` is how query/builder.ts gets `TransactionClient` for the implicit transaction of a nested write or lookup-first upsert. One slot per package copy (deliberately not `Symbol.for`: a builder must construct its own copy's class), and an empty slot (client.ts never loaded, e.g. a deep-imported `QueryInterface`) is E003 on that path only, before any checkout. The same script's pass 1b refuses a dynamic value import of ANY of the package's own modules from library code (src/ minus test/ and cli/), for the same size reason; optional peers load through `importOptionalPeer` with a bare specifier and are not matched.
- Don't register type parsers outside the TurbineClient constructor
