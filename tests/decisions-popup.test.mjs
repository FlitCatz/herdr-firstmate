// Behavioral tests for the independent fm-decisions popup mod (state, routing, reconciliation, and UI).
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
  reconcileTrackedDrafts,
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

// The entry a popup tracks after drafting a reply to a pending item.
function trackedFor(item, displayReply) {
  return {
    holdKey: item.holdKey,
    taskIds: item.taskIds,
    members: item.members,
    title: item.title,
    displayReply,
    terminalLine: `[Board answer] ${item.taskIds.join(", ")}: ${displayReply} `,
    status: "drafted",
    statusNote: "",
  };
}

function reconcileOne(before, displayReply, ...snapshots) {
  const [item] = pendingDecisionsFromSnapshot(makeSnapshot(before), NOW_MS);
  let tracked = new Map([[item.holdKey, trackedFor(item, displayReply)]]);
  for (const records of snapshots) tracked = reconcileTrackedDrafts(tracked, makeSnapshot(records), null);
  return tracked.get(item.holdKey);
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

test("formatAnswerDraft routes by stable task IDs, preserves multiline display text, sanitizes terminal draft to one line, and blocks blanks", () => {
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
  assert.equal(preset.displayReply, "B (Side-panel form)");
  assert.equal(preset.terminalLine, "[Board answer] maple-cost-edit: B (Side-panel form) ");
  assert.equal(preset.multilineFlattened, false);

  const multiline = formatAnswerDraft(["task-alpha", "task-beta"], {
    choice: "free",
    options,
    freeText: "Use option 2 for the pilot\nReview metrics after 3 days",
  });
  assert.equal(multiline.ok, true);
  assert.equal(multiline.displayReply, "Use option 2 for the pilot\nReview metrics after 3 days");
  assert.equal(
    multiline.terminalLine,
    "[Board answer] task-alpha, task-beta: Use option 2 for the pilot Review metrics after 3 days ",
  );
  assert.equal(multiline.multilineFlattened, true);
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

test("a draft is recorded only by a new answer to the same hold with the drafted text", () => {
  const body = ["Captain hold set: 2026-11-11T02:00:00Z", "Original task body line 1", "more body"];
  const held = makeRecord({ body_lines: body });
  const rest = body.slice(1);
  const closed = (block, overrides = {}) => [makeRecord({ ...doneFields, body_lines: [...block, ...rest], ...overrides })];
  const reply = "B (Side-panel form)";
  const status = (records) => reconcileOne([held], reply, records).status;

  for (const mode of ["answered", "released"]) {
    const entry = reconcileOne([held], reply, closed(resolution(mode, [reply])));
    assert.equal(entry.status, "recorded");
    assert.equal(entry.recordedMode, mode);
    assert.equal(entry.recordedText, reply, "the original task body is never part of the recorded text");
  }
  const selected = reconcileOne([held], reply, closed(resolution("answered", ["Captain answered in chat.", `Answer: ${reply}`], { selected: reply })));
  assert.equal(selected.recordedText, reply);
  assert.equal(status(closed(resolution("answered", ["[Board answer] maple-cost-edit: B (Side-panel form)"]))), "recorded");
  assert.equal(status(closed(resolution("answered", [reply]), { hold_reason: held.hold_reason })), "recorded");

  // A different response, a longer response, an edited body, another mode, or no block at all.
  assert.equal(status(closed(resolution("answered", ["A (Inline cell editor)"]))), "unconfirmed");
  assert.equal(status(closed(resolution("answered", ["A (Inline)"], { selected: "A (Inline)" }))), "unconfirmed");
  assert.equal(status(closed(resolution("answered", [reply, "but not yet"]))), "unconfirmed");
  assert.equal(status([makeRecord({ ...doneFields, body_lines: [...resolution("answered", [reply]), "edited body"] })]), "unconfirmed");
  assert.equal(status(closed(resolution("reconciled", [reply]))), "unconfirmed");
  assert.equal(status(closed([])), "unconfirmed");
  assert.equal(status(closed([...resolution("answered", [reply]), ...resolution("reconciled", ["x"])])), "unconfirmed");
  assert.equal(status([]), "unconfirmed", "a disappeared row");
  assert.equal(status([makeRecord({ ...held, hold_bucket: "dated", hold_until: "2026-12-01" })]), "unconfirmed");

  // The task body itself happens to contain the drafted words.
  const lookalike = makeRecord({ body_lines: [body[0], "Selected answer: B (Side-panel form)"] });
  const answeredA = makeRecord({ ...doneFields, body_lines: [...resolution("answered", ["A (Inline cell editor)"]), "Selected answer: B (Side-panel form)"] });
  assert.equal(reconcileOne([lookalike], reply, [answeredA]).status, "unconfirmed");
});

test("a failed refresh never records a draft", () => {
  const [item] = pendingDecisionsFromSnapshot(makeSnapshot([makeRecord()]), NOW_MS);
  const tracked = new Map([[item.holdKey, trackedFor(item, "A (Inline cell editor)")]]);
  const entry = reconcileTrackedDrafts(tracked, null, "snapshot exited 1").get(item.holdKey);
  assert.equal(entry.status, "drafted");
  assert.match(entry.statusNote, /Refresh failed.*unconfirmed/i);
});

test("an interrupted answer still under its hold stamp keeps waiting, then records", () => {
  const reply = "A (Inline cell editor)";
  const block = resolution("answered", [reply]);
  const interrupted = makeRecord({ body_lines: ["Captain hold set: 2026-11-11T02:00:00Z", ...block] });
  assert.equal(reconcileOne([makeRecord()], reply, [interrupted]).status, "drafted");
  assert.equal(reconcileOne([makeRecord()], reply, [interrupted], [makeRecord({ ...doneFields, body_lines: block })]).status, "recorded");
});

test("a re-held task or changed question gets a new hold identity and its old draft stays unconfirmed", () => {
  const reply = "A (Inline cell editor)";
  const block = resolution("answered", [reply]);
  const first = makeRecord();
  const reheld = makeRecord({ hold_set: "2026-11-11T04:00:00Z", body_lines: ["Captain hold set: 2026-11-11T04:00:00Z", ...block] });
  const reworded = makeRecord({ hold_reason: "Is the inline editor final? | A: Inline cell editor | B: No" });
  const unstamped = makeRecord({ hold_set: null, body_lines: [] });
  const unstampedReheld = makeRecord({ hold_set: null, body_lines: block });
  const keyOf = (r) => pendingDecisionsFromSnapshot(makeSnapshot([r]), NOW_MS)[0].holdKey;
  for (const [before, after] of [[first, reheld], [first, reworded], [unstamped, unstampedReheld]]) {
    assert.notEqual(keyOf(before), keyOf(after));
    assert.equal(reconcileOne([before], reply, [after]).status, "unconfirmed");
  }
  // Answering the reworded question with the same words does not confirm the earlier draft.
  const answered = makeRecord({ ...doneFields, body_lines: block });
  assert.equal(reconcileOne([first], reply, [reworded], [answered]).status, "unconfirmed");
  assert.equal(reconcileOne([first], reply, [makeRecord({ ...answered, hold_reason: reworded.hold_reason })]).status, "unconfirmed");
});

test("changed topic membership gets a new hold identity; every drafted task needs its own matching answer", () => {
  const topic = (id) => makeRecord({ id, hold_reason: "[topic=rollout] Choose | A: Canary | B: All" });
  const items = (...records) => pendingDecisionsFromSnapshot(makeSnapshot(records), NOW_MS);
  const [a, b, c] = ["task-a", "task-b", "task-c"].map(topic);
  const done = (id, text) => makeRecord({ id, ...doneFields, body_lines: resolution("answered", [text]) });
  assert.notEqual(items(a, b)[0].holdKey, items(a, b, c)[0].holdKey);
  assert.notEqual(items(a, b)[0].holdKey, items(b)[0].holdKey);
  assert.equal(items(a, b)[0].holdKey, items(b, a)[0].holdKey, "backlog order is not identity");
  const reply = "A (Canary)";
  assert.equal(reconcileOne([a, b], reply, [done("task-a", reply), b]).status, "drafted");
  assert.equal(reconcileOne([a, b], reply, [done("task-a", reply), done("task-b", "B (All)")]).status, "unconfirmed");
  assert.equal(reconcileOne([a, b], reply, [done("task-a", reply), done("task-b", reply), c]).status, "recorded");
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
        if (!["child", "children", "when", "id", "on_click", "on_key_down", "on_key_up"].includes(name)) {
          target.calls.push([name, ...args]);
        }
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
    const { id, click, keyDown, keyUp, kids, calls } = kid.node;
    const entry = id === null ? null : { id, click, keyDown, keyUp, calls, text: "" };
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
  // Fails the clipboard restore, after which the popup stays open with the draft's receipt.
  keepOpen = false,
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
  // A model of Herdr 0.1.18's focus, not a check of it: one surface holds the keyboard ("popup",
  // "editor", "dialog" after a bare blur, or a terminal address). An open dialog keeps the keyboard
  // across agent.focus, which moves the focused pane a moment later; closing it gives the keyboard
  // to that pane. stealKeyboard models a Herdr that hands the terminal the keyboard instead.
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
      if (keepOpen) return { code: 1, stdout: "", stderr: "" };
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
    run: (name, args) => {
      commands.push({ name, args });
      if (name === "agent.focus") {
        setImmediate(() => {
          paneTerminal = args.terminal;
          if (view.closed || stealKeyboard) setKeyboard(args.terminal);
        });
      }
      // Pastes into the terminal holding the keyboard, else the focused pane.
      if (name === "terminal.paste") {
        assert.equal(["popup", "editor", "dialog"].includes(keyboard) ? paneTerminal : keyboard, terminalId);
        pastedLines.push(clipboardContent);
      }
    },
    closeOverlay: (id) => { closedOverlays.push(id); setKeyboard(paneTerminal); view.close(); },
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
    recentPills: () => collectDrawn(view.render()).filter((x) => x.id?.startsWith("recent-pill-")).map((x) => x.text),
    clipboard: () => clipboardContent,
    // Keys go to whichever surface holds the keyboard.
    keyDown: (key) => {
      if (keyboard === "dialog") return;
      if (!["popup", "editor"].includes(keyboard)) { terminalKeys.push(key); return; }
      collectDrawn(view.render()).find((x) => x.id === "fm-decisions-root").keyDown({ key, modifiers: {} }, cx);
    },
    keyUp: (key) => {
      if (!["popup", "editor"].includes(keyboard)) return;
      collectDrawn(view.render()).find((x) => x.id === "fm-decisions-root").keyUp({ key, modifiers: {} }, cx);
    },
    press(key) { this.keyDown(key); this.keyUp(key); },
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
  assert.deepEqual(app.commands.map((c) => [c.name, c.args?.terminal]), [
    ["agent.focus", "t-firstmate"],
    ["terminal.paste", undefined],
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

  // Closes onto Firstmate's input with the draft unsent.
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
  assert.equal(app.keyboard(), "t-firstmate");
  assert.deepEqual(app.terminalKeys, []);
});

test("FmDecisions handles multiline free text without editor digit hijacking and keeps no reply state after closing", async () => {
  const snap = makeSnapshot([
    makeRecord({ id: "hold-1", title: "First question", hold_set: "2026-11-11T01:00:00Z" }),
    makeRecord({ id: "hold-2", title: "Second question", hold_set: "2026-11-11T02:00:00Z" }),
  ]);

  const app = await mountDecisions({ snapshot: snap, keepOpen: true });
  app.byId("fm-decisions-root").keyDown({ key: "2", modifiers: {} }, app.cx);
  app.byId("decision-opt-free").click({}, app.cx);

  // While editor is focused, pressing "1" must NOT jump to hold-1.
  app.typeFreeText("Line 1: keep the pilot flag\nLine 2: revisit after 2 days");
  app.byId("fm-decisions-root").keyDown({ key: "1", modifiers: {} }, app.cx);
  assert.equal(app.byId("detail-task-ids")?.text, "hold-2");

  // Draft multiline reply -> single-line safe paste, multiline preserved in UI receipt.
  app.byId("decision-draft-submit").click({}, app.cx);
  await app.flush();
  assert.deepEqual(app.pastedLines, [
    "[Board answer] hold-2: Line 1: keep the pilot flag Line 2: revisit after 2 days ",
  ]);
  assert.equal(app.byId("decision-receipt-text")?.text, "Line 1: keep the pilot flag\nLine 2: revisit after 2 days");

  // Reply state lasts only as long as the open overlay.
  app.view.close();
  const reopened = await mountDecisions({ snapshot: snap });
  assert.equal(reopened.byId("decision-status-task:hold-2"), undefined);
  reopened.press("2");
  assert.equal(reopened.textareaState.value(), "");
});

test("FmDecisions handles refresh failure, vanished row, and authoritative recording honestly", async () => {
  const initialSnap = makeSnapshot([
    makeRecord({ id: "hold-recorded", title: "Will be answered", hold_set: "2026-11-11T01:00:00Z" }),
    makeRecord({ id: "hold-vanished", title: "Will vanish", hold_set: "2026-11-11T02:00:00Z" }),
  ]);
  const afterSnap = makeSnapshot([
    makeRecord({
      id: "hold-recorded",
      state: "done",
      hold_reason: null,
      hold_bucket: null,
      captain_actionable: false,
      body_lines: [
        "Resolution recorded by fm-captain-hold.",
        "Decision digest: digest-abc",
        "Resolution mode: answered",
        "Captain decision:",
        "B (Side-panel form)",
        "Selected answer: B (Side-panel form)",
      ],
    }),
    // hold-vanished is omitted completely without any resolution receipt.
  ]);

  const app = await mountDecisions({
    keepOpen: true,
    snapshots: [initialSnap, initialSnap, initialSnap, new Error("snapshot exited 2"), afterSnap],
  });

  // Draft replies for both holds.
  app.byId("fm-decisions-root").keyDown({ key: "1", modifiers: {} }, app.cx);
  app.byId("decision-opt-B").click({}, app.cx);
  app.byId("decision-draft-submit").click({}, app.cx);
  await app.flush();

  app.byId("decision-back").click({}, app.cx);
  app.byId("fm-decisions-root").keyDown({ key: "2", modifiers: {} }, app.cx);
  app.byId("decision-opt-A").click({}, app.cx);
  app.byId("decision-draft-submit").click({}, app.cx);
  await app.flush();

  // Trigger failing refresh -> error banner shown, last holds retained, neither marked recorded.
  app.byId("decision-back").click({}, app.cx);
  app.byId("decisions-refresh").click({}, app.cx);
  await app.flush();
  assert.ok(app.byId("decisions-error-banner"));
  assert.equal(app.byId("decision-status-task:hold-recorded")?.text, "Drafted · waiting");
  assert.equal(app.byId("decision-status-task:hold-vanished")?.text, "Drafted · waiting");

  // Trigger succeeding refresh -> hold-recorded confirmed Recorded; hold-vanished marked Unconfirmed!
  app.byId("decisions-refresh").click({}, app.cx);
  await app.flush();
  assert.equal(app.byId("decisions-error-banner"), undefined);
  assert.deepEqual(app.recentPills(), ["Recorded", "Unconfirmed"]);
});

test("FmDecisions refuses to mark drafted when Firstmate terminal is absent or the clipboard would not survive", async () => {
  const snap = makeSnapshot([makeRecord({ id: "hold-err", title: "Error test" })]);

  const noTerm = await mountDecisions({ snapshot: snap, terminalId: null });
  noTerm.byId("fm-decisions-root").keyDown({ key: "1", modifiers: {} }, noTerm.cx);
  noTerm.byId("decision-opt-A").click({}, noTerm.cx);
  noTerm.byId("decision-draft-submit").click({}, noTerm.cx);
  await noTerm.flush();
  assert.match(noTerm.byId("decision-action-error")?.text ?? "", /Could not find the live Firstmate terminal/i);
  assert.equal(noTerm.byId("decision-receipt"), undefined);

  // Clipboard classes pbpaste/pbcopy cannot restore; a URL type beside plain text is restorable.
  for (const types of ["TIFF picture, 1234", "«class PDF », 9, string, 3", "«class BMP », 9", "«class heic», 9",
    "«class 8BPS», 9", "«class icns», 9", "«class jp2 », 9", "alias, 9", "«class fss », 9", "«class furl», 9", "«class RTFD», 9, string, 3"]) {
    const app = await mountDecisions({ snapshot: snap, clipboardTypes: types });
    app.press("1");
    app.byId("decision-opt-A").click({}, app.cx);
    app.byId("decision-draft-submit").click({}, app.cx);
    await app.flush();
    assert.match(app.byId("decision-action-error")?.text ?? "", /Clipboard holds an image or file/i, types);
    assert.equal(app.byId("decision-receipt"), undefined);
    assert.deepEqual(app.pastedLines, []);
  }
  const url = await mountDecisions({ snapshot: snap, clipboardTypes: "«class urln», 9, string, 3" });
  url.press("1");
  url.byId("decision-opt-A").click({}, url.cx);
  url.byId("decision-draft-submit").click({}, url.cx);
  await url.flush();
  assert.equal(url.pastedLines.length, 1);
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

test("FmDecisions supports free-text-only holds, one draft per hold, and authoritative release receipts", async () => {
  const initialSnap = makeSnapshot([
    makeRecord({
      id: "hold-free-only",
      title: "Explain desired cache TTL",
      hold_reason: "No preset options — write the desired cache TTL and rollout note.",
      hold_set: "2026-11-11T01:00:00Z",
    }),
  ]);
  const releasedSnap = makeSnapshot([
    makeRecord({
      id: "hold-free-only",
      state: "queued",
      hold_reason: null,
      hold_kind: null,
      hold_bucket: null,
      captain_actionable: false,
      body_lines: [
        "Resolution recorded by fm-captain-hold.",
        "Decision digest: digest-rel-1",
        "Resolution mode: released",
        "Captain decision:",
        "Use 15m TTL Roll out to staging first",
      ],
    }),
  ]);

  const app = await mountDecisions({ keepOpen: true, snapshots: [initialSnap, initialSnap, releasedSnap] });
  app.byId("fm-decisions-root").keyDown({ key: "1", modifiers: {} }, app.cx);
  // Free-text-only hold shows editor directly without needing a preset toggle.
  assert.ok(app.byId("decision-free-editor"));
  assert.equal(app.byId("decision-options"), undefined);

  // Blank text cannot draft (button is disabled -> no click handler).
  assert.equal(app.byId("decision-draft-submit")?.click, null);

  app.typeFreeText("Use 15m TTL\nRoll out to staging first");
  app.byId("decision-draft-submit").click({}, app.cx);
  await app.flush();
  assert.ok(app.byId("decision-receipt"));

  // The draft can only be appended to, so a drafted hold offers no second draft.
  assert.equal(app.byId("decision-free-editor"), undefined);
  assert.equal(app.byId("decision-draft-submit"), undefined);

  // Authoritative release receipt confirms as Recorded.
  app.byId("decisions-refresh").click({}, app.cx);
  await app.flush();
  assert.equal(app.byId("decision-receipt-pill")?.text, "Recorded");
  assert.match(app.byId("decision-receipt-heading")?.text ?? "", /released/i);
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

test("FmDecisions presents a re-held task as a fresh hold with no inherited choice, text, or status", async () => {
  const before = makeRecord({ id: "hold-again", title: "Ask again" });
  const block = resolution("released", ["A (Inline cell editor)"]);
  const released = makeRecord({ id: "hold-again", title: "Ask again", hold_reason: null, hold_set: null, hold_bucket: null, body_lines: block });
  const reheld = makeRecord({
    id: "hold-again", title: "Ask again", hold_set: "2026-11-11T04:00:00Z",
    body_lines: ["Captain hold set: 2026-11-11T04:00:00Z", ...block],
  });
  const app = await mountDecisions({ keepOpen: true, snapshots: [makeSnapshot([before]), makeSnapshot([before]), makeSnapshot([released]), makeSnapshot([reheld])] });
  app.press("1");
  app.byId("decision-opt-A").click({}, app.cx);
  app.byId("decision-draft-submit").click({}, app.cx);
  await app.flush();
  app.press("r");
  await app.flush();
  assert.equal(app.byId("decision-receipt-pill")?.text, "Recorded");
  assert.equal(app.byId("decision-receipt-text")?.text, "A (Inline cell editor)");

  app.press("r");
  await app.flush();
  app.press("backspace");
  assert.equal(app.byId("decision-status-task:hold-again"), undefined);
  assert.deepEqual(app.recentPills(), ["Recorded"]);
  app.press("1");
  assert.equal(app.byId("decision-receipt"), undefined);
  assert.equal(app.byId("decision-draft-submit")?.click, null, "no option is preselected");
  app.byId("decision-opt-B").click({}, app.cx);
  app.byId("decision-draft-submit").click({}, app.cx);
  await app.flush();
  assert.equal(app.pastedLines.at(-1), "[Board answer] hold-again: B (Side-panel form) ");
});

test("FmDecisions runs one draft at a time, stays open while pasting, and leaves another hold's page alone", async () => {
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
  one.press("1");
  one.byId("decision-opt-A").click({}, one.cx);
  const submit = one.byId("decision-draft-submit");
  submit.click({}, one.cx);
  submit.click({}, one.cx);
  one.press("2");
  one.byId("decision-opt-B").click({}, one.cx);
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

function pasteKeys(app, keys) {
  return async (_cmd, args) => { if (args.join(" ").includes("pbcopy")) for (const key of keys) app().keyDown(key); };
}

test("a drafted reply closes the popup onto Firstmate's input, after which keys are the captain's own", async () => {
  const app = await mountDecisions({ snapshot: twoHolds() });
  startDraft(app);
  await app.flush();
  assert.equal(app.pastedLines.length, 1);
  assert.equal(app.clipboard(), "original clipboard");
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
  assert.equal(app.keyboard(), "t-firstmate");
  assert.deepEqual(app.terminalKeys, []);
});

test("a key held across the handoff keeps the popup open and never reaches Firstmate's input", async () => {
  let app;
  app = await mountDecisions({ snapshot: twoHolds(), execHandler: pasteKeys(() => app, ["enter", "3"]) });
  startDraft(app);
  await app.flush();
  assert.equal(app.pastedLines.length, 1);
  for (let i = 0; i < 3; i++) app.keyDown("enter");
  app.keyUp("3");
  assert.deepEqual(app.closedOverlays, [], "Enter is still held");
  app.keyDown("enter");
  app.keyUp("enter");
  await app.flush();
  assert.deepEqual(app.terminalKeys, []);
  assert.deepEqual(app.closedOverlays, ["overlay-decisions-1"]);
  assert.equal(app.keyboard(), "t-firstmate");
});

test("a draft that fails leaves the popup usable and Firstmate's earlier input untouched", async () => {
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

test("nothing is pasted if a terminal takes the keyboard, and the popup takes it back", async () => {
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
  }
});

test("a popup with another reply being edited stays open after a draft lands", async () => {
  let app;
  app = await mountDecisions({
    snapshot: twoHolds(),
    execHandler: async (_cmd, args) => {
      const joined = args.join(" ");
      if (joined.includes("fm-inbox.sh")) {
        app.press("2");
        app.byId("decision-opt-free").click({}, app.cx);
        app.textareaState.blur();
        app.view.handle.focus();
      }
      if (joined.includes('pbcopy < "$1"')) app.typeFreeText("still typing");
    },
  });
  startDraft(app);
  await app.flush();
  assert.equal(app.pastedLines.length, 1);
  assert.equal(app.keyboard(), "editor");
  assert.deepEqual(app.closedOverlays, []);
  assert.equal(app.byId("decision-draft-submit")?.text, "Draft reply");
});

test("a hold replaced or answered while its draft is prepared is never pasted", async () => {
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

test("an editor that stops being drawn gives the popup the keyboard", async () => {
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

  let own;
  own = await mountDecisions({
    snapshot: twoHolds(),
    keepOpen: true,
    execHandler: async (_cmd, args) => { if (args.join(" ").includes('pbcopy < "$1"')) own.textareaState.focus(); },
  });
  own.press("1");
  own.byId("decision-opt-free").click({}, own.cx);
  own.typeFreeText("my words");
  own.byId("decision-draft-submit").click({}, own.cx);
  await own.flush();
  assert.ok(own.byId("decision-receipt"));
  assert.equal(own.keyboard(), "popup");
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
});

test("a draft failure stays visible when its hold is replaced, on the list, and until the next draft", async () => {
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
  app.press("backspace");
  assert.ok(app.byId("decisions-list-view"));
  assert.equal(shown(), "hold-1: Could not copy the reply draft");
  startDraft(app);
  assert.equal(shown(), undefined);
  await app.flush();
  assert.equal(app.byId("decision-receipt-pill")?.text, "Drafted · waiting");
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

test("FmDecisions tells an inserted draft with failed clipboard cleanup from a draft that was never inserted", async () => {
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
  assert.equal(inserted.byId("decision-receipt-pill")?.text, "Drafted · waiting");
  assert.match(inserted.byId("decision-action-error")?.text ?? "", /draft placed.*cleanup failed: Could not restore clipboard text/);

  const rejected = await draft(failing('"$1" | pbcopy'));
  assert.deepEqual(rejected.pastedLines, []);
  assert.equal(rejected.byId("decision-receipt"), undefined);
  assert.match(rejected.byId("decision-action-error")?.text ?? "", /Could not copy the reply draft/);
  assert.ok(rejected.byId("decision-draft-submit")?.click, "the draft can be tried again");
});
