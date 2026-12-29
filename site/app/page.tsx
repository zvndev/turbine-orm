import Link from 'next/link';
import { codeToHtml } from 'shiki';
import { CodeTabs } from '../components/CodeTabs';
import { CopyButton } from '../components/CopyButton';
import { HeroFallback } from '../components/hero/HeroFallback';
import { HeroStage } from '../components/hero/HeroStage';
import { SiteFooter, SiteHeader } from '../components/SiteChrome';
import { BENCH, measuredOn, ms, shortRatio, timesTurbine } from '../lib/bench';
import { HOME_DESCRIPTION } from '../lib/marketing';
import { TURBINE_VERSION } from '../lib/version';

/*
 * Every figure on this page has a source in the repo:
 *   100 post IDs:        src/test/nested-write-batch.test.ts
 *   benchmark figures:   lib/bench-results.json, a copy of benchmarks/results-<version>.json
 *   97% (up from 73%):   evals/AGENT-EVAL-0.73.0.md, CHANGELOG 0.73.0
 */

const examples = [
  {
    label: 'Read',
    file: 'feed.ts',
    caption: 'Each user’s five latest posts and every comment with its author. One round trip with the join strategy.',
    code: `const feed = await db.users.findMany({
  where: { orgId },
  relationLoadStrategy: 'join',
  with: {
    posts: {
      orderBy: { createdAt: 'desc' },
      limit: 5,
      with: { comments: { with: { author: true } } },
    },
  },
});

feed[0].posts[0].comments[0].author.name; // string, autocompleted`,
  },
  {
    label: 'Write',
    file: 'signup.ts',
    caption: 'A user and their first posts in one call. If any row fails, none of them are written.',
    code: `const user = await db.users.create({
  data: {
    email: 'ada@example.com',
    name: 'Ada',
    posts: {
      create: [{ title: 'Hello, Postgres' }, { title: 'Second post' }],
    },
  },
});`,
  },
  {
    label: 'Transactions',
    file: 'checkout.ts',
    caption: 'All or nothing. If anything inside throws, none of it happened.',
    code: `await db.$transaction(async (tx) => {
  const order = await tx.orders.create({ data: { userId, total } });

  await tx.users.update({
    where: { id: userId },
    data: { credits: { decrement: total } },
  });

  return order;
});`,
  },
  {
    label: 'Vectors',
    file: 'search.ts',
    caption: 'Nearest-neighbour search on pgvector. Your AI features, without a second database.',
    code: `const similar = await db.docs.findMany({
  where: { workspaceId },
  orderBy: {
    embedding: { distance: { to: queryVector, metric: 'cosine' } },
  },
  limit: 5,
});`,
  },
  {
    label: 'Stream',
    file: 'export.ts',
    caption: 'Millions of rows in constant memory. Break out early and the cursor closes itself.',
    code: `for await (const order of db.orders.findManyStream({
  where: { status: 'paid' },
  orderBy: { id: 'asc' },
})) {
  await invoices.send(order);
}`,
  },
];

const stats = [
  { value: '100', label: 'posts linked by ID', note: '1 lookup + 1 update on posts' },
  { value: '1', label: 'round trip with join', note: 'users, posts and comments' },
  { value: 'pg', label: 'only runtime dependency', note: 'no engine binary, no WASM' },
  { value: '97%', label: 'first-try pass rate', note: '0.73.0 eval with the agent skill' },
];

const pains = [
  {
    pain: 'Two queries for every post you link.',
    fix: (
      <>
        In the <Link href="/benchmarks">0.96.1 test</Link>, linking 100 distinct post IDs took one lookup and one
        update on the posts table. PostgreSQL and SQLite can batch these{' '}
        <Link href="/nested-writes">simple connections</Link> when no middleware or global filters apply.
      </>
    ),
  },
  {
    pain: 'One bad filter away from an empty table.',
    fix: 'An update or delete with an empty or always-true filter throws instead of running. Doing it on purpose takes a flag no request body can fake.',
  },
  {
    pain: 'A slow query nobody can explain.',
    fix: 'Print any query before it runs, pull its plan from your code, and let turbine doctor find the index you forgot.',
  },
  {
    pain: 'Dependencies you never asked for.',
    fix: (
      <>
        Turbine&apos;s entire dependency list is <code>{'"pg": "^8.15.0"'}</code>. No engine binary, nothing to keep in
        sync, and it runs on Node, Vercel Edge, Cloudflare Workers and Deno Deploy.
      </>
    ),
  },
];

