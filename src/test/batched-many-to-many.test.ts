import assert from 'node:assert/strict';
import { it } from 'node:test';
import { TurbineClient } from '../client.js';
import { MysqlPool, mysqlDialect } from '../mysql.js';
import { loadRelationsBatched, type RelationLoadContext } from '../query/batched-loader.js';
import { introspectSqliteDatabase, turbineSqlite } from '../sqlite.js';
import { mockTable, skipGate } from './helpers.js';
import { closeSqliteAfter } from './sqlite-fixture-lifetime.js';

const native = process.getBuiltinModule?.('node:sqlite') as typeof import('node:sqlite') | undefined;
const sqlite = skipGate(!native, 'requires node:sqlite (Node >= 22.5)');

// Leave post_id unindexed so auto chooses the same path. The highest key
// lands alone in the second chunk, but belongs at the front of both pages.
for (const strategy of ['batched', 'auto'] as const) {
  sqlite.it(`many-to-many: ${strategy} uses one database order across 32,001 keys`, async (t) => {
    const db = closeSqliteAfter(new native!.DatabaseSync(':memory:'));
    db.exec(`
      CREATE TABLE post(id INTEGER PRIMARY KEY);
      CREATE TABLE tag(id INTEGER PRIMARY KEY, label TEXT COLLATE NOCASE);
      CREATE TABLE post_tag(post_id INTEGER NOT NULL REFERENCES post(id),
        tag_id INTEGER NOT NULL REFERENCES tag(id), PRIMARY KEY(tag_id, post_id));
      INSERT INTO post VALUES (1), (2), (3);
      WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<32001)
        INSERT INTO tag SELECT n, CASE n WHEN 1 THEN NULL WHEN 32001 THEN 'a' ELSE 'Z' END FROM ids;
      INSERT INTO post_tag SELECT 1, id FROM tag ORDER BY id;
      INSERT INTO post_tag VALUES (2, 1), (2, 32001);
    `);
    const schema = introspectSqliteDatabase(db);
    assert.equal(schema.tables.post!.relations.tag!.type, 'manyToMany');
    const client = turbineSqlite(db, schema, { diagnostics: { advice: false }, warnOnUnlimited: false });
    t.after(() => client.disconnect());
    const post = client.table('post');
    const statements: string[] = [];
    const prepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      statements.push(sql);
      return prepare(sql);
    };
    const args = { orderBy: { id: 'asc' }, with: { tag: { orderBy: { id: 'desc' }, limit: 3 } } } as const;
    const join = await post.findMany({ ...args, relationLoadStrategy: 'join' });
    assert.deepEqual(
      (join[0]!.tag as { id: number }[]).map((r) => r.id),
      [32001, 32000, 31999],
    );
    statements.length = 0;
    const rows = await post.findMany({ ...args, relationLoadStrategy: strategy });
    assert.deepEqual(rows, join);
    assert.equal(statements.filter((sql) => sql.includes('FROM "tag"')).length, 1);
    assert.ok(statements.some((sql) => sql.includes('FROM "post_tag"') && sql.includes('AS "s"')));

    const collated = await post.findMany({
      relationLoadStrategy: strategy,
      orderBy: { id: 'asc' },
      with: { tag: { orderBy: [{ label: 'asc' }, { id: 'desc' }], offset: 1, limit: 2, select: { label: true } } },
    });
    assert.deepEqual(collated, [
      { id: 1, tag: [{ label: 'a' }, { label: 'Z' }] },
      { id: 2, tag: [{ label: 'a' }] },
      { id: 3, tag: [] },
    ]);
    if (strategy === 'batched') {
      const ordered = await post.findMany({
        relationLoadStrategy: strategy,
        orderBy: { id: 'asc' },
        with: { tag: { orderBy: { id: 'desc' } } },
      });
      const tags = ordered[0]!.tag as { id: number }[];
      assert.equal(tags.length, 32001);
      assert.equal(tags[0]!.id, 32001);
      assert.equal(tags.at(-1)!.id, 1);
      statements.length = 0;
      const all = await post.findMany({ relationLoadStrategy: strategy, with: { tag: true }, orderBy: { id: 'asc' } });
      assert.equal((all[0]!.tag as unknown[]).length, 32001);
      assert.equal(statements.filter((sql) => sql.includes('FROM "tag"')).length, 2, 'unordered reads stay chunked');
    }
  });
}

