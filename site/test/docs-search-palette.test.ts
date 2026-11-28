import { describe, it } from 'node:test';
import { DOCS_NAV } from '../lib/docs-nav.ts';
import { DOCS_SEARCH_INDEX } from '../lib/docs-search/config.ts';
import {
  headbandResults,
  isSearchKey,
  PALETTE_LIMIT,
  parseHighlighted,
  searchDocs,
  titleResults,
} from '../lib/docs-search/palette.ts';
import { expect } from './expect.ts';

const PRE = '';
const POST = '';

type Search = (index: string, query: string, params?: object) => Promise<unknown>;

/** A fake Headband client: records each search and answers with `answer`. */
function fakeClient(answer: Search) {
  const calls: { index: string; query: string; params?: object }[] = [];
  const search: Search = (index, query, params) => {
    calls.push({ index, query, params });
    return answer(index, query, params);
  };
  return { calls, client: { search } as never };
}

const UPSERT_HIT = {
  id: 'queries__upsert',
  page: 'queries',
  anchor: 'upsert',
  title: 'upsert',
  _formatted: { title: `${PRE}upsert${POST}`, body: `Updates the row where names, or ${PRE}inserts${POST} create` },
};

describe('titleResults', () => {
  it('filters page titles and groups, inside words, in reading order', () => {
    expect(titleResults(DOCS_NAV, 'migrat').map((r) => r.href)).toEqual([
      '/migrate-from-prisma',
      '/migrate-from-drizzle',
      '/migrate',
    ]);
    expect(titleResults(DOCS_NAV, 'ENGINES').map((r) => r.title)).toEqual([
      'Database engines',
      'Postgres-compatible databases',
      'PowDB',
      'Writing a dialect',
    ]);
    expect(titleResults(DOCS_NAV, '').length).toBe(41);
    expect(titleResults(DOCS_NAV, 'zzzz')).toEqual([]);
  });
});

describe('parseHighlighted', () => {
  it('splits marked words out, and drops a marker left unpaired', () => {
    expect(parseHighlighted(`a ${PRE}b${POST} c`)).toEqual([
      { text: 'a ', hit: false },
      { text: 'b', hit: true },
      { text: ' c', hit: false },
    ]);
    expect(parseHighlighted(`x${PRE}y`)).toEqual([
      { text: 'x', hit: false },
      { text: 'y', hit: true },
    ]);
  });
});

describe('headbandResults', () => {
  it('links a hit through the sidebar registry, with its page as the subtitle', () => {
    const [r] = headbandResults(DOCS_NAV, [UPSERT_HIT]);
    expect(r).toEqual({
      key: 'queries#upsert',
      href: '/queries#upsert',
      title: 'upsert',
      subtitle: 'Reading and writing',
      titleParts: [{ text: 'upsert', hit: true }],
      snippet: [
        { text: 'Updates the row where names, or ', hit: false },
        { text: 'inserts', hit: true },
        { text: ' create', hit: false },
      ],
    });
  });

  it("gives a page top its group, and no snippet when the body has no match", () => {
    const [r] = headbandResults(DOCS_NAV, [{ page: 'relations', anchor: '', title: 'Relations', _formatted: { body: 'plain' } }]);
    expect(r.href).toBe('/relations');
    expect(r.subtitle).toBe('Querying');
    expect('snippet' in r).toBe(false);
  });

  it('drops hits for unknown pages, odd anchors, no title, and repeats', () => {
    const out = headbandResults(DOCS_NAV, [
      { page: 'not-a-page', anchor: '', title: 'x' },
      { page: 'https://evil.example', anchor: '', title: 'x' },
      { page: 'queries', anchor: '"><script>', title: 'x' },
      { page: 'queries', anchor: 'reading', title: '' },
      { page: 'queries', anchor: 'reading', title: 'Reading' },
      { page: 'queries', anchor: 'reading', title: 'Reading again' },
      { page: 5, anchor: null, title: {} },
    ]);
    expect(out.map((r) => r.href)).toEqual(['/queries#reading']);
  });
});

describe('searchDocs', () => {
  it('asks the docs index for a few highlighted hits and shows them', async () => {
    const fake = fakeClient(async () => ({ hits: [UPSERT_HIT], processingTimeMs: 1, query: 'upsert' }));
    const answer = await searchDocs({ query: '  upsert ', nav: DOCS_NAV, client: fake.client });
    expect(answer.source).toBe('headband');
    expect(answer.results.map((r) => r.href)).toEqual(['/queries#upsert']);
    expect(fake.calls.length).toBe(1);
    expect(fake.calls[0].index).toBe(DOCS_SEARCH_INDEX);
    expect(fake.calls[0].query).toBe('upsert');
    expect(fake.calls[0].params).toMatchObject({
      limit: PALETTE_LIMIT,
      attributesToHighlight: ['title', 'body'],
      highlightPreTag: PRE,
      highlightPostTag: POST,
    });
  });

  it('falls back to the title filter with no client, and never searches an empty query', async () => {
    const none = await searchDocs({ query: 'migrat', nav: DOCS_NAV, client: null });
    expect(none.source).toBe('titles');
    expect(none.reason).toBe('no-client');
    expect(none.results.length).toBe(3);

    const fake = fakeClient(async () => ({ hits: [UPSERT_HIT] }));
    const empty = await searchDocs({ query: '   ', nav: DOCS_NAV, client: fake.client });
    expect(empty.reason).toBe('empty-query');
    expect(fake.calls.length).toBe(0);
  });

  it('falls back to the title filter when the search fails, times out, or answers oddly', async () => {
    for (const answer of [
      async () => {
        throw new Error('Search timed out after 3500 ms');
      },
      async () => ({ error: 'nope' }),
      async () => null,
    ]) {
      const fake = fakeClient(answer);
      const out = await searchDocs({ query: 'relations', nav: DOCS_NAV, client: fake.client });
      expect(out.source).toBe('titles');
      expect(out.reason).toBe('failed');
      expect(out.results.map((r) => r.href)).toEqual(['/relations']);
    }
  });

  it('falls back to the title filter when no hit is usable', async () => {
    const fake = fakeClient(async () => ({ hits: [{ page: 'gone', anchor: '', title: 'Gone' }] }));
    const out = await searchDocs({ query: 'studio', nav: DOCS_NAV, client: fake.client });
    expect(out.source).toBe('titles');
    expect(out.reason).toBe('no-hits');
    expect(out.results.map((r) => r.href)).toEqual(['/studio']);
  });
});

describe('isSearchKey', () => {
  it('lets only a search key into the browser', () => {
    expect(isSearchKey('hb_src_abc123')).toBe(true);
    expect(isSearchKey(' hb_src_abc123 ')).toBe(true);
    expect(isSearchKey('hb_adm_abc123')).toBe(false);
    expect(isSearchKey('')).toBe(false);
    expect(isSearchKey(undefined)).toBe(false);
  });
});
