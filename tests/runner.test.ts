import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { redactSecrets, upsertDiffIssue, upsertDiffPullRequest } from '../src/github.js';
import {
  buildMagpieArgs,
  countRecords,
  detectChanged,
  parseVars,
  runMagpie,
  splitCommandArgs,
} from '../src/runner.js';

describe('parseVars', () => {
  it('parses multiline key=value pairs and skips blank/comment lines', () => {
    const raw = `
# Target configuration
URL=https://example.com/page?a=1&b=2
OUT = out/data.jsonl

EMPTY_VAL=
`;
    expect(parseVars(raw)).toEqual([
      ['URL', 'https://example.com/page?a=1&b=2'],
      ['OUT', 'out/data.jsonl'],
      ['EMPTY_VAL', ''],
    ]);
  });

  it('rejects malformed var lines', () => {
    expect(() => parseVars('MISSING_EQUALS')).toThrow(/invalid var/i);
    expect(() => parseVars('=no_key')).toThrow(/invalid var/i);
    expect(() => parseVars('BAD KEY=value')).toThrow(/invalid var/i);
  });
});

describe('splitCommandArgs & buildMagpieArgs', () => {
  it('builds argv for recipe + vars', () => {
    const args = buildMagpieArgs({
      recipe: 'examples/docs-to-rag/recipe.magpie.yaml',
      vars: 'URL=https://docs.example.com\nOUT=rag.jsonl',
    });
    expect(args).toEqual([
      'run',
      'examples/docs-to-rag/recipe.magpie.yaml',
      '--var',
      'URL=https://docs.example.com',
      '--var',
      'OUT=rag.jsonl',
    ]);
  });

  it('safely splits raw command with quotes and rejects shell metacharacters', () => {
    expect(
      splitCommandArgs(`watch --once --every 1h "https://example.com/pricing?a=1" 'arg two'`),
    ).toEqual(['watch', '--once', '--every', '1h', 'https://example.com/pricing?a=1', 'arg two']);

    expect(() => splitCommandArgs('watch --once https://example.com; rm -rf /')).toThrow(
      /shell|disallowed/i,
    );
    expect(() => splitCommandArgs('watch --once $(whoami)')).toThrow(/shell|disallowed/i);
    expect(() => splitCommandArgs('watch --once "unclosed')).toThrow(/unclosed/i);
  });

  it('requires exactly one of recipe or command', () => {
    expect(() => buildMagpieArgs({})).toThrow(/recipe.*command/i);
    expect(() => buildMagpieArgs({ recipe: 'a.yaml', command: 'watch --once x' })).toThrow(
      /mutually exclusive|both/i,
    );
  });
});

describe('countRecords', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  it('counts records for jsonl, json array, json object, and directories', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'magpie-count-'));
    tempDirs.push(dir);

    const jsonlFile = join(dir, 'items.jsonl');
    await writeFile(jsonlFile, '{"a":1}\n{"a":2}\n\n{"a":3}\n', 'utf8');
    expect(await countRecords(jsonlFile)).toBe(3);

    const jsonArrFile = join(dir, 'arr.json');
    await writeFile(jsonArrFile, JSON.stringify([{ id: 1 }, { id: 2 }]), 'utf8');
    expect(await countRecords(jsonArrFile)).toBe(2);

    const jsonObjFile = join(dir, 'obj.json');
    await writeFile(jsonObjFile, JSON.stringify({ url: 'file:///a', title: 'Hi' }), 'utf8');
    expect(await countRecords(jsonObjFile)).toBe(1);

    const subDir = join(dir, 'bundle');
    await mkdir(subDir);
    await writeFile(join(subDir, 'a.jsonl'), '{"id":1}\n{"id":2}\n', 'utf8');
    await writeFile(join(subDir, 'b.json'), JSON.stringify({ id: 3 }), 'utf8');
    expect(await countRecords(subDir)).toBe(3);

    expect(await countRecords(join(dir, 'does-not-exist.jsonl'))).toBe(0);
  });
});

describe('detectChanged', () => {
  it('detects watch output, record-diff output, and artifact hash changes', () => {
    expect(detectChanged('changed=true old=aaa new=bbb\n-old +new\n', 0, false)).toBe(true);
    expect(detectChanged('', 0, false)).toBe(false);
    expect(detectChanged('{"added":[{"key":"p1"}],"changed":[],"removed":[]}\n', 0, false)).toBe(
      true,
    );
    expect(detectChanged('{"added":[],"changed":[],"removed":[]}\n', 0, false)).toBe(false);
    expect(detectChanged('', 0, true)).toBe(true);
  });
});

