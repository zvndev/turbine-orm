/**
 * turbine-orm, SQL dialect contract
 *
 * Shared contract for database engines. PostgreSQL remains the default;
 * query generation uses this contract for SQL primitives that vary by engine.
 */

import { ValidationError } from './errors.js';
import type { TurbineLogger } from './logger.js';
import type { NativeStreamConnection } from './pg-types.js';
import type { RowLockMode, WithOptions } from './query/types.js';
import { coerceJsonWireValue, jsonWireCoercionOid } from './query-utils.js';
import { pgArrayType, pgTypeToTs, type RelationDef, type SchemaMetadata, type TableMetadata } from './schema.js';

export type DialectName = 'postgresql' | 'mysql' | 'sqlite' | (string & {});

/**
 * A write statement's returning/output selection. `'*'` returns every column
 * (the historical default, byte-identical SQL). A `string[]` is an explicit,
 * SQL-ready quoted column list used to exclude PII-tagged columns from a
 * write's returned row at the SQL level, so PII never crosses the wire
 * unrequested. Each dialect renders it into its own returning surface
 * (`RETURNING …`, `OUTPUT INSERTED.…`).
 */
export type ReturningSelection = '*' | readonly string[];

export interface InsertStatementInput {
  /** SQL-ready quoted table name. */
  table: string;
  /** SQL-ready quoted insert columns. */
  columns: string[];
  /** SQL-ready parameter placeholders/expressions for VALUES. */
  valuePlaceholders: string[];
  /** Optional SQL-ready RETURNING selection. */
  returning?: ReturningSelection;
}

export interface BulkInsertStatementInput {
  /** SQL-ready quoted table name. */
  table: string;
  /** SQL-ready quoted insert columns. */
  columns: string[];
  /** Row-major values, one inner array per inserted row. */
  rowValues: unknown[][];
  /** Optional SQL-ready array casts for dialects that batch by column arrays (PostgreSQL UNNEST). */
  columnArrayTypes?: string[];
  /** Skip duplicate rows when supported by the dialect. */
  skipDuplicates?: boolean;
  /** Optional SQL-ready RETURNING selection. */
  returning?: ReturningSelection;
  /**
   * Force the row-major `VALUES (…), (…)` form even on a dialect that would
   * otherwise batch column-major.
   *
   * Set when any target column is ARRAY-typed: PostgreSQL's `UNNEST` transpose
   * flattens a nested array, so an array-valued column cannot survive it. The
   * flag costs one placeholder per cell rather than per column, which is why
   * it is opt-in rather than the default. Dialects that already emit `VALUES`
   * ignore it.
   */
  requireRowValues?: boolean;
}

/**
 * The rendered references a multi-row upsert's conflict-UPDATE reads through:
 * the existing row (`"daily_stats"`, SQL Server's MERGE alias `T`) and the
 * proposed row (`EXCLUDED`, `excluded`, MySQL's row alias, `S`). The
 * statement hook names them, because it is the statement that declares them.
 */
export interface BulkUpsertRefs {
  readonly target: string;
  readonly incoming: string;
}

/** The compiled conflict-UPDATE of a multi-row upsert. */
export interface BulkUpsertUpdate {
  /** `col = expr` assignments, columns bare on the left. */
  readonly setClauses: string[];
  /** A predicate on the existing row (no `WHERE` keyword), or `null`. */
  readonly where: string | null;
}

export interface BulkUpsertStatementInput extends BulkInsertStatementInput {
  /** SQL-ready quoted conflict-target columns (a primary key or one unique key). */
  conflictColumns: string[];
  /**
   * Compile the conflict-UPDATE. Called once, AFTER the row values are bound,
   * with the statement's params so its own placeholders continue after them.
   * `null` skips conflicting rows instead (`DO NOTHING`).
   */
  update: ((params: unknown[], refs: BulkUpsertRefs) => BulkUpsertUpdate) | null;
}

export interface DefaultValuesInsertStatementInput {
  /** SQL-ready quoted table name. */
  table: string;
  /**
   * How many all-defaults rows to insert. Always a positive integer (the length
   * of the caller's `data` array), never a user-supplied value, so a dialect may
   * render it as a literal.
   */
  rowCount: number;
  /** Skip duplicate rows when supported by the dialect. */
  skipDuplicates?: boolean;
  /** Optional SQL-ready RETURNING selection. */
  returning?: ReturningSelection;
}

/**
 * Input for {@link Dialect.buildJsonPathEquals}. The hook runs on the SQL build
 * AND on the cache-hit param-collect pass with the same `value`, so it binds
 * the same parameters in the same order on both; on the collect pass `bind`
 * returns an empty string and the returned SQL is discarded.
 */
export interface JsonPathEqualsInput {
  /** The qualified JSON column expression. */
  readonly column: string;
  /**
   * Placeholder of the already-bound JSONPath for `path` (see `encodePath`),
   * or `undefined` for a whole-document `equals` (no `path`), which compares
   * the column itself.
   */
  readonly pathRef: string | undefined;
  /** The path segments as the caller wrote them; empty for a whole-document `equals`. */
  readonly path: readonly (string | number)[];
  /**
   * The operand: a string, number, boolean, bigint, null, array or object.
   * A Date arrives as its ISO string (the form JSON stores it in); functions,
   * symbols, column references and non-finite numbers are refused before the
   * hook runs.
   */
  readonly value: unknown;
  /** The column as it should read in an error message. */
  readonly label: string;
  /** Bind one parameter and return its placeholder. */
  bind(value: unknown): string;
  /** The engine's JSONPath string for a path, the same encoding `pathRef` carries. */
  encodePath(path: readonly (string | number)[]): string;
}

/**
 * The cast/decode pair for one JSON-divergent column type. See
 * {@link Dialect.jsonWireRule}. The two halves MUST agree: a cast with no
 * matching decode silently returns text where a value is expected.
 */
export interface JsonWireRule {
  /** The SQL expression to place in the JSON builder, given the column reference. */
  sql(columnRef: string): string;
  /** Turn the JSON-carried value back into the driver's representation. */
  decode(value: unknown): unknown;
}

export interface BuiltStatement {
  sql: string;
  params: unknown[];
}

export interface UpsertStatementInput {
  /** SQL-ready quoted table name. */
  table: string;
  /** SQL-ready quoted insert columns. */
  insertColumns: string[];
  /** SQL-ready parameter placeholders/expressions for VALUES. */
  valuePlaceholders: string[];
  /** SQL-ready quoted conflict/unique columns. */
  conflictColumns: string[];
  /** SQL-ready update SET clauses. */
  updateSetClauses: string[];
  /**
   * Optional SQL-ready predicate (no `WHERE` keyword) restricting the
   * conflict-UPDATE to matching rows, used by global filters (soft-delete /
   * multi-tenancy) so an upsert never resurrects/steals a row outside the
   * filter. Only honored by dialects that set
   * {@link Dialect.supportsUpsertUpdateWhere}; others must never receive it.
   */
  updateWhere?: string;
  /** Optional SQL-ready RETURNING selection. */
  returning?: ReturningSelection;
}

export interface ColumnTypeInput {
  /** Schema-builder column type name (PostgreSQL-native in the root package). */
  type: string;
  /** Optional VARCHAR length. */
  maxLength?: number | null;
}

export interface ColumnDefinitionInput extends ColumnTypeInput {
  /** SQL-ready quoted column name. */
  name: string;
  /** Whether this column is a single-column primary key. */
  primaryKey?: boolean;
  /** Whether this column is unique. Ignored when primaryKey is true. */
  unique?: boolean;
  /** Whether this column is NOT NULL. */
  notNull?: boolean;
  /** SQL-ready default expression. */
  defaultValue?: string;
  /** SQL-ready REFERENCES clause without the leading REFERENCES keyword. */
  references?: { table: string; column: string };
}

export interface CreateTableStatementInput {
  /** SQL-ready quoted table name. */
  table: string;
  /** SQL-ready column and table constraints. */
  definitions: string[];
}

export interface CreateIndexStatementInput {
  /** SQL-ready quoted index name. */
  name: string;
  /** SQL-ready quoted table name. */
  table: string;
  /** SQL-ready quoted index columns. */
  columns: string[];
}

/**
 * How a dialect surfaces the row(s) produced by an INSERT/UPDATE/DELETE/upsert.
 *
 *  - `'returning'`, a trailing `RETURNING *` clause returns the affected rows
 *    in the same statement (PostgreSQL, SQLite ≥ 3.35). The executor reads them
 *    directly from the statement result.
 *  - `'output'`, the statement itself emits the rows in a non-RETURNING shape
 *    (SQL Server `OUTPUT INSERTED.*`). Executed exactly like `'returning'`: the
 *    rows come back on the statement result.
 *  - `'reselect'`, the engine cannot return rows from a write (MySQL). The
 *    executor runs the write, then issues a follow-up `SELECT` (by primary
 *    key / unique / where predicate) to fetch the affected row(s). The build
 *    method supplies the {@link DeferredQuery} `reselect` plan that owns the
 *    statement ordering (write-then-select for create/update/upsert;
 *    select-then-write for delete, whose row is gone after the statement runs).
 */
export type ResultStrategy = 'returning' | 'output' | 'reselect';

/**
 * Minimal connection surface needed to drive a server-side stream (cursor /
 * driver iterator). `pg.PoolClient` and `PgCompatPoolClient` both satisfy it.
 * Declared locally so {@link Dialect.openStream} stays free of an import cycle
 * back into `client.ts`.
 */
