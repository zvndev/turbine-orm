# Engines and the dialect seam

Read this before editing the modules it covers. Nothing loads it automatically. It continues the root `CLAUDE.md`, whose rules still apply.

```
src/
  sql-placeholders.ts, Zero-import leaf (0.90) every non-PostgreSQL engine entry shares.
                      `scanPlaceholders(sql, 'mysql' | 'sqlite' | 'mssql')` finds placeholders
                      outside string literals, quoted identifiers and comments under THAT
                      engine's lexical rules, and `rewritePositionalPlaceholders` maps `$n` to
                      `:pN` (SQLite, MySQL) or `@pN` (SQL Server), so `rawUnsafe(text, ...values)`
                      takes `$1..$n` on every engine (SQLite read `$1` as a parameter NAMED
                      `$1`, MySQL rejected it, SQL Server read it as a MONEY literal). A `?`, or a
                      `$n` past the values given, is E003; with no values the text is untouched.
                      MySQL's pool shim also expands a list bound as one `IN (:pN)` into one
                      placeholder per element, padded to the next power of two by repeating the
                      last element (at most 17 texts per base statement), refusing a statement
                      whose placeholders, list elements included, pass 65,535 (E003). Deliberately NOT `cli/sql-statements.ts`: that lexer is
                      PostgreSQL's grammar (dollar quotes, `E''`, nesting comments) and has no
                      backtick / bracket identifiers, `#` comments or MySQL backslash escapes;
                      different grammars, not a second lexer for one. Ambiguity reads as quoted.

  adapters/        , Database adapter layer for Postgres-compatible engines.
                      cockroachdb.ts + yugabytedb.ts override the operations with
                      compatibility gaps (migration locking, introspection SQL); alloydb
                      and timescale are pass-through adapters defined in index.ts.
                      Everything else falls through to standard PostgreSQL. Published as
                      the `turbine-orm/adapters` subpath export.

  dialect.ts       , The real multi-engine SQL seam (Phase-0 complete). Query generation,
                      DML, DDL, migration-tracking SQL, transactions, streaming, and
                      introspection all route through the `Dialect` contract; the package
                      stays PostgreSQL-native by default via `postgresDialect`. Key parts:
                      • `resultStrategy: 'returning' | 'reselect' | 'output'`, how a write
                        surfaces its affected rows. `returning` = trailing `RETURNING *`
                        (Postgres, SQLite ≥ 3.35); `reselect` = run the write then a
                        follow-up SELECT by PK/where (MySQL, no RETURNING); `output` =
                        rows come back from the same statement via `OUTPUT INSERTED.*` /
                        `MERGE` (SQL Server). The executor branches on this.
                      • Driver abstraction, engines bind via the external-pool seam
                        (`PgCompatPool` / `TurbineConfig.pool`); each engine ships a thin
                        pool shim (`SqlitePool`/`MysqlPool`/`MssqlPool`) plus
                        `paramPlaceholder`, `quoteIdentifier`, and tx-keyword hooks
                        (`begin/commit/rollback/savepoint/buildSetSessionConfig`).
                      • `capabilities: EngineCapabilities` (0.90), REQUIRED: what the engine
                        can do, one fresh frozen literal per engine
                        (`Object.freeze({ ... } satisfies EngineCapabilities)`), 37 required keys
                        plus the optional `tupleCursorPredicate` (38 on PostgreSQL):
                        query shape (`distinctOn`, optional `tupleCursorPredicate`, `positionalJson`, `nullsOrderingClause`,
                        `nullsSortHigh`, `insensitiveInList`), value semantics
                        (`jsonDocumentEquality`, `jsonObjectKeysAsWritten`, `jsonExtractTyped`, `jsonExactNumericCast`,
                        `numericTextComparison`, `enforcesForeignKeys`,
                        `utcTimestampRewrite`, `paramTypeCasts`, `namedEnumTypes`,
                        `structuredValueColumns`), writes (`maxBindParameters`,
                        `maxInsertRows`, `chunkBindParameters`, `upsertConflictTarget`, `setClauseOrder`,
                        `reselectLocksRows`, `integerDivision`, `updateExpressions`,
                        `bulkUpsertAppliesRepeatedKeys`, `skipDuplicatesCountsSkipped`,
                        `partitionLimitPushdown`),
                        connections and transactions (`readOnlyTransactions`,
                        `connectionParameters`, `backendCancel`, `idleTransactionTimeout`,
                        `abortsTransactionOnError`, `classifiesCommitAnswer`, `connectionDriver`,
                        `preparesEveryStatement`, `statementSyntax`, which picks the lexer
                        transaction-state.ts screens raw SQL with) and DDL (`inlineForeignKeys`,
                        `unboundedTextKeys`). Every site that asked `dialect.name ===
                        '<engine>'` a capability question reads its key instead, so a
                        dialect built from an engine dialect under another name gets that
                        engine's answers rather than whichever side of a name test its name
                        fell on. A required key is the inverse of an optional hook: adding
                        one fails the build in all five engine files until each states its
                        value, and the spread cannot supply it because each literal is the
                        engine's own. `maxBindParameters(dialect)` reads
                        `capabilities.maxBindParameters` (`Infinity` is no limit), and
                        writes.ts `statementSizes` reads `capabilities.maxInsertRows` (SQL
                        Server 1000; an `onConflict` MERGE is not bound by it) and
                        `capabilities.chunkBindParameters` (SQLite 250, every other engine its
                        `maxBindParameters`; a dialect without the key splits at its limit).
                        A dialect with no `capabilities` is refused with one E003 by
                        `assertDialectCapabilities` (dialect.ts), which every public entry
                        point that takes a dialect calls: `TurbineClient` (and so
                        `turbineHttp`), `QueryInterface`, `schemaToSQL` and `introspect`.
                        `src/test/capabilities-guard.test.ts` pins every value per engine,
                        requires each engine's object to be its OWN and frozen, builds the
                        same ops under a renamed copy of each engine dialect and requires
                        identical SQL and the same `$transaction({ readOnly: true })`, and
                        SCANS `src/` (whole files, so a wrapped test is found) for every
                        way of testing the name: a comparison or `Object.is`, a switch,
                        `.has` / `.includes` / `.get` / `Object.hasOwn` / `in`, a keyed
                        lookup, a value read off the name, the name destructured or
                        aliased, a dialect bound to a name not ending in `dialect`, and a
                        comparison with, or a collection of, engine-name literals. The
                        allowlist (expr.ts GREATEST / LEAST / now() rendering, schema-sql.ts
                        DEFAULT spelling, error-hint lookups and their keyed maps, three
                        names passed on as error text, two dialects read for transaction
                        keywords, grammar branches inside the statement lexers) pins each
                        entry to a rule and an EXACT site count, so a new site in an exempt
                        file fails, and so does an entry whose sites are gone. The
                        `supports*` flags below are still top-level and inherited; moving
                        them in is 0.91 work.
                      • Capability flags, `supportsReturning`, `supportsVector`,
                        `supportsListenNotify`, `supportsRLS`, `supportsAdvisoryLock`,
                        `supportsILike`, `aggSupportsInlineOrderBy`, `jsonPathSupport`,
                        `supportsPlanCacheMode` (0.54, Postgres true / every other engine
                        explicitly false since they spread postgresDialect; it speaks for the
                        DIALECT, not the server, so a wire-compatible engine on
                        postgresDialect with no `plan_cache_mode` is accepted here and
                        refuses the connection parameter itself instead of raising E017).
                        Builders/client throw `UnsupportedFeatureError` (E017) when a flag
                        is false instead of emitting broken SQL.
                      • Additive hooks, `wrapJsonSubresult` (SQLite `json(...)`, MSSQL
                        `ISNULL(…, '[]')`), `aggSupportsInlineOrderBy` (forces the
                        inner-subquery rewrite for ordered to-many on MySQL/SQLite),
                        `castAggregate`, `buildInClause`/`inClauseParam`, `buildLimitOffset`
                        (SQL Server `OFFSET/FETCH`; since 0.65 also sqlite + mysql, whose
                        grammars reject a bare `OFFSET` so offset-without-limit emits
                        `LIMIT -1` / `LIMIT 2^64-1` respectively), `buildUpdateStatement`/
                        `buildDeleteStatement` (mid-statement `OUTPUT`), and
                        `buildRelationSubquery` (SQL Server's `FOR JSON PATH` override).
                        `openStream()` and the engines' `DialectIntrospector` round out the
                        seam. `postgresDialect` has NO `introspector` since 0.90:
                        `introspect()` reads the PostgreSQL catalog itself when a dialect
                        has none, and the field reached introspect.ts through a dynamic
                        import that a non-splitting bundler inlines WHOLE, so the catalog
                        reader rode in the serverless entry and every engine entry (about
                        4 to 6 kB brotli each) for a function none of them call.
                      • Value-parity hooks (0.90), each ABSENT on `postgresDialect`, so the
                        spread that builds every engine dialect inherits nothing and a
                        presence test is sound (the inverse of the trap below: an engine
                        opts in by defining the hook on its own dialect, and PostgreSQL's
                        SQL is unchanged). `averageArgument(ref, type)` widens the `AVG`
                        input (MySQL and SQL Server; used by SELECT and HAVING alike in
                        aggregates.ts), because SQL Server averages an INT as an INT and
                        MySQL as a DECIMAL with four more digits. `decodeColumnValue(type)`
                        (SQL Server: json/jsonb, stored as NVARCHAR) is resolved once per
                        column in the row parser's `getCellKinds` and cached per table in
                        `dialectDecodeCache` as a `CELL_DIALECT` cell, so top-level and
                        nested rows decode the same way; it keys on the METADATA type, so a
                        schema introspected from SQL Server (`nvarchar`) still reads text.
                        (The SQL Server row cap of a plain `INSERT ... VALUES` is
                        `capabilities.maxInsertRows`, above.) `checkTextWrite(table, column, columnType, value)`
                        (SQLite only) returns a refusal for a string SQLite's type affinity
                        would store as TEXT in a numeric or boolean column; writes.ts
                        `coerceWriteValue` throws it as E003. Presence-gated, which is sound
                        here because no dialect spreads SQLite's. The type match is anchored
                        on whole type names, since a recorded type can be an enum's name.
                      • `buildEnumColumn(column, labels)` (0.90): MySQL inline `ENUM(...)`,
                        SQLite `TEXT` + CHECK, SQL Server `NVARCHAR` + CHECK over `N'...'`.
                        `schemaToSQL` emits `CREATE TYPE ... AS ENUM` only when
                        `capabilities.namedEnumTypes`; any other engine without the hook
                        gets E017 for an enum column (the inheritance trap again). Off
                        PostgreSQL an undeclared enum or an empty label list is E003, an
                        enum array E017, and a MySQL label with a backslash E003.
                      • `escapeLikePattern` (0.66), per-engine LIKE metacharacter
                        escaping for a bound `contains` / `startsWith` / `endsWith`
                        operand, defaulting to the shared `escapeLike` (the
                        SQL-standard `\` `%` `_`, paired with the `ESCAPE` clause the
                        builders always emit, which names `dialect.likeEscapeCharacter ?? '\'`). SQL Server overrides it because
                        T-SQL's `LIKE` ALSO treats `[` as opening a character class,
                        so `{ contains: '[draft]' }` silently means "contains any one
                        of d, r, a, f, t" there while every other engine reads the
                        value literally. Not injection (the operand stays bound), a
                        WRONG ANSWER, and a property of the engine's pattern grammar
                        rather than of the SQL text, which is what makes it a dialect
                        hook. Whatever a dialect returns must be escaped for its own
                        `likeEscapeCharacter`; the build and cache-hit param-collect
                        paths call the one hook, so they cannot drift.
                      • `likeEscapeCharacter` (0.90), the character `buildLikeClause`
                        (where.ts) names in `ESCAPE '<c>'`; absent on `postgresDialect`,
                        so nothing inherits it, and absent means `\`. MySQL names `!`:
                        in MySQL's default `sql_mode` `'\'` never closes, so every LIKE
                        filter was a syntax error on a caller-supplied pool without
                        `NO_BACKSLASH_ESCAPES` (Turbine sets that mode only on pools it
                        opens, and never runs a session `SET` on a caller's pool). A dialect
                        that sets it must define `escapeLikePattern` for the same
                        character. MySQL's `buildJsonObject` writes a key holding a
                        backslash as `CONVERT(X'<hex>' USING utf8mb4)` for the same reason.
                      • `buildPartitionLimit` (0.66), the per-correlation-key row bound
                        the batched relation loader pushes DOWN into its follow-up
                        query. That follow-up is one flat `WHERE fk = ANY($1)` over
                        every parent's children, so a trailing `LIMIT n` would cap the
                        TOTAL rather than the per-parent count; the hook wraps the
                        compiled child SELECT in `ROW_NUMBER() OVER (PARTITION BY fk
                        ORDER BY …) <= $n` instead. OPTIONAL, and absent means the
                        loader fetches every matching child and slices client-side,
                        which is what every engine did before: correct, but unbounded
                        in bytes over the wire (measured, 200 parents x ~505 children
                        with `limit: 3`, 101,000 rows fetched to keep 600, +52.9 MB
                        peak heap against +0.5 MB for the join plan). PostgreSQL only
                        in this release (gated on `capabilities.partitionLimitPushdown`);
                        the other engines' emitted SQL is unchanged.
                        The built-in wrapper also binds a lower rank for a positive
                        offset. A custom wrapper still gets the upper bound alone
                        (offset + limit); only then is the offset sliced client-side.
                        The client-side limit remains a final bound in both cases.
                      • THE INHERITANCE TRAP, and the rule that follows from it: EVERY
                        engine dialect is built by SPREADING `postgresDialect`
                        (`...postgresDialect` in sqlite.ts / mysql.ts / mssql.ts /
                        powdb.ts), so an optional hook added to the Postgres dialect is
                        INHERITED by all of them and an "is the hook absent" fallback
                        NEVER FIRES. Hit live: the first `buildPartitionLimit` silently
                        enabled the window wrapper on SQLite. It is the same trap
                        behind the `DISTINCT ON` blocker. So ask a capability question
                        of `dialect.capabilities` (add a key to `EngineCapabilities` and
                        set it in every engine's literal), never of hook presence and
                        never of `dialect.name`: a name test hands a PostgreSQL-compatible
                        dialect under another name the non-PostgreSQL answer, and the
                        capabilities guard test refuses a new one. `dialect.name` is left
                        for RENDERING (which SQL text an engine spells), error text and
                        the lexers, each allowlisted with its reason. Those rendering
                        switches become per-engine hooks once engines stop spreading
                        `postgresDialect` (0.91).

  sqlite.ts        , `turbine-orm/sqlite` engine. `turbineSqlite(path | ':memory:' |
                      DatabaseSync, schema, options?)`, synchronous, zero new dependency
                      via Node's built-in `node:sqlite` (Node ≥ 22.5; `better-sqlite3`
                      documented fallback). `sqliteDialect` uses `resultStrategy:
                      'returning'`, `json_group_array(json(...))` nested relations, and
                      `COLLATE NOCASE` (ASCII-only) for insensitive matching. The
                      in-process test / edge / "try it in 10 seconds" engine. Since 0.90 a
                      column the SCHEMA declares boolean or json/jsonb reads back as a
                      boolean / parsed value on every read path. The direct-read half is
                      `resultColumnDecoders`, which reads `StatementSync.columns()` (declared
                      type plus origin table and column, all null for an expression, so a
                      computed column is never decoded) and so needs Node 22.16+ / 23.11+;
                      it is feature-detected, and on the band without it the columns keep
                      reading as stored. The join half is the boolean / json `jsonWireRule`,
                      gated on `driverReportsDeclaredTypes()`, the SAME capability question,
                      so the two halves cannot split into a strategy-dependent type flip.
                      REAL / NUMERIC through a join are carried as `printf('%!.17g')` text
                      and rebuilt (`json_object` rounds to 15 digits on SQLite 3.47 to 3.51).
                      A safe integer binds as INTEGER (node:sqlite binds every JS number as
                      REAL), so integer `divide` truncates and `3` written to TEXT is
                      `'3'`. Since 0.90 `disconnect()` / `end()` close a handle the factory
                      OPENED (path or `':memory:'`; a later query is E004), and the factory
                      closes it if the constructor or the open-time PRAGMAs throw; a
                      `DatabaseSync` the caller passed is never closed. `turbineMysql`,
                      `turbineMssql` and `turbinePowDB` likewise close a pool (or embedded
                      handle) they built when a later step throws (version refusal, an
                      embedded `syncMode` the addon cannot apply, constructor refusal).

  mysql.ts         , `turbine-orm/mysql` engine. `await turbineMysql(url | config |
                      mysql2-pool, schema, options?)`, MySQL 8.0+ via the optional peer
                      `mysql2` (loaded by dynamic import; never a root dep). `mysqlDialect`
                      uses `resultStrategy: 'reselect'` (no RETURNING, write then re-SELECT
                      by PK/where), `JSON_ARRAYAGG`/`JSON_OBJECT` nested relations, and
                      named `:pN` placeholders. A plain `createMany` returns `[]`
                      (count-not-rows); one with `onConflict` re-reads its rows by the
                      conflict key. A `create` re-reads by an exactly known key or is
                      refused with E017 before the INSERT (see writes.ts), and introspection
                      marks an `AUTO_INCREMENT` column `isGenerated` (0.90), so the insert id
                      is used even when another column also has a default. `averageArgument`
                      gives `_avg` over a non-BIGINT integer full double precision
                      (`+ 0E0`); BIGINT keeps its exact DECIMAL average. LIKE escapes with
                      `!` (`likeEscapeCharacter`, see dialect.ts), so an injected pool works in
                      any `sql_mode`; the owned pool still sets `NO_BACKSLASH_ESCAPES`, which
                      only raw SQL now depends on.

  mssql.ts         , `turbine-orm/mssql` engine. `await turbineMssql(url | config |
                      mssql-pool, schema, options?)`, SQL Server 2016+ via the optional
                      peer `mssql` (dynamic import). `mssqlDialect` uses `resultStrategy:
                      'output'` (`OUTPUT INSERTED.*` / `MERGE`), `FOR JSON PATH` nested
                      relations (`buildRelationSubquery` override), `OFFSET/FETCH` paging,
                      and named `@pN` placeholders. 0.90: `capabilities.maxInsertRows: 1000` (a larger
                      `createMany` is chunked in one transaction instead of throwing),
                      `decodeColumnValue` parses json/jsonb, and `averageArgument` makes
                      `_avg` over an integer fractional (FLOAT, or DECIMAL(38,0) for BIGINT
                      so the average stays exact).

  powdb.ts +       , `turbine-orm/powdb` engine (PowDB **≥ 0.7.1**).
  powql.ts            `await turbinePowDB(url | connOpts | pool | { embedded: dir, syncMode?, memoryLimit? }, schema, options?)`
                      (`url` = `powdb://host:port`; networked path probes `serverVersion` and throws
                      `ConnectionError` below 0.7.0)
                      - PowDB, a single-node DB with its OWN query language **PowQL** (not SQL).
                      Two transports: **networked** via the optional peer `@zvndev/powdb-client`
                      (binary TCP), and **embedded** (preview) via the optional peer
                      `@zvndev/powdb-embedded` (in-process napi addon, no server). Both dynamic
                      `import()`, `npm i turbine-orm` still pulls only `pg`. PowQL shares no
                      surface with `SELECT…FROM…WHERE`, so this is NOT a `Dialect`: powql.ts ships
                      a parallel `PowqlInterface` (PowQL generator with the same public method
                      surface as `QueryInterface`, enforced since 0.90 by `implements
                      TableClient`, see query/table-client.ts) wired in via the `queryInterfaceFactory`
                      option on `QueryInterfaceOptions`, `TurbineClient.table()` calls that
                      factory when present, else `new QueryInterface` (SQL engines untouched).
                      powdb.ts holds the driver shims (`PowdbPool` over the client `Pool`;
                      `PowdbEmbeddedPool` over a single `Database` handle), type mapping
                      (Turbine→PowQL `str/int/float/bool/json`; never emits `uuid/datetime/bytes`;
                      `Date`→int micros; an enum column of `schema.enums` → `str` holding the
                      label, via `powdbEnumLabels` in powdb-shared.ts: a non-label is E003,
                      ranges compare in declaration order, ordering it is E017), `powqlSchemaDDL`, `wrapPowdbError`, and `powdbDialect`
                      (`supportsReturning: true`; the Postgres-only flags stay false →
                      `$listen`/`$notify`/RLS/pgvector throw E017). PowDB realities shaping it:
                      writes use the trailing **`returning`** keyword (create/createMany/update/
                      delete), `upsert` reselects by PK (its statement rejects `returning`; a
                      **upsert** follows the shared `upsertWhereMatchesCreate` rule; only a single-column-PK `where` pinned to `create`'s value, with a non-empty `update`, no nested writes and no global filter, uses the native statement. Every other shape looks the row up BY `where` in one flat txn via `upsertLookupFirst` (0.81: it used to take the values from `create`), which is also what keeps a tenant-scoped upsert off another tenant's row; since 0.90, when `where` is pinned to `create` and the lookup misses only because the global filter hides the row, `hiddenConflictIsNotFound` makes it E001 and writes nothing, as on the SQL engines, instead of E008).
                      **PKs: server-assigned `auto` int OR client UUID**, `isGenerated` columns emit
                      PowDB's `auto` modifier (`powqlSchemaDDL`) and let the engine assign the id;
                      otherwise a defaulted string PK gets a client UUID (`applyPkDefault`). No
                      JSON-agg/link-nav (→N+1 `with` loaders incl. **m2m via the junction**
                      `loadManyToMany`, keys chunked at `MAX_RELATION_KEYS=1000`). **`describe`-based
                      introspection** (`introspectPowdbDatabase` in `powdb-introspect.ts`, exported from
                      the `turbine-orm/powdb` subpath) reads a live catalog (`schema` + `describe T`) into
                      `SchemaMetadata` for bootstrap; relations are always `{}` (PowDB has no declared FKs)
                      and the PK is a heuristic, so `defineSchema` stays the relation-aware path. The
                      exec must be RECORD-keyed (zip the raw client's positional rows); a mis-shaped exec
                      that yields zero named tables throws rather than returning an empty schema, and an
                      optional `capabilities` arg gates it (E017 below 0.10). **Relation filters (`some`/`none`/`every`, all
                      cardinalities incl. m2m) resolve CLIENT-SIDE** (`resolveRelationFilters` →
                      literal `in (list)`), NEVER an IN-subquery: PowDB's executor caches a subquery
                      result by plan shape ignoring the literal → a repeated `in (<subquery>)` returns
                      stale rows (a real engine bug, reproduced on the raw addon; it had silently
                      broken the 0.22.0 hasMany/belongsTo filters). Since 0.90 relation filters
                      INSIDE a global filter resolve the same way (`globalFilterWhere`), function
                      filters that reach each other once per chain; they used to make every query
                      on the table E003. A number, bigint or boolean against a Date column is E003
                      (it bound as raw micros), and a whole JSON document in a `where` is E017.
                      **Nested writes** (relation ops in
                      create/update data) route to the shared `executeNestedCreate/Update` engine via
                      `runInImplicitTx` (one flat top-level txn; same hasMany/hasOne/belongsTo coverage
                      as SQL; m2m nested writes unhandled on every backend). Composite-PK columns are
                      `required` only, PowDB has no composite-unique, so per-column `unique` is emitted
                      ONLY for a single-column PK. **Single global write lock, single-writer transactions:**
                      a nested `tx.$transaction` throws E017 (`powdbDialect` savepoint keywords throw), and a
                      RE-ENTRANT `db.$transaction` (opened inside an active tx callback's async context,
                      detected via AsyncLocalStorage, queueing it would deadlock) throws E017; INDEPENDENT
                      concurrent `db.$transaction` calls queue FIFO on the pool-level `PowdbTxGate` and run
                      one at a time (this prevents the networked second-`begin` HANG on the held lock),
                      bounded by `transactionQueueTimeoutMs` (default 30s → TimeoutError; 0/Infinity waits
                      forever). The empty-where guard gates on the COMPILED PowQL filter (like the SQL
                      path), so `{OR:[]}`/`{AND:[]}`/`{NOT:{}}` are refused. `wrapPowdbError` maps BOTH
                      transports: the embedded napi addon tags every error `code:'GenericFailure'`, so
                      it maps by message shape (required/no-value→E010, type-mismatch/Parse/Execution/
                      StorageError→E003, unique→E008) before the networked `.code` switch. **Embedded
                      takes no params array**, so `PowdbEmbeddedPool` materializes each `$N` into
                      a PowQL literal via `encodePowqlLiteral`/`materializePowql`, string
                      escaping matches the engine lexer exactly (`\"` `\\` `\n` `\t`; else raw),
                      injection-safe. Embedded durability is selectable (`syncMode` 'full'|'normal'|'off'
                      + `memoryLimit`, addon ≥0.7.1; `'normal'` moves fsync off the commit path → embedded
                      writes beat SQLite, see benchmarks); checkpoint-bound `disconnect()`, ~4070-byte
                      per-row cap, macOS-arm64/x64 + Linux-glibc only; live regression coverage in
                      `src/test/powdb.integration.test.ts` (CI `powdb-integration` job, in-process, no
                      container). (≤0.6.2 reselect + float-literal workarounds retired in 0.7.0; embedded
                      `syncMode`/`memoryLimit` + `count(*)`-fix picked up in 0.7.1.)
                      **0.12/0.13 parity round (capabilities-gated):** a bound connection resolves
                      `PowdbCapabilities` (`capabilitiesFromVersion`: networked reads the probed
                      `serverVersion`, embedded reads the addon package.json version via the
                      `.cts` optional-peer helper so it compiles under both module targets), and every
                      version-gated feature calls `requireCapability` for a typed E017 with an upgrade
                      hint instead of a raw parse error. **`json` is a first-class column type** (≥0.12):
                      `powqlColumnType` maps json/jsonb columns to `json`, a JS object/array binds as a
                      `PowdbJsonParam` (serialized to canonical JSON text), and `JsonFilter` path
                      filters / orderBy / groupBy compile to PowQL `->` path expressions (segments bound
                      as params; a digit-only string segment binds as an int array index for SQL parity;
                      `contains` and pathless `equals` stay E017). **Doc-field expression indexes** (≥0.13)
                      are declared via `defineSchema` `indexes: [{ docField, path }]` and emitted by
                      `powqlSchemaDDL` (`alter T add index (.col->"seg")`; numeric path segments validated
                      non-negative-integer at build time). Code-first declared indexes carry
                      `IndexMetadata.declared` so they never flip `schemaHasIndexInfo` (the SQL DDL
                      generators do not emit them, so counting them would arm FK-advisor false positives).
                      **Native typed wire** (≥0.13, `nativeRaw` capability): networked pools route through
                      `queryNativeRaw`, so cells arrive pre-typed (int as bigint, datetime as micros); each
                      result is TAGGED with the serving wire and `PowqlInterface` coerces PER-RESULT (never
                      the pool flag), so a genuine str `"null"` survives and groupBy keys (plain + JSON)
                      come back with PG-text parity across transports. **`retryStaleReads`** (networked
                      opt-in) replays a first-statement READ once on a stale-frame `ConnectionError`; the
                      action is threaded per-call so a concurrent op can never turn a WRITE into a replayed
                      insert. **Error reclassification:** `protocol_error` (and the "received unexpected
                      frame" idle-socket shape) now maps to `ConnectionError` E004 (was E003), `.cause`
                      preserved. **0.14/0.15 round (v0.35):** the upstream driver spec
                      (`docs/integrations/powql-for-drivers.md` in the PowDB repo) is the CONTRACT, spec
                      gaps get filed upstream, never reverse-engineered around. Embedded joins the native
                      typed wire: on addon ≥0.14 `PowdbEmbeddedPool.exec` routes `queryWithParams` (real
                      $N binding + the same tagged WireValue decode as networked; `materializePowql`
                      literal-encoding stays as the <0.14 fallback), `nativeRaw` is feature-detected on the
                      opened handle, and `end()` does a real checkpoint-flush `close()`. **Native relation
                      joins** (`serverJoins` capability ≥0.13): explicit `relationLoadStrategy: 'join'`
                      (per-query or TurbinePowdbOptions) compiles eligible top-level relations to INNER
                      PowQL joins (`Child as c join Parent as p on … { __tpk: p.pk, c.cols }`) with the
                      parent where re-emitted alias-qualified; eligibility = no parent limit/offset +
                      unique/PK correlation column + top-level, else silent loader fallback; PowDB's
                      DEFAULT stays the batched loaders / nested projections (never inherits the
                      SQL-side default, 'join' pre-0.41 or 'auto' since). Join and
                      loader paths share one correlation-key normalizer (Date → micros; the old loader
                      Date-identity Map bug and the select-omits-FK bug are fixed; SCOPE, since this
                      line has already misdirected one audit: what is fixed is the loader forcing its
                      OWN correlation column into the child fetch. Nested descendants are safe by a
                      DIFFERENT mechanism, the loader hands `options.with` to the child's public
                      findMany, so each level resolves its own keys, unlike the SQL batched loader
                      which fetches flat and recurses over already-projected rows. Verified live on
                      addon 0.20. Separately, `projectedColumns` keeps the PK through `omit` and the
                      PII filter (0.63): the force-add under `select` used to be undone by the `omit`
                      pass that ran after it, which emptied every m2m relation via `targetByPk`).
                      **Readonly** (≥0.14):
                      `{ embedded, readonly: true }` opens via `openReadOnly`; client-level
                      `readonly: true` fails writes fast locally; both refusal shapes map to
                      `ReadOnlyError` E018 with `reason: 'snapshot' | 'rbac'` (0.15 spec split). The
                      tx-pool proxy in client.ts carries `readonly` + `capabilities` through
                      `$transaction` (review-caught bypass). **explain()** on `PowqlInterface` (and
                      `QueryInterface` via the `explainQuery` dialect hook: PG `EXPLAIN`, sqlite
                      `EXPLAIN QUERY PLAN`, mysql `EXPLAIN`, mssql E017); plan text is diagnostic,
                      middleware does NOT run for explain on any engine. 0.15 itself needed no driver
                      surface (engine-side stats/planner; explain gains est_rows tokens that flow
                      through). **0.16 (v0.36.1):** engine-internal NUL-safe index keys (on-disk
                      index v3, auto-rebuilt on first writable open; a READ-ONLY open rebuilds in
                      memory every open until a writable open persists it, documented on the
                      engines page); driver spec byte-identical, lexer untouched (verified), so
                      a live NUL
                      regression test in powdb.integration.test.ts fails on the 0.15 addon and
                      passes on 0.16. **0.17/0.18 round (v0.39):** wrapPowdbError classifies by the
                      0.17 typed wire error class (`err.wireErrorClass`, networked) BEFORE the
                      generic message regexes but AFTER the detail-extracting message families
                      (class 3→E002, 4→E003, 5→E018 snapshot, 6/7→E004, 8→E008, 9→E004 final,
                      1/2→E003; 0/unknown falls through), so sanitized messages still classify
                      right. **Nested projections (0.18, `nestedProjections` capability):**
                      eligible `with` clauses compile INTO the parent statement as correlated
                      nested-projection blocks (buildFind partitions with → nestedPlans +
                      residualWith; planNestedRelation / buildNestedBlock / attachNestedRows in
                      powql.ts), per-parent order/limit/offset native, childless parents keep
                      []/null, recursion shares one alias counter (t0/t1/…), child JSON re-coerced
                      per column (rowToEntity native policy; date micros→Date). DEFAULT on >=0.18
                      (explicit 'batched' opts out; 'join' also prefers nesting); silent loader
                      fallback for m2m, bigint/bytes child columns, to-one paging, parent
                      distinct, projection-key collisions, ineligible descendants (whole relation
                      falls back), depth >= 10. `nestedProjections` stays OFF in
                      ALL_POWDB_CAPABILITIES (like nativeRaw: it flips real query generation, so
                      only a genuine version probe enables it). Ceiling: lexer verified
                      byte-identical 0.16→0.18, POWQL_LEXER_TESTED_CEILING '0.18', deps ^0.17.0
                      (0.18 npm publish pending upstream; feature lights up via the version
                      probe). Unit tests src/test/powdb-nested.test.ts; live 0.18 coverage in
                      powdb.integration.test.ts skip-gates on the addon version. See
                      `docs/internal/strategy/powdb-parity-matrix.md` (local-only, untracked).

  powdb-shared.ts  , The PowDB engine's zero-cycle LEAF, the same shape pg-types.ts and
                      connection-url.ts use for client.ts / query/. Holds the primitives all
                      three PowDB modules need: identifier quoting (`quotePowqlIdent` /
                      `quotePowqlDotted` over `POWQL_KEYWORDS`), capability gating
                      (`PowdbCapabilities`, `ALL_POWDB_CAPABILITIES`, `requireCapability`),
                      type mapping (`PowqlType`, `powqlColumnType`, `isJsonColumn`,
                      `isPowdbDatetimeColumn`), value coercion (`coerceValue`,
                      `coerceNativeValue`, `rowToEntity`), the `PowdbFloatParam` /
                      `PowdbJsonParam` bind markers, and `isStaleFramePowdbError`. It imports
                      errors.ts and schema.ts and NOTHING else, which is the whole point:
                      powdb.ts re-exports `PowqlInterface` and `introspectPowdbDatabase` while
                      both of those imported the primitives back from it, so the three were a
                      runtime SCC in the largest engine entry, where an initialization-order
                      bug is hardest to trace. `scripts/check-import-cycles.mjs` pass 2 now
                      fails on any cycle under `src/` and its allowlist is EMPTY.
                      powdb.ts re-exports every previously public name EXPLICITLY, never with
                      `export *`, and that distinction is load-bearing: the leaf also exports
                      `isDateColumn` for powdb.ts's own parameter encoder, and a star
                      re-export puts it on the published `turbine-orm/powdb` surface (measured,
                      it was the one key that differed). The subpath's exports are otherwise
                      byte-identical to before the split, 34 runtime keys and 44 declared
                      names.

  engine-config.ts , The client-config seam for EVERY non-default engine factory
                      (`turbine-orm/sqlite`, `turbine-orm/mysql`, `turbine-orm/mssql`,
                      and since 0.75 `turbine-orm/powdb`).
                      Each builds its own driver pool and then hands a TurbineConfig to
                      TurbineClient; each used to list the keys it forwarded BY HAND, which
                      made the forwarded set an allowlist and quietly stranded every option
                      added afterwards (that is how `errorMessages` and later
                      `logQueryParams` became Postgres-only). `EngineClientConfig`
                      inverts the default: every TurbineConfig field is forwarded unless
                      named as excluded. Type declarations only, so it emits no runtime code
                      and is excluded from coverage.
                      THE RULE IS THE FACTORY'S, NOT THE TYPE'S, and 0.75 is what that
                      distinction cost: PowDB extended a four-key `Pick` AND hand-listed the
                      same four keys into `new TurbineClient`, so `globalFilters` reached
                      neither. The 0.74 fix that taught `PowqlInterface` to apply global
                      filters was verified against a recording pool one level BELOW the
                      drop, and shipped unreachable through the public factory. A factory
                      converts by extending this type and DESTRUCTURING its own transport
                      keys out of `options` before spreading the rest, never by listing what
                      goes in. `turbineHttp` (serverless.ts) is the same shape with a
                      different exclusion set, `Omit<TurbineConfig, 'pool'>`: it binds no
                      dialect and pins no prepared-statement mode, so it has no business
                      narrowing those away. Its allowlist was type-only (the runtime already
                      spread everything), which is the kind failure mode: a compile error on
                      a working option rather than a silent drop.
```