sqlite.it('MySQL keeps a single parent ordered past the expanded placeholder ceiling', async (t) => {
  const db = closeSqliteAfter(new native!.DatabaseSync(':memory:'));
  db.exec(`
    CREATE TABLE post(id INTEGER PRIMARY KEY);
    CREATE TABLE tag(id INTEGER PRIMARY KEY);
    CREATE TABLE post_tag(post_id INTEGER NOT NULL REFERENCES post(id),
      tag_id INTEGER NOT NULL REFERENCES tag(id), PRIMARY KEY(post_id, tag_id));
    INSERT INTO post VALUES (7), (8);
    WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<65536)
      INSERT INTO tag SELECT n FROM ids;
    INSERT INTO post_tag SELECT 7, id FROM tag ORDER BY id;
    INSERT INTO post_tag VALUES (8, 3), (8, 65536);
  `);
  // Run the real MySQL compiler and list expansion. These flat SELECTs also
  // run on SQLite, including the backticks and named :pN bindings.
  const sizes: number[] = [];
  const run = async (sql: string, values?: unknown): Promise<[unknown, unknown]> => {
    if (sql.includes('FROM `tag`')) {
      const count = Object.keys(values as object).length;
      assert.ok(count <= 4, `expanded the target keys into ${count} placeholders`);
      sizes.push(count);
    }
    return [db.prepare(sql).all((values ?? {}) as Record<string, number>), []];
  };
  const pool = new MysqlPool({
    query: run,
    execute: run,
    getConnection: async () => ({ query: run, execute: run, release() {} }),
    async end() {},
  });
  // A dialect implementing the same expanding hooks before the flag was
  // introduced must not receive a 65,536-element bound list either.
  const { expandsInLists: _flag, ...legacy } = mysqlDialect;
  for (const dialect of [mysqlDialect, legacy]) {
    sizes.length = 0;
    const client = new TurbineClient(
      { pool, dialect, preparedStatements: false, globalFilters: { tag: { id: { gt: 3 } } } },
      introspectSqliteDatabase(db),
    );
    t.after(() => client.disconnect());
    const rows = await client.table('post').findMany({
      relationLoadStrategy: 'batched',
      orderBy: { id: 'asc' },
      limit: 2,
      with: { tag: { where: { id: { not: 65535 } }, orderBy: { id: 'desc' }, limit: 2 } },
    });
    assert.deepEqual(rows, [
      { id: 7, tag: [{ id: 65536 }, { id: 65534 }] },
      { id: 8, tag: [{ id: 65536 }] },
    ]);
    assert.deepEqual(sizes, [4], 'two parent keys plus both filters');
  }
});

// Count reads of the parsed PK, not elapsed time or the query compiler's work.
function fixture(links: { s: number; t: number }[], ids: number[]) {
  const pk = [{ name: 'id', field: 'id' }];
  const post = mockTable('post', pk, {
    tag: {
      name: 'tag',
      type: 'manyToMany',
      from: 'post',
      to: 'tag',
      referenceKey: 'id',
      foreignKey: 'id',
      through: { table: 'post_tag', sourceKey: 'post_id', targetKey: 'tag_id' },
    },
  });
  const tag = mockTable('tag', pk, {
    notes: { name: 'notes', type: 'hasMany', from: 'tag', to: 'note', referenceKey: 'id', foreignKey: 'tag_id' },
  });
  const note = mockTable('note', [{ name: 'tag_id', field: 'tagId' }]);
  let reads = 0;
  const targets = ids.map((id) => ({
    get id() {
      reads++;
      return id;
    },
  }));
  const calls: Record<string, unknown[][]> = { tag: [], note: [] };
  const ctx: RelationLoadContext = {
    parentMeta: post,
    schema: { tables: { post, tag, note }, enums: {} },
    quote: (name) => `"${name}"`,
    buildInClause: (expr, ref) => `${expr} = ANY(${ref})`,
    inClauseParam: (values) => values,
    paramPlaceholder: (index) => `$${index}`,
    makeChild: (table) => ({
      buildFindMany: ({ where }) => ({
        sql: table,
        params: [(where as Record<string, { in: unknown[] }>)[table === 'tag' ? 'id' : 'tagId']!.in],
        transform: (result) => result.rows,
      }),
    }),
    exec: async (sql, [keys]) => {
      if (sql.startsWith('SELECT')) return { rows: links, rowCount: links.length };
      calls[sql]!.push(keys as unknown[]);
      const rows = sql === 'tag' ? targets : [];
      return { rows, rowCount: rows.length };
    },
  };
  return { ctx, calls, reads: () => reads };
}

