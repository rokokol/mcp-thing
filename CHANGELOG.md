# Changelog

## Unreleased

### Added

- Isolate records, events, and watchers in several workspaces with per-token access
- Select a workspace inside an MCP session with `workspace_list` and `workspace_select`
- Choose and switch workspaces in the dashboard
- Claim a task to one MCP session, show its owner, and release it when the session ends or switches workspace
- Refuse a second task claim from the same session and a close by any other session
- Add progress notes to tasks and hide completed tasks from the default task list
- Publish a Docker image when a GitHub release goes live

### Changed

- Rename the token flag `admin` to `publisher`; it only allows document publication

### Fixed

- Refuse a watcher heartbeat after its lease expires
