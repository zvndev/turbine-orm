/**
 * Caller-supplied RELATION names, normalized to their declared spelling once,
 * before anything reads them.
 *
 * ## The rule
 *
 * A relation has one declared name (`ripeningChecks`), while the DDL anyone
 * reads has only the table name (`ripening_checks`). Writing back what the
 * schema shows therefore failed: E005 in `with`, E003 in a relation filter,
 * E005 in `orderBy`, on names the error text was already computing correctly
 * ("Did you mean ...?"). This accepts the snake_case spelling wherever the
 * declared name is accepted, by the same resolve-then-validate rule
 * {@link resolveRelation} states, which is the relation-level twin of
 * `resolveColumnName`. It is not a guess: `snakeToCamel(key)` is accepted ONLY
 * when it names a real declared relation, so a typo is still a typo, and an
 * exact declared name always wins first.
 *
 * ## Why this is ONE pass up front and not a fix at each lookup
 *
 * The `with` tree is walked by SIX independent functions, each of which decides
 * for itself which keys name relations: `withFingerprint`, `collectWithParams`,
 * `buildRelationShapes`, `planFlattenWith`, `buildSelectWithRelations` and the
 * batched loader, plus the positional row parser. Teaching each of them that a
 * key has two spellings would make seven places that must agree about it, and
 * disagreement is not a clean failure: the fingerprint is the SQL-cache key, so
 * a walker that resolved differently from the builder would serve one query's
 * template to another, silently. That is the drift class this repo has paid for
 * repeatedly (the where-clause walkers, the two projection resolvers).
 *
 * Normalizing before any walker runs makes all seven correct with no knowledge
 * of the second spelling, and keeps ONE authority for the rule.
 *
 * ## Shape
 *
 * Returns the SAME object when nothing needed rewriting, which is every query
 * that already spells its relations the declared way, so the common path
 * allocates nothing and is reference-identical to its input.
 *
 * An UNRESOLVABLE key is left exactly as written, deliberately. Reporting it is
 * the builder's job, and it already names the offending key and lists the
 * available relations; rejecting it here would move that error away from its
 * context and change which error type callers see.
 */

import { ValidationError } from '../errors.js';
import { normalizePagination, resolveColumnName, resolveRelation, resolveRelationDef } from '../query-utils.js';
import type { SchemaMetadata, TableMetadata } from '../schema.js';
import { assertCursorPredicateOption, refuseTupleCursor } from './cursor-tuple.js';
import { isEmptyOrderBy, isOrderBySpec, isVectorOrderBy, orderByEntries, totallyOrdered } from './filters.js';
import type { WithClause, WithCount, WithOptions, WithOrderByObject } from './types.js';

/** Depth cap mirroring the builder's own, so a cyclic `with` cannot spin here. */
const MAX_DEPTH = 12;

/**
 * `withClause` with every relation key replaced by its declared spelling,
 * recursively, including the relation names inside a `_count`.
 *
 * Returns the input by reference when no key changed.
 */
export function normalizeWithClause(
  schema: SchemaMetadata,
  table: string,
  withClause: WithClause | undefined,
  depth = 0,
): WithClause | undefined {
  if (!withClause || typeof withClause !== 'object' || depth > MAX_DEPTH) return withClause;
  const meta = schema.tables[table];
  if (!meta) return withClause;

  // The copy is allocated only once something changes (the common call
  // spells every relation the declared way and allocates nothing); the keys
  // before that point are copied in order, so the result is the same object
  // the eager version built.
  let out: Record<string, unknown> | undefined;
  const source = withClause as Record<string, unknown>;
  const keys = Object.keys(source);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i] as string;
    const spec = source[key];
    let name = key;
    let nextSpec: unknown;
    if (key === '_count') {
      nextSpec = normalizeCount(meta, spec as WithCount);
    } else {
      const resolved = resolveRelation(meta.relations, key);
      // Unknown key: keep it verbatim and let the builder raise E005 by name.
      name = resolved?.name ?? key;
      nextSpec = resolved ? normalizeSpec(schema, resolved.def.to, spec, depth) : spec;
    }
    if (out === undefined && (name !== key || nextSpec !== spec)) {
      out = {};
      for (let j = 0; j < i; j++) out[keys[j] as string] = source[keys[j] as string];
    }
    if (out !== undefined) out[name] = nextSpec;
  }

  return (out as WithClause | undefined) ?? withClause;
}

