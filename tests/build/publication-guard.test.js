import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let repository;

function git(...args) {
  return execFileSync('git', args, { cwd: repository, encoding: 'utf8' });
}

async function writeFixtures(paths) {
  for (const filePath of paths) {
    const destination = path.join(repository, filePath);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, 'Synthetic publication guard fixture\n');
  }
}

function expectGuard(offendingPaths = []) {
  const result = spawnSync(process.execPath, [path.join(repository, 'scripts/check-local-only.js')], {
    cwd: repository,
    encoding: 'utf8',
  });
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(result.status).toBe(offendingPaths.length ? 1 : 0);
  expect(result.stdout).toBe('');
  expect(result.stderr.trim().split('\n').filter(Boolean).sort()).toEqual([...offendingPaths].sort());
}

beforeEach(async () => {
  repository = await mkdtemp(path.join(tmpdir(), 'anyformat-publication-guard-'));
  git('init', '--quiet');
  await writeFile(path.join(repository, 'package.json'), '{"type":"module"}\n');
  await mkdir(path.join(repository, 'scripts'));
  // The CLI anchors Git to its own repository, not the caller's working directory.
  // Copy it unchanged so all index operations stay inside this synthetic repo.
  await copyFile(new URL('../../scripts/check-local-only.js', import.meta.url), path.join(repository, 'scripts/check-local-only.js'));
});

afterEach(async () => {
  if (repository) {
    await rm(repository, { recursive: true, force: true });
    repository = undefined;
  }
});

describe('publication guard CLI', () => {
  it('rejects every listed root-local file and files beneath local-only directories', async () => {
    const prohibited = [
      'project-notes/nested/synthetic.md',
      'docs/superpowers/nested/synthetic.md',
      'src/test/nested/synthetic.ts',
      'test/start-server.test.js',
      'src/engine/testEngine.ts',
      'src/utils/themeHelper.ts',
      'src/components/HoverBackground.tsx',
      'src/components/HoverBackground.test.tsx',
      'src/components/VectorBackground.tsx',
      'src/components/VectorBackground.test.tsx',
      'src/components/common/Tooltip.tsx',
      'public/background.mp4',
      'postcss.config.js',
      'Audit Prompt',
      'project-notes/.env.example',
    ];
    await writeFixtures([...prohibited, 'README.md']);
    git('add', '--force', '--', ...prohibited, 'README.md');

    expectGuard(prohibited);
  });

  it('rejects real environment filenames at the root and at multiple nested depths', async () => {
    const prohibited = [
      '.env',
      '.env.local',
      '.env.production.local',
      'packages/app/.env',
      'packages/app/.env.development',
      'packages/app/config/.env.production.local',
      'packages/app/config/.env.example.local',
    ];
    await writeFixtures(prohibited);
    git('add', '--force', '--', ...prohibited);

    expectGuard(prohibited);
  });

  it('permits reviewed environment examples, shared fixtures, editor config and root-rule lookalikes', async () => {
    const permitted = [
      '.env.example',
      '.env.production.example',
      'packages/app/.env.example',
      'packages/app/config/.env.production.local.example',
      'test/fixtures/quadrantImage.ts',
      '.vscode/extensions.json',
      'project-notes-public/synthetic.md',
      'docs/superpowers-public/synthetic.md',
      'src/test-utils/synthetic.ts',
      'fixtures/postcss.config.js',
      'fixtures/Audit Prompt',
      'fixtures/src/engine/testEngine.ts',
    ];
    await writeFixtures(permitted);
    git('add', '--force', '--', ...permitted);

    expectGuard();
  });

  it('ignores untracked and ignored files but rejects them once staged, even when ignored', async () => {
    const ignored = ['project-notes/synthetic.md', 'packages/app/.env.local'];
    const untracked = 'Audit Prompt';
    await writeFile(path.join(repository, '.gitignore'), '/project-notes/\n.env*\n');
    await writeFixtures([...ignored, untracked, 'README.md']);
    git('add', '--force', '--', '.gitignore', 'README.md');
    expect(git('check-ignore', '--', ...ignored).trim().split('\n')).toEqual(ignored);
    expect(git('ls-files').trim().split('\n')).toEqual(['.gitignore', 'README.md']);

    expectGuard();

    git('add', '--force', '--', ...ignored, untracked);
    expectGuard([...ignored, untracked]);
  });
});
