import * as tc from '@actions/tool-cache';
import { execFile } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_RELEASE_BASE_URL = 'https://github.com/motherlodelab/magpie/releases/download';

export type MagpieOS = 'linux' | 'darwin' | 'windows';
export type MagpieArch = 'amd64' | 'arm64';
export type ArchiveType = 'tar.gz' | 'zip';

export interface ResolvedAsset {
  tag: string;
  versionNoV: string;
  os: MagpieOS;
  arch: MagpieArch;
  archiveType: ArchiveType;
  filename: string;
  binaryName: string;
}

export interface InstallOptions {
  version: string;
  baseUrl?: string;
  platform?: string;
  arch?: string;
  extractDir?: string;
  cacheDir?: string;
  useToolCache?: boolean;
  githubToken?: string;
  fetchFn?: typeof fetch;
}

function normalizeOS(platform: string): MagpieOS {
  switch (platform) {
    case 'linux':
      return 'linux';
    case 'darwin':
      return 'darwin';
    case 'win32':
    case 'windows':
      return 'windows';
    default:
      throw new Error(`Unsupported platform: ${platform} (supported: linux, darwin, windows)`);
  }
}

function normalizeArch(arch: string): MagpieArch {
  switch (arch) {
    case 'x64':
    case 'amd64':
      return 'amd64';
    case 'arm64':
      return 'arm64';
    default:
      throw new Error(`Unsupported architecture: ${arch} (supported: amd64, arm64)`);
  }
}

export function resolveAssetName(
  version: string,
  platform: string = process.platform,
  arch: string = process.arch,
): ResolvedAsset {
  const trimmed = version.trim();
  if (!trimmed) {
    throw new Error('Magpie version is required');
  }
  if (/[/\\]|\.\./.test(trimmed)) {
    throw new Error(`Invalid Magpie version: ${trimmed}`);
  }
  const versionNoV = trimmed.startsWith('v') ? trimmed.slice(1) : trimmed;
  if (!versionNoV) {
    throw new Error(`Invalid Magpie version: ${trimmed}`);
  }
  const tag = `v${versionNoV}`;
  const os = normalizeOS(platform);
  const goArch = normalizeArch(arch);
  const archiveType: ArchiveType = os === 'windows' ? 'zip' : 'tar.gz';
  const binaryName = os === 'windows' ? 'magpie.exe' : 'magpie';
  const filename = `magpie_${versionNoV}_${os}_${goArch}.${archiveType}`;

  return {
    tag,
    versionNoV,
    os,
    arch: goArch,
    archiveType,
    filename,
    binaryName,
  };
}

export function parseSha256Sums(content: string): Map<string, string> {
  const sums = new Map<string, string>();
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!match) {
      throw new Error(`Invalid SHA256SUMS line: ${line}`);
    }
    const digest = match[1]!.toLowerCase();
    const filename = match[2]!.trim();
    if (!filename) {
      throw new Error(`Invalid SHA256SUMS entry (empty filename): ${line}`);
    }
    sums.set(filename, digest);
  }
  return sums;
}

export async function verifySha256(filePath: string, expectedHex: string): Promise<void> {
  const normalizedExpected = expectedHex.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalizedExpected)) {
    throw new Error(`Invalid expected SHA256 digest: ${expectedHex}`);
  }

  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve());
  });

  const actualHex = hash.digest('hex').toLowerCase();
  const actualBuf = Buffer.from(actualHex, 'hex');
  const expectedBuf = Buffer.from(normalizedExpected, 'hex');
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new Error(
      `SHA256 checksum mismatch for ${filePath}: expected ${normalizedExpected}, got ${actualHex}`,
    );
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function downloadBuffer(
  url: string,
  fetchFn: typeof fetch,
  githubToken?: string,
): Promise<Buffer> {
  const headers: Record<string, string> = {
    'User-Agent': 'motherlodelab-magpie-action',
  };
  if (githubToken) {
    headers.Authorization = `Bearer ${githubToken}`;
  }

  const res = await fetchFn(url, { headers, redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`Download failed (${res.status} ${res.statusText}) for ${url}`);
  }
  const arrayBuf = await res.arrayBuffer();
  return Buffer.from(arrayBuf);
}

