/** Exercise nested writes through the real transaction and SQL builders. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after } from 'node:test';
import { NotFoundError, ValidationError } from '../errors.js';
import { introspectSqliteDatabase, type TurbineSqliteOptions, turbineSqlite } from '../sqlite.js';
import { skipGate } from './helpers.js';
import { closeSqliteAfter } from './sqlite-fixture-lifetime.js';

const native = (() => {
  try {
    return createRequire(process.cwd())('node:sqlite') as typeof import('node:sqlite');
  } catch {
    return undefined;
  }
})();
const { it } = skipGate(!native, 'requires node:sqlite (Node >= 22.5)');

function fixture(options: TurbineSqliteOptions = {}, privateColumn?: 'user_id' | 'id') {
  const raw = closeSqliteAfter(new native!.DatabaseSync(':memory:'));
  raw.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY, title TEXT UNIQUE, user_id INTEGER REFERENCES users(id), views INTEGER DEFAULT 7
    );
    CREATE INDEX posts_user ON posts(user_id);
    INSERT INTO users VALUES (1, 'first'), (2, 'second');
    WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM ids WHERE i < 101)
    INSERT INTO posts(id, title, user_id) SELECT i, 'p' || i, CASE i WHEN 1 THEN 1 WHEN 101 THEN 2 END FROM ids;
  `);
  const schema = introspectSqliteDatabase(raw);
  if (privateColumn) {
    for (const col of schema.tables.posts!.columns) {
      if (col.name === privateColumn || col.name === 'title') col.pii = true;
    }
  }
  const db = turbineSqlite(raw, schema, options);
  after(() => db.disconnect());
  const sql: string[] = [];
  db.$on('query', (event) => {
    if (event.model === 'posts') sql.push(event.sql);
  });
  const users = db.table<Record<string, unknown>>('users');
  const connect = (targets: object[]) => users.update({ where: { id: 1 }, data: { posts: { connect: targets } } });
  const owner = (id: number) => raw.prepare('SELECT user_id FROM posts WHERE id = ?').get(id)?.user_id;
  return { raw, db, sql, users, connect, owner };
}

it('connects 100 simple keys in one read and one update, independent of defaultLimit and row order', async () => {
  const { connect, sql, owner } = fixture({ scopedConnect: true, defaultLimit: 2 });
  const result = await connect(Array.from({ length: 100 }, (_, i) => ({ id: 100 - i })));
  assert.equal((result.posts as object[]).length, 100);
  assert.equal(owner(1), 1, 'already owned');
  assert.equal(owner(100), 1, 'unowned');
  assert.equal(owner(101), 2, 'outside the requested set');
  assert.deepEqual([sql.filter((s) => /^SELECT/.test(s)).length, sql.filter((s) => /^UPDATE/.test(s)).length], [1, 1]);
});

it('can reparent by default, but scopedConnect refuses another owner before changing any child', async () => {
  const targets = [{ id: 2 }, { id: 101 }];
  const open = fixture();
  await open.connect(targets);
  assert.equal(open.owner(101), 1);
  assert.equal(open.sql.length, 2, 'the default path also uses one read and one write');
  const scoped = fixture({ scopedConnect: true });
  await assert.rejects(scoped.connect(targets), /scopedConnect/);
  assert.equal(scoped.owner(2), null);
  assert.equal(scoped.owner(101), 2);
  assert.ok(scoped.sql.some((s) => /^SELECT/.test(s)));
  assert.ok(!scoped.sql.some((s) => /^UPDATE/.test(s)));
});

it('rechecks scoped ownership if another owner appears between lookup and update', async () => {
  const { db, raw, connect, owner } = fixture({ scopedConnect: true });
  let changed = false;
  db.$on('query', ({ model, sql }) => {
    if (model === 'posts' && /^SELECT/.test(sql) && !changed) {
      // Simulate a change after the result was read, on the pinned connection.
      raw.exec('UPDATE posts SET user_id = 2 WHERE id = 3');
      changed = true;
    }
  });
  await assert.rejects(connect([{ id: 3 }, { id: 2 }]), NotFoundError);
  assert.ok(changed);
  assert.equal(owner(2), null);
  assert.equal(owner(3), null, 'the transaction also rolled back the simulated change');
});

it('keeps tagged primary keys addressable without including other private fields', async () => {
  for (const scopedConnect of [false, true]) {
    const { connect, owner, sql } = fixture({ scopedConnect }, 'id');
    const result = await connect([{ id: 2 }, { id: 3 }]);
    assert.deepEqual([owner(2), owner(3)], [1, 1]);
    const reads = sql.filter((s) => /^SELECT/.test(s));
    assert.equal(reads.length, 1);
    assert.match(reads[0]!, /"id".* FROM/);
    assert.doesNotMatch(reads[0]!, /"title"|\*/);
    const posts = result.posts as { id: number }[];
    assert.deepEqual(posts.map((post) => post.id).sort(), [1, 2, 3]);
    assert.ok(posts.every((post) => !Object.hasOwn(post, 'title')));
  }
});

