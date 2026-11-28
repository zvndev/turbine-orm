/**
 * Runs after `next build` (package.json "build"). Brings the docs search index on Headband in
 * step with the docs this build rendered (lib/docs-search).
 *
 * It reads the prerendered pages wherever the build left them: under .next/server/app on a plain
 * build, under .next/server/route-cache on Vercel, whose builds run Next's adapter.
 *
 * It syncs only on a Vercel production build with TURBINE_DOCS_ADMIN_KEY set (a branch admin
 * key of the docs search project, production env only), or when DOCS_SEARCH_SYNC=1 asks for it.
 * A sync that fails warns and never fails the build: the live index then keeps the docs it had,
 * and the search box still works.
 *
 * A Vercel preview build builds the records as a check and writes nothing. Records that do not
 * look whole fail the preview, so a layout change that would empty the search shows on its pull
 * request, before production. Every other build skips it with one line.
 *
 * Plain Node with type stripping (Node 22.18 or later), so the build needs no TypeScript runner:
 *
 *   node scripts/docs-search-sync.ts --dry-run [--out records.json]
 *     builds the records from .next and prints what it would send, without a key
 *   node scripts/docs-search-sync.ts --strict
 *     exits 1 on a failure, for a run by hand
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DOCS_SEARCH_INDEX } from '../lib/docs-search/config.ts';
import { recordsProblem, syncDocsIndex, syncPlan } from '../lib/docs-search/sync.ts';

/** A build's server output: the prerendered docs are somewhere under it (built-pages.ts). */
const SERVER_DIR = path.join(process.cwd(), '.next', 'server');
/** The whole sync, end to end. A build never waits longer than this for it. */
const OVERALL_TIMEOUT_MS = 120_000;

const args = process.argv.slice(2);
/** A preview's check is a dry run that fails its build. Production never fails for the sync. */
const previewCheck = process.env.VERCEL_ENV === 'preview';
const dryRun = args.includes('--dry-run') || previewCheck;
const strict = args.includes('--strict') || previewCheck;
const outAt = args.indexOf('--out');
const outFile = outAt >= 0 ? args[outAt + 1] : undefined;

/**
 * This build's version: its commit's time, so builds of later commits are newer whatever order
 * they finish in. The build's own clock when git cannot say.
 */
function buildVersion(): number {
  try {
    const t = Number(
      execFileSync('git', ['log', '-1', '--format=%ct', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
    if (Number.isInteger(t) && t > 0) return t;
  } catch {
    // No git in this build: fall back to the clock.
  }
  return Math.floor(Date.now() / 1000);
}

function log(msg: string) {
  console.log(`[docs-search] ${msg}`);
}

async function main(): Promise<void> {
  const plan = syncPlan(process.env);
  if (!dryRun && !plan.run) {
    log(`skipped: ${plan.reason}`);
    return;
  }

  // Loaded only for a sync: a skipped build never reads the docs.
  const { DOCS_NAV } = await import('../lib/docs-nav.ts');
  const { buildDocsRecords, docsPagesFromNav } = await import('../lib/docs-search/records.ts');
  const { builtHtmlPages } = await import('../lib/docs-search/built-pages.ts');
  const pages = docsPagesFromNav(DOCS_NAV);
  const built = builtHtmlPages(SERVER_DIR);
  const records = buildDocsRecords(pages, (id) => {
    const file = built.get(`/${id}`);
    if (!file) throw new Error(`no built page for /${id} under .next/server`);
    return readFileSync(file, 'utf8');
  });
  const problem = recordsProblem(records, pages);
  const withBody = records.filter((r) => r.body.length > 0).length;
  log(`${records.length} records from ${pages.length} pages, ${withBody} with body text`);
  if (outFile) writeFileSync(outFile, JSON.stringify(records, null, 2));
  if (problem) throw new Error(`the built docs do not look whole, so the index is left as it is: ${problem}`);
  if (dryRun || !plan.run) return;

  const version = buildVersion();
  const result = await syncDocsIndex(
    { host: plan.host, adminKey: plan.adminKey, index: DOCS_SEARCH_INDEX, records, version },
    { fetch },
  );
  if (result.skipped) {
    log(`index ${DOCS_SEARCH_INDEX} left as it is: ${result.skipped}`);
    return;
  }
  log(`index ${DOCS_SEARCH_INDEX} at version ${version}: ${result.written} written, ${result.deleted} stale removed`);
}

const timeout = new Promise<never>((_, reject) => {
  const t = setTimeout(() => reject(new Error(`gave up after ${OVERALL_TIMEOUT_MS / 1000} s`)), OVERALL_TIMEOUT_MS);
  t.unref();
});

Promise.race([main(), timeout]).then(
  () => process.exit(0),
  (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    if (strict) {
      console.error(`[docs-search] failed: ${msg}`);
      process.exit(1);
    }
    console.warn(`[docs-search] warning: the docs search index was not updated: ${msg}`);
    process.exit(0);
  },
);
