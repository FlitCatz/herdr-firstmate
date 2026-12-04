// Independent List-first decision popup for questions Firstmate is currently waiting on in chat.
// Opened via `mod.open:fm-decisions` (optional Cmd+K or Command Palette). Reads only the main-owned
// `<home>/state/chat-asks.json` (`fm-chat-asks.v1`) files from the configured primary homes.
// Submits the formatted single-line `[Chat answer] <id>: ...` reply directly via guarded
// `hc send --json -- <terminal> <text>` (no `--force`, no clipboard, no `terminal.paste`)
// to the single unambiguous live Firstmate terminal verified from the question's home session lock
// holder, while its agent status is `idle`, `done`, or `working`. Submitting a reply does not itself
// resolve an ask or merge PRs, and adds no new storage, shared Board command, or sync contract.
import { View, div } from "gpui-kit";
import { ScrollHandle, Textarea, TextareaState, h_flex, v_flex } from "gpui-base";
import {
  checking,
  closeOverlay,
  exec,
  layout,
  props,
  readTextFile,
  settings,
  theme,
  watchFolder,
} from "herdr";
import {
  formatChatAnswer,
  handlePopupKey,
  parseChatAsks,
  parseHcSendResult,
  resolveHomes,
} from "./state.js";

// Public-safe blank default; set locally to your Firstmate home path if opening the popup
// without props.home or a layout fm-board block. Never commit a private path.
const DEFAULT_HOME = "";
const DATA_FONT = "Geist Mono";
const MIN_GAP_MS = 1000;
const REFRESH_FALLBACK_MS = 30000;
const REFRESH_TIMEOUT_MS = 15000;
const SUBMIT_NEWLINE_MAX_GAP_MS = 100;
const DETAIL_FIRST_CHOICE_INDEX = 2;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
const SENDABLE_AGENT_STATES = new Set(["idle", "done", "working"]);