async function extractArchive(
  archivePath: string,
  archiveType: ArchiveType,
  destDir: string,
): Promise<void> {
  await mkdir(destDir, { recursive: true });
  if (archiveType === 'tar.gz') {
    await execFileAsync('tar', ['-xzf', archivePath, '-C', destDir]);
    return;
  }
  await tc.extractZip(archivePath, destDir);
}

export async function installMagpie(options: InstallOptions): Promise<string> {
  const asset = resolveAssetName(options.version, options.platform, options.arch);
  const fetchFn = options.fetchFn ?? fetch;
  const baseUrl = (options.baseUrl ?? DEFAULT_RELEASE_BASE_URL).replace(/\/+$/, '');
  const useToolCache = options.useToolCache ?? Boolean(process.env.RUNNER_TOOL_CACHE);

  if (useToolCache) {
    const cachedToolDir = tc.find('magpie', asset.versionNoV, asset.arch);
    if (cachedToolDir) {
      const candidate = join(cachedToolDir, asset.binaryName);
      if (await fileExists(candidate)) {
        return candidate;
      }
    }
  }

  const localCacheBinPath = options.cacheDir
    ? join(options.cacheDir, asset.versionNoV, `${asset.os}-${asset.arch}`, asset.binaryName)
    : undefined;
  if (localCacheBinPath && (await fileExists(localCacheBinPath))) {
    return localCacheBinPath;
  }

  const downloadDir = await mkdtemp(join(tmpdir(), 'magpie-dl-'));
  try {
    const sumsUrl = `${baseUrl}/${asset.tag}/SHA256SUMS`;
    const sumsBuf = await downloadBuffer(sumsUrl, fetchFn, options.githubToken);
    const sums = parseSha256Sums(sumsBuf.toString('utf8'));
    const expectedDigest = sums.get(asset.filename);
    if (!expectedDigest) {
      throw new Error(
        `SHA256SUMS is missing checksum entry for ${asset.filename} (refusing to extract unverified archive)`,
      );
    }

    const archiveUrl = `${baseUrl}/${asset.tag}/${asset.filename}`;
    const archiveBuf = await downloadBuffer(archiveUrl, fetchFn, options.githubToken);
    const archivePath = join(downloadDir, asset.filename);
    await writeFile(archivePath, archiveBuf);

    // Hard gate: verify SHA256 digest BEFORE touching extractDir.
    await verifySha256(archivePath, expectedDigest);

    const targetExtractDir =
      options.extractDir ?? (await mkdtemp(join(tmpdir(), 'magpie-extract-')));
    await extractArchive(archivePath, asset.archiveType, targetExtractDir);

    const extractedBin = join(targetExtractDir, asset.binaryName);
    if (!(await fileExists(extractedBin))) {
      throw new Error(`Extracted archive did not contain expected binary ${asset.binaryName}`);
    }
    if (asset.os !== 'windows') {
      await chmod(extractedBin, 0o755);
    }

    if (useToolCache) {
      const cachedDir = await tc.cacheDir(targetExtractDir, 'magpie', asset.versionNoV, asset.arch);
      return join(cachedDir, asset.binaryName);
    }

    if (localCacheBinPath) {
      const cacheLeafDir = join(options.cacheDir!, asset.versionNoV, `${asset.os}-${asset.arch}`);
      await mkdir(cacheLeafDir, { recursive: true });
      await copyFile(extractedBin, localCacheBinPath);
      if (asset.os !== 'windows') {
        await chmod(localCacheBinPath, 0o755);
      }
      return localCacheBinPath;
    }

    return extractedBin;
  } finally {
    await rm(downloadDir, { recursive: true, force: true });
  }
}
