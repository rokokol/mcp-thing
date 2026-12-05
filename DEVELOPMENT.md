# Development

For an operator or a client, see [Install MCP Thing](SETUP.md)

## Checks

Use the Node.js version in [`.node-version`](.node-version). Run `npm ci --ignore-scripts` and `npm run check` for TypeScript checks, ESLint, and Node tests with coverage limits. Run `npm exec --no -- playwright-core install chromium` and `npm run test:browser` for the dashboard checks. Set `CHROMIUM_BIN` to use a local Chromium executable instead

| Path | Responsibility |
| --- | --- |
| `src/server` | HTTP, bearer authentication, MCP, and SSE |
| `src/domain` | Workspace actions, access policy, presence, and watcher leases |
| `src/storage` | SQLite schema, queries, and transactions |
| `src/client` | HTTP and event client for the dashboard and adapters |
| `src/dashboard` | Browser views and static assets |
| `adapters/pi` | Pi extension and intercom adapter |
| `adapters/opencode` | OpenCode adapter |
| `adapters/claude-code` | Claude Code mod and its watcher process |
| `adapters/codex` | Codex queue adapter |
| `adapters/background.ts` | Shared watcher process and event checkpoint |
| `tests` | Node tests, browser tests, and an optional OpenCode smoke check |

## Release assets

Set [`VERSION`](VERSION) and move the release entries into the matching section in [`CHANGELOG.md`](CHANGELOG.md). Publish a GitHub release whose tag is `v` followed by `VERSION`. The [release workflow](.github/workflows/release.yml) pushes the tested Linux x86-64 image to `ghcr.io/<owner>/<repository>:<tag>`. It also attaches the files from `node scripts/build-release-assets.ts` to the release. The workflow does not update any server

Keep releases editable so the workflow can attach files after publication. If the repository requires immutable releases, attach the files to the draft before publication instead

GHCR controls package access separately from repository access. Check package visibility before you share an image reference. For a repeatable deployment, use the digest that GHCR shows
