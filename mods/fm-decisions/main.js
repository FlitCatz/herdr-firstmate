// Independent List-first decision popup for questions Firstmate is currently waiting on in chat.
// Opened via `mod.open:fm-decisions` (optional Cmd+K or Command Palette). Reads only the main-owned
// `<home>/state/chat-asks.json` (`fm-chat-asks.v1`) file — not captain holds or Board snapshots.
// Mirrors fm-board's existing clipboard-preserving draft-paste path locally because Herdr isolates
// each mod directory (`resolves outside the application directory`). Drafts an unsent single-line
// `[Chat answer] <id>: ... ` reply without pressing Enter or merging PRs, closes onto Firstmate
// input on success, and adds no new storage, shared Board command, or sync contract.
import { View, div } from "gpui-kit";
import { ScrollHandle, Textarea, TextareaState, h_flex, v_flex } from "gpui-base";
import {
  checking,
  closeOverlay,
  exec,
  focused,
  layout,
  props,
  readTextFile,
  run,
  settings,
  theme,
  watchFolder,
} from "herdr";
import {
  formatChatAnswerDraft,
  handlePopupKey,
  normalizeHome,
  parseChatAsks,
  resolveHomeFromLayout,
} from "./state.js";

// Public-safe blank default; set locally to your Firstmate home path if opening the popup
// without props.home or a layout fm-board block. Never commit a private path.
const DEFAULT_HOME = "";
const DATA_FONT = "Geist Mono";
const MIN_GAP_MS = 1000;
const REFRESH_FALLBACK_MS = 30000;
const REFRESH_TIMEOUT_MS = 15000;
const ENTER_RELEASE_TIMEOUT_MS = 2000;
const SUBMIT_NEWLINE_MAX_GAP_MS = 100;
const ENTER_NOT_RELEASED =
  "Enter was not seen released, so nothing was drafted. Your reply is unchanged; click Draft reply to draft it.";
const DETAIL_FIRST_CHOICE_INDEX = 2;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
const IMAGE_OR_FILE_CLIPBOARD_TYPE = /picture|PNG|TIFF|JPEG|GIF|PDF|BMP|jp2|heic|8BPS|icns|RTFD|furl|file|alias|«class fss »/i;

function koreaDateTime(iso) {
  const ms = ISO_TIMESTAMP.test(iso) ? Date.parse(iso) : NaN;
  if (Number.isNaN(ms)) return "";
  return new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, -5).replace("T", " ");
}

