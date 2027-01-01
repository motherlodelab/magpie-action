import { DefaultArtifactClient } from '@actions/artifact';
import * as core from '@actions/core';
import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import {
  DEFAULT_GITHUB_API_URL,
  redactSecrets,
  upsertDiffIssue,
  upsertDiffPullRequest,
} from './github.js';
import { installMagpie } from './installer.js';
import { runMagpie, type RunResult } from './runner.js';

const MAX_BODY_OUTPUT_CHARS = 50_000;

function parseBoolInput(name: string, fallback: boolean): boolean {
  const raw = core.getInput(name).trim().toLowerCase();
  if (!raw) {
    return fallback;
  }
  if (raw === 'true' || raw === '1' || raw === 'yes') {
    return true;
  }
  if (raw === 'false' || raw === '0' || raw === 'no') {
    return false;
  }
  throw new Error(`Input "${name}" must be true or false (got "${raw}")`);
}

function parseRepository(repoEnv: string): { owner: string; repo: string } {
  const parts = repoEnv.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid GITHUB_REPOSITORY "${repoEnv}" (expected owner/repo)`);
  }
  return { owner: parts[0], repo: parts[1] };
}

async function collectFiles(targetPath: string): Promise<{ files: string[]; rootDir: string }> {
  const abs = resolve(targetPath);
  const info = await stat(abs);
  if (info.isFile()) {
    return { files: [abs], rootDir: dirname(abs) };
  }
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isFile()) {
        files.push(full);
      } else if (entry.isDirectory()) {
        await walk(full);
      }
    }
  };
  await walk(abs);
  return { files, rootDir: abs };
}

function formatDiffBody(targetLabel: string, result: RunResult, secrets: string[]): string {
  const rawOutput = result.stdout.trim() || '(no stdout output; artifact changed)';
  const truncated =
    rawOutput.length > MAX_BODY_OUTPUT_CHARS
      ? `${rawOutput.slice(0, MAX_BODY_OUTPUT_CHARS)}\n... (truncated)`
      : rawOutput;

  const lines = [
    `Magpie detected changes for \`${targetLabel}\`.`,
    '',
    `- **Exit code:** \`${result.exitCode}\``,
    `- **Records count:** \`${result.recordsCount}\``,
  ];
  if (result.artifactPath) {
    lines.push(`- **Artifact path:** \`${result.artifactPath}\``);
  }
  lines.push('', '<details><summary>Diff output</summary>', '', '```diff', truncated, '```', '</details>');

  return redactSecrets(lines.join('\n'), secrets);
}

export async function run(): Promise<void> {
  try {
    const version = core.getInput('version').trim() || 'v0.8.0';
    const recipe = core.getInput('recipe').trim();
    const command = core.getInput('command').trim();
    const vars = core.getInput('vars');
    const artifactName = core.getInput('artifact-name').trim() || 'magpie-output';
    const artifactPath = core.getInput('artifact-path').trim();
    const openIssueOnDiff = parseBoolInput('open-issue-on-diff', false);
    const issueLabelsRaw = core.getInput('issue-labels') || 'magpie-diff';
    const createPrOnDiff = parseBoolInput('create-pr-on-diff', false);
    const prBranch = core.getInput('pr-branch').trim() || 'magpie/diff-update';
    const githubToken = core.getInput('github-token').trim() || process.env.GITHUB_TOKEN || '';

    if (githubToken) {
      core.setSecret(githubToken);
    }

    const secrets = githubToken ? [githubToken] : [];
    const binaryPath = process.env.MAGPIE_BIN?.trim()
      ? process.env.MAGPIE_BIN.trim()
      : await installMagpie({
          version,
          githubToken: githubToken || undefined,
        });

    core.info(`Using Magpie binary: ${binaryPath}`);

    const result = await runMagpie({
      binaryPath,
      recipe: recipe || undefined,
      command: command || undefined,
      vars: vars || undefined,
      artifactPath: artifactPath || undefined,
    });

    if (result.stdout.trim()) {
      core.info(redactSecrets(result.stdout.trimEnd(), secrets));
    }
    if (result.stderr.trim()) {
      core.warning(redactSecrets(result.stderr.trimEnd(), secrets));
    }

    core.setOutput('changed', result.changed ? 'true' : 'false');
    core.setOutput('exit-code', String(result.exitCode));
    core.setOutput('artifact-path', result.artifactPath);
    core.setOutput('records-count', String(result.recordsCount));

    if (artifactPath && process.env.ACTIONS_RUNTIME_TOKEN) {
      try {
        const { files, rootDir } = await collectFiles(artifactPath);
        if (files.length > 0) {
          const client = new DefaultArtifactClient();
          await client.uploadArtifact(artifactName, files, rootDir);
          core.info(`Uploaded artifact "${artifactName}" (${files.length} file(s))`);
        }
      } catch (err) {
        core.warning(`Artifact upload skipped: ${(err as Error).message}`);
      }
    }

    if (result.changed && (openIssueOnDiff || createPrOnDiff)) {
      if (!githubToken) {
        throw new Error('github-token is required when open-issue-on-diff or create-pr-on-diff is enabled');
      }
      const repoEnv = process.env.GITHUB_REPOSITORY ?? '';
      const { owner, repo } = parseRepository(repoEnv);
      const apiBaseUrl = process.env.GITHUB_API_URL || DEFAULT_GITHUB_API_URL;
      const targetLabel = recipe ? basename(recipe) : command.split(/\s+/)[0] || 'magpie';
      const body = formatDiffBody(targetLabel, result, secrets);

      if (openIssueOnDiff) {
        const labels = issueLabelsRaw
          .split(',')
          .map((l) => l.trim())
          .filter(Boolean);
        const issueRes = await upsertDiffIssue({
          apiBaseUrl,
          owner,
          repo,
          token: githubToken,
          title: `Magpie diff detected: ${targetLabel}`,
          body,
          labels,
          extraSecrets: secrets,
        });
        core.info(
          `Diff issue ${issueRes.action}: #${issueRes.issueNumber} (${issueRes.htmlUrl})`,
        );
      }

      if (createPrOnDiff) {
        const base = process.env.GITHUB_BASE_REF || 'main';
        const prRes = await upsertDiffPullRequest({
          apiBaseUrl,
          owner,
          repo,
          token: githubToken,
          head: prBranch,
          base,
          title: `chore(magpie): update ${targetLabel} diff`,
          body,
          extraSecrets: secrets,
        });
        core.info(`Diff PR ${prRes.action}: #${prRes.prNumber} (${prRes.htmlUrl})`);
      }
    }

    if (result.exitCode !== 0) {
      core.setFailed(`Magpie exited with code ${result.exitCode}`);
    }
  } catch (err) {
    core.setFailed((err as Error).message);
  }
}

void run();