/** A relation's `with` options, normalizing its nested `with` against the TARGET table. */
function normalizeSpec(schema: SchemaMetadata, target: string, spec: unknown, depth: number): unknown {
  if (spec === true || spec === false || spec === null || typeof spec !== 'object') return spec;
  const opts = spec as WithOptions;
  if ((spec as Record<string, unknown>).cursorPredicate !== undefined) {
    assertCursorPredicateOption(spec as Record<string, unknown>, false);
    refuseTupleCursor('Nested cursorPredicate is unsupported; query the related table.');
  }
  if (!opts.with) return spec;
  const nested = normalizeWithClause(schema, target, opts.with as WithClause, depth + 1);
  return nested === opts.with ? spec : { ...opts, with: nested };
}

/**
 * `_count` names relations too. `true` means every relation and has nothing to
 * rename; the record form has one key per counted relation.
 */
function normalizeCount(meta: TableMetadata, count: WithCount | undefined): WithCount | undefined {
  if (!count || typeof count !== 'object') return count;
  let changed = false;
  const out: Record<string, true> = {};
  for (const [key, value] of Object.entries(count)) {
    const name = resolveRelation(meta.relations, key)?.name ?? key;
    if (name !== key) changed = true;
    out[name] = value;
  }
  return changed ? out : count;
}

/*
 * NOTE for the next person: there are deliberately no `declaredRelationName` /
 * `namesRelation` wrappers here. The argument positions where a relation key
 * sits INTERLEAVED with column keys (`where`'s some/every/none, `orderBy`'s
 * relation targets, the simple-where fast path) cannot be normalized up front
 * the way `with` can, so they call `resolveRelation` / `resolveRelationDef`
 * from query/utils.ts directly at their branch point. Each of those branches is
 * already a documented single authority; wrapping them here would add a second
 * name for the same rule without removing a caller.
 */

/**
 * Fill in a deterministic `orderBy` for every to-many relation in a `with`
 * clause that did not ask for one, using the target table's primary key.
 *
 * THE single authority for `stableRelationOrder`, on every engine. It was a
 * private method on `QueryInterface` until 0.74.0, which meant PowDB accepted
 * the option and did nothing with it: relation rows came back in whatever order
 * the engine produced, from the option whose entire purpose is that they do
 * not. Restating the rule in `powql.ts` would have been the 0.64 projection
 * resolver again, so it moved here instead, into the same "normalize the whole
 * `with` tree once, before anything reads it" slot as
 * {@link normalizeWithClause}.
 *
 * Returns the input BY REFERENCE when nothing changed, so a query that already
 * orders every relation allocates nothing and its SQL/fingerprint stay
 * byte-identical.
 */
/** Primary-key ordering shared by root and relation pagination. */
export function primaryKeyOrderBy(
  meta: TableMetadata | undefined,
): WithOrderByObject | WithOrderByObject[] | undefined {
  const pk = meta?.primaryKey ?? [];
  if (!meta || pk.length === 0) return undefined;
  const fields = pk.map((column) => meta.reverseColumnMap[column] ?? column);
  return fields.length === 1 ? { [fields[0]!]: 'asc' } : fields.map((field) => ({ [field]: 'asc' as const }));
}

export function applyStableRelationOrderTo(
  schema: SchemaMetadata,
  withClause: WithClause,
  table: string,
  depth = 0,
): WithClause {
  if (depth >= 10) return withClause; // parity with the build depth cap
  const meta = schema.tables[table];
  if (!meta) return withClause;
  let out: WithClause | undefined;
  for (const [relName, spec] of Object.entries(withClause)) {
    if (relName === '_count' || !spec) continue; // `_count` is a count, not a row load
    const rel = resolveRelationDef(meta.relations, relName);
    if (!rel) continue; // unknown relation, let the build path surface E005
    const options: WithOptions = spec === true ? {} : (spec as WithOptions);

    // Recurse first so a nested change alone still clones this level.
    const nestedWith = options.with as WithClause | undefined;
    const newNested = nestedWith ? applyStableRelationOrderTo(schema, nestedWith, rel.to, depth + 1) : undefined;
    const nestedChanged = newNested !== undefined && newNested !== nestedWith;

    const isToMany = rel.type === 'hasMany' || rel.type === 'manyToMany';
    const hasOrder = options.orderBy !== undefined && !isEmptyOrderBy(options.orderBy);
    let synthOrder: WithOrderByObject | WithOrderByObject[] | undefined;
    if (isToMany && !hasOrder) {
      synthOrder = primaryKeyOrderBy(schema.tables[rel.to]);
    }

    if (!synthOrder && !nestedChanged) continue; // nothing to change, keep the ref
    out ??= { ...withClause };
    const clonedSpec: WithOptions = { ...options };
    if (synthOrder) clonedSpec.orderBy = synthOrder;
    if (nestedChanged) clonedSpec.with = newNested as WithOptions['with'];
    out[relName] = clonedSpec;
  }
  return out ?? withClause;
}

