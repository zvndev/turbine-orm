# turbine-orm

**A Postgres ORM written from scratch. One dependency.**

Turbine is a TypeScript ORM for Postgres. Load users, their posts and each post's comments in one typed call. Choose a single SQL statement or let Turbine batch related rows. A read-only MCP server (twelve tools on PostgreSQL) lets coding agents inspect your schema and preview the SQL a query would run. The only runtime dependency is `pg`. No engine binary, no WASM. MIT.

```
npm install turbine-orm
```

Turbine is **pre-1.0** (`0.x`). Which surfaces hold steady across minors, which are Experimental, and what has to be true before 1.0: [STABILITY.md](STABILITY.md).

**Docs: [turbineorm.dev](https://turbineorm.dev)** · [Quick Start](https://turbineorm.dev/quickstart) · [Why Turbine](https://turbineorm.dev/why-turbine) · [API Reference](https://turbineorm.dev/queries) · [Relations](https://turbineorm.dev/relations) · [AI Agents](https://turbineorm.dev/ai-agents) · [Benchmarks](https://turbineorm.dev/benchmarks) · [Errors](https://turbineorm.dev/errors)

**Contents:** [Why Turbine](#why-turbine) · [Benchmarks](#benchmarks) · [Quick Start](#quick-start) · [Queries](#queries) · [Built for agents](#built-for-agents) · [Safety tooling](#safety-tooling) · [Postgres features](#postgres-features) · [Serverless and edge](#serverless-and-edge) · [Database engines](#database-engines) · [From scratch, and forkable](#from-scratch-and-forkable) · [Comparison](#comparison) · [Limitations](#limitations) · [Requirements](#requirements) · [Contributing](#contributing)

## Why Turbine

Six reasons, each with the mechanism that makes it true:

1. **One dependency.** `dependencies` is `{ "pg": "^8.15.0" }`. No engine binary, no WASM compiler, no adapter packages in lockstep. The optional engines and transports (SQLite, better-sqlite3, MySQL, SQL Server, libSQL, Cloudflare D1, Neon WebSocket and HTTP, PowDB, each API tiered Experimental in [STABILITY.md](STABILITY.md)) use optional peer dependencies, Node builtins or a Worker binding, installed only if you use them.
2. **Written from scratch.** Turbine is not a layer over Knex or a query-builder library. Query compilation is plain string building with an FNV-1a shape fingerprint into a bounded LRU of SQL templates, so there is no plan cache to size and no compiler running on your event loop.
3. **Nested reads without a query per parent.** Set `relationLoadStrategy: 'join'` for one SQL statement, or let the default `'auto'` strategy batch selected relations. Either way, `users[0].posts[0].comments[0].author.name` autocompletes without annotations.
4. **Connect 100 posts with one lookup and one update.** In 0.96.1, a simple `hasMany.connect` with 100 distinct post IDs uses [two statements on the child table](https://github.com/zvndev/turbine-orm/blob/v0.96.1/src/test/nested-write-batch.test.ts). Parent queries and transaction control are separate. PostgreSQL and SQLite can batch these links; middleware, global filters and more complex selectors keep the per-row path. [Nested writes](https://turbineorm.dev/nested-writes).
5. **Agents get a skill and typed tools, not a SQL prompt.** `npx turbine skill` installs a query-writing skill whose every claim is executed against a live database before release; `npx turbine mcp` exposes twelve read-only MCP tools for PostgreSQL, nine for SQLite and MySQL and eight for SQL Server, including a relation graph and a join-path finder that returns the `with` clause to write. Database-backed PostgreSQL tools use read-only transactions; [SQLite tools](docs/sqlite-tools.md) open native read-only files. PII-tagged columns are redacted before rows reach a model.
6. **The dangerous operations ask first.** Destructive migration statements refuse to run without typed consent. `update`/`delete` with an empty `where` throws. Columns tagged `pii: true` are excluded from the emitted SQL's projections. `turbine doctor` reports missing FK indexes offline, no account, no telemetry.

## Benchmarks

The timings below are for **0.92.0**. For 0.96.1, see the [relation tests and query counts](https://turbineorm.dev/benchmarks), including a many-to-many page checked against 32,001 tags.

Measured **2026-10-15 against turbine-orm 0.92.0**, versus **Drizzle 0.45.3** (relational queries) and **Prisma 7.10.0** (`@prisma/adapter-pg`, `relationJoins` on), with a hand-written `pg` control arm. Run by the repository's [`benchmarks.yml`](.github/workflows/benchmarks.yml) workflow on a dedicated machine: AMD Ryzen 9 7950X host, 4-vCPU 16 GB Firecracker VM, client and PostgreSQL 17 (Docker) on the same VM over a Unix socket. PostgreSQL 17.11, Node v24.18.0, `pg` 8.23.1 under every arm. Same schema, same data (1K users, 10K posts, 50K comments), same pool config. Each figure is the median over 200 rounds with arm order rotated per round, taken as the median of 3 full runs.

| Scenario | Turbine 0.92.0 | Drizzle 0.45.3 | Prisma 7.10.0 | raw pg |
|---|---|---|---|---|
| findMany, 100 users | **0.208 ms** | 0.310 ms | 0.352 ms | 0.201 ms |
| findMany, 50 users + posts | **1.075 ms** | 1.485 ms | 2.955 ms | 0.854 ms |
| findMany, 10 users + posts + comments | **0.620 ms** | 0.884 ms | 2.270 ms | n/a |
| findUnique by primary key | **0.090 ms** | 0.149 ms | 0.179 ms | 0.075 ms |
| findUnique, user + posts + comments | **0.246 ms** | 0.460 ms | 0.599 ms | n/a |
| count, all users | **0.079 ms** | 0.114 ms | 0.169 ms | 0.078 ms |
| stream 50,000 comments, per row *(tie)* | 55.02 ms | 55.13 ms | 82.84 ms | 57.03 ms |
| atomic increment | **0.164 ms** | 0.182 ms | 0.259 ms | 0.135 ms |
| pipeline, 5-query batch | **0.343 ms** | 0.701 ms | 0.784 ms | 0.360 ms |
| hot findUnique, rotating ids | **0.078 ms** | 0.145 ms | 0.158 ms | 0.070 ms |

What that run says:

- **Across all ten scenarios Drizzle took 1.49x as long as Turbine and Prisma 2.13x**, by geometric mean. Turbine won or tied every one against both (1 tie with Drizzle), and won or tied all 14 extra scenarios too.
- **Against hand-written `pg`, Turbine ran at 1.09x, Drizzle at 1.59x and Prisma at 2.13x** (geometric mean over the 8 scenarios with a control). Where a query returns nested rows, the control decodes them into objects with `Date` timestamps as the ORMs do. The nested read with posts is 1.26x the control, down from 1.86x in 0.91.0, because relation rows now decode in one pass.
- **Pipelining is the clearest win over a network**: five dashboard queries 25 ms from the database take 25 ms as one batch against 171 ms as a transaction.
- **Where Turbine loses:** deep `OFFSET` pagination unless `forceCustomPlan` is set, and per-row streaming against the Drizzle 1.0 release candidate (`findManyStreamBatches` ties it).
- Figures under 0.15 ms carry roughly one third uncertainty in their absolute values. Orderings held across runs; those margins should not be quoted.

Full method, the extra scenarios, streaming, latency and the losses: [`benchmarks/RESULTS-0.92.0.md`](https://github.com/zvndev/turbine-orm/blob/main/benchmarks/RESULTS-0.92.0.md), or the charts at [turbineorm.dev/benchmarks](https://turbineorm.dev/benchmarks).

To run the current harness against a disposable database, see [benchmarks/README.md](https://github.com/zvndev/turbine-orm/blob/main/benchmarks/README.md).

## Quick Start

```bash
npm install turbine-orm
npm install --save-dev tsx        # the CLI loads .ts config/schema files via tsx
npm pkg set type=module           # the snippet below uses top-level await: ESM, or save it as a .mts file

npx turbine init --url postgres://user:pass@localhost:5432/mydb
npx turbine generate              # introspect the DB, emit a typed client
```

```typescript
import { turbine } from './generated/turbine/index.js';

const db = turbine({ connectionString: process.env.DATABASE_URL });

const users = await db.users.findMany({
  where: { role: 'admin' },
  orderBy: { createdAt: 'desc' },
  limit: 10,
});

await db.disconnect();
```

`generate` writes three files to `./generated/turbine/`: entity types, runtime schema metadata, and a typed client with a `turbine()` factory. The factory is generated (it is typed against your schema), so import it from your output directory, not from `'turbine-orm'`. ESM and CommonJS both work.

The `/index.js` on that import is required under `moduleResolution: NodeNext` (a relative import needs an explicit extension, and there is no directory-index resolution). Under a bundler (`moduleResolution: bundler`, the Next.js and Vite default) `'./generated/turbine'` works too. `turbine generate` prints the spelling that matches your `tsconfig.json`.

Full walkthrough, including the code-first `defineSchema` path for an empty database: [turbineorm.dev/quickstart](https://turbineorm.dev/quickstart).

## Queries

The API is Prisma-shaped: `findMany`, `findUnique`, `findFirst`, `create`, `update`, `delete`, `upsert`, plus `count`, `aggregate`, `groupBy`, and streaming. A tour of the parts worth knowing:

### Nested relations, one statement

```typescript
const users = await db.users.findMany({
  where: { orgId: 1 },
  relationLoadStrategy: 'join',
  with: {
    posts: {
      with: { comments: true },
      orderBy: { createdAt: 'desc' },
      limit: 5,
    },
  },
});
// users[0].posts[0].comments is typed, and this was one SQL statement
```

Per-relation `where`, `orderBy`, `limit`, `select`, and `omit` work at every depth. Many-to-many junction tables are auto-detected during `generate`, and a self-referencing FK (`users.manager_id` referencing `users.id`) gives you both directions, named `user` (to-one) and `users` (to-many) by default and renameable in `turbine.config.ts`. Relation filters (`some` / `every` / `none`) filter parents by their children.

Choose a load strategy for your query: `join` (one statement), `batched` (follow-up queries across parents), `flatten` (LEFT JOIN for eligible to-one relations), and `auto` (the default: the join plan, with batching for unindexed lookups and some large to-one reads). A differential fuzz suite holds `join`, `batched` and `auto` to byte-identical output on every release and nightly; `flatten` is held to the same parity by its own deterministic suite (`src/test/flatten-parity.integration.test.ts`). Details: [turbineorm.dev/relations](https://turbineorm.dev/relations).

### Writes, including atomic operators

```typescript
await db.users.create({ data: { email: 'a@b.com', name: 'Alice', orgId: 1 } });

await db.users.createMany({ data: [/* ... */] });   // one INSERT via UNNEST, not N inserts

await db.posts.update({
  where: { id: 1 },
  data: { viewCount: { increment: 1 } },  // col = col + $n, no read-modify-write race
});
```

Atomic operators: `increment`, `decrement`, `multiply`, `divide`, `set`. Nested writes (`create`, `connect`, `connectOrCreate`, `disconnect`, `set`, `delete`, `update`, `upsert` inside `data`) run in one transaction. `update` / `delete` with an empty `where` throws `ValidationError` rather than touching every row; see [privilege options](#the-unsafe-symbol) for the explicit opt-out.

### WHERE operators

Equality, `not`, `in` / `notIn`, `gt` / `gte` / `lt` / `lte`, `contains` / `startsWith` / `endsWith` (with `mode: 'insensitive'` for ILIKE), Postgres array operators (`has` / `hasEvery` / `hasSome`), JSON path filters, full-text `search`, pgvector `distance`, and `AND` / `OR` / `NOT` at any depth. LIKE wildcards in user input are escaped; every value is a bound parameter. The full table with examples: [turbineorm.dev/queries](https://turbineorm.dev/queries).

### Transactions

```typescript
await db.$transaction(async (tx) => {
  const user = await tx.users.create({ data: { email: 'new@example.com', name: 'New', orgId: 1 } });
  await tx.posts.create({ data: { userId: user.id, orgId: 1, title: 'First' } });
});
```

Nested `$transaction` calls become SAVEPOINTs. Isolation levels, timeouts, and `sessionContext` (transaction-local GUCs for Postgres RLS) are options. A transaction PostgreSQL rolled back (a statement failed and the callback caught it) rejects instead of reporting a commit, and a `tx` used after its callback settles throws rather than running outside the transaction. `tx` deliberately exposes a smaller surface than `db`; reaching for a client-only member is a compile error, not a production surprise. An unanswered COMMIT raises `TransactionOutcomeUnknownError` (E021) on PostgreSQL, MySQL and Neon WebSocket. It may have committed, so a read alone cannot justify a retry. Use a database-enforced idempotency key. SQL Server and PowDB retain the driver's COMMIT error; SQLite and local libSQL return the engine's own failure.

A transaction timeout fires before COMMIT. `TimeoutError.outcome` is `'not-executed'` after an acknowledged rollback and `'unknown'` while rollback is unconfirmed. MySQL cannot cancel a running statement. Neon WebSocket also needs confirmation; a supplied Neon `Client` refuses transaction timeouts. SQLite and local libSQL cannot interrupt synchronous native work. An ordinary timed-out write outside a transaction may have applied. Reference: [turbineorm.dev/transactions](https://turbineorm.dev/transactions).

### Pipelining, at the protocol level

```typescript
const [user, postCount, recent] = await db.pipeline(
  db.users.buildFindUnique({ where: { id: 1 } }),
  db.posts.buildCount({ where: { orgId: 1 } }),
  db.posts.buildFindMany({ where: { userId: 1 }, limit: 5 }),
);
// 3 queries, 1 TCP flush
```

`db.pipeline(...)` uses the Postgres extended-query protocol (Parse/Bind/Execute/Sync) to send N queries in one flush. That is wire pipelining, not a batch transaction. Every query method has a `build*` twin returning `{ sql, params, transform }`, and the write builders batch too: `db.$transaction([...])` takes an array of built queries and runs them atomically.

### Raw SQL, still parameterized

```typescript
const users = await db.sql<{ id: number; name: string }>`
  SELECT id, name FROM users WHERE org_id = ${orgId}
`;                                     // every ${value} becomes $N, never concatenated

const one = await db.sql<{ id: number }>`SELECT id FROM users WHERE id = ${42}`.one();
```

`db.sql<T>` is the typed escape hatch (thenable, with `.one()` and `.scalar()`); `db.raw` is the untyped one. Neither has a code path that interpolates a value into SQL text.

For reusable fragments, quoted identifiers and lists, use the optional [`turbine-orm/sql` import](docs/sql-fragments.md). Compile with your engine's dialect, then execute the resulting text and parameters through `db.rawUnsafe`. Raw SQL requires explicit authorization and tenant/PII handling by the caller.

### Streaming

```typescript
for await (const user of db.users.findManyStream({
  where: { orgId: 1 },
  orderBy: { id: 'asc' },
  with: { posts: true },
})) {
  process.stdout.write(`${user.email}\n`);
}
```

Backed by `DECLARE CURSOR` on a dedicated connection: constant memory at any row count, safe to `break` early, nested `with` per batch.

### Global filters

```typescript
const db = turbine({
  connectionString: process.env.DATABASE_URL,
  globalFilters: {
    posts: { deletedAt: null },                      // soft delete
    orders: () => ({ tenantId: currentTenant() }),   // per-request tenancy
  },
});
```

A global filter is a `WhereClause` that is AND-merged into every query on a table: reads, relation subqueries targeting it, and the predicates of `update` / `delete` / `upsert`. Values are parameterized. Keys may be table names or client accessors and are checked when the client is built, and a function filter that returns `undefined` throws instead of running unfiltered. Details: [turbineorm.dev/global-filters](https://turbineorm.dev/global-filters).

### The UNSAFE symbol

Three options remove a safety boundary: `skipGlobalFilters`, `includePii`, and `allowFullTableScan`. Each accepts exactly one value, a symbol exported from the package:

```typescript
import { UNSAFE } from 'turbine-orm';

await db.sessions.deleteMany({ where: {}, allowFullTableScan: UNSAFE });
```

`true` throws. The reason is mass assignment: these options sit next to `where` on the same object, and a handler that spreads `req.body` into query args must not let a JSON payload disable tenancy or unlock PII. `JSON.parse` cannot produce a symbol, so there is no untrusted-data path to the privilege. Full rationale: [turbineorm.dev/global-filters](https://turbineorm.dev/global-filters#privilege-options-and-the-unsafe-symbol).

### Typed errors

```typescript
import { NotFoundError, UniqueConstraintError } from 'turbine-orm';

try {
  await db.users.findUniqueOrThrow({ where: { id: 999 } });
} catch (err) {
  if (err instanceof NotFoundError) { /* err.code === 'TURBINE_E001' */ }
}
```

Every error Turbine raises extends `TurbineError` with a stable code (`TURBINE_E001` through `E021`) and a `docsUrl`; a driver error whose SQLSTATE Turbine does not map stays the driver's own error, carrying that SQLSTATE on `.code`. Error messages carry keys, never values: a `NotFoundError` says `where: { id, email }` without printing the email, so errors are safe to forward to a tracker without a scrubbing rule. Retryable failures (`DeadlockError`, `SerializationFailureError` and its subclass `LockNotAvailableError`) expose `isRetryable: true` as a typed const. `err.code` is the check that survives a mixed ESM/CJS module graph, where two copies of the package hold two copies of every class; since 0.78 `instanceof` works across copies too, through a cross-copy brand on every error. Full table: [turbineorm.dev/errors](https://turbineorm.dev/errors).

## Built for agents

An agent pointed at a database usually gets a connection string and guesses. Turbine gives it a skill and typed tools instead:

```bash
npx turbine skill  # install the query-writing skill into the project
npx turbine mcp    # read-only MCP server over JSON-RPC stdio, ships in the package
```

The skill covers what an agent gets wrong on a schema it has not seen: `with` versus Prisma's `include`, how relation names are derived, what `select` may name, relation filters, the `having` shape, JSON paths, and which error each mistake produces. **Every factual claim in it is executed against a live database before release**, so it cannot drift from the ORM the way documentation usually does. `--agents` prints a short block for `AGENTS.md` instead.

Twelve tools on PostgreSQL. Database-backed tools use `BEGIN READ ONLY` with a statement timeout. Capability discovery and error lookup need no database:

| Tool | What it answers |
|---|---|
| `engine_capabilities` | Available tools, engine capabilities and runtime prerequisites, without opening a database. |
| `schema_overview` | Tables, columns, relations, indexes, estimated row counts. |
| `table_detail` | One table, in full. |
| `relation_graph` | The whole relation graph, or one table's subtree, with cardinality, keys, and junction tables. |
| `find_join_path` | "How do I get from `comments` to `orgs`": the relation chain **and the `with` clause to write**. |
| `table_stats` | Planner row estimate, on-disk size, indexes. Reports `analyzed: false` instead of guessing `0`. |
| `explain_query` | `EXPLAIN` for a schema-validated `findMany` plan. No free-form SQL input exists. |
| `compile_query` | The exact SQL a read query would send, without running it: bound params, statement count, relation strategy, and whether it is bounded by a `LIMIT`. |
| `explain_error` | A Turbine error code, mapped to cause, fix, and docs link. |
| `sample_rows` | Up to 50 rows; PII-tagged columns are never fetched, and the reply lists what was hidden. |
| `migrate_status` | Applied vs pending migrations, without applying anything. |
| `doctor_report` | Missing relation indexes, from the same advisor `turbine doctor` uses. |

The rest of the agent story is structural: query args are fully typed, so a wrong query is a compile error the agent can read; errors carry stable codes it can branch on; an unrecognized query option warns instead of being silently dropped; and [llms.txt](https://turbineorm.dev/llms.txt) / [llms-full.txt](https://turbineorm.dev/llms-full.txt) give it the docs in fetchable form. Setup for Claude Code and Cursor, plus a drop-in instructions snippet: [turbineorm.dev/ai-agents](https://turbineorm.dev/ai-agents).

## Safety tooling

**`turbine doctor`: index advice, offline.** Turbine loads relations as correlated subqueries, so an unindexed FK becomes a scan per parent row. `doctor` derives every column set the relation queries probe, reports the ones with no covering index with a cost tier, and `--fix` writes the migration. It also detects cached-plan divergence: columns whose value distribution makes a named prepared statement's generic plan unsafe, verified with a plan-only `EXPLAIN`. No cloud service, no account.

**Destructive migrations need consent.** `migrate up`, `migrate down`, and `push` scan for `DROP TABLE`, `DROP COLUMN`, `TRUNCATE`, unqualified `DELETE` / `UPDATE`, and `ALTER COLUMN ... TYPE`, print an itemized report, and refuse. Interactively you type `destroy my data`, then `yes`; in CI you pass `--allow-destructive`. A refused batch applies nothing. Migrations are SQL files, checksummed with SHA-256, applied under `pg_try_advisory_lock()`.

**PII stays in the database.** Tag a column `pii: true` in the schema and it is excluded from every default projection at the SQL level: `RETURNING "id", "name"` instead of `RETURNING *`. It is also refused as a `groupBy` key and a `_min` / `_max` target. Reading it back takes `includePii: UNSAFE`, per query, and naming it in `select` without that throws. A schema with no tagged column emits byte-identical SQL.

**Studio is read-only by default.** `npx turbine studio` binds loopback, authenticates with a per-process token, runs every read inside `BEGIN READ ONLY`, and has no raw-SQL surface: queries are composed in a builder validated identifier by identifier. Without `--write`, the write endpoints do not exist in the router. PII cells are redacted server-side. Try it with no database: `npx turbine-orm@latest studio --demo` boots a seeded in-memory sample. Docs: [turbineorm.dev/studio](https://turbineorm.dev/studio).

**Observability without an agent.** `db.$on('query')` taps every query with params redacted by default; `db.$observe()` flushes p50/p95/p99 aggregates per minute to a metrics table, and `npx turbine observe` is the dashboard. Docs: [turbineorm.dev/observability](https://turbineorm.dev/observability).

## Postgres features

Going deep on one database means the parts other ORMs push to raw SQL are typed surface here:

- **pgvector**: KNN ordering and distance filters, `orderBy: { embedding: { distance: { to, metric: 'cosine' } } }`, values bound as parameters. [Docs](https://turbineorm.dev/vector)
- **LISTEN/NOTIFY**: `db.$listen(channel, handler)` and `db.$notify(channel, payload)`. Your database is the message bus. [Docs](https://turbineorm.dev/realtime)
- **RLS session context**: `$transaction(fn, { sessionContext })` sets transaction-local GUCs so Row-Level Security policies filter for you. [Docs](https://turbineorm.dev/transactions)
- **Full-text search**: `where: { body: { search: 'postgres & orm' } }` compiles to `to_tsvector @@ to_tsquery`, parameterized. [Docs](https://turbineorm.dev/queries#full-text-search)
- **Read replicas** with a `$primary()` escape hatch ([docs](https://turbineorm.dev/read-replicas)), **views and generated columns** ([docs](https://turbineorm.dev/views)), **optimistic locking** ([docs](https://turbineorm.dev/optimistic-locking)), and **`explain()`** on every table accessor ([docs](https://turbineorm.dev/queries#explain))

## Serverless and edge

The core is driver-agnostic: hand any pg-compatible pool to `turbineHttp()` and Turbine runs on Vercel Edge, Cloudflare Workers, Deno Deploy, or anywhere else without TCP. For Neon, `turbine-orm/neon-ws` and `turbine-orm/neon-http` bind its WebSocket `Pool` and its `neon()` HTTP function with their own session rules ([WebSocket](docs/neon-websocket.md), [HTTP](docs/neon-http.md)); both are Experimental. The main entry's import graph is held under **157 kB brotli** (edge entry under **122 kB**) with `pg` external, enforced by `size-limit` in CI at those exact numbers; run `npm run size` for the current figure. MySQL generation emits exact column-local ENUM labels as literal unions and falls back to `string` when catalog labels may be damaged; see [typed ENUM generation](docs/mysql-enum-generation.md) for its boundaries and measured footprint.

```typescript
import { Pool } from '@neondatabase/serverless';
import { turbineHttp } from 'turbine-orm/serverless';
import { SCHEMA } from './generated/turbine/metadata.js';

const db = turbineHttp(new Pool({ connectionString: process.env.DATABASE_URL }), SCHEMA);
const users = await db.table('users').findMany({ with: { posts: true }, limit: 10 });
```

HTTP drivers cannot hold a cursor or a LISTEN connection, so `findManyStream` and `$listen` are unavailable there; everything else works. Walkthroughs for Neon, Vercel Postgres, Supabase, and Hyperdrive: [turbineorm.dev/serverless](https://turbineorm.dev/serverless).

## Database engines

Postgres is the default and primary target. The same typed API also runs on the engines and transports below, each behind its own subpath export with its driver as an optional peer:

| Engine or transport | Import | Tier |
|---|---|---|
| SQLite, Node's built-in `node:sqlite` (Node ≥ 22.5) | `turbine-orm/sqlite` | Supported |
| SQLite through `better-sqlite3` | `turbine-orm/better-sqlite3` | Supported |
| MySQL 8 (`mysql2`) | `turbine-orm/mysql` | Supported |
| SQL Server (`mssql`) | `turbine-orm/mssql` | Deferred |
| libSQL, local files (`@libsql/client`) | `turbine-orm/libsql` | Deferred |
| Cloudflare D1, inside a Worker | `turbine-orm/d1` | Experimental |
| Neon over WebSockets (`@neondatabase/serverless`) | `turbine-orm/neon-ws` | Experimental |
| Neon over HTTP, `neon()` | `turbine-orm/neon-http` | Experimental |
| PowDB, embedded or networked | `turbine-orm/powdb` | Maintenance |

The tier is the evidence tier from the [engine support matrix](docs/engine-support.md), computed from what CI runs: Supported means typed queries, nested reads, nested writes, transactions, upsert and `createMany` all run against the real engine on every change; Deferred means no further work is planned this cycle. Separately, every API outside PostgreSQL is **Experimental** in the [stability policy](STABILITY.md): the query API is the shared one, but each engine's capability boundaries and factory options may still change in a minor release. PowDB is in maintenance mode: bug and data-safety fixes, no new features.

```bash
npm install turbine-orm                          # SQLite needs nothing else
npm install turbine-orm better-sqlite3           # SQLite through better-sqlite3
npm install turbine-orm mysql2                   # MySQL
npm install turbine-orm mssql                    # SQL Server
npm install turbine-orm @libsql/client           # libSQL, local files
npm install turbine-orm @neondatabase/serverless # Neon, WebSocket or HTTP
npm install turbine-orm @zvndev/powdb-embedded   # PowDB, in-process
npm install -D miniflare@4.20260730.0            # only for the local D1 CLI commands
```

D1 needs no driver: the Worker's binding is the connection.

```typescript
import { turbineSqlite } from 'turbine-orm/sqlite';
import { SCHEMA } from './generated/turbine/metadata.js';

const db = turbineSqlite(':memory:', SCHEMA);
const users = await db.users.findMany({ with: { posts: true }, limit: 10 });
```

`SCHEMA` comes from `turbine generate`. For a SQLite-only project,
`turbine init --engine sqlite` and `turbine generate --engine sqlite` read the
SQLite file (Node 22.12+; [migrations](docs/sqlite-migrations.md) need 24.10+).
**Or describe the schema in code, with no CLI at all.** `defineSchema` is the
same declaration `push` and `migrate` consume, and two pure functions turn it
into the DDL and the runtime metadata, with no database involved:

```typescript
import { defineSchema, schemaDefToMetadata, schemaToSQL } from 'turbine-orm';
import { sqliteDialect, turbineSqlite } from 'turbine-orm/sqlite';

const schema = defineSchema({
  users: {
    id: { type: 'serial', primaryKey: true },
    email: { type: 'text', notNull: true, unique: true },
  },
  posts: {
    id: { type: 'serial', primaryKey: true },
    // "table.column": this is what makes `with: { posts: true }` work below.
    userId: { type: 'integer', notNull: true, references: 'users.id' },
    title: { type: 'text', notNull: true },
  },
});

const db = turbineSqlite(':memory:', schemaDefToMetadata(schema));
for (const stmt of schemaToSQL(schema, { dialect: sqliteDialect })) {
  await db.rawUnsafe(stmt);
}

const users = await db
  .table('users')
  .findMany({ with: { posts: true }, orderBy: { id: 'asc' }, limit: 10 });
```

`schemaToSQL` emits SQLite DDL (including the foreign key and its index) and
`schemaDefToMetadata` derives the `posts` / `users` relations from the same
`references:`, so nested `with` works without a code-generation step. The
accessors are `db.table('users')` rather than `db.users`: the typed property
accessors are what `turbine generate` emits, and this path skips it.

Single-statement nested `with` works on all four SQL engines (`json_agg`, `json_group_array`, `JSON_ARRAYAGG`, `FOR JSON PATH`). Postgres-only features (pgvector, LISTEN/NOTIFY, RLS `sessionContext`) throw a typed `UnsupportedFeatureError` (`TURBINE_E017`) elsewhere instead of degrading silently. The CLI has project commands (`init`, `generate`, migrations, seeds and more) for SQLite, MySQL, SQL Server, local libSQL and local D1, a different subset per engine; Studio, `observe` and `migrate-from-prisma` are Postgres-only. Full capability matrix and per-engine notes: [turbineorm.dev/engines](https://turbineorm.dev/engines).

**Migrating from Prisma?** `turbine migrate-from-prisma` reads your `schema.prisma` and emits a typed mapping; `turbine-orm/prisma-compat` then wraps a TurbineClient in a `PrismaClient`-shaped surface, so `prisma.user.findMany({ include })` keeps working while you port. [Guide](https://turbineorm.dev/migrate-from-prisma). Coming from Drizzle: [the mapping](https://turbineorm.dev/migrate-from-drizzle).

## From scratch, and forkable

Turbine is MIT and has no cloud tier, no paid gateway, and no telemetry. Everything named on this page is in the box.

It is also built to be extended rather than wrapped. All SQL generation routes through a documented `Dialect` contract (identifier quoting, placeholders, result strategy, capability flags, JSON aggregation hooks); the SQLite, MySQL, and SQL Server engines are implementations of that seam, not forks of the core. If you need an engine Turbine does not ship, the seam is where you start: [turbineorm.dev/dialects](https://turbineorm.dev/dialects).

## Comparison

| | **Turbine** | **Prisma** | **Drizzle** | **Kysely** | **MikroORM** |
|---|---|---|---|---|---|
| **Engine / runtime** | No engine binary (`pg` only) | Client + TS/WASM query compiler | No engine | No engine | Kysely as query runner; SQL built by MikroORM (v7) |
| **Runtime deps** | 1 (`pg`) | `@prisma/client` + required driver adapter | 0 | 0 | `@mikro-orm/core` (0 deps) + a driver package |
| **Main bundle (brotli)** | under 157 kB import graph (CI-enforced), `pg` external | ~1.6 MB client (TS/WASM compiler) | ~7 KB core | small | |
| **Studio** | Read-only by default | Full CRUD, cloud-hosted | Full CRUD; [Gateway](https://gateway.drizzle.team/) self-hosted, free | None | AdminJS integration guide (CRUD panel) |
| **Error PII safety** | Keys only by default | Values in messages | Raw pg errors | Raw pg errors | |
| **Migrations** | SQL-first, SHA-256 checksums | DSL-generated, shadow DB | SQL or Drizzle Kit | None | Generated by diffing entities against a snapshot or the database; TS/JS classes |
| **Edge runtime** | One import swap, under 122 kB brotli (CI-enforced) | Driver adapter + WASM compiler | Native | Native | Cloudflare Workers and Deno (v7) |
| **Pipeline batching** | Parse/Bind/Execute protocol | Sequential in txn | Sequential | Manual | `flush()` runs queued changes in one transaction |
| **Typed errors** | `isRetryable` discriminant | Error codes only | None | None | `DriverException` subclasses (`UniqueConstraintViolationException`, ...) |
| **Nested relations** | 1 query, deep type inference | 1 query per relation by default; single-query `relationJoins` is Preview | 1 query, `relations()` re-declaration | Manual (`jsonArrayFrom`) | `populate`; default `balanced`: joins to-one, one query per to-many relation |
| **Index advice** | `turbine doctor`, offline, `--fix` | Optimize retired March 2026 (cloud Query Insights) | None | None | |
| **MCP server for agents** | 12 PostgreSQL / 9 SQLite / 9 MySQL / 8 SQL Server read-only tools, PII-redacted | Official MCP server | `drizzle-kit mcp` | None | |
| **Vector search** | Built-in `distance` / KNN | Preview / raw | Extension API | Manual | |
| **LISTEN/NOTIFY** | `$listen` / `$notify` | None | None | None | |

Competitor columns last checked 2026-08-22, against Prisma 7 and Drizzle 0.45 (the current `latest`; 1.0 is at rc.4). The MikroORM column was checked 2026-10-13 against its 7.2 documentation; a blank cell is one that documentation does not settle. Cells that make a claim about someone else's pricing or licensing carry a link to that vendor's own page, because those are the cells that go stale silently: this table said Drizzle's Gateway was paid, which was true of the old Drizzle Studio subscription and is not true of Gateway, and nothing in the repo would have caught it. Features marked Preview may change; bundle sizes move release to release. The longer version of this argument, including what is not a reason to switch: [turbineorm.dev/why-turbine](https://turbineorm.dev/why-turbine).

## Limitations

Stated so you do not find out three weeks in:

- **Postgres-first.** The other engines are real and tested, but pgvector, LISTEN/NOTIFY, RLS `sessionContext`, full-text `search`, array filters, and `distinct` are Postgres-only and throw `UnsupportedFeatureError` elsewhere. Studio, `observe` and `migrate-from-prisma` are Postgres-only; the other engines have their own subset of CLI commands.
- **Only Postgres streams from a server-side cursor.** SQLite, MySQL and SQL Server read rows from the driver in batches as you iterate. A batch bounds the row count, not bytes, and on SQLite an open stream holds the client's single connection until it finishes.
- **Large nested result sets** are materialized in PostgreSQL memory. For relations with 10K+ rows, put a `limit` in the `with` clause, or stream parents and resolve children per batch.
- **It is younger** than Prisma or Drizzle: fewer Stack Overflow answers, a smaller community. The migration paths in both directions are real, which is the honest mitigation.

## Type mapping

| Postgres | TypeScript | Notes |
|---|---|---|
| `int2`, `int4`, `float4`, `float8` | `number` | |
| `int8` / `bigint` | `number` | Values above `Number.MAX_SAFE_INTEGER` come back as `string` to avoid precision loss; `bigint[]` reads as `string[]` |
| `numeric`, `money` | `string` | Arbitrary precision, kept exact |
| `text`, `varchar`, `uuid`, `citext` | `string` | |
| `timestamptz`, `timestamp`, `date` | `Date` | Zone-less columns read and write as UTC by default (`utcTimestamps`); the full temporal semantics, including `temporalInfinity`, are at [turbineorm.dev/schema](https://turbineorm.dev/schema#zone-less-columns-timestamp-and-date-read-as-utc) |
| `boolean` | `boolean` | |
| `json`, `jsonb` | `unknown` | |
| `bytea` | `Buffer` | |
| `interval`, `point`, `circle` | object | The driver's parsed form, for example `{ x, y }` for a point |
| Array types | `T[]` | |

## Examples

- **[Thread Machine](https://github.com/zvndev/turbine-orm/tree/main/examples/thread-machine/)**: HN clone rendered from a single `findMany`, 4 levels deep, typed through the chain
- **[Streaming CSV](https://github.com/zvndev/turbine-orm/tree/main/examples/streaming-csv/)**: 100K orders to CSV with constant memory
- **[Clickstorm](https://github.com/zvndev/turbine-orm/tree/main/examples/clickstorm/)**: atomic increment vs read-modify-write under 10K concurrent clicks
- Runtime targets: [Next.js](https://github.com/zvndev/turbine-orm/tree/main/examples/nextjs/) · [Neon Edge](https://github.com/zvndev/turbine-orm/tree/main/examples/neon-edge/) · [Vercel Postgres](https://github.com/zvndev/turbine-orm/tree/main/examples/vercel-postgres/) · [Cloudflare Worker](https://github.com/zvndev/turbine-orm/tree/main/examples/cloudflare-worker/) · [Supabase](https://github.com/zvndev/turbine-orm/tree/main/examples/supabase/)

## Requirements

For new deployments use Node.js 24 LTS and PostgreSQL 17 or 18. The compatibility floors below include older releases that no longer receive upstream fixes. Check the [Node.js](https://nodejs.org/en/about/previous-releases) and [PostgreSQL](https://www.postgresql.org/support/versioning/) support schedules when choosing a runtime.

- Node.js ≥ 20 (the SQLite engine needs ≥ 22.5 for `node:sqlite`, and 22.16+ or 24+ for native streaming; SQLite CLI projects need 22.12+, and SQLite migration writes 24.10+)
- PostgreSQL ≥ 14 tested; CI runs the integration suite against PostgreSQL 14, 15, 16, 17, and 18
- ESM and CommonJS both supported
- `@types/node` in `devDependencies` when you typecheck with `skipLibCheck: false`: the `turbine-orm/sqlite` engine and the `turbine-orm/cli` declarations reference Node's own types (`node:sqlite`, `NodeJS`)

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](https://github.com/zvndev/turbine-orm/blob/main/CONTRIBUTING.md) for setup and the PR checklist; participants agree to the [Code of Conduct](https://github.com/zvndev/turbine-orm/blob/main/CODE_OF_CONDUCT.md). The unit suite runs without a database:

```bash
npm install
npm run test:unit
```

Per-release detail lives in the [CHANGELOG](https://github.com/zvndev/turbine-orm/blob/main/CHANGELOG.md) and at [turbineorm.dev/changelog](https://turbineorm.dev/changelog).

## License

MIT
