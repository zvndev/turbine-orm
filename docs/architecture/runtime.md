# Client, connections and transactions

Read this before editing the modules it covers. Nothing loads it automatically. It continues the root `CLAUDE.md`, whose rules still apply.

```
src/
  transaction-client-slot.ts, Where the implicit-transaction path finds `TransactionClient`
                      (0.90.1). client.ts calls `registerTransactionClient` once at module
                      evaluation; query/builder.ts and powql.ts read `transactionClientFor(...)`
                      before checking out a connection. Replaced their dynamic imports of
                      client.ts (see the "Don't import client.ts" rule at the end of the root CLAUDE.md).

  connection-url.ts, Zero-import leaf (0.71) owning everything that reads or rewrites a
                      CONNECTION STRING. Three jobs. (1) `detectPooler(connectionString,
                      environment?)` (0.90: `fillTargetFromEnvironment` fills an unset host /
                      port from PGHOST / PGPORT, `detectPoolerTarget` judges the result) +
                      `poolerRefusalMessage`: `turbine doctor` REFUSES a transaction-pooling
                      endpoint before opening a connection (`--allow-pooler` overrides;
                      default is refusal). A pooler multiplexes backends, so both the session
                      state doctor needs and the session-scoped views it reads
                      (pg_prepared_statements) belong to whichever backend answered. Matching
                      is on whole dot/dash/underscore TOKENS of the hostname (`pooler`,
                      `pgbouncer`, plus numbered forms), never a substring of the connection
                      string, so a database named `poolers` or a host `spooler.internal` is
                      not caught; ports are 6543 AND 6432 (PgBouncer's documented default
                      `listen_port`, included because the errors are asymmetric: a false
                      positive costs one flag on an interactive command, a false negative is
                      the hazard itself). Since 0.90 `migrate up` / `deploy` / `down` refuse
                      the same way (`--allow-pooler` overrides; `--dry-run`, `status` and
                      `create` are not refused), because the migration lock is a
                      SESSION-level advisory lock a pooler can take on one backend and
                      release on another. (2) `withStatementTimeoutOption`: index-stats.ts
                      used to issue a SESSION-LEVEL `SET statement_timeout` on a pool built
                      from a connection string, which through a pooler poisons a SHARED
                      backend that is not DISCARDed on release. It now goes in the
                      `options=-c` CONNECTION PARAMETER (the `withPlanCacheMode` pattern), and
                      plan-flip-probe.ts, which had the identical bug, now sets it
                      transaction-locally via `set_config(..., true)` inside its
                      `BEGIN READ ONLY` (`SET LOCAL x = $1` is a Postgres SYNTAX ERROR, which
                      is the 0.17.0 bug, so `set_config` is the parameterizable form). The
                      value is narrowed to a non-negative safe integer before it can reach the
                      wire, because a GUC value cannot be a bind param and anything carrying a
                      space can carry a second `-c`. (3) `mergeConnectionStringOptions`, shared
                      with `TurbineClient.withPlanCacheMode`. KEEP THIS FILE IMPORT-FREE, that
                      is what lets client.ts depend on it without a new edge.

  connection-guard.ts, Zero-import leaf (0.80): surviving a connection the SERVER closes.
                      Three mechanisms. (1) `guardCheckout` / `guardConnection`: pg-pool
                      listens for a client's 'error' only while it is IDLE, so a checked-out
                      client whose socket died emitted an unheard 'error' and NODE EXITED.
                      Every held connection carries a listener for exactly its checkout, and
                      `absorbCheckedOutErrors` puts one on every connection an owned pool
                      opens. A source scan in connection-loss.test.ts requires every
                      `pool.connect()` to be guarded and every `new pg.Client()` to call
                      `guardConnection`. (2) `settleLongIdleCheckouts` (owned pools only):
                      pg-pool evicts an idle connection when it READS the close, which needs
                      the event loop; after a freeze (serverless between invocations) every
                      idle connection is dead and still lendable. A checkout reusing one idle
                      >= LONG_IDLE_SETTLE_MS first waits for `settleEventLoop` (TWO
                      setImmediate hops, since one runs before the next poll), no round trip.
                      (3) `settleEventLoop` also precedes every retry below. Keep it
                      import-free: client.ts, query/, cli/ and powql.ts all share it.

  checkout.ts      , The one checkout seam (0.80): `acquireConnection` (typed E004 +
                      guard) and `openCheckout(pool, opening)`, which retries the OPENING
                      statement (BEGIN, connect()'s SELECT 1) once on a fresh connection when
                      it failed on a dead one (`isStaleConnectionError` in errors.ts, which is
                      deliberately narrower than "is a ConnectionError": a connection that
                      could not be OPENED is not retried). Safe because nothing has run.
                      `$transaction`, `transaction()`, nested writes and `connect()` open
                      here, so a failed BEGIN never reaches their catch and their ROLLBACK is
                      unconditional. THE READ/WRITE RULE: reads outside a transaction retry
                      once (`QueryInterface.readWithTimeout`), writes NEVER do, because a lost
                      connection does not say whether the statement committed. `currentAction`
                      cannot decide that (it is shared instance state a concurrent call can
                      overwrite), so read call sites call `readWithTimeout` explicitly and
                      stale-connection.test.ts pins which methods retry, with the read list
                      checked against reflection. Live net:
                      stale-connection.integration.test.ts freezes the loop for real (a
                      worker terminates backends while the main thread is in Atomics.wait).

  transaction-state.ts, The state one open transaction shares (0.90): whether it is still
                      open (a `tx` captured by an un-awaited promise or a timer is refused once
                      the transaction settles, because its connection may already serve another
                      request), the FIRST statement failure, and the savepoint stack. Blocks
                      that share a parent run one at a time, since two open savepoints on one
                      connection would roll each other back. `commitTransaction` refuses to
                      report success when PostgreSQL answers COMMIT with the `ROLLBACK` command
                      tag (an aborted transaction, no error), and `rolledBackError` builds the
                      error that carries the first failure as `cause`; a retryable first
                      failure keeps its class so `$retry` still retries (a `LockNotAvailableError`
                      included, which used to collapse to `SerializationFailureError`); any
                      other first failure is `TransactionRolledBackError` (E019), for the
                      transaction and a rolled-back savepoint block alike, and the pipeline
                      COMMIT-answered-with-ROLLBACK path goes through the same function. A callback that returns
                      with work still running rolls back (`unawaitedWorkError`, E003). Shared
                      by `$transaction`, nested blocks and raw `transaction()`.
                      Also tracks whether PostgreSQL has ABORTED the transaction (per
                      savepoint tick): the next statement is refused locally with the first
                      failure's class (retryable) or E019, never sent to come back as an
                      untyped 25P02; a successful `ROLLBACK TO` ends the abort. Each nested
                      `tx.$transaction` gets its own `TransactionScope` handle (`withBlock`);
                      a statement through an outer handle while an inner block is open is
                      E003. `withSavepoint` is the handle-less savepoint one multi-statement
                      write runs in. `runRaw` / `screenRaw` refuse transaction-control SQL on
                      the raw paths (via transaction-control.ts); raw `transaction()` keeps
                      SAVEPOINT / RELEASE / ROLLBACK TO.

  transaction-outcome.ts, How every transaction on a connection of its own ends:
                      `completeTransaction` (body, COMMIT, settlement) and
                      `rollbackOnServer`, shared by client.ts and query/ (which
                      cannot import client.ts) and pipeline.ts. A rollback is
                      reported only on the server's word. An unanswered COMMIT on
                      PostgreSQL, MySQL or Neon WebSocket is E021, with the
                      connection discarded. SQL Server and PowDB retain the driver's
                      COMMIT error. A
                      release that throws never replaces the outcome. `api`
                      undefined is Turbine's own transaction, whose statement
                      timeout is reported as the transaction's outcome. A nested
                      block whose ROLLBACK TO is not acknowledged dooms the outer
                      transaction (`TransactionState.doom`), so no COMMIT follows.

  transaction-control.ts, Zero-import leaf (0.90): `findTransactionControl(sql, syntax)`
                      finds BEGIN / COMMIT / ROLLBACK / SAVEPOINT / RELEASE / SET
                      TRANSACTION / PREPARE TRANSACTION and the rest at statement STARTS,
                      with per-engine lexical rules (`ControlSyntax`: postgresql, mysql,
                      sqlite, mssql), so a word in a comment, literal or quoted identifier is
                      never a statement. Ambiguity reads as quoted (a missed statement goes
                      through as before; an invented one would refuse a valid query). NOT a
                      second splitter: `src/test/fx-tx-control.test.ts` holds it to
                      `cli/sql-statements.ts` over an adversarial corpus. Kept out of cli/
                      because library code imports one CLI file only (schema-sql.ts ->
                      `cli/destructive.ts`), and the CLI tokenizer would land in every engine
                      and edge bundle.

  global-filters-config.ts, `globalFilters` checked at CONSTRUCTION (0.90). The config is
                      keyed by client ACCESSOR (`blogPosts`) while the builder looks filters
                      up by TABLE name, so a key that names neither was a filter applied to
                      nothing, which for a tenancy boundary is the worst way to fail.
                      `normalizeGlobalFilters` maps every key to its table, refuses an unknown
                      key and a static filter naming no column or relation, runs each static
                      filter through `foldWhereFor` so its WHOLE shape is checked at every
                      depth (a relation filter value like `author: { is: 5 }` used to pass
                      construction and fail the first query on that table, i.e. a request),
                      prefixes any E003 with `globalFilters["<key>"]`, and returns the map
                      the builder reads. `tableAccessorName` is the ONE place the accessor
                      name is derived. `assertStaticFiltersCompile` then compiles every static
                      filter through a real `QueryInterface.buildFindMany` with the client's
                      dialect (first each table alone, so an error names the filter that holds
                      it, then all together), so any value a query would refuse throws from the
                      constructor. `assertNoFilterCycle` refuses static filters that reach their
                      own table through relation filters, directly or via another table's
                      filter, naming the chain (it was a `RangeError` on every query). Function
                      filters are never called at construction: they are checked per query by
                      the resolver, and where.ts's `filtersBeingApplied` stack applies each
                      table's filter once per chain (a relation leading back to a table whose
                      filter is being compiled reads unfiltered).

  supplied-pool-types.ts, Turbine's column readings on a pool the CALLER supplied (0.90).
                      On an owned pool the int8 / UTC-temporal parsers are registered on the
                      pg module; a supplied pool keeps the caller's parser table, so Turbine
                      attaches its parsers to each of its OWN queries as a query-level `types`
                      (node-postgres reads it in place of the connection's). Every type
                      Turbine does not govern falls through to the table the query would have
                      used, so the caller's own parsers still apply, and the caller's own
                      queries on that pool are untouched.

  diagnostics.ts   , The `diagnostics` client option (0.90): `resolveDiagnostics(config, env)`
                      returns a frozen `{ mode, advice, cacheCheck }`. Mode defaults to
                      'production' when NODE_ENV is 'production' OR there is no `process`
                      (edge), else 'development'; resolved ONCE at construction and handed to
                      every query interface the client builds. Also reads the legacy
                      TURBINE_DISABLE_CACHE_CHECK / TURBINE_CACHE_CHECK_SAMPLE. E003 on an
                      unknown mode or key, a non-boolean `advice`, a sample outside (0, 1].
                      Imports only errors.ts. The ONE NODE_ENV reader in the library, with no
                      exceptions: powql.ts's unknown-option advice and no-limit warning go
                      through the client's logger and `diagnostics` since 0.90, and the
                      env-scan test's PENDING allowlist is empty. `advice` gates
                      the builder's advice (`this.advice`), the relations.ts advice
                      (`whereMod.adviceLogger(qi)`), option-surface's unknown-option
                      warning, utils.ts's redundant sort term and prisma-compat's option
                      advice; `cacheCheck` drives the builder's cache cross-check. Explicit
                      `cacheCheck` beats the legacy variables, which beat the mode default;
                      `TURBINE_DISABLE_CACHE_CHECK=1` wins over the sample variable.

  logger.ts        , The pluggable logger (0.90). `TurbineLogger` has optional
                      debug/info/warn/error methods called as `(message, entry)`, a missing
                      method drops the level (`{}` silences Turbine), a throwing method is
                      ignored, and `this` is kept. `TurbineLogEntry` = `{ code, table?,
                      operation?, error?, ... }`. `consoleLogger` prints `[turbine] message`
                      (plus the error when the message ends with ':'), looking `console` up
                      per call. `resolveLogger` is the E003 validator; `logTo` the one send
                      path. No line carries a bound value, whatever `logQueryParams` says.
                      Warn-once dedup is process-wide (a second client's logger does not see
                      a line the first already emitted). `CLIENT_LOG_CONTEXT`
                      (`Symbol.for('turbine-orm.clientLogContext')`) hands the client's
                      logger + diagnostics to prisma-compat. Only this module and seed.ts
                      call `console` directly by design. The types (`TurbineLogger`,
                      `TurbineLogEntry`, `TurbineLogCode`, `TurbineLogLevel`) and the
                      diagnostics types are exported from the package root; the runtime
                      `LOG_CODES` array is not. `src/test/fleet-diagnostics-env-scan.test.ts`
                      enforces both rules (one NODE_ENV reader, one console caller) over
                      `src/` minus `test/` and `cli/`, with a PENDING allowlist (now empty)
                      whose entries must still have a hit. The engine introspectors (sqlite,
                      mysql, mssql) take `IntrospectOptions.logger` and pass it to
                      `deriveEngineRelations`.

  log-codes.ts     , `LOG_CODES`, the closed list of every log `code` (50 at 0.90). The
                      CODE is the stable contract, the message text is not (STABILITY.md).
                      Library code imports it as a TYPE only (`TurbineLogCode`), so an
                      emitter cannot invent a code; the tests import the array, one test per
                      code plus a scan that fails on a code nothing emits.

  client.ts        , TurbineClient wraps a pg.Pool and auto-creates typed table accessors
                      via Object.defineProperty. Manages middleware ($use), transactions
                      ($transaction with SAVEPOINTs for nesting, isolation levels, timeouts,
                      and a sessionContext option that set_config()s txn-local GUCs for
                      Postgres RLS, plus the $withSession shorthand), typed raw SQL
                      (client.sql<T> -> typed-sql.ts), realtime ($listen/$notify ->
                      realtime.ts), raw SQL tagged templates, and pipeline batching.
                      Registers int8 parser
                      once (static flag) so bigint comes back as number. Also exports
                      PgCompatPool / PgCompatPoolClient / PgCompatQueryResult interfaces
                      and accepts an external pool via TurbineConfig.pool for serverless
                      drivers (Neon, Vercel Postgres, Cloudflare), when an external pool
                      is supplied, Turbine does NOT call pg.types.setTypeParser and
                      disconnect() becomes a no-op (caller owns lifecycle). TurbineConfig also
                      carries the relation/wire tuning added in 0.26.0:
                      `relationLoadStrategy: 'join' | 'batched' | 'auto' | 'flatten'` (client default,
                      overridable per query → query/batched-loader.ts; 'auto' is the 0.41.0
                      implicit default: join plan with per-relation batched fallback on
                      proven-unindexed correlation columns, event tag 'auto-batched',
                      composite-key/unknown relations always stay join), `jsonEncoding: 'object' |
                      'positional'` (lean `json_build_array` wire encoding for `with`
                      subqueries; 0.71: POSITIONAL IS THE POSTGRESQL DEFAULT and is also a
                      PER-QUERY arg on FindManyArgs/FindUniqueArgs. `json_build_object`
                      repeats every key on every row and `json_build_array` does not: server
                      time 0.685ms -> 0.350ms and 152 KB -> 100 KB on the L2 shape, which is
                      the whole of the nested-read gap. Rows are byte-identical, and the
                      value-fidelity `::text` casts survive because `buildJsonRow` drops only
                      the KEYS and passes each expression verbatim. THE DEFAULT AND THE
                      REFUSAL READ ONE CAPABILITY, `dialect.capabilities.positionalJson`
                      (0.90; both read `dialect.name === 'postgresql'` before), deliberately
                      NOT `buildJsonArray` being present: every engine spreads
                      `postgresDialect`, so a presence test hands them all positional (THE
                      INHERITANCE TRAP, see dialect.ts in docs/architecture/engines.md). `buildSelectWithRelations` refuses
                      positional with E017 on that same key, so the default can never select
                      an encoding the builder then refuses; a second question for either
                      would be a second authority, free to drift. The `fm:` and `fu:` cache keys carry a
                      `|je=` segment emitted for BOTH values (never only the non-default one,
                      so the key cannot depend on what the client default happens to be):
                      serving a positional template to an object-expecting parser is SILENT
                      WRONG ROWS, not an error, and the dev-only `crossCheckCache` is what
                      caught it in test, which is exactly why the key segment and not the
                      cross-check is the fix. Two consequences worth knowing: `flatten` on
                      Postgres now falls back for everyone who does not ALSO pass
                      `jsonEncoding: 'object'` (a plan change with no error, warned once), and
                      flipping the default made five assertions VACUOUS, including a PII test
                      matching the JSON KEY literal `/'secret'/` that would have passed with
                      the column fully projected. Assert the COLUMN REFERENCE, which both
                      encodings emit. The strategy-fuzz suite now carries encoding as a
                      differential axis plus an arm exercising all 15 JSON_WIRE_COERCION_OIDS
                      types), and `utcTimestamps` (default true; see parseDbDate
                      in query/utils.ts). 0.54 widened the read half of `utcTimestamps` from
                      OID 1114 alone to the whole zone-less temporal set, 1114 `timestamp`,
                      1082 `date`, 1115 `timestamp[]`, 1182 `date[]`, via the shared
                      `registerUtcTemporalParsers()` in query/utils.ts (cli/studio.ts and
                      cli/mcp.ts build raw pools and call the SAME helper, so a Studio cell
                      cannot render a different instant than the app reads). `date` therefore
                      reads at UTC midnight instead of the process's local midnight: a silent
                      EPOCH-value change for any process not running in UTC, and the fix for a
                      read-modify-write loop that walked the stored day backwards east of UTC
                      (the write half already rendered UTC components). Two statics now, not
                      one: `utcTimestampParserMode` is settled by EVERY client (external pools
                      included, since registration is process-global and they read through it,
                      so they take part in `assertUtcTimestampsAgree`), while
                      `utcTimestampParsersRegistered` gates the actual registration to
                      Turbine-OWNED pools. Also `planCacheMode: 'auto' | 'force_custom_plan' |
                      'force_generic_plan'` (0.54, Postgres-only, unset by default = nothing
                      emitted): pins the backend's custom-vs-generic plan choice, since PG
                      promotes a NAMED prepared statement to a value-blind generic plan on its
                      sixth execution and never reverts, which is wrong for a skewed predicate
                      (`count()` is the Turbine shape exposed; `findMany`/`findFirst` bind
                      `LIMIT $n` and are much less so). Applied as the `options=-c
                      plan_cache_mode=...` CONNECTION PARAMETER via `withPlanCacheMode`, never
                      a post-checkout `SET` (pg hands the client to the waiting caller in the
                      same tick it emits 'connect', so a `SET` there races the caller's first
                      query through pg's deprecated same-client queueing); a `?options=` on
                      the connection string or `PGOPTIONS` is APPENDED to, never replaced,
                      because pg's ConnectionParameters lets the URL win. Validated against the
                      frozen `PLAN_CACHE_MODES` at construction (a GUC value cannot be a bind
                      param, so the closed enum IS the injection boundary, and the emitted
                      literal is the matched MEMBER, never the caller's string), gated on the
                      `supportsPlanCacheMode` dialect flag (E017), owned pools + owned string
                      `replicas` only (external pool = no-op + one always-on warning). ALL config
                      validation now runs BEFORE any process-global side effect, so a throwing
                      constructor cannot leave the parser mode settled. `streamIdleTimeoutMs`
                      (see query/stream-idle.ts) and `sqlComment` (resolved after the other
                      config validation and before any process-global side effect, handed to
                      every query interface as `_sqlCommenter`; `pipeline()` and `runBatch`
                      comment each deferred query with its own model and action, see
                      query/sql-comment.ts) are client options since 0.90. `logger` and
                      `diagnostics` (0.90) are validated FIRST in the constructor; every line
                      the client writes goes through `logTo(this.logger, ...)` with a code from
                      log-codes.ts. Construction warnings (unknown config key, planCacheMode
                      ignored, prepared statements on a pooler, connection option ignored on
                      an external pool) are ALWAYS ON, whatever `diagnostics` says; `logging:
                      true` lifecycle lines go to `debug`. `$listen` reconnect lines moved from
                      console.error to warn (`listen-reconnecting`). A nested
                      `tx.$transaction` callback receives its own `TransactionClient`;
                      `poolerEndpoint` fills an unset host and port from PGHOST / PGPORT
                      before pooler detection; `closableRawClient` (the `$connection()` and
                      raw `transaction()` client) refuses `end` / `connect` and hides
                      `connection`.

  errors.ts        , Error hierarchy rooted at TurbineError. Each error has a code
                      (TURBINE_E001-E021). wrapPgError() translates pg driver errors
                      (23505, 23503, 23502, 23514, 23P01, 40P01, 40001) into typed
                      Turbine errors. 0.90: 42P05 and 26000 (a named prepared statement
                      the server connection already holds, or never prepared, which is
                      what a transaction-pooling endpoint produces) are `ConnectionError`
                      (E004) carrying `sqlstate` and `PREPARED_STATEMENT_POOLER_HINT`
                      (direct endpoint, `preparedStatements: false`, or PgBouncer 1.21+
                      with `max_prepared_statements` above 0). `TimeoutError.outcome` is
                      `'not-executed'` (never sent, or the server confirmed the cancel:
                      safe to retry) or `'unknown'` (the default, the only answer never
                      wrong); see the timeout note under builder.ts in src/query/CLAUDE.md. 25P02 (in failed
                      transaction) maps to `TransactionRolledBackError` (E019) as a fallback;
                      25P03 (idle_in_transaction_session_timeout, which a cursor stream sets
                      transaction-locally, see query/stream-idle.ts) is `ConnectionError` (E004);
                      the transaction state normally refuses that statement before it is sent. UnsupportedFeatureError (E017) is thrown directly
                      (not via wrapPgError) when a non-Postgres engine hits a Postgres-only
                      feature. 0.65: every TurbineError carries `.docsUrl`
                      (`https://turbineorm.dev/errors#eNNN` via docsUrlForCode) and
                      formatErrorMessage suffixes the message with that link ONCE,
                      idempotently (skipped when a `turbineorm.dev/errors#` link is already
                      in the text, so rewrapping never duplicates it). The errors page has an
                      `<a id="eNNN">` anchor per code; src/test/error-docs-sync.test.ts fails
                      the unit lane when a code has no docs row/anchor or a row outlives its
                      code. Message TEXT stays non-contract (STABILITY.md); the code tag and
                      `.docsUrl` are the stable parts.

  nested-write.ts  , Nested-write engine. Tree-walking create/update that resolves
                      relation fields in `data` (create, connect, connectOrCreate,
                      disconnect, set, delete, update, upsert) into batched SQL inside a
                      transaction, depth-capped at 10. Imported by query/builder.ts.

  observe.ts       , Observability module. Buffers per-minute query metrics in memory,
                      flushes aggregates (count, avg, p50, p95, p99, errors) to a
                      _turbine_metrics table in a separate database. Non-blocking via
                      fire-and-forget INSERT with ON CONFLICT additive merge.

  pipeline.ts      , Batch query execution. Takes DeferredQuery[] and runs all SQL
                      in a single pg round-trip, then applies each query's transform.

  pipeline-submittable.ts, Real pg extended-query pipeline protocol. Uses
                      parse/bind/execute/sync wire messages on pg's Connection
                      (listener-swap pattern, same as pg-cursor) to send all pipeline
                      queries in one TCP flush, true 1-RTT execution.

  serverless.ts    , Edge / serverless driver binding. Exports turbineHttp(pool, schema)
                      which constructs a TurbineClient bound to an external pg-compatible
                      pool (Neon @neondatabase/serverless, @vercel/postgres, Cloudflare
                      Hyperdrive, etc.). Pure TypeScript shim, no extra runtime deps.
                      Published as the `turbine-orm/serverless` subpath export.

  errorMessages scoping, `errorMessages: 'safe' | 'verbose'` is a property of the
                      CLIENT, not of the last constructor to run (0.66). The mechanism is
                      an AsyncLocalStorage scope carrying that client's mode, established
                      around each operation, with a process-wide `clientModesDiverged`
                      fast path so a single-client app establishes no scope at all. TWO
                      rules keep it honest, and both were violated by the first cut.
                      (1) The divergence test belongs at CALL time, inside the accessor
                      wrapper, never at accessor-CREATION time: divergence is a property
                      of the process over TIME, so a delegate hoisted at module load
                      (`const users = db.users`) before a second client is constructed
                      stayed unscoped forever, and the SAFE client was the one that
                      leaked. The `table()` proxy is therefore built unconditionally.
                      (2) The scope must reach the EXECUTION, not the call. `client.sql`
                      returns a LAZY `TypedSqlQuery`, so wrapping the tagged-template
                      call opened and closed the scope before a row was fetched: it
                      compiled, ran, and protected nothing. The mode is passed to the
                      builder as the `runScoped` constructor parameter instead. Entry
                      points that must scope: table accessors, `$transaction`, `raw`,
                      `pipeline`, and `sql`.

  typed-sql.ts     , Typed raw SQL escape hatch (Turbine's TypedSQL). buildTypedSql()
                      turns a tagged template into a parameterized (sql, params) pair -
                      every ${value} becomes $N, impossible to string-concat a value in.
                      TypedSqlQuery<T> is a thenable (await -> T[]) with .one() -> T|null
                      and .scalar<V>() -> V|null. Exposed as client.sql<T>`...`.

  realtime.ts      , LISTEN/NOTIFY pub/sub. createSubscription() checks out a dedicated
                      pooled connection, runs LISTEN "chan" (channel is the one
                      interpolated identifier, strict regex + quoteIdent), and wires the
                      pg 'notification' event to the handler. Exposed as client.$listen()
                      / client.$notify() (pg_notify($1,$2)). Subscriptions are tracked and
                      force-released on disconnect(); serverless HTTP pools (no persistent
                      connection) throw a clear error instead of hanging.
                      0.80: a lost LISTEN connection reconnects with exponential backoff
                      (`ListenOptions`: reconnect / onError / onReconnect), default on;
                      NOTIFY is not durable, so onReconnect is the caller's cue to resync.

  seed.ts          , `defineSeed()` and the runner behind `turbine seed`. Loads the user's
                      seed module, opens a TurbineClient for it, and awaits the callback.
```
