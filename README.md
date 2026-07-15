# Mux Session Manager - GNOME Extension

A GNOME Shell extension that shows active [tmux](https://github.com/tmux/tmux) or [Zellij](https://zellij.dev/) sessions in the top bar. Click a session to focus its [Ghostty](https://ghostty.org/) window or spawn a new one.

The extension picks a multiplexer automatically at enable time: if tmux is installed it uses tmux, otherwise it falls back to Zellij. The panel icon shows which one is active (T or Z).

## Agent status (tmux only)

Each session in the dropdown shows what an AI coding agent (Claude Code, Codex, etc.) inside it is up to:

- A pulsing `✻` spinner while the agent is generating, so working rows stay the same width as the rest. Detected by capturing the pane and looking for the "esc to interrupt" status line both CLIs display while running.
- `🔔` when a session needs attention: either its tmux bell/activity flag is set, or an agent that was working has stopped (finished, or is sitting on a permission prompt). Cleared when you open the session from the menu or focus its window.

The panel button summarizes this at a glance: `T 3 ✻ 🔔` means 3 sessions, at least one agent working, at least one session needing attention. The label turns orange while anything wants attention.

Sessions needing attention sort to the top of the menu, working ones next.

For bell-based notifications to work, the agent has to actually ring the terminal bell. In Claude Code run `/config` and set notifications to `terminal_bell` (tmux's `monitor-bell` is on by default, so nothing else is needed).

## Requirements

- GNOME Shell 45+
- tmux or Zellij
- Ghostty

## Build & Install

```bash
bun install
bun run install-extension
```

## Notes for tmux users

Window focusing works by matching the session name in the terminal title. For best results, enable title setting in `~/.tmux.conf`:

```
set -g set-titles on
set -g set-titles-string "#S"
```

Without it, clicking a session that is already open in a window spawns a second attached client instead of focusing the existing window.

## License

MIT
