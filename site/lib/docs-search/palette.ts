/**
 * What the docs search box shows for a query: Headband's full-text answer when Headband answers,
 * and a filter over the page titles when it does not (no key in this build, a network error, a
 * timeout, an error status, or an answer with nothing usable). The box is never empty because
 * Headband is unreachable.
 *
 * Plain module, safe in client code. components/DocsSearch.tsx is its only caller besides tests.
 */
import type { HeadbandClient } from '@headband/react';
import type { NavSection } from '../docs-nav.ts';
import { DOCS_SEARCH_INDEX } from './config.ts';

export interface TextPart {
  text: string;
  hit: boolean;
}

export interface PaletteResult {
  /** Unique in a list: the page, and the anchor when there is one. */
  key: string;
  /** Where the result opens: the page's path, and `#anchor` for a section. */
  href: string;
  title: string;
  subtitle: string;
  /** The title with Headband's matched words marked. Title-filter results mark it themselves. */
  titleParts?: TextPart[];
  /** A few words of body text around a match, from Headband. */
  snippet?: TextPart[];
}

export interface PaletteAnswer {
  /** `headband`: Headband's hits. `titles`: the title filter, for the reason given. */
  source: 'headband' | 'titles';
  /**
   * Why the title filter: no client in this build, an empty query, a search that failed (an
   * error, a timeout, an answer it cannot read), or a Headband answer with no usable hits.
   */
  reason?: 'no-client' | 'empty-query' | 'failed' | 'no-hits';
  results: PaletteResult[];
}

/** How many results the box asks Headband for. */
export const PALETTE_LIMIT = 12;

/** Markers around a matched word. Private-use characters, so no docs text can contain them. */
const HL_PRE = '';
const HL_POST = '';

const ANCHOR_RE = /^[A-Za-z0-9_-]*$/;

interface NavPage {
  /** The page's path without its leading slash. */
  id: string;
  href: string;
  label: string;
  group: string;
}

/** The docs pages, in reading order. */
export function navPages(nav: NavSection[]): NavPage[] {
  return nav.flatMap((section) =>
    section.items.map((item) => ({
      id: item.href.replace(/^\/+/, ''),
      href: item.href,
      label: item.label,
      group: section.title,
    })),
  );
}

/** The title filter: every page whose title or group contains the query, in reading order. */
export function titleResults(nav: NavSection[], query: string): PaletteResult[] {
  const q = query.trim().toLowerCase();
  return navPages(nav)
    .filter((p) => !q || p.label.toLowerCase().includes(q) || p.group.toLowerCase().includes(q))
    .map((p) => ({ key: p.id, href: p.href, title: p.label, subtitle: p.group }));
}

/** Text with HL_PRE/HL_POST markers as parts. A marker left unpaired is dropped. */
export function parseHighlighted(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let hit = false;
  let buf = '';
  const flush = () => {
    if (buf) parts.push({ text: buf, hit });
    buf = '';
  };
  for (const ch of text) {
    if (ch === HL_PRE) {
      flush();
      hit = true;
    } else if (ch === HL_POST) {
      flush();
      hit = false;
    } else {
      buf += ch;
    }
  }
  flush();
  return parts;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/**
 * Headband's hits as results. A hit is used only when its page is one the docs have and its
 * anchor is a plain id: the link is built from the sidebar's registry, never from the index.
 */
export function headbandResults(nav: NavSection[], hits: Record<string, unknown>[]): PaletteResult[] {
  const pages = new Map(navPages(nav).map((p) => [p.id, p]));
  const results: PaletteResult[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    const page = pages.get(str(hit.page));
    const anchor = str(hit.anchor);
    if (!page || !ANCHOR_RE.test(anchor)) continue;
    const key = anchor ? `${page.id}#${anchor}` : page.id;
    if (seen.has(key)) continue;
    const title = str(hit.title);
    if (!title) continue;
    seen.add(key);
    const formatted = (hit._formatted ?? {}) as Record<string, unknown>;
    const body = parseHighlighted(str(formatted.body));
    results.push({
      key,
      href: anchor ? `${page.href}#${anchor}` : page.href,
      title,
      subtitle: anchor ? page.label : page.group,
      titleParts: parseHighlighted(str(formatted.title) || title),
      ...(body.some((p) => p.hit) ? { snippet: body } : {}),
    });
  }
  return results;
}

/**
 * The box's answer for a query. Headband first; the title filter when there is no client, when
 * the search fails in any way, or when Headband finds nothing (the title filter also matches
 * inside words, which a full-text engine does not).
 */
export async function searchDocs(args: {
  query: string;
  nav: NavSection[];
  client: Pick<HeadbandClient, 'search'> | null;
}): Promise<PaletteAnswer> {
  const q = args.query.trim();
  if (!q) return { source: 'titles', reason: 'empty-query', results: titleResults(args.nav, q) };
  if (!args.client) return { source: 'titles', reason: 'no-client', results: titleResults(args.nav, q) };
  let response: Awaited<ReturnType<HeadbandClient['search']>>;
  try {
    response = await args.client.search(DOCS_SEARCH_INDEX, q, {
      limit: PALETTE_LIMIT,
      attributesToRetrieve: ['id', 'page', 'anchor', 'title'],
      attributesToHighlight: ['title', 'body'],
      attributesToCrop: ['body'],
      cropLength: 16,
      // Markers no docs text holds, so a highlight is parsed, never rendered as HTML.
      ...({ highlightPreTag: HL_PRE, highlightPostTag: HL_POST } as object),
    });
  } catch {
    return { source: 'titles', reason: 'failed', results: titleResults(args.nav, q) };
  }
  if (!Array.isArray(response?.hits)) {
    return { source: 'titles', reason: 'failed', results: titleResults(args.nav, q) };
  }
  const results = headbandResults(args.nav, response.hits);
  if (results.length === 0) return { source: 'titles', reason: 'no-hits', results: titleResults(args.nav, q) };
  return { source: 'headband', results };
}

/**
 * Whether a key is a Headband search key, the only kind this box searches with. The bundle never
 * holds another kind: next.config.mjs stops a build whose browser key is not a search key.
 */
export function isSearchKey(key: string | undefined): key is string {
  return /^hb_src_\S+$/.test(key?.trim() ?? '');
}