export interface StreamableConnection extends NativeStreamConnection {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

/** Options for {@link Dialect.openStream}. */
export interface OpenStreamOptions {
  /** Cancel a native network request, including a pull waiting for its first row. */
  signal?: AbortSignal;
  /**
   * The connection is already inside a caller-owned transaction. Dialects that
   * would otherwise wrap the stream in their own transaction MUST emit no
   * BEGIN / COMMIT / ROLLBACK when this is true: the caller opened the
   * transaction and owns ending it. Cursor cleanup (`CLOSE`) still runs, since
   * the cursor lives on the caller's connection until their transaction ends.
   */
  ambientTransaction?: boolean;
}

/**
 * Inputs for {@link Dialect.buildUpdateStatement}, full UPDATE assembly. Used by
 * engines whose returning shape is injected MID-statement rather than as a trailing
 * clause (SQL Server `OUTPUT INSERTED.*` lands between `SET …` and `WHERE …`).
 */
export interface UpdateStatementInput {
  /** SQL-ready quoted table name. */
  table: string;
  /** SQL-ready `col = expr` assignments. */
  setClauses: string[];
  /** SQL-ready WHERE fragment INCLUDING the leading ` WHERE ` (or '' for none). */
  whereSql: string;
  /** SQL-ready returning selection (default `*`). */
  returning?: ReturningSelection;
}

/**
 * Inputs for {@link Dialect.buildDeleteStatement}, full DELETE assembly. SQL Server
 * injects `OUTPUT DELETED.*` between `DELETE FROM <t>` and `WHERE …`.
 */
export interface DeleteStatementInput {
  /** SQL-ready quoted table name. */
  table: string;
  /** SQL-ready WHERE fragment INCLUDING the leading ` WHERE ` (or '' for none). */
  whereSql: string;
  /** SQL-ready returning selection (default `*`). */
  returning?: ReturningSelection;
}

/**
 * Inputs for {@link Dialect.buildLimitOffset}, the trailing pagination clause of an
 * outer SELECT. PostgreSQL/MySQL/SQLite use `LIMIT x [OFFSET y]`; SQL Server has no
 * `LIMIT` and uses `[ORDER BY …] OFFSET y ROWS [FETCH NEXT x ROWS ONLY]` (which
 * requires an ORDER BY, a stable default is injected when {@link hasOrderBy} is false).
 */
export interface LimitOffsetInput {
  /** SQL-ready placeholder/literal for the row LIMIT, or undefined for no limit. */
  limitPlaceholder?: string;
  /** SQL-ready placeholder/literal for the OFFSET, or undefined for no offset. */
  offsetPlaceholder?: string;
  /** Whether the outer SELECT already carries an ORDER BY (so none must be injected). */
  hasOrderBy: boolean;
}

/**
 * Inputs for {@link Dialect.buildPartitionLimit}, the per-correlation-key row
 * bound the batched relation loader pushes into its follow-up query.
 *
 * The follow-up is one flat `WHERE fk = ANY($1)` over EVERY parent's children,
 * so a trailing `LIMIT n` would cap the TOTAL rather than the per-parent count.
 * A window function is the portable-in-shape way to say "at most n rows per
 * key": rank inside the partition, then keep the ranks at or below the bound.
 *
 * The loader hands over the compiled child SELECT and the pieces it cannot
 * spell engine-independently; the dialect owns the SQL text (and its aliases),
 * exactly like {@link buildLimitOffset} and {@link buildRelationSubquery}.
 */
export interface PartitionLimitInput {
  /** The compiled child SELECT, to be wrapped as a derived table. */
  innerSql: string;
  /** RAW (unquoted) correlation column to partition by. */
  partitionColumn: string;
  /**
   * The window's (and the outer result's) ordering, as RAW column names.
   *
   * NEVER EMPTY, and never a partial order: the loader only asks for this
   * rewrite when the relation's `orderBy` covers a NOT NULL unique key of the
   * target table, so no two rows of a partition can tie. That precondition is
   * the whole licence for the rewrite. The join plan takes its `limit` with a
   * per-parent `ORDER BY … LIMIT n` and this takes it with a rank over one flat
   * result, and where ties exist the two are each free to keep different rows,
   * which was measured happening (see `partitionOrderBy` in
   * query/batched-loader.ts). Anything short of a total order therefore keeps
   * the client-side slice instead of arriving here.
   */
  orderBy: readonly { column: string; direction: 'ASC' | 'DESC'; nulls?: 'FIRST' | 'LAST' }[];
  /** SQL-ready placeholder for the inclusive upper rank (offset + limit). */
  limitPlaceholder: string;
  /** SQL-ready placeholder for the exclusive lower rank, if pushed down. */
  offsetPlaceholder?: string;
  /**
   * RAW name of the rank column the wrapper adds. It is part of the projection
   * (`SELECT <outer>.*`), so the CALLER must remove it from each raw row before
   * parsing, or it would surface as an extra field on every child entity.
   */
  rankColumn: string;
}

/**
 * Everything an engine needs to OVERRIDE nested-relation subquery generation, for
 * dialects whose JSON-aggregation shape is fundamentally different from PostgreSQL's
 * `json_agg(json_build_object(...))` (SQL Server's `FOR JSON PATH` expresses the
 * object shape through the child SELECT's column ALIASES rather than an explicit
 * `JSON_OBJECT`, so it cannot be assembled from {@link Dialect.buildJsonObject} /
 * {@link Dialect.buildJsonArrayAgg} primitives, see {@link Dialect.buildRelationSubquery}).
 *
 * The query builder pre-resolves the parts that are engine-independent (alias,
 * select/omit-resolved columns, recursion + param threading) and hands them to the
 * dialect. **Param-push ordering contract:** the override MUST push values to
 * {@link params} in the same order the builder's collect path expects so the SQL
 * cache and pipeline batching stay in sync -
 *   - to-many with `limit`/`offset`/`orderBy` (the "wrap" path) and manyToMany:
 *     `buildWhere(...)` → push `limit` → push `offset` → `recurse(...)` for each
 *     nested relation;
 *   - everything else (to-one, unordered/unlimited to-many): `recurse(...)` for each
 *     nested relation → `buildWhere(...)` (no limit param).
 */
export interface RelationSubqueryContext {
  /** The relation being expanded (its `type`, `to`, `foreignKey`/`referenceKey`, `through`). */
  relDef: RelationDef;
  /** The `with` spec for this relation: `true`, or a {@link WithOptions} object. */
  spec: true | WithOptions;
  /** Shared parameter array, push BOUND values here in the order described above. */
  params: unknown[];
  /** Parent alias or table name (RAW identifier, not quoted) to correlate against. */
  parentRef: string;
  /** Pre-allocated unique alias for this relation's target rows (e.g. `t0`). */
  alias: string;
  /** Target table name (snake_case). */
  targetTable: string;
  /** Target table metadata. */
  targetMeta: TableMetadata;
  /** Resolved target columns (snake_case) honoring `select` / `omit`. */
  targetColumns: string[];
  /** Current recursion depth (for nested {@link recurse} calls, pass `depth + 1`). */
  depth: number;
  /** Breadcrumb path of relation/table names for circular-relation errors. */
  path: string[];
  /** Quote a RAW identifier through the active dialect. */
  quote(name: string): string;
  /**
   * Build a WHERE fragment for `spec.where` against `whereAlias`, PUSHING its params
   * to {@link params}. Returns '' when the spec has no `where`. Call exactly once.
   */
  buildWhere(whereAlias: string): string;
  /**
   * Recurse to build a nested relation's subquery (PUSHING its params to
   * {@link params}). Uses the shared alias counter, so nested aliases never collide.
   */
  recurse(relDef: RelationDef, spec: true | WithOptions, parentRef: string, depth: number, path: string[]): string;
}

/**
 * What an engine can do, stated in full by every engine dialect.
 *
 * Every engine dialect is built by spreading `postgresDialect`, so a flag or
 * hook added to PostgreSQL is inherited by every engine that does not override
 * it (the inheritance trap). This object closes the trap for the questions it
 * answers: each engine dialect sets its OWN `capabilities` as a fresh object
 * literal checked with `satisfies EngineCapabilities`, so adding a key here is
 * a compile error in every engine file until each one decides, and a unit test
 * refuses an engine whose `capabilities` is inherited or shared.
 *
 * Code asks these questions instead of testing `dialect.name`; a source scan
 * (src/test/capabilities-guard.test.ts) refuses a new engine-name test, of any
 * shape, outside a short, commented allowlist that pins each site it exempts.
 * Rendering differences are not capabilities: they belong in the dialect's
 * hooks (a few still switch on the name, allowlisted, until engines stop
 * spreading `postgresDialect`).
 */
export interface EngineCapabilities {
  // ---- Query shape ------------------------------------------------------

  /** `SELECT DISTINCT ON (...)`: findMany `distinct` and groupBy `distinctOn`. Else E017. */
  readonly distinctOn: boolean;

  /** Explicit non-null scalar row-comparison cursors. Omission conservatively refuses them. */
  readonly tupleCursorPredicate?: boolean;

  /**
   * The positional relation encoding (`json_build_array`, see
   * {@link Dialect.buildJsonArray}). One flag answers both questions about it:
   * it is the default `jsonEncoding` where true, and refused (E017) where
   * false, so the default can never pick an encoding the builder refuses.
   */
  readonly positionalJson: boolean;

  /**
   * Whether a JSON object the engine builds for a nested relation keeps its
   * keys in the order the statement wrote them. PostgreSQL, SQLite and SQL
   * Server do; MySQL returns them sorted by length, then bytes. Where true,
   * object-encoded relation rows are decoded through a plan compiled once per
   * query, which reads a row by position; where false they keep the generic
   * walker, and no plan is built.
   */
  readonly jsonObjectKeysAsWritten: boolean;

  /** The `NULLS FIRST` / `NULLS LAST` ordering clause. Explicit `nulls` placement is E017 without it. */
  readonly nullsOrderingClause: boolean;

  /**
   * NULL sorts after every value in an ascending order (PostgreSQL), rather
   * than before it (SQLite, MySQL, SQL Server). A cursor seek places NULL keys
   * where the engine sorts them.
   */
  readonly nullsSortHigh: boolean;

  /** `mode: 'insensitive'` on `in` / `notIn`, which folds every list element in SQL. Else E017. */
  readonly insensitiveInList: boolean;

  /**
   * How two whole JSON documents compare:
   *  - `'jsonb'`: as jsonb, in the where compiler's own PostgreSQL form
   *    (`::jsonb = $1::jsonb`, `#>` path equality); the dialect takes no
   *    {@link Dialect.buildJsonPathEquals}.
   *  - `'exact'`: exactly, key order and whitespace aside, through the
   *    dialect's `buildJsonPathEquals` (MySQL).
   *  - `'text'`: not exactly (SQLite, SQL Server), so a bare array operand and
   *    a document `not` are refused (E017) rather than compared as text. A
   *    path `equals` still uses the dialect's `buildJsonPathEquals` when it
   *    has one.
   */
  readonly jsonDocumentEquality: 'jsonb' | 'exact' | 'text';

  /**
   * JSON path extraction returns SQL-typed values: a JSON number as a number,
   * `true` / `false` as 1 / 0 (SQLite). A path `equals` then binds a number as
   * a number and refuses a boolean.
   */
  readonly jsonExtractTyped: boolean;

  /**
   * A JSON path range filter (`gt`, `lte`, ...) casts the extracted value to an
   * exact `numeric` (`(expr)::numeric`, PostgreSQL); without it the cast is the
   * dialect's float {@link Dialect.castAggregate}.
   */
  readonly jsonExactNumericCast: boolean;