/**
 * Fold Prisma's `take` / `skip` into `limit` / `offset` inside every `with`
 * level, by the same rule {@link normalizePagination} applies at the top level
 * (both spellings of one bound with different values throw). Runs once, before
 * any walker reads the tree, so the fingerprint, the join build, the batched
 * loader and the row parser all see `limit` / `offset` and never the aliases.
 *
 * A per-relation `offset` on a to-one relation is refused: the relation is a
 * single row or `null`, so there is nothing to skip past, and silently
 * returning the row anyway would ignore what the caller wrote.
 *
 * A paged to-many relation (`limit` or `offset`) is also given a total order
 * here: see {@link pageTiebreakOrderBy}.
 *
 * Returns the input by reference when nothing changed.
 */
export function normalizeWithPagination(
  schema: SchemaMetadata,
  table: string,
  withClause: WithClause | undefined,
  depth = 0,
): WithClause | undefined {
  if (!withClause || typeof withClause !== 'object' || depth > MAX_DEPTH) return withClause;
  const meta = schema.tables[table];
  if (!meta) return withClause;
  let out: Record<string, unknown> | undefined;
  // Object.keys, not Object.entries: no [key, value] pair allocated per key.
  const keys = Object.keys(withClause);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i] as string;
    const spec = (withClause as Record<string, unknown>)[key];
    if (key === '_count' || spec === null || typeof spec !== 'object') continue;
    const rel = resolveRelation(meta.relations, key);
    if (!rel) continue; // unknown relation: the builder raises E005 by name
    const folded = normalizePagination(spec as WithOptions & { take?: unknown; skip?: unknown });
    const offset = (folded as { offset?: unknown }).offset;
    if (offset !== undefined && (rel.def.type === 'belongsTo' || rel.def.type === 'hasOne')) {
      throw new ValidationError(
        `\`offset\` (or \`skip\`) on the to-one relation "${rel.name}" of "${table}" has nothing to skip: ` +
          'a to-one relation is a single row or null. Remove it, or page the relation from its own table.',
      );
    }
    const paged = folded as WithOptions;
    let ordered: unknown = folded;
    if (
      (rel.def.type === 'hasMany' || rel.def.type === 'manyToMany') &&
      (paged.limit !== undefined || offset !== undefined)
    ) {
      const orderBy = pageTiebreakOrderBy(schema.tables[rel.def.to], paged.orderBy, schema.enums);
      if (orderBy !== undefined) ordered = { ...paged, orderBy };
    }
    const nested = (ordered as WithOptions).with as WithClause | undefined;
    const nextNested = nested ? normalizeWithPagination(schema, rel.def.to, nested, depth + 1) : nested;
    let next: unknown = ordered;
    if (nextNested !== nested) next = { ...(ordered as WithOptions), with: nextNested };
    if (next !== spec) {
      out ??= { ...withClause };
      out[key] = next;
    }
  }
  return (out as WithClause | undefined) ?? withClause;
}

