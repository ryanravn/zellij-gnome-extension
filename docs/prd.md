# PRD: Zellij Session Manager — GNOME Extension

## Overview

A GNOME Shell extension that displays active Zellij sessions in the top panel bar. Clicking a session either focuses an existing Ghostty terminal attached to that session or spawns a new Ghostty terminal and attaches it.

## Problem

Zellij's built-in session manager (`Ctrl+O, W`) only works from inside a running Zellij session. There is no desktop-level visibility into active sessions. Switching between Zellij sessions requires opening a terminal first, running `zellij list-sessions`, then manually attaching. This friction adds up when juggling multiple project sessions throughout the day.

## Goals

- Always-visible list of Zellij sessions in the GNOME top bar
- One-click to jump into any session (focus existing window or spawn new)
- Zero configuration required for basic usage
- Lightweight — minimal resource usage from polling

## Non-Goals

- Managing Zellij session internals (panes, tabs, layouts)
- Supporting other terminal emulators — this is a Ghostty + Zellij tool
- Replacing Zellij's built-in session manager

## User Experience

### Panel Indicator

A top bar indicator showing a Zellij icon and the count of active sessions (e.g., `Z 3`). Clicking opens a dropdown menu.

### Dropdown Menu

```
 ● bedrock         (attached)
 ● api-refactor    (attached)
 ○ data-pipeline
 ○ scratch
 ──────────────────
 + New Session
 ⟳ Refresh
 ⚙ Settings
```

- **Filled dot (●):** session has an attached client (a Ghostty window is open for it)
- **Empty dot (○):** session is running but no terminal is attached
- Session name is the primary label
- Clicking a session:
  1. If a Ghostty window is attached to that session → focus it (`activate_window`)
  2. If no Ghostty window is attached → spawn `ghostty -e zellij attach <name>` and focus it

### New Session (v1 stretch)

Clicking "+ New Session" opens a small dialog to name the session, then spawns `ghostty -e zellij -s <name>`.

### Settings (stretch)

- Poll interval (default: 3 seconds)
- Show/hide exited sessions

## Technical Design

### Stack

- **Language:** JavaScript (GJS) — standard for GNOME Shell extensions
- **GNOME Shell version target:** 45+ (current Fedora)
- **Prerequisites:** `zellij` and `ghostty` installed on the system

### Session Discovery

Poll `zellij list-sessions` on an interval (default 3s). Parse the output to get session names and states.

```
$ zellij list-sessions
bedrock (ATTACH)
api-refactor (ATTACH)
data-pipeline
scratch
```

- Lines with `(ATTACH)` have at least one connected client
- Lines without it are detached/idle

### Window Matching

To determine if a Ghostty window is already attached to a specific Zellij session:

1. **Primary:** Match on window title — Zellij sets the terminal title to include the session name (e.g., `Zellij (bedrock)`). Iterate `global.get_window_actors()` and check `meta_window.get_title()`.
2. **Fallback:** Track spawned processes internally. When the extension spawns a Ghostty process, record the PID and session name. Match windows by PID via `meta_window.get_pid()`.

### Window Focus

When a match is found, use `Main.activateWindow(metaWindow)` to raise and focus the existing Ghostty window, switching workspaces if needed.

### Spawning

When no matching window exists:

```javascript
GLib.spawn_command_line_async("ghostty -e zellij attach <session-name>");
```

### Extension Lifecycle

- **`enable()`:** Start polling timer, create panel indicator
- **`disable()`:** Stop polling timer, destroy panel indicator, clean up state
- **Polling:** `GLib.timeout_add_seconds(interval, callback)` — returns session list, rebuilds menu items

### File Structure

```
zellij-gnome-extension/
├── docs/
│   └── prd.md
├── src/
│   ├── extension.js          # Entry point (enable/disable)
│   ├── indicator.js          # Panel button + dropdown menu
│   ├── sessionManager.js     # Polls zellij, parses output
│   └── windowMatcher.js      # Finds/focuses Ghostty windows
├── metadata.json             # GNOME Shell extension metadata
├── stylesheet.css            # Minimal custom styles
└── README.md
```

### metadata.json

```json
{
    "uuid": "zellij-session-manager@local",
    "name": "Zellij Session Manager",
    "description": "Manage Zellij sessions from the GNOME top bar with Ghostty integration",
    "shell-version": ["45", "46", "47", "48"],
    "version": 1
}
```

## Edge Cases

| Scenario | Behavior |
|----------|----------|
| Zellij not installed | Show indicator with error tooltip, no dropdown items |
| Ghostty not installed | Show error — Ghostty is required |
| No active sessions | Show "No sessions" in dropdown |
| Session dies between poll and click | `zellij attach` fails — Ghostty closes, next poll removes it |
| Multiple Ghostty windows for same session | Focus the most recently used one |
| Extension enabled before Zellij is running | Works fine — first poll returns empty list |
| Session name contains spaces/special chars | Shell-escape when building commands |

## Success Criteria

- Extension installs and loads without errors on GNOME 45+
- Sessions appear within 3 seconds of being created
- Click-to-focus works across workspaces
- Click-to-spawn opens Ghostty and attaches within 1 second
- Extension disable/enable cycle is clean (no leaked timers, no orphan UI)
- CPU usage < 0.1% idle (polling overhead)

## Future Considerations (v2+)

- New session creation from the dropdown
- Show session metadata (uptime, pane count) in submenu
- Keyboard shortcut to open dropdown (e.g., `Super+Z`)
- Session creation with layout selection
- Right-click context menu: kill session, rename, resurrect
- Notification when a session exits unexpectedly