describe('runMagpie (mock binary)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  it('executes binary, captures outputs, counts records, and detects diff change', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'magpie-run-mock-'));
    tempDirs.push(dir);
    const outFile = join(dir, 'records.jsonl');
    const fakeBin = join(dir, 'fake-magpie');

    await writeFile(
      fakeBin,
      `#!/bin/sh
printf '{"id":1}\\n{"id":2}\\n' > "${outFile}"
echo "changed=true old=111 new=222"
echo "-price $10 +price $8"
`,
      'utf8',
    );
    await chmod(fakeBin, 0o755);

    const result = await runMagpie({
      binaryPath: fakeBin,
      command: 'watch --once --every 1h https://example.com',
      artifactPath: outFile,
      cwd: dir,
    });

    expect(result.exitCode).toBe(0);
    expect(result.changed).toBe(true);
    expect(result.recordsCount).toBe(2);
    expect(result.artifactPath).toBe(outFile);
    expect(result.stdout).toContain('changed=true');
  });

  it('returns non-zero exit code without throwing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'magpie-run-fail-'));
    tempDirs.push(dir);
    const fakeBin = join(dir, 'fake-magpie-fail');

    await writeFile(fakeBin, '#!/bin/sh\necho "boom" >&2\nexit 5\n', 'utf8');
    await chmod(fakeBin, 0o755);

    const result = await runMagpie({
      binaryPath: fakeBin,
      recipe: 'missing.magpie.yaml',
      cwd: dir,
    });

    expect(result.exitCode).toBe(5);
    expect(result.stderr).toContain('boom');
    expect(result.changed).toBe(false);
    expect(result.recordsCount).toBe(0);
  });
});

interface MockGitHubServer {
  baseUrl: string;
  issues: Array<{ number: number; title: string; body: string; labels: string[]; state: string }>;
  pulls: Array<{ number: number; title: string; body: string; head: string; base: string; state: string }>;
  requests: Array<{ method: string; url: string }>;
  close: () => Promise<void>;
}

