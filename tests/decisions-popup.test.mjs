// Behavioral tests for the independent fm-decisions chat-questions popup mod.
// These tests model Herdr focus and commands with fictional state/chat-asks.json fixtures;
// native paste delivery and post-close focus in Herdr are outside what Node unit tests can prove.
// Run with: node --test tests/decisions-popup.test.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";
import {
  formatChatAnswerDraft,
  handlePopupKey,
  parseChatAsks,
  resolveHomeFromLayout,
} from "../mods/fm-decisions/state.js";

const repoRoot = new URL("..", import.meta.url);

function makeAsk(overrides = {}) {
  return {
    id: "ask-cost-edit",
    question: "Where should supplier cost edits open?",
    detail: "Inline editing is faster for single cells; a side panel has room for validation notes.",
    options: [
      { key: "A", label: "Inline cell editor" },
      { key: "B", label: "Side-panel form" },
    ],
    recommended: "A",
    ...overrides,
  };
}

function makeChatAsksJson(asks, { schema = "fm-chat-asks.v1", updated_at = "2026-12-01T03:00:00Z" } = {}) {
  return JSON.stringify({ schema, updated_at, asks });
}

test("resolveHomeFromLayout locates fm-board home prop without requiring a separate layout block", () => {
  const layout = {
    id: "root",
    type: "row",
    children: [
      { id: "tabs", type: "block", content: { mod: "fm-tabs" } },
      {
        id: "panel-body",
        type: "stack",
        children: [
          { id: "board", type: "block", content: { mod: "fm-board", props: { home: "/fictional/firstmate///" } } },
        ],
      },
    ],
  };
  assert.equal(resolveHomeFromLayout(layout), "/fictional/firstmate");
  assert.equal(resolveHomeFromLayout({ id: "root", children: [] }), "");
  assert.equal(resolveHomeFromLayout(null), "");
});

test("parseChatAsks preserves exact file order, reads updated_at without aliasing updated, handles missing/empty asks, and rejects blank or invalid files", () => {
  // Missing file (null from Herdr readTextFile) or valid empty asks list is an empty waiting list.
  assert.deepEqual(parseChatAsks(null), { ok: true, asks: [], updatedAt: "" });
  assert.deepEqual(parseChatAsks(makeChatAsksJson([])), { ok: true, asks: [], updatedAt: "2026-12-01T03:00:00Z" });
  // Only updated_at is read; an unrelated updated field is not aliased.
  assert.deepEqual(
    parseChatAsks(JSON.stringify({ schema: "fm-chat-asks.v1", updated: "2026-12-01T03:00:00Z", asks: [] })),
    { ok: true, asks: [], updatedAt: "" },
  );

  // Preserves exact file order (never sorts by id or question) and handles optional fields cleanly.
  const parsed = parseChatAsks(makeChatAsksJson([
    makeAsk({ id: "z-second-alpha", question: "First in file", detail: null, options: [], recommended: null }),
    makeAsk({ id: "a-first-alpha", question: "Second in file" }),
  ]));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.asks.map((a) => a.id), ["z-second-alpha", "a-first-alpha"]);
  assert.equal(parsed.asks[0].detail, "");
  assert.deepEqual(parsed.asks[0].options, []);
  assert.equal(parsed.asks[0].recommended, "");
  assert.equal(parsed.asks[1].recommended, "A");
  assert.deepEqual(parsed.asks[1].options, [
    { key: "A", label: "Inline cell editor" },
    { key: "B", label: "Side-panel form" },
  ]);

  // Changing question, detail, or options yields a new askKey for pre-paste revalidation.
  const baseKey = parseChatAsks(makeChatAsksJson([makeAsk()])).asks[0].askKey;
  const rewordedKey = parseChatAsks(makeChatAsksJson([makeAsk({ question: "Different question?" })])).asks[0].askKey;
  const changedOptKey = parseChatAsks(makeChatAsksJson([makeAsk({ options: [{ key: "A", label: "Modal" }] })])).asks[0].askKey;
  assert.notEqual(baseKey, rewordedKey);
  assert.notEqual(baseKey, changedOptKey);

  // Existing blank/whitespace-only files, bad JSON, wrong schema, malformed structure, or duplicate ids return ok: false.
  for (const bad of [
    "",
    "   \n\t ",
    "{not valid json",
    "[]",
    JSON.stringify({ schema: "fm-chat-asks.v2", asks: [] }),
    JSON.stringify({ asks: [] }),
    JSON.stringify({ schema: "fm-chat-asks.v1", asks: "nope" }),
    JSON.stringify({ schema: "fm-chat-asks.v1", asks: [null] }),
    JSON.stringify({ schema: "fm-chat-asks.v1", asks: [{ id: "", question: "Missing id" }] }),
    JSON.stringify({ schema: "fm-chat-asks.v1", asks: [{ id: "bad\nid", question: "Control char id" }] }),
    JSON.stringify({ schema: "fm-chat-asks.v1", asks: [{ id: "dup", question: "Q1" }, { id: "dup", question: "Q2" }] }),
    JSON.stringify({ schema: "fm-chat-asks.v1", asks: [{ id: "q1", question: "" }] }),
    JSON.stringify({ schema: "fm-chat-asks.v1", asks: [{ id: "q1", question: "Q", detail: 42 }] }),
    JSON.stringify({ schema: "fm-chat-asks.v1", asks: [{ id: "q1", question: "Q", recommended: 1 }] }),
    JSON.stringify({ schema: "fm-chat-asks.v1", asks: [{ id: "q1", question: "Q", options: "bad" }] }),
    JSON.stringify({ schema: "fm-chat-asks.v1", asks: [{ id: "q1", question: "Q", options: [{ key: "A", label: "" }] }] }),
    JSON.stringify({
      schema: "fm-chat-asks.v1",
      asks: [{ id: "q1", question: "Q", options: [{ key: "A", label: "One" }, { key: "A", label: "Two" }] }],
    }),
  ]) {
    assert.equal(parseChatAsks(bad).ok, false, `expected failure for ${bad}`);
  }

  // The same invalid file fails on every read, not only the first.
  for (const bad of [
    makeChatAsksJson([makeAsk({ id: "bad\nid" })]),
    makeChatAsksJson([makeAsk({ options: [{ key: "bad\nkey", label: "One" }] })]),
  ]) {
    assert.deepEqual([1, 2, 3, 4].map(() => parseChatAsks(bad).ok), [false, false, false, false], bad);
  }
});

test("formatChatAnswerDraft formats [Chat answer] presets with key + label, free text without inventing a key, single-line, and blocks blanks", () => {
  const options = [
    { key: "A", label: "Inline cell editor" },
    { key: "B", label: "Side-panel form" },
  ];

  assert.equal(formatChatAnswerDraft("ask-cost-edit", { free: false, choice: "", options, freeText: "" }).ok, false);
  assert.equal(formatChatAnswerDraft("ask-cost-edit", { free: true, choice: "", options, freeText: "  \n\t  " }).ok, false);
  assert.equal(formatChatAnswerDraft("", { free: false, choice: "A", options, freeText: "" }).ok, false);

  const preset = formatChatAnswerDraft("ask-cost-edit", { free: false, choice: "B", options, freeText: "" });
  assert.equal(preset.ok, true);
  assert.equal(preset.terminalLine, "[Chat answer] ask-cost-edit: B Side-panel form ");

  const multiline = formatChatAnswerDraft("ask-rollout", {
    free: true,
    choice: "",
    options,
    freeText: "Use option 2 for the pilot\nReview metrics after 3 days",
  });
  assert.equal(multiline.ok, true);
  assert.equal(
    multiline.terminalLine,
    "[Chat answer] ask-rollout: Use option 2 for the pilot Review metrics after 3 days ",
  );
  assert.equal(multiline.terminalLine.includes("\n"), false);
  assert.equal(multiline.terminalLine.includes("\r"), false);
});

test("handlePopupKey navigates by number outside the editor and passes digits through inside the editor", () => {
  const items = [
    { askKey: "ask-key-1", id: "first" },
    { askKey: "ask-key-2", id: "second" },
  ];

  assert.deepEqual(
    handlePopupKey({ view: "list", cursorKey: "ask-key-1", selectedKey: null }, { key: "2", modifiers: {} }, items, { editorFocused: false }),
    { action: "open-detail", key: "ask-key-2" },
  );
  assert.deepEqual(
    handlePopupKey({ view: "detail", cursorKey: "ask-key-2", selectedKey: "ask-key-2" }, { key: "1", modifiers: {} }, items, { editorFocused: true }),
    { action: "pass" },
  );
  assert.deepEqual(
    handlePopupKey({ view: "detail", cursorKey: "ask-key-2", selectedKey: "ask-key-2" }, { key: "escape", modifiers: {} }, items, { editorFocused: true }),
    { action: "close" },
  );
  assert.deepEqual(
    handlePopupKey({ view: "detail", cursorKey: "ask-key-2", selectedKey: "ask-key-2" }, { key: "backspace", modifiers: {} }, items, { editorFocused: false }),
    { action: "back" },
  );
  assert.deepEqual(
    handlePopupKey({ view: "detail", cursorKey: "ask-key-2", selectedKey: "ask-key-2" }, { key: "left", modifiers: {} }, items, { editorFocused: false }),
    { action: "back" },
  );
  assert.deepEqual(
    handlePopupKey({ view: "list", cursorKey: "ask-key-1", selectedKey: null }, { key: "1", modifiers: { platform: true } }, items, { editorFocused: false }),
    { action: "pass" },
  );
});

// The Board's own paste method, run from its source, as the oracle for the clipboard-paste commands the popup mirrors.
async function loadBoard(scope = {}) {
  const source = (await readFile(new URL("mods/fm-board/main.js", repoRoot), "utf8"))
    .replace(/^import .*;$/gm, "")
    .replace("export default class FmBoard", "class FmBoard");
  return vm.runInNewContext(`${source}\n({ FmBoard })`, { View: class {}, ...scope });
}

function makeElement() {
  const node = { id: null, click: null, keyDown: null, keyUp: null, kids: [] };
  const self = new Proxy(node, {
    get(target, name) {
      if (name === "node") return target;
      return (...args) => {
        if (name === "id") target.id = args[0];
        else if (name === "on_click") target.click = args[0];
        else if (name === "on_key_down") target.keyDown = args[0];
        else if (name === "on_key_up") target.keyUp = args[0];
        else if (name === "child") target.kids.push(args[0]);
        else if (name === "children") target.kids.push(...args[0]);
        else if (name === "when" && args[0]) args[1](self);
        return self;
      };
    },
  });
  return self;
}

function collectDrawn(tree) {
  const out = [];
  const walk = (kid) => {
    if (kid === null || kid === undefined) return "";
    if (typeof kid !== "object") return String(kid);
    const { id, click, keyDown, keyUp, kids } = kid.node;
    const childIds = kids.map((child) => child?.node?.id ?? null);
    const entry = id === null ? null : { id, click, keyDown, keyUp, childIds, text: "" };
    if (entry) out.push(entry);
    const text = kids.map(walk).filter(Boolean).join(" ");
    if (entry) entry.text = text;
    return text;
  };
  walk(tree);
  return out;
}

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => { map.set(String(k), String(v)); },
    removeItem: (k) => { map.delete(String(k)); },
    clear: () => { map.clear(); },
  };
}

