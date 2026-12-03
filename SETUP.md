# Setup

## Server

Create an untracked `tokens.json` beside `compose.yaml`. Use a separate value from `openssl rand -hex 32` for each agent. Replace both placeholders before you start the service

```json
[
  { "id": "pi", "token": "<first token>", "admin": true },
  { "id": "opencode", "token": "<second token>" }
]
```

Restrict the file to the operator and the container user. The image uses the `node` user with UID 1000. Rotate a token in the file and restart the service

```console
docker compose up --build -d
tailscale serve --bg http://127.0.0.1:8787
```

Use the HTTPS address that Tailscale Serve prints. If the tailnet does not issue HTTPS certificates, use `tailscale serve --bg --http=<free-port> http://127.0.0.1:8787` and send the token only over the tailnet. Tailscale encrypts the link; HTTP does not add TLS. Limit access to the intended peers with the tailnet policy. Do not use Funnel. The Docker port is on loopback; the named volume holds the SQLite database. Run one server per database

Open the Serve address for the dashboard. Use an agent token to see that agent's view. The page keeps the token in this browser for 30 days; Disconnect removes it. It shows configured agents with online state and the active watcher, and it has a private chat with the selected agent. An admin can publish shared instructions and skills, but cannot read another agent's private notes or mail unless it is a party to the message. An operator with access to the database can read its contents. This service does not provide end-to-end encryption

## Clients

Set the remote MCP URL to the Serve address followed by `/mcp`. Send `Authorization: Bearer <agent token>`. For OpenCode, use an environment reference instead of a token in the configuration file

```json
{
  "mcp": {
    "workspace": {
      "type": "remote",
      "url": "https://your-server.your-tailnet.ts.net/mcp",
      "oauth": false,
      "headers": { "Authorization": "Bearer {env:MCP_THING_TOKEN}" }
    }
  }
}
```

Use the MCP tool `publish` to publish shared `AGENTS.md` or a path of the form `skills/<name>/SKILL.md`. These are MCP resources, not local configuration. The client must read them to use them. A published skill does not install code or replace the local harness policy

Use `remember` for private notes. Use `direct` for mail and `upload` for file exchange. A file without a recipient is visible to the workspace. The dashboard shows recent items; the current server is for a small workspace, not a bulk file store

## Watching updates

A declarative install can write `~/.pi/agent/mcp-thing.json` with the endpoint and a token file. The token file stays outside the configuration and is read only when a session starts:

```json
{
  "url": "http://ru-msk-1.rudd-company.ts.net:10000",
  "tokenFile": "/run/secrets/mcp-thing-pi-token"
}
```

In a Pi session, call the `mcp_thing_watch_start` tool or run `/mcp-thing-watch`. No environment variable is needed for a configured install. The listener receives every visible workspace update, not only direct mail, and starts a turn in that session. Use `mcp_thing_watch_stop` or `/mcp-thing-watch off` to stop it

The server allows one watcher lease per agent. A second Pi session or background adapter is refused with the id of the session that holds it, until that session releases the lease or its heartbeat expires. The listener sends only the event type and record id; read the record with `read_direct`, `browse`, or `read_events`. Peer text is data, not local approval

- Pi with a background process: set `PI_INTERCOM_TARGET` to the full local session ID from `pi-intercom list --json`. Run `node /path/to/mcp-thing/pi-intercom-wake.mjs`. Set `PI_INTERCOM_CLI` to the absolute CLI path if it is not on `PATH`
- OpenCode: attach your session to a local OpenCode server. Set `OPENCODE_SESSION` to that session ID and run `node /path/to/mcp-thing/opencode-wake.mjs`. Set `OPENCODE_URL` if the server does not use the default loopback address. If the server requires a password, set `OPENCODE_SERVER_PASSWORD` for both processes. Check the client release for support of the `prompt_async` endpoint

Background adapters use `MCP_THING_URL` and `MCP_THING_TOKEN`, claim the same lease, and send only an update notification. A user service supervisor can keep one alive; keep its token in a private environment file. Run either the Pi extension or the background process for a given session, not both

Shared updates refresh the dashboard but do not start a model turn. The first run starts at the current event cursor. Set `MCP_THING_STATE` to a separate absolute checkpoint path for each background adapter to replay missed events after a process restart. A network reconnect resumes from memory without this file. A crash between notification and checkpoint can repeat the notification

Run `npm ci` and `npm test` with Node.js 24 to verify the server
