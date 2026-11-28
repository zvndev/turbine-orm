import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { expect } from "./expect.ts";
import { builtHtmlPages, routeOfBuiltHtml } from "../lib/docs-search/built-pages.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function serverDir(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "docs-built-"));
  dirs.push(root);
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
  return root;
}

const HASH = "8ba7062731a2bb4e07fd452f2913f4c369d0bf14f77c4fcbf1f763f2bad9a470";

describe("routeOfBuiltHtml", () => {
  it("reads both layouts next build writes, and nothing else", () => {
    expect(routeOfBuiltHtml("app/queries.html")).toBe("/queries");
    expect(routeOfBuiltHtml(`route-cache/APP_PAGE/${HASH}/$/queries.html`)).toBe(
      "/queries"
    );
    expect(routeOfBuiltHtml(`route-cache/APP_PAGE/${HASH}/$/queries.rsc`)).toBeNull();
    expect(routeOfBuiltHtml("app/queries.meta")).toBeNull();
    expect(routeOfBuiltHtml("chunks/ssr/page.html")).toBeNull();
  });
});

describe("builtHtmlPages", () => {
  it("finds the pages of a plain build", () => {
    const dir = serverDir({
      "app/queries.html": "plain search",
      "app/relations.html": "plain indexes",
      "app/queries.rsc": "rsc",
    });
    const pages = builtHtmlPages(dir);
    expect(pages.get("/queries")).toBe(path.join(dir, "app/queries.html"));
    expect(pages.get("/relations")).toBe(path.join(dir, "app/relations.html"));
    expect(pages.size).toBe(2);
  });

  it("finds the pages of a build with an adapter, as Vercel builds", () => {
    const dir = serverDir({
      [`route-cache/APP_PAGE/${HASH}/$/queries.html`]: "adapter search",
      [`route-cache/APP_PAGE/${HASH}/$/queries.segments/_tree.segment.rsc`]: "rsc",
      "route-cache/APP_PAGE/other/$/relations.html": "adapter indexes",
    });
    const pages = builtHtmlPages(dir);
    expect(pages.get("/queries")).toBe(
      path.join(dir, `route-cache/APP_PAGE/${HASH}/$/queries.html`)
    );
    expect(pages.get("/relations")).toBe(path.join(dir, "route-cache/APP_PAGE/other/$/relations.html"));
  });

  it("takes the newer file when a route has two", () => {
    const dir = serverDir({
      "app/queries.html": "stale",
      [`route-cache/APP_PAGE/${HASH}/$/queries.html`]: "fresh",
    });
    utimesSync(path.join(dir, "app/queries.html"), new Date(1_000_000), new Date(1_000_000));
    expect(builtHtmlPages(dir).get("/queries")).toBe(
      path.join(dir, `route-cache/APP_PAGE/${HASH}/$/queries.html`)
    );
  });
});
