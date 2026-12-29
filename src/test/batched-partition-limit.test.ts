/**
 * turbine-orm: the batched loader bounds a per-relation `limit` IN THE DATABASE
 *
 * The follow-up query is one flat statement covering every parent
 * (`WHERE fk = ANY($1)`), so a trailing `LIMIT n` would cap the TOTAL rather
 * than the per-parent count. That is true, and it is why the loader used to
 * fetch every matching child and slice each bucket client-side. What it does
 * NOT imply is that no bound can be pushed down: a window function says exactly
 * "at most n rows per key". Measured before the fix, 200 posts with ~505
 * comments each and `with: { comments: { limit: 3 } }`:
 *
 *   strategy   rows over the wire   kept   peak heap
 *   join                      200    600     +0.5 MB
 *   batched               101,000    600    +52.9 MB
 *
 * and this is reachable without opting in: `'auto'` (the default since 0.41)
 * routes a relation to the batched loader whenever its probe column is provably
 * unindexed.
 *
 * WHAT THE REWRITE IS NOT ALLOWED TO DO is change WHICH rows come back, and
 * that is what decides when it may be emitted at all. The join plan takes the
 * limit with one `ORDER BY … LIMIT n` per parent and this takes it with a rank
 * over one flat result; where the ordering leaves TIES, neither plan's choice
 * of tied rows is forced, and measured on real PostgreSQL the two picked
 * differently (5 parents, 32 children, ties and NULLs on the sort column). So
 * the wrapper is emitted only when the relation's `orderBy` covers a NOT NULL
 * unique key of the target, which makes "the n smallest keys per parent" one
 * set in one order; every other shape keeps the client-side slice it always
 * had. These tests pin both halves of that rule.
 *
 * These tests are build-shape tests over a fake pool: they assert the emitted
 * follow-up SQL, that it stays a bound `$n` parameter, that the window's rank
 * column never reaches the caller, that engines without the dialect hook keep
 * the client-side slice, and that the unlimited path (where batched BEATS join,
 * 83 ms to 631 ms on the same data) is untouched. The live join-vs-batched
 * comparison is in batched-partition-limit.integration.test.ts.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type Dialect, postgresDialect } from '../dialect.js';
import { QueryInterface } from '../query/index.js';
import { pageTiebreakOrderBy } from '../query/relation-names.js';
import type { RelationDef, SchemaMetadata, TableMetadata } from '../schema.js';
import { sqliteDialect } from '../sqlite.js';
import { mockTable } from './helpers.js';

/**
 * The child table, carrying one column of every kind the eligibility rule has
 * to tell apart: the primary key, a plain non-unique sort column, a NOT NULL
 * unique column (a total order on its own), and a NULLABLE unique column (NOT a
 * total order: Postgres lets a UNIQUE constraint hold any number of NULLs, and
 * a sort ties them all with each other).
 */
function postsTable(): TableMetadata {
  const meta = mockTable('posts', [
    { name: 'id', field: 'id' },
    { name: 'user_id', field: 'userId' },
    { name: 'title', field: 'title', pgType: 'text' },
    { name: 'rank', field: 'rank', pgType: 'int4' },
    { name: 'slug', field: 'slug', pgType: 'text' },
    { name: 'nickname', field: 'nickname', pgType: 'text' },
  ]);
  meta.uniqueColumns = [['id'], ['slug'], ['nickname']];
  meta.columns.find((c) => c.name === 'nickname')!.nullable = true;
  meta.relations.comments = {
    type: 'hasMany',
    name: 'comments',
    from: 'posts',
    to: 'comments',
    foreignKey: 'post_id',
    referenceKey: 'id',
  };
  return meta;
}

