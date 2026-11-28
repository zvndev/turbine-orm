import { describe, it } from 'node:test';
import { DOCS_NAV } from '../lib/docs-nav.ts';
import {
  buildDocsRecords,
  docsPagesFromNav,
  extractPageRecords,
  MAX_BODY_CHARS,
  recordId,
  type DocsPageMeta,
} from '../lib/docs-search/records.ts';
import { expect } from './expect.ts';

const QUERIES: DocsPageMeta = {
  id: 'queries',
  title: 'Reading and writing',
  group: 'Querying',
  anchorLevels: ['h2', 'h3'],
};

/** A page the way the docs layout renders it: chrome around one `<article class="docs-article">`. */
function built(article: string): string {
  return `<!DOCTYPE html><html><body>
    <div hidden=""></div>
    <nav id="docs-nav"><a href="/queries">Reading and writing</a></nav>
    <main id="main"><article class="docs-article"><div class="mdx-content">${article}</div></article></main>
    <footer>Footer words</footer>
  </body></html>`;
}

const anchor = (id: string) => `<a href="#${id}" aria-label="Link to this section" class="heading-anchor">#</a>`;

describe('docsPagesFromNav', () => {
  it('lists every sidebar page once, in reading order, with its group', () => {
    const pages = docsPagesFromNav(DOCS_NAV);
    const items = DOCS_NAV.flatMap((s) => s.items);
    expect(pages.length).toBe(items.length);
    expect(pages.length).toBe(41);
    expect(pages[0]).toEqual({ id: 'why-turbine', title: 'Why Turbine', group: 'Start here', anchorLevels: ['h2', 'h3'] });
    expect(new Set(pages.map((p) => p.id)).size).toBe(pages.length);
  });

  it('indexes the changelog per release, not per area inside one', () => {
    const changelog = docsPagesFromNav(DOCS_NAV).find((p) => p.id === 'changelog');
    expect(changelog?.anchorLevels).toEqual(['h2']);
  });
});

describe('recordId', () => {
  it('keeps the characters the engine takes and replaces the rest', () => {
    expect(recordId('queries', '')).toBe('queries');
    expect(recordId('queries', 'update--updatemany')).toBe('queries__update--updatemany');
    expect(recordId('changelog', '0.96.0')).toBe('changelog__0_96_0');
  });
});