export default class FmDecisions extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.listScroll = ScrollHandle.new();
    this.detailScroll = ScrollHandle.new();

    this.homePath = normalizeHome(props()?.home) || resolveHomeFromLayout(layout()) || normalizeHome(DEFAULT_HOME);

    this.items = [];
    this.loaded = false;
    this.loading = false;
    this.pendingRefresh = false;
    this.lastRefresh = 0;
    this.updatedAt = "";
    this.error = null;
    this.draftError = "";
    this.drafting = false;
    this.pasting = false;
    this.enterDown = false;
    /** @type {(() => void) | null} */
    this.enterReleased = null;
    /** @type {(() => void) | null} */
    this.enterRepeated = null;
    /** @type {{ timer: any } | null} */
    this.activeRefresh = null;
    /** @type {any} */
    this.stateWatch = null;
    this.closed = false;

    this.view = "list";
    /** @type {string | null} */
    this.selectedKey = null;
    /** @type {string | null} */
    this.cursorKey = null;

    /** @type {Map<string, { free: boolean, choice: string, freeText: string }>} */
    this.draftInputs = new Map();

    this.editorFocused = false;
    this.syncingInput = false;
    /** @type {string | null} */
    this.replyBeforeChange = null;
    this.replyChangedAt = 0;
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
      const draft = this.draftInputs.get(this.selectedKey);
      this.replyBeforeChange = draft.freeText;
      this.replyChangedAt = Date.now();
      draft.freeText = this.replyInput.value();
      this.scrollToChoice(this.selectedKey);
      cx.notify();
    });
    this.replyInput.on("submit", (e, cx) => {
      if (e.secondary) {
        this.undoSubmitNewline();
        this.submitDetail(cx);
      }
      this.replyBeforeChange = null;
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
    this.enterReleased?.();
    try { this.stateWatch?.cancel?.(); } catch {}
    this.stateWatch = null;
    try { this.replyInput?.release?.(); } catch {}
  }

  closeSelf() {
    if (this.pasting) return;
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  enteredReplies() {
    return JSON.stringify(
      [...this.draftInputs]
        .map(([askKey, { free, choice, freeText }]) => [askKey, free, free ? freeText : choice])
        .filter(([, , reply]) => reply !== ""),
    );
  }

  syncReplyInput(askKey) {
    const draft = this.draftInputs.get(askKey);
    this.replyBeforeChange = null;
    this.syncingInput = true;
    try {
      this.replyInput.set_value(draft.freeText);
    } finally {
      this.syncingInput = false;
    }
  }

  undoSubmitNewline() {
    const before = this.replyBeforeChange;
    if (before === null || Date.now() - this.replyChangedAt > SUBMIT_NEWLINE_MAX_GAP_MS) return;
    const draft = this.draftInputs.get(this.selectedKey);
    const cursor = this.replyInput.selected_range().start;
    const newline = draft.freeText.slice(0, cursor).match(/\n[ \t]*$/);
    if (!newline) return;
    const prefix = draft.freeText.slice(0, newline.index);
    const suffix = draft.freeText.slice(cursor);
    if (before.length < prefix.length + suffix.length || !before.startsWith(prefix) || !before.endsWith(suffix)) return;
    draft.freeText = before;
    this.syncReplyInput(this.selectedKey);
  }

  startLiveSync(cx) {
    this.refresh(cx, { force: true });
    cx.timer.every(REFRESH_FALLBACK_MS, (cx) => {
      if (!this.closed) this.refresh(cx);
    });
    const stateDir = `${this.homePath}/state`;
    const asksPath = `${stateDir}/chat-asks.json`;
    cx.spawn(async (cx) => {
      while (!this.closed) {
        const watch = watchFolder(stateDir);
        this.stateWatch = watch;
        try {
          const changed = await watch;
          if (this.closed || !changed?.length) break;
          if (changed.some((p) => p === stateDir || p === asksPath || String(p).endsWith("/chat-asks.json"))) {
            this.refresh(cx, { force: true });
          }
        } catch {
          break;
        }
      }
    });
  }

  fm(script, args, opts) {
    const root = this.homePath;
    return exec("/usr/bin/env", [`FM_HOME=${root}`, `${root}/bin/${script}`, ...args], { cwd: root, ...opts });
  }

  async loadAsks() {
    if (!this.homePath) throw new Error("Firstmate home not configured");
    const raw = await readTextFile(`${this.homePath}/state/chat-asks.json`);
    const parsed = parseChatAsks(raw);
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed;
  }

  applyAsks({ asks, updatedAt }) {
    this.items = asks;
    this.updatedAt = updatedAt ?? "";
    this.loaded = true;
    this.error = null;

    // Keep cursor on a valid row in list view without altering selectedKey on detail view.
    if (this.items.length && !this.items.some((x) => x.askKey === this.cursorKey)) {
      this.moveCursor(this.items[0].askKey);
    } else if (!this.items.length) {
      this.cursorKey = null;
    }
    if (this.editorFocused && !this.items.some((x) => x.askKey === this.selectedKey)) this.releaseEditor();
  }

  // On bad JSON, unknown schema, or read error, clear rows so stale asks are never shown.
  applyLoadError(e) {
    this.items = [];
    this.updatedAt = "";
    this.loaded = true;
    this.error = String(e?.message ?? e);
    this.cursorKey = null;
    if (this.editorFocused) this.releaseEditor();
  }

  // blur() alone leaves the keyboard with the dialog, where no popup key handler hears it.
  releaseEditor() {
    this.replyInput.blur();
    this.editorFocused = false;
    this.handle.focus();
  }

  refresh(cx, { force = false } = {}) {
    if (!this.homePath) return;
    if (this.loading) {
      if (force) this.pendingRefresh = true;
      return;
    }
    if (!force && Date.now() - this.lastRefresh < MIN_GAP_MS) return;
    this.loading = true;
    this.pendingRefresh = false;
    const token = { timer: null };
    this.activeRefresh = token;
    const isCurrent = () => !this.closed && this.activeRefresh === token;

    token.timer = cx.timer.after(REFRESH_TIMEOUT_MS, (cx) => {
      if (!isCurrent()) return;
      this.activeRefresh = null;
      this.loading = false;
      this.lastRefresh = Date.now();
      this.applyLoadError("Refresh timed out");
      cx.notify();
    });
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const loaded = await this.loadAsks();
        if (!isCurrent()) return;
        this.applyAsks(loaded);
      } catch (e) {
        if (!isCurrent()) return;
        this.applyLoadError(e);
      }
      if (!isCurrent()) return;
      token.timer?.cancel?.();
      this.activeRefresh = null;
      this.loading = false;
      this.lastRefresh = Date.now();
      cx.notify();
      if (this.pendingRefresh) {
        this.pendingRefresh = false;
        this.refresh(cx, { force: true });
      }
    });
  }

  moveCursor(askKey) {
    this.cursorKey = askKey;
    const idx = this.items.findIndex((x) => x.askKey === askKey);
    if (idx >= 0) this.listScroll.scroll_to_item(idx);
  }

  openDetail(askKey, cx) {
    if (this.pasting) return;
    const item = this.items.find((x) => x.askKey === askKey);
    if (!item) return;
    this.selectedKey = askKey;
    this.cursorKey = askKey;
    this.view = "detail";
    this.detailScroll.scroll_to_item(0);
    // No preselected preset option; when there are no preset options at all, open directly to free text.
    if (!this.draftInputs.has(askKey)) {
      this.draftInputs.set(askKey, { free: item.options.length === 0, choice: "", freeText: "" });
    }
    this.syncReplyInput(askKey);
    this.handle.focus();
    cx.notify();
  }

  goBack(cx) {
    if (this.pasting) return;
    this.view = "list";
    this.moveCursor(this.items.some((x) => x.askKey === this.selectedKey) ? this.selectedKey : this.cursorKey);
    this.releaseEditor();
    cx.notify();
  }

  selectOption(askKey, choice, cx) {
    if (this.pasting) return;
    const draft = this.draftInputs.get(askKey);
    draft.free = false;
    draft.choice = choice;
    this.releaseEditor();
    this.scrollToChoice(askKey);
    cx.notify();
  }

  selectFreeText(askKey, cx) {
    if (this.pasting) return;
    const draft = this.draftInputs.get(askKey);
    draft.free = true;
    draft.choice = "";
    this.replyInput.focus();
    this.scrollToChoice(askKey);
    cx.notify();
  }

  scrollToChoice(askKey) {
    const item = this.items.find((x) => x.askKey === askKey);
    if (!item) return;
    const { free, choice } = this.draftInputs.get(askKey);
    const editorIndex = item.options.length ? item.options.length + 1 : 0;
    const at = free ? editorIndex : item.options.findIndex((opt) => opt.key === choice);
    this.detailScroll.scroll_to_item(DETAIL_FIRST_CHOICE_INDEX + at);
  }

  moveChoice(delta, cx) {
    if (this.pasting) return;
    const item = this.items.find((x) => x.askKey === this.selectedKey);
    if (!item) return;
    const draft = this.draftInputs.get(item.askKey);
    const options = item.options;
    const choices = [...options.map((opt) => ({ free: false, choice: opt.key })), { free: true, choice: "" }];
    const curIdx = draft.free ? options.length : options.findIndex((opt) => opt.key === draft.choice);
    const nextIdx =
      curIdx < 0
        ? delta > 0
          ? 0
          : choices.length - 1
        : Math.max(0, Math.min(choices.length - 1, curIdx + delta));
    const next = choices[nextIdx];
    draft.free = next.free;
    draft.choice = next.choice;
    // Keep keyboard focus on the popup while stepping through choices so k/Up can move back off the free-text row.
    this.releaseEditor();
    this.scrollToChoice(item.askKey);
    cx.notify();
  }

  submitDetail(cx) {
    if (this.drafting || this.pasting) return;
    const item = this.items.find((x) => x.askKey === this.selectedKey);
    if (!item) return;
    const draft = this.draftInputs.get(item.askKey);
    const formatted = formatChatAnswerDraft(item.id, {
      free: draft.free,
      choice: draft.choice,
      options: item.options,
      freeText: draft.freeText,
    });
    if (formatted.ok) {
      this.draftReply(item, cx, { viaEnter: true });
    } else if (draft.free) {
      this.replyInput.focus();
      this.scrollToChoice(item.askKey);
      cx.notify();
    }
  }

  // Popup-local mirror of fm-board's verified live Firstmate terminal lookup (lock + hc + ps).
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

  // Popup-local mirror of fm-board's clipboard-preserving draft-paste path (Herdr refuses imports
  // outside a mod's folder). Checks popup focus before `agent.focus`; after `agent.focus`, relies
  // on `focused()?.terminal === terminal` and clipboard conflict checks rather than requiring the
  // popup handle to retain keyboard focus. Throws when nothing was inserted; returns cleanupError
  // (or "") once the draft is inserted.
  async pasteToFirstmate(terminal, line, cx, assertSafe) {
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
      assertSafe({ requirePopupFocus: true });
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
      assertSafe({ requirePopupFocus: false });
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
        if (!this.closed && !this.editorFocused && (!inserted || cleanupError)) this.handle.focus();
      }
    }
    return cleanupError;
  }

  async waitForEnterRelease(cx) {
    if (!this.enterDown) return;
    await new Promise((resolve) => {
      let timer;
      this.enterReleased = () => {
        timer?.cancel?.();
        this.enterReleased = null;
        this.enterRepeated = null;
        resolve(null);
      };
      this.enterRepeated = () => {
        timer?.cancel?.();
        timer = cx.timer.after(ENTER_RELEASE_TIMEOUT_MS, () => this.enterReleased?.());
      };
      this.enterRepeated();
    });
  }

  draftReply(item, cx, { viaEnter = false } = {}) {
    if (this.drafting) return;
    // Captured before async lookup/paste so a file reorder or navigation during it cannot misroute.
    const { askKey, id } = item;
    const draft = this.draftInputs.get(askKey);
    const formatted = formatChatAnswerDraft(id, {
      free: draft.free,
      choice: draft.choice,
      options: item.options,
      freeText: draft.freeText,
    });
    if (!formatted.ok) {
      this.draftError = formatted.error;
      cx.notify();
      return;
    }

    const enteredReplies = this.enteredReplies();
    const fromEditor = this.editorFocused;
    this.drafting = true;
    this.enterDown = viaEnter;
    this.draftError = "";
    this.releaseEditor();
    cx.notify();

    const assertContext = ({ requirePopupFocus }) => {
      if (this.closed) throw new Error("The popup closed, so nothing was drafted.");
      if (this.error) throw new Error(`Could not load chat questions, so nothing was drafted: ${this.error}`);
      if (!this.items.some((x) => x.askKey === askKey)) {
        throw new Error("This question changed or is no longer waiting in chat, so nothing was drafted.");
      }
      if (this.editorFocused) throw new Error("A reply is being edited, so nothing was drafted. Finish it, then try again.");
      if (this.enteredReplies() !== enteredReplies) {
        throw new Error("A reply changed while drafting, so nothing was drafted. Check it, then try again.");
      }
      if (viaEnter && (this.view !== "detail" || this.selectedKey !== askKey)) {
        throw new Error("Another page was opened while drafting, so nothing was drafted.");
      }
      if (requirePopupFocus && !this.handle.is_focused()) {
        throw new Error("The popup lost the keyboard, so nothing was drafted; try again");
      }
    };
    const assertSafe = (checks) => {
      assertContext(checks);
      if (this.enterDown) throw new Error(ENTER_NOT_RELEASED);
    };

    cx.spawn(async (cx) => {
      try {
        if (viaEnter) {
          await this.waitForEnterRelease(cx);
          if (this.closed) return;
          assertContext({ requirePopupFocus: true });
          if (this.enterDown) {
            if (fromEditor) this.replyInput.focus();
            throw new Error(ENTER_NOT_RELEASED);
          }
        }
        const terminal = await this.firstmateTerminal();
        if (this.closed) return;
        if (!terminal) {
          throw new Error("Could not find the live Firstmate terminal; nothing was drafted.");
        }
        try {
          const loaded = await this.loadAsks();
          if (this.closed) return;
          this.applyAsks(loaded);
        } catch (e) {
          if (this.closed) return;
          this.applyLoadError(e);
        }
        assertSafe({ requirePopupFocus: true });
        const cleanupError = await this.pasteToFirstmate(terminal, formatted.terminalLine, cx, assertSafe);
        if (this.closed) return;
        if (!cleanupError) {
          this.closeSelf();
          run("agent.focus", { terminal });
        } else {
          this.draftError = `${id}: draft placed in Firstmate input, but cleanup failed: ${cleanupError}`;
        }
      } catch (e) {
        if (this.closed) return;
        this.draftError = `${id}: ${e instanceof Error ? e.message : String(e)}`;
      } finally {
        this.drafting = false;
        if (!this.closed) cx.notify();
      }
    });
  }

  onKeyUp(e) {
    if (e.key !== "enter") return;
    this.enterDown = false;
    this.enterReleased?.();
  }

  onKeyDown(e, cx) {
    if (e.key === "enter" && this.drafting) {
      this.enterDown = true;
      this.enterRepeated?.();
    }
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
      this.moveCursor(res.key);
      cx.notify();
    } else if (res.action === "move-choice") {
      this.moveChoice(res.delta, cx);
    } else if (res.action === "select-option") {
      this.selectOption(this.selectedKey, res.key, cx);
    } else if (res.action === "submit-detail") {
      this.submitDetail(cx);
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
    const countText = this.error
      ? "Unavailable"
      : this.loaded
        ? `${this.items.length} waiting`
        : this.loading
          ? "Loading…"
          : "Waiting in chat";
    const updated = koreaDateTime(this.updatedAt);
    const metaRight = this.error
      ? this.pill("decisions-refresh-error", "Update failed", t, {
          color: t.ansi1,
          bg: t.ansi1 + "18",
          border: t.ansi1 + "55",
          strong: true,
        })
      : updated
        ? div()
            .id("decisions-updated")
            .font_family(DATA_FONT)
            .text_size(10.5)
            .text_color(t.dim)
            .child(`Updated ${updated}`)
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
                  .child("Chat Questions"),
              )
              .child(
                div()
                  .id("decisions-subtitle")
                  .font_family(DATA_FONT)
                  .text_size(11)
                  .text_color(t.dim)
                  .child(`Firstmate chat · ${countText}`),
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
              .tooltip("Refresh chat questions (r)")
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

  renderErrorBanner(id, text, t) {
    return div()
      .id(id)
      .flex_none()
      .px(18)
      .py(8)
      .bg(t.ansi1 + "14")
      .border_b(1)
      .border_color(t.ansi1 + "44")
      .text_size(11.5)
      .text_color(t.ansi1)
      .child(text);
  }

  renderLoadFailed(t) {
    return v_flex()
      .id("decisions-load-failed")
      .gap(4)
      .p(16)
      .rounded(8)
      .bg(t.surface)
      .border(1)
      .border_color(t.border)
      .child(div().text_size(14).font_semibold().text_color(t.foreground).child("Could not load chat questions"))
      .child(
        div()
          .text_size(12.5)
          .text_color(t.muted)
          .child("Resolve the state/chat-asks.json error above and click Refresh."),
      );
  }

  renderListRow(item, index, t) {
    const num = index + 1;
    const active = this.cursorKey === item.askKey;

    return h_flex()
      .id(`decision-row-${item.id}`)
      .relative()
      .flex_none()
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
      .on_click((_e, cx) => this.openDetail(item.askKey, cx))
      .child(
        div()
          .id(`decision-bar-${item.id}`)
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
              .id(`decision-row-title-${item.id}`)
              .text_size(13.5)
              .font_semibold()
              .text_color(t.foreground)
              .child(item.question),
          )
          .when(Boolean(item.detail), (el) =>
            el.child(
              div()
                .id(`decision-row-detail-${item.id}`)
                .min_w(0)
                .truncate()
                .text_size(12)
                .text_color(t.muted)
                .child(item.detail),
            ),
          )
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .flex_wrap()
              .when(item.options.length > 0, (el) =>
                el.child(
                  this.pill(
                    `decision-opts-${item.id}`,
                    item.options.length === 1 ? "1 option" : `${item.options.length} options`,
                    t,
                    { color: t.muted, bg: t.surface, border: t.border },
                  ),
                ),
              )
              .when(Boolean(item.recommended), (el) =>
                el.child(
                  this.pill(`decision-rec-${item.id}`, `Rec: ${item.recommended}`, t, {
                    color: t.foreground,
                    bg: t.selected,
                    border: t.border,
                    strong: true,
                  }),
                ),
              )
              .child(
                div()
                  .id(`decision-row-id-${item.id}`)
                  .font_family(DATA_FONT)
                  .text_size(10.5)
                  .text_color(t.dim)
                  .child(item.id),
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

  renderListView(t) {
    const body = v_flex()
      .id("decisions-list-scroll")
      .w_full()
      .min_h(0)
      .flex_shrink(1)
      .overflow_y_scroll()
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
              .child("Show a layout whose fm-board block sets the home prop, or configure a local home default, so this popup can read state/chat-asks.json."),
          ),
      );
    } else if (!this.loaded && this.loading) {
      body.child(
        div()
          .id("decisions-loading")
          .p(18)
          .text_size(13)
          .text_color(t.muted)
          .child("Loading chat questions…"),
      );
    } else if (this.error) {
      body.child(this.renderLoadFailed(t));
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
          .child(div().text_size(14).font_semibold().text_color(t.foreground).child("No question is waiting in chat"))
          .child(
            div()
              .text_size(12.5)
              .text_color(t.muted)
              .child("Firstmate is not currently waiting on a chat answer."),
          ),
      );
    } else {
      body.children(this.items.map((item, idx) => this.renderListRow(item, idx, t)));
    }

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
          .child("Numbers navigate only · routes by ask id"),
      );

    return v_flex().id("decisions-list-view").w_full().flex_initial().min_h(0).child(body).child(footer);
  }

  renderDetailView(t) {
    const idx = this.items.findIndex((x) => x.askKey === this.selectedKey);
    const item = idx >= 0 ? this.items[idx] : null;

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
          .child("← Chat questions"),
      )
      .child(
        div()
          .id("decision-position")
          .font_family(DATA_FONT)
          .text_size(11)
          .text_color(t.dim)
          .child(
            this.error
              ? "Could not load"
              : item
                ? `#${idx + 1} of ${this.items.length} · Backspace`
                : "Changed or no longer waiting",
          ),
      );

    // If the selected ask left state/chat-asks.json (answered or updated) or the file could not be loaded,
    // never silently swap to another ask under the user.
    if (!item) {
      const missingBody = v_flex()
        .id("decision-detail-scroll")
        .w_full()
        .min_h(0)
        .flex_shrink(1)
        .overflow_y_scroll()
        .track_scroll(this.detailScroll)
        .px(20)
        .py(16)
        .gap(12)
        .child(
          this.error
            ? this.renderLoadFailed(t)
            : v_flex()
                .id("decision-gone")
                .gap(6)
                .p(16)
                .rounded(8)
                .bg(t.surface)
                .border(1)
                .border_color(t.border)
                .child(div().text_size(14).font_semibold().text_color(t.foreground).child("Question changed or is no longer waiting"))
                .child(
                  div()
                    .text_size(12.5)
                    .text_color(t.muted)
                    .child("This question was updated or is no longer waiting in chat. Return to the list to inspect current questions."),
                ),
        );

      return v_flex().id("decisions-detail-view").w_full().flex_initial().min_h(0).child(backBar).child(missingBody);
    }

    const draft = this.draftInputs.get(item.askKey);
    const options = item.options;
    const canDraft = !this.drafting && formatChatAnswerDraft(item.id, {
      free: draft.free,
      choice: draft.choice,
      options,
      freeText: draft.freeText,
    }).ok;

    const recRaw = String(item.recommended ?? "").trim();
    const recMatched = recRaw ? options.find((o) => o.key === recRaw) : null;
    const recDisplay = recMatched ? `${recMatched.key} · ${recMatched.label}` : recRaw;

    const question = v_flex()
      .id("decision-question")
      .flex_none()
      .gap(8)
      .child(
        div()
          .id("detail-title")
          .text_size(15.5)
          .font_semibold()
          .text_color(t.foreground)
          .child(item.question),
      )
      .when(Boolean(item.detail), (el) =>
        el.child(
          v_flex()
            .id("detail-ask-detail")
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
                .child("DETAIL"),
            )
            .child(div().text_size(12.5).text_color(t.foreground).child(item.detail)),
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
      .child(
        div()
          .text_size(12.5)
          .font_semibold()
          .text_color(t.foreground)
          .child(options.length ? "Choose a reply" : "Write a reply"),
      );

    const sheet = v_flex()
      .id("decision-detail-scroll")
      .w_full()
      .min_h(0)
      .flex_shrink(1)
      .overflow_y_scroll()
      .track_scroll(this.detailScroll)
      .px(18)
      .py(12)
      .gap(8)
      .child(
        h_flex()
          .flex_none()
          .gap(6)
          .items_center()
          .flex_wrap()
          .child(
            div()
              .id("detail-ask-id")
              .font_family(DATA_FONT)
              .text_size(11)
              .text_color(t.dim)
              .child(item.id),
          ),
      )
      .child(question);

    sheet.children(
      options.map((opt) => {
        const selected = !draft.free && draft.choice === opt.key;
        return h_flex()
          .id(`decision-opt-${opt.key}`)
          .flex_none()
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
          .on_click((_e, cx) => this.selectOption(item.askKey, opt.key, cx))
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
              .child(opt.key),
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .text_size(12.5)
              .text_color(t.foreground)
              .child(opt.label),
          );
      }),
    );

    const freeSelected = draft.free;
    if (options.length) {
      sheet.child(
        h_flex()
          .id("decision-free-choice")
          .flex_none()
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
          .on_click((_e, cx) => this.selectFreeText(item.askKey, cx))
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
      );
    }
    if (freeSelected) {
      sheet.child(
        div()
          .id("decision-free-editor")
          .flex_none()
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
      );
    }

    const detailHint = this.editorFocused
      ? "Enter New line · Cmd+Enter Draft · Esc Close"
      : `${options.length ? "A–Z Choose (Shift+R/J/K for R/J/K) · j/k ↑/↓ Move · " : ""}Enter Draft (or start writing) · Cmd+Enter Draft while writing · r Refresh · Backspace · Esc`;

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
          .child(
            div()
              .font_family(DATA_FONT)
              .text_size(10.5)
              .text_color(t.dim)
              .child(`Drafts unsent [Chat answer] for ${item.id} · never presses Enter or merges`),
          )
          .child(
            div()
              .id("decision-detail-hint")
              .font_family(DATA_FONT)
              .text_size(10.5)
              .text_color(t.dim)
              .child(detailHint),
          ),
      )
      .child(
        this.button("decision-draft-submit", this.drafting ? "Drafting…" : "Draft reply", t, (cx) => this.draftReply(item, cx), {
          primary: true,
          disabled: !canDraft,
        }),
      );

    return v_flex()
      .id("decisions-detail-view")
      .w_full()
      .flex_initial()
      .min_h(0)
      .child(backBar)
      .child(sheet)
      .child(detailFooter);
  }

  render() {
    const t = theme();
    const rawSize = Number(settings()?.font_size);
    const baseSize = Number.isFinite(rawSize) && rawSize > 0 ? Math.min(15, Math.max(12, rawSize)) : 13;

    return v_flex()
      .id("fm-decisions-root")
      .w_full()
      .min_h(0)
      .bg(t.popover)
      .text_size(baseSize)
      .text_color(t.foreground)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKeyDown(e, cx))
      .on_key_up((e) => this.onKeyUp(e))
      .child(this.renderHeader(t))
      .when(Boolean(this.error), (el) =>
        el.child(this.renderErrorBanner(
          "decisions-error-banner",
          `Could not load chat questions: ${this.error}`,
          t,
        )),
      )
      .when(Boolean(this.draftError), (el) => el.child(this.renderErrorBanner("decision-action-error", this.draftError, t)))
      .child(this.view === "detail" ? this.renderDetailView(t) : this.renderListView(t));
  }
}
