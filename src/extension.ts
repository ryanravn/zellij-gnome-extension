import Clutter from "gi://Clutter";
import GLib from "gi://GLib";
import Gio from "gi://Gio";
import Meta from "gi://Meta";
import St from "gi://St";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import * as PanelMenu from "resource:///org/gnome/shell/ui/panelMenu.js";
import * as PopupMenu from "resource:///org/gnome/shell/ui/popupMenu.js";
import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";

interface MuxSession {
    name: string;
    attached: boolean;
}

interface MuxClient {
    tty: string;
    activity: number;
    session: string;
}

interface Multiplexer {
    /** Human-readable name, e.g. "tmux" */
    name: string;
    /** Single-character panel icon */
    icon: string;
    /** Command to list sessions */
    listCommand(): string[];
    /** Parse the stdout of listCommand into sessions */
    parseSessions(stdout: string): MuxSession[];
    /** Command to attach to a session (run inside a terminal) */
    attachCommand(sessionName: string): string[];
    /** Command to list attached clients, if the multiplexer supports it */
    listClientsCommand?(): string[];
    /** Parse the stdout of listClientsCommand */
    parseClients?(stdout: string): MuxClient[];
    /** Command to make an existing client display a different session */
    switchClientCommand?(clientTty: string, sessionName: string): string[];
}

const POLL_INTERVAL_SECONDS = 3;
const HOME = GLib.get_home_dir();

class TmuxMultiplexer implements Multiplexer {
    name = "tmux";
    icon = "T";

    constructor(private bin: string) {}

    listCommand(): string[] {
        return [this.bin, "list-sessions", "-F", "#{session_name}\t#{session_attached}"];
    }

    parseSessions(stdout: string): MuxSession[] {
        const sessions: MuxSession[] = [];
        for (const line of stdout.trim().split("\n")) {
            if (!line.trim()) continue;
            const [name, attachedCount] = line.split("\t");
            if (name) {
                sessions.push({
                    name: name.trim(),
                    attached: parseInt(attachedCount ?? "0", 10) > 0,
                });
            }
        }
        return sessions;
    }

    attachCommand(sessionName: string): string[] {
        return [this.bin, "attach-session", "-t", sessionName];
    }

    listClientsCommand(): string[] {
        return [this.bin, "list-clients", "-F", "#{client_activity}\t#{client_tty}\t#{session_name}"];
    }

    parseClients(stdout: string): MuxClient[] {
        const clients: MuxClient[] = [];
        for (const line of stdout.trim().split("\n")) {
            if (!line.trim()) continue;
            const [activity, tty, session] = line.split("\t");
            if (tty) {
                clients.push({
                    tty,
                    activity: parseInt(activity ?? "0", 10),
                    session: session ?? "",
                });
            }
        }
        return clients;
    }

    switchClientCommand(clientTty: string, sessionName: string): string[] {
        return [this.bin, "switch-client", "-c", clientTty, "-t", sessionName];
    }
}

class ZellijMultiplexer implements Multiplexer {
    name = "zellij";
    icon = "Z";

    constructor(private bin: string) {}

    listCommand(): string[] {
        return [this.bin, "list-sessions", "--no-formatting"];
    }

