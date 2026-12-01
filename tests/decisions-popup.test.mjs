// Behavioral tests for the independent fm-decisions popup mod (state, routing, and UI command sequences).
// These tests model Herdr focus and commands with fictional fixtures; native paste delivery and
// post-close focus in Herdr are outside what Node unit tests can prove.
// Run with: node --test tests/decisions-popup.test.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";
import {
  formatAnswerDraft,
  handlePopupKey,
  parseDecision,
  pendingDecisionsFromSnapshot,
  resolveHomeFromLayout,
  waitAge,
} from "../mods/fm-decisions/state.js";

const repoRoot = new URL("..", import.meta.url);
const NOW_MS = Date.parse("2026-11-11T05:00:00Z");

function makeRecord(overrides = {}) {
  return {
    id: "maple-cost-edit",
    title: "Where should supplier cost edits open?",
    repo: "maple-workshop",
    kind: "ship",
    state: "queued",
    structured: true,
    order: 1,
    priority: null,
    checked: false,
    since: "2026-11-10",
    done: null,
    current_role: "queued",
    requires_child_metadata: false,
    hold_reason: "Choose where supplier cost edits open | A: Inline cell editor | B: Side-panel form | Recommended: A",
    hold_kind: "captain",
    hold_until: null,
    hold_set: "2026-11-11T02:00:00Z",
    hold_age_days: 0,
    hold_bucket: "live",
    captain_actionable: true,
    blocked_by: null,
    blocked_by_ids: [],
    unresolved_blocker_ids: [],
    blocked_reason: null,
    body_lines: ["Captain hold set: 2026-11-11T02:00:00Z"],
    body_excerpt: "Captain hold set: 2026-11-11T02:00:00Z",
    links: [],
    local_note: null,
    pr_url: null,
    report_path: null,
    reported: null,
    merged: null,
    completion: { date: null, verb: null },
    raw: "",
    ...overrides,
  };
}

function makeSnapshot(records, tasks = []) {
  return {
    schema: "fm-fleet-snapshot.v1",
    generated: "2026-11-11T05:00:00Z",
    fm_home: "/fictional/firstmate",
    backlog: { path: "/fictional/firstmate/data/backlog.md", present: true, records },
    tasks,
  };
}

// The block fm-captain-hold.sh prepends, as fm-fleet-snapshot.sh projects it (no blank lines).
function resolution(mode, decision, { digest = "fictional-digest", selected = null } = {}) {
  const label = mode === "reconciled" ? "Reconciliation evidence:" : "Captain decision:";
  return [
    "Resolution recorded by fm-captain-hold.",
    `Decision digest: ${digest}`,
    `Resolution mode: ${mode}`,
    label,
    ...decision,
    ...(selected === null ? [] : [`Selected answer: ${selected}`]),
  ];
}

const doneFields = { state: "done", hold_reason: null, hold_set: null, hold_bucket: null, captain_actionable: false };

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

test("pendingDecisionsFromSnapshot includes only live actionable captain holds, ordered longest-waiting first, without inventing urgency", () => {
  const snapshot = makeSnapshot([
    makeRecord({
      id: "later-hold",
      title: "Newer live hold",
      repo: "orchard-atlas",
      priority: "0",
      hold_set: "2026-11-11T04:30:00Z",
      hold_reason: "Pick schema mode | A: Warn | B: Reject | Recommended: A",
    }),
    makeRecord({
      id: "older-hold",
      title: "Older live hold",
      repo: "maple-workshop",
      priority: null,
      hold_set: "2026-11-11T01:00:00Z",
      hold_reason: "Plain hold reason without pipe options",
    }),
    makeRecord({
      id: "deferred-hold",
      title: "Deferred hold",
      hold_bucket: "dated",
      hold_until: "2026-11-20",
      captain_actionable: false,
    }),
    makeRecord({
      id: "blocked-hold",
      title: "Blocked hold",
      hold_bucket: "blocked",
      captain_actionable: false,
    }),
    makeRecord({
      id: "future-hold",
      title: "Future hold",
      hold_kind: "future",
      hold_bucket: null,
      captain_actionable: false,
    }),
    makeRecord({
      id: "external-hold",
      title: "External hold",
      hold_kind: "external",
      hold_bucket: null,
      captain_actionable: false,
    }),
    makeRecord({
      id: "done-hold",
      title: "Already done hold",
      state: "done",
      hold_bucket: null,
      captain_actionable: false,
    }),
  ]);

  const items = pendingDecisionsFromSnapshot(snapshot, NOW_MS);
  assert.equal(items.length, 2);
  assert.deepEqual(items.map((x) => x.taskIds), [["older-hold"], ["later-hold"]]);

  // Older hold has no priority and no structured options; nothing invented.
  assert.equal(items[0].project, "maple-workshop");
  assert.equal(items[0].priority, null);
  assert.equal(items[0].waitAge, "4h 0m");
  assert.equal(items[0].holdReason, "Plain hold reason without pipe options");
  assert.equal(items[0].decision, null);

  // Newer hold preserves P0 priority and parsed options.
  assert.equal(items[1].project, "orchard-atlas");
  assert.equal(items[1].priority, 0);
  assert.equal(items[1].waitAge, "30m");
  assert.equal(items[1].decision?.question, "Pick schema mode");
  assert.deepEqual(items[1].decision?.options, [
    { label: "A", text: "Warn" },
    { label: "B", text: "Reject" },
  ]);
  assert.equal(items[1].decision?.recommended, "A");
});

test("pendingDecisionsFromSnapshot groups shared explicit topics under one stable identity while preserving all task IDs", () => {
  const snapshot = makeSnapshot([
    makeRecord({
      id: "task-alpha",
      title: "Alpha step",
      repo: "maple-workshop",
      priority: "2",
      hold_set: "2026-11-11T03:00:00Z",
      hold_reason: "[topic=rollout-mode] Choose rollout strategy | A: Canary | B: All at once | Recommended: A",
    }),
    makeRecord({
      id: "task-beta",
      title: "Beta step",
      repo: "maple-workshop",
      priority: "1",
      hold_set: "2026-11-11T02:00:00Z",
      hold_reason: "[topic=rollout-mode] Choose rollout strategy",
    }),
  ]);

  const items = pendingDecisionsFromSnapshot(snapshot, NOW_MS);
  assert.equal(items.length, 1);
  assert.equal(items[0].stableKey, "topic:rollout-mode");
  assert.deepEqual(items[0].taskIds, ["task-alpha", "task-beta"]);
  assert.equal(items[0].priority, 1);
  assert.equal(items[0].waitAge, "3h 0m");
  assert.equal(items[0].decision?.options.length, 2);
});

