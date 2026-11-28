/**
 * Build-time only: brings the docs search index in step with the docs a build just rendered,
 * through Headband's portable API (scripts/docs-search-sync.ts runs it after `next build`).
 *
 * Order: create the index if it is missing, read the ids it holds (and stop if a newer build
 * wrote them), apply its settings, write every record (a write replaces a document whole), wait
 * for that write, then delete the ids the docs no longer have. A search between steps sees the old docs or the new ones, never an
 * empty index. Every request has a timeout; any failure throws and changes nothing further.
 *
 * Two production builds can finish out of order. Every document carries the `version` of the
 * build that wrote it (its commit time), so a sync whose version is older than one the index
 * already holds writes nothing, and a sync never deletes a document a newer build wrote. Two
 * syncs whose few seconds overlap exactly can still leave the older docs; the next production
 * build corrects that.
 */
import { DOCS_SEARCH_DEFAULT_HOST, DOCS_SEARCH_SETTINGS } from "./config.ts";
import type { DocsPageMeta, DocsSearchRecord } from "./records.ts";

export interface SyncOptions {
  host: string;
  adminKey: string;
  index: string;
  records: DocsSearchRecord[];
  /** This build's version, written on every document: its commit time in seconds. */
  version: number;
  /** Per request. Past the 25 s a request may wait for a sleeping engine to wake. */
  timeoutMs?: number;
  /** How long to wait for the engine to finish the write before deleting stale ids. */
  taskWaitMs?: number;
}

