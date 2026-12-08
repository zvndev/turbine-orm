# Advisors behind `turbine doctor`

Read this before editing the modules it covers. Nothing loads it automatically. It continues the root `CLAUDE.md`, whose rules still apply.

```
src/
  index-advisor.ts , Missing-FK-index advisor. Derives every column set relations probe
                      (hasMany/hasOne child FKs, belongsTo reference keys, m2m junction keys)
                      from SchemaMetadata and checks each against the table's indexes/PK
                      (`findMissingRelationIndexes`). Consumed by `turbine doctor` (CLI report
                      + `--fix` migration) and the dev-mode runtime warning in query/builder.ts
                      (`missingIndexForRelation`, gated on `schemaHasIndexInfo` to avoid
                      false positives on `defineSchema`-only metadata).

  plan-divergence.ts, Cached-plan divergence advisor (0.56), doctor's third question about a
                      probe column: "this column's distribution makes a NAMED prepared
                      statement's generic plan unsafe". Pure (no pg import, no
                      EXPLAIN): reads relpages/reltuples plus the pg_stats rows collected by
                      index-stats.ts (`StatsSnapshot.columnStats`, gated on
                      `options.distributionColumns`, which the CLI fills from
                      `collectDivergenceCandidateColumns` + `collectDivergenceOrderColumns`)
                      and scores ONE shape, `WHERE col = $1 ORDER BY <other indexed column>
                      LIMIT $n`, on TWO branches (`PlanDivergenceFinding.branch`).
                      `sparse-value` (0.56, an index serves the equality): the
                      generic estimate `rows / n_distinct` sits ABOVE the plan boundary
                      `crossoverRows = sqrt(limit x relpages)` while real values sit below it.
                      Gates: the wrong plan must walk >= `minWalkPages` (50) AND >=
                      `minWalkFraction` (10%) of the table.
                      `unindexed-filter` (0.57, NO index serves the equality) is a THIRD
                      mechanism, not a variant: the good plan is a SEQ SCAN the generic plan
                      will not choose (custom seq scan + top-N sort bounded by pages, generic
                      keeps the ordered PK walk and fetches ~every tuple). Gates: rarest
                      bucket < assumedLimit AND `minGenericTupleWalk` (10,000) tuples, no
                      generic-side gate (measured: an unknown LIMIT discounts the ordered scan
                      10x whatever the child estimate is). It used to be dropped by a shape
                      gate BEFORE the considered counter, so the whole unindexed population
                      was outside both the findings and the notices. Branch-shaped fields are
                      OPTIONAL, never zero-filled; both branches sort on estimated EXTRA
                      BUFFER ACCESSES (a 0.57 reordering of existing sparse findings).
                      "Served by an index" = valid, non-partial, non-expression, leading
                      column, access method btree OR HASH (a hash index gives the same bitmap
                      path, measured 7 buffers); brin/gin/gist leading the column is scored by
                      neither rule and emits a notice. `orderColumnCorrelation` +
                      `heapNearlyOrdered` (0.57) disclose the branch's known false positive: a
                      heap in near-exact orderColumn order reads ~1.2x where a scattered one
                      reads ~80x, and the two are one sampled fifth decimal apart, so the
                      statistic QUALIFIES a finding and never suppresses one.
                      Findings carry the diagnostic SQL
                      whose FIRST step reads `pg_prepared_statements.generic_plans` (a finding
                      is EXPOSURE, not an incident: `auto` promotes only when the generic plan
                      is not estimated to cost more, which on many of these shapes it is).
                      DELIBERATELY not modelled: the opposite (dense, physically clustered)
                      direction. A second rule for it existed and was removed after live
                      measurement inverted its SIGN twice; the discriminator is where in the
                      heap a value's rows sit and no pg_stats input carries that. No `--fix`,
                      and it gates on ANALYZE freshness (last_analyze), never on the
                      `stats_reset` counter gate the cost tiers use.

  plan-flip-probe.ts, The REACHABILITY half of the divergence check (0.58). plan-divergence
                      answers "IF it flips, how bad"; this answers "CAN it flip", which
                      0.57 shipped without and got right 6 times in 13 on a real schema
                      (39 findings). Every false positive had one signature: the generic
                      plan keeps the same SEQ SCAN the good plan chose, so there is nothing
                      to diverge to. Split like index-stats.ts: PURE half
                      (`buildFlipProbeSql` / `verdictFromPlanJson` / `applyFlipVerdicts` /
                      `needsFlipProbe`, no pg import) plus a COLLECTOR (`probePlanFlips`).
                      Asks ONE question per finding, `EXPLAIN (FORMAT JSON)` with NO
                      ANALYZE (plans and discards, executes nothing) under
                      `force_generic_plan` only: the custom plan is not needed because a
                      generic seq scan refutes the claim on its own, which also removes the
                      need for a rare VALUE that statistics do not carry (`NULL` is safe
                      precisely because a generic plan ignores the value). LIMIT stays bound
                      as `$2`, the shape Turbine emits; an inlined limit takes a different
                      planner path. `unindexed-filter` findings only (sparse-value was 6/6
                      in 0.56, no measured precision problem to spend a round trip on).
                      Uses a pg `Client`, NOT a one-connection Pool: this is ONE transaction
                      over many statements, and node-postgres discards an errored connection
                      and hands out a fresh one, so through a pool the first failing probe
                      silently ends the txn and every later SAVEPOINT fails (caught by the
                      savepoint-recovery test, not by review). Failure is NEVER a silent
                      drop: error/timeout/unparseable -> 'unknown' -> finding SURVIVES with
                      a notice, and each probe is savepointed. REFUTATION RULE (0.59, the
                      0.58 one was half of it): the question is "is the generic plan the
                      ordered index walk the finding claims", and there are TWO independent
                      grounds for no: a `Sort` above the TARGET's scan (bounds cost by match
                      count, not by walk distance, whatever access feeds it) OR a `Seq Scan`
                      at the target itself. 0.58 shipped only the second, so every LOW-estimate
                      column with ANY usable index survived, since those plan as
                      `Limit > Sort > Bitmap Heap Scan` and never reach a seq scan (live case:
                      `btree (col) WHERE col IS NOT NULL`, which an equality predicate
                      IMPLIES, so the partial index is fully usable). NOT "exclude partial-index
                      columns": a partial index whose predicate is NOT implied cannot serve the
                      query and its column is a genuine finding (one measured at 19,961x); the
                      plan already carries the answer and cannot drift from PG's implication
                      rules. `Incremental Sort` does NOT refute (index supplies a PREFIX of the
                      order, so still partly the bad shape) and a `Sort` elsewhere in the plan
                      does not either; over-refuting deletes real findings INVISIBLY, so KEEP is
                      the safe direction. DELIBERATELY not an arithmetic gate: the natural rule
                      (generic estimate must exceed assumedLimit) is measured WRONG, the
                      boundary sits between estimates 3 and 4 on a 247-page fixture and
                      moves with the table since it is a cost comparison; a closed-form gate
                      was attempted and failed its own out-of-sample prediction.
```