  /**
   * A number compared with a text column converts the stored TEXT to a number
   * (MySQL: `'0zz' = 0` is true), so a number, bigint or boolean bound against
   * a text column binds as its text instead.
   */
  readonly numericTextComparison: boolean;

  /**
   * Declared foreign keys are always enforced, so the mass-mutation guard may
   * trust that a non-null foreign key points at a row. SQLite enforces them
   * only when the connection turned `foreign_keys` on.
   */
  readonly enforcesForeignKeys: boolean;

  /**
   * The batched relation loader pushes a per-parent `limit` into its follow-up
   * query through {@link Dialect.buildPartitionLimit}. Without it the loader
   * fetches every matching child and slices client-side.
   */
  readonly partitionLimitPushdown: boolean;

  // ---- Values -----------------------------------------------------------

  /**
   * The `utcTimestamps` rewrite covers zone-less `timestamp` columns and raw
   * `Date` parameters, as well as `date` columns (which take the UTC day on
   * every SQL engine). PostgreSQL only: MySQL reads a zone-less literal in the
   * session time zone. A table with untyped columns is reported where true.
   */
  readonly utcTimestampRewrite: boolean;

  /**
   * Bound values inside an update expression carry a `::type` cast (the target
   * column's type, `::numeric`, `::int8`), because the driver sends parameters
   * untyped and the server would infer `text`. PostgreSQL only.
   */
  readonly paramTypeCasts: boolean;

  /**
   * An enum is a named database type: `CREATE TYPE ... AS ENUM` in DDL and a
   * `::"EnumName"` cast on writes and filters. Elsewhere an enum column is
   * declared with its labels on the column ({@link Dialect.buildEnumColumn}).
   */
  readonly namedEnumTypes: boolean;

  /**
   * Which columns refuse a plain object or an array written to them (E003):
   *  - `'pg-scalars'`: PostgreSQL's scalar types by their PostgreSQL names,
   *    text types included.
   *  - `'scalars-and-text'`: every non-text scalar type and the text types,
   *    for an engine with a JSON column type (MySQL).
   *  - `'scalars'`: non-text scalar types only; a text column holds
   *    serialized JSON on an engine with no JSON type (SQLite, SQL Server).
   */
  readonly structuredValueColumns: 'pg-scalars' | 'scalars-and-text' | 'scalars';

  // ---- Writes -----------------------------------------------------------

  /**
   * The most bind parameters one statement may carry; `Infinity` for no
   * known limit. Past PostgreSQL's 65535 node-postgres does not refuse: the
   * count wraps and the server answers with a protocol error that reads like
   * a lost connection.
   */
  readonly maxBindParameters: number;

  /**
   * The most rows one plain `INSERT ... VALUES` may carry; `Infinity` for no
   * limit beyond the bind-parameter one (SQL Server: 1000, error 10738 past
   * it). An `onConflict` statement that reads its rows as a derived table is
   * not bound by it.
   */
  readonly maxInsertRows: number;

  /**
   * The most bind parameters each statement of a `createMany` that runs as
   * several statements carries: at most `maxBindParameters`, and lower where
   * an engine slows faster than linearly with a statement's size. SQLite
   * finds each named parameter by a linear search, at prepare and at bind, so
   * 40,000 six-column rows took 141 s in statements of 32,766 parameters and
   * 1 s in statements of 250. A call whose rows cannot be told apart
   * across statements, or on a pool with no `connect()`, is not split below
   * `maxBindParameters` (see `planCreateMany`).
   */
  readonly chunkBindParameters: number;

  /**
   * What a single-statement upsert conflicts on. `'explicit'`: the conflict
   * target it names. `'any-unique-key'`: whichever unique key collides first
   * (MySQL `ON DUPLICATE KEY UPDATE`), so a `create` that can collide on a key
   * `where` does not pin is looked up first, and a multi-row upsert must target
   * the only key its rows can violate.
   */
  readonly upsertConflictTarget: 'explicit' | 'any-unique-key';

  /**
   * How an UPDATE's SET list reads columns. `'snapshot'`: every expression
   * reads the row as it was. `'left-to-right'` (MySQL): a later expression
   * reads an earlier assignment, so Turbine orders the clauses.
   */
  readonly setClauseOrder: 'snapshot' | 'left-to-right';

  /** The reads inside a reselect write's transaction take `FOR UPDATE`, so a concurrent write waits. */
  readonly reselectLocksRows: boolean;

  /**
   * The operator that divides an integer by an integer with truncation: `/`
   * (PostgreSQL, SQLite, SQL Server) or `DIV` (MySQL, whose `/` is decimal).
   */
  readonly integerDivision: '/' | 'DIV';

  /** Update expressions (`expr.*`, `col()` in update data) compile here. Else E017. */
  readonly updateExpressions: boolean;

  /**
   * One multi-row upsert statement applies two rows whose keys are equal only
   * under the column's collation as an insert and an update of one row,
   * rather than refusing (PostgreSQL 21000, SQL Server 8672). Turbine detects
   * it afterwards, so the statement runs in a transaction it can roll back.
   */
  readonly bulkUpsertAppliesRepeatedKeys: boolean;

  /**
   * A `skipDuplicates` insert reports a skipped row as affected, so its row
   * count cannot be the rows it inserted. MySQL: its skip is a no-op
   * `ON DUPLICATE KEY UPDATE`, which under `CLIENT_FOUND_ROWS` (mysql2's
   * default) counts a matched row, and a one-row statement's result carries no
   * `info` to subtract the duplicates from. `createMany` refuses
   * `skipDuplicates` with `returning: false` here (E017). False on an engine
   * that never runs a skip.
   */
  readonly skipDuplicatesCountsSkipped: boolean;

  // ---- Connection and transactions --------------------------------------

  /** `$transaction({ readOnly: true })`: `READ ONLY` after the dialect's BEGIN. Else E017. */
  readonly readOnlyTransactions: boolean;

  /**
   * Server settings as connection parameters (`options=-c name=value`), which
   * is how `statementTimeoutMs` is applied. Else E017.
   */
  readonly connectionParameters: boolean;

  /**
   * A timed-out statement can be cancelled on the server with a protocol
   * cancel request (node-postgres pools), so a timeout can report
   * `outcome: 'not-executed'`.
   */
  readonly backendCancel: boolean;

  /**
   * A transaction can bound its own idle time on the server
   * (`idle_in_transaction_session_timeout`), which a cursor stream's BEGIN sets
   * as the backstop for its idle timeout.
   */
  readonly idleTransactionTimeout: boolean;

  /**
   * A failed statement aborts the whole transaction until it rolls back
   * (PostgreSQL), so the next statement is refused locally rather than sent.
   */
  readonly abortsTransactionOnError: boolean;

  /**
   * Turbine can tell the server's answer to a failed COMMIT from a COMMIT that
   * got none: PostgreSQL's error response carries a SQLSTATE and a severity.
   * Where true, a COMMIT with no such answer may have committed, so it is
   * `TransactionOutcomeUnknownError` and no ROLLBACK follows it. Where false,
   * the driver's error is rethrown and a cleanup ROLLBACK follows; a rollback
   * is then reported only if that ROLLBACK is acknowledged, which settles the
   * outcome on an engine that runs in process (SQLite keeps the transaction
   * open after a failed COMMIT). False on SQL Server and PowDB too, whose
   * answers Turbine does not classify: SQL Server's driver refuses a rollback
   * once its commit has failed, and so does the networked PowDB adapter, so
   * neither claims one. A driver's recovery policy (MySQL, the Neon WebSocket
   * driver) settles its own transactions either way.
   */
  readonly classifiesCommitAnswer: boolean;

  /**
   * What connection object backs a transaction, for `tx.$connection()` and
   * Turbine's own type parsers: `'pg-compatible'` (a node-postgres client or a
   * driver with its interface), `'engine-driver'` (the engine's own driver
   * behind Turbine's pool shim), or `'none'` (no driver connection, E017).
   */
  readonly connectionDriver: 'pg-compatible' | 'engine-driver' | 'none';

  /**
   * The engine prepares every distinct statement text on the server, under a
   * server-wide cap (MySQL's `max_prepared_stmt_count`), so per-statement text
   * such as `sqlComment.dynamic` would exhaust it. Else allowed.
   */
  readonly preparesEveryStatement: boolean;

  /**
   * The SQL grammar the engine's statements are written in, which picks the
   * lexer that screens raw SQL for transaction control (`COMMIT` inside
   * `$transaction` and the rest). `null` is no SQL lexer (PowDB speaks PowQL),
   * so nothing is screened.
   */
  readonly statementSyntax: 'postgresql' | 'mysql' | 'sqlite' | 'mssql' | null;

  // ---- DDL --------------------------------------------------------------

  /**
   * A column's inline `REFERENCES` creates a foreign key. MySQL parses one and
   * ignores it, so its foreign keys are table-level `FOREIGN KEY` clauses.
   */
  readonly inlineForeignKeys: boolean;

  /**
   * An unbounded text or binary column can be a key (primary, unique, index,
   * foreign). MySQL and SQL Server refuse that, so a keyed `text` / `bytea`
   * column is declared with a bounded type there.
   */
  readonly unboundedTextKeys: boolean;
}

/**
 * Refuse a dialect with no `capabilities` object (E003). Every path that builds
 * SQL asks it what the engine can do, so a hand-built dialect written before
 * the object existed would otherwise fail on first use with a TypeError
 * ("cannot read properties of undefined"). Every public entry point that takes
 * a dialect calls this (`TurbineClient`, `QueryInterface`, `schemaToSQL`,
 * `introspect`), so the refusal and its words are the same whichever one a
 * caller reaches first. One `typeof`: `QueryInterface` is built per table.
 */
export function assertDialectCapabilities(dialect: Dialect): void {
  const capabilities = (dialect as { capabilities?: unknown }).capabilities;
  if (typeof capabilities === 'object' && capabilities !== null) return;
  throw new ValidationError(
    `The dialect "${String(dialect.name)}" has no \`capabilities\` object, which says what the engine can do. ` +
      'Build it from an engine dialect (`{ ...postgresDialect, name, capabilities: { ... } }`) and state every ' +
      'EngineCapabilities key.',
  );
}

export interface Dialect {
  /** Dialect identifier. */
  readonly name: DialectName;

  /**
   * What this engine can do. Every engine dialect sets its OWN object, never
   * PostgreSQL's by inheritance; see {@link EngineCapabilities}.
   */
  readonly capabilities: EngineCapabilities;

