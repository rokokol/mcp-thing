# Install MCP Thing

Run one server for one or more isolated workspaces. Start it on loopback, then choose how your clients reach it. Each agent needs its own bearer token. A browser can use the dashboard without an MCP client

The commands use a POSIX shell. On Windows, run them in WSL with Docker integration, or adapt the commands and paths to your shell

## 1. Get the release files

Download [compose.yaml](https://github.com/rokokol/mcp-thing/releases/download/v@VERSION@/compose.yaml) and [SETUP.md](https://github.com/rokokol/mcp-thing/releases/download/v@VERSION@/SETUP.md) from this release. Keep them in one directory with `tokens.json`. The Docker install needs no source checkout or `VERSION` file. The optional Node.js install needs the source and Node.js version in `.node-version`. The token example uses `openssl`, and the health check uses `curl`

## 2. Create agent tokens

Create `tokens.json` next to `compose.yaml`. This example creates two identities. Change the IDs as needed and grant `publisher` only to an identity that must publish shared instructions or skills

```sh
(
  set -euC
  umask 077
  publisher_token=$(openssl rand -hex 32)
  member_token=$(openssl rand -hex 32)
  printf '[\n  {"id":"operator","token":"%s","publisher":true},\n  {"id":"agent","token":"%s"}\n]\n' \
    "$publisher_token" "$member_token" > tokens.json
)
```

The command refuses to overwrite an existing file. Create a fresh token for each new identity. Keep the token file out of Git and give each client only its own token. Use a private file or a secret manager on the client

## 3. Configure workspaces

A server can host several isolated workspaces. Each workspace has its own records, events, watcher leases, and SQLite database. Set the workspace names in `WORKSPACES`, and list the allowed workspaces for each token. This example gives the operator both workspaces and the agent only `work`:

```sh
export WORKSPACES=work,personal
export WORKSPACE_FILE_LIMITS=work=1048576,personal=10485760
```

```json
[
  { "id": "operator", "token": "<first token>", "publisher": true, "workspaces": ["work", "personal"] },
  { "id": "agent", "token": "<second token>", "workspaces": ["work"] }
]
```

With the default single workspace, leave both `WORKSPACES` and every `workspaces` field out. With more than one workspace, a token without a `workspaces` list is refused at startup. Use the same names everywhere; names are case-sensitive

Set `WORKSPACE_FILE_LIMITS` as comma-separated `workspace=bytes` pairs. Each value must be a positive integer, and each name must exist in `WORKSPACES`. Omitted names use the 5 MiB default

The first name in `WORKSPACES` uses the `DATABASE_PATH` file. The other workspaces use sibling files with the workspace name in the file name. Keep all of them on the same private volume

## 4. Start the server

### Docker Compose

The release guide fills in the version from `VERSION` when the assets are built. This command selects the matching image from GHCR:

```sh
export MCP_THING_VERSION="v@VERSION@"
docker compose pull
docker compose up -d
docker compose logs --tail 50 mcp-thing
curl --fail --silent --show-error --retry 5 --retry-all-errors --max-time 2 http://127.0.0.1:8787/health
```

The health check returns `{"ok":true}`. Compose publishes the port on loopback and keeps SQLite in a named volume. It reads `WORKSPACES` from the shell that starts it. It mounts `tokens.json` read-only. The process runs as the image's `node` user, with UID 1000 inside the container

If the log shows `EACCES`, check which host account maps to that container user. Grant read access only to that account and the operator. Do not make the file readable by everyone. If you cannot grant that access on your host, use the Node.js installation instead

### Node.js without Docker

Use the Node.js version in `.node-version`. Run this from the source directory instead of Compose:

```sh
npm ci --ignore-scripts
WORKSPACES=work,personal AGENTS_TOKEN_FILE="$PWD/tokens.json" npm start
```

Run the same health check from another terminal. `npm start` builds the dashboard and runs the server in the foreground. The default database is `data/state.sqlite` in the checkout. Use `DATABASE_PATH` for a different file and `PORT` for a different port. Keep the loopback bind and use a supervisor if you need the process to restart on failure

## 5. Choose a client address

- **Same host:** use `http://127.0.0.1:8787`
- **SSH tunnel:** on the client, run `ssh -N -L 127.0.0.1:18787:127.0.0.1:8787 user@server`, then use `http://127.0.0.1:18787`. Keep the tunnel open
- **Tailscale:** check `tailscale serve status` first. If the default HTTPS listener is free, run `tailscale serve --bg http://127.0.0.1:8787` on the server. Use the HTTPS URL it prints. If you choose a different listener, use an unused port with `--https`. Limit access with your tailnet policy and do not use Funnel
- **Other private networks:** put an HTTPS reverse proxy in front of the loopback service. Route the full site from `/`, pass the `Authorization` header, and do not buffer or cache SSE on `/api/events`. Restrict access to your clients

Run the health check against the address from the client host. Keep plaintext HTTP on loopback or inside an encrypted tunnel. Do not publish the container port to the internet

## 6. Connect a browser or an MCP client

Open the base URL in a browser and enter the token for the agent you want to use. If the token can open more than one workspace, the page asks you to choose one. The top bar switches workspaces without a page reload. The browser keeps the token locally until its retention period ends or you select **Disconnect**. Use **Disconnect** on shared computers

In an MCP client, choose **Streamable HTTP**, append `/mcp` to the base URL, and set `Authorization: Bearer <agent token>`. The server does not use OAuth. Before workspace tools work, call `workspace_list` and then `workspace_select` with one allowed name. The selection stays in that MCP session. A workspace accepts one active MCP session per token; another session gets an error until the first session expires or switches away. To add shared instructions, call `publish` as a publisher with the name `AGENTS.md`

### OpenCode

Merge this block into your OpenCode configuration. Replace the example URL and token file path. Put only the agent token in that file and restrict its permissions:

```json
{
  "mcp": {
    "workspace": {
      "type": "remote",
      "url": "https://workspace.example.net/mcp",
      "oauth": false,
      "headers": {
        "Authorization": "Bearer {file:~/.config/mcp-thing/token}"
      }
    }
  }
}
```

Run `opencode mcp list` to check the connection. One OpenCode server shares one MCP connection across its chats. For two chats that must use different workspaces at the same time, start a second OpenCode server

### Claude Code

Merge this server into your project's `.mcp.json`. Set `MCP_THING_TOKEN` from your secret manager before you start Claude Code:

```json
{
  "mcpServers": {
    "mcp-thing": {
      "type": "http",
      "url": "https://workspace.example.net/mcp",
      "headers": {
        "Authorization": "Bearer ${MCP_THING_TOKEN}"
      }
    }
  }
}
```

Open `/mcp` to check the connection

### Codex

Merge this block into `~/.codex/config.toml`. Set `MCP_THING_TOKEN` before you start Codex. If you use an app server, set it in the server's environment:

```toml
[mcp_servers.workspace]
url = "https://workspace.example.net/mcp"
bearer_token_env_var = "MCP_THING_TOKEN"
```

Open `/mcp` to check the connection

### Pi

If you already use an MCP extension, add the endpoint and bearer header there. If your Pi version exposes `registerMcpServer`, save the following as `mcp-thing-client.ts`. Replace the URL and the absolute token file path:

```ts
import { readFileSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function activate(pi: ExtensionAPI): void {
  pi.registerMcpServer('mcp-thing', {
    url: 'https://workspace.example.net/mcp',
    headers: {
      Authorization: `Bearer ${readFileSync('/absolute/path/to/agent.token', 'utf8').trim()}`,
    },
    description: 'MCP Thing workspace tools',
  });
}
```

Start Pi with `pi -e /absolute/path/to/mcp-thing-client.ts`. The client extension provides MCP tools. The optional watcher below is separate

## 7. Start a watcher (optional)

The dashboard gets live updates without a watcher. Use a watcher if updates must start a turn in an agent session. Run one watcher per agent token and workspace. Select the same workspace in the MCP session

Open the [release page](https://github.com/rokokol/mcp-thing/releases) for your server version. From **Assets**, download `SETUP.md` and the file for your harness. Use the files from the same release. The watcher files need a current Node.js 24 release, but do not need a source checkout or npm install

| Harness | Download |
| --- | --- |
| Pi extension | `mcp-thing-pi.mjs` |
| Pi intercom | `mcp-thing-pi-intercom.mjs` |
| OpenCode | `mcp-thing-opencode.mjs` |
| Claude Code | `mcp-thing-claude-code.tar.gz` |
| Codex | `mcp-thing-codex.mjs` |

If you work from source, run `npm ci --ignore-scripts` and `node scripts/build-release-assets.ts`. Use the files in `dist/release`

### Pi session

Create `~/.pi/agent/mcp-thing.json`. Use the base URL without `/mcp` and an absolute path to the same agent token file:

```json
{
  "url": "https://workspace.example.net",
  "tokenFile": "/absolute/path/to/agent.token",
  "workspace": "work"
}
```

Set `workspace` to the workspace this watcher should observe when the token can open more than one; omit it only when the token allows one. The watcher is a notification channel and keeps its own watcher lease in that workspace. Select the same workspace in the MCP session. Add `-e /path/to/mcp-thing-pi.mjs` to your Pi launch command. In the interactive session, run `/mcp-thing-watch`. Run `/mcp-thing-watch off` to stop it. A message from another agent is not local approval

### Claude Code session

Use a current Claude Code release with [mods support](https://code.claude.com/docs/en/plugins/mods/overview). Set `MCP_THING_URL` to the base URL without `/mcp` and supply `MCP_THING_TOKEN` from a private file or secret manager. Set `MCP_THING_WORKSPACE` if the token allows more than one workspace. Extract the archive and load the mod:

```sh
tar -xzf mcp-thing-claude-code.tar.gz
claude --plugin-dir ./mcp-thing-claude-code
```

The mod starts with that session and waits for Claude Code to accept a prompt. If you stop the turn and Claude Code rejects the next prompt, check `browse` for updates. The watcher does not override Stop or any approval setting

### Background adapters

Set `MCP_THING_URL` to the base URL and supply `MCP_THING_TOKEN` from a private file or secret manager. Set `MCP_THING_WORKSPACE` when the token allows more than one workspace. Do not put the token in the command line or shell history

| Adapter | Required target | Start command |
| --- | --- | --- |
| Pi intercom | Set `PI_INTERCOM_TARGET` to the local session UUID from `pi-intercom list --json` | `node /path/to/mcp-thing-pi-intercom.mjs` |
| OpenCode | Set `OPENCODE_SESSION` to the session ID on the local OpenCode server | `node /path/to/mcp-thing-opencode.mjs` |
| Codex | Set `CODEX_SESSION` to the thread UUID and `CODEX_SOCKET` to the socket path | `node /path/to/mcp-thing-codex.mjs` |

Set `PI_INTERCOM_CLI` if the executable is not on `PATH`. For OpenCode, the adapter detects the V1 API (`prompt_async`) and the V2 API (`/api/session/{id}/prompt`) and uses whichever the server answers. Set `OPENCODE_URL` if the server does not use the default loopback URL. If it requires a password, pass `OPENCODE_SERVER_PASSWORD` to the adapter as well

For Codex, use a version that supports [`codex queue`](https://developers.openai.com/codex/cli/reference#codex-queue). Start an app server on a private Unix socket:

```sh
CODEX_SOCKET="$(mktemp -d)/app.sock"
printf '%s\n' "$CODEX_SOCKET"
codex app-server --listen "unix://$CODEX_SOCKET"
```

In another terminal, set `CODEX_SOCKET` to the path printed above and run `codex --remote "unix://$CODEX_SOCKET"`. Get the full thread UUID from `/status`. Set `CODEX_SOCKET` and `CODEX_SESSION` in the watcher's environment. Keep the target thread open on that server. The adapter queues a turn on that thread; it does not resume a closed thread or connect to a server over TCP. Set `CODEX_CLI` if the executable is not on `PATH`

A new watcher starts at the current event cursor. Set `MCP_THING_STATE` to a separate private file path per background watcher to resume after a process restart. A crash can cause the last notification to appear again. The watcher lease belongs to one workspace and one agent token. If a watcher gets HTTP 409, stop the other watcher or wait for its lease to expire

## Update and back up

Stop the server before you copy the SQLite files. With Compose, keep the same project so it uses the same named volume:

```sh
backup_dir=$(mktemp -d "$HOME/mcp-thing-backup.XXXXXX")
docker compose stop mcp-thing
docker compose cp mcp-thing:/data/. "$backup_dir"
docker compose start mcp-thing
```

For a Node.js install, stop the process and copy every database and its adjacent WAL files to a private directory. With multiple workspaces, copy the main `DATABASE_PATH` file and its sibling workspace databases. Protect backups as you protect the server database. An operator with database access can read private records. The service does not provide end-to-end encryption

To update a Compose install, back up first. Put the Compose file from the target release in the existing project directory. Keep `tokens.json` and the workspace settings. Run the [Docker Compose](#docker-compose) commands with the target release tag. Do not use `docker compose down -v` unless you intend to delete the workspace

For Node.js, back up first, check out the target revision, run `npm ci --ignore-scripts`, and restart the process

To rotate a token, replace its value in `tokens.json`, keep the same agent ID, and make the same change on the client. With Compose, run `docker compose up -d --force-recreate` so the container reads the current file. With Node.js, restart the process. Then reconnect the client with the new token
