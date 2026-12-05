// Behavioral tests for the independent fm-decisions chat-questions popup mod.
// These tests stub Herdr and `hc` with fictional state/chat-asks.json fixtures;
// live `hc send` delivery, refusal against real terminals, and rendered dialog height in Herdr
// remain outside what Node unit tests can prove.
// Run with: node --test tests/decisions-popup.test.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";
import {
  formatChatAnswer,
  handlePopupKey,
  parseChatAsks,
  parseHcSendResult,
  resolveHomeFromLayout,
  resolveHomes,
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
  assert.deepEqual(parseChatAsks(null), { ok: true, asks: [], updatedAt: "" });
  assert.deepEqual(parseChatAsks(makeChatAsksJson([])), { ok: true, asks: [], updatedAt: "2026-12-01T03:00:00Z" });
  assert.deepEqual(
    parseChatAsks(JSON.stringify({ schema: "fm-chat-asks.v1", updated: "2026-12-01T03:00:00Z", asks: [] })),
    { ok: true, asks: [], updatedAt: "" },
  );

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

  const baseKey = parseChatAsks(makeChatAsksJson([makeAsk()])).asks[0].askKey;
  const rewordedKey = parseChatAsks(makeChatAsksJson([makeAsk({ question: "Different question?" })])).asks[0].askKey;
  const changedOptKey = parseChatAsks(makeChatAsksJson([makeAsk({ options: [{ key: "A", label: "Modal" }] })])).asks[0].askKey;
  assert.notEqual(baseKey, rewordedKey);
  assert.notEqual(baseKey, changedOptKey);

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

  for (const bad of [
    makeChatAsksJson([makeAsk({ id: "bad\nid" })]),
    makeChatAsksJson([makeAsk({ options: [{ key: "bad\nkey", label: "One" }] })]),
  ]) {
    assert.deepEqual([1, 2, 3, 4].map(() => parseChatAsks(bad).ok), [false, false, false, false], bad);
  }
});

test("formatChatAnswer formats single-line [Chat answer] presets and free text without inventing keys, and blocks blanks", () => {
  const options = [
    { key: "A", label: "Inline cell editor" },
    { key: "B", label: "Side-panel form" },
  ];

  assert.equal(formatChatAnswer("ask-cost-edit", { free: false, choice: "", options, freeText: "" }).ok, false);
  assert.equal(formatChatAnswer("ask-cost-edit", { free: true, choice: "", options, freeText: "  \n\t  " }).ok, false);
  assert.equal(formatChatAnswer("", { free: false, choice: "A", options, freeText: "" }).ok, false);

  const preset = formatChatAnswer("ask-cost-edit", { free: false, choice: "B", options, freeText: "" });
  assert.equal(preset.ok, true);
  assert.equal(preset.terminalLine, "[Chat answer] ask-cost-edit: B Side-panel form");

  const multiline = formatChatAnswer("ask-rollout", {
    free: true,
    choice: "",
    options,
    freeText: "Use option 2 for the pilot\nReview metrics after 3 days",
  });
  assert.equal(multiline.ok, true);
  assert.equal(
    multiline.terminalLine,
    "[Chat answer] ask-rollout: Use option 2 for the pilot Review metrics after 3 days",
  );
  assert.equal(multiline.terminalLine.includes("\n"), false);
  assert.equal(multiline.terminalLine.includes("\r"), false);
});

test("parseHcSendResult accepts confirmed JSON delivery and rejects non-zero, refused, skipped, or incomplete receipts", () => {
  assert.deepEqual(
    parseHcSendResult({ code: 0, stdout: JSON.stringify({ turn: 5, status: "idle", started: true, wait: null }), stderr: "" }),
    { ok: true, turn: 5, status: "idle" },
  );
  assert.deepEqual(
    parseHcSendResult({ code: 0, stdout: JSON.stringify({ turn: 0, status: null, started: null }), stderr: "" }),
    { ok: true, turn: 0, status: null },
  );
  for (const [receipt, status] of [
    [{ turn: 5 }, null],
    [{ turn: 5, started: true }, null],
    [{ turn: 5, status: "working" }, "working"],
    [{ turn: 5, status: "done", started: null }, "done"],
  ]) {
    assert.deepEqual(
      parseHcSendResult({ code: 0, stdout: JSON.stringify(receipt), stderr: "" }),
      { ok: true, turn: 5, status },
      `expected confirmed send for stdout=${JSON.stringify(receipt)}`,
    );
  }

  const mismatch = parseHcSendResult({
    code: 1,
    stdout: "",
    stderr: JSON.stringify({ error: { kind: "status_mismatch", message: "t7 is working, not idle", hint: "nothing was typed" } }),
  });
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.error, /t7 is working, not idle.*nothing was typed/);

  const blocked = parseHcSendResult({
    code: 9,
    stdout: "",
    stderr: JSON.stringify({ error: { kind: "blocked", message: "t7 is blocked (permission)", hint: "typing would answer its dialog" } }),
  });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /t7 is blocked/);

  const plainErr = parseHcSendResult({ code: 127, stdout: "", stderr: "hc: command not found" });
  assert.equal(plainErr.ok, false);
  assert.equal(plainErr.error, "hc: command not found");

  for (const badStdout of [
    "",
    "not json",
    JSON.stringify({ skipped: true, reason: "terminal busy" }),
    JSON.stringify({ refused: true, message: "refused by policy" }),
    JSON.stringify({ sent: false, reason: "not idle" }),
    JSON.stringify({ ok: false, message: "declined" }),
    JSON.stringify({ error: { kind: "blocked", message: "blocked" } }),
    JSON.stringify({ turn: 5, status: { state: "working" } }),
    JSON.stringify({ turn: 5, status: "idle", started: "false" }),
    JSON.stringify({ turn: 5, started: false }),
    JSON.stringify({ started: false, status: "working" }),
    JSON.stringify({ turn: 5, status: "working", started: false, refused: true }),
    JSON.stringify({ turn: 5, status: "idle", started: false }),
  ]) {
    const res = parseHcSendResult({ code: 0, stdout: badStdout, stderr: "" });
    assert.equal(res.ok, false, `expected failure for stdout=${badStdout}`);
  }
});