  /**
   * How write statements surface their affected rows. PostgreSQL uses
   * `'returning'`; the executor branches on this so non-RETURNING engines
   * (MySQL `'reselect'`, SQL Server `'output'`) can still return rows.
   */
  readonly resultStrategy: ResultStrategy;

  /** Parameter placeholder for the Nth value, using a 1-indexed public count. */
  paramPlaceholder(index: number): string;

  /** Quote a SQL identifier (table, column, cursor, alias). */
  quoteIdentifier(name: string): string;

  /** Escape a string literal body for SQL single-quoted strings. */
  escapeStringLiteral(value: string): string;

  /** Empty JSON array literal used as a fallback for to-many relations. */
  readonly emptyJsonArrayLiteral: string;

  /** JSON null literal/fallback for to-one relations. */
  readonly nullJsonLiteral: string;

  /** Build a JSON object expression from output keys and SQL expressions. */
  buildJsonObject(pairs: [key: string, expr: string][]): string;

  /**
   * Build a positional JSON ARRAY expression from ordered SQL expressions -
   * the key-less counterpart to {@link buildJsonObject} used by the opt-in
   * `jsonEncoding: 'positional'` mode. Emitting `json_build_array(v1, v2, …)`
   * instead of `json_build_object('k1', v1, …)` drops every repeated key name
   * from every nested object of every row (the decode side maps positions back
   * to keys via a build-time shape descriptor). Reached only on an engine
   * whose {@link EngineCapabilities.positionalJson} is true (PostgreSQL), so
   * the method is optional on the contract.
   */
  buildJsonArray?(exprs: string[]): string;

  /** Build a JSON array aggregation expression with a dialect-specific empty-array fallback. */
  buildJsonArrayAgg(jsonObjectExpr: string, orderBy?: string): string;

  /**
   * Whether the array-aggregate (`buildJsonArrayAgg`) can take an inline
   * `ORDER BY` argument. PostgreSQL's `json_agg(... ORDER BY ...)` can, so this
   * is `true`. Engines whose array aggregate has no ORDER BY argument
   * (MySQL `JSON_ARRAYAGG`, SQLite `json_group_array`) set this `false` to force
   * the inner-subquery rewrite for every ordered to-many relation.
   */
  readonly aggSupportsInlineOrderBy: boolean;

  /**
   * Render `LIMIT` / `OFFSET` as inline integer literals instead of bound
   * parameters. MySQL sets this `true`: mysql2's binary (prepared) protocol sends
   * JS numbers as `DOUBLE`, which MySQL's `LIMIT`/`OFFSET` reject ("Incorrect
   * arguments to mysqld_stmt_execute"). The values are Turbine-validated
   * non-negative integers (never user strings), so inlining is injection-safe.
   * PostgreSQL / SQLite / SQL Server leave this falsy and keep pagination
   * parameterized, so their generated SQL stays byte-identical.
   */
  readonly inlineLimitOffset?: boolean;

  /**
   * Wrap a correlated nested-relation subquery (and its empty/null fallback) for
   * embedding as a JSON value in a parent `json_build_object`. PostgreSQL emits
   * `COALESCE((subquery), fallback)`. SQLite must additionally `json(...)`-wrap
   * the subquery (its `json_group_array` double-encodes nested objects);
   * SQL Server uses `ISNULL((... FOR JSON PATH), '[]')`.
   */
  wrapJsonSubresult(subquery: string, fallback: string): string;

  /** Whether INSERT/UPDATE/DELETE support RETURNING rows. */
  readonly supportsReturning: boolean;

  /**
   * Whether {@link buildUpsertStatement} honors {@link UpsertStatementInput.updateWhere}
   * (a predicate on the conflict-UPDATE, e.g. Postgres `ON CONFLICT … DO UPDATE
   * SET … WHERE …`). Global filters only push a conflict-UPDATE predicate when
   * this is true, so engines whose upsert cannot express one (MySQL
   * `ON DUPLICATE KEY UPDATE`) never receive an orphaned parameter. Optional -
   * absent is treated as `false`.
   */
  readonly supportsUpsertUpdateWhere?: boolean;

  /** Whether this dialect/engine supports pgvector distance ops (KNN / distance WHERE). */
  readonly supportsVector: boolean;

  /**
   * Whether this dialect/engine can actually answer JSON CONTAINMENT, i.e. the
   * pathless `{ contains }` and `{ equals }` JSON filters that compile through
   * {@link buildJsonContains}.
   *
   * A capability flag rather than a per-operand hook, because the answer turned
   * out not to vary by operand. SQLite emulates containment as
   * `EXISTS (SELECT 1 FROM json_each(col) WHERE value = $1)` while the param is
   * bound as JSON TEXT, and `json_each.value` yields the DECODED SQL value, so
   * the comparison is between two different encodings and never holds. Measured
   * against a real in-process SQLite, every operand type returned zero rows:
   *
   *   stored              filter                PG        SQLite
   *   ["gold"]            contains: 'gold'      match     none   ('gold' = '"gold"')
   *   [1]                 contains: 1           match     none   (INTEGER 1 = TEXT '1')
   *   {"a":1,"t":"gold"}  contains: { a: 1 }    match     none   (no structural walk)
   *
   * So the feature has never worked on that engine at all, and refusing it
   * removes nothing that functioned. Fewer-rows-with-no-error is the exact
   * degrade the capability contract exists to convert into a refusal.
   *
   * Repairing it rather than refusing it is possible and deliberately not done
   * here: `json_each` exposes a `type` column ('text' / 'integer' / 'real' /
   * 'true' / 'false' / 'null'), so a faithful scalar test is
   * `type = $1 AND value IS $2`. That is a param-COUNT change on a path whose
   * build and collect sides must stay in lockstep, which is a different change
   * from this one. Until then the flag is honest and the error names the
   * alternative that is exact today (`{ path: [...], equals }`, which compiles
   * to `json_extract`).
   */
  readonly supportsJsonContains: boolean;

  /**
   * Whether this dialect/engine supports the PostgreSQL full-text `search`
   * filter (`to_tsvector(...) @@ to_tsquery(...)`). Optional: absent is treated
   * as `false`, so only dialects that set it true admit a `search` filter and
   * every other engine throws {@link UnsupportedFeatureError} (E017) instead of
   * emitting SQL its parser cannot read. MySQL `MATCH … AGAINST` and SQL Server
   * `CONTAINS` are different surfaces with different index requirements, so they
   * deliberately stay `false` rather than silently changing the semantics.
   */
  readonly supportsFullTextSearch?: boolean;

  /**
   * Whether this dialect/engine supports native array columns and the array
   * filter operators built on them (`has` → `= ANY(col)`, `hasEvery` → `@>`,
   * `hasSome` → `&&`, `isEmpty` → `cardinality(col)`). Optional: absent is
   * treated as `false`, so SQLite / MySQL / SQL Server (which have no array
   * column type; a JSON column is not the same thing) throw
   * {@link UnsupportedFeatureError} (E017) instead of emitting `ANY(...)`.
   */
  readonly supportsArrayColumns?: boolean;

  /** Whether this dialect/engine supports LISTEN/NOTIFY realtime pub/sub. */
  readonly supportsListenNotify: boolean;

  /** Whether this dialect/engine supports row-level-security session GUCs (set_config). */
  readonly supportsRLS: boolean;

  /** Whether this dialect/engine supports advisory-lock-style migration locking. */
  readonly supportsAdvisoryLock: boolean;

  /**
   * Whether this dialect/engine understands the `plan_cache_mode` session
   * setting (`SET plan_cache_mode = auto | force_custom_plan |
   * force_generic_plan`). Gates the opt-in `planCacheMode` client option.
   *
   * It ALSO gates the per-query `forceCustomPlan` read option, which uses a
   * different mechanism (it withholds the prepared-statement name, so the
   * driver re-parses the statement on every execution and the counter that
   * generic-plan promotion depends on never reaches its threshold) but
   * asks the identical capability question: does this engine have a PostgreSQL
   * plan cache whose generic-plan promotion is worth pinning? An engine that
   * answers no cannot honour either option, so both refuse on the same flag
   * rather than on two flags that could never disagree.
   *
   * A capability flag rather than a `dialect.name === 'postgresql'` test, for
   * the same reason every other refusal here is one: the setting is a property
   * of the PostgreSQL PLAN CACHE, not of the SQL string, so a
   * Postgres-compatible dialect that grows one can opt in without editing
   * client.ts, and one that has the wire protocol but not the plan cache
   * (which is why it is not inherited) can leave it off. Optional:
   * absent is treated as `false`, so every engine that predates the flag keeps
   * throwing {@link UnsupportedFeatureError} (E017).
   *
   * The flag speaks for the DIALECT, not for the server on the other end. A
   * Postgres wire-compatible engine driven through `postgresDialect`
   * (CockroachDB, YugabyteDB, or a pre-12 PostgreSQL) reports `true` here and
   * will instead be refused by the server itself with `unrecognized
   * configuration parameter` when the connection is opened. Turbine has no
   * client-level seam that identifies those engines (`DatabaseAdapter` is a
   * CLI/migration concern and defines no dialect), and the same is already true
   * of the other Postgres-only capabilities on this dialect.
   */
  readonly supportsPlanCacheMode?: boolean;

  /**
   * Whether this dialect supports `LEFT JOIN LATERAL (...) ON true` in the FROM
   * clause. Gates the opt-in `plan: 'lateral'` pick-row ordering. Optional:
   * absent is treated as `false`, so only dialects that set it true admit the
   * lateral plan (else E017). PostgreSQL only in this release.
   */
  readonly supportsLateralJoin?: boolean;

  /**
   * The row-lock strengths a locking read (`lock`) may use on this dialect.
   * The builder appends `FOR <mode> OF <table>` after pagination for a mode in
   * this list and throws {@link UnsupportedFeatureError} (E017) for any other.
   * Optional: absent means none.
   *
   * Every engine dialect sets this as its OWN property, never by inheritance:
   * each one spreads `postgresDialect`, which allows all four, so an engine
   * that forgot it would silently emit PostgreSQL's locking clause. A unit test
   * asserts `Object.hasOwn` for every engine.
   */
  readonly rowLockModes?: readonly RowLockMode[];

  /**
   * Whether `_percentile` aggregates compile here (`percentile_cont` /
   * `percentile_disc ... WITHIN GROUP (ORDER BY ...)`). Optional: absent means
   * E017. Set as an own property on every engine dialect, like
   * {@link rowLockModes}.
   */
  readonly supportsPercentileAggregates?: boolean;

