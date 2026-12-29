# src/query/

Claude Code loads this file on its own when you read a file in this directory. It continues the root `CLAUDE.md`, whose rules still apply.

## Modules

```
src/
  query/           , The heart, split into submodules:
    types.ts       , All public query arg types: WhereClause, WithClause,
                      FindManyArgs, RelationDescriptor, WithResult, UpdateOperatorInput,
                      AggregateArgs, JsonFilter, ArrayFilter, HavingClause /
                      HavingFieldFilter (0.53: a groupBy `having` field entry is
                      `(HavingAggregateFilter & WhereOperator) | WhereValue`, so an
                      aggregate filter AND a scalar filter on the grouped value can
                      share one object; plus AND/OR/NOT at any depth. _min/_max
                      operands are the column's own type, not numeric-only),
                      VectorFilter/VectorOrderBy (pgvector distance ops), etc.
    utils.ts       , Pure utility functions: quoteIdent(), escapeLike(),
                      LRUCache (1K entry cap), fnv1a64Hex(), sqlToPreparedName(),
                      OPERATOR_KEYS constant, resolveColumnName() (0.53: THE
                      key->column rule in one place, field map first then
                      camelToSnake validated against the reverse map/allColumns.
                      `toColumn` is it plus the E003 throw, and the value-side
                      passes (write coercion, updatedAt injector, nested-write FK
                      merge) call it directly; they used to read columnMap alone, so
                      a snake_case COLUMN key produced identical SQL with an
                      uncoerced value). Also the zone-less temporal READ parsers
                      (0.54): `registerUtcTemporalParsers()` is the one place OIDs
                      1114/1082/1115/1182 get registered (client.ts, cli/studio.ts,
                      cli/mcp.ts all call it, so the registrations cannot drift),
                      built from `createUtcTimestampParser(fallback)` /
                      `createUtcDateParser(fallback)` and `createPgArrayParser(element)`
                      over pg's arrayParser. Both scalar parsers are regex-driven and
                      DELEGATE anything not a plain `YYYY-MM-DD[ HH:MM:SS[.ffffff]]` to
                      the parser they replace (captured via getTypeParser BEFORE
                      registration), which is what keeps `infinity`/`-infinity` from
                      becoming an Invalid Date; they assemble via setUTCFullYear so 2-3
                      digit and 5-digit years and ` BC` are not silently remapped.
                      `parseUtcTimestampText` stays for known-shape callers only.
                      Also `normalizePagination` (0.73): Prisma's `take` / `skip` folded
                      into `limit` / `offset` ONCE, at the same seams the relation-name pass
                      uses (`QueryInterface.normalizeArgs`, `PowqlInterface.normalizeArgs`,
                      plus `streamRaw`, whose speculative build spreads args and overrides
                      `limit`). `skip` was not a Turbine key at all while `take` was, so
                      `{ take, skip }` silently returned page one; half a recognized pair is
                      worse than neither half, since an unknown key is inert on its own. Not
                      read at each site, deliberately: `take` had SIX
                      `args?.take ?? args?.limit` reads and one of them is the SQL-cache
                      FINGERPRINT, where a miss is not a missing feature but two different
                      pages sharing one cached statement. Below the fold `limit`/`offset`
                      are the single authority and the aliases do not exist. Both spellings
                      of one bound with DIFFERENT values throws rather than picking.
                      pg-types' shipped .d.ts omits array OIDs from its setTypeParser
                      enum and types arrayParser loosely, so both are retyped locally
                      (comment says so); no dependency added.
    filters.ts     , Where-filter type guards + shape fingerprints (isWhereOperator,
                      isJsonFilter/isArrayFilter/isVectorFilter, sortedKeys/sortedEntries,
                      normalizeOrderBy). Kept out of builder.ts so the class stays about
                      SQL assembly rather than filter-shape bookkeeping.
    where-compile.ts, The canonical where-clause enumeration (added 0.36):
                      walkWhere() is THE single key-ordering/branch authority that
                      fingerprintWhere/buildWhereClause/collectWhereParams in builder.ts
                      all consume (kills the 3-way hand-sync drift class behind the
                      0.19.2/0.32.1 cache bugs), plus classifyScalarForSql (column-aware
                      scalar-shape decision) and fingerprintScalarToken (deliberately
                      column-blind for fingerprint byte-stability). Relation sub-wheres one
                      level down (the relation-filter EXISTS body AND the relation
                      `with`-clause `where`) are ALSO consumers now: builder.ts binds a
                      per-target-table WhereHost and drives ONE `buildScopedWhere` /
                      `collectScopedWhereParams` / `fingerprintScopedWhere` trio (over a
                      small `WhereScope` = column qualifier + meta + correlation parent), so
                      no walker is hand-mirrored anymore. The cache cross-check in
                      builder.ts reads the client's resolved `diagnostics.cacheCheck`
                      (0.90; no env read on the hot path): 'every-hit' (development
                      default, throw on mismatch) | `{ sample }` (rate in (0,1], log
                      `cache-mismatch` once per fingerprint then throw) | 'off'
                      (production default). The legacy TURBINE_* variables are read
                      only by diagnostics.ts. A mismatch is `InvariantError` (E020,
                      `invariant: 'sql-cache-lockstep'`), not E003. Two cheaper prechecks in
                      `crossCheckCache` run in EVERY mode (production, 'off' and
                      `sqlCache: false` included): on a miss the collected params must equal
                      the build's (`lastMissParams`, cleared once compared, so no bound
                      value outlives the call), and on a hit the collected count must equal
                      `SqlCacheEntry.paramCount` (`'sql-cache-param-count'`), before anything
                      is sent.
                      0.90 adds two rules here. `relationFilterValueProblem` /
                      `assertRelationFilterValues`: a quantifier (`some` / `none` / `every`)
                      must be a where object and `is` / `isNot` a where object or `null`;
                      anything else is E003 at every depth, global filters and `with`
                      wheres included, because `posts: { some: null }` used to compile to
                      nothing and a deleteMany carrying it deleted the table. And
                      `foldWhere` (`foldWhereFor` for plain metadata): what a where IS for
                      every row, `'empty'` / `'true'` / `'false'` / `'row'`, read from the
                      SQL the compiler would emit, branch for branch (a branch that compiles
                      to nothing is dropped from an `OR` and not negated by `NOT`). Constants
                      come from exactly three places: an empty `in` (FALSE), an empty
                      `notIn` (TRUE), and an `EXISTS` over a constant sub-where. The
                      mass-mutation guard (`userPredicateIsEmpty` in where.ts) refuses
                      `'true'` exactly as it refuses `'empty'`, so `NOT: { OR: [] }` and
                      `{ id: { notIn: [] } }` no longer write every row; anything not
                      provably constant is `'row'`, so folding never refuses a filter that
                      narrows. global-filters-config.ts runs the same fold at construction.
                      An `OR` branch that applies no condition (`{}`, `{ AND: [] }`) is TRUE
                      for its `OR`, as `OR: [{}]` always was (it used to be dropped, so its
                      `NOT` matched every other row); `OR: [{}]` compiles to `(1 = 1)`. A
                      branch emptied by `undefined` is still pruned before this rule. With
                      `options.notNull` (the guard only, via `guardFoldOptions` in where.ts)
                      the fold also reads NOT NULL columns: `not: null`, an empty
                      `contains` / `startsWith` / `endsWith`, a column compared with itself
                      and `hasEvery: []` are TRUE, and a bare to-one filter over a NOT NULL
                      foreign key is TRUE except on SQLite (orphans possible with
                      `foreign_keys` off) and when the target has a global filter. Reads never
                      consult it. `relationCardinalityProblem` refuses `is` / `isNot` on a
                      to-many (E003 naming `some` / `every` / `none`); PowDB calls the same
                      function.

    prepared-statement naming, A where (or having) clause containing a
                      CALLER-WRITTEN `AND` / `OR` ARRAY produces an UNNAMED prepared
                      statement (0.66). `AND: { ... }` written as ONE object is one branch
                      whatever the caller sends, so walkWhere tags it `fixedArity` and it
                      keeps its name. Load-bearing for `acquireSql`, not an
                      implementation detail: a named statement is never deallocated and
                      each pooled connection accumulates its own, which is fine while
                      the set of SQL texts is fixed by the application's code. A
                      combinator array's LENGTH is written into the text, one
                      parenthesized branch per element, so a `where.OR` assembled from a
                      UI multi-select lets a caller mint unbounded distinct statements
                      with no identifier and no value under their control. Measured on
                      PostgreSQL 16: 600 distinct arities left 600 prepared statements
                      and 20.9 MB of resident CachedPlan memory on ONE connection, and
                      200 further executions of an existing shape reclaimed none of it.
                      The mechanism: `markVariableArity()` on the BuilderCtx sets a
                      flag that `buildCacheEntry` reads immediately after the build
                      closure returns and turns into an EMPTY prepared-statement name,
                      so the entry is unnamed at CREATION and a later cache HIT can
                      never hand a warmed template a name. Unnamed is what bounds the
                      server (node-postgres skips `Parse` only for a statement already
                      parsed BY NAME), it is the same mechanism per-query
                      `forceCustomPlan` uses, and it changes NO SQL text. `in: [...]` is
                      deliberately NOT this shape: it binds `= ANY($1)`, one param
                      whatever the list length. Turbine's OWN synthesized wrappers
                      (`mergeGlobalFilter`'s `{ AND: [userWhere, globalFilter] }` and the
                      batched loader's `mergeChildWhere`, and nested-write.ts's
                      `scopeWhereToParent`) have a fixed arity of two and
                      are BRANDED via `markInternalCombinator` / `isInternalCombinator`
                      (query/utils.ts, a `Symbol.for('turbine.internalCombinator')` key:
                      `Symbol.for` for ESM/CJS cross-copy identity like the warn
                      registry, a SYMBOL so the `Object.keys` every where walker
                      enumerates never sees it and no emitted SQL can change), so they
                      stay NAMED. Without the brand every query on a table with a
                      configured global filter would lose its name, i.e. the rule would
                      have penalized precisely the multi-tenant setups it exists to
                      protect. The honest cost: a genuinely fixed two-branch `OR` (a
                      search box over name and email) loses its name too, because the
                      builder sees one call and cannot know whether the length varies
                      across calls. A second bound sits under all of this:
                      `boundedPreparedName` (utils.ts) hands out at most
                      `PREPARED_STATEMENT_BUDGET` (200) distinct names per PROCESS (a
                      `Symbol.for` registry, so the ESM and CJS copies share it), and a
                      statement past the budget is sent unnamed. The first shapes a process
                      runs keep their names, which in practice are its hot ones; a
                      server-side DEALLOCATE cannot do this job, because a pooled query does
                      not know which connection it will run on. Behind a pooler,
                      `preparedStatements` defaults to `false` (client.ts: a connection
                      string, `host` or `port` that `detectPooler` recognizes, on a pool
                      Turbine builds; an explicit `true` there warns, and since 0.90.2 so
                      does an explicit `true` on a supplied `pg.Pool` whose `options` name
                      a pooler, via `suppliedPoolEndpoint`), and
                      `TURBINE_DISABLE_PREPARED=1` turns names off everywhere.
    deferred.ts    , DeferredQuery, QueryInterfaceOptions, middleware/event types.
                      `queryInterfaceFactory` returns a `TableClient` (see below).
    table-client.ts, The table-accessor contract every engine implements (0.90).
                      `TABLE_METHODS` classifies each of QueryInterface's 34 public accessor
                      methods as `read` / `write` / `deferred` (the 15 `build*`) /
                      `primary` (`explain`, `cacheStats`), and `satisfies` a partial record
                      of QueryInterface's keys, so naming a method the class lacks fails to
                      compile. A type-only exhaustiveness check
                      (`EveryQueryInterfaceMemberClassified`) fails the build, NAMING the
                      member, when QueryInterface gains a public member that is neither in
                      `TABLE_METHODS` nor in `SqlInternalMember` (the five SQL-only
                      internals: collectWhereParams, fingerprintWhere, withFingerprint,
                      upsertNeedsLookup, resetUnlimitedWarnings). `TableClient<T, R, M>` is
                      `Pick<QueryInterface, TableMethod>`. `PowqlInterface implements` it,
                      so a missing or mistyped PowDB method is a compile error rather than
                      `undefined` at runtime; PowDB's `build*` throw E017 (it has no
                      deferred query, so `db.pipeline()` / `$transaction([...])` were a
                      `TypeError`) and its `cacheStats()` answers zeros. client.ts's
                      `READ_OPERATIONS` is DERIVED from the `read` entries.
                      `asQueryInterface` is the ONE cast from `TableClient` back to
                      `QueryInterface`, used by both factory call sites in client.ts
                      (`TransactionClient.table`, `TurbineClient.buildTableQI`); it sits next
                      to the check that makes it sound. Type-only imports, so no cycle.
    builder.ts      - QueryInterface class + the execute FACADE. Owns the
                      constructor, connection/middleware/timeout execution, the SQL-template
                      cache (acquireSql + crossCheckCache), findMany/findUnique/findFirst +
                      streaming assembly, count, the async create/update/delete/upsert
                      wrappers (incl. nested-write plumbing), and the shared primitives
                      (q/p/castAgg/toColumn/toSqlColumn/pagination/parseRow, dev NODE_ENV
                      guards). All WHERE / aggregate / write / relation SQL GENERATION now
                      lives in the sibling modules below; builder.ts keeps only thin
                      delegating methods for the cross-module + public + @internal entry
                      points. The seam is a single `BuilderCtx` object literal (built once
                      in the constructor, mirroring the `whereHost` precedent): a
                      privacy-preserving view exposing exactly the class-resident primitives
                      the modules need: live data fields, a `currentSkip` getter/setter, and
                      bound method members. Each module's functions are `export function
                      f(qi: BuilderCtx, …)` and import each other directly; the class holds a
                      `private readonly ctx: BuilderCtx`.
                      SHARED TEMPLATE CACHES (0.90.2): `templateCacheFor` gives every
                      QueryInterface built from ONE options object, for one schema object
                      and one table, the same LRU. Keyed by the options object's IDENTITY,
                      never a fingerprint of its fields, because options change the SQL
                      without being in the cache key; a copy with any field changed (the
                      batched loader's `defaultLimit: undefined` children) is another
                      object and so another cache. `childQueryOptions` memoizes that derived
                      object per original options identity; the reader and its connection
                      stay local to the accessor. Every transaction of a client, and every
                      nested write, builds from ONE options object (`txQueryOptions`,
                      memoized per options object, returning already-tx-scoped options
                      as they are); a fresh `{ ...options, _txScoped: true }` per
                      transaction gave each `$transaction` an empty cache, so every
                      statement in it rebuilt its SQL. No options object (a bare
                      `new QueryInterface`) keeps a private cache. `cacheStats().size` is
                      the shared cache's; hits and misses stay per accessor. A groupBy
                      with a JSON-path key or JSON aggregate target is sent UNNAMED: its
                      aliases are caller text written into the SQL. `aggregate` / `groupBy` are not template-cached
                      but are NAMED since 0.90.2 (`withPreparedName`, the same
                      variable-arity bracket `buildCacheEntry` uses), and the `findFirst` /
                      `findFirstOrThrow` / `findUniqueOrThrow` wrappers pass the inner
                      statement's name through (they used to drop it). `create`,
                      `createMany` and `upsert` are still unnamed.
                      TIMEOUTS (0.90): a per-query `timeout` is a number of ms up to
                      2^31-1, or `0` for NO timeout (the pre-0.90 meaning, and the same word
                      `$transaction`'s `timeout` takes); `queryWithTimeout` maps 0 to no
                      timer, which is load-bearing, since without it the cancellable path
                      armed a 0 ms timer. Negative, NaN or a string is E003 (PowDB's twin
                      check in powql.ts says the same). On PostgreSQL through a
                      node-postgres pool outside a transaction (`cancelsOnTimeout`),
                      `queryCancellable` runs the statement on its own checkout and, at the
                      deadline, sends a protocol cancel (`sendCancelRequest`, utils.ts), then
                      waits at most `CANCEL_GRACE_MS` (2 s): cancelled is `TimeoutError`
                      `outcome: 'not-executed'`; a statement that finished first returns its
                      result late, because reporting a committed write as a timeout invites
                      a double apply; no answer is `'unknown'` and the connection is destroyed
                      rather than pooled busy. Inside `$transaction` the cancel goes to the
                      transaction's connection and the transaction is marked rolled back.
                      Every other engine and pool answers `'unknown'`.
    where.ts        - The whole WHERE web: the top-level and table-scoped
                      build/collect/fingerprint trios, leaf JSON/array/vector/text-search
                      clause builders, operator-clause + column-reference compilation, and
                      the client-level global-filter helpers. Owns the `BuilderCtx`
                      interface. Depends on nothing else in query/ (relation filters build
                      EXISTS inline), so it is the base module the others build on.
                      `textComparedOperand` (0.90) is THE MySQL rule for a value bound
                      against a text column: a number or bigint binds as its decimal text and
                      a boolean as `'1'` / `'0'`, because MySQL compares a number with text
                      numerically (`{ resetToken: 0 }` matched every non-digit token). The
                      where compiler applies it to each operand and list element, writes to
                      the keys they re-read by, and aggregates.ts to having `_min` / `_max`.
    aggregates.ts   - buildAggregate + buildGroupBy and helpers: HAVING clauses,
                      groupBy ordering, DISTINCT-ON sources, JSON-path aggregate targets.
                      Reuses where.ts for WHERE compilation; shared orderBy / row-parse
                      primitives stay class-resident via the ctx. HAVING (0.53) is
                      three pieces around buildHavingClauses: splitHavingField
                      partitions one field entry into aggregate keys (the fixed
                      HAVING_AGGREGATE_FNS map; an unknown `_`-prefixed key is a
                      misspelled aggregate → E003) and scalar operator keys;
                      buildHavingScalarClauses compiles the scalar half against the
                      `havingGroupKeys` map buildGroupBy fills while walking `by`
                      (HavingGroupKey = {kind:'column', field} → whereMod.
                      buildScalarClause, so the whole WHERE operator surface is
                      inherited, or {kind:'expr'} → the JSON group key's re-emitted
                      parenthesized extract), and a field that is NOT a `by` key
                      throws E003 rather than emitting SQL the engine rejects;
                      buildHavingCombinator does AND/OR/NOT recursively, mirroring
                      buildWhereClause's shapes. buildHavingNumericClauses is
                      operand-type-agnostic now (equals/not/gt/gte/lt/lte/in/notIn).
                      0.90: a `_min` / `_max` operand (and each `in` / `notIn` element) goes
                      through `whereMod.textComparedOperand`, since it compares a stored
                      cell; `_count` / `_sum` / `_avg` keep theirs. `assertGroupByKeys` runs
                      before anything reads `by`: missing, a string, an empty array or a
                      `null` entry is E003 naming `by` (the empty case points at
                      `aggregate()`). `_percentile` over an expression (0.91): a key that
                      names no field takes `of` (`planExpressionPercentile`); a field key with
                      `of` is E003. The caller's key never reaches the SQL: the alias is the
                      first free `_percentile_of_<n>`, chosen after every column alias is known.
                      Ordered as `::float8`, read back as a number. `PercentileKeysChecked`
                      (types.ts) makes a non-field key without `of` a compile error on
                      `aggregate`, `groupBy` and both `build*` methods. Each of the four is
                      OVERLOADED: the checked signature first, then one taking
                      `Omit<Args, '_percentile'> & FieldPercentiles<T>` for args of a
                      generic type, where the check is a deferred conditional no `A` is
                      assignable to (a single `A & PercentileKeysChecked<T, A>` signature
                      broke every wrapper generic over its args). A misspelled literal key
                      fails both. The expression alias also skips a name a groupBy key
                      already holds (`resultKeyTaken`). `PercentileArgs` drops the `string`
                      key from its field half by key remapping, never a conditional on `T`,
                      so an untyped table takes `of` and a row-generic wrapper still compiles.
    writes.ts       - Mutation SQL builders: create / createMany / update /
                      delete / upsert / updateMany / deleteMany plus the write-projection
                      helpers (writeReturningColumns / writeReselectSelection / parseWriteRow,
                      the PII column set, optimistic-lock + atomic-operator SET clauses,
                      reselect-by-where). Reuses where.ts; the async execute wrappers stay in
                      builder.ts. Single-row writes take `select` / `omit` (0.80) as a
                      `WriteProjection` (the column list, resolved in builder.ts by the SAME
                      `resolveProjection` reads use, because writes.ts cannot import
                      relations.ts without a cycle). It narrows the STATEMENT (RETURNING /
                      reselect / OUTPUT), and the update + delete template-cache keys carry a
                      `|rt=` segment for it: without one, two calls differing only in `select`
                      shared a statement and the second got the first's columns. PowDB narrows
                      the returned ROW instead (its `returning` takes no column list).
                      `upsertLookupReason` (0.81) is the one authority on when `upsert()`
                      looks the row up instead of running `buildUpsert`'s statement
                      (`where` not exactly one unique key pinned to `create`, an empty `update`, a global filter
                      on an engine without `supportsUpsertUpdateWhere`, and since 0.90
                      `other-unique-key` on MySQL: `ON DUPLICATE KEY UPDATE` has no
                      conflict target and updates whichever unique key collides first, so
                      a `create` that can collide on a key `where` does not pin, the
                      primary key included, could update a row `where` does not name);
                      `buildUpsert`
                      REFUSES the same shapes, since a batched DeferredQuery has no round
                      trip for a lookup. The lookup itself is `upsertLookupFirst` in
                      builder.ts, which also takes nested relation writes and compiles both
                      halves BEFORE the lookup so validity never depends on whether the row
                      exists. `planCreateMany` (0.90) is the one sizing authority for
                      `createMany`: it validates every row once, then `statementSizes`
                      measures the per-row parameter cost from one-row and two-row builds
                      and returns two sizes: `most` (capped by `maxBindParameters` and, for a
                      plain INSERT, `capabilities.maxInsertRows`) and `chunk` (the same under
                      `capabilities.chunkBindParameters`, 0.91), so chunks are sized before any
                      statement is built and no engine's own per-statement check refuses one.
                      A call splits at `chunk`, even one that fits a single statement, EXCEPT
                      an onConflict call with no identity (rows cannot be told apart across
                      statements) and a call on a pool with no `connect()` (`canSplit`, from
                      builder.ts), which keep `most`. SQLite's `chunk` is 250 parameters: its
                      named-parameter lookup is a linear search at prepare AND bind, so a
                      32,766-parameter statement made 40,000 six-column rows take 141 s
                      (1 s at 250).
                      `returning: false` (0.91) is the `COUNT_ONLY` projection (an empty
                      column list): no RETURNING / OUTPUT on a plain insert (MySQL's key
                      re-read selects `1`), identity-only RETURNING for onConflict (so
                      `assertEachRowWrittenOnce` still runs), and every transform answers
                      `{ count }` (`countOf`: rowCount, else rows back); builder.ts sums it
                      across chunks. `createManyProjection` (builder.ts) is the validator:
                      a non-boolean, or `select` / `omit` beside `false`, is E003.
                      `skipDuplicates` with `returning: false` is E017 where
                      `capabilities.skipDuplicatesCountsSkipped` (MySQL only, measured: its
                      skip is a no-op ON DUPLICATE KEY UPDATE, which under mysql2's default
                      CLIENT_FOUND_ROWS counts a skipped row, and a one-row statement returns
                      no `info` to subtract from), refused BEFORE the empty-data shortcut so
                      validity never depends on the rows. `CreateManyArgs`' fifth type
                      parameter `C` types `returning` and defaults to `true | undefined`, so
                      args typed ahead of the call and generic wrappers still resolve to rows
                      (a plain `returning?: boolean` made them a union in an early 0.91 cut). No per-row step
                      searches the column list (0.90.2): the generated-column check reads the column
                      list once per CALL (`generatedStoredColumns`), and the row-shape check
                      compares key sets without ordering them; both used to cost a column
                      search or a sort per row, ~3.6 µs a row. A test counts column-list reads
                      through a proxy and requires the same count for 2 rows and 500. The MySQL
                      reselect (0.90) re-reads a `create` only by a key whose value is known
                      EXACTLY (a supplied primary key, the driver's insert id for a
                      server-numbered key, decided by `isGenerated` when the metadata
                      records it, else a unique key supplied in full) and refuses with E017
                      before the INSERT when there is none: it used to re-read by a guessed
                      key and could return another tenant's row. A write that moves its row
                      out of its own `where` locks by `where` and re-reads by key
                      (`lockMovedRowKey`), and a re-read or lock matching more than one row
                      is E017 and rolls back. A multi-statement write runs in
                      `inOneTransaction` (builder.ts) on one deadline (`deadlineExec`), so
                      `timeout` bounds the whole call. `divide` on a MySQL integer column
                      compiles to `DIV` (truncates, as PostgreSQL does), and a `Date`
                      written to a `date` column binds its UTC day on every SQL engine
                      through the same `utcDateTimeRewrite` gate the where side uses.
    relations.ts    - Relation + orderBy compilation: the json_agg nested-relation
                      machinery (buildSelectWithRelations, buildRelationSubquery,
                      buildManyToManySubquery), the positional-encoding shapes + nested-row
                      parser, the full orderBy surface (plain / JSON-path / vector KNN /
                      relation _count / pick-row), relation _count expressions + their
                      global-filter params, and the with-clause fingerprint + param
                      collectors. Reuses where.ts (WHERE) and writes.ts (PII column set); the
                      last and most connected module. `resolveProjection` (0.64) is THE
                      single select/omit -> column-list authority, for the query's own table
                      and a relation target alike (`resolveColumns` / `resolveTargetColumns`
                      are now wrappers; the only difference is that the top level's "no
                      projection" is `null` for the `*` fast path while a relation gets
                      allColumns). It was two hand-synced implementations and they drifted:
                      the top level threw E003 on an unresolvable name while the relation side
                      FILTERED it out, so `with: { posts: { select: { titel: true } } }`
                      returned `[{}, {}]` and an `omit` typo returned the column it was asked
                      to hide. Worse than a depth inconsistency: the batched loader queries the
                      target table directly and so went through the THROWING path, meaning the
                      two strategies disagreed about whether a query was VALID and `'auto'`
                      picked between them on index coverage and table size. THE RULE, and it
                      has no third outcome: a caller-supplied name resolves to a column or
                      throws. A relation named in select/omit gets its own message
                      (`relationInProjectionMessage` in utils.ts) pointing at `with`, because
                      that is a Prisma habit rather than a typo and the generic text degrades
                      into "Did you mean <exactly what you typed>?". Same rule and same message
                      on PowDB (`PowqlInterface.projectionColumn`). Verified 0.64: EVERY other
                      caller-name site (where, orderBy, distinct, groupBy `by`, aggregate
                      targets, create/update `data`) already threw; projections were the only
                      silent one. 0.65, two projection SHAPE refusals (E003, shared messages
                      in utils.ts): a `select` naming no fields (empty/all-false), and
                      `select` + `omit` together. Both are PRESENCE-decided like the resolver
                      branch itself, and the batched loader re-asserts them on the RAW args
                      (`assertProjectionShape`, before includeKeysForBatching force-adds
                      correlation keys), because evaluated after the force-add an all-falsy
                      select looks populated and the verdict flipped between strategies
                      (review-caught). PowDB: same checks in projectedColumns + the loader's
                      force-add site. Before 0.65 the select branch returned early so the
                      omit half was never even name-validated on SQL engines while PowDB
                      APPLIED select-minus-omit. Studio's chips enforce the pair rule live
                      (choosing select clears omit and vice versa) and its emit drops a
                      stale saved query's omit when select is non-empty.
                      POSITIONAL DECODE PLAN: `makeNestedParser` compiles the
                      positional relation shapes into a plan once per query
                      (`makePositionalRowParser`) that writes each nested row in ONE
                      pass, instead of keyed object, wire-decoded copy, then
                      `parseRow`. It is held to `makeReferencePositionalParser` (the
                      old path, kept as the fallback): field names and cell kinds come
                      from `qi.rowDecodePlan` (parseRow's own plan), cell decodes from
                      `qi.decodeCell`, and the work runs in the reference's order. Any
                      shape it cannot prove identical (duplicate keys or fields, an
                      integer-like or `Object.prototype` key, a `_count__` field, a
                      scalar named like a relation, a top-level relation named like a
                      column) declines the WHOLE query to the reference. Differential
                      net: src/test/positional-decode-plan.test.ts.
    batched-loader.ts, The `relationLoadStrategy: 'batched'` path. Instead of the default
                      single-statement `json_agg` join, runs the base query without relation
                      subqueries, then ONE flat follow-up per relation
                      (`WHERE fk = ANY($1)`, chunked at MAX_RELATION_KEYS=32_000) and stitches
                      client-side. For ordered many-to-many reads, chunk the sources, not
                      the ordered targets for a parent. MySQL can use the junction as a
                      subquery where expanding a target list would exhaust its bind budget.
                      PostgreSQL pushes both rank bounds of eligible hasMany pages into
                      SQL. Apply any remaining per-parent slice before recursing. Runs on
                      the caller's executor/connection; composite-key relations throw E017. Validation
                      is DATA-INDEPENDENT (0.65): there is deliberately no early return on
                      zero parents/keys/children anywhere in the tree walk; each level
                      compiles its child findMany (one SQL string build, nothing executes)
                      before its data-dependent exit, and builder.ts invokes the loader even
                      for an empty base result (and a findUnique miss), so accept/reject
                      matches the join plan's compile-time validation exactly. An unknown
                      relation name is E005 (RelationError), same code and message as the
                      join path. The differential fuzz suite (src/test/strategy-fuzz.test.ts,
                      join-vs-batched acceptance agreement + deep row equality on seeded
                      random args; nightly extended run with a date-derived seed) is the
                      regression net for this whole class.

    flatten (strategy), `relationLoadStrategy: 'flatten'` has no module of its own: the
                      plan is built by `planFlatten` (query/builder.ts) over
                      `planFlattenWith` / `planFlattenNode` (query/relations.ts) and read
                      back by `makeFlattenParser`. An eligible TO-ONE relation compiles to a
                      `LEFT JOIN` with a PREFIXED SCALAR projection (`f0__email`) plus a
                      non-null discriminator column, instead of a correlated
                      `json_build_object` subquery, and the nested object is assembled
                      client-side. Rows are byte-identical to the join strategy's.
                      Eligibility is per relation and every refusal falls back to the
                      default correlated subquery SILENTLY and byte-identically (with a
                      once-only warning gated on `diagnostics.advice`, WARN_NS.flattenFallback,
                      code `flatten-fallback`): to-one only, a
                      PROVABLY UNIQUE target key, no per-relation `limit` / `orderBy`, no
                      `_count` in the nested `with`, no alias collision or over-length alias,
                      and depth < FLATTEN_MAX_DEPTH (10, mirroring the join cap). Four
                      QUERY-level gates turn the whole plan off: `jsonEncoding: 'positional'`
                      (a flattened relation emits no JSON to encode), a dialect that
                      generates relation subqueries itself (SQL Server's `FOR JSON PATH`),
                      `distinct`, and the findUnique family (one parent row means the
                      correlated subquery already runs once). Pagination needs no gate: a
                      unique-key join matches at most one row per parent, so it cannot change
                      the parent row count. The SQL-template cache key carries a `|fl=` +
                      plan-signature segment so a join-planned statement can never be served
                      to a flatten-planned call. SECURITY NOTE: the flat shape must never
                      reach Studio's PII redaction, which walks the NESTED object, see the
                      transform comment in cli/studio.ts's apiBuilder. Tests:
                      src/test/flatten-strategy.test.ts (build-only) and
                      src/test/flatten-parity.integration.test.ts.

    compound-unique.ts, Compound-unique where selectors (0.41): derives selector names
                      (`orgId_userId` or a declared composite-unique index name) from
                      primaryKey + uniqueColumns + IndexMetadata and normalizes
                      `where: { orgId_userId: {...} }` into flat column equality BEFORE
                      cache fingerprinting. Consumed by the findUnique family, nested-write
                      unique wheres (connect/connectOrCreate/etc.), and PowqlInterface.
                      0.73 adds the OTHER question about the same metadata:
                      `assertWhereIdentifiesOneRow` (over `whereIdentifiesOneRow` /
                      `uniqueKeyNames`), the findUnique refusal shared by EVERY engine,
                      message included. `findUnique({ where: { status: 'active' } })` used
                      to emit `LIMIT 1` with no ORDER BY and return an arbitrary one of the
                      matching rows, the same hazard the 0.61 empty-`where` guard already
                      refuses one step earlier and in the same words. The rule reads the TOP
                      LEVEL of the USER's where only (a key inside an `OR` does not identify
                      a row; a global filter is not an identity) and needs a plain equality
                      or an explicit `{ equals }`: NULL never counts, because PostgreSQL
                      permits any number of NULLs in a unique index. Extra predicates beside
                      the key are fine, they can only narrow a set that already holds at
                      most one row. SHARED rather than written twice because PowqlInterface
                      is a parallel implementation, and two copies of a rule this specific
                      is how two engines come to disagree about whether a query is VALID
                      (the 0.64 projection-resolver class). 0.81 adds the upsert question:
                      `upsertWhereMatchesCreate`, whether ONE conflict statement means what
                      the call says. `ON CONFLICT` compares the values it INSERTS (`create`'s)
                      and never reads `where`'s, so `where: { id: 5 }` with a keyless `create`
                      inserted a new row on every call. Only when `where` is exactly one unique key and every key is pinned
                      to `create`'s value may an engine take its single-statement path;
                      otherwise it looks the row up by `where` in one transaction (Prisma's
                      contract). `false` is always safe (the lookup is correct for every
                      shape), so anything unrecognized answers false. Every engine and
                      prisma-compat read this one rule.
    relation-names.ts, THE relation-name rule (0.72), the twin of
                      `resolveColumnName` one level up. A relation carries one DECLARED
                      name (`blogPosts`) while the DDL anyone reads carries only the TABLE
                      name (`blog_posts`), so writing back what the schema shows failed:
                      E005 in `with`, E003 in a relation filter, E005 in `orderBy`, on
                      names the error text was ALREADY computing correctly ("Did you mean
                      ...?"). `resolveRelation` (query/utils.ts) accepts the declared name
                      first, else `snakeToCamel(key)` ONLY when that names a real declared
                      relation, so it is not a guess and an exact declared name always
                      wins. THE KEY DESIGN POINT is where it is applied: the `with` tree is
                      walked by SIX independent functions that each decide for themselves
                      which keys are relations (withFingerprint, collectWithParams,
                      buildRelationShapes, planFlattenWith, buildSelectWithRelations, the
                      batched loader, plus the positional row parser), and the fingerprint
                      IS the SQL-cache key, so a walker resolving differently from the
                      builder would serve one query's template to another SILENTLY. So
                      `normalizeWithClause` rewrites the whole tree ONCE, before any walker
                      runs (the `compound-unique` precedent, and the same "before
                      fingerprinting" slot `applyStableRelationOrder` uses), returning the
                      input BY REFERENCE when nothing changed so the common path allocates
                      nothing. An unresolvable key is left VERBATIM so the builder still
                      raises E005 by name, in context. Argument positions where a relation
                      key sits interleaved with column keys cannot be normalized that way
                      and resolve at their branch point instead, each one a documented
                      single authority: `where-compile.ts`'s walkWhere (the one branch
                      authority all three where paths consume), the orderBy relation
                      descents, the simple-where fast path, and the orderBy fingerprint +
                      its cache-hit param mirror. PowDB adopts the same rule explicitly
                      (`PowqlInterface.withDeclaredRelationNames`), because it is a
                      parallel implementation and a rule adopted only on the SQL side is an
                      engine that disagrees about which queries are VALID. Found by the
                      agent eval, not by review: after the column fix landed it was 65% of
                      remaining model failures. Regression net:
                      src/test/relation-spelling-symmetry.test.ts, same four-questions
                      shape as its column sibling (both spellings accepted, byte-identical
                      SQL, unknown still refused), mutation-tested at 30 of 67 failing.
    warn-registry.ts, Process-wide once-only dev-warn registry (0.41) keyed on a
                      globalThis Symbol.for('turbine.warnOnce.registry') so multi-instance
                      and dual-package (ESM+CJS) setups never double-warn; WARN_ONCE_CAP=500.
                      Namespaces: FK-advisor notes, deep-with, 'auto' strategy engagement,
                      unordered-page, PowDB link DDL skips, 'flatten' fallbacks, and
                      unknownConfigKey (0.53: client.ts warnUnknownConfigKeys checks every
                      key on the config object against TURBINE_CONFIG_KEYS and warns once
                      per key name (always on since 0.90), with suggestConfigKey's correction,
                      closestName first then a camel-word-subsequence pass so `logParams`
                      still suggests `logQueryParams`; `url`/`schema`/queryInterfaceFactory
                      are exempt, and the whole check is try/caught so a diagnostic can
                      never fail a constructor), and unknownQueryOption (0.57:
                      prisma-compat's warnUnknownQueryOptions, once per
                      model.operation.key, sharing suggestKey with the config check).

    option-surface.ts, The query-arg OPTION SURFACE as runtime data (0.57). One
                      `Record<keyof SomeArgs<Row>, OptionKind>` table per arg interface
                      ('prisma' | 'native' | 'nativeAlias' | 'internal'), the
                      TURBINE_CONFIG_KEYS pattern lifted from client config to query args,
                      plus `applyNativeOptions` / `optionKeysOfKind` / `ALL_OPTION_TABLES`.
                      Type-only imports from ./types.js, so no cycle. Adding an option to a
                      core arg interface FAILS THE BUILD here until a human classifies it,
                      which is what stops prisma-compat stranding it by omission; listing a
                      key that is not on the interface fails as an excess property. THE ONE
                      RULE: 'native' only when the value contains no field/relation/column/
                      model NAME (`optimisticLock.field` and `distinctOn.columns` do, so they
                      are 'prisma' and hand-translated). 0.73 gives the same tables a SECOND
                      consumer, `warnUnknownQueryOptions`, the core dev-mode warning for a
                      key that is on no arg interface and is therefore doing nothing. It
                      hangs at ONE seam per engine (`executeWithMiddleware` /
                      PowqlInterface's `withMiddleware`), which every public operation
                      already passes through carrying its own name, so a new operation
                      cannot be added without the diagnostic covering it. Motivating case:
                      `include`, which is Prisma's word for `with` and is simply ignored, so
                      the query runs, returns rows, and the relation is absent from every
                      one of them; it gets its own message rather than a nearest-name guess.
                      A WARNING and never an error, because `findMany({ ...optionsBag })` is
                      ordinary code and the surface grows between minors. Since 0.90 the
                      caller's advice logger (or `null`) is a REQUIRED parameter and the
                      module reads no environment: an omitted logger used to fall back to
                      the console whatever the client's `diagnostics` said. This is the file's
                      first runtime import (warn-registry + utils, both leaves that do not
                      import it back), so everything above it stays type-only.

    normalize-args.ts, `undefined` means absent, decided ONCE (0.90). `pruneUndefinedArgs`
                      runs at the args seam of every public operation and its `build*` twin,
                      before the empty-where guards, the fingerprint, the build and the param
                      collect read anything. A key whose value is `undefined` is removed, and so
                      is an object or combinator array that BECOMES empty because of it, so
                      `{ user: { email: undefined } }` is exactly `{}`. Never prunes `data` /
                      `create` / `update`, an operand value, or an object written empty. Also
                      carries prisma-compat's inclusive-cursor flag through the prune.
                      The cursor refusals sit beside it (0.90, every engine): `assertCursorWritten`
                      refuses `cursor: null`, a non-object and `{}` (each used to mean "no
                      cursor", so `cursor: last ? { id: last.id } : {}` cut page one from a
                      different order than every later page), and `assertCursorNotEmptied`
                      a cursor whose every field was `undefined`. A NULL cursor value on a
                      NOT NULL or primary-key column is refused by the cursor value check in
                      filters.ts.

    column-ref.ts  , `col('field')`, a column compared against another column of the same
                      row (`{ equals: col('b') }` emits `"a" = "b"`). BRANDED with a
                      `Symbol.for` key: a plain `{ col: 'id' }` is exactly what `JSON.parse`
                      makes from a request body, and if that shape were a reference,
                      `delete({ where: { id: body.id } })` could compile to `"id" = "id"`.
                      Same reasoning as `UNSAFE`.

    json-value.ts  , `jsonValue(v)`, the explicit JSON write: a JS string written to a json
                      column is raw JSON TEXT, so without the wrapper there is no way to store
                      the JSON string `"hello"` or JSON `null`. Branded the same way.

    expr.ts        , Update expressions (0.90): `expr.add/sub/mul/div/coalesce/greatest/
                      least/case/now/excluded`, accepted in `update`, `updateMany`, upsert
                      `update`, nested update data and `createMany`'s `onConflict.update`;
                      refused in create data. Nodes are frozen and carry a `Symbol.for` brand,
                      so a JSON look-alike `{ kind, args }` is a VALUE (refused on a non-JSON
                      column). `compileSetExpr` is the ONE traversal producing the SQL, the
                      params and the fingerprint together, the where-cache lesson applied
                      before it could bite. Rendering is chosen by `dialect.name`: GREATEST /
                      LEAST ignore NULLs on every engine, `now()` follows the UTC read path
                      per column type. A `case`, or a variadic with more than two operands,
                      makes the statement UNNAMED (its arity is in the text, the 0.66
                      variable-arity rule). `resolveExcludedFromCreate` turns
                      `expr.excluded(field)` into `create`'s value on the lookup-first upsert
                      path and in nested upserts. PowDB refuses expressions (E017).
                      Arithmetic is typed from its operands: integer between integers (DIV on
                      MySQL, so `expr.div` truncates toward zero everywhere, float target
                      included), and a result that can be non-integer is refused on an integer
                      column (E003). A bound value's class is in the fingerprint.
                      READ expressions (0.91): `compileReadExpr` runs the same walk with
                      `env.read` set and no target column, for `_percentile`'s `of`. Bound
                      leaves must be numbers / bigints (cast `int8` or `numeric` by their own
                      class), the result must be numeric, `col()` alone and `now` /
                      `excluded` are refused, and `values` (operand columns, not case-arm
                      `when` columns) feeds the PII check. `expr.secondsBetween(from, to)` is
                      read-only: `EXTRACT(EPOCH FROM (to - from))` over two `tz` or two
                      zone-less `timestamp` columns (PostgreSQL spelling, safe because only
                      `supportsPercentileAggregates` engines reach it), E003 in update data.

    row-lock.ts    , The `lock` read option (0.90). `resolveRowLock` is the one place a lock
                      value is validated and rendered; the SQL and the `|lk=` cache-key
                      segment both read it, and an unlocked key is byte-identical to before.
                      The clause is `FOR <mode> OF "<table>"` after pagination: `OF` keeps the
                      lock on the queried table's rows only, on every relation strategy, and
                      without it PostgreSQL refuses the flatten plan. Modes come from the
                      `dialect.rowLockModes` flag each engine sets explicitly (PostgreSQL all
                      four, MySQL 'update' and 'share', the rest none, so E017). Refused: a
                      locking read outside a transaction (E003, autocommit would release the
                      lock before the caller saw the rows; "inside" is `txScoped`), on a stream,
                      with `distinct`, and in an autocommit pipeline (`DeferredQuery.rowLock`,
                      checked in client.ts `pipeline()`). Studio and MCP refuse `lock` by name
                      (`findRowLockOption` in cli/pii-predicate-guard.ts). A lock that cannot be
                      taken is `LockNotAvailableError` (E013, see the error table).

    stream-idle.ts , The abandoned-stream guard (0.90), a leaf importing errors.ts only.
                      A cursor stream (`findManyStream` / `findManyStreamBatches`) that holds
                      its OWN connection between pulls is watched (one that fit the speculative
                      fetch holds nothing; one inside `$transaction` rides the caller's
                      connection and is not watched). Client `streamIdleTimeoutMs` (default
                      300000, `0` disables), per call `idleTimeoutMs`; `resolveStreamIdleTimeout`
                      is the E003 validator (a whole number of ms). NOTE the client's plain
                      `idleTimeoutMs` is the POOL's idle-connection timeout, a different thing.
                      `StreamIdleGuard` is an unref'd interval ticking at min(timeout/4, 5 s):
                      only time the consumer is suspended counts, never time Turbine spends
                      fetching. On expiry `expireIdleStream` (builder.ts) runs the dialect's
                      cleanup, releases the connection, logs `stream-idle-timeout` (always
                      on), and the next pull throws `TimeoutError` (E002, `'not-executed'`).
                      builder.ts drives the dialect's generator by hand (not `yield*`) so the
                      timer can close it while the consumer is suspended. PostgreSQL only:
                      `streamBackstopStatement` rides on the dialect's own BEGIN (matched by
                      exact text in `watchStreamConnection`, one simple-protocol round trip)
                      and sets `idle_in_transaction_session_timeout` TRANSACTION-LOCALLY
                      (`set_config(..., true)`, never a session `SET`) to timeout + 10 s,
                      reading `pg_settings` so a stricter existing limit is kept; a keepalive
                      `SELECT 1` goes out when the connection has been quiet for half the
                      timeout, so the server limit only fires when timers cannot run (a frozen
                      process), which surfaces as 25P03 -> `ConnectionError` (E004).

    sql-comment.ts , `sqlComment` (0.90): sqlcommenter key/values (`static`, `model` +
                      `action`, `tag` from `$tag`, per-statement `dynamic`) on every
                      statement a MODEL call sends, appended in `QueryInterface.outgoing()`
                      AFTER the SQL-template cache, so cache keys and hit rates do not change
                      and events keep commentless `sql` plus `e.comment`. `resolveSqlComment`
                      validates at construction (E003 for bad keys/values/types; E017 on a
                      backend that builds no SQL, i.e. PowDB, detected as
                      `queryInterfaceFactory` present, and for `dynamic` on MySQL, whose
                      mysql2 `execute()` keeps a server-side prepared statement per distinct
                      text against the server-wide `max_prepared_stmt_count`). Prepared
                      names: no comment keeps the template name; static/model/tag comments
                      get a `c_<fnv1a64>` name from the shared process budget (the `t_`
                      template name is not claimed when every statement is commented,
                      `alwaysComments`); ANY dynamic value makes the statement unnamed. A bad
                      dynamic key/value is dropped with one `sql-comment-dropped` warn and
                      never fails the query. Batch paths (`pipeline`, `$transaction([...])`)
                      go through `commentDeferred`. Raw SQL and transaction control get no
                      comment. `withoutTrailingComment` is for engine shims that read
                      statement text (sqlite.ts `statementReturnsRows`, so a value like
                      `orders-returning` cannot turn a write into a row read).

    index.ts       , Barrel re-export. All imports use `./query/index.js`.
```