async function startMockGitHubApi(): Promise<MockGitHubServer> {
  const issues: MockGitHubServer['issues'] = [];
  const pulls: MockGitHubServer['pulls'] = [];
  const requests: MockGitHubServer['requests'] = [];
  let nextNumber = 1;

  const server: Server = createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const url = req.url ?? '/';
    requests.push({ method, url });

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const jsonBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

    res.setHeader('Content-Type', 'application/json');

    if (method === 'GET' && url.startsWith('/repos/acme/watch/issues')) {
      res.statusCode = 200;
      res.end(
        JSON.stringify(
          issues.map((i) => ({
            number: i.number,
            title: i.title,
            body: i.body,
            state: i.state,
            html_url: `https://github.com/acme/watch/issues/${i.number}`,
            labels: i.labels.map((name) => ({ name })),
          })),
        ),
      );
      return;
    }

    if (method === 'POST' && url === '/repos/acme/watch/issues') {
      const created = {
        number: nextNumber++,
        title: String(jsonBody.title ?? ''),
        body: String(jsonBody.body ?? ''),
        labels: Array.isArray(jsonBody.labels) ? jsonBody.labels.map(String) : [],
        state: 'open',
      };
      issues.push(created);
      res.statusCode = 201;
      res.end(
        JSON.stringify({
          number: created.number,
          html_url: `https://github.com/acme/watch/issues/${created.number}`,
        }),
      );
      return;
    }

    const patchIssueMatch = /^\/repos\/acme\/watch\/issues\/(\d+)$/.exec(url);
    if (method === 'PATCH' && patchIssueMatch) {
      const num = Number(patchIssueMatch[1]);
      const existing = issues.find((i) => i.number === num);
      if (!existing) {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: 'Not Found' }));
        return;
      }
      if (jsonBody.body !== undefined) existing.body = String(jsonBody.body);
      if (Array.isArray(jsonBody.labels)) existing.labels = jsonBody.labels.map(String);
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          number: existing.number,
          html_url: `https://github.com/acme/watch/issues/${existing.number}`,
        }),
      );
      return;
    }

    if (method === 'GET' && url.startsWith('/repos/acme/watch/pulls')) {
      res.statusCode = 200;
      res.end(
        JSON.stringify(
          pulls.map((p) => ({
            number: p.number,
            title: p.title,
            body: p.body,
            state: p.state,
            html_url: `https://github.com/acme/watch/pull/${p.number}`,
          })),
        ),
      );
      return;
    }

    if (method === 'POST' && url === '/repos/acme/watch/pulls') {
      const created = {
        number: nextNumber++,
        title: String(jsonBody.title ?? ''),
        body: String(jsonBody.body ?? ''),
        head: String(jsonBody.head ?? ''),
        base: String(jsonBody.base ?? 'main'),
        state: 'open',
      };
      pulls.push(created);
      res.statusCode = 201;
      res.end(
        JSON.stringify({
          number: created.number,
          html_url: `https://github.com/acme/watch/pull/${created.number}`,
        }),
      );
      return;
    }

    const patchPullMatch = /^\/repos\/acme\/watch\/pulls\/(\d+)$/.exec(url);
    if (method === 'PATCH' && patchPullMatch) {
      const num = Number(patchPullMatch[1]);
      const existing = pulls.find((p) => p.number === num);
      if (!existing) {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: 'Not Found' }));
        return;
      }
      if (jsonBody.body !== undefined) existing.body = String(jsonBody.body);
      if (jsonBody.title !== undefined) existing.title = String(jsonBody.title);
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          number: existing.number,
          html_url: `https://github.com/acme/watch/pull/${existing.number}`,
        }),
      );
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ message: `unhandled ${method} ${url}` }));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('unexpected server address');
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    issues,
    pulls,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe('GitHub diff issue & PR reporting', () => {
  const servers: MockGitHubServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.close()));
  });

  it('redacts tokens, API keys, Bearer headers, URL creds, and explicit secrets', () => {
    const raw = [
      'ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD',
      'github_pat_11ABCDEF0123456789_secretpayload',
      'Authorization: Bearer super-secret-jwt-token.123',
      'https://alice:hunter2@private.example.com/feed',
      'OPENAI_API_KEY=sk-proj-abc1234567890xyz',
      'custom-secret-value-999',
    ].join('\n');

    const redacted = redactSecrets(raw, ['custom-secret-value-999']);
    expect(redacted).not.toContain('ghp_1234567890');
    expect(redacted).not.toContain('github_pat_11ABCDEF');
    expect(redacted).not.toContain('super-secret-jwt-token');
    expect(redacted).not.toContain('hunter2');
    expect(redacted).not.toContain('sk-proj-abc1234567890xyz');
    expect(redacted).not.toContain('custom-secret-value-999');
    expect(redacted).toContain('[REDACTED]');
  });

  it('creates an issue on first diff and updates idempotently on second diff without leaking secrets', async () => {
    const api = await startMockGitHubApi();
    servers.push(api);
    const token = 'ghs_runtimeActionToken9876543210abcdef';

    const first = await upsertDiffIssue({
      apiBaseUrl: api.baseUrl,
      owner: 'acme',
      repo: 'watch',
      token,
      title: 'Magpie diff detected: price-monitor',
      body: `Price dropped!\nDebug header: Authorization: Bearer ${token}\nKey: sk-live-secret1234567890`,
      labels: ['magpie-diff', 'pricing'],
      extraSecrets: [token],
    });

    expect(first.action).toBe('created');
    expect(first.issueNumber).toBe(1);
    expect(api.issues).toHaveLength(1);
    expect(api.issues[0]!.body).not.toContain(token);
    expect(api.issues[0]!.body).not.toContain('sk-live-secret1234567890');
    expect(api.issues[0]!.body).toContain('[REDACTED]');

    const second = await upsertDiffIssue({
      apiBaseUrl: api.baseUrl,
      owner: 'acme',
      repo: 'watch',
      token,
      title: 'Magpie diff detected: price-monitor',
      body: 'Second run diff: -99 +79 (token=ghp_000011112222333344445555666677778888)',
      labels: ['magpie-diff', 'pricing'],
      extraSecrets: [token],
    });

    expect(second.action).toBe('updated');
    expect(second.issueNumber).toBe(1);
    expect(api.issues).toHaveLength(1);
    expect(api.issues[0]!.body).toContain('Second run diff: -99 +79');
    expect(api.issues[0]!.body).not.toContain('ghp_000011112222333344445555666677778888');
  });

  it('creates and updates diff pull requests idempotently with secret redaction', async () => {
    const api = await startMockGitHubApi();
    servers.push(api);
    const token = 'ghs_prToken1234567890abcdef';

    const first = await upsertDiffPullRequest({
      apiBaseUrl: api.baseUrl,
      owner: 'acme',
      repo: 'watch',
      token,
      head: 'magpie/diff-update',
      base: 'main',
      title: 'chore(magpie): update diff snapshot',
      body: `Changes detected using ${token}`,
      extraSecrets: [token],
    });

    expect(first.action).toBe('created');
    expect(first.prNumber).toBe(1);
    expect(api.pulls).toHaveLength(1);
    expect(api.pulls[0]!.body).not.toContain(token);

    const second = await upsertDiffPullRequest({
      apiBaseUrl: api.baseUrl,
      owner: 'acme',
      repo: 'watch',
      token,
      head: 'magpie/diff-update',
      base: 'main',
      title: 'chore(magpie): update diff snapshot',
      body: 'Updated diff summary',
      extraSecrets: [token],
    });

    expect(second.action).toBe('updated');
    expect(second.prNumber).toBe(1);
    expect(api.pulls).toHaveLength(1);
    expect(api.pulls[0]!.body).toBe('Updated diff summary');
  });
});