  /**
   * Whether `createMany({ onConflict })` (a multi-row upsert on one named
   * unique key) compiles here. Optional: absent means E017. Set as an own
   * property on every engine dialect, like {@link rowLockModes}.
   */
  readonly supportsBulkUpsert?: boolean;

  /**
   * The alias this dialect's upsert statement gives its target table (SQL
   * Server's `MERGE ... AS T`), which the conflict-UPDATE's column references
   * must use. Absent: the statement names the table directly and references
   * are qualified with the table name. Set only by an engine whose upsert
   * aliases its target, so no other engine can inherit it.
   */
  readonly upsertTargetAlias?: string;

  /**
   * How this dialect surfaces a query plan for a compiled SELECT. When present,
   * `QueryInterface.explain()` prepends `prefix` (plus a single space) to the
   * compiled findMany SQL and runs it as a read, returning the plan text lines.
   * PostgreSQL / CockroachDB / YugabyteDB and MySQL use `EXPLAIN`, SQLite
   * `EXPLAIN QUERY PLAN`. Absent means the engine
   * cannot explain a compiled query in-band (SQL Server, whose SHOWPLAN needs a
   * separate session toggle), so `QueryInterface.explain()` throws E017.
   * Optional: dialects that predate this hook keep throwing E017.
   */
  readonly explainQuery?: { prefix: string };

  /**
   * Build a dialect-specific RETURNING clause. Return an empty string when
   * unsupported, and for an empty column list (a write that returns no column,
   * `createMany({ returning: false })`).
   */
  buildReturningClause(selection?: ReturningSelection): string;

  /** Build a single-row INSERT statement. Inputs are SQL-ready quoted fragments. */
  buildInsertStatement(input: InsertStatementInput): string;

  /** Build a multi-row bulk INSERT statement and its dialect-shaped params. */
  buildBulkInsertStatement(input: BulkInsertStatementInput): BuiltStatement;

  /**
   * Build an INSERT that binds NO column values, so every column takes its
   * declared default: `create({ data: {} })` and `createMany({ data: [{}, …] })`.
   *
   * The naive `INSERT INTO t () VALUES ()` the column-driven builders produce for
   * an empty `data` is a syntax error on every engine but MySQL, and an empty
   * `data` object is easy to reach honestly (a handler that assembles its payload
   * from optional request fields, against a table where every column has a
   * default or is nullable). The correct statement differs per engine, so it
   * lives here rather than as an engine test in the write builders.
   *
   * Implementations MUST honor `rowCount`, and MUST throw an
   * {@link UnsupportedFeatureError} naming the engine when the engine cannot
   * express the requested shape (several engines have a single-row-only
   * `DEFAULT VALUES` and no multi-row equivalent) rather than emitting SQL the
   * database will reject. Optional: a dialect that omits it raises E017 for both
   * shapes.
   */
  buildDefaultValuesInsertStatement?(input: DefaultValuesInsertStatementInput): string;

  /** Build an upsert statement. Inputs are SQL-ready quoted fragments. */
  buildUpsertStatement(input: UpsertStatementInput): string;

  /**
   * Build a multi-row upsert (`createMany({ onConflict })`): insert the rows
   * and, for each row whose conflict key already exists, run `input.update`'s
   * assignments or skip it. Returns the statement and its params, the row
   * values first. Reached only when {@link supportsBulkUpsert} is true, and
   * every engine that sets that flag implements this itself (each one's
   * grammar differs), so the PostgreSQL version is never inherited by use.
   */
  buildBulkUpsertStatement?(input: BulkUpsertStatementInput): BuiltStatement;

  /** Whether native ILIKE is supported. */
  readonly supportsILike: boolean;

  /** Build a case-insensitive LIKE equivalent. */
  buildInsensitiveLike(column: string, paramRef: string): string;

  /**
   * Escape the LIKE metacharacters of this engine in a bound `contains` /
   * `startsWith` / `endsWith` / `stringContains` operand. Optional: when a
   * dialect omits it the shared {@link escapeLike} is used, which escapes the
   * SQL-standard set (`\`, `%`, `_`) and pairs with the `ESCAPE '\'` clause the
   * builders always emit.
   *
   * It exists because the standard set is not the whole set everywhere:
   * T-SQL's `LIKE` also treats `[` as opening a character CLASS, so
   * `{ contains: '[draft]' }` becomes "contains any one of d, r, a, f, t" on
   * SQL Server, a silently over-broad predicate on an engine where every other
   * dialect agrees the value is a literal. That is not injection (the operand
   * is still bound), but it is a wrong answer, and the difference is a property
   * of the ENGINE's pattern grammar, not of the SQL text, which is why it is a
   * dialect hook rather than a branch in the where builder.
   *
   * Whatever a dialect returns MUST be escaped for the character its
   * {@link likeEscapeCharacter} names (a backslash when that is absent), and
   * MUST be identical on the SQL-build and the cache-hit param-collect paths
   * (both call this one hook, so they cannot drift). A dialect that sets
   * `likeEscapeCharacter` must define this hook too: the shared default
   * escapes with a backslash.
   */
  escapeLikePattern?(value: string): string;

  /**
   * The character the emitted `LIKE ... ESCAPE '<c>'` clause names, which
   * {@link escapeLikePattern} prefixes to every metacharacter it escapes.
   * Optional: absent means `\`, the clause every other engine emits, and it is
   * absent on `postgresDialect`, so a dialect built by spreading it inherits
   * nothing.
   *
   * MySQL sets it because a backslash cannot be written as a string literal
   * that means the same thing in every session. With the server default
   * `sql_mode`, `\` escapes inside a literal and `ESCAPE '\'` is an
   * unterminated string (a syntax error); with `NO_BACKSLASH_ESCAPES` it is one
   * backslash. Turbine sets that mode on the connections it opens, but a pool
   * the caller supplies keeps the caller's mode, and changing a session mode on
   * a connection Turbine does not own would change how the caller's own SQL
   * parses. A character with no meaning inside a string literal reads the same
   * in both modes.
   *
   * It must be one character that needs no escaping inside a single-quoted
   * literal (never `'` or `\`) and is not itself a LIKE metacharacter.
   */
  readonly likeEscapeCharacter?: string;

  /** JSON operator support level for this dialect. */
  readonly jsonPathSupport: 'native' | 'function' | 'limited';

  /** Build a JSON containment check. */
  buildJsonContains(column: string, paramRef: string): string;

  /** Build a JSON path text extraction expression. */
  buildJsonPathExtract(column: string, pathParamRef: string): string;

  /**
   * `{ path, equals }` (and a whole-document `equals`, see
   * {@link JsonPathEqualsInput.pathRef}) as a TYPED comparison: the JSON value
   * equals the operand as JSON, so `5` and `"5"` differ and `true` does not
   * match `1`.
   * Throws `UnsupportedFeatureError` (E017) for an operand the engine cannot
   * compare exactly. OPTIONAL and deliberately absent on `postgresDialect`
   * (the where compiler owns the PostgreSQL form, read when
   * {@link EngineCapabilities.jsonDocumentEquality} is `'jsonb'`), so no engine
   * inherits it by spreading; an engine without it compares the text its
   * `buildJsonPathExtract` returns.
   */
  buildJsonPathEquals?(input: JsonPathEqualsInput): string;

  /** Build a correlation clause across single or composite keys. */
  buildCorrelation(
    leftRef: string,
    leftColumns: string | string[],
    rightRef: string,
    rightColumns: string | string[],
  ): string;

  /**
   * How a column whose JSON rendering DIVERGES from the driver's own value
   * should be carried through a `with` subquery, or `undefined` when the
   * column's JSON form already matches.
   *
   * A nested-relation subquery builds JSON (`json_build_object`,
   * `json_group_array`, …) and the JSON number grammar is not the wire
   * grammar: PostgreSQL renders `numeric` as a JSON number, SQLite renders a
   * 64-bit INTEGER as one, and a JSON number is an IEEE double. So the same
   * column read at top level and read through a relation came back as
   * different values, LOSSILY past 2^53, and because `auto` picks between the
   * join and batched strategies by row count, the same query could return
   * either. The fix is to carry the value as text and decode it back with the
   * engine's own rule, which is what this hook pairs up: `sql` must emit an
   * expression the JSON builder can hold, and `decode` must turn that back
   * into exactly what the driver would have produced.
   *
   * Omitting the hook keeps a dialect on the old behavior (no cast, no
   * decode), which is correct for any engine whose JSON rendering agrees with
   * its wire format.
   */
  jsonWireRule?(columnType: string): JsonWireRule | undefined;

  /**
   * How a value the driver hands back for a column of `columnType` (a schema
   * type, e.g. `jsonb`) becomes the value PostgreSQL returns for it, or
   * `undefined` when the driver's value already is that. The row parser applies
   * it to top-level and nested rows alike, so the two cannot disagree.
   *
   * For an engine whose STORAGE differs from the declared type in a way only
   * the schema knows: SQL Server has no JSON column type (2016 to 2022), so a
   * json/jsonb column is NVARCHAR text on every read path. The decode must be
   * safe to apply to exactly what the driver and the engine's JSON builder
   * produce, once. Optional, and absent on PostgreSQL.
   */
  decodeColumnValue?(columnType: string): ((value: unknown) => unknown) | undefined;

  /** Optional type mapping hook for code generation/introspection. */
  typeToTypeScript?(dialectType: string, nullable: boolean): string;

  /**
   * Cast an aggregate result expression to an integer or float SQL type.
   * PostgreSQL uses the postfix casts `expr::int` / `expr::float`; portable
   * engines (e.g. SQLite, which has no `::` cast operator) emit
   * `CAST(expr AS INTEGER/REAL)`. Optional: when a dialect omits it, the query
   * builder falls back to the PostgreSQL postfix cast, so dialects that predate
   * this hook keep emitting byte-identical SQL.
   */
  castAggregate?(expr: string, target: 'int' | 'float'): string;

  /**
   * The argument `AVG` takes for a column of `columnType`, given the column
   * reference, or `undefined` to average the column as it is. PostgreSQL's
   * `avg` over an integer column is an exact fraction (`avg(int4)` is
   * `numeric`), while SQL Server averages an INT as an INT (56.4 becomes 56)
   * and MySQL as a DECIMAL with four more digits of scale (4/3 becomes
   * 1.3333). An engine like that widens the input instead. Optional, and
   * absent on PostgreSQL, so its SQL is unchanged.
   */
  averageArgument?(columnRef: string, columnType: string): string | undefined;

