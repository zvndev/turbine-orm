import { describe, it } from "node:test";
import { expect } from "./expect.ts";
import { DOCS_SEARCH_SETTINGS } from "../lib/docs-search/config.ts";
import type { DocsPageMeta, DocsSearchRecord } from "../lib/docs-search/records.ts";
import { byteBatches, recordsProblem, syncDocsIndex, syncPlan } from "../lib/docs-search/sync.ts";

const ADMIN = "hb_adm_live_test_only_not_a_real_key";

function rec(id: string, page: string, anchor = "", body = "text"): DocsSearchRecord {
  return {
    id,
    page,
    anchor,
    title: id,
    pageTitle: page,
    group: "G",
    headings: [],
    body,
    code: "",
    order: 0,
  };
}

function page(id: string): DocsPageMeta {
  return { id, title: id, group: "G", anchorLevels: ["h2", "h3"] };
}

describe("syncPlan", () => {
  it("skips previews and local builds", () => {
    expect(syncPlan({ VERCEL_ENV: "preview", TURBINE_DOCS_ADMIN_KEY: ADMIN })).toMatchObject({
      run: false,
    });
    expect(syncPlan({ TURBINE_DOCS_ADMIN_KEY: ADMIN })).toMatchObject({ run: false });
  });

  it("skips a production build without an admin key", () => {
    expect(syncPlan({ VERCEL_ENV: "production" })).toEqual({
      run: false,
      reason: "TURBINE_DOCS_ADMIN_KEY is not set",
    });
    expect(
      syncPlan({ VERCEL_ENV: "production", TURBINE_DOCS_ADMIN_KEY: "hb_src_live_search_only" })
    ).toEqual({ run: false, reason: "TURBINE_DOCS_ADMIN_KEY is not an admin key" });
  });

  it("runs on a production build with the key, or when asked, against api.headband.dev", () => {
    expect(syncPlan({ VERCEL_ENV: "production", TURBINE_DOCS_ADMIN_KEY: ADMIN })).toEqual({
      run: true,
      adminKey: ADMIN,
      host: "https://api.headband.dev",
    });
    expect(
      syncPlan({
        DOCS_SEARCH_SYNC: "1",
        TURBINE_DOCS_ADMIN_KEY: ` ${ADMIN} `,
        TURBINE_DOCS_SEARCH_URL: "http://localhost:3000",
      })
    ).toEqual({ run: true, adminKey: ADMIN, host: "http://localhost:3000" });
  });
});

describe("recordsProblem", () => {
  const pages = [page("a"), page("b")];

  it("accepts records that cover every page with text", () => {
    expect(recordsProblem([rec("a", "a"), rec("b", "b")], pages)).toBeNull();
  });

  it("refuses records missing a page", () => {
    expect(recordsProblem([rec("a", "a")], pages)).toBe("no record for 1 pages: b");
  });

  it("refuses records where most anchors have no prose", () => {
    const records = [
      rec("a", "a"),
      rec("b", "b"),
      rec("a__1", "a", "1", ""),
      rec("a__2", "a", "2", ""),
      rec("a__3", "a", "3"),
    ];
    expect(recordsProblem(records, pages)).toBe("only 1 of 3 sections have any body text");
  });

  it("refuses records where most pages have no prose", () => {
    expect(recordsProblem([rec("a", "a", "", ""), rec("b", "b")], pages)).toBe(
      "only 1 of 2 pages have any body text"
    );
  });
});

interface Call {
  method: string;
  url: string;
  auth: string | null;
  body: unknown;
}

/** A fake Headband: answers each request from `routes` by "METHOD path-prefix", in order. */
function fakeHeadband(routes: [string, number, unknown][]) {
  const calls: Call[] = [];
  const queue = [...routes];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    calls.push({
      method,
      url,
      auth: headers.get("authorization"),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const at = queue.findIndex(([route]) => {
      const [m, prefix] = route.split(" ");
      return m === method && url.startsWith(`https://hb.test${prefix}`);
    });
    if (at < 0) throw new Error(`unexpected ${method} ${url}`);
    const [, status, json] = queue.splice(at, 1)[0];
    return new Response(JSON.stringify(json), { status });
  }) as typeof fetch;
  return { calls, fetch: fetchImpl };
}

const RECORDS = [
  rec("queries", "queries"),
  rec("queries__upsert", "queries", "upsert"),
];

const VERSION = 1_790_000_000;

function opts(records = RECORDS) {
  return {
    host: "https://hb.test/",
    adminKey: ADMIN,
    index: "turbine-docs",
    records,
    version: VERSION,
  };
}

