/**
 * turbine-orm/mssql, Microsoft SQL Server engine (driver-injected, optional peer)
 *
 * Binds Turbine to SQL Server 2016+ via the `mssql` driver (which wraps
 * `tedious`). `mssql` is **not** a root dependency, it is an **optional peer**:
 * `npm i turbine-orm` pulls nothing extra, and only consumers who
 * `import 'turbine-orm/mssql'` install `mssql` themselves. The factory loads it
 * through a dynamic `import('mssql')` so importing this module never crashes when
 * `mssql` is absent for a consumer who does not use it. Turbine's root runtime
 * dependency stays exactly `pg`.
 *
 * ## The three hard SQL Server realities this engine solves
 *
 *  1. **No `RETURNING`.** `INSERT`/`UPDATE`/`DELETE` cannot trail a `RETURNING`
 *     clause; SQL Server returns affected rows via `OUTPUT INSERTED.*` /
 *     `OUTPUT DELETED.*` injected MID-statement (between the column list and
 *     `VALUES`, or between `SET …` and `WHERE …`). `mssqlDialect.resultStrategy =
 *     'output'`: the statement returns its own rows in ONE round-trip (executed
 *     exactly like the PostgreSQL `'returning'` path). Upsert becomes a
 *     `MERGE … WHEN MATCHED … WHEN NOT MATCHED … OUTPUT INSERTED.* ;` (a MERGE
 *     must end with `;`).
 *  2. **No `json_agg`.** SQL Server has no JSON aggregate function; the idiomatic
 *     single-query nested-relation path is `(SELECT child cols … FOR JSON PATH)`,
 *     whose object shape is expressed by the child SELECT's column ALIASES rather
 *     than an explicit `JSON_OBJECT(...)`. That does NOT map onto
 *     `buildJsonObject`/`buildJsonArrayAgg`, so `mssqlDialect` defines the
 *     `Dialect.buildRelationSubquery` override and owns the whole correlated subquery. To-many wraps
 *     `ISNULL((… FOR JSON PATH), '[]')` (FOR JSON over zero rows is NULL, not
 *     `[]`); to-one adds `, WITHOUT_ARRAY_WRAPPER` and lets NULL be the no-row
 *     value. Nested relations are embedded with `JSON_QUERY(...)` so they stay
 *     real JSON instead of being escaped as a string. `INCLUDE_NULL_VALUES`
 *     keeps NULL columns present (matching PostgreSQL `json_build_object`).
 *  3. **No `LIMIT`.** Paging is `ORDER BY … OFFSET n ROWS FETCH NEXT m ROWS ONLY`,
 *     which requires an ORDER BY, a stable `ORDER BY (SELECT NULL)` is injected
 *     when the query has none (`Dialect.buildLimitOffset`).
 *
 * ## Named `@pN` placeholders (no positional `?`)
 *
 * `mssqlDialect.paramPlaceholder = (i) => '@p' + i`. The driver shim binds via
 * `request.input('p' + i, value)`, so binding is by NAME and independent of where
 * each placeholder lands in the SQL text, exactly the guarantee PostgreSQL's
 * numbered `$N` gives. (SQL Server is naturally named-param friendly, sidestepping
 * the positional-`?` mis-bind bug the SQLite/MySQL phases hit.)
 *
 * ## Capabilities & limits (vs PostgreSQL)
 *
 * - **Single query nested relations preserved** via `FOR JSON PATH` (SQL Server
 *   2016+). Ordered/limited to-many uses `ORDER BY … OFFSET/FETCH` inside the FOR
 *   JSON subquery (no inner-subquery rewrite needed, FOR JSON aggregates AFTER
 *   the row selection).
 * - **Result strategy `'output'`:** create/update/delete/upsert return their rows
 *   from the same statement. `createMany` returns the inserted rows via
 *   `OUTPUT INSERTED.*` on the multi-row VALUES insert (≤ 1000 rows / 2098 params
 *   per statement, exceeding either throws a clear `ValidationError`; chunk
 *   yourself or use single `create`s).
 * - **MERGE concurrency caveat:** `MERGE` is the upsert primitive; under high
 *   concurrency a `MERGE` can still race (it is NOT a substitute for a unique
 *   constraint). Keep the conflict target backed by a real `UNIQUE`/`PK` index,
 *   and rely on the typed `UniqueConstraintError` (2627/2601 → E008) for the
 *   loser of a race.
 * - **Unsupported (throw `UnsupportedFeatureError`):** pgvector distance ops,
 *   LISTEN/NOTIFY (`$listen`/`$notify`), RLS `sessionContext` (sp_set_session_context
 *   exists but is connection-scoped, not transaction-local, so it is not wired -
 *   throws rather than silently leaking context across pooled connections).
 * - **Advisory-lock migration locking** is available in principle via
 *   `sp_getapplock`/`sp_releaseapplock` (`supportsAdvisoryLock = true`); the
 *   migrate CLI is still PostgreSQL-only, so this flag documents intent for a
 *   future adapter.
 * - **Case-insensitive matching** uses `LOWER(col) LIKE LOWER(ref)`, deterministic
 *   regardless of the column's collation (note this can defeat an index unless a
 *   computed/persisted `LOWER()` index exists).
 * - **bignum:** the shim applies the same safe-int policy Turbine uses for Postgres
 *   `int8` (number when it fits in 2^53, decimal string otherwise) WITHOUT mutating
 *   any global driver state. `DECIMAL`/`NUMERIC`/`MONEY` come back as strings;
 *   `BIT` binds/returns booleans.
 * - **`DISTINCT ON`** is PostgreSQL-only and is not translated, avoid `distinct`
 *   on SQL Server.
 *
 * ## Example
 *
 * ```ts
 * import { turbineMssql } from 'turbine-orm/mssql';
 * import { SCHEMA } from './generated/turbine/metadata.js';
 *
 * const db = await turbineMssql('mssql://sa:Passw0rd!@localhost:1433/app', SCHEMA);
 * const users = await db.users.findMany({ with: { posts: true }, limit: 10 });
 * await db.disconnect();
 * ```
 */

import type { EventEmitter } from 'node:events';
import {
  type DisconnectOptions,
  type DisconnectResult,
  type PgCompatPool,
  type PgCompatPoolClient,
  TurbineClient,
} from './client.js';
import {
  type BuiltStatement,
  type BulkInsertStatementInput,
  type BulkUpsertStatementInput,
  type ColumnDefinitionInput,
  type ColumnTypeInput,
  type CreateIndexStatementInput,
  type CreateTableStatementInput,
  type DefaultValuesInsertStatementInput,
  type DeleteStatementInput,
  type Dialect,
  type DialectIntrospector,
  type EngineCapabilities,
  type InsertStatementInput,
  type IntrospectOptions,
  type JsonPathEqualsInput,
  type JsonWireRule,
  type LimitOffsetInput,
  type OpenStreamOptions,
  postgresDialect,
  type RelationSubqueryContext,
  type ReturningSelection,
  type StreamableConnection,
  type UpdateStatementInput,
  type UpsertStatementInput,
} from './dialect.js';
import type { EngineClientConfig } from './engine-config.js';
import {
  ConnectionError,
  malformedConnectionStringMessage,
  markValueBearingMessage,
  RelationError,
  UnsupportedFeatureError,
  ValidationError,
} from './errors.js';
import {
  applyTableFilters,
  assertDistinctColumnFields,
  type IntrospectOptions as CatalogIntrospectOptions,
  compareCatalogNames,
  deriveRelations,
  type ForeignKeyEntry,
  foreignKeyConstraintNames,
  nullRecord,
  type RelationCatalogFacts,
  referentialActionFromCatalog,
} from './introspect.js';
import importOptionalPeer from './optional-peer-import.cjs';
import { orderByEntries } from './query/filters.js';
import { availableClause } from './query/utils.js';
import {
  type ColumnMetadata,
  camelToSnake,
  type IndexMetadata,
  isDateType,
  normalizeKeyColumns,
  type RelationDef,
  type SchemaMetadata,
  snakeToCamel,
  type TableMetadata,
} from './schema.js';
import { rewritePositionalPlaceholders } from './sql-placeholders.js';

// ---------------------------------------------------------------------------
// SQL Server / connection limits
// ---------------------------------------------------------------------------

/**
 * Max bound parameters per SQL Server statement, as the driver sends them.
 * The server's limit is 2100 per RPC call, and `mssql` runs a parameterized
 * statement through `sp_executesql`, whose own `@stmt` and `@params` take two
 * of them: measured, 2098 runs and 2099 is refused with error 8003.
 */
const MSSQL_MAX_PARAMS = 2098;
/** Max rows per multi-row INSERT … VALUES statement. */
const MSSQL_MAX_INSERT_ROWS = 1000;

/** Integer column types narrower than 64 bits, in SQL Server and code-first (PostgreSQL) spellings. */
const SMALL_INTEGER_TYPES: ReadonlySet<string> = new Set([
  'tinyint',
  'smallint',
  'int',
  'integer',
  'int2',
  'int4',
  'serial',
  'smallserial',
]);

/** Canonical key sort matching the query builder's `sortedEntries`/collect order. */
function sortedRelEntries<V>(obj: Record<string, V>): [string, V][] {
  return Object.entries(obj).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

// ---------------------------------------------------------------------------
// Minimal structural typing for the `mssql` surface used here
// ---------------------------------------------------------------------------
//
// Typed structurally (not via `import type` from mssql) so this module stays
// compilable when mssql is absent and the shim logic stays decoupled from
// mssql's heavy generic types. The real pool is loaded via a dynamic import in
// the factory and cast to these shapes.

/** A value `mssql` accepts as a bound parameter (driver infers the SQL type). */
type MssqlParam = null | number | bigint | string | boolean | Date | Uint8Array;

interface MssqlRequest {
  input(name: string, value: unknown): MssqlRequest;
  input(name: string, type: unknown, value: unknown): MssqlRequest;
  query<R = Record<string, unknown>>(text: string): Promise<MssqlQueryResult<R>>;
  batch<R = Record<string, unknown>>(text: string): Promise<MssqlQueryResult<R>>;
}

interface MssqlStreamingRequest extends MssqlRequest, Pick<EventEmitter, 'on' | 'removeListener'> {
  stream: boolean;
  pause(): boolean;
  resume(): boolean;
  cancel(): boolean;
}

/** Per-column metadata `mssql` attaches to a recordset (`recordset.columns`). */
interface MssqlColumnMeta {
  [name: string]: { type?: { name?: string; declaration?: string } } | undefined;
}

interface MssqlQueryResult<R = Record<string, unknown>> {
  // `mssql` attaches column metadata to the recordset array itself.
  recordset?: R[] & { columns?: MssqlColumnMeta };
  recordsets?: R[][];
  rowsAffected?: number[];
}

interface MssqlTransaction {
  begin(isolationLevel?: number): Promise<unknown>;
  commit(): Promise<unknown>;
  rollback(): Promise<unknown>;
}

interface MssqlConnectionPool {
  connect(): Promise<MssqlConnectionPool>;
  request(): MssqlRequest;
  close(): Promise<unknown>;
  readonly connected?: boolean;
}

/** The subset of the `mssql` module namespace the shim constructs. */
interface MssqlModule {
  // biome-ignore lint/suspicious/noExplicitAny: mssql config is loosely typed at this seam.
  connect(config: any): Promise<MssqlConnectionPool>;
  ConnectionPool: new (
    // biome-ignore lint/suspicious/noExplicitAny: ConnectionPool ctor takes a config or connection string.
    config: any,
  ) => MssqlConnectionPool;
  Request: new (parent: MssqlConnectionPool | MssqlTransaction) => MssqlRequest;
  Transaction: new (pool: MssqlConnectionPool) => MssqlTransaction;
  ISOLATION_LEVEL: Record<string, number>;
  /** SQL types a parameter is declared with when the driver's own inference is wrong for it. */
  BigInt?: unknown;
  DateTime2?: (scale?: number) => unknown;
}

// ---------------------------------------------------------------------------
// Value coercion (params in)
// ---------------------------------------------------------------------------

/**
 * Coerce an arbitrary JS value into something `mssql` can bind. `BIT` accepts JS
 * booleans directly; `undefined`/`null` → NULL; `bigint` follows the safe-int
 * policy (number when it fits in 2^53, else a decimal string, no precision
 * loss); a `Date` passes through, a `Uint8Array` binds as a Buffer view (VARBINARY);
 * any remaining object/array → JSON text
 * (matches how Turbine already pre-serializes JSON filter params).
 */
function toMssqlParam(value: unknown): MssqlParam {
  if (value === undefined || value === null) return null;
  switch (typeof value) {
    case 'boolean':
    case 'number':
    case 'string':
      return value;
    case 'bigint':
      return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)
        ? Number(value)
        : value.toString();
  }
  if (value instanceof Date) return value;
  // The driver infers VARBINARY only for a Buffer; any other Uint8Array was
  // bound as NVARCHAR and refused ("Invalid string"). A Buffer view shares the
  // bytes, so nothing is copied.
  if (value instanceof Uint8Array) {
    return Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return JSON.stringify(value);
}

/**
 * The JSON text an `in` / `notIn` list binds as. OPENJSON hands each element
 * back as NVARCHAR text, and SQL Server converts that text to the compared
 * column's type, so each element is written as the text that converts to the
 * value `equals` would bind: a bigint as its digits (`JSON.stringify` refuses
 * one) and a Date as its UTC date and time with no zone (the driver binds a
 * Date as DATETIME2 in UTC; `JSON.stringify` adds a `Z`). No text converts to
 * bytes, so a binary element is refused with the spelling that works.
 */
function mssqlInListJson(values: readonly unknown[]): string {
  const parts = values.map((value): string => {
    if (typeof value === 'bigint') return value.toString();
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) {
        throw new ValidationError(
          'SQL Server cannot bind an Invalid Date in an `in` list. Pass a valid Date, or null.',
        );
      }
      return JSON.stringify(value.toISOString().slice(0, 23));
    }
    if (value instanceof Uint8Array) {
      throw new UnsupportedFeatureError(
        'a binary value in an `in` / `notIn` list',
        'mssql',
        'SQL Server receives the list as JSON text, which cannot carry bytes. Write the list as branches: ' +
          '`{ OR: [{ field: value1 }, { field: value2 }] }`, or use the default `join` relation strategy for ' +
          'a relation keyed on a binary column.',
      );
    }
    if (value === undefined) return 'null';
    const bound = toMssqlParam(value);
    return JSON.stringify(bound);
  });
  return `[${parts.join(',')}]`;
}