  /**
   * Build a membership (`IN` / `NOT IN`) predicate from a column/expression and
   * a single bound parameter reference. PostgreSQL binds the whole list as one
   * array param (`expr = ANY($n)` / `expr != ALL($n)`), so the placeholder count
   * stays independent of the list length and the SQL cache remains valid.
   * Engines without array parameters override this together with
   * {@link inClauseParam}: SQLite and SQL Server unpack one bound JSON list in a
   * subquery, and MySQL emits `expr IN (:pN)`, which its pool shim expands into
   * one placeholder per element. The builder's text stays length-independent
   * either way. Optional: the query builder falls back to the PostgreSQL
   * `ANY`/`ALL` form when absent.
   */
  buildInClause?(expr: string, paramRef: string, negated: boolean): string;

  /**
   * The single bound value for an `IN` list (paired with {@link buildInClause}).
   * PostgreSQL passes the array through unchanged; SQLite and SQL Server
   * serialize it to JSON, element by element as the scalar binds; MySQL wraps it
   * for its shim to expand. Optional: defaults to the array itself.
   */
  inClauseParam?(values: unknown[]): unknown;
  /** The driver expands a list to separate bind parameters at execution. */
  readonly expandsInLists?: boolean;

  /**
   * Check a string about to be written to a column: return the refusal
   * message, or `undefined` to bind the string as is. `columnType` is the
   * column's declared (PostgreSQL-flavored) type. The write path throws the
   * message as a ValidationError (E003) before any SQL runs.
   *
   * Optional, and absent on every engine whose server refuses text its column
   * cannot hold (PostgreSQL, MySQL in strict mode, SQL Server), where the
   * server's error is the refusal. SQLite defines it, because its type affinity
   * stores such text in a numeric column instead of refusing it. Only the
   * SQLite dialect sets it and no dialect spreads SQLite's, so testing for its
   * presence is sound (unlike a hook on `postgresDialect`, which every engine
   * inherits).
   */
  checkTextWrite?(table: string, column: string, columnType: string, value: string): string | undefined;

  /**
   * How `schemaToSQL` declares a column of a schema-level enum on an engine
   * with no named enum type. Returns the column's type as an input to this
   * dialect's own `buildColumnType`, and optionally a CHECK expression over
   * `column` (already quoted) that admits exactly the labels. Throws E003 for a
   * label the engine cannot declare.
   *
   * PostgreSQL does not use it: it declares the type with `CREATE TYPE ... AS
   * ENUM` and the column names the type. `schemaToSQL` decides that by
   * {@link EngineCapabilities.namedEnumTypes}, not by this hook's absence; an
   * engine without named enum types that does not define the hook gets an
   * UnsupportedFeatureError (E017) for an enum column instead of PostgreSQL's
   * DDL.
   */
  buildEnumColumn?(
    column: string,
    labels: readonly string[],
  ): { type: string; maxLength?: number | null; check?: string };

  /** Optional array-cast hook for bulk insert implementations. */
  arrayType?(baseType: string): string;

  /** Map a schema-builder column type to dialect DDL. */
  buildColumnType(input: ColumnTypeInput): string;

  /** Build a column definition line for CREATE/ALTER TABLE. */
  buildColumnDefinition(input: ColumnDefinitionInput): string;

  /** Build a table-level PRIMARY KEY constraint. */
  buildPrimaryKeyConstraint(columns: string[]): string;

  /** Build a CREATE TABLE statement from SQL-ready definitions. */
  buildCreateTableStatement(input: CreateTableStatementInput): string;

  /** Build a CREATE INDEX statement. */
  buildCreateIndexStatement(input: CreateIndexStatementInput): string;

  /** Build the migration tracking table DDL. */
  buildMigrationTrackingTable(table: string): string;

  /** Build the query that reads applied migrations. */
  buildMigrationSelectApplied(table: string): string;

  /** Build the query that updates an applied migration checksum. */
  buildMigrationUpdateChecksum(table: string): string;

  /** Build the query that records an applied migration. */
  buildMigrationInsertApplied(table: string): string;

  /** Build the query that deletes a rolled-back migration record. */
  buildMigrationDeleteApplied(table: string): string;

  // ---- Transaction control (keywords vary across engines) -----------------

  /** `BEGIN`, optionally with a SQL-ready isolation-level suffix. */
  beginStatement(isolationLevel?: string): string;

  /** Commit the current transaction. */
  commitStatement(): string;

  /** Roll back the current transaction. */
  rollbackStatement(): string;

  /** Establish a savepoint with the given (SQL-ready) name. */
  savepointStatement(name: string): string;

  /** Release the named savepoint. */
  releaseSavepointStatement(name: string): string;

  /** Roll back to the named savepoint. */
  rollbackToSavepointStatement(name: string): string;

  /**
   * Build a transaction-local session-config (GUC) assignment for RLS /
   * multi-tenant context. Both name and value are bound parameters.
   */
  buildSetSessionConfig(name: string, value: string): BuiltStatement;

  // ---- Streaming ----------------------------------------------------------

  /**
   * Drive a server-side stream of result rows on a single connection, yielding
   * row batches of up to `batchSize`. PostgreSQL uses a `DECLARE CURSOR` /
   * `FETCH` / `CLOSE` loop inside a transaction; other engines use their
   * driver's native streaming iterator.
   *
   * `opts.ambientTransaction` tells the dialect the connection is ALREADY inside
   * a caller-owned transaction, so it must not emit its own BEGIN / COMMIT /
   * ROLLBACK (doing so would commit or discard the caller's uncommitted work
   * mid-stream). Engines that emit no transaction control here ignore it.
   */
  openStream(
    connection: StreamableConnection,
    sql: string,
    params: unknown[],
    batchSize: number,
    opts?: OpenStreamOptions,
  ): AsyncGenerator<Record<string, unknown>[], void, undefined>;

  // ---- Introspection ------------------------------------------------------

  /**
   * Schema introspector for this engine. `introspect()` routes through it so
   * engines can override the catalog SQL. Absent on PostgreSQL, whose
   * information_schema / pg_catalog reader in `introspect.ts` is what
   * `introspect()` uses when a dialect has no introspector.
   */
  readonly introspector?: DialectIntrospector;

  // ---- Optional engine-specific overrides (PG/MySQL/SQLite omit them) -------

  /**
   * Build the trailing pagination clause for an OUTER SELECT. Optional: when a
   * dialect omits it, the query builder emits the PostgreSQL form
   * (` LIMIT <ph>` and/or ` OFFSET <ph>`), so PG/MySQL/SQLite stay byte-identical.
   * SQL Server has no `LIMIT`, so it implements this to emit
   * `[ORDER BY (SELECT NULL)] OFFSET <off> ROWS [FETCH NEXT <lim> ROWS ONLY]`.
   */
  buildLimitOffset?(input: LimitOffsetInput): string;

  /**
   * Assemble a full UPDATE statement. Optional: omitted by engines whose returning
   * shape is a trailing clause (PG/SQLite `RETURNING`, MySQL none), the builder
   * falls back to `UPDATE <t> SET <set> <where><returningClause>`. SQL Server
   * implements this to inject `OUTPUT INSERTED.*` between `SET …` and `WHERE …`.
   */
  buildUpdateStatement?(input: UpdateStatementInput): string;

  /**
   * Assemble a full DELETE statement. Optional: see {@link buildUpdateStatement}.
   * SQL Server injects `OUTPUT DELETED.*` between `DELETE FROM <t>` and `WHERE …`.
   */
  buildDeleteStatement?(input: DeleteStatementInput): string;

  /**
   * OVERRIDE nested-relation subquery generation entirely. Optional: when a dialect
   * omits it, the builder uses its native `json_agg(json_build_object(...))` path
   * (PG) routed through {@link buildJsonObject} / {@link buildJsonArrayAgg} /
   * {@link wrapJsonSubresult}, so MySQL and SQLite, which only swap those
   * primitives, produce identical output and never define this hook. SQL Server
   * defines it to emit `FOR JSON PATH` correlated subqueries (its JSON aggregate
   * is expressed through the child SELECT's column aliases, which does not map onto
   * the primitive hooks). See {@link RelationSubqueryContext} for the
   * param-push-ordering contract the override must honor.
   */
  buildRelationSubquery?(ctx: RelationSubqueryContext): string;

