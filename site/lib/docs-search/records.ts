/**
 * Build-time only: turns the docs pages `next build` rendered into the records the docs search
 * index holds. Never imported by client code (htmlparser2 is a dev dependency).
 *
 * The source is the built HTML (found by built-pages.ts), not the MDX: components such as the
 * engine tables and the changelog only have their text after Next renders them. The sidebar's
 * registry (lib/docs-nav.ts) says which pages exist, their titles and their groups.
 *
 * One record per page top and one per anchored heading on the page (`h2` and `h3`, or `h2` only
 * on a page that names fewer levels, like the changelog, whose versions are its sections). Text
 * belongs to the last anchored heading before it, else to the page top. A heading below the
 * anchored levels is listed in its section's `headings`.
 */
import { Parser } from 'htmlparser2';
import type { NavSection } from '../docs-nav.ts';

export interface DocsSearchRecord {
  /** The primary key: the page for a page top, `<page>__<anchor>` for a section. */
  id: string;
  /** The page's path without its leading slash: `queries` is /queries. */
  page: string;
  /** The heading's id on the page, or "" for its top. */
  anchor: string;
  title: string;
  pageTitle: string;
  group: string;
  headings: string[];
  body: string;
  code: string;
  /** Position in the docs' reading order, for ties. */
  order: number;
}

export interface DocsPageMeta {
  /** The page's path without its leading slash. */
  id: string;
  title: string;
  group: string;
  /** Which headings get a record of their own. */
  anchorLevels: readonly string[];
}

/** Longest prose and code kept per record. A docs section is far shorter. */
export const MAX_BODY_CHARS = 12_000;
export const MAX_CODE_CHARS = 4_000;

const DEFAULT_ANCHOR_LEVELS = ['h2', 'h3'] as const;
/**
 * Pages whose sections are coarser than the default. The changelog has one `h2` per release and
 * an `h3` per area inside it; a record per release keeps it from crowding out the guides.
 */
const ANCHOR_LEVELS: Record<string, readonly string[]> = { changelog: ['h2'] };

/** The docs pages, in reading order, from the sidebar's registry. */
export function docsPagesFromNav(nav: NavSection[]): DocsPageMeta[] {
  const seen = new Set<string>();
  const pages: DocsPageMeta[] = [];
  for (const section of nav) {
    for (const item of section.items) {
      const id = item.href.replace(/^\/+/, '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      pages.push({
        id,
        title: item.label,
        group: section.title,
        anchorLevels: ANCHOR_LEVELS[id] ?? DEFAULT_ANCHOR_LEVELS,
      });
    }
  }
  return pages;
}

/** A record id the engine takes: letters, digits, `-` and `_` only. */
export function recordId(page: string, anchor: string): string {
  const raw = anchor ? `${page}__${anchor}` : page;
  return raw.replace(/[^A-Za-z0-9_-]/g, '_');
}

/** Elements whose text a reader does not read as docs: chrome, icons, controls. */
const SKIP_TAGS = new Set(['script', 'style', 'svg', 'button', 'nav', 'noscript', 'template']);
/** Inline elements: no word break at their edges, so "find<b>Many</b>" stays one word. */
const INLINE_TAGS = new Set([
  'a',
  'abbr',
  'b',
  'code',
  'em',
  'i',
  'kbd',
  'mark',
  's',
  'small',
  'span',
  'strong',
  'sub',
  'sup',
  'u',
]);
const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

interface Bucket {
  title: string;
  headings: string[];
  body: string[];
  code: string[];
}

function collapse(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.lastIndexOf(' ', max);
  return s.slice(0, cut > max * 0.8 ? cut : max);
}

/**
 * The records of one built page. Throws when the HTML has no `<article class="docs-article">`,
 * so a change to the docs layout stops the sync instead of filling the index with empty pages.
 */