// ---------------------------------------------------------------------------
// Result shaping + error translation
// ---------------------------------------------------------------------------

/** Shape an `mssql` result into a `pg.QueryResult`-like object. */
function shapeResult(result: MssqlQueryResult): { rows: Record<string, unknown>[]; rowCount: number } {
  const rows = result.recordset ?? [];
  coerceBigIntColumns(rows, result.recordset?.columns);
  const affected = result.rowsAffected?.[0];
  return { rows, rowCount: typeof affected === 'number' ? affected : rows.length };
}

/**
 * Coerce top-level `BIGINT` columns from strings to numbers, mirroring the
 * Postgres `int8` policy (the TurbineClient registers a pg type parser that
 * returns bigint as number within the JS safe-integer range). The `mssql`/tedious
 * driver returns BIGINT as a string to avoid precision loss, so a BIGINT IDENTITY
 * `id` would otherwise surface as `'1'` instead of `1`. Values outside the safe
 * range are left as strings (same as the Postgres path).
 *
 * Nested relations reach the same policy by a different route: since 0.51 the
 * join strategy casts BIGINT to text (`mssqlDialect.jsonWireRule`) so FOR JSON
 * cannot round it through an IEEE double, and that rule's `decode` re-applies
 * the narrowing this function performs. The two must stay in step; when they
 * were not, a child key came back `'1'` under `with` and `1` everywhere else.
 */
function coerceBigIntColumns(rows: Record<string, unknown>[], columns: MssqlColumnMeta | undefined): void {
  if (!columns || rows.length === 0) return;
  const bigIntCols: string[] = [];
  for (const [name, col] of Object.entries(columns)) {
    const t = col?.type;
    const decl = String(t?.declaration ?? t?.name ?? '').toLowerCase();
    if (decl === 'bigint') bigIntCols.push(name);
  }
  if (bigIntCols.length === 0) return;
  for (const row of rows) {
    for (const c of bigIntCols) {
      const v = row[c];
      if (typeof v === 'string' && /^-?\d+$/.test(v)) {
        const n = Number(v);
        if (Number.isSafeInteger(n)) row[c] = n;
      }
    }
  }
}

const EMPTY_RESULT = { rows: [] as Record<string, unknown>[], rowCount: 0 };

/** A JSON column's stored text as its value; text that is not JSON is returned as stored. */
function parseJsonText(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/**
 * Augment a `mssql` driver error with the Postgres-shaped `.code` (SQLSTATE) and
 * detail fields that `wrapPgError` understands, so SQL Server constraint failures
 * surface as the same typed Turbine errors as Postgres (E008/E009/E010/E011) and
 * deadlock / lock-timeout become retryable (E012/E013). The original error (with
 * its real message) is preserved as the wrapped error's `.cause` downstream.
 * Returns the value unchanged when it is not a recognizable mssql error.
 */
function augmentMssqlError(err: unknown): unknown {
  if (!err || typeof err !== 'object') return err;
  const e = err as { number?: number; message?: string };
  if (typeof e.number !== 'number') return err;

  const target = e as Record<string, unknown>;
  const msg = e.message ?? '';

  switch (e.number) {
    // 2627 = unique constraint / PK violation; 2601 = unique index violation.
    case 2627:
    case 2601: {
      target.code = '23505';
      // "...constraint 'UQ_users_email'..." or "...index 'IX_users_email'..."
      const m = /(?:constraint|index)\s+'([^']+)'/i.exec(msg) ?? /'([^']+)'/.exec(msg);
      if (m?.[1]) target.constraint = m[1];
      // The message ends `The duplicate key value is (alice@example.com).`, i.e.
      // SQL Server reports the conflicting ROW VALUE in the message text and has
      // no `detail` field for 'safe' mode to redact, so this error used to reach
      // `.cause` verbatim. Flag it so the message is withheld in 'safe' mode
      // (see markValueBearingMessage); the constraint NAME is already captured
      // above and survives in both modes.
      //
      // Deliberately only 2627/2601: 547 (FK/CHECK conflict) and 515 (NULL into
      // a non-nullable column) name the database/table/column and never a value.
      markValueBearingMessage(err);
      return err;
    }
    // 547 = FOREIGN KEY / CHECK constraint conflict (message distinguishes them).
    case 547:
      target.code = /CHECK constraint/i.test(msg) ? '23514' : '23503';
      return err;
    // 515 = cannot insert NULL into a non-nullable column.
    case 515: {
      target.code = '23502';
      const c = /column '([^']+)'/i.exec(msg);
      if (c?.[1]) target.column = c[1];
      return err;
    }
    // 1205 = transaction chosen as deadlock victim (retryable → pg 40P01).
    case 1205:
      target.code = '40P01';
      return err;
    // 1222 = lock request time out (retryable → pg 40001 serialization failure).
    case 1222:
      target.code = '40001';
      return err;
    default:
      return err;
  }
}

// ---------------------------------------------------------------------------
// Driver shim, wrap an `mssql` ConnectionPool as a PgCompatPool
// ---------------------------------------------------------------------------

/** pg-style query argument: a SQL string or a `{ text, values }` config object. */
type QueryArg = string | { name?: string; text: string; values?: unknown[] };

function normalizeQueryArgs(arg: QueryArg, values?: unknown[]): { text: string; params: unknown[] } {
  if (typeof arg === 'string') return { text: arg, params: values ?? [] };
  return { text: arg.text, params: arg.values ?? values ?? [] };
}

/**
 * Bind one parameter. Two value kinds get an explicit SQL type, because the
 * driver's inference picks the wrong one for them:
 *
 *  - A JS `bigint` is declared BIGINT. Inferred, a small one became INT and one
 *    past 2^53 an NVARCHAR string, and a multi-row `VALUES` list types each
 *    column by the highest-precedence type across its rows, so a `createMany`
 *    mixing the two converted the string to INT and failed ("overflowed an int
 *    column").
 *  - A `Date` is declared DATETIME2(7). Inferred, it is the legacy DATETIME,
 *    whose 1/300 s ticks round milliseconds on the way in, so 23:59:59.999 was
 *    stored as the next day's 00:00:00.000. DATETIME2 holds the exact instant
 *    and converts to every temporal column type.
 */
function bindParam(request: MssqlRequest, name: string, value: unknown, types: MssqlModule | undefined): void {
  if (typeof value === 'bigint' && types?.BigInt !== undefined) {
    request.input(name, types.BigInt, value);
    return;
  }
  if (value instanceof Date && !Number.isNaN(value.getTime()) && typeof types?.DateTime2 === 'function') {
    request.input(name, types.DateTime2(7), value);
    return;
  }
  request.input(name, toMssqlParam(value));
}

/** The refusal for a placeholder the shim cannot bind (see rewritePositionalPlaceholders). */
function refusePlaceholder(message: string): never {
  throw new ValidationError(message);
}

/**
 * Bind positional `params[]` to `@p1`, `@p2`, … inputs and run the statement.
 * A `$n` (the spelling `rawUnsafe` documents for every engine) is rewritten to
 * `@pN` first: T-SQL reads `$1` as a MONEY literal, so it would run, compare
 * against the number 1, and bind nothing.
 */
async function runRequest(
  request: MssqlRequest,
  text: string,
  params: unknown[],
  types?: MssqlModule,
): Promise<ReturnType<typeof shapeResult>> {
  const sql = rewritePositionalPlaceholders(text, 'mssql', params.length, (i) => `@p${i}`, refusePlaceholder);
  for (let i = 0; i < params.length; i++) {
    bindParam(request, `p${i + 1}`, params[i], types);
  }
  try {
    const result = await request.query(sql);
    return shapeResult(result);
  } catch (err) {
    throw augmentMssqlError(err);
  }
}

/** One paused request and one batch, with no queue growing behind the consumer. */
function nativeMssqlStream(
  candidate: MssqlRequest,
  text: string,
  params: unknown[],
  batchSize: number,
  types: MssqlModule,
  signal?: AbortSignal,
  onClosed?: () => void,
): { stream: AsyncGenerator<Record<string, unknown>[], void, undefined>; close(): Promise<void> } {
  const request = candidate as MssqlStreamingRequest;
  let started = false;
  let ended = false;
  let closed = false;
  let cancelRequested = false;
  let error: unknown;
  let rows: Record<string, unknown>[] = [];
  let columns: MssqlColumnMeta | undefined;
  let resultSets = 0;
  let wake: (() => void) | undefined;
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const notify = () => {
    wake?.();
    wake = undefined;
  };
  const onError = (failure: unknown) => {
    if (error === undefined) error = augmentMssqlError(failure);
    notify();
  };
  const cancel = () => {
    if (started && !ended && !cancelRequested) {
      cancelRequested = true;
      request.cancel();
      request.resume();
    }
  };
  const onRecordset = (next: MssqlColumnMeta) => {
    if (++resultSets > 1) {
      onError(
        new UnsupportedFeatureError(
          'multiple native stream result sets',
          'mssql',
          'Stream a single row result set per statement.',
        ),
      );
      cancel();
    } else columns = next;
  };
  const onRow = (row: Record<string, unknown>) => {
    if (closed || error !== undefined) return;
    if (rows.length >= batchSize) {
      onError(new ValidationError('The SQL Server driver emitted rows after native stream backpressure.'));
      cancel();
      return;
    }
    rows.push(row);
    if (rows.length === batchSize) {
      request.pause();
      notify();
    }
  };
  const finish = () => {
    ended = true;
    settle();
    notify();
  };
  const onAbort = () => {
    onError(signal!.reason);
    void close().catch(onError);
  };
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      closed = true;
      if (error === undefined) error = new ValidationError('This SQL Server native stream has been closed.');
      notify();
      if (started && !ended) {
        // A paused tedious request must resume to consume the cancellation ACK.
        cancel();
        await settled;
      }
      rows = [];
      signal?.removeEventListener('abort', onAbort);
      request.removeListener?.('row', onRow);
      request.removeListener?.('recordset', onRecordset);
      request.removeListener?.('error', onError);
      onClosed?.();
    })());
  const stream = (async function* (): AsyncGenerator<Record<string, unknown>[], void, undefined> {
    if (!Number.isSafeInteger(batchSize) || batchSize < 1)
      throw new ValidationError('Native stream batchSize must be a positive safe integer.');
    signal?.throwIfAborted();
    if (closed) throw new ValidationError('This SQL Server native stream has been closed.');
    if (
      typeof request.on !== 'function' ||
      typeof request.pause !== 'function' ||
      typeof request.resume !== 'function' ||
      typeof request.cancel !== 'function'
    ) {
      throw new UnsupportedFeatureError(
        'native streaming',
        'mssql',
        'A request with pause(), resume() and cancel() is required.',
      );
    }
    const sql = rewritePositionalPlaceholders(text, 'mssql', params.length, (i) => `@p${i}`, refusePlaceholder);
    for (let i = 0; i < params.length; i++) bindParam(request, `p${i + 1}`, params[i], types);
    request.stream = true;
    request.on('recordset', onRecordset);
    request.on('row', onRow);
    request.on('error', onError);
    try {
      started = true;
      // With stream=true mssql never collects recordset arrays. Its query
      // promise settles after the driver's connection has been returned.
      try {
        Promise.resolve(request.query(sql)).then(finish, (failure) => {
          onError(failure);
          finish();
        });
      } catch (failure) {
        onError(failure);
        finish();
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
      while (true) {
        if (error !== undefined) throw error;
        if (closed) throw new ValidationError('This SQL Server native stream has been closed.');
        if (rows.length === batchSize || (ended && rows.length > 0)) {
          const batch = rows;
          rows = [];
          coerceBigIntColumns(batch, columns);
          yield batch;
          if (!closed && !ended) request.resume();
        } else if (ended) return;
        else
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
      }
    } finally {
      await close();
    }
  })();
  return { stream, close };
}

/** Map a SQL-standard isolation-level name to the mssql `ISOLATION_LEVEL` constant. */
function mapIsolationLevel(sqlNS: MssqlModule, level: string | null): number | undefined {
  if (!level) return undefined;
  return sqlNS.ISOLATION_LEVEL[level.trim().toUpperCase().replace(/\s+/g, '_')];
}

/**
 * A transaction-scoped {@link PgCompatPoolClient}. SQL Server transactions are
 * driven through the `mssql` `Transaction` API, NOT raw `BEGIN`/`COMMIT` SQL (the
 * driver owns the connection a transaction is pinned to). This client intercepts
 * the dialect's transaction-control statements and routes them to that API, while
 * regular queries run on a `Request` bound to the active transaction (or the pool
 * before BEGIN). Mirrors the MySQL shim's `runOnConnection` intent.
 */
class MssqlTxClient implements PgCompatPoolClient {
  private tx: MssqlTransaction | null = null;
  private pendingIsolation: string | null = null;
  private released = false;
  private readonly pending = new Set<Promise<unknown>>();
  private active?: ReturnType<typeof nativeMssqlStream>;

  constructor(
    private readonly pool: MssqlConnectionPool,
    private readonly sqlNS: MssqlModule,
  ) {}

  // biome-ignore lint/suspicious/noExplicitAny: pg-compat query is generic over the row shape.
  async query(text: QueryArg, values?: unknown[]): Promise<any> {
    const work = this.runQuery(text, values);
    this.pending.add(work);
    try {
      return await work;
    } finally {
      this.pending.delete(work);
    }
  }

