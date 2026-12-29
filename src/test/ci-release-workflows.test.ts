/**
 * The shape of the CI and release workflows, checked in the unit lane.
 *
 * Each assertion here is a property that fails SILENTLY on GitHub when it is
 * lost, because a workflow that stops checking something still goes green:
 *
 *   - ci.yml and release.yml both call gates.yml, so the release gate is CI's
 *     gate and cannot drift from it.
 *   - release.yml's publish needs every other job in the file, including the
 *     ancestry guard, and runs no build of its own.
 *   - The tarball is packed once. Every job that installs it downloads the
 *     `pack` job's artifact, and publish stages that same file, compares its
 *     hashes, and uploads it with lifecycle scripts off.
 *   - The unit matrix covers the `engines.node` floor and the @types/node major.
 *   - The package-types job runs the same publint/attw flags as package.json.
 *   - Every third-party action is pinned to a full commit SHA.
 *
 * A line parser, like src/test/ci-ok-needs-sync.test.ts: no YAML dependency,
 * and every extraction asserts it found something, so a layout change fails
 * here instead of passing over an empty block.
 *
 * Run: npx tsx --test src/test/ci-release-workflows.test.ts
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const WF = new URL('../../.github/workflows/', import.meta.url);
const read = (file: string) => readFileSync(new URL(file, WF), 'utf8');
const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
  engines: { node: string };
  devDependencies: Record<string, string>;
  scripts: Record<string, string>;
};

/** Top-level jobs: name to the lines of its block. */
function jobs(text: string): Map<string, string[]> {
  const lines = text.split('\n');
  const at = lines.indexOf('jobs:');
  assert.notEqual(at, -1, 'no top-level `jobs:`');
  const out = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of lines.slice(at + 1)) {
    const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (m?.[1]) {
      current = [];
      out.set(m[1], current);
    } else if (current && !/^ {2}#/.test(line)) {
      current.push(line);
    }
  }
  assert.ok(out.size > 0, 'parsed no jobs');
  return out;
}

function job(map: Map<string, string[]>, name: string): string[] {
  const block = map.get(name);
  assert.ok(block, `no job \`${name}\``);
  return block;
}