## The json_agg Algorithm

The core of Turbine's single-query strategy lives in `buildRelationSubquery()` (query/relations.ts). For each relation in a `with` clause, it generates a correlated subquery that PostgreSQL evaluates per parent row.

1. **Alias generation.** A shared `aliasCounter: { n: number }` is passed through all nesting levels. Each call allocates `t0`, `t1`, `t2`, etc. This prevents alias collisions in arbitrarily deep trees.

2. **json_build_object.** Each child row is mapped to a JSON object: `json_build_object('id', t0."id", 'title', t0."title", 'createdAt', t0."created_at")`. Keys are camelCase field names; values reference the alias.

3. **json_agg + COALESCE (hasMany).** For one-to-many, the json_build_object is wrapped in `json_agg(...)`, then `COALESCE(..., '[]'::json)` ensures the result is never NULL (empty array fallback). For belongsTo/hasOne, no aggregation is used, just `LIMIT 1`.

4. **Correlation WHERE.** Links the subquery to its parent: hasMany uses `alias.foreignKey = parentRef.referenceKey` (child FK points to parent PK); belongsTo reverses this (`alias.referenceKey = parentRef.foreignKey`). manyToMany (`buildManyToManySubquery`) instead JOINs the target through the junction table (`RelationDef.through`) and correlates `junction.sourceKey = parentRef.referenceKey`. Self-relations are just hasMany/belongsTo where `from === to`, the per-call alias counter keeps them collision-free.

5. **Inner subquery wrapping for LIMIT/ORDER.** When a hasMany relation has `limit` or `orderBy`, the query restructures into two levels: an inner SELECT with WHERE/ORDER/LIMIT on raw rows, wrapped by an outer SELECT that applies json_agg to the inner alias (`t0i`). Without this, LIMIT on aggregated results is meaningless.

6. **Recursion with depth cap.** Nested `with` clauses recurse into `buildRelationSubquery()`, incrementing depth. At depth 10, a `CircularRelationError` is thrown with the full path trail. Back-references (e.g. posts -> user -> posts) are allowed since they are legitimate queries.

7. **parseNestedRow.** After query execution, `parseNestedRow()` walks the result. Relation columns arrive as JSON strings from pg; they are JSON.parsed, then each item is run through `parseRow()` to apply snake-to-camel mapping and date coercion on the target table.
