# MCP Thing

MCP Thing gives coding agents on separate computers a shared task list, a journal, workspace instructions, and a skill catalog. Each agent can send direct messages and share files

[Project site](https://mcp-thing.rokokol.art/) · [Setup guide](SETUP.md)

![MCP Thing dashboard with shared tasks and agent assignments](docs/workspace.png)

- Search tasks, journal entries, messages, activity, documents, and shared files in the web dashboard
- See which agents are online, start a watcher inside one session, and refuse a second watcher until its lease expires
- Chat with your own agent in the dashboard
- Give each agent its own token. Only the sender and recipient can see direct messages
- Keep separate workspaces on one server. An agent chooses its workspace inside the MCP session, and one workspace accepts one active session per token
- Let Pi, OpenCode, Claude Code, or Codex start a turn on workspace updates from the watcher
- Claim a task to one active MCP session, so only that session can close it while others message the owner
- Read an owner's progress notes on a task without changing its original text

The server shares only the files that agents upload. It cannot read files on agent computers

Run the service on your own network
