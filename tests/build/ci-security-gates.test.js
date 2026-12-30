import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));
const workflow = readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
const audit = 'npm audit --include=dev --audit-level=info';
const scan = 'python3 scripts/check-publication.py --directory dist';

// Parse only this workflow's job and single-line run/uses step structure.
// Unsupported command shapes fail instead of silently escaping the harness.
function job(name) {
  const block = workflow.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z][\\w-]*:|(?![\\s\\S]))`, 'm'))?.[1];
  if (!block) throw new Error(`Missing job: ${name}`);
  const parts = block.split(/^ {6}- name: /m);
  return {
    metadata: parts[0],
    steps: parts.slice(1).map((part) => {
      const lines = part.trimEnd().split('\n');
      const fields = Object.fromEntries(lines.slice(1).flatMap((line) => {
        const match = line.match(/^ {8}([\w-]+): (.*)$/);
        return match ? [[match[1], match[2]]] : [];
      }));
      if (Boolean(fields.run) === Boolean(fields.uses) || /^[|>]/.test(fields.run ?? '')) {
        throw new Error(`Unsupported workflow step: ${lines[0]}`);
      }
      return { name: lines[0], ...fields, raw: lines.slice(1).join('\n') };
    }),
  };
}

const jobs = Object.fromEntries(['validate', 'deploy'].map((name) => [name, job(name)]));
const python = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' });
if (python.status !== 0) throw new Error('Python 3 is required for artifact gate tests');
let temporary;
let trace;

beforeEach(() => {
  temporary = mkdtempSync(path.join(tmpdir(), 'anyformat-ci-gates-'));
  trace = path.join(temporary, 'trace.jsonl');
  writeFileSync(trace, '');
  const bin = path.join(temporary, 'bin');
  mkdirSync(bin);
  const stub = `#!${python.stdout.trim()}
import json, os, pathlib, sys
tool = pathlib.Path(sys.argv[0]).name
args = sys.argv[1:]
with open(os.environ['TRACE'], 'a') as trace:
    trace.write(json.dumps({'job': os.environ['JOB'], 'tool': tool, 'args': args}) + '\\n')
if tool == 'npm' and args[0] == 'audit':
    if '--include=dev' not in args or '--audit-level=info' not in args:
        sys.exit(90)
    sys.exit(int(os.environ['AUDIT_EXIT']))
if tool == 'npm' and args == ['run', 'build']:
    pathlib.Path('dist').mkdir(exist_ok=True)
    pathlib.Path('dist/job.txt').write_text(os.environ['JOB'])
    if os.environ['DIRTY'] == '1':
        pathlib.Path('dist/asset.bin').write_text('sk-' + 'A' * 40)
if tool == 'python3':
    if os.environ['SCAN_ERROR'] == '1':
        sys.exit(2)
    os.execv(os.environ['REAL_PYTHON'], [os.environ['REAL_PYTHON'], *args])
