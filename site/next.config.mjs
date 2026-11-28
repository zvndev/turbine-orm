import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import createMDX from '@next/mdx';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Tracing root must match what the Vercel builder treats as the deploy root:
// the builder resolves the .next output RELATIVE to this path. Git-connected
// deploys clone the whole repo (/vercel/path0) and build in path0/site, so
// the root is the repo root, pinning it to site/ made the builder lstat
// /vercel/path0/.next (ENOENT, failed deploy). Site-only CLI uploads have no
// root manifest; there the app dir itself is the root.
const repoRoot = resolve(__dirname, '..');
const tracingRoot = existsSync(join(repoRoot, 'package.json')) ? repoRoot : __dirname;

/** @type {import('rehype-pretty-code').Options} */
const prettyCodeOptions = {
  theme: 'github-dark-dimmed',
  keepBackground: false,
  // Fenced blocks without a language read as TypeScript. Inline code stays
  // plain: keyword colors on single words like `with` read as warnings.
  defaultLang: { block: 'ts' },
};

// Next inlines every NEXT_PUBLIC_ value into the browser bundle, so a key there is public. Only a
// Headband search key belongs in the docs search one; anything else (an admin key pasted into the
// wrong variable) stops the build before it can ship.
const docsSearchKey = process.env.NEXT_PUBLIC_TURBINE_DOCS_SEARCH_KEY?.trim();
if (docsSearchKey && !/^hb_src_\S+$/.test(docsSearchKey)) {
  throw new Error(
    'NEXT_PUBLIC_TURBINE_DOCS_SEARCH_KEY is not a Headband search key (hb_src_...). It would be public in the docs bundle, so the build stops.',
  );
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  pageExtensions: ['ts', 'tsx', 'js', 'jsx', 'md', 'mdx'],
  reactStrictMode: true,
  outputFileTracingRoot: tracingRoot,
  // The docs live at root-level paths (/cli, /migrate, …), not under /docs.
  // Redirect the common /docs and /docs/:slug guesses to their real pages
  // instead of 404ing.
  async redirects() {
    return [
      { source: '/docs', destination: '/', permanent: true },
      { source: '/docs/:slug*', destination: '/:slug*', permanent: true },
    ];
  },
};

// Next 16 builds with Turbopack by default, which requires MDX loader options
// to be serializable. Pass remark/rehype plugins as [name, options] string
// tuples (not imported function references) so Turbopack can resolve them.
const withMDX = createMDX({
  extension: /\.mdx?$/,
  options: {
    remarkPlugins: [['remark-gfm', {}]],
    rehypePlugins: [
      ['rehype-slug', {}],
      ['rehype-pretty-code', prettyCodeOptions],
    ],
  },
});

export default withMDX(nextConfig);