function schema(): SchemaMetadata {
  const rel = (r: RelationDef): RelationDef => r;
  return {
    enums: {},
    tables: {
      users: mockTable(
        'users',
        [
          { name: 'id', field: 'id' },
          { name: 'name', field: 'name', pgType: 'text' },
        ],
        {
          posts: rel({
            name: 'posts',
            type: 'hasMany',
            from: 'users',
            to: 'posts',
            foreignKey: 'user_id',
            referenceKey: 'id',
          }),
          profile: rel({
            name: 'profile',
            type: 'hasOne',
            from: 'users',
            to: 'profiles',
            foreignKey: 'user_id',
            referenceKey: 'id',
          }),
        },
      ),
      posts: postsTable(),
      comments: mockTable('comments', [
        { name: 'id', field: 'id' },
        { name: 'post_id', field: 'postId' },
      ]),
      profiles: mockTable('profiles', [
        { name: 'id', field: 'id' },
        { name: 'user_id', field: 'userId' },
        { name: 'bio', field: 'bio', pgType: 'text' },
      ]),
    },
  };
}

const CANNED: Record<string, Record<string, unknown>[]> = {
  users: [
    { id: 1, name: 'alice' },
    { id: 2, name: 'bob' },
  ],
  posts: [
    { id: 10, user_id: 1, title: 'p1', rank: 1, slug: 's1', nickname: 'n1' },
    { id: 11, user_id: 1, title: 'p2', rank: 2, slug: 's2', nickname: 'n2' },
    { id: 12, user_id: 2, title: 'p3', rank: 3, slug: 's3', nickname: 'n3' },
  ],
  profiles: [{ id: 20, user_id: 1, bio: 'hi' }],
};

function makeFakePool(rowsByTable: Record<string, Record<string, unknown>[]> = CANNED) {
  const calls: { sql: string; params: unknown[]; name?: string }[] = [];
  const pool = {
    // Both call shapes: `query(text, values)` unprepared, and the single
    // QueryConfig `{ name, text, values }` the prepared path uses. The NAME is
    // what decides whether a statement accumulates on the server, so a test
    // about naming has to see the object form rather than a stringified one.
    query: async (arg: string | { name?: string; text: string; values?: unknown[] }, values?: unknown[]) => {
      const sql = typeof arg === 'string' ? arg : arg.text;
      const params = (typeof arg === 'string' ? values : arg.values) ?? [];
      calls.push({ sql, params, name: typeof arg === 'string' ? undefined : arg.name });
      // Match the INNERMOST FROM so the window wrapper still resolves to the
      // child table (the wrapper's own FROM is a derived table).
      const matches = [...sql.matchAll(/FROM "(\w+)"/g)];
      const table = matches[matches.length - 1]?.[1];
      const rows = (table && rowsByTable[table]) || [];
      return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
    },
  };
  // biome-ignore lint/suspicious/noExplicitAny: minimal pg pool shim for tests
  return { pool: pool as any, calls };
}

function usersQi(pool: unknown, dialect?: Dialect) {
  return new QueryInterface<Record<string, unknown>>(
    // biome-ignore lint/suspicious/noExplicitAny: fake pool
    pool as any,
    'users',
    schema(),
    [],
    { preparedStatements: false, warnOnUnlimited: false, relationLoadStrategy: 'batched', dialect },
  );
}

const postsFollowUp = (calls: { sql: string; params: unknown[]; name?: string }[]) =>
  calls.find((c) => /FROM "posts"/.test(c.sql) && !/^SELECT "users"/.test(c.sql))!;

