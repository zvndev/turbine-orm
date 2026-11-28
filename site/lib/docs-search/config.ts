/**
 * Docs search on turbineorm.dev: the search box (components/DocsSearch.tsx) searches a Headband
 * index of the docs' titles, headings, prose and code, and falls back to a filter over page
 * titles when Headband does not answer.
 *
 * The index lives on its own Headband project's `main` branch. scripts/docs-search-sync.ts fills
 * it after every production build; the box searches it with a search-only key.
 *
 * Plain module with no imports, shared by the box, the build step and the tests.
 */

/** The index uid. */
export const DOCS_SEARCH_INDEX = 'turbine-docs';

/** Where the box and the build step reach Headband, unless an env var says otherwise. */
export const DOCS_SEARCH_DEFAULT_HOST = 'https://api.headband.dev';

/**
 * The index's settings. Searchable attributes are in ranking order: a match in a title beats one
 * in a heading, then the page's title, then prose, then code samples. Typo tolerance allows one
 * typo from four letters and two from eight: API words are short ("upsrt", "relaton"). Ties go
 * to the record that comes first in the docs' reading order (`order`), which puts the guides
 * ahead of the changelog.
 */
export const DOCS_SEARCH_SETTINGS = {
  searchableAttributes: ['title', 'headings', 'pageTitle', 'body', 'code'],
  displayedAttributes: ['id', 'page', 'anchor', 'title', 'pageTitle', 'group', 'body'],
  rankingRules: ['words', 'typo', 'proximity', 'attribute', 'sort', 'exactness', 'order:asc'],
  typoTolerance: { enabled: true, minWordSizeForTypos: { oneTypo: 4, twoTypos: 8 } },
};
