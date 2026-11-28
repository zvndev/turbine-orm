/**
 * The docs' pages in reading order, by sidebar group. The sidebar renders it, and docs search
 * reads it: which pages the index holds (scripts/docs-search-sync.ts), and which links a search
 * hit may open (lib/docs-search/palette.ts).
 *
 * Plain data with no imports, so the build step can load it under Node's type stripping.
 */
export type NavItem = { href: string; label: string };
export type NavSection = { title: string; items: NavItem[] };

export const DOCS_NAV: NavSection[] = [
  {
    title: 'Start here',
    items: [
      { href: '/why-turbine', label: 'Why Turbine' },
      { href: '/quickstart', label: 'Quick start' },
      { href: '/migrate-from-prisma', label: 'Migrate from Prisma' },
      { href: '/migrate-from-drizzle', label: 'Migrate from Drizzle' },
    ],
  },
  {
    title: 'Querying',
    items: [
      { href: '/queries', label: 'Reading and writing' },
      { href: '/filtering', label: 'Filtering and sorting' },
      { href: '/relations', label: 'Relations' },
      { href: '/nested-writes', label: 'Nested writes' },
      { href: '/aggregations', label: 'Aggregations' },
      { href: '/transactions', label: 'Transactions and pipelines' },
      { href: '/raw-sql', label: 'Raw SQL' },
      { href: '/client', label: 'Client API' },
    ],
  },
  {
    title: 'Features',
    items: [
      { href: '/global-filters', label: 'Global filters' },
      { href: '/optimistic-locking', label: 'Optimistic locking' },
      { href: '/vector', label: 'Vector search' },
      { href: '/realtime', label: 'Realtime (LISTEN/NOTIFY)' },
    ],
  },
  {
    title: 'Schema',
    items: [
      { href: '/schema', label: 'Schema' },
      { href: '/migrate', label: 'Migrations' },
      { href: '/seeding', label: 'Seeding' },
      { href: '/views', label: 'Views and generated columns' },
      { href: '/zod', label: 'Zod schemas' },
    ],
  },
  {
    title: 'Deploy',
    items: [
      { href: '/serverless', label: 'Serverless and edge' },
      { href: '/neon', label: 'Neon' },
      { href: '/batadb', label: 'BataDB' },
      { href: '/read-replicas', label: 'Read replicas' },
      { href: '/recipes', label: 'Framework recipes' },
    ],
  },
  {
    title: 'Engines',
    items: [
      { href: '/engines', label: 'Database engines' },
      { href: '/compatibility', label: 'Postgres-compatible databases' },
      { href: '/powdb', label: 'PowDB' },
      { href: '/dialects', label: 'Writing a dialect' },
    ],
  },
  {
    title: 'Tooling',
    items: [
      { href: '/cli', label: 'CLI' },
      { href: '/cli-module', label: 'CLI config module' },
      { href: '/doctor', label: 'turbine doctor' },
      { href: '/studio', label: 'Studio' },
      { href: '/mcp', label: 'MCP server' },
      { href: '/ai-agents', label: 'AI agents' },
      { href: '/observability', label: 'Observability' },
    ],
  },
  {
    title: 'Reference',
    items: [
      { href: '/errors', label: 'Typed errors' },
      { href: '/benchmarks', label: 'Benchmarks' },
      { href: '/upgrading-to-0-90', label: 'Upgrading to 0.90' },
      { href: '/changelog', label: 'Changelog' },
    ],
  },
];
