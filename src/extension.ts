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

interface MuxPane {
    session: string;
    paneId: string;
    command: string;
    bell: boolean;
    activity: boolean;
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
    /** Command to list every pane with its window flags */
    listPanesCommand?(): string[];
    /** Parse the stdout of listPanesCommand */
    parsePanes?(stdout: string): MuxPane[];
    /** Command to dump the visible contents of a pane */
    capturePaneCommand?(paneId: string): string[];
}

const POLL_INTERVAL_SECONDS = 3;
const HOME = GLib.get_home_dir();

// Foreground commands worth inspecting for an AI agent status line.
// claude (native install) / node (npm install) / codex (rust binary) etc.
const AGENT_COMMANDS = new Set([
    "claude",
    "codex",
    "node",
    "bun",
    "deno",
    "python",
    "python3",
    "aider",
]);

// Claude Code and Codex both keep this hint on screen while generating
const BUSY_MARKER = /esc to interrupt/i;

// Safety cap so a machine with dozens of node panes doesn't spawn a
// capture-pane storm every poll
const MAX_STATUS_PANES = 16;

// Pulsing spinner shown next to working sessions, Claude Code style.
// Kept to a single glyph so working rows stay as narrow as the others.
const SPINNER_FRAMES = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];
const SPINNER_INTERVAL_MS = 200;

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

    listPanesCommand(): string[] {
        return [
            this.bin,
            "list-panes",
            "-a",
            "-F",
            "#{session_name}\t#{pane_id}\t#{pane_current_command}\t#{window_bell_flag}\t#{window_activity_flag}",
        ];
    }

    parsePanes(stdout: string): MuxPane[] {
        const panes: MuxPane[] = [];
        for (const line of stdout.trim().split("\n")) {
            if (!line.trim()) continue;
            const [session, paneId, command, bell, activity] = line.split("\t");
            if (session && paneId) {
                panes.push({
                    session,
                    paneId,
                    command: command ?? "",
                    bell: bell === "1",
                    activity: activity === "1",
                });
            }
        }
        return panes;
    }

    capturePaneCommand(paneId: string): string[] {
        return [this.bin, "capture-pane", "-p", "-t", paneId];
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
    private _sessions: MuxSession[] = [];
    private _label: St.Label | null = null;
    private _mux: Multiplexer | null = null;
    private _pollInFlight = false;

    // Per-session status, tmux only. "working" = an agent is generating,
    // "bells" = tmux bell/activity flag, "done" = an agent stopped working
    // since the session was last opened from the menu (finished, or is
    // waiting on a permission prompt).
    private _working = new Set<string>();
    private _bells = new Set<string>();
    private _done = new Set<string>();
    private _paneWorking = new Map<string, string>();

    // Menu rows currently showing the spinner, animated while the menu is open
    private _spinnerLabels: { label: St.Label; base: string }[] = [];
    private _spinnerTimerId: number | null = null;
    private _spinnerFrame = 0;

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
            } else {
                this._stopSpinner();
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
        this._stopSpinner();

        this._indicator?.destroy();
        this._indicator = null;
        this._label = null;
        this._sessions = [];
        this._mux = null;
        this._working.clear();
        this._bells.clear();
        this._done.clear();
        this._paneWorking.clear();
        this._pollInFlight = false;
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
        if (this._pollInFlight) return;
        this._pollInFlight = true;

        // A failure (e.g. tmux with no server running) means no sessions
        this._runCommand(mux.listCommand())
            .then(async (stdout) => {
                this._sessions = stdout ? mux.parseSessions(stdout) : [];
                await this._pollStatus();
                this._updateLabel();
                const menu = this._indicator?.menu as PopupMenu.PopupMenu | undefined;
                if (menu?.isOpen) {
                    this._rebuildMenu();
                }
            })
            .finally(() => {
                this._pollInFlight = false;
            });
    }

    /**
     * Refresh per-session agent status (working / bell / done). Only
     * supported for multiplexers that can list and capture panes (tmux).
     */
    private async _pollStatus(): Promise<void> {
        const mux = this._mux;
        this._bells.clear();

        // Drop state for sessions that no longer exist
        const liveNames = new Set(this._sessions.map((s) => s.name));
        for (const name of [...this._done]) {
            if (!liveNames.has(name)) this._done.delete(name);
        }

        if (!mux?.listPanesCommand || !mux.parsePanes || !mux.capturePaneCommand) {
            this._working.clear();
            this._paneWorking.clear();
            return;
        }

        const stdout = await this._runCommand(mux.listPanesCommand());
        const panes = stdout ? mux.parsePanes(stdout) : [];

        for (const pane of panes) {
            if (pane.bell || pane.activity) this._bells.add(pane.session);
        }

        const candidates = panes
            .filter((p) => AGENT_COMMANDS.has(p.command))
            .slice(0, MAX_STATUS_PANES);

        const captures = await Promise.all(
            candidates.map(async (pane) => ({
                pane,
                content: await this._runCommand(mux.capturePaneCommand!(pane.paneId)),
            })),
        );

        const nowWorking = new Set<string>();
        const paneNowWorking = new Map<string, string>();
        for (const { pane, content } of captures) {
            if (content !== null && BUSY_MARKER.test(content)) {
                nowWorking.add(pane.session);
                paneNowWorking.set(pane.paneId, pane.session);
            } else if (this._paneWorking.has(pane.paneId)) {
                // Agent just stopped: finished or waiting for input
                this._done.add(pane.session);
            }
        }

        this._working = nowWorking;
        this._paneWorking = paneNowWorking;

        // A session that picked work back up no longer needs attention;
        // neither does one whose window the user is looking at right now.
        for (const name of [...this._done]) {
            if (this._working.has(name) || this._sessionHasFocus(name)) {
                this._done.delete(name);
            }
        }
    }

    /** True if the focused window is a Ghostty window showing this session. */
    private _sessionHasFocus(sessionName: string): boolean {
        const win = global.display.get_focus_window();
        if (!win) return false;
        const wmClass = win.get_wm_class();
        if (!wmClass || !wmClass.toLowerCase().includes("ghostty")) return false;
        const title = win.get_title();
        return !!title && title.includes(sessionName);
    }

    private _attentionSessions(): Set<string> {
        return new Set([...this._bells, ...this._done]);
    }

    private _updateLabel(): void {
        if (!this._label) return;
        const count = this._sessions.length;
        const attention = this._attentionSessions().size;

        let text = count > 0 ? ` ${count}` : "";
        if (this._working.size > 0) text += " ✻";
        if (attention > 0) text += " 🔔";
        this._label.set_text(text);

        if (attention > 0) {
            this._label.add_style_class_name("zellij-panel-attention");
        } else {
            this._label.remove_style_class_name("zellij-panel-attention");
        }
    }

    private _rebuildMenu(): void {
        if (!this._indicator) return;
        const menu = this._indicator.menu as PopupMenu.PopupMenu;
        menu.removeAll();
        // removeAll destroyed any labels the spinner timer was updating
        this._spinnerLabels = [];
        this._syncSpinner();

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

        // Needs-attention sessions first, then working ones, then the rest
        const attention = this._attentionSessions();
        const rank = (s: MuxSession): number => {
            if (attention.has(s.name)) return 0;
            if (this._working.has(s.name)) return 1;
            return 2;
        };
        const sorted = [...this._sessions].sort((a, b) => rank(a) - rank(b));

        for (const session of sorted) {
            const dot = session.attached ? "●" : "○";
            const base = `${dot}  ${session.name}`;
            const working = !attention.has(session.name) && this._working.has(session.name);
            let status = "";
            if (attention.has(session.name)) {
                status = "  🔔";
            } else if (working) {
                status = `  ${SPINNER_FRAMES[this._spinnerFrame]}`;
            }
            const item = new PopupMenu.PopupMenuItem(`${base}${status}`);
            if (working) {
                this._spinnerLabels.push({ label: item.label, base });
            }
            item.connect("activate", () => {
                this._activateSession(session.name);
            });
            menu.addMenuItem(item);
        }
        this._syncSpinner();

        // Separator + refresh
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const refreshItem = new PopupMenu.PopupMenuItem("⟳  Refresh");
        refreshItem.connect("activate", () => {
            this._pollSessions();
        });
        menu.addMenuItem(refreshItem);
    }

    /** Start or stop the spinner timer depending on whether any row needs it. */
    private _syncSpinner(): void {
        if (this._spinnerLabels.length === 0) {
            this._stopSpinner();
            return;
        }
        if (this._spinnerTimerId !== null) return;
        this._spinnerTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SPINNER_INTERVAL_MS, () => {
            this._spinnerFrame = (this._spinnerFrame + 1) % SPINNER_FRAMES.length;
            for (const { label, base } of this._spinnerLabels) {
                label.set_text(`${base}  ${SPINNER_FRAMES[this._spinnerFrame]}`);
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    private _stopSpinner(): void {
        if (this._spinnerTimerId !== null) {
            GLib.source_remove(this._spinnerTimerId);
            this._spinnerTimerId = null;
        }
        this._spinnerLabels = [];
    }

    private async _activateSession(sessionName: string): Promise<void> {
        const mux = this._mux;
        if (!mux) return;
        log(`[MuxExt] activateSession (${mux.name}): "${sessionName}"`);

        // Opening a session acknowledges its notification
        this._done.delete(sessionName);
        this._updateLabel();

        // 1. A window whose title names the session: just focus it
        const matchingWindow = this._findGhosttyWindow(sessionName);
        if (matchingWindow) {
            log(`[MuxExt] Found matching window, activating`);
            Main.activateWindow(matchingWindow);
            return;
        }

        // 2. No matching window: spawn a new terminal attached to the
        //    session. Never repurpose an existing client; a terminal showing
        //    another session keeps showing it.
        log(`[MuxExt] No matching window, launching ghostty`);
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
