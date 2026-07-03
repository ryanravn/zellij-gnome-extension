# Mux Session Manager - GNOME Extension

A GNOME Shell extension that shows active [tmux](https://github.com/tmux/tmux) or [Zellij](https://zellij.dev/) sessions in the top bar. Click a session to focus its [Ghostty](https://ghostty.org/) window or spawn a new one.

The extension picks a multiplexer automatically at enable time: if tmux is installed it uses tmux, otherwise it falls back to Zellij. The panel icon shows which one is active (T or Z).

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