describe("byteBatches", () => {
  it("cuts records into batches under the byte limit, in order, one record at least", () => {
    const records = ["a".repeat(40), "b".repeat(40), "c".repeat(40), "d".repeat(200)];
    const batches = byteBatches(records, 100);
    expect(batches).toEqual([[records[0], records[1]], [records[2]], [records[3]]]);
    for (const b of batches.slice(0, 2)) {
      expect(JSON.stringify(b).length).toBeLessThanOrEqual(100);
    }
    expect(byteBatches([], 100)).toEqual([]);
  });
});

describe("syncDocsIndex", () => {
  it("creates or keeps the index, applies settings, writes, waits, then removes stale ids", async () => {
    const hb = fakeHeadband([
      ["POST /v1/indexes", 409, { code: "index_already_exists" }],
      ["PATCH /v1/indexes/turbine-docs/settings", 202, { taskUid: 1 }],
      [
        "GET /v1/documents",
        200,
        { results: [{ id: "queries", version: VERSION - 60 }, { id: "old-page" }] },
      ],
      ["POST /v1/documents", 202, { taskUid: 7 }],
      ["GET /v1/tasks/7", 200, { status: "processing" }],
      ["GET /v1/tasks/7", 200, { status: "succeeded" }],
      ["DELETE /v1/documents", 202, { taskUid: 8 }],
    ]);
    const result = await syncDocsIndex(opts(), { fetch: hb.fetch, sleep: async () => {} });

    expect(result).toEqual({ written: 2, deleted: 1 });
    expect(hb.calls.map((c) => `${c.method} ${c.url.replace("https://hb.test", "")}`)).toEqual([
      "POST /v1/indexes",
      "GET /v1/documents?index=turbine-docs&limit=1000&offset=0&fields=id,version",
      "PATCH /v1/indexes/turbine-docs/settings",
      "POST /v1/documents?index=turbine-docs&primaryKey=id",
      "GET /v1/tasks/7?index=turbine-docs",
      "GET /v1/tasks/7?index=turbine-docs",
      "DELETE /v1/documents?index=turbine-docs",
    ]);
    expect(hb.calls[0].body).toEqual({ uid: "turbine-docs", primaryKey: "id" });
    expect(hb.calls[2].body).toEqual(DOCS_SEARCH_SETTINGS);
    // Every document carries this build's version.
    expect(hb.calls[3].body).toEqual(RECORDS.map((r) => ({ ...r, version: VERSION })));
    expect(hb.calls[6].body).toEqual({ ids: ["old-page"] });
    // The key travels in the Authorization header only, never in a URL.
    for (const c of hb.calls) {
      expect(c.auth).toBe(`Bearer ${ADMIN}`);
      expect(c.url).not.toContain(ADMIN);
    }
  });

  it("fills a just-created index that does not list documents yet, with nothing to delete", async () => {
    const hb = fakeHeadband([
      ["POST /v1/indexes", 202, { taskUid: 1 }],
      ["PATCH /v1/indexes/turbine-docs/settings", 202, { taskUid: 2 }],
      ["GET /v1/documents", 404, { code: "index_not_found" }],
      ["POST /v1/documents", 202, { taskUid: 3 }],
      ["GET /v1/tasks/3", 200, { status: "succeeded" }],
    ]);
    const result = await syncDocsIndex(opts(), { fetch: hb.fetch, sleep: async () => {} });
    expect(result).toEqual({ written: 2, deleted: 0 });
    expect(hb.calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("pages through the ids the index holds", async () => {
    const first = Array.from({ length: 1000 }, (_, i) => ({ id: `old-${i}` }));
    const hb = fakeHeadband([
      ["POST /v1/indexes", 409, { code: "index_already_exists" }],
      ["PATCH /v1/indexes/turbine-docs/settings", 202, {}],
      ["GET /v1/documents?index=turbine-docs&limit=1000&offset=0", 200, { results: first }],
      ["GET /v1/documents?index=turbine-docs&limit=1000&offset=1000", 200, { results: [] }],
      ["POST /v1/documents", 202, { taskUid: 3 }],
      ["GET /v1/tasks/3", 200, { status: "succeeded" }],
      ["DELETE /v1/documents", 202, {}],
    ]);
    const result = await syncDocsIndex(opts(), { fetch: hb.fetch, sleep: async () => {} });
    expect(result.deleted).toBe(1000);
  });

  it("writes nothing when a newer build already synced", async () => {
    const hb = fakeHeadband([
      ["POST /v1/indexes", 409, { code: "index_already_exists" }],
      [
        "GET /v1/documents",
        200,
        {
          results: [
            { id: "queries", version: VERSION + 1 },
            { id: "old-page", version: 5 },
          ],
        },
      ],
    ]);
    const result = await syncDocsIndex(opts(), { fetch: hb.fetch });
    expect(result).toEqual({
      written: 0,
      deleted: 0,
      skipped: `a newer build (version ${VERSION + 1}) already synced; this one is ${VERSION}`,
    });
    expect(hb.calls.some((c) => c.method === "POST" && c.url.includes("/v1/documents"))).toBe(
      false
    );
    expect(hb.calls.some((c) => c.method === "DELETE")).toBe(false);
    // Nor its settings: an older build never puts back older settings.
    expect(hb.calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("never deletes a document a newer build wrote meanwhile", async () => {
    // Listed before the write: an id this build lacks, written by a build of the same version
    // (kept as stale) and none newer. A newer id appearing later is not in this list at all.
    const hb = fakeHeadband([
      ["POST /v1/indexes", 409, { code: "index_already_exists" }],
      ["PATCH /v1/indexes/turbine-docs/settings", 202, {}],
      [
        "GET /v1/documents",
        200,
        {
          results: [
            { id: "same-version-gone", version: VERSION },
            { id: "queries", version: 1 },
          ],
        },
      ],
      ["POST /v1/documents", 202, { taskUid: 4 }],
      ["GET /v1/tasks/4", 200, { status: "succeeded" }],
      ["DELETE /v1/documents", 202, {}],
    ]);
    const result = await syncDocsIndex(opts(), { fetch: hb.fetch });
    expect(result).toEqual({ written: 2, deleted: 1 });
    expect(hb.calls.at(-1)?.body).toEqual({ ids: ["same-version-gone"] });
  });

  it("never deletes when the write fails", async () => {
    const hb = fakeHeadband([
      ["POST /v1/indexes", 409, { code: "index_already_exists" }],
      ["PATCH /v1/indexes/turbine-docs/settings", 202, {}],
      ["GET /v1/documents", 200, { results: [{ id: "old-page" }] }],
      ["POST /v1/documents", 503, { code: "instance_unavailable", error: "down" }],
    ]);
    await expect(syncDocsIndex(opts(), { fetch: hb.fetch })).rejects.toThrow(
      "write documents: 503 instance_unavailable down"
    );
    expect(hb.calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("never deletes when the engine fails the write, or does not finish it in time", async () => {
    const failed = fakeHeadband([
      ["POST /v1/indexes", 409, { code: "index_already_exists" }],
      ["PATCH /v1/indexes/turbine-docs/settings", 202, {}],
      ["GET /v1/documents", 200, { results: [{ id: "old-page" }] }],
      ["POST /v1/documents", 202, { taskUid: 9 }],
      ["GET /v1/tasks/9", 200, { status: "failed", error: { message: "bad id" } }],
    ]);
    await expect(syncDocsIndex(opts(), { fetch: failed.fetch })).rejects.toThrow(
      "task 9 failed: bad id"
    );
    expect(failed.calls.some((c) => c.method === "DELETE")).toBe(false);

    const slow = fakeHeadband([
      ["POST /v1/indexes", 409, { code: "index_already_exists" }],
      ["PATCH /v1/indexes/turbine-docs/settings", 202, {}],
      ["GET /v1/documents", 200, { results: [{ id: "old-page" }] }],
      ["POST /v1/documents", 202, { taskUid: 9 }],
      ["GET /v1/tasks/9", 200, { status: "enqueued" }],
    ]);
    await expect(
      syncDocsIndex({ ...opts(), taskWaitMs: 0 }, { fetch: slow.fetch, sleep: async () => {} })
    ).rejects.toThrow("task 9 still enqueued");
    expect(slow.calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("stops at a refused index create or settings change", async () => {
    const refused = fakeHeadband([
      ["POST /v1/indexes", 403, { code: "permission_denied", error: "no" }],
    ]);
    await expect(syncDocsIndex(opts(), { fetch: refused.fetch })).rejects.toThrow(
      "create index: 403 permission_denied no"
    );
    expect(refused.calls).toHaveLength(1);
  });

  it("reports a network failure without the key", async () => {
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const err = await syncDocsIndex(opts(), { fetch: down }).catch((e: Error) => e);
    expect(String(err)).toContain("POST /v1/indexes: fetch failed");
    expect(String(err)).not.toContain(ADMIN);
  });
});
