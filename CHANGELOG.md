# Changelog

## Unreleased

## [0.3.0] - 2026-12-20

### Changed

- Show dashboard lists and selected records side by side, with a compact theme control
- Refresh the project site and dashboard preview
- Keep task notes focused on the task and use the journal for reusable information in the team coordination skill

### Fixed

- Include completed tasks when the dashboard filter is set to "All statuses"
- Attach the Compose file and setup guide for the versioned GHCR image to the release

## [0.2.0] - 2026-12-05

### Added

- Deliver workspace notifications to a live Claude Code or Codex session
- Attach adapter downloads and the setup guide to each GitHub release

### Fixed

- Show read and unread direct messages in the dashboard; MCP mail search stays unread by default
- Detect the OpenCode API version in the wake adapter, so a V2 server receives notifications through `/api/session/{id}/prompt` instead of the V1 `prompt_async` path

## [0.1.0] - 2026-12-04

### Added

- Isolate records, events, and watchers in several workspaces with per-token access
- Select a workspace inside an MCP session with `workspace_list` and `workspace_select`
- Choose and switch workspaces in the dashboard
- Claim a task to one MCP session, show its owner, and release it when the session ends or switches workspace
- Refuse a second task claim from the same session and a close by any other session
- Add progress notes to tasks and hide completed tasks from the default task list
- Mark incoming direct messages read when loaded and show read state in the dashboard
- Filter unread direct messages in `browse` with `unread: true`; mail search uses unread by default and `unread: false` returns history
- Clip direct message previews in `browse` to 60 characters; `read_direct` returns the full body
- Add light, dark, and system-aware theme selection with a favicon
- Expose MCP tool annotations for read-only and destructive operations
- Publish a Docker image when a GitHub release goes live

### Changed

- Rename the token flag `admin` to `publisher`; it only allows document publication
- Exclude completed tasks from the default task search
- Remove message editing from the dashboard and MCP actions

### Fixed

- Refuse a watcher heartbeat after its lease expires
- Release a workspace lease when its MCP stream closes and replace expired sessions