describe('batched loader: per-parent limit pushdown (PostgreSQL)', () => {
  it('emits ROW_NUMBER partitioned by the correlation column, bounded by a $n param', async () => {
    const { pool, calls } = makeFakePool();
    await usersQi(pool).findMany({ with: { posts: { limit: 2, orderBy: { id: 'asc' } } } } as never);
    const followUp = postsFollowUp(calls);
    assert.match(followUp.sql, /ROW_NUMBER\(\) OVER \(PARTITION BY "turbine_pl_src"\."user_id" ORDER BY/);
    assert.match(followUp.sql, /"turbine_pl_rank"\."__turbine_rn" <= \$\d+/);
    // The bound is a BOUND VALUE, never interpolated into the text.
    assert.doesNotMatch(followUp.sql, /<= 2\b/);
    assert.equal(followUp.params[followUp.params.length - 1], 2);
  });

  it('binds both rank bounds and never skips twice on the returned page', async () => {
    const { pool, calls } = makeFakePool({
      ...CANNED,
      posts: [{ ...CANNED.posts![1], __turbine_rn: '1001' }],
    });
    const rows = await usersQi(pool).findMany({
      with: { posts: { where: { title: 'p2' }, skip: 1000, take: 2, with: { comments: true } } },
    } as never);
    const sql = postsFollowUp(calls);
    assert.match(sql.sql, /"__turbine_rn" <= \$3 AND "turbine_pl_rank"\."__turbine_rn" > \$4/);
    assert.deepEqual(sql.params.slice(-2), [1002, 1000]);
    assert.deepEqual(rows[0]!.posts, [
      { id: 11, userId: 1, title: 'p2', rank: 2, slug: 's2', nickname: 'n2', comments: [] },
    ]);
    assert.deepEqual(calls.find((c) => c.sql.includes('FROM "comments"'))?.params, [[11]]);
  });

  it('keeps the client offset for custom wrappers that implement only the upper bound', async () => {
    const { pool, calls } = makeFakePool();
    const custom: Dialect = {
      ...postgresDialect,
      buildPartitionLimit(input) {
        assert.equal(input.offsetPlaceholder, undefined);
        return postgresDialect.buildPartitionLimit!(input);
      },
    };
    const rows = await usersQi(pool, custom).findMany({ with: { posts: { skip: 1, take: 1 } } } as never);
    assert.deepEqual(postsFollowUp(calls).params, [[1, 2], 2]);
    assert.deepEqual(
      (rows[0]!.posts as { id: number }[]).map((p) => p.id),
      [11],
    );
    assert.deepEqual(rows[1]!.posts, []);
  });

  it('compiles an empty page for validation without fetching children or grandchildren', async () => {
    const { pool, calls } = makeFakePool();
    const qi = usersQi(pool, sqliteDialect);
    const rows = await qi.findMany({ with: { posts: { take: 0, with: { comments: true } } } } as never);
    assert.deepEqual(
      rows.map((r) => r.posts),
      [[], []],
    );
    assert.equal(calls.length, 1);
    await assert.rejects(qi.findMany({ with: { posts: { take: 0, with: { missing: true } } } } as never), /missing/);
  });

  it('pages before loading descendants on dialects without a window wrapper', async () => {
    const { pool, calls } = makeFakePool();
    await usersQi(pool, sqliteDialect).findMany({
      with: { posts: { take: 1, skip: 1, with: { comments: true } } },
    } as never);
    assert.deepEqual(calls.find((c) => c.sql.includes('FROM "comments"'))?.params, ['[11]']);
  });

  it("mirrors the relation's orderBy into the window AND the outer result", async () => {
    const { pool, calls } = makeFakePool();
    await usersQi(pool).findMany({
      with: { posts: { limit: 2, orderBy: [{ rank: 'desc' }, { id: 'asc' }] } },
    } as never);
    const followUp = postsFollowUp(calls);
    assert.match(
      followUp.sql,
      /PARTITION BY "turbine_pl_src"\."user_id" ORDER BY "turbine_pl_src"\."rank" DESC, "turbine_pl_src"\."id" ASC\)/,
    );
    // Without the outer ORDER BY the relation array would come back in whatever
    // order the rank filter emitted, since the loader buckets in result order.
    assert.match(followUp.sql, /ORDER BY "turbine_pl_rank"\."rank" DESC, "turbine_pl_rank"\."id" ASC$/);
  });

  it('carries an explicit nulls placement into the window', async () => {
    const { pool, calls } = makeFakePool();
    await usersQi(pool).findMany({
      with: { posts: { limit: 1, orderBy: [{ rank: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }] } },
    } as never);
    assert.match(postsFollowUp(calls).sql, /ORDER BY "turbine_pl_src"\."rank" ASC NULLS FIRST, /);
  });

  it('never leaks the rank column into the returned entities', async () => {
    const { pool } = makeFakePool();
    const rows = (await usersQi(pool).findMany({
      with: { posts: { limit: 2, orderBy: { id: 'asc' } } },
    } as never)) as Record<string, unknown>[];
    const posts = rows[0]!.posts as Record<string, unknown>[];
    assert.ok(posts.length > 0);
    for (const post of posts) {
      assert.equal('__turbine_rn' in post, false);
      assert.equal('__turbineRn' in post, false);
    }
    // ...and the shape is otherwise the ordinary one.
    assert.deepEqual(Object.keys(posts[0]!), ['id', 'userId', 'title', 'rank', 'slug', 'nickname']);
  });

  it('projects an orderBy column the caller excluded, then strips it again', async () => {
    // The window reads the order column out of the derived table, so it has to
    // be projected; like the correlation keys, it must not survive into output.
    const { pool, calls } = makeFakePool();
    const rows = (await usersQi(pool).findMany({
      with: { posts: { limit: 1, orderBy: [{ rank: 'asc' }, { id: 'asc' }], select: { title: true } } },
    } as never)) as Record<string, unknown>[];
    assert.match(postsFollowUp(calls).sql, /"posts"\."rank"/);
    const post = (rows[0]!.posts as Record<string, unknown>[])[0]!;
    // The fake pool ignores `select`, so `id` is a fixture artifact (same
    // caveat as batched-loader.test.ts); the guarantee under test is that the
    // force-added order column and stitch key are gone.
    assert.equal('rank' in post, false);
    assert.equal('userId' in post, false);
    assert.equal(post.title, 'p1');
  });

  it('leaves the UNLIMITED path byte-identical (no wrapper, no extra param)', async () => {
    const { pool, calls } = makeFakePool();
    await usersQi(pool).findMany({ with: { posts: true } } as never);
    const followUp = postsFollowUp(calls);
    assert.doesNotMatch(followUp.sql, /ROW_NUMBER/);
    assert.equal(followUp.sql, 'SELECT "posts".* FROM "posts" WHERE "user_id" = ANY($1)');
  });

  it('does not wrap a to-one relation (limit is meaningless there)', async () => {
    const { pool, calls } = makeFakePool();
    await usersQi(pool).findMany({ with: { profile: { limit: 3 } } } as never);
    const followUp = calls.find((c) => /FROM "profiles"/.test(c.sql))!;
    assert.doesNotMatch(followUp.sql, /ROW_NUMBER/);
  });

  it('falls back to the client-side slice for an orderBy shape it cannot re-emit', async () => {
    // A JSON-path ordering compiles to an expression with its own bound param;
    // the loader will not reconstruct it, so the whole relation keeps the old
    // behaviour rather than emitting a window ordered differently.
    const { pool, calls } = makeFakePool();
    await usersQi(pool).findMany({
      with: { posts: { limit: 1, orderBy: { title: { path: ['a'], sort: 'asc' } } } },
    } as never);
    assert.doesNotMatch(postsFollowUp(calls).sql, /ROW_NUMBER/);
  });

  it('still applies the client-side slice, so the bound holds either way', async () => {
    // The fake pool ignores the window (it returns every canned row), which is
    // exactly the situation on an engine with no pushdown: the slice is what
    // enforces the limit there, and it must not have been removed.
    const { pool } = makeFakePool();
    const rows = (await usersQi(pool).findMany({
      with: { posts: { limit: 1, orderBy: { id: 'asc' } } },
    } as never)) as Record<string, unknown>[];
    assert.equal((rows[0]!.posts as unknown[]).length, 1);
  });
});