async function mountDecisions({
  file = null,
  files = null,
  layoutObj = null,
  home = "/fictional/firstmate",
  overlayId = "overlay-decisions-1",
  checkMode = false,
  terminalId = "t-firstmate",
  clipboardTypes = "«class utf8», 18, string, 18",
  execHandler = null,
  readHandler = null,
  // Models whether agent.focus moves keyboard focus onto the focused terminal while the dialog is still open.
  agentFocusMovesKeyboard = true,
  // Whether the modeled textarea adds a newline before it reports Cmd+Enter as a submit.
  submitAddsNewline = true,
  storage = makeMemoryStorage(),
  sharedState = new Map(),
} = {}) {
  const stateMod = await import("../mods/fm-decisions/state.js");
  const source = (await readFile(new URL("mods/fm-decisions/main.js", repoRoot), "utf8"))
    .replace(/^import[\s\S]*?;\n/gm, "")
    .replace("export default class FmDecisions", "class FmDecisions");

  let fileQueue = files ? [...files] : [file];
  let clipboardCount = 10;
  let clipboardContent = "original clipboard";
  const pastedLines = [];
  const commands = [];
  const closedOverlays = [];
  const execCalls = [];
  const readCalls = [];
  const watches = [];
  // A local model of Herdr's focus/command flow for unit testing — not verification of native
  // Herdr paste delivery or post-close focus.
  let keyboard = null;
  let paneTerminal = "t-other";
  const terminalKeys = [];
  let enterHeld = false;
  let focusedWhileEnterDown = false;
  let pastedWhileEnterDown = false;
  const setKeyboard = (to) => {
    const left = keyboard;
    keyboard = to;
    if (left === "editor" && to !== "editor") textareaState.emit("blur");
    if (to === "editor" && left !== "editor") textareaState.emit("focus");
  };
  let textareaReleased = false;
  let textareaVal = "";
  let textareaRange = { start: 0, end: 0 };
  const textareaListeners = {};
  const longTimers = [];
  let clock = 0;

  const cx = {
    notify() {},
    stop_propagation() {},
    spawn(fn) {
      const p = fn(cx);
      p?.catch?.(() => {});
    },
    timer: {
      every() { return { cancel() {} }; },
      after(_ms, fn) {
        if (_ms === 100 || _ms === 300) {
          setImmediate(() => fn(cx));
          return { cancel() {} };
        }
        const timer = { ms: _ms, dueAt: clock + _ms, fn, cancelled: false, cancel() { this.cancelled = true; } };
        longTimers.push(timer);
        return timer;
      },
    },
    focus_handle() {
      return {
        focus() { setKeyboard("popup"); },
        is_focused: () => keyboard === "popup",
        release: () => true,
      };
    },
  };

  const textareaState = {
    on(ev, fn) { (textareaListeners[ev] ??= []).push(fn); },
    emit(ev, payload = {}) { for (const fn of textareaListeners[ev] ?? []) fn(payload, cx); },
    value: () => textareaVal,
    set_value(v) { textareaVal = String(v ?? ""); textareaRange = { start: textareaVal.length, end: textareaVal.length }; },
    selected_range: () => ({ ...textareaRange }),
    set_selected_range(range) { textareaRange = { ...range }; },
    set_auto_grow() {},
    set_soft_wrap() {},
    focus() { setKeyboard("editor"); },
    blur() { if (keyboard === "editor") setKeyboard("dialog"); },
    release() { textareaReleased = true; return true; },
  };

  const defaultReadTextFile = async (path) => {
    readCalls.push(path);
    if (readHandler) {
      const custom = await readHandler(path);
      if (custom !== undefined) return custom;
    }
    const next = fileQueue.length > 1 ? fileQueue.shift() : fileQueue[0];
    if (next instanceof Error) throw next;
    return next;
  };

  const defaultExec = async (cmd, args = []) => {
    execCalls.push({ cmd, args });
    if (execHandler) {
      const custom = await execHandler(cmd, args);
      if (custom !== undefined) return custom;
    }
    const joined = args.join(" ");
    if (cmd === "/usr/bin/env" && joined.includes("fm-inbox.sh") && args.includes("ready")) {
      if (!terminalId) return { code: 0, stdout: JSON.stringify({ lock: { state: "free" } }), stderr: "" };
      return { code: 0, stdout: JSON.stringify({ lock: { state: "held", live_harness: true, pid: 4242 } }), stderr: "" };
    }
    if (cmd === "hc" && args[0] === "ls") {
      return {
        code: 0,
        stdout: JSON.stringify({ terminals: terminalId ? [{ address: terminalId, state: "live" }] : [] }),
        stderr: "",
      };
    }
    if (cmd === "hc" && args[0] === "get") {
      return {
        code: 0,
        stdout: JSON.stringify({ address: terminalId, state: "live", pid: 4000, foreground: { pid: 4242 } }),
        stderr: "",
      };
    }
    if (cmd === "/usr/bin/env" && joined.includes("changeCount")) {
      return { code: 0, stdout: `${clipboardCount}\n`, stderr: "" };
    }
    if (cmd === "/usr/bin/env" && joined.includes("clipboard info")) {
      return { code: 0, stdout: clipboardTypes, stderr: "" };
    }
    if (cmd === "/usr/bin/env" && joined.includes("mktemp -t fm-decisions-clipboard")) {
      return { code: 0, stdout: "/tmp/fake-clip-file", stderr: "" };
    }
    if (cmd === "/usr/bin/env" && joined.includes("pbcopy") && !joined.includes("< \"$1\"")) {
      clipboardContent = args[args.length - 1];
      clipboardCount += 1;
      return { code: 0, stdout: "", stderr: "" };
    }
    if (cmd === "/usr/bin/env" && joined.includes("pbcopy < \"$1\"")) {
      clipboardContent = "original clipboard";
      clipboardCount += 1;
      return { code: 0, stdout: "", stderr: "" };
    }
    if (cmd === "/usr/bin/env" && joined.includes("rm -f")) {
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: `unexpected exec: ${cmd} ${joined}` };
  };

  const theme = new Proxy({}, { get: (_t, k) => `#${String(k).slice(0, 6).padEnd(6, "0")}` });
  const scope = {
    ...stateMod,
    View: class {},
    div: makeElement,
    v_flex: makeElement,
    h_flex: makeElement,
    ScrollHandle: { new: () => { const calls = []; return { calls, scroll_to_item: (i) => { calls.push(i); } }; } },
    TextareaState: { new: () => textareaState },
    Textarea: { new: makeElement },
    props: () => ({ home, overlay: overlayId }),
    checking: () => checkMode,
    layout: () => layoutObj,
    theme: () => theme,
    settings: () => ({ font_size: 14 }),
    focused: () => ({ terminal: paneTerminal }),
    shared: (k) => sharedState.get(k),
    setShared: (k, v) => { sharedState.set(k, v); return null; },
    localStorage: storage,
    sessionStorage: storage,
    run: (name, args) => {
      commands.push({ name, args });
      if (name === "agent.focus") focusedWhileEnterDown ||= enterHeld;
      if (name === "terminal.paste") pastedWhileEnterDown ||= enterHeld;
      if (name === "agent.focus") {
        setImmediate(() => {
          paneTerminal = args.terminal;
          if (view.closed || agentFocusMovesKeyboard) setKeyboard(args.terminal);
        });
      }
      if (name === "terminal.paste") {
        assert.equal(paneTerminal, terminalId);
        pastedLines.push(clipboardContent);
      }
    },
    closeOverlay: (id) => {
      commands.push({ name: "closeOverlay", args: { id } });
      closedOverlays.push(id);
      setKeyboard(paneTerminal);
      view.close();
    },
    exec: defaultExec,
    readTextFile: defaultReadTextFile,
    watchFolder: (dir) => {
      let resolveWatch;
      const p = new Promise((r) => { resolveWatch = r; });
      p.dir = dir;
      p.trigger = (paths) => resolveWatch(paths);
      p.cancel = () => { p.cancelled = true; resolveWatch([]); };
      watches.push(p);
      return p;
    },
    Date,
    Promise,
    Map,
    Set,
    JSON,
    Number,
    String,
    Object,
    Array,
    Math,
    Error,
    RegExp,
    Boolean,
    queueMicrotask,
  };

  const FmDecisions = vm.runInNewContext(`${source}\nFmDecisions;`, scope);
  const view = new FmDecisions();
  view.init({}, cx);
  const flush = async () => {
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setImmediate(r));
    }
  };
  await flush();

  return {
    view,
    cx,
    flush,
    render: () => collectDrawn(view.render()),
    clipboard: () => clipboardContent,
    keyDown: (key, modifiers = {}, extra = {}) => {
      if (key === "enter") enterHeld = true;
      if (keyboard === "dialog") return;
      if (keyboard === "editor" && key === "enter") {
        const secondary = Boolean(modifiers.platform);
        if (!secondary || submitAddsNewline) {
          const { start, end } = textareaRange;
          textareaVal = `${textareaVal.slice(0, start)}\n${textareaVal.slice(end)}`;
          textareaRange = { start: start + 1, end: start + 1 };
          textareaState.emit("change");
        }
        textareaState.emit("submit", { secondary, shift: false });
        return;
      }
      if (!["popup", "editor"].includes(keyboard)) { terminalKeys.push(key); return; }
      collectDrawn(view.render()).find((x) => x.id === "fm-decisions-root").keyDown({ key, modifiers, ...extra }, cx);
    },
    // `delivered: false` models a key-up the popup never hears, such as one lost while Cmd is down.
    keyUp: (key, modifiers = {}, { delivered = true } = {}) => {
      if (key === "enter") enterHeld = false;
      if (!delivered || !["popup", "editor"].includes(keyboard)) return;
      collectDrawn(view.render()).find((x) => x.id === "fm-decisions-root").keyUp({ key, modifiers }, cx);
    },
    press(key, modifiers = {}) { this.keyDown(key, modifiers); this.keyUp(key, modifiers); },
    expireTimers: (ms) => {
      for (const t of longTimers) if (t.ms === ms && !t.cancelled) { t.cancelled = true; t.fn(cx); }
    },
    advanceTimers: (ms) => {
      clock += ms;
      for (const t of longTimers) if (t.dueAt <= clock && !t.cancelled) { t.cancelled = true; t.fn(cx); }
    },
    focusedWhileEnterDown: () => focusedWhileEnterDown,
    pastedWhileEnterDown: () => pastedWhileEnterDown,
    detailScrollTarget: () =>
      collectDrawn(view.render()).find((x) => x.id === "decision-detail-scroll").childIds[view.detailScroll.calls.at(-1)],
    terminalKeys,
    keyboard: () => keyboard,
    setPaneTerminal: (t) => { paneTerminal = t; },
    clickTerminal: () => setKeyboard(paneTerminal),
    byId: (id) => collectDrawn(view.render()).find((x) => x.id === id),
    textareaState,
    pastedLines,
    commands,
    closedOverlays,
    execCalls,
    readCalls,
    watches,
    isTextareaReleased: () => textareaReleased,
    setNextFiles: (arr) => { fileQueue = [...arr]; },
    typeFreeText: (text) => {
      textareaState.focus();
      textareaState.set_value(text);
      textareaState.emit("change");
    },
  };
}