test("handlePopupKey navigates by number outside the editor and passes digits through inside the editor", () => {
  const items = [
    { askKey: "ask-key-1", id: "first", options: [] },
    { askKey: "ask-key-2", id: "second", options: [] },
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
  homes = undefined,
  overlayId = "overlay-decisions-1",
  checkMode = false,
  terminalId = "t-firstmate",
  execHandler = null,
  readHandler = null,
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
  const sentMessages = [];
  const closedOverlays = [];
  const execCalls = [];
  const readCalls = [];
  const watches = [];
  const timers = [];
  let keyboard = null;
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

  const cx = {
    notify() {},
    stop_propagation() {},
    spawn(fn) {
      const p = fn(cx);
      p?.catch?.(() => {});
    },
    timer: {
      every() { return { cancel() {} }; },
      after(ms, callback) {
        const timer = { ms, fire: () => callback(cx), cancel() { timer.cancelled = true; } };
        timers.push(timer);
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
      const addr = args.at(-1);
      return {
        code: 0,
        stdout: JSON.stringify({
          address: addr,
          state: "live",
          pid: 4000,
          foreground: { pid: 4242 },
          status: { app: "claude-code", state: "done" },
        }),
        stderr: "",
      };
    }
    if (cmd === "hc" && args[0] === "send") {
      assert.equal(args.includes("--force"), false, "hc send must never pass --force");
      const sep = args.indexOf("--");
      assert.ok(sep >= 0, "hc send must pass -- before literal terminal and text arguments");
      const target = args[sep + 1];
      const text = args[sep + 2];
      sentMessages.push({ target, text, args: [...args] });
      return {
        code: 0,
        stdout: JSON.stringify({ turn: sentMessages.length, status: "idle", started: true, wait: null }),
        stderr: "",
      };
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
    props: () => ({ home, homes, overlay: overlayId }),
    checking: () => checkMode,
    layout: () => layoutObj,
    theme: () => theme,
    settings: () => ({ font_size: 14 }),
    shared: (k) => sharedState.get(k),
    setShared: (k, v) => { sharedState.set(k, v); return null; },
    localStorage: storage,
    sessionStorage: storage,
    closeOverlay: (id) => {
      closedOverlays.push(id);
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
    keyDown: (key, modifiers = {}, extra = {}) => {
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
      collectDrawn(view.render()).find((x) => x.id === "fm-decisions-root").keyDown({ key, modifiers, ...extra }, cx);
    },
    press(key, modifiers = {}, extra = {}) { this.keyDown(key, modifiers, extra); },
    detailScrollTarget: () =>
      collectDrawn(view.render()).find((x) => x.id === "decision-detail-scroll").childIds[view.detailScroll.calls.at(-1)],
    keyboard: () => keyboard,
    byId: (id) => collectDrawn(view.render()).find((x) => x.id === id),
    textareaState,
    sentMessages,
    closedOverlays,
    execCalls,
    readCalls,
    watches,
    timers,
    isTextareaReleased: () => textareaReleased,
    setNextFiles: (arr) => { fileQueue = [...arr]; },
    typeFreeText: (text) => {
      textareaState.focus();
      textareaState.set_value(text);
      textareaState.emit("change");
    },
  };
}

const twoAsks = () => makeChatAsksJson([
  makeAsk({ id: "ask-1", question: "First ask" }),
  makeAsk({ id: "ask-2", question: "Second ask" }),
]);

function startSend(app) {
  app.press("1");
  app.byId("decision-opt-A").click({}, app.cx);
  app.byId("decision-send-submit").click({}, app.cx);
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

test("FmDecisions omits an absent or unusable updated_at without blocking questions, the empty state, or sends", async () => {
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
    app.byId("decision-send-submit").click({}, app.cx);
    await app.flush();
    assert.deepEqual(app.sentMessages.map((m) => m.text), ["[Chat answer] ask-cost-edit: B Side-panel form"], file);
  }
});

test("FmDecisions clears stale rows and surfaces an error on bad JSON or unknown schema, then recovers when fixed", async () => {
  const valid = makeChatAsksJson([
    makeAsk({ id: "ask-1", question: "First question" }),
    makeAsk({ id: "ask-2", question: "Second question" }),
  ]);

  const initialBad = await mountDecisions({ file: "{bad json" });
  assert.ok(initialBad.byId("decisions-error-banner"));
  assert.ok(initialBad.byId("decisions-load-failed"));
  assert.equal(initialBad.byId("decisions-empty"), undefined);

  for (const bad of ["", "   \n", "{corrupted", JSON.stringify({ schema: "fm-chat-asks.v99", asks: [] })]) {
    const app = await mountDecisions({ files: [valid, bad, valid] });
    assert.ok(app.byId("decision-row-ask-1"));
    assert.ok(app.byId("decision-row-ask-2"));

    app.byId("decisions-refresh").click({}, app.cx);
    await app.flush();
    assert.ok(app.byId("decisions-error-banner"));
    assert.ok(app.byId("decisions-load-failed"));
    assert.equal(app.byId("decision-row-ask-1"), undefined);
    assert.equal(app.byId("decision-row-ask-2"), undefined);

    app.byId("decisions-refresh").click({}, app.cx);
    await app.flush();
    assert.equal(app.byId("decisions-error-banner"), undefined);
    assert.ok(app.byId("decision-row-ask-1"));
    assert.ok(app.byId("decision-row-ask-2"));
  }
});

test("FmDecisions keeps rejecting a control character in an id or option key on every refresh and before send", async () => {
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

    const sending = await mountDecisions({ files: [twoAsks(), makeChatAsksJson([ask])] });
    startSend(sending);
    await sending.flush();
    assert.deepEqual(sending.sentMessages, []);
    sending.press("r");
    await sending.flush();
    assert.ok(sending.byId("decisions-load-failed"));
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
    assert.equal(app.byId("decision-send-submit"), undefined);

    app.press("r");
    await app.flush();
    assert.equal(app.byId("decisions-load-failed"), undefined);
    assert.equal(app.byId("detail-ask-id")?.text, "ask-1");
    assert.ok(app.byId("decision-send-submit")?.click);

    app.press("r");
    await app.flush();
    assert.equal(app.byId("decisions-load-failed"), undefined);
    assert.match(app.byId("decision-gone")?.text ?? "", /no longer waiting/);
    assert.match(app.byId("decision-position")?.text ?? "", /no longer waiting/);
  }
});

test("FmDecisions sends a preset whose key is \"free\" and keeps it separate from a written reply", async () => {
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
  preset.byId("decision-send-submit").click({}, preset.cx);
  await preset.flush();
  assert.deepEqual(preset.sentMessages.map((m) => m.text), ["[Chat answer] ask-tier: free Free tier"]);

  const written = await mountDecisions({ file });
  written.press("1");
  written.byId("decision-opt-free").click({}, written.cx);
  written.byId("decision-free-choice").click({}, written.cx);
  assert.ok(written.byId("decision-free-editor"));
  assert.equal(written.byId("decision-send-submit")?.click, null);
  written.typeFreeText("start free, review in a month");
  written.byId("decision-send-submit").click({}, written.cx);
  await written.flush();
  assert.deepEqual(written.sentMessages.map((m) => m.text), ["[Chat answer] ask-tier: start free, review in a month"]);

  const back = await mountDecisions({ file });
  back.press("1");
  back.byId("decision-free-choice").click({}, back.cx);
  back.typeFreeText("unused words");
  back.byId("decision-opt-free").click({}, back.cx);
  back.byId("decision-send-submit").click({}, back.cx);
  await back.flush();
  assert.deepEqual(back.sentMessages.map((m) => m.text), ["[Chat answer] ask-tier: free Free tier"]);
});

test("FmDecisions watches state/ for chat-asks.json updates while ignoring unrelated state files", async () => {
  const first = makeChatAsksJson([makeAsk({ id: "ask-1", question: "Initial ask" })]);
  const second = makeChatAsksJson([makeAsk({ id: "ask-2", question: "Updated ask" })]);
  const app = await mountDecisions({ files: [first, second] });
  assert.equal(app.readCalls.length, 1);
  assert.ok(app.byId("decision-row-ask-1"));

  app.watches[0].trigger(["/fictional/firstmate/state/other.status"]);
  await app.flush();
  assert.equal(app.readCalls.length, 1);
  assert.ok(app.byId("decision-row-ask-1"));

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

  app.press("1");
  assert.ok(app.byId("decisions-detail-view"));
  assert.equal(app.byId("detail-title")?.text, "Question B first in file");
  assert.match(app.byId("detail-ask-detail")?.text ?? "", /Detail for B/);
  assert.match(app.byId("detail-recommendation")?.text ?? "", /B · Side-panel form/);

  app.byId("decision-back").click({}, app.cx);
  assert.ok(app.byId("decisions-list-view"));
  app.press("2");
  assert.equal(app.byId("detail-title")?.text, "Question A second in file");
  assert.equal(app.byId("detail-ask-detail"), undefined);
  assert.equal(app.byId("detail-recommendation"), undefined);

  app.byId("decisions-close").click({}, app.cx);
  app.byId("fm-decisions-root").keyDown({ key: "escape", modifiers: {} }, app.cx);
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1", "overlay-decisions-1"]);
});

test("FmDecisions routes by stable ask ID across reorder via guarded hc send with zero clipboard, paste, focus, snapshot, or merge calls", async () => {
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

  app.byId("decisions-refresh").click({}, app.cx);
  await app.flush();
  assert.equal(app.byId("detail-ask-id")?.text, "ask-merge-review");
  assert.match(app.byId("decision-position")?.text ?? "", /#3 of 3/);

  app.press("a");
  app.press("enter");
  await app.flush();

  assert.deepEqual(app.sentMessages, [
    {
      target: "t-firstmate",
      text: "[Chat answer] ask-merge-review: A Approve merge",
      args: ["send", "--json", "--", "t-firstmate", "[Chat answer] ask-merge-review: A Approve merge"],
    },
  ]);

  // Reads only state/chat-asks.json; never runs clipboard tools, shell wrappers, snapshots, or merges.
  assert.equal(app.readCalls.every((p) => p === "/fictional/firstmate/state/chat-asks.json"), true);
  const home = "/fictional/firstmate";
  assert.deepEqual(
    app.execCalls.map(({ cmd, args }) => [cmd, ...args]),
    [
      ["/usr/bin/env", `FM_HOME=${home}`, `${home}/bin/fm-inbox.sh`, "ready"],
      ["hc", "ls", "--json"],
      ["hc", "get", "--json", "--", "t-firstmate"],
      ["hc", "send", "--json", "--", "t-firstmate", "[Chat answer] ask-merge-review: A Approve merge"],
    ],
  );
  assert.equal(
    app.execCalls.some(({ cmd, args }) => {
      const sep = args.indexOf("--");
      const head = sep >= 0 ? [cmd, ...args.slice(0, sep)] : [cmd, ...args];
      return /pbcopy|pbpaste|osascript|clipboard|mktemp|fm-fleet-snapshot|\b(gh|git)\b|--force/i.test(head.join(" "));
    }),
    false,
  );
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
});

test("FmDecisions verifies the live lock holder via PID/ancestry only and refuses missing, unrelated, or ambiguous terminals", async () => {
  const file = makeChatAsksJson([makeAsk({ id: "ask-target" })]);

  // 1. Resolves unambiguously via parent PID ancestry when lock holder is a child of the terminal shell.
  const ancestry = await mountDecisions({
    file,
    execHandler: async (cmd, args) => {
      if (cmd === "hc" && args[0] === "ls") {
        return {
          code: 0,
          stdout: JSON.stringify({
            terminals: [
              { address: "t-decoy", name: "firstmate", state: "live" },
              { address: "t-real", name: "worker-shell", state: "live" },
            ],
          }),
          stderr: "",
        };
      }
      if (cmd === "hc" && args[0] === "get") {
        const addr = args.at(-1);
        return {
          code: 0,
          stdout: JSON.stringify(
            addr === "t-decoy"
              ? { address: "t-decoy", state: "live", pid: 9000, foreground: { pid: 9001 } }
              : { address: "t-real", state: "live", pid: 4000, foreground: { pid: 4999 }, status: { app: "claude-code", state: "idle" } },
          ),
          stderr: "",
        };
      }
      if (cmd === "ps") {
        const pid = args.at(-1);
        return { code: 0, stdout: pid === "4242" ? "4100\n" : pid === "4100" ? "4000\n" : "1\n", stderr: "" };
      }
      return undefined;
    },
  });
  startSend(ancestry);
  await ancestry.flush();
  assert.deepEqual(ancestry.sentMessages.map((m) => m.target), ["t-real"]);
  assert.deepEqual(ancestry.closedOverlays, ["overlay-decisions-1"]);

  // 2. Refuses when no live terminal matches the lock holder even if a live terminal is named "firstmate".
  const wrongName = await mountDecisions({
    file,
    execHandler: async (cmd, args) => {
      if (cmd === "hc" && args[0] === "ls") {
        return { code: 0, stdout: JSON.stringify({ terminals: [{ address: "t-decoy", name: "firstmate", state: "live" }] }), stderr: "" };
      }
      if (cmd === "hc" && args[0] === "get") {
        return { code: 0, stdout: JSON.stringify({ address: "t-decoy", state: "live", pid: 9000, foreground: { pid: 9001 } }), stderr: "" };
      }
      if (cmd === "ps") return { code: 0, stdout: "1\n", stderr: "" };
      return undefined;
    },
  });
  startSend(wrongName);
  await wrongName.flush();
  assert.deepEqual(wrongName.sentMessages, []);
  assert.deepEqual(wrongName.closedOverlays, []);
  assert.match(wrongName.byId("decision-action-error")?.text ?? "", /Could not find the live Firstmate terminal; nothing was sent/);

  // 3. Refuses when lock is absent/free or live_harness is false.
  const noTerm = await mountDecisions({ file, terminalId: null });
  startSend(noTerm);
  await noTerm.flush();
  assert.deepEqual(noTerm.sentMessages, []);
  assert.deepEqual(noTerm.closedOverlays, []);
  assert.match(noTerm.byId("decision-action-error")?.text ?? "", /Could not find the live Firstmate terminal; nothing was sent/);

  // 4. Refuses when multiple live terminals match the same lock-holder PID (ambiguous target).
  const ambiguous = await mountDecisions({
    file,
    execHandler: async (cmd, args) => {
      if (cmd === "hc" && args[0] === "ls") {
        return {
          code: 0,
          stdout: JSON.stringify({
            terminals: [
              { address: "t-one", state: "live" },
              { address: "t-two", state: "live" },
            ],
          }),
          stderr: "",
        };
      }
      if (cmd === "hc" && args[0] === "get") {
        const addr = args.at(-1);
        return { code: 0, stdout: JSON.stringify({ address: addr, state: "live", pid: 4000, foreground: { pid: 4242 } }), stderr: "" };
      }
      return undefined;
    },
  });
  startSend(ambiguous);
  await ambiguous.flush();
  assert.deepEqual(ambiguous.sentMessages, []);
  assert.deepEqual(ambiguous.closedOverlays, []);
  assert.match(ambiguous.byId("decision-action-error")?.text ?? "", /Multiple live terminals matched the Firstmate session; nothing was sent/);
});

function terminalWithStatus(address, status) {
  return {
    code: 0,
    stdout: JSON.stringify({ address, state: "live", pid: 4000, foreground: { pid: 4242 }, status }),
    stderr: "",
  };
}

test("FmDecisions submits one answer to a working Firstmate and closes on a confirmed send without a new turn", async () => {
  const app = await mountDecisions({
    file: makeChatAsksJson([makeAsk({ id: "ask-working" })]),
    execHandler: async (cmd, args) => {
      if (cmd === "hc" && args[0] === "get") {
        return terminalWithStatus(args.at(-1), { app: "claude-code", state: "working" });
      }
      if (cmd === "hc" && args[0] === "send") {
        // hc 0.1.23 returns the status and turn at submission, plus later turn-start detection.
        return { code: 0, stdout: JSON.stringify({ turn: 4, status: "working", started: false }), stderr: "" };
      }
      return undefined;
    },
  });
  startSend(app);
  await app.flush();
  assert.equal(app.byId("decision-action-error")?.text, undefined);
  assert.deepEqual(
    app.execCalls.filter(({ cmd, args }) => cmd === "hc" && args[0] === "send").map(({ args }) => [...args]),
    [["send", "--json", "--", "t-firstmate", "[Chat answer] ask-working: A Inline cell editor"]],
  );
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
});

test("FmDecisions sends to idle or done and refuses blocked, error, and unknown destinations", async () => {
  const file = makeChatAsksJson([makeAsk({ id: "ask-status" })]);
  const withStatus = (status) => async (cmd, args) => {
    if (cmd === "hc" && args[0] === "get") {
      return terminalWithStatus(args.at(-1), status);
    }
    return undefined;
  };

  for (const state of ["done", "idle"]) {
    const app = await mountDecisions({ file, execHandler: withStatus({ app: "claude-code", state }) });
    startSend(app);
    await app.flush();
    assert.deepEqual(app.sentMessages.map((m) => m.args), [["send", "--json", "--", "t-firstmate", "[Chat answer] ask-status: A Inline cell editor"]], state);
    assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"], state);
  }

  const refused = [
    ["blocked", { app: "claude-code", state: "blocked" }, /Firstmate chat is blocked\. Nothing was sent/],
    ["error", { app: "claude-code", state: "error" }, /Firstmate chat is error\. Nothing was sent/],
    ["missing status", undefined, /Firstmate chat is unknown\. Nothing was sent/],
    ["no agent state", { app: "claude-code" }, /Firstmate chat is unknown\. Nothing was sent/],
  ];
  for (const [label, status, pattern] of refused) {
    const app = await mountDecisions({ file, execHandler: withStatus(status) });
    startSend(app);
    await app.flush();
    assert.deepEqual(app.sentMessages, [], label);
    assert.equal(app.execCalls.some(({ cmd, args }) => cmd === "hc" && args[0] === "send"), false, label);
    assert.deepEqual(app.closedOverlays, [], label);
    assert.match(app.byId("decision-action-error")?.text ?? "", pattern, label);
  }
});

test("FmDecisions surfaces refused, skipped, failed, and uncertain hc send results without retrying and preserves the reply", async () => {
  const file = makeChatAsksJson([makeAsk({ id: "ask-refuse" })]);
  const failureCases = [
    {
      label: "status_mismatch (not idle)",
      reply: { code: 1, stdout: "", stderr: JSON.stringify({ error: { kind: "status_mismatch", message: "t-firstmate is working, not idle", hint: "nothing was typed" } }) },
      pattern: /working, not idle.*nothing was typed/,
    },
    {
      label: "blocked prompt after verifying a working terminal",
      agentState: "working",
      reply: { code: 9, stdout: "", stderr: JSON.stringify({ error: { kind: "blocked", message: "t-firstmate is blocked (permission)", hint: "typing would answer its dialog" } }) },
      pattern: /blocked \(permission\)/,
    },
    {
      label: "skipped JSON on zero exit",
      reply: { code: 0, stdout: JSON.stringify({ skipped: true, reason: "terminal busy" }), stderr: "" },
      pattern: /terminal busy/,
    },
    {
      label: "started false (uncertain delivery)",
      reply: { code: 0, stdout: JSON.stringify({ turn: 4, status: "idle", started: false }), stderr: "" },
      pattern: /did not start working; check Firstmate chat before retrying/,
    },
    {
      label: "started false without a delivery turn while working",
      agentState: "working",
      reply: { code: 0, stdout: JSON.stringify({ status: "working", started: false }), stderr: "" },
      pattern: /did not confirm delivery; check Firstmate chat before retrying/,
    },
    {
      label: "unexpected non-JSON stdout",
      reply: { code: 0, stdout: "ok?", stderr: "" },
      pattern: /unexpected response; check Firstmate chat before retrying/,
    },
  ];

  for (const { label, agentState = "done", reply, pattern } of failureCases) {
    const mockTerminal = (cmd, args) => {
      if (cmd === "hc" && args[0] === "get") {
        return terminalWithStatus(args.at(-1), { app: "claude-code", state: agentState });
      }
      return undefined;
    };
    // Preset option path: preserves selection, keeps popup open, single hc send attempt (no auto-retry).
    let sendCount = 0;
    const preset = await mountDecisions({
      file,
      execHandler: async (cmd, args) => {
        if (cmd === "hc" && args[0] === "send") {
          sendCount += 1;
          return reply;
        }
        return mockTerminal(cmd, args);
      },
    });
    preset.press("1");
    preset.press("b");
    preset.press("enter");
    await preset.flush();
    assert.equal(sendCount, 1, `${label}: must not auto-retry`);
    assert.deepEqual(preset.closedOverlays, [], label);
    assert.match(preset.byId("decision-action-error")?.text ?? "", pattern, label);
    assert.equal(preset.view.replyInputs.get(preset.view.selectedKey).choice, "B", `${label}: selection preserved`);
    assert.ok(preset.byId("decision-send-submit")?.click, `${label}: button remains usable`);

    // Editor Cmd+Enter path: preserves free text and restores editor focus, single hc send attempt.
    let editorSendCount = 0;
    const editor = await mountDecisions({
      file,
      execHandler: async (cmd, args) => {
        if (cmd === "hc" && args[0] === "send") {
          editorSendCount += 1;
          return reply;
        }
        return mockTerminal(cmd, args);
      },
    });
    editor.press("1");
    editor.byId("decision-free-choice").click({}, editor.cx);
    editor.typeFreeText("keep this custom reply");
    editor.press("enter", { platform: true });
    await editor.flush();
    assert.equal(editorSendCount, 1, `${label} editor: must not auto-retry`);
    assert.deepEqual(editor.closedOverlays, [], label);
    assert.match(editor.byId("decision-action-error")?.text ?? "", pattern, label);
    assert.equal(editor.keyboard(), "editor", `${label}: editor focus restored`);
    assert.equal(editor.textareaState.value(), "keep this custom reply", `${label}: text preserved`);
    assert.equal(editor.view.replyInputs.get(editor.view.selectedKey).freeText, "keep this custom reply", label);
  }
});

test("FmDecisions handles multiline free text and flag-like text as literal hc send arguments, closes on success, and reopens fresh", async () => {
  const file = makeChatAsksJson([
    makeAsk({ id: "ask-1", question: "First question" }),
    makeAsk({ id: "ask-2", question: "Second question" }),
  ]);
  const storage = makeMemoryStorage();
  const sharedState = new Map();

  const app = await mountDecisions({ file, storage, sharedState });
  app.press("2");
  app.byId("decision-free-choice").click({}, app.cx);

  app.typeFreeText("--force keep the pilot flag\nLine 2: revisit after 2 days");
  app.press("1");
  assert.equal(app.byId("detail-ask-id")?.text, "ask-2");

  app.byId("decision-send-submit").click({}, app.cx);
  await app.flush();
  assert.deepEqual(app.sentMessages, [
    {
      target: "t-firstmate",
      text: "[Chat answer] ask-2: --force keep the pilot flag Line 2: revisit after 2 days",
      args: ["send", "--json", "--", "t-firstmate", "[Chat answer] ask-2: --force keep the pilot flag Line 2: revisit after 2 days"],
    },
  ]);
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);

  // Reopening against the same still-pending file renders identically to a fresh popup (no persisted sent receipt).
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

test("FmDecisions resolves home in props > layout > blank public-safe default order", async () => {
  const file = makeChatAsksJson([makeAsk({ id: "ask-layout", question: "Opened via Cmd+K" })]);
  const layoutObj = {
    id: "root",
    children: [
      { id: "board", type: "block", content: { mod: "fm-board", props: { home: "/fictional/from-layout" } } },
    ],
  };

  const fromProps = await mountDecisions({ file, home: "/fictional/from-props", layoutObj });
  assert.equal(fromProps.readCalls[0], "/fictional/from-props/state/chat-asks.json");

  const fromLayout = await mountDecisions({ file, home: "", layoutObj });
  assert.equal(fromLayout.byId("decision-row-title-ask-layout")?.text, "Opened via Cmd+K");
  assert.equal(fromLayout.readCalls[0], "/fictional/from-layout/state/chat-asks.json");

  const none = await mountDecisions({ file, home: "", layoutObj: { id: "root", children: [] } });
  assert.ok(none.byId("decisions-no-home"));
  none.byId("decisions-refresh").click({}, none.cx);
  await none.flush();
  assert.deepEqual(none.readCalls, []);
  assert.deepEqual(none.execCalls, []);
});

const maple = { id: "maple", label: "Maple", path: "/fictional/maple" };
const cedar = { id: "cedar", label: "Cedar", path: "/fictional/cedar" };
const asksFile = (home) => `${home.path}/state/chat-asks.json`;
const boardLayout = (props) => ({
  children: [{ children: [{ content: { mod: "fm-board", props } }] }],
});

test("FmDecisions uses valid popup homes before layout homes and falls back to the legacy home", async () => {
  const cases = [
    {
      homes: [null, { ...cedar, path: "relative" }, { ...cedar, path: "/fictional/control\n" + "path" },
        { ...cedar, id: "invalid key" }, { ...cedar, label: " " },
        { ...cedar, label: " Cedar ", path: " /fictional/cedar/// " }, maple,
        { ...maple, id: "duplicate-path" }, { ...maple, path: "/fictional/duplicate-id" }],
      layoutObj: boardLayout({ homes: [{ id: "birch", label: "Birch", path: "/fictional/birch" }] }),
      expected: [cedar, maple],
    },
    {
      homes: [{ ...cedar, path: "relative" }],
      layoutObj: boardLayout({ homes: [maple, cedar], home: "/fictional/legacy-board" }),
      expected: [maple, cedar],
    },
    {
      homes: [],
      layoutObj: boardLayout({ homes: [maple] }),
      expected: [maple],
    },
    {
      home: "",
      layoutObj: {
        children: [
          { content: { mod: "herdr-context-meter", props: { firstmate_home: "/fictional/meter" } } },
          ...boardLayout({ homes: [null], home: "/fictional/legacy-board" }).children,
        ],
      },
      expected: [{ path: "/fictional/legacy-board" }],
    },
  ];
  for (const { expected, ...config } of cases) {
    const app = await mountDecisions({ ...config, file: makeChatAsksJson([makeAsk()]) });
    assert.deepEqual(app.readCalls, expected.map(asksFile));
    assert.deepEqual(app.watches.map((watch) => watch.dir), expected.map(({ path }) => `${path}/state`));
    const labels = app.render().filter(({ id }) => id.startsWith("decision-home-")).map(({ text }) => text);
    assert.deepEqual(labels, expected.length > 1 ? expected.map(({ label }) => label) : []);
  }
  const [localDefault] = resolveHomes({}, null, " /fictional/local-default/// ");
  assert.equal(localDefault?.homePath, "/fictional/local-default");
});

test("FmDecisions watches each home independently and keeps healthy rows across missing, corrupt, and restored peer files", async () => {
  const sources = new Map([
    [asksFile(maple), null],
    [asksFile(cedar), makeChatAsksJson([makeAsk({ question: "Healthy ask" })])],
  ]);
  const app = await mountDecisions({
    homes: [maple, cedar],
    readHandler: (path) => sources.get(path),
  });
  const cedarId = "decision-row-cedar/ask-cost-edit";
  const mapleId = "decision-row-maple/ask-cost-edit";
  const notifyMaple = async (content) => {
    sources.set(asksFile(maple), content);
    app.watches.findLast(({ dir }) => dir === `${maple.path}/state`).trigger([asksFile(maple)]);
    await app.flush();
  };

  assert.ok(app.byId(cedarId));
  assert.equal(app.byId(mapleId), undefined);
  assert.equal(app.byId("decisions-error-maple"), undefined);

  await notifyMaple(makeChatAsksJson([makeAsk({ question: "Maple ask" })]));
  assert.ok(app.byId(mapleId));
  assert.ok(app.byId(cedarId));
  await notifyMaple("{bad json");
  assert.match(app.byId("decisions-error-maple")?.text, /^Could not load chat questions for Maple: Invalid JSON in state\/chat-asks\.json/);
  assert.equal(app.byId(mapleId), undefined);
  assert.ok(app.byId(cedarId));
  app.press("j");
  assert.equal(app.view.listScroll.calls.at(-1), 1, "keyboard scroll reaches the row below the error");
  app.press("enter");
  assert.equal(app.byId("decision-home-detail")?.text, "Cedar");
  assert.equal(app.byId("detail-title")?.text, "Healthy ask");
  app.press("backspace");

  await notifyMaple(JSON.stringify({ schema: "fm-chat-asks.v0", asks: [] }));
  assert.match(app.byId("decisions-error-maple")?.text, /^Could not load chat questions for Maple: Unknown chat-asks schema fm-chat-asks\.v0/);
  assert.ok(app.byId(cedarId));

  await notifyMaple(makeChatAsksJson([makeAsk({ question: "Restored ask" })]));
  assert.match(app.byId(mapleId)?.text, /Restored ask/);
  assert.equal(app.byId("decisions-error-maple"), undefined);
  assert.deepEqual(app.readCalls, [asksFile(maple), asksFile(cedar), asksFile(maple), asksFile(maple), asksFile(maple), asksFile(maple)]);
  app.press("escape");
  assert.equal(app.watches[1].cancelled, true);
  assert.equal(app.watches.at(-1).cancelled, true);
});

test("FmDecisions names the failed home and its reason in the detail page and when every home fails", async () => {
  const sources = new Map([
    [asksFile(maple), makeChatAsksJson([makeAsk({ question: "Maple ask" })])],
    [asksFile(cedar), makeChatAsksJson([makeAsk({ question: "Cedar ask" })])],
  ]);
  const app = await mountDecisions({
    homes: [maple, cedar],
    readHandler: (path) => sources.get(path),
  });
  app.press("2");
  assert.equal(app.byId("detail-title")?.text, "Cedar ask");

  sources.set(asksFile(cedar), "{bad json");
  app.press("r");
  await app.flush();
  assert.match(app.byId("decisions-error-banner")?.text ?? "", /^Could not load chat questions for Cedar: Invalid JSON in state\/chat-asks\.json/);
  assert.match(app.byId("decisions-load-failed")?.text ?? "", /Resolve the state\/chat-asks\.json error above and click Refresh\./);

  app.press("backspace");
  assert.equal(app.byId("decisions-error-banner"), undefined);
  assert.match(app.byId("decisions-error-cedar")?.text ?? "", /^Could not load chat questions for Cedar: Invalid JSON/);
  assert.match(app.byId("decision-row-maple/ask-cost-edit")?.text ?? "", /Maple ask/);

  sources.set(asksFile(maple), JSON.stringify({ schema: "fm-chat-asks.v0", asks: [] }));
  app.press("r");
  await app.flush();
  assert.match(app.byId("decisions-error-maple")?.text ?? "", /^Could not load chat questions for Maple: Unknown chat-asks schema fm-chat-asks\.v0/);
  assert.match(app.byId("decisions-error-cedar")?.text ?? "", /^Could not load chat questions for Cedar: Invalid JSON/);
  assert.match(app.byId("decisions-load-failed")?.text ?? "", /Resolve the state\/chat-asks\.json error above and click Refresh\./);

  sources.set(asksFile(cedar), makeChatAsksJson([]));
  app.press("r");
  await app.flush();
  assert.equal(app.byId("decisions-error-cedar"), undefined);
  assert.match(app.byId("decisions-error-maple")?.text ?? "", /^Could not load chat questions for Maple: Unknown chat-asks schema fm-chat-asks\.v0/);
  assert.equal(app.byId("decisions-load-failed"), undefined);
  assert.equal(app.byId("decisions-empty")?.text, "No question is waiting in chat Firstmate is not currently waiting on a chat answer.");
});

test("FmDecisions displays ready homes before a peer read times out and ignores its late result", async () => {
  let finishMaple;
  const delayed = new Promise((resolve) => { finishMaple = resolve; });
  const app = await mountDecisions({
    homes: [maple, cedar],
    readHandler: (path) => path === asksFile(maple) ? delayed : makeChatAsksJson([makeAsk()]),
  });
  assert.ok(app.byId("decision-row-cedar/ask-cost-edit"));
  assert.equal(app.byId("decision-row-maple/ask-cost-edit"), undefined);
  assert.equal(app.byId("decisions-error-maple"), undefined);
  const timeout = app.timers.find(({ ms, cancelled }) => ms === 15000 && !cancelled);
  assert.ok(timeout, "the pending read has a deadline");
  timeout.fire();
  assert.equal(app.byId("decisions-error-maple")?.text, "Could not load chat questions for Maple: Refresh timed out");
  finishMaple(makeChatAsksJson([makeAsk()]));
  await app.flush();
  assert.equal(app.byId("decision-row-maple/ask-cost-edit"), undefined);
  assert.ok(app.byId("decision-row-cedar/ask-cost-edit"));
});

test("identical questions keep separate drafts and send only to the verified live chat of the chosen home", async () => {
  const chats = [
    { home: maple, address: "t-maple", pid: 3100, holder: 3111 },
    { home: cedar, address: "t-cedar", pid: 4200, holder: 4222 },
  ];
  const questions = makeChatAsksJson([makeAsk()]);
  for (const scenario of ["working", "no-matching-terminal", "cleared", "peer-corrupt"]) {
    const sources = new Map([[asksFile(maple), questions], [asksFile(cedar), questions]]);
    const app = await mountDecisions({
      homes: [maple, cedar],
      readHandler: (path) => sources.get(path),
      execHandler: (cmd, args) => {
        const result = (body) => ({ code: 0, stdout: JSON.stringify(body), stderr: "" });
        if (cmd === "/usr/bin/env" && args[2] === "ready") {
          const chat = chats.find(({ home }) => args[0] === `FM_HOME=${home.path}`);
          assert.ok(chat);
          assert.equal(args[1], `${chat.home.path}/bin/fm-inbox.sh`);
          return result({ lock: { state: "held", live_harness: true, pid: chat.holder } });
        }
        if (cmd === "hc" && args[0] === "ls") {
          const live = scenario === "no-matching-terminal" ? chats.slice(0, 1) : chats;
          return result({ terminals: live.map(({ address }) => ({ address, state: "live" })) });
        }
        if (cmd === "hc" && args[0] === "get") {
          const { address, pid, holder } = chats.find((chat) => chat.address === args.at(-1));
          return result({ address, state: "live", pid, foreground: { pid: holder }, status: { state: "working" } });
        }
        if (cmd === "ps") return { code: 0, stdout: "1\n", stderr: "" };
        if (cmd === "hc" && args[0] === "send") return result({ turn: 4, status: "working", started: false });
        return undefined;
      },
    });

    app.press("1");
    assert.equal(app.byId("decision-home-detail")?.text, "Maple");
    app.byId("decision-free-choice").click({}, app.cx);
    app.typeFreeText("Maple's unsent reply");
    app.byId("decision-back").click({}, app.cx);
    app.press("2");
    assert.equal(app.byId("decision-home-detail")?.text, "Cedar");
    assert.equal(app.textareaState.value(), "", scenario);
    assert.equal(app.byId("decision-send-submit")?.click, null, scenario);
    app.press("b");

    if (scenario === "cleared") sources.set(asksFile(cedar), null);
    if (scenario === "peer-corrupt") {
      sources.set(asksFile(maple), "{bad json");
      app.watches[0].trigger([asksFile(maple)]);
      await app.flush();
    }
    app.press("enter");
    await app.flush();
    assert.deepEqual(app.execCalls.filter(({ cmd }) => cmd === "/usr/bin/env").map(({ args }) => [...args]), [
      [`FM_HOME=${cedar.path}`, `${cedar.path}/bin/fm-inbox.sh`, "ready"],
    ], scenario);
    const sendCalls = app.execCalls.filter(({ cmd, args }) => cmd === "hc" && args[0] === "send").map(({ args }) => [...args]);
    if (scenario === "no-matching-terminal" || scenario === "cleared") {
      assert.deepEqual(sendCalls, [], scenario);
      assert.deepEqual(app.closedOverlays, [], scenario);
      assert.match(app.byId("decision-action-error")?.text, /nothing was sent/, scenario);
    } else {
      assert.deepEqual(sendCalls, [["send", "--json", "--", "t-cedar", "[Chat answer] ask-cost-edit: B Side-panel form"]], scenario);
      assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"], scenario);
    }
    assert.equal(app.readCalls.at(-1), asksFile(cedar));
  }
});

test("FmDecisions supports free-text-only asks and closes cleanly after sending", async () => {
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
  assert.equal(app.byId("decision-send-submit")?.click, null);

  app.typeFreeText("Use 15m TTL\nRoll out to staging first");
  app.byId("decision-send-submit").click({}, app.cx);
  await app.flush();
  assert.deepEqual(app.sentMessages.map((m) => m.text), ["[Chat answer] ask-free-only: Use 15m TTL Roll out to staging first"]);
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
});

test("FmDecisions presents an updated ask as a fresh question with no inherited choice or text", async () => {
  const before = makeChatAsksJson([makeAsk({ id: "ask-again", question: "Original question?" })]);
  const updated = makeChatAsksJson([makeAsk({ id: "ask-again", question: "Updated question?" })]);
  const app = await mountDecisions({ files: [before, updated, updated] });

  app.press("1");
  app.byId("decision-free-choice").click({}, app.cx);
  app.typeFreeText("reply for old question");

  app.byId("decisions-refresh").click({}, app.cx);
  await app.flush();
  assert.ok(app.byId("decision-gone"));
  app.press("backspace");
  app.press("1");
  assert.equal(app.byId("decision-send-submit")?.click, null, "no option is preselected");
  assert.equal(app.textareaState.value(), "");
  app.byId("decision-opt-B").click({}, app.cx);
  app.byId("decision-send-submit").click({}, app.cx);
  await app.flush();
  assert.equal(app.sentMessages.at(-1).text, "[Chat answer] ask-again: B Side-panel form");
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
});

test("FmDecisions prevents duplicate submits across rapid clicks, repeated Enter, and in-flight lookup/send", async () => {
  const gate = (match) => {
    const g = { reached: false };
    g.opened = new Promise((resolve) => { g.open = resolve; });
    g.handler = async (cmd, args) => {
      if ([cmd, ...args].join(" ").includes(match)) { g.reached = true; await g.opened; }
    };
    return g;
  };

  for (const stage of ["fm-inbox.sh", "hc send"]) {
    const gated = gate(stage);
    const app = await mountDecisions({ file: twoAsks(), execHandler: gated.handler });
    app.press("1");
    app.press("a");
    const submit = app.byId("decision-send-submit");
    submit.click({}, app.cx);
    // Duplicate clicks, Enter presses, held Enter, and navigation while sending must not start another send.
    submit.click({}, app.cx);
    app.press("enter");
    app.press("enter", {}, { is_held: true });
    app.press("2");
    app.press("b");
    assert.equal(app.byId("decision-send-submit")?.click, null);
    assert.equal(app.byId("detail-ask-id")?.text, "ask-1");
    await app.flush();
    assert.equal(gated.reached, true, stage);
    gated.open();
    await app.flush();
    assert.deepEqual(app.sentMessages.map((m) => m.text), ["[Chat answer] ask-1: A Inline cell editor"], stage);
    assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"], stage);
  }

  // Closing via Esc while lookup is in flight aborts before invoking hc send.
  const lookup = gate("fm-inbox.sh");
  const aborted = await mountDecisions({ file: twoAsks(), execHandler: lookup.handler });
  aborted.press("1");
  aborted.press("a");
  aborted.press("enter");
  await aborted.flush();
  assert.equal(lookup.reached, true);
  aborted.press("escape");
  lookup.open();
  await aborted.flush();
  assert.deepEqual(aborted.sentMessages, []);
  assert.deepEqual(aborted.closedOverlays, ["overlay-decisions-1"]);
});

test("an ask removed, updated, invalidated, or edited before hc send is never sent", async () => {
  const replacements = [
    makeChatAsksJson([makeAsk({ id: "ask-1", question: "A different question?" })]),
    makeChatAsksJson([makeAsk({ id: "ask-1", options: [{ key: "A", label: "Different label" }] })]),
    makeChatAsksJson([makeAsk({ id: "ask-2", question: "Only second remains" })]),
    makeChatAsksJson([]),
    null,
  ];
  for (const after of replacements) {
    const app = await mountDecisions({ files: [twoAsks(), after] });
    startSend(app);
    await app.flush();
    assert.deepEqual(app.sentMessages, []);
    assert.match(app.byId("decision-action-error")?.text ?? "", /changed or is no longer waiting in chat, so nothing was sent/);
    assert.deepEqual(app.closedOverlays, []);
  }

  // Invalid JSON on pre-send re-read refuses send and clears stale rows.
  const broken = await mountDecisions({ files: [twoAsks(), "{bad json"] });
  startSend(broken);
  await broken.flush();
  assert.deepEqual(broken.sentMessages, []);
  assert.ok(broken.byId("decisions-error-banner"));
  assert.match(broken.byId("decision-action-error")?.text ?? "", /Could not load chat questions, so nothing was sent: Invalid JSON/);
  broken.press("backspace");
  assert.equal(broken.byId("decision-row-ask-1"), undefined);

  // Focusing and typing into the editor while lookup is in flight aborts before hc send without losing text.
  let open;
  const opened = new Promise((r) => { open = r; });
  let reached = false;
  const editing = await mountDecisions({
    file: twoAsks(),
    execHandler: async (_cmd, args) => {
      if (!reached && args.join(" ").includes("fm-inbox.sh")) {
        reached = true;
        await opened;
      }
    },
  });
  editing.press("1");
  editing.byId("decision-free-choice").click({}, editing.cx);
  editing.typeFreeText("initial");
  editing.byId("decision-send-submit").click({}, editing.cx);
  await editing.flush();
  assert.equal(reached, true);
  editing.typeFreeText("initial plus edit");
  open();
  await editing.flush();
  assert.deepEqual(editing.sentMessages, []);
  assert.equal(editing.keyboard(), "editor");
  assert.equal(editing.textareaState.value(), "initial plus edit");
  assert.match(editing.byId("decision-action-error")?.text ?? "", /A reply is being edited, so nothing was sent/);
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

test("a send failure stays visible when its ask is replaced, on the list, and clears on the next send", async () => {
  const updated = makeChatAsksJson([makeAsk({ id: "ask-1", question: "Updated ask 1" })]);
  let app;
  let failed = false;
  app = await mountDecisions({
    files: [twoAsks(), twoAsks(), updated, updated],
    execHandler: async (cmd, args) => {
      if (failed || cmd !== "hc" || args[0] !== "send") return undefined;
      failed = true;
      app.watches.at(-1).trigger(["/fictional/firstmate/state/chat-asks.json"]);
      await new Promise((r) => setImmediate(r));
      return { code: 1, stdout: "", stderr: JSON.stringify({ error: { kind: "status_mismatch", message: "t-firstmate is working, not idle", hint: "nothing was typed" } }) };
    },
  });
  startSend(app);
  await app.flush();
  const shown = () => app.byId("decision-action-error")?.text;
  assert.ok(app.byId("decision-gone"));
  assert.match(shown() ?? "", /t-firstmate is working, not idle/);
  assert.deepEqual(app.closedOverlays, []);
  app.press("backspace");
  assert.ok(app.byId("decisions-list-view"));
  assert.match(shown() ?? "", /t-firstmate is working, not idle/);
  startSend(app);
  assert.equal(shown(), undefined);
  await app.flush();
  assert.deepEqual(app.sentMessages.map((m) => m.text), ["[Chat answer] ask-1: A Inline cell editor"]);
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

test("handlePopupKey handles detail option letters, Shift+R/J/K exceptions, choice navigation, Enter send/held-repeat, and editor isolation", () => {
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

  assert.deepEqual(handlePopupKey(detail, { key: "a", modifiers: {} }, items, { editorFocused: false }), { action: "select-option", key: "A" });
  assert.deepEqual(handlePopupKey(detail, { key: "z", modifiers: {} }, items, { editorFocused: false }), { action: "pass" });

  assert.deepEqual(handlePopupKey(detail, { key: "r", modifiers: {} }, items, { editorFocused: false }), { action: "refresh" });
  assert.deepEqual(handlePopupKey(detail, { key: "j", modifiers: {} }, items, { editorFocused: false }), { action: "move-choice", delta: 1 });
  assert.deepEqual(handlePopupKey(detail, { key: "down", modifiers: {} }, items, { editorFocused: false }), { action: "move-choice", delta: 1 });
  assert.deepEqual(handlePopupKey(detail, { key: "k", modifiers: {} }, items, { editorFocused: false }), { action: "move-choice", delta: -1 });
  assert.deepEqual(handlePopupKey(detail, { key: "up", modifiers: {} }, items, { editorFocused: false }), { action: "move-choice", delta: -1 });

  assert.deepEqual(handlePopupKey(detail, { key: "r", modifiers: { shift: true } }, items, { editorFocused: false }), { action: "select-option", key: "R" });
  assert.deepEqual(handlePopupKey(detail, { key: "j", modifiers: { shift: true } }, items, { editorFocused: false }), { action: "select-option", key: "J" });
  assert.deepEqual(handlePopupKey(detail, { key: "k", modifiers: { shift: true } }, items, { editorFocused: false }), { action: "select-option", key: "K" });
  const noRjkDetail = { view: "detail", cursorKey: "ask-key-2", selectedKey: "ask-key-2" };
  assert.deepEqual(handlePopupKey(noRjkDetail, { key: "r", modifiers: { shift: true } }, items, { editorFocused: false }), { action: "pass" });

  assert.deepEqual(handlePopupKey(detail, { key: "a", modifiers: { shift: true } }, items, { editorFocused: false }), { action: "pass" });
  assert.deepEqual(
    handlePopupKey(detail, { key: "b", modifiers: {} }, [{ askKey: "ask-key-1", options: [{ key: "b", label: "lower" }] }], { editorFocused: false }),
    { action: "select-option", key: "b" },
  );

  assert.deepEqual(handlePopupKey(detail, { key: "enter", modifiers: {} }, items, { editorFocused: false }), { action: "submit-detail" });
  assert.deepEqual(handlePopupKey(detail, { key: "enter", modifiers: {}, is_held: true }, items, { editorFocused: false }), { action: "noop" });
  assert.deepEqual(handlePopupKey(detail, { key: "enter", modifiers: { shift: true } }, items, { editorFocused: false }), { action: "pass" });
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

test("FmDecisions detail keyboard flow selects options by letter, respects Shift+R/J/K, navigates choices, and sends on Enter via hc send", async () => {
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
  assert.match(hint, /Enter Send/);
  assert.match(hint, /Cmd\+Enter Send while writing/);

  app.press("a");
  assert.equal(app.view.replyInputs.get(app.view.selectedKey).choice, "A");
  assert.equal(app.view.replyInputs.get(app.view.selectedKey).free, false);
  assert.equal(app.view.editorFocused, false);

  const readsBefore = app.readCalls.length;
  app.press("r");
  await app.flush();
  assert.equal(app.readCalls.length, readsBefore + 1);
  assert.equal(app.view.replyInputs.get(app.view.selectedKey).choice, "A");

  app.press("r", { shift: true });
  assert.equal(app.view.replyInputs.get(app.view.selectedKey).choice, "R");
  app.press("j", { shift: true });
  assert.equal(app.view.replyInputs.get(app.view.selectedKey).choice, "J");
  app.press("k", { shift: true });
  assert.equal(app.view.replyInputs.get(app.view.selectedKey).choice, "K");

  app.press("down");
  assert.equal(app.view.replyInputs.get(app.view.selectedKey).free, true);
  assert.equal(app.view.editorFocused, false);
  app.press("enter");
  assert.equal(app.view.editorFocused, true);
  assert.match(app.byId("decision-detail-hint")?.text ?? "", /Enter New line · Cmd\+Enter Send/);
  assert.deepEqual(app.sentMessages, []);
  app.press("a");
  app.press("r");
  app.press("2");
  app.press("enter");
  assert.equal(app.view.selectedKey, app.view.items[0].askKey);
  assert.equal(app.view.replyInputs.get(app.view.selectedKey).free, true);
  assert.deepEqual(app.sentMessages, []);

  app.byId("decision-opt-K").click({}, app.cx);
  assert.equal(app.view.editorFocused, false);
  app.press("k");
  assert.equal(app.view.replyInputs.get(app.view.selectedKey).choice, "J");
  app.press("up");
  assert.equal(app.view.replyInputs.get(app.view.selectedKey).choice, "R");

  // Held Enter repeat is ignored and does not trigger hc send.
  app.keyDown("enter", {}, { is_held: true });
  await app.flush();
  assert.deepEqual(app.sentMessages, []);

  // Normal Enter sends immediately via hc send (no Enter-release wait, no clipboard).
  app.press("enter");
  await app.flush();
  assert.deepEqual(app.sentMessages.map((m) => m.text), ["[Chat answer] ask-rjk: R Retry with backoff"]);
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
});

test("editor Enter writes a newline, and Cmd+Enter sends the reply exactly as written before the chord", async () => {
  for (const submitAddsNewline of [true, false]) {
    for (const [text, start, end, sent] of [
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
      assert.deepEqual(app.sentMessages.map((m) => m.text), sent === null ? [] : [`[Chat answer] ask-free: ${sent}`]);
    }

    const typed = await mountDecisions({ file: makeChatAsksJson([makeAsk({ id: "ask-free", options: [] })]), submitAddsNewline });
    typed.press("1");
    typed.press("enter");
    typed.typeFreeText("onetwo");
    typed.textareaState.set_selected_range({ start: 3, end: 3 });
    typed.press("enter");
    await typed.flush();
    assert.equal(typed.textareaState.value(), "one\ntwo");
    assert.deepEqual(typed.sentMessages, []);
    typed.press("enter", { platform: true });
    await typed.flush();
    assert.deepEqual(typed.sentMessages.map((m) => m.text), ["[Chat answer] ask-free: one two"]);

    const deleted = await mountDecisions({ file: makeChatAsksJson([makeAsk({ id: "ask-free", options: [] })]), submitAddsNewline });
    deleted.press("1");
    deleted.press("enter");
    deleted.typeFreeText("keep\nX");
    deleted.typeFreeText("keep\n");
    await new Promise((resolve) => setTimeout(resolve, 150));
    deleted.press("enter", { platform: true });
    await deleted.flush();
    assert.deepEqual(deleted.sentMessages.map((m) => m.text), ["[Chat answer] ask-free: keep"], "text deleted before the chord stays deleted");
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

test("short and long lists and details draw every row and choice with their footer and send button", async () => {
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
    assert.ok(app.byId("decision-send-submit"));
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