function readyTerminal({ address, agentState }) {
  if (SENDABLE_AGENT_STATES.has(agentState)) return { ok: true, terminal: address };
  const shown = typeof agentState === "string" && agentState.trim() ? agentState.trim() : "unknown";
  return { ok: false, error: `Firstmate chat is ${shown}. Nothing was sent.` };
}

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

    this.homes = resolveHomes(props(), layout(), DEFAULT_HOME).map((home) => ({
      ...home,
      items: [],
      loaded: false,
      pendingRefresh: false,
      lastRefresh: 0,
      updatedAt: "",
      error: null,
      /** @type {{ timer: any } | null} */
      activeRefresh: null,
      /** @type {any} */
      stateWatch: null,
    }));
    this.items = [];
    this.sendError = "";
    this.sending = false;
    this.closed = false;

    this.view = "list";
    this.selectedHome = null;
    /** @type {string | null} */
    this.selectedKey = null;
    /** @type {string | null} */
    this.cursorKey = null;

    /** @type {Map<string, { free: boolean, choice: string, freeText: string }>} */
    this.replyInputs = new Map();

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
      const input = this.replyInputs.get(this.selectedKey);
      this.replyBeforeChange = input.freeText;
      this.replyChangedAt = Date.now();
      input.freeText = this.replyInput.value();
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

    if (this.homes.length) this.startLiveSync(cx);
  }

  close() {
    this.closed = true;
    for (const home of this.homes) {
      home.activeRefresh?.timer?.cancel?.();
      home.activeRefresh = null;
      try { home.stateWatch?.cancel?.(); } catch {}
      home.stateWatch = null;
    }
    try { this.replyInput?.release?.(); } catch {}
  }

  closeSelf() {
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  enteredReplies() {
    return JSON.stringify(
      [...this.replyInputs]
        .map(([askKey, { free, choice, freeText }]) => [askKey, free, free ? freeText : choice])
        .filter(([, , reply]) => reply !== ""),
    );
  }

  syncReplyInput(askKey) {
    const input = this.replyInputs.get(askKey);
    this.replyBeforeChange = null;
    this.syncingInput = true;
    try {
      this.replyInput.set_value(input.freeText);
    } finally {
      this.syncingInput = false;
    }
  }

  undoSubmitNewline() {
    const before = this.replyBeforeChange;
    if (before === null || Date.now() - this.replyChangedAt > SUBMIT_NEWLINE_MAX_GAP_MS) return;
    const input = this.replyInputs.get(this.selectedKey);
    const cursor = this.replyInput.selected_range().start;
    const newline = input.freeText.slice(0, cursor).match(/\n[ \t]*$/);
    if (!newline) return;
    const prefix = input.freeText.slice(0, newline.index);
    const suffix = input.freeText.slice(cursor);
    if (before.length < prefix.length + suffix.length || !before.startsWith(prefix) || !before.endsWith(suffix)) return;
    input.freeText = before;
    this.syncReplyInput(this.selectedKey);
  }

  startLiveSync(cx) {
    this.refresh(cx, { force: true });
    cx.timer.every(REFRESH_FALLBACK_MS, (cx) => {
      if (!this.closed) this.refresh(cx);
    });
    for (const home of this.homes) this.watchHome(home, cx);
  }

  watchHome(home, cx) {
    const stateDir = `${home.homePath}/state`;
    const asksPath = `${stateDir}/chat-asks.json`;
    cx.spawn(async (cx) => {
      while (!this.closed) {
        try {
          home.stateWatch = watchFolder(stateDir);
          const changed = await home.stateWatch;
          if (this.closed || !changed?.length) break;
          if (changed.some((p) => p === stateDir || p === asksPath || String(p).endsWith("/chat-asks.json"))) {
            this.refreshHome(home, cx, true);
          }
        } catch {
          break;
        } finally {
          home.stateWatch = null;
        }
      }
    });
  }

  fm(homePath, script, args, opts) {
    return exec("/usr/bin/env", [`FM_HOME=${homePath}`, `${homePath}/bin/${script}`, ...args], { cwd: homePath, ...opts });
  }

  async loadAsks(home) {
    const { id: homeId, label: homeLabel, homePath } = home;
    const raw = await readTextFile(`${homePath}/state/chat-asks.json`);
    const parsed = parseChatAsks(raw);
    if (!parsed.ok) throw new Error(parsed.error);
    return {
      updatedAt: parsed.updatedAt,
      items: parsed.asks.map((ask) => ({
        ...ask,
        askKey: JSON.stringify([homePath, ask.askKey]),
        homeId,
        homeLabel,
        homePath,
      })),
    };
  }

  applyAsks(home, { items = [], updatedAt = "", error = null }) {
    Object.assign(home, { items, updatedAt, error, loaded: true });
    this.items = this.homes.flatMap((entry) => entry.items);

    // Keep cursor on a valid row in list view without altering selectedKey on detail view.
    if (this.items.length && !this.items.some((x) => x.askKey === this.cursorKey)) {
      this.moveCursor(this.items[0].askKey);
    } else if (!this.items.length) {
      this.cursorKey = null;
    }
    if (this.editorFocused && !this.items.some((x) => x.askKey === this.selectedKey)) this.releaseEditor();
  }

  // blur() alone leaves the keyboard with the dialog, where no popup key handler hears it.
  releaseEditor() {
    this.replyInput.blur();
    this.editorFocused = false;
    this.handle.focus();
  }

  refresh(cx, { force = false } = {}) {
    for (const home of this.homes) this.refreshHome(home, cx, force);
  }

  refreshHome(home, cx, force) {
    if (home.activeRefresh) {
      if (force) home.pendingRefresh = true;
      return;
    }
    if (this.closed || (!force && Date.now() - home.lastRefresh < MIN_GAP_MS)) return;
    home.pendingRefresh = false;
    const token = { timer: null };
    home.activeRefresh = token;
    const isCurrent = () => !this.closed && home.activeRefresh === token;

    const finish = (result, cx) => {
      token.timer?.cancel?.();
      home.activeRefresh = null;
      home.lastRefresh = Date.now();
      this.applyAsks(home, result);
      cx.notify();
    };
    token.timer = cx.timer.after(REFRESH_TIMEOUT_MS, (cx) => {
      if (isCurrent()) finish({ error: "Refresh timed out" }, cx);
    });
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const loaded = await this.loadAsks(home);
        if (!isCurrent()) return;
        finish(loaded, cx);
      } catch (e) {
        if (!isCurrent()) return;
        finish({ error: String(e?.message ?? e) }, cx);
      }
      if (home.pendingRefresh) this.refreshHome(home, cx, true);
    });
  }

  moveCursor(askKey) {
    this.cursorKey = askKey;
    const idx = this.items.findIndex((x) => x.askKey === askKey);
    if (idx >= 0) {
      const banners = this.homes.length > 1 ? this.homes.filter((home) => home.error).length : 0;
      this.listScroll.scroll_to_item(idx + banners);
    }
  }

  openDetail(askKey, cx) {
    if (this.sending) return;
    const item = this.items.find((x) => x.askKey === askKey);
    if (!item) return;
    this.selectedKey = askKey;
    this.selectedHome = this.homes.find((home) => home.homePath === item.homePath);
    this.cursorKey = askKey;
    this.view = "detail";
    this.detailScroll.scroll_to_item(0);
    // No preselected preset option; when there are no preset options at all, open directly to free text.
    if (!this.replyInputs.has(askKey)) {
      this.replyInputs.set(askKey, { free: item.options.length === 0, choice: "", freeText: "" });
    }
    this.syncReplyInput(askKey);
    this.handle.focus();
    cx.notify();
  }

  goBack(cx) {
    if (this.sending) return;
    this.view = "list";
    this.moveCursor(this.items.some((x) => x.askKey === this.selectedKey) ? this.selectedKey : this.cursorKey);
    this.releaseEditor();
    cx.notify();
  }

  selectOption(askKey, choice, cx) {
    if (this.sending) return;
    const input = this.replyInputs.get(askKey);
    input.free = false;
    input.choice = choice;
    this.releaseEditor();
    this.scrollToChoice(askKey);
    cx.notify();
  }

  selectFreeText(askKey, cx) {
    if (this.sending) return;
    const input = this.replyInputs.get(askKey);
    input.free = true;
    input.choice = "";
    this.replyInput.focus();
    this.scrollToChoice(askKey);
    cx.notify();
  }

  scrollToChoice(askKey) {
    const item = this.items.find((x) => x.askKey === askKey);
    if (!item) return;
    const { free, choice } = this.replyInputs.get(askKey);
    const editorIndex = item.options.length ? item.options.length + 1 : 0;
    const at = free ? editorIndex : item.options.findIndex((opt) => opt.key === choice);
    this.detailScroll.scroll_to_item(DETAIL_FIRST_CHOICE_INDEX + at);
  }

  moveChoice(delta, cx) {
    if (this.sending) return;
    const item = this.items.find((x) => x.askKey === this.selectedKey);
    if (!item) return;
    const input = this.replyInputs.get(item.askKey);
    const options = item.options;
    const choices = [...options.map((opt) => ({ free: false, choice: opt.key })), { free: true, choice: "" }];
    const curIdx = input.free ? options.length : options.findIndex((opt) => opt.key === input.choice);
    const nextIdx =
      curIdx < 0
        ? delta > 0
          ? 0
          : choices.length - 1
        : Math.max(0, Math.min(choices.length - 1, curIdx + delta));
    const next = choices[nextIdx];
    input.free = next.free;
    input.choice = next.choice;
    // Keep keyboard focus on the popup while stepping through choices so k/Up can move back off the free-text row.
    this.releaseEditor();
    this.scrollToChoice(item.askKey);
    cx.notify();
  }

  submitDetail(cx) {
    if (this.sending) return;
    const item = this.items.find((x) => x.askKey === this.selectedKey);
    if (!item) return;
    const input = this.replyInputs.get(item.askKey);
    const formatted = formatChatAnswer(item.id, {
      free: input.free,
      choice: input.choice,
      options: item.options,
      freeText: input.freeText,
    });
    if (formatted.ok) {
      this.sendReply(item, cx);
    } else if (input.free) {
      this.replyInput.focus();
      this.scrollToChoice(item.askKey);
      cx.notify();
    }
  }

  // Configured-home live Firstmate lock holder -> single unambiguous live hc terminal via PID / ancestry.
  // Never routes by focused terminal, terminal name, or heuristic.
  async firstmateTerminal(homePath) {
    try {
      if (!homePath) {
        return { ok: false, error: "Firstmate home not configured; nothing was sent." };
      }
      const ready = await this.fm(homePath, "fm-inbox.sh", ["ready"]);
      if (ready.code !== 0) {
        return { ok: false, error: "Could not verify the live Firstmate lock; nothing was sent." };
      }
      const { lock } = JSON.parse(ready.stdout);
      if (lock?.state !== "held" || lock.live_harness !== true) {
        return { ok: false, error: "Could not find the live Firstmate terminal; nothing was sent." };
      }
      const holder = lock.pid;
      if (!Number.isSafeInteger(holder) || holder <= 1) {
        return { ok: false, error: "Could not find the live Firstmate terminal; nothing was sent." };
      }
      const r = await exec("hc", ["ls", "--json"]);
      if (r.code !== 0) {
        return { ok: false, error: "Could not inspect live Herdr terminals; nothing was sent." };
      }
      const directMatches = [];
      const live = [];
      const seenAddresses = new Set();
      for (const { address, state } of JSON.parse(r.stdout).terminals ?? []) {
        if (state !== "live" || typeof address !== "string" || !address.trim() || seenAddresses.has(address)) continue;
        seenAddresses.add(address);
        const detail = await exec("hc", ["get", "--json", "--", address]);
        if (detail.code !== 0) continue;
        const terminal = JSON.parse(detail.stdout);
        if (terminal.state !== "live") continue;
        const entry = { address, pid: terminal.pid, agentState: terminal.status?.state };
        if (terminal.foreground?.pid === holder || terminal.pid === holder) {
          directMatches.push(entry);
        }
        live.push(entry);
      }
      if (directMatches.length === 1) return readyTerminal(directMatches[0]);
      if (directMatches.length > 1) {
        return { ok: false, error: "Multiple live terminals matched the Firstmate session; nothing was sent." };
      }
      const seenPids = new Set();
      let pid = holder;
      while (pid > 1 && !seenPids.has(pid)) {
        seenPids.add(pid);
        const parent = await exec("ps", ["-o", "ppid=", "-p", String(pid)]);
        if (parent.code !== 0 || !/^\d+$/.test(parent.stdout.trim())) break;
        pid = Number(parent.stdout.trim());
        const matches = live.filter((x) => x.pid === pid);
        if (matches.length === 1) return readyTerminal(matches[0]);
        if (matches.length > 1) {
          return { ok: false, error: "Multiple live terminals matched the Firstmate session; nothing was sent." };
        }
      }
    } catch {}
    return { ok: false, error: "Could not find the live Firstmate terminal; nothing was sent." };
  }

  sendReply(item, cx) {
    if (this.sending) return;
    // Captured before async lookup/re-read so a file reorder or change cannot misroute.
    const { askKey, id, homePath } = item;
    const home = this.homes.find((entry) => entry.homePath === homePath);
    if (!home) return;
    const input = this.replyInputs.get(askKey);
    const formatted = formatChatAnswer(id, {
      free: input.free,
      choice: input.choice,
      options: item.options,
      freeText: input.freeText,
    });
    if (!formatted.ok) {
      this.sendError = formatted.error;
      cx.notify();
      return;
    }

    const enteredReplies = this.enteredReplies();
    const fromEditor = this.editorFocused;
    this.sending = true;
    this.sendError = "";
    this.releaseEditor();
    cx.notify();

    const assertSafe = () => {
      if (this.closed) throw new Error("The popup closed, so nothing was sent.");
      if (home.error) throw new Error(`Could not load chat questions, so nothing was sent: ${home.error}`);
      if (!this.items.some((x) => x.askKey === askKey)) {
        throw new Error("This question changed or is no longer waiting in chat, so nothing was sent.");
      }
      if (this.editorFocused) throw new Error("A reply is being edited, so nothing was sent. Finish it, then try again.");
      if (this.enteredReplies() !== enteredReplies) {
        throw new Error("A reply changed while sending, so nothing was sent. Check it, then try again.");
      }
    };

    cx.spawn(async (cx) => {
      try {
        const target = await this.firstmateTerminal(item.homePath);
        if (this.closed) return;
        if (!target.ok) throw new Error(target.error);
        try {
          const loaded = await this.loadAsks(home);
          if (this.closed) return;
          this.applyAsks(home, loaded);
        } catch (e) {
          if (this.closed) return;
          this.applyAsks(home, { error: String(e?.message ?? e) });
        }
        assertSafe();
        const result = await exec("hc", ["send", "--json", "--", target.terminal, formatted.terminalLine]);
        if (this.closed) return;
        const parsed = parseHcSendResult(result);
        if (!parsed.ok) throw new Error(parsed.error);
        this.closeSelf();
      } catch (e) {
        if (this.closed) return;
        this.sendError = `${id}: ${e instanceof Error ? e.message : String(e)}`;
        if (fromEditor && this.view === "detail" && this.selectedKey === askKey && this.items.some((x) => x.askKey === askKey)) {
          this.replyInput.focus();
        }
      } finally {
        this.sending = false;
        if (!this.closed) cx.notify();
      }
    });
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
    const loading = this.homes.some((home) => home.activeRefresh);
    const unavailable = this.homes.length > 0 && this.homes.every((home) => home.error);
    const countText = unavailable
      ? "Unavailable"
      : this.homes.some((home) => home.loaded && !home.error)
        ? `${this.items.length} waiting`
        : loading
          ? "Loading…"
          : "Waiting in chat";
    const updated = this.homes.map((home) => koreaDateTime(home.updatedAt)).sort().at(-1);
    const metaRight = unavailable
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
              .child(loading ? "Refreshing…" : "Refresh"),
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
          .child(this.homes.length > 1
            ? "Click Refresh to check for chat questions again."
            : "Resolve the state/chat-asks.json error above and click Refresh."),
      );
  }

  homeBadge(item, id, t) {
    return h_flex().id(id).flex_none().max_w(136).gap(4).px(5).py(1).rounded(3).items_center()
      .border(1).border_color(t.border).bg(t.surface)
      .font_family(DATA_FONT).text_size(10).tooltip(`Home: ${item.homeLabel} (${item.homePath})`)
      .child(div().min_w(0).truncate().text_color(t.muted).child(item.homeLabel));
  }

  renderListRow(item, index, t) {
    const num = index + 1;
    const active = this.cursorKey === item.askKey;
    const multiple = this.homes.length > 1;
    const rowId = multiple ? `${item.homeId}/${item.id}` : item.id;

    return h_flex()
      .id(`decision-row-${rowId}`)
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
          .id(`decision-bar-${rowId}`)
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
              .id(`decision-row-title-${rowId}`)
              .text_size(13.5)
              .font_semibold()
              .text_color(t.foreground)
              .child(item.question),
          )
          .when(Boolean(item.detail), (el) =>
            el.child(
              div()
                .id(`decision-row-detail-${rowId}`)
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
              .when(multiple, (el) => el.child(this.homeBadge(item, `decision-home-${rowId}`, t)))
              .when(item.options.length > 0, (el) =>
                el.child(
                  this.pill(
                    `decision-opts-${rowId}`,
                    item.options.length === 1 ? "1 option" : `${item.options.length} options`,
                    t,
                    { color: t.muted, bg: t.surface, border: t.border },
                  ),
                ),
              )
              .when(Boolean(item.recommended), (el) =>
                el.child(
                  this.pill(`decision-rec-${rowId}`, `Rec: ${item.recommended}`, t, {
                    color: t.foreground,
                    bg: t.selected,
                    border: t.border,
                    strong: true,
                  }),
                ),
              )
              .child(
                div()
                  .id(`decision-row-id-${rowId}`)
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

    const failedHomes = this.homes.filter((home) => home.error);
    if (this.homes.length > 1) {
      body.children(failedHomes.map((home) => this.renderErrorBanner(
        `decisions-error-${home.id}`,
        `Could not load chat questions for ${home.label}. Click Refresh to try again.`,
        t,
      )));
    }

    if (!this.homes.length) {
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
              .child("Open a layout with Firstmate homes configured on the Board, or set the popup's local home."),
          ),
      );
    } else if (this.items.length) {
      body.children(this.items.map((item, idx) => this.renderListRow(item, idx, t)));
    } else if (this.homes.some((home) => !home.loaded && home.activeRefresh)) {
      body.child(
        div()
          .id("decisions-loading")
          .p(18)
          .text_size(13)
          .text_color(t.muted)
          .child("Loading chat questions…"),
      );
    } else if (failedHomes.length === this.homes.length) {
      body.child(this.renderLoadFailed(t));
    } else {
      body.child(
        v_flex()
          .id("decisions-empty")
          .gap(4)
          .p(18)
          .rounded(8)
          .bg(t.surface)
          .border(1)
          .border_color(t.border)
          .child(div().text_size(14).font_semibold().text_color(t.foreground).child(
            failedHomes.length ? "No questions in available homes" : "No question is waiting in chat",
          ))
          .child(
            div()
              .text_size(12.5)
              .text_color(t.muted)
              .child(failedHomes.length
                ? "Refresh to check the remaining homes."
                : "Firstmate is not currently waiting on a chat answer."),
          ),
      );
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
    const loadError = this.selectedHome?.error;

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
            loadError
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
          loadError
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

    const input = this.replyInputs.get(item.askKey);
    const options = item.options;
    const canSend = !this.sending && formatChatAnswer(item.id, {
      free: input.free,
      choice: input.choice,
      options,
      freeText: input.freeText,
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
          .when(this.homes.length > 1, (el) => el.child(this.homeBadge(item, "decision-home-detail", t)))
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
        const selected = !input.free && input.choice === opt.key;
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

    const freeSelected = input.free;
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
      ? "Enter New line · Cmd+Enter Send · Esc Close"
      : `${options.length ? "A–Z Choose (Shift+R/J/K for R/J/K) · j/k ↑/↓ Move · " : ""}Enter Send (or start writing) · Cmd+Enter Send while writing · r Refresh · Backspace · Esc`;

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
              .child(`Sends [Chat answer] for ${item.id} to Firstmate chat · queues while working · never merges`),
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
        this.button("decision-send-submit", this.sending ? "Sending…" : "Send reply", t, (cx) => this.sendReply(item, cx), {
          primary: true,
          disabled: !canSend,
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
    const errorHome = this.homes.length === 1 ? this.homes[0] : this.view === "detail" ? this.selectedHome : null;
    const loadError = errorHome?.error;

    return v_flex()
      .id("fm-decisions-root")
      .w_full()
      .min_h(0)
      .bg(t.popover)
      .text_size(baseSize)
      .text_color(t.foreground)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKeyDown(e, cx))
      .child(this.renderHeader(t))
      .when(Boolean(loadError), (el) =>
        el.child(this.renderErrorBanner(
          "decisions-error-banner",
          this.homes.length > 1
            ? `Could not load chat questions for ${errorHome.label}. Click Refresh to try again.`
            : `Could not load chat questions: ${loadError}`,
          t,
        )),
      )
      .when(Boolean(this.sendError), (el) => el.child(this.renderErrorBanner("decision-action-error", this.sendError, t)))
      .child(this.view === "detail" ? this.renderDetailView(t) : this.renderListView(t));
  }
}