test("fm-decisions mod.json declares content-fit native overlay dialog and command palette entry", async () => {
  const manifest = JSON.parse(await readFile(new URL("mods/fm-decisions/mod.json", repoRoot), "utf8"));
  assert.equal(manifest.place, "none");
  assert.equal(manifest.overlay?.kind, "dialog");
  assert.equal(manifest.overlay?.width, 720);
  assert.equal(Object.hasOwn(manifest.overlay ?? {}, "height"), false, "omitting height enables Herdr dialog fit-content up to its 0.85 window-height cap");
  const entry = manifest.palette?.find((p) => p.command === "mod.open" && p.args?.name === "fm-decisions");
  assert.ok(entry, "palette entry for mod.open fm-decisions must exist");
});

test("FmDecisions skips side effects in checking() mode and cleans up state watcher and textarea on close()", async () => {
  const checked = await mountDecisions({ checkMode: true, file: makeChatAsksJson([]) });
  assert.equal(checked.readCalls.length, 0);
  assert.equal(checked.execCalls.length, 0);
  assert.equal(checked.watches.length, 0);
  assert.ok(checked.byId("fm-decisions-root"));

  const live = await mountDecisions({ file: makeChatAsksJson([makeAsk()]) });
  assert.equal(live.watches.length, 1);
  assert.equal(live.watches[0].dir, "/fictional/firstmate/state");
  live.view.close();
  assert.equal(live.watches[0].cancelled, true);
  assert.equal(live.isTextareaReleased(), true);
});

test("FmDecisions shows 'No question is waiting in chat' for missing file or valid empty asks list, and renders updated_at in the header", async () => {
  const missing = await mountDecisions({ file: null });
  assert.equal(missing.byId("decisions-error-banner"), undefined);
  assert.equal(missing.byId("decisions-updated"), undefined);
  assert.match(missing.byId("decisions-empty")?.text ?? "", /No question is waiting in chat/);

  const emptyValid = await mountDecisions({ file: makeChatAsksJson([], { updated_at: "2026-12-01T03:00:00Z" }) });
  assert.equal(emptyValid.byId("decisions-error-banner"), undefined);
  assert.equal(emptyValid.byId("decisions-updated")?.text, "Updated 2026-12-01 12:00:00");
  assert.match(emptyValid.byId("decisions-empty")?.text ?? "", /No question is waiting in chat/);

  const withAsk = await mountDecisions({ file: makeChatAsksJson([makeAsk()], { updated_at: "2026-12-01T04:15:30Z" }) });
  assert.equal(withAsk.byId("decisions-updated")?.text, "Updated 2026-12-01 13:15:30");

  // An existing blank or whitespace-only file is invalid JSON, not an empty list.
  for (const blank of ["", "   \n"]) {
    const app = await mountDecisions({ file: blank });
    assert.match(app.byId("decisions-error-banner")?.text ?? "", /Invalid JSON/i);
    assert.ok(app.byId("decisions-load-failed"));
    assert.equal(app.byId("decisions-empty"), undefined);
  }
});

test("FmDecisions header shows the file's own KST calendar date and keeps it across refreshes", async () => {
  for (const [updated_at, shown] of [
    ["2020-02-28T15:30:00Z", "Updated 2020-02-29 00:30:00"],
    ["2025-12-31T23:59:59.500+09:00", "Updated 2025-12-31 23:59:59"],
  ]) {
    const app = await mountDecisions({ file: makeChatAsksJson([makeAsk()], { updated_at }) });
    assert.equal(app.byId("decisions-updated")?.text, shown);
    app.byId("decisions-refresh").click({}, app.cx);
    await app.flush();
    assert.equal(app.byId("decisions-updated")?.text, shown);
  }
});

test("FmDecisions omits an absent or unusable updated_at without blocking questions, the empty state, or drafts", async () => {
  const unusable = [
    null, 1796095826, true, {}, [], ["2026-12-01T03:00:00Z"], "", "  ", "5", "yesterday", "12:00:00",
    "2026-12-01", "2026-12-01T03:00:00", "2026-13-01T03:00:00Z",
  ];
  for (const updated_at of unusable) {
    const label = JSON.stringify(updated_at);
    const empty = await mountDecisions({ file: makeChatAsksJson([], { updated_at }) });
    assert.equal(empty.byId("decisions-updated"), undefined, label);
    assert.equal(empty.byId("decisions-error-banner"), undefined, label);
    assert.ok(empty.byId("decisions-empty"), label);
  }

  for (const file of [
    JSON.stringify({ schema: "fm-chat-asks.v1", asks: [makeAsk()] }),
    ...unusable.map((updated_at) => makeChatAsksJson([makeAsk()], { updated_at })),
  ]) {
    const app = await mountDecisions({ file });
    assert.equal(app.byId("decisions-updated"), undefined, file);
    assert.equal(app.byId("decisions-error-banner"), undefined, file);
    assert.ok(app.byId("decision-row-ask-cost-edit"), file);
    app.press("1");
    app.byId("decision-opt-B").click({}, app.cx);
    app.byId("decision-draft-submit").click({}, app.cx);
    await app.flush();
    assert.deepEqual(app.pastedLines, ["[Chat answer] ask-cost-edit: B Side-panel form "], file);
  }
});

test("FmDecisions clears stale rows and surfaces an error on bad JSON or unknown schema, then recovers when fixed", async () => {
  const valid = makeChatAsksJson([
    makeAsk({ id: "ask-1", question: "First question" }),
    makeAsk({ id: "ask-2", question: "Second question" }),
  ]);

  // Initial load failure shows error and no empty-list claim.
  const initialBad = await mountDecisions({ file: "{bad json" });
  assert.ok(initialBad.byId("decisions-error-banner"));
  assert.ok(initialBad.byId("decisions-load-failed"));
  assert.equal(initialBad.byId("decisions-empty"), undefined);

  // Subsequent blank file, bad JSON, or unknown schema clears prior rows completely (no stale rows!).
  for (const bad of ["", "   \n", "{corrupted", JSON.stringify({ schema: "fm-chat-asks.v99", asks: [] })]) {
    const app = await mountDecisions({ files: [valid, bad, valid] });
    assert.ok(app.byId("decision-row-ask-1"));
    assert.ok(app.byId("decision-row-ask-2"));

    app.byId("decisions-refresh").click({}, app.cx);
    await app.flush();
    assert.ok(app.byId("decisions-error-banner"));
    assert.ok(app.byId("decisions-load-failed"));
    assert.equal(app.byId("decision-row-ask-1"), undefined, "stale rows must be cleared on invalid file");
    assert.equal(app.byId("decision-row-ask-2"), undefined, "stale rows must be cleared on invalid file");

    // Recovers cleanly on next valid read.
    app.byId("decisions-refresh").click({}, app.cx);
    await app.flush();
    assert.equal(app.byId("decisions-error-banner"), undefined);
    assert.ok(app.byId("decision-row-ask-1"));
    assert.ok(app.byId("decision-row-ask-2"));
  }
});

test("FmDecisions keeps rejecting a control character in an id or option key on every refresh and before paste", async () => {
  for (const ask of [
    makeAsk({ id: "bad\nid" }),
    makeAsk({ options: [{ key: "bad\nkey", label: "One" }] }),
  ]) {
    const app = await mountDecisions({ file: makeChatAsksJson([ask]) });
    for (let i = 0; i < 4; i++) {
      assert.ok(app.byId("decisions-load-failed"));
      assert.equal(app.render().some((x) => x.id?.startsWith("decision-row-")), false);
      app.byId("decisions-refresh").click({}, app.cx);
      await app.flush();
    }

    const drafting = await mountDecisions({ files: [twoAsks(), makeChatAsksJson([ask])] });
    startDraft(drafting);
    await drafting.flush();
    assert.deepEqual(drafting.commands, []);
    assert.deepEqual(drafting.pastedLines, []);
    drafting.press("r");
    await drafting.flush();
    assert.ok(drafting.byId("decisions-load-failed"));
  }
});

test("FmDecisions treats an unreadable or invalid file as unknown in the detail page, and only a successful re-read as gone", async () => {
  for (const bad of ["{corrupted", JSON.stringify({ schema: "fm-chat-asks.v99", asks: [] }), new Error("permission denied")]) {
    const app = await mountDecisions({ files: [twoAsks(), bad, twoAsks(), makeChatAsksJson([])] });
    app.press("1");
    app.byId("decision-opt-B").click({}, app.cx);

    app.press("r");
    await app.flush();
    assert.match(app.byId("decisions-load-failed")?.text ?? "", /Could not load chat questions/);
    assert.match(app.byId("decision-position")?.text ?? "", /Could not load/);
    assert.equal(app.byId("decision-gone"), undefined);
    assert.doesNotMatch(app.byId("fm-decisions-root").text, /no longer waiting|First ask/);
    assert.equal(app.byId("decision-draft-submit"), undefined);

    app.press("r");
    await app.flush();
    assert.equal(app.byId("decisions-load-failed"), undefined);
    assert.equal(app.byId("detail-ask-id")?.text, "ask-1");
    assert.ok(app.byId("decision-draft-submit")?.click);

    app.press("r");
    await app.flush();
    assert.equal(app.byId("decisions-load-failed"), undefined);
    assert.match(app.byId("decision-gone")?.text ?? "", /no longer waiting/);
    assert.match(app.byId("decision-position")?.text ?? "", /no longer waiting/);
  }
});

test("FmDecisions drafts a preset whose key is \"free\" and keeps it separate from a written reply", async () => {
  const file = makeChatAsksJson([
    makeAsk({
      id: "ask-tier",
      options: [{ key: "free", label: "Free tier" }, { key: "paid", label: "Paid tier" }],
      recommended: "free",
    }),
  ]);

  const preset = await mountDecisions({ file });
  preset.press("1");
  preset.byId("decision-opt-free").click({}, preset.cx);
  assert.equal(preset.byId("decision-free-editor"), undefined);
  preset.byId("decision-draft-submit").click({}, preset.cx);
  await preset.flush();
  assert.deepEqual(preset.pastedLines, ["[Chat answer] ask-tier: free Free tier "]);

  const written = await mountDecisions({ file });
  written.press("1");
  written.byId("decision-opt-free").click({}, written.cx);
  written.byId("decision-free-choice").click({}, written.cx);
  assert.ok(written.byId("decision-free-editor"));
  assert.equal(written.byId("decision-draft-submit")?.click, null);
  written.typeFreeText("start free, review in a month");
  written.byId("decision-draft-submit").click({}, written.cx);
  await written.flush();
  assert.deepEqual(written.pastedLines, ["[Chat answer] ask-tier: start free, review in a month "]);

  const back = await mountDecisions({ file });
  back.press("1");
  back.byId("decision-free-choice").click({}, back.cx);
  back.typeFreeText("unused words");
  back.byId("decision-opt-free").click({}, back.cx);
  back.byId("decision-draft-submit").click({}, back.cx);
  await back.flush();
  assert.deepEqual(back.pastedLines, ["[Chat answer] ask-tier: free Free tier "]);
});