test("formatAnswerDraft routes by stable task IDs, sanitizes multiline input to one line, and blocks blanks", () => {
  const options = [
    { label: "A", text: "Inline cell editor" },
    { label: "B", text: "Side-panel form" },
  ];

  const empty = formatAnswerDraft(["maple-cost-edit"], { choice: "", options, freeText: "" });
  assert.equal(empty.ok, false);

  const blankFree = formatAnswerDraft(["maple-cost-edit"], { choice: "free", options, freeText: "  \n\t  " });
  assert.equal(blankFree.ok, false);

  const preset = formatAnswerDraft(["maple-cost-edit"], { choice: "B", options, freeText: "" });
  assert.equal(preset.ok, true);
  assert.equal(preset.terminalLine, "[Board answer] maple-cost-edit: B (Side-panel form) ");

  const multiline = formatAnswerDraft(["task-alpha", "task-beta"], {
    choice: "free",
    options,
    freeText: "Use option 2 for the pilot\nReview metrics after 3 days",
  });
  assert.equal(multiline.ok, true);
  assert.equal(
    multiline.terminalLine,
    "[Board answer] task-alpha, task-beta: Use option 2 for the pilot Review metrics after 3 days ",
  );
  assert.equal(multiline.terminalLine.includes("\n"), false);
  assert.equal(multiline.terminalLine.includes("\r"), false);
});

test("handlePopupKey navigates by number outside the editor and passes digits through inside the editor", () => {
  const items = [
    { holdKey: "task:first", taskIds: ["first"] },
    { holdKey: "task:second", taskIds: ["second"] },
  ];

  // Number key in list opens row 2 by holdKey.
  const open2 = handlePopupKey({ view: "list", cursorKey: "task:first", selectedKey: null }, { key: "2", modifiers: {} }, items, { editorFocused: false });
  assert.deepEqual(open2, { action: "open-detail", key: "task:second" });

  // Inside editor, digits and letters must pass straight through to the Textarea.
  const inEditor = handlePopupKey({ view: "detail", cursorKey: "task:second", selectedKey: "task:second" }, { key: "1", modifiers: {} }, items, { editorFocused: true });
  assert.deepEqual(inEditor, { action: "pass" });

  // Escape always closes the overlay.
  const escInEditor = handlePopupKey({ view: "detail", cursorKey: "task:second", selectedKey: "task:second" }, { key: "escape", modifiers: {} }, items, { editorFocused: true });
  assert.deepEqual(escInEditor, { action: "close" });

  // Backspace outside editor on detail returns to list.
  const back = handlePopupKey({ view: "detail", cursorKey: "task:second", selectedKey: "task:second" }, { key: "backspace", modifiers: {} }, items, { editorFocused: false });
  assert.deepEqual(back, { action: "back" });

  // Modified number keys (e.g. Cmd+1) are not captured.
  const cmd1 = handlePopupKey({ view: "list", cursorKey: "task:first", selectedKey: null }, { key: "1", modifiers: { platform: true } }, items, { editorFocused: false });
  assert.deepEqual(cmd1, { action: "pass" });
});

test("a re-held task, changed question, or changed topic membership gets a new hold identity", () => {
  const block = resolution("answered", ["A (Inline cell editor)"]);
  const first = makeRecord();
  const reheld = makeRecord({ hold_set: "2026-11-11T04:00:00Z", body_lines: ["Captain hold set: 2026-11-11T04:00:00Z", ...block] });
  const reworded = makeRecord({ hold_reason: "Is the inline editor final? | A: Inline cell editor | B: No" });
  const unstamped = makeRecord({ hold_set: null, body_lines: [] });
  const unstampedReheld = makeRecord({ hold_set: null, body_lines: block });
  const keyOf = (...records) => pendingDecisionsFromSnapshot(makeSnapshot(records), NOW_MS)[0].holdKey;

  assert.notEqual(keyOf(first), keyOf(reheld));
  assert.notEqual(keyOf(first), keyOf(reworded));
  assert.notEqual(keyOf(unstamped), keyOf(unstampedReheld));

  const topic = (id) => makeRecord({ id, hold_reason: "[topic=rollout] Choose | A: Canary | B: All" });
  const [a, b, c] = ["task-a", "task-b", "task-c"].map(topic);
  assert.notEqual(keyOf(a, b), keyOf(a, b, c));
  assert.notEqual(keyOf(a, b), keyOf(b));
  assert.equal(keyOf(a, b), keyOf(b, a), "backlog order is not identity");
});

// The Board's own functions, run from its source, as the oracle for the rules the popup copies.
async function loadBoard(scope = {}) {
  const source = (await readFile(new URL("mods/fm-board/main.js", repoRoot), "utf8"))
    .replace(/^import .*;$/gm, "")
    .replace("export default class FmBoard", "class FmBoard");
  return vm.runInNewContext(`${source}\n({ cardsFrom, parseDecision, waitAge, FmBoard })`, { View: class {}, ...scope });
}

test("the popup lists exactly the holds the Board shows under Answer now", async () => {
  const { cardsFrom } = await loadBoard();
  const records = [];
  const tasks = [];
  const states = [undefined, "unknown", "working", "blocked", "paused", "parked", "done", "failed", "idle"];
  const hints = [{}, { pending_decision: true }, { blocked_event: true }, { last_event_text: "resolved: x" }, { last_event_text: "done: x" }];
  const holds = [
    {},
    { state: "in_flight" },
    { state: "done" },
    { hold_reason: null },
    { hold_kind: "future" },
    { hold_kind: "external" },
    { hold_bucket: "dated" },
    { hold_bucket: "aged" },
    { hold_bucket: "blocked" },
  ];
  for (const state of states) {
    for (const hint of hints) {
      for (const hold of holds) {
        const id = `task-${records.length}`;
        records.push(makeRecord({ id, ...hold }));
        if (state) tasks.push({ id, current_state: { state }, hints: hint });
      }
    }
  }
  const snapshot = makeSnapshot(records, tasks);
  const board = cardsFrom(snapshot).filter((c) => c.column === "held" && c.holdGroup === "now").map((c) => c.id);
  assert.ok(board.length > 0 && board.length < records.length);
  assert.deepEqual(pendingDecisionsFromSnapshot(snapshot, NOW_MS).flatMap((x) => x.taskIds), [...board]);
});