  /**
   * Bound a batched relation follow-up to at most N rows per correlation key,
   * by wrapping the compiled child SELECT in a `ROW_NUMBER() OVER (PARTITION
   * BY …)` filter. See {@link PartitionLimitInput} for why a trailing `LIMIT`
   * cannot express this.
   *
   * OPTIONAL, and absent means "no pushdown": the batched loader then fetches
   * every matching child and applies the per-relation `limit` client-side, the
   * behaviour every engine had before this hook existed. That fallback is
   * correct but unbounded in bytes over the wire (200 parents x ~505 children
   * with `limit: 3` measured 101,000 rows fetched to keep 600, +52.9 MB peak
   * heap against +0.5 MB for the join plan), which is why PostgreSQL
   * implements it. The loader uses it only where
   * {@link EngineCapabilities.partitionLimitPushdown} is true (PostgreSQL in
   * this release), since every engine inherits this hook by spreading; the
   * other engines keep the client-side slice.
   *
   * The client-side slice is NOT removed when a dialect implements this: it
   * stays as the belt-and-braces bound, and is a no-op once the engine has
   * already limited each partition. It is also still the whole mechanism for
   * any relation whose `orderBy` does not TOTALLY order the target table, on
   * every engine including this one: a rewrite that reaches here has to return
   * the same rows the join plan's per-parent `ORDER BY … LIMIT n` returns, and
   * with ties present neither plan's choice is forced. See
   * {@link PartitionLimitInput.orderBy}.
   */
  buildPartitionLimit?(input: PartitionLimitInput): string;
}

export interface DialectIntrospector {
  introspect(options: IntrospectOptions): Promise<SchemaMetadata>;
}

export interface IntrospectOptions {
  connectionString: string;
  schema?: string;
  include?: string[];
  exclude?: string[];
  /**
   * Where relation-naming notes go (a renamed or shadowing relation). Absent
   * means the console logger. `introspect()` hands an engine introspector its
   * whole options object, so this is the caller's `IntrospectOptions.logger`.
   */
  logger?: TurbineLogger;
}

/**
 * @deprecated Migration locking is owned by the {@link DatabaseAdapter} seam
 * (`src/adapters/index.ts`, `acquireLock`/`releaseLock`/`statementTimeout`),
 * which is the single canonical locking seam. This interface was never
 * implemented or wired and is retained only for type back-compat; new engines
 * MUST provide a `DatabaseAdapter` instead. Will be removed in a future major.
 */
export interface DialectMigrator {
  acquireLock(lockId: number): Promise<boolean>;
  releaseLock(lockId: number): Promise<void>;
}

/** The bind-parameter limit for one statement on this dialect, or `undefined` when it has none. */
export function maxBindParameters(dialect: Pick<Dialect, 'capabilities'>): number | undefined {
  const limit = dialect.capabilities.maxBindParameters;
  return Number.isFinite(limit) ? limit : undefined;
}

/**
 * PostgreSQL's multi-row `INSERT INTO t (cols) ...` with no conflict clause and
 * no RETURNING: the shared body of `createMany` and its `onConflict` form.
 *
 * The default is `SELECT * FROM UNNEST($1::text[], ...)`, one bound array per
 * COLUMN. The row-major form (`requireRowValues`) is required when a target
 * column is itself array-typed, because the UNNEST transpose flattens nested
 * arrays: one placeholder per cell instead of per column.
 */
function pgBulkInsertBody(dialect: Dialect, input: BulkInsertStatementInput): BuiltStatement {
  if (!input.columnArrayTypes || input.columnArrayTypes.length !== input.columns.length) {
    throw new ValidationError(
      `createMany bulk insert into "${input.table}": columnArrayTypes must supply one UNNEST cast ` +
        `per column, got ${input.columnArrayTypes?.length ?? 0} for ${input.columns.length} columns ` +
        `(${input.columns.join(', ')}). Schema metadata is missing a pgType for at least one column; ` +
        'regenerate it with `npx turbine generate`.',
    );
  }
  if (input.requireRowValues) {
    const params: unknown[] = [];
    const tuples = input.rowValues.map((row) => {
      const cells = input.columns.map((_, i) => {
        params.push(row[i]);
        // No cast: PostgreSQL infers each parameter's type from the INSERT
        // target column, which is what single-row `create` already relies on
        // and is what makes arrays and enums both work here. The casts in
        // `columnArrayTypes` are ARRAY-OF-column-type, correct for the
        // UNNEST transpose but wrong for an individual cell.
        return dialect.paramPlaceholder(params.length);
      });
      return `(${cells.join(', ')})`;
    });
    return { sql: `INSERT INTO ${input.table} (${input.columns.join(', ')}) VALUES ${tuples.join(', ')}`, params };
  }
  const columnArrays = input.columns.map((_, columnIndex) => input.rowValues.map((row) => row[columnIndex]));
  const unnestArgs = input.columns.map((_, i) => `${dialect.paramPlaceholder(i + 1)}::${input.columnArrayTypes![i]}`);
  return {
    sql: `INSERT INTO ${input.table} (${input.columns.join(', ')}) SELECT * FROM UNNEST(${unnestArgs.join(', ')})`,
    params: columnArrays,
  };
}

/**
 * `DO NOTHING`, or `DO UPDATE SET ... [WHERE ...]`: the action of an
 * `ON CONFLICT (target)` clause, shared by PostgreSQL and SQLite, whose
 * grammars agree here. The update compiles after the row values are bound.
 */
export function onConflictAction(input: BulkUpsertStatementInput, params: unknown[], refs: BulkUpsertRefs): string {
  if (!input.update) return 'DO NOTHING';
  const update = input.update(params, refs);
  return `DO UPDATE SET ${update.setClauses.join(', ')}${update.where ? ` WHERE ${update.where}` : ''}`;
}

/** PostgreSQL implementation of the dialect contract. */
export const postgresDialect: Dialect = {
  name: 'postgresql',
  capabilities: Object.freeze({
    distinctOn: true,
    tupleCursorPredicate: true,
    positionalJson: true,
    jsonObjectKeysAsWritten: true,
    nullsOrderingClause: true,
    nullsSortHigh: true,
    insensitiveInList: true,
    jsonDocumentEquality: 'jsonb',
    jsonExtractTyped: false,
    jsonExactNumericCast: true,
    numericTextComparison: false,
    enforcesForeignKeys: true,
    partitionLimitPushdown: true,
    utcTimestampRewrite: true,
    paramTypeCasts: true,
    namedEnumTypes: true,
    structuredValueColumns: 'pg-scalars',
    // Counted in a 16-bit field.
    maxBindParameters: 65535,
    maxInsertRows: Number.POSITIVE_INFINITY,
    chunkBindParameters: 65535,
    upsertConflictTarget: 'explicit',
    setClauseOrder: 'snapshot',
    reselectLocksRows: false,
    integerDivision: '/',
    updateExpressions: true,
    bulkUpsertAppliesRepeatedKeys: false,
    skipDuplicatesCountsSkipped: false,
    readOnlyTransactions: true,
    connectionParameters: true,
    backendCancel: true,
    idleTransactionTimeout: true,
    abortsTransactionOnError: true,
    classifiesCommitAnswer: true,
    connectionDriver: 'pg-compatible',
    preparesEveryStatement: false,
    statementSyntax: 'postgresql',
    inlineForeignKeys: true,
    unboundedTextKeys: true,
  } satisfies EngineCapabilities),
  resultStrategy: 'returning',
  supportsReturning: true,
  supportsUpsertUpdateWhere: true,
  supportsILike: true,
  jsonPathSupport: 'native',
  emptyJsonArrayLiteral: "'[]'::json",
  nullJsonLiteral: 'NULL',
  aggSupportsInlineOrderBy: true,
  supportsVector: true,
  supportsJsonContains: true,
  supportsFullTextSearch: true,
  supportsArrayColumns: true,
  supportsListenNotify: true,
  supportsRLS: true,
  supportsAdvisoryLock: true,
  supportsPlanCacheMode: true,
  supportsLateralJoin: true,
  rowLockModes: ['update', 'noKeyUpdate', 'share', 'keyShare'],
  supportsPercentileAggregates: true,
  supportsBulkUpsert: true,
  explainQuery: { prefix: 'EXPLAIN' },

  paramPlaceholder(index: number): string {
    return `$${index}`;
  },

  quoteIdentifier(name: string): string {
    return `"${name.replace(/"/g, '""')}"`;
  },

  escapeStringLiteral(value: string): string {
    return value.replace(/'/g, "''");
  },

  buildJsonObject(pairs: [key: string, expr: string][]): string {
    const args = pairs.map(([key, expr]) => `'${this.escapeStringLiteral(key)}', ${expr}`);
    // Postgres caps function calls at 100 arguments (= 50 key/value pairs).
    // Wide tables (or wide select+relation trees) exceed that, so chunk into
    // multiple jsonb_build_object calls merged with `||`, cast back to json.
    if (pairs.length > 50) {
      const chunks: string[] = [];
      for (let i = 0; i < args.length; i += 50) {
        chunks.push(`jsonb_build_object(${args.slice(i, i + 50).join(', ')})`);
      }
      return `(${chunks.join(' || ')})::json`;
    }
    return `json_build_object(${args.join(', ')})`;
  },

  buildJsonArray(exprs: string[]): string {
    // Mirror buildJsonObject's chunking at the SAME 50-element threshold: for
    // wide rows, concatenate 50-element jsonb_build_array calls with `||` (which
    // concatenates jsonb arrays) and cast back to json. `jsonb ||` preserves
    // element order, so positions map back to keys unchanged after decode.
    if (exprs.length > 50) {
      const chunks: string[] = [];
      for (let i = 0; i < exprs.length; i += 50) {
        chunks.push(`jsonb_build_array(${exprs.slice(i, i + 50).join(', ')})`);
      }
      return `(${chunks.join(' || ')})::json`;
    }
    return `json_build_array(${exprs.join(', ')})`;
  },

  buildJsonArrayAgg(jsonObjectExpr: string, orderBy?: string): string {
    const suffix = orderBy ? ` ${orderBy}` : '';
    return `COALESCE(json_agg(${jsonObjectExpr}${suffix}), ${this.emptyJsonArrayLiteral})`;
  },

  wrapJsonSubresult(subquery: string, fallback: string): string {
    return `COALESCE((${subquery}), ${fallback})`;
  },

  buildReturningClause(selection: ReturningSelection = '*'): string {
    if (selection !== '*' && selection.length === 0) return '';
    return ` RETURNING ${selection === '*' ? '*' : selection.join(', ')}`;
  },

  buildInsertStatement(input: InsertStatementInput): string {
    return `INSERT INTO ${input.table} (${input.columns.join(', ')}) VALUES (${input.valuePlaceholders.join(', ')})${this.buildReturningClause(input.returning)}`;
  },

  buildBulkInsertStatement(input: BulkInsertStatementInput): BuiltStatement {
    const body = pgBulkInsertBody(this, input);
    const conflict = input.skipDuplicates ? ' ON CONFLICT DO NOTHING' : '';
    return { sql: `${body.sql}${conflict}${this.buildReturningClause(input.returning)}`, params: body.params };
  },

  buildBulkUpsertStatement(input: BulkUpsertStatementInput): BuiltStatement {
    // `INSERT ... SELECT * FROM UNNEST(...) ON CONFLICT ... DO UPDATE ... WHERE
    // ... RETURNING` is valid as is: PostgreSQL has no parse ambiguity between
    // the SELECT and the conflict clause.
    const body = pgBulkInsertBody(this, input);
    return {
      sql:
        `${body.sql} ON CONFLICT (${input.conflictColumns.join(', ')}) ` +
        onConflictAction(input, body.params, { target: input.table, incoming: 'EXCLUDED' }) +
        this.buildReturningClause(input.returning),
      params: body.params,
    };
  },

  buildDefaultValuesInsertStatement(input: DefaultValuesInsertStatementInput): string {
    const conflict = input.skipDuplicates ? ' ON CONFLICT DO NOTHING' : '';
    if (input.rowCount === 1) {
      return `INSERT INTO ${input.table} DEFAULT VALUES${conflict}${this.buildReturningClause(input.returning)}`;
    }
    // N all-defaults rows: `DEFAULT VALUES` is single-row only, so feed the
    // INSERT a zero-column SELECT of N source rows instead. Every column still
    // takes its default (nothing is projected into the INSERT), and unlike
    // `VALUES (DEFAULT), (DEFAULT)` it does not depend on the table's first
    // column accepting the DEFAULT keyword. `rowCount` is the caller's array
    // length, so the literal is an internal integer, not a bound user value.
    return (
      `INSERT INTO ${input.table} SELECT FROM generate_series(1, ${input.rowCount})` +
      `${conflict}${this.buildReturningClause(input.returning)}`
    );
  },

  buildUpsertStatement(input: UpsertStatementInput): string {
    return (
      `INSERT INTO ${input.table} (${input.insertColumns.join(', ')}) VALUES (${input.valuePlaceholders.join(', ')})` +
      ` ON CONFLICT (${input.conflictColumns.join(', ')}) DO UPDATE SET ${input.updateSetClauses.join(', ')}` +
      (input.updateWhere ? ` WHERE ${input.updateWhere}` : '') +
      this.buildReturningClause(input.returning)
    );
  },

  buildInsensitiveLike(column: string, paramRef: string): string {
    return `${column} ILIKE ${paramRef}`;
  },

  buildJsonContains(column: string, paramRef: string): string {
    return `${column} @> ${paramRef}::jsonb`;
  },

  buildJsonPathExtract(column: string, pathParamRef: string): string {
    return `${column} #>> ${pathParamRef}::text[]`;
  },

  buildCorrelation(leftRef, leftColumns, rightRef, rightColumns): string {
    const leftCols = Array.isArray(leftColumns) ? leftColumns : [leftColumns];
    const rightCols = Array.isArray(rightColumns) ? rightColumns : [rightColumns];

    return leftCols
      .map((col, i) => `${leftRef}.${this.quoteIdentifier(col)} = ${rightRef}.${this.quoteIdentifier(rightCols[i]!)}`)
      .join(' AND ');
  },

  typeToTypeScript(dialectType: string, nullable: boolean): string {
    return pgTypeToTs(dialectType, nullable);
  },

  castAggregate(expr: string, target: 'int' | 'float'): string {
    return `${expr}::${target}`;
  },

  buildInClause(expr: string, paramRef: string, negated: boolean): string {
    return negated ? `${expr} != ALL(${paramRef})` : `${expr} = ANY(${paramRef})`;
  },

  inClauseParam(values: unknown[]): unknown {
    return values;
  },

  arrayType(baseType: string): string {
    return pgArrayType(baseType);
  },

  jsonWireRule(columnType: string): JsonWireRule | undefined {
    // `json_build_object` renders these as a JSON number / bare token that does
    // not match what the driver returns for the same column (numeric past
    // double precision and int8 past 2^53 lose digits outright). Carry the
    // driver's own wire TEXT instead and hand it back to the driver's parser
    // for that OID, so the join strategy returns exactly what a top-level read
    // returns.
    const oid = jsonWireCoercionOid(columnType);
    if (oid === undefined) return undefined;
    return {
      sql: (ref) => `${ref}::text`,
      decode: (value) => coerceJsonWireValue(oid, value),
    };
  },

  buildColumnType(input: ColumnTypeInput): string {
    if (input.type === 'VARCHAR' && input.maxLength != null) {
      return `VARCHAR(${input.maxLength})`;
    }
    return input.type;
  },

  buildColumnDefinition(input: ColumnDefinitionInput): string {
    const parts = [input.name, this.buildColumnType(input)];
    if (input.primaryKey) parts.push('PRIMARY KEY');
    if (input.unique && !input.primaryKey) parts.push('UNIQUE');
    if (input.notNull) parts.push('NOT NULL');
    if (input.defaultValue != null) parts.push(`DEFAULT ${input.defaultValue}`);
    if (input.references) parts.push(`REFERENCES ${input.references.table}(${input.references.column})`);
    return parts.join(' ');
  },

  buildPrimaryKeyConstraint(columns: string[]): string {
    return `PRIMARY KEY (${columns.join(', ')})`;
  },

  buildCreateTableStatement(input: CreateTableStatementInput): string {
    const body = input.definitions.map((d) => `    ${d}`).join(',\n');
    return `CREATE TABLE ${input.table} (\n${body}\n);`;
  },

  buildCreateIndexStatement(input: CreateIndexStatementInput): string {
    return `CREATE INDEX ${input.name} ON ${input.table}(${input.columns.join(', ')});`;
  },

  buildMigrationTrackingTable(table: string): string {
    return `
  CREATE TABLE IF NOT EXISTS ${table} (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    checksum TEXT NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
`;
  },

  buildMigrationSelectApplied(table: string): string {
    return `SELECT id, name, applied_at, checksum FROM ${table} ORDER BY id ASC`;
  },

  buildMigrationUpdateChecksum(table: string): string {
    return `UPDATE ${table} SET checksum = ${this.paramPlaceholder(1)} WHERE name = ${this.paramPlaceholder(2)}`;
  },

  buildMigrationInsertApplied(table: string): string {
    return `INSERT INTO ${table} (name, checksum) VALUES (${this.paramPlaceholder(1)}, ${this.paramPlaceholder(2)}) ON CONFLICT (name) DO NOTHING`;
  },

  buildMigrationDeleteApplied(table: string): string {
    return `DELETE FROM ${table} WHERE name = ${this.paramPlaceholder(1)}`;
  },

  beginStatement(isolationLevel?: string): string {
    return isolationLevel ? `BEGIN ISOLATION LEVEL ${isolationLevel}` : 'BEGIN';
  },

  commitStatement(): string {
    return 'COMMIT';
  },

  rollbackStatement(): string {
    return 'ROLLBACK';
  },

  savepointStatement(name: string): string {
    return `SAVEPOINT ${name}`;
  },

  releaseSavepointStatement(name: string): string {
    return `RELEASE SAVEPOINT ${name}`;
  },

  rollbackToSavepointStatement(name: string): string {
    return `ROLLBACK TO SAVEPOINT ${name}`;
  },

  buildSetSessionConfig(name: string, value: string): BuiltStatement {
    // set_config(name, value, is_local=true), the parameterizable,
    // transaction-local equivalent of `SET LOCAL` (which rejects bind params).
    return {
      sql: `SELECT set_config(${this.paramPlaceholder(1)}, ${this.paramPlaceholder(2)}, true)`,
      params: [name, value],
    };
  },

  buildPartitionLimit(input: PartitionLimitInput): string {
    // Two wrapper levels, and both are needed: `ROW_NUMBER()` is a window
    // function, so it cannot appear in the same WHERE that filters on it.
    // Aliases are deliberately not in the `t<n>` family the relation builder
    // allocates, so a future caller that wraps a query carrying those aliases
    // cannot shadow one.
    const inner = this.quoteIdentifier('turbine_pl_src');
    const outer = this.quoteIdentifier('turbine_pl_rank');
    const rank = this.quoteIdentifier(input.rankColumn);
    const order = (ref: string): string =>
      input.orderBy
        .map((o) => `${ref}.${this.quoteIdentifier(o.column)} ${o.direction}${o.nulls ? ` NULLS ${o.nulls}` : ''}`)
        .join(', ');
    // The empty-list branches are defensive only: the loader never asks for
    // this rewrite without a total order (see the note on
    // `PartitionLimitInput.orderBy`). An unordered window numbers each
    // partition arbitrarily, and so does the join plan's ORDER-BY-less
    // per-parent `LIMIT`, but they are different plans over different row sets
    // and were measured choosing differently, so that shape keeps the loader's
    // client-side slice rather than arriving here.
    const windowOrder = input.orderBy.length > 0 ? ` ORDER BY ${order(inner)}` : '';
    // The OUTER ordering is not cosmetic: the loader buckets children in result
    // order, so without re-applying it here the relation array would come back
    // in whatever order the rank filter happened to emit. It agrees with the
    // window's own ordering by construction, since both are this one list and
    // that list admits no ties, so the outer sort cannot pick a different order
    // among the ranked rows than the rank did.
    const outerOrder = input.orderBy.length > 0 ? ` ORDER BY ${order(outer)}` : '';
    const lower = input.offsetPlaceholder ? ` AND ${outer}.${rank} > ${input.offsetPlaceholder}` : '';
    return (
      `SELECT ${outer}.* FROM (SELECT ${inner}.*, ROW_NUMBER() OVER (PARTITION BY ` +
      `${inner}.${this.quoteIdentifier(input.partitionColumn)}${windowOrder}) AS ${rank} ` +
      `FROM (${input.innerSql}) AS ${inner}) AS ${outer} ` +
      `WHERE ${outer}.${rank} <= ${input.limitPlaceholder}${lower}${outerOrder}`
    );
  },

  async *openStream(
    connection: StreamableConnection,
    sql: string,
    params: unknown[],
    batchSize: number,
    opts?: OpenStreamOptions,
  ): AsyncGenerator<Record<string, unknown>[], void, undefined> {
    // Cursors require a single connection inside a transaction: BEGIN → DECLARE
    // … NO SCROLL CURSOR FOR → FETCH n (loop) → CLOSE → COMMIT; ROLLBACK on
    // error. Under an ambient (caller-owned) transaction the three transaction
    // statements are skipped, but the cursor is still CLOSEd: it would otherwise
    // sit open on the caller's connection until their transaction ends.
    const ambient = opts?.ambientTransaction === true;
    const cursorName = `turbine_cursor_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const quotedCursor = this.quoteIdentifier(cursorName);
    if (!ambient) await connection.query(this.beginStatement());
    let failed = false;
    try {
      await connection.query(`DECLARE ${quotedCursor} NO SCROLL CURSOR FOR ${sql}`, params);
      while (true) {
        const batch = await connection.query(`FETCH ${batchSize} FROM ${quotedCursor}`);
        if (batch.rows.length === 0) break;
        yield batch.rows;
        if (batch.rows.length < batchSize) break;
      }
    } catch (err) {
      // The transaction is aborted, so CLOSE would fail too: skip cleanup and
      // let the rollback (ours, or the caller's on an ambient transaction) drop
      // the cursor. Never let a cleanup failure mask this error.
      failed = true;
      if (!ambient) {
        try {
          await connection.query(this.rollbackStatement());
        } catch {
          // Connection may already be broken, ignore rollback error.
        }
      }
      throw err;
    } finally {
      // Reached on normal completion AND on early exit (`break` from the
      // consumer's `for await` runs the generator's return path through here),
      // which is the case the old try-only cleanup leaked.
      if (!failed) {
        try {
          await connection.query(`CLOSE ${quotedCursor}`);
        } catch {
          // Best-effort: a broken CLOSE must not replace a clean drain with an
          // error. Ending the transaction drops the cursor regardless.
        }
        if (!ambient) await connection.query(this.commitStatement());
      }
    }
  },

  // No `introspector`: `introspect()` reads the PostgreSQL catalog itself when a
  // dialect has none. A field here would have to reach introspect.ts through a
  // dynamic import (introspect.ts imports this dialect), and a bundler without
  // code splitting inlines that import WHOLE, which put the entire catalog
  // reader into the serverless entry and every engine entry (4 to 6 kB brotli
  // each) for a function none of them call at runtime.
};