test("FmDecisions watches state/ for chat-asks.json updates while ignoring unrelated state files", async () => {
  const first = makeChatAsksJson([makeAsk({ id: "ask-1", question: "Initial ask" })]);
  const second = makeChatAsksJson([makeAsk({ id: "ask-2", question: "Updated ask" })]);
  const app = await mountDecisions({ files: [first, second] });
  assert.equal(app.readCalls.length, 1);
  assert.ok(app.byId("decision-row-ask-1"));

  // Unrelated file in state/ does not trigger a reload.
  app.watches[0].trigger(["/fictional/firstmate/state/other.status"]);
  await app.flush();
  assert.equal(app.readCalls.length, 1);
  assert.ok(app.byId("decision-row-ask-1"));

  // chat-asks.json change triggers an immediate reload.
  app.watches.at(-1).trigger(["/fictional/firstmate/state/chat-asks.json"]);
  await app.flush();
  assert.equal(app.readCalls.length, 2);
  assert.equal(app.byId("decision-row-ask-1"), undefined);
  assert.ok(app.byId("decision-row-ask-2"));
});

test("FmDecisions List-first flow: preserves file order, renders optional detail and recommendation, navigates, and closes", async () => {
  const file = makeChatAsksJson([
    makeAsk({ id: "ask-b", question: "Question B first in file", detail: "Detail for B", recommended: "B" }),
    makeAsk({ id: "ask-a", question: "Question A second in file", detail: null, recommended: null }),
  ]);
  const app = await mountDecisions({ file });

  assert.ok(app.byId("decisions-list-view"));
  const rows = app.render().filter((x) => x.id?.startsWith("decision-row-title-")).map((x) => x.text);
  assert.deepEqual(rows, ["Question B first in file", "Question A second in file"]);
  assert.equal(app.byId("decision-num-1")?.text, "1");
  assert.equal(app.byId("decision-num-2")?.text, "2");
  assert.equal(app.byId("decision-rec-ask-b")?.text, "Rec: B");
  assert.equal(app.byId("decision-rec-ask-a"), undefined);

  // Open row 1 (has detail and recommendation).
  app.press("1");
  assert.ok(app.byId("decisions-detail-view"));
  assert.equal(app.byId("detail-title")?.text, "Question B first in file");
  assert.match(app.byId("detail-ask-detail")?.text ?? "", /Detail for B/);
  assert.match(app.byId("detail-recommendation")?.text ?? "", /B · Side-panel form/);

  // Go back, open row 2 (omits detail and recommendation).
  app.byId("decision-back").click({}, app.cx);
  assert.ok(app.byId("decisions-list-view"));
  app.press("2");
  assert.equal(app.byId("detail-title")?.text, "Question A second in file");
  assert.equal(app.byId("detail-ask-detail"), undefined);
  assert.equal(app.byId("detail-recommendation"), undefined);

  // Close via × and via Esc.
  app.byId("decisions-close").click({}, app.cx);
  app.byId("fm-decisions-root").keyDown({ key: "escape", modifiers: {} }, app.cx);
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1", "overlay-decisions-1"]);
});

test("FmDecisions routes by stable ask ID across file reorder and never runs Board snapshots, Enter, or merges", async () => {
  const initialFile = makeChatAsksJson([
    makeAsk({ id: "ask-alpha", question: "Alpha choice" }),
    makeAsk({
      id: "ask-merge-review",
      question: "Approve merge of PR #42?",
      options: [
        { key: "A", label: "Approve merge" },
        { key: "B", label: "Hold for review" },
      ],
      recommended: "A",
    }),
  ]);
  const reorderedFile = makeChatAsksJson([
    makeAsk({ id: "ask-urgent-new", question: "New top question" }),
    makeAsk({ id: "ask-alpha", question: "Alpha choice" }),
    makeAsk({
      id: "ask-merge-review",
      question: "Approve merge of PR #42?",
      options: [
        { key: "A", label: "Approve merge" },
        { key: "B", label: "Hold for review" },
      ],
      recommended: "A",
    }),
  ]);

  const app = await mountDecisions({ files: [initialFile, reorderedFile] });
  app.press("2");
  assert.equal(app.byId("detail-ask-id")?.text, "ask-merge-review");

  // Refresh while on detail page -> list reorders, ask-merge-review shifts from #2 to #3, detail stays locked on it.
  app.byId("decisions-refresh").click({}, app.cx);
  await app.flush();
  assert.equal(app.byId("detail-ask-id")?.text, "ask-merge-review");
  assert.match(app.byId("decision-position")?.text ?? "", /#3 of 3/);

  app.byId("decision-opt-A").click({}, app.cx);
  app.byId("decision-draft-submit").click({}, app.cx);
  await app.flush();

  assert.deepEqual(app.pastedLines, ["[Chat answer] ask-merge-review: A Approve merge "]);
  assert.deepEqual(app.commands.map((c) => [c.name, c.args?.terminal ?? c.args?.id]), [
    ["agent.focus", "t-firstmate"],
    ["terminal.paste", undefined],
    ["closeOverlay", "overlay-decisions-1"],
    ["agent.focus", "t-firstmate"],
  ]);

  // Reads only state/chat-asks.json; never runs fm-fleet-snapshot.sh, hc send, or gh/git merge.
  assert.equal(app.readCalls.every((p) => p === "/fictional/firstmate/state/chat-asks.json"), true);
  const home = "/fictional/firstmate";
  const isShell = ({ args }) => args[1] === "sh";
  const argvs = new Set(app.execCalls.filter((e) => !isShell(e)).map(({ cmd, args }) => [cmd, ...args].join(" ")));
  assert.deepEqual([...argvs].sort(), [
    `/usr/bin/env FM_HOME=${home} ${home}/bin/fm-inbox.sh ready`,
    "/usr/bin/env LC_ALL=en_US.UTF-8 osascript -e clipboard info",
    '/usr/bin/env LC_ALL=en_US.UTF-8 osascript -l JavaScript -e ObjC.import("AppKit"); $.NSPasteboard.generalPasteboard.changeCount',
    "hc get t-firstmate --json",
    "hc ls --json",
  ]);
  const shellWords = app.execCalls.filter(isShell).flatMap(({ args }) =>
    args[3].split(/\|\||&&|[;|{}]|\$\(|\)/).map((part) => part.trim().replace(/^(if|then) /, "").split(/[\s=]/)[0]));
  const allowed = ["[", "exit", "f", "fi", "mktemp", "pbcopy", "pbpaste", "printf", "rm", "s", ""];
  assert.deepEqual([...new Set(shellWords)].filter((w) => !allowed.includes(w)), []);
  assert.ok(shellWords.includes("pbcopy"));

  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
  assert.equal(app.clipboard(), "original clipboard");
  assert.deepEqual(app.terminalKeys, []);
});

test("FmDecisions handles multiline free text without inventing an option key, closes on success, and reopens as never drafted", async () => {
  const file = makeChatAsksJson([
    makeAsk({ id: "ask-1", question: "First question" }),
    makeAsk({ id: "ask-2", question: "Second question" }),
  ]);
  const storage = makeMemoryStorage();
  const sharedState = new Map();

  const app = await mountDecisions({ file, storage, sharedState });
  app.press("2");
  app.byId("decision-free-choice").click({}, app.cx);

  // While editor is focused, pressing "1" must NOT jump to ask-1.
  app.typeFreeText("Line 1: keep the pilot flag\nLine 2: revisit after 2 days");
  app.press("1");
  assert.equal(app.byId("detail-ask-id")?.text, "ask-2");

  app.byId("decision-draft-submit").click({}, app.cx);
  await app.flush();
  assert.deepEqual(app.pastedLines, [
    "[Chat answer] ask-2: Line 1: keep the pilot flag Line 2: revisit after 2 days ",
  ]);
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);

  // Reopening against the same still-pending file renders identically to a never-drafted popup.
  const reopened = await mountDecisions({ file, storage, sharedState });
  const fresh = await mountDecisions({ file });
  const presented = (popup) => popup.render().map(({ id, text, click }) => [id, text, Boolean(click)]);
  assert.ok(reopened.byId("decision-row-ask-2"));
  assert.deepEqual(presented(reopened), presented(fresh));
  for (const popup of [reopened, fresh]) popup.press("2");
  assert.equal(reopened.byId("detail-ask-id")?.text, "ask-2");
  assert.deepEqual(presented(reopened), presented(fresh));
  for (const popup of [reopened, fresh]) popup.byId("decision-free-choice").click({}, popup.cx);
  assert.deepEqual(presented(reopened), presented(fresh));
  assert.equal(reopened.textareaState.value(), "");
});

test("FmDecisions succeeds when agent.focus moves keyboard focus to the target terminal, but refuses pre-handoff focus loss or target terminal drift", async () => {
  const file = makeChatAsksJson([makeAsk({ id: "ask-1" })]);

  // 1. agent.focus moves modeled keyboard focus to t-firstmate (default agentFocusMovesKeyboard: true) -> succeeds!
  const moved = await mountDecisions({ file, agentFocusMovesKeyboard: true });
  moved.press("1");
  moved.byId("decision-opt-A").click({}, moved.cx);
  moved.byId("decision-draft-submit").click({}, moved.cx);
  await moved.flush();
  assert.deepEqual(moved.pastedLines, ["[Chat answer] ask-1: A Inline cell editor "]);
  assert.deepEqual(moved.closedOverlays, ["overlay-decisions-1"]);

  // 2. Pre-handoff keyboard loss (before agent.focus) -> refuses without pasting and reclaims popup focus.
  let preLost;
  preLost = await mountDecisions({
    file,
    execHandler: async (_cmd, args) => {
      if (args.join(" ").includes("clipboard info")) preLost.clickTerminal();
    },
  });
  preLost.press("1");
  preLost.byId("decision-opt-A").click({}, preLost.cx);
  preLost.byId("decision-draft-submit").click({}, preLost.cx);
  await preLost.flush();
  assert.deepEqual(preLost.pastedLines, []);
  assert.equal(preLost.clipboard(), "original clipboard");
  assert.match(preLost.byId("decision-action-error")?.text ?? "", /lost the keyboard/);
  assert.equal(preLost.keyboard(), "popup");
  assert.deepEqual(preLost.closedOverlays, []);

  // 3. Target terminal drifts to another pane after agent.focus -> refuses before terminal.paste and restores clipboard.
  let drifted;
  drifted = await mountDecisions({
    file,
    execHandler: async (_cmd, args) => {
      if (args.join(" ").includes('"$1" | pbcopy')) drifted.setPaneTerminal("t-other");
    },
  });
  drifted.press("1");
  drifted.byId("decision-opt-A").click({}, drifted.cx);
  drifted.byId("decision-draft-submit").click({}, drifted.cx);
  await drifted.flush();
  assert.deepEqual(drifted.pastedLines, []);
  assert.equal(drifted.clipboard(), "original clipboard");
  assert.match(drifted.byId("decision-action-error")?.text ?? "", /Firstmate terminal focus changed/);
  assert.equal(drifted.keyboard(), "popup");
  assert.deepEqual(drifted.closedOverlays, []);
});

