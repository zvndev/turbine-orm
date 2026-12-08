/**
 * An `update` that changes the parent's primary key and writes its children in
 * the same call. The parent's UPDATE runs first and every nested write is
 * scoped to the row it RETURNS, so a nested write always uses the NEW key: a
 * created child points at it, and an existing child is found by it. What
 * happens to children still holding the OLD key is the engine's foreign-key
 * rule, exactly as for the same `update` with no nested write:
 *
 *   - `ON UPDATE CASCADE` moves them, so a nested write finds them by the new key;
 *   - an enforced `NO ACTION` key refuses the parent's UPDATE (E009), and the
 *     whole call rolls back;
 *   - an engine with no foreign keys (PowDB) leaves them on the old key, so a
 *     nested write naming one finds no related row (E001) and the call rolls back.
 *
 * Runs on SQLite (both key actions), embedded PowDB, and PostgreSQL (both key
 * actions) when DATABASE_URL is set.
 *
 * Run: npx tsx --test src/test/nested-write-key-change.test.ts
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe } from 'node:test';
import pg from 'pg';
import { TurbineClient } from '../client.js';
import { TurbineError } from '../errors.js';
import type { ReferentialAction } from '../schema.js';
import { defineSchema } from '../schema-builder.js';
import { schemaDefToMetadata } from '../schema-metadata.js';
import { schemaToSQL } from '../schema-sql.js';
import { skipGate } from './helpers.js';
import { DatabaseSync, powdbEmbeddedAvailable, withSearchPath } from './oracle/engines/harness.js';

// biome-ignore lint/suspicious/noExplicitAny: the cases drive tables by name, with no generated types
type Db = any;

const DATABASE_URL = process.env.DATABASE_URL ?? '';

function schemaDef(onUpdate: ReferentialAction) {
  return defineSchema({
    nwk_users: {
      id: { type: 'integer', primaryKey: true },
      email: { type: 'text', notNull: true, unique: true },
    },
    nwk_posts: {
      id: { type: 'integer', primaryKey: true },
      title: { type: 'text', notNull: true },
      userId: { type: 'integer', references: { target: 'nwk_users.id', onUpdate } },
    },
  } as never);
}

/** Users 1, 2 and 3; post 1 belongs to user 1 and post 2 to user 2; user 3 has none. */
async function seed(db: Db): Promise<void> {
  await db.nwkUsers.createMany({
    data: [
      { id: 1, email: 'a' },
      { id: 2, email: 'b' },
      { id: 3, email: 'c' },
    ],
  });
  await db.nwkPosts.createMany({
    data: [
      { id: 1, title: 'p1', userId: 1 },
      { id: 2, title: 'p2', userId: 2 },
    ],
  });
}

type Outcome = 'ok' | string;

async function outcome(fn: () => Promise<unknown>): Promise<Outcome> {
  try {
    await fn();
    return 'ok';
  } catch (err) {
    if (err instanceof TurbineError) return err.code;
    throw err;
  }
}

/** Every user id, and every post as `id:title:userId`. */
async function state(db: Db): Promise<{ users: number[]; posts: string[] }> {
  const users = await db.nwkUsers.findMany({ select: { id: true }, orderBy: { id: 'asc' } });
  const posts = await db.nwkPosts.findMany({ orderBy: { id: 'asc' } });
  return {
    users: users.map((u: { id: number }) => Number(u.id)),
    posts: posts.map((p: { id: number; title: string; userId: number | null }) => `${p.id}:${p.title}:${p.userId}`),
  };
}

interface Engine {
  name: string;
  /** What the engine does with children on the old key: move them, refuse the parent's UPDATE, or leave them. */
  keys: 'cascade' | 'refuse' | 'none';
  skip: string | false;
  /** A fresh, seeded client. */
  open(): Promise<Db>;
  close(db: Db): Promise<void>;
}

const tempDirs: string[] = [];

function sqliteEngine(onUpdate: 'cascade' | 'no action'): Engine {
  return {
    name: `sqlite (on update ${onUpdate})`,
    keys: onUpdate === 'cascade' ? 'cascade' : 'refuse',
    skip: DatabaseSync ? false : 'requires node:sqlite',
    async open() {
      const { sqliteDialect, turbineSqlite } = await import('../sqlite.js');
      const def = schemaDef(onUpdate);
      const raw = new DatabaseSync!(':memory:');
      for (const sql of schemaToSQL(def, { dialect: sqliteDialect })) raw.exec(sql);
      const db = turbineSqlite(raw as never, schemaDefToMetadata(def), { warnOnUnlimited: false });
      await seed(db);
      return db;
    },
    async close(db) {
      await db.disconnect();
    },
  };
}

