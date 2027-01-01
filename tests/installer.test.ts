import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { installMagpie, parseSha256Sums, resolveAssetName } from '../src/installer.js';

interface FixtureServer {
  baseUrl: string;
  requests: string[];
  close: () => Promise<void>;
}

async function startFixtureServer(routes: Record<string, Buffer | string>): Promise<FixtureServer> {
  const requests: string[] = [];
  const server: Server = createServer((req, res) => {
    const reqPath = req.url ?? '/';
    requests.push(reqPath);
    const body = routes[reqPath];
    if (body === undefined) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/octet-stream');
    res.end(body);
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
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function buildFakeMagpieTarball(workDir: string, archiveName: string): Promise<Buffer> {
  const stagingDir = join(workDir, 'staging');
  await mkdir(stagingDir, { recursive: true });
  const binPath = join(stagingDir, 'magpie');
  await writeFile(binPath, '#!/bin/sh\necho "magpie fake v0.5.0"\n', 'utf8');
  await chmod(binPath, 0o755);

  const tarPath = join(workDir, archiveName);
  execFileSync('tar', ['-czf', tarPath, '-C', stagingDir, 'magpie']);
  return readFile(tarPath);
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

describe('resolveAssetName', () => {
  it.each([
    { version: 'v0.5.0', platform: 'linux', arch: 'x64', expected: 'magpie_0.5.0_linux_amd64.tar.gz', archiveType: 'tar.gz' },
    { version: 'v0.5.0', platform: 'linux', arch: 'arm64', expected: 'magpie_0.5.0_linux_arm64.tar.gz', archiveType: 'tar.gz' },
    { version: '0.5.0', platform: 'darwin', arch: 'x64', expected: 'magpie_0.5.0_darwin_amd64.tar.gz', archiveType: 'tar.gz' },
    { version: 'v0.5.0', platform: 'darwin', arch: 'arm64', expected: 'magpie_0.5.0_darwin_arm64.tar.gz', archiveType: 'tar.gz' },
    { version: 'v0.5.0', platform: 'win32', arch: 'x64', expected: 'magpie_0.5.0_windows_amd64.zip', archiveType: 'zip' },
    { version: 'v0.5.0', platform: 'windows', arch: 'arm64', expected: 'magpie_0.5.0_windows_arm64.zip', archiveType: 'zip' },
  ])(
    'resolves $version $platform/$arch -> $expected',
    ({ version, platform, arch, expected, archiveType }) => {
      const asset = resolveAssetName(version, platform, arch);
      expect(asset.filename).toBe(expected);
      expect(asset.archiveType).toBe(archiveType);
      expect(asset.tag).toBe('v0.5.0');
      expect(asset.versionNoV).toBe('0.5.0');
    },
  );

  it('resolves v0.8.0 linux/x64 to magpie_0.8.0_linux_amd64.tar.gz', () => {
    const asset = resolveAssetName('v0.8.0', 'linux', 'x64');
    expect(asset.filename).toBe('magpie_0.8.0_linux_amd64.tar.gz');
    expect(asset.archiveType).toBe('tar.gz');
    expect(asset.tag).toBe('v0.8.0');
    expect(asset.versionNoV).toBe('0.8.0');
  });

  it('rejects unsupported platform or architecture', () => {
    expect(() => resolveAssetName('v0.5.0', 'freebsd', 'x64')).toThrow(/unsupported/i);
    expect(() => resolveAssetName('v0.5.0', 'linux', 'ia32')).toThrow(/unsupported/i);
    expect(() => resolveAssetName('', 'linux', 'x64')).toThrow(/version/i);
  });
});

describe('parseSha256Sums', () => {
  it('parses standard GNU sha256sum lines', () => {
    const hashA = 'a'.repeat(64);
    const hashB = 'b'.repeat(64);
    const map = parseSha256Sums(
      `${hashA}  magpie_0.5.0_linux_amd64.tar.gz\n${hashB} *magpie_0.5.0_windows_amd64.zip\n\n`,
    );
    expect(map.get('magpie_0.5.0_linux_amd64.tar.gz')).toBe(hashA);
    expect(map.get('magpie_0.5.0_windows_amd64.zip')).toBe(hashB);
  });

  it('rejects malformed checksum lines', () => {
    expect(() => parseSha256Sums('not-a-hex-digest  magpie_0.5.0_linux_amd64.tar.gz\n')).toThrow(
      /invalid.*sha256/i,
    );
  });
});

describe('installMagpie', () => {
  const tempDirs: string[] = [];
  const servers: FixtureServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.close()));
    await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  it('hard fails BEFORE extraction on tampered tarball (extract dir stays empty)', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'magpie-inst-tamper-'));
    tempDirs.push(workDir);
    const extractDir = join(workDir, 'extract');
    await mkdir(extractDir, { recursive: true });

    const asset = resolveAssetName('v0.5.0', 'linux', 'x64');
    const validTar = await buildFakeMagpieTarball(workDir, asset.filename);
    const expectedHash = sha256Hex(validTar);

    // Tamper with one byte of the tarball after computing SHA256SUMS.
    const tamperedTar = Buffer.from(validTar);
    tamperedTar[tamperedTar.length - 1] = (tamperedTar[tamperedTar.length - 1] ?? 0) ^ 0xff;

    const server = await startFixtureServer({
      [`/v0.5.0/${asset.filename}`]: tamperedTar,
      '/v0.5.0/SHA256SUMS': `${expectedHash}  ${asset.filename}\n`,
    });
    servers.push(server);

    await expect(
      installMagpie({
        version: 'v0.5.0',
        platform: 'linux',
        arch: 'x64',
        baseUrl: server.baseUrl,
        extractDir,
        useToolCache: false,
      }),
    ).rejects.toThrow(/sha256|checksum|mismatch/i);

    const extractedEntries = await readdir(extractDir);
    expect(extractedEntries).toEqual([]);
  });

  it('hard fails BEFORE extraction when SHA256SUMS is missing the target archive entry', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'magpie-inst-missing-'));
    tempDirs.push(workDir);
    const extractDir = join(workDir, 'extract');
    await mkdir(extractDir, { recursive: true });

    const asset = resolveAssetName('v0.5.0', 'linux', 'x64');
    const validTar = await buildFakeMagpieTarball(workDir, asset.filename);

    const server = await startFixtureServer({
      [`/v0.5.0/${asset.filename}`]: validTar,
      '/v0.5.0/SHA256SUMS': `${'c'.repeat(64)}  magpie_0.5.0_darwin_arm64.tar.gz\n`,
    });
    servers.push(server);

    await expect(
      installMagpie({
        version: 'v0.5.0',
        platform: 'linux',
        arch: 'x64',
        baseUrl: server.baseUrl,
        extractDir,
        useToolCache: false,
      }),
    ).rejects.toThrow(/missing|not found/i);

    const extractedEntries = await readdir(extractDir);
    expect(extractedEntries).toEqual([]);
  });

  it('verifies SHA256, extracts valid tarball, returns executable path, and reuses cache', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'magpie-inst-ok-'));
    tempDirs.push(workDir);
    const extractDir = join(workDir, 'extract');
    const cacheDir = join(workDir, 'cache');
    await mkdir(extractDir, { recursive: true });
    await mkdir(cacheDir, { recursive: true });

    const asset = resolveAssetName('v0.5.0', 'linux', 'x64');
    const validTar = await buildFakeMagpieTarball(workDir, asset.filename);
    const expectedHash = sha256Hex(validTar);

    const server = await startFixtureServer({
      [`/v0.5.0/${asset.filename}`]: validTar,
      '/v0.5.0/SHA256SUMS': `${expectedHash}  ${asset.filename}\n`,
    });
    servers.push(server);

    const binPath = await installMagpie({
      version: 'v0.5.0',
      platform: 'linux',
      arch: 'x64',
      baseUrl: server.baseUrl,
      extractDir,
      cacheDir,
      useToolCache: false,
    });

    const out = execFileSync(binPath, [], { encoding: 'utf8' });
    expect(out.trim()).toBe('magpie fake v0.5.0');
    expect(server.requests).toEqual([`/v0.5.0/SHA256SUMS`, `/v0.5.0/${asset.filename}`]);

    // Second install hits local cache without hitting the HTTP server again.
    const cachedBinPath = await installMagpie({
      version: 'v0.5.0',
      platform: 'linux',
      arch: 'x64',
      baseUrl: server.baseUrl,
      cacheDir,
      useToolCache: false,
    });
    expect(cachedBinPath).toBe(binPath);
    expect(server.requests).toHaveLength(2);
  });
});