  // biome-ignore lint/suspicious/noExplicitAny: see query().
  private async runQuery(text: QueryArg, values?: unknown[]): Promise<any> {
    if (this.released) throw new ConnectionError('This SQL Server checkout has been released.');
    const { text: rawSql, params } = normalizeQueryArgs(text, values);
    const sql = rawSql.trim();
    if (this.active) {
      if (
        params.length === 0 &&
        (sql === '' || /^(?:COMMIT|ROLLBACK|SAVE TRAN(?:SACTION)?|RELEASE SAVEPOINT)\b/i.test(sql))
      ) {
        await this.active.close();
        this.active = undefined;
      } else
        throw new ValidationError(
          'A SQL Server native stream is active on this connection. Close it before another statement.',
        );
    }

    // RELEASE SAVEPOINT has no SQL Server equivalent (savepoints auto-persist until
    // the outer commit/rollback), releaseSavepointStatement() returns '' → no-op.
    if (sql === '') return EMPTY_RESULT;

    // The dialect composes `SET TRANSACTION ISOLATION LEVEL …; BEGIN TRANSACTION`
    // (SQL Server cannot take an inline isolation level on BEGIN). Split and run
    // the parts in order, same pattern as the MySQL shim. Gated on the exact
    // transaction-control prefix so no builder/user SQL is ever split.
    if (/^SET TRANSACTION ISOLATION LEVEL /i.test(sql) && sql.includes('; ')) {
      let last: ReturnType<typeof shapeResult> = EMPTY_RESULT;
      for (const part of sql.split('; ')) {
        const p = part.trim();
        if (p) last = await this.query(p, []);
      }
      return last;
    }

    if (/^SET TRANSACTION ISOLATION LEVEL /i.test(sql)) {
      this.pendingIsolation = sql.replace(/^SET TRANSACTION ISOLATION LEVEL /i, '').trim();
      return EMPTY_RESULT;
    }
    if (/^BEGIN TRAN(SACTION)?\b/i.test(sql)) {
      this.tx = new this.sqlNS.Transaction(this.pool);
      await this.tx.begin(mapIsolationLevel(this.sqlNS, this.pendingIsolation));
      this.pendingIsolation = null;
      return EMPTY_RESULT;
    }
    if (/^COMMIT\b/i.test(sql)) {
      if (this.tx) await this.tx.commit();
      this.tx = null;
      return EMPTY_RESULT;
    }
    // ROLLBACK TRANSACTION <name> = rollback to a savepoint; bare ROLLBACK = abort.
    const spRollback = /^ROLLBACK TRAN(?:SACTION)?\s+(\S+)/i.exec(sql);
    if (spRollback) {
      const req = new this.sqlNS.Request(this.tx ?? this.pool);
      await req.batch(`ROLLBACK TRANSACTION ${spRollback[1]}`);
      return EMPTY_RESULT;
    }
    if (/^ROLLBACK\b/i.test(sql)) {
      if (this.tx) await this.tx.rollback();
      this.tx = null;
      return EMPTY_RESULT;
    }
    if (/^SAVE TRAN(SACTION)?\b/i.test(sql)) {
      const req = new this.sqlNS.Request(this.tx ?? this.pool);
      await req.batch(sql);
      return EMPTY_RESULT;
    }

    const request = new this.sqlNS.Request(this.tx ?? this.pool);
    return runRequest(request, rawSql, params, this.sqlNS);
  }

  async *streamBatches(
    text: string,
    values: unknown[],
    batchSize: number,
    signal?: AbortSignal,
  ): AsyncGenerator<Record<string, unknown>[], void, undefined> {
    if (this.released) throw new ConnectionError('This SQL Server checkout has been released.');
    if (this.active) throw new ValidationError('A SQL Server native stream is already active on this connection.');
    if (this.pending.size) throw new ValidationError('A SQL Server statement is still running on this connection.');
    const state = nativeMssqlStream(
      new this.sqlNS.Request(this.tx ?? this.pool),
      text,
      values,
      batchSize,
      this.sqlNS,
      signal,
      () => {
        if (this.active === state) this.active = undefined;
      },
    );
    this.active = state;
    try {
      yield* state.stream;
    } finally {
      await state.close();
      if (this.active === state) this.active = undefined;
    }
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    const active = this.active;
    // release() is synchronous, but cancellation and rollback must remain ordered.
    // Normal transaction completion has already closed the request in query().
    if (active || this.tx) {
      const tx = this.tx;
      this.tx = null;
      void (async () => {
        await active?.close();
        // An ordinary Request also holds the driver's transaction pin. A
        // rollback attempted before it settles fails with EREQINPROG.
        await Promise.allSettled(this.pending);
        await tx?.rollback();
      })().catch(() => {});
    }
  }
}

/**
 * A {@link PgCompatPool} backed by an `mssql` ConnectionPool. Non-transaction
 * queries run on a fresh pooled `Request`; `connect()` returns a
 * {@link MssqlTxClient} that drives a single transaction through the mssql
 * `Transaction` API so `BEGIN`/`COMMIT`/`ROLLBACK`/savepoints all run on the same
 * physical connection.
 */
export class MssqlPool implements PgCompatPool {
  /** The underlying `mssql` ConnectionPool, exposed as an escape hatch (seed / DDL / advanced ops). */
  readonly pool: MssqlConnectionPool;
  /**
   * The dialect this pool speaks, published so a consumer holding only the POOL
   * can find it.
   *
   * `executePipeline` (src/pipeline.ts) is that consumer: it receives a pool and
   * nothing else, and its transaction control used to be the literal strings
   * `BEGIN` / `COMMIT` / `ROLLBACK`. A bare `BEGIN` is a statement-BLOCK opener
   * in T-SQL, so it missed {@link MssqlTxClient}'s `BEGIN TRAN(SACTION)` branch,
   * reached the server as a block with no `END`, and was rejected; the COMMIT
   * and ROLLBACK behind it then found no open transaction and no-oped. Reading
   * the dialect off the pool is what lets the batch emit `BEGIN TRANSACTION`
   * and land on the driver's Transaction API instead.
   *
   * SQL Server is the only engine whose transaction keywords differ from
   * Postgres's, so it is the only pool shim that needs to publish this; the
   * lookup treats an absent `dialect` as PostgreSQL.
   */
  readonly dialect: Dialect = mssqlDialect;
  private readonly sqlNS: MssqlModule;
  private closed = false;

  constructor(pool: MssqlConnectionPool, sqlNS: MssqlModule) {
    this.pool = pool;
    this.sqlNS = sqlNS;
  }

  // biome-ignore lint/suspicious/noExplicitAny: pg-compat query is generic over the row shape.
  async query(text: QueryArg, values?: unknown[]): Promise<any> {
    const { text: sql, params } = normalizeQueryArgs(text, values);
    return runRequest(this.pool.request(), sql, params, this.sqlNS);
  }

  async connect(): Promise<PgCompatPoolClient> {
    return new MssqlTxClient(this.pool, this.sqlNS);
  }

  async end(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.pool.close();
  }
}

// ---------------------------------------------------------------------------
// Type mapping (SQL Server data type → TypeScript)
// ---------------------------------------------------------------------------

/**
 * Map a SQL Server column type to a TypeScript type. `dialectType` is the
 * `INFORMATION_SCHEMA.COLUMNS.DATA_TYPE` (lowercase, e.g. `bigint`, `nvarchar`,
 * `datetime2`, `bit`, `uniqueidentifier`).
 */
export function mssqlTypeToTs(dialectType: string, nullable: boolean): string {
  const t = dialectType.toLowerCase();
  let base: string;
  if (t === 'bit') base = 'boolean';
  else if (/^(tinyint|smallint|int|bigint)$/.test(t)) base = 'number';
  else if (/^(decimal|numeric|money|smallmoney)$/.test(t)) base = 'string';
  else if (/^(float|real)$/.test(t)) base = 'number';
  else if (/^(datetime|datetime2|smalldatetime|date|datetimeoffset)$/.test(t)) base = 'Date';
  else if (t === 'uniqueidentifier') base = 'string';
  else if (/(varbinary|binary|image|rowversion|timestamp)$/.test(t)) base = 'Uint8Array';
  else if (/(char|text|xml|time)/.test(t)) base = 'string';
  else base = 'unknown';
  return nullable ? `${base} | null` : base;
}

/** Is a SQL Server declared type a date/time type (so values coerce back to `Date`)? */
function isMssqlDateType(dialectType: string): boolean {
  const t = dialectType.toLowerCase();
  return isDateType(t) || /^(datetime|datetime2|smalldatetime|date|datetimeoffset)$/.test(t);
}

/** Map a schema-builder (Postgres-flavored) column type to SQL Server DDL. */
function mssqlColumnType(type: string, maxLength?: number | null): string {
  const t = type.toUpperCase();
  if (/BIGSERIAL/.test(t)) return 'BIGINT IDENTITY(1,1)';
  if (/SERIAL/.test(t)) return 'INT IDENTITY(1,1)';
  if (/BIGINT|INT8/.test(t)) return 'BIGINT';
  if (/SMALLINT|INT2/.test(t)) return 'SMALLINT';
  if (/INTEGER|INT4|\bINT\b/.test(t)) return 'INT';
  if (/BOOL/.test(t)) return 'BIT';
  if (/DOUBLE|FLOAT8/.test(t)) return 'FLOAT';
  if (/REAL|FLOAT4|FLOAT/.test(t)) return 'REAL';
  if (/NUMERIC|DECIMAL|MONEY/.test(t)) return 'DECIMAL(38,18)';
  if (/JSONB|JSON/.test(t)) return 'NVARCHAR(MAX)';
  if (/UUID/.test(t)) return 'UNIQUEIDENTIFIER';
  if (/TIMESTAMPTZ/.test(t)) return 'DATETIMEOFFSET';
  if (/TIMESTAMP|DATETIME/.test(t)) return 'DATETIME2';
  if (/\bDATE\b/.test(t)) return 'DATE';
  if (/\bTIME\b/.test(t)) return 'TIME';
  // A bounded binary column is VARBINARY(n): VARBINARY(MAX) cannot be a key.
  if (/VARBINARY/.test(t)) return `VARBINARY(${maxLength ?? 255})`;
  if (/BYTEA|BLOB/.test(t)) return maxLength != null ? `VARBINARY(${maxLength})` : 'VARBINARY(MAX)';
  if (/VARCHAR/.test(t)) return maxLength != null ? `NVARCHAR(${maxLength})` : 'NVARCHAR(255)';
  if (/CHAR/.test(t)) return maxLength != null ? `NCHAR(${maxLength})` : 'NCHAR(255)';
  if (/TEXT|CLOB/.test(t)) return 'NVARCHAR(MAX)';
  if (/ENUM/.test(t)) return 'NVARCHAR(255)';
  return type;
}

// ---------------------------------------------------------------------------
// mssqlDialect, the full Dialect contract for SQL Server 2016+
// ---------------------------------------------------------------------------

/**
 * Render the SQL Server `OUTPUT` clause for a write's returning selection.
 * `'*'` → ` OUTPUT INSERTED.*` (byte-identical to the historical default); a
 * quoted column list → ` OUTPUT INSERTED.[c1], INSERTED.[c2]`; each column
 * carries its own `INSERTED.`/`DELETED.` prefix (a bare comma list is invalid
 * T-SQL). Used to exclude PII columns from a write's returned row. Empty
 * selection → no clause.
 */
function mssqlOutput(returning: ReturningSelection | undefined, alias: 'INSERTED' | 'DELETED'): string {
  if (!returning) return '';
  if (returning === '*') return ` OUTPUT ${alias}.*`;
  if (returning.length === 0) return '';
  return ` OUTPUT ${returning.map((col) => `${alias}.${col}`).join(', ')}`;
}

/**
 * SQL Server 2016+ implementation of the {@link Dialect} contract. Bracket
 * identifier quoting (`[…]`), named `@pN` placeholders, the `FOR JSON PATH`
 * nested-relation override (no `json_agg`), no `RETURNING`
 * (`resultStrategy = 'output'` via `OUTPUT INSERTED.*` / `MERGE`), `OFFSET/FETCH`
 * paging, and the Postgres-only capabilities disabled (vector / LISTEN-NOTIFY /
 * RLS).
 */