it('refuses a scoped connect when the ownership field is not available', async () => {
  const { connect, owner } = fixture({ scopedConnect: true }, 'user_id');
  for (const targets of [[{ id: 101 }], [{ id: 2 }, { id: 101 }]]) {
    await assert.rejects(connect(targets), /scopedConnect/);
    assert.equal(owner(101), 2);
    assert.equal(owner(2), null);
  }
});

it('applies scopedConnect inside an explicit transaction too', async () => {
  const { db, owner } = fixture({ scopedConnect: true });
  await assert.rejects(
    db.$transaction((tx) =>
      tx.table('users').update({ where: { id: 1 }, data: { posts: { connect: [{ id: 2 }, { id: 101 }] } } }),
    ),
    /scopedConnect/,
  );
  assert.equal(owner(2), null);
  assert.equal(owner(101), 2);
});

it('applies scopedConnect to existing connectOrCreate rows and allows creating a new one', async () => {
  const { users, owner } = fixture({ scopedConnect: true });
  const attach = (id: number) =>
    users.update({ where: { id: 1 }, data: { posts: { connectOrCreate: { where: { id }, create: { id } } } } });
  await attach(2);
  await attach(102);
  await assert.rejects(attach(101), /scopedConnect/);
  assert.deepEqual([owner(2), owner(102), owner(101)], [1, 1, 2]);
});

it('a missing or filtered key refuses the whole connect and rolls back the parent', async () => {
  for (const globalFilters of [undefined, { posts: () => ({ id: { lt: 3 } }) }]) {
    const { users, raw, owner } = fixture({ globalFilters });
    const connect = [{ id: 2 }, { id: globalFilters ? 3 : 999 }];
    await assert.rejects(
      users.update({ where: { id: 1 }, data: { name: 'changed', posts: { connect } } }),
      (err) => err instanceof ValidationError && /connect: no posts row found/.test(err.message),
    );
    assert.equal(raw.prepare('SELECT name FROM users WHERE id = 1').get()?.name, 'first');
    assert.equal(owner(2), null);
    assert.equal(owner(3), null);
  }
});

it('a short update raises the single-row not-found error and rolls back successful rows', async () => {
  const { raw, connect, owner } = fixture();
  raw.exec('CREATE TRIGGER skip_post BEFORE UPDATE ON posts WHEN OLD.id = 3 BEGIN SELECT RAISE(IGNORE); END');
  await assert.rejects(connect([{ id: 2 }, { id: 3 }]), NotFoundError);
  assert.equal(owner(2), null);
  assert.equal(owner(3), null);
});

it('keeps repeated, database-equivalent and mixed unique selectors as separate writes', async () => {
  const { sql, connect } = fixture();
  for (const other of [{ id: 2 }, { id: '02' }, { title: 'p3' }, { id: { equals: 3 } }]) {
    sql.length = 0;
    await connect([{ id: 2 }, other]);
    assert.equal(sql.filter((s) => /^UPDATE/.test(s)).length, 2);
  }
});

it('keeps per-row middleware and the original createMany result shape', async () => {
  const { db, connect, users } = fixture();
  const seen: string[] = [];
  db.$use(async (params, next) => {
    const result = await next(params);
    if (params.model === 'posts') {
      seen.push(params.action);
      if (params.action === 'createMany') assert.ok(Array.isArray(result));
    }
    return result;
  });
  await connect([{ id: 2 }, { id: 3 }]);
  await users.create({ data: { id: 3, posts: { create: [{ title: 'new' }] } } });
  assert.deepEqual(seen, ['findUnique', 'findUnique', 'update', 'update', 'createMany']);
});

it('omits discarded child rows for create and createMany, preserving defaults, skipDuplicates and readback', async () => {
  const { users, sql } = fixture();
  const result = await users.create({
    data: {
      id: 3,
      posts: {
        create: [{ title: 'new' }, { title: 'explicit', views: 4 }],
        createMany: { data: [{ title: 'new' }, { title: 'another' }], skipDuplicates: true },
      },
    },
  });
  const posts = result.posts as { title: string; views: number }[];
  assert.deepEqual(Object.fromEntries(posts.map((p) => [p.title, p.views])), { new: 7, explicit: 4, another: 7 });
  assert.equal(posts.length, 3);
  const inserts = sql.filter((s) => /^INSERT/.test(s));
  assert.equal(inserts.length, 3);
  for (const insert of inserts) assert.doesNotMatch(insert, /RETURNING/i);
});
