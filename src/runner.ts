import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';

export interface ArgsInput {
  recipe?: string;
  command?: string;
  vars?: string;
}

export interface RunOptions extends ArgsInput {
  binaryPath: string;
  artifactPath?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface RunResult {
  args: string[];
  exitCode: number;
  stdout: string;
  stderr: string;
  changed: boolean;
  artifactPath: string;
  recordsCount: number;
}

export function parseVars(raw: string): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  if (!raw.trim()) {
    return entries;
  }

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) {
      throw new Error(`Invalid var entry (expected KEY=value): ${line}`);
    }
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    if (!key || /\s/.test(key) || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) {
      throw new Error(`Invalid var key "${key}" in entry: ${line}`);
    }
    entries.push([key, val]);
  }

  return entries;
}

const DISALLOWED_UNQUOTED_CHARS = new Set([';', '|', '&', '`', '<', '>']);

export function splitCommandArgs(command: string): string[] {
  const trimmed = command.trim();
  if (!trimmed) {
    return [];
  }

  const args: string[] = [];
  let current = '';
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    const next = trimmed[i + 1];

    if (quote) {
      if (ch === '\\' && quote === '"' && next !== undefined) {
        current += next;
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === '\\' && next !== undefined) {
      current += next;
      inToken = true;
      i++;
      continue;
    }

    if (DISALLOWED_UNQUOTED_CHARS.has(ch) || (ch === '$' && next === '(')) {
      throw new Error(`Disallowed shell metacharacter in command: ${command}`);
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        args.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote) {
    throw new Error(`Unclosed quote in command: ${command}`);
  }
  if (inToken) {
    args.push(current);
  }
  return args;
}

export function buildMagpieArgs(input: ArgsInput): string[] {
  const recipe = input.recipe?.trim() ?? '';
  const command = input.command?.trim() ?? '';

  if (!recipe && !command) {
    throw new Error('Either `recipe` or `command` input must be provided');
  }
  if (recipe && command) {
    throw new Error('Inputs `recipe` and `command` are mutually exclusive; specify only one');
  }

  const parsedVars = parseVars(input.vars ?? '');
  const varFlags = parsedVars.flatMap(([k, v]) => ['--var', `${k}=${v}`]);

  if (recipe) {
    return ['run', recipe, ...varFlags];
  }

  const rawArgs = splitCommandArgs(command);
  if (rawArgs.length === 0) {
    throw new Error('`command` input produced no arguments');
  }
  return [...rawArgs, ...varFlags];
}

async function countFileRecords(filePath: string): Promise<number> {
  const raw = await readFile(filePath, 'utf8');
  const trimmed = raw.trim();
  if (!trimmed) {
    return 0;
  }

  const ext = extname(filePath).toLowerCase();
  if (ext === '.jsonl' || ext === '.ndjson') {
    return trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
  }

  if (ext === '.json') {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.length;
      }
      if (parsed !== null && typeof parsed === 'object') {
        return 1;
      }
      return 0;
    } catch {
      return trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
    }
  }

  if (ext === '.csv') {
    const lines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0);
    return lines.length > 1 ? lines.length - 1 : 0;
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.length;
    }
    if (parsed !== null && typeof parsed === 'object') {
      return 1;
    }
  } catch {
    // Fall through to non-empty line count.
  }

  return trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
}

export async function countRecords(artifactPath: string): Promise<number> {
  if (!artifactPath.trim()) {
    return 0;
  }
  let info;
  try {
    info = await stat(artifactPath);
  } catch {
    return 0;
  }

  if (info.isFile()) {
    return countFileRecords(artifactPath);
  }

  if (info.isDirectory()) {
    const entries = await readdir(artifactPath, { withFileTypes: true });
    let total = 0;
    for (const entry of entries) {
      const fullPath = join(artifactPath, entry.name);
      if (entry.isFile() || entry.isDirectory()) {
        total += await countRecords(fullPath);
      }
    }
    return total;
  }

  return 0;
}

async function snapshotPathHash(targetPath: string): Promise<string | null> {
  if (!targetPath.trim()) {
    return null;
  }
  let info;
  try {
    info = await stat(targetPath);
  } catch {
    return null;
  }

  const hash = createHash('sha256');
  const walk = async (curPath: string, relPrefix: string): Promise<void> => {
    const curStat = await stat(curPath);
    if (curStat.isFile()) {
      hash.update(`file:${relPrefix}\0`);
      hash.update(await readFile(curPath));
      hash.update('\0');
      return;
    }
    if (curStat.isDirectory()) {
      const entries = (await readdir(curPath)).sort();
      for (const name of entries) {
        await walk(join(curPath, name), relPrefix ? `${relPrefix}/${name}` : name);
      }
    }
  };

  await walk(targetPath, info.isFile() ? 'file' : '');
  return hash.digest('hex');
}

export function detectChanged(
  stdout: string,
  exitCode: number,
  artifactChanged: boolean = false,
): boolean {
  if (artifactChanged) {
    return true;
  }
  if (exitCode !== 0) {
    return false;
  }
  const trimmed = stdout.trim();
  if (!trimmed) {
    return false;
  }

  // `magpie watch` prints `changed=true old=<hash> new=<hash>\n<diff>`
  if (/^changed=true\b/m.test(trimmed)) {
    return true;
  }

  // `magpie diff --records --format json` prints {added, changed, removed/gone}
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (obj && typeof obj === 'object') {
        if (obj.changed === true) {
          return true;
        }
        const diffKeys = ['added', 'changed', 'removed', 'gone'] as const;
        const hasDiffShape = diffKeys.some((k) => Array.isArray(obj[k]));
        if (hasDiffShape) {
          return diffKeys.some((k) => Array.isArray(obj[k]) && (obj[k] as unknown[]).length > 0);
        }
      }
    } catch {
      // Not valid JSON; continue.
    }
  }

  // `magpie diff` text mode emits word-diff or record-diff markers (`-old +new` or `+`/`-`/`~` lines)
  if (/^(?:[+-~]\s|\-\S+\s+\+\S+)/m.test(trimmed)) {
    return true;
  }

  return false;
}

export async function runMagpie(options: RunOptions): Promise<RunResult> {
  const args = buildMagpieArgs({
    recipe: options.recipe,
    command: options.command,
    vars: options.vars,
  });

  const cwd = options.cwd ?? process.cwd();
  const rawArtifactPath = options.artifactPath?.trim() ?? '';
  const resolvedArtifactPath = rawArtifactPath ? resolve(cwd, rawArtifactPath) : '';

  const beforeHash = resolvedArtifactPath ? await snapshotPathHash(resolvedArtifactPath) : null;

  const { exitCode, stdout, stderr } = await new Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
  }>((resolvePromise, rejectPromise) => {
    const child = spawn(options.binaryPath, args, {
      cwd,
      env: options.env ?? process.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      resolvePromise({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });

  const afterHash = resolvedArtifactPath ? await snapshotPathHash(resolvedArtifactPath) : null;
  const artifactChanged = afterHash !== null && afterHash !== beforeHash;
  const recordsCount = resolvedArtifactPath ? await countRecords(resolvedArtifactPath) : 0;
  const changed = detectChanged(stdout, exitCode, artifactChanged);

  return {
    args,
    exitCode,
    stdout,
    stderr,
    changed,
    artifactPath: rawArtifactPath,
    recordsCount,
  };
}