test("FmDecisions resolves home in props > layout > blank public-safe default order", async () => {
  const file = makeChatAsksJson([makeAsk({ id: "ask-layout", question: "Opened via Cmd+K" })]);
  const layoutObj = {
    id: "root",
    children: [
      { id: "board", type: "block", content: { mod: "fm-board", props: { home: "/fictional/from-layout" } } },
    ],
  };

  // props().home takes precedence over layout().
  const fromProps = await mountDecisions({ file, home: "/fictional/from-props", layoutObj });
  assert.equal(fromProps.readCalls[0], "/fictional/from-props/state/chat-asks.json");

  // Falls back to layout() fm-board block when props().home is empty.
  const fromLayout = await mountDecisions({ file, home: "", layoutObj });
  assert.equal(fromLayout.byId("decision-row-title-ask-layout")?.text, "Opened via Cmd+K");
  assert.equal(fromLayout.readCalls[0], "/fictional/from-layout/state/chat-asks.json");

  // With both blank, public-safe DEFAULT_HOME is blank -> shows setup card without reading files.
  const none = await mountDecisions({ file, home: "", layoutObj: { id: "root", children: [] } });
  assert.ok(none.byId("decisions-no-home"));
  none.byId("decisions-refresh").click({}, none.cx);
  await none.flush();
  assert.deepEqual(none.readCalls, []);
  assert.deepEqual(none.execCalls, []);
});

test("FmDecisions supports free-text-only asks and closes cleanly after drafting", async () => {
  const file = makeChatAsksJson([
    makeAsk({
      id: "ask-free-only",
      question: "What cache TTL should we use?",
      detail: "No presets — specify TTL and rollout note.",
      options: [],
      recommended: null,
    }),
  ]);

  const app = await mountDecisions({ file });
  app.press("1");
  assert.ok(app.byId("decision-free-editor"));
  assert.equal(app.render().some((x) => x.id.startsWith("decision-opt-")), false);
  assert.equal(app.byId("decision-draft-submit")?.click, null);

  app.typeFreeText("Use 15m TTL\nRoll out to staging first");
  app.byId("decision-draft-submit").click({}, app.cx);
  await app.flush();
  assert.deepEqual(app.pastedLines, ["[Chat answer] ask-free-only: Use 15m TTL Roll out to staging first "]);
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
  assert.deepEqual(app.commands.map((c) => c.name), ["agent.focus", "terminal.paste", "closeOverlay", "agent.focus"]);
});

test("FmDecisions stays open with an error when Firstmate terminal is absent or the clipboard would not survive", async () => {
  const file = makeChatAsksJson([makeAsk({ id: "ask-err", question: "Error test" })]);

  const noTerm = await mountDecisions({ file, terminalId: null });
  noTerm.press("1");
  noTerm.byId("decision-opt-A").click({}, noTerm.cx);
  noTerm.byId("decision-draft-submit").click({}, noTerm.cx);
  await noTerm.flush();
  assert.match(noTerm.byId("decision-action-error")?.text ?? "", /Could not find the live Firstmate terminal/i);
  assert.deepEqual(noTerm.closedOverlays, []);
  assert.deepEqual(noTerm.pastedLines, []);

  for (const types of ["TIFF picture, 1234", "«class PDF », 9, string, 3", "«class BMP », 9", "«class heic», 9",
    "«class 8BPS», 9", "«class icns», 9", "«class jp2 », 9", "alias, 9", "«class fss », 9", "«class furl», 9", "«class RTFD», 9, string, 3"]) {
    const app = await mountDecisions({ file, clipboardTypes: types });
    app.press("1");
    app.byId("decision-opt-A").click({}, app.cx);
    app.byId("decision-draft-submit").click({}, app.cx);
    await app.flush();
    assert.match(app.byId("decision-action-error")?.text ?? "", /Clipboard holds an image or file/i, types);
    assert.deepEqual(app.closedOverlays, []);
    assert.deepEqual(app.pastedLines, []);
  }
  const url = await mountDecisions({ file, clipboardTypes: "«class urln», 9, string, 3" });
  url.press("1");
  url.byId("decision-opt-A").click({}, url.cx);
  url.byId("decision-draft-submit").click({}, url.cx);
  await url.flush();
  assert.equal(url.pastedLines.length, 1);
  assert.deepEqual(url.closedOverlays, ["overlay-decisions-1"]);
});

const twoAsks = () => makeChatAsksJson([
  makeAsk({ id: "ask-1", question: "First ask" }),
  makeAsk({ id: "ask-2", question: "Second ask" }),
]);

function startDraft(app) {
  app.press("1");
  app.byId("decision-opt-A").click({}, app.cx);
  app.byId("decision-draft-submit").click({}, app.cx);
}

test("FmDecisions presents an updated ask as a fresh question with no inherited unsent choice or text", async () => {
  const before = makeChatAsksJson([makeAsk({ id: "ask-again", question: "Original question?" })]);
  const updated = makeChatAsksJson([makeAsk({ id: "ask-again", question: "Updated question?" })]);
  const app = await mountDecisions({ files: [before, updated, updated] });

  app.press("1");
  app.byId("decision-free-choice").click({}, app.cx);
  app.typeFreeText("draft for old question");

  app.byId("decisions-refresh").click({}, app.cx);
  await app.flush();
  assert.ok(app.byId("decision-gone"));
  app.press("backspace");
  app.press("1");
  assert.equal(app.byId("decision-draft-submit")?.click, null, "no option is preselected");
  assert.equal(app.textareaState.value(), "");
  app.byId("decision-opt-B").click({}, app.cx);
  app.byId("decision-draft-submit").click({}, app.cx);
  await app.flush();
  assert.equal(app.pastedLines.at(-1), "[Chat answer] ask-again: B Side-panel form ");
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
});

test("FmDecisions runs one draft at a time and blocks navigation and closing until clipboard restore finishes", async () => {
  const gate = (match) => {
    const g = { reached: false };
    g.opened = new Promise((resolve) => { g.open = resolve; });
    g.handler = async (_cmd, args) => {
      if (args.join(" ").includes(match)) { g.reached = true; await g.opened; }
    };
    return g;
  };

  const lookup = gate("fm-inbox.sh");
  const one = await mountDecisions({ file: twoAsks(), execHandler: lookup.handler });
  one.press("2");
  one.byId("decision-opt-B").click({}, one.cx);
  assert.ok(one.byId("decision-draft-submit")?.click);
  one.press("1");
  one.byId("decision-opt-A").click({}, one.cx);
  const submit = one.byId("decision-draft-submit");
  submit.click({}, one.cx);
  submit.click({}, one.cx);
  one.press("2");
  assert.equal(one.byId("decision-draft-submit")?.click, null);
  lookup.open();
  await one.flush();
  await one.flush();
  assert.deepEqual(one.pastedLines, ["[Chat answer] ask-1: A Inline cell editor "]);
  assert.deepEqual(one.closedOverlays, ["overlay-decisions-1"]);

  const restore = gate('pbcopy < "$1"');
  const two = await mountDecisions({ file: twoAsks(), execHandler: restore.handler, agentFocusMovesKeyboard: false });
  two.press("1");
  two.byId("decision-opt-A").click({}, two.cx);
  two.byId("decision-draft-submit").click({}, two.cx);
  await two.flush();
  assert.equal(restore.reached, true);
  two.byId("decisions-close").click({}, two.cx);
  two.byId("decision-back").click({}, two.cx);
  two.byId("decision-free-choice").click({}, two.cx);
  for (const key of ["escape", "backspace", "2", "enter"]) two.press(key);
  assert.deepEqual(two.closedOverlays, []);
  assert.equal(two.byId("detail-ask-id")?.text, "ask-1");
  assert.equal(two.byId("decision-free-editor"), undefined);
  restore.open();
  await two.flush();
  assert.equal(two.clipboard(), "original clipboard");
  assert.deepEqual(two.terminalKeys, []);
  assert.deepEqual(two.closedOverlays, ["overlay-decisions-1"]);
});

test("a successful draft closes the popup and issues agent.focus for Firstmate without tracking keys other than Enter", async () => {
  const app = await mountDecisions({ file: twoAsks() });
  app.keyDown("!", { shift: true });
  startDraft(app);
  await app.flush();

  assert.equal(app.pastedLines.length, 1);
  assert.equal(app.clipboard(), "original clipboard");
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
  assert.deepEqual(app.commands.map((c) => [c.name, c.args?.terminal ?? c.args?.id]), [
    ["agent.focus", "t-firstmate"],
    ["terminal.paste", undefined],
    ["closeOverlay", "overlay-decisions-1"],
    ["agent.focus", "t-firstmate"],
  ]);
  assert.deepEqual(app.terminalKeys, []);
});

test("a draft that fails leaves the popup open and usable without pasting", async () => {
  for (const match of ["mktemp", '"$1" | pbcopy']) {
    const app = await mountDecisions({
      file: twoAsks(),
      execHandler: async (_cmd, args) => (args.join(" ").includes(match) ? { code: 3, stdout: "", stderr: "" } : undefined),
    });
    startDraft(app);
    await app.flush();
    assert.deepEqual(app.commands.map((c) => c.name), ["agent.focus"]);
    assert.deepEqual(app.pastedLines, []);
    assert.deepEqual(app.closedOverlays, []);
    assert.ok(app.byId("decision-action-error"));
    app.press("enter");
    app.press("2");
    assert.deepEqual(app.terminalKeys, []);
    assert.equal(app.byId("detail-ask-id")?.text, "ask-2");
  }
});

test("a reply changed while its draft is prepared is never pasted as it was", async () => {
  const choose = (option) => (app) => app.byId(`decision-opt-${option}`).click({}, app.cx);
  const write = (text) => (app) => {
    app.byId("decision-free-choice").click({}, app.cx);
    app.typeFreeText(text);
  };
  const leaveEditor = (app) => {
    app.textareaState.blur();
    app.view.handle.focus();
  };
  const cases = [
    { start: choose("A"), change: choose("B"), redraft: "ask-1: B Side-panel form" },
    { start: choose("A"), change: (app) => { write("my words")(app); leaveEditor(app); }, redraft: "ask-1: my words" },
    { start: write("first words"), change: choose("B"), redraft: "ask-1: B Side-panel form" },
    {
      start: write("first words"),
      change: (app) => { app.typeFreeText("corrected words"); leaveEditor(app); },
      redraft: "ask-1: corrected words",
    },
    { start: choose("A"), change: (app) => { app.press("2"); choose("B")(app); }, redraft: "ask-2: B Side-panel form" },
    {
      start: choose("A"),
      change: (app) => { app.press("backspace"); app.press("2"); write("other words")(app); leaveEditor(app); },
      redraft: "ask-2: other words",
    },
  ];
  for (const stage of ["fm-inbox.sh", "chat-asks.json"]) {
    for (const { start, change, redraft } of cases) {
      let open;
      let armed = false;
      let reached = false;
      const opened = new Promise((resolve) => { open = resolve; });
      const app = await mountDecisions({
        file: twoAsks(),
        execHandler: stage === "fm-inbox.sh"
          ? async (_cmd, args) => {
              if (!armed || !args.join(" ").includes(stage)) return;
              reached = true;
              await opened;
            }
          : null,
        readHandler: stage === "chat-asks.json"
          ? async (path) => {
              if (!armed || !path.endsWith(stage)) return undefined;
              reached = true;
              await opened;
              return undefined;
            }
          : null,
      });
      app.press("1");
      start(app);
      armed = true;
      app.byId("decision-draft-submit").click({}, app.cx);
      await app.flush();
      assert.equal(reached, true);
      change(app);
      armed = false;
      open();
      await app.flush();
      assert.deepEqual(app.pastedLines, []);
      assert.deepEqual(app.commands, []);
      assert.equal(app.clipboard(), "original clipboard");
      assert.deepEqual(app.closedOverlays, []);
      assert.match(app.byId("decision-action-error")?.text ?? "", /^ask-1: A reply changed while drafting, so nothing was drafted/);

      app.byId("decision-draft-submit").click({}, app.cx);
      await app.flush();
      assert.deepEqual(app.pastedLines, [`[Chat answer] ${redraft} `]);
      assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
    }
  }
});

