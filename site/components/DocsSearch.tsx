'use client';

import { headband, MIN_SEARCH_TIMEOUT_MS, type HeadbandClient } from '@headband/react';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { DOCS_NAV } from '../lib/docs-nav';
import { DOCS_SEARCH_DEFAULT_HOST, DOCS_SEARCH_INDEX } from '../lib/docs-search/config';
import {
  isSearchKey,
  searchDocs,
  titleResults,
  type PaletteAnswer,
  type PaletteResult,
  type TextPart,
} from '../lib/docs-search/palette';

// Docs search. Full-text search on Headband (lib/docs-search/palette.ts), with the page-title
// filter whenever Headband has not answered: on open, while a slow search runs, and when a
// search fails. The list is never empty because Headband is unreachable.

/** Typing pause before a search is sent. */
const SEARCH_DEBOUNCE_MS = 90;
/** A search slower than this shows the title filter's matches until it answers. */
const SLOW_SEARCH_MS = 700;

let client: HeadbandClient | null | undefined;

/**
 * The browser's Headband client, or null when this build has no search key (local dev, previews):
 * then the box is the title filter alone. The key is a search key of the docs search project,
 * inlined at build time; a search key is meant for browsers. A 3.5 s attempt, the shortest the
 * client takes, with one retry: the title filter shows meanwhile.
 */
function docsSearchClient(): HeadbandClient | null {
  if (client !== undefined) return client;
  const key = process.env.NEXT_PUBLIC_TURBINE_DOCS_SEARCH_KEY?.trim();
  const host = process.env.NEXT_PUBLIC_TURBINE_DOCS_SEARCH_URL?.trim() || DOCS_SEARCH_DEFAULT_HOST;
  client = isSearchKey(key) ? headband(host, key, { timeoutMs: MIN_SEARCH_TIMEOUT_MS }) : null;
  return client;
}

function SearchIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <circle cx="8.5" cy="8.5" r="5.5" />
      <path d="M13 13l4 4" strokeLinecap="round" />
    </svg>
  );
}

/** The button that opens the search box. `compact` is the mobile top bar's icon button. */
export function DocsSearchButton({ onOpen, compact = false }: { onOpen: () => void; compact?: boolean }) {
  return (
    <button
      type="button"
      className={compact ? 'docs-search-btn docs-search-btn-compact' : 'docs-search-btn'}
      onClick={onOpen}
      aria-label="Search the docs"
      aria-haspopup="dialog"
    >
      <SearchIcon />
      {!compact && (
        <>
          <span className="docs-search-btn-label">Search docs</span>
          <kbd className="docs-search-kbd">⌘K</kbd>
        </>
      )}
    </button>
  );
}

/** Opens the box on Cmd-K, Ctrl-K, or "/" outside a text field. */
export function useDocsSearchShortcut(open: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        open();
        return;
      }
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      e.preventDefault();
      open();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);
}