describe('real magpie binary integration (hermetic file:// fixture & template --dry-run)', () => {
  const repoRoot = resolve(import.meta.dirname, '..');
  let magpieBin = '';
  let ownedTempDir = '';
  let hermeticEnv: NodeJS.ProcessEnv = {};

  beforeAll(async () => {
    ownedTempDir = await mkdtemp(join(tmpdir(), 'magpie-action-e2e-'));
    const xdgConfig = join(ownedTempDir, 'config');
    const xdgData = join(ownedTempDir, 'data');
    await mkdir(xdgConfig, { recursive: true });
    await mkdir(xdgData, { recursive: true });

    hermeticEnv = {
      ...process.env,
      MAGPIE_ALLOW_FILE: '1',
      XDG_CONFIG_HOME: xdgConfig,
      XDG_DATA_HOME: xdgData,
    };

    if (process.env.MAGPIE_BIN && existsSync(process.env.MAGPIE_BIN)) {
      magpieBin = process.env.MAGPIE_BIN;
      return;
    }

    const coreCandidates = [
      resolve(repoRoot, '../lanes/h3-core-merge/magpie'),
      resolve(repoRoot, '../magpie'),
    ];
    for (const candidate of coreCandidates) {
      if (existsSync(join(candidate, 'cmd/magpie'))) {
        const built = join(ownedTempDir, 'magpie');
        execFileSync('go', ['build', '-o', built, './cmd/magpie'], {
          cwd: candidate,
          stdio: 'pipe',
        });
        magpieBin = built;
        return;
      }
    }
  });

  afterAll(async () => {
    if (ownedTempDir) {
      await rm(ownedTempDir, { recursive: true, force: true });
    }
  });

  it('executes examples/fixture/recipe.magpie.yaml via MAGPIE_ALLOW_FILE=1 and parses outputs', async () => {
    expect(magpieBin).not.toBe('');
    const fixtureHtml = join(repoRoot, 'examples/fixture/page.html');
    const outFile = join(ownedTempDir, 'fixture-out.json');

    const res = await runMagpie({
      binaryPath: magpieBin,
      recipe: join(repoRoot, 'examples/fixture/recipe.magpie.yaml'),
      vars: `URL=${pathToFileURL(fixtureHtml).href}\nOUT=${outFile}`,
      artifactPath: outFile,
      cwd: repoRoot,
      env: hermeticEnv,
    });

    expect(res.exitCode, `stderr: ${res.stderr}`).toBe(0);
    expect(res.recordsCount).toBe(1);
    expect(res.changed).toBe(true);
    expect(res.artifactPath).toBe(outFile);

    const parsed = JSON.parse(await readFile(outFile, 'utf8')) as Record<string, unknown>;
    expect(String(parsed.title ?? '')).toContain('Magpie Action Fixture');
    expect(String(parsed.markdown ?? '')).toContain('$42.00');
  });

  it.each([
    { name: 'docs-to-rag', path: 'examples/docs-to-rag/recipe.magpie.yaml', kind: 'crawl' },
    { name: 'price-monitor', path: 'examples/price-monitor/recipe.magpie.yaml', kind: 'crawl' },
    { name: 'competitor-watch', path: 'examples/competitor-watch/recipe.magpie.yaml', kind: 'watch' },
  ])('validates $name template with `magpie run --dry-run`', ({ path, kind }) => {
    expect(magpieBin).not.toBe('');
    const stdout = execFileSync(magpieBin, ['run', '--dry-run', join(repoRoot, path)], {
      cwd: repoRoot,
      env: hermeticEnv,
      encoding: 'utf8',
    });
    const parsed = JSON.parse(stdout) as { kind: string; vars: Record<string, string>; options: unknown };
    expect(parsed.kind).toBe(kind);
    expect(parsed.options).toBeTruthy();
  });
});
