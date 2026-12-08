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
 * Runs on SQLite (both key actions) and embedded PowDB always, on PostgreSQL
 * (both key actions) when DATABASE_URL is set, and on MySQL (both key actions)
 * when MYSQL_URL is set. SQL Server is not covered.
 *
 * Run: npx tsx --test src/test/nested-write-key-change.test.ts
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe } from 'node:test';
import pg from 'pg';
import { TurbineClient } from '../client.js';
import { TurbineError } from '../errors.js';
import type { ReferentialAction } from '../schema.js';
import { defineSchema } from '../schema-builder.js';
import { schemaDefToMetadata } from '../schema-metadata.js';
import { schemaToSQL } from '../schema-sql.js';
import { type GatedRunners, skipGate } from './helpers.js';
import { powdbEmbeddedAvailable, withSearchPath } from './oracle/engines/harness.js';

// `node:sqlite` is a builtin only on Node >= 22.5, so probe for it rather than import it.
const DatabaseSync: typeof import('node:sqlite').DatabaseSync | undefined = (() => {
  try {
    return createRequire(process.cwd())('node:sqlite').DatabaseSync;
  } catch {
    return undefined;
  }
})();

// biome-ignore lint/suspicious/noExplicitAny: the cases drive tables by name, with no generated types
type Db = any;

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const MYSQL_URL = process.env.MYSQL_URL ?? process.env.MYSQL_TEST_URL ?? '';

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
  /** The engine's precondition, as `skipGate` runners. */
  gate: GatedRunners;
  /** A fresh, seeded client. */
  open(): Promise<Db>;
  close(db: Db): Promise<void>;
}

const tempDirs: string[] = [];
/** The `node:sqlite` handle behind a SQLite client, closed with it. */
const RAW_HANDLE = Symbol('raw sqlite handle');

function sqliteEngine(onUpdate: 'cascade' | 'no action'): Engine {
  return {
    name: `sqlite (on update ${onUpdate})`,
    keys: onUpdate === 'cascade' ? 'cascade' : 'refuse',
    gate: skipGate(!DatabaseSync, 'requires node:sqlite (Node >= 22.5)'),
    async open() {
      const { sqliteDialect, turbineSqlite } = await import('../sqlite.js');
      const def = schemaDef(onUpdate);
      const raw = new DatabaseSync!(':memory:');
      try {
        for (const sql of schemaToSQL(def, { dialect: sqliteDialect })) raw.exec(sql);
        const db = turbineSqlite(raw as never, schemaDefToMetadata(def), { warnOnUnlimited: false });
        await seed(db);
        // turbineSqlite never closes a handle it was given, so the test does.
        return Object.assign(db, { [RAW_HANDLE]: raw });
      } catch (err) {
        raw.close();
        throw err;
      }
    },
    async close(db) {
      await db.disconnect();
      db[RAW_HANDLE]?.close();
    },
  };
}

function powdbEngine(available: boolean): Engine {
  return {
    name: 'powdb embedded (no foreign keys)',
    keys: 'none',
    gate: skipGate(!available, 'requires @zvndev/powdb-embedded (no prebuilt binary on this platform)'),
    async open() {
      const { powqlSchemaDDL, turbinePowDB } = await import('../powdb.js');
      const dir = mkdtempSync(join(tmpdir(), 'turbine-nwk-'));
      tempDirs.push(dir);
      const schema = schemaDefToMetadata(schemaDef('no action'));
      const db = await turbinePowDB({ embedded: dir }, schema, { warnOnUnlimited: false });
      try {
        for (const stmt of powqlSchemaDDL(schema)) await db.rawUnsafe(stmt);
        await seed(db);
      } catch (err) {
        await db.disconnect();
        throw err;
      }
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
    gate: skipGate(!DATABASE_URL, 'requires DATABASE_URL'),
    async open() {
      const def = schemaDef(onUpdate);
      const scoped = withSearchPath(DATABASE_URL, schemaName);
      await admin([`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`, `CREATE SCHEMA "${schemaName}"`], DATABASE_URL);
      await admin(schemaToSQL(def), scoped);
      const db = new TurbineClient(
        { connectionString: scoped, poolSize: 2, warnOnUnlimited: false },
        schemaDefToMetadata(def),
      );
      try {
        await seed(db);
      } catch (err) {
        await db.disconnect();
        throw err;
      }
      return db;
    },
    async close(db) {
      await db.disconnect();
      await admin([`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`], DATABASE_URL);
    },
  };
}

/**
 * MySQL re-reads a written row (it has no RETURNING), which is the path most
 * likely to read a moved key differently. Its own database, so it cannot race
 * the suites that drop and recreate tables in MYSQL_URL's database.
 */
function mysqlEngine(onUpdate: 'cascade' | 'no action'): Engine {
  const database = onUpdate === 'cascade' ? 'turbine_nwk_cascade' : 'turbine_nwk_no_action';
  // biome-ignore lint/suspicious/noExplicitAny: mysql2, loaded only when gated on
  const admin = async (run: (conn: any) => Promise<void>) => {
    const { createConnection } = await import('mysql2/promise');
    const conn = await createConnection({ uri: MYSQL_URL, multipleStatements: false });
    try {
      await run(conn);
    } finally {
      await conn.end();
    }
  };
  return {
    name: `mysql (on update ${onUpdate})`,
    keys: onUpdate === 'cascade' ? 'cascade' : 'refuse',
    gate: skipGate(!MYSQL_URL, 'requires MYSQL_URL / MYSQL_TEST_URL pointing at a MySQL 8 server'),
    async open() {
      const { mysqlDialect, turbineMysql } = await import('../mysql.js');
      const def = schemaDef(onUpdate);
      await admin(async (conn) => {
        await conn.query(`DROP DATABASE IF EXISTS \`${database}\``);
        await conn.query(`CREATE DATABASE \`${database}\``);
        await conn.query(`USE \`${database}\``);
        for (const sql of schemaToSQL(def, { dialect: mysqlDialect })) await conn.query(sql);
      });
      const url = new URL(MYSQL_URL);
      url.pathname = `/${database}`;
      const db = await turbineMysql(url.toString(), schemaDefToMetadata(def), { warnOnUnlimited: false });
      try {
        await seed(db);
      } catch (err) {
        await db.disconnect();
        throw err;
      }
      return db;
    },
    async close(db) {
      await db.disconnect();
      await admin(async (conn) => {
        await conn.query(`DROP DATABASE IF EXISTS \`${database}\``);
      });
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
  mysqlEngine('cascade'),
  mysqlEngine('no action'),
];

const SEEDED = { users: [1, 2, 3], posts: ['1:p1:1', '2:p2:2'] };

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

for (const engine of ENGINES) {
  describe(`nested writes beside a primary-key change: ${engine.name}`, () => {
    const { it } = engine.gate;
    let db: Db;
    /** Close the previous test's client, then open a freshly seeded one. */
    const fresh = async () => {
      const previous = db;
      db = undefined;
      if (previous) await engine.close(previous);
      db = await engine.open();
    };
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
