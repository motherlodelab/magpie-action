export const DEFAULT_GITHUB_API_URL = 'https://api.github.com';

export interface UpsertIssueOptions {
  apiBaseUrl?: string;
  owner: string;
  repo: string;
  token: string;
  title: string;
  body: string;
  labels: string[];
  extraSecrets?: string[];
  fetchFn?: typeof fetch;
}

export interface UpsertIssueResult {
  action: 'created' | 'updated';
  issueNumber: number;
  htmlUrl: string;
}

export interface UpsertPrOptions {
  apiBaseUrl?: string;
  owner: string;
  repo: string;
  token: string;
  head: string;
  base: string;
  title: string;
  body: string;
  extraSecrets?: string[];
  fetchFn?: typeof fetch;
}

export interface UpsertPrResult {
  action: 'created' | 'updated';
  prNumber: number;
  htmlUrl: string;
}

const SECRET_PATTERNS: Array<{ regex: RegExp; replace: string }> = [
  // GitHub tokens (classic, OAuth, installation, fine-grained PAT)
  { regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b/g, replace: '[REDACTED]' },
  { regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replace: '[REDACTED]' },
  // OpenAI / Anthropic / Slack / Google / AWS style keys
  { regex: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, replace: '[REDACTED]' },
  { regex: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replace: '[REDACTED]' },
  { regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replace: '[REDACTED]' },
  { regex: /\bAKIA[0-9A-Z]{16}\b/g, replace: '[REDACTED]' },
  // Authorization headers (Bearer / Basic / Token)
  {
    regex: /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
    replace: '$1 [REDACTED]',
  },
  // URL embedded credentials https://user:pass@host
  {
    regex: /([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi,
    replace: '$1[REDACTED]$3',
  },
  // Key-value secret assignments (api_key=..., token=..., password=..., secret=...)
  {
    regex: /\b([A-Za-z0-9_]*(?:token|secret|password|passwd|api_?key)[A-Za-z0-9_]*\s*[:=]\s*)([^\s"',;]+)/gi,
    replace: '$1[REDACTED]',
  },
];

export function redactSecrets(text: string, extraSecrets: string[] = []): string {
  let out = text;

  for (const secret of extraSecrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 4) {
      out = out.split(trimmed).join('[REDACTED]');
    }
  }

  for (const { regex, replace } of SECRET_PATTERNS) {
    out = out.replace(regex, replace);
  }

  return out;
}

function githubHeaders(token: string): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'User-Agent': 'motherlodelab-magpie-action',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

async function githubRequest<T>(
  fetchFn: typeof fetch,
  url: string,
  token: string,
  init: RequestInit = {},
): Promise<T> {
  const res = await fetchFn(url, {
    ...init,
    headers: {
      ...githubHeaders(token),
      ...(init.headers as Record<string, string> | undefined),
    },
  });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    throw new Error(
      `GitHub API ${init.method ?? 'GET'} ${url} failed (${res.status}): ${redactSecrets(bodyText, [token])}`,
    );
  }
  return (await res.json()) as T;
}

interface GitHubIssueResponse {
  number: number;
  title: string;
  html_url: string;
  pull_request?: unknown;
}

export async function upsertDiffIssue(options: UpsertIssueOptions): Promise<UpsertIssueResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const apiBase = (options.apiBaseUrl ?? DEFAULT_GITHUB_API_URL).replace(/\/+$/, '');
  const secrets = [...(options.extraSecrets ?? []), options.token];
  const labels = options.labels.map((l) => l.trim()).filter(Boolean);

  const safeTitle = redactSecrets(options.title, secrets);
  const safeBody = redactSecrets(options.body, secrets);

  const params = new URLSearchParams({
    state: 'open',
    per_page: '100',
  });
  if (labels.length > 0) {
    params.set('labels', labels.join(','));
  }

  const listUrl = `${apiBase}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/issues?${params.toString()}`;
  const openIssues = await githubRequest<GitHubIssueResponse[]>(fetchFn, listUrl, options.token);

  const existing = openIssues.find((issue) => !issue.pull_request && issue.title === safeTitle);

  if (existing) {
    const updateUrl = `${apiBase}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/issues/${existing.number}`;
    const updated = await githubRequest<GitHubIssueResponse>(fetchFn, updateUrl, options.token, {
      method: 'PATCH',
      body: JSON.stringify({
        body: safeBody,
        labels,
      }),
    });
    return {
      action: 'updated',
      issueNumber: updated.number,
      htmlUrl: updated.html_url,
    };
  }

  const createUrl = `${apiBase}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/issues`;
  const created = await githubRequest<GitHubIssueResponse>(fetchFn, createUrl, options.token, {
    method: 'POST',
    body: JSON.stringify({
      title: safeTitle,
      body: safeBody,
      labels,
    }),
  });
  return {
    action: 'created',
    issueNumber: created.number,
    htmlUrl: created.html_url,
  };
}

interface GitHubPullResponse {
  number: number;
  title: string;
  html_url: string;
}

export async function upsertDiffPullRequest(options: UpsertPrOptions): Promise<UpsertPrResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const apiBase = (options.apiBaseUrl ?? DEFAULT_GITHUB_API_URL).replace(/\/+$/, '');
  const secrets = [...(options.extraSecrets ?? []), options.token];

  const safeTitle = redactSecrets(options.title, secrets);
  const safeBody = redactSecrets(options.body, secrets);

  const params = new URLSearchParams({
    state: 'open',
    head: `${options.owner}:${options.head}`,
    base: options.base,
    per_page: '100',
  });
  const listUrl = `${apiBase}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/pulls?${params.toString()}`;
  const openPulls = await githubRequest<GitHubPullResponse[]>(fetchFn, listUrl, options.token);

  const existing = openPulls[0];
  if (existing) {
    const updateUrl = `${apiBase}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/pulls/${existing.number}`;
    const updated = await githubRequest<GitHubPullResponse>(fetchFn, updateUrl, options.token, {
      method: 'PATCH',
      body: JSON.stringify({
        title: safeTitle,
        body: safeBody,
      }),
    });
    return {
      action: 'updated',
      prNumber: updated.number,
      htmlUrl: updated.html_url,
    };
  }

  const createUrl = `${apiBase}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/pulls`;
  const created = await githubRequest<GitHubPullResponse>(fetchFn, createUrl, options.token, {
    method: 'POST',
    body: JSON.stringify({
      title: safeTitle,
      body: safeBody,
      head: options.head,
      base: options.base,
    }),
  });
  return {
    action: 'created',
    prNumber: created.number,
    htmlUrl: created.html_url,
  };
}