test("the popup parses hold text and wait ages exactly as the Board does", async () => {
  const board = await loadBoard();
  for (const text of [
    null, "", "plain prose", "q | ctx line | A: x", "q | A： 옵션 | 권장： A", "[topic=t-1] shared",
    " [topic=t-1]  q | A: x | B: y | Recommended: B because", "q | a: lower",
  ]) {
    const expected = board.parseDecision(text);
    assert.deepEqual(parseDecision(text), expected && JSON.parse(JSON.stringify(expected)));
  }
  for (const stamp of [null, "", "soon", "2026-11-11", "2026-11-08", "2026-11-11T04:30:00Z", "2026-11-09T01:00:00Z"]) {
    assert.equal(waitAge(stamp, NOW_MS), board.waitAge(stamp, NOW_MS));
  }
});


function makeElement() {
  const node = { id: null, click: null, keyDown: null, kids: [], calls: [] };
  const self = new Proxy(node, {
    get(target, name) {
      if (name === "node") return target;
      return (...args) => {
        if (!["child", "children", "when", "id", "on_click", "on_key_down"].includes(name)) {
          target.calls.push([name, ...args]);
        }
        if (name === "id") target.id = args[0];
        else if (name === "on_click") target.click = args[0];
        else if (name === "on_key_down") target.keyDown = args[0];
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
    const { id, click, keyDown, kids, calls } = kid.node;
    const entry = id === null ? null : { id, click, keyDown, calls, text: "" };
    if (entry) out.push(entry);
    const text = kids.map(walk).filter(Boolean).join(" ");
    if (entry) entry.text = text;
    return text;
  };
  walk(tree);
  return out;
}

async function mountDecisions({
  snapshot = null,
  snapshots = null,
  layoutObj = null,
  home = "/fictional/firstmate",
  overlayId = "overlay-decisions-1",
  checkMode = false,
  terminalId = "t-firstmate",
  clipboardTypes = "«class utf8», 18, string, 18",
  execHandler = null,
  stealKeyboard = false,
} = {}) {
  const stateMod = await import("../mods/fm-decisions/state.js");
  const source = (await readFile(new URL("mods/fm-decisions/main.js", repoRoot), "utf8"))
    .replace(/^import[\s\S]*?;\n/gm, "")
    .replace("export default class FmDecisions", "class FmDecisions");

  let snapshotQueue = snapshots ? [...snapshots] : [snapshot];
  let clipboardCount = 10;
  let clipboardContent = "original clipboard";
  const pastedLines = [];
  const commands = [];
  const closedOverlays = [];
  const execCalls = [];
  const watches = [];
  // A local model of Herdr's focus/command flow for unit testing — not verification of native
  // Herdr paste delivery or post-close focus. One surface holds the modeled keyboard ("popup",
  // "editor", "dialog" after a bare blur, or a terminal address).
  let keyboard = null;
  let paneTerminal = "t-other";
  const terminalKeys = [];
  const setKeyboard = (to) => {
    const left = keyboard;
    keyboard = to;
    if (left === "editor" && to !== "editor") textareaState.emit("blur");
    if (to === "editor" && left !== "editor") textareaState.emit("focus");
  };
  let textareaReleased = false;
  let textareaVal = "";
  let textareaListeners = {};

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
        }
        return { cancel() {} };
      },
    },
    focus_handle() {
      const h = {
        focus() { setKeyboard("popup"); },
        is_focused: () => keyboard === "popup",
        release: () => true,
      };
      return h;
    },
  };

  const textareaState = {
    on(ev, fn) { (textareaListeners[ev] ??= []).push(fn); },
    emit(ev) { for (const fn of textareaListeners[ev] ?? []) fn({}, cx); },
    value: () => textareaVal,
    set_value(v) { textareaVal = String(v ?? ""); },
    set_auto_grow() {},
    set_soft_wrap() {},
    focus() { setKeyboard("editor"); },
    blur() { if (keyboard === "editor") setKeyboard("dialog"); },
    release() { textareaReleased = true; return true; },
  };

  const defaultExec = async (cmd, args = []) => {
    execCalls.push({ cmd, args });
    if (execHandler) {
      const custom = await execHandler(cmd, args);
      if (custom !== undefined) return custom;
    }
    const joined = args.join(" ");
    if (cmd === "/usr/bin/env" && joined.includes("fm-fleet-snapshot.sh")) {
      const nextSnap = snapshotQueue.length > 1 ? snapshotQueue.shift() : snapshotQueue[0];
      if (nextSnap instanceof Error) return { code: 1, stdout: "", stderr: nextSnap.message };
      return { code: 0, stdout: JSON.stringify(nextSnap), stderr: "" };
    }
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
      return {
        code: 0,
        stdout: clipboardTypes,
        stderr: "",
      };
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
    TextareaState: {
      new: () => {
        textareaVal = "";
        textareaListeners = {};
        return textareaState;
      },
    },
    Textarea: { new: makeElement },
    props: () => ({ home, overlay: overlayId }),
    checking: () => checkMode,
    layout: () => layoutObj,
    theme: () => theme,
    settings: () => ({ font_size: 14 }),
    focused: () => ({ terminal: paneTerminal }),
    run: (name, args) => {
      commands.push({ name, args });
      if (name === "agent.focus") {
        setImmediate(() => {
          paneTerminal = args.terminal;
          if (view.closed || stealKeyboard) setKeyboard(args.terminal);
        });
      }
      // Models pasting into the focused terminal pane.
      if (name === "terminal.paste") {
        assert.equal(["popup", "editor", "dialog"].includes(keyboard) ? paneTerminal : keyboard, terminalId);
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
    watchFolder: () => {
      let resolveWatch;
      const p = new Promise((r) => { resolveWatch = r; });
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
  let view = new FmDecisions();
  view.init({}, cx);
  const flush = async () => {
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setImmediate(r));
    }
  };
  await flush();

  return {
    get view() { return view; },
    cx,
    flush,
    // A new popup over the same loaded mod module, so anything the mod keeps between opens carries over.
    reopen: async () => {
      view = new FmDecisions();
      view.init({}, cx);
      await flush();
    },
    render: () => collectDrawn(view.render()),
    clipboard: () => clipboardContent,
    // Routes keys in the model to whichever surface holds the modeled keyboard.
    keyDown: (key, modifiers = {}) => {
      if (keyboard === "dialog") return;
      if (!["popup", "editor"].includes(keyboard)) { terminalKeys.push(key); return; }
      collectDrawn(view.render()).find((x) => x.id === "fm-decisions-root").keyDown({ key, modifiers }, cx);
    },
    press(key, modifiers = {}) { this.keyDown(key, modifiers); },
    terminalKeys,
    keyboard: () => keyboard,
    clickTerminal: () => setKeyboard(paneTerminal),
    byId: (id) => collectDrawn(view.render()).find((x) => x.id === id),
    textareaState,
    pastedLines,
    commands,
    closedOverlays,
    execCalls,
    watches,
    isTextareaReleased: () => textareaReleased,
    setNextSnapshots: (arr) => { snapshotQueue = [...arr]; },
    typeFreeText: (text) => {
      textareaState.focus();
      textareaState.set_value(text);
      textareaState.emit("change");
    },
  };
}

test("fm-decisions mod.json declares native overlay dialog and command palette entry", async () => {
  const manifest = JSON.parse(await readFile(new URL("mods/fm-decisions/mod.json", repoRoot), "utf8"));
  assert.equal(manifest.place, "none");
  assert.equal(manifest.overlay?.kind, "dialog");
  assert.equal(manifest.overlay?.width, 720);
  const entry = manifest.palette?.find((p) => p.command === "mod.open" && p.args?.name === "fm-decisions");
  assert.ok(entry, "palette entry for mod.open fm-decisions must exist");
});

test("FmDecisions skips side effects in checking() mode and cleans up watchers and textarea on close()", async () => {
  const checked = await mountDecisions({ checkMode: true, snapshot: makeSnapshot([]) });
  assert.equal(checked.execCalls.length, 0);
  assert.equal(checked.watches.length, 0);
  assert.ok(checked.byId("fm-decisions-root"));

  const live = await mountDecisions({ snapshot: makeSnapshot([makeRecord()]) });
  assert.equal(live.watches.length, 2);
  live.view.close();
  assert.equal(live.watches.every((w) => w.cancelled), true);
  assert.equal(live.isTextareaReleased(), true);
});

test("FmDecisions List-first flow: opens numbered list, navigates by number, goes back, and closes via Esc or ×", async () => {
  const snap = makeSnapshot([
    makeRecord({ id: "hold-one", title: "First decision", repo: "maple-workshop", priority: "1", hold_set: "2026-11-11T01:00:00Z" }),
    makeRecord({ id: "hold-two", title: "Second decision", repo: "orchard-atlas", priority: null, hold_set: "2026-11-11T02:00:00Z" }),
  ]);
  const app = await mountDecisions({ snapshot: snap });

  // Opens List-first.
  assert.ok(app.byId("decisions-list-view"));
  assert.equal(app.byId("decision-num-1")?.text, "1");
  assert.equal(app.byId("decision-num-2")?.text, "2");
  assert.equal(app.byId("decision-prio-task:hold-one")?.text, "P1");
  assert.equal(app.byId("decision-prio-task:hold-two"), undefined);

  // Press "2" outside editor -> opens detail for hold-two.
  const root = app.byId("fm-decisions-root");
  root.keyDown({ key: "2", modifiers: {} }, app.cx);
  assert.ok(app.byId("decisions-detail-view"));
  assert.equal(app.byId("detail-title")?.text, "Second decision");

  // Click back -> returns to list view.
  app.byId("decision-back").click({}, app.cx);
  assert.ok(app.byId("decisions-list-view"));

  // Close via × and via Esc.
  app.byId("decisions-close").click({}, app.cx);
  app.byId("fm-decisions-root").keyDown({ key: "escape", modifiers: {} }, app.cx);
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1", "overlay-decisions-1"]);
});

test("FmDecisions routes by stable task identity across reorder and never submits Enter or merges PRs", async () => {
  const initialSnap = makeSnapshot([
    makeRecord({ id: "hold-alpha", title: "Alpha choice", hold_set: "2026-11-11T01:00:00Z" }),
    makeRecord({
      id: "hold-pr-approval",
      title: "Approve merge of decision-summary PR?",
      repo: "firstmate-board",
      hold_set: "2026-11-11T02:00:00Z",
      hold_reason: "Approve merge of PR #42? | A: Approve merge | B: Hold for review | Recommended: A",
    }),
  ]);
  // Reordered snapshot: a brand-new older hold arrives at #1, shifting hold-pr-approval from #2 to #3.
  const reorderedSnap = makeSnapshot([
    makeRecord({ id: "hold-urgent-new", title: "New oldest hold", hold_set: "2026-11-10T23:00:00Z" }),
    makeRecord({ id: "hold-alpha", title: "Alpha choice", hold_set: "2026-11-11T01:00:00Z" }),
    makeRecord({
      id: "hold-pr-approval",
      title: "Approve merge of decision-summary PR?",
      repo: "firstmate-board",
      hold_set: "2026-11-11T02:00:00Z",
      hold_reason: "Approve merge of PR #42? | A: Approve merge | B: Hold for review | Recommended: A",
    }),
  ]);

  const app = await mountDecisions({ snapshots: [initialSnap, reorderedSnap] });

  // Open row #2 (hold-pr-approval).
  app.press("2");
  assert.equal(app.byId("detail-task-ids")?.text, "hold-pr-approval");

  // Refresh while on detail page -> list reorders, hold-pr-approval is now #3, detail stays on hold-pr-approval!
  app.byId("decisions-refresh").click({}, app.cx);
  await app.flush();
  assert.equal(app.byId("detail-task-ids")?.text, "hold-pr-approval");
  assert.match(app.byId("decision-position")?.text ?? "", /#3 of 3/);

  // Choose option A and draft reply.
  app.byId("decision-opt-A").click({}, app.cx);
  app.byId("decision-draft-submit").click({}, app.cx);
  await app.flush();

  // Draft pasted into Firstmate input using stable task id, never hc send, never gh/git merge!
  assert.deepEqual(app.pastedLines, ["[Board answer] hold-pr-approval: A (Approve merge) "]);
  assert.deepEqual(app.commands.map((c) => [c.name, c.args?.terminal ?? c.args?.id]), [
    ["agent.focus", "t-firstmate"],
    ["terminal.paste", undefined],
    ["closeOverlay", "overlay-decisions-1"],
    ["agent.focus", "t-firstmate"],
  ]);
  // Every program the documented draft route and snapshot read may run, over the full argv.
  const home = "/fictional/firstmate";
  const isShell = ({ args }) => args[1] === "sh";
  const argvs = new Set(app.execCalls.filter((e) => !isShell(e)).map(({ cmd, args }) => [cmd, ...args].join(" ")));
  assert.deepEqual([...argvs].sort(), [
    `/usr/bin/env FM_HOME=${home} ${home}/bin/fm-fleet-snapshot.sh --json`,
    `/usr/bin/env FM_HOME=${home} ${home}/bin/fm-inbox.sh ready`,
    "/usr/bin/env LC_ALL=en_US.UTF-8 osascript -e clipboard info",
    '/usr/bin/env LC_ALL=en_US.UTF-8 osascript -l JavaScript -e ObjC.import("AppKit"); $.NSPasteboard.generalPasteboard.changeCount',
    "hc get t-firstmate --json",
    "hc ls --json",
  ]);
  // The clipboard shell scripts run only clipboard, temp-file, and shell builtin commands.
  const shellWords = app.execCalls.filter(isShell).flatMap(({ args }) =>
    args[3].split(/\|\||&&|[;|{}]|\$\(|\)/).map((part) => part.trim().replace(/^(if|then) /, "").split(/[\s=]/)[0]));
  const allowed = ["[", "exit", "f", "fi", "mktemp", "pbcopy", "pbpaste", "printf", "rm", "s", ""];
  assert.deepEqual([...new Set(shellWords)].filter((w) => !allowed.includes(w)), []);
  assert.ok(shellWords.includes("pbcopy"));

  // Closes and requests focus on Firstmate's terminal with the draft unsent.
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
  assert.equal(app.clipboard(), "original clipboard");
  assert.deepEqual(app.terminalKeys, []);
});

test("FmDecisions handles multiline free text without editor digit hijacking, closes on success, and reopens the hold as never drafted", async () => {
  const snap = makeSnapshot([
    makeRecord({ id: "hold-1", title: "First question", hold_set: "2026-11-11T01:00:00Z" }),
    makeRecord({ id: "hold-2", title: "Second question", hold_set: "2026-11-11T02:00:00Z" }),
  ]);

  const app = await mountDecisions({ snapshot: snap });
  app.byId("fm-decisions-root").keyDown({ key: "2", modifiers: {} }, app.cx);
  app.byId("decision-opt-free").click({}, app.cx);

  // While editor is focused, pressing "1" must NOT jump to hold-1.
  app.typeFreeText("Line 1: keep the pilot flag\nLine 2: revisit after 2 days");
  app.byId("fm-decisions-root").keyDown({ key: "1", modifiers: {} }, app.cx);
  assert.equal(app.byId("detail-task-ids")?.text, "hold-2");

  // Draft multiline reply -> single-line safe paste and overlay closes cleanly.
  app.byId("decision-draft-submit").click({}, app.cx);
  await app.flush();
  assert.deepEqual(app.pastedLines, [
    "[Board answer] hold-2: Line 1: keep the pilot flag Line 2: revisit after 2 days ",
  ]);
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);

  // Reopening before Firstmate records the answer presents the hold exactly as one never drafted.
  await app.reopen();
  const fresh = await mountDecisions({ snapshot: snap });
  const presented = (popup) => popup.render().map(({ id, text, click }) => [id, text, Boolean(click)]);
  assert.ok(app.byId("decision-row-task:hold-2"));
  assert.deepEqual(presented(app), presented(fresh));
  for (const popup of [app, fresh]) popup.press("2");
  assert.equal(app.byId("detail-task-ids")?.text, "hold-2");
  assert.deepEqual(presented(app), presented(fresh));
  for (const popup of [app, fresh]) popup.byId("decision-opt-free").click({}, popup.cx);
  assert.deepEqual(presented(app), presented(fresh));
  assert.equal(app.textareaState.value(), "");
});

test("FmDecisions retains last known holds and surfaces an error banner when refresh fails", async () => {
  const initialSnap = makeSnapshot([
    makeRecord({ id: "hold-one", title: "First pending hold", hold_set: "2026-11-11T01:00:00Z" }),
    makeRecord({ id: "hold-two", title: "Second pending hold", hold_set: "2026-11-11T02:00:00Z" }),
  ]);
  const updatedSnap = makeSnapshot([
    makeRecord({ id: "hold-two", title: "Second pending hold", hold_set: "2026-11-11T02:00:00Z" }),
  ]);

  const app = await mountDecisions({
    snapshots: [initialSnap, new Error("snapshot exited 2"), updatedSnap],
  });

  // Trigger failing refresh -> error banner shown, last known holds retained.
  app.byId("decisions-refresh").click({}, app.cx);
  await app.flush();
  assert.match(app.byId("decisions-error-banner")?.text ?? "", /Refresh failed.*snapshot exited 2.*unconfirmed/i);
  assert.ok(app.byId("decision-row-task:hold-one"));
  assert.ok(app.byId("decision-row-task:hold-two"));

  // Trigger succeeding refresh -> error banner clears and list updates to snapshot truth.
  app.byId("decisions-refresh").click({}, app.cx);
  await app.flush();
  assert.equal(app.byId("decisions-error-banner"), undefined);
  assert.equal(app.byId("decision-row-task:hold-one"), undefined);
  assert.ok(app.byId("decision-row-task:hold-two"));
});

test("FmDecisions stays open with an error when Firstmate terminal is absent or the clipboard would not survive", async () => {
  const snap = makeSnapshot([makeRecord({ id: "hold-err", title: "Error test" })]);

  const noTerm = await mountDecisions({ snapshot: snap, terminalId: null });
  noTerm.byId("fm-decisions-root").keyDown({ key: "1", modifiers: {} }, noTerm.cx);
  noTerm.byId("decision-opt-A").click({}, noTerm.cx);
  noTerm.byId("decision-draft-submit").click({}, noTerm.cx);
  await noTerm.flush();
  assert.match(noTerm.byId("decision-action-error")?.text ?? "", /Could not find the live Firstmate terminal/i);
  assert.deepEqual(noTerm.closedOverlays, []);
  assert.deepEqual(noTerm.pastedLines, []);

  // Clipboard classes pbpaste/pbcopy cannot restore; a URL type beside plain text is restorable.
  for (const types of ["TIFF picture, 1234", "«class PDF », 9, string, 3", "«class BMP », 9", "«class heic», 9",
    "«class 8BPS», 9", "«class icns», 9", "«class jp2 », 9", "alias, 9", "«class fss », 9", "«class furl», 9", "«class RTFD», 9, string, 3"]) {
    const app = await mountDecisions({ snapshot: snap, clipboardTypes: types });
    app.press("1");
    app.byId("decision-opt-A").click({}, app.cx);
    app.byId("decision-draft-submit").click({}, app.cx);
    await app.flush();
    assert.match(app.byId("decision-action-error")?.text ?? "", /Clipboard holds an image or file/i, types);
    assert.deepEqual(app.closedOverlays, []);
    assert.deepEqual(app.pastedLines, []);
  }
  const url = await mountDecisions({ snapshot: snap, clipboardTypes: "«class urln», 9, string, 3" });
  url.press("1");
  url.byId("decision-opt-A").click({}, url.cx);
  url.byId("decision-draft-submit").click({}, url.cx);
  await url.flush();
  assert.equal(url.pastedLines.length, 1);
  assert.deepEqual(url.closedOverlays, ["overlay-decisions-1"]);
});

test("FmDecisions resolves Firstmate home from layout() when opened via mod.open without props.home", async () => {
  const snap = makeSnapshot([makeRecord({ id: "hold-from-layout", title: "Opened via Cmd+K" })]);
  const layoutObj = {
    id: "root",
    children: [
      { id: "board", type: "block", content: { mod: "fm-board", props: { home: "/fictional/from-layout" } } },
    ],
  };
  const app = await mountDecisions({ snapshot: snap, home: "", layoutObj });
  assert.equal(app.byId("decision-row-title-task:hold-from-layout")?.text, "Opened via Cmd+K");
  const snapCall = app.execCalls.find((c) => c.args.join(" ").includes("fm-fleet-snapshot.sh"));
  assert.ok(snapCall?.args.includes("FM_HOME=/fictional/from-layout"));

  const none = await mountDecisions({ snapshot: snap, home: "", layoutObj: { id: "root", children: [] } });
  assert.ok(none.byId("decisions-no-home"));
  none.byId("decisions-refresh").click({}, none.cx);
  await none.flush();
  assert.deepEqual(none.execCalls, []);
});

test("FmDecisions supports free-text-only holds and closes cleanly after drafting", async () => {
  const initialSnap = makeSnapshot([
    makeRecord({
      id: "hold-free-only",
      title: "Explain desired cache TTL",
      hold_reason: "No preset options — write the desired cache TTL and rollout note.",
      hold_set: "2026-11-11T01:00:00Z",
    }),
  ]);

  const app = await mountDecisions({ snapshot: initialSnap });
  app.byId("fm-decisions-root").keyDown({ key: "1", modifiers: {} }, app.cx);
  // Free-text-only hold shows editor directly without needing a preset toggle.
  assert.ok(app.byId("decision-free-editor"));
  assert.equal(app.byId("decision-options"), undefined);

  // Blank text cannot draft (button is disabled -> no click handler).
  assert.equal(app.byId("decision-draft-submit")?.click, null);

  app.typeFreeText("Use 15m TTL\nRoll out to staging first");
  app.byId("decision-draft-submit").click({}, app.cx);
  await app.flush();
  assert.deepEqual(app.pastedLines, ["[Board answer] hold-free-only: Use 15m TTL Roll out to staging first "]);
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
  assert.deepEqual(app.commands.map((c) => c.name), ["agent.focus", "terminal.paste", "closeOverlay", "agent.focus"]);
});

test("FmDecisions initial load failure shows load-failed state instead of falsely claiming no pending holds", async () => {
  const app = await mountDecisions({ snapshots: [new Error("snapshot exited 1")] });
  assert.ok(app.byId("decisions-error-banner"));
  assert.ok(app.byId("decisions-load-failed"));
  assert.equal(app.byId("decisions-empty"), undefined);
});

test("FmDecisions shows the complete hold reason, and each distinct reason of a topic with its tasks", async () => {
  const single = await mountDecisions({ snapshot: makeSnapshot([makeRecord({ id: "one", hold_reason: "q | ctx line | A: x" })]) });
  single.press("1");
  assert.equal(single.byId("detail-hold-reason")?.text, "HOLD DETAIL q | ctx line | A: x");

  const lead = "[topic=rollout] Choose rollout | A: Canary | B: All";
  const topic = await mountDecisions({
    snapshot: makeSnapshot([
      makeRecord({ id: "task-a", hold_reason: lead }),
      makeRecord({ id: "task-b", hold_reason: "[topic=rollout] Beta also needs a migration window" }),
      makeRecord({ id: "task-c", hold_reason: lead }),
    ]),
  });
  topic.press("1");
  assert.equal(topic.byId("detail-hold-reason-1")?.text, `task-a, task-c ${lead}`);
  assert.equal(topic.byId("detail-hold-reason-2")?.text, "task-b [topic=rollout] Beta also needs a migration window");
  assert.equal(topic.byId("detail-hold-reason-3"), undefined);
});

test("FmDecisions presents a re-held task as a fresh hold with no inherited unsent choice or text", async () => {
  const before = makeRecord({ id: "hold-again", title: "Ask again" });
  const block = resolution("released", ["A (Inline cell editor)"]);
  const reheld = makeRecord({
    id: "hold-again",
    title: "Ask again",
    hold_set: "2026-11-11T04:00:00Z",
    body_lines: ["Captain hold set: 2026-11-11T04:00:00Z", ...block],
  });
  const app = await mountDecisions({ snapshots: [makeSnapshot([before]), makeSnapshot([reheld]), makeSnapshot([reheld])] });
  app.press("1");
  app.byId("decision-opt-free").click({}, app.cx);
  app.typeFreeText("draft for old hold");

  // Refresh brings the re-held instance -> old detail shows decision-gone, inbox opens fresh hold with empty draft.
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
  assert.equal(app.pastedLines.at(-1), "[Board answer] hold-again: B (Side-panel form) ");
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
});

test("FmDecisions runs one draft at a time and blocks navigation and closing until clipboard restore finishes", async () => {
  const snap = makeSnapshot([
    makeRecord({ id: "hold-1", hold_set: "2026-11-11T01:00:00Z" }),
    makeRecord({ id: "hold-2", hold_set: "2026-11-11T02:00:00Z" }),
  ]);
  const gate = (match) => {
    const g = { reached: false };
    g.opened = new Promise((resolve) => { g.open = resolve; });
    g.handler = async (_cmd, args) => {
      if (args.join(" ").includes(match)) { g.reached = true; await g.opened; }
    };
    return g;
  };

  // While the terminal is still being found: no second draft from this hold or another one.
  const lookup = gate("fm-inbox.sh");
  const one = await mountDecisions({ snapshot: snap, execHandler: lookup.handler });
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
  assert.deepEqual(one.pastedLines, ["[Board answer] hold-1: A (Inline cell editor) "]);
  assert.deepEqual(one.closedOverlays, ["overlay-decisions-1"]);

  // Navigation, choices, and closing wait until the clipboard is restored.
  const restore = gate('pbcopy < "$1"');
  const two = await mountDecisions({ snapshot: snap, execHandler: restore.handler });
  two.press("1");
  two.byId("decision-opt-A").click({}, two.cx);
  two.byId("decision-draft-submit").click({}, two.cx);
  await two.flush();
  assert.equal(restore.reached, true);
  two.byId("decisions-close").click({}, two.cx);
  two.byId("decision-back").click({}, two.cx);
  two.byId("decision-opt-free").click({}, two.cx);
  for (const key of ["escape", "backspace", "2", "enter"]) two.press(key);
  assert.deepEqual(two.closedOverlays, []);
  assert.equal(two.byId("detail-task-ids")?.text, "hold-1");
  assert.equal(two.byId("decision-free-editor"), undefined);
  restore.open();
  await two.flush();
  assert.equal(two.clipboard(), "original clipboard");
  assert.deepEqual(two.terminalKeys, []);
  assert.deepEqual(two.closedOverlays, ["overlay-decisions-1"]);
});

const twoHolds = () => makeSnapshot([
  makeRecord({ id: "hold-1", hold_set: "2026-11-11T01:00:00Z" }),
  makeRecord({ id: "hold-2", hold_set: "2026-11-11T02:00:00Z" }),
]);

function startDraft(app) {
  app.press("1");
  app.byId("decision-opt-A").click({}, app.cx);
  app.byId("decision-draft-submit").click({}, app.cx);
}

test("a successful draft closes the popup and issues agent.focus for Firstmate without any held-key guard", async () => {
  const app = await mountDecisions({ snapshot: twoHolds() });
  // Unmatched keyDown events (e.g. Shift+symbol typing or missing keyUp) must never strand the popup open.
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
      snapshot: twoHolds(),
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
    assert.equal(app.byId("detail-task-ids")?.text, "hold-2");
  }
});