test("a draft never takes the keyboard from an editor opened before the paste", async () => {
  for (const match of ["fm-inbox.sh", '"$1" | pbcopy']) {
    let app;
    let reached = false;
    app = await mountDecisions({
      file: twoAsks(),
      execHandler: async (_cmd, args) => {
        if (args.join(" ").includes("fm-inbox.sh")) {
          app.press("2");
          app.byId("decision-free-choice").click({}, app.cx);
          app.textareaState.blur();
          app.view.handle.focus();
        }
        if (reached || !args.join(" ").includes(match)) return;
        reached = true;
        app.typeFreeText("still typing");
      },
    });
    startDraft(app);
    await app.flush();
    assert.equal(app.keyboard(), "editor");
    assert.deepEqual(app.pastedLines, []);
    assert.equal(app.clipboard(), "original clipboard");
    assert.match(app.byId("decision-action-error")?.text ?? "", /^ask-1: A reply is being edited, so nothing was drafted/);
    assert.equal(app.textareaState.value(), "still typing");
    assert.deepEqual(app.closedOverlays, []);
  }
});

test("an ask removed, updated, or invalidated in state/chat-asks.json before paste is never pasted", async () => {
  const replacements = [
    makeChatAsksJson([makeAsk({ id: "ask-1", question: "A different question?" })]),
    makeChatAsksJson([makeAsk({ id: "ask-1", options: [{ key: "A", label: "Different label" }] })]),
    makeChatAsksJson([makeAsk({ id: "ask-2", question: "Only second remains" })]),
    makeChatAsksJson([]),
    null,
  ];
  for (const after of replacements) {
    const lookup = await mountDecisions({ files: [twoAsks(), after] });
    startDraft(lookup);
    await lookup.flush();
    assert.deepEqual(lookup.commands, [], "found by fresh file re-read before focusing Firstmate");
    assert.equal(lookup.execCalls.some((c) => c.args.join(" ").includes("clipboard info")), false);

    let late;
    let replaced = false;
    late = await mountDecisions({
      files: [twoAsks(), twoAsks(), after],
      execHandler: async (_cmd, args) => {
        if (replaced || !args.join(" ").includes('"$1" | pbcopy')) return;
        replaced = true;
        late.watches.at(-1).trigger(["/fictional/firstmate/state/chat-asks.json"]);
        await new Promise((r) => setImmediate(r));
      },
    });
    startDraft(late);
    await late.flush();
    for (const app of [lookup, late]) {
      assert.deepEqual(app.pastedLines, []);
      assert.match(app.byId("decision-action-error")?.text ?? "", /changed or is no longer waiting in chat, so nothing was drafted/);
      assert.deepEqual(app.closedOverlays, []);
      assert.equal(app.clipboard(), "original clipboard");
    }
  }

  // Bad JSON on fresh pre-paste re-read refuses paste AND clears stale rows.
  const broken = await mountDecisions({ files: [twoAsks(), "{bad json"] });
  startDraft(broken);
  await broken.flush();
  assert.deepEqual(broken.commands, []);
  assert.deepEqual(broken.pastedLines, []);
  assert.ok(broken.byId("decisions-error-banner"));
  assert.match(
    broken.byId("decision-action-error")?.text ?? "",
    /Could not load chat questions, so nothing was drafted: Invalid JSON/,
  );
  broken.press("backspace");
  assert.equal(broken.byId("decision-row-ask-1"), undefined, "stale rows cleared on pre-paste parse failure");

  // A refresh that fails while the paste is being prepared reports the load error, not that the ask is gone.
  for (const bad of ["{bad json", new Error("permission denied")]) {
    let late;
    let replaced = false;
    late = await mountDecisions({
      files: [twoAsks(), twoAsks(), bad],
      execHandler: async (_cmd, args) => {
        if (replaced || !args.join(" ").includes('"$1" | pbcopy')) return;
        replaced = true;
        late.watches.at(-1).trigger(["/fictional/firstmate/state/chat-asks.json"]);
        await new Promise((r) => setImmediate(r));
      },
    });
    startDraft(late);
    await late.flush();
    assert.deepEqual(late.pastedLines, []);
    assert.deepEqual(late.closedOverlays, []);
    assert.equal(late.clipboard(), "original clipboard");
    const shown = late.byId("decision-action-error")?.text ?? "";
    assert.match(shown, /Could not load chat questions, so nothing was drafted/);
    assert.doesNotMatch(shown, /no longer waiting/);
  }
});

test("an editor that stops being drawn returns modeled keyboard focus to the popup", async () => {
  const app = await mountDecisions({
    files: [twoAsks(), makeChatAsksJson([makeAsk({ id: "ask-2", question: "Only second remains" })])],
  });
  app.press("1");
  app.byId("decision-free-choice").click({}, app.cx);
  app.typeFreeText("half a reply");
  app.byId("decisions-refresh").click({}, app.cx);
  await app.flush();
  assert.ok(app.byId("decision-gone"));
  assert.equal(app.keyboard(), "popup");
  app.press("backspace");
  assert.ok(app.byId("decisions-list-view"));
});

test("the popup runs the same clipboard, focus, and paste commands as the Board's draft", async () => {
  const run = async (paste, { fail = "", types = "string, 3" } = {}) => {
    const trace = [];
    const cx = { timer: { after: (_ms, fn) => { setImmediate(() => fn(cx)); } }, notify() {} };
    const scope = {
      focused: () => ({ terminal: "t-firstmate" }),
      run: (name, args) => { trace.push([name, args?.terminal]); },
      exec: async (cmd, args) => {
        const joined = args.join(" ").replaceAll(/(fm-)?(board|decisions)-clipboard/g, "clipboard");
        trace.push([cmd, joined]);
        if (fail && joined.includes(fail)) return { code: 1, stdout: "", stderr: "" };
        if (joined.includes("changeCount")) return { code: 0, stdout: "7", stderr: "" };
        if (joined.includes("clipboard info")) return { code: 0, stdout: types, stderr: "" };
        return { code: 0, stdout: "/tmp/fictional", stderr: "" };
      },
    };
    try { await paste(scope, cx); } catch {}
    return trace;
  };
  const viaBoard = async (scope, cx) => {
    const { FmBoard } = await loadBoard(scope);
    const view = Object.create(FmBoard.prototype);
    await view.pasteToFirstmate("t-firstmate", "line ", cx);
  };
  const viaPopup = async (scope, cx) => {
    const source = (await readFile(new URL("mods/fm-decisions/main.js", repoRoot), "utf8"))
      .replace(/^import[\s\S]*?;\n/gm, "")
      .replace("export default class FmDecisions", "class FmDecisions");
    const FmDecisions = vm.runInNewContext(`${source}\nFmDecisions;`, { View: class {}, ...scope });
    const view = Object.create(FmDecisions.prototype);
    view.handle = { focus() {} };
    await view.pasteToFirstmate("t-firstmate", "line ", cx, () => {});
  };
  for (const options of [{}, { types: "TIFF picture, 9" }, { types: "" }, { fail: "clipboard info" }, { fail: "mktemp" }, { fail: '"$1" | pbcopy' }, { fail: 'pbcopy < "$1"' }]) {
    const board = await run(viaBoard, options);
    assert.ok(board.length >= 2);
    assert.deepEqual(await run(viaPopup, options), board);
  }
});

test("a draft's own focused editor does not block drafting it", async () => {
  const app = await mountDecisions({ file: twoAsks() });
  app.press("1");
  app.byId("decision-free-choice").click({}, app.cx);
  app.typeFreeText("my words");
  app.byId("decision-draft-submit").click({}, app.cx);
  await app.flush();
  assert.deepEqual(app.pastedLines, ["[Chat answer] ask-1: my words "]);
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
});

test("a draft failure stays visible when its ask is replaced, on the list, and clears on the next draft", async () => {
  const updated = makeChatAsksJson([makeAsk({ id: "ask-1", question: "Updated ask 1" })]);
  let app;
  let failed = false;
  app = await mountDecisions({
    files: [twoAsks(), twoAsks(), updated, updated],
    execHandler: async (_cmd, args) => {
      if (failed || !args.join(" ").includes('"$1" | pbcopy')) return undefined;
      failed = true;
      app.watches.at(-1).trigger(["/fictional/firstmate/state/chat-asks.json"]);
      await new Promise((r) => setImmediate(r));
      return { code: 1, stdout: "", stderr: "" };
    },
  });
  startDraft(app);
  await app.flush();
  const shown = () => app.byId("decision-action-error")?.text;
  assert.ok(app.byId("decision-gone"));
  assert.equal(shown(), "ask-1: Could not copy the reply draft");
  assert.deepEqual(app.closedOverlays, []);
  app.press("backspace");
  assert.ok(app.byId("decisions-list-view"));
  assert.equal(shown(), "ask-1: Could not copy the reply draft");
  startDraft(app);
  assert.equal(shown(), undefined);
  await app.flush();
  assert.deepEqual(app.pastedLines, ["[Chat answer] ask-1: A Inline cell editor "]);
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
});

test("keyboard navigation scrolls the cursor row into view and opens each detail at its top", async () => {
  const asks = Array.from({ length: 12 }, (_, i) => makeAsk({ id: `ask-${String(i + 1).padStart(2, "0")}`, question: `Question ${i + 1}` }));
  const app = await mountDecisions({ file: makeChatAsksJson(asks) });
  for (let i = 0; i < 11; i++) app.press("j");
  assert.equal(app.view.listScroll.calls.at(-1), 11);
  app.press("enter");
  assert.equal(app.byId("detail-ask-id")?.text, "ask-12");
  assert.deepEqual(app.view.detailScroll.calls, [0]);
  app.press("3");
  assert.deepEqual(app.view.detailScroll.calls, [0, 0]);
  app.press("backspace");
  assert.equal(app.view.listScroll.calls.at(-1), 2);
});

