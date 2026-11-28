/**
 * Build-time only: where `next build` left each prerendered page's HTML. The layout depends on
 * how the build ran:
 *
 * - a plain build: `.next/server/app/queries.html`
 * - a build with a deployment adapter, which is how Vercel builds (Next reads NEXT_ADAPTER_PATH,
 *   and the log says "Running onBuildComplete from Vercel"):
 *   `.next/server/route-cache/APP_PAGE/<hash of the source route>/$/queries.html`
 *
 * Both are read by route path ("/queries"), so the docs search sync works on either.
 */
import { readdirSync, statSync } from "node:fs";
import path from "node:path";

/** The route path a built HTML file serves, or null for a file that is not a page. */
export function routeOfBuiltHtml(relativePath: string): string | null {
  const rel = relativePath.split(path.sep).join("/");
  if (!rel.endsWith(".html")) return null;
  const route = rel.slice(0, -".html".length);
  // The adapter layout: everything after the route cache's `$` is the route.
  const cached = route.indexOf("/$/");
  if (cached >= 0) return route.slice(cached + 2);
  if (route.startsWith("app/")) return route.slice("app".length);
  return null;
}

/**
 * Every prerendered page under a build's server directory, by route path. When one route has
 * two files (a stale one beside a new one), the newer file wins.
 */
export function builtHtmlPages(serverDir: string): Map<string, string> {
  const pages = new Map<string, { file: string; mtime: number }>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const route = routeOfBuiltHtml(path.relative(serverDir, full));
      if (!route) continue;
      const mtime = statSync(full).mtimeMs;
      const seen = pages.get(route);
      if (!seen || mtime > seen.mtime) pages.set(route, { file: full, mtime });
    }
  };
  walk(serverDir);
  return new Map([...pages].map(([route, { file }]) => [route, file]));
}