export function extractPageRecords(html: string, page: DocsPageMeta, firstOrder = 0): DocsSearchRecord[] {
  const levels = new Set(page.anchorLevels);
  const top: Bucket = { title: page.title, headings: [], body: [], code: [] };
  /** The page's sections in reading order, by anchor. */
  const sections = new Map<string, Bucket>();
  let current = top;

  /** Open elements inside the article, each with whether its text is skipped. */
  const stack: boolean[] = [];
  let inArticle = false;
  let foundArticle = false;
  let articleDone = false;
  let skipDepth = 0;
  let preDepth = 0;
  let heading: { tag: string; text: string[]; target: Bucket | null } | null = null;

  const push = (text: string) => {
    current[preDepth > 0 ? 'code' : 'body'].push(text);
  };

  const parser = new Parser(
    {
      onopentag(name, attrs) {
        if (articleDone) return;
        if (!inArticle) {
          if (name === 'article' && (attrs.class ?? '').split(/\s+/).includes('docs-article')) {
            inArticle = true;
            foundArticle = true;
          }
          return;
        }
        const classes = (attrs.class ?? '').split(/\s+/);
        const skip =
          SKIP_TAGS.has(name) ||
          attrs['aria-hidden'] === 'true' ||
          classes.includes('sr-only') ||
          // The "#" link rehype adds beside every heading.
          classes.includes('heading-anchor');
        stack.push(skip);
        if (skip) {
          skipDepth++;
          return;
        }
        if (skipDepth > 0) return;
        if (name === 'pre') preDepth++;
        if (HEADING_TAGS.has(name) && heading === null) {
          let target: Bucket | null = null;
          const id = attrs.id ?? '';
          if (levels.has(name) && id && !sections.has(id)) {
            target = { title: '', headings: [], body: [], code: [] };
            sections.set(id, target);
            current = target;
          }
          heading = { tag: name, text: [], target };
        } else if (!INLINE_TAGS.has(name)) {
          push(' ');
        }
      },
      ontext(text) {
        if (!inArticle || articleDone || skipDepth > 0) return;
        if (heading !== null) {
          heading.text.push(text);
          return;
        }
        push(text);
      },
      onclosetag(name) {
        if (articleDone) return;
        if (!inArticle) return;
        if (stack.length === 0) {
          // The article itself closed.
          articleDone = true;
          return;
        }
        const skipped = stack.pop();
        if (skipped) {
          skipDepth--;
          return;
        }
        if (skipDepth > 0) return;
        if (name === 'pre') preDepth = Math.max(0, preDepth - 1);
        if (heading !== null && name === heading.tag) {
          const text = collapse(heading.text.join(''));
          const { target, tag } = heading;
          heading = null;
          if (target) {
            target.title = text;
          } else if (text && !(tag === 'h1' && text.toLowerCase() === page.title.toLowerCase())) {
            current.headings.push(text);
          }
        } else if (!INLINE_TAGS.has(name)) {
          push(' ');
        }
      },
    },
    { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true },
  );
  parser.write(html);
  parser.end();

  if (!foundArticle) {
    throw new Error(`docs search: no <article class="docs-article"> in the built page "${page.id}"`);
  }

  const toRecord = (anchor: string, b: Bucket, order: number): DocsSearchRecord => ({
    id: recordId(page.id, anchor),
    page: page.id,
    anchor,
    title: b.title,
    pageTitle: page.title,
    group: page.group,
    headings: [...new Set(b.headings)].filter((h) => h !== b.title),
    body: clip(collapse(b.body.join('')), MAX_BODY_CHARS),
    code: clip(collapse(b.code.join('')), MAX_CODE_CHARS),
    order,
  });

  const records = [toRecord('', top, firstOrder)];
  let order = firstOrder;
  for (const [anchor, b] of sections) {
    // A heading with no text (an icon, say) cannot be shown as a result.
    if (!b.title) continue;
    records.push(toRecord(anchor, b, ++order));
  }
  return records;
}

/** The pages' records in reading order, given each page's built HTML. */
export function buildDocsRecords(pages: DocsPageMeta[], htmlFor: (pageId: string) => string): DocsSearchRecord[] {
  const records: DocsSearchRecord[] = [];
  const ids = new Set<string>();
  for (const page of pages) {
    for (const r of extractPageRecords(htmlFor(page.id), page, records.length)) {
      // Two anchors that sanitize to one id: the first, in reading order, keeps it.
      if (ids.has(r.id)) continue;
      ids.add(r.id);
      records.push(r);
    }
  }
  return records;
}