it('sparse stitching visits each target a bounded number of times, including shared and duplicate links', async () => {
  const ids = Array.from({ length: 200 }, (_, i) => i + 1);
  const links = ids.map((s) => ({ s, t: s }));
  links.push({ s: 2, t: 1 }, { s: 2, t: 1 });
  const { ctx, reads } = fixture(links, ids);
  const parents = ids.map((id) => ({ id, tag: [] as { id: number }[] }));
  await loadRelationsBatched(ctx, parents, { tag: true });
  assert.ok(reads() > 0 && reads() <= ids.length * 3, `read target keys ${reads()} times`);
  assert.deepEqual(
    parents[1]!.tag.map((row) => row.id),
    [1, 2],
  );
  assert.equal(parents[1]!.tag[0], parents[0]!.tag[0]);
  assert.equal(parents.at(-1)!.tag[0]!.id, 200);
});

it('expanded IN lists share a retained target across disjoint parent chunks', async () => {
  const { ctx } = fixture([], []);
  ctx.expandsInLists = true;
  const sizes: number[] = [];
  ctx.exec = async (sql, [keys]) => {
    if (sql === 'tag') return { rows: [{ id: 42 }], rowCount: 1 };
    const sources = keys as number[];
    sizes.push(sources.length);
    return { rows: [{ s: sources[0], t: 42 }], rowCount: 1 };
  };
  const parents = Array.from({ length: 32001 }, (_, id) => ({ id, tag: [] as { id: number }[] }));
  await loadRelationsBatched(ctx, parents, { tag: { orderBy: { id: 'asc' } } });
  assert.deepEqual(sizes, [32000, 1]);
  assert.deepEqual(parents[0]!.tag, [{ id: 42 }]);
  assert.deepEqual(parents[1]!.tag, []);
  assert.equal(parents.at(-1)!.tag[0], parents[0]!.tag[0]);
});

it('nested queries see only retained targets, and an empty page still validates nested relations', async () => {
  const { ctx, calls } = fixture(
    [
      { s: 1, t: 1 },
      { s: 1, t: 2 },
      { s: 1, t: 3 },
      { s: 2, t: 2 },
      { s: 2, t: 3 },
    ],
    [3, 2, 1],
  );
  const parents = [{ id: 1 }, { id: 2 }];
  const tag = { orderBy: { id: 'desc' }, offset: 1, limit: 1, with: { notes: true } } as const;
  await loadRelationsBatched(ctx, parents, { tag });
  assert.deepEqual(calls.note, [[2]]);
  await loadRelationsBatched(ctx, parents, { tag: { ...tag, limit: 0 } });
  assert.deepEqual(parents, [
    { id: 1, tag: [] },
    { id: 2, tag: [] },
  ]);
  assert.deepEqual(calls.note, [[2]]);
  assert.equal(calls.tag!.length, 1, 'a zero limit needs no target fetch');
  await assert.rejects(
    loadRelationsBatched(ctx, parents, { tag: { limit: 0, with: { missing: true } } }),
    /Unknown relation "missing"/,
  );
});
