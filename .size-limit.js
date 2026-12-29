import { optionalPgSizes } from './tooling/optional-pg-transports/budgets.mjs';

// Measures the REAL bundled import graph (esbuild) of each public entry, not
// the bare barrel file. `pg` (the one runtime dependency) is excluded so the
// numbers reflect Turbine's own footprint; platform:node keeps Node builtins
// external, matching how the package is actually consumed.
// The driver as the shared modules import it: `pg` by name in the CLI and the
// engine files, and `#pg` (package.json `imports`, which resolves to `pg` on
// Node) in the modules the serverless entry reaches. Both are the one runtime
// dependency, so both stay out of Turbine's own footprint.
const PG = ['pg', '#pg'];

const nodePlatform = (config) => {
  config.platform = 'node';
  return config;
};

// HEADROOM CONVENTION (adopted 2026-07-25): every limit is the measured size
// plus ~5%, minimum 1 kB, rounded up to the next whole kB. The previous
// baselines sat ~1 kB above measured, which on a 59 kB entry is under 2%
// headroom: main was at 59.41 kB against a 60 kB limit, so the next unrelated
// change to the shared client/query graph turned the gate red without anything
// having actually regressed. A tripwire that fires on noise gets re-baselined
// reflexively and stops meaning anything. 5% is still tight enough that a real
// regression (a new module pulled into a shared graph) trips it and has to be
// re-baselined CONSCIOUSLY, with the reason recorded here.
//
// Measured 2026-08-16 at the 0.73.0 RELEASE COMMIT, `npm run build` then
// `npx size-limit`: main 85.10 kB, serverless 67.68 kB, sqlite 70.61 kB,
// mysql 71.91 kB, mssql 73.27 kB, powdb 88.67 kB, prisma-compat 12.78 kB.
//
// Only `main` went red (85.10 against 85), and the honest reading is that the
// limits were nearly exhausted BEFORE this release rather than blown by it. The
// PUBLISHED 0.72.0 tarball measures main 84.08, serverless 66.55, sqlite 69.55,
// mysql 70.76, mssql 72.28, powdb 87.54, prisma-compat 12.70, so 0.73.0's own
// contribution is ~1.1 kB uniformly across every entry carrying the shared
// client/query graph, and +0.08 kB on prisma-compat. That uniformity is the
// signature this budget looks for, and it is accounted for: the pagination-alias
// fold (`normalizePagination` in query/utils.ts plus the `normalizeArgs` seam on
// both engines), the findUnique identity guard and its shared message
// (query/compound-unique.ts), and the unknown-query-option warning
// (query/option-surface.ts, this file's first runtime code).
//
// The 80.57 -> 84.08 drift on main happened across 0.67-0.72 with no re-measure,
// which is the thing not to repeat: re-baseline when the gate goes red, not
// seven releases later when the cause is no longer separable.
//
// THE SERVERLESS ENTRY IS DELIBERATELY NOT ON THE 5% CONVENTION. Its 68 kB is a
// PUBLISHED CLAIM ("under 68 kB brotli (CI-enforced)", README comparison table),
// so the limit and the claim are the same number on purpose, and it keeps only
// 0.32 kB of headroom. When it goes red the choice is to shrink the edge graph
// or to change the README, and it has to be MADE rather than absorbed by
// bumping a limit. Every other entry follows the convention above.
//
// THE MAIN ENTRY JOINS THAT RULE (2026-08-21), because it is a published claim
// too and the two numbers had come apart in the worst direction. The README said
// "under 85 kB brotli ... enforced by size-limit in CI" in two places while the
// entry measured 85.22 kB and the gate here was 90 kB: the published figure was
// EXCEEDED, and the gate that was cited as enforcing it enforced something 4.78 kB
// looser, so nothing would have gone red until long after the sentence stopped
// being true. Measured 2026-08-21 against the 0.75.0 dist with `npx size-limit`:
// main 85.22, serverless 67.66, sqlite 70.61, mysql 71.97, mssql 73.33,
// powdb 89.09, cli 1.71, adapters 1.19, prisma-compat 12.78.
//
// So main is 86 kB here and "under 86 kB" in the README, one number in two
// places, 0.78 kB of headroom. That is a TIGHTENING of the gate (90 -> 86), not
// a re-baseline to cover a regression, and it is the only move that makes the
// sentence true without deleting it. When it goes red the same choice applies as
// for serverless: shrink the graph or change the claim, deliberately, in both
// files at once. Do not raise this number to make a build pass.
//
// ALL THREE RE-BASELINED 2026-09-06, at the end of the 0.78.0 review-fix sprint.
// Measured on this build: main 89.41 (limit was 87), serverless 70.67 (was 69),
// prisma-compat 14.28 (was 14). main and serverless are published claims, so
// this is the deliberate choice the notes below say has to be MADE: main 90 kB,
// serverless 71 kB, and the same two numbers moved in README.md (three places),
// site/app/page.tsx (prose and the stat card) and the serverless / batadb / neon
// docs pages in the same commit. prisma-compat is not a claim and follows the
// 5% convention: 14.28 + the 1 kB minimum, rounded up, is 16 kB.
//
// MAIN AND SERVERLESS MOVED AGAIN, ONE kB EACH, at the end of the same sprint's
// REVIEW round (main 90 -> 91, serverless 71 -> 72). Measured on this build:
// main 90.38, serverless 71.30, so both were 0.3-0.4 kB over the limits set
// three days of work earlier. The claims moved with them in the same commit,
// which is the whole point of the rule above: README.md (three places),
// site/app/page.tsx (prose and the stat card), and the serverless / batadb /
// neon docs pages.
//
// Checked the same way BEFORE moving anything, and the answer was the same:
// bundling dist/index.js with esbuild gives 41 modules, the only cli/ entries
// are cli/sql-statements.js and cli/destructive.js (the one sanctioned lib->cli
// import), and no engine module is reachable. So this is not a new edge, it is
// the review round's own code inside modules already in the graph: the
// value-bearing-field redaction table and its two clone paths (errors.ts), the
// upsert identity guard and its three messages (query/compound-unique.ts), the
// rendered-reference where scope (query/where.ts), and the destructive
// scanner's quoting-form and EXECUTE-placement rules, which are in the graph
// through that sanctioned pair.
//
// prisma-compat is unchanged at 16 kB and measures 14.57, which is more
// headroom than the 5% convention gives. It is deliberately NOT tightened here:
// it was set to 16 in the same sprint, tightening a limit twice in one release
// is churn, and it is not a published claim so nothing is stated about it that
// could go stale. Tighten it at the next re-measure.
//
// The growth is +3.27 main, +2.40 serverless, and it is NOT uniform, which is
// the case this note exists to make someone explain. It is explained, and it is
// not a new edge. Checked first, by bundling dist/index.js with esbuild and
// reading the metafile: 41 modules, and the only cli/ entries are
// cli/destructive.js and cli/sql-statements.js, which are the ONE sanctioned
// lib->cli import (schema-sql.ts's destructive-statement refusal, documented in
// CLAUDE.md since 0.36). No engine module is reachable. The extra ~0.9 kB on
// main over serverless is that pair: this sprint taught the destructive scanner
// to classify DYNAMICALLY ASSEMBLED SQL, which is +214 lines in destructive.ts,
// and main carries it while the edge entry does not.
//
// The rest is the shared client/query graph and it is the sprint's own fixes:
// errors.ts +459 lines (the class-22 mapping, the safe-mode scrub for an
// unclassified SQLSTATE, and the Symbol.for brand plus Symbol.hasInstance that
// make instanceof work across the ESM and CJS copies), query/where.ts +277 (the
// keyset cursor seek and the relation-filter target aliasing), query/builder.ts
// +229, query/writes.ts +119 (upsert operator compilation and the update/delete
// identity rule), and query/compound-unique.ts +61.
//
// prisma-compat moved +1.5 kB, its own growth rather than inherited: the array
// orderBy flattening, the empty-OR predicate and the bare-null to-one mapping.
// At 14.28 kB it is still an order of magnitude below the entries that bundle
// the core graph, which is the property this budget exists to guard. If it ever
// jumps toward 60 kB, something started importing core values instead of types.
//
// BOTH CLAIM-PINNED ENTRIES RE-BASELINED 2026-08-22, at the end of the 0.76.0
// review-fix sprint. Measured on this build: main 86.14 (limit was 86),
// serverless 68.27 (limit was 68). Both went red by a few hundred bytes, and
// both are published claims, so this is the deliberate choice the notes above
// say has to be made rather than absorbed: main 87 kB, serverless 69 kB, and
// the README and site sentences moved to the same two numbers in the same
// commit.
//
// The growth is accounted for and it is uniform (+0.92 main, +0.61 serverless),
// which is the signature of the SHARED client/query graph rather than a new
// edge. It is this sprint's core fixes: the relation-target global filter now
// reaching every walker (query/relations.ts, query/where.ts), the `with`-spec
// shorthand unification behind `relationOptions()`, and the pipeline's dialect
// parameter. Checked before accepting it: no engine (mssql/mysql/sqlite/powql)
// and no `cli/` module is reachable from `dist/index.js`, so nothing leaked
// into the graph.
//
// Prior baseline 2026-08-09 at the 0.66.0 SPRINT COMMIT, `npm run build` then
// `npx size-limit`: main 80.57 kB, serverless 64.16 kB, sqlite 67.11 kB,
// mysql 68.24 kB, mssql 69.71 kB, powdb 85.03 kB, prisma-compat 12.42 kB.
//
// The gate went red on five entries before this re-baseline, which is the
// convention working. Growth from the 0.62.0 line is uniform across every entry
// carrying the shared client/query graph: serverless +3.65, mssql +3.69,
// mysql +3.87, sqlite +4.02, powdb +4.08, main +5.03 kB. That is a shared-graph
// change, and it is accounted for: the where/having depth caps
// (query/where-compile.ts), the variable-arity statement marking and its
// `INTERNAL_COMBINATOR` branding that keeps a query's prepared statement unnamed
// when its SQL text can grow without bound, the order-key dedupe and its
// resolved-expression identity, the `buildPartitionLimit` and
// `escapeLikePattern` dialect hooks, the shared vector-threshold validator, the
// per-client error-message mode, and the boolean/json wire rules. main carries
// ~1 kB more than the engines because it also holds the Postgres dialect that
// declares the two new hooks.
//
// prisma-compat moved +0.33 kB, an order of magnitude less than the shared
// graph, which is the property this budget exists to guard: it still takes a
// TurbineClient by value and imports only core TYPES. Its limit is left at
// 13 kB rather than re-baselined, because it did not go red.
//
// Prior baseline 2026-07-28 at the 0.62.0 RELEASE COMMIT, `npm run build` then
// `npx size-limit`: main 75.54 kB, serverless 60.51 kB, sqlite 63.09 kB,
// mysql 64.37 kB, mssql 66.02 kB, powdb 80.95 kB, prisma-compat 12.09 kB.
//
// The gate went red on mssql (by 18 bytes) and prisma-compat (by 1.09 kB)
// before this re-baseline. Growth from the 0.55.0 line is uniform across every
// entry that carries the shared client/query graph: main +3.06, serverless
// +3.06, sqlite +2.99, mysql +3.12, mssql +3.20, powdb +3.25 kB. That is the
// signature of a shared-graph change, and it is accounted for: the privilege
// sentinel and its resolvers plus `assertOrderDirection` (query/types.ts, called
// from every direction site on every engine), the connection-string classifier
// and the typed connection-error mapping with its per-code next steps
// (client.ts + errors.ts), and the `.cause` detail redaction.
//
// prisma-compat moved +3.64 kB, MORE than the shared-graph delta, and that is
// the one number here that is its own growth rather than inherited. It is real
// code, not a leaked import: the runtime option surface it now drives
// (query/option-surface.ts), `$extends` with its client + model components,
// write projections with field-name validation, and the unknown-option
// warnings. The property this budget exists to guard still holds and is the
// thing to check first if this number moves again: at 12.09 kB it remains an
// order of magnitude below the entries that bundle the core graph, so it is
// still taking a TurbineClient by value and importing core TYPES. If it ever
// jumps toward 60 kB, something started importing core values.
//
// Measured 2026-07-27 at the 0.55.0 RELEASE COMMIT, `npm run build` then
// `npx size-limit`: main 72.48 kB, serverless 57.45 kB, sqlite 60.1 kB,
// mysql 61.25 kB, mssql 62.82 kB, powdb 77.7 kB, prisma-compat 8.45 kB.
//
// The gate went red on serverless, sqlite and mysql before this re-baseline,
// which is the convention working. Growth from the 0.54.0 line is uniform:
// main +1.45, serverless +1.43, sqlite +1.37, mysql +1.35, mssql +1.28,
// powdb +1.32 kB, while prisma-compat moved -0.01 kB. Every entry that carries
// the shared client/query graph moved by the same amount and the one entry that
// does not carry it did not move at all, which is the signature of a
// shared-graph change rather than one module ballooning. It is accounted for:
// the temporal-infinity reading (the option, the per-strategy normalization in
// builder.ts and aggregates.ts, and the warning, whose text is long because it
// has to state a data-loss trade), the parser-overwrite warning, and the
// planCacheMode connection-parameter merge. prisma-compat staying flat is the
// property this budget exists to guard: it takes a TurbineClient by value and
// imports only types, so none of the above is in its bundle.
//
// Prior baseline 2026-07-26 at the 0.52.0 RELEASE COMMIT, `npm run build` then
// `npx size-limit`: main 68.78 kB, serverless 53.74 kB, sqlite 56.39 kB,
// mysql 57.68 kB, mssql 59.26 kB, powdb 74.09 kB, prisma-compat 7.53 kB.
//
// The gate went red on five entries before this re-baseline, which is the
// convention working rather than failing: 0.52.0 is a correctness release whose
// fixes land almost entirely in the SHARED client/query graph, so every entry
// moved together. Growth from the 0.50.0 line: main +3.6, serverless +3.6,
// sqlite +3.8, mysql +3.9, mssql +3.8 kB. That uniformity is the signature of a
// shared-graph change and is what makes it believable; ONE entry jumping alone
// would be the thing to investigate. It is accounted for: the two-source column
// type resolution and the untyped-column warning (builder.ts), the symmetric
// createMany row-shape guard (writes.ts), deterministic relation and `_count`
// key seeding (batched-loader.ts), the utcTimestamps process-scope check and
// logQueryParams (client.ts), and the new engine-config.ts forwarding module
// that all three non-Postgres factories now import.
//
// powdb rose more (+5.5 kB), and correctly so: it carries the shared graph plus
// its own PowDB 0.20 work, the datetime `in`/`notIn` equality-chain compiler and
// the per-column capability gates. prisma-compat rose 0.4 kB and stays an order
// of magnitude below the rest, so it is still type-only against the core; its
// limit is unchanged at 9 kB because the measured 7.53 kB is still under it.
//
// Prior baseline 2026-07-25 at the 0.50.0 RELEASE COMMIT, `npm run build` then
// `npx size-limit`, and confirmed byte-identical in CI: main 65.16 kB,
// serverless 50.18 kB, sqlite 52.61 kB, mysql 53.79 kB, mssql 55.45 kB,
// powdb 68.55 kB, prisma-compat 7.15 kB.
//
// This is the SECOND re-baseline in one release, which normally would be the
// smell this convention exists to catch, so the reason is recorded rather than
// waved through. The first set of limits was measured mid-sprint against a
// scratch build; three further changes landed afterwards (the `flatten`
// relation strategy, the cross-strategy value-fidelity coercion, and the
// derived `auto` threshold), so the serverless entry came out 0.18 kB OVER its
// fresh limit and CI went red. The gate worked: it caught real growth that had
// not been measured, rather than noise. Nothing was reduced to make it pass,
// and nothing was raised to hide a regression: the growth is the features
// listed below, and the numbers above are the honest post-feature sizes.
//
// Earlier the same day, mid-sprint: main 62.44 / serverless 47.47 /
// sqlite 49.94 / mysql 51.15 / mssql 52.69 / powdb 65.91 / prisma-compat 7.16.
// Earlier still: main 59.66 / serverless 44.77 /
// sqlite 47.30 / mysql 48.42 / mssql 50.11 / powdb 63.31 / prisma-compat 6.63.
// Prior baseline 2026-07-24 (v0.49.0): main 59.03 / serverless 44.21 /
// sqlite 46.66 / mysql 47.81 / mssql 49.48. Prior 2026-07-23 (v0.47.0):
// main 57.06 / serverless 43.03 / sqlite 45.56 / mysql 46.71 / mssql 48.3.
//
// The full 0.50.0 growth (main 59.03 -> 65.16, +6.1 kB) is accounted for and
// expected: every entry carries the shared client/query graph, and this release
// added many-to-many nested writes (nested-write.ts, the largest single
// addition), the temporal bind rewrite on both the write and where paths, a much
// wider Postgres-type-to-array-cast table, the `flatten` relation strategy, and
// the cross-strategy value-fidelity coercion. Every engine entry moved by about
// the same amount, which is what a shared-graph change looks like; a jump in ONE
// entry would be the thing to investigate. prisma-compat rose 0.5 kB and stays an
// order of magnitude below the rest, so it is still type-only against the core.
//
// `powdb` and `prisma-compat` are NEW entries here: both are published subpath
// exports (package.json `exports`) and both were previously unmeasured, so a
// size regression in either shipped invisibly. prisma-compat is small despite
// being ~1.7K LOC because it takes a TurbineClient by value and imports only
// types from the core, so the client/query graph is not in its bundle: that
// property is worth guarding, and this budget is what guards it.
// SQLITE, MYSQL AND MSSQL +1 kB EACH (0.79.0, query-event coverage). Measured
// on this build: main 90.89 (91), serverless 71.94 (72), sqlite 74.99 (was 75),
// mysql 76.08 (was 76), mssql 77.61 (was 77); on 0.78.0 main they were 90.38,
// 71.30, 74.37, 75.53, 76.81. The growth is uniform across every entry that
// carries the client graph (+0.5 to +0.8 kB), which is the signature of shared
// code rather than a new edge, and it is accounted for: src/query-events.ts (the
// $tag scope and the statement-event helpers) and the reporting paths in
// client.ts (raw / rawQuery / pipeline / transaction batch) and typed-sql.ts.
// It was TRIMMED first to keep both published claims true (main under 91,
// serverless under 72, both unchanged); the three engine entries are not claims,
// so they move by the 1 kB minimum instead. Note main and serverless now have
// 0.11 and 0.06 kB of headroom: the next change to the shared graph decides the
// claim, per the rule above.
// EVERY CLIENT-GRAPH ENTRY RE-BASELINED 2026-09-27, at the 0.80.0 release.
// Measured on this build against the PUBLISHED 0.79.1 tarball, same config:
// main 90.79 -> 92.50 (+1.71), serverless 71.90 -> 73.54 (+1.64), sqlite
// 75.04 -> 76.74, mysql 76.10 -> 77.79, mssql 77.53 -> 79.26 (each about +1.7),
// powdb 93.54 -> 95.66 (+2.12), prisma-compat 14.62 -> 14.91, cli and adapters
// flat. Uniform across every entry that carries the client graph, which is the
// shared-code signature, and checked the same way as before: bundling
// dist/index.js gives 44 modules, the only cli/ entries are still the sanctioned
// destructive.js / sql-statements.js pair, and no engine module is reachable.
// The two new modules are connection-guard.js and checkout.js. The growth is
// this release's features, all in the shared graph: the connection guard and
// the stale-connection settle (connection-guard.ts), the BEGIN retry
// (checkout.ts), the read retry (query/builder.ts), $listen reconnect with
// backoff (realtime.ts), select/omit on single-row writes (query/writes.ts,
// builder.ts), the code-less connection-loss classification (errors.ts), and
// the filtered-upsert refusal. powdb's extra 0.4 kB is its own: the one-statement
// aggregate plan and the lookup-first upsert. prisma-compat's +0.29 is the
// write projection it now passes down.
//
// Nothing here could be trimmed without removing a feature, so main and
// serverless, both published claims, move deliberately: main 93 kB, serverless
// 74 kB, and README.md (three places), site/app/page.tsx (prose and the stat
// card) and the serverless / batadb / neon docs pages move to the same two
// numbers in this commit. The three SQL engine entries and powdb follow the
// latest precedent (0.79.0), measured plus the 1 kB minimum, rounded up: sqlite
// 78, mysql 79, mssql 81, powdb 97.
// EVERY ENTRY RE-BASELINED 2026-10-13, at the 0.90.0 release, and by far the
// largest move this file records. Measured on this build against main at the
// 0.81 line (d9b06dd), same config: main 92.94 -> 145.53 (+52.6), serverless
// 73.99 -> 114.08 (+40.1), sqlite 121.43, mysql 121.74, mssql 123.14,
// powdb 143.27 (each about +43 to +48), prisma-compat 18.38, cli 1.85,
// adapters 1.19.
//
// It is accounted for, module by module, from an esbuild metafile. On the edge
// entry about 27 kB of the growth is new code and about 10 kB is new message
// text, net of a 5.3 kB saving 0.90 already made (the catalog reader left the
// edge graph). The largest contributors are query/writes.js (createMany sizing,
// the onConflict bulk upsert, expression SET compilation, the MySQL re-read
// safety rules), query/builder.js (cursor planning, protocol-cancel timeouts,
// the one-deadline multi-statement write), client.js (the transaction runner,
// sessionContext validation, pooler detection, logger and diagnostics wiring)
// and eleven NEW modules: query/expr.js, transaction-state.js,
// global-filters-config.js, query/normalize-args.js, transaction-control.js,
// query/row-lock.js, supplied-pool-types.js, query/stream-idle.js,
// diagnostics.js, logger.js and query/table-client.js. The explicit engine
// capabilities add about 0.5 kB per entry. main carries about 7 kB more growth
// than serverless: the schema tooling (generate.js, schema-sql.js,
// schema-builder.js and the destructive scanner) grew with the release's
// codegen and defineSchema validation.
//
// Checked the same way as every earlier move: bundling dist/index.js gives 58
// modules, the only cli/ entries are still the sanctioned destructive.js /
// sql-statements.js pair, and no engine module is reachable; dist/serverless.js
// gives 45 modules with no cli/ or engine module at all.
//
// Two measured reductions were deliberately NOT taken in this release. Removing
// esbuild's lazy-init wrappers (a registration slot in place of builder.ts's
// dynamic import of client.ts) saves about 1 kB per entry and changes no public
// behavior, but it touches the transaction path and was left for 0.91 rather
// than landed at the release commit. Moving generate / introspect / schemaDiff /
// schemaPush to a `turbine-orm/schema-tools` subpath saves 20.8 kB on main and
// nothing anywhere else, and it is a breaking import change for a figure a
// tree-shaking bundler already drops (see the next paragraph).
//
// THE MAIN ENTRY'S NAME WAS WRONG, and is corrected here. It said
// `import { TurbineClient } from 'turbine-orm'` while measuring the WHOLE
// barrel: size-limit bundles a file's full graph unless `import` is set. The
// entry is renamed to say what it measures, and the tree-shaken
// `import { TurbineClient }` is now its own entry, 113.88 kB on this build,
// because a tree-shaking bundler drops the schema tooling a query-only
// application never calls. The published claim stays on the barrel: it is the
// conservative figure, and it is the number every earlier release published.
// The published 0.81.0 tarball measures 74.03 kB for the tree-shaken import,
// the same as its serverless entry, so this one grew 74.03 -> 113.88.
//
// main and serverless are published claims, so both move deliberately and in
// the same commit as README.md (three places), site/app/page.tsx (prose and
// the stat card) and the serverless / batadb / neon docs pages: main 147 kB,
// serverless 116 kB. Each is the measured figure rounded up plus 1 kB, rather
// than the bare round-up of earlier moves, so a review fix landing after this
// measurement does not force a second claim change in the same release. Every
// other entry follows the 5% convention at the top of this file: sqlite 128,
// mysql 128, mssql 130, powdb 151, prisma-compat 20, the tree-shaken client
// 120; cli and adapters are unchanged.
// EVERY SQL ENTRY LOWERED 2026-10-13, for 0.90.1: the first reduction this file
// records that is not a feature removal. query/builder.ts reached
// TransactionClient through `await import('../client.js')`, and a bundler that
// does not split code (esbuild, so this measurement) inlines the target and
// wraps client.ts and its whole static graph in lazy-init closures to keep it
// lazy. client.ts now registers the class in src/transaction-client-slot.ts when
// it is evaluated, and the import-cycle check refuses a dynamic import of
// client.ts from query/ or cli/. Measured in two scratch copies of the same
// commit, `npm run build` then `npx size-limit`, before -> after: main
// 145.79 -> 144.51, the tree-shaken client 114.05 -> 112.85, serverless
// 114.15 -> 112.95, sqlite 121.29 -> 120.29, mysql 121.86 -> 120.73, mssql
// 123.21 -> 121.96, prisma-compat 18.38 -> 18.09, cli and adapters flat.
// powdb dropped once powql.ts read the same slot and powdb.ts imported
// powql.js statically (it already re-exported it): 143.50 -> 142.20. The
// import-cycle check now refuses a dynamic import of any of the package's own
// modules from library code, so no entry can grow the wrappers back.
//
// main and serverless are published claims and move with README.md (three
// places), site/app/page.tsx (prose, stat card and table) and the serverless /
// batadb / neon docs pages, on the 0.90.0 rule (measured, rounded up, plus
// 1 kB): main 146, serverless 114. The rest follow the 5% convention: the
// tree-shaken client 119, sqlite 127, mysql 127, mssql 129, powdb 150.
// prisma-compat stays at 20 (its 1 kB minimum headroom rounds to 20).
// MAIN AND SERVERLESS MOVED 2026-10-14, at the 0.91.0 release. Measured with
// `npm run build` then `npx size-limit`, against a scratch copy of the 0.90.2
// release commit (91484a2) built the same way: main 145.08 -> 146.54 (+1.46),
// serverless 113.43 -> 114.88 (+1.45), the tree-shaken client 113.34 -> 114.73,
// sqlite 120.70 -> 122.14, mysql 121.17 -> 122.50, mssql 122.43 -> 123.84,
// powdb 142.69 -> 144.03. Uniform across the client graph, no new module: the
// growth is the release's two features in modules already in it, the
// count-only createMany (query/writes.js, query/builder.js, the size split for
// chunked inserts) and expression percentiles (query/expr.js's read compile and
// secondsBetween, query/aggregates.js's expression plans), most of it the
// refusal messages. Cutting those messages was the only trim available, and a
// refusal that does not say what to do instead costs more than 1.5 kB, so both
// published claims move, on the 0.90.0 rule (measured, rounded up, plus 1 kB):
// main 148, serverless 116, with README.md (three places), site/app/page.tsx
// (prose, stat card and table) and the serverless / batadb / neon docs pages in
// the same commit. Every other entry is still inside its limit and is unchanged.
// MAIN AND SERVERLESS MOVED 2026-10-15, for 0.92.0. Measured with `npm run build`
// then `npx size-limit` on the release branch: main 146.54 -> 147.53 (+0.99),
// serverless 114.88 -> 115.90 (+1.02), the tree-shaken client 114.73 -> 115.81,
// sqlite 122.14 -> 123.20, mysql 122.50 -> 123.68, mssql 123.84 -> 124.95, powdb
// 144.03 -> 145.23. Uniform across the client graph, no new module: it is the
// one-pass positional decoder in query/relations.js (a per-shape plan builder
// beside the row parser it replaces, which stays as the fallback for shapes the
// plan declines) and the date fast path in query/utils.js. That is the release's
// L2 nested-read speedup (1.86x -> 1.33x of hand-written SQL on the benchmark
// box), so both published claims move on the 0.90.0 rule (measured, rounded up,
// plus 1 kB): main 149, serverless 117, with README.md (three places) and the
// serverless / batadb / neon docs pages in the same commit. Every other entry is
// still inside its limit and is unchanged.
export default [
  {
    name: 'libsql seed entry: turbine-orm/libsql/seed (local native transaction callback)',
    // New entry only: esbuild 0.28.2, Node CJS, minified 451729 B /
    // Brotli-q11 122696 B, pg and the optional native peer external.
    // Measured + 5% rounds up to 129 kB; existing limits stay fixed.
    path: 'dist/libsql-seed.js',
    limit: '129 kB',
    ignore: [...PG, '@libsql/client/node'],
    modifyEsbuildConfig: nodePlatform,
  },
  // Four new optional entries only; original limits below remain unchanged.
  ...optionalPgSizes,
  {
    name: "main entry, the whole 'turbine-orm' barrel",
    path: 'dist/index.js',
    // Same number as the README's claim, on purpose. See the note above.
    // Typed SQLite generation and native-stream guards add 719 B against
    // e752dbf under the same build/toolchain: main 148386 -> 149105 B,
    // serverless 116735 -> 116946 B. The two new graph modules are the split
    // temporal/PG parser leaves; neither graph gains an engine driver.
    // Shared pull cleanup and generator templates were consolidated first.
    // Deliberately revise the main README claim to 150 kB for this added API;
    // retain the 117 kB edge claim and every other existing budget.
    limit: '157 kB',
    // 0.96.1: the shared loader now keeps one database order per parent,
    // stitches sparse links directly and skips discarded descendants. Nested
    // connect batches include target checks and per-row fallbacks. Compared
    // to e59f2aa with the same toolchain: main 155.90 -> 156.71 kB, SQLite
    // 133.88 -> 134.80, better-sqlite3 135.51 -> 136.39, PowDB 150.75 ->
    // 151.60. Round only these four up; keep the edge claim and other caps.
    // RAISED 2026-11-15, 154 -> 156 kB, a recorded decision, with the README
    // claim. One relation derivation for every engine and `defineSchema`
    // (catalog-metadata.ts `deriveRelations`), measured with `npm run build`
    // then `npx size-limit` against 153839 B before it: main 154481 B (+642)
    // at the branch's final head. That is the shared derivation and its
    // code-point name comparator, `defineSchema` keeping its relations in
    // declaration order, and PostgreSQL's constraint-name rules (explicit and
    // other constraint names reserved first, 63-byte names, the junction
    // primary-key check).
    // Two trims, a shorter constraint-name function and a plain string
    // comparator, each made one of the two failing entries larger in brotli
    // and were reverted. 156 and not 155: the measured-round-up plus 1 kB policy.
    // RAISED 2026-11-14, 152 -> 154 kB, a recorded decision, with the README
    // claim. Release 0.94.0's correctness and read-path work, measured with
    // `npm run build` then `npx size-limit` against 150611 B before it:
    // main 152964 B (+2353). The parts, each measured on its own branch:
    // transaction outcome settlement and E021 (+656), the array-column rule
    // and the upsert conflict-target rule (+754), the token reader for
    // catalog text that introspection and schemaDiff share (+420), one-pass
    // array-row reads on PostgreSQL (+347), the object relation decode plan
    // (+307), unique foreign key relation naming off PostgreSQL (+176).
    // Brotli does not add these up exactly. Each part was cut before it was
    // accepted; what is left is behaviour and the messages that state it.
    // 154 and not 153: the measured-round-up plus 1 kB policy below. At 153
    // the gate had 36 B of headroom, and equivalent code moves this bundle's
    // brotli size by more than that.
    // MySQL column-local ENUM literal unions add 298 B of offline generation:
    // main 149966 -> 150264 B, including shared-column identity correctness,
    // with the same toolchain and measurement graph (initial candidate 150384 B).
    // Deliberately revise both README main claims to 152 kB, following the
    // measured-round-up plus 1 kB policy. Query-only, edge and runtime entries
    // stay byte-identical; all other 24 caps and measurement rules stay fixed.
    ignore: PG,
    modifyEsbuildConfig: nodePlatform,
  },
  {
    name: "client import, import { TurbineClient } from 'turbine-orm' (tree-shaken)",
    // What a bundled application that only queries pays: the barrel minus the
    // schema tooling (generate, introspect, schemaDiff, schemaPush). Not a
    // published claim, so it follows the 5% convention. If it ever approaches
    // the barrel, something in the client graph started importing the
    // tooling. Added 2026-10-13, see the 0.90.0 note above.
    path: 'dist/index.js',
    import: '{ TurbineClient }',
    // RAISED 2026-11-14, 119 -> 125 kB: measured 118862 B after release
    // 0.94.0's client-graph work (see the main entry's note), and this entry
    // follows the 5% convention, which 119 no longer gave it.
    limit: '125 kB',
    ignore: PG,
    modifyEsbuildConfig: nodePlatform,
  },
  // RAISED 2026-11-13, 117 -> 118 kB, a recorded decision. Truthful native pg
  // transaction outcomes: a COMMIT sent and never answered is the new
  // TransactionOutcomeUnknownError (E021) instead of a claimed rollback, an
  // unacknowledged cleanup is no longer reported as rolled back, and a
  // deadline whose cancel or rollback was not confirmed is outcome 'unknown'.
  // Measured with `npm run build` then `npx size-limit`: serverless 116997 ->
  // 117270 B (+273; the error class alone is 108 B), main 150611 -> 150943 B.
  // The two transaction APIs' settlement was merged into one function and the
  // transaction-control trace wrappers into one first; what is left is the
  // error class and the outcome messages, and cutting the rest would mean
  // cutting guidance from unrelated messages. The claim moves with the gate:
  // README.md (two places) and the serverless / batadb / neon docs pages.
  {
    name: 'edge entry, turbine-orm/serverless (+ client graph)',
    // The shared client/query graph carries the multi-dialect seam (the
    // resultStrategy output/reselect executor branches + the additive relation /
    // pagination dialect-hook dispatch). These are tiny and engine-neutral, but
    // the edge bundle includes the query builder, so the budget gets a small bump.
    path: 'dist/serverless.js',
    limit: '122 kB',
    // RAISED 2026-12-08, 121 -> 122 kB, a recorded decision, with the claim
    // (README.md and the serverless / batadb / neon docs pages). The paged
    // relation tiebreak (query/relation-names.ts `pageTiebreakOrderBy`, plus
    // the loader's case-insensitive direction read) lives in the shared query
    // graph: 120713 -> 121068 B (+355); main 155586 -> 155903 B (+317), still under 156 kB. It is what lets the batched loader bound a
    // paged relation per parent in the database instead of fetching every
    // child, and makes the join and batched plans page the same rows, so the
    // bytes buy a correctness property, not a convenience. A tighter rewrite
    // of the new code measured 57 B smaller and was still 11 B over, so the
    // clearer version was kept.
    // RAISED 2026-11-18, 120 -> 121 kB, with the claim (README.md and the
    // serverless / batadb / neon docs pages). Prisma-compat parity (shared
    // client graph: nested-write defaults, URL
    // schema/pool parameters, ordered transaction statements): 119552 -> 120818 B (+1266).
    // RAISED 2026-11-14, 118 -> 119 kB, a recorded decision, with the claim
    // (README.md and the serverless / batadb / neon docs pages). On top of
    // the transaction outcome work above (now +492 with its later fixes):
    // the array-column and upsert rules (+636), one-pass array-row reads
    // (+282) and the object relation decode plan (+330) all live in the
    // shared query graph this entry bundles. Measured 116997 -> 118753 B.
    // RAISED 2026-11-14, 119 -> 120 kB, with the published edge claim, for
    // two changes measured separately. Straight-line scalar operand
    // compilation and a verified last-projection plan remove fixed costs from
    // small reads (edge 118.77 -> 119.03 kB). The `optimisticLock` and
    // pipeline correctness fixes add about 119 B more: an `update` with
    // relation writes hands `optimisticLock` to the parent's UPDATE (and
    // refuses a version column in `data` before its transaction opens), and a
    // pipeline whose COMMIT went with the batch reports an unanswered COMMIT
    // as unknown instead of as a lost connection. Other caps stay fixed.
    ignore: PG,
    modifyEsbuildConfig: nodePlatform,
  },
  {
    name: 'sqlite entry, turbine-orm/sqlite (node:sqlite + client graph)',
    path: 'dist/sqlite.js',
    limit: '135 kB',
    // Early view-write refusal before nested effects: 127101 B (+103 B).
    // Restore the documented 5% engine headroom, rounded to a whole kB.
    ignore: [...PG, 'node:sqlite'],
    modifyEsbuildConfig: nodePlatform,
  },
  {
    // New optional graph: 128.17 kB at introduction, rounded with 5% headroom.
    // The native peer's installed bytes are measured separately, not counted as zero.
    name: 'optional better-sqlite3 entry (peer excluded; installed native bytes measured separately)',
    path: 'dist/better-sqlite3.js',
    limit: '137 kB',
    // Prisma-compat parity, same shared graph: 134153 -> 135212 B (+1059).
    ignore: [...PG, 'better-sqlite3'],
    modifyEsbuildConfig: nodePlatform,
  },
  {
    name: 'mysql entry, turbine-orm/mysql (client graph; mysql2 lazy-loaded)',
    path: 'dist/mysql.js',
    limit: '134 kB',
    // Shared early view-write refusal: 127091 B (+159 B); 5% engine headroom.
    // mysql2 is an optional peer loaded via a dynamic import in the factory, so
    // it is never in the static graph, exclude it (and pg) from the footprint.
    ignore: [...PG, 'mysql2', 'mysql2/promise'],
    modifyEsbuildConfig: nodePlatform,
  },
  {
    name: 'mssql entry, turbine-orm/mssql (client graph; mssql lazy-loaded)',
    path: 'dist/mssql.js',
    // Slightly larger than the other engines: the FOR JSON PATH relation generator
    // and the INFORMATION_SCHEMA/sys introspector add real code (no extra deps).
    // RAISED 2026-11-14, 129 -> 130 kB, a recorded decision. Nothing engine
    // specific was added: this entry bundles the shared client and query
    // graph, which grew with release 0.94.0's transaction, array, upsert and
    // read-path work (see the main and edge notes). Measured 128046 -> 129708 B.
    // RAISED 2026-11-14, 130 -> 131 kB, for two changes measured separately.
    // The extended-protocol pipeline now settles when its connection closes
    // mid-batch (it used to wait forever and hold its pool slot), about 90 B on
    // every entry carrying the client graph. The shared scalar compiler and
    // projection-plan reuse remove fixed costs from small reads, about 240 B.
    // No SQL Server driver code was added. The 0.94.0 size table moves with it.
    // RAISED 2026-11-15, 131 -> 138 kB, a recorded decision. The SQL Server
    // introspector now hands its catalog facts to the one relation derivation
    // every engine shares, and names a constraint SQL Server generated as
    // PostgreSQL would, after its explicit check and key constraint names:
    // measured 130632 -> 131485 B (+853) at the branch's final head. This
    // entry is not a published claim, so it takes the 5% engine headroom the
    // sqlite and mysql entries already have instead of another 1 kB step.
    limit: '138 kB',
    // mssql is an optional peer loaded via a dynamic import in the factory, so it
    // is never in the static graph, exclude it (and pg) from the footprint.
    ignore: [...PG, 'mssql'],
    modifyEsbuildConfig: nodePlatform,
  },
  {
    name: 'powdb entry: turbine-orm/powdb (client graph + PowQL generator)',
    // The largest entry: it carries the whole client/query graph AND powql.ts,
    // a second, parallel query generator for a non-SQL language.
    path: 'dist/powdb.js',
    limit: '152 kB',
    // Prisma-compat parity, same shared graph: 149211 -> 150234 B (+1023).
    // Both PowDB drivers are optional peers behind dynamic imports (the
    // networked client and the embedded napi addon), so neither is in the
    // static graph.
    ignore: [...PG, '@zvndev/powdb-client', '@zvndev/powdb-embedded'],
    modifyEsbuildConfig: nodePlatform,
  },
  {
    name: 'cli entry: turbine-orm/cli (config helper only)',
    // `turbine-orm/cli` exports defineConfig/loadConfig, not the CLI itself
    // (the bin is dist/cli/index.js and ships whole either way). Measured
    // 2026-08-02 at 1.71 kB. The budget guards the same property as
    // prisma-compat's: this entry must stay an order of magnitude below the
    // core-graph entries. A turbine.config.ts imports it, so if it ever pulls
    // the client/query graph, every config load pays for the whole ORM.
    path: 'dist/cli/config.js',
    limit: '3 kB',
    ignore: PG,
    modifyEsbuildConfig: nodePlatform,
  },
  {
    name: 'adapters entry: turbine-orm/adapters (operation overrides only)',
    // Thin per-engine operation overrides (cockroachdb/yugabytedb SQL swaps)
    // with no core-graph import. Measured 2026-08-02 at 1.13 kB. Previously
    // unmeasured, so a core import creeping in shipped invisibly; these two
    // were the only published subpaths without a budget.
    path: 'dist/adapters/index.js',
    limit: '3 kB',
    ignore: PG,
    modifyEsbuildConfig: nodePlatform,
  },
  {
    name: 'prisma-compat entry: turbine-orm/prisma-compat (adapter only)',
    // A pure shim: it wraps a TurbineClient the caller already has, so the core
    // graph is NOT bundled with it. If this number jumps toward the other
    // entries, something started importing core values instead of core types.
    path: 'dist/prisma-compat.js',
    limit: '21 kB',
    // Parity gaps closed in the shim itself (nested and filtered _count, include on
    // writes, fragment composition, turbineOf/bindTransaction): 18183 -> 20606 B (+2423).
    // Still type-only imports from core.
    ignore: PG,
    modifyEsbuildConfig: nodePlatform,
  },
  {
    name: 'sql entry: turbine-orm/sql (standalone composition)',
    // Measured 2026-11-06 with esbuild 0.28.2, minified, Brotli quality 11:
    // ESM 2105 B / 808 B compressed; Node CJS 2612 B / 1029 B compressed.
    // One input module, no imports. The Node/CJS gate follows the minimum
    // 1 kB headroom convention rounded up; existing entry limits stay fixed.
    path: 'dist/sql.js',
    limit: '3 kB',
    modifyEsbuildConfig: nodePlatform,
  },
  {
    name: 'libsql entry: turbine-orm/libsql (local native client graph)',
    // Measured 2026-11-06: 450845 B minified Node CJS / 122326 B Brotli-q11,
    // 59 inputs. pg and the optional native peer are external; this is library
    // footprint, not total installation cost. 5% headroom rounds up to 129 kB.
    path: 'dist/libsql.js',
    limit: '129 kB',
    ignore: [...PG, '@libsql/client/node'],
    modifyEsbuildConfig: nodePlatform,
  },
  {
    name: 'libsql generation entry: turbine-orm/libsql/generate',
    // Same measurement: 47919 B minified / 13579 B Brotli-q11, 12 inputs.
    // The minimum 1 kB headroom rounds up to 15 kB. Existing limits stay fixed.
    path: 'dist/libsql/generate.js',
    limit: '15 kB',
    ignore: PG,
    modifyEsbuildConfig: nodePlatform,
  },
  {
    name: 'libsql catalog entry: turbine-orm/libsql/introspect',
    // Measured 2026-11-06 with esbuild 0.28.2: minified Node CJS 28231 B,
    // Brotli-q11 9205 B (9189 B after size-limit wrapper adjustment), 17 inputs.
    // pg and the optional native peer stay external. Minimum 1 kB headroom
    // rounds up to 11 kB; every existing entry limit remains unchanged.
    // RAISED 2026-11-16, 11 -> 12 kB, a recorded decision. The shared SQLite
    // constraint-name reader now reserves every constraint the CREATE TABLE
    // text names and cuts explicit names to PostgreSQL's 63 bytes, and an
    // automatic many-to-many now needs both junction keys to reference their
    // targets' primary keys. Measured with `npm run build` then
    // `npx size-limit`: 10837 -> 11020 B (+183). Two trims came first (no
    // clipping of table and column names, an unconditional clip); counting
    // UTF-8 bytes with TextEncoder was larger in brotli and was reverted. Not
    // a published claim, so 5% headroom, rounded up. 11089 B at the branch's
    // final head, which also reads foreign-key references in the catalog's
    // spelling.
    path: 'dist/libsql/introspect.js',
    limit: '12 kB',
    ignore: [...PG, '@libsql/client/node'],
    modifyEsbuildConfig: nodePlatform,
  },
  {
    name: 'core entry: turbine-orm/core (supplied transport, no driver)',
    // Measured on the combined integration: 100535 B Brotli (size-limit Node CJS),
    // 41 inputs. The new entry gets 5% headroom rounded up to 106 kB.
    // No driver is excluded: accidental imports count toward this budget.
    path: 'dist/core.js',
    limit: '106 kB',
    modifyEsbuildConfig: nodePlatform,
  },
  {
    name: 'D1 entry: turbine-orm/d1 (Worker binding and shared query graph)',
    // Same measurement: 105080 B Brotli (size-limit Node CJS), 46 inputs.
    // 5% headroom rounds up to 111 kB. All eighteen existing limits stay fixed.
    path: 'dist/d1.js',
    limit: '111 kB',
    modifyEsbuildConfig: nodePlatform,
  },
  {
    name: 'D1 catalog entry: turbine-orm/d1/introspect',
    // Branch fixture, esbuild 0.28.2 / size-limit 12.1.0 Node CJS: 9067 B
    // Brotli. Minimum 1 kB headroom rounds up to 11 kB. All twenty existing
    // budgets and coverage floors remain unchanged.
    path: 'dist/d1/introspect.js',
    limit: '11 kB',
    modifyEsbuildConfig: nodePlatform,
  },
  {
    name: 'D1 generation entry: turbine-orm/d1/generate',
    // Measured esbuild 0.28.2 / size-limit 12.1.0 Node CJS: 14320 B
    // Brotli. Minimum 1 kB headroom rounds up to 16 kB. Existing limits stay fixed.
    path: 'dist/d1/generate.js',
    limit: '16 kB',
    ignore: PG,
    modifyEsbuildConfig: nodePlatform,
  },
  {
    name: 'D1 migrations entry: turbine-orm/d1/migrate',
    // Local D1 migration measurement: esbuild Node CJS, Brotli-q11 ~3.2 kB, 2 inputs.
    // Separate optional gate with >=1 kB headroom; all24 existing gates unchanged.
    path: 'dist/d1/migrate.js',
    limit: '5 kB',
    modifyEsbuildConfig: nodePlatform,
  },
];