export interface SyncDeps {
  fetch: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export interface SyncResult {
  written: number;
  deleted: number;
  /** Set when the sync wrote nothing because a newer build already synced. */
  skipped?: string;
}

/**
 * Most JSON per write request: half the API's 4 MB request cap. The docs are well under
 * that, so this is normally one request.
 */
const WRITE_BATCH_BYTES = 2 * 1024 * 1024;
/** Ids per read when listing what the index holds. */
const READ_PAGE = 1000;

export class DocsSyncError extends Error {
  readonly status: number | undefined;
  // Not a parameter property: the build step runs this file under Node's type stripping.
  constructor(message: string, status?: number) {
    super(message);
    this.name = "DocsSyncError";
    this.status = status;
  }
}

/**
 * Whether this build syncs the index: a Vercel production build with the admin key, or a run
 * someone asked for with DOCS_SEARCH_SYNC=1. Previews and local builds never touch it, because
 * their docs are not the live docs.
 */
export function syncPlan(
  env: Record<string, string | undefined>
): { run: true; adminKey: string; host: string } | { run: false; reason: string } {
  const asked = env.DOCS_SEARCH_SYNC === "1";
  if (env.VERCEL_ENV !== "production" && !asked) {
    return { run: false, reason: "not a production build (DOCS_SEARCH_SYNC=1 runs it anyway)" };
  }
  const adminKey = env.TURBINE_DOCS_ADMIN_KEY?.trim() ?? "";
  if (!adminKey) return { run: false, reason: "TURBINE_DOCS_ADMIN_KEY is not set" };
  if (!/^hb_adm_\S+$/.test(adminKey)) {
    return { run: false, reason: "TURBINE_DOCS_ADMIN_KEY is not an admin key" };
  }
  const host = env.TURBINE_DOCS_SEARCH_URL?.trim() || DOCS_SEARCH_DEFAULT_HOST;
  return { run: true, adminKey, host };
}

/**
 * Why these records must not replace the index, or null when they look whole. Guards against a
 * layout change or a broken build emptying the live search: every page needs a record, most pages
 * need prose, and so do most sections (text folded into page tops means headings went missing).
 */
export function recordsProblem(records: DocsSearchRecord[], pages: DocsPageMeta[]): string | null {
  if (pages.length === 0) return "the docs registry has no pages";
  const tops = new Map(records.filter((r) => r.anchor === "").map((r) => [r.page, r]));
  const missing = pages.filter((p) => !tops.has(p.id)).map((p) => p.id);
  if (missing.length > 0) return `no record for ${missing.length} pages: ${missing.join(", ")}`;
  const pagesWithText = pages.filter((p) =>
    records.some((r) => r.page === p.id && r.body.length > 0)
  ).length;
  if (pagesWithText < Math.ceil(pages.length * 0.9)) {
    return `only ${pagesWithText} of ${pages.length} pages have any body text`;
  }
  const anchors = records.filter((r) => r.anchor !== "");
  const anchorsWithText = anchors.filter((r) => r.body.length > 0).length;
  if (anchors.length > 0 && anchorsWithText < Math.ceil(anchors.length * 0.75)) {
    return `only ${anchorsWithText} of ${anchors.length} sections have any body text`;
  }
  return null;
}

/** The records in order, cut into batches of at most `maxBytes` of JSON (one record at least). */
export function byteBatches<T>(records: T[], maxBytes: number): T[][] {
  const batches: T[][] = [];
  let batch: T[] = [];
  let bytes = 2;
  for (const r of records) {
    const size = new TextEncoder().encode(JSON.stringify(r)).length + 1;
    if (batch.length > 0 && bytes + size > maxBytes) {
      batches.push(batch);
      batch = [];
      bytes = 2;
    }
    batch.push(r);
    bytes += size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

export async function syncDocsIndex(opts: SyncOptions, deps: SyncDeps): Promise<SyncResult> {
  const base = opts.host.replace(/\/+$/, "");
  const timeoutMs = opts.timeoutMs ?? 40_000;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const index = encodeURIComponent(opts.index);

  async function call(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    let res: Response;
    try {
      res = await deps.fetch(`${base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${opts.adminKey}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new DocsSyncError(
        `${method} ${path}: ${err instanceof Error ? err.message : "request failed"}`
      );
    }
    let json: Record<string, unknown> = {};
    try {
      json = (await res.json()) as Record<string, unknown>;
    } catch {
      // A body that is not JSON: the status says enough.
    }
    return { status: res.status, json };
  }

  const fail = (what: string, r: { status: number; json: Record<string, unknown> }) =>
    new DocsSyncError(
      `${what}: ${r.status} ${String(r.json.code ?? "")} ${String(r.json.error ?? "")}`.trim(),
      r.status
    );

  // 1. The index, created on its first sync. An index that exists answers 409, which is fine.
  const created = await call("POST", "/v1/indexes", { uid: opts.index, primaryKey: "id" });
  if (created.status >= 300 && created.json.code !== "index_already_exists") {
    throw fail("create index", created);
  }

  // 2. The ids the index holds now, with the version that wrote each. A just-created index may
  // not answer yet: it holds none.
  const existing = new Map<string, number>();
  for (let offset = 0; ; offset += READ_PAGE) {
    const page = await call(
      "GET",
      `/v1/documents?index=${index}&limit=${READ_PAGE}&offset=${offset}&fields=id,version`
    );
    if (page.status === 404 && offset === 0) break;
    if (page.status >= 300) throw fail("list documents", page);
    const results = Array.isArray(page.json.results)
      ? (page.json.results as Record<string, unknown>[])
      : [];
    for (const doc of results) {
      if (doc.id === undefined || doc.id === null) continue;
      existing.set(String(doc.id), typeof doc.version === "number" ? doc.version : 0);
    }
    if (results.length < READ_PAGE) break;
  }
  const newest = Math.max(0, ...existing.values());
  if (newest > opts.version) {
    return {
      written: 0,
      deleted: 0,
      skipped: `a newer build (version ${newest}) already synced; this one is ${opts.version}`,
    };
  }

  // 3. Settings, every time: they are in code, so the code decides them. Only after the version
  // check, so an older build that finishes late cannot put back its older settings.
  const settings = await call("PATCH", `/v1/indexes/${index}/settings`, DOCS_SEARCH_SETTINGS);
  if (settings.status >= 300) throw fail("apply settings", settings);

  // 4. Every record, then wait for the engine to take the last write.
  const docs = opts.records.map((r) => ({ ...r, version: opts.version }));
  let lastTask: unknown;
  for (const batch of byteBatches(docs, WRITE_BATCH_BYTES)) {
    const write = await call("POST", `/v1/documents?index=${index}&primaryKey=id`, batch);
    if (write.status >= 300) throw fail("write documents", write);
    lastTask = write.json.taskUid;
  }
  if (lastTask !== undefined && lastTask !== null) {
    await waitForTask(String(lastTask));
  }

  // 5. The ids the docs no longer have, never one a newer build wrote.
  const current = new Set(opts.records.map((r) => r.id));
  const stale = [...existing]
    .filter(([id, version]) => !current.has(id) && version <= opts.version)
    .map(([id]) => id);
  if (stale.length > 0) {
    const del = await call("DELETE", `/v1/documents?index=${index}`, { ids: stale });
    if (del.status >= 300) throw fail("delete stale documents", del);
  }

  return { written: opts.records.length, deleted: stale.length };

  async function waitForTask(taskUid: string): Promise<void> {
    const deadline = Date.now() + (opts.taskWaitMs ?? 30_000);
    for (;;) {
      const task = await call("GET", `/v1/tasks/${encodeURIComponent(taskUid)}?index=${index}`);
      if (task.status >= 300) throw fail(`read task ${taskUid}`, task);
      const status = String(task.json.status ?? "");
      if (status === "succeeded") return;
      if (status === "failed" || status === "canceled") {
        const error = task.json.error as { message?: string } | null | undefined;
        throw new DocsSyncError(
          `write documents: task ${taskUid} ${status}: ${error?.message ?? ""}`
        );
      }
      if (Date.now() >= deadline) {
        throw new DocsSyncError(`write documents: task ${taskUid} still ${status || "pending"}`);
      }
      await sleep(500);
    }
  }
}