test("nothing is pasted if the modeled keyboard focus leaves the popup before paste, and the popup reclaims focus", async () => {
  let clicked;
  clicked = await mountDecisions({
    snapshot: twoHolds(),
    execHandler: async (_cmd, args) => { if (args.join(" ").includes('"$1" | pbcopy')) clicked.clickTerminal(); },
  });
  const stolen = await mountDecisions({ snapshot: twoHolds(), stealKeyboard: true });
  for (const app of [clicked, stolen]) {
    startDraft(app);
    await app.flush();
    assert.deepEqual(app.pastedLines, []);
    assert.equal(app.clipboard(), "original clipboard");
    assert.match(app.byId("decision-action-error")?.text ?? "", /lost the keyboard/);
    assert.equal(app.keyboard(), "popup");
    assert.deepEqual(app.closedOverlays, []);
  }
});

test("a reply changed while its draft is prepared is never pasted as it was", async () => {
  const choose = (option) => (app) => app.byId(`decision-opt-${option}`).click({}, app.cx);
  const write = (text) => (app) => {
    choose("free")(app);
    app.typeFreeText(text);
  };
  const leaveEditor = (app) => {
    app.textareaState.blur();
    app.view.handle.focus();
  };
  const cases = [
    { start: choose("A"), change: choose("B"), redraft: "hold-1: B (Side-panel form)" },
    { start: choose("A"), change: (app) => { write("my words")(app); leaveEditor(app); }, redraft: "hold-1: my words" },
    { start: write("first words"), change: choose("B"), redraft: "hold-1: B (Side-panel form)" },
    {
      start: write("first words"),
      change: (app) => { app.typeFreeText("corrected words"); leaveEditor(app); },
      redraft: "hold-1: corrected words",
    },
    { start: choose("A"), change: (app) => { app.press("2"); choose("B")(app); }, redraft: "hold-2: B (Side-panel form)" },
    {
      start: choose("A"),
      change: (app) => { app.press("backspace"); app.press("2"); write("other words")(app); leaveEditor(app); },
      redraft: "hold-2: other words",
    },
  ];
  for (const stage of ["fm-inbox.sh", "fm-fleet-snapshot.sh"]) {
    for (const { start, change, redraft } of cases) {
      let open;
      let armed = false;
      let reached = false;
      const opened = new Promise((resolve) => { open = resolve; });
      const app = await mountDecisions({
        snapshot: twoHolds(),
        execHandler: async (_cmd, args) => {
          if (!armed || !args.join(" ").includes(stage)) return;
          reached = true;
          await opened;
        },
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
      assert.match(app.byId("decision-action-error")?.text ?? "", /^hold-1: A reply changed while drafting, so nothing was drafted/);

      app.byId("decision-draft-submit").click({}, app.cx);
      await app.flush();
      assert.deepEqual(app.pastedLines, [`[Board answer] ${redraft} `]);
      assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
    }
  }
});

test("a draft never takes the keyboard from an editor opened before the paste", async () => {
  for (const match of ["fm-inbox.sh", '"$1" | pbcopy']) {
    let app;
    let reached = false;
    app = await mountDecisions({
      snapshot: twoHolds(),
      execHandler: async (_cmd, args) => {
        if (args.join(" ").includes("fm-inbox.sh")) {
          app.press("2");
          app.byId("decision-opt-free").click({}, app.cx);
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
    assert.match(app.byId("decision-action-error")?.text ?? "", /^hold-1: A reply is being edited, so nothing was drafted/);
    assert.equal(app.textareaState.value(), "still typing");
    assert.deepEqual(app.closedOverlays, []);
  }
});

test("a hold replaced, answered, or removed while its draft is prepared is never pasted", async () => {
  const held = (overrides) => makeSnapshot([makeRecord({ id: "hold-1", ...overrides })]);
  const replacements = [
    held({ hold_set: "2026-11-11T04:00:00Z" }),
    held({ hold_reason: "A different question? | A: Yes | B: No" }),
    held({ ...doneFields, body_lines: resolution("answered", ["B (Side-panel form)"]) }),
    makeSnapshot([]),
  ];
  for (const after of replacements) {
    const lookup = await mountDecisions({ snapshots: [twoHolds(), after] });
    startDraft(lookup);
    await lookup.flush();
    assert.deepEqual(lookup.commands, [], "found by the fresh snapshot before focusing Firstmate");
    assert.equal(lookup.execCalls.some((c) => c.args.join(" ").includes("clipboard info")), false);

    let late;
    let replaced = false;
    late = await mountDecisions({
      snapshots: [twoHolds(), twoHolds(), after],
      execHandler: async (_cmd, args) => {
        if (replaced || !args.join(" ").includes('"$1" | pbcopy')) return;
        replaced = true;
        late.press("r");
        await new Promise((r) => setImmediate(r));
      },
    });
    startDraft(late);
    await late.flush();
    for (const app of [lookup, late]) {
      assert.deepEqual(app.pastedLines, []);
      assert.match(app.byId("decision-action-error")?.text ?? "", /hold changed or is no longer pending, so nothing was drafted/);
      assert.deepEqual(app.closedOverlays, []);
      assert.equal(app.clipboard(), "original clipboard");
    }
  }

  const broken = await mountDecisions({ snapshots: [twoHolds(), new Error("snapshot exited 1")] });
  startDraft(broken);
  await broken.flush();
  assert.deepEqual(broken.commands, []);
  assert.match(broken.byId("decision-action-error")?.text ?? "", /snapshot exited 1/);
});

test("an editor that stops being drawn returns modeled keyboard focus to the popup", async () => {
  const app = await mountDecisions({
    snapshots: [twoHolds(), makeSnapshot([makeRecord({ id: "hold-2", hold_set: "2026-11-11T02:00:00Z" })])],
  });
  app.press("1");
  app.byId("decision-opt-free").click({}, app.cx);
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
  const app = await mountDecisions({ snapshot: twoHolds() });
  app.press("1");
  app.byId("decision-opt-free").click({}, app.cx);
  app.typeFreeText("my words");
  app.byId("decision-draft-submit").click({}, app.cx);
  await app.flush();
  assert.deepEqual(app.pastedLines, ["[Board answer] hold-1: my words "]);
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
});

test("a draft failure stays visible when its hold is replaced, on the list, and clears on the next draft", async () => {
  const reheld = makeSnapshot([makeRecord({ id: "hold-1", hold_set: "2026-11-11T04:00:00Z" })]);
  let app;
  let failed = false;
  app = await mountDecisions({
    snapshots: [twoHolds(), twoHolds(), reheld, reheld],
    execHandler: async (_cmd, args) => {
      if (failed || !args.join(" ").includes('"$1" | pbcopy')) return undefined;
      failed = true;
      app.press("r");
      await new Promise((r) => setImmediate(r));
      return { code: 1, stdout: "", stderr: "" };
    },
  });
  startDraft(app);
  await app.flush();
  const shown = () => app.byId("decision-action-error")?.text;
  assert.ok(app.byId("decision-gone"));
  assert.equal(shown(), "hold-1: Could not copy the reply draft");
  assert.deepEqual(app.closedOverlays, []);
  app.press("backspace");
  assert.ok(app.byId("decisions-list-view"));
  assert.equal(shown(), "hold-1: Could not copy the reply draft");
  startDraft(app);
  assert.equal(shown(), undefined);
  await app.flush();
  assert.deepEqual(app.pastedLines, ["[Board answer] hold-1: A (Inline cell editor) "]);
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
});

test("keyboard navigation scrolls the cursor row into view and opens each detail at its top", async () => {
  const ids = Array.from({ length: 12 }, (_, i) => `hold-${String(i + 1).padStart(2, "0")}`);
  const app = await mountDecisions({
    snapshot: makeSnapshot(ids.map((id, i) => makeRecord({ id, hold_set: `2026-11-11T01:${10 + i}:00Z` }))),
  });
  for (let i = 0; i < 11; i++) app.press("j");
  assert.equal(app.view.listScroll.calls.at(-1), 11);
  app.press("enter");
  assert.equal(app.byId("detail-task-ids")?.text, "hold-12");
  assert.deepEqual(app.view.detailScroll.calls, [0]);
  app.press("3");
  assert.deepEqual(app.view.detailScroll.calls, [0, 0]);
  app.press("backspace");
  assert.equal(app.view.listScroll.calls.at(-1), 2);
});

test("FmDecisions distinguishes an inserted draft whose clipboard cleanup failed from a draft that was never inserted", async () => {
  const snap = makeSnapshot([makeRecord({ id: "hold-1" })]);
  const draft = async (execHandler) => {
    const app = await mountDecisions({ snapshot: snap, execHandler });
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
