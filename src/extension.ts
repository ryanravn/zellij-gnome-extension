import Clutter from "gi://Clutter";
import GLib from "gi://GLib";
import Gio from "gi://Gio";
import Meta from "gi://Meta";
import St from "gi://St";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import * as PanelMenu from "resource:///org/gnome/shell/ui/panelMenu.js";
import * as PopupMenu from "resource:///org/gnome/shell/ui/popupMenu.js";
import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";

interface ZellijSession {
    name: string;
    attached: boolean;
    exited: boolean;
}

const POLL_INTERVAL_SECONDS = 3;
const HOME = GLib.get_home_dir();
const ZELLIJ_BIN = `${HOME}/.cargo/bin/zellij`;

export default class ZellijSessionManagerExtension extends Extension {
    private _indicator: InstanceType<typeof PanelMenu.Button> | null = null;
    private _pollTimerId: number | null = null;
    private _sessions: ZellijSession[] = [];
    private _label: St.Label | null = null;

    enable(): void {
        this._indicator = new PanelMenu.Button(0.0, "Zellij Session Manager", false);

        const box = new St.BoxLayout({ style_class: "panel-status-menu-box" });

        const icon = new St.Label({
            text: "Z",
            y_align: Clutter.ActorAlign.CENTER,
            style_class: "zellij-panel-icon",
        });
        box.add_child(icon);

        this._label = new St.Label({
            text: "",
            y_align: Clutter.ActorAlign.CENTER,
            style_class: "zellij-panel-label",
        });
        box.add_child(this._label);

        this._indicator.add_child(box);

        // Add initial placeholder
        this._indicator.menu.addMenuItem(
            new PopupMenu.PopupMenuItem("Loading…", { reactive: false }),
        );

        // Rebuild menu on open
        this._indicator.menu.connect("open-state-changed", (_menu: any, isOpen: boolean) => {
            if (isOpen) {
                this._rebuildMenu();
            }
        });

        Main.panel.addToStatusArea("zellij-session-manager", this._indicator);

        // Start polling
        this._pollSessions();
        this._pollTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, POLL_INTERVAL_SECONDS, () => {
            this._pollSessions();
            return GLib.SOURCE_CONTINUE;
        });
    }

    disable(): void {
        if (this._pollTimerId !== null) {
            GLib.source_remove(this._pollTimerId);
            this._pollTimerId = null;
        }

        this._indicator?.destroy();
        this._indicator = null;
        this._label = null;
        this._sessions = [];
    }

    private _pollSessions(): void {
        try {
            const proc = Gio.Subprocess.new(
                [ZELLIJ_BIN, "list-sessions", "--no-formatting"],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
            );

            proc.communicate_utf8_async(null, null, (_proc, result) => {
                try {
                    const [ok, stdout] = proc.communicate_utf8_finish(result);
                    if (ok && stdout) {
                        this._sessions = this._parseSessionOutput(stdout);
                    } else {
                        this._sessions = [];
                    }
                } catch {
                    this._sessions = [];
                }
                this._updateLabel();
            });
        } catch {
            this._sessions = [];
            this._updateLabel();
        }
    }

    private _parseSessionOutput(output: string): ZellijSession[] {
        const sessions: ZellijSession[] = [];
        for (const line of output.trim().split("\n")) {
            if (!line.trim()) continue;
            const exited = line.includes("EXITED");
            if (exited) continue; // skip dead sessions
            const attached = line.includes("(ATTACH");
            const name = line.split(/\s+\[/)[0]!.split(/\s+\(/)[0]!.trim();
            if (name) {
                sessions.push({ name, attached, exited });
            }
        }
        return sessions;
    }

    private _updateLabel(): void {
        if (!this._label) return;
        const count = this._sessions.length;
        this._label.set_text(count > 0 ? ` ${count}` : "");
    }

    private _rebuildMenu(): void {
        if (!this._indicator) return;
        this._indicator.menu.removeAll();

        if (this._sessions.length === 0) {
            this._indicator.menu.addMenuItem(new PopupMenu.PopupMenuItem("No sessions", { reactive: false }));
            return;
        }

        for (const session of this._sessions) {
            const dot = session.attached ? "\u25CF" : "\u25CB";
            const label = `${dot}  ${session.name}`;
            const item = new PopupMenu.PopupMenuItem(label);
            item.connect("activate", () => {
                this._activateSession(session.name);
            });
            this._indicator.menu.addMenuItem(item);
        }

        // Separator + refresh
        this._indicator.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const refreshItem = new PopupMenu.PopupMenuItem("\u27F3  Refresh");
        refreshItem.connect("activate", () => {
            this._pollSessions();
        });
        this._indicator.menu.addMenuItem(refreshItem);
    }

    private _activateSession(sessionName: string): void {
        log(`[ZellijExt] activateSession: "${sessionName}"`);

        // Try to find an existing Ghostty window attached to this session
        const matchingWindow = this._findGhosttyWindow(sessionName);

        if (matchingWindow) {
            log(`[ZellijExt] Found matching window, activating`);
            Main.activateWindow(matchingWindow);
        } else {
            log(`[ZellijExt] No matching window, launching ghostty`);
            // Spawn a new Ghostty terminal attached to the session
            try {
                const proc = Gio.Subprocess.new(
                    ["ghostty", "-e", ZELLIJ_BIN, "attach", sessionName],
                    Gio.SubprocessFlags.NONE,
                );
                log(`[ZellijExt] Subprocess spawned, pid: ${proc.get_identifier()}`);
            } catch (e) {
                log(`[ZellijExt] Failed to launch: ${e}`);
                Main.notifyError(
                    "Zellij Session Manager",
                    `Failed to launch Ghostty: ${e}`,
                );
            }
        }
    }

    private _findGhosttyWindow(sessionName: string): Meta.Window | null {
        const windows = global.get_window_actors();
        let bestMatch: Meta.Window | null = null;
        let bestTimestamp = 0;

        for (const actor of windows) {
            const win = actor.get_meta_window();
            if (!win) continue;

            const wmClass = win.get_wm_class();
            if (!wmClass || !wmClass.toLowerCase().includes("ghostty")) continue;

            const title = win.get_title();
            if (!title) continue;

            // Zellij sets the title to include the session name
            // Common patterns: "Zellij (session-name)" or just the session name
            if (title.includes(sessionName)) {
                const timestamp = win.get_user_time();
                if (!bestMatch || timestamp > bestTimestamp) {
                    bestMatch = win;
                    bestTimestamp = timestamp;
                }
            }
        }

        return bestMatch;
    }
}