/** Headband's marked words. Plain text parts: nothing from the index is rendered as HTML. */
function Parts({ parts }: { parts: TextPart[] }) {
  return (
    <>
      {parts.map((p, i) =>
        p.hit ? (
          <mark key={i}>{p.text}</mark>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  );
}

/** The title with the part that matches the query marked. */
function Highlight({ text, query }: { text: string; query: string }) {
  const q = query.trim();
  const at = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark>{text.slice(at, at + q.length)}</mark>
      {text.slice(at + q.length)}
    </>
  );
}

interface ShownAnswer extends PaletteAnswer {
  query: string;
}

export function DocsSearchPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [query, setQuery] = useState('');
  // The row the reader moved to (arrow keys or pointer) since they last typed, by key. It stays
  // highlighted when an answer lands with it, so Enter opens what they chose; else the top row.
  const [chosen, setChosen] = useState<string | null>(null);
  // Headband's latest answer, for whichever query it was. Shown while the next one is typed.
  const [answer, setAnswer] = useState<ShownAnswer | null>(null);
  // The query whose search is slow, so the title filter shows meanwhile.
  const [slowQuery, setSlowQuery] = useState<string | null>(null);
  // The query Enter was pressed on while the list still showed an earlier query's hits. Its row
  // opens once this query's own answer (or the title filter) is shown, never the earlier hit.
  const [pendingEnter, setPendingEnter] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const router = useRouter();
  const searchClient = docsSearchClient();
  const q = query.trim();

  // Cleared on close, so a reopened box never shows the last query, even for a frame.
  useEffect(() => {
    if (open) return;
    setQuery('');
    setChosen(null);
    setAnswer(null);
    setSlowQuery(null);
    setPendingEnter(null);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    // Focus goes back where it was when the box closes, and the page behind does not scroll.
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const focus = setTimeout(() => inputRef.current?.focus(), 20);
    // Wakes the engine behind the docs index now, so the first search does not wait for it.
    searchClient?.warmOnFocus(DOCS_SEARCH_INDEX);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
        return;
      }
      if (e.key !== 'Tab') return;
      // Tab stays inside the box.
      const items = [...(panelRef.current?.querySelectorAll<HTMLElement>('input, button') ?? [])];
      if (items.length === 0) return;
      const at = items.indexOf(document.activeElement as HTMLElement);
      e.preventDefault();
      items[(at + (e.shiftKey ? -1 : 1) + items.length) % items.length]?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(focus);
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
      opener?.focus();
    };
  }, [open, searchClient, onClose]);

  // One search per typing pause. An answer for a query no longer typed is dropped.
  const latest = useRef('');
  useEffect(() => {
    latest.current = q;
    if (!open || !q || !searchClient) return;
    const slow = setTimeout(() => setSlowQuery(q), SLOW_SEARCH_MS);
    const send = setTimeout(() => {
      void searchDocs({ query: q, nav: DOCS_NAV, client: searchClient }).then((a) => {
        if (latest.current !== q) return;
        clearTimeout(slow);
        setAnswer({ ...a, query: q });
      });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(slow);
      clearTimeout(send);
    };
  }, [open, q, searchClient]);

  const titles = useMemo(() => titleResults(DOCS_NAV, q), [q]);
  // What the list shows: Headband's answer for this query. While its search is on its way,
  // Headband's hits for the query this one extends ("upser" while "upsert" is sent), until the
  // search is slow. Otherwise the title filter for this query: no key, an empty query, a slow or
  // failed search, no hits, or a last answer for some other query.
  let shown: PaletteResult[] = titles;
  let fromHeadband = false;
  let degraded = false;
  // Shown hits are an earlier query's, standing in until this query's answer.
  let provisional = false;
  if (searchClient && q) {
    if (answer?.query === q) {
      shown = answer.results;
      fromHeadband = answer.source === 'headband';
      degraded = answer.reason === 'failed';
    } else if (
      answer?.source === 'headband' &&
      answer.results.length > 0 &&
      q.startsWith(answer.query) &&
      slowQuery !== q
    ) {
      shown = answer.results;
      fromHeadband = true;
      provisional = true;
    }
  }
  const activeIndex = chosen ? Math.max(shown.findIndex((r) => r.key === chosen), 0) : 0;
  const moveTo = (i: number) => setChosen(shown[i]?.key ?? null);

  // Keep the active result in view as the arrow keys move it.
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  const select = (result: PaletteResult) => {
    onClose();
    router.push(result.href);
  };

  // Enter pressed on an earlier query's hits opens this query's top row once it is shown.
  const settled = pendingEnter !== null && pendingEnter === q && !provisional;
  const settledRow = settled ? shown[activeIndex] : undefined;
  useEffect(() => {
    if (!settled) return;
    setPendingEnter(null);
    if (settledRow) {
      onClose();
      router.push(settledRow.href);
    }
  }, [settled, settledRow, onClose, router]);

  if (!open) return null;

  return (
    <div className="docs-search-overlay" role="dialog" aria-modal="true" aria-label="Search the docs">
      <div className="docs-search-backdrop" onClick={onClose} role="presentation" />
      <div className="docs-search-panel" ref={panelRef}>
        <div className="docs-search-input-row">
          <SearchIcon />
          <input
            id="docs-search-input"
            ref={inputRef}
            type="text"
            // A query, not a sentence: a phone keyboard must not capitalize or correct it.
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
            role="combobox"
            aria-expanded="true"
            aria-controls="docs-search-results"
            aria-activedescendant={shown.length > 0 ? `docs-search-option-${activeIndex}` : undefined}
            aria-label="Search the docs"
            placeholder="Search the docs..."
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setChosen(null);
              setPendingEnter(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                moveTo((activeIndex + 1) % Math.max(shown.length, 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                moveTo((activeIndex - 1 + shown.length) % Math.max(shown.length, 1));
              } else if (e.key === 'Enter' && shown[activeIndex]) {
                e.preventDefault();
                // A row the reader moved to was their choice; the top row of an earlier query's
                // hits was not, so that waits for this query's own answer.
                if (provisional && !chosen) setPendingEnter(q);
                else select(shown[activeIndex]);
              }
            }}
          />
          <button type="button" className="docs-search-close" onClick={onClose} aria-label="Close search">
            Esc
          </button>
        </div>
        {degraded && (
          <p className="docs-search-note" role="status">
            Full-text search did not answer, so these are page titles only.
          </p>
        )}
        {shown.length === 0 && <p className="docs-search-empty">No pages match &ldquo;{q}&rdquo;.</p>}
        <div
          ref={listRef}
          id="docs-search-results"
          className="docs-search-results"
          role="listbox"
          aria-label="Search results"
          data-docs-search-client={searchClient ? 'on' : 'off'}
          data-docs-search-source={fromHeadband ? 'headband' : 'titles'}
        >
          {shown.map((r, i) => (
            <div
              key={r.key}
              id={`docs-search-option-${i}`}
              data-index={i}
              role="option"
              aria-selected={i === activeIndex}
              tabIndex={-1}
              className={`docs-search-option${i === activeIndex ? ' active' : ''}`}
              onMouseMove={() => {
                if (i !== activeIndex) moveTo(i);
              }}
              onClick={() => select(r)}
            >
              <span className="docs-search-option-title">
                {fromHeadband && r.titleParts ? <Parts parts={r.titleParts} /> : <Highlight text={r.title} query={q} />}
              </span>
              <span className="docs-search-option-sub">{r.subtitle}</span>
              {fromHeadband && r.snippet && (
                <span className="docs-search-option-snippet">
                  <Parts parts={r.snippet} />
                </span>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