export const mssqlDialect: Dialect = {
  ...postgresDialect,
  name: 'mssql',
  capabilities: Object.freeze({
    distinctOn: false,
    tupleCursorPredicate: false,
    positionalJson: false,
    jsonObjectKeysAsWritten: true,
    nullsOrderingClause: false,
    nullsSortHigh: false,
    insensitiveInList: false,
    jsonDocumentEquality: 'text',
    jsonExtractTyped: false,
    jsonExactNumericCast: false,
    numericTextComparison: false,
    enforcesForeignKeys: true,
    partitionLimitPushdown: false,
    utcTimestampRewrite: false,
    paramTypeCasts: false,
    namedEnumTypes: false,
    // No JSON column type: json is NVARCHAR(MAX), so a text column holds JSON.
    structuredValueColumns: 'scalars',
    // The limit the driver can actually send (see MSSQL_MAX_PARAMS), not 2100.
    maxBindParameters: MSSQL_MAX_PARAMS,
    maxInsertRows: MSSQL_MAX_INSERT_ROWS,
    chunkBindParameters: MSSQL_MAX_PARAMS,
    upsertConflictTarget: 'explicit',
    setClauseOrder: 'snapshot',
    reselectLocksRows: false,
    integerDivision: '/',
    updateExpressions: true,
    // MERGE refuses a target row matched twice (error 8672).
    bulkUpsertAppliesRepeatedKeys: false,
    skipDuplicatesCountsSkipped: false,
    readOnlyTransactions: false,
    connectionParameters: false,
    backendCancel: false,
    idleTransactionTimeout: false,
    abortsTransactionOnError: false,
    classifiesCommitAnswer: false,
    connectionDriver: 'engine-driver',
    preparesEveryStatement: false,
    statementSyntax: 'mssql',
    inlineForeignKeys: true,
    // NVARCHAR(MAX) / VARBINARY(MAX) cannot be an index key column.
    unboundedTextKeys: false,
  } satisfies EngineCapabilities),
  // No RETURNING → the statement emits its rows via OUTPUT INSERTED.* in ONE
  // round-trip ('output' strategy, executed like 'returning').
  resultStrategy: 'output',
  supportsReturning: false,
  // MERGE can carry `WHEN MATCHED AND <pred>`, but the predicate the builder
  // hands over is written in UNQUALIFIED column references, which are ambiguous
  // between the MERGE target (T) and source (S) aliases. `buildUpsertStatement`
  // below therefore emits no predicate; reporting false keeps the builder from
  // compiling one (and from binding its now-orphaned parameters).
  supportsUpsertUpdateWhere: false,
  supportsILike: false,
  supportsVector: false,
  // SQL Server full-text is `CONTAINS`/`FREETEXT` over a full-text catalog: a
  // different surface with different semantics, not the emitted tsvector form.
  supportsFullTextSearch: false,
  // No array column type (a JSON column is not an array column).
  supportsArrayColumns: false,
  supportsListenNotify: false,
  supportsRLS: false,
  // SQL Server has OUTER APPLY, not FROM-clause LATERAL: the lateral pick plan
  // is Postgres-only (out of scope here).
  supportsLateralJoin: false,
  supportsPlanCacheMode: false,
  // SQL Server locks through table hints, not a trailing clause: not in this
  // release.
  rowLockModes: [],
  // PERCENTILE_CONT is a window function here (OVER required), so it does not
  // combine with other aggregates in one statement.
  supportsPercentileAggregates: false,
  // MERGE ... WITH (HOLDLOCK).
  supportsBulkUpsert: true,
  // Both MERGE forms alias the target `T` (and the incoming rows `S`), so the
  // conflict-UPDATE reads the existing row through `T.`, never the table name.
  upsertTargetAlias: 'T',
  // sp_getapplock / sp_releaseapplock exist (used by a future migrate adapter).
  supportsAdvisoryLock: true,
  // No in-band EXPLAIN: SQL Server's SHOWPLAN is a session toggle
  // (SET SHOWPLAN_ALL ON), not a statement prefix, so a compiled query cannot
  // be explained in one round-trip. Override the inherited Postgres `EXPLAIN`
  // to absent → QueryInterface.explain() throws E017.
  explainQuery: undefined,
  // FOR JSON over zero rows is NULL → coalesced in the relation override.
  aggSupportsInlineOrderBy: false,
  jsonPathSupport: 'limited',
  emptyJsonArrayLiteral: "'[]'",
  nullJsonLiteral: 'NULL',

  // Named `@pN` placeholders bound by name via request.input('p'+i, value).
  paramPlaceholder(index: number): string {
    return `@p${index}`;
  },

  // Bracket-quote identifiers; escape a literal ']' as ']]' per T-SQL rules.
  quoteIdentifier(name: string): string {
    return `[${name.replace(/]/g, ']]')}]`;
  },

  /**
   * T-SQL's `LIKE` has a FOURTH metacharacter the SQL-standard set does not:
   * `[` opens a character class (`[abc]`, `[a-z]`, `[^x]`). So the shared
   * `escapeLike` left `contains: '[draft]'` meaning "contains any one of d, r,
   * a, f or t" here, while PostgreSQL, MySQL and SQLite all read the value as a
   * literal (verified: none of the other three treat `[` specially). Not
   * injection, the operand is still a bound parameter; a wrong ANSWER, and one
   * that gets broader the longer the bracketed text is.
   *
   * Only `[` needs escaping. A `]` outside a class is a literal to T-SQL, and
   * escaping the opener is enough to stop a class from ever being opened, so
   * `]` is deliberately left alone (escaping it would be harmless but is not
   * required, and the smaller pattern is the one that stays obviously correct).
   * The prefix is the same backslash the emitted `ESCAPE '\'` clause names, and
   * the backslash pass runs FIRST so an escape character in the value is itself
   * escaped before any is added.
   */
  escapeLikePattern(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_').replace(/\[/g, '\\[');
  },

  // SQL Server aggregate casts: COUNT → INT, AVG/float → FLOAT.
  jsonWireRule(columnType: string): JsonWireRule | undefined {
    const t = columnType.toLowerCase();

    // FOR JSON PATH renders BIGINT as a JSON number, which is an IEEE double:
    // a stored 9007199254740993 came back 9007199254740992 through the join
    // strategy. So the value is carried as text and re-decoded here.
    //
    // The DECODE re-applies the same safe-integer policy {@link
    // coerceBigIntColumns} applies to the driver's own rows, which is what
    // mysql and sqlite already do for their own 64-bit types. Keeping the text
    // unconditionally (what this did before) reproduced the RAW driver value
    // and not the value Turbine hands back: the driver returns BIGINT as a
    // string, Turbine narrows a safe one to a number at the top level, and the
    // batched loader goes through that same path. So a `with` under the join
    // strategy was the ONE route that returned `'1'` where every other route
    // returned `1`, i.e. the strategy silently changed the caller's value
    // types. Above 2^53 all three keep the string, which is the point of
    // carrying text at all.
    // `int8` is the spelling a code-first (`defineSchema`) schema records for
    // the same BIGINT column, so it needs the same rule.
    if (t === 'bigint' || t === 'int8') {
      return {
        sql: (ref) => `CAST(${ref} AS NVARCHAR(50))`,
        decode: (value) => {
          if (typeof value !== 'string' || !/^-?\d+$/.test(value)) return value;
          const asNumber = Number(value);
          return Number.isSafeInteger(asNumber) ? asNumber : value;
        },
      };
    }

    // NO json rule here, and that is a checked answer rather than an omission.
    // SQL Server on the supported floor (2016 through 2022) has no JSON column
    // type: `mssqlColumnType` maps JSON/JSONB to NVARCHAR(MAX), and
    // introspection reports the carrier as `nvarchar`. FOR JSON PATH escapes an
    // nvarchar cell as a JSON *string* (only `buildRelationSubquery`'s nested
    // relations are JSON_QUERY-wrapped, never a scalar column), so parsing the
    // row hands back exactly the string the driver returns for a top-level
    // read. Both routes already agree, and casting would only add noise; the
    // text is parsed for both by `decodeColumnValue` in the row parser. This
    // is the divergence MySQL DOES have, where JSON_OBJECT embeds a real JSON
    // column as a nested value while the driver hands back text.
    //
    // Binary columns come out of FOR JSON PATH as BASE64 text ("AQL/") rather
    // than bytes. Style 2 converts to bare hex, which rebuilds exactly.
    if (t === 'binary' || t === 'varbinary' || t === 'image') {
      return {
        sql: (ref) => `CONVERT(VARCHAR(MAX), ${ref}, 2)`,
        decode: (value) => (typeof value === 'string' ? Uint8Array.from(Buffer.from(value, 'hex')) : value),
      };
    }

    return undefined;
  },

  // A json/jsonb column is NVARCHAR(MAX) here, so the driver hands back the
  // document's text, and FOR JSON PATH embeds that text as a JSON string, which
  // the relation parser turns back into the same text. Parsing it once in the
  // row parser gives both paths the value PostgreSQL returns.
  decodeColumnValue(columnType: string): ((value: unknown) => unknown) | undefined {
    const t = columnType.toLowerCase();
    return t === 'json' || t === 'jsonb' ? parseJsonText : undefined;
  },

  castAggregate(expr: string, target: 'int' | 'float'): string {
    return `CAST(${expr} AS ${target === 'int' ? 'INT' : 'FLOAT'})`;
  },

  // AVG over an integer column is an integer here (56.4 came back 56), and
  // casting the RESULT cannot recover the fraction. Widen the input instead:
  // FLOAT for the narrow integers, the PostgreSQL `avg` value in double
  // precision; DECIMAL for BIGINT, which keeps an exact average (AVG of
  // DECIMAL(38,0) is DECIMAL(38,6)) where FLOAT would round past 2^53.
  averageArgument(columnRef: string, columnType: string): string | undefined {
    const t = columnType.toLowerCase();
    if (t === 'bigint' || t === 'int8' || t === 'bigserial') return `CAST(${columnRef} AS DECIMAL(38, 0))`;
    if (SMALL_INTEGER_TYPES.has(t)) return `CAST(${columnRef} AS FLOAT)`;
    return undefined;
  },

  // No array params. OPENJSON expands a single JSON-array param into a row set,
  // keeping ONE placeholder (so the SQL cache stays valid regardless of list
  // length) and handling the empty list (OPENJSON('[]') → zero rows). SQL Server
  // implicitly converts the nvarchar `value` to the column's type, and
  // mssqlInListJson writes each element as the text that converts to the value
  // `equals` binds. OPENJSON requires SQL Server 2016+.
  expandsInLists: false,
  buildInClause(expr: string, paramRef: string, negated: boolean): string {
    return `${expr} ${negated ? 'NOT IN' : 'IN'} (SELECT [value] FROM OPENJSON(${paramRef}))`;
  },

  inClauseParam(values: unknown[]): unknown {
    return mssqlInListJson(Array.isArray(values) ? values : []);
  },

  // OUTPUT replaces RETURNING, injected mid-statement by the statement builders,
  // never as a trailing clause.
  buildReturningClause(): string {
    return '';
  },

  buildInsertStatement(input: InsertStatementInput): string {
    const out = mssqlOutput(input.returning, 'INSERTED');
    return `INSERT INTO ${input.table} (${input.columns.join(', ')})${out} VALUES (${input.valuePlaceholders.join(', ')})`;
  },

  buildBulkInsertStatement(input: BulkInsertStatementInput): { sql: string; params: unknown[] } {
    // No UNNEST in SQL Server, emit multi-row VALUES with flattened, named `@pN`
    // placeholders. Enforce the engine's 1000-row / 2098-param statement limits.
    const rowCount = input.rowValues.length;
    const paramCount = input.rowValues.reduce((n, row) => n + row.length, 0);
    if (rowCount > MSSQL_MAX_INSERT_ROWS) {
      throw new ValidationError(
        `SQL Server INSERT … VALUES is limited to ${MSSQL_MAX_INSERT_ROWS} rows per statement (got ${rowCount}). ` +
          'Chunk the data or use individual create() calls.',
      );
    }
    if (paramCount > MSSQL_MAX_PARAMS) {
      throw new ValidationError(
        `SQL Server is limited to ${MSSQL_MAX_PARAMS} bound parameters per statement (got ${paramCount}). ` +
          'Reduce the batch size.',
      );
    }
    let n = 0;
    const placeholders = input.rowValues
      .map((row) => `(${row.map(() => this.paramPlaceholder(++n)).join(', ')})`)
      .join(', ');
    const out = mssqlOutput(input.returning, 'INSERTED');
    // SQL Server has no single-statement skip-duplicates form (no ON CONFLICT /
    // INSERT IGNORE), so silently dropping the flag would let duplicate rows
    // through against the caller's intent. Refuse loudly instead.
    if (input.skipDuplicates) {
      throw new UnsupportedFeatureError(
        'createMany({ skipDuplicates: true })',
        'mssql',
        'SQL Server has no ON CONFLICT DO NOTHING equivalent, pre-filter conflicting rows or use a MERGE.',
      );
    }
    return {
      sql: `INSERT INTO ${input.table} (${input.columns.join(', ')})${out} VALUES ${placeholders}`,
      params: input.rowValues.flat(),
    };
  },

  buildDefaultValuesInsertStatement(input: DefaultValuesInsertStatementInput): string {
    // T-SQL puts OUTPUT between the (absent) column list and the value source,
    // so `DEFAULT VALUES` follows it, exactly like the VALUES form above.
    if (input.skipDuplicates) {
      throw new UnsupportedFeatureError(
        'createMany({ skipDuplicates: true })',
        'mssql',
        'SQL Server has no ON CONFLICT DO NOTHING equivalent, pre-filter conflicting rows or use a MERGE.',
      );
    }
    // `DEFAULT VALUES` is single-row only in T-SQL, and the multi-row VALUES
    // form needs one DEFAULT keyword per column, which rows of pure defaults
    // do not name.
    if (input.rowCount !== 1) {
      throw new UnsupportedFeatureError(
        `createMany with ${input.rowCount} empty data rows`,
        'mssql',
        'SQL Server INSERT … DEFAULT VALUES inserts a single row and has no multi-row form; ' +
          'issue one create({ data: {} }) per row.',
      );
    }
    const out = mssqlOutput(input.returning, 'INSERTED');
    return `INSERT INTO ${input.table}${out} DEFAULT VALUES`;
  },

  buildUpsertStatement(input: UpsertStatementInput): string {
    // MERGE is the SQL Server upsert. The MERGE statement MUST end with `;`.
    // CONCURRENCY CAVEAT: MERGE is not a substitute for a UNIQUE/PK constraint -
    // keep the conflict columns backed by one and rely on UniqueConstraintError
    // (2627/2601 → E008) for a concurrent loser.
    const on = input.conflictColumns.map((c) => `T.${c} = S.${c}`).join(' AND ');
    const insertCols = input.insertColumns.join(', ');
    const sourceVals = input.insertColumns.map((c) => `S.${c}`).join(', ');
    const out = mssqlOutput(input.returning, 'INSERTED');
    return (
      `MERGE INTO ${input.table} AS T ` +
      `USING (VALUES (${input.valuePlaceholders.join(', ')})) AS S (${insertCols}) ` +
      `ON (${on}) ` +
      `WHEN MATCHED THEN UPDATE SET ${input.updateSetClauses.join(', ')} ` +
      `WHEN NOT MATCHED THEN INSERT (${insertCols}) VALUES (${sourceVals})` +
      `${out};`
    );
  },

  buildBulkUpsertStatement(input: BulkUpsertStatementInput): BuiltStatement {
    // MERGE, with HOLDLOCK: without it two concurrent MERGEs can both see "not
    // matched" for one key and the second insert fails on the unique key. A
    // NULL in a key column never matches (T.c = S.c is not true), so the row
    // is inserted, as PostgreSQL's ON CONFLICT treats it. `ignore` drops the
    // WHEN MATCHED arm, so only the inserted rows come back through OUTPUT.
    // The bind-parameter limit (MSSQL_MAX_PARAMS) is enforced by the caller's chunking.
    let n = 0;
    const tuples = input.rowValues.map((row) => `(${row.map(() => this.paramPlaceholder(++n)).join(', ')})`).join(', ');
    const params = input.rowValues.flat();
    const alias = this.upsertTargetAlias ?? 'T';
    const on = input.conflictColumns.map((c) => `${alias}.${c} = S.${c}`).join(' AND ');
    const cols = input.columns.join(', ');
    let matched = '';
    if (input.update) {
      const update = input.update(params, { target: alias, incoming: 'S' });
      matched =
        `WHEN MATCHED${update.where ? ` AND (${update.where})` : ''} ` +
        `THEN UPDATE SET ${update.setClauses.join(', ')} `;
    }
    return {
      sql:
        `MERGE INTO ${input.table} WITH (HOLDLOCK) AS ${alias} ` +
        `USING (VALUES ${tuples}) AS S (${cols}) ON (${on}) ` +
        matched +
        `WHEN NOT MATCHED THEN INSERT (${cols}) VALUES (${input.columns.map((c) => `S.${c}`).join(', ')})` +
        `${mssqlOutput(input.returning, 'INSERTED')};`,
      params,
    };
  },

  // UPDATE/DELETE inject OUTPUT mid-statement (between SET and WHERE / FROM and
  // WHERE), a trailing clause would be invalid T-SQL.
  buildUpdateStatement(input: UpdateStatementInput): string {
    const out = mssqlOutput(input.returning, 'INSERTED');
    return `UPDATE ${input.table} SET ${input.setClauses.join(', ')}${out}${input.whereSql}`;
  },

  buildDeleteStatement(input: DeleteStatementInput): string {
    const out = mssqlOutput(input.returning, 'DELETED');
    return `DELETE FROM ${input.table}${out}${input.whereSql}`;
  },

  // SQL Server has no LIMIT, emit OFFSET/FETCH, injecting a stable ORDER BY when
  // the outer query has none (OFFSET/FETCH requires an ORDER BY).
  buildLimitOffset(input: LimitOffsetInput): string {
    const { limitPlaceholder, offsetPlaceholder, hasOrderBy } = input;
    if (limitPlaceholder === undefined && offsetPlaceholder === undefined) return '';
    const order = hasOrderBy ? '' : ' ORDER BY (SELECT NULL)';
    const offset = offsetPlaceholder ?? '0';
    let clause = `${order} OFFSET ${offset} ROWS`;
    if (limitPlaceholder !== undefined) clause += ` FETCH NEXT ${limitPlaceholder} ROWS ONLY`;
    return clause;
  },

  // The crown jewel: nested relations via FOR JSON PATH (no json_agg). See the
  // module docstring + RelationSubqueryContext for the param-push ordering
  // contract (mirrors collectRelationSubqueryParams so the SQL cache stays valid).
  buildRelationSubquery(ctx: RelationSubqueryContext): string {
    return buildForJsonSubquery(this, ctx);
  },

  buildInsensitiveLike(column: string, paramRef: string): string {
    // Deterministic regardless of collation. NOTE: LOWER(col) can defeat an index
    // unless a computed/persisted LOWER() index exists.
    return `LOWER(${column}) LIKE LOWER(${paramRef})`;
  },

  // SQL Server has no JSON_CONTAINS. Emulate "the JSON array column contains the
  // scalar value" via OPENJSON (documented `limited`: object-containment and deep
  // paths are not supported, use a generated column + index for those).
  buildJsonContains(column: string, paramRef: string): string {
    return `EXISTS (SELECT 1 FROM OPENJSON(${column}) WHERE [value] = ${paramRef})`;
  },

  buildJsonPathExtract(column: string, pathParamRef: string): string {
    return `JSON_VALUE(${column}, ${pathParamRef})`;
  },

  // `JSON_VALUE` returns the same text for 5 and "5", so `{ path, equals }`
  // reads the value's JSON TYPE from OPENJSON over the parent of the path
  // (type 0 null, 1 string, 2 number, 3 boolean) and compares within it.
  // Every part is bound, so the SQL text is the same for every operand type.
  // Numbers compare as float (5 equals 5.0; beyond 2^53 precision is lost);
  // strings compare with a binary collation, i.e. case-sensitively, whatever
  // the column's collation. Arrays and objects are refused: OPENJSON returns
  // their stored text, so whitespace and key order would decide the match.
  buildJsonPathEquals(input: JsonPathEqualsInput): string {
    const { value, path } = input;
    if (path.length === 0) {
      throw new UnsupportedFeatureError(
        `JSON \`equals\` on the whole document (${input.label})`,
        'mssql',
        'SQL Server stores the document as text, so whitespace and key order would decide the match. Compare a ' +
          'scalar with `{ path: [...], equals }`, or run the query on PostgreSQL or MySQL.',
      );
    }
    if (value !== null && typeof value === 'object') {
      throw new UnsupportedFeatureError(
        `JSON path \`equals\` with ${Array.isArray(value) ? 'an array' : 'an object'} (${input.label})`,
        'mssql',
        'SQL Server returns an array or object at a path as its stored text, so whitespace and key order would ' +
          'decide the match. Compare a scalar at a deeper path, or run the query on PostgreSQL or MySQL.',
      );
    }
    const type = value === null ? 0 : typeof value === 'string' ? 1 : typeof value === 'boolean' ? 3 : 2;
    const text = value === null ? null : String(value);
    const parent = input.bind(input.encodePath(path.slice(0, -1)));
    const key = input.bind(String(path[path.length - 1]));
    const typeRef = input.bind(type);
    const v = input.bind(text);
    return (
      `EXISTS (SELECT 1 FROM OPENJSON(${input.column}, ${parent}) AS [jpe] ` +
      `WHERE [jpe].[key] = ${key} AND [jpe].[type] = ${typeRef} AND ([jpe].[type] = 0 ` +
      `OR ([jpe].[type] = 2 AND TRY_CONVERT(float, [jpe].[value]) = TRY_CONVERT(float, ${v})) ` +
      `OR ([jpe].[type] <> 2 AND [jpe].[value] = ${v} COLLATE Latin1_General_BIN2)))`
    );
  },

  // ---- Type mapping -------------------------------------------------------

  typeToTypeScript(dialectType: string, nullable: boolean): string {
    return mssqlTypeToTs(dialectType, nullable);
  },

  // No native array columns; bulk insert uses multi-row VALUES.
  arrayType: undefined,

  // ---- DDL ----------------------------------------------------------------

  buildColumnType(input: ColumnTypeInput): string {
    return mssqlColumnType(input.type, input.maxLength);
  },

  /**
   * SQL Server has no enum type: an NVARCHAR column long enough for the
   * longest label (at least 255), and a CHECK that admits only the labels.
   * The CHECK compares under the column's collation, so on a case-insensitive
   * default collation `'ACTIVE'` passes for a label `'active'`, as it does in
   * every other text comparison there.
   */
  buildEnumColumn(column: string, labels: readonly string[]): { type: string; maxLength: number; check: string } {
    const literals = labels.map((label) => `N'${label.replace(/'/g, "''")}'`);
    const longest = Math.max(255, ...labels.map((label) => label.length));
    return { type: 'VARCHAR', maxLength: longest, check: `${column} IN (${literals.join(', ')})` };
  },

  buildColumnDefinition(input: ColumnDefinitionInput): string {
    const isSerial = /serial/i.test(input.type);
    const parts: string[] = [input.name, this.buildColumnType(input)];
    if (input.primaryKey) parts.push('PRIMARY KEY');
    else if (input.unique) parts.push('UNIQUE');
    // IDENTITY columns are implicitly NOT NULL; PK is implicitly NOT NULL too.
    if (input.notNull && !isSerial && !input.primaryKey) parts.push('NOT NULL');
    if (input.defaultValue != null) parts.push(`DEFAULT ${input.defaultValue}`);
    if (input.references) parts.push(`REFERENCES ${input.references.table}(${input.references.column})`);
    return parts.join(' ');
  },

  buildCreateIndexStatement(input: CreateIndexStatementInput): string {
    return `CREATE INDEX ${input.name} ON ${input.table}(${input.columns.join(', ')});`;
  },

  buildCreateTableStatement(input: CreateTableStatementInput): string {
    const body = input.definitions.map((d) => `    ${d}`).join(',\n');
    return `CREATE TABLE ${input.table} (\n${body}\n);`;
  },

  // ---- Migration tracking -------------------------------------------------
  // SelectApplied / UpdateChecksum / DeleteApplied inherit from postgresDialect:
  // they call `this.paramPlaceholder(n)` (→ `@pN`) and emit standard SQL valid on
  // SQL Server. The tracking-table DDL and the conflict-free INSERT need T-SQL forms.

  buildMigrationTrackingTable(table: string): string {
    return `
  IF OBJECT_ID(N'${table}', N'U') IS NULL
  CREATE TABLE ${table} (
    id BIGINT IDENTITY(1,1) PRIMARY KEY,
    name NVARCHAR(255) NOT NULL UNIQUE,
    checksum NVARCHAR(255) NOT NULL,
    applied_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
  );
`;
  },

  buildMigrationInsertApplied(table: string): string {
    // INSERT-if-absent (SQL Server has no ON CONFLICT DO NOTHING).
    return (
      `IF NOT EXISTS (SELECT 1 FROM ${table} WHERE name = ${this.paramPlaceholder(1)}) ` +
      `INSERT INTO ${table} (name, checksum) VALUES (${this.paramPlaceholder(1)}, ${this.paramPlaceholder(2)})`
    );
  },

  // ---- Transaction control ------------------------------------------------

  beginStatement(isolationLevel?: string): string {
    // SQL Server cannot take an inline isolation level on BEGIN TRANSACTION. The
    // driver shim (MssqlTxClient) splits this exact compound and runs the parts in
    // order on the same transaction.
    return isolationLevel
      ? `SET TRANSACTION ISOLATION LEVEL ${isolationLevel}; BEGIN TRANSACTION`
      : 'BEGIN TRANSACTION';
  },

  commitStatement(): string {
    return 'COMMIT TRANSACTION';
  },

  rollbackStatement(): string {
    return 'ROLLBACK TRANSACTION';
  },

  savepointStatement(name: string): string {
    return `SAVE TRANSACTION ${name}`;
  },

  releaseSavepointStatement(): string {
    // SQL Server has no RELEASE SAVEPOINT, savepoints persist until the outer
    // commit/rollback. The shim treats the empty statement as a no-op.
    return '';
  },

  rollbackToSavepointStatement(name: string): string {
    return `ROLLBACK TRANSACTION ${name}`;
  },

  buildSetSessionConfig(): { sql: string; params: unknown[] } {
    // Never reached: supportsRLS=false makes $transaction throw before calling
    // this. Guarded here too so a misuse fails loudly. SQL Server's
    // sp_set_session_context is CONNECTION-scoped (not transaction-local like
    // Postgres set_config), so wiring it safely behind pooling is future work.
    throw new UnsupportedFeatureError(
      'sessionContext (RLS session GUCs)',
      'mssql',
      'SQL Server sp_set_session_context is connection-scoped, not transaction-local; not wired.',
    );
  },

  // ---- Streaming ----------------------------------------------------------

  /** Incremental requests; query-only connections cannot stream. */
  async *openStream(
    connection: StreamableConnection,
    sql: string,
    params: unknown[],
    batchSize: number,
    options?: OpenStreamOptions,
  ): AsyncGenerator<Record<string, unknown>[], void, undefined> {
    if (!connection.streamBatches)
      throw new UnsupportedFeatureError('native streaming', 'mssql', 'An acquired MssqlPool connection is required.');
    yield* connection.streamBatches(sql, params, batchSize, options?.signal);
  },

  // ---- Introspection ------------------------------------------------------

  introspector: {
    async introspect(options) {
      return introspectMssql(options);
    },
  } satisfies DialectIntrospector,
};

// ---------------------------------------------------------------------------
// FOR JSON PATH relation-subquery generator (the buildRelationSubquery override)
// ---------------------------------------------------------------------------

/**
 * Generate a correlated `FOR JSON PATH` subquery for one relation. SQL Server has
 * no `json_agg`, so the object shape is expressed by the child SELECT's column
 * ALIASES; to-many wraps `ISNULL((… FOR JSON PATH), '[]')` and to-one adds
 * `, WITHOUT_ARRAY_WRAPPER`. `INCLUDE_NULL_VALUES` keeps NULL columns present so
 * the parsed tree matches PostgreSQL's `json_build_object`. Nested relations are
 * embedded with `JSON_QUERY(...)` so they stay real JSON instead of being escaped
 * as a string.
 *
 * **Param-push order** strictly mirrors `collectRelationSubqueryParams`:
 *   - manyToMany / to-many with limit|offset|orderBy: `where` → `limit` → `offset` → nested;
 *   - to-one / unordered-unlimited to-many: nested → `where` (no limit).
 */
function buildForJsonSubquery(dialect: Dialect, ctx: RelationSubqueryContext): string {
  const { relDef, spec, params, parentRef, alias, targetTable, targetMeta, targetColumns, depth, path } = ctx;
  const q = (name: string): string => dialect.quoteIdentifier(name);
  const qTarget = q(targetTable);
  const qParent = q(parentRef);

  // `orderByEntries` flattens the array form (`[{ views: 'desc' }, { id: 'asc' }]`)
  // into the same entry list as the object form, as the core relation builder
  // does; `Object.entries` read an array's indexes as field names.
  const orderEntries =
    spec !== true && spec.orderBy ? orderByEntries(spec.orderBy).filter(([, dir]) => dir !== undefined) : [];
  const hasOrder = orderEntries.length > 0;
  const hasLimit = spec !== true && spec.limit !== undefined;
  // `skip` arrives folded into `offset` (the args seam does that, and refuses
  // it on a to-one relation).
  const offset = spec === true ? undefined : (spec as { offset?: unknown }).offset;
  const hasOffset = offset !== undefined;
  /** Bind the relation offset after the limit, the order the param-collect mirror pushes them. */
  const bindOffset = (): string | undefined => {
    if (!hasOffset) return undefined;
    const n = Number(offset);
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new ValidationError(
        `relation offset on "${targetTable}" must be a non-negative integer, received: ${String(offset)}`,
      );
    }
    params.push(n);
    return dialect.paramPlaceholder(params.length);
  };

  /**
   * `<alias>.<col> AS [<field>]` selection for the FOR JSON object keys.
   *
   * A column whose FOR JSON rendering diverges from the driver's own value is
   * wrapped by the dialect's {@link Dialect.jsonWireRule} cast, exactly as the
   * shared `json_build_object` path does, this generator is an override, so it
   * has to opt in explicitly or BIGINT silently loses precision and a binary
   * column arrives as base64 text.
   */
  const colSelect = (a: string): string[] =>
    targetColumns.map((col) => {
      const field = targetMeta.reverseColumnMap[col] ?? snakeToCamel(col);
      const ref = `${a}.${q(col)}`;
      const type = targetMeta.pgTypes?.[col];
      const expr = (type && dialect.jsonWireRule?.(type)?.sql(ref)) ?? ref;
      return `${expr} AS ${q(field)}`;
    });

  /** Build nested relations as `JSON_QUERY((<subquery>)) AS [<name>]` columns (pushes their params). */
  const buildNested = (parentAlias: string): string[] => {
    if (spec === true || !spec.with) return [];
    const cols: string[] = [];
    for (const [nestedRelName, nestedSpec] of sortedRelEntries(spec.with)) {
      const nestedRelDef = targetMeta.relations[nestedRelName];
      if (!nestedRelDef) {
        throw new RelationError(
          `Unknown relation "${nestedRelName}" on table "${targetTable}". ` +
            availableClause(Object.keys(targetMeta.relations), 'It has no relations.'),
        );
      }
      const sub = ctx.recurse(nestedRelDef, nestedSpec, parentAlias, depth + 1, [...path, relDef.name]);
      cols.push(`JSON_QUERY((${sub})) AS ${q(nestedRelName)}`);
    }
    return cols;
  };

  /** ORDER BY + OFFSET/FETCH paging clause for a to-many FOR JSON subquery. */
  const buildPaging = (a: string, limitPlaceholder: string | undefined, offsetPlaceholder?: string): string => {
    const offsetRows = `OFFSET ${offsetPlaceholder ?? '0'} ROWS`;
    const fetch = limitPlaceholder !== undefined ? ` FETCH NEXT ${limitPlaceholder} ROWS ONLY` : '';
    const paged = limitPlaceholder !== undefined || offsetPlaceholder !== undefined;
    if (hasOrder) {
      const orderBy = orderEntries
        .map(([k, dir]) => {
          // FOR JSON nested ordering supports plain directions and { sort }
          // specs only. Object shapes the core builder compiles with params
          // (JSON-path / vector / relation ordering) must throw here: the
          // shared param-collect mirror is gated on the native path, so a
          // silently-ignored object would desync SQL text from params.
          let rawDir: unknown = dir;
          if (typeof dir === 'object' && dir !== null) {
            const sortValue = (dir as { sort?: unknown }).sort;
            if (typeof sortValue !== 'string') {
              throw new ValidationError(
                `Nested orderBy on "${k}" (table "${targetTable}"): only plain directions and ` +
                  `{ sort } specs are supported inside a relation orderBy on SQL Server.`,
              );
            }
            if ((dir as { nulls?: unknown }).nulls !== undefined) {
              throw new UnsupportedFeatureError(
                'NULLS FIRST/LAST ordering',
                'sqlserver',
                'Explicit nulls placement in orderBy is only available on PostgreSQL and SQLite.',
              );
            }
            rawDir = sortValue;
          }
          // columnMap-first resolution (camelToSnake fallback): matches the
          // core builder's nested orderBy path so camelCase-named DB columns
          // resolve on SQL Server too.
          const col = targetMeta.columnMap[k] ?? camelToSnake(k);
          if (!targetMeta.allColumns.includes(col)) {
            throw new ValidationError(
              `Unknown field "${k}" in orderBy on table "${targetTable}". ` +
                `Known fields: ${Object.keys(targetMeta.columnMap).join(', ') || '(none)'}.`,
            );
          }
          const safeDir = String(rawDir).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
          return `${a}.${q(col)} ${safeDir}`;
        })
        .join(', ');
      // FOR JSON permits ORDER BY; OFFSET/FETCH is only needed to page.
      return paged ? ` ORDER BY ${orderBy} ${offsetRows}${fetch}` : ` ORDER BY ${orderBy}`;
    }
    // OFFSET/FETCH requires an ORDER BY.
    return paged ? ` ORDER BY (SELECT NULL) ${offsetRows}${fetch}` : '';
  };

  // ----- manyToMany: JOIN target through the junction table -----------------
  if (relDef.type === 'manyToMany') {
    return buildForJsonManyToMany(dialect, ctx, { colSelect, buildNested, buildPaging, bindOffset, hasLimit });
  }

  const isToOne = relDef.type === 'belongsTo' || relDef.type === 'hasOne';
  // Correlation direction is about WHERE THE FK LIVES, not cardinality:
  // belongsTo has it on the source; hasMany AND hasOne have it on the target.
  const correlation =
    relDef.type === 'belongsTo'
      ? dialect.buildCorrelation(alias, relDef.referenceKey, qParent, relDef.foreignKey)
      : dialect.buildCorrelation(alias, relDef.foreignKey, qParent, relDef.referenceKey);

  // ----- to-one (belongsTo / hasOne): single object, no paging --------------
  if (isToOne) {
    // Non-wrap order: nested → where (matches collectRelationSubqueryParams).
    const nestedCols = buildNested(alias);
    const extra = ctx.buildWhere(alias);
    const where = extra ? `${correlation} AND ${extra}` : correlation;
    const cols = [...colSelect(alias), ...nestedCols].join(', ');
    // TOP 1 guarantees a single object for WITHOUT_ARRAY_WRAPPER; NULL when no row.
    return `SELECT TOP 1 ${cols} FROM ${qTarget} ${alias} WHERE ${where} FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES`;
  }

  // ----- hasMany ------------------------------------------------------------
  const willWrap = hasLimit || hasOrder || hasOffset;
  let nestedCols: string[];
  let extra: string;
  let limitPlaceholder: string | undefined;
  let offsetPlaceholder: string | undefined;

  if (willWrap) {
    // Wrap order: where → limit → offset → nested.
    extra = ctx.buildWhere(alias);
    if (hasLimit) {
      params.push(Number((spec as { limit?: unknown }).limit));
      limitPlaceholder = dialect.paramPlaceholder(params.length);
    }
    offsetPlaceholder = bindOffset();
    nestedCols = buildNested(alias);
  } else {
    // Non-wrap order: nested → where (no limit param).
    nestedCols = buildNested(alias);
    extra = ctx.buildWhere(alias);
  }

  const where = extra ? `${correlation} AND ${extra}` : correlation;
  const cols = [...colSelect(alias), ...nestedCols].join(', ');
  const paging = buildPaging(alias, limitPlaceholder, offsetPlaceholder);
  return `SELECT ISNULL((SELECT ${cols} FROM ${qTarget} ${alias} WHERE ${where}${paging} FOR JSON PATH, INCLUDE_NULL_VALUES), '[]')`;
}