describe('batched loader: a paged relation is totally ordered before either plan reads it', () => {
  /** The `posts` follow-up's SQL for this query on the batched plan. */
  async function followUpSql(args: Record<string, unknown>): Promise<string> {
    const { pool, calls } = makeFakePool();
    await usersQi(pool).findMany(args as never);
    return postsFollowUp(calls).sql;
  }
  /** The top-level statement the JOIN plan sends for this query. */
  async function joinSql(args: Record<string, unknown>): Promise<string> {
    const { pool, calls } = makeFakePool();
    const qi = new QueryInterface<Record<string, unknown>>(
      // biome-ignore lint/suspicious/noExplicitAny: fake pool
      pool as any,
      'users',
      schema(),
      [],
      { preparedStatements: false, warnOnUnlimited: false, relationLoadStrategy: 'join' },
    );
    await qi.findMany(args as never);
    return calls[0]!.sql;
  }
  const WINDOW = /PARTITION BY "turbine_pl_src"\."user_id" ORDER BY ([^)]*)\)/;
  const windowOrder = async (args: Record<string, unknown>) => WINDOW.exec(await followUpSql(args))?.[1];

  it('a relation with no orderBy is paged by the primary key, and pushed down', async () => {
    // Without a tiebreaker "the first 2" is not a defined set: the join plan
    // and the batched loader each kept their own rows (measured on
    // PostgreSQL 16, different children for every one of 5 parents), so the
    // loader used to fetch every child and slice. Ordering both plans by the
    // primary key makes it one set, which the window can then bound.
    assert.equal(await windowOrder({ with: { posts: { limit: 2 } } }), '"turbine_pl_src"."id" ASC');
  });

  it('an ordering that can leave ties gets the primary key appended', async () => {
    // `rank` is neither the primary key nor unique.
    assert.equal(
      await windowOrder({ with: { posts: { limit: 2, orderBy: { rank: 'desc' } } } }),
      '"turbine_pl_src"."rank" DESC, "turbine_pl_src"."id" ASC',
    );
  });

  it('a NULLABLE unique column ties its NULL rows, so it gets the primary key too', async () => {
    assert.equal(
      await windowOrder({ with: { posts: { limit: 2, orderBy: { nickname: 'asc' } } } }),
      '"turbine_pl_src"."nickname" ASC, "turbine_pl_src"."id" ASC',
    );
  });

  it('an order that is already total is left exactly as written', async () => {
    assert.equal(
      await windowOrder({ with: { posts: { limit: 2, orderBy: { slug: 'asc' } } } }),
      '"turbine_pl_src"."slug" ASC',
    );
    assert.equal(
      await windowOrder({ with: { posts: { limit: 2, orderBy: [{ nickname: 'asc' }, { slug: 'desc' }] } } }),
      '"turbine_pl_src"."nickname" ASC, "turbine_pl_src"."slug" DESC',
    );
  });

  it('reads a direction in any case, as the builder does', async () => {
    const expected = '"turbine_pl_src"."rank" DESC, "turbine_pl_src"."id" ASC';
    assert.equal(await windowOrder({ with: { posts: { limit: 2, orderBy: { rank: 'DESC' } } } }), expected);
    assert.equal(await windowOrder({ with: { posts: { limit: 2, orderBy: { rank: { sort: 'DESC' } } } } }), expected);
    // An uppercase term on the key is the key: nothing is appended twice.
    assert.equal(pageTiebreakOrderBy(postsTable(), { id: 'DESC' }), undefined);
    assert.equal(
      await windowOrder({ with: { posts: { limit: 2, orderBy: { slug: 'DESC' } } } }),
      '"turbine_pl_src"."slug" DESC',
    );
  });

  it('an array of empty objects is no order, so it is paged by the primary key like {} and []', async () => {
    for (const orderBy of [[{}], {}, []]) {
      assert.equal(
        await windowOrder({ with: { posts: { limit: 2, orderBy } } }),
        '"turbine_pl_src"."id" ASC',
        JSON.stringify(orderBy),
      );
    }
  });

  it('the join plan reads the same tiebreaker, so both plans page the same rows', async () => {
    const sql = await joinSql({ with: { posts: { limit: 2, orderBy: { rank: 'desc' } } } });
    assert.match(sql, /ORDER BY "?t\d+"?\."rank" DESC, "?t\d+"?\."id" ASC/);
  });

  it('an unlimited relation is left unordered, so its SQL is unchanged', async () => {
    const sql = await followUpSql({ with: { posts: { orderBy: { rank: 'desc' } } } });
    assert.doesNotMatch(sql, /ROW_NUMBER/);
    assert.doesNotMatch(sql, /"id" ASC/);
  });

  it('declines when a child column is spelled like the wrapper rank alias', async () => {
    // The wrapper projects its own `__turbine_rn` beside the child's, and the
    // outer `WHERE … <= $n` then references an ambiguous name: verified live,
    // Postgres 42702, with no Turbine framing on a query the join plan serves
    // fine. The relation keeps the client-side slice instead.
    const s = schema();
    const posts = s.tables.posts!;
    posts.allColumns.push('__turbine_rn');
    posts.columnMap.turbineRn = '__turbine_rn';
    posts.reverseColumnMap.__turbine_rn = 'turbineRn';
    const { pool, calls } = makeFakePool();
    const qi = new QueryInterface<Record<string, unknown>>(
      // biome-ignore lint/suspicious/noExplicitAny: fake pool
      pool as any,
      'users',
      s,
      [],
      { preparedStatements: false, warnOnUnlimited: false, relationLoadStrategy: 'batched' },
    );
    await qi.findMany({ with: { posts: { limit: 2, orderBy: { id: 'asc' } } } } as never);
    assert.doesNotMatch(postsFollowUp(calls).sql, /ROW_NUMBER/);
  });
});

