// Independent List-first decision popup for the Board's pending captain holds.
// Opened via `mod.open:fm-decisions` (Cmd+K or Command Palette). Reuses Firstmate's existing
// fm-fleet-snapshot.sh read path and the Board's safe `[Board answer]` clipboard-draft route
// without pressing Enter, merging PRs, or introducing any new storage or sync contract. Reply
// state lives only as long as the open overlay.
import { View, div } from "gpui-kit";
import { ScrollHandle, Textarea, TextareaState, h_flex, v_flex } from "gpui-base";
import {
  checking,
  closeOverlay,
  exec,
  focused,
  layout,
  props,
  run,
  settings,
  theme,
  watchFolder,
} from "herdr";
import {
  formatAnswerDraft,
  handlePopupKey,
  normalizeHome,
  pendingDecisionsFromSnapshot,
  reconcileTrackedDrafts,
  resolveHomeFromLayout,
} from "./state.js";

const DATA_FONT = "Geist Mono";
const MIN_GAP_MS = 1000;
const REFRESH_FALLBACK_MS = 30000;
const REFRESH_TIMEOUT_MS = 15000;
const FM_EXEC_TIMEOUT_MS = 12000;
const IMAGE_OR_FILE_CLIPBOARD_TYPE = /picture|PNG|TIFF|JPEG|GIF|PDF|BMP|jp2|heic|8BPS|icns|RTFD|furl|file|alias|«class fss »/i;

function koreaTime(iso) {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  return new Date(ms + 9 * 3600 * 1000).toISOString().slice(11, 19);
}