const overhead = BENCH.geomean.overheadVsControl;
const bars = [
  { name: 'hand-written SQL', ratio: 1.0, tone: 'base' },
  { name: 'Turbine', ratio: overhead.turbine, tone: 'lead' },
  { name: 'Drizzle', ratio: overhead.drizzle, tone: 'other' },
  { name: 'Prisma', ratio: overhead.prisma, tone: 'other' },
];
const barMax = Math.max(...bars.map((b) => b.ratio));
const rttFar = BENCH.latency.rtt.length - 1;
const perRowStream = BENCH.streaming.find((s) => s.arm.includes('per row'));
const rcStream = BENCH.streaming.find((s) => s.arm.startsWith('Drizzle 1.0'));

const agentPowers = [
  {
    title: 'It knows your schema',
    body: 'Every table, every relation, and the path from one to another. No guessing at column names.',
    tools: ['schema_overview', 'relation_graph', 'find_join_path'],
  },
  {
    title: 'It checks before it runs',
    body: 'Your agent can compile a query and read its plan before it ever runs it.',
    tools: ['compile_query', 'explain_query'],
  },
  {
    title: 'It looks, it never touches',
    body: 'Every tool is read-only, and private columns are redacted before the model sees a single row.',
    tools: ['sample_rows', 'table_stats'],
  },
  {
    title: 'It fixes its own mistakes',
    body: 'Every error code comes with its cause and the fix, so your agent can recover without asking you.',
    tools: ['explain_error', 'doctor_report'],
  },
];

const safety = [
  {
    title: 'No accidental wipes',
    body: 'Delete or update with an empty filter and Turbine throws instead of emptying the table. Meant it? There is a flag for that, and a request body cannot set it.',
  },
  {
    title: 'Private columns stay private',
    body: 'Mark a column as PII and it stays out of query results, Studio and your agent until you explicitly ask for it.',
  },
  {
    title: 'Migrations that ask first',
    body: 'Dropping a table or a column waits until you type "destroy my data". In CI you pass a flag, on purpose.',
  },
  {
    title: 'Keep posts with their owner',
    body: 'Enable scopedConnect to reject a nested connect that would move a post to a different user, even inside an explicit transaction.',
  },
  {
    title: 'A data browser that can’t break things',
    body: 'turbine studio is read-only unless you start it with --write. Try the demo, no database needed.',
  },
  {
    title: 'It finds your missing indexes',
    body: 'turbine doctor ranks missing foreign key indexes by read benefit and write cost. Add --fix to generate a migration.',
  },
];

const inTheBox = [
  { title: 'Vector search', body: 'Similarity search on pgvector for your AI features.', href: '/vector' },
  { title: 'Realtime events', body: 'Push events between servers through Postgres. No Redis.', href: '/realtime' },
  { title: 'Full-text search', body: 'Real search over your text columns. No search cluster to run.', href: '/filtering#full-text-search' },
  { title: 'Row-level security', body: 'Let Postgres decide who sees which rows.', href: '/transactions' },
  { title: 'Batched queries', body: 'Send a whole dashboard of queries in one round trip.', href: '/transactions' },
  { title: 'Streaming', body: 'Read rows in batches through a Postgres cursor.', href: '/queries#findmanystream' },
  { title: 'Soft delete and tenancy', body: 'Set a filter once and every query on the table respects it.', href: '/global-filters' },
  { title: 'Query plans', body: 'Ask Postgres why a query is slow, right from your code.', href: '/client#explain' },
  { title: 'Metrics', body: 'Latency percentiles and a local dashboard. No SaaS.', href: '/observability' },
  { title: 'Typed errors', body: 'Every error has a code and a link to the fix.', href: '/errors' },
  { title: 'Many-to-many', body: 'Keep the right page order across 32,001 tags.', href: '/benchmarks' },
  { title: 'More databases', body: 'SQLite, MySQL and SQL Server when you need them.', href: '/engines' },
];