function powdbEngine(available: boolean): Engine {
  return {
    name: 'powdb embedded (no foreign keys)',
    keys: 'none',
    skip: available ? false : 'requires @zvndev/powdb-embedded (no prebuilt binary on this platform)',
    async open() {
      const { powqlSchemaDDL, turbinePowDB } = await import('../powdb.js');
      const dir = mkdtempSync(join(tmpdir(), 'turbine-nwk-'));
      tempDirs.push(dir);
      const schema = schemaDefToMetadata(schemaDef('no action'));
      const db = await turbinePowDB({ embedded: dir }, schema, { warnOnUnlimited: false });
      for (const stmt of powqlSchemaDDL(schema)) await db.rawUnsafe(stmt);
      await seed(db);
      return db;
    },
    async close(db) {
      await db.disconnect();
    },
  };
}

function postgresEngine(onUpdate: 'cascade' | 'no action'): Engine {
  const schemaName = onUpdate === 'cascade' ? 'nwk_cascade' : 'nwk_no_action';
  const admin = async (statements: string[], connectionString: string) => {
    const client = new pg.Client({ connectionString });
    await client.connect();
    try {
      for (const sql of statements) await client.query(sql);
    } finally {
      await client.end();
    }
  };
  return {
    name: `postgres (on update ${onUpdate})`,
    keys: onUpdate === 'cascade' ? 'cascade' : 'refuse',
    skip: DATABASE_URL ? false : 'requires DATABASE_URL',
    async open() {
      const def = schemaDef(onUpdate);
      const scoped = withSearchPath(DATABASE_URL, schemaName);
      await admin([`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`, `CREATE SCHEMA "${schemaName}"`], DATABASE_URL);
      await admin(schemaToSQL(def), scoped);
      const db = new TurbineClient(
        { connectionString: scoped, poolSize: 2, warnOnUnlimited: false },
        schemaDefToMetadata(def),
      );
      await seed(db);
      return db;
    },
    async close(db) {
      await db.disconnect();
      await admin([`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`], DATABASE_URL);
    },
  };
}

const powdbAvailable = await powdbEmbeddedAvailable();
const ENGINES: Engine[] = [
  sqliteEngine('cascade'),
  sqliteEngine('no action'),
  powdbEngine(powdbAvailable),
  postgresEngine('cascade'),
  postgresEngine('no action'),
];

const SEEDED = { users: [1, 2, 3], posts: ['1:p1:1', '2:p2:2'] };

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

for (const engine of ENGINES) {
  describe(`nested writes beside a primary-key change: ${engine.name}`, () => {
    const { it } = skipGate(engine.skip !== false, engine.skip || '');
    let db: Db;
    const fresh = async () => {
      if (db) await engine.close(db);
      db = await engine.open();
    };
    before(async () => {
      if (engine.skip === false) db = await engine.open();
    });
    after(async () => {
      if (db) await engine.close(db);
    });

    it('a created child points at the new key', async () => {
      await fresh();
      const row = await db.nwkUsers.update({
        where: { id: 3 },
        data: { id: 300, nwkPosts: { create: { id: 3, title: 'n3' } } },
      });
      assert.equal(Number(row.id), 300);
      assert.deepEqual(
        row.nwkPosts.map((p: { id: number; userId: number }) => [Number(p.id), Number(p.userId)]),
        [[3, 300]],
      );
      assert.deepEqual(await state(db), { users: [1, 2, 300], posts: ['1:p1:1', '2:p2:2', '3:n3:300'] });
    });

    it('an existing child is found by the new key, or the call writes nothing', async () => {
      await fresh();
      const result = await outcome(() =>
        db.nwkUsers.update({
          where: { id: 1 },
          data: { id: 100, nwkPosts: { update: { where: { id: 1 }, data: { title: 'p1x' } } } },
        }),
      );
      if (engine.keys === 'cascade') {
        assert.equal(result, 'ok');
        assert.deepEqual(await state(db), { users: [2, 3, 100], posts: ['1:p1x:100', '2:p2:2'] });
      } else {
        // The parent's UPDATE is refused (E009), or it lands and the child is
        // not on the new key (E001); either way the transaction rolls back.
        assert.equal(result, engine.keys === 'refuse' ? 'TURBINE_E009' : 'TURBINE_E001');
        assert.deepEqual(await state(db), SEEDED);
      }
    });

    it('a parent with children takes the new key and a new child, as the engine allows', async () => {
      await fresh();
      const result = await outcome(() =>
        db.nwkUsers.update({ where: { id: 2 }, data: { id: 200, nwkPosts: { create: { id: 4, title: 'n2' } } } }),
      );
      if (engine.keys === 'refuse') {
        assert.equal(result, 'TURBINE_E009');
        assert.deepEqual(await state(db), SEEDED);
        return;
      }
      assert.equal(result, 'ok');
      // With no foreign keys the existing child keeps the old key, as it would
      // for the same update without a nested write.
      const oldChild = engine.keys === 'cascade' ? '2:p2:200' : '2:p2:2';
      assert.deepEqual(await state(db), { users: [1, 3, 200], posts: ['1:p1:1', oldChild, '4:n2:200'] });
    });
  });
}