describe('batched loader: the window ORDER BY is the statement it wraps', () => {
  it('dedupes repeated sort keys exactly as the inner statement does', async () => {
    // The follow-up is compiled as a top-level findMany on the child table, so
    // its own orderBy is deduped (filters.ts `dedupeOrderEntries`). Reading the
    // RAW args here made the wrapper rank by a DIFFERENT expression than the
    // statement it wraps, and, because a wrapper is named after its own text,
    // it minted one un-reclaimable server-side prepared statement per spelling:
    // measured on PostgreSQL 16, 25 requests that were semantically one sort
    // key left 26 named statements on one connection (25 of them wrappers).
    // With the dedupe they leave 2, and 1 wrapper.
    const { pool, calls } = makeFakePool();
    await usersQi(pool).findMany({
      with: { posts: { limit: 2, orderBy: [{ rank: 'asc' }, { rank: 'desc' }, { id: 'asc' }] } },
    } as never);
    const followUp = postsFollowUp(calls);
    assert.match(
      followUp.sql,
      /PARTITION BY "turbine_pl_src"\."user_id" ORDER BY "turbine_pl_src"\."rank" ASC, "turbine_pl_src"\."id" ASC\)/,
    );
    // The inner statement carries the same two terms; the wrapper must not add
    // a third the sort below it never applied.
    assert.doesNotMatch(followUp.sql, /"rank" DESC/);
  });

  it('inherits the unnamed verdict of a statement past the named-sort cap', async () => {
    // Four distinct sort keys is past MAX_NAMED_ORDER_KEYS, so the inner
    // statement is sent unnamed; the wrapper is named after its own text and
    // would otherwise re-name what the cap just refused to name. Verified live:
    // 16 four-key permutations left 0 named wrappers.
    const { pool, calls } = makeFakePool();
    const qi = new QueryInterface<Record<string, unknown>>(
      // biome-ignore lint/suspicious/noExplicitAny: fake pool
      pool as any,
      'users',
      schema(),
      [],
      { preparedStatements: true, warnOnUnlimited: false, relationLoadStrategy: 'batched' },
    );
    await qi.findMany({
      with: {
        posts: { limit: 2, orderBy: [{ rank: 'asc' }, { title: 'asc' }, { slug: 'asc' }, { id: 'asc' }] },
      },
    } as never);
    const followUp = postsFollowUp(calls);
    assert.match(followUp.sql, /ROW_NUMBER/);
    assert.equal(followUp.name, undefined, 'a wrapper over an unnamed statement must stay unnamed');
  });

  it('names the wrapper when the statement it wraps is named', async () => {
    // The counterpart, so the test above cannot pass by the pushdown being off.
    const { pool, calls } = makeFakePool();
    const qi = new QueryInterface<Record<string, unknown>>(
      // biome-ignore lint/suspicious/noExplicitAny: fake pool
      pool as any,
      'users',
      schema(),
      [],
      { preparedStatements: true, warnOnUnlimited: false, relationLoadStrategy: 'batched' },
    );
    await qi.findMany({ with: { posts: { limit: 2, orderBy: [{ rank: 'asc' }, { id: 'asc' }] } } } as never);
    const followUp = postsFollowUp(calls);
    assert.match(followUp.sql, /ROW_NUMBER/);
    assert.equal(typeof followUp.name, 'string');
  });
});