export default async function Home() {
  const tabs = await Promise.all(
    examples.map(async ({ code, ...rest }) => ({
      ...rest,
      html: await codeToHtml(code, { lang: 'typescript', theme: 'github-dark-dimmed' }),
    })),
  );

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'Turbine ORM',
    description: HOME_DESCRIPTION,
    softwareVersion: TURBINE_VERSION,
    applicationCategory: 'DeveloperApplication',
    operatingSystem: 'Any',
    url: 'https://turbineorm.dev',
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    author: { '@type': 'Organization', name: 'ZVN', url: 'https://github.com/zvndev' },
  };

  return (
    <div className="landing">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />
      <SiteHeader />

      <main id="main">
        {/* ========== HERO ========== */}
        <section className="hero" aria-labelledby="hero-title">
          <HeroStage>
            <HeroFallback />
          </HeroStage>
          <div className="hero-scrim" aria-hidden="true" />

          <div className="hero-inner">
            <p className="eyebrow">The TypeScript ORM for Postgres</p>
            <h1 id="hero-title" className="hero-title">
              Nested data.
              <br />
              <span className="hero-title-accent">One typed call.</span>
            </h1>

            <p className="hero-lede">
              Load users, their posts and each post&apos;s comments with one <code>findMany</code>. Choose a single
              SQL statement or let Turbine batch related rows. TypeScript knows every field either way.
            </p>

            <div className="hero-actions">
              <div className="install">
                <span className="install-prompt" aria-hidden="true">
                  $
                </span>
                <code>npm install turbine-orm</code>
                <CopyButton text="npm install turbine-orm" />
              </div>
              <Link href="/quickstart" className="btn btn-primary" data-lf="quickstart-hero">
                Get started
                <Arrow />
              </Link>
              <Link href="/benchmarks" className="btn btn-ghost">
                See the benchmarks
              </Link>
            </div>
          </div>

          <dl className="hero-stats">
            {stats.map((s) => (
              <div key={s.label} className="hero-stat">
                <dt>
                  {s.label}
                  <span className="hero-stat-note">{s.note}</span>
                </dt>
                <dd>{s.value}</dd>
              </div>
            ))}
          </dl>
        </section>

        {/* ========== WHY SWITCH ========== */}
        <section className="section" aria-labelledby="why-title">
          <header className="section-head">
            <p className="eyebrow">Why switch</p>
            <h2 id="why-title" className="section-title">
              Stop fighting your ORM.
            </h2>
            <p className="section-lede">
              The things that make database code slow, scary and hard to debug, fixed at the source.
            </p>
          </header>
          <ul className="pain-grid">
            {pains.map((p) => (
              <li key={p.pain} className="pain-card">
                <p className="pain">{p.pain}</p>
                <p className="fix">{p.fix}</p>
              </li>
            ))}
          </ul>
        </section>

        {/* ========== THE API ========== */}
        <section className="section api-layout" aria-labelledby="api-title">
          <header className="section-head">
            <p className="eyebrow">The API</p>
            <h2 id="api-title" className="section-title">
              The API you already know.
              <br />
              Types at every level.
            </h2>
            <p className="section-lede">
              If you have written Prisma, you can write Turbine today: <code>findMany</code>, <code>where</code>,{' '}
              <code>with</code>, <code>create</code>. The difference is what happens after you hit save.
            </p>
          </header>
          <CodeTabs tabs={tabs} />
        </section>

        {/* ========== BENCHMARKS ========== */}
        <section className="section" aria-labelledby="bench-title">
          <header className="section-head">
            <p className="eyebrow">Benchmarks · {measuredOn()}</p>
            <h2 id="bench-title" className="section-title">
              How Turbine {BENCH.version} compared.
            </h2>
            <p className="section-lede">
              Across {BENCH.geomean.ratioToFastest.scenarios} queries, Drizzle took{' '}
              {shortRatio(timesTurbine('drizzle'))} as long as Turbine and Prisma took{' '}
              {shortRatio(timesTurbine('prisma'))} as long, by geometric mean. The chart compares the{' '}
              {overhead.scenarios} queries that also had a hand-written SQL version.
            </p>
          </header>

          <div className="bench">
            <figure className="bench-chart">
              <figcaption>Time per query against hand-written SQL. Shorter is faster.</figcaption>
              <ol className="bars">
                {bars.map((b) => (
                  <li key={b.name} className={`bar bar-${b.tone}`}>
                    <span className="bar-name">{b.name}</span>
                    <span className="bar-track">
                      <span className="bar-fill" style={{ width: `${(b.ratio / barMax) * 100}%` }} />
                    </span>
                    <span className="bar-value">{b.ratio.toFixed(2)}x</span>
                  </li>
                ))}
              </ol>
            </figure>

            <div className="bench-notes">
              <div className="note">
                <p className="note-figure">Five dashboard queries</p>
                <p>
                  At {BENCH.latency.rtt[rttFar]} ms simulated latency, a Turbine pipeline took{' '}
                  {Math.round(BENCH.latency.turbinePipeline[rttFar])} ms and a Drizzle transaction took{' '}
                  {Math.round(BENCH.latency.drizzleTransaction[rttFar])} ms.
                </p>
              </div>
              <div className="note note-loss">
                <p className="note-figure">Where we lost</p>
                <p>
                  Row-by-row streaming. Against Drizzle&apos;s 1.0 release candidate our per-row stream took{' '}
                  {perRowStream ? ms(perRowStream.median) : ''} ms to its {rcStream ? ms(rcStream.median) : ''}. The
                  batched stream tied.
                </p>
              </div>
            </div>
          </div>

          <p className="fineprint">
            {measuredOn()}, against Prisma {BENCH.env.prisma} and Drizzle {BENCH.env.drizzle} on PostgreSQL{' '}
            {BENCH.env.postgres}, on a dedicated AMD Ryzen 9 7950X benchmark box: 1,000 users, 10,000 posts and 50,000 comments, medians of {BENCH.env.runs} runs of{' '}
            {BENCH.env.rounds} interleaved rounds. The bars are the geometric mean over the{' '}
            {overhead.scenarios} scenarios with a hand-written control; the headline compares{' '}
            {BENCH.geomean.ratioToFastest.scenarios}. The batch figure adds the round trip through a local proxy.
            Method, raw data and losses on the <Link href="/benchmarks">benchmarks page</Link>.
          </p>
        </section>

        {/* ========== AGENTS ========== */}
        <section className="section" aria-labelledby="agents-title">
          <header className="section-head">
            <p className="eyebrow">For coding agents</p>
            <h2 id="agents-title" className="section-title">
              Let your agent drive.
              <br />
              Turbine keeps it on the track.
            </h2>
            <p className="section-lede">
              Turbine ships an agent skill and an MCP server. In the{' '}
              <a href="https://github.com/zvndev/turbine-orm/blob/main/evals/AGENT-EVAL-0.73.0.md">0.73.0 evaluation</a>,
              Sonnet 5 passed 97% of query tasks on the first try with the skill, up from 73% without it.
            </p>
          </header>
          <ul className="tool-grid">
            {agentPowers.map((p) => (
              <li key={p.title} className="tool">
                <h3 className="tool-title">{p.title}</h3>
                <p className="tool-body">{p.body}</p>
                <p className="tool-tags">
                  {p.tools.map((t) => (
                    <code key={t}>{t}</code>
                  ))}
                </p>
              </li>
            ))}
          </ul>
          <p className="section-link">
            <Link href="/ai-agents">
              Set it up in Claude Code or Cursor <Arrow />
            </Link>
          </p>
        </section>

        {/* ========== SAFETY ========== */}
        <section className="section" aria-labelledby="safety-title">
          <header className="section-head">
            <p className="eyebrow">Built-in checks</p>
            <h2 id="safety-title" className="section-title">
              Catch mistakes before you write.
            </h2>
            <p className="section-lede">
              Guard against empty filters, accidental ownership changes and destructive migrations.
            </p>
          </header>
          <ul className="safety-grid">
            {safety.map((s) => (
              <li key={s.title} className="card">
                <h3>{s.title}</h3>
                <p>{s.body}</p>
              </li>
            ))}
          </ul>
        </section>

        {/* ========== IN THE BOX ========== */}
        <section className="section" aria-labelledby="box-title">
          <header className="section-head">
            <p className="eyebrow">In the box</p>
            <h2 id="box-title" className="section-title">
              Everything you used to drop to raw SQL for.
            </h2>
            <p className="section-lede">Typed, documented and free. No paid tier, no account, no telemetry.</p>
          </header>
          <ul className="box-grid">
            {inTheBox.map((f) => (
              <li key={f.title}>
                <Link href={f.href} className="box-tile">
                  <span className="box-title">{f.title}</span>
                  <span className="box-body">{f.body}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>

        {/* ========== SWITCHING ========== */}
        <section className="section" aria-labelledby="move-title">
          <header className="section-head">
            <p className="eyebrow">Switching</p>
            <h2 id="move-title" className="section-title">
              Move over one file at a time.
            </h2>
            <p className="section-lede">No big-bang rewrite. Your old queries keep running while the new ones land.</p>
          </header>
          <div className="move-grid">
            <Link href="/migrate-from-prisma" className="move-card">
              <span className="move-from">From Prisma</span>
              <span className="move-body">
                One command reads your <code>schema.prisma</code>. A compatibility client keeps most of your
                existing Prisma code running while you port at your own pace.
              </span>
              <span className="move-cta">
                Prisma migration guide <Arrow />
              </span>
            </Link>
            <Link href="/migrate-from-drizzle" className="move-card">
              <span className="move-from">From Drizzle</span>
              <span className="move-body">
                The Drizzle calls you use, mapped to Turbine, plus the behavior differences to check before you
                switch.
              </span>
              <span className="move-cta">
                Drizzle migration guide <Arrow />
              </span>
            </Link>
          </div>
        </section>

        {/* ========== CTA ========== */}
        <section className="cta" aria-labelledby="cta-title">
          <h2 id="cta-title">Take the fast line.</h2>
          <p>Install Turbine, point it at Postgres, and run your first typed query in minutes.</p>
          <div className="cta-actions">
            <Link href="/quickstart" className="btn btn-primary" data-lf="quickstart-cta">
              Get started
              <Arrow />
            </Link>
            <a
              href="https://github.com/zvndev/turbine-orm"
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-ghost"
              data-lf="github-cta"
            >
              Star on GitHub
            </a>
          </div>
        </section>
      </main>

      <SiteFooter />
    </div>
  );
}

function Arrow() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 12h14M12 5l7 7-7 7" />
    </svg>
  );
}
