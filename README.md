# ism-mcp

A [Model Context Protocol](https://modelcontextprotocol.io) server that serves
the **Australian Cyber Security Centre (ACSC) Information Security Manual (ISM)**
to MCP-capable LLM clients (Claude Desktop, VS Code, Cursor, Continue, etc.).

Data is sourced live from the official ASD/ACSC OSCAL mirror:

> <https://github.com/AustralianCyberSecurityCentre/ism-oscal>

Node discovers date-tagged releases via the GitHub API and fetches data by
commit SHA. npm and GitHub release bundles include historical catalogs back to
`v2022.09.14` and available historical profiles. The hosted Worker and offline
Node installations serve the releases included in their deployed bundle.

Node refreshes tags on demand after six hours by default. If GitHub is
unavailable, it can serve the last known version list. `list_versions` reports
`dataSource`, `checkedAt`, and `stale`; `stale: true` means the list was not
confirmed current against upstream. Check it before an assessment, then pin
the specific release. New bundles record file sizes and SHA-256 digests.

## Capabilities

### Tools

| Tool                   | Purpose                                                                                           |
| ---------------------- | ------------------------------------------------------------------------------------------------- |
| `list_versions`        | Enumerate every published ISM release (tag, id, SHA, date).                                       |
| `get_version_metadata` | OSCAL metadata + control/group counts for a version.                                              |
| `list_groups`          | Hierarchical chapter/guideline structure with control counts.                                     |
| `list_controls`        | Paginated list of controls, filterable by applicability / group / label prefix.                   |
| `search_controls`      | Full-text search across labels, titles, statements, and group paths.                              |
| `get_control`          | Full detail for a single control by OSCAL id or human label (e.g. `GOV-01`), as JSON or Markdown. |
| `get_controls`         | Full detail for multiple controls in one call, with unmatched identifiers and optional deduplication. |
| `compare_versions`     | Paginate added, removed, and modified controls, including section moves.                         |
| `list_profiles`        | List the eight profile names and their availability for the selected release.                   |
| `get_profile_controls` | Resolved set of controls for a given baseline or Essential Eight maturity level.                  |
| `cache_info`           | Inspect the local cache (stdio only).                                                            |

Follow `nextOffset` until it is `null` when listing, searching, or comparing.
Version comparisons return totals for the complete diff regardless of page.
Control lookups accept exact IDs or unique labels, case-insensitively.
`get_controls` accepts up to 100 IDs per call; request `includeRaw: true` for
the raw OSCAL fields. Use `includeStatement: true` with `get_profile_controls`
for statements from the resolved profile. Profile availability is `null` if it
cannot be determined from the bundle.

### Resources (templates)

- `ism://catalog/{version}` — full OSCAL catalog JSON (use `latest` or e.g. `2026.03.24`).
- `ism://catalog/{version}/control/{controlId}` — a single control rendered as Markdown.
- `ism://profile/{version}/{profile}` — OSCAL resolved-profile catalog for a baseline.

### Prompts

- `ism_compliance_check` — generate a structured compliance assessment of a system against a baseline.
- `ism_change_brief` — produce a change-management brief between two ISM releases.

## Install

Install the npm package or download the matching tarball from [GitHub
Releases](https://github.com/RusticEagle/ism-mcp/releases/latest). The tarball
includes ISM data but not npm dependencies. For a fresh air-gapped install,
use a dependency mirror or build and transfer the Docker image before going offline.

To build from source:

```bash
npm ci
npm run build
```

The compiled entrypoint is `dist/index.js` and is exposed as the `ism-mcp` bin.
Run `npm test` for offline fixture-based smoke tests for stdio, Node HTTP, and
the Worker. Use `npm run bundle` to fetch ISM data for local offline use.

## Run

The server speaks MCP over stdio:

```bash
node dist/index.js
```

For interactive exploration, use the official inspector:

```bash
npm run inspect
```

## Wire it into a client

### VS Code (`.vscode/mcp.json` or settings)

```jsonc
{
  "servers": {
    "ism": {
      "command": "node",
      "args": ["/absolute/path/to/ism-mcp/dist/index.js"],
    },
  },
}
```

### Claude Desktop (`claude_desktop_config.json`)

```jsonc
{
  "mcpServers": {
    "ism": {
      "command": "node",
      "args": ["/absolute/path/to/ism-mcp/dist/index.js"],
    },
  },
}
```

### Optional environment

| Variable              | Purpose                                          |
| --------------------- | ------------------------------------------------ |
| `ISM_MCP_CACHE_DIR`   | Override on-disk cache directory.                |
| `ISM_MCP_DATA_DIR`    | Override bundled data directory.                 |
| `ISM_MCP_OFFLINE`     | Set to `1` to disable upstream lookups.           |
| `ISM_MCP_TAGS_TTL_MS` | Tag-list cache TTL in milliseconds (default 6h). |

## Example prompts to try

- "What ISM versions are available?"
- "Show me GOV-01 from the latest ISM, in Markdown."
- "Search for ISM controls about multi-factor authentication that apply to PROTECTED."
- "Compare ISM 2025.12.9 with the latest release and summarise the changes."
- "List the controls in the Essential Eight ML2 baseline for the latest ISM."

## Data and licensing

The ISM is published by the Australian Signals Directorate. See the upstream
repository and <https://www.cyber.gov.au> for terms of use. This server is an
unaffiliated tool that consumes the publicly published OSCAL data.

## CI / CD

Three GitHub Actions workflows ship with the repo:

- **CI** builds, tests, and audits runtime dependencies on pushes to `main` and PRs.
- **Sync Upstream ISM Releases** checks upstream daily. When the ISM tag changes,
  it bumps the patch version, updates `.github/upstream-ism-tag.txt`, and pushes
  the change to `main`. It calls the reusable release workflow directly for the
  unpublished commit, rather than relying on a workflow-token push to trigger it.
- **Release** runs on every push to `main` (and manually or from the sync
  workflow). If the current version is already published, it first bumps the
  patch version in a `chore: release vX.Y.Z` commit. It then builds and
  validates a bundle through the ISM tag recorded for that commit, creates the
  package version tag, and optionally deploys it to
  Cloudflare. When deployment is enabled it checks the public health endpoint,
  manifest, and MCP catalog metadata before publishing. It attaches the npm
  tarball, its checksum, and the bundle manifest to the GitHub release.

### One-time repository setup

Allow the sync, release version-bump, and tag jobs to write to their intended refs under your branch
and tag policies. Set `NPM_TOKEN` if the workflow should publish to npm, and
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` to enable Worker deployment.

### Cutting a release

Push to `main`. Release reuses `package.json`'s version when it has not been
published yet, so bump the minor or major version yourself when needed:

```bash
npm version minor --no-git-tag-version
git commit -am "Bump package version"
git push
```

Otherwise the workflow bumps the patch version for you. If a version tag exists
but that version was never published (for example, after a failed deploy), the
next run moves the tag to the new commit instead of bumping the version.
Bot commits pushed with the workflow token do not trigger further runs.
Do not create the version tag locally; the release workflow owns it.

The deploy verifier first checks the public URLs that clients use. If
Cloudflare's edge rejects the GitHub runner before the request reaches the Worker
(for example, through Bot Fight Mode, a WAF rule, or a challenge), the job logs a
warning with the Ray ID. It then uses the Cloudflare API to confirm that the
uploaded Worker version is serving 100% of traffic. Other failures, including
redirects and errors returned by the Worker, still stop the release. To restore
public verification, look up the Ray ID in Cloudflare Security Events and exempt
the `ism-mcp-release-verifier` user agent from the matching rule.

For remote AI clients, add the remote MCP server with this URL:

`https://ism.mcp.zta.au/mcp`

```jsonc
{
  "servers": {
    "ism": {
      "type": "http",
      "url": "https://ism.mcp.zta.au/mcp",
    },
  },
}
```

## Remote MCP / HTTP transport

Beyond stdio, ism-mcp also speaks **MCP Streamable HTTP** so it can be hosted as a remote endpoint that AI tools query over the network.

```bash
# run as an HTTP server on :8080
MCP_TRANSPORT=http PORT=8080 node dist/index.js
# or via flag
node dist/index.js --http
```

Endpoints:

- `POST /mcp` — stateless JSON-RPC over Streamable HTTP.
- `GET /health` — liveness probe.
- `GET /` — usage hint on Node and documentation site on Cloudflare.

HTTP serves public data anonymously; OAuth discovery, registration, and token
issuance are not supported. Use an authenticated gateway if access should be
restricted. Native clients may omit `Origin`. Browser clients must send an
allowed origin; on the Worker the same origin is allowed by default. Requests
have a 256 KiB body limit and local per-IP and concurrency limits; use edge rate
limiting for deployment-wide quotas. Avoid submitting sensitive system
descriptions to a public server or AI platform.

Environment variables:

| Variable        | Purpose                                                                    |
| --------------- | -------------------------------------------------------------------------- |
| `MCP_TRANSPORT` | `stdio` (default for CLI) or `http`. The Docker image sets this to `http`. |
| `PORT` / `HOST` | Node bind address (default `127.0.0.1:8080`; Docker explicitly binds `0.0.0.0`). |
| `MCP_HTTP_PATH` | URL path for the MCP endpoint (default `/mcp`).                            |
| `MCP_ALLOWED_ORIGINS` | Optional comma-separated list of exact trusted browser origins.     |

### Connect a client to the remote endpoint

Hosted endpoint: `https://ism.mcp.zta.au/mcp`

```jsonc
// VS Code .vscode/mcp.json
{
  "servers": {
    "ism": {
      "type": "http",
      "url": "https://ism.mcp.zta.au/mcp",
    },
  },
}
```