interface ForJsonHelpers {
  colSelect(alias: string): string[];
  buildNested(parentAlias: string): string[];
  buildPaging(alias: string, limitPlaceholder: string | undefined, offsetPlaceholder?: string): string;
  bindOffset(): string | undefined;
  hasLimit: boolean;
}

/** `FOR JSON PATH` subquery for a manyToMany relation (JOIN target through junction). */
function buildForJsonManyToMany(dialect: Dialect, ctx: RelationSubqueryContext, h: ForJsonHelpers): string {
  const { relDef, spec, params, parentRef, alias, targetTable, targetMeta } = ctx;
  const q = (name: string): string => dialect.quoteIdentifier(name);
  if (!relDef.through) {
    throw new ValidationError(`manyToMany relation "${relDef.name}" is missing a \`through\` junction descriptor.`);
  }

  const qTarget = q(targetTable);
  const qJunction = q(relDef.through.table);
  const qParent = q(parentRef);
  const jalias = `${alias}j`;

  // JOIN: junction.targetKey = target.<PK>.
  const targetKeys = normalizeKeyColumns(relDef.through.targetKey);
  if (targetMeta.primaryKey.length === 0) {
    throw new ValidationError(
      `manyToMany relation "${relDef.name}" targets table "${targetTable}" which has no primary key; ` +
        'cannot determine the join column.',
    );
  }
  const targetPk = targetMeta.primaryKey;
  if (targetKeys.length !== targetPk.length) {
    throw new ValidationError(
      `manyToMany relation "${relDef.name}": through.targetKey has ${targetKeys.length} column(s) ` +
        `but target "${targetTable}" primary key has ${targetPk.length}.`,
    );
  }
  const joinOn = targetKeys.map((jcol, i) => `${jalias}.${q(jcol)} = ${alias}.${q(targetPk[i]!)}`).join(' AND ');

  // Correlation: junction.sourceKey = parent.<referenceKey>.
  const sourceKeys = normalizeKeyColumns(relDef.through.sourceKey);
  const refKeys = normalizeKeyColumns(relDef.referenceKey);
  if (sourceKeys.length !== refKeys.length) {
    throw new ValidationError(
      `manyToMany relation "${relDef.name}": through.sourceKey has ${sourceKeys.length} column(s) ` +
        `but referenceKey has ${refKeys.length}.`,
    );
  }
  const correlation = sourceKeys.map((jcol, i) => `${jalias}.${q(jcol)} = ${qParent}.${q(refKeys[i]!)}`).join(' AND ');

  // Param order mirrors collectRelationSubqueryParams: where → limit → offset → nested.
  const extra = ctx.buildWhere(alias);
  let limitPlaceholder: string | undefined;
  if (h.hasLimit) {
    params.push(Number((spec as { limit?: unknown }).limit));
    limitPlaceholder = dialect.paramPlaceholder(params.length);
  }
  const offsetPlaceholder = h.bindOffset();
  const nestedCols = h.buildNested(alias);

  const where = extra ? `${correlation} AND ${extra}` : correlation;
  const cols = [...h.colSelect(alias), ...nestedCols].join(', ');
  const paging = h.buildPaging(alias, limitPlaceholder, offsetPlaceholder);
  return (
    `SELECT ISNULL((SELECT ${cols} FROM ${qTarget} ${alias} ` +
    `JOIN ${qJunction} ${jalias} ON ${joinOn} WHERE ${where}${paging} ` +
    `FOR JSON PATH, INCLUDE_NULL_VALUES), '[]')`
  );
}