describe('action metadata & license hygiene', () => {
  const repoRoot = resolve(import.meta.dirname, '..');

  it('defaults action.yml inputs.version.default to v0.8.0 matching src/index.ts fallback', async () => {
    const actionYml = await readFile(join(repoRoot, 'action.yml'), 'utf8');
    const versionBlock = /version:\s*\n(?:\s+.*\n)*?\s+default:\s*'([^']+)'/.exec(actionYml);
    expect(versionBlock?.[1]).toBe('v0.8.0');

    const indexTs = await readFile(join(repoRoot, 'src/index.ts'), 'utf8');
    const fallbackMatch = /core\.getInput\('version'\)\.trim\(\)\s*\|\|\s*'([^']+)'/.exec(indexTs);
    expect(fallbackMatch?.[1]).toBe('v0.8.0');
    expect(fallbackMatch?.[1]).toBe(versionBlock?.[1]);
  });

  it('ships AGPL-3.0-or-later LICENSE beginning with GNU AFFERO GENERAL PUBLIC LICENSE', async () => {
    const licensePath = join(repoRoot, 'LICENSE');
    expect(existsSync(licensePath), 'LICENSE file must exist at repo root').toBe(true);
    const text = await readFile(licensePath, 'utf8');
    expect(text.trimStart().startsWith('GNU AFFERO GENERAL PUBLIC LICENSE')).toBe(true);
    expect(text).toContain('Version 3, 19 November 2007');
  });
});