describe('batched loader: engines without the dialect hook', () => {
  it('sqlite emits no window wrapper and keeps the client-side slice', async () => {
    const { pool, calls } = makeFakePool();
    const rows = (await usersQi(pool, sqliteDialect).findMany({
      with: { posts: { limit: 1 } },
    } as never)) as Record<string, unknown>[];
    const followUp = calls.find((c) => /FROM "posts"/.test(c.sql) && !/^SELECT "users"/.test(c.sql))!;
    assert.doesNotMatch(followUp.sql, /ROW_NUMBER/);
    assert.equal((rows[0]!.posts as unknown[]).length, 1);
  });
});

describe('pageTiebreakOrderBy', () => {
  it('keeps a term that is not a plain column and still appends the key', () => {
    assert.deepEqual(pageTiebreakOrderBy(postsTable(), { comments: { _count: 'desc' } }), [
      { comments: { _count: 'desc' } },
      { id: 'asc' },
    ]);
    assert.deepEqual(pageTiebreakOrderBy(postsTable(), [{ meta: { path: ['a'], direction: 'desc' } }]), [
      { meta: { path: ['a'], direction: 'desc' } },
      { id: 'asc' },
    ]);
  });

  it('reads any object with `sort` as a sort on its column, as the builder does, so the key is never doubled', () => {
    // SQL Server refuses a column listed twice in ORDER BY (error 169).
    assert.equal(pageTiebreakOrderBy(postsTable(), { id: { sort: 'asc', path: ['a'] } }), undefined);
    assert.deepEqual(pageTiebreakOrderBy(postsTable(), { rank: { sort: 'desc', extra: 1 } }), [
      { rank: { sort: 'desc', extra: 1 } },
      { id: 'asc' },
    ]);
  });

  it('leaves a vector distance alone, since a second key defeats the nearest-neighbour index scan', () => {
    const orderBy = { embedding: { distance: { to: [1, 2], metric: 'cosine' } } };
    assert.equal(pageTiebreakOrderBy(postsTable(), orderBy), undefined);
  });

  it('uses a NOT NULL unique key when the table has no primary key', () => {
    const meta = postsTable();
    meta.primaryKey = [];
    meta.uniqueColumns = [['nickname'], ['slug']];
    assert.deepEqual(pageTiebreakOrderBy(meta, { rank: 'desc' }), [{ rank: 'desc' }, { slug: 'asc' }]);
    meta.uniqueColumns = [['nickname']];
    assert.equal(pageTiebreakOrderBy(meta, { rank: 'desc' }), undefined);
  });

  it('drops an array element that is not an object, as the builder does, and still appends the key', () => {
    // `[sortTerm, cond && { ... }]` with `cond` false: the builder ignores the `false`.
    assert.deepEqual(pageTiebreakOrderBy(postsTable(), [{ rank: 'desc' }, false]), [{ rank: 'desc' }, { id: 'asc' }]);
    assert.deepEqual(pageTiebreakOrderBy(postsTable(), [{ rank: 'desc' }, null]), [{ rank: 'desc' }, { id: 'asc' }]);
  });

  it('passes over a key with a column PowDB cannot order (an enum, a numeric), since the order is shared', () => {
    const numericPk = postsTable();
    numericPk.columns.find((c) => c.name === 'id')!.pgType = 'numeric';
    assert.deepEqual(pageTiebreakOrderBy(numericPk, { rank: 'desc' }), [{ rank: 'desc' }, { slug: 'asc' }]);
    const enumPk = postsTable();
    enumPk.columns.find((c) => c.name === 'id')!.pgType = 'post_kind';
    assert.deepEqual(pageTiebreakOrderBy(enumPk, { rank: 'desc' }, { post_kind: ['a', 'b'] }), [
      { rank: 'desc' },
      { slug: 'asc' },
    ]);
    // Without the enum declared, the same type name is an ordinary column.
    assert.deepEqual(pageTiebreakOrderBy(enumPk, { rank: 'desc' }), [{ rank: 'desc' }, { id: 'asc' }]);
  });

  it('leaves a shape the builder refuses for the builder to refuse', () => {
    assert.equal(pageTiebreakOrderBy(postsTable(), 'asc'), undefined);
    assert.equal(pageTiebreakOrderBy(postsTable(), { titel: 'asc' }), undefined);
  });
});