// ---------------------------------------------------------------------------
// Introspection, INFORMATION_SCHEMA + sys.* driven SchemaMetadata
// ---------------------------------------------------------------------------

/** Async executor that returns plain row objects for a parameterized (`@pN`) query. */
export type MssqlRowExecutor = (sql: string, params: unknown[]) => Promise<Record<string, unknown>[]>;

const num = (v: number | string | null | undefined): number => (typeof v === 'string' ? Number(v) : (v ?? 0));

/**
 * A `bit` column, as the driver actually delivers it.
 *
 * tedious parses TDS `BITTYPE` with `!!value`, so `sys.indexes.is_unique`
 * arrives as a JavaScript BOOLEAN, never as 1. Reading it through {@link num}
 * and comparing to 1 therefore answered `false` for EVERY unique index on SQL
 * Server, which emptied `uniqueColumns` on every introspected table and set
 * `IndexMetadata.unique` to false on every unique index. The visible cost was a
 * `findUnique` (and, once it carried the same rule, an `upsert`) on a genuinely
 * unique non-PK column being refused as not identifying one row, on the one
 * engine where the metadata could not say otherwise.
 *
 * The unit test could not see it: its mock built index rows with `1` and `0`
 * because the helper's parameter was typed `number`, so the fixture chose the
 * shape the code already handled. Only the live SQL Server leg produces the
 * boolean. Written to accept all three spellings rather than the one this
 * driver happens to send, because another `mssql` transport is free to send a
 * number or the string `'1'` and this is metadata, not a hot path.
 */
const bitIsTrue = (v: unknown): boolean => v === true || v === 1 || v === '1' || v === 'true';

/**
 * Derive relations through the ONE relation derivation every engine calls
 * (`deriveRelations` in catalog-metadata.ts), so this engine derives the
 * relations `turbine generate` derives against PostgreSQL for the same schema.
 * SQL Server contributes its own facts: its unique keys, when a key's
 * comparison semantics match the join's, and its referential actions.
 */
function buildRelationsFromForeignKeys(facts: RelationCatalogFacts): Map<string, Record<string, RelationDef>> {
  return deriveRelations(facts);
}

/**
 * Introspect a SQL Server database into the same {@link SchemaMetadata} shape the
 * Postgres catalog introspector produces, using a caller-supplied query executor
 * (so tests can dogfood an already-open `mssql` pool/connection). Reads
 * `INFORMATION_SCHEMA.*` plus `sys.identity_columns` / `sys.foreign_keys` /
 * `sys.indexes`.
 *
 * @param exec   Runs a parameterized (`@p1`, `@p2`, …) query and returns rows.
 * @param schema The SQL Server schema to introspect (default `dbo`).
 * @param options Optional include / exclude table-name filters, and the logger
 *               that receives relation-naming notes (console when absent), and
 *               the legacy array-cardinality opt-out.
 */