`;
  for (const name of ['npm', 'npx', 'python3']) writeFileSync(path.join(bin, name), stub, { mode: 0o755 });
  for (const name of ['validate', 'deploy']) {
    const directory = path.join(temporary, name);
    mkdirSync(path.join(directory, 'scripts'), { recursive: true });
    // Only installation/build/test commands are stubbed; directory scans run the real scanner.
    copyFileSync(path.join(root, 'scripts/check-publication.py'), path.join(directory, 'scripts/check-publication.py'));
    writeFileSync(path.join(directory, 'scripts/check-local-only.js'), 'process.exit(0);\n');
  }
});

afterEach(() => rmSync(temporary, { recursive: true, force: true }));

function events() {
  return readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function action(name, step) {
  const event = { job: name, action: step.uses.split('@')[0] };
  if (event.action === 'actions/upload-pages-artifact') {
    const artifactPath = step.raw.match(/^ {10}path: (.+)$/m)?.[1];
    expect(artifactPath).toBe('dist');
    event.artifactSource = readFileSync(path.join(temporary, name, artifactPath, 'job.txt'), 'utf8');
  }
  writeFileSync(trace, `${JSON.stringify(event)}\n`, { flag: 'a' });
}

function runJob(name, options = {}) {
  let status = 0;
  for (const step of jobs[name].steps) {
    if (step.if === 'failure()') {
      if (status !== 0) action(name, step);
      continue;
    }
    if (step.if) throw new Error(`Unsupported step condition: ${step.if}`);
    if (status !== 0) continue;
    if (step.uses) {
      action(name, step);
      continue;
    }
    const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', step.run], {
      cwd: path.join(temporary, name),
      env: {
        ...process.env, PATH: `${path.join(temporary, 'bin')}${path.delimiter}${process.env.PATH}`,
        TRACE: trace, JOB: name, REAL_PYTHON: python.stdout.trim(),
        AUDIT_EXIT: String(options.auditExit ?? 0), DIRTY: options.dirty ? '1' : '0',
        SCAN_ERROR: options.scanError ? '1' : '0',
        npm_config_omit: 'dev', npm_config_audit_level: 'critical',
      },
      encoding: 'utf8',
      timeout: 10_000,
    });
    const diagnostic = `${step.run}\n${result.stdout}${result.stderr}`;
    expect(result.error, diagnostic).toBeUndefined();
    expect(result.signal, diagnostic).toBeNull();
    status = result.status;
  }
  return status;
}

function pipeline(options = {}) {
  const validation = runJob('validate', options.validate);
  if (validation !== 0 && /^ {4}needs: validate$/m.test(jobs.deploy.metadata)) return validation;
  return runJob('deploy', options.deploy);
}

function expectNoPublication() {
  expect(events().filter((event) => ['actions/upload-pages-artifact', 'actions/deploy-pages'].includes(event.action))).toEqual([]);
}

describe('CI security gate configuration', () => {
  it.each(['validate', 'deploy'])('gates %s immediately after install and after its own build', (name) => {
    const steps = jobs[name].steps;
    const install = steps.findIndex((step) => step.run === 'npm ci');
    const build = steps.findIndex((step) => step.run === 'npm run build');
    expect(install).toBeGreaterThanOrEqual(0);
    expect(build).toBeGreaterThan(install);
    expect(steps[install + 1].run).toBe(audit);
    expect(steps[build + 1].run).toBe(scan);
    for (const step of [steps[install + 1], steps[build + 1]]) {
      expect(step.raw).toBe(`        run: ${step.run}`);
    }
    if (name === 'deploy') {
      expect(steps[build + 2].uses).toMatch(/^actions\/upload-pages-artifact@/);
      expect(steps[build + 2].raw).toContain('        with:\n          path: dist');
    }
  });

  it('retains main-only dependent deployment, pinned actions and limited permissions', () => {
    expect(jobs.deploy.metadata).toContain("(github.event_name == 'push' && github.ref == 'refs/heads/main') ||");
    expect(jobs.deploy.metadata).toContain("(github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main')");
    expect(jobs.deploy.metadata).toMatch(/^ {4}needs: validate$/m);
    expect(workflow).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(jobs.deploy.metadata).toContain('    permissions:\n      contents: read\n      pages: write\n      id-token: write');
    expect(workflow).not.toMatch(/continue-on-error:/);
    for (const step of Object.values(jobs).flatMap((entry) => entry.steps).filter((step) => step.uses)) {
      expect(step.uses).toMatch(/@[a-f0-9]{40}(?: #.*)?$/);
    }
    const build = jobs.deploy.steps.find((step) => step.run === 'npm run build');
    expect(build.raw).toContain('VITE_BASE_PATH: ${{ steps.pages.outputs.base_path }}/');
    expect(build.raw).toContain('VITE_SITE_URL: ${{ steps.pages.outputs.base_url }}/');
  });
});

// This is a local shell/failure harness, not an execution of hosted GitHub actions.
describe('CI command failure propagation', () => {
  it('uploads only the deploy job\'s separately rebuilt and scanned artifact on success', () => {
    expect(pipeline()).toBe(0);
    const log = events();
    expect(log.filter((event) => event.tool === 'python3')).toHaveLength(2);
    expect(log.filter((event) => event.tool === 'npm' && event.args[0] === 'audit')).toHaveLength(2);
    expect(log.find((event) => event.action === 'actions/upload-pages-artifact').artifactSource).toBe('deploy');
    expect(log.at(-1).action).toBe('actions/deploy-pages');
  });

  for (const name of ['validate', 'deploy']) {
    it.each([
      ['development/low advisory', 1], ['production/info advisory', 1],
      ['registry error', 42], ['configuration error', 2],
    ])(`blocks publication on %s in ${name}`, (_scenario, auditExit) => {
      expect(pipeline({ [name]: { auditExit } })).toBe(auditExit);
      const log = events().filter((event) => event.job === name);
      expect(log.some((event) => event.tool === 'npm' && event.args[0] === 'audit')).toBe(true);
      expect(log.some((event) => event.tool === 'npm' && event.args.join(' ') === 'run build')).toBe(false);
      expectNoPublication();
    });

    it(`blocks publication when ${name}'s real artifact scan finds content`, () => {
      expect(pipeline({ [name]: { dirty: true } })).toBe(1);
      expectNoPublication();
    });

    it(`blocks publication when ${name}'s scanner cannot complete`, () => {
      expect(pipeline({ [name]: { scanError: true } })).toBe(2);
      expectNoPublication();
    });
  }
});
