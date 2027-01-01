# Magpie GitHub Action (`motherlodelab/magpie-action`)

Official GitHub Action for [Magpie](https://github.com/motherlodelab/magpie) — installs a SHA256-verified `magpie` release binary (cached in `@actions/tool-cache`), executes `.magpie.yaml` recipes or raw CLI commands, counts output records, detects diffs, and optionally opens or updates GitHub Issues / Pull Requests without leaking secrets.

## Quick start

```yaml
- name: Run Magpie recipe
  id: scrape
  uses: motherlodelab/magpie-action@v1
  with:
    version: v0.8.0
    recipe: examples/docs-to-rag/recipe.magpie.yaml
    vars: |
      DOCS_URL=https://docs.example.com
      OUT=rag-corpus.jsonl
    artifact-name: rag-corpus
    artifact-path: rag-corpus.jsonl
```

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `version` | `v0.8.0` | Magpie release tag to download (`SHA256SUMS`-verified before extraction). |
| `recipe` | `''` | Path to a `.magpie.yaml` recipe file executed via `magpie run`. |
| `command` | `''` | Alternative raw Magpie command (mutually exclusive with `recipe`). |
| `vars` | `''` | Multiline `KEY=value` overrides passed as `--var KEY=value`. |
| `artifact-name` | `magpie-output` | Artifact name when uploading `artifact-path` in GitHub Actions. |
| `artifact-path` | `''` | Output file or directory for record counting, change detection, and artifact upload. |
| `open-issue-on-diff` | `false` | Open or idempotently update an existing open issue when `changed` is `true`. |
| `issue-labels` | `magpie-diff` | Comma-separated labels for diff issues. |
| `create-pr-on-diff` | `false` | Create or idempotently update a pull request when `changed` is `true`. |
| `pr-branch` | `magpie/diff-update` | Head branch used when `create-pr-on-diff` is `true`. |
| `github-token` | `${{ github.token }}` | Token for GitHub API calls (masked and redacted from all logs/issue bodies). |

## Outputs

| Output | Description |
| --- | --- |
| `changed` | `'true'` if watch/diff output or artifact contents changed, else `'false'`. |
| `exit-code` | Exit code returned by the `magpie` binary. |
| `artifact-path` | Resolved `artifact-path` input. |
| `records-count` | Number of JSONL/JSON/CSV records counted from `artifact-path` (`0` if absent). |

## CI Recipe Templates (`examples/`)

- [`examples/docs-to-rag/`](examples/docs-to-rag/) — crawl docs with `corpus: true` & `chunk: true` into RAG-ready JSONL.
- [`examples/price-monitor/`](examples/price-monitor/) — crawl products with `vertical: ecommerce_product`, diff records against baseline, and open an issue on change.
- [`examples/competitor-watch/`](examples/competitor-watch/) — scheduled `watch` (`once: true`) opening/updating a PR on diff.
- [`examples/fixture/`](examples/fixture/) — hermetic `file://` fixture (`MAGPIE_ALLOW_FILE=1`) used by `.github/workflows/smoke.yml`.

## Development

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
```