export async function introspectMssqlWith(
  exec: MssqlRowExecutor,
  schema = 'dbo',
  options: Pick<CatalogIntrospectOptions, 'include' | 'exclude' | 'logger' | 'legacyToManyUniques'> = {},
): Promise<SchemaMetadata> {
  // ----- Tables -----
  const candidateTables = (
    await exec(
      "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = @p1 AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME",
      [schema],
    )
  ).map((r) => String(r.TABLE_NAME));
  // include / exclude + default bookkeeping-table exclusions.
  const tableNames = applyTableFilters(candidateTables, options);
  const tableSet = new Set(tableNames);

  // ----- Identity columns (mark hasDefault) -----
  const identityRows = await exec(
    `SELECT t.name AS TABLE_NAME, c.name AS COLUMN_NAME
     FROM sys.identity_columns c
     JOIN sys.tables t ON t.object_id = c.object_id
     JOIN sys.schemas s ON s.schema_id = t.schema_id
     WHERE s.name = @p1`,
    [schema],
  );
  const columnKey = (table: string, column: string): string => JSON.stringify([table, column]);
  const identityCols = new Set(identityRows.map((r) => columnKey(String(r.TABLE_NAME), String(r.COLUMN_NAME))));

  // ----- Columns -----
  const columnRows = await exec(
    `SELECT info.TABLE_NAME, info.COLUMN_NAME, info.DATA_TYPE, info.IS_NULLABLE,
            CAST(CASE WHEN c.default_object_id <> 0 THEN 1 ELSE 0 END AS bit) AS HAS_DEFAULT,
            info.CHARACTER_MAXIMUM_LENGTH, info.NUMERIC_PRECISION, info.NUMERIC_SCALE,
            info.DATETIME_PRECISION, c.collation_name AS COLLATION_NAME,
            c.is_computed AS IS_COMPUTED, c.generated_always_type AS GENERATED_ALWAYS_TYPE,
            c.is_hidden AS IS_HIDDEN
     FROM INFORMATION_SCHEMA.COLUMNS info
     JOIN sys.schemas s ON s.name = info.TABLE_SCHEMA
     JOIN sys.tables t ON t.schema_id = s.schema_id AND t.name = info.TABLE_NAME
     JOIN sys.columns c ON c.object_id = t.object_id AND c.name = info.COLUMN_NAME
     WHERE info.TABLE_SCHEMA = @p1 AND c.is_hidden = 0
     ORDER BY info.TABLE_NAME, info.ORDINAL_POSITION`,
    [schema],
  );

  // ----- Primary keys (ordered) -----
  const pkRows = await exec(
    `SELECT kcu.TABLE_NAME, kcu.COLUMN_NAME, kcu.ORDINAL_POSITION,
            i.is_disabled AS IS_DISABLED, i.is_hypothetical AS IS_HYPOTHETICAL
     FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
     JOIN INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
       ON tc.CONSTRAINT_CATALOG = kcu.CONSTRAINT_CATALOG
      AND tc.CONSTRAINT_SCHEMA = kcu.CONSTRAINT_SCHEMA AND tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
      AND tc.TABLE_CATALOG = kcu.TABLE_CATALOG AND tc.TABLE_SCHEMA = kcu.TABLE_SCHEMA
      AND tc.TABLE_NAME = kcu.TABLE_NAME
     JOIN sys.schemas s ON s.name = tc.TABLE_SCHEMA
     JOIN sys.tables t ON t.schema_id = s.schema_id AND t.name = tc.TABLE_NAME
     JOIN sys.key_constraints kc ON kc.parent_object_id = t.object_id AND kc.name = tc.CONSTRAINT_NAME
     JOIN sys.indexes i ON i.object_id = t.object_id AND i.index_id = kc.unique_index_id
     WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY' AND tc.TABLE_SCHEMA = @p1
     ORDER BY kcu.TABLE_NAME, kcu.ORDINAL_POSITION`,
    [schema],
  );
  const pkByTable = new Map<string, string[]>();
  const inactivePrimaryTables = new Set<string>();
  for (const r of pkRows.sort((a, b) => Number(a.ORDINAL_POSITION) - Number(b.ORDINAL_POSITION))) {
    const t = String(r.TABLE_NAME);
    if (!tableSet.has(t)) continue;
    if (bitIsTrue(r.IS_DISABLED) || bitIsTrue(r.IS_HYPOTHETICAL)) inactivePrimaryTables.add(t);
    if (!pkByTable.has(t)) pkByTable.set(t, []);
    pkByTable.get(t)!.push(String(r.COLUMN_NAME));
  }
  const pkColSet = new Set<string>();
  for (const [t, cols] of pkByTable) for (const c of cols) pkColSet.add(columnKey(t, c));

  // ----- Assemble columns -----
  const columnsByTable = new Map<string, ColumnMetadata[]>();
  const catalogColumns = new Map<string, Record<string, unknown>>();
  for (const c of columnRows) {
    const tableName = String(c.TABLE_NAME);
    if (!tableSet.has(tableName) || bitIsTrue(c.IS_HIDDEN)) continue;
    const colName = String(c.COLUMN_NAME);
    const key = columnKey(tableName, colName);
    catalogColumns.set(key, c);
    const dataType = String(c.DATA_TYPE).toLowerCase();
    const isPk = pkColSet.has(key);
    const generated = identityCols.has(key);
    // The existing read-only generated-column seam also protects virtual computed,
    // temporal/ledger generated-always and rowversion columns from explicit writes.
    const readOnly =
      bitIsTrue(c.IS_COMPUTED) ||
      Number(c.GENERATED_ALWAYS_TYPE ?? 0) > 0 ||
      dataType === 'timestamp' ||
      dataType === 'rowversion';
    const nullable = String(c.IS_NULLABLE).toUpperCase() === 'YES' && !isPk;
    const maxLen = c.CHARACTER_MAXIMUM_LENGTH != null ? num(c.CHARACTER_MAXIMUM_LENGTH as number) : undefined;
    const col: ColumnMetadata = {
      name: colName,
      field: snakeToCamel(colName),
      dialectType: dataType,
      pgType: dataType,
      tsType: mssqlTypeToTs(dataType, nullable),
      nullable,
      hasDefault: bitIsTrue(c.HAS_DEFAULT) || c.COLUMN_DEFAULT != null || generated || readOnly,
      ...(generated ? { isGenerated: true } : {}),
      ...(readOnly ? { isGeneratedStored: true } : {}),
      isArray: false,
      arrayType: undefined,
      pgArrayType: 'text[]',
    };
    if (maxLen !== undefined && maxLen >= 0) col.maxLength = maxLen;
    if (!columnsByTable.has(tableName)) columnsByTable.set(tableName, []);
    columnsByTable.get(tableName)!.push(col);
  }

  // ----- Foreign keys (grouped by constraint for composite FKs) -----
  const fkRows = await exec(
    `SELECT fk.name AS CONSTRAINT_NAME,
            OBJECT_NAME(fkc.parent_object_id) AS TABLE_NAME,
            cps.name AS COLUMN_NAME,
            OBJECT_NAME(fkc.referenced_object_id) AS REFERENCED_TABLE_NAME,
            cpt.name AS REFERENCED_COLUMN_NAME,
            fkc.constraint_column_id AS ORDINAL_POSITION,
            s.name AS TABLE_SCHEMA,
            rs.name AS REFERENCED_TABLE_SCHEMA,
            fk.delete_referential_action_desc AS DELETE_RULE,
            fk.update_referential_action_desc AS UPDATE_RULE,
            fk.is_system_named AS IS_SYSTEM_NAMED
     FROM sys.foreign_keys fk
     JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
     JOIN sys.columns cps ON cps.object_id = fkc.parent_object_id AND cps.column_id = fkc.parent_column_id
     JOIN sys.columns cpt ON cpt.object_id = fkc.referenced_object_id AND cpt.column_id = fkc.referenced_column_id
     JOIN sys.schemas s ON s.schema_id = fk.schema_id
     JOIN sys.tables rt ON rt.object_id = fkc.referenced_object_id
     JOIN sys.schemas rs ON rs.schema_id = rt.schema_id
     WHERE s.name = @p1 AND rs.name = @p1
     ORDER BY fk.name, fkc.constraint_column_id`,
    [schema],
  );
  const fkByTable = new Map<string, Map<string, { fk: ForeignKeyEntry; systemNamed: boolean }>>();
  for (const r of fkRows.sort((a, b) => Number(a.ORDINAL_POSITION) - Number(b.ORDINAL_POSITION))) {
    const sourceTable = String(r.TABLE_NAME);
    const targetTable = String(r.REFERENCED_TABLE_NAME);
    // The native query applies catalog collation to the requested namespace.
    // Compare canonical returned names, never the caller's casing.
    if (
      !tableSet.has(sourceTable) ||
      (r.TABLE_SCHEMA != null && r.REFERENCED_TABLE_SCHEMA != null && r.REFERENCED_TABLE_SCHEMA !== r.TABLE_SCHEMA)
    )
      continue;
    const constraintName = String(r.CONSTRAINT_NAME);
    if (!fkByTable.has(sourceTable)) fkByTable.set(sourceTable, new Map());
    const table = fkByTable.get(sourceTable)!;
    let key = table.get(constraintName);
    if (!key) {
      key = {
        fk: {
          sourceTable,
          sourceColumns: [],
          targetTable,
          targetColumns: [],
          constraintName,
          actions: {
            onDelete: referentialActionFromCatalog(r.DELETE_RULE),
            onUpdate: referentialActionFromCatalog(r.UPDATE_RULE),
          },
        },
        systemNamed: bitIsTrue(r.IS_SYSTEM_NAMED),
      };
      table.set(constraintName, key);
    }
    key.fk.sourceColumns.push(String(r.COLUMN_NAME));
    key.fk.targetColumns.push(String(r.REFERENCED_COLUMN_NAME));
  }
  // Relation naming reads a composite FK's constraint name. A system-named
  // constraint (`FK__orders__tenan__1A2B3C4D`, with a random suffix) takes the
  // name PostgreSQL would have given it, so that relation is named the same on
  // every database and on every engine; an explicit name is reserved first.
  // SQL Server records no declaration order, so system-named keys are named in
  // the order of their columns, what they reference and their actions, never
  // of the suffix. A default also avoids the table's explicit CHECK, PRIMARY
  // KEY and UNIQUE constraint names, which PostgreSQL creates first.
  const reserved = new Map<string, string[]>();
  for (const r of await exec(
    `SELECT OBJECT_NAME(k.parent_object_id) AS TABLE_NAME, k.name AS CONSTRAINT_NAME
     FROM sys.key_constraints k JOIN sys.schemas s ON s.schema_id = k.schema_id
     WHERE s.name = @p1 AND k.is_system_named = 0
     UNION ALL
     SELECT OBJECT_NAME(c.parent_object_id), c.name
     FROM sys.check_constraints c JOIN sys.schemas s ON s.schema_id = c.schema_id
     WHERE s.name = @p1 AND c.is_system_named = 0`,
    [schema],
  )) {
    const table = String(r.TABLE_NAME);
    reserved.set(table, [...(reserved.get(table) ?? []), String(r.CONSTRAINT_NAME)]);
  }
  const constraintNames = new Set<string>();
  const foreignKeys: ForeignKeyEntry[] = [];
  const identity = ({ fk }: { fk: ForeignKeyEntry }) =>
    JSON.stringify([fk.sourceColumns, fk.targetTable, fk.targetColumns, fk.actions?.onDelete, fk.actions?.onUpdate]);
  for (const [table, entries] of [...fkByTable].sort(([a], [b]) => compareCatalogNames(a, b))) {
    const keys = [...entries.values()].sort(
      (a, b) => Number(a.systemNamed) - Number(b.systemNamed) || compareCatalogNames(identity(a), identity(b)),
    );
    const names = foreignKeyConstraintNames(
      table,
      keys.map(({ fk, systemNamed }) => ({
        columns: fk.sourceColumns,
        name: systemNamed ? undefined : fk.constraintName,
      })),
      constraintNames,
      reserved.get(table),
    );
    keys.forEach(({ fk }, i) => {
      fk.constraintName = names[i]!;
      if (tableSet.has(fk.targetTable)) foreignKeys.push(fk);
    });
  }

  // ----- Indexes + unique constraints -----
  const idxRows = await exec(
    `SELECT t.name AS TABLE_NAME, i.name AS INDEX_NAME, i.is_unique AS IS_UNIQUE,
            c.name AS COLUMN_NAME, ic.key_ordinal AS SEQ,
            ic.is_included_column AS IS_INCLUDED, ic.is_descending_key AS IS_DESCENDING,
            i.has_filter AS HAS_FILTER, i.is_disabled AS IS_DISABLED,
            i.is_hypothetical AS IS_HYPOTHETICAL, i.type_desc AS TYPE_DESC,
            ic.index_column_id AS INDEX_COLUMN_ID
     FROM sys.indexes i
     JOIN sys.tables t ON t.object_id = i.object_id
     JOIN sys.schemas s ON s.schema_id = t.schema_id
     LEFT JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
     LEFT JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
     WHERE s.name = @p1 AND i.is_primary_key = 0 AND i.name IS NOT NULL
     ORDER BY t.name, i.name, ic.key_ordinal, ic.index_column_id`,
    [schema],
  );
  const indexGroups = new Map<string, { table: string; name: string; rows: Record<string, unknown>[] }>();
  for (const r of idxRows) {
    const t = String(r.TABLE_NAME);
    if (!tableSet.has(t)) continue;
    const name = String(r.INDEX_NAME);
    const key = JSON.stringify([t, name]);
    let g = indexGroups.get(key);
    if (!g) {
      g = { table: t, name, rows: [] };
      indexGroups.set(key, g);
    }
    g.rows.push(r);
  }
  const indexesByTable = new Map<string, IndexMetadata[]>();
  const uniqueByTable = new Map<string, string[][]>();
  const q = mssqlDialect.quoteIdentifier;
  for (const g of indexGroups.values()) {
    const first = g.rows[0]!;
    const disabled = bitIsTrue(first.IS_DISABLED);
    const hypothetical = bitIsTrue(first.IS_HYPOTHETICAL);
    const partial = bitIsTrue(first.HAS_FILTER);
    const unique = bitIsTrue(first.IS_UNIQUE);
    const keys = g.rows
      .filter((r) => Number(r.SEQ) > 0 && !bitIsTrue(r.IS_INCLUDED))
      .sort((a, b) => Number(a.SEQ) - Number(b.SEQ));
    const columns = keys.map((r) => String(r.COLUMN_NAME));
    const plain =
      columns.length > 0 &&
      columns.every((name) => {
        const column = catalogColumns.get(columnKey(g.table, name));
        return column !== undefined && !bitIsTrue(column.IS_COMPUTED);
      });
    const included = g.rows.filter((r) => bitIsTrue(r.IS_INCLUDED) && r.COLUMN_NAME != null);
    // This is a catalog summary, never replayable DDL. Do not fetch or embed
    // filter/default/computed SQL: it can hold sensitive literals or native SQL.
    const kind = typeof first.TYPE_DESC === 'string' && /^[A-Z_ ]+$/.test(first.TYPE_DESC) ? `${first.TYPE_DESC} ` : '';
    const notes = [
      partial && 'FILTERED (predicate withheld)',
      !plain && 'NON-PLAIN KEYS',
      disabled && 'DISABLED',
      hypothetical && 'HYPOTHETICAL',
    ].filter(Boolean);
    if (!indexesByTable.has(g.table)) indexesByTable.set(g.table, []);
    indexesByTable.get(g.table)!.push({
      name: g.name,
      // Empty keys prevent expression/disabled/non-key facts from proving a
      // compound selector or FK index coverage through existing consumers.
      columns: plain && !disabled && !hypothetical ? columns : [],
      unique: unique && !disabled && !hypothetical,
      ...(partial ? { partial: true } : {}),
      definition:
        `${unique ? 'UNIQUE ' : ''}${kind}INDEX ${q(g.name)} ON ${q(schema)}.${q(g.table)}` +
        `(${keys.map((r) => `${q(String(r.COLUMN_NAME))}${bitIsTrue(r.IS_DESCENDING) ? ' DESC' : ''}`).join(', ')})` +
        (included.length ? ` INCLUDE (${included.map((r) => q(String(r.COLUMN_NAME))).join(', ')})` : '') +
        (notes.length ? ` /* ${notes.join('; ')} */` : ''),
    });
    if (unique && !partial && !disabled && !hypothetical && plain) {
      if (!uniqueByTable.has(g.table)) uniqueByTable.set(g.table, []);
      uniqueByTable.get(g.table)!.push(columns);
    }
  }

  // ----- Relations -----
  // One field per column, as the PostgreSQL introspector requires.
  for (const [tableName, cols] of columnsByTable) assertDistinctColumnFields(tableName, cols);
  // A to-one is decided per foreign key BEFORE naming, so it is named as
  // PostgreSQL names it (`users.profile`): the child's columns are exactly an
  // active primary key or unique key, and the enforced key and the join have
  // the same comparison semantics.
  const sameComparison = (childTable: string, childName: string, parentTable: string, parentName: string) => {
    const child = catalogColumns.get(columnKey(childTable, childName));
    const parent = catalogColumns.get(columnKey(parentTable, parentName));
    if (!child || !parent || child.DATA_TYPE !== parent.DATA_TYPE) return false;
    // Missing collation facts for character types cannot establish equality
    // semantics. Matching types avoid implicit conversion changing the join.
    if (
      /char|text/i.test(String(child.DATA_TYPE)) &&
      (typeof child.COLLATION_NAME !== 'string' ||
        child.COLLATION_NAME !== parent.COLLATION_NAME ||
        child.CHARACTER_MAXIMUM_LENGTH == null)
    )
      return false;
    if (
      /^(decimal|numeric)$/.test(String(child.DATA_TYPE)) &&
      (child.NUMERIC_PRECISION == null || child.NUMERIC_SCALE == null)
    )
      return false;
    if (/^(datetime2|datetimeoffset|time)$/.test(String(child.DATA_TYPE)) && child.DATETIME_PRECISION == null)
      return false;
    return ['CHARACTER_MAXIMUM_LENGTH', 'NUMERIC_PRECISION', 'NUMERIC_SCALE', 'DATETIME_PRECISION'].every(
      (fact) => child[fact] === parent[fact],
    );
  };
  const relationsByTable = buildRelationsFromForeignKeys({
    tableNames,
    foreignKeys,
    pkByTable,
    columnsByTable,
    uniqueKeysByTable: new Map(
      tableNames.map((table) => [
        table,
        [inactivePrimaryTables.has(table) ? [] : (pkByTable.get(table) ?? []), ...(uniqueByTable.get(table) ?? [])],
      ]),
    ),
    sameKeyComparison: (fk) =>
      fk.sourceColumns.length === fk.targetColumns.length &&
      fk.sourceColumns.every((name, i) => sameComparison(fk.sourceTable, name, fk.targetTable, fk.targetColumns[i]!)),
    junctionKeysByTable: new Map(
      Array.from(uniqueByTable, ([table, keys]) => [table, keys.filter((key) => key.length === 2)]),
    ),
    ...(options.legacyToManyUniques ? { legacyToManyUniques: true } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
  });

  // ----- Assemble TableMetadata -----
  const tables: Record<string, TableMetadata> = nullRecord<TableMetadata>();
  for (const tableName of tableNames) {
    const columns = columnsByTable.get(tableName) ?? [];
    const columnMap: Record<string, string> = nullRecord<string>();
    const reverseColumnMap: Record<string, string> = nullRecord<string>();
    const dateColumns = new Set<string>();
    const dialectTypes: Record<string, string> = nullRecord<string>();
    const pgTypes: Record<string, string> = nullRecord<string>();
    const allColumns: string[] = [];

    for (const col of columns) {
      columnMap[col.field] = col.name;
      reverseColumnMap[col.name] = col.field;
      allColumns.push(col.name);
      dialectTypes[col.name] = col.dialectType ?? col.pgType;
      pgTypes[col.name] = col.pgType;
      if (isMssqlDateType(col.dialectType ?? col.pgType)) dateColumns.add(col.name);
    }

    tables[tableName] = {
      name: tableName,
      columns,
      columnMap,
      reverseColumnMap,
      dateColumns,
      dialectTypes,
      pgTypes,
      allColumns,
      primaryKey: pkByTable.get(tableName) ?? [],
      uniqueColumns: uniqueByTable.get(tableName) ?? [],
      relations: relationsByTable.get(tableName) ?? nullRecord<RelationDef>(),
      indexes: indexesByTable.get(tableName) ?? [],
    };
  }

  // SQL Server has no first-class enum type, enums are CHECK constraints; left empty.
  return { tables, enums: {} } satisfies SchemaMetadata;
}

/**
 * Open a short-lived `mssql` connection from `options.connectionString`, introspect
 * the database (schema = `options.schema` or `dbo`), and close it. Wraps
 * {@link introspectMssqlWith} for the {@link DialectIntrospector} seam used by
 * `introspect()` / `npx turbine generate`.
 */
export async function introspectMssql(
  options: IntrospectOptions & Pick<CatalogIntrospectOptions, 'legacyToManyUniques'>,
): Promise<SchemaMetadata> {
  const sqlNS = await loadMssql();
  const config = parseMssqlConfig(options.connectionString);
  const pool = await new sqlNS.ConnectionPool(config).connect();
  try {
    const mp = new MssqlPool(pool, sqlNS);
    const exec: MssqlRowExecutor = async (sql, params) => (await mp.query(sql, params)).rows;
    // `await` is LOAD-BEARING: `return somePromise` inside a try/finally runs
    // the finally BEFORE the promise settles, so `pool.close()` would tear the
    // connection down underneath the introspection queries.
    return await introspectMssqlWith(exec, options.schema ?? 'dbo', {
      include: options.include,
      exclude: options.exclude,
      logger: options.logger,
      legacyToManyUniques: options.legacyToManyUniques,
    });
  } finally {
    await pool.close();
  }
}

// ---------------------------------------------------------------------------
// mssql loading + config
// ---------------------------------------------------------------------------

interface MssqlConnectionConfig {
  server?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  options?: { encrypt?: boolean; trustServerCertificate?: boolean };
}

/** Parse a `mssql://user:pass@host:port/db` connection string into mssql config. */
function parseMssqlConfig(connectionString: string): MssqlConnectionConfig {
  try {
    const u = new URL(connectionString);
    const config: MssqlConnectionConfig = {
      server: u.hostname || 'localhost',
      port: u.port ? Number(u.port) : 1433,
      // Sensible local/dev defaults; pass an explicit config object to override.
      options: { encrypt: false, trustServerCertificate: true },
    };
    if (u.username) config.user = decodeURIComponent(u.username);
    if (u.password) config.password = decodeURIComponent(u.password);
    const db = u.pathname.replace(/^\//, '');
    if (db) config.database = decodeURIComponent(db);
    return config;
  } catch {
    // Never echo the value, see malformedConnectionStringMessage.
    throw new ConnectionError(
      malformedConnectionStringMessage('SQL Server', 'mssql://user:password@localhost:1433/app'),
    );
  }
}

/**
 * Dynamically load the `mssql` module. Kept out of the static import graph so
 * `import 'turbine-orm/mssql'` never throws when `mssql` is absent for a consumer
 * that does not use the factory.
 */
async function loadMssql(): Promise<MssqlModule> {
  let mod: { default?: MssqlModule } & Partial<MssqlModule>;
  try {
    // `mssql` ships no bundled type declarations (it needs @types/mssql, which
    // Turbine deliberately does not depend on), the structural MssqlModule
    // above is the typed surface; the helper returns `unknown` so no TS7016.
    // Via the .cts helper so the CJS build keeps a path to a REAL dynamic
    // import() even if a future mssql major goes ESM-only (the CommonJS pass
    // transpiles a plain `import()` here into `require()`).
    mod = (await importOptionalPeer('mssql')) as typeof mod;
  } catch (err) {
    throw new ConnectionError(
      "turbine-orm/mssql requires the optional peer dependency 'mssql'. Install it: npm i mssql. " +
        `(${(err as Error).message})`,
    );
  }
  // `mssql` is a CommonJS module; the namespace may be on `default` under ESM interop.
  const ns = (mod.default ?? mod) as MssqlModule;
  if (typeof ns.ConnectionPool !== 'function' || typeof ns.Request !== 'function') {
    throw new ConnectionError("Loaded 'mssql' but it is missing ConnectionPool/Request exports.");
  }
  return ns;
}

/**
 * Fail fast on unsupported servers: SQL Server 2016+ is required (`FOR JSON PATH`,
 * `OPENJSON`, and the relation engine need it). ProductMajorVersion 13 = 2016.
 */
function assertSupportedVersion(majorVersion: number): void {
  if (majorVersion > 0 && majorVersion < 13) {
    throw new ConnectionError(
      `turbine-orm/mssql requires SQL Server 2016+ (FOR JSON / OPENJSON); got major version ${majorVersion}.`,
    );
  }
}

// ---------------------------------------------------------------------------
// turbineMssql, the public factory
// ---------------------------------------------------------------------------

/**
 * Options for {@link turbineMssql}: every client-level `TurbineConfig` field the
 * engine can honour (see {@link EngineClientConfig}) plus the SQL Server schema
 * below.
 */
export interface TurbineMssqlOptions extends EngineClientConfig {
  /** SQL Server schema for introspection / DDL (default `dbo`). */
  schema?: string;
}

function isMssqlPool(x: unknown): x is MssqlConnectionPool {
  return (
    !!x &&
    typeof (x as MssqlConnectionPool).request === 'function' &&
    typeof (x as MssqlConnectionPool).close === 'function'
  );
}

/**
 * Create a {@link TurbineClient} bound to SQL Server 2016+ via `mssql`.
 *
 * Pass one of:
 *  - a connection string (`'mssql://sa:pass@host:1433/db'`),
 *  - an `mssql` config object (`{ server, user, password, database, options }`),
 *  - an existing `MssqlPool` (injection, you own its lifecycle, `disconnect()` is
 *    a no-op).
 *
 * When Turbine builds the pool (string/config), it probes
 * `SERVERPROPERTY('ProductMajorVersion')` to reject SQL Server < 2016, and
 * `disconnect()` closes the pool it created.
 *
 * @example
 * ```ts
 * import { turbineMssql } from 'turbine-orm/mssql';
 * const db = await turbineMssql('mssql://sa:Passw0rd!@localhost:1433/app', SCHEMA);
 * ```
 */
export async function turbineMssql(
  target: string | MssqlConnectionConfig | MssqlPool,
  schema: SchemaMetadata,
  options: TurbineMssqlOptions = {},
): Promise<TurbineClient> {
  let pool: MssqlPool;
  let owns = false;

  if (target instanceof MssqlPool) {
    pool = target;
  } else {
    const sqlNS = await loadMssql();
    if (isMssqlPool(target)) {
      pool = new MssqlPool(target, sqlNS);
    } else {
      const config = typeof target === 'string' ? parseMssqlConfig(target) : (target as MssqlConnectionConfig);
      const rawPool = await new sqlNS.ConnectionPool(config).connect();
      pool = new MssqlPool(rawPool, sqlNS);
      owns = true;
    }
  }

  let client: TurbineClient;
  try {
    // Probe the server version (fail fast on SQL Server < 2016).
    try {
      const rows = (await pool.query("SELECT CAST(SERVERPROPERTY('ProductMajorVersion') AS INT) AS v")).rows as {
        v?: number;
      }[];
      assertSupportedVersion(Number(rows[0]?.v ?? 0));
    } catch (err) {
      if (err instanceof ConnectionError) throw err;
      // A non-version probe failure (permissions, etc.) should not block startup.
    }

    // Everything that is not a SQL Server introspection option is client config
    // and rides through untouched, so a new TurbineConfig option works here the
    // day it lands. The engine-owned keys come last, so no caller can unbind the
    // dialect.
    const { schema: _dbSchema, ...clientConfig } = options;
    client = new TurbineClient(
      {
        ...clientConfig,
        pool,
        dialect: mssqlDialect,
        preparedStatements: false,
      },
      schema,
    );
  } catch (err) {
    // A failed factory hands the caller nothing to close, so a pool it BUILT
    // (already connected) is closed here rather than left holding the process
    // open; the client constructor refuses a bad config, a static global filter
    // naming no table or column for one. A pool the caller supplied stays open.
    if (owns) await pool.end().catch(() => {});
    throw err;
  }

  if (owns) {
    // Turbine built this pool, so disconnect()/end() must close it. External pools
    // (injection) stay the caller's responsibility (disconnect() no-op), consistent
    // with turbineHttp / turbineMysql / turbineSqlite.
    const baseDisconnect = client.disconnect.bind(client);
    const close = async (options?: DisconnectOptions): Promise<DisconnectResult | undefined> => {
      const result = options === undefined ? await baseDisconnect() : await baseDisconnect(options);
      await pool.end();
      return result ?? undefined;
    };
    const patch = client as unknown as { disconnect: typeof close; end: typeof close };
    patch.disconnect = close;
    patch.end = close;
  }

  return client;
}