test("FmDecisions distinguishes an inserted draft whose clipboard cleanup failed from a draft that was never inserted", async () => {
  const file = makeChatAsksJson([makeAsk({ id: "ask-1" })]);
  const draft = async (execHandler) => {
    const app = await mountDecisions({ file, execHandler });
    app.press("1");
    app.byId("decision-opt-A").click({}, app.cx);
    app.byId("decision-draft-submit").click({}, app.cx);
    await app.flush();
    return app;
  };
  const failing = (match) => async (_cmd, args) =>
    args.join(" ").includes(match) ? { code: 1, stdout: "", stderr: "" } : undefined;

  const inserted = await draft(failing('pbcopy < "$1"'));
  assert.equal(inserted.pastedLines.length, 1);
  assert.deepEqual(inserted.closedOverlays, [], "stays open so the clipboard cleanup error is visible");
  assert.match(inserted.byId("decision-action-error")?.text ?? "", /draft placed.*cleanup failed: Could not restore clipboard text/);
  assert.equal(inserted.keyboard(), "popup");

  const rejected = await draft(failing('"$1" | pbcopy'));
  assert.deepEqual(rejected.pastedLines, []);
  assert.deepEqual(rejected.closedOverlays, []);
  assert.match(rejected.byId("decision-action-error")?.text ?? "", /Could not copy the reply draft/);
  assert.ok(rejected.byId("decision-draft-submit")?.click, "the draft can be tried again");
});

test("handlePopupKey handles detail option letters, Shift+R/J/K exceptions, choice navigation, Enter draft/held-repeat, and editor isolation", () => {
  const items = [
    {
      askKey: "ask-key-1",
      id: "ask-1",
      options: [
        { key: "A", label: "Alpha" },
        { key: "R", label: "Retry" },
        { key: "J", label: "Join" },
        { key: "K", label: "Keep" },
      ],
    },
    { askKey: "ask-key-2", id: "ask-2", options: [] },
  ];
  const detail = { view: "detail", cursorKey: "ask-key-1", selectedKey: "ask-key-1" };

  // Plain letters select displayed options except r/j/k.
  assert.deepEqual(handlePopupKey(detail, { key: "a", modifiers: {} }, items, { editorFocused: false }), { action: "select-option", key: "A" });
  assert.deepEqual(handlePopupKey(detail, { key: "z", modifiers: {} }, items, { editorFocused: false }), { action: "pass" });

  // Plain r refreshes; plain j/k and Up/Down move choice.
  assert.deepEqual(handlePopupKey(detail, { key: "r", modifiers: {} }, items, { editorFocused: false }), { action: "refresh" });
  assert.deepEqual(handlePopupKey(detail, { key: "j", modifiers: {} }, items, { editorFocused: false }), { action: "move-choice", delta: 1 });
  assert.deepEqual(handlePopupKey(detail, { key: "down", modifiers: {} }, items, { editorFocused: false }), { action: "move-choice", delta: 1 });
  assert.deepEqual(handlePopupKey(detail, { key: "k", modifiers: {} }, items, { editorFocused: false }), { action: "move-choice", delta: -1 });
  assert.deepEqual(handlePopupKey(detail, { key: "up", modifiers: {} }, items, { editorFocused: false }), { action: "move-choice", delta: -1 });

  // Shift+r/j/k choose options R/J/K only when those options exist.
  assert.deepEqual(handlePopupKey(detail, { key: "r", modifiers: { shift: true } }, items, { editorFocused: false }), { action: "select-option", key: "R" });
  assert.deepEqual(handlePopupKey(detail, { key: "j", modifiers: { shift: true } }, items, { editorFocused: false }), { action: "select-option", key: "J" });
  assert.deepEqual(handlePopupKey(detail, { key: "k", modifiers: { shift: true } }, items, { editorFocused: false }), { action: "select-option", key: "K" });
  const noRjkDetail = { view: "detail", cursorKey: "ask-key-2", selectedKey: "ask-key-2" };
  assert.deepEqual(handlePopupKey(noRjkDetail, { key: "r", modifiers: { shift: true } }, items, { editorFocused: false }), { action: "pass" });

  // Letters other than R/J/K take no Shift, and match an option whatever case its key is written in.
  assert.deepEqual(handlePopupKey(detail, { key: "a", modifiers: { shift: true } }, items, { editorFocused: false }), { action: "pass" });
  assert.deepEqual(
    handlePopupKey(detail, { key: "b", modifiers: {} }, [{ askKey: "ask-key-1", options: [{ key: "b", label: "lower" }] }], { editorFocused: false }),
    { action: "select-option", key: "b" },
  );

  // Enter drafts in detail view, ignores held key repeats, and preserves 1-9/Backspace/Esc.
  assert.deepEqual(handlePopupKey(detail, { key: "enter", modifiers: {} }, items, { editorFocused: false }), { action: "submit-detail" });
  assert.deepEqual(handlePopupKey(detail, { key: "enter", modifiers: {}, is_held: true }, items, { editorFocused: false }), { action: "noop" });
  assert.deepEqual(handlePopupKey(detail, { key: "enter", modifiers: { shift: true } }, items, { editorFocused: false }), { action: "pass" });
  // The list keeps its keys with and without Shift.
  const list = { view: "list", cursorKey: "ask-key-1", selectedKey: null };
  for (const modifiers of [{}, { shift: true }]) {
    for (const [key, action, target] of [
      ["j", "move-cursor", "ask-key-2"],
      ["down", "move-cursor", "ask-key-2"],
      ["k", "move-cursor", "ask-key-1"],
      ["up", "move-cursor", "ask-key-1"],
      ["enter", "open-detail", "ask-key-1"],
    ]) {
      assert.deepEqual(handlePopupKey(list, { key, modifiers }, items, { editorFocused: false }), { action, key: target });
    }
  }
  assert.deepEqual(handlePopupKey(detail, { key: "2", modifiers: {} }, items, { editorFocused: false }), { action: "open-detail", key: "ask-key-2" });
  assert.deepEqual(handlePopupKey(detail, { key: "backspace", modifiers: {} }, items, { editorFocused: false }), { action: "back" });
  assert.deepEqual(handlePopupKey(detail, { key: "escape", modifiers: {} }, items, { editorFocused: false }), { action: "close" });

  // Inside the free-text editor, everything except Escape passes through.
  for (const ev of [
    { key: "a", modifiers: {} },
    { key: "r", modifiers: {} },
    { key: "r", modifiers: { shift: true } },
    { key: "j", modifiers: {} },
    { key: "k", modifiers: {} },
    { key: "down", modifiers: {} },
    { key: "enter", modifiers: {} },
    { key: "1", modifiers: {} },
    { key: "backspace", modifiers: {} },
  ]) {
    assert.deepEqual(handlePopupKey(detail, ev, items, { editorFocused: true }), { action: "pass" });
  }
  assert.deepEqual(handlePopupKey(detail, { key: "escape", modifiers: {} }, items, { editorFocused: true }), { action: "close" });
});

test("FmDecisions detail keyboard flow selects options by letter, respects Shift+R/J/K, navigates choices, and drafts on Enter without sending", async () => {
  const file = makeChatAsksJson([
    makeAsk({
      id: "ask-rjk",
      question: "Which fallback strategy should run?",
      options: [
        { key: "A", label: "Abort immediately" },
        { key: "R", label: "Retry with backoff" },
        { key: "J", label: "Join active job" },
        { key: "K", label: "Keep cached result" },
      ],
      recommended: "R",
    }),
    makeAsk({ id: "ask-second", question: "Second waiting question?", options: [] }),
  ]);

  const app = await mountDecisions({ file });
  app.press("1");
  const hint = app.byId("decision-detail-hint")?.text ?? "";
  assert.match(hint, /Shift\+R\/J\/K/);
  assert.match(hint, /j\/k/);
  assert.match(hint, /Enter Draft/);
  assert.match(hint, /Cmd\+Enter Draft while writing/);

  // Plain 'a' chooses option A without focusing the free-text editor.
  app.press("a");
  assert.equal(app.view.draftInputs.get(app.view.selectedKey).choice, "A");
  assert.equal(app.view.draftInputs.get(app.view.selectedKey).free, false);
  assert.equal(app.view.editorFocused, false);

  // Plain 'r' refreshes instead of selecting option R.
  const readsBefore = app.readCalls.length;
  app.press("r");
  await app.flush();
  assert.equal(app.readCalls.length, readsBefore + 1);
  assert.equal(app.view.draftInputs.get(app.view.selectedKey).choice, "A");

  // Shift+r, Shift+j, Shift+k choose options R, J, K.
  app.press("r", { shift: true });
  assert.equal(app.view.draftInputs.get(app.view.selectedKey).choice, "R");
  app.press("j", { shift: true });
  assert.equal(app.view.draftInputs.get(app.view.selectedKey).choice, "J");
  app.press("k", { shift: true });
  assert.equal(app.view.draftInputs.get(app.view.selectedKey).choice, "K");

  // Plain j/k and Down/Up step across options and the free-text row without trapping focus in the editor.
  app.press("down");
  assert.equal(app.view.draftInputs.get(app.view.selectedKey).free, true);
  assert.equal(app.view.editorFocused, false);
  // Enter on an empty free-text row focuses the editor instead of drafting or failing.
  app.press("enter");
  assert.equal(app.view.editorFocused, true);
  assert.match(app.byId("decision-detail-hint")?.text ?? "", /Enter New line · Cmd\+Enter Draft/);
  assert.deepEqual(app.pastedLines, []);
  // While editor is focused, letter/nav/number/Enter keys do not steal focus or draft.
  app.press("a");
  app.press("r");
  app.press("2");
  app.press("enter");
  assert.equal(app.view.selectedKey, app.view.items[0].askKey);
  assert.equal(app.view.draftInputs.get(app.view.selectedKey).free, true);
  assert.deepEqual(app.pastedLines, []);

  // Clicking an option releases editor focus; k/Up moves back up to J, then Enter drafts via the existing draft-only path.
  app.byId("decision-opt-K").click({}, app.cx);
  assert.equal(app.view.editorFocused, false);
  app.press("k");
  assert.equal(app.view.draftInputs.get(app.view.selectedKey).choice, "J");
  app.press("up");
  assert.equal(app.view.draftInputs.get(app.view.selectedKey).choice, "R");

  // Held Enter repeat is swallowed and does not trigger drafting.
  app.keyDown("enter", {}, { is_held: true });
  app.keyUp("enter");
  await app.flush();
  assert.deepEqual(app.pastedLines, []);

  // Normal Enter invokes draftReply without sending Enter to the terminal.
  app.press("enter");
  await app.flush();
  assert.deepEqual(app.pastedLines, ["[Chat answer] ask-rjk: R Retry with backoff "]);
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
  assert.equal(app.commands.some((c) => c.name === "terminal.send"), false);
  assert.deepEqual(app.terminalKeys, []);
});