describe('extractPageRecords', () => {
  const html = built(`
    <h1 id="reading-and-writing">Reading and writing</h1>
    <p>Every table accessor has the same <code>find</code> methods.</p>
    <h2 id="reading" class="heading-anchored">Reading${anchor('reading')}</h2>
    <h3 id="findmany" class="heading-anchored">findMany${anchor('findmany')}</h3>
    <p>Returns every row that <strong>match</strong>es.</p>
    <figure><pre><code><span>const</span> <span>rows</span> = await db.users.findMany();</code></pre>
      <button type="button" aria-label="Copy">Copy</button></figure>
    <h4 id="limits">Limits and offsets</h4>
    <p>Pass <code>limit</code> to bound it.</p>
    <svg aria-hidden="true"><title>icon</title></svg>
    <h2 id="writing" class="heading-anchored">Writing${anchor('writing')}</h2>
    <p>Writes return the row.</p>
    <span class="sr-only">screen reader only</span>
  `);
  const records = extractPageRecords(html, QUERIES, 10);

  it('makes one record for the page top and one per h2 and h3', () => {
    expect(records.map((r) => r.id)).toEqual(['queries', 'queries__reading', 'queries__findmany', 'queries__writing']);
    expect(records.map((r) => r.order)).toEqual([10, 11, 12, 13]);
    expect(records.map((r) => r.title)).toEqual(['Reading and writing', 'Reading', 'findMany', 'Writing']);
    for (const r of records) {
      expect(r.page).toBe('queries');
      expect(r.pageTitle).toBe('Reading and writing');
      expect(r.group).toBe('Querying');
    }
    expect(records[0].anchor).toBe('');
    expect(records[2].anchor).toBe('findmany');
  });

  it('gives text to the last anchored heading before it, prose and code apart', () => {
    expect(records[0].body).toBe('Every table accessor has the same find methods.');
    expect(records[1].body).toBe('');
    expect(records[2].body).toBe('Returns every row that matches. Pass limit to bound it.');
    expect(records[2].code).toBe('const rows = await db.users.findMany();');
    expect(records[3].body).toBe('Writes return the row.');
  });

  it('lists a heading below the anchored levels in its section, and drops the page h1', () => {
    expect(records[2].headings).toEqual(['Limits and offsets']);
    expect(records[0].headings).toEqual([]);
  });

  it('reads no chrome: the sidebar, footer, buttons, icons, "#" links and screen-reader text', () => {
    const all = JSON.stringify(records);
    for (const word of ['Footer words', 'Copy', 'icon', '#', 'screen reader only']) {
      expect(all).not.toContain(word);
    }
  });

  it('folds h3 sections into their h2 on a page indexed per h2', () => {
    const changelog: DocsPageMeta = { id: 'changelog', title: 'Changelog', group: 'Reference', anchorLevels: ['h2'] };
    const out = extractPageRecords(
      built(`<h1 id="changelog">Changelog</h1>
        <h2 id="0960-2026-11-25">0.96.0 (2026-11-25)</h2>
        <h3 id="queries">Queries</h3><ul><li>Upsert takes a select.</li></ul>
        <h2 id="0950-2026-11-16">0.95.0 (2026-11-16)</h2><p>Smaller.</p>`),
      changelog,
    );
    expect(out.map((r) => r.id)).toEqual(['changelog', 'changelog__0960-2026-11-25', 'changelog__0950-2026-11-16']);
    expect(out[1].headings).toEqual(['Queries']);
    expect(out[1].body).toBe('Upsert takes a select.');
  });

  it('keeps the first of two headings with one id, and drops a heading with no text', () => {
    const out = extractPageRecords(
      built(`<h2 id="a">First</h2><p>one</p><h2 id="a">Second</h2><p>two</p><h2 id="b"><svg></svg></h2><p>three</p>`),
      QUERIES,
    );
    expect(out.map((r) => r.id)).toEqual(['queries', 'queries__a']);
    expect(out[1].headings).toEqual(['Second']);
  });

  it('clips a long body at a word', () => {
    const out = extractPageRecords(built(`<h2 id="long">Long</h2><p>${'word '.repeat(5000)}</p>`), QUERIES);
    expect(out[1].body.length).toBeLessThanOrEqual(MAX_BODY_CHARS);
    expect(out[1].body.endsWith('word')).toBe(true);
  });

  it('refuses a page with no docs article, so a layout change cannot empty the index', () => {
    let message = '';
    try {
      extractPageRecords('<html><body><main><p>text</p></main></body></html>', QUERIES);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('no <article class="docs-article"> in the built page "queries"');
  });
});

describe('buildDocsRecords', () => {
  it('numbers records across pages in reading order and keeps the first of two equal ids', () => {
    const pages: DocsPageMeta[] = [
      QUERIES,
      { id: 'relations', title: 'Relations', group: 'Querying', anchorLevels: ['h2', 'h3'] },
    ];
    const html: Record<string, string> = {
      queries: built('<p>top</p><h2 id="x.y">One</h2><p>a</p><h2 id="x_y">Two</h2><p>b</p>'),
      relations: built('<p>rel</p><h2 id="with">with</h2><p>c</p>'),
    };
    const out = buildDocsRecords(pages, (id) => html[id] ?? '');
    expect(out.map((r) => r.id)).toEqual(['queries', 'queries__x_y', 'relations', 'relations__with']);
    expect(out.map((r) => r.order)).toEqual([0, 1, 2, 3]);
    expect(out[1].title).toBe('One');
  });
});