    parseSessions(stdout: string): MuxSession[] {
        const sessions: MuxSession[] = [];
        for (const line of stdout.trim().split("\n")) {
            if (!line.trim()) continue;
            if (line.includes("EXITED")) continue; // skip dead sessions
            const attached = line.includes("(ATTACH");
            const name = line.split(/\s+\[/)[0]!.split(/\s+\(/)[0]!.trim();
            if (name) {
                sessions.push({ name, attached });
            }
        }
        return sessions;
    }

    attachCommand(sessionName: string): string[] {
        return [this.bin, "attach", sessionName];
    }
}

/**
 * Detect which multiplexer to use. tmux takes priority; zellij is the
 * fallback. Returns null if neither is installed.
 */
function detectMultiplexer(): Multiplexer | null {
    const tmuxBin = GLib.find_program_in_path("tmux");
    if (tmuxBin) return new TmuxMultiplexer(tmuxBin);

    const zellijBin =
        GLib.find_program_in_path("zellij") ??
        (GLib.file_test(`${HOME}/.cargo/bin/zellij`, GLib.FileTest.IS_EXECUTABLE)
            ? `${HOME}/.cargo/bin/zellij`
            : null);
    if (zellijBin) return new ZellijMultiplexer(zellijBin);

    return null;
}

export default class MuxSessionManagerExtension extends Extension {
    private _indicator: InstanceType<typeof PanelMenu.Button> | null = null;
    private _pollTimerId: number | null = null;
    private _focusTimerId: number | null = null;
    private _sessions: MuxSession[] = [];
    private _label: St.Label | null = null;
    private _mux: Multiplexer | null = null;

    override enable(): void {
        this._mux = detectMultiplexer();

        this._indicator = new PanelMenu.Button(0.0, "Mux Session Manager", false);

        const box = new St.BoxLayout({ style_class: "panel-status-menu-box" });

        const icon = new St.Label({
            text: this._mux?.icon ?? "?",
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

        const menu = this._indicator.menu as PopupMenu.PopupMenu;

        // Add initial placeholder
        menu.addMenuItem(
            new PopupMenu.PopupMenuItem("Loading…", { reactive: false }),
        );

        // Rebuild menu on open
        menu.connect("open-state-changed", (_menu, isOpen) => {
            if (isOpen) {
                this._rebuildMenu();
            }
            return undefined;
        });

        Main.panel.addToStatusArea("zellij-session-manager", this._indicator);

        // Start polling
        this._pollSessions();
        this._pollTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, POLL_INTERVAL_SECONDS, () => {
            this._pollSessions();
            return GLib.SOURCE_CONTINUE;
        });
    }

    override disable(): void {
        if (this._pollTimerId !== null) {
            GLib.source_remove(this._pollTimerId);
            this._pollTimerId = null;
        }
        if (this._focusTimerId !== null) {
            GLib.source_remove(this._focusTimerId);
            this._focusTimerId = null;
        }

        this._indicator?.destroy();
        this._indicator = null;
        this._label = null;
        this._sessions = [];
        this._mux = null;
    }

    /** Run a command, resolving with its stdout, or null on any failure. */
    private _runCommand(argv: string[]): Promise<string | null> {
        return new Promise((resolve) => {
            try {
                const proc = Gio.Subprocess.new(
                    argv,
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
                );
                proc.communicate_utf8_async(null, null, (_proc, result) => {
                    try {
                        const [ok, stdout] = proc.communicate_utf8_finish(result);
                        resolve(ok && proc.get_successful() ? (stdout ?? "") : null);
                    } catch {
                        resolve(null);
                    }
                });
            } catch {
                resolve(null);
            }
        });
    }

    private _pollSessions(): void {
        const mux = this._mux;
        if (!mux) {
            this._sessions = [];
            this._updateLabel();
            return;
        }

        // A failure (e.g. tmux with no server running) means no sessions
        this._runCommand(mux.listCommand()).then((stdout) => {
            this._sessions = stdout ? mux.parseSessions(stdout) : [];
            this._updateLabel();
        });
    }

    private _updateLabel(): void {
        if (!this._label) return;
        const count = this._sessions.length;
        this._label.set_text(count > 0 ? ` ${count}` : "");
    }

    private _rebuildMenu(): void {
        if (!this._indicator) return;
        const menu = this._indicator.menu as PopupMenu.PopupMenu;
        menu.removeAll();

        if (!this._mux) {
            menu.addMenuItem(
                new PopupMenu.PopupMenuItem("Neither tmux nor zellij found", { reactive: false }),
            );
            return;
        }

        if (this._sessions.length === 0) {
            menu.addMenuItem(
                new PopupMenu.PopupMenuItem(`No ${this._mux.name} sessions`, { reactive: false }),
            );
            return;
        }

        for (const session of this._sessions) {
            const dot = session.attached ? "●" : "○";
            const label = `${dot}  ${session.name}`;
            const item = new PopupMenu.PopupMenuItem(label);
            item.connect("activate", () => {
                this._activateSession(session.name);
            });
            menu.addMenuItem(item);
        }

        // Separator + refresh
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const refreshItem = new PopupMenu.PopupMenuItem("⟳  Refresh");
        refreshItem.connect("activate", () => {
            this._pollSessions();
        });
        menu.addMenuItem(refreshItem);
    }

    private async _activateSession(sessionName: string): Promise<void> {
        const mux = this._mux;
        if (!mux) return;
        log(`[MuxExt] activateSession (${mux.name}): "${sessionName}"`);

        // 1. A window whose title names the session: just focus it
        const matchingWindow = this._findGhosttyWindow(sessionName);
        if (matchingWindow) {
            log(`[MuxExt] Found matching window, activating`);
            Main.activateWindow(matchingWindow);
            return;
        }

        // 2. An existing client (tmux): switch it to the session instead of
        //    spawning yet another terminal. GNOME cannot focus terminal tabs,
        //    so re-using a client is the closest thing to "open the existing
        //    tab".
        if (mux.listClientsCommand && mux.parseClients && mux.switchClientCommand) {
            const stdout = await this._runCommand(mux.listClientsCommand());
            const clients = stdout ? mux.parseClients(stdout) : [];
            if (clients.length > 0) {
                const target = clients.reduce((a, b) => (b.activity > a.activity ? b : a));
                log(`[MuxExt] Switching client ${target.tty} to "${sessionName}"`);
                await this._runCommand(mux.switchClientCommand(target.tty, sessionName));

                // Give the terminal a moment to update its title, then focus
                // it; fall back to the most recent terminal window
                if (this._focusTimerId !== null) {
                    GLib.source_remove(this._focusTimerId);
                }
                this._focusTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
                    this._focusTimerId = null;
                    const win =
                        this._findGhosttyWindow(sessionName) ?? this._findGhosttyWindow(null);
                    if (win) Main.activateWindow(win);
                    return GLib.SOURCE_REMOVE;
                });
                return;
            }
        }

        // 3. Nothing to re-use: spawn a new terminal attached to the session
        log(`[MuxExt] No client to re-use, launching ghostty`);
        try {
            const proc = Gio.Subprocess.new(
                ["ghostty", "-e", ...mux.attachCommand(sessionName)],
                Gio.SubprocessFlags.NONE,
            );
            log(`[MuxExt] Subprocess spawned, pid: ${proc.get_identifier()}`);
        } catch (e) {
            log(`[MuxExt] Failed to launch: ${e}`);
            Main.notifyError(
                "Mux Session Manager",
                `Failed to launch Ghostty: ${e}`,
            );
        }
    }

    /**
     * Find the most recently used Ghostty window whose title contains
     * sessionName. With sessionName null, any Ghostty window matches.
     */
    private _findGhosttyWindow(sessionName: string | null): Meta.Window | null {
        const windows = global.get_window_actors();
        let bestMatch: Meta.Window | null = null;
        let bestTimestamp = 0;

        for (const actor of windows) {
            const win = actor.get_meta_window();
            if (!win) continue;

            const wmClass = win.get_wm_class();
            if (!wmClass || !wmClass.toLowerCase().includes("ghostty")) continue;

            // Both zellij and tmux (with set-titles on) put the session
            // name in the terminal title
            if (sessionName !== null) {
                const title = win.get_title();
                if (!title || !title.includes(sessionName)) continue;
            }

            const timestamp = win.get_user_time();
            if (!bestMatch || timestamp > bestTimestamp) {
                bestMatch = win;
                bestTimestamp = timestamp;
            }
        }

        return bestMatch;
    }
}
