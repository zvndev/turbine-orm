# Schema, codegen and Prisma migration

Read this before editing the modules it covers. Nothing loads it automatically. It continues the root `CLAUDE.md`, whose rules still apply.

```
src/
  schema.ts        , Postgres-to-TypeScript type mapping, SchemaMetadata/TableMetadata
                      interfaces, camelToSnake/snakeToCamel utilities, singularize helper.
                      ColumnMetadata.pii (0.36): code-first-only PII tag (defineSchema
                      `pii: true` / fluent `.pii()`; introspection NEVER auto-tags).
                      Contract, stated by enforcement point:
                      (1) ROW PROJECTIONS: a PII column is excluded from every default
                      row projection (top-level, `with` subqueries, batched loader,
                      positional encoding, PowQL loaders + native joins, and write
                      returns), and comes back only from a read that passes
                      `includePii: UNSAFE`; naming it in `select` without that is E003. Enforced AT THE
                      SQL LEVEL on every engine (see the write projection below), with
                      parseWriteRow's strip as defense-in-depth.
                      (2) AGGREGATES: two shapes are REFUSED without `includePii: UNSAFE`
                      (ValidationError E003 naming the column): a PII column used as a
                      groupBy `by` key INCLUDING a JSON-path group key (the keys ARE the
                      values), and _min/_max over a PII column in BOTH groupBy and
                      aggregate INCLUDING JSON-path targets (they return a row's stored
                      cell). ALLOWED with no opt-in: _count (a count, not a value) and
                      _sum/_avg (computed across many rows, not a stored cell; the
                      single-row group is a known theoretical edge, the gate is
                      deliberately narrow). `includePii?: Unsafe` is a field on
                      FOUR arg interfaces: FindManyArgs, FindUniqueArgs, GroupByArgs
                      and AggregateArgs
                      (query/types.ts); with it set the emitted SQL is byte-identical to an
                      untagged schema. IT IS NOT A BOOLEAN: like `skipGlobalFilters` and
                      `allowFullTableScan` it is a PRIVILEGE option and its only accepted
                      value is the `UNSAFE` symbol exported from the package root
                      (`Symbol.for('turbine-orm.UNSAFE')`); `includePii: true` throws E003.
                      The reason is mass assignment: all three options are ordinary
                      siblings of `where`, so `findMany({ ...req.body })` let a REQUEST
                      BODY turn them on, and JSON.parse cannot produce a symbol. Applies on
                      PowDB as well as the SQL engines.
                      (3) PREDICATES AND ORDERING: where / orderBy / having on a PII
                      column are ALWAYS permitted, with or without the flag: they return
                      no PII value, only narrow or sort rows.
                      `includePii` is a read arg, never a mutation arg. Writes on
                      PII-tagged tables emit an explicit non-PII projection AT THE SQL
                      LEVEL (writeReturningColumns: RETURNING list on PG/SQLite, projected
                      reselect on MySQL, per-column OUTPUT INSERTED./DELETED. on MSSQL via
                      mssqlOutput; a PII-tagged PK stays in the list so the row is
                      addressable; untagged tables keep RETURNING * byte-for-byte).
                      PowDB is the exception: its `returning` keyword takes no column list
                      (driver spec), so stripWritePii removes PII client-side there.
                      The fm:/fu: SQL-cache keys carry a `|pii=0/1` segment
                      (projection-invariant withFp made this mandatory). A schema with no
                      pii-tagged column is unaffected by ANY of the above and emits
                      byte-identical SQL (tested). TableMetadata.checks round-trips named check
                      constraints through generate (emitted into metadata.ts).
                      `ColumnMetadata.declaredTsType` (0.90) carries a `defineSchema` `tsType`
                      (without `| null`) and ONLY `turbine generate` reads it; `tsType` stays
                      the type mapped from the database type, because every engine branches
                      on it. A declared type used to replace `tsType` in the metadata the
                      engines read, so embedded PowDB created integer, timestamptz and
                      boolean columns as strings and MySQL read a nested boolean as `1`.

  schema-builder.ts, defineSchema() API for code-first schema definitions. Produces
                      SchemaDef objects consumed by schema-sql.ts for DDL generation. Every
                      refusal of a malformed declaration is `ValidationError` (E003) since
                      0.90 (nine threw a plain `Error`: an unknown column type, an enum
                      with no `enumName`, a vector with no `dimensions`, a non-array
                      `indexes` / `manyToMany` / `checks` / `primaryKey`, a composite
                      primary key naming no column, an unknown type on the deprecated
                      `column` proxy). It also refuses an unknown key naming the nearest
                      valid one, a `__proto__` table or column, an index with both `columns`
                      and `docField`, and a `tsType` that is not one TypeScript type on one
                      line (`tsTypeTextProblem`, which generate.ts also applies to
                      `columnTypes`, since the text is emitted verbatim into source).
                      An integrity pass (0.90) refuses names it cannot resolve: a `references`
                      not in `table.column` form, or naming a column its in-schema target
                      lacks (a field name resolves to its column; a table outside the schema
                      is left alone), an index naming an unknown column, and two fields or
                      two tables mapping to one database name. `default` takes a number or
                      boolean as a literal; any other non-string default is E003.

  schema-metadata.ts, `defineSchema()` -> `SchemaMetadata` bridge (`schemaDefToMetadata`).
                      The pure-function equivalent of introspect + generate, for the paths
                      that have a SchemaDef and no live SQL database: PowDB, in-memory
                      SQLite bootstraps, tests. Same output shape the query builder,
                      TurbineClient and the non-SQL engines already consume.

  schema-sql.ts    , DDL generation from SchemaDef. All identifiers quoted via quoteIdent().
                      0.36 additions: schemaPush refuses destructive statements without
                      `allowDestructive` (ValidationError listing offenders; scanner lives
                      in cli/destructive.ts, a pure leaf, the one sanctioned lib→cli
                      import); declared plain indexes (`indexes: [{ columns, unique?,
                      name? }]`) emit CREATE [UNIQUE] INDEX (deterministic name
                      idx_<table>_<cols>; a declared index that resolves to the auto
                      FK-index name SUPERSEDES it, never emit duplicates); schemaDiff
                      reads pg_indexes indexdef, ADDs missing declared indexes, and on a
                      name match runs describeIndexDefMismatch (unique/columns/partial
                      drift → warning, NEVER a drop; anchor column parsing on the USING
                      clause so a partial index's WHERE parens aren't the column list).
                      Also provides schemaDiff() for auto-diff migrations.

  introspect.ts    , Reads information_schema + pg_catalog to produce SchemaMetadata.
                      Discovers tables, columns, types, relations, indexes, enums.
                      DETERMINISM IS A CORRECTNESS REQUIREMENT HERE, not tidiness
                      (0.66): every catalog query carries an explicit ORDER BY, and the
                      FK query orders by (source table, constraint name), never
                      `con.oid`. Relation NAMES are resolved by walking FKs and claiming
                      names as they go, so creation order used to decide which of two
                      competing relations won a name AND its cardinality, meaning a
                      database restored from a dump and one built from migrations
                      disagreed about what `with: { profile: true }` returned. The FK
                      query also filters `con.conparentid = 0`: a partition CLONE of a
                      declared FK is a real `pg_constraint` row, so one declared foreign
                      key to a 2-partition table used to emit three belongsTo relations,
                      two of which resolve to null for most rows. `deriveCatalogRelations`
                      is THE single derivation seam, consumed by both `turbine generate`
                      and `cli/mcp.ts`, and its catalog inputs are REQUIRED parameters:
                      they were optional, MCP omitted two of them, and the two surfaces
                      silently disagreed about cardinality and about m2m entirely.

  generate.ts      , Code generator that emits three files from introspected schema:
                      types.ts (entity interfaces, Create/Update input types),
                      metadata.ts (runtime SchemaMetadata object), and
                      index.ts (typed TurbineClient subclass with table accessors).

  prisma-compat.ts , `turbine-orm/prisma-compat` subpath (0.41): typed
                      PrismaClient-surface adapter over TurbineClient, driven by the
                      PrismaCompatMap that `turbine migrate-from-prisma` emits. Model
                      delegates under BOTH the Prisma model name (compat.User) and
                      Prisma's lowercased property spelling (compat.user); translates
                      include/select→with, take/skip, cursors (bare inclusive cursor
                      whose field != sort key THROWS rather than off-by-one),
                      compound-unique custom @@unique(name:) selectors, _count
                      reshaping, to-one array→object|null. $transaction in callback AND
                      lazy-array-batching forms, $queryRaw/$executeRaw (+Unsafe) with
                      Prisma.sql-style fragments, createMany skipDuplicates → core
                      ON CONFLICT DO NOTHING (E017 on mssql/powdb). Turbine-native query
                      options (0.57): every translator ends in one `applyNativeOptions` call
                      driven by query/option-surface.ts, replacing the ad-hoc
                      `if (typeof args.timeout === 'number')` allowlist that had silently
                      dropped forceCustomPlan / warnOnUnlimited / skipGlobalFilters /
                      allowFullTableScan / optimisticLock / stableRelationOrder / distinctOn
                      and most writes' timeout. Ordering matters and is deliberate:
                      stablePkOrder's default is written BEFORE the native copy (a per-call
                      arg wins) and updateMany/deleteMany's implicit allowFullTableScan AFTER
                      (Prisma parity cannot be turned into a thrown guard). `limit` on
                      updateMany/deleteMany throws E017; relationLoadStrategy 'query' maps to
                      'batched' (it used to be forwarded into a resolver with no 'query'
                      branch, silently giving the join). warnUnknownQueryOptions warns once
                      per model.operation.key on a key that is in neither PRISMA_ARG_KEYS[op]
                      nor the operation's non-'internal' table; warn-never-throw. $extends (0.53):
                      the `client` + `model` components only, object form AND the
                      Prisma.defineExtension callback form (`$extends(fn)` IS
                      `fn(client)`). applyExtension folds a validated extension into a
                      NEW immutable ExtensionState and `build(exts)` reassembles a whole
                      new client by the same path, so extending is chainable and the
                      tx-scoped delegates get the same `model` members (client members
                      deliberately do NOT: they usually close over the base client, so
                      reaching one through `tx` would run outside the txn). extendDelegate
                      returns the SAME delegate object when an extension contributes
                      nothing to it (zero query-path cost) and otherwise Object.assign's
                      onto a shallow copy carrying `$name`. `query`/`result` are typed
                      `never` AND throw E017 at $extends time with the alternative
                      (`client.$use` / compute in app code or a generated column;
                      `result` cannot be layered on the PII projection rules); any
                      unrecognized component (Accelerate/Pulse/replicas) throws by name.
                      A `client` member shadowing a delegate or CLIENT_RESERVED_KEYS, or a
                      `model` key naming no model, throws E003. `Prisma.getExtensionContext`
                      is the identity function; `$name` is runtime-only, not on the type.
                      Nothing is accepted and dropped (0.90): a nested `distinct` / `cursor`
                      is E017. A filtered `_count` and a `_count` below the top level are
                      computed HERE, not in core: the read's translation fills a
                      `ReadPlan` tree, and the read then runs one grouped count per counted
                      one-to-many relation per level over that level's row keys, on the
                      read's connection and in one transaction with it (opened if needed;
                      a `$transaction([...])` array takes its sequential path), attaching
                      `_count` before reshaping. Keys it had to add to a `select` are
                      trimmed afterwards. An unfiltered top-level `_count` still goes to core
                      in the same statement. An unknown nested option (Turbine's
                      `limit` / `offset` / `with` included), an unknown `_count` key, an
                      unknown `$transaction` option, an unread nested-write key, and a
                      projection on a relation outside the map are E003. The array-form
                      `$transaction` forwards its options; `maxWait` is accepted, not
                      forwarded, and warned once. Its advice goes through the client's
                      logger via CLIENT_LOG_CONTEXT, gated on `diagnostics.advice`; the
                      stale-map check is always on.
                      Pure shim: zero new deps, never imported by core.

  prisma-schema-fingerprint.ts, Staleness detector for the `PRISMA_MAP` that
                      `turbine migrate-from-prisma` emits and `turbine-orm/prisma-compat` is
                      driven by. Nothing re-runs the generator, so a model added or a field
                      renamed in schema.prisma leaves the map describing a schema that no
                      longer exists, and the adapter simply has no entry for the new names.
                      The fingerprint makes that drift detectable instead of surfacing as
                      "this model is not on the compat client".
```