/** A job's `needs:` in inline or list form. */
function needs(block: string[]): string[] {
  const i = block.findIndex((l) => /^ {4}needs:/.test(l));
  if (i === -1) return [];
  const inline = /^ {4}needs:\s*\[(.*)\]\s*$/.exec(block[i] as string);
  if (inline) {
    return (inline[1] as string)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const single = /^ {4}needs:\s*([A-Za-z0-9_-]+)\s*$/.exec(block[i] as string);
  if (single?.[1]) return [single[1]];
  const out: string[] = [];
  for (const l of block.slice(i + 1)) {
    const m = /^ {6}- ([A-Za-z0-9_-]+)\s*$/.exec(l);
    if (!m?.[1]) break;
    out.push(m[1]);
  }
  return out;
}

/** The steps of a job, each as its lines, keyed by `name:` or `uses:`. */
function steps(block: string[]): { label: string; text: string }[] {
  const out: { label: string; lines: string[] }[] = [];
  for (const l of block) {
    if (/^ {6}- /.test(l)) out.push({ label: '', lines: [l] });
    else if (/^ {8}\S/.test(l) || /^ {10}/.test(l) || l.trim() === '') out.at(-1)?.lines.push(l);
  }
  return out.map((s) => {
    const text = s.lines.join('\n');
    const label = /name: (.+)/.exec(text)?.[1] ?? /uses: (\S+)/.exec(text)?.[1] ?? /run: (.+)/.exec(text)?.[1] ?? '';
    return { label: label.trim(), text };
  });
}

function step(block: string[], name: string): string {
  const s = steps(block).find((x) => x.label === name);
  assert.ok(s, `no step named "${name}"`);
  return s.text;
}

const ci = jobs(read('ci.yml'));
const release = jobs(read('release.yml'));
const nightlyText = read('nightly.yml');
const nightly = jobs(nightlyText);
const gatesText = read('gates.yml');
const gates = jobs(gatesText);

describe('ci.yml and release.yml share one gate workflow', () => {
  it('gates.yml is a callable workflow', () => {
    assert.match(gatesText, /^on:\n {2}workflow_call:/m);
  });

  for (const [file, map] of [
    ['ci.yml', ci],
    ['release.yml', release],
  ] as const) {
    it(`${file} calls gates.yml from a job named \`gates\``, () => {
      const block = job(map, 'gates');
      assert.ok(
        block.some((l) => /^ {4}uses: \.\/\.github\/workflows\/gates\.yml\s*$/.test(l)),
        `${file}: job \`gates\` does not call gates.yml`,
      );
    });
  }

  it('ci.yml defines no gate job outside gates.yml', () => {
    assert.deepEqual([...ci.keys()].sort(), ['ci-ok', 'gates']);
  });

  it('release.yml has only the ancestry guard, the gates call and publish', () => {
    assert.deepEqual([...release.keys()].sort(), ['gates', 'publish', 'tag-ancestry']);
  });

  it('publish needs every other release.yml job', () => {
    const publishNeeds = needs(job(release, 'publish'));
    const others = [...release.keys()].filter((j) => j !== 'publish');
    assert.deepEqual([...publishNeeds].sort(), others.sort());
  });

  it('the gates run only after the ancestry guard', () => {
    assert.deepEqual(needs(job(release, 'gates')), ['tag-ancestry']);
  });
});

it('the shared gate tests the standalone site and applies the root production policy to its lockfile', () => {
  const site = job(gates, 'site');
  const text = site.join('\n');
  assert.ok(needs(job(gates, 'gates-ok')).includes('site'));
  assert.match(text, /^ {4}defaults:\n {6}run:\n {8}working-directory: site$/m);
  assert.equal(text.match(/working-directory:/g)?.length, 1, 'a step overrides the site working directory');
  assert.match(text, /uses: actions\/setup-node@[^\n]+\n {8}with:\n {10}node-version: 24\n/);
  assert.match(text, /^ {10}cache-dependency-path: site\/package-lock\.json$/m);
  const policy = 'npm audit --omit=dev --audit-level=high';
  assert.ok(step(job(gates, 'security'), 'Audit production dependencies (blocking)').includes(`run: ${policy}`));
  const commands = steps(site)
    .map((s) => /^ +(?:- )?run: (.+)$/m.exec(s.text)?.[1])
    .filter(Boolean);
  assert.deepEqual(commands, ['npm ci', 'npm test', policy]);
  assert.doesNotMatch(text, /^ +(?:- )?(?:if|continue-on-error|environment):/m);
});

describe('nightly publishes only the tested prerelease', () => {
  it('only successful main push CI can prepare the exact commit, with no publish privileges', () => {
    const prep = job(nightly, 'prepare-next').join('\n');
    assert.match(
      nightlyText,
      /workflow_run:\n {4}workflows: \['CI'\]\n {4}types: \[completed\]\n {4}branches: \[main\]/,
    );
    assert.match(nightlyText, /^permissions:\n {2}contents: read\n\njobs:/m);
    assert.match(
      nightlyText,
      /^ {2}cancel-in-progress: \$\{\{ github\.event_name == 'schedule' \|\| github\.event\.workflow_run\.head_sha == github\.sha \}\}$/m,
    );
    assert.doesNotMatch(prep, /^ {4}(?:permissions|environment):/m);
    assert.doesNotMatch(prep, /secrets\.|continue-on-error:|npm publish/);
    assert.doesNotMatch(prep, /^ {8}if:/m, 'preparation steps must not skip verification');
    assert.ok(
      prep.includes(
        [
          '    if: >-',
          "      github.event_name == 'workflow_run' &&",
          "      github.event.workflow_run.conclusion == 'success' &&",
          "      github.event.workflow_run.head_branch == 'main' &&",
          "      github.event.workflow_run.event == 'push' &&",
          '      github.event.workflow_run.head_sha == github.sha\n',
        ].join('\n'),
      ),
    );
    assert.match(
      prep,
      /uses: actions\/checkout@[^\n]+\n {8}with:\n {10}ref: \$\{\{ github\.event\.workflow_run\.head_sha \}\}/,
    );
  });

  it('stamps before building, runs prepack, and tests the resulting archive before upload', () => {
    const prep = job(nightly, 'prepare-next');
    const text = prep.filter((l) => !/^\s*#/.test(l)).join('\n');
    assert.doesNotMatch(text, /npm_config_ignore_scripts|--ignore-scripts/);
    assert.equal(pkg.scripts.prepack, 'node scripts/strip-prepare.mjs');
    assert.match(text, /^ {10}NEXT_VERSION="\$\{CURRENT\}-next\.\$\{SHORT_SHA\}"$/m);
    let last = -1;
    for (const marker of [
      'run: npm ci',
      'SHORT_SHA=$(git rev-parse --short HEAD)',
      'CURRENT=$(jq -er .version package.json)',
      'NEXT_VERSION=',
      'npm version "$NEXT_VERSION" --no-git-tag-version',
      'run: npm run lint',
      'run: npm run typecheck',
      'run: npm run test:unit',
      'run: npm run build',
      'npm pack --silent',
      'TARBALL="$RUNNER_TEMP/turbine-orm-next.tgz"',
      'mv "$PACKED" "$TARBALL"',
      'tar -xzOf "$TARBALL" package/package.json',
      '.name == "turbine-orm" and .version == $version',
      'has("prepare")',
      'sha256sum "$TARBALL"',
      'openssl dgst -sha512 -binary "$TARBALL"',
      'node scripts/check-pg-floor.mjs "$TARBALL"',
      'uses: actions/upload-artifact@',
    ]) {
      const at = text.indexOf(marker);
      assert.ok(at > last, `missing or out of order: ${marker}`);
      last = at;
    }
    assert.match(text, /name: next-tarball\n {10}path: \$\{\{ runner\.temp \}\}\/turbine-orm-next\.tgz/);
    for (const key of ['version', 'sha256', 'integrity']) {
      assert.ok(text.includes(`${key}: \${{ steps.pack.outputs.${key} }}`));
      assert.ok(text.includes(`echo "${key}=`));
    }
  });

  it('the protected job needs preparation and runs no checkout, build, install or lifecycle scripts', () => {
    const publish = job(nightly, 'publish-next');
    const text = publish.filter((l) => !/^\s*#/.test(l)).join('\n');
    assert.deepEqual(needs(publish), ['prepare-next']);
    assert.doesNotMatch(text, /^ +(?:if|continue-on-error):/m);
    assert.doesNotMatch(text, /actions\/checkout@|npm (?:ci|install|run|pack)\b/);
    assert.match(text, /^ {4}permissions:\n {6}id-token: write\n {4}environment: release$/m);
    assert.match(text, /^ {4}env:\n {6}npm_config_ignore_scripts: 'true'$/m);
    const pub = step(publish, 'Publish to npm with @next tag');
    assert.match(pub, /npm publish "\$TARBALL" --tag next --provenance --access public --ignore-scripts$/m);
    assert.match(pub, /NPM_TOKEN: \$\{\{ secrets\.NPM_TOKEN \}\}/);
    assert.equal(nightlyText.match(/secrets\.NPM_TOKEN/g)?.length, 1);
  });

  it('verifies the downloaded bytes and version before publishing, then checks registry integrity', () => {
    const publish = job(nightly, 'publish-next');
    const text = publish.join('\n');
    assert.match(text, /uses: actions\/download-artifact@[^\n]+\n {8}with:\n {10}name: next-tarball/);
    assert.match(text, /^ {10}path: \$\{\{ runner\.temp \}\}\/next-package$/m);
    const verify = step(publish, 'Verify the tested prerelease');
    assert.match(verify, /^ {10}TARBALL: \$\{\{ runner\.temp \}\}\/next-package\/turbine-orm-next\.tgz$/m);
    assert.match(verify, /echo "TARBALL=\$TARBALL" >> "\$GITHUB_ENV"/);
    assert.match(verify, /needs\.prepare-next\.outputs\.sha256/);
    assert.match(verify, /sha256sum "\$TARBALL"/);
    assert.match(verify, /"\$ACTUAL" != "\$TESTED_SHA256"/);
    assert.match(verify, /needs\.prepare-next\.outputs\.integrity/);
    assert.match(verify, /"\$INTEGRITY" != "\$TESTED_INTEGRITY"/);
    assert.match(verify, /needs\.prepare-next\.outputs\.version/);
    assert.match(verify, /"\$TAR_VERSION" != "\$NEXT_VERSION"/);
    assert.ok(text.indexOf(verify) < text.indexOf('npm publish "$TARBALL"'));
    const registry = step(publish, 'Verify registry integrity');
    assert.match(registry, /needs\.prepare-next\.outputs\.integrity/);
    assert.match(registry, /dist\.integrity --prefer-online/);
    assert.match(registry, /"\$STORED" != "\$TESTED_INTEGRITY"/);
  });
});

describe('release publishes the tarball the gates tested', () => {
  const publish = job(release, 'publish');
  const text = publish.join('\n');

  it('publish never builds or packs from the checkout', () => {
    assert.doesNotMatch(text, /npm run build/);
    assert.doesNotMatch(text, /run: npm pack\s*$/m);
  });

  it('lifecycle scripts are off for the whole publish job', () => {
    assert.ok(
      publish.some((l) => /^ {6}npm_config_ignore_scripts: 'true'\s*$/.test(l)),
      'publish job has no `npm_config_ignore_scripts: true` env',
    );
  });

  it('publish downloads the package-tarball artifact', () => {
    assert.match(text, /uses: actions\/download-artifact@[0-9a-f]{40}[\s\S]*?name: package-tarball/);
  });

  it('the staging step checks sha256, version and repack integrity against the gates outputs', () => {
    const stage = step(publish, 'Verify and stage the tested tarball');
    assert.match(stage, /needs\.gates\.outputs\.tarball-sha256/);
    assert.match(stage, /needs\.gates\.outputs\.tarball-integrity/);
    assert.match(stage, /sha256sum "\$TARBALL"/);
    assert.match(stage, /npm pack --dry-run --json/);
    assert.match(stage, /"\$REPACKED" != "\$TESTED_INTEGRITY"/);
    assert.match(stage, /"\$TAR_VERSION" != "\$PKG_VERSION"/);
  });

  it('npm publish runs in the staged package directory', () => {
    const pub = step(publish, 'Publish to npm');
    assert.match(pub, /working-directory: \$\{\{ runner\.temp \}\}\/release-package\/package/);
    assert.match(pub, /^ {10}npm publish --provenance --access public /m);
  });

  it('publish runs in the protected release environment', () => {
    assert.ok(
      publish.some((l) => /^ {4}environment: release\s*$/.test(l)),
      'publish job is not in the `release` environment',
    );
  });

  // npm tries trusted publishing (OIDC) before any token, but only from npm
  // 11.5.1, and only when no setup-node .npmrc makes every npm command need
  // NODE_AUTH_TOKEN. The npm that stages must be the npm that publishes.
  it('publish uses an OIDC-capable npm, installed before the staging step', () => {
    const names = steps(publish).map((s) => s.label);
    const npmStep = names.indexOf('Use npm 11.20.0');
    assert.ok(npmStep >= 0, 'no `Use npm 11.20.0` step');
    assert.ok(npmStep < names.indexOf('Verify and stage the tested tarball'), 'npm is upgraded after staging');
    assert.match(step(publish, 'Use npm 11.20.0'), /npm install -g npm@11\.20\.0/);
    assert.doesNotMatch(publish.join('\n'), /^ +registry-url:/m);
  });

  it('the token is a fallback that never reaches disk', () => {
    const pub = step(publish, 'Publish to npm');
    assert.match(pub, /if \[ -n "\$\{NPM_TOKEN:-\}" \]; then/);
    assert.match(pub, /printf '\/\/registry\.npmjs\.org\/:_authToken=\$\{NPM_TOKEN\}\\n'/);
    assert.doesNotMatch(publish.join('\n'), /NODE_AUTH_TOKEN: \$\{\{/);
  });

  it('the registry copy is checked against the tested integrity', () => {
    const verify = step(publish, 'Verify the registry holds the tested tarball');
    assert.match(verify, /dist\.integrity/);
    assert.match(verify, /"\$STORED" != "\$TESTED_INTEGRITY"/);
  });

  it('the ancestry guard checks the run commit against a full clone of main', () => {
    const anc = job(release, 'tag-ancestry').join('\n');
    assert.match(anc, /fetch-depth: 0/);
    assert.match(anc, /refs\/heads\/main:refs\/remotes\/origin\/main/);
    assert.match(anc, /node scripts\/check-tag-ancestry\.mjs "\$GITHUB_SHA" origin\/main\s*\n/);
  });
});

describe('gates.yml packs once', () => {
  const pack = job(gates, 'pack');

  it('the pack job uploads package-tarball and exposes its hashes', () => {
    const t = pack.join('\n');
    assert.match(t, /uses: actions\/upload-artifact@[0-9a-f]{40}[\s\S]*?name: package-tarball/);
    for (const out of ['tarball', 'sha256', 'integrity']) {
      assert.match(t, new RegExp(`^ {6}${out}: \\$\\{\\{ steps\\.pack\\.outputs\\.${out} \\}\\}`, 'm'));
    }
    for (const out of ['tarball', 'tarball-sha256', 'tarball-integrity']) {
      assert.match(
        gatesText,
        new RegExp(`^ {6}${out}:\\n(?: {8}.*\\n)*? {8}value: \\$\\{\\{ jobs\\.pack\\.outputs\\.`, 'm'),
      );
    }
  });

  it('no other job runs npm pack', () => {
    for (const [name, block] of gates) {
      if (name === 'pack') continue;
      const code = block.filter((l) => !/^\s*#/.test(l)).join('\n');
      assert.doesNotMatch(code, /npm pack(?! --dry-run)/, `job ${name} packs its own tarball`);
    }
  });

  it('every job that uses $TARBALL needs pack and downloads its artifact', () => {
    const users = [...gates].filter(
      ([n, b]) => n !== 'pack' && b.some((l) => !/^\s*#/.test(l) && l.includes('TARBALL')),
    );
    assert.ok(users.length >= 5, `only ${users.length} tarball consumers found`);
    for (const [name, block] of users) {
      assert.ok(needs(block).includes('pack'), `${name} uses the tarball but does not need pack`);
      assert.match(block.join('\n'), /name: package-tarball/, `${name} does not download package-tarball`);
    }
  });
});

describe('Node versions', () => {
  const unit = job(gates, 'unit-tests').join('\n');
  const matrix = /node-version: \[([^\]]+)\]/.exec(unit)?.[1];
  const versions = (matrix ?? '').split(',').map((v) => Number(v.trim()));

  it('the unit matrix covers the engines.node floor', () => {
    assert.ok(matrix, 'unit-tests has no node-version matrix');
    const floor = Number(/^>=\s*(\d+)/.exec(pkg.engines.node)?.[1]);
    assert.ok(Number.isInteger(floor), `cannot read a floor from engines.node ${pkg.engines.node}`);
    assert.ok(versions.includes(floor), `engines.node floor ${floor} is not in the unit matrix [${versions}]`);
    assert.ok(
      versions.every((v) => v >= floor),
      `the unit matrix tests a Node below engines.node: [${versions}]`,
    );
  });

  it('the unit matrix covers the @types/node major', () => {
    const major = Number(/(\d+)/.exec(pkg.devDependencies['@types/node'] ?? '')?.[1]);
    assert.ok(Number.isInteger(major), '@types/node has no readable major');
    assert.ok(
      versions.includes(major),
      `@types/node ^${major} describes a Node the unit matrix [${versions}] never runs`,
    );
  });
});

describe('package-types runs the flags package.json runs', () => {
  it('publint and attw flags match check:package', () => {
    const script = pkg.scripts['check:package'] ?? '';
    const publint = /publint (.+?)(?:&&|$)/.exec(script)?.[1]?.trim();
    const attw = /attw --pack \. (.+?)(?:&&|$)/.exec(script)?.[1]?.trim();
    assert.ok(publint && attw, `cannot read flags from check:package: ${script}`);
    const run = step(job(gates, 'package-types'), 'publint + are-the-types-wrong');
    assert.match(run, new RegExp(`npx publint ${publint} "\\$TARBALL"`));
    assert.match(run, new RegExp(`npx attw "\\$TARBALL" ${attw}`));
  });
});

describe('third-party actions are pinned', () => {
  it('every `uses:` is a local workflow or a 40-hex commit SHA', () => {
    let seen = 0;
    for (const file of readdirSync(WF).filter((f) => f.endsWith('.yml'))) {
      for (const [i, line] of read(file).split('\n').entries()) {
        const m = /^\s*(?:- )?uses:\s*(\S+)/.exec(line);
        if (!m?.[1]) continue;
        seen++;
        const ref = m[1];
        assert.ok(
          ref.startsWith('./') || /@[0-9a-f]{40}$/.test(ref),
          `${file}:${i + 1} uses an unpinned action ${ref}`,
        );
      }
    }
    assert.ok(seen > 20, `only ${seen} uses: lines found`);
  });
});