export default class FmDecisions extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.listScroll = ScrollHandle.new();
    this.detailScroll = ScrollHandle.new();

    this.homePath = normalizeHome(props()?.home) || resolveHomeFromLayout(layout());

    this.items = [];
    this.loaded = false;
    this.loading = false;
    this.lastRefresh = 0;
    this.generated = "";
    this.error = null;
    /** @type {Map<string, { error?: string, notice?: string }>} */
    this.messages = new Map();
    this.drafting = false;
    this.pasting = false;
    /** @type {{ timer: any } | null} */
    this.activeRefresh = null;
    /** @type {any[]} */
    this.watchers = [];
    this.closed = false;

    this.view = "list";
    /** @type {string | null} */
    this.selectedKey = null;
    /** @type {string | null} */
    this.cursorKey = null;

    /** @type {Map<string, { choice: string, freeText: string }>} */
    this.draftInputs = new Map();
    /** @type {Map<string, any>} */
    this.trackedDrafts = new Map();

    this.editorFocused = false;
    this.syncingInput = false;
    this.replyInput = TextareaState.new({
      placeholder: "Write your reply… (multiple lines supported)",
      rows: 3,
    });
    this.replyInput.set_auto_grow?.(3, 6);
    this.replyInput.set_soft_wrap?.(true);
    this.replyInput.on("focus", (_e, cx) => {
      this.editorFocused = true;
      cx.notify();
    });
    this.replyInput.on("blur", (_e, cx) => {
      this.editorFocused = false;
      cx.notify();
    });
    this.replyInput.on("change", (_e, cx) => {
      if (this.syncingInput || !this.selectedKey) return;
      const draft = this.ensureDraftInput(this.selectedKey);
      draft.freeText = this.replyInput.value();
      this.messages.delete(this.selectedKey);
      cx.notify();
    });

    if (checking()) return;

    this.handle.focus();
    // Match Herdr's shipped overlay pattern so keyboard focus lands reliably after overlay mount.
    cx.timer.after(600, () => {
      if (!this.closed && !this.editorFocused) this.handle.focus();
    });

    if (this.homePath) this.startLiveSync(cx);
  }

  close() {
    this.closed = true;
    this.activeRefresh?.timer?.cancel?.();
    this.activeRefresh = null;
    for (const w of this.watchers) {
      try { w?.cancel?.(); } catch {}
    }
    this.watchers = [];
    try { this.replyInput?.release?.(); } catch {}
  }

  closeSelf() {
    if (this.pasting) return;
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  ensureDraftInput(holdKey, item = null) {
    let draft = this.draftInputs.get(holdKey);
    if (!draft) {
      // No preselected preset option; when there are no preset options at all, open directly to free text.
      const hasOptions = (item?.decision?.options?.length ?? 0) > 0;
      draft = { choice: hasOptions ? "" : "free", freeText: "" };
      this.draftInputs.set(holdKey, draft);
    } else if (!draft.choice && item && !(item.decision?.options?.length > 0)) {
      draft.choice = "free";
    }
    return draft;
  }

  syncReplyInput(holdKey) {
    const draft = this.draftInputs.get(holdKey);
    this.syncingInput = true;
    try {
      this.replyInput.set_value(draft?.freeText ?? "");
    } finally {
      this.syncingInput = false;
    }
  }

  startLiveSync(cx) {
    this.refresh(cx, { force: true });
    cx.timer.every(REFRESH_FALLBACK_MS, (cx) => {
      if (!this.closed) this.refresh(cx);
    });
    if (typeof watchFolder === "function") {
      for (const dir of ["state", "data"]) {
        cx.spawn(async (cx) => {
          while (!this.closed) {
            const watch = watchFolder(`${this.homePath}/${dir}`);
            this.watchers.push(watch);
            try {
              const changed = await watch;
              if (this.closed || !changed?.length) break;
              this.refresh(cx);
            } catch {
              break;
            }
          }
        });
      }
    }
  }

  fm(script, args, opts) {
    const root = this.homePath;
    return exec("/usr/bin/env", [`FM_HOME=${root}`, `${root}/bin/${script}`, ...args], { cwd: root, ...opts });
  }

  async loadSnapshot() {
    if (!this.homePath) throw new Error("Firstmate home not configured");
    const r = await this.fm("fm-fleet-snapshot.sh", ["--json"], { timeout: FM_EXEC_TIMEOUT_MS });
    if (r.code !== 0) throw new Error(r.stderr?.trim() || `snapshot exited ${r.code}`);
    return JSON.parse(r.stdout);
  }

  refresh(cx, { force = false } = {}) {
    if (this.loading || (!force && Date.now() - this.lastRefresh < MIN_GAP_MS)) return;
    this.loading = true;
    const token = { timer: null };
    this.activeRefresh = token;
    const isCurrent = () => !this.closed && this.activeRefresh === token;

    token.timer = cx.timer.after(REFRESH_TIMEOUT_MS, (cx) => {
      if (!isCurrent()) return;
      this.activeRefresh = null;
      this.loading = false;
      this.lastRefresh = Date.now();
      this.error = "Refresh timed out";
      this.trackedDrafts = reconcileTrackedDrafts(this.trackedDrafts, null, this.error);
      cx.notify();
    });
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const snapshot = await this.loadSnapshot();
        if (!isCurrent()) return;
        if (snapshot?.schema !== "fm-fleet-snapshot.v1") {
          throw new Error(`Unknown snapshot schema ${snapshot?.schema ?? "(none)"}`);
        }
        this.items = pendingDecisionsFromSnapshot(snapshot, Date.now());
        this.generated = snapshot.generated ?? "";
        this.loaded = true;
        this.error = null;
        this.trackedDrafts = reconcileTrackedDrafts(this.trackedDrafts, snapshot, null);

        // Keep cursor on a valid row in list view without altering selectedKey on detail view.
        if (this.items.length && !this.items.some((x) => x.holdKey === this.cursorKey)) {
          this.cursorKey = this.items[0].holdKey;
        } else if (!this.items.length) {
          this.cursorKey = null;
        }
        if (this.selectedKey) {
          const activeItem = this.items.find((x) => x.holdKey === this.selectedKey) ?? null;
          if (activeItem) this.ensureDraftInput(this.selectedKey, activeItem);
        }
      } catch (e) {
        if (!isCurrent()) return;
        this.error = String(e?.message ?? e);
        this.trackedDrafts = reconcileTrackedDrafts(this.trackedDrafts, null, this.error);
      }
      if (!isCurrent()) return;
      token.timer?.cancel?.();
      this.activeRefresh = null;
      this.loading = false;
      this.lastRefresh = Date.now();
      cx.notify();
    });
  }

  openDetail(holdKey, cx) {
    const item = this.items.find((x) => x.holdKey === holdKey);
    if (!item) return;
    this.selectedKey = holdKey;
    this.cursorKey = holdKey;
    this.view = "detail";
    this.ensureDraftInput(holdKey, item);
    this.syncReplyInput(holdKey);
    this.handle.focus();
    cx.notify();
  }

  goBack(cx) {
    this.replyInput.blur();
    this.editorFocused = false;
    this.view = "list";
    this.messages.delete(this.selectedKey);
    if (this.selectedKey && this.items.some((x) => x.holdKey === this.selectedKey)) {
      this.cursorKey = this.selectedKey;
    }
    this.handle.focus();
    cx.notify();
  }

  selectChoice(holdKey, choice, cx) {
    const draft = this.ensureDraftInput(holdKey);
    draft.choice = choice;
    this.messages.delete(holdKey);
    if (choice === "free") {
      this.replyInput.focus();
    } else {
      this.replyInput.blur();
      this.editorFocused = false;
      this.handle.focus();
    }
    cx.notify();
  }

  // Resolves the verified live Firstmate terminal using the exact Board lock + hc + ps ancestry check.
  async firstmateTerminal() {
    try {
      if (!this.homePath) return null;
      const ready = await this.fm("fm-inbox.sh", ["ready"]);
      if (ready.code !== 0) return null;
      const { lock } = JSON.parse(ready.stdout);
      if (lock?.state !== "held" || lock.live_harness !== true) return null;
      const holder = lock.pid;
      if (!Number.isSafeInteger(holder) || holder <= 1) return null;
      const r = await exec("hc", ["ls", "--json"]);
      if (r.code !== 0) return null;
      const live = [];
      for (const { address, state } of JSON.parse(r.stdout).terminals ?? []) {
        if (state !== "live") continue;
        const detail = await exec("hc", ["get", address, "--json"]);
        if (detail.code !== 0) continue;
        const terminal = JSON.parse(detail.stdout);
        if (terminal.state !== "live") continue;
        if (terminal.foreground?.pid === holder) return address;
        live.push({ address, pid: terminal.pid });
      }
      const seen = new Set();
      let pid = holder;
      while (pid > 1 && !seen.has(pid)) {
        seen.add(pid);
        const parent = await exec("ps", ["-o", "ppid=", "-p", String(pid)]);
        if (parent.code !== 0 || !/^\d+$/.test(parent.stdout.trim())) return null;
        pid = Number(parent.stdout.trim());
        const terminal = live.find((x) => x.pid === pid);
        if (terminal) return terminal.address;
      }
    } catch {}
    return null;
  }

  // Reuses the Board's clipboard-preserving draft paste into Firstmate without ever sending Enter.
  // Throws when nothing was inserted; returns the cleanup error, or "", once the draft is inserted.
  async pasteToFirstmate(terminal, line, cx) {
    this.pasting = true;
    let inserted = false;
    let cleanupError = "";
    let saved = null;
    let written = false;
    let writtenCount = null;
    const clip = (script, ...args) =>
      exec("/usr/bin/env", ["LC_ALL=en_US.UTF-8", "sh", "-c", script, "decisions-clipboard", ...args]);
    const pasteboardCount = async () => {
      const r = await exec("/usr/bin/env", [
        "LC_ALL=en_US.UTF-8",
        "osascript",
        "-l",
        "JavaScript",
        "-e",
        'ObjC.import("AppKit"); $.NSPasteboard.generalPasteboard.changeCount',
      ]);
      const n = r.code === 0 ? Number(r.stdout.trim()) : NaN;
      if (!Number.isInteger(n)) throw new Error("Could not read the clipboard version");
      return n;
    };
    try {
      const count0 = await pasteboardCount();
      const info = await exec("/usr/bin/env", ["LC_ALL=en_US.UTF-8", "osascript", "-e", "clipboard info"]);
      if (info.code !== 0) throw new Error("Could not read the clipboard types");
      if ((await pasteboardCount()) !== count0) throw new Error("Clipboard changed while drafting; try again");
      const types = info.stdout.trim().split(", ").filter((x, i) => x && i % 2 === 0);
      if (types.some((x) => IMAGE_OR_FILE_CLIPBOARD_TYPE.test(x))) {
        throw new Error("Clipboard holds an image or file, so nothing was drafted. Paste it first, then try again.");
      }
      run("agent.focus", { terminal });
      await new Promise((resolve) => cx.timer.after(100, () => resolve(null)));
      if (focused()?.terminal !== terminal) throw new Error("Could not focus the Firstmate terminal");
      if ((await pasteboardCount()) !== count0) throw new Error("Clipboard changed while drafting; try again");
      const previous = await clip(
        'f=$(mktemp -t fm-decisions-clipboard) || exit 1; pbpaste > "$f" || { rm -f "$f"; exit 1; }; '
          + 'if [ "$1" = filled ] && [ ! -s "$f" ]; then rm -f "$f"; exit 3; fi; printf \'%s\' "$f"',
        types.length ? "filled" : "empty",
      );
      if (previous.code === 3) {
        throw new Error("Clipboard holds no plain text, so nothing was drafted. Paste it first, then try again.");
      }
      if (previous.code !== 0 || !previous.stdout) throw new Error("Could not save clipboard text");
      saved = previous.stdout;
      if ((await pasteboardCount()) !== count0) throw new Error("Clipboard changed while drafting; try again");
      const copied = await clip('printf \'%s\' "$1" | pbcopy', line);
      if (copied.code !== 0) throw new Error("Could not copy the reply draft");
      written = true;
      writtenCount = await pasteboardCount().catch(() => null);
      if (focused()?.terminal !== terminal) throw new Error("Firstmate terminal focus changed; try again");
      run("terminal.paste");
      inserted = true;
      await new Promise((resolve) => cx.timer.after(300, () => resolve(null)));
    } finally {
      try {
        if (saved !== null) {
          const currentCount = written ? await pasteboardCount().catch(() => null) : null;
          const changedElsewhere = writtenCount !== null && currentCount !== null && currentCount !== writtenCount;
          if (written && !changedElsewhere) {
            const restored = await clip('pbcopy < "$1"; s=$?; rm -f "$1"; exit $s', saved);
            if (restored.code !== 0) throw new Error("Could not restore clipboard text");
          } else {
            await clip('rm -f "$1"', saved);
          }
        }
      } catch (e) {
        if (!inserted) throw e;
        cleanupError = e instanceof Error ? e.message : String(e);
      } finally {
        this.pasting = false;
      }
    }
    return cleanupError;
  }

  draftReply(item, cx) {
    if (this.drafting) return;
    // Captured before the async paste so a reorder or navigation during it cannot misroute.
    const { holdKey, taskIds, members, title } = item;
    const draft = this.ensureDraftInput(holdKey, item);
    const formatted = formatAnswerDraft(taskIds, {
      choice: draft.choice,
      options: item.decision?.options ?? [],
      freeText: draft.freeText,
    });
    if (!formatted.ok) {
      this.messages.set(holdKey, { error: formatted.error });
      cx.notify();
      return;
    }

    this.drafting = true;
    this.messages.set(holdKey, { notice: "Drafting reply in Firstmate input…" });
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const terminal = await this.firstmateTerminal();
        if (this.closed) return;
        if (!terminal) {
          throw new Error("Could not find the live Firstmate terminal; nothing was drafted.");
        }
        const cleanupError = await this.pasteToFirstmate(terminal, formatted.terminalLine, cx);
        if (this.closed) return;
        this.trackedDrafts.set(holdKey, {
          holdKey,
          taskIds,
          members,
          title,
          displayReply: formatted.displayReply,
          terminalLine: formatted.terminalLine,
          multilineFlattened: formatted.multilineFlattened,
          status: "drafted",
          statusNote: "Drafted in Firstmate input — review and press Enter there to send",
          editing: false,
        });
        this.messages.set(holdKey, cleanupError
          ? { error: `Draft placed in Firstmate input (not yet recorded), but cleanup failed: ${cleanupError}` }
          : { notice: "Draft placed in Firstmate input (not yet recorded)" });
        if (this.view === "detail" && this.selectedKey === holdKey) {
          this.replyInput.blur();
          this.editorFocused = false;
          this.handle.focus();
        }
      } catch (e) {
        if (this.closed) return;
        this.messages.set(holdKey, { error: e instanceof Error ? e.message : String(e) });
      } finally {
        this.drafting = false;
        if (!this.closed) cx.notify();
      }
    });
  }

  dismissRecent(holdKey, cx) {
    this.trackedDrafts.delete(holdKey);
    cx.notify();
  }

  onKeyDown(e, cx) {
    const res = handlePopupKey(
      { view: this.view, cursorKey: this.cursorKey, selectedKey: this.selectedKey },
      e,
      this.items,
      { editorFocused: this.editorFocused },
    );
    if (res.action === "pass") return;
    cx.stop_propagation();
    if (res.action === "close") {
      this.closeSelf();
    } else if (res.action === "open-detail") {
      this.openDetail(res.key, cx);
    } else if (res.action === "move-cursor") {
      this.cursorKey = res.key;
      cx.notify();
    } else if (res.action === "back") {
      this.goBack(cx);
    } else if (res.action === "refresh") {
      this.refresh(cx, { force: true });
    }
  }

  pill(id, text, t, { color = t.muted, bg = t.surface, border = t.border, strong = false } = {}) {
    return div()
      .id(id)
      .flex_none()
      .px(6)
      .py(1)
      .rounded(4)
      .bg(bg)
      .border(1)
      .border_color(border)
      .font_family(DATA_FONT)
      .text_size(10.5)
      .when(strong, (el) => el.font_semibold())
      .text_color(color)
      .child(text);
  }

  button(id, label, t, onClick, { primary = false, disabled = false } = {}) {
    return div()
      .id(id)
      .flex_none()
      .px(10)
      .py(5)
      .rounded(6)
      .border(1)
      .border_color(primary ? t.solid : t.border)
      .bg(primary ? t.solid : t.raised)
      .text_size(12)
      .font_semibold()
      .text_color(primary ? t.solid_foreground : t.foreground)
      .when(disabled, (el) => el.opacity(0.45))
      .when(!disabled, (el) =>
        el
          .cursor_pointer()
          .role("button")
          .hover((s) => (primary ? s.opacity(0.88) : s.bg(t.hover)))
          .on_click((_e, cx) => {
            cx.stop_propagation();
            onClick(cx);
          }),
      )
      .child(label);
  }

  renderHeader(t) {
    const countText = this.loaded
      ? `${this.items.length} pending`
      : this.loading
        ? "Loading…"
        : "Pending holds";
    const metaRight = this.error
      ? this.pill("decisions-refresh-error", "Update failed", t, {
          color: t.ansi1,
          bg: t.ansi1 + "18",
          border: t.ansi1 + "55",
          strong: true,
        })
      : this.generated
        ? div()
            .id("decisions-updated")
            .font_family(DATA_FONT)
            .text_size(10.5)
            .text_color(t.dim)
            .child(`Updated ${koreaTime(this.generated)}`)
        : null;

    return h_flex()
      .id("decisions-header")
      .flex_none()
      .px(18)
      .py(10)
      .gap(12)
      .items_center()
      .justify_between()
      .bg(t.popover)
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .gap(10)
          .items_center()
          .min_w(0)
          .child(
            div()
              .id("decisions-mark")
              .flex_none()
              .w(28)
              .h(28)
              .rounded(6)
              .bg(t.selected)
              .border(1)
              .border_color(t.border)
              .flex()
              .items_center()
              .justify_center()
              .font_family(DATA_FONT)
              .text_size(13)
              .font_semibold()
              .text_color(t.foreground)
              .child("?"),
          )
          .child(
            v_flex()
              .min_w(0)
              .gap(1)
              .child(
                div()
                  .id("decisions-title")
                  .text_size(15)
                  .font_semibold()
                  .text_color(t.foreground)
                  .child("Captain's Call"),
              )
              .child(
                div()
                  .id("decisions-subtitle")
                  .font_family(DATA_FONT)
                  .text_size(11)
                  .text_color(t.dim)
                  .child(`Board captain holds · ${countText}`),
              ),
          ),
      )
      .child(
        h_flex()
          .flex_none()
          .gap(8)
          .items_center()
          .when(Boolean(metaRight), (el) => el.child(metaRight))
          .child(
            div()
              .id("decisions-refresh")
              .flex_none()
              .px(8)
              .py(4)
              .rounded(6)
              .border(1)
              .border_color(t.border)
              .bg(t.surface)
              .text_size(11)
              .text_color(t.muted)
              .cursor_pointer()
              .role("button")
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Refresh pending captain holds (r)")
              .on_click((_e, cx) => this.refresh(cx, { force: true }))
              .child(this.loading ? "Refreshing…" : "Refresh"),
          )
          .child(
            div()
              .id("decisions-close")
              .flex_none()
              .w(28)
              .h(28)
              .rounded(6)
              .border(1)
              .border_color(t.border)
              .bg(t.surface)
              .flex()
              .items_center()
              .justify_center()
              .text_size(15)
              .text_color(t.muted)
              .cursor_pointer()
              .role("button")
              .accessibility_label("Close decision popup")
              .tooltip("Close (Esc)")
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => this.closeSelf())
              .child("×"),
          ),
      );
  }

  renderErrorBanner(t) {
    if (!this.error) return null;
    return h_flex()
      .id("decisions-error-banner")
      .flex_none()
      .px(18)
      .py(8)
      .gap(8)
      .items_center()
      .justify_between()
      .bg(t.ansi1 + "14")
      .border_b(1)
      .border_color(t.ansi1 + "44")
      .child(
        div()
          .flex_1()
          .min_w(0)
          .text_size(11.5)
          .text_color(t.ansi1)
          .child(`Refresh failed: ${this.error}. Showing last known holds; reply recording is unconfirmed.`),
      )
      .child(this.button("decisions-retry", "Retry", t, (cx) => this.refresh(cx, { force: true })));
  }

  renderDraftStatusPill(id, tracked, t) {
    if (!tracked) return null;
    if (tracked.status === "recorded") {
      return this.pill(id, "Recorded", t, {
        color: t.ansi2,
        bg: t.ansi2 + "1a",
        border: t.ansi2 + "55",
        strong: true,
      });
    }
    if (tracked.status === "unconfirmed") {
      return this.pill(id, "Unconfirmed", t, {
        color: t.foreground,
        bg: t.raised,
        border: t.muted,
        strong: true,
      });
    }
    return this.pill(id, "Drafted · waiting", t, {
      color: t.working,
      bg: t.working + "1a",
      border: t.working + "55",
      strong: true,
    });
  }

  renderListRow(item, index, t) {
    const num = index + 1;
    const active = this.cursorKey === item.holdKey;
    const tracked = this.trackedDrafts.get(item.holdKey) ?? null;
    const preview = item.decision?.question || item.holdReason;
    const showPreview = preview && preview !== item.title;
    const projectLabel = item.projects.length > 1
      ? `${item.projects[0]} +${item.projects.length - 1}`
      : (item.project || "Firstmate");

    return h_flex()
      .id(`decision-row-${item.stableKey}`)
      .relative()
      .w_full()
      .gap(10)
      .p(11)
      .pl(14)
      .rounded(7)
      .bg(active ? t.selected : t.background)
      .border(1)
      .border_color(active ? t.accent : t.border)
      .items_start()
      .cursor_pointer()
      .role("button")
      .hover((s) => (active ? s : s.bg(t.hover)))
      .on_click((_e, cx) => this.openDetail(item.holdKey, cx))
      .child(
        div()
          .id(`decision-bar-${item.stableKey}`)
          .absolute()
          .left(0)
          .top(0)
          .bottom(0)
          .w(3)
          .rounded_l(7)
          .bg(active ? t.accent : t.border),
      )
      .child(
        div()
          .id(`decision-num-${num}`)
          .flex_none()
          .w(24)
          .h(24)
          .mt(1)
          .rounded(5)
          .bg(t.surface)
          .border(1)
          .border_color(active ? t.accent : t.border)
          .flex()
          .items_center()
          .justify_center()
          .font_family(DATA_FONT)
          .text_size(11.5)
          .font_semibold()
          .text_color(active ? t.accent : t.foreground)
          .child(String(num)),
      )
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(5)
          .child(
            div()
              .id(`decision-row-title-${item.stableKey}`)
              .text_size(13.5)
              .font_semibold()
              .text_color(t.foreground)
              .child(item.title),
          )
          .when(Boolean(showPreview), (el) =>
            el.child(
              div()
                .min_w(0)
                .truncate()
                .text_size(12)
                .text_color(t.muted)
                .child(preview),
            ),
          )
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .flex_wrap()
              .child(this.pill(`decision-proj-${item.stableKey}`, projectLabel, t, { color: t.foreground, bg: t.surface, border: t.border }))
              .when(item.priority !== null, (el) =>
                el.child(
                  this.pill(`decision-prio-${item.stableKey}`, `P${item.priority}`, t, {
                    color: item.priority === 0 ? t.foreground : t.muted,
                    bg: item.priority === 0 ? t.raised : t.surface,
                    border: item.priority === 0 ? t.foreground : t.border,
                    strong: item.priority === 0,
                  }),
                ),
              )
              .when(Boolean(item.waitAge), (el) =>
                el.child(
                  this.pill(`decision-age-${item.stableKey}`, item.waitAge, t, {
                    color: t.muted,
                    bg: t.surface,
                    border: t.border,
                  }),
                ),
              )
              .when(Boolean(tracked), (el) => el.child(this.renderDraftStatusPill(`decision-status-${item.stableKey}`, tracked, t)))
              .child(
                div()
                  .font_family(DATA_FONT)
                  .text_size(10.5)
                  .text_color(t.dim)
                  .child(item.taskIds.length > 1 ? `${item.taskIds.length} tasks` : item.taskIds[0]),
              ),
          ),
      )
      .child(
        div()
          .flex_none()
          .mt(2)
          .text_size(15)
          .text_color(t.dim)
          .child("›"),
      );
  }

  renderRecentReplies(t) {
    const activeKeys = new Set(this.items.map((x) => x.holdKey));
    const recent = [...this.trackedDrafts.values()].filter((d) => !activeKeys.has(d.holdKey));
    if (!recent.length) return null;

    return v_flex()
      .id("decisions-recent")
      .gap(6)
      .pt(12)
      .mt(6)
      .border_t(1)
      .border_color(t.border)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(
            div()
              .font_family(DATA_FONT)
              .text_size(10.5)
              .font_semibold()
              .text_color(t.muted)
              .child("RECENT REPLIES (THIS POPUP)"),
          )
          .child(
            div()
              .font_family(DATA_FONT)
              .text_size(10.5)
              .text_color(t.dim)
              .child(`${recent.length}`),
          ),
      )
      .children(
        recent.map((d) =>
          v_flex()
            .id(`recent-reply-${d.holdKey}`)
            .gap(4)
            .p(10)
            .rounded(7)
            .bg(t.surface)
            .border(1)
            .border_color(d.status === "recorded" ? t.ansi2 + "55" : d.status === "unconfirmed" ? t.border : t.working + "55")
            .child(
              h_flex()
                .gap(8)
                .items_center()
                .justify_between()
                .child(
                  h_flex()
                    .gap(6)
                    .items_center()
                    .min_w(0)
                    .child(this.renderDraftStatusPill(`recent-pill-${d.holdKey}`, d, t))
                    .child(
                      div()
                        .min_w(0)
                        .truncate()
                        .text_size(12.5)
                        .font_semibold()
                        .text_color(t.foreground)
                        .child(d.title || d.taskIds.join(", ")),
                    ),
                )
                .child(
                  div()
                    .id(`recent-dismiss-${d.holdKey}`)
                    .flex_none()
                    .px(6)
                    .py(2)
                    .rounded(4)
                    .text_size(11)
                    .text_color(t.dim)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .on_click((_e, cx) => this.dismissRecent(d.holdKey, cx))
                    .child("Dismiss"),
                ),
            )
            .child(
              div()
                .text_size(11.5)
                .text_color(t.muted)
                .child(d.statusNote || "Reply status unconfirmed"),
            )
            .child(
              div()
                .px(8)
                .py(5)
                .rounded(5)
                .bg(t.background)
                .border_l(2)
                .border_color(d.status === "recorded" ? t.ansi2 : t.muted)
                .text_size(11.5)
                .text_color(t.foreground)
                .child(d.status === "recorded" ? d.recordedText : d.displayReply),
            ),
        ),
      );
  }

  renderListView(t) {
    const recent = this.renderRecentReplies(t);
    const body = v_flex()
      .id("decisions-list-scroll")
      .flex_1()
      .min_h(0)
      .overflow_y_scrollbar()
      .track_scroll(this.listScroll)
      .px(18)
      .py(14)
      .gap(8);

    if (!this.homePath) {
      body.child(
        v_flex()
          .id("decisions-no-home")
          .gap(6)
          .p(16)
          .rounded(8)
          .bg(t.surface)
          .border(1)
          .border_color(t.border)
          .child(div().text_size(14).font_semibold().text_color(t.foreground).child("Firstmate home not configured"))
          .child(
            div()
              .text_size(12.5)
              .text_color(t.muted)
              .child("Show a layout whose fm-board block sets the home prop so Captain's Call can read pending holds."),
          ),
      );
    } else if (!this.loaded && this.loading) {
      body.child(
        div()
          .id("decisions-loading")
          .p(18)
          .text_size(13)
          .text_color(t.muted)
          .child("Loading pending captain holds…"),
      );
    } else if (!this.loaded && this.error) {
      body.child(
        v_flex()
          .id("decisions-load-failed")
          .gap(4)
          .p(16)
          .rounded(8)
          .bg(t.surface)
          .border(1)
          .border_color(t.border)
          .child(div().text_size(14).font_semibold().text_color(t.foreground).child("Could not load pending captain holds"))
          .child(
            div()
              .text_size(12.5)
              .text_color(t.muted)
              .child("No backlog snapshot has loaded yet. Resolve the refresh error above and click Retry."),
          ),
      );
    } else if (!this.items.length) {
      body.child(
        v_flex()
          .id("decisions-empty")
          .gap(4)
          .p(18)
          .rounded(8)
          .bg(t.surface)
          .border(1)
          .border_color(t.border)
          .child(div().text_size(14).font_semibold().text_color(t.foreground).child("No pending captain holds"))
          .child(
            div()
              .text_size(12.5)
              .text_color(t.muted)
              .child("There are no actionable Answer-now holds in the backlog right now."),
          ),
      );
    } else {
      body.children(this.items.map((item, idx) => this.renderListRow(item, idx, t)));
    }

    if (recent) body.child(recent);

    const footer = h_flex()
      .id("decisions-list-footer")
      .flex_none()
      .px(18)
      .py(9)
      .gap(10)
      .items_center()
      .justify_between()
      .bg(t.surface)
      .border_t(1)
      .border_color(t.border)
      .child(
        div()
          .font_family(DATA_FONT)
          .text_size(10.5)
          .text_color(t.dim)
          .child("1–9 Open · j/k Move · Enter Detail · r Refresh · Esc Close"),
      )
      .child(
        div()
          .font_family(DATA_FONT)
          .text_size(10.5)
          .text_color(t.dim)
          .child("Numbers navigate only · routes by task id"),
      );

    return v_flex().id("decisions-list-view").flex_1().min_h(0).child(body).child(footer);
  }

  renderDetailReceipt(tracked, item, t) {
    const isRecorded = tracked.status === "recorded";
    const isUnconfirmed = tracked.status === "unconfirmed";
    const accent = isRecorded ? t.ansi2 : isUnconfirmed ? t.muted : t.working;
    const boxBg = isUnconfirmed ? t.surface : accent + "14";
    const boxBorder = isUnconfirmed ? t.border : accent + "55";
    const heading = isRecorded
      ? `Recorded in backlog (${tracked.recordedMode})`
      : isUnconfirmed
        ? "Reply status unconfirmed"
        : "Drafted in Firstmate input · Not yet recorded";

    return v_flex()
      .id("decision-receipt")
      .gap(6)
      .p(10)
      .rounded(8)
      .bg(boxBg)
      .border(1)
      .border_color(boxBorder)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .justify_between()
          .child(div().id("decision-receipt-heading").text_size(13.5).font_semibold().text_color(t.foreground).child(heading))
          .child(this.renderDraftStatusPill("decision-receipt-pill", tracked, t)),
      )
      .child(
        div()
          .id("decision-receipt-note")
          .text_size(12)
          .text_color(t.muted)
          .child(tracked.statusNote || "Waiting for authoritative backlog confirmation."),
      )
      .when(Boolean(tracked.multilineFlattened && !isRecorded), (el) =>
        el.child(
          div()
            .text_size(11)
            .text_color(t.dim)
            .child("Line breaks were flattened to spaces in the terminal input so pasting could not press Enter."),
        ),
      )
      .child(
        v_flex()
          .gap(3)
          .p(9)
          .rounded(6)
          .bg(t.background)
          .border_l(2)
          .border_color(accent)
          .child(
            div()
              .font_family(DATA_FONT)
              .text_size(10)
              .text_color(t.dim)
              .child(isRecorded ? "RECORDED ANSWER" : "DRAFTED REPLY"),
          )
          .child(
            div()
              .id("decision-receipt-text")
              .text_size(12.5)
              .text_color(t.foreground)
              .child(isRecorded ? tracked.recordedText : tracked.displayReply),
          ),
      )
      .when(!isRecorded, (el) =>
        el.child(
          h_flex()
            .gap(8)
            .items_center()
            .child(this.button("decision-check-status", "Check backlog status", t, (cx) => this.refresh(cx, { force: true })))
            .when(Boolean(item), (row) =>
              row.child(
                this.button("decision-edit-redraft", "Edit & draft again", t, (cx) => {
                  tracked.editing = true;
                  this.syncReplyInput(item.holdKey);
                  cx.notify();
                }),
              ),
            ),
        ),
      );
  }

  renderDetailView(t) {
    const idx = this.items.findIndex((x) => x.holdKey === this.selectedKey);
    const item = idx >= 0 ? this.items[idx] : null;
    const tracked = this.selectedKey ? (this.trackedDrafts.get(this.selectedKey) ?? null) : null;

    const backBar = h_flex()
      .id("decision-back-bar")
      .flex_none()
      .px(18)
      .py(7)
      .gap(10)
      .items_center()
      .justify_between()
      .bg(t.surface)
      .border_b(1)
      .border_color(t.border)
      .child(
        div()
          .id("decision-back")
          .px(8)
          .py(3)
          .rounded(5)
          .border(1)
          .border_color(t.border)
          .bg(t.background)
          .text_size(12)
          .font_semibold()
          .text_color(t.foreground)
          .cursor_pointer()
          .role("button")
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.goBack(cx))
          .child("← Decision inbox"),
      )
      .child(
        div()
          .id("decision-position")
          .font_family(DATA_FONT)
          .text_size(11)
          .text_color(t.dim)
          .child(item ? `#${idx + 1} of ${this.items.length} · Backspace` : "Changed or no longer pending"),
      );

    // If the selected hold left the pending list (recorded, reconciled, deferred, or vanished),
    // never silently swap to another hold under the user.
    if (!item) {
      const missingBody = v_flex()
        .id("decision-detail-scroll")
        .flex_1()
        .min_h(0)
        .overflow_y_scrollbar()
        .track_scroll(this.detailScroll)
        .px(20)
        .py(16)
        .gap(12);

      if (tracked) {
        missingBody
          .child(div().text_size(16).font_semibold().text_color(t.foreground).child(tracked.title || tracked.taskIds.join(", ")))
          .child(this.renderDetailReceipt(tracked, null, t));
      } else {
        missingBody.child(
          v_flex()
            .id("decision-gone")
            .gap(6)
            .p(16)
            .rounded(8)
            .bg(t.surface)
            .border(1)
            .border_color(t.border)
            .child(div().text_size(14).font_semibold().text_color(t.foreground).child("Hold changed or is no longer pending"))
            .child(
              div()
                .text_size(12.5)
                .text_color(t.muted)
                .child("This decision was replaced or is no longer in Answer now. Return to the inbox to inspect remaining holds."),
            ),
        );
      }

      return v_flex().id("decisions-detail-view").flex_1().min_h(0).child(backBar).child(missingBody);
    }

    const draft = this.ensureDraftInput(item.holdKey, item);
    const options = item.decision?.options ?? [];
    const message = this.messages.get(item.holdKey);
    const showForm = !tracked || tracked.editing;
    const canDraft = !this.drafting && formatAnswerDraft(item.taskIds, {
      choice: draft.choice,
      options,
      freeText: draft.freeText,
    }).ok;

    const projectLabel = item.projects.length > 1 ? item.projects.join(", ") : (item.project || "Firstmate");
    const recRaw = String(item.decision?.recommended ?? "").trim();
    const recMatched = recRaw ? options.find((o) => o.label === recRaw) : null;
    const recDisplay = recMatched ? `${recMatched.label} · ${recMatched.text}` : recRaw;

    const sheet = v_flex()
      .id("decision-detail-scroll")
      .flex_1()
      .min_h(0)
      .overflow_y_scrollbar()
      .track_scroll(this.detailScroll)
      .px(18)
      .py(12)
      .gap(8)
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .flex_wrap()
          .child(this.pill("detail-project", projectLabel, t, { color: t.foreground, bg: t.surface, border: t.border }))
          .when(item.priority !== null, (el) =>
            el.child(
              this.pill("detail-priority", `P${item.priority}`, t, {
                color: item.priority === 0 ? t.foreground : t.muted,
                bg: item.priority === 0 ? t.raised : t.surface,
                border: item.priority === 0 ? t.foreground : t.border,
                strong: item.priority === 0,
              }),
            ),
          )
          .when(Boolean(item.waitAge), (el) =>
            el.child(
              this.pill("detail-age", `Waiting ${item.waitAge}`, t, {
                color: t.muted,
                bg: t.surface,
                border: t.border,
              }),
            ),
          )
          .when(Boolean(item.topic), (el) =>
            el.child(this.pill("detail-topic", `topic:${item.topic}`, t, { color: t.muted, bg: t.surface, border: t.border })),
          )
          .child(
            div()
              .id("detail-task-ids")
              .font_family(DATA_FONT)
              .text_size(11)
              .text_color(t.dim)
              .child(item.taskIds.join(", ")),
          ),
      )
      .child(
        div()
          .id("detail-title")
          .text_size(15.5)
          .font_semibold()
          .text_color(t.foreground)
          .child(item.title),
      )
      .child(
        v_flex()
          .id("detail-hold-reason")
          .gap(2)
          .px(10)
          .py(8)
          .rounded(7)
          .bg(t.surface)
          .border(1)
          .border_color(t.border)
          .child(
            div()
              .font_family(DATA_FONT)
              .text_size(10)
              .font_semibold()
              .text_color(t.muted)
              .child("HOLD DETAIL"),
          )
          .children(
            item.holdReasons.map((r, i) =>
              v_flex()
                .id(`detail-hold-reason-${i + 1}`)
                .gap(1)
                .when(item.holdReasons.length > 1, (el) =>
                  el.child(div().font_family(DATA_FONT).text_size(10.5).text_color(t.dim).child(r.taskIds.join(", "))),
                )
                .child(div().text_size(12.5).text_color(t.foreground).child(r.text)),
            ),
          ),
      )
      .when(Boolean(recDisplay), (el) =>
        el.child(
          h_flex()
            .id("detail-recommendation")
            .gap(8)
            .px(10)
            .py(6)
            .rounded(7)
            .items_center()
            .bg(t.selected)
            .border(1)
            .border_color(t.border)
            .child(
              div()
                .flex_none()
                .font_family(DATA_FONT)
                .text_size(10)
                .font_semibold()
                .text_color(t.muted)
                .child("RECOMMENDED"),
            )
            .child(
              div()
                .flex_1()
                .min_w(0)
                .text_size(12)
                .font_semibold()
                .text_color(t.foreground)
                .child(recDisplay),
            ),
        ),
      )
      .when(item.members.length > 1, (el) =>
        el.child(
          v_flex()
            .id("detail-covered-tasks")
            .gap(3)
            .px(12)
            .py(8)
            .rounded(7)
            .bg(t.surface)
            .border(1)
            .border_color(t.border)
            .child(
              div()
                .font_family(DATA_FONT)
                .text_size(10)
                .font_semibold()
                .text_color(t.muted)
                .child(`COVERS ${item.members.length} TASKS`),
            )
            .children(
              item.members.map((m) =>
                h_flex()
                  .gap(8)
                  .text_size(11.5)
                  .child(div().flex_none().font_family(DATA_FONT).text_color(t.dim).child(m.id))
                  .child(div().flex_1().min_w(0).text_color(t.muted).child(m.title)),
              ),
            ),
        ),
      );

    if (tracked && !tracked.editing) {
      sheet.child(this.renderDetailReceipt(tracked, item, t));
    }

    if (showForm) {
      const formSection = v_flex()
        .id("decision-reply-section")
        .gap(8)
        .child(
          div()
            .text_size(12.5)
            .font_semibold()
            .text_color(t.foreground)
            .child(options.length ? "Choose a reply" : "Write a reply"),
        );

      if (options.length) {
        formSection.child(
          v_flex()
            .id("decision-options")
            .gap(6)
            .children(
              options.map((opt) => {
                const selected = draft.choice === opt.label;
                return h_flex()
                  .id(`decision-opt-${opt.label}`)
                  .gap(10)
                  .px(10)
                  .py(7)
                  .rounded(7)
                  .bg(selected ? t.selected : t.background)
                  .border(1)
                  .border_color(selected ? t.accent : t.border)
                  .items_start()
                  .cursor_pointer()
                  .role("radio_button")
                  .hover((s) => (selected ? s : s.bg(t.hover)))
                  .on_click((_e, cx) => this.selectChoice(item.holdKey, opt.label, cx))
                  .child(
                    div()
                      .flex_none()
                      .w(16)
                      .h(16)
                      .mt(1)
                      .rounded(8)
                      .border(1)
                      .border_color(selected ? t.accent : t.muted)
                      .bg(selected ? t.accent : t.background)
                      .flex()
                      .items_center()
                      .justify_center()
                      .when(selected, (dot) => dot.child(div().w(6).h(6).rounded(3).bg(t.accent_foreground))),
                  )
                  .child(
                    div()
                      .flex_none()
                      .font_family(DATA_FONT)
                      .text_size(11.5)
                      .font_semibold()
                      .text_color(selected ? t.accent : t.muted)
                      .child(opt.label),
                  )
                  .child(
                    div()
                      .flex_1()
                      .min_w(0)
                      .text_size(12.5)
                      .text_color(t.foreground)
                      .child(opt.text),
                  );
              }),
            ),
        );
      }

      const freeSelected = draft.choice === "free";
      formSection.child(
        v_flex()
          .id("decision-free-wrap")
          .gap(6)
          .when(options.length > 0, (el) =>
            el.child(
              h_flex()
                .id("decision-opt-free")
                .gap(10)
                .px(10)
                .py(7)
                .rounded(7)
                .bg(freeSelected ? t.selected : t.background)
                .border(1)
                .border_color(freeSelected ? t.accent : t.border)
                .items_center()
                .cursor_pointer()
                .role("radio_button")
                .hover((s) => (freeSelected ? s : s.bg(t.hover)))
                .on_click((_e, cx) => this.selectChoice(item.holdKey, "free", cx))
                .child(
                  div()
                    .flex_none()
                    .w(16)
                    .h(16)
                    .rounded(8)
                    .border(1)
                    .border_color(freeSelected ? t.accent : t.muted)
                    .bg(freeSelected ? t.accent : t.background)
                    .flex()
                    .items_center()
                    .justify_center()
                    .when(freeSelected, (dot) => dot.child(div().w(6).h(6).rounded(3).bg(t.accent_foreground))),
                )
                .child(div().text_size(12.5).text_color(t.foreground).child("Write my own reply")),
            ),
          )
          .when(freeSelected, (el) =>
            el.child(
              div()
                .id("decision-free-editor")
                .w_full()
                .rounded(7)
                .border(1)
                .border_color(this.editorFocused ? t.accent : t.border)
                .bg(t.background)
                .p(6)
                .child(
                  Textarea.new(this.replyInput)
                    .w_full()
                    .min_h(76)
                    .text_size(12.5)
                    .text_color(t.foreground),
                ),
            ),
          ),
      );

      sheet.child(formSection);
    }

    const detailFooter = h_flex()
      .id("decision-detail-footer")
      .flex_none()
      .px(20)
      .py(10)
      .gap(12)
      .items_center()
      .justify_between()
      .bg(t.surface)
      .border_t(1)
      .border_color(t.border)
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(2)
          .when(Boolean(message?.error), (el) =>
            el.child(div().id("decision-action-error").text_size(11.5).text_color(t.ansi1).child(message.error)),
          )
          .when(Boolean(message?.notice), (el) =>
            el.child(div().id("decision-action-notice").text_size(11.5).text_color(t.muted).child(message.notice)),
          )
          .child(
            div()
              .font_family(DATA_FONT)
              .text_size(10.5)
              .text_color(t.dim)
              .child(`Drafts [Board answer] for ${item.taskIds.join(", ")} · never presses Enter or merges`),
          ),
      )
      .when(showForm, (el) =>
        el.child(
          h_flex()
            .flex_none()
            .gap(8)
            .items_center()
            .when(Boolean(tracked?.editing), (row) =>
              row.child(
                this.button("decision-cancel-edit", "Cancel", t, (cx) => {
                  tracked.editing = false;
                  cx.notify();
                }),
              ),
            )
            .child(
              this.button("decision-draft-submit", this.drafting ? "Drafting…" : "Draft reply", t, (cx) => this.draftReply(item, cx), {
                primary: true,
                disabled: !canDraft,
              }),
            ),
        ),
      );

    return v_flex()
      .id("decisions-detail-view")
      .flex_1()
      .min_h(0)
      .child(backBar)
      .child(sheet)
      .child(detailFooter);
  }

  render() {
    const t = theme();
    const rawSize = Number(settings()?.font_size);
    const baseSize = Number.isFinite(rawSize) && rawSize > 0 ? Math.min(15, Math.max(12, rawSize)) : 13;
    const errorBanner = this.renderErrorBanner(t);

    return v_flex()
      .id("fm-decisions-root")
      .size_full()
      .min_h(0)
      .bg(t.popover)
      .text_size(baseSize)
      .text_color(t.foreground)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKeyDown(e, cx))
      .child(this.renderHeader(t))
      .when(Boolean(errorBanner), (el) => el.child(errorBanner))
      .child(this.view === "detail" ? this.renderDetailView(t) : this.renderListView(t));
  }
}