const enterPaths = {
  preset: {
    draft: "[Chat answer] ask-1: A Inline cell editor ",
    prepare(app) { app.press("1"); app.press("a"); },
    modifiers: {},
  },
  editor: {
    draft: "[Chat answer] ask-1: my words ",
    prepare(app) { app.press("1"); app.byId("decision-free-choice").click({}, app.cx); app.typeFreeText("my words"); },
    modifiers: { platform: true },
  },
};

test("a draft started with Enter or editor Cmd+Enter moves no focus and pastes nothing until Enter is released", async () => {
  for (const [path, { draft, prepare, modifiers }] of Object.entries(enterPaths)) for (const cmdAtRelease of [true, false]) {
    const name = `${path}, Cmd ${cmdAtRelease ? "still down" : "already up"} at release`;
    const app = await mountDecisions({ file: twoAsks() });
    prepare(app);
    app.keyDown("enter", modifiers);
    for (let i = 0; i < 3; i++) {
      await app.flush();
      app.keyDown("enter", modifiers, { is_held: true });
    }
    assert.deepEqual(app.commands, [], name);
    assert.deepEqual(app.terminalKeys, [], name);
    assert.notEqual(app.keyboard(), "t-firstmate", name);

    app.keyUp("enter", cmdAtRelease ? modifiers : {});
    await app.flush();
    assert.deepEqual(app.pastedLines, [draft], name);
    assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"], name);
    assert.equal(app.focusedWhileEnterDown(), false, name);
    assert.equal(app.pastedWhileEnterDown(), false, name);
    assert.deepEqual(app.terminalKeys, [], name);
  }
});

test("a draft whose Enter release is never seen is cancelled without focusing Firstmate, keeps the reply, and can be retried", async () => {
  for (const [name, { draft, prepare, modifiers }] of Object.entries(enterPaths)) {
    for (const retry of ["enter", "button"]) {
      const app = await mountDecisions({ file: twoAsks() });
      prepare(app);
      if (name === "editor") app.textareaState.set_selected_range({ start: 0, end: 8 });
      app.keyDown("enter", modifiers);
      app.keyUp("enter", modifiers, { delivered: false });
      app.keyUp("cmd", {});
      await app.flush();
      assert.deepEqual(app.commands, [], name);
      app.expireTimers(2000);
      await app.flush();
      assert.deepEqual(app.commands, [], name);
      assert.equal(app.execCalls.some((c) => c.args.join(" ").includes("clipboard")), false, name);
      assert.match(app.byId("decision-action-error")?.text ?? "", /Enter was not seen released, so nothing was drafted.*click Draft reply/, name);
      assert.equal(app.keyboard(), name === "editor" ? "editor" : "popup", name);
      if (name === "editor") {
        assert.equal(app.textareaState.value(), "my words");
        assert.equal(app.view.draftInputs.get(app.view.selectedKey).freeText, "my words");
      }

      if (retry === "enter") app.press("enter", modifiers);
      else app.byId("decision-draft-submit").click({}, app.cx);
      await app.flush();
      assert.deepEqual(app.pastedLines, [draft], `${name} ${retry}`);
      assert.deepEqual(app.terminalKeys, [], name);
    }
  }
});

test("an Enter held past the release timeout never returns the keyboard to the editor while it repeats", async () => {
  const app = await mountDecisions({ file: twoAsks() });
  enterPaths.editor.prepare(app);
  app.keyDown("enter", { platform: true });
  for (let elapsed = 0; elapsed < 5000; elapsed += 500) {
    app.advanceTimers(500);
    await app.flush();
    app.keyDown("enter", {}, { is_held: true });
    assert.equal(app.keyboard(), "popup");
  }
  assert.equal(app.textareaState.value(), "my words");
  assert.deepEqual(app.commands, []);

  app.keyUp("enter", {}, { delivered: false });
  app.advanceTimers(2000);
  await app.flush();
  assert.equal(app.keyboard(), "editor");
  assert.equal(app.textareaState.value(), "my words");
  assert.deepEqual(app.commands, []);
});

test("a draft waiting for Enter's release is cancelled when its context changes", async () => {
  const gone = makeChatAsksJson([makeAsk({ id: "ask-2", question: "Only second remains" })]);
  const changes = {
    back: (app) => app.press("backspace"),
    "other question": (app) => app.press("2"),
    "other choice": (app) => app.byId("decision-opt-B").click({}, app.cx),
    "lost keyboard": (app) => app.clickTerminal(),
    "editor opened": (app) => app.textareaState.focus(),
    "question gone": async (app) => {
      app.setNextFiles([gone]);
      app.byId("decisions-refresh").click({}, app.cx);
      await app.flush();
    },
    closed: (app) => app.press("escape"),
  };
  for (const [name, { prepare, modifiers }] of Object.entries(enterPaths)) {
    for (const [change, apply] of Object.entries(changes)) {
      const app = await mountDecisions({ file: twoAsks() });
      prepare(app);
      app.keyDown("enter", modifiers);
      await apply(app);
      app.keyUp("enter", {});
      app.expireTimers(2000);
      await app.flush();
      assert.equal(app.commands.some((c) => ["agent.focus", "terminal.paste"].includes(c.name)), false, `${name}: ${change}`);
      assert.deepEqual(app.pastedLines, [], `${name}: ${change}`);
    }
  }
});

test("Enter pressed again while a draft is prepared starts no second draft and cancels it if still held", async () => {
  for (const held of [false, true]) {
    let open;
    let gated = true;
    const opened = new Promise((resolve) => { open = resolve; });
    const app = await mountDecisions({
      file: twoAsks(),
      execHandler: async (_cmd, args) => { if (gated && args.join(" ").includes("fm-inbox.sh")) await opened; },
    });
    enterPaths.preset.prepare(app);
    app.press("enter");
    await app.flush();
    app.keyDown("enter");
    if (!held) app.keyUp("enter");
    gated = false;
    open();
    await app.flush();
    await app.flush();
    assert.deepEqual(app.pastedLines, held ? [] : [enterPaths.preset.draft]);
    assert.equal(app.commands.some((c) => c.name === "agent.focus"), !held);
    assert.equal(app.focusedWhileEnterDown(), false);
    assert.deepEqual(app.terminalKeys, []);
  }
});

test("editor Enter writes a newline, and Cmd+Enter drafts the reply exactly as written before the chord", async () => {
  for (const submitAddsNewline of [true, false]) {
    for (const [text, start, end, drafted] of [
      ["my words", 2, 2, "my words"],
      ["my words", 8, 8, "my words"],
      ["first\nsecond", 6, 6, "first second"],
      ["", 0, 0, null],
      ["Do not merge", 3, 6, "Do not merge"],
      ["Do not merge", 0, 12, "Do not merge"],
      ["first\nsecond", 5, 12, "first second"],
      ["aaaa", 1, 3, "aaaa"],
    ]) {
      const app = await mountDecisions({ file: makeChatAsksJson([makeAsk({ id: "ask-free", options: [] })]), submitAddsNewline });
      app.press("1");
      app.press("enter");
      app.typeFreeText(text);
      app.textareaState.set_selected_range({ start, end });
      app.press("enter", { platform: true });
      await app.flush();
      assert.deepEqual(app.pastedLines, drafted === null ? [] : [`[Chat answer] ask-free: ${drafted} `]);
    }

    const typed = await mountDecisions({ file: makeChatAsksJson([makeAsk({ id: "ask-free", options: [] })]), submitAddsNewline });
    typed.press("1");
    typed.press("enter");
    typed.typeFreeText("onetwo");
    typed.textareaState.set_selected_range({ start: 3, end: 3 });
    typed.press("enter");
    await typed.flush();
    assert.equal(typed.textareaState.value(), "one\ntwo");
    assert.deepEqual(typed.commands, []);
    typed.press("enter", { platform: true });
    await typed.flush();
    assert.deepEqual(typed.pastedLines, ["[Chat answer] ask-free: one two "]);

    const deleted = await mountDecisions({ file: makeChatAsksJson([makeAsk({ id: "ask-free", options: [] })]), submitAddsNewline });
    deleted.press("1");
    deleted.press("enter");
    deleted.typeFreeText("keep\nX");
    deleted.typeFreeText("keep\n");
    await new Promise((resolve) => setTimeout(resolve, 150));
    deleted.press("enter", { platform: true });
    await deleted.flush();
    assert.deepEqual(deleted.pastedLines, ["[Chat answer] ask-free: keep "], "text deleted before the chord stays deleted");
  }
});

test("FmDecisions detail 1-9, Backspace, and Esc shortcuts remain intact outside the editor", async () => {
  const app = await mountDecisions({ file: twoAsks() });
  app.press("1");
  assert.equal(app.byId("detail-ask-id")?.text, "ask-1");
  app.press("2");
  assert.equal(app.byId("detail-ask-id")?.text, "ask-2");
  app.press("backspace");
  assert.ok(app.byId("decisions-list-view"));
  app.press("escape");
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
});

test("short and long lists and details draw every row and choice with their footer and draft button", async () => {
  const options = Array.from({ length: 10 }, (_, i) => ({ key: String.fromCharCode(65 + i), label: `Option ${i + 1}` }));
  const detail = "Extended context ".repeat(60).trim();
  for (const count of [1, 16]) {
    const asks = Array.from({ length: count }, (_, i) => makeAsk({ id: `ask-${i + 1}`, question: `Question ${i + 1}`, detail, options }));
    const app = await mountDecisions({ file: makeChatAsksJson(asks) });
    assert.deepEqual(app.byId("decisions-list-scroll").childIds, asks.map((x) => `decision-row-${x.id}`));
    assert.ok(app.byId("decisions-list-footer"));
    app.press("1");
    assert.deepEqual(
      app.byId("decision-detail-scroll").childIds.filter((id) => /^decision-(opt|free)/.test(id)),
      [...options.map((o) => `decision-opt-${o.key}`), "decision-free-choice"],
    );
    assert.equal(app.byId("decision-detail-scroll").childIds.includes("decision-detail-footer"), false);
    assert.ok(app.byId("decision-detail-footer"));
    assert.ok(app.byId("decision-draft-submit"));
  }
});

test("keyboard choices and the editor are scrolled into view in detail", async () => {
  for (const extra of [{}, { detail: null, recommended: null }]) {
    const app = await mountDecisions({ file: makeChatAsksJson([makeAsk(extra)]) });
    app.press("1");
    app.press("b");
    assert.equal(app.detailScrollTarget(), "decision-opt-B");
    app.press("k");
    assert.equal(app.detailScrollTarget(), "decision-opt-A");
    app.press("j");
    app.press("down");
    assert.equal(app.detailScrollTarget(), "decision-free-editor");
    app.press("up");
    app.press("down");
    app.view.detailScroll.scroll_to_item(0);
    app.press("enter");
    assert.equal(app.detailScrollTarget(), "decision-free-editor");
    app.view.detailScroll.scroll_to_item(0);
    app.typeFreeText("growing reply");
    assert.equal(app.detailScrollTarget(), "decision-free-editor");
  }

  const free = await mountDecisions({ file: makeChatAsksJson([makeAsk({ options: [] })]) });
  free.press("1");
  free.press("enter");
  assert.equal(free.keyboard(), "editor");
  assert.equal(free.detailScrollTarget(), "decision-free-editor");
});