/**
 * The order a PAGED to-many relation is read in when the caller's `orderBy`
 * can leave two rows tied: the caller's terms, verbatim, then each column of
 * the target's tiebreak key they do not name, ascending. The key is the
 * primary key, else the first unique key whose columns are all NOT NULL,
 * skipping a key with an enum or numeric/decimal column: PowDB stores those as
 * text and refuses to order them (E017), and this order is shared by every
 * engine. `undefined` when nothing needs adding.
 *
 * Without it, "the first N children" is not a defined set, and the two
 * relation plans each pick their own: the join plan's per-parent
 * `ORDER BY ... LIMIT n` keeps whichever tied rows the server reaches first,
 * and the batched loader fetched EVERY child and kept the first N in its own
 * result order. Because `'auto'` routes a relation to one plan or the other on
 * index coverage, the rows a query returned could change when an index was
 * added. Worse for memory, the loader could only bound a page in the database
 * (`ROW_NUMBER() OVER (PARTITION BY ...)`) when the order was total, so
 * `take: 20, orderBy: { createdAt: 'desc' }` loaded every child of every
 * parent. Adding the tiebreaker here, once, before the fingerprint and either
 * plan read the tree, makes the page the same rows on both plans and lets the
 * loader push the limit down. Ties are unspecified in SQL, so this narrows an
 * unspecified choice; it never reorders rows the caller's terms distinguish.
 *
 * A term that is not a plain column direction (a relation `_count`, a JSON
 * path, a to-one relation's field) can tie as well, so it is kept and the key
 * still follows it. Left alone: an order that is already total (see
 * {@link totallyOrdered}), a table with no usable key, a vector distance
 * (a nearest-neighbour index scan serves `ORDER BY <distance>` alone, and a
 * second key turns it into a full sort), and a shape the builder refuses (a
 * misspelled field, an `orderBy` that is a string), so that refusal is still
 * raised by the builder, in context. An array element that is not an object
 * is dropped, exactly as the builder drops it.
 */
export function pageTiebreakOrderBy(
  meta: TableMetadata | undefined,
  orderBy: unknown,
  enums?: Readonly<Record<string, readonly string[]>>,
): WithOrderByObject[] | undefined {
  if (!meta) return undefined;
  const key = tiebreakKey(meta, enums);
  if (key === undefined) return undefined;
  const written = orderByEntries(orderBy);
  // Neither an order nor "no order" (a string, a number): the builder refuses it by name.
  if (written.length === 0 && !Array.isArray(orderBy) && !isEmptyOrderBy(orderBy)) return undefined;
  const columns: string[] = [];
  const terms: WithOrderByObject[] = [];
  for (const [field, value] of written) {
    if (value === undefined) continue;
    if (isPlainDirection(value)) {
      const column = resolveColumnName(meta, field);
      if (column === undefined) return undefined;
      columns.push(column);
    } else if (isVectorOrderBy(value)) {
      return undefined;
    }
    terms.push({ [field]: value } as WithOrderByObject);
  }
  if (totallyOrdered(meta, columns)) return undefined;
  const missing = key.filter((column) => !columns.includes(column));
  if (missing.length === 0) return undefined;
  for (const column of missing) {
    terms.push({ [meta.reverseColumnMap[column] ?? column]: 'asc' } as WithOrderByObject);
  }
  return terms;
}

/**
 * A term the builder compiles as a plain sort on its column: a direction in any
 * case, or any object carrying `sort` (the builder's own test, `isOrderBySpec`,
 * which reads `sort` / `nulls` and ignores other keys). Reading it more
 * narrowly here would append the key after a term that already sorts on it.
 */
function isPlainDirection(value: unknown): boolean {
  if (typeof value === 'string') return value.toLowerCase() === 'asc' || value.toLowerCase() === 'desc';
  return isOrderBySpec(value);
}

/**
 * The primary key, else the first unique key whose columns are all NOT NULL,
 * passing over a key that has a column some engine cannot order.
 */
function tiebreakKey(
  meta: TableMetadata,
  enums: Readonly<Record<string, readonly string[]>> | undefined,
): readonly string[] | undefined {
  const column = (name: string) => meta.columns.find((c) => c.name === name);
  const orderable = (name: string): boolean => {
    const c = column(name);
    if (!c) return false;
    const type = c.dialectType ?? c.pgType ?? '';
    if (enums && Object.hasOwn(enums, type)) return false;
    return !/numeric|decimal|money/i.test(type);
  };
  const notNull = (name: string): boolean => column(name)?.nullable === false;
  const candidates = [meta.primaryKey, ...(meta.uniqueColumns ?? []).filter((k) => k.every(notNull))];
  return candidates.find((k) => k.length > 0 && k.every(orderable));
}
