// Draws the Board from tests/fixtures/snapshot.json outside Herdr and checks what it draws.
// Run with: node --test tests/
// The fixture is fictional but has the shape fm-fleet-snapshot.sh really prints, and the first
// test holds it to that shape: a fixture field the real snapshot does not have once hid a bug.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import vm from "node:vm";
import * as highlight from "../mods/fm-board/highlight.js";
import { readProjectGit } from "../mods/fm-board/project-git.js";

const runFile = promisify(execFile);

const root = new URL("..", import.meta.url);
const snapshotFile = new URL("tests/fixtures/snapshot.json", root).pathname;
const snapshot = JSON.parse(await readFile(snapshotFile, "utf8"));
const HOME = snapshot.fm_home;

// Field names of the real snapshot (fm-fleet-snapshot.v1, read 2026-11-11).
const TASK_KEYS = ["actions", "backend", "backlog", "branch", "current_state", "endpoint", "harness", "hints", "id", "kind",
  "mode", "paths", "pr", "project", "remote", "secondmate_projects", "spawn_gen", "yolo"];
const PATH_KEYS = ["home", "meta", "report", "status_log", "worktree"];
const HINT_KEYS = ["blocked_event", "last_event_text", "open_decisions", "pending_decision", "scout_report_present"];
const RECORD_KEYS = ["blocked_by", "blocked_by_ids", "blocked_reason", "body_excerpt", "body_lines", "captain_actionable",
  "checked", "completion", "current_role", "done", "hold_age_days", "hold_bucket", "hold_kind", "hold_reason", "hold_set",
  "hold_until", "id", "kind", "links", "local_note", "merged", "order", "pr_url", "priority", "raw", "repo", "report_path",
  "reported", "requires_child_metadata", "since", "state", "structured", "title", "unresolved_blocker_ids"];

// A stand-in for a gpui-kit element: it keeps the id, click handler, children, and styling calls it is given.
function element() {
  const node = { id: null, click: null, hover: null, keyDown: null, kids: [], calls: [] };
  const self = new Proxy(node, {
    get(target, name) {
      if (name === "node") return target;
      return (...args) => {
        if (!["child", "children", "trigger", "content", "when", "id", "on_click"].includes(name)) target.calls.push([name, ...args]);
        if (name === "id") target.id = args[0];
        else if (name === "on_click") target.click = args[0];
        else if (name === "on_hover") target.hover = args[0];
        else if (name === "on_key_down") target.keyDown = args[0];
        else if (name === "child" || name === "trigger" || name === "content") target.kids.push(args[0]);
        else if (name === "children") target.kids.push(...args[0]);
        else if (name === "when" && args[0]) args[1](self);
        return self;
      };
    },
  });
  return self;
}

// Every drawn element that has an id, in drawing order, with the text drawn inside it.
function drawn(tree) {
  const out = [];
  const walk = (kid, collectIds) => {
    if (kid === null || kid === undefined) return "";
    if (typeof kid !== "object") return String(kid);
    const { id, click, hover, keyDown, kids, calls } = kid.node;
    const childIds = [];
    if (id !== null && collectIds) collectIds.push(id);
    const entry = id === null ? null : { id, click, hover, keyDown, calls, childIds, text: "" };
    if (entry) out.push(entry);
    const text = kids.map((k) => walk(k, entry ? childIds : collectIds)).filter(Boolean).join(" ");
    if (entry) entry.text = text;
    return text;
  };
  walk(tree, null);
  return out;
}

const LAYOUT_CALLS = new Set([
  "border", "border_t", "border_r", "border_b", "border_l",
  "p", "px", "py", "pt", "pr", "pb", "pl",
  "gap", "gap_x", "gap_y",
  "w", "h", "size", "size_full", "min_w", "min_h", "max_w", "max_h",
  "top", "left", "right", "bottom", "absolute", "relative",
  "flex_1", "flex_none", "flex_shrink", "flex_wrap",
  "items_center", "items_start", "items_stretch", "justify_between", "justify_center",
]);

function geometry(items) {
  const map = {};
  for (const item of items) {
    map[item.id] = {
      calls: item.calls.filter(([name]) => LAYOUT_CALLS.has(name)),
      childIds: item.childIds,
      text: item.text,
    };
  }
  return map;
}

// The Board with the fixture loaded, as Herdr would run it with the preview props.
async function board({ projects, store = { getItem: () => null, setItem() {} }, registryFails = false, exec = async () => ({ code: 1, stdout: "", stderr: "" }), snapshot: customSnapshot = null, ui = {}, checkMode = false, preview = true, theme: customTheme = null, prViewer = false, rootLayout = null, layoutChoices = {}, terminals = [], focusedTarget = null, stubInsert = true, gitMapping = null } = {}) {
  // The registry the Board reads; tests change it, then reload.
  const registry = { projects: projects ?? ["maple-workshop", "orchard-atlas"], fails: registryFails };
  const source = (await readFile(new URL("mods/fm-board/main.js", root), "utf8"))
    .replace(/^import .*;$/gm, "").replace("export default class FmBoard", "class FmBoard");
  const pending = [];
  const initEffects = [];
  // Overlays the Board opened and Herdr commands it ran, in order.
  const overlays = [];
  const commands = [];
  const sharedSet = [];
  // One-shot timers the Board set after init, in order, so a test can let time pass.
  const timers = [];
  const scrolled = [];
  const focused = [];
  const commandQueue = [];
  const cx = {
    notify() {}, stop_propagation() {}, spawn(fn) { initEffects.push("spawn"); pending.push(fn(cx)); },
    timer: { every() { initEffects.push("timer"); }, after(ms, fn) { initEffects.push("timer"); timers.push({ ms, fn }); } },
    focus_handle() { const handle = { focus() { focused.push(handle); }, is_focused: () => focused.at(-1) === handle, release: () => true }; return handle; },
  };
  const input = () => {
    let text = "";
    const listeners = {};
    return {
      on(ev, fn) { (listeners[ev] ??= []).push(fn); },
      emit(ev) { for (const fn of listeners[ev] ?? []) fn({}, cx); },
      value: () => text,
      set_value(v) { text = v; },
    };
  };
  const theme = customTheme
    ? new Proxy(customTheme, { get: (target, k) => (k in target ? target[k] : "#808080") })
    : new Proxy({}, { get: () => "#808080" });
  const scope = {
    View: class {}, div: element, svg: element, v_flex: element, h_flex: element, Input: { new: element },
    h_resizable: element, resizable_panel: element, Popover: { new: (popId) => element().popover_id(popId) }, InputState: { new: input },
    ScrollHandle: { new: () => { const handle = { scroll_to_item(idx) { scrolled.push({ handle, idx }); } }; return handle; } },
    FolderViewer: class { constructor() { this.root = null; } close() { this.root = null; } },
    readProjectGit,
    props: () => ({ home: HOME, ...(preview ? { snapshot_file: snapshotFile } : {}), collapsed: [], ui }),
    checking: () => checkMode,
    theme: () => theme, settings: () => ({ font_size: 14 }), terminals: () => terminals,
    focused: () => (typeof focusedTarget === "function" ? focusedTarget() : focusedTarget),
    nextCommand: () => {
      if (commandQueue.length) return Promise.resolve(commandQueue.shift());
      return Promise.resolve(null);
    },
    run: (name, args) => { commands.push({ name, args }); },
    openOverlay: (spec) => { overlays.push(spec); return `overlay-${overlays.length}`; },
    layout: () => rootLayout, layoutOptions: () => layoutChoices, setShared: (key, value) => { sharedSet.push({ key, value }); },
    appHome: () => "/fictional/herdr-home",
    localStorage: store,
    readTextFile: async (file) => {
      initEffects.push("read");
      if (file === "/fictional/herdr-home/mods/herdr-pr-viewer/mod.json") {
        return prViewer ? "{}" : null;
      }
      if (file === snapshotFile) return customSnapshot ? JSON.stringify(customSnapshot) : readFile(file, "utf8");
      if (gitMapping && file === `${HOME}/config/board-project-git.json`) return JSON.stringify(gitMapping);
      if (file === `${HOME}/data/projects.md`) {
        if (registry.fails) throw new Error("registry unreadable");
        return registry.projects.map((name) => `- ${name} - Fictional project.\n`).join("");
      }
      throw new Error(`no such file: ${file}`);
    },
    // By default no helper program exists here, and the Board treats every one as failed.
    exec: (...args) => { initEffects.push("exec"); return exec(...args); },
    watchFolder: () => { initEffects.push("watch"); return new Promise(() => {}); }, pickFolder: async () => null,
  };
  const {
    FmBoard, cardsFrom, dependencyGraph, chainHighlight, chainSpineLayout,
    chainJoint, placeChainLane, chainGutterSpecs, chainCellSpecs, chainEdgeColor,
    CHAIN_CARD_W, CHAIN_PORT_TOP, CHAIN_PORT_STEP, CHAIN_R, CHAIN_HEAD_W, CHAIN_HEAD_H,
    waitingLabel, blocksLabel, chainNodeSelection,
  } = vm.runInNewContext(
    `${source}\n({ FmBoard, cardsFrom, dependencyGraph, chainHighlight, chainSpineLayout, chainJoint, placeChainLane, chainGutterSpecs, chainCellSpecs, chainEdgeColor, CHAIN_CARD_W, CHAIN_PORT_TOP, CHAIN_PORT_STEP, CHAIN_R, CHAIN_HEAD_W, CHAIN_HEAD_H, waitingLabel, blocksLabel, chainNodeSelection })`,
    scope,
  );
  const view = new FmBoard();
  view.init({}, cx);
  await Promise.all(preview ? pending : pending.slice(0, 1));
  if (!registryFails) assert.equal(view.error, null);
  const drafts = [], opened = [];
  if (stubInsert) view.insertCardText = (text) => drafts.push(text);
  view.openView = (project, source, cx) => { view.clearChainSelection(cx); opened.push({ project, ...source }); };
  let items = drawn(view.render(cx));
  const click = (id, event = {}) => {
    const item = items.find((x) => x.id === id);
    assert.ok(item?.click, `nothing to click at ${id}`);
    item.click(event, cx);
    items = drawn(view.render(cx));
    return items;
  };
  const hover = (id, hovered = true) => {
    const item = items.find((x) => x.id === id);
    assert.ok(item?.hover, `nothing to hover at ${id}`);
    item.hover(hovered, cx);
    items = drawn(view.render(cx));
    return items;
  };
  const keyDown = (id, key, modifiers = {}, keyChar = undefined) => {
    const item = items.find((x) => x.id === id);
    assert.ok(item?.keyDown, `no keyDown at ${id}`);
    item.keyDown({ key, modifiers, key_char: keyChar }, cx);
    items = drawn(view.render(cx));
    return items;
  };
  const sendCommand = (cmd) => {
    view.handleCommand(cmd, cx);
    items = drawn(view.render(cx));
    return items;
  };
  // Draws again after the test changed the Board, as Herdr does on every notify.
  const redraw = () => {
    items = drawn(view.render(cx));
    return items;
  };
  // Reads the snapshot and registry again, as a watched change or the fallback timer does, then draws.
  const reload = async () => {
    view.last = 0; view.refresh(cx);
    await Promise.all(pending);
    return redraw();
  };
  return {
    view, registry, reload, cardsFrom, dependencyGraph, chainHighlight, chainSpineLayout,
    chainJoint, placeChainLane, chainGutterSpecs, chainCellSpecs, chainEdgeColor,
    CHAIN_CARD_W, CHAIN_PORT_TOP, CHAIN_PORT_STEP, CHAIN_R, CHAIN_HEAD_W, CHAIN_HEAD_H,
    waitingLabel, blocksLabel, chainNodeSelection, initEffects,
    get items() { return items; },
    get ids() { return items.map((x) => x.id); },
    click, hover, keyDown, sendCommand, scrolled, focused, drafts, opened, redraw, overlays, commands, sharedSet, timers,
    // Waits for the tasks the Board started, such as a PR link's install check.
    settle: () => Promise.all(pending),
    text: (id) => items.find((x) => x.id === id)?.text,
    // Every scroll so far, as its index when it went through the handle the drawn element with
    // this id tracks, so a scroll on any other handle (which moves nothing there) shows up.
    scrollsOn: (id) => {
      const handle = items.find((x) => x.id === id)?.calls.find((c) => c[0] === "track_scroll")?.[1];
      assert.ok(handle, `${id} tracks no scroll handle`);
      return scrolled.map((s) => (s.handle === handle ? s.idx : `other handle at ${s.idx}`));
    },
    // Whether the keyboard was last moved onto the focus handle the drawn element with this id tracks.
    focusedOn: (id) => {
      const handle = items.find((x) => x.id === id)?.calls.find((c) => c[0] === "track_focus")?.[1];
      assert.ok(handle, `${id} tracks no focus handle`);
      return focused.at(-1) === handle;
    },
  };
}

test("the Projects row renders Git counts, distinguishes unknown values, and omits the group for unmapped rows", async () => {
  const origin = "https://code.example.invalid/maple-workshop.git";
  const commit = "a".repeat(40);
  const remoteOnly = "b".repeat(40);
  const b = await board({
    projects: ["maple-workshop", "orchard-atlas", "birch-ledger", "cedar-notes"],
    ui: { bottomTab: "projects" },
    gitMapping: {
      "maple-workshop": { origin, path: "/fictional/workshop" },
      "birch-ledger": { origin, path: "/fictional/ledger" },
      "cedar-notes": { origin, path: "/fictional/notes" },
    },
    exec: async (command, args, opts) => {
      const success = (stdout = "") => ({ code: 0, stdout });
      if (command === "/bin/pwd") return success(`${opts.cwd}\n`);
      if (args.includes("--git-common-dir")) return success("/fictional/git\n/fictional/git\n");
      if (args.includes("config")) return success("core.repositoryformatversion\n0\0");
      if (args.includes("get-url")) return success(args.includes("/fictional/ledger") ? "wrong-origin\n" : `${origin}\n`);
      if (args.includes("status")) return success(`# branch.oid ${commit}\0# branch.head main\0? new.txt\0`);
      if (args.includes("for-each-ref")) return success("refs/heads/main\0origin\0refs/heads/main\0refs/remotes/origin/main\n");
      if (args.includes("--is-shallow-repository")) return success("false\n");
      if (args.includes("ls-remote")) return success(`${args.includes("/fictional/notes") ? remoteOnly : commit}\trefs/heads/main\n`);
      if (args.includes("--verify") && !args.includes(`${remoteOnly}^{commit}`)) return success(`${commit}\n`);
      if (args.includes("rev-list")) return success("2\t0\n");
      return { code: 1, stdout: "", stderr: "" };
    },
  });
  await b.settle();
  b.redraw();
  const root = b.items.find((item) => item.id === "root");
  const resize = root.calls.find(([name]) => name === "on_size_change")[1];
  const workshop = "project-git-maple-workshop";
  const verify = () => {
    assert.equal(b.text(workshop), "↑2 ↓0 ●1");
    assert.ok(b.items.find((item) => item.id === "project-maple-workshop").childIds.includes(workshop));
    assert.equal(b.text("project-git-birch-ledger"), "↑– ↓– ●–");
    assert.equal(b.text("project-git-orchard-atlas"), undefined);
    assert.equal(b.text("project-git-cedar-notes"), "↑2 ↓ ●1");
    assert.match(b.items.find((item) => item.id === "project-git-cedar-notes").calls.find(([name]) => name === "tooltip")[1],
      /Fetch needed to determine the pull count/);
    assert.equal(b.items.find((item) => item.id === workshop).calls.find(([name]) => name === "tooltip")[1],
      "Commits to push: 2 · Commits to pull: 0 · Uncommitted changes: 1");
  };
  verify();
  resize({ width: 360 }, { notify() {} });
  b.redraw();
  verify();
});

test("A hung Git check ends on its deadline, and an empty registry read uses no interval", async () => {
  const origin = "https://code.example.invalid/maple-workshop.git";
  const commit = "a".repeat(40);
  const releases = [];
  let lookupHangs = true;
  const b = await board({
    ui: { bottomTab: "projects" },
    gitMapping: {
      "maple-workshop": { origin, path: "/fictional/workshop" },
      "orchard-atlas": { origin, path: "/fictional/atlas" },
    },
    exec: async (command, args, opts) => {
      const success = (stdout = "") => ({ code: 0, stdout });
      if (command === "/bin/pwd") return success(`${opts.cwd}\n`);
      if (args.includes("--git-common-dir")) return success("/fictional/git\n/fictional/git\n");
      if (args.includes("config")) return success("core.repositoryformatversion\n0\0");
      if (args.includes("get-url")) return success(`${origin}\n`);
      if (args.includes("status")) return success(`# branch.oid ${commit}\0# branch.head main\0`);
      if (args.includes("for-each-ref")) return success("refs/heads/main\0origin\0refs/heads/main\0refs/remotes/origin/main\n");
      if (args.includes("--is-shallow-repository")) return success("false\n");
      if (args.includes("--verify")) return success(`${commit}\n`);
      if (args.includes("ls-remote")) {
        const result = success(`${commit}\trefs/heads/main\n`);
        // Settles only when released, as when ssh holds the output of a stopped lookup open.
        if (lookupHangs && args.includes("/fictional/workshop")) return new Promise((resolve) => releases.push(() => resolve(result)));
        return result;
      }
      if (args.includes("rev-list")) return success("0\t0\n");
      return { code: 1, stdout: "", stderr: "" };
    },
  });
  const until = async (done) => { for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 0)); assert.ok(done()); };
  await until(() => releases.length === 1);
  b.timers.findLast(({ ms }) => ms > 10000 && ms < 15000).fn();
  await b.settle();
  b.redraw();
  assert.equal(b.text("project-git-maple-workshop"), "↑0 ↓– ●0");
  assert.equal(b.text("project-git-orchard-atlas"), "↑0 ↓0 ●0");
  releases[0]();
  await b.settle();
  b.redraw();
  assert.equal(b.text("project-git-maple-workshop"), "↑0 ↓– ●0", "a late result changes nothing");

  // A due pass that meets an empty registry read waits for the next good read.
  lookupHangs = false;
  b.view.projectGitStarted = -Infinity;
  b.registry.projects = [];
  await b.reload();
  assert.equal(b.view.projectGitStarted, -Infinity);
  b.registry.projects = ["maple-workshop", "orchard-atlas"];
  await b.reload();
  await b.settle();
  b.redraw();
  assert.equal(b.text("project-git-maple-workshop"), "↑0 ↓0 ●0");
  assert.equal(b.text("project-git-orchard-atlas"), "↑0 ↓0 ●0");
});

test("Projects Git indicators apply Files and Changes Git colors and keep tooltips unchanged", async () => {
  const origin = "https://code.example.invalid/repo.git";
  const commit = "a".repeat(40);
  const remoteOnly = "b".repeat(40);
  const colors = { foreground: "#fg", dim: "#dim", ansi1: "#red", ansi2: "#green" };
  const b = await board({
    projects: ["maple-staged", "birch-mixed", "cedar-untracked", "linden-unstaged", "alder-zero", "willow-unavailable"],
    ui: { bottomTab: "projects" },
    theme: colors,
    gitMapping: {
      "maple-staged": { origin, path: "/fictional/staged" },
      "birch-mixed": { origin, path: "/fictional/mixed" },
      "cedar-untracked": { origin, path: "/fictional/untracked" },
      "linden-unstaged": { origin, path: "/fictional/unstaged" },
      "alder-zero": { origin, path: "/fictional/zero" },
      "willow-unavailable": { origin, path: "/fictional/unavailable" },
    },
    exec: async (command, args, opts) => {
      const success = (stdout = "") => ({ code: 0, stdout });
      const cwd = opts?.cwd ?? args[args.indexOf("-C") + 1] ?? "";
      if (command === "/bin/pwd") return success(`${cwd}\n`);
      if (args.includes("--git-common-dir")) return success("/fictional/git\n/fictional/git\n");
      if (args.includes("config")) return success("core.repositoryformatversion\n0\0");
      if (args.includes("get-url")) return success(cwd === "/fictional/unavailable" ? "wrong-origin\n" : `${origin}\n`);
      if (args.includes("status")) {
        if (cwd === "/fictional/staged") {
          return success(`# branch.oid ${commit}\0# branch.head main\x001 A. N... 000000 100644 100644 ${"0".repeat(40)} ${commit} staged.txt\0`);
        }
        if (cwd === "/fictional/mixed") {
          return success(`# branch.oid ${commit}\0# branch.head main\x001 A. N... 000000 100644 100644 ${"0".repeat(40)} ${commit} a.txt\x001 .M N... 100644 100644 100644 ${commit} ${commit} b.txt\0`);
        }
        if (cwd === "/fictional/untracked") {
          return success(`# branch.oid ${commit}\0# branch.head main\0? draft.txt\0`);
        }
        if (cwd === "/fictional/unstaged") {
          return success(`# branch.oid ${commit}\0# branch.head main\x001 .M N... 100644 100644 100644 ${commit} ${commit} b.txt\0`);
        }
        return success(`# branch.oid ${commit}\0# branch.head main\0`);
      }
      if (args.includes("for-each-ref")) return success("refs/heads/main\0origin\0refs/heads/main\0refs/remotes/origin/main\n");
      if (args.includes("--is-shallow-repository")) return success("false\n");
      if (args.includes("ls-remote")) return success(`${cwd === "/fictional/untracked" ? remoteOnly : commit}\trefs/heads/main\n`);
      if (args.includes("--verify") && !args.includes(`${remoteOnly}^{commit}`)) return success(`${commit}\n`);
      if (args.includes("rev-list")) {
        if (cwd === "/fictional/staged") return success("2\t0\n");
        if (cwd === "/fictional/mixed") return success("0\t3\n");
        if (cwd === "/fictional/untracked") return success("1\t0\n");
        return success("0\t0\n");
      }
      return { code: 1, stdout: "", stderr: "" };
    },
  });
  await b.settle();

  const findById = (node, id) => {
    if (!node || typeof node !== "object") return null;
    if (node.node.id === id) return node.node;
    for (const k of node.node.kids) {
      const hit = findById(k, id);
      if (hit) return hit;
    }
    return null;
  };
  const indicators = (name) => {
    const group = findById(b.view.render({ notify() {} }), `project-git-${name}`);
    assert.ok(group, `missing project-git-${name}`);
    return {
      tooltip: group.calls.find(([c]) => c === "tooltip")?.[1],
      parts: group.kids.map((k) => [
        k.node.kids.join(""),
        k.node.calls.findLast(([c]) => c === "text_color")?.[1],
      ]),
    };
  };

  const verifyAll = () => {
    const staged = indicators("maple-staged");
    assert.deepEqual(staged.parts, [["↑2", "#green"], ["↓0", "#dim"], ["●1", "#green"]]);
    assert.equal(staged.tooltip, "Commits to push: 2 · Commits to pull: 0 · Uncommitted changes: 1");

    const mixed = indicators("birch-mixed");
    assert.deepEqual(mixed.parts, [["↑0", "#dim"], ["↓3", "#red"], ["●2", "#red"]]);
    assert.equal(mixed.tooltip, "Commits to push: 0 · Commits to pull: 3 · Uncommitted changes: 2");

    const untracked = indicators("cedar-untracked");
    assert.deepEqual(untracked.parts, [["↑1", "#green"], ["↓", "#red"], ["●1", "#red"]]);
    assert.match(untracked.tooltip, /^Commits to push: 1 · Commits to pull: unknown · Uncommitted changes: 1 · Fetch needed/);

    const unstaged = indicators("linden-unstaged");
    assert.deepEqual(unstaged.parts, [["↑0", "#dim"], ["↓0", "#dim"], ["●1", "#red"]]);
    assert.equal(unstaged.tooltip, "Commits to push: 0 · Commits to pull: 0 · Uncommitted changes: 1");

    const zero = indicators("alder-zero");
    assert.deepEqual(zero.parts, [["↑0", "#dim"], ["↓0", "#dim"], ["●0", "#dim"]]);
    assert.equal(zero.tooltip, "Commits to push: 0 · Commits to pull: 0 · Uncommitted changes: 0");

    const unavailable = indicators("willow-unavailable");
    assert.deepEqual(unavailable.parts, [["↑–", "#dim"], ["↓–", "#dim"], ["●–", "#dim"]]);
    assert.equal(unavailable.tooltip, "Commits to push: unknown · Commits to pull: unknown · Uncommitted changes: unknown · Origin does not match the mapping");
  };

  const rootNode = b.items.find((item) => item.id === "root");
  const resize = rootNode.calls.find(([name]) => name === "on_size_change")[1];
  resize({ width: 850 }, { notify() {} });
  b.redraw();
  verifyAll();
  resize({ width: 350 }, { notify() {} });
  b.redraw();
  verifyAll();
});

// Arrays the Board builds belong to its own context; these copy them so they compare as plain arrays.
const matches = (view) => Array.from(view.matchIds());
const labels = (sources) => Array.from(sources, (s) => s.label);

test("the fixture has the real snapshot's shape", () => {
  assert.equal(snapshot.schema, "fm-fleet-snapshot.v1");
  for (const task of snapshot.tasks) {
    assert.deepEqual(Object.keys(task).sort(), TASK_KEYS, `task ${task.id}`);
    assert.deepEqual(Object.keys(task.paths).sort(), PATH_KEYS, `task ${task.id} paths`);
    for (const key of Object.keys(task.hints)) assert.ok(HINT_KEYS.includes(key), `task ${task.id} hint ${key}`);
    for (const d of task.hints.open_decisions) assert.deepEqual(Object.keys(d).sort(), ["key", "summary", "verb"]);
  }
  for (const record of snapshot.backlog.records) {
    for (const key of Object.keys(record)) assert.ok(RECORD_KEYS.includes(key), `record ${record.id} field ${key}`);
  }
});

test("a live card opens Files on the worker copy from paths.worktree", async () => {
  const b = await board();
  assert.equal(b.text("files-maple-preview-screen"), "Files");
  b.click("files-maple-preview-screen");
  assert.deepEqual(b.opened, [{ project: "maple-workshop", path: `${HOME}/worktrees/maple-preview-screen`,
    label: "maple-preview-screen", title: "maple-workshop · maple-preview-screen" }]);
  // A copy the snapshot reports as missing gets no button.
  assert.ok(!b.ids.includes("files-orchard-export-check"));
  // The project viewer's source list offers each live worker copy of that project.
  assert.deepEqual(labels(b.view.viewSources("orchard-atlas")), ["local copy", "orchard-nav-style"]);
  // Project rows tooltip the Files button and update it while open.
  const bProj = await board({ ui: { bottomTab: "projects" } });
  const projBtn = bProj.items.find((x) => x.id === "files-maple-workshop");
  assert.equal(projBtn?.calls.find((c) => c[0] === "tooltip")?.[1], "Files");
  bProj.view.viewProject = "maple-workshop";
  bProj.view.viewer.root = `${HOME}/projects/maple-workshop`;
  bProj.view.viewer.render = () => null;
  bProj.redraw();
  const openBtn = bProj.items.find((x) => x.id === "files-maple-workshop");
  assert.equal(openBtn?.calls.find((c) => c[0] === "tooltip")?.[1], "Close Files");
});

test("the Held column draws three labelled groups, answer now first", async () => {
  const b = await board();
  const groups = b.ids.filter((id) => id.startsWith("hold-"));
  assert.deepEqual(groups, ["hold-now", "hold-deferred", "hold-waiting"]);
  const cardsIn = (group) => {
    const from = b.ids.indexOf(group), next = groups[groups.indexOf(group) + 1];
    const to = next ? b.ids.indexOf(next) : b.ids.indexOf("col-working");
    return b.ids.slice(from, to).filter((id) => id.startsWith("card-")).map((id) => id.slice(5));
  };
  // Only live holds are answered now; the topic box stays whole. Dated and aged holds are deferred.
  assert.deepEqual(cardsIn("hold-now"), ["maple-icon-set", "maple-tour-sketch", "maple-empty-state"]);
  assert.deepEqual(cardsIn("hold-deferred"), ["orchard-license-renewal", "orchard-tile-refresh", "maple-old-palette"]);
  // An external hold has no bucket and waits on something outside.
  assert.deepEqual(cardsIn("hold-waiting"), ["orchard-label-polish", "maple-release-notes"]);
  assert.match(b.text("hold-now"), /^Answer now 3 /);
  assert.match(b.text("hold-deferred"), /^Deferred 3 /);
  assert.match(b.text("hold-waiting"), /^Waiting on other work 2 /);
  assert.ok(b.ids.indexOf("group-preview-style") > b.ids.indexOf("hold-now"));
  assert.ok(b.ids.indexOf("group-preview-style") < b.ids.indexOf("hold-deferred"));
  // Deferred cards show their date when they have one.
  assert.equal(b.text("until-orchard-tile-refresh"), "until 12-01");
  assert.equal(b.text("until-orchard-license-renewal"), "until 11-20");
  assert.ok(!b.ids.includes("until-maple-old-palette"));
  assert.ok(!b.ids.includes("until-maple-icon-set"));
  // The search steps through cards in the same order.
  b.view.query = "orchard";
  assert.deepEqual(matches(b.view).filter((id) => b.view.cards.find((c) => c.id === id).column === "held"),
    ["orchard-license-renewal", "orchard-tile-refresh", "orchard-label-polish"]);
});

test("hold_bucket places a hold, and hold_kind places one with no bucket", async () => {
  const { cardsFrom } = await board();
  const group = (hold) => cardsFrom({ backlog: { records: [{ id: "x", title: "Fictional task", structured: true,
    state: "queued", hold_reason: "Fictional hold", ...hold }] } })[0].holdGroup;
  assert.equal(group({ hold_kind: "captain", hold_bucket: "live" }), "now");
  assert.equal(group({ hold_kind: "captain", hold_bucket: null }), "now");
  assert.equal(group({ hold_kind: null, hold_bucket: null }), "now");
  assert.equal(group({ hold_kind: "captain", hold_bucket: "dated", hold_until: "2026-12-01" }), "deferred");
  assert.equal(group({ hold_kind: "captain", hold_bucket: "aged" }), "deferred");
  assert.equal(group({ hold_kind: "captain", hold_bucket: "blocked", unresolved_blocker_ids: ["y"] }), "waiting");
  assert.equal(group({ hold_kind: "external", hold_bucket: null }), "waiting");
});

test("held decision options keep their answer draft", async () => {
  const b = await board();
  b.click("opt-card:maple-icon-set-A");
  b.click("opt-group:preview-style-B");
  b.click("opt-card:orchard-license-renewal-B");
  assert.deepEqual(b.drafts, [
    "[Board answer] maple-icon-set: A (Rounded)",
    "[Board answer] maple-tour-sketch, maple-empty-state: B (Bright)",
    "[Board answer] orchard-license-renewal: B (Switch)",
  ]);
});

test("a card lists every open decision and its answer drafts name the decision's key", async () => {
  const b = await board();
  const rows = b.items.filter((x) => x.id.startsWith("open-orchard-nav-style-")).map((x) => x.text);
  assert.deepEqual(rows, [
    "needs-decision nav-style Pick the navigation style",
    "blocked sample-data The sample coordinates file is missing from the data folder",
    "needs-decision label-language Should map labels follow the device language or stay in English?",
  ]);
  b.click("open-orchard-nav-style-1");
  b.click("opt-open-orchard-nav-style-0-B");
  b.click("open-orchard-nav-style-2");
  b.click("opt-open-maple-button-labels-0-A");
  assert.deepEqual(b.drafts, [
    "[Board answer] orchard-nav-style [key=sample-data]:",
    "[Board answer] orchard-nav-style [key=nav-style]: B (Top bar)",
    "[Board answer] orchard-nav-style [key=label-language]:",
    "[Board answer] maple-button-labels [key=default]: A (Verbs)",
  ]);
  // The list replaces a detail line that would only repeat one of the decisions.
  const card = (id) => b.view.cards.find((c) => c.id === id);
  assert.equal(card("orchard-nav-style").detail, "");
  assert.equal(card("maple-button-labels").detail, "");
  // The search finds a decision that is not the first one.
  b.view.query = "coordinates file";
  assert.deepEqual(matches(b.view), ["orchard-nav-style"]);
});

test("an open decision with a topic is drawn once, in its card, with keyed drafts", async () => {
  // The parked card's only open decision is "[topic=sample-labels] ... | A: Verbs | B: Nouns".
  const b = await board();
  assert.equal(b.view.cards.find((c) => c.id === "maple-button-labels").column, "parked");
  assert.ok(!b.ids.includes("group-sample-labels"));
  assert.deepEqual(b.items.filter((x) => x.id.startsWith("opt-") && x.text === "A Verbs").map((x) => x.id),
    ["opt-open-maple-button-labels-0-A"]);
  assert.equal(b.text("open-maple-button-labels-0"), "needs-decision default Choose clear sample labels");
  b.click("opt-open-maple-button-labels-0-B");
  assert.deepEqual(b.drafts, ["[Board answer] maple-button-labels [key=default]: B (Nouns)"]);
});

// Fictional registry names; the first two are the fixture's own projects.
const MANY_PROJECTS = ["maple-workshop", "orchard-atlas", "birch-ledger", "cedar-signal", "dune-harbor", "elm-compass",
  "fjord-notes", "garnet-relay", "heron-studio", "iris-gateway", "juniper-forge", "kelp-metrics", "linden-pages",
  "meadow-queue", "nettle-vault"];

test("the Projects list is a scroll area that holds every project", async () => {
  const b = await board({ ui: { bottomTab: "projects" }, projects: MANY_PROJECTS });
  assert.deepEqual(b.ids.filter((id) => id.startsWith("ptag-")), MANY_PROJECTS.map((name) => `ptag-${name}`));
  const list = b.items.find((x) => x.id === "project-list");
  assert.ok(list, "no project-list drawn");
  const used = list.calls.map((c) => c[0]);
  // Lab-proven in Herdr 0.1.15: overflow_y_scrollbar() wraps the element and drops its max_h, so the list
  // grew to its content, was cut off at the cap, and had nothing to scroll. The plain scroll area keeps the cap.
  assert.ok(used.includes("max_h") && used.includes("overflow_y_scroll"), `project-list calls: ${used}`);
  assert.ok(!used.includes("overflow_y_scrollbar"), "overflow_y_scrollbar() would drop the list's max_h");
});

// A localStorage that keeps what is written, shared by Boards that are given the same one.
function memoryStore() {
  const data = new Map();
  return { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => { data.set(key, String(value)); } };
}

// FNV-1a 32-bit over UTF-16 units (offset basis 2166136261, prime 16777619), as published.
function fnv1a(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
  return h;
}

// The palette in the order the color picker lists it, read from an open project row.
function paletteOf(b) {
  const name = b.view.projects[0].name;
  b.view.open.add(name);
  const prefix = `color-${name}-`;
  const palette = b.redraw().filter((x) => x.id.startsWith(prefix) && !x.id.endsWith("-auto")).map((x) => x.id.slice(prefix.length));
  b.view.open.delete(name);
  return palette;
}

// The color of each project's tag, by project name.
const tagColors = (items) => Object.fromEntries(items.filter((x) => x.id.startsWith("ptag-"))
  .map((x) => [x.id.slice(5), x.calls.find((c) => c[0] === "bg")[1]]));

test("a project keeps its tag color when other projects are added or removed", async () => {
  const b = await board({ ui: { bottomTab: "projects" }, projects: ["birch-ledger", "cedar-signal", "maple-workshop", "orchard-atlas"] });
  const before = tagColors(b.items);
  // aspen-docs sorts before every project, which used to move each one's place in the color list.
  const same = (colors, names) => names.every((name) => colors[name] === before[name]);
  b.view.projects.unshift({ name: "aspen-docs", mode: "no-mistakes", yolo: false, desc: "Fictional project." });
  assert.ok(same(tagColors(b.redraw()), Object.keys(before)), "adding a project changed another one's color");
  b.view.projects = b.view.projects.filter((p) => p.name !== "cedar-signal");
  assert.ok(same(tagColors(b.redraw()), ["birch-ledger", "maple-workshop", "orchard-atlas"]), "removing a project changed another one's color");
});

test("a fresh Board sharing the store keeps every saved project color", async () => {
  const store = memoryStore();
  const b = await board({ ui: { bottomTab: "projects" }, projects: ["birch-ledger", "cedar-signal", "maple-workshop", "orchard-atlas"], store });
  b.view.projects.unshift({ name: "aspen-docs", mode: "no-mistakes", yolo: false, desc: "Fictional project." });
  const before = tagColors(b.redraw());
  const again = tagColors((await board({ ui: { bottomTab: "projects" }, projects: ["aspen-docs", "maple-workshop"], store })).items);
  assert.deepEqual(again, { "aspen-docs": before["aspen-docs"], "maple-workshop": before["maple-workshop"] });
});

test("the first 14 projects get distinct palette colors in name order, and the 15th one from its name", async () => {
  const b = await board({ ui: { bottomTab: "projects" }, projects: MANY_PROJECTS, store: memoryStore() });
  const palette = paletteOf(b);
  const colors = tagColors(b.items);
  const sorted = [...MANY_PROJECTS].sort();
  assert.deepEqual(sorted.slice(0, 14).map((name) => colors[name]), palette);
  // Every hue is held, so the last name falls back to FNV-1a over its name.
  const last = sorted[14];
  assert.equal(colors[last], palette[fnv1a(last) % palette.length]);
  b.view.projects.push({ name: "osier-trail", mode: "no-mistakes", yolo: false, desc: "Fictional project." });
  const after = tagColors(b.redraw());
  assert.equal(after["osier-trail"], palette[fnv1a("osier-trail") % palette.length]);
  for (const name of MANY_PROJECTS) assert.equal(after[name], colors[name], name);
});

test("a picked color holds its hue against new projects, and Auto returns to the saved color", async () => {
  const b = await board({ ui: { bottomTab: "projects" }, store: memoryStore() });
  const palette = paletteOf(b);
  assert.deepEqual(tagColors(b.items), { "maple-workshop": palette[0], "orchard-atlas": palette[1] });
  b.view.pickColor("maple-workshop", palette[2], { notify() {} });
  b.view.projects.push({ name: "aspen-docs", mode: "no-mistakes", yolo: false, desc: "Fictional project." });
  assert.deepEqual(tagColors(b.redraw()), { "aspen-docs": palette[3], "maple-workshop": palette[2], "orchard-atlas": palette[1] });
  b.view.pickColor("maple-workshop", null, { notify() {} });
  assert.equal(tagColors(b.redraw())["maple-workshop"], palette[0]);
});

test("a removed project frees its hue for the next new project, and no other color changes", async () => {
  const store = memoryStore();
  const b = await board({ ui: { bottomTab: "projects" }, projects: ["birch-ledger", "cedar-signal", "maple-workshop", "orchard-atlas"], store });
  const palette = paletteOf(b);
  const before = tagColors(b.items);
  assert.deepEqual(before, { "birch-ledger": palette[0], "cedar-signal": palette[1], "maple-workshop": palette[2], "orchard-atlas": palette[3] });
  b.registry.projects = ["birch-ledger", "maple-workshop", "orchard-atlas"];
  await b.reload();
  b.registry.projects = ["birch-ledger", "maple-workshop", "orchard-atlas", "zinnia-board"];
  const after = tagColors(await b.reload());
  // cedar-signal's hue is the lowest free one, so the new project takes it even though it sorts last.
  assert.deepEqual(after, { "birch-ledger": palette[0], "maple-workshop": palette[2], "orchard-atlas": palette[3], "zinnia-board": palette[1] });
  const again = tagColors((await board({ ui: { bottomTab: "projects" }, projects: ["birch-ledger", "maple-workshop", "orchard-atlas", "zinnia-board"], store })).items);
  assert.deepEqual(again, after);
});

test("a project removed from the registry keeps its hue while its cards remain", async () => {
  const store = memoryStore();
  const b = await board({ ui: { bottomTab: "projects" }, projects: ["maple-workshop", "orchard-atlas", "birch-ledger"], store });
  const palette = paletteOf(b);
  // maple-workshop still has cards in the snapshot.
  b.registry.projects = ["orchard-atlas", "birch-ledger"];
  await b.reload();
  b.registry.projects = ["orchard-atlas", "birch-ledger", "aspen-docs"];
  await b.reload();
  const colors = JSON.parse(store.getItem("autoProjectColors"));
  assert.equal(colors["maple-workshop"], palette[1]);
  assert.equal(colors["aspen-docs"], palette[3]);
});

test("an empty or failed registry read, or no read yet, frees no hue", async () => {
  const store = memoryStore();
  const b = await board({ ui: { bottomTab: "projects" }, projects: ["birch-ledger", "maple-workshop", "orchard-atlas"], store });
  const saved = store.getItem("autoProjectColors");
  b.registry.projects = [];
  await b.reload();
  assert.equal(store.getItem("autoProjectColors"), saved);
  b.registry.fails = true;
  await b.reload();
  assert.ok(b.view.error);
  assert.equal(store.getItem("autoProjectColors"), saved);
  // A Board whose first read fails has nothing on screen and must not touch the saved colors.
  const fresh = await board({ ui: { bottomTab: "projects" }, projects: ["maple-workshop"], store, registryFails: true });
  assert.ok(fresh.view.error);
  assert.equal(store.getItem("autoProjectColors"), saved);
});

test("two Board copies sharing the store never overwrite each other's colors", async () => {
  const store = memoryStore();
  const a = await board({ ui: { bottomTab: "projects" }, store });
  const b = await board({ ui: { bottomTab: "projects" }, store });
  const palette = paletteOf(a);
  // Copy A sees zeta-tools first; copy B, which loaded before that, then sees alpha-notes and zeta-tools together.
  a.view.projects.push({ name: "zeta-tools", mode: "no-mistakes", yolo: false, desc: "Fictional project." });
  assert.equal(tagColors(a.redraw())["zeta-tools"], palette[2]);
  b.view.projects.push({ name: "alpha-notes", mode: "no-mistakes", yolo: false, desc: "Fictional project." },
    { name: "zeta-tools", mode: "no-mistakes", yolo: false, desc: "Fictional project." });
  const fromB = tagColors(b.redraw());
  assert.equal(fromB["zeta-tools"], palette[2]);
  assert.equal(fromB["alpha-notes"], palette[3]);
  a.view.projects.push({ name: "alpha-notes", mode: "no-mistakes", yolo: false, desc: "Fictional project." });
  assert.deepEqual(tagColors(a.redraw()), fromB);
  assert.deepEqual(JSON.parse(store.getItem("autoProjectColors")),
    { "maple-workshop": palette[0], "orchard-atlas": palette[1], "zeta-tools": palette[2], "alpha-notes": palette[3] });
});

// Herdr 0.1.15's localStorage.getItem returns undefined, not null, for an unset key (seen in a live Herdr window).
test("on a fresh store whose unset keys read as undefined, the first projects still get distinct saved colors", async () => {
  const data = new Map();
  const store = { getItem: (key) => data.get(key), setItem: (key, value) => { data.set(key, String(value)); } };
  const b = await board({ ui: { bottomTab: "projects" }, projects: ["birch-ledger", "cedar-signal", "maple-workshop", "orchard-atlas"], store });
  const palette = paletteOf(b);
  const expected = { "birch-ledger": palette[0], "cedar-signal": palette[1], "maple-workshop": palette[2], "orchard-atlas": palette[3] };
  assert.deepEqual(tagColors(b.items), expected);
  assert.deepEqual(JSON.parse(data.get("autoProjectColors")), expected);
});

test("a store that cannot be read or written still draws, with colors from the names", async () => {
  const broken = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); } };
  const b = await board({ ui: { bottomTab: "projects" }, store: broken });
  const palette = paletteOf(b);
  const expected = Object.fromEntries(["maple-workshop", "orchard-atlas"].map((name) => [name, palette[fnv1a(name) % palette.length]]));
  assert.deepEqual(tagColors(b.items), expected);
  assert.deepEqual(tagColors(b.redraw()), expected);
});

test("a project's tag color is one of the palette colors, the same on its cards, and a picked color wins", async () => {
  const b = await board({ ui: { bottomTab: "projects" }, projects: MANY_PROJECTS });
  // The picker lists the palette only for an open project row.
  b.view.open.add("maple-workshop");
  const swatches = b.redraw().filter((x) => x.id.startsWith("color-maple-workshop-") && !x.id.endsWith("-auto"))
    .map((x) => x.id.slice("color-maple-workshop-".length));
  assert.equal(swatches.length, 14);
  const colors = tagColors(b.redraw());
  for (const [name, color] of Object.entries(colors)) assert.ok(swatches.includes(color), `${name}: ${color}`);
  // Cards use the project's color.
  const cardTag = b.items.find((x) => x.id === "tag-maple-icon-set");
  assert.equal(cardTag.calls.find((c) => c[0] === "bg")[1], colors["maple-workshop"]);
  // Picking a color wins over the automatic one, and Auto returns to it.
  b.view.pickColor("maple-workshop", "#123456", { notify() {} });
  assert.equal(tagColors(b.redraw())["maple-workshop"], "#123456");
  b.view.pickColor("maple-workshop", null, { notify() {} });
  assert.equal(tagColors(b.redraw())["maple-workshop"], colors["maple-workshop"]);
});

// The Commands section's Memo button. A call list records every program the Board ran.
// With `terminal`, firstmate is alive in one Herdr terminal the Board can find, as when it is stopped on a limit.
const FIRSTMATE_TERMINAL = "w1:p1", FIRSTMATE_PID = 4242;
function programs({ note = { code: 0, stdout: "", stderr: "" }, terminal = false } = {}) {
  const calls = [];
  const ok = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
  const exec = async (file, args = []) => {
    calls.push([file, ...args]);
    if (file === "hc") {
      if (!terminal) return { code: 1, stdout: "", stderr: "" };
      if (args[0] === "ls") return ok({ terminals: [{ address: FIRSTMATE_TERMINAL, state: "live" }] });
      if (args[0] === "get" && args[1] === FIRSTMATE_TERMINAL) {
        return ok({ state: "live", pid: 100, foreground: { pid: FIRSTMATE_PID } });
      }
      if (args[0] === "send" && args[1] === FIRSTMATE_TERMINAL) return ok({});
      return { code: 1, stdout: "", stderr: "" };
    }
    const script = args.find((a) => a.includes("/bin/fm-inbox.sh"));
    const sub = args[args.indexOf(script) + 1];
    if (sub === "note") return note;
    if (sub === "ready" && terminal) return ok({ lock: { state: "held", live_harness: true, pid: FIRSTMATE_PID } });
    return { code: 1, stdout: "", stderr: "" };
  };
  const notes = () => calls.filter((c) => c.some((a) => a.endsWith("/bin/fm-inbox.sh")) && c.includes("note"));
  const hcCalls = () => calls.filter((c) => c[0] === "hc");
  return { calls, exec, notes, hcCalls, sends: () => hcCalls().filter((c) => c[1] === "send") };
}

test("Memo saves an inbox note and never touches the firstmate terminal, even a live one", async () => {
  const p = programs({ terminal: true });
  const b = await board({ exec: p.exec });
  b.view.ask.set_value("check the sync idea later");
  b.view.askProject = "maple-workshop";
  b.click("ask-memo");
  await b.reload();
  assert.equal(p.notes().length, 1);
  assert.deepEqual(p.sends(), []);
  const [note] = p.notes();
  assert.equal(note.at(-1), "[Board memo] project=maple-workshop: check the sync idea later - file this in the backlog only; do not start work");
  assert.equal(note[1], `FM_HOME=${HOME}`);
  assert.ok(note.includes("--json") && note.includes("--request-id"));
  assert.match(note[note.indexOf("--request-id") + 1], /^board-\d+$/);
  // It neither looked for the terminal nor typed into one. The reload's own `hc get` reads only a card's status.
  assert.deepEqual([...new Set(p.hcCalls().map((c) => c[1]))].filter((verb) => verb !== "get"), []);
  assert.ok(!p.calls.some((c) => ["osascript", "pbcopy"].includes(c[0])));
  assert.equal(b.view.notice, "Memo saved");
  assert.equal(b.view.ask.value(), "");
  assert.equal(b.view.askProject, null);
});

test("Memo without a chosen project says firstmate picks, and saved-not-announced still counts as saved", async () => {
  const p = programs({ note: { code: 3, stdout: "", stderr: "" } });
  const b = await board({ exec: p.exec });
  b.view.ask.set_value("a thought");
  b.click("ask-memo");
  await b.reload();
  assert.match(p.notes()[0].at(-1), /^\[Board memo\] project=\(firstmate picks\): a thought - /);
  assert.equal(b.view.notice, "Memo saved");
  assert.equal(b.view.ask.value(), "");
});

test("Memo with an empty field shows a notice and sends nothing", async () => {
  const p = programs();
  const b = await board({ exec: p.exec });
  b.view.ask.set_value("   ");
  b.click("ask-memo");
  await b.reload();
  assert.equal(p.notes().length, 0);
  assert.equal(b.view.notice, "Type the note to save");
});

test("a Memo that fails to save keeps the text and the project, and shows the error", async () => {
  const p = programs({ note: { code: 1, stdout: "", stderr: "inbox unwritable\n" } });
  const b = await board({ exec: p.exec });
  b.view.ask.set_value("keep me");
  b.view.askProject = "orchard-atlas";
  b.click("ask-memo");
  await b.reload();
  assert.equal(b.view.notice, "Request failed: inbox unwritable");
  assert.equal(b.view.ask.value(), "keep me");
  assert.equal(b.view.askProject, "orchard-atlas");
});

test("Scout and Task still go through the firstmate terminal path, not a Memo note", async () => {
  const live = programs({ terminal: true });
  const typed = await board({ exec: live.exec });
  typed.view.ask.set_value("look into it");
  typed.click("ask-task");
  await typed.reload();
  assert.deepEqual(live.sends().map((c) => c.slice(1)),
    [["send", FIRSTMATE_TERMINAL, "[Board task] project=(firstmate picks): look into it", "--json"]]);
  assert.equal(live.notes().length, 0);
  assert.equal(typed.view.notice, "Task request typed into firstmate");

  const p = programs();
  const b = await board({ exec: p.exec });
  b.view.ask.set_value("look into it");
  b.click("ask-task");
  await b.reload();
  // With no terminal to find, Task falls back to a Board request, not a memo.
  assert.match(p.notes()[0].at(-1), /^\[Board request\] New task: project=\(firstmate picks\) - look into it$/);
  assert.ok(!p.notes().some((n) => n.at(-1).includes("[Board memo]")));
});

test("a failed task is drawn in Blocked with a red Failed label, an ordinary blocked task has none, and no Failed column exists", async () => {
  const makeTask = (id, state, blockedEvent, lastEvent) => ({
    id, kind: "ship", project: `${HOME}/projects/orchard-atlas`, branch: `fm/${id}`, harness: "claude", backend: "hc",
    mode: "no-mistakes", yolo: false, spawn_gen: "s1", remote: "origin", secondmate_projects: [],
    paths: { home: HOME, meta: "", status_log: "", worktree: { path: "", present: false }, report: { path: "", present: false } },
    current_state: { state, source: "status_log", detail: "tests did not pass", raw: "", observed_at: "2026-11-13T03:46:13Z", freshness: "fresh" },
    endpoint: { target: null, exists: false, agent_alive: "not_checked", status: "absent", observed_at: "2026-11-13T03:46:13Z", freshness: "fresh" },
    pr: { url: null, source: "absent", head: null },
    hints: { pending_decision: false, blocked_event: blockedEvent, open_decisions: [], scout_report_present: false, last_event_text: lastEvent },
    actions: { watch: "", steer: "", return_channel_note: null },
    backlog: { id, state: "in_flight", kind: "ship", repo: "orchard-atlas", title: id },
  });
  const tasks = [
    makeTask("broke-build", "failed", false, "failed [at=1]: tests did not pass"),
    makeTask("needs-file", "blocked", true, "blocked [at=1]: waiting for a file"),
  ];
  const records = [
    ...tasks.map((x) => ({ id: x.id, state: "in_flight", kind: "ship", repo: "orchard-atlas", title: x.id, structured: true })),
    { id: "after-build", state: "queued", repo: "orchard-atlas", title: "after-build", structured: true, unresolved_blocker_ids: ["broke-build", "needs-file"] },
  ];
  const b = await board({
    theme: { ansi1: "#cc0000", blocked: "#0000cc" },
    snapshot: { schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks, backlog: { records } },
  });
  const card = (id) => b.view.cards.find((c) => c.id === id);
  assert.equal(card("broke-build").column, "blocked");
  assert.equal(card("needs-file").column, "blocked");
  // The card keeps its detail text, and the label is the theme's red.
  assert.equal(card("broke-build").detail, "tests did not pass");
  const label = b.items.find((x) => x.id === "failed-broke-build");
  assert.equal(label?.text, "Failed");
  assert.ok(label.calls.some((c) => c[0] === "text_color" && c[1] === "#cc0000"));
  assert.equal(b.items.find((x) => x.id === "failed-needs-file"), undefined);
  // A failed card also has a red border; an ordinary blocked card keeps the plain one.
  const border = (id) => b.items.find((x) => x.id === `card-${id}`).calls.find((c) => c[0] === "border_color")?.[1];
  assert.equal(border("broke-build"), "#cc0000");
  assert.equal(border("needs-file"), "#808080");
  assert.ok(b.ids.includes("col-blocked"));
  assert.ok(!b.ids.includes("col-failed"));
  // In the Dependency Inspector and Chains node status, the failed step is red ("failed") and the blocked step is not.
  const theme = new Proxy({ ansi1: "#cc0000", blocked: "#0000cc" }, { get: (o, k) => (k in o ? o[k] : "#808080") });
  assert.deepEqual([...b.view.nodeStatus(card("broke-build"), theme, true)], ["failed", "#cc0000"]);
  assert.deepEqual([...b.view.nodeStatus(card("needs-file"), theme, true)], ["blocked", "#0000cc"]);
  b.click("waits-after-build");
  assert.ok(b.ids.includes("dep-node-broke-build"));
  assert.ok(b.text("dep-node-broke-build").includes("failed"));
  assert.ok(b.text("dep-node-needs-file").includes("blocked"));
  const hasColoredLabel = (el, text, color) => {
    if (!el || typeof el !== "object") return false;
    const { kids, calls } = el.node;
    if (kids.includes(text) && calls.some((c) => c[0] === "text_color" && c[1] === color)) return true;
    return kids.some((k) => hasColoredLabel(k, text, color));
  };
  assert.ok(hasColoredLabel(b.view.renderDagNode(card("broke-build"), null, theme), "failed", "#cc0000"));
  assert.ok(hasColoredLabel(b.view.renderDagNode(card("needs-file"), null, theme), "blocked", "#0000cc"));
});

// Asia/Seoul is UTC+9 all year, so an instant at 03:50Z reads 12:50 there on the same date.
test("paused cards show a cleaned Waiting for row for CI drive, awaiting-other-work, Korean, and nothing when missing", async (t) => {
  const tz = process.env.TZ;
  process.env.TZ = "Asia/Seoul";
  t.after(() => { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; });
  const seoulToday = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const makeTask = (id, state, detail, lastEvent, prUrl = null) => ({
    id, kind: "ship", project: `${HOME}/projects/orchard-atlas`, branch: `fm/${id}`, harness: "codex", backend: "hc",
    mode: "no-mistakes", yolo: false, spawn_gen: "s1", remote: "origin", secondmate_projects: [],
    paths: { home: HOME, meta: "", status_log: "", worktree: { path: "", present: false }, report: { path: "", present: false } },
    current_state: { state, source: "pane", detail, raw: detail, observed_at: "2026-11-13T03:46:13Z", freshness: "fresh" },
    endpoint: { target: null, exists: false, agent_alive: "not_checked", status: "absent", observed_at: "2026-11-13T03:46:13Z", freshness: "fresh" },
    pr: { url: prUrl, source: prUrl ? "status_event" : "absent", head: null },
    hints: { pending_decision: false, blocked_event: false, open_decisions: [], scout_report_present: false, last_event_text: lastEvent },
    actions: { watch: "", steer: "", return_channel_note: null },
    backlog: { id, state: "in_flight", kind: "ship", repo: "orchard-atlas", title: id },
  });
  const makeRecord = (id) => ({ id, state: "in_flight", kind: "ship", repo: "orchard-atlas", title: id, structured: true });
  const tasks = [
    makeTask("ci-wait", "paused", "ci running",
      `paused [at=1794541315]: no-mistakes CI drive until ${seoulToday}T03:50Z for https://github.com/FlitCatz/orchard-atlas/pull/52; resume on gate or CI-ready outcome`),
    makeTask("other-work", "unknown", "harness state unavailable",
      "paused [at=1794539820]: Step 1 committed; awaiting maple-workshop release URL; details=/fictional/firstmate/data/maple-wire-eval/step2-preparation.md"),
    makeTask("korean-wait", "unknown", "harness state unavailable",
      "paused [at=1794541444] [key=final-local-ci]: 커밋 368fb16 기준 로컬 CI 실행; 결과 반환 시 재개, until 2020-01-02T04:40Z"),
    makeTask("korean-wait-word", "paused", "", "paused [at=1]: 빌드 완료; 릴리스 태그 대기 중"),
    makeTask("missing-wait", "paused", "", "paused [at=1794541444]: "),
    makeTask("run-words", "paused", "", "paused [at=1]: validating run: 01M79GKB5X3AKE32E4AKZB9RKP resume when green; the nightly run: results due at 06:00"),
    makeTask("multi-line", "paused", "", "paused [at=1]: line1\nline2"),
    makeTask("comma-list", "paused", "", "paused [at=1]: Step 1 committed, awaiting release URL, source revision, platform SHA"),
    makeTask("nested-clause", "paused", "", "paused [at=1]: processed 1,234 rows; tests green, awaiting review"),
    makeTask("retry-until", "paused", "", "paused [at=1]: build ok; retry once CI passes, until 13:40"),
    makeTask("unlisted-until", "paused", "", "paused [at=1]: build ok; CI passes, until 13:40"),
    makeTask("comma-then-until", "paused", "", "paused [at=1]: Step 1 committed, CI drive until 13:40 for FlitCatz/x#52"),
    makeTask("plain-working", "unknown", "harness state unavailable", "working on build"),
    makeTask("done-no-pr", "unknown", "harness state unavailable", "done [at=1]: report written to data/x.md"),
    makeTask("harness-idle", "paused", "idle", "working [at=1]: building"),
  ];
  const b = await board({
    snapshot: { schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks, backlog: { records: tasks.map((x) => makeRecord(x.id)) } },
  });

  const ciRow = b.items.find((x) => x.id === "waiting-ci-wait");
  const ciExpected = "no-mistakes CI drive until 12:50 for FlitCatz/orchard-atlas#52; resume on gate or CI-ready outcome";
  assert.equal(ciRow?.text, `Waiting for: ${ciExpected}`);
  assert.deepEqual(ciRow?.calls.find((c) => c[0] === "tooltip"), ["tooltip", ciExpected]);
  // A PR named only in the wait reason is what the worker waits on, not the card's own PR.
  assert.equal(b.items.find((x) => x.id === "pr-ci-wait"), undefined);

  const otherRow = b.items.find((x) => x.id === "waiting-other-work");
  const otherFull = "Step 1 committed; awaiting maple-workshop release URL";
  assert.equal(otherRow?.text, "Waiting for: awaiting maple-workshop release URL; Step 1 committed");
  assert.deepEqual(otherRow?.calls.find((c) => c[0] === "tooltip"), ["tooltip", otherFull]);

  const koRow = b.items.find((x) => x.id === "waiting-korean-wait");
  const koFull = "커밋 368fb16 기준 로컬 CI 실행; 결과 반환 시 재개, until 01-02 13:40";
  assert.equal(koRow?.text, "Waiting for: 결과 반환 시 재개, until 01-02 13:40; 커밋 368fb16 기준 로컬 CI 실행");
  assert.deepEqual(koRow?.calls.find((c) => c[0] === "tooltip"), ["tooltip", koFull]);

  const koWordRow = b.items.find((x) => x.id === "waiting-korean-wait-word");
  assert.equal(koWordRow?.text, "Waiting for: 릴리스 태그 대기 중; 빌드 완료");
  assert.deepEqual(koWordRow?.calls.find((c) => c[0] === "tooltip"), ["tooltip", "빌드 완료; 릴리스 태그 대기 중"]);

  assert.equal(b.items.find((x) => x.id === "waiting-missing-wait"), undefined);

  assert.equal(b.text("waiting-run-words"), "Waiting for: validating resume when green; the nightly run: results due at 06:00");
  assert.equal(b.text("waiting-multi-line"), "Waiting for: line1\nline2");
  // The items being waited on stay with their clause, and a clause after a comma inside a ";" part still leads.
  assert.equal(b.text("waiting-comma-list"), "Waiting for: awaiting release URL, source revision, platform SHA; Step 1 committed");
  assert.equal(b.text("waiting-nested-clause"), "Waiting for: awaiting review; processed 1,234 rows; tests green");
  // A deadline after a comma stays with the condition it bounds.
  assert.equal(b.text("waiting-retry-until"), "Waiting for: retry once CI passes, until 13:40; build ok");
  assert.equal(b.text("waiting-unlisted-until"), "Waiting for: CI passes, until 13:40; build ok");
  assert.equal(b.text("waiting-comma-then-until"), "Waiting for: CI drive until 13:40 for FlitCatz/x#52; Step 1 committed");
  assert.ok(b.text("card-plain-working").includes("working on build"));

  // Paused-column cards without a worker "paused" line are not waiting on anything they declared.
  assert.equal(b.items.find((x) => x.id === "waiting-done-no-pr"), undefined);
  assert.ok(b.text("card-done-no-pr").includes("report written to data/x.md"));
  assert.ok(!b.text("card-done-no-pr").includes("Waiting for:"));
  assert.equal(b.items.find((x) => x.id === "waiting-harness-idle"), undefined);
  assert.ok(b.text("card-harness-idle").includes("idle"));
});

test("dependencyGraph derives reverse dependencies, transitive downstream counts, levels, and components", async () => {
  const { cardsFrom, dependencyGraph, chainHighlight, waitingLabel, blocksLabel } = await board();
  const records = [
    { id: "K2", state: "in_flight", repo: "maple-workshop", title: "maple-workshop K2 Step 1 core", structured: true, unresolved_blocker_ids: [] },
    { id: "K3", state: "queued", hold_kind: "external", repo: "maple-workshop", title: "maple-workshop K3 Step 2 wire", structured: true, unresolved_blocker_ids: ["K2"] },
    { id: "K4", state: "queued", repo: "maple-workshop", title: "maple-workshop K4 Step 3 verifier", structured: true, unresolved_blocker_ids: ["K3"] },
    { id: "K6", state: "queued", repo: "maple-workshop", title: "maple-workshop K6 Step 4 audit", structured: true, unresolved_blocker_ids: ["K4"] },
    { id: "K7", state: "queued", repo: "maple-workshop", title: "maple-workshop K7 Step 5 rollout", structured: true, unresolved_blocker_ids: ["K6"] },
    { id: "solo", state: "queued", repo: "orchard-atlas", title: "orchard-atlas standalone task", structured: true, unresolved_blocker_ids: [] },
  ];
  const cards = cardsFrom({ backlog: { records } });
  const graph = dependencyGraph(cards);
  const byId = new Map(cards.map((c) => [c.id, c]));
  const withRole = (id, role) => [...chainHighlight(graph, id).roles].filter(([, r]) => r === role).map(([m]) => m);

  assert.deepEqual(Array.from(byId.get("K2").blockingIds), ["K3"]);
  assert.deepEqual(withRole("K2", "downstream"), ["K3", "K4", "K6", "K7"]);
  assert.equal(byId.get("K2").blocksCount, 4);
  assert.equal(blocksLabel(byId.get("K2")), "★ Blocks 4 →");

  assert.deepEqual(withRole("K4", "upstream"), ["K3", "K2"]);
  assert.deepEqual(withRole("K4", "downstream"), ["K6", "K7"]);
  assert.equal(byId.get("K4").blocksCount, 2);
  assert.equal(waitingLabel(byId.get("K4")), "Waiting on K3 Step 2 wire");
  assert.equal(waitingLabel(byId.get("K4"), "← Waits on"), "← Waits on K3 Step 2 wire");
  assert.equal(blocksLabel(byId.get("K4")), "★ Blocks 2 →");

  assert.equal(byId.get("K7").blocksCount, 0);
  assert.deepEqual(withRole("K7", "upstream"), ["K6", "K4", "K3", "K2"]);

  // Topological levels L0..L4 for K2..K7, and 1 connected component (solo is not in any component).
  assert.equal(graph.components.length, 1);
  assert.deepEqual(Array.from(graph.components[0].levels, (lg) => Array.from(lg.ids)), [["K2"], ["K3"], ["K4"], ["K6"], ["K7"]]);
  assert.equal(graph.components[0].depth, 5);
  assert.equal(graph.components[0].summaryLabel, "K2 → K7");
  assert.equal(graph.componentById.has("solo"), false);
});

test("dependencyGraph handles parallel branches, cross-project joins, and cycles safely", async () => {
  const { dependencyGraph } = await board();
  const cards = [
    { id: "M1", title: "M1 API", project: "maple-workshop", column: "working", waitingIds: [] },
    { id: "O1", title: "O1 Schema", project: "orchard-atlas", column: "paused", waitingIds: [] },
    { id: "O2", title: "O2 Sync Join", project: "orchard-atlas", column: "held", waitingIds: ["M1", "O1"] },
    { id: "O3A", title: "O3A Desktop", project: "orchard-atlas", column: "queued", waitingIds: ["O2"] },
    { id: "O3B", title: "O3B Mobile", project: "maple-workshop", column: "queued", waitingIds: ["O2"] },
    // Cycle: C1 -> C2 -> C3 -> C1
    { id: "C1", title: "Cycle 1", project: "maple-workshop", column: "queued", waitingIds: ["C3"] },
    { id: "C2", title: "Cycle 2", project: "maple-workshop", column: "queued", waitingIds: ["C1"] },
    { id: "C3", title: "Cycle 3", project: "maple-workshop", column: "queued", waitingIds: ["C2"] },
  ];
  const graph = dependencyGraph(cards);
  const o2 = graph.nodes.get("O2");
  assert.deepEqual(Array.from(o2.crossProjectBlockers), ["M1"]);
  assert.deepEqual(Array.from(graph.nodes.get("M1").blockingIds), ["O2"]);

  // M1 and O1 join at O2, which fans out to O3A and O3B.
  const joinComp = graph.componentById.get("O2");
  assert.deepEqual(Array.from(joinComp.levels, (lg) => Array.from(lg.ids)), [["M1", "O1"], ["O2"], ["O3A", "O3B"]]);
  assert.equal(joinComp.hasCycle, false);
  assert.equal(joinComp.joins.length, 1);
  assert.equal(joinComp.joins[0].id, "O2");
  assert.deepEqual(Array.from(joinComp.joins[0].blockers), ["M1", "O1"]);
  assert.equal(joinComp.levels[1].hasCrossProject, true);
  assert.deepEqual(Array.from(joinComp.levels[1].crossProjectEdges, (e) => `${e.fromProject} → ${e.toProject}`), ["maple-workshop → orchard-atlas"]);
  // O3B (maple-workshop) waits on O2 (orchard-atlas): a second cross-project edge one level down.
  assert.equal(joinComp.crossProjectEdges.length, 2);
  assert.equal(joinComp.levels[2].hasBranch, true);

  // The cycle C1 -> C2 -> C3 -> C1 ends in finite levels, each task drawn exactly once.
  const cycleComp = graph.componentById.get("C1");
  assert.equal(cycleComp.hasCycle, true);
  assert.deepEqual(Array.from(cycleComp.levels).flatMap((lg) => Array.from(lg.ids)).sort(), ["C1", "C2", "C3"]);
});

test("card dependency badges render in every column, not only Queued", async () => {
  const b = await board();
  // In the default fixture, orchard-label-polish (in Held) waits on orchard-map-labels (in Queued).
  assert.equal(b.view.cards.find((c) => c.id === "orchard-map-labels").column, "queued");
  assert.equal(b.text("blocks-orchard-map-labels"), "★ Blocks 1 →");
  assert.equal(b.view.cards.find((c) => c.id === "orchard-label-polish").column, "held");
  assert.equal(b.text("waits-orchard-label-polish"), "← Waits on Add map labels");

  // Across Working, Held, Paused, Review, and Queued columns:
  const makeTask = (id, state, detail = "", prUrl = null, lastEvent = "") => ({
    id, kind: "ship", project: `${HOME}/projects/maple-workshop`, branch: `fm/${id}`, harness: "codex", backend: "hc",
    mode: "no-mistakes", yolo: false, spawn_gen: "s1", remote: "origin", secondmate_projects: [],
    paths: { home: HOME, meta: "", status_log: "", worktree: { path: "", present: false }, report: { path: "", present: false } },
    current_state: { state, source: "pane", detail, raw: detail, observed_at: "2026-11-13T03:46:13Z", freshness: "fresh" },
    endpoint: { target: null, exists: false, agent_alive: "not_checked", status: "absent", observed_at: "2026-11-13T03:46:13Z", freshness: "fresh" },
    pr: { url: prUrl, source: prUrl ? "status_event" : "absent", head: null },
    hints: { pending_decision: false, blocked_event: false, open_decisions: [], scout_report_present: false, last_event_text: lastEvent },
    actions: { watch: "", steer: "", return_channel_note: null },
    backlog: { id, state: "in_flight", kind: "ship", repo: "maple-workshop", title: id },
  });
  const records = [
    { id: "W1", state: "in_flight", repo: "maple-workshop", title: "Working Blocker", structured: true, unresolved_blocker_ids: [] },
    { id: "P1", state: "in_flight", repo: "maple-workshop", title: "Paused Step", structured: true, unresolved_blocker_ids: ["W1"] },
    { id: "R1", state: "in_flight", repo: "maple-workshop", title: "Review Step", structured: true, pr_url: "https://github.com/FlitCatz/maple-workshop/pull/10", unresolved_blocker_ids: ["P1"] },
    { id: "H1", state: "queued", hold_kind: "captain", hold_bucket: "live", hold_reason: "Confirm rollout | A: Yes | B: No", repo: "maple-workshop", title: "Held Step", structured: true, unresolved_blocker_ids: ["R1"] },
    { id: "Q1", state: "queued", repo: "maple-workshop", title: "Queued Leaf", structured: true, unresolved_blocker_ids: ["H1"] },
  ];
  const tasks = [
    makeTask("W1", "working", "building"),
    makeTask("P1", "paused", "ci running"),
    makeTask("R1", "unknown", "checks green: PR ready", "https://github.com/FlitCatz/maple-workshop/pull/10", "done [at=1]: PR ready"),
  ];
  const theme = { blocked: "#c93c2c", working: "#9a6700", ansi3: "#8f5d00", accent: "#1f62d0" };
  const expectedLightOrange = "#b25216";
  const multi = await board({
    theme,
    snapshot: { schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks, backlog: { records } },
  });
  assert.equal(multi.view.cards.find((c) => c.id === "W1").column, "working");
  assert.equal(multi.text("blocks-W1"), "★ Blocks 4 →");

  assert.equal(multi.view.cards.find((c) => c.id === "P1").column, "paused");
  assert.equal(multi.text("waits-P1"), "← Waits on Working Blocker");
  assert.equal(multi.text("blocks-P1"), "★ Blocks 3 →");

  assert.equal(multi.view.cards.find((c) => c.id === "R1").column, "review");
  assert.equal(multi.text("waits-R1"), "← Waits on Paused Step");
  assert.equal(multi.text("blocks-R1"), "★ Blocks 2 →");

  assert.equal(multi.view.cards.find((c) => c.id === "H1").column, "held");
  assert.equal(multi.text("waits-H1"), "← Waits on Review Step");
  assert.equal(multi.text("blocks-H1"), "★ Blocks 1 →");

  assert.equal(multi.view.cards.find((c) => c.id === "Q1").column, "queued");
  assert.equal(multi.text("waits-Q1"), "← Waits on Held Step");

  // Waiting is shown only by the ← Waits on badge (no inline expandable "Waiting on" row).
  // Its badge uses a 50/50 orange mix of the theme's blocked (Held) and working colors, keeping accent border on selection.
  assert.ok(!multi.ids.includes("wait-Q1"));
  assert.ok(!multi.ids.includes("wait-H1"));
  const badgeCall = (view, id, fn) => view.items.find((x) => x.id === id)?.calls.findLast((c) => c[0] === fn)?.[1];
  assert.equal(badgeCall(multi, "waits-Q1", "border_color"), expectedLightOrange);
  assert.equal(badgeCall(multi, "waits-Q1", "bg"), `${expectedLightOrange}18`);
  assert.equal(badgeCall(multi, "waits-Q1", "text_color"), expectedLightOrange);
  assert.equal(multi.view.inspectorOpen, false);
  multi.click("waits-Q1");
  assert.equal(multi.view.inspectorOpen, true);
  assert.equal(badgeCall(multi, "waits-Q1", "border_color"), theme.accent);
  assert.equal(badgeCall(multi, "waits-Q1", "text_color"), expectedLightOrange);

  const darkTheme = { blocked: "#e06c75", working: "#e5c07b", ansi3: "#e5c07b", accent: "#61afef" };
  const expectedDarkOrange = "#e39678";
  const darkMulti = await board({
    theme: darkTheme,
    snapshot: { schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks, backlog: { records } },
  });
  assert.equal(badgeCall(darkMulti, "waits-Q1", "border_color"), expectedDarkOrange);
  assert.equal(badgeCall(darkMulti, "waits-Q1", "bg"), `${expectedDarkOrange}18`);
  assert.equal(badgeCall(darkMulti, "waits-Q1", "text_color"), expectedDarkOrange);
});

test("clicking a badge or toolbar toggle opens the Dependency Inspector, highlights upstream/selected/downstream, dims unrelated cards only while selected, and clears on Escape or Close", async () => {
  const records = [
    { id: "K2", state: "in_flight", repo: "maple-workshop", title: "K2 Root Blocker", structured: true, unresolved_blocker_ids: [] },
    { id: "K3", state: "queued", hold_kind: "captain", hold_bucket: "blocked", hold_reason: "Wait for K2 | A: Proceed | B: Hold", repo: "maple-workshop", title: "K3 Held Step", structured: true, unresolved_blocker_ids: ["K2"] },
    { id: "K4", state: "queued", repo: "orchard-atlas", title: "K4 Cross-Project Join", structured: true, unresolved_blocker_ids: ["K3"] },
    { id: "K6", state: "queued", repo: "orchard-atlas", title: "K6 Downstream Leaf", structured: true, unresolved_blocker_ids: ["K4"] },
    { id: "U1", state: "queued", repo: "maple-workshop", title: "U1 Unrelated Task", structured: true, unresolved_blocker_ids: [] },
  ];
  const tasks = [
    {
      id: "K2", kind: "ship", project: `${HOME}/projects/maple-workshop`, branch: "fm/K2", harness: "codex", backend: "hc",
      mode: "no-mistakes", yolo: false, spawn_gen: "s1", remote: "origin", secondmate_projects: [],
      paths: { home: HOME, meta: "", status_log: "", worktree: { path: "", present: false }, report: { path: "", present: false } },
      current_state: { state: "working", source: "pane", detail: "building", raw: "building", observed_at: "2026-11-13T03:46:13Z", freshness: "fresh" },
      endpoint: { target: null, exists: false, agent_alive: "not_checked", status: "absent", observed_at: "2026-11-13T03:46:13Z", freshness: "fresh" },
      pr: { url: null, source: "absent", head: null },
      hints: { pending_decision: false, blocked_event: false, open_decisions: [], scout_report_present: false, last_event_text: "working [at=1]: building" },
      actions: { watch: "", steer: "", return_channel_note: null },
      backlog: { id: "K2", state: "in_flight", kind: "ship", repo: "maple-workshop", title: "K2 Root Blocker" },
    },
  ];
  const b = await board({
    snapshot: { schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks, backlog: { records } },
  });
  b.view.size = { width: 1280, height: 800 };
  b.redraw();

  // Hovering a chain card highlights upstream, selected, and downstream by role/color without adding pills or dimming unrelated cards.
  b.hover("card-K3", true);
  assert.equal(b.view.highlight.roles.get("K2"), "upstream");
  assert.equal(b.view.highlight.roles.get("K3"), "selected");
  assert.equal(b.view.highlight.roles.get("K4"), "downstream");
  assert.equal(b.view.highlight.roles.get("K6"), "downstream");
  assert.ok(!b.ids.includes("hl-K3"), "hover must not insert role pills");
  assert.equal(b.view.highlight.dimmedIds.size, 0);
  const u1HoverCalls = b.items.find((x) => x.id === "card-U1").calls;
  assert.ok(!u1HoverCalls.some((c) => c[0] === "opacity" && c[1] === 0.35), "hover alone must not dim unrelated cards");
  b.hover("card-K3", false);
  assert.equal(b.view.highlight.roles.size, 0);

  // Clicking a badge opens the Dependency Inspector in the wide split and dims unrelated cards.
  // Escape travels the keyboard's focus path, so picking a chain moves the keyboard onto the Board.
  assert.ok(!b.focusedOn("root"));
  b.click("blocks-K3");
  assert.ok(b.focusedOn("root"), "a badge click moves the keyboard onto the Board");
  assert.ok(b.ids.includes("inspector-wrap"));
  assert.ok(b.ids.includes("dep-inspector"));
  assert.ok(!b.ids.includes("dep-inspector-compact"));
  assert.equal(b.text("hl-K2"), "Upstream");
  assert.equal(b.text("hl-K3"), "Selected");
  assert.equal(b.text("hl-K4"), "Downstream");
  assert.ok(b.view.highlight.dimmedIds.has("U1"));
  const u1SelectedCalls = b.items.find((x) => x.id === "card-U1").calls;
  assert.ok(u1SelectedCalls.some((c) => c[0] === "opacity" && c[1] === 0.35), "selected chain must dim unrelated cards");

  // Clicking a node in the Dependency Inspector focuses and scrolls to that card, showing its
  // folded card and collapsed column open without changing the saved folds.
  b.view.folded.add("card:K4");
  b.view.collapsed.add("queued");
  b.redraw();
  assert.ok(!b.ids.includes("tag-K4"));
  assert.ok(!b.ids.includes("list-queued"));
  b.focused.length = 0;
  b.click("dep-node-K4");
  assert.ok(b.focusedOn("root"), "an inspector node click moves the keyboard onto the Board");
  assert.equal(b.view.selectedCardId, "K4");
  assert.ok(b.ids.includes("tag-K4"));
  assert.ok(b.ids.includes("list-queued"));
  assert.ok(b.view.folded.has("card:K4"));
  assert.ok(b.view.collapsed.has("queued"));
  // Queued draws K4, K6, U1 in backlog order, so K4 is the column list's first item.
  assert.deepEqual(b.scrollsOn("list-queued"), [0]);
  assert.equal(b.text("hl-K2"), "Upstream");
  assert.equal(b.text("hl-K3"), "Upstream");
  assert.equal(b.text("hl-K4"), "Selected");
  assert.equal(b.text("hl-K6"), "Downstream");

  // A later, unrelated fold click saves only that fold; folding K4 again drops the temporary reveal.
  b.click("fold-card:K6");
  assert.ok(b.view.folded.has("card:K6"));
  assert.ok(b.view.folded.has("card:K4"));
  assert.ok(b.ids.includes("tag-K4"));
  b.click("fold-card:K4");
  assert.ok(!b.ids.includes("tag-K4"));
  assert.ok(b.view.folded.has("card:K4"));
  b.click("fold-card:K6");

  // On a narrow board (< STACK_BELOW_PX = 720), the compact chain card is pinned at the top of board instead of the split.
  b.view.size = { width: 520, height: 800 };
  b.view.splitWasOpen = false;
  b.view.rightSplitWidth = 0;
  b.redraw();
  assert.ok(b.ids.includes("dep-inspector-compact"));
  assert.ok(!b.ids.includes("inspector-wrap"));
  assert.ok(b.ids.indexOf("dep-inspector-compact") < b.ids.indexOf("col-held"));
  // The compact card sits above the scrolling board, not inside it, so it stays pinned and a
  // node click scrolls the board to the position of the card's column among the drawn columns.
  assert.ok(b.ids.indexOf("dep-inspector-compact") < b.ids.indexOf("board"));
  // A long chain scrolls inside the compact card instead of pushing the board out of a short pane.
  const levelCalls = b.items.find((x) => x.id === "dep-inspector-levels").calls;
  const cap = levelCalls.find((c) => c[0] === "max_h")?.[1];
  assert.ok(cap > 0 && cap < b.view.size.height, `compact chain height cap ${cap}`);
  assert.ok(levelCalls.some((c) => c[0] === "overflow_y_scroll"));
  b.scrolled.length = 0;
  b.click("dep-node-K6");
  assert.equal(b.text("hl-K6"), "Selected");
  assert.ok(b.ids.includes("dep-inspector-compact"));
  const drawnColumns = b.ids.filter((id) => id.startsWith("col-"));
  assert.equal(drawnColumns.indexOf("col-queued"), 1);
  assert.deepEqual(b.scrollsOn("board"), [drawnColumns.indexOf("col-queued")]);

  // Escape clears the selection and closes the inspector; the keyboard is on root, where its handler sits.
  assert.ok(b.focusedOn("root"));
  b.keyDown("root", "escape");
  assert.equal(b.view.selectedCardId, null);
  assert.equal(b.view.inspectorOpen, false);
  assert.ok(!b.ids.includes("dep-inspector-compact"));
  assert.equal(b.view.highlight.dimmedIds.size, 0);

  // Toolbar toggle opens and Close button closes it.
  b.view.size = { width: 1280, height: 800 };
  b.redraw();
  b.focused.length = 0;
  b.click("dep-inspector-toggle");
  assert.ok(b.focusedOn("root"), "the toolbar toggle moves the keyboard onto the Board");
  assert.equal(b.view.inspectorOpen, true);
  assert.ok(b.ids.includes("dep-inspector"));
  b.click("dep-inspector-close");
  assert.equal(b.view.inspectorOpen, false);
  assert.equal(b.view.selectedCardId, null);
  assert.ok(!b.ids.includes("dep-inspector"));

  // A node whose card the active search hides clears the search, so the card is drawn and scrolled to.
  b.view.query = "K3 Held";
  b.redraw();
  assert.ok(!b.ids.includes("card-K6"));
  b.click("blocks-K3");
  b.scrolled.length = 0;
  b.click("dep-node-K6");
  assert.equal(b.view.query, "");
  assert.ok(b.ids.includes("card-K6"));
  assert.equal(b.text("hl-K6"), "Selected");
  // K6 is the second card drawn in Queued (K4, K6, U1).
  assert.deepEqual(b.scrollsOn("list-queued"), [1]);

  // Opening a Files viewer takes the inspector's split slot, so it ends the chain
  // selection: nothing stays dimmed, the toolbar offers to open the inspector, and closing the
  // viewer does not bring the inspector back.
  assert.ok(b.view.highlight.dimmedIds.has("U1"));
  const viewer = b.view.viewer;
  viewer.target = (path) => { viewer.root = path; };
  viewer.render = () => null;
  Object.getPrototypeOf(b.view).openView.call(b.view, "maple-workshop", { path: `${HOME}/projects/maple-workshop`, title: "local copy" }, { notify() {} });
  b.redraw();
  assert.equal(b.view.selectedCardId, null);
  assert.equal(b.view.highlight.dimmedIds.size, 0);
  assert.ok(!b.ids.includes("hl-K6"));
  assert.ok(b.items.find((x) => x.id === "dep-inspector-toggle").calls.some((c) => c[0] === "tooltip" && c[1] === "Open Dependency Inspector"));
  viewer.root = null;
  b.redraw();
  assert.ok(!b.ids.includes("dep-inspector"));
  assert.ok(!b.ids.includes("inspector-wrap"));
});

test("the Inspector toggle shows the no-chains message on wide and narrow boards alike", async () => {
  const records = [
    { id: "S1", state: "queued", repo: "maple-workshop", title: "S1 Standalone", structured: true, unresolved_blocker_ids: [] },
  ];
  const b = await board({ snapshot: { schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks: [], backlog: { records } } });
  const message = "No active task dependencies in the current backlog snapshot.";
  for (const width of [1280, 520]) {
    b.view.size = { width, height: 800 };
    b.view.splitWasOpen = false;
    b.view.rightSplitWidth = 0;
    b.redraw();
    b.click("dep-inspector-toggle");
    const panel = width < 720 ? "dep-inspector-compact" : "dep-inspector";
    assert.ok(b.text(panel)?.includes(message), `${panel} at ${width}px`);
    b.click("dep-inspector-close");
    assert.ok(!b.ids.includes(panel));
  }
});

test("the inspector opens in the split only when the Board half beside it stays unstacked", async () => {
  const records = [
    { id: "A1", state: "queued", repo: "maple-workshop", title: "A1 Root", structured: true, unresolved_blocker_ids: [] },
    { id: "A2", state: "queued", repo: "maple-workshop", title: "A2 Waits", structured: true, unresolved_blocker_ids: ["A1"] },
  ];
  const b = await board({ snapshot: { schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks: [], backlog: { records } } });
  const STACK_BELOW = 720; // the README's narrow-board threshold
  // The width the split's right panel opens at, read from the drawn panel that holds the inspector
  // in the opening frame (this stand-in never measures the two halves, as Herdr would next).
  const panelWidth = () => {
    b.view.splitWasOpen = false;
    const find = (kid) => {
      if (!kid || typeof kid !== "object") return null;
      if (kid.node.kids.some((k) => k?.node?.id === "inspector-wrap")) return kid.node;
      for (const k of kid.node.kids) { const hit = find(k); if (hit) return hit; }
      return null;
    };
    return find(b.view.render({ notify() {} }))?.calls.find((c) => c[0] === "size")?.[1];
  };
  // 767px is where the split once drew ~40px-wide unstacked columns beside the inspector.
  for (const width of [767, 900, 1000, 1080, 1100, 1280, 1600]) {
    b.view.size = { width, height: 800 };
    b.view.splitWasOpen = false;
    b.view.rightSplitWidth = 0;
    b.redraw();
    b.click("dep-inspector-toggle");
    if (b.ids.includes("inspector-wrap")) {
      assert.ok(!b.ids.includes("dep-inspector-compact"));
      assert.ok(width - panelWidth() >= STACK_BELOW, `split at ${width}px leaves the Board ${width - panelWidth()}px`);
    } else {
      assert.ok(b.ids.includes("dep-inspector-compact"), `no inspector drawn at ${width}px`);
      assert.ok(!b.items.find((x) => x.id === "board").calls.some((c) => c[0] === "track_scroll"), `compact board at ${width}px keeps its columns side by side`);
    }
    if (width === 767) assert.ok(b.ids.includes("dep-inspector-compact"), "767px uses the compact card");
    if (width >= 1280) assert.ok(b.ids.includes("inspector-wrap"), `${width}px uses the split`);
    b.click("dep-inspector-close");
  }

  // Dragging the divider keeps the split; the Board half stacks once it measures below the threshold.
  b.view.size = { width: 1280, height: 800 };
  b.view.splitWasOpen = false;
  b.view.rightSplitWidth = 0;
  b.redraw();
  b.click("dep-inspector-toggle");
  b.view.size = { width: 600, height: 800 };
  b.view.rightSplitWidth = 680;
  b.redraw();
  assert.ok(b.ids.includes("inspector-wrap"));
  assert.ok(!b.ids.includes("dep-inspector-compact"));
  assert.ok(b.items.find((x) => x.id === "board").calls.some((c) => c[0] === "track_scroll"), "the dragged-narrow Board half stacks");
});

test("an inspector node for a blocker that is not on the board gets a neutral tag", async () => {
  const records = [
    { id: "X1", state: "queued", repo: "maple-workshop", title: "X1 Waits on ghost", structured: true, unresolved_blocker_ids: ["ghost-task"] },
  ];
  const b = await board({ snapshot: { schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks: [], backlog: { records } } });
  b.view.size = { width: 1280, height: 800 };
  b.redraw();
  b.click("waits-X1");
  assert.equal(b.text("dep-tag-ghost-task"), "unknown");
  assert.equal(b.text("dep-tag-X1"), b.text("tag-X1"));
  assert.notEqual(b.text("dep-tag-ghost-task"), b.text("tag-X1"));
});

test("Chains view toggle persists across reloads while Kanban stays the default", async () => {
  const store = memoryStore();
  const b1 = await board({ store });
  assert.equal(b1.view.viewMode, "kanban");
  assert.ok(b1.ids.includes("view-mode-toggle"));
  assert.equal(b1.text("view-mode-kanban"), "Kanban");
  assert.equal(b1.text("view-mode-chains"), "Chains (2)");
  assert.ok(b1.ids.includes("board"));
  assert.ok(!b1.ids.includes("chains-board"));

  // Switching to Chains remembers the choice in localStorage and hides Kanban columns.
  b1.click("view-mode-chains");
  assert.equal(b1.view.viewMode, "chains");
  assert.ok(b1.ids.includes("chains-board"));
  assert.ok(!b1.ids.includes("board"));
  assert.ok(!b1.ids.includes("dep-inspector-toggle"));

  const b2 = await board({ store });
  assert.equal(b2.view.viewMode, "chains");
  assert.ok(b2.ids.includes("chains-board"));

  // Switching back to Kanban persists too.
  b2.click("view-mode-kanban");
  assert.equal(b2.view.viewMode, "kanban");
  const b3 = await board({ store });
  assert.equal(b3.view.viewMode, "kanban");
  assert.ok(b3.ids.includes("board"));
});

test("Chains view groups components, orders lanes by most blocking / deepest first, and lays out spine and branch tracks", async () => {
  const store = memoryStore();
  const b = await board({ store });
  b.view.size = { width: 1280, height: 800 };
  b.click("view-mode-chains");

  // Always-visible static legend renders at the top of Chains view.
  assert.ok(b.ids.includes("chain-legend"));
  assert.ok(b.text("chain-legend").includes("upstream"));
  assert.ok(b.text("chain-legend").includes("selected"));
  assert.ok(b.text("chain-legend").includes("downstream"));
  assert.ok(b.text("chain-legend").includes("cross-project"));

  // Two connected components from the extended fixture:
  // chain-1: maple-theme-tokens (blocks 4, depth 4) with branch orchard-theme-sync
  // chain-2: orchard-map-labels (blocks 1, depth 2)
  const lanes = b.ids.filter((id) => id.startsWith("chain-lane-"));
  assert.deepEqual(lanes, ["chain-lane-chain-1", "chain-lane-chain-2"]);
  assert.ok(b.text("head-chain-chain-1").includes("CHAIN 1"));
  assert.ok(b.text("head-chain-chain-1").includes("CRITICAL PATH"));
  assert.ok(b.text("head-chain-chain-1").includes("CROSS-PROJECT"));
  assert.ok(b.text("head-chain-chain-1").includes("maple-theme-tokens → maple-release-bundle"));
  assert.ok(b.text("head-chain-chain-2").includes("CHAIN 2"));
  assert.ok(b.text("head-chain-chain-2").includes("orchard-map-labels → orchard-label-polish"));

  // Longest path spine runs left-to-right with positioned line + SVG arrowhead connectors; side branch sits on row 1.
  const spineItems = b.items.find((x) => x.id === "chain-spine-chain-1");
  assert.ok(spineItems, "main spine track drawn");
  assert.ok(b.ids.includes("chain-edge-maple-theme-tokens-maple-card-layout-line"));
  assert.ok(b.ids.includes("chain-edge-maple-theme-tokens-maple-card-layout-head"));
  assert.ok(b.ids.includes("chain-edge-maple-theme-tokens-orchard-theme-sync-corner-tr"));
  assert.ok(b.ids.includes("chain-edge-maple-theme-tokens-orchard-theme-sync-corner-bl"));
  const spineOrder = ["chain-node-maple-theme-tokens", "chain-node-maple-card-layout", "chain-node-maple-panel-polish", "chain-node-maple-release-bundle"]
    .map((id) => b.ids.indexOf(id));
  assert.ok(spineOrder.every((idx, i) => idx >= 0 && (i === 0 || idx > spineOrder[i - 1])), `spine order: ${spineOrder}`);

  assert.ok(b.ids.includes("chain-branches-chain-1"), "side branch rendered on second track");
  const branchText = b.text("chain-branches-chain-1");
  assert.ok(branchText.includes("SIDE BRANCH"));
  assert.ok(branchText.includes("forks from theme-tokens"));
  assert.ok(branchText.includes("Sync map colors with tokens"));
  assert.ok(b.ids.indexOf("chain-branches-chain-1") > b.ids.indexOf("chain-spine-chain-1"));

  // Each node shows project, priority, status, and PR link when present.
  assert.equal(b.text("cnode-tag-maple-theme-tokens"), b.view.tags.get("maple-workshop"));
  assert.equal(b.text("cnode-prio-maple-theme-tokens"), "P0");
  assert.equal(b.text("cnode-status-maple-theme-tokens"), "working");
  assert.equal(b.text("cnode-pr-maple-theme-tokens"), "maple-workshop#42");
  assert.equal(b.text("cnode-status-maple-card-layout"), "waiting");

  // chainSpineLayout unit check: longest path beats shorter branch, and ties break cleanly.
  const { cardsFrom, dependencyGraph, chainSpineLayout } = b;
  const customCards = cardsFrom({
    backlog: {
      records: [
        { id: "R0", state: "in_flight", repo: "maple-workshop", title: "Root", structured: true, unresolved_blocker_ids: [] },
        { id: "B1", state: "queued", repo: "maple-workshop", title: "Short branch", structured: true, unresolved_blocker_ids: ["R0"] },
        { id: "L1", state: "queued", repo: "maple-workshop", title: "Long 1", structured: true, unresolved_blocker_ids: ["R0"] },
        { id: "L2", state: "queued", repo: "maple-workshop", title: "Long 2", structured: true, unresolved_blocker_ids: ["L1"] },
        { id: "L3", state: "queued", repo: "maple-workshop", title: "Long 3", structured: true, unresolved_blocker_ids: ["L2"] },
      ],
    },
  });
  const g = dependencyGraph(customCards);
  const layout = chainSpineLayout(g.components[0], g.nodes);
  assert.deepEqual(Array.from(layout.spine, (n) => n.id), ["R0", "L1", "L2", "L3"]);
  // Each level lists its spine node first, then the side branches at that level.
  assert.deepEqual(Array.from(layout.steps, (st) => Array.from(st.nodes, (n) => n.id)), [["R0"], ["L1", "B1"], ["L2"], ["L3"]]);
});

test("Chains view puts the most-blocking chain first while the Kanban Inspector keeps largest-chain-first order", async () => {
  // Join chain: four roots each block J (5 tasks, each root blocks 1).
  // Line chain: X0 -> X1 -> X2 (3 tasks, X0 blocks 2, deeper).
  const records = [
    { id: "R1", state: "queued", repo: "orchard-atlas", title: "Join root 1", structured: true, unresolved_blocker_ids: [] },
    { id: "R2", state: "queued", repo: "orchard-atlas", title: "Join root 2", structured: true, unresolved_blocker_ids: [] },
    { id: "R3", state: "queued", repo: "orchard-atlas", title: "Join root 3", structured: true, unresolved_blocker_ids: [] },
    { id: "R4", state: "queued", repo: "orchard-atlas", title: "Join root 4", structured: true, unresolved_blocker_ids: [] },
    { id: "J", state: "queued", repo: "orchard-atlas", title: "Join", structured: true, unresolved_blocker_ids: ["R1", "R2", "R3", "R4"] },
    { id: "X0", state: "queued", repo: "maple-workshop", title: "Line 0", structured: true, unresolved_blocker_ids: [] },
    { id: "X1", state: "queued", repo: "maple-workshop", title: "Line 1", structured: true, unresolved_blocker_ids: ["X0"] },
    { id: "X2", state: "queued", repo: "maple-workshop", title: "Line 2", structured: true, unresolved_blocker_ids: ["X1"] },
  ];
  const snapshot = { schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks: [], backlog: { records } };

  const chains = await board({ ui: { viewMode: "chains" }, snapshot });
  chains.view.size = { width: 1280, height: 800 };
  chains.redraw();
  const heads = chains.ids.filter((id) => id.startsWith("head-chain-"));
  assert.equal(heads.length, 2);
  assert.ok(chains.text(heads[0]).includes("CHAIN 1") && chains.text(heads[0]).includes("X0"), chains.text(heads[0]));
  assert.ok(chains.text(heads[1]).includes("CHAIN 2") && chains.text(heads[1]).includes("R1"), chains.text(heads[1]));

  const kanban = await board({ snapshot });
  kanban.view.size = { width: 1280, height: 800 };
  kanban.redraw();
  kanban.click("dep-inspector-toggle");
  assert.equal(kanban.view.inspectorOpen, true);
  assert.ok(kanban.view.highlight.selectedComponent.nodeIds.includes("J"), "Inspector opens the largest chain by default");
});

test("Chains spine edges light up only along the focused task's upstream and downstream path", async () => {
  // Spine A -> B -> C -> D; side task X waits on A only.
  const records = [
    { id: "A", state: "queued", repo: "maple-workshop", title: "Step A", structured: true, unresolved_blocker_ids: [] },
    { id: "B", state: "queued", repo: "maple-workshop", title: "Step B", structured: true, unresolved_blocker_ids: ["A"] },
    { id: "C", state: "queued", repo: "maple-workshop", title: "Step C", structured: true, unresolved_blocker_ids: ["B"] },
    { id: "D", state: "queued", repo: "maple-workshop", title: "Step D", structured: true, unresolved_blocker_ids: ["C"] },
    { id: "X", state: "queued", repo: "maple-workshop", title: "Side X", structured: true, unresolved_blocker_ids: ["A"] },
  ];
  const theme = {
    dim: "#777777",
    working: "#e5c07b",
    accent: "#61afef",
    ansi6: "#56b6c2",
    border: "#3a404b",
    muted: "#9aa1ad",
  };
  const b = await board({ theme, ui: { viewMode: "chains" }, snapshot: { schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks: [], backlog: { records } } });
  b.view.size = { width: 1280, height: 800 };
  const lineStyle = (edge) => {
    const el = b.items.find((x) => x.id === `chain-edge-${edge}-line`);
    return {
      color: el.calls.findLast((c) => c[0] === "border_color")?.[1],
      opacity: el.calls.findLast((c) => c[0] === "opacity")?.[1] ?? 1,
    };
  };

  b.redraw();
  assert.deepEqual(["A-B", "B-C", "C-D"].map(lineStyle), [
    { color: theme.dim, opacity: 1 },
    { color: theme.dim, opacity: 1 },
    { color: theme.dim, opacity: 1 },
  ]);

  b.click("chain-node-X");
  assert.equal(b.view.selectedCardId, "X");
  assert.deepEqual(lineStyle("A-X"), { color: theme.working, opacity: 1 }, "A -> X is on X's upstream path");
  assert.deepEqual(["A-B", "B-C", "C-D"].map(lineStyle), [
    { color: theme.dim, opacity: 0.4 },
    { color: theme.dim, opacity: 0.4 },
    { color: theme.dim, opacity: 0.4 },
  ], "off-path spine edges dim when X is selected");

  b.click("chain-node-X");
  b.click("chain-node-C");
  assert.deepEqual(lineStyle("A-B"), { color: theme.working, opacity: 1 });
  assert.deepEqual(lineStyle("B-C"), { color: theme.working, opacity: 1 });
  assert.deepEqual(lineStyle("C-D"), { color: theme.ansi6, opacity: 1 });
  assert.deepEqual(lineStyle("A-X"), { color: theme.dim, opacity: 0.4 });
});

test("Chains search steps through matches in the order each layout draws them", async () => {
  // Spine R0 -> L1 -> L2; side task B1 waits on R0.
  const records = [
    { id: "R0", state: "queued", repo: "maple-workshop", title: "Pathfind root", structured: true, unresolved_blocker_ids: [] },
    { id: "L1", state: "queued", repo: "maple-workshop", title: "Pathfind long 1", structured: true, unresolved_blocker_ids: ["R0"] },
    { id: "L2", state: "queued", repo: "maple-workshop", title: "Pathfind long 2", structured: true, unresolved_blocker_ids: ["L1"] },
    { id: "B1", state: "queued", repo: "maple-workshop", title: "Pathfind branch", structured: true, unresolved_blocker_ids: ["R0"] },
  ];
  const b = await board({ ui: { viewMode: "chains" }, snapshot: { schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks: [], backlog: { records } } });
  const drawnNodes = () => b.ids.filter((id) => id.startsWith("chain-node-")).map((id) => id.slice("chain-node-".length));
  b.view.search.set_value("pathfind");
  b.click("search-find");

  b.view.size = { width: 1280, height: 800 };
  b.redraw();
  assert.deepEqual(Array.from(b.view.matchIds()), ["R0", "L1", "L2", "B1"], "wide: spine track, then the side-branch track");
  assert.deepEqual(Array.from(b.view.matchIds()), drawnNodes());

  b.view.size = { width: 520, height: 800 };
  b.redraw();
  assert.ok(b.ids.includes("chain-stepper-chain-1"));
  assert.deepEqual(Array.from(b.view.matchIds()), ["R0", "L1", "B1", "L2"], "narrow: step by step, top to bottom");
  assert.deepEqual(Array.from(b.view.matchIds()), drawnNodes());
});

test("Chains view supports folding lanes, highlighting & opening card detail, vertical stepper <720px, Independent drawer, and search", async () => {
  const store = memoryStore();
  const theme = {
    accent: "#61afef",
    working: "#e5c07b",
    ansi6: "#56b6c2",
    border: "#3a404b",
    dim: "#6b7280",
    selected: "#323844",
    background: "#1e2127",
  };
  const b = await board({ store, theme });
  const borderColorOf = (id) => b.items.find((x) => x.id === id)?.calls.findLast((c) => c[0] === "border_color")?.[1];
  b.view.size = { width: 1280, height: 800 };
  b.click("view-mode-chains");

  // Independent drawer is collapsed by default and excludes done tasks (orchard-seed-data) and chain tasks.
  assert.ok(b.ids.includes("independent-drawer"));
  assert.ok(!b.ids.includes("independent-list"));
  assert.ok(!b.ids.includes("card-orchard-seed-data"));

  // Expanding Independent drawer shows unfinished independent cards using full Kanban card detail (including Held decisions).
  b.click("head-independent");
  assert.ok(b.ids.includes("independent-list"));
  assert.ok(b.ids.includes("card-maple-icon-set"));
  assert.ok(b.ids.includes("card-maple-preview-screen"));
  assert.ok(!b.ids.includes("card-orchard-seed-data"));
  assert.ok(!b.ids.includes("card-maple-theme-tokens"), "chain tasks stay out of Independent drawer");
  b.click("opt-card:maple-icon-set-A");
  assert.deepEqual(b.drafts, ["[Board answer] maple-icon-set: A (Rounded)"]);
  b.click("head-independent");
  assert.ok(!b.ids.includes("independent-list"));

  // Clicking a node highlights upstream & downstream by color only and opens the same Kanban card detail.
  b.click("chain-node-maple-card-layout");
  assert.equal(b.view.selectedCardId, "maple-card-layout");
  assert.equal(borderColorOf("chain-node-maple-theme-tokens"), theme.working);
  assert.equal(borderColorOf("chain-node-maple-card-layout"), theme.accent);
  assert.equal(borderColorOf("chain-node-maple-panel-polish"), theme.ansi6);
  assert.equal(borderColorOf("chain-node-maple-release-bundle"), theme.ansi6);
  assert.ok(b.ids.includes("chain-detail"));
  assert.ok(b.ids.includes("card-maple-card-layout"));
  assert.ok(b.ids.includes("blocks-maple-card-layout"));

  // Hovering a node in another lane keeps the selected chain bright and dims the other lane.
  const nodeDimmed = (id) => b.items.find((x) => x.id === id).calls.some((c) => c[0] === "opacity" && c[1] === 0.45);
  b.hover("chain-node-orchard-map-labels", true);
  assert.ok(!nodeDimmed("chain-node-maple-card-layout"), "selected node stays bright while hovering another lane");
  assert.ok(!nodeDimmed("chain-node-maple-theme-tokens"));
  assert.ok(nodeDimmed("chain-node-orchard-map-labels"), "nodes outside the selected chain stay dimmed");
  b.hover("chain-node-orchard-map-labels", false);

  b.keyDown("root", "escape");
  assert.equal(b.view.selectedCardId, null);
  assert.ok(!b.ids.includes("chain-detail"));

  // Clicking a lane header folds it and persists the fold.
  b.click("head-chain-chain-1");
  assert.ok(!b.ids.includes("chain-spine-chain-1"));
  assert.ok(b.ids.includes("chain-spine-chain-2"));

  // Search filtering applies in Chains view: hides non-matching lanes, opens matching folded lanes, and steps matches.
  b.view.search.set_value("maple-panel-polish");
  b.click("search-find");
  assert.ok(b.ids.includes("chain-lane-chain-1"));
  assert.ok(b.ids.includes("chain-spine-chain-1"), "search reveals matching folded lane");
  assert.ok(!b.ids.includes("chain-lane-chain-2"), "non-matching lane is hidden during search");
  assert.ok(!b.ids.includes("independent-drawer"), "empty independent matches stay hidden during search");
  assert.equal(b.view.currentMatch, "maple-panel-polish");

  // Search matching an independent task hides chain lanes and auto-opens Independent drawer with only matching cards.
  b.view.search.set_value("Choose button labels");
  b.click("search-find");
  assert.ok(!b.ids.includes("chain-lane-chain-1"));
  assert.ok(b.ids.includes("independent-list"));
  assert.ok(b.ids.includes("card-maple-button-labels"));
  assert.ok(!b.ids.includes("card-maple-icon-set"));
  b.keyDown("kanban-search", "escape");
  assert.equal(b.view.query, "");

  // Unfold chain-1 again and verify narrow width (< 720px) switches lanes to a vertical stepper.
  b.click("head-chain-chain-1");
  b.view.size = { width: 520, height: 800 };
  b.redraw();
  assert.ok(b.ids.includes("chain-stepper-chain-1"));
  assert.ok(!b.ids.includes("chain-spine-chain-1"));
  assert.ok(b.ids.includes("chain-step-chain-1-0"));
  assert.ok(b.ids.includes("chain-step-chain-1-1"));
});

test("refresh bounds exec timeouts, clears loading after deadline, ignores stale results, and refreshes on click", async () => {
  const source = (await readFile(new URL("mods/fm-board/main.js", root), "utf8"))
    .replace(/^import .*;$/gm, "").replace("export default class FmBoard", "class FmBoard");
  const execCalls = [];
  const timers = [];
  const spawned = [];
  let snapshotImpl;
  let enrichmentTimesOut = false;
  let receiptsImpl = async () => ({ code: 0, stdout: JSON.stringify({ pending: [] }), stderr: "" });
  const cx = {
    notify() {},
    stop_propagation() {},
    spawn(fn) {
      const p = fn(cx);
      spawned.push(p);
      return p;
    },
    timer: {
      every() {},
      after(ms, fn) {
        const entry = { ms, fn, cancelled: false };
        timers.push(entry);
        return { cancel() { entry.cancelled = true; }, is_done: () => entry.cancelled };
      },
    },
    focus_handle() { return { focus() {}, is_focused: () => false, release: () => true }; },
  };
  const input = () => ({ on() {}, value: () => "", set_value() {} });
  const theme = new Proxy({}, { get: () => "#808080" });
  const scope = {
    View: class {}, div: element, svg: element, v_flex: element, h_flex: element, Input: { new: element },
    h_resizable: element, resizable_panel: element, Popover: { new: (popId) => element().popover_id(popId) }, InputState: { new: input },
    ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    FolderViewer: class { constructor() { this.root = null; } close() { this.root = null; } },
    props: () => ({ home: HOME, collapsed: [] }), checking: () => false,
    theme: () => theme, settings: () => ({ font_size: 14 }), terminals: () => [], focused: () => null, run() {}, layout: () => null, layoutOptions: () => ({}),
    localStorage: { getItem: () => null, setItem() {} },
    readTextFile: async (file) => {
      if (file === `${HOME}/data/projects.md`) return "- maple-workshop - Fictional project.\n";
      if (file === `${HOME}/state/.watch.lock/pid`) return "12345\n";
      throw new Error(`no such file: ${file}`);
    },
    exec: async (cmd, args, opts) => {
      execCalls.push({ cmd, args, opts });
      if (cmd === "/usr/bin/env" && args[1]?.endsWith("fm-fleet-snapshot.sh")) return snapshotImpl();
      if (cmd === "/usr/bin/env" && args[1]?.endsWith("fm-inbox.sh")) {
        if (args[2] === "ready") return { code: 0, stdout: JSON.stringify({ can_receive: true }), stderr: "" };
        if (args[2] === "receipts") return receiptsImpl();
        return { code: 0, stdout: "{}", stderr: "" };
      }
      if (cmd === "hc" && args[0] === "get" && enrichmentTimesOut) throw new Error("timed out");
      if (cmd === "ps" && enrichmentTimesOut) throw new Error("timed out");
      if (cmd === "hc" && args[0] === "get") return { code: 0, stdout: JSON.stringify({ labels: {}, status: { state: "idle" } }), stderr: "" };
      if (cmd === "ps") return { code: 0, stdout: "12345 00:10\n", stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    },
    watchFolder: () => new Promise(() => {}),
    pickFolder: async () => null,
  };
  const { FmBoard } = vm.runInNewContext(`${source}\n({ FmBoard })`, scope);
  const makeSnap = (id, generated) => ({
    schema: "fm-fleet-snapshot.v1",
    fm_home: HOME,
    generated,
    tasks: [{ id, backend: "hc", endpoint: { target: "default:t1" }, current_state: { state: "unknown" }, backlog: { state: "in_flight", repo: "maple-workshop", title: `Task ${id}` } }],
    backlog: { records: [] },
  });

  // 1. Initial refresh succeeds and passes timeout options on all exec calls.
  snapshotImpl = async () => ({ code: 0, stdout: JSON.stringify(makeSnap("T1", "2026-11-13T03:00:00Z")), stderr: "" });
  const view = new FmBoard();
  view.init({}, cx);
  await spawned.shift();
  assert.equal(view.loading, false);
  assert.equal(view.error, null);
  assert.deepEqual([...view.cards.map((c) => c.id)], ["T1"]);
  assert.ok(timers[0].cancelled, "deadline timer cancelled on normal completion");
  for (const call of execCalls) {
    assert.ok(typeof call.opts?.timeout === "number" && call.opts.timeout > 0, `missing timeout for ${call.cmd} ${call.args.join(" ")}`);
  }

  let items = drawn(view.render(cx));
  const refreshEl = items.find((x) => x.id === "refresh");
  assert.ok(refreshEl?.click, "Updated footer text is clickable");
  assert.ok(refreshEl.calls.some((c) => c[0] === "tooltip" && /refresh/i.test(c[1])), "Updated has a refresh tooltip");
  assert.ok(items.some((x) => x.text.includes("Receiving")), "Receiving badge remains");

  // 2. Clicking Updated bypasses MIN_GAP_MS immediately, shows in-progress state, and hangs on exec.
  let resolveHung;
  snapshotImpl = () => new Promise((resolve) => { resolveHung = resolve; });
  refreshEl.click({}, cx);
  const hungSpawn = spawned.at(-1);
  assert.equal(view.loading, true);
  items = drawn(view.render(cx));
  assert.ok(items.some((x) => x.id === "refresh" && x.text === "Refreshing…"), "shows in-progress state while refreshing");

  // 3. Deadline fires: clears loading, sets error + Update failed badge, keeps last good board (T1).
  const hungTimer = timers.at(-1);
  assert.equal(hungTimer.cancelled, false);
  hungTimer.fn(cx);
  assert.equal(view.loading, false);
  assert.equal(view.error, "refresh timed out");
  assert.deepEqual([...view.cards.map((c) => c.id)], ["T1"]);
  const failedItems = drawn(view.render(cx));
  const failedText = failedItems.map((x) => x.text).join(" ");
  assert.ok(failedText.includes("refresh timed out"));
  assert.ok(failedText.includes("Update failed"));
  const failedEl = failedItems.find((x) => x.id === "refresh");
  assert.ok(failedEl?.text.includes("Update failed") && failedEl.click, "failed state is clickable");
  assert.ok(failedEl.calls.some((c) => c[0] === "tooltip" && /refresh/i.test(c[1])), "failed state has a refresh tooltip");

  // 4. Clicking the failed state refreshes at once; it succeeds, and late settlement of the abandoned refresh is ignored.
  snapshotImpl = async () => ({ code: 0, stdout: JSON.stringify(makeSnap("T3", "2026-11-13T03:05:00Z")), stderr: "" });
  failedEl.click({}, cx);
  assert.equal(view.loading, true);
  await spawned.at(-1);
  assert.equal(view.loading, false);
  assert.equal(view.error, null);
  assert.deepEqual([...view.cards.map((c) => c.id)], ["T3"]);
  assert.equal(view.generated, "2026-11-13T03:05:00Z");

  // Resolve the abandoned refresh with stale T2 data and flush microtasks.
  resolveHung({ code: 0, stdout: JSON.stringify(makeSnap("T2", "2026-11-13T03:01:00Z")), stderr: "" });
  await hungSpawn;
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual([...view.cards.map((c) => c.id)], ["T3"], "late result must not overwrite newer refresh");
  assert.equal(view.generated, "2026-11-13T03:05:00Z");
  assert.equal(view.error, null);
  assert.equal(view.loading, false);

  // 5. A good snapshot shows even when the inbox stage then hangs past the deadline.
  let resolveReceipts;
  receiptsImpl = () => new Promise((resolve) => { resolveReceipts = resolve; });
  snapshotImpl = async () => ({ code: 0, stdout: JSON.stringify(makeSnap("T4", "2026-11-13T03:10:00Z")), stderr: "" });
  view.refresh(cx, { force: true });
  const inboxSpawn = spawned.at(-1);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual([...view.cards.map((c) => c.id)], ["T4"], "cards update before the inbox stage finishes");
  timers.findLast((x) => x.ms === 15000).fn(cx);
  assert.equal(view.error, "refresh timed out");
  assert.equal(view.loading, false);
  assert.deepEqual([...view.cards.map((c) => c.id)], ["T4"]);
  resolveReceipts({ code: 0, stdout: JSON.stringify({ pending: [] }), stderr: "" });
  await inboxSpawn;

  // 6. Board requests are not bound by the refresh timeouts.
  receiptsImpl = async () => ({ code: 0, stdout: JSON.stringify({ pending: [] }), stderr: "" });
  view.send("Hello", cx);
  await spawned.at(-1);
  await spawned.at(-1);
  const note = execCalls.find((c) => c.args[2] === "note");
  assert.ok(note, "send runs fm-inbox.sh note");
  assert.equal(note.opts?.timeout, undefined, "note runs without a timeout");
  assert.equal(view.notice, "Request sent");

  // 7. A timed-out hc get or ps leaves out only its own detail; the refresh still succeeds.
  enrichmentTimesOut = true;
  snapshotImpl = async () => ({ code: 0, stdout: JSON.stringify(makeSnap("T5", "2026-11-13T03:15:00Z")), stderr: "" });
  view.refresh(cx, { force: true });
  await spawned.at(-1);
  assert.equal(view.error, null);
  assert.deepEqual([...view.cards.map((c) => c.id)], ["T5"]);
  assert.equal(view.ready, true);
  assert.equal(JSON.stringify(view.watchers), JSON.stringify([{ role: "Watcher", pid: "12345", up: null }]));
});


test("Herdr check initializes a renderable Board without commands, reads, watches, or timers", async () => {
  const b = await board({ checkMode: true, preview: false,
    exec: async () => ({ code: 0, stdout: JSON.stringify(snapshot), stderr: "" }) });
  assert.deepEqual(b.initEffects, []);
  assert.equal(b.view.cards, null);
  assert.ok(b.ids.includes("root"));
});

test("Registered checks section lists state/*.check.sh names and home-wide state/.last-check sweep time in viewer local time", async (t) => {
  const tempHome = await mkdtemp(join(tmpdir(), "fm-board-checks-"));
  const stateDir = join(tempHome, "state");
  await mkdir(stateDir, { recursive: true });
  t.after(() => rm(tempHome, { recursive: true, force: true }));

  // Fictional checks only; include a non-check file, a directory ending in .check.sh, and private check output
  // that must be ignored and never read.
  await writeFile(join(stateDir, "gamma-digest.check.sh"), "#!/bin/sh\necho SECRET_CHECK_OUTPUT\n");
  await writeFile(join(stateDir, "alpha-audit.check.sh"), "#!/bin/sh\necho SECRET_CHECK_OUTPUT\n");
  await writeFile(join(stateDir, "beta-sync.check.sh"), "#!/bin/sh\nexit 0\n");
  await writeFile(join(stateDir, ".alpha-audit-output"), "SECRET_PRIVATE_STATE\n");
  await writeFile(join(stateDir, "notes.txt"), "not a check\n");
  await mkdir(join(stateDir, "ignored-dir.check.sh"));

  const sweepDate = new Date("2026-11-10T03:05:09Z");
  await writeFile(join(stateDir, ".last-check"), "");
  await utimes(join(stateDir, ".last-check"), sweepDate, sweepDate);

  const tz = process.env.TZ;
  t.after(() => { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; });

  const realChecksExec = async (cmd, args) => {
    if (cmd === "sh" && args[0] === "-c" && args[2] === "checks") {
      // Substitute tempHome/state for the fictional HOME/state path.
      const res = await runFile("sh", ["-c", args[1], "checks", stateDir], { encoding: "utf8" });
      return { code: 0, stdout: res.stdout, stderr: res.stderr };
    }
    return { code: 1, stdout: "", stderr: "" };
  };

  // Viewer in Asia/Seoul (UTC+9): 2026-11-10T03:05:09Z -> 11-10 12:05:09.
  process.env.TZ = "Asia/Seoul";
  const store = memoryStore();
  const b = await board({ ui: { bottomTab: "checks" }, exec: realChecksExec, store });
  assert.ok(b.ids.includes("checks-section"));
  assert.ok(b.ids.indexOf("checks-section") > b.ids.indexOf("board"), "registered checks belong in the monitoring area, not cards");
  assert.deepEqual(
    b.ids.filter((id) => id.startsWith("check-")),
    ["check-alpha-audit", "check-beta-sync", "check-gamma-digest"],
  );
  assert.equal(b.text("check-alpha-audit"), "alpha-audit");
  assert.equal(b.text("check-beta-sync"), "beta-sync");
  assert.equal(b.text("check-gamma-digest"), "gamma-digest");
  assert.equal(b.text("bottom-tab-checks"), "Checks 3");
  assert.equal(b.text("checks-last-sweep"), "Last sweep (all checks): 11-10 12:05:09");
  // Ensure no check script contents or private state file contents leaked into the rendered tree.
  const allText = b.items.map((x) => x.text).join(" ");
  assert.ok(!allText.includes("SECRET_CHECK_OUTPUT"));
  assert.ok(!allText.includes("SECRET_PRIVATE_STATE"));
  assert.ok(!allText.includes("ignored-dir"));
  // No per-check running, last-run, or result fields are rendered on check rows or cards.
  assert.ok(!b.text("card-maple-preview-screen").includes("alpha-audit"));

  // Viewer in UTC sees the same instant formatted in UTC local time (03:05:09), and today omits MM-DD.
  process.env.TZ = "UTC";
  assert.equal(b.redraw().find((x) => x.id === "checks-last-sweep")?.text, "Last sweep (all checks): 11-10 03:05:09");
  const now = new Date();
  const todaySweep = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 7, 8, 9));
  await utimes(join(stateDir, ".last-check"), todaySweep, todaySweep);
  await b.reload();
  assert.equal(b.text("checks-last-sweep"), "Last sweep (all checks): 07:08:09");

  // Clicking the open Checks tab folds the tab group away, keeps the count on the tab, and saves state.
  b.click("bottom-tab-checks");
  assert.ok(!b.ids.includes("checks-list"));
  assert.ok(!b.ids.includes("check-alpha-audit"));
  assert.equal(b.text("bottom-tab-checks"), "Checks 3");
  assert.deepEqual(JSON.parse(store.getItem("collapsed")), ["bottom"]);
  b.click("bottom-tab-checks");
  assert.ok(b.ids.includes("check-alpha-audit"));

  // Missing state/.last-check shows Not recorded; empty checks shows No registered checks.
  await rm(join(stateDir, ".last-check"));
  await rm(join(stateDir, "alpha-audit.check.sh"));
  await rm(join(stateDir, "beta-sync.check.sh"));
  await rm(join(stateDir, "gamma-digest.check.sh"));
  await b.reload();
  assert.equal(b.text("checks-last-sweep"), "Last sweep (all checks): Not recorded");
  assert.equal(b.text("checks-list"), "No registered checks");
  assert.equal(b.text("bottom-tab-checks"), "Checks 0");
});

test("Registered checks section reports a failed read instead of claiming no checks or no sweep", async () => {
  const failed = await board({ ui: { bottomTab: "checks" },
    exec: async () => ({ code: 1, stdout: "", stderr: "permission denied" }),
  });
  assert.equal(failed.view.error, null);
  assert.equal(failed.text("checks-list"), "Could not read registered checks");
  assert.equal(failed.text("checks-last-sweep"), "Last sweep (all checks): Could not read");
  // A failed read claims no count on the tab.
  assert.equal(failed.text("bottom-tab-checks"), "Checks");

  const rejected = await board({ ui: { bottomTab: "checks" },
    exec: async (cmd, args) => {
      if (cmd === "sh" && args[0] === "-c" && args[2] === "checks") throw new Error("timed out");
      return { code: 1, stdout: "", stderr: "" };
    },
  });
  assert.equal(rejected.text("checks-list"), "Could not read registered checks");
  assert.equal(rejected.text("checks-last-sweep"), "Last sweep (all checks): Could not read");
});

test("Registered checks section reports an unlistable state folder as a failed read", { skip: process.getuid?.() === 0 && "root can list any folder" }, async (t) => {
  const tempHome = await mkdtemp(join(tmpdir(), "fm-board-checks-"));
  const stateDir = join(tempHome, "state");
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, "fictional-probe.check.sh"), "#!/bin/sh\nexit 0\n");
  await writeFile(join(stateDir, ".last-check"), "");
  await chmod(stateDir, 0o000);
  t.after(async () => { await chmod(stateDir, 0o755); await rm(tempHome, { recursive: true, force: true }); });
  const b = await board({ ui: { bottomTab: "checks" },
    exec: async (cmd, args) => {
      if (cmd === "sh" && args[0] === "-c" && args[2] === "checks") {
        try {
          const res = await runFile("sh", ["-c", args[1], "checks", stateDir], { encoding: "utf8" });
          return { code: 0, stdout: res.stdout, stderr: res.stderr };
        } catch (e) {
          return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
        }
      }
      return { code: 1, stdout: "", stderr: "" };
    },
  });
  // The folder holds a registered check and a sweep record, so "none" or "not recorded" would be false.
  assert.equal(b.text("checks-list"), "Could not read registered checks");
  assert.equal(b.text("checks-last-sweep"), "Last sweep (all checks): Could not read");
});

test("Registered checks section is read even when the first refresh fails before the inbox", async () => {
  const b = await board({ ui: { bottomTab: "checks" },
    registryFails: true,
    exec: async (cmd, args) => {
      if (cmd === "sh" && args[0] === "-c" && args[2] === "checks") {
        return { code: 0, stdout: "last\x00\x00check\x00fictional-sweep\x00", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "" };
    },
  });
  assert.equal(b.view.error, "registry unreadable");
  assert.deepEqual(b.ids.filter((id) => id.startsWith("check-")), ["check-fictional-sweep"]);
  assert.equal(b.text("checks-last-sweep"), "Last sweep (all checks): Not recorded");
});

// Exercise the tab bar through the same element boundary as the Board, with only
// Herdr's native APIs replaced. Time is explicit so wheel gestures are deterministic.
async function tabs({ saved = null, checkMode = false, spaceList = [], paneList = [], rootLayout = null } = {}) {
  const source = (await readFile(new URL("mods/fm-tabs/main.js", root), "utf8"))
    .replace(/^import .*;$/gm, "").replace("export default class Tabs", "class Tabs");
  const actions = [], scrolls = [], storage = [];
  let now = 1000;
  const scope = {
    View: class {}, div: element, svg: element, image: element, h_flex: element,
    Button: { new: (id) => element().id(id) },
    Scrollbar: { horizontal: (id) => element().id(`scrollbar-${id}`) },
    ScrollHandle: { new: () => { const handle = { scroll_to_item(idx) { scrolls.push({ handle, idx }); } }; return handle; } },
    spaces: () => spaceList, panes: () => paneList, layout: () => rootLayout, layoutOptions: () => ({}),
    run: (action, args) => actions.push({ action, args }), openOverlay() {},
    theme: () => new Proxy({}, { get: () => "#808080" }), window: () => ({}),
    shared: () => ["files", "changes"], setShared: () => null, settings: () => ({ zoom: 1 }),
    checking: () => checkMode, Date: { now: () => now },
    localStorage: { getItem(key) { storage.push(["get", key]); return saved; }, setItem(...args) { storage.push(["set", ...args]); } },
  };
  const Tabs = vm.runInNewContext(`${source}\nTabs`, scope);
  const view = new Tabs();
  view.init();
  let tree, items;
  const redraw = () => { tree = view.render(); items = drawn(tree); return items; };
  redraw();
  const handler = (id, name) => {
    const node = id ? items.find((x) => x.id === id) : tree.node;
    const callback = node?.calls.find((c) => c[0] === name)?.[1];
    assert.equal(typeof callback, "function", `${id ?? "tab bar"} has no ${name}`);
    return callback;
  };
  return {
    view, actions, storage, redraw,
    get scrolls() {
      const handle = items.find((x) => x.id === "tab-scroll")?.calls.find((c) => c[0] === "track_scroll")?.[1];
      return scrolls.map((s) => s.handle === handle ? s.idx : `other handle at ${s.idx}`);
    },
    text: (id) => items.find((x) => x.id === id)?.text,
    get ids() { return items.map((x) => x.id); },
    click(id) { items.find((x) => x.id === id).click(); },
    wheel(delta, at, extra = {}) { now = at; handler(null, "on_scroll_wheel")({ delta: { x: 0, y: delta }, touch_phase: "moved", ...extra }); },
    resize(id) { handler(id, "on_size_change")({}, { notify() {} }); },
    scrollHandle: () => items.find((x) => x.id === "tab-scroll")?.calls.find((c) => c[0] === "track_scroll")?.[1],
  };
}

for (const saved of ["{broken", "null", "[]", "42", '"text"']) {
  test(`tabs recover from invalid saved panels: ${saved}`, async () => {
    const spaceList = [{ id: "s1", active: true, tabs: [] }];
    const rootLayout = { children: [{ id: "panel", hidden: false }, { id: "panel-body", active: "board" }] };
    const t = await tabs({ saved, spaceList, rootLayout });
    assert.equal(t.text("panel-board"), "Board");
    assert.deepEqual(t.storage.filter(([op]) => op === "set"), [["set", "panels", '{"s1":"board"}']]);
  });
}

test("tabs keep the Board and built-in Changes controls and restore saved panels", async () => {
  const t = await tabs({ saved: '{"s1":"board"}', spaceList: [{ id: "s1", active: true, tabs: [] }],
    rootLayout: { children: [{ id: "panel", hidden: true }, { id: "panel-body", active: "files" }] } });
  assert.deepEqual(t.actions.map((x) => x.action), ["layout.select", "layout.show"]);
  assert.equal(t.actions[0].args.child, "board");
  assert.equal(t.text("panel-files"), "Files");
  assert.equal(t.text("panel-changes"), "Changes");
  t.click("panel-board");
  assert.equal(t.actions.at(-2).args.child, "board");
  assert.equal(t.actions.at(-1).action, "layout.show");
  t.click("panel-changes");
  assert.equal(t.actions.at(-2).action, "layout.select");
  assert.equal(t.actions.at(-2).args.child, "changes");
  assert.equal(t.actions.at(-1).action, "layout.show");
  const restoredChanges = await tabs({ saved: '{"s1":"changes"}', spaceList: [{ id: "s1", active: true, tabs: [] }],
    rootLayout: { children: [{ id: "panel", hidden: true }, { id: "panel-body", active: "files" }] } });
  assert.equal(restoredChanges.actions[0].args.child, "changes");
  assert.equal(restoredChanges.actions[1].action, "layout.show");
});

test("tabs show a PR button beside Board only when the layout gives the PR viewer a panel slot", async () => {
  const spaceList = [{ id: "s1", active: true, tabs: [] }];
  const without = await tabs({ spaceList, rootLayout: { children: [{ id: "panel", hidden: true }, { id: "panel-body", active: "files" }] } });
  assert.ok(!without.ids.includes("panel-pr"));
  const withPr = await tabs({ spaceList, rootLayout: { children: [{ id: "panel", hidden: true },
    { id: "panel-body", active: "files", children: [{ id: "files" }, { id: "changes" }, { id: "board" }, { id: "pr" }] }] } });
  assert.equal(withPr.text("panel-pr"), "PR");
  assert.equal(withPr.ids.indexOf("panel-pr") + 1, withPr.ids.indexOf("panel-board"), "PR sits right before Board");
  withPr.click("panel-pr");
  assert.deepEqual(JSON.parse(JSON.stringify(withPr.actions.slice(-2).map((x) => [x.action, x.args]))),
    [["layout.select", { stack: "panel-body", child: "pr" }], ["layout.show", { id: "panel" }]]);
  // A space that last showed the PR panel gets it back.
  const restored = await tabs({ saved: '{"s1":"pr"}', spaceList, rootLayout: { children: [{ id: "panel", hidden: true },
    { id: "panel-body", active: "files", children: [{ id: "board" }, { id: "pr" }] }] } });
  assert.equal(restored.actions[0].args.child, "pr");
});

test("Herdr check renders tabs without reading or saving panels or changing the layout", async () => {
  const t = await tabs({ checkMode: true, saved: '{"s1":"board"}', spaceList: [{ id: "s1", active: true, tabs: [] }],
    rootLayout: { children: [{ id: "panel", hidden: false }, { id: "panel-body", active: "files" }] } });
  assert.deepEqual(t.storage, []);
  assert.deepEqual(t.actions, []);
  assert.equal(t.text("panel-board"), "Board");
});

test("tabs accumulate small wheel events and limit a continuous gesture to one step per 100ms", async () => {
  const t = await tabs();
  for (let i = 0; i < 10; i++) t.wheel(2, 1000 + i * 2);
  assert.deepEqual(t.actions.map((x) => x.action), ["tab.prev"]);
  t.wheel(60, 1040);
  assert.equal(t.actions.length, 1);
  t.wheel(1, 1120);
  assert.equal(t.actions.length, 2);
  t.wheel(-20, 1240);
  assert.equal(t.actions.at(-1).action, "tab.next", "turning starts a new gesture");
  t.wheel(19, 1600);
  assert.equal(t.actions.length, 3, "a pause discards the old gesture's remainder");
  t.wheel(1, 1610);
  assert.equal(t.actions.length, 4);
  t.wheel(19, 1700, { touch_phase: "started" });
  assert.equal(t.actions.length, 4);
  t.wheel(1, 1720);
  assert.equal(t.actions.length, 5);
});

test("tabs switch once per wheel notch and ignore horizontal-only line scrolling", async () => {
  const t = await tabs();
  t.wheel(0, 1000, { delta_lines: { x: 0, y: 1 } });
  t.wheel(0, 1001, { delta_lines: { x: 0, y: -1 } });
  t.wheel(60, 1002, { delta_lines: { x: 1, y: 0 } });
  assert.deepEqual(t.actions.map((x) => x.action), ["tab.prev", "tab.next"]);
});

test("tabs ignore horizontal-only pixel wheel events even with residual vertical accumulation", async () => {
  const t = await tabs();
  // Positive vertical swipe leaves 80px residual; horizontal-only move 120ms later must neither
  // trigger a tab switch nor refresh the vertical gesture timestamp.
  t.wheel(100, 1000);
  assert.deepEqual(t.actions.map((x) => x.action), ["tab.prev"]);
  t.wheel(0, 1120, { delta: { x: 40, y: 0 } });
  assert.deepEqual(t.actions.map((x) => x.action), ["tab.prev"]);
  // Past 250ms from the last vertical event, the stale residual must have expired even though a
  // horizontal event arrived at 1120ms.
  t.wheel(1, 1300);
  assert.deepEqual(t.actions.map((x) => x.action), ["tab.prev"]);

  // Negative vertical residual followed by a horizontal-only move must not trigger either.
  const tNeg = await tabs();
  tNeg.wheel(-100, 1000);
  assert.deepEqual(tNeg.actions.map((x) => x.action), ["tab.next"]);
  tNeg.wheel(0, 1120, { delta: { x: -40, y: 0 } });
  assert.deepEqual(tNeg.actions.map((x) => x.action), ["tab.next"]);

  // A new horizontal touch_phase "started" resets the old vertical gesture without switching tabs.
  const tStart = await tabs();
  tStart.wheel(100, 1000);
  tStart.wheel(0, 1120, { delta: { x: 30, y: 0 }, touch_phase: "started" });
  tStart.wheel(1, 1150);
  assert.deepEqual(tStart.actions.map((x) => x.action), ["tab.prev"]);
});

test("tabs follow useful live agent titles, preserving explicit names and filtering terminal noise", async () => {
  const tab = { id: "t1", name: "tb1", named: false, active: true };
  const lead = { tab: "t1", terminal: "term1", title: "✳ Fix parser", program: { name: "Claude", key: "claude", agent: true } };
  const t = await tabs({ spaceList: [{ id: "s1", active: true, tabs: [tab] }], paneList: [lead] });
  const cases = [
    [false, "tb1", "✳ Fix parser", "Fix parser"],
    [false, "tb1", "[ ! ] Fix parser", "Fix parser"],
    [true, "Claude", "✳ New session title", "New session title"],
    [true, "My task", "✳ New session title", "My task"],
    [false, "tb1", "/repo/project", "Claude"],
    [false, "tb1", "~/project", "Claude"],
    [false, "tb1", "C:\\project", "Claude"],
    [false, "tb1", "✳ /repo/project", "Claude"],
    [false, "tb1", "user@host", "Claude"],
    [false, "tb1", "term1", "Claude"],
    [false, "tb1", "CLAUDE", "Claude"],
    [false, "tb1", "", "Claude"],
  ];
  for (const [named, name, title, want] of cases) {
    Object.assign(tab, { named, name }); lead.title = title; t.redraw();
    assert.equal(t.text("tab-t1"), want, title);
  }
  lead.program.agent = false; lead.title = "shell prompt"; t.redraw();
  assert.equal(t.text("tab-t1"), "Claude");
  lead.program = null; t.redraw();
  assert.equal(t.text("tab-t1"), "Terminal");
});

test("tabs scroll the active item into view on selection, reorder, and size changes", async () => {
  const list = [{ id: "t1", named: false, active: false }, { id: "t2", named: false, active: true }];
  const t = await tabs({ spaceList: [{ id: "s1", active: true, tabs: list }] });
  assert.ok(t.scrollHandle(), "the tab strip must track the handle that receives the scroll");
  assert.deepEqual(t.scrolls, [1]);
  t.redraw();
  assert.deepEqual(t.scrolls, [1], "unchanged selection does not trigger another render-time scroll");
  t.resize("tab-t1"); t.resize("tab-t2"); t.resize("tab-scroll");
  assert.deepEqual(t.scrolls, [1, 1, 1, 1]);
  list[0].active = true; list[1].active = false; t.redraw();
  assert.equal(t.scrolls.at(-1), 0);
  list.reverse(); t.redraw();
  assert.equal(t.scrolls.at(-1), 1, "moving the same active tab updates its scroll index");
  list.length = 0; t.redraw();
  assert.equal(t.scrolls.at(-1), 1, "an empty strip never scrolls to -1");
});

test("hovering never changes layout geometry in Kanban, Inspector, or Chains view while still changing colors, and clicking still changes geometry", async () => {
  const records = [
    { id: "K2", state: "in_flight", repo: "maple-workshop", title: "K2 Root Blocker", structured: true, unresolved_blocker_ids: [] },
    { id: "K3", state: "queued", hold_kind: "captain", hold_bucket: "blocked", hold_reason: "Wait for K2 | A: Proceed | B: Hold", repo: "maple-workshop", title: "K3 Held Step", structured: true, unresolved_blocker_ids: ["K2"] },
    { id: "K4", state: "queued", repo: "orchard-atlas", title: "K4 Cross-Project Join", structured: true, unresolved_blocker_ids: ["K3"] },
    { id: "K6", state: "queued", repo: "orchard-atlas", title: "K6 Downstream Leaf", structured: true, unresolved_blocker_ids: ["K4"] },
    { id: "U1", state: "queued", repo: "maple-workshop", title: "U1 Unrelated Task", structured: true, unresolved_blocker_ids: [] },
  ];
  const tasks = [
    {
      id: "K2", kind: "ship", project: `${HOME}/projects/maple-workshop`, branch: "fm/K2", harness: "codex", backend: "hc",
      mode: "no-mistakes", yolo: false, spawn_gen: "s1", remote: "origin", secondmate_projects: [],
      paths: { home: HOME, meta: "", status_log: "", worktree: { path: "", present: false }, report: { path: "", present: false } },
      current_state: { state: "working", source: "pane", detail: "building", raw: "building", observed_at: "2026-11-13T03:46:13Z", freshness: "fresh" },
      endpoint: { target: null, exists: false, agent_alive: "not_checked", status: "absent", observed_at: "2026-11-13T03:46:13Z", freshness: "fresh" },
      pr: { url: null, source: "absent", head: null },
      hints: { pending_decision: false, blocked_event: false, open_decisions: [], scout_report_present: false, last_event_text: "working [at=1]: building" },
      actions: { watch: "", steer: "", return_channel_note: null },
      backlog: { id: "K2", state: "in_flight", kind: "ship", repo: "maple-workshop", title: "K2 Root Blocker" },
    },
  ];
  const theme = {
    accent: "#112233",
    working: "#223344",
    ansi6: "#334455",
    border: "#445566",
    muted: "#556677",
    selected: "#667788",
  };
  const borderColorOf = (b, id) => b.items.find((x) => x.id === id)?.calls.findLast((c) => c[0] === "border_color")?.[1];
  const textColorOf = (b, id) => b.items.find((x) => x.id === id)?.calls.findLast((c) => c[0] === "text_color")?.[1];

  // (a) Kanban: hover a card below an upstream card in the same column (K4 sits above K6 in Queued).
  const b = await board({
    theme,
    snapshot: { schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks, backlog: { records } },
  });
  b.view.size = { width: 1280, height: 800 };
  b.redraw();
  const queuedCards = b.items.find((x) => x.id === "col-queued").childIds;
  assert.ok(b.ids.indexOf("card-K4") < b.ids.indexOf("card-K6"), "K4 sits above K6 in Queued");
  assert.ok(queuedCards.length > 0);
  const beforeKanban = geometry(b.items);
  assert.equal(borderColorOf(b, "card-K6"), theme.border);
  b.hover("card-K6", true);
  assert.deepEqual(geometry(b.items), beforeKanban, "Kanban hover must not change layout geometry");
  assert.equal(borderColorOf(b, "card-K6"), theme.accent, "Kanban hover still changes hovered border color");
  assert.equal(borderColorOf(b, "card-K4"), theme.working, "Kanban hover still changes upstream border color");
  b.hover("card-K6", false);
  assert.equal(borderColorOf(b, "card-K6"), theme.border);

  // Clicking still changes geometry (border width 1 -> 2 and role pills appear).
  b.click("blocks-K3");
  assert.notDeepEqual(geometry(b.items), beforeKanban, "clicking a badge must still change geometry");
  assert.equal(b.text("hl-K3"), "Selected");
  assert.equal(b.text("hl-K4"), "Downstream");

  // (b) Inspector: self-shrink case after a badge click — hovering an upstream or downstream node keeps geometry equal.
  const beforeInspector = geometry(b.items);
  assert.equal(borderColorOf(b, "dep-node-K4"), theme.ansi6);
  assert.equal(textColorOf(b, "dep-role-K4"), theme.ansi6);
  b.hover("dep-node-K4", true);
  assert.deepEqual(geometry(b.items), beforeInspector, "Inspector hover on downstream node must not shrink border or alter role pill");
  assert.equal(borderColorOf(b, "dep-node-K4"), theme.accent, "Inspector hover still changes border color");
  assert.equal(textColorOf(b, "dep-role-K4"), theme.ansi6, "a role pill keeps the legend color of its Downstream label while hovered");
  b.hover("dep-node-K2", true);
  assert.deepEqual(geometry(b.items), beforeInspector, "Inspector hover on upstream node must not shrink border or alter role pill");
  assert.equal(borderColorOf(b, "dep-node-K2"), theme.accent);
  b.hover("dep-node-K2", false);

  // (c) Chains view: hover a spine node before and after clicking another spine node.
  const chains = await board({
    theme,
    ui: { viewMode: "chains" },
    snapshot: { schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks, backlog: { records } },
  });
  chains.view.size = { width: 1280, height: 800 };
  chains.redraw();
  const beforeChains = geometry(chains.items);
  assert.equal(borderColorOf(chains, "chain-node-K4"), theme.border);
  chains.hover("chain-node-K4", true);
  assert.deepEqual(geometry(chains.items), beforeChains, "Chains hover must not change layout geometry");
  assert.equal(borderColorOf(chains, "chain-node-K4"), theme.accent, "Chains hover still changes hovered node border color");
  assert.equal(borderColorOf(chains, "chain-node-K3"), theme.working, "Chains hover still changes upstream node border color");
  assert.equal(borderColorOf(chains, "chain-node-K6"), theme.ansi6, "Chains hover still changes downstream node border color");
  chains.hover("chain-node-K4", false);

  // Clicking a spine node opens the detail panel (changing geometry), while border width stays 1px and hovering afterwards never shifts geometry.
  const borderWidthOf = (b, id) => b.items.find((x) => x.id === id)?.calls.findLast((c) => c[0] === "border")?.[1];
  assert.equal(borderWidthOf(chains, "chain-node-K4"), 1);
  chains.click("chain-node-K3");
  assert.notDeepEqual(geometry(chains.items), beforeChains, "clicking a Chains node must still change geometry");
  assert.equal(borderWidthOf(chains, "chain-node-K3"), 1, "selected Chains card keeps 1px hairline border");
  assert.equal(borderColorOf(chains, "chain-node-K4"), theme.ansi6);
  assert.ok(chains.ids.includes("chain-legend"));
  const afterClickChains = geometry(chains.items);
  chains.hover("chain-node-K4", true);
  assert.deepEqual(geometry(chains.items), afterClickChains, "Chains hover after selection must not change layout geometry");
  assert.equal(borderColorOf(chains, "chain-node-K4"), theme.accent);
  assert.equal(borderWidthOf(chains, "chain-node-K4"), 1);
  chains.hover("chain-node-K4", false);
});

test("hovering a card from another chain never swaps the chain an open inspector shows after its selection leaves every chain", async () => {
  const records = [
    { id: "A1", state: "in_flight", repo: "maple-workshop", title: "A1 Root", structured: true, unresolved_blocker_ids: [] },
    { id: "A2", state: "queued", repo: "maple-workshop", title: "A2 Leaf", structured: true, unresolved_blocker_ids: ["A1"] },
    { id: "B1", state: "in_flight", repo: "orchard-atlas", title: "B1 Root", structured: true, unresolved_blocker_ids: [] },
    { id: "B2", state: "queued", repo: "orchard-atlas", title: "B2 Middle", structured: true, unresolved_blocker_ids: ["B1"] },
    { id: "B3", state: "queued", repo: "orchard-atlas", title: "B3 Leaf", structured: true, unresolved_blocker_ids: ["B2"] },
    { id: "X", state: "queued", repo: "maple-workshop", title: "X Waiter", structured: true, unresolved_blocker_ids: ["Y"] },
    { id: "Y", state: "in_flight", repo: "maple-workshop", title: "Y Blocker", structured: true, unresolved_blocker_ids: [] },
  ];
  const snapshot = { schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks: [], backlog: { records } };
  const b = await board({ snapshot });
  // Wide enough for unstacked columns, too narrow to split: the inspector is the compact card above them.
  b.view.size = { width: 1000, height: 800 };
  b.view.splitWasOpen = false;
  b.view.rightSplitWidth = 0;
  b.redraw();
  b.click("waits-X");
  assert.equal(b.view.selectedCardId, "X");
  assert.ok(b.ids.includes("dep-inspector-compact"));

  // Y finishes: X no longer waits on anything and leaves every chain, while the inspector stays open.
  records.find((r) => r.id === "X").unresolved_blocker_ids = [];
  records.find((r) => r.id === "Y").state = "done";
  await b.reload();
  assert.equal(b.view.inspectorOpen, true);
  assert.equal(b.view.graph.componentById.has("X"), false);
  const shownChain = b.view.graph.components[0];
  const otherChain = b.view.graph.components.find((comp) => comp.id !== shownChain.id);
  const hoverId = otherChain.nodeIds.find((id) => b.ids.includes(`card-${id}`));
  const before = geometry(b.items);
  b.hover(`card-${hoverId}`, true);
  assert.deepEqual(geometry(b.items), before, "hovering a card from another chain must not re-lay out the compact inspector");
  b.hover(`card-${hoverId}`, false);
});

async function folderViewer() {
  const source = (await readFile(new URL("mods/fm-board/viewer.js", root), "utf8"))
    .replace(/^import .*;$/gm, "").replace("export class FolderViewer", "class FolderViewer");
  const watches = [], commands = [], pending = [];
  const cx = { notify() {}, spawn(fn) { const task = fn(cx); pending.push(task); return task; } };
  const scope = {
    ...highlight,
    watchFolder(root) {
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      const watch = { root, active: true, cancelled: false, finish() { watch.active = false; resolve([]); } };
      promise.cancel = () => { watch.cancelled = true; watch.finish(); };
      watches.push(watch);
      return promise;
    },
    exec: async (cmd, args, opts) => { commands.push({ cmd, args, opts }); return { code: cmd === "sh" ? 0 : 1, stdout: "", stderr: "" }; },
  };
  const FolderViewer = vm.runInNewContext(`${source}\nFolderViewer`, scope);
  const view = new FolderViewer();
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  return { view, cx, watches, commands, flush, pending };
}

test("switching viewer roots cancels the old watch without cancelling or refreshing the new root", async () => {
  const v = await folderViewer();
  v.view.target("/first", "First", v.cx);
  await v.flush();
  v.view.target("/second", "Second", v.cx);
  assert.equal(v.watches[0].cancelled, true);
  await v.flush();
  assert.deepEqual(v.watches.filter((w) => w.active).map((w) => w.root), ["/second"]);
  const before = v.commands.length;
  v.watches.at(-1).finish();
  await v.flush();
  assert.ok(v.commands.length > before, "changes in the new root still refresh the viewer");
  assert.ok(v.commands.slice(before).every((c) => c.cmd === "sh" ? c.args.at(-1) === "/second" : c.opts.cwd === "/second"));
  assert.deepEqual(v.watches.filter((w) => w.active).map((w) => w.root), ["/second"]);
  v.view.close(v.cx);
  await Promise.all(v.pending);
});

test("closing a viewer cancels its watch and prevents a resumed loop from rearming it", async () => {
  const v = await folderViewer();
  v.view.target("/first", "First", v.cx);
  await v.flush();
  v.view.target("/first", "Renamed", v.cx);
  assert.equal(v.watches.length, 1, "the same root keeps its existing watch");
  v.view.close(v.cx);
  assert.equal(v.watches[0].cancelled, true);
  await v.flush();
  assert.equal(v.watches.filter((w) => w.active).length, 0);
  assert.equal(v.watches.length, 1);
  assert.equal(v.view.root, null);
  await Promise.all(v.pending);
});

// Rasterizes every connector piece the wide Chains grid draws into 1px cells per edge, with every
// card a fixed height, so routing checks see what a reader sees: the pixels each line covers.
function rasterChainLane(b, layout, cardH = 90) {
  const { chainGutterSpecs, chainCellSpecs, CHAIN_CARD_W: W, CHAIN_R: R } = b;
  const gutAt = (c) => layout.gutterW[c];
  const cardHAt = (r) => Math.max(cardH, layout.rowMinH[r]);
  const rowTop = [], rowH = [];
  let y = 0;
  layout.grid.forEach((_, r) => { rowTop.push(y); rowH.push(cardHAt(r) + layout.rowPad[r]); y += rowH[r]; });
  const colX = (c) => {
    let x = 0;
    for (let i = 0; i < c; i++) x += W + gutAt(i);
    return x;
  };
  const pixels = new Map(), heads = new Map();
  const mark = (e, px, py) => {
    const k = `${e.u}->${e.v}`;
    if (!pixels.has(k)) pixels.set(k, new Set());
    pixels.get(k).add(`${px},${py}`);
  };
  const draw = (spec, r, x0, w) => {
    const top = rowTop[r], h = rowH[r];
    const yOf = (size) => (spec.top != null ? top + spec.top : top + h - spec.bottom - size);
    if (spec.kind === "head") {
      heads.set(`${spec.edge.u}->${spec.edge.v}`, { right: x0 + w - spec.right, mid: top + spec.top + (spec.h - 1) / 2 });
    } else if (spec.kind === "hbar") {
      for (let px = x0 + spec.left; px < x0 + w - spec.right; px++) mark(spec.edge, px, yOf(1));
    } else if (spec.kind === "vbar") {
      const y1 = spec.top != null ? top + spec.top : top + h - spec.bottom - spec.h;
      const y2 = spec.h != null ? y1 + spec.h : top + h - spec.bottom;
      for (let py = y1; py < y2; py++) mark(spec.edge, x0 + spec.left, py);
    } else {
      const L = x0 + spec.left, T = yOf(R + 1);
      for (let i = 0; i <= R; i++) {
        mark(spec.edge, L + i, spec.cornerKind[0] === "t" ? T : T + R);
        mark(spec.edge, L + (spec.cornerKind[1] === "l" ? 0 : R), T + i);
      }
    }
  };
  layout.grid.forEach((row, r) => {
    for (let c = 0; c < layout.cols; c++) {
      for (const spec of chainCellSpecs(layout, r, c)) draw(spec, r, colX(c), W);
      if (c < layout.cols - 1) for (const spec of chainGutterSpecs(layout, r, c)) draw(spec, r, colX(c) + W, gutAt(c));
    }
  });
  const cards = [];
  layout.grid.forEach((row, r) => row.forEach((id, c) => {
    if (id) cards.push({ id, x0: colX(c), x1: colX(c) + W, y0: rowTop[r], y1: rowTop[r] + cardHAt(r) });
  }));
  return { pixels, heads, cards, rowTop, colX };
}

// The routing contract of the wide Chains grid: every edge is one unbroken line from its source
// card's right edge at its own port to an arrowhead touching the target card at its own port, no
// two edges share a stretch of line (which would read as one line joining unrelated cards), and
// no line runs inside a card. Two lines may still cross at a single pixel; returns how many do.
function assertCleanRouting(b, layout, label) {
  const { pixels, heads, cards, rowTop, colX } = rasterChainLane(b, layout);
  for (const e of layout.edges) {
    const k = `${e.u}->${e.v}`;
    const U = layout.pos.get(e.u), V = layout.pos.get(e.v);
    const set = pixels.get(k) ?? new Set();
    const start = `${colX(U.c) + b.CHAIN_CARD_W},${rowTop[U.r] + e.p1}`;
    const end = `${colX(V.c) - b.CHAIN_HEAD_W - 1},${rowTop[V.r] + e.p2}`;
    assert.ok(set.has(start), `${label}: ${k} leaves its source at port ${e.p1}`);
    assert.ok(set.has(end), `${label}: ${k} reaches its head at port ${e.p2}`);
    const seen = new Set([start]);
    const queue = [start];
    while (queue.length) {
      const [px, py] = queue.pop().split(",").map(Number);
      for (const n of [`${px + 1},${py}`, `${px - 1},${py}`, `${px},${py + 1}`, `${px},${py - 1}`]) {
        if (set.has(n) && !seen.has(n)) { seen.add(n); queue.push(n); }
      }
    }
    assert.ok(seen.has(end), `${label}: ${k} is one unbroken line`);
    assert.equal(seen.size, set.size, `${label}: ${k} draws no stray pieces`);
    assert.deepEqual(heads.get(k), { right: colX(V.c), mid: rowTop[V.r] + e.p2 }, `${label}: ${k} head touches the target at its port`);
  }
  const owner = new Map();
  let crossings = 0;
  for (const [k, set] of pixels) {
    for (const p of set) {
      const [px, py] = p.split(",").map(Number);
      const inside = cards.find((c) => px >= c.x0 && px < c.x1 && py >= c.y0 && py < c.y1);
      assert.ok(!inside, `${label}: ${k} runs through card ${inside?.id} at ${p}`);
      const other = owner.get(p);
      if (!other) { owner.set(p, k); continue; }
      crossings++;
      const both = (n) => set.has(n) && pixels.get(other).has(n);
      const run = [`${px + 1},${py}`, `${px - 1},${py}`, `${px},${py + 1}`, `${px},${py - 1}`].find(both);
      assert.ok(!run, `${label}: ${k} and ${other} share a stretch of line at ${p} and ${run}`);
    }
  }
  return crossings;
}

test("chainJoint, placeChainLane, chainGutterSpecs, and chainCellSpecs produce aligned grid and connector descriptors", async () => {
  const b = await board();
  const {
    cardsFrom, dependencyGraph,
    chainJoint, placeChainLane, chainGutterSpecs, chainCellSpecs,
    CHAIN_PORT_TOP, CHAIN_PORT_STEP, CHAIN_R, CHAIN_HEAD_W, CHAIN_HEAD_H,
  } = b;

  // chainJoint keeps an odd head height centered on the 1px line slot [y, y+1] across every port height.
  assert.equal(CHAIN_HEAD_H % 2, 1);
  for (const y of [CHAIN_PORT_TOP, CHAIN_PORT_TOP + CHAIN_PORT_STEP, CHAIN_PORT_TOP + 2 * CHAIN_PORT_STEP, CHAIN_PORT_TOP + 4 * CHAIN_PORT_STEP]) {
    const j = chainJoint(y);
    assert.equal(j.lineTop, y);
    assert.equal(j.lineH, 1);
    assert.equal(j.headW, CHAIN_HEAD_W);
    assert.equal(j.headH, CHAIN_HEAD_H);
    assert.equal(j.headTop + j.headH / 2, j.lineTop + 0.5, `joint centered at port ${y}`);
  }

  // Fork + cross-project side branch + join + skip-level pass-through.
  const fixtureRecords = [
        { id: "maple-token", state: "in_flight", repo: "maple-workshop", title: "Token", priority: "0", structured: true, unresolved_blocker_ids: [] },
        { id: "maple-card", state: "queued", repo: "maple-workshop", title: "Card", priority: "1", structured: true, unresolved_blocker_ids: ["maple-token"] },
        { id: "maple-panel", state: "queued", repo: "maple-workshop", title: "Panel", priority: "1", structured: true, unresolved_blocker_ids: ["maple-card"] },
        { id: "maple-release", state: "queued", repo: "maple-workshop", title: "Release", priority: "0", structured: true, unresolved_blocker_ids: ["maple-panel", "orchard-icons", "maple-skip"] },
        { id: "maple-docs", state: "queued", repo: "maple-workshop", title: "Docs", priority: "2", structured: true, unresolved_blocker_ids: ["maple-release"] },
        { id: "orchard-theme", state: "queued", repo: "orchard-atlas", title: "Theme", priority: "2", structured: true, unresolved_blocker_ids: ["maple-token"] },
        { id: "orchard-icons", state: "queued", repo: "orchard-atlas", title: "Icons", priority: "2", structured: true, unresolved_blocker_ids: ["orchard-theme"] },
        { id: "maple-skip", state: "queued", repo: "maple-workshop", title: "Skip", priority: "3", structured: true, unresolved_blocker_ids: ["maple-token"] },
  ];
  const g = dependencyGraph(cardsFrom({ backlog: { records: fixtureRecords } }));
  const layout = placeChainLane(g.components[0], g.nodes);
  assert.equal(layout.cols, 5);
  assert.deepEqual(Array.from(layout.grid[0]), ["maple-token", "maple-card", "maple-panel", "maple-release", "maple-docs"]);
  assert.deepEqual(Array.from(layout.grid[1]), [null, "orchard-theme", "orchard-icons", null, null]);
  assert.deepEqual(Array.from(layout.grid[2]), [null, "maple-skip", null, null, null]);

  // Ports run top to bottom in the order the lines head: straight across first, then rows below,
  // nearest first. A line straight across its row keeps one height at both ends.
  const edge = (u, v) => layout.edges.find((e) => e.u === u && e.v === v);
  assert.ok(edge("maple-token", "maple-card").p1 < edge("maple-token", "orchard-theme").p1);
  assert.ok(edge("maple-token", "orchard-theme").p1 < edge("maple-token", "maple-skip").p1);
  assert.ok(edge("maple-panel", "maple-release").p2 < edge("orchard-icons", "maple-release").p2);
  assert.ok(edge("orchard-icons", "maple-release").p2 < edge("maple-skip", "maple-release").p2);
  for (const [u, v] of [["maple-token", "maple-card"], ["maple-card", "maple-panel"], ["orchard-theme", "orchard-icons"], ["maple-release", "maple-docs"]]) {
    assert.equal(edge(u, v).p1, edge(u, v).p2, `${u} -> ${v} runs straight`);
  }

  assert.equal(edge("maple-token", "orchard-theme").cross, true);
  assert.equal(edge("orchard-icons", "maple-release").cross, true);
  assert.equal(edge("maple-token", "maple-card").cross, false);

  // Every vertical turn sharing a gutter gets its own x, further apart than the old 16px, with room
  // for an (R + 1) elbow on its left and an elbow plus visible line before the arrowhead on its right.
  const turnsByGutter = new Map();
  for (const e of layout.edges) {
    const U = layout.pos.get(e.u), V = layout.pos.get(e.v);
    if (U.r === V.r && e.p1 === e.p2) continue;
    if (!turnsByGutter.has(V.c - 1)) turnsByGutter.set(V.c - 1, []);
    turnsByGutter.get(V.c - 1).push(e.x);
  }
  for (const [gIdx, xs] of turnsByGutter) {
    const sorted = [...xs].sort((a, b) => a - b);
    assert.equal(new Set(sorted).size, sorted.length, `distinct turn x in gutter ${gIdx}: ${sorted}`);
    for (let i = 1; i < sorted.length; i++) {
      assert.ok(sorted[i] - sorted[i - 1] > 16, `parallel vertical runs in gutter ${gIdx}: ${sorted}`);
    }
    const gutW = layout.gutterW[gIdx];
    for (const x of sorted) {
      assert.ok(x - CHAIN_R >= 1, `elbow at ${x} stays inside gutter ${gIdx}`);
      assert.ok(x + CHAIN_R + 1 < gutW - CHAIN_HEAD_W, `line after the elbow at ${x} is visible before the head`);
    }
  }
  assert.equal(turnsByGutter.get(2).length, 2);
  // Every gutter is wider than the 44px the Chains view used before it was spread out.
  for (const [gIdx, w] of layout.gutterW.entries()) assert.ok(w > 44, `gutter ${gIdx} is ${w}px`);
  assert.equal(assertCleanRouting(b, layout, "fixture"), 0);

  // The same graph with maple-release's blockers listed in another order still draws without crossings.
  const rg = dependencyGraph(cardsFrom({
    backlog: {
      records: fixtureRecords.map((r) => (r.id === "maple-release"
        ? { ...r, unresolved_blocker_ids: ["maple-skip", "orchard-icons", "maple-panel"] } : r)),
    },
  }));
  assert.equal(assertCleanRouting(b, placeChainLane(rg.components[0], rg.nodes), "reordered blockers"), 0);

  // Three-way join spreads its arrowheads across the card edge with >=20px step.
  const releasePorts = [edge("maple-panel", "maple-release").p2, edge("orchard-icons", "maple-release").p2, edge("maple-skip", "maple-release").p2];
  assert.ok(releasePorts[1] - releasePorts[0] >= 20, `3-way fan-in top gap: ${releasePorts}`);
  assert.ok(releasePorts[2] - releasePorts[1] >= 20, `3-way fan-in bottom gap: ${releasePorts}`);
  // Rows sit further apart than the 12px padding the Chains view used before.
  assert.ok(layout.rowPad[0] > 12, `row padding ${layout.rowPad[0]}`);

  // Skip-level pass-through across empty cell (r=2, c=2) draws a horizontal bar at maple-skip's outgoing port.
  const pass = chainCellSpecs(layout, 2, 2);
  assert.equal(pass.length, 1);
  assert.equal(pass[0].top, edge("maple-skip", "maple-release").p1);

  // Intermediate vertical pass-through in gutter (r=1, g=2) for maple-skip (row 2 -> row 0).
  const midVbars = chainGutterSpecs(layout, 1, 2).filter((s) => s.kind === "vbar" && s.edge.u === "maple-skip");
  assert.equal(midVbars.length, 1);
  assert.equal(midVbars[0].top, 0);
  assert.equal(midVbars[0].bottom, 0);
  assert.equal(midVbars[0].left, edge("maple-skip", "maple-release").x);
});

test("Chains routes a skip-level edge around the cards it passes instead of through them", async () => {
  const b = await board();
  const { cardsFrom, dependencyGraph, placeChainLane, chainGutterSpecs, chainCellSpecs } = b;
  const lane = (records) => {
    const g = dependencyGraph(cardsFrom({ backlog: { records: records.map((r) => ({ state: "queued", repo: "maple-workshop", structured: true, ...r })) } }));
    return placeChainLane(g.components[0], g.nodes);
  };

  // Diamond on one row: A -> B -> C, and C also waits on A.
  const diamond = lane([
    { id: "A", title: "A", unresolved_blocker_ids: [] },
    { id: "B", title: "B", unresolved_blocker_ids: ["A"] },
    { id: "C", title: "C", unresolved_blocker_ids: ["B", "A"] },
  ]);
  assert.deepEqual(Array.from(diamond.grid[0]), ["A", "B", "C"]);
  assert.equal(diamond.grid.length, 1);
  assert.equal(assertCleanRouting(b, diamond, "diamond"), 0);
  // A -> C has its own port on both cards, apart from B's line.
  const ac = diamond.edges.find((e) => e.u === "A" && e.v === "C");
  const bc = diamond.edges.find((e) => e.u === "B" && e.v === "C");
  assert.notEqual(ac.p2, bc.p2);
  // Within B's column A -> C only runs through the padding below B's card, never at a port height.
  const underB = chainCellSpecs(diamond, 0, 1).filter((s) => s.edge === ac);
  assert.equal(underB.length, 1);
  assert.equal(underB[0].top, null);
  assert.ok(underB[0].bottom >= 0 && underB[0].bottom < diamond.rowPad[0], "lane sits in the row padding");
  // The only row is the last one, yet it keeps padding for the lane.
  assert.ok(diamond.rowPad[0] > 0);

  // Overlapping skip-level detours keep wider separation than before and >= CHAIN_R clearance from cards.
  const dualDetour = lane([
    { id: "D0", title: "D0", unresolved_blocker_ids: [] },
    { id: "D1", title: "D1", unresolved_blocker_ids: ["D0"] },
    { id: "D2", title: "D2", unresolved_blocker_ids: ["D1", "D0"] },
    { id: "D3", title: "D3", unresolved_blocker_ids: ["D2", "D1"] },
  ]);
  assertCleanRouting(b, dualDetour, "dual detour");
  const detourChans = dualDetour.edges.filter((e) => e.chan != null).map((e) => e.chan).sort((x, y) => x - y);
  assert.equal(detourChans.length, 2);
  assert.ok(detourChans[1] - detourChans[0] > 4, `detour lanes ${detourChans} sit further apart than the old 4px`);
  assert.ok(detourChans[0] >= b.CHAIN_R && dualDetour.rowPad[0] - detourChans[1] >= b.CHAIN_R);

  // Side branch X -> Y -> Z on row 1, plus X -> Z (same row, past Y) and X -> S3 (up to the spine, past Y).
  const branch = lane([
    { id: "S0", title: "S0", unresolved_blocker_ids: [] },
    { id: "S1", title: "S1", unresolved_blocker_ids: ["S0"] },
    { id: "S2", title: "S2", unresolved_blocker_ids: ["S1"] },
    { id: "S3", title: "S3", unresolved_blocker_ids: ["S2", "X"] },
    { id: "S4", title: "S4", unresolved_blocker_ids: ["S3"] },
    { id: "X", title: "X", unresolved_blocker_ids: ["S0"] },
    { id: "Y", title: "Y", unresolved_blocker_ids: ["X"] },
    { id: "Z", title: "Z", unresolved_blocker_ids: ["Y", "X"] },
  ]);
  assert.deepEqual(Array.from(branch.grid[0]), ["S0", "S1", "S2", "S3", "S4"]);
  assert.deepEqual(Array.from(branch.grid[1]), [null, "X", "Y", "Z", null]);
  assert.equal(assertCleanRouting(b, branch, "branch row"), 0);

  // An edge with nothing in its way keeps the plain path: one line straight across at its port.
  const s01 = branch.edges.find((e) => e.u === "S0" && e.v === "S1");
  assert.equal(s01.p1, s01.p2);
  const s01Pieces = chainGutterSpecs(branch, 0, 0).filter((s) => s.edge === s01);
  assert.deepEqual(Array.from(s01Pieces, (s) => s.kind), ["hbar", "head"]);
  assert.equal(s01Pieces[0].top, s01.p1);
  assert.equal(s01Pieces[0].left, 0);
});

test("Chains never lets a line leaving one card run on into a line entering the card beside it", async () => {
  const b = await board();
  const { cardsFrom, dependencyGraph, placeChainLane } = b;
  const lane = (deps) => {
    const ids = [...new Set(deps.flat())];
    const g = dependencyGraph(cardsFrom({
      backlog: {
        records: ids.map((id) => ({
          id, state: "queued", repo: "maple-workshop", title: id, structured: true,
          unresolved_blocker_ids: deps.filter(([, v]) => v === id).map(([u]) => u),
        })),
      },
    }));
    return placeChainLane(g.components[0], g.nodes);
  };

  // B -> Z turns down into Z on row 1 while X -> C turns up out of X on the same row: their
  // horizontal pieces once shared one track and read as a nonexistent X -> Z line.
  const turns = lane([["A", "B"], ["B", "C"], ["A", "X"], ["X", "C"], ["B", "Z"]]);
  assert.deepEqual(Array.from(turns.grid, (row) => Array.from(row)), [["A", "B", "C"], [null, "X", "Z"]]);
  assertCleanRouting(b, turns, "opposite turns");

  // The same with detour lanes: N2 -> N5 leaves N2 up toward its lane while N0 -> N3 comes down from its lane into N3.
  const lanes = lane([["N0", "N1"], ["N0", "N2"], ["N2", "N3"], ["N0", "N3"], ["N0", "N4"], ["N1", "N4"], ["N2", "N5"], ["N0", "N5"], ["N4", "N5"]]);
  assert.deepEqual(Array.from(lanes.grid, (row) => Array.from(row)), [["N0", "N1", "N4", "N5"], [null, "N2", "N3", null]]);
  assertCleanRouting(b, lanes, "opposite detours");

  // Every small dependency graph keeps the contract, not just the shapes above. A fixed seed
  // keeps the run deterministic.
  let seed = 20261116;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let run = 0; run < 400; run++) {
    const n = 3 + Math.floor(rand() * 6);
    const ids = Array.from({ length: n }, (_, i) => `N${i}`);
    const deps = [];
    for (let v = 1; v < n; v++) {
      deps.push([ids[Math.floor(rand() * v)], ids[v]]);
      for (let u = 0; u < v; u++) if (rand() < 0.25 && !deps.some(([a, c]) => a === ids[u] && c === ids[v])) deps.push([ids[u], ids[v]]);
    }
    assertCleanRouting(b, lane(deps), `graph ${JSON.stringify(deps)}`);
  }
});

test("Chains spreads a six-blocker fan-in's ports and turns further apart than before", async () => {
  const b = await board();
  const { cardsFrom, dependencyGraph, placeChainLane } = b;
  const roots = ["B0", "B1", "B2", "B3", "B4", "B5"];
  const g = dependencyGraph(cardsFrom({
    backlog: {
      records: [
        ...roots.map((id) => ({ id, state: "queued", repo: "maple-workshop", title: id, structured: true, unresolved_blocker_ids: [] })),
        { id: "T", state: "queued", repo: "maple-workshop", title: "T", structured: true, unresolved_blocker_ids: roots },
      ],
    },
  }));
  const layout = placeChainLane(g.components[0], g.nodes);
  const ports = layout.edges.map((e) => e.p2).sort((x, y) => x - y);
  assert.equal(ports.length, 6);
  // Every consecutive pair sits further apart than the old 16px port step, however many lines come in.
  for (let i = 1; i < ports.length; i++) assert.ok(ports[i] - ports[i - 1] > 16, `ports ${ports}`);
  // The 5 parallel turns in the gutter are spread just as wide.
  const xs = layout.edges.filter((e) => e.x != null).map((e) => e.x).sort((a, b) => a - b);
  assert.equal(xs.length, 5);
  for (let i = 1; i < xs.length; i++) assert.ok(xs[i] - xs[i - 1] > 16, `turns ${xs}`);
  assert.equal(assertCleanRouting(b, layout, "six blockers"), 0);
});

test("the wide Chains grid draws a six-blocker card tall enough for its arrowheads and its gutters wide enough for their turns", async () => {
  const roots = ["B0", "B1", "B2", "B3", "B4", "B5"];
  const records = [
    ...roots.map((id) => ({ id, state: "queued", repo: "maple-workshop", title: id, structured: true, unresolved_blocker_ids: [] })),
    { id: "T", state: "queued", repo: "maple-workshop", title: "T", structured: true, unresolved_blocker_ids: roots },
  ];
  const b = await board({ ui: { viewMode: "chains" }, snapshot: { schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks: [], backlog: { records } } });
  b.view.size = { width: 1280, height: 800 };
  b.redraw();
  const call = (el, name) => el?.calls?.findLast((c) => c[0] === name)?.[1];
  const item = (id) => b.items.find((x) => x.id === id);
  const comp = b.view.visibleChains()[0];

  // Every arrowhead into T ends above where T's rounded bottom corner begins, on the card as drawn.
  const card = item("chain-node-T");
  const minH = call(card, "min_h");
  const radius = call(card, "rounded");
  assert.ok(minH > 0 && radius > 0, "T is drawn with a minimum height and rounded corners");
  const heads = roots.map((u) => item(`chain-edge-${u}-T-head`));
  assert.equal(heads.filter(Boolean).length, 6, "T draws all six arrowheads");
  for (const head of heads) {
    assert.ok(call(head, "top") + call(head, "h") <= minH - radius, `${head.id} ends at ${call(head, "top") + call(head, "h")}px on a ${minH}px card`);
  }

  // Each gutter is drawn wider than the old 44px and fits every turn it draws, spread out and left of the arrowheads.
  const headW = call(heads[0], "w");
  const gutters = b.items.filter((x) => x.id.startsWith(`chain-gutter-${comp.id}-`));
  assert.ok(gutters.length > 0);
  for (const gutter of gutters) {
    const w = call(gutter, "w");
    assert.ok(w > 44, `${gutter.id} is ${w}px wide`);
    const turns = gutter.childIds.map(item).filter((x) => x.id.includes("-vbar-")).map((x) => call(x, "left"));
    const xs = [...new Set(turns)].sort((x, y) => x - y);
    for (let i = 1; i < xs.length; i++) assert.ok(xs[i] - xs[i - 1] > 16, `${gutter.id} turns at ${xs}`);
    for (const x of xs) assert.ok(x > 0 && x + b.CHAIN_R + 1 < w - headW, `${gutter.id} turn at ${x} fits its ${w}px`);
  }
  const firstRow = gutters.find((x) => x.id === `chain-gutter-${comp.id}-0-0`);
  assert.equal(new Set(firstRow.childIds.map(item).filter((x) => x.id.includes("-vbar-")).map((x) => call(x, "left"))).size, 5);
});

test("Chains keeps a join's arrowheads apart even when a card elsewhere in the lane unblocks many", async () => {
  const b = await board();
  const { cardsFrom, dependencyGraph, placeChainLane, CHAIN_HEAD_H } = b;
  const fan = ["D1", "D2", "D3", "D4", "D5", "D6", "D7"];
  const g = dependencyGraph(cardsFrom({
    backlog: {
      records: [
        { id: "H", state: "queued", repo: "maple-workshop", title: "H", structured: true, unresolved_blocker_ids: [] },
        ...fan.map((id) => ({ id, state: "queued", repo: "maple-workshop", title: id, structured: true, unresolved_blocker_ids: ["H"] })),
        { id: "J", state: "queued", repo: "maple-workshop", title: "J", structured: true, unresolved_blocker_ids: ["D1", "D2"] },
      ],
    },
  }));
  const layout = placeChainLane(g.components[0], g.nodes);
  assert.equal(layout.grid[0][2], "J");
  // Two 9px arrowheads into J must not share a pixel row, however many lines leave H.
  const joinPorts = layout.edges.filter((e) => e.v === "J").map((e) => e.p2).sort((x, y) => x - y);
  assert.equal(joinPorts.length, 2);
  assert.ok(joinPorts[1] - joinPorts[0] >= CHAIN_HEAD_H, `J's ports ${joinPorts}`);
  assertCleanRouting(b, layout, "hub and join");
});

test("Chains keeps a join's arrowheads apart when the card beside it unblocks many", async () => {
  const fan = ["D1", "D2", "D3", "D4", "D5", "D6", "D7"];
  const records = [
    { id: "H", state: "queued", repo: "maple-workshop", title: "H", structured: true, unresolved_blocker_ids: [] },
    { id: "X", state: "queued", repo: "maple-workshop", title: "X", structured: true, unresolved_blocker_ids: [] },
    ...fan.map((id) => ({
      id, state: "queued", repo: "maple-workshop", title: id, structured: true,
      priority: id === "D1" ? "0" : "2", unresolved_blocker_ids: id === "D1" ? ["H", "X"] : ["H"],
    })),
  ];
  const b = await board({ ui: { viewMode: "chains" }, snapshot: { schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks: [], backlog: { records } } });
  const { cardsFrom, dependencyGraph, placeChainLane, CHAIN_HEAD_H } = b;
  const g = dependencyGraph(cardsFrom({ backlog: { records } }));
  const layout = placeChainLane(g.components[0], g.nodes);
  // H sits directly left of D1 on the spine and sends six more lines out past it.
  assert.deepEqual(Array.from(layout.grid[0]), ["H", "D1"]);
  const joinPorts = layout.edges.filter((e) => e.v === "D1").map((e) => e.p2).sort((x, y) => x - y);
  assert.equal(joinPorts.length, 2);
  assert.ok(joinPorts[1] - joinPorts[0] >= CHAIN_HEAD_H, `D1's ports ${joinPorts}`);
  // As drawn, every line leaves H on its flat right edge, above where H's rounded bottom corner begins.
  b.view.size = { width: 1280, height: 800 };
  b.redraw();
  const call = (el, name) => el?.calls?.findLast((c) => c[0] === name)?.[1];
  const card = b.items.find((x) => x.id === "chain-node-H");
  const bottom = call(card, "min_h") - call(card, "rounded");
  const comp = b.view.visibleChains()[0];
  const gutter = b.items.find((x) => x.id === `chain-gutter-${comp.id}-0-0`);
  const leaving = gutter.childIds.filter((id) => /^chain-edge-H-.*-(hbar-0-0|line)$/.test(id)).map((id) => b.items.find((x) => x.id === id));
  assert.equal(leaving.length, fan.length);
  for (const line of leaving) assert.ok(call(line, "top") + 1 <= bottom, `${line.id} leaves at ${call(line, "top")} on a card flat to ${bottom}`);
  assertCleanRouting(b, layout, "hub beside join");
});

test("Chains connector lines, arrowheads, and elbows obey all alignment rules in wide and narrow views across selection states", async () => {
  // Exercises all 4 elbow directions (tr, bl, br, tl), multi-port joins,
  // cross-project dashed links, pass-through cells, and narrow stepper branch heads.
  const records = [
    { id: "maple-token", state: "in_flight", repo: "maple-workshop", title: "Token", priority: "0", structured: true, unresolved_blocker_ids: [] },
    { id: "maple-card", state: "queued", repo: "maple-workshop", title: "Card", priority: "1", structured: true, unresolved_blocker_ids: ["maple-token"] },
    { id: "maple-panel", state: "queued", repo: "maple-workshop", title: "Panel", priority: "1", structured: true, unresolved_blocker_ids: ["maple-card"] },
    { id: "maple-release", state: "queued", repo: "maple-workshop", title: "Release", priority: "0", structured: true, unresolved_blocker_ids: ["maple-panel", "orchard-icons", "maple-skip"] },
    { id: "orchard-theme", state: "queued", repo: "orchard-atlas", title: "Theme", priority: "2", structured: true, unresolved_blocker_ids: ["maple-token"] },
    { id: "orchard-icons", state: "queued", repo: "orchard-atlas", title: "Icons", priority: "2", structured: true, unresolved_blocker_ids: ["orchard-theme"] },
    { id: "maple-skip", state: "queued", repo: "maple-workshop", title: "Skip", priority: "3", structured: true, unresolved_blocker_ids: ["maple-token"] },
  ];
  const theme = {
    accent: "#61afef",
    working: "#e5c07b",
    ansi6: "#56b6c2",
    border: "#3a404b",
    dim: "#6b7280",
    muted: "#9aa1ad",
    selected: "#323844",
    background: "#1e2127",
    surface: "#252931",
  };
  const b = await board({
    theme,
    ui: { viewMode: "chains" },
    snapshot: { schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks: [], backlog: { records } },
  });
  const call = (el, name) => el?.calls?.findLast((c) => c[0] === name)?.[1];
  const hasCall = (el, name) => Boolean(el?.calls?.some((c) => c[0] === name));
  const parentOf = (id) => b.items.find((p) => p.childIds.includes(id));

  const comp = b.view.visibleChains()[0];
  const layout = b.placeChainLane(comp, b.view.graph.nodes);
  const R = b.CHAIN_R;

  const assertWideAlignment = () => {
    for (const e of layout.edges) {
      const key = `${e.u}-${e.v}`;
      const line = b.items.find((x) => x.id === `chain-edge-${key}-line`);
      const head = b.items.find((x) => x.id === `chain-edge-${key}-head`);
      assert.ok(line, `missing line for ${key}`);
      assert.ok(head, `missing head for ${key}`);

      const lineTop = call(line, "top");
      const headTop = call(head, "top");
      const headH = call(head, "h");
      const headW = call(head, "w");
      assert.equal(headH % 2, 1, `${key} head height must be odd`);
      assert.equal(headTop + headH / 2, lineTop + 0.5, `${key} head tip centered on line`);
      assert.equal(call(head, "right"), 0, `${key} head touches card left edge`);
      assert.equal(call(line, "right"), headW, `${key} line stops at head left edge`);
      assert.ok(hasCall(head, "absolute"), `${key} head must be absolute`);
      assert.ok(hasCall(line, "absolute"), `${key} line must be absolute`);

      const pLine = parentOf(line.id);
      const pHead = parentOf(head.id);
      assert.ok(pLine && pHead && pLine.id === pHead.id, `${key} line and head share parent`);
      assert.ok(hasCall(pLine, "relative"), `${key} parent is relative`);

      const U = layout.pos.get(e.u), V = layout.pos.get(e.v);
      if (U.r !== V.r) {
        const down = V.r > U.r;
        const outKind = down ? "tr" : "br";
        const inKind = down ? "bl" : "tl";
        const cOut = b.items.find((x) => x.id === `chain-edge-${key}-corner-${outKind}`);
        const cIn = b.items.find((x) => x.id === `chain-edge-${key}-corner-${inKind}`);
        const outHbar = b.items.find((x) => x.id === `chain-edge-${key}-hbar-${U.r}-${V.c - 1}`);
        const outVbar = b.items.find((x) => x.id === `chain-edge-${key}-vbar-${U.r}`);
        const inVbar = b.items.find((x) => x.id === `chain-edge-${key}-vbar-${V.r}`);
        assert.ok(cOut && cIn && outHbar && outVbar && inVbar, `${key} cross-row segments present`);

        for (const [kind, corner, hbar, vbar] of [[outKind, cOut, outHbar, outVbar], [inKind, cIn, line, inVbar]]) {
          assert.equal(call(corner, "w"), R + 1, `${key} ${kind} width is R+1`);
          assert.equal(call(corner, "h"), R + 1, `${key} ${kind} height is R+1`);
          assert.equal(call(corner, "top") + (kind[0] === "t" ? 0 : R), call(hbar, "top"), `${key} ${kind} horizontal slot matches bar`);
          assert.equal(call(corner, "left") + (kind[1] === "l" ? 0 : R), call(vbar, "left"), `${key} ${kind} vertical slot matches bar`);
        }
      }
      if (e.cross) assert.ok(hasCall(line, "border_dashed"), `${key} cross-project line is dashed`);
    }
  };

  const assertNarrowAlignment = () => {
    const spineSet = new Set(layout.spineIds);
    for (const id of comp.nodeIds) {
      if (spineSet.has(id)) continue;
      const line = b.items.find((x) => x.id === `chain-stepper-edge-${id}-line`);
      const head = b.items.find((x) => x.id === `chain-stepper-edge-${id}-head`);
      assert.ok(line && head, `stepper connector for branch ${id}`);
      const lineTop = call(line, "top");
      const headTop = call(head, "top");
      const headH = call(head, "h");
      assert.equal(headH % 2, 1);
      assert.equal(headTop + headH / 2, lineTop + 0.5);
      assert.equal(call(head, "right"), 0);
      assert.equal(call(line, "right"), call(head, "w"));
      assert.ok(hasCall(head, "absolute"));
      const pLine = parentOf(line.id);
      const pHead = parentOf(head.id);
      assert.ok(pLine && pHead && pLine.id === pHead.id);
      assert.ok(hasCall(pLine, "relative"));
    }
  };

  // Wide view: unselected, hovered, and selected states all keep exact connector geometry.
  b.view.size = { width: 1280, height: 800 };
  b.redraw();
  assertWideAlignment();
  const wideGeomBefore = geometry(b.items.filter((x) => x.id.startsWith("chain-edge-") || x.id.startsWith("chain-node-")));

  b.hover("chain-node-orchard-icons", true);
  assert.deepEqual(geometry(b.items.filter((x) => x.id.startsWith("chain-edge-") || x.id.startsWith("chain-node-"))), wideGeomBefore);
  assertWideAlignment();
  b.hover("chain-node-orchard-icons", false);

  b.click("chain-node-orchard-icons");
  assert.deepEqual(geometry(b.items.filter((x) => x.id.startsWith("chain-edge-") || x.id.startsWith("chain-node-"))), wideGeomBefore);
  assertWideAlignment();

  // Narrow view (<720px): selected and unselected both align cleanly.
  b.view.size = { width: 520, height: 800 };
  b.redraw();
  assertNarrowAlignment();
  b.click("chain-node-orchard-icons"); // deselect
  assertNarrowAlignment();
});

test("Chains dims every connector piece of an unselected chain, including lines across empty cells", async () => {
  const records = [
    { id: "maple-token", state: "queued", repo: "maple-workshop", title: "Token", structured: true, unresolved_blocker_ids: [] },
    { id: "maple-card", state: "queued", repo: "maple-workshop", title: "Card", structured: true, unresolved_blocker_ids: ["maple-token"] },
    { id: "maple-panel", state: "queued", repo: "maple-workshop", title: "Panel", structured: true, unresolved_blocker_ids: ["maple-card"] },
    { id: "maple-skip", state: "queued", repo: "maple-workshop", title: "Skip", structured: true, unresolved_blocker_ids: ["maple-token"] },
    { id: "maple-release", state: "queued", repo: "maple-workshop", title: "Release", structured: true, unresolved_blocker_ids: ["maple-panel", "maple-skip"] },
    { id: "pine-a", state: "queued", repo: "maple-workshop", title: "Pine A", structured: true, unresolved_blocker_ids: [] },
    { id: "pine-b", state: "queued", repo: "maple-workshop", title: "Pine B", structured: true, unresolved_blocker_ids: ["pine-a"] },
  ];
  const b = await board({
    ui: { viewMode: "chains" },
    snapshot: { schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks: [], backlog: { records } },
  });
  b.view.size = { width: 1280, height: 800 };
  b.redraw();
  const parentOf = (id) => b.items.find((p) => p.childIds.includes(id));
  // Opacity multiplies down the tree, so what a piece shows is the product along its ancestors.
  const shown = (item) => {
    let o = 1;
    for (let el = item; el; el = parentOf(el.id)) o *= el.calls.findLast((c) => c[0] === "opacity")?.[1] ?? 1;
    return o;
  };
  const maplePieces = () => b.items.filter((x) => x.id.startsWith("chain-edge-maple-"));
  assert.ok(b.ids.includes("chain-edge-maple-skip-maple-release-pass-1-2"), "maple-skip's line crosses an empty cell");
  for (const piece of maplePieces()) assert.equal(shown(piece), 1, `${piece.id} at full strength before any selection`);

  b.click("chain-node-pine-a");
  const pieces = maplePieces();
  assert.ok(pieces.length > 0);
  for (const piece of pieces) assert.ok(shown(piece) <= 0.45, `${piece.id} is dimmed with its chain (${shown(piece)})`);
});

// The fixture with changes, without touching the shared copy.
/** @param {(s: any) => void} change */
function changedSnapshot(change) {
  const copy = JSON.parse(JSON.stringify(snapshot));
  change(copy);
  return copy;
}
const record = (s, id) => s.backlog.records.find((r) => r.id === id);
const opacityOf = (b, id) => b.items.find((x) => x.id === id)?.calls.findLast((c) => c[0] === "opacity")?.[1] ?? 1;
const koreaToday = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);

test("the Today strip counts what landed today, what waits on the captain, what runs, what is ready, and what is blocked", async () => {
  const task = (s, id) => s.tasks.find((t) => t.id === id);
  // The fixture's five workers, placed by hand: maple-preview-screen works, idle in its terminal
  // while a test run continues; maple-theme-tokens finished with an open PR and maple-button-labels
  // reported done with a PR, both ready to land; orchard-nav-style reported blocked and
  // orchard-export-check failed, both blocked.
  const changed = changedSnapshot((s) => {
    record(s, "orchard-seed-data").completion = { verb: "merged", date: koreaToday() };
    Object.assign(task(s, "maple-theme-tokens").current_state, { state: "done", detail: "finished" });
    const labels = task(s, "maple-button-labels");
    Object.assign(labels.hints, { pending_decision: false, open_decisions: [], last_event_text: "done: labels shipped" });
    labels.pr.url = "https://github.com/FlitCatz/maple-workshop/pull/43";
    task(s, "orchard-nav-style").hints.pending_decision = false;
    Object.assign(task(s, "orchard-export-check").current_state, { state: "failed", detail: "mirror check failed" });
  });
  const exec = async (cmd) => (cmd === "/bin/ps"
    ? { code: 0, stdout: "500 1 claude\n501 500 node --test tests/\n", stderr: "" }
    : { code: 1, stdout: "", stderr: "" });
  const b = await board({ snapshot: changed, exec,
    terminals: [{ address: "t1", state: "live", status: "idle", pid: 500, labels: { "firstmate.task": "fm-maple-preview-screen" } }] });
  const listings = [];
  b.view.readBackground({ notify() {}, spawn: (fn) => listings.push(fn({ notify() {} })) });
  await Promise.all(listings);
  b.redraw();
  const cell = (id) => b.text(`today-${id}`);
  assert.match(cell("done"), /^Done today 1/);
  // The three holds to answer now; held-since falls back to the filing date, days ago.
  assert.match(cell("waiting"), /^Waiting on you 3 oldest \d+d$/);
  assert.equal(cell("working"), "Working 1 1 background job");
  assert.match(cell("ready"), /^Ready to land 2\s*$/);
  assert.equal(cell("blocked"), "Blocked 2 1 failed");
  // A finished item from another day is not today's.
  const old = await board();
  assert.match(old.text("today-done"), /^Done today 0/);
});

test("NEXT MOVE shows an in-flight open decision ahead of queued holds and drafts an answer to its key", async () => {
  const b = await board({ snapshot: changedSnapshot((s) => {
    const nav = s.tasks.find((t) => t.id === "orchard-nav-style");
    nav.hints.last_event_text = "resolved [key=old-check]: The older check finished";
  }) });
  assert.match(b.text("today-waiting"), /^Waiting on you 3 oldest \d+d$/);
  assert.match(b.text("hold-now"), /^Answer now 3 /);
  assert.ok(b.ids.includes("card-maple-icon-set"));
  assert.match(b.text("next-move-card"), /orchard-nav-style/);
  assert.match(b.text("next-move"), /Next move, 1 of 3/);
  assert.equal(b.text("next-move-question"), "Pick the navigation style");
  b.click("next-opt-B");
  b.click("next-write");
  assert.deepEqual(b.drafts, [
    "[Board answer] orchard-nav-style [key=nav-style]: B (Top bar)",
    "[Board answer] orchard-nav-style [key=nav-style]:",
  ]);
});

test("NEXT MOVE hides when the only remaining holds are queued or the in-flight decisions are closed or terminal", async () => {
  const b = await board({ snapshot: changedSnapshot((s) => {
    const labels = s.tasks.find((t) => t.id === "maple-button-labels");
    const nav = s.tasks.find((t) => t.id === "orchard-nav-style");
    nav.hints.open_decisions = nav.hints.open_decisions.filter((d) => d.verb === "blocked");
    nav.hints.pending_decision = false;
    // Historical text from a resolved gate can still look like a decision request.
    nav.hints.last_event_text = "needs-decision [key=nav-style]: Pick the navigation style";
    // Task metadata can outlast the current backlog state. A matching decision is insufficient.
    record(s, "maple-button-labels").state = "queued";
    const preview = s.tasks.find((t) => t.id === "maple-preview-screen");
    preview.current_state.state = "done";
    preview.hints.open_decisions = labels.hints.open_decisions;
  }) });
  assert.match(b.text("today-waiting"), /^Waiting on you 3 oldest \d+d$/);
  assert.match(b.text("hold-now"), /^Answer now 3 /);
  assert.ok(b.ids.includes("card-maple-icon-set"));
  assert.ok(!b.ids.includes("next-move"));
});

test("NEXT MOVE keeps its card reference, Held color, and recommended option styling", async () => {
  // A plain Ledger frame, not an inverted band: the background, a bar in the held color, and the
  // recommended option as the one primary (solid) button among raised ones.
  const theme = { background: "#fefefe", solid: "#000000", raised: "#eeeeee", blocked: "#c93c2c", accent: "#1f62d0" };
  const styled = await board({ theme });
  assert.equal(styled.text("next-move-card"),
    `${styled.view.tags.get("orchard-atlas")} orchard-nav-style Rework the map navigation`);
  const fill = (id) => styled.items.find((x) => x.id === id).calls.find((c) => c[0] === "bg")[1];
  assert.equal(fill("next-move"), theme.background);
  assert.equal(fill("next-move-bar"), theme.blocked);
  assert.equal(fill("next-opt-A"), theme.solid);
  assert.equal(fill("next-opt-B"), theme.raised);
  assert.equal(fill("next-write"), theme.raised);
  // In-flight decisions still appear without Held calls.
  const none = await board({ snapshot: changedSnapshot((s) => {
    for (const id of ["maple-icon-set", "maple-tour-sketch", "maple-empty-state"]) record(s, id).hold_bucket = "aged";
  }) });
  assert.ok(none.ids.includes("next-move"));
  assert.match(none.text("today-waiting"), /^Waiting on you 0/);
});

test("for a topic whose oldest hold lists no options, Focus Enter answers with the topic's options", async () => {
  // The oldest preview-style hold only points at its sibling, which carries the question and options.
  const snapshot = changedSnapshot((s) => {
    record(s, "maple-tour-sketch").hold_reason = "[topic=preview-style] Same call as the empty state";
    record(s, "maple-tour-sketch").hold_set = "2026-11-01T08:00:00Z";
  });
  const b = await board({ snapshot });
  assert.match(b.text("group-preview-style"), /Choose the preview style/);
  b.click("focus-toggle");
  assert.equal(b.view.focusId, "maple-tour-sketch");
  b.keyDown("root", "enter");
  assert.deepEqual(b.drafts, ["[Board answer] maple-tour-sketch, maple-empty-state: A (Soft)"]);
});

test("every card carries a left bar in its column's status color, and a hold to answer now shows its wait", async () => {
  const theme = { idle: "#111111", working: "#222222", blocked: "#333333", done: "#444444", ansi1: "#555555", ansi2: "#2e8b57", unknown: "#666666" };
  const b = await board({ theme,
    snapshot: changedSnapshot((s) => { record(s, "maple-icon-set").hold_set = new Date(Date.now() - 135 * 60000).toISOString().slice(0, 19) + "Z"; }) });
  const barColor = (id) => b.items.find((x) => x.id === `bar-${id}`)?.calls.find((c) => c[0] === "bg")?.[1];
  assert.equal(barColor("maple-preview-screen"), theme.working);
  assert.equal(barColor("maple-icon-set"), theme.blocked);
  assert.equal(barColor("orchard-seed-data"), theme.done);
  assert.equal(barColor("maple-card-layout"), theme.ansi2);
  assert.equal(b.text("age-maple-icon-set"), "2h 15m");
  // Deferred holds keep their date and show no wait.
  assert.ok(!b.ids.includes("age-orchard-tile-refresh"));
});

test("Focus dims everything but the captain's calls, j/k move between them, and Enter drafts the recommended answer", async () => {
  const b = await board();
  // Keys reach Focus only while the Board itself holds the keyboard.
  b.keyDown("root", "f");
  assert.equal(b.view.focusMode, false);
  b.click("focus-toggle");
  assert.equal(b.view.focusMode, true);
  assert.ok(b.focusedOn("root"));
  assert.ok(b.ids.includes("focus-hint"));
  assert.equal(b.view.focusId, "maple-icon-set");
  assert.equal(opacityOf(b, "card-maple-preview-screen"), 0.22);
  assert.equal(opacityOf(b, "card-maple-icon-set"), 1);
  assert.equal(opacityOf(b, "card-orchard-tile-refresh"), 0.22, "a deferred hold steps back too");
  b.keyDown("root", "j");
  assert.equal(b.view.focusId, "maple-tour-sketch");
  b.keyDown("root", "j"); b.keyDown("root", "j");
  assert.equal(b.view.focusId, "maple-empty-state", "j stops at the last call");
  b.keyDown("root", "k"); b.keyDown("root", "k");
  assert.equal(b.view.focusId, "maple-icon-set");
  b.keyDown("root", "enter");
  assert.deepEqual(b.drafts, ["[Board answer] maple-icon-set: A (Rounded)"]);
  b.keyDown("root", "escape");
  assert.equal(b.view.focusMode, false);
  assert.equal(opacityOf(b, "card-maple-preview-screen"), 1);
  // Chains has no Focus.
  b.keyDown("root", "f");
  assert.equal(b.view.focusMode, true);
  b.view.setViewMode("chains", { notify() {} });
  assert.equal(b.view.focusMode, false);
});

test("in Focus a card inside a topic box with no captain's call is dimmed once, like any other card", async () => {
  // Both preview-style holds deferred: their topic box holds no captain's call.
  const b = await board({ snapshot: changedSnapshot((s) => {
    for (const id of ["maple-tour-sketch", "maple-empty-state"]) record(s, id).hold_bucket = "aged";
  }) });
  b.click("focus-toggle");
  assert.equal(b.view.focusMode, true);
  assert.ok(b.items.find((x) => x.id === "group-preview-style").childIds.includes("card-maple-tour-sketch"));
  // gpui-kit's opacity applies to the element and everything in it, so what shows is the product along the path.
  const parentOf = (id) => b.items.find((x) => x.childIds.includes(id))?.id;
  const shown = (id) => { let o = 1; for (let at = id; at; at = parentOf(at)) o *= opacityOf(b, at); return o; };
  assert.equal(opacityOf(b, "group-preview-style"), 0.22, "the box itself steps back with its cards");
  assert.equal(shown("card-maple-tour-sketch"), 0.22);
  assert.equal(shown("card-maple-empty-state"), 0.22);
  assert.equal(shown("card-maple-preview-screen"), 0.22);
});

test("a PR link shows the PR in the layout's PR panel, and in the browser without that panel or without the mod", async () => {
  const opened = [];
  const exec = async (cmd, args) => { if (cmd === "open") opened.push(args[0]); return { code: 1, stdout: "", stderr: "" }; };
  const url = "https://github.com/FlitCatz/maple-workshop/pull/42";
  const plain = (x) => JSON.parse(JSON.stringify(x));
  const panelLayout = { id: "root", children: [{ id: "panel", hidden: true, children: [{ id: "panel-body", active: "board",
    children: [{ id: "board" }, { id: "pr", content: { mod: "herdr-pr-viewer" } }] }] }] };
  // The herdr-pr-viewer panel contract: one shared request with a fresh `at`, then the panel is selected and shown.
  const before = Date.now();
  const inPanel = await board({ prViewer: true, exec, rootLayout: panelLayout });
  inPanel.click("pr-maple-theme-tokens");
  await inPanel.settle();
  const color = inPanel.view.colorOf("maple-workshop", {});
  assert.equal(inPanel.sharedSet.length, 1);
  const { key, value } = plain(inPanel.sharedSet[0]);
  assert.equal(key, "herdr-pr-viewer.show");
  assert.ok(value.at >= before && value.at <= Date.now(), "at is the click time");
  assert.deepEqual({ ...value, at: 0 }, { url, task: "maple-theme-tokens · maple-workshop", badge: { text: "MAW", color }, at: 0 });
  assert.deepEqual(plain(inPanel.commands), [
    { name: "layout.select", args: { stack: "panel-body", child: "pr" } },
    { name: "layout.show", args: { id: "panel" } },
  ]);
  assert.deepEqual(opened, []);
  // Clicking again is a new request.
  inPanel.click("pr-maple-theme-tokens");
  await inPanel.settle();
  assert.equal(inPanel.sharedSet.length, 2);
  // A layout without the PR panel opens the link in the browser and changes nothing in Herdr.
  const noPanel = await board({ prViewer: true, exec, rootLayout: { id: "root", children: [] } });
  noPanel.click("pr-maple-theme-tokens");
  await noPanel.settle();
  assert.deepEqual(opened, [url]);
  assert.deepEqual(noPanel.commands, []);
  assert.equal(noPanel.sharedSet.length, 0);
  // Without the mod (Herdr reads its missing mod.json as null), the panel stays untouched too.
  const without = await board({ exec, rootLayout: panelLayout });
  without.click("pr-maple-theme-tokens");
  await without.settle();
  assert.deepEqual(opened, [url, url]);
  assert.deepEqual(without.commands, []);
  assert.equal(without.sharedSet.length, 0);
});

test("below the board one tab strip holds Commands, Projects with its unhandled request count, and Checks", async () => {
  const store = memoryStore();
  const b = await board({ store });
  // The group sits below the task board, Commands open by default, the status on the strip's right.
  assert.ok(b.ids.indexOf("bottom-group") > b.ids.indexOf("board"));
  assert.deepEqual(b.ids.filter((id) => id.startsWith("bottom-tab-")), ["bottom-tab-commands", "bottom-tab-projects", "bottom-tab-checks"]);
  assert.ok(b.ids.includes("ask-memo") && !b.ids.includes("project-list") && !b.ids.includes("checks-list"));
  assert.ok(b.ids.includes("refresh"), "the update time rides on the strip");
  // Unhandled Board requests, such as Memos, stay counted on the Projects tab whichever tab is open.
  assert.ok(!b.ids.includes("projects-pending"));
  b.view.requests = [{ body: "[Board memo] project=maple-workshop: fictional note" }, { body: "[Board memo] project=(firstmate picks): another" }];
  b.redraw();
  assert.equal(b.text("projects-pending"), "2 pending");
  // Picking a tab shows it and is remembered; clicking it again folds the group, keeping the count.
  b.click("bottom-tab-projects");
  assert.ok(b.ids.includes("project-list") && !b.ids.includes("ask-memo"));
  assert.equal(store.getItem("bottomTab"), "projects");
  b.click("bottom-tab-projects");
  assert.ok(!b.ids.includes("project-list"));
  assert.equal(b.text("projects-pending"), "2 pending");
  b.click("bottom-tab-checks");
  assert.ok(b.ids.includes("checks-section"), "picking another tab unfolds the group");
  const again = await board({ store });
  assert.ok(again.ids.includes("checks-section"), "a new Board copy opens the remembered tab");
});

test("the NEXT MOVE card line brings its card into view and rings it in the held color, apart from the hover accent", async () => {
  const theme = { accent: "#1f62d0", blocked: "#c93c2c", border: "#dddddd" };
  const b = await board({ theme, store: memoryStore(), ui: { viewMode: "chains" } });
  b.view.folded.add("card:orchard-nav-style");
  b.view.collapsed.add("parked");
  b.redraw();
  b.click("next-move-card");
  assert.equal(b.view.viewMode, "kanban", "the card is revealed on Kanban");
  const ring = (id) => {
    const calls = b.items.find((x) => x.id === id).calls;
    return { color: calls.findLast((c) => c[0] === "border_color")[1], width: calls.findLast((c) => c[0] === "border")[1] };
  };
  // The pointed card wears the NEXT MOVE band's held color, not the accent hover and selection use.
  assert.deepEqual(ring("card-orchard-nav-style"), { color: theme.blocked, width: 2 });
  b.hover("card-maple-theme-tokens");
  assert.deepEqual(ring("card-maple-theme-tokens"), { color: theme.accent, width: 1 }, "hovering a chain card keeps the accent");
  assert.equal(ring("card-orchard-nav-style").color, theme.blocked);
  b.hover("card-maple-theme-tokens", false);
  assert.ok(b.ids.includes("open-orchard-nav-style-0"), "the folded card and column show open");
  assert.ok(b.scrollsOn("list-parked").length > 0, "the Parked list scrolls to it");
  assert.ok(b.focusedOn("root"));
  // The ring clears by itself after a few seconds; an older timer leaves a newer point alone.
  const first = b.timers.at(-1);
  assert.equal(first.ms, 4000);
  b.click("next-move-card");
  first.fn({ notify() {} });
  assert.equal(b.redraw() && ring("card-orchard-nav-style").color, theme.blocked);
  b.timers.at(-1).fn({ notify() {} });
  b.redraw();
  assert.deepEqual(ring("card-orchard-nav-style"), { color: theme.border, width: 1 });
  // Escape clears it sooner.
  b.click("next-move-card");
  b.keyDown("root", "escape");
  assert.deepEqual(ring("card-orchard-nav-style"), { color: theme.border, width: 1 });
});

test("Parked has its own status color, apart from Held, Blocked, Working, and Review", async () => {
  const theme = { idle: "#111111", working: "#222222", blocked: "#333333", done: "#444444", ansi1: "#555555", ansi5: "#7a45c8", unknown: "#666666" };
  const b = await board({ theme });
  const headRule = (col) => b.items.find((x) => x.id === `head-${col}`).calls.findLast((c) => c[0] === "border_color")[1];
  const bar = (id) => b.items.find((x) => x.id === `bar-${id}`).calls.find((c) => c[0] === "bg")[1];
  assert.equal(b.view.cards.find((c) => c.id === "orchard-nav-style").column, "parked");
  assert.equal(headRule("parked"), theme.ansi5);
  assert.equal(bar("orchard-nav-style"), theme.ansi5);
  // Held keeps the "needs the captain" color.
  assert.equal(headRule("held"), theme.blocked);
  assert.equal(bar("maple-icon-set"), theme.blocked);
  for (const col of ["held", "working", "review"].filter((c) => b.ids.includes(`head-${c}`))) {
    assert.notEqual(headRule(col), theme.ansi5, `${col} differs from Parked`);
  }
});

test("Queued uses the theme's green token (ansi2) across header, collapsed dot, card bar, and ready graph status, distinct from every other column", async () => {
  const theme = {
    idle: "#111111", working: "#222222", blocked: "#333333", done: "#444444",
    ansi1: "#555555", ansi2: "#2e8b57", ansi5: "#7a45c8", unknown: "#666666", muted: "#777777",
  };
  const b = await board({ theme });
  const headRule = (col) => b.items.find((x) => x.id === `head-${col}`).calls.findLast((c) => c[0] === "border_color")[1];
  const bar = (id) => b.items.find((x) => x.id === `bar-${id}`).calls.find((c) => c[0] === "bg")[1];

  // Expanded column header underline and card left bar use ansi2.
  assert.equal(b.view.cards.find((c) => c.id === "maple-card-layout").column, "queued");
  assert.equal(headRule("queued"), theme.ansi2);
  assert.equal(bar("maple-card-layout"), theme.ansi2);

  // Ready queued node in Dependency Inspector / Chains uses ansi2, while waiting stays blocked.
  const readyNode = { column: "queued", waitingIds: [] };
  const waitingNode = { column: "queued", waitingIds: ["maple-theme-tokens"] };
  assert.deepEqual([...b.view.nodeStatus(readyNode, theme, true)], ["ready", theme.ansi2]);
  assert.deepEqual([...b.view.nodeStatus(waitingNode, theme, true)], ["waiting", theme.blocked]);

  // Every other shown column uses a distinct color from Queued.
  for (const col of b.view.shownColumns().map((c) => c.id).filter((id) => id !== "queued")) {
    assert.notEqual(headRule(col), theme.ansi2, `${col} differs from Queued`);
  }

  // Collapsed Queued column dot uses ansi2.
  b.click("head-queued");
  const queuedCol = b.view.shownColumns().find((c) => c.id === "queued");
  const collapsedTree = b.view.column(queuedCol, theme, false, false);
  const dotColors = [];
  const collectDotColors = (node) => {
    if (!node || typeof node !== "object" || !node.node) return;
    const bg = node.node.calls.findLast((c) => c[0] === "bg")?.[1];
    if (bg) dotColors.push(bg);
    for (const k of node.node.kids) collectDotColors(k);
  };
  collectDotColors(collapsedTree);
  assert.deepEqual(dotColors, [theme.ansi2], "collapsed Queued dot uses ansi2");
});

test("a Held topic box wears a hairline, not the accent that marks hover, selection, and the search match", async () => {
  const theme = { accent: "#1f62d0", border: "#dddddd" };
  const b = await board({ theme });
  const outline = b.items.find((x) => x.id === "group-preview-style").calls.findLast((c) => c[0] === "border_color")[1];
  assert.equal(outline, theme.border);
});

test("the strip's status group sits at its right end, and a card's state row wraps instead of cutting a date off", async () => {
  const b = await board();
  // The update time's row is pushed to the end of the strip, away from the tabs.
  const status = b.items.find((x) => x.id === "board-status");
  assert.ok(status.childIds.includes("refresh"));
  assert.ok(status.calls.some((c) => c[0] === "justify_end"), "status group is right-aligned");
  assert.ok(!status.calls.some((c) => c[0] === "justify_between"));
  const stateRow = b.items.find((x) => x.id === "state-orchard-tile-refresh");
  assert.ok(stateRow.childIds.includes("until-orchard-tile-refresh"));
  assert.ok(stateRow.calls.some((c) => c[0] === "flex_wrap"), "the deferral date wraps to its own line in a narrow column");
});

test("preview props open Focus on a card or point at one, for screenshots without key presses", async () => {
  const theme = { accent: "#1f62d0", blocked: "#c93c2c" };
  const focus = await board({ theme, ui: { focus: "maple-tour-sketch" } });
  assert.equal(focus.view.focusMode, true);
  assert.ok(focus.ids.includes("focus-hint"));
  const point = await board({ theme, ui: { point: "maple-tour-sketch" } });
  assert.equal(point.view.pointedId, "maple-tour-sketch");
  const ring = point.items.find((x) => x.id === "card-maple-tour-sketch").calls.findLast((c) => c[0] === "border_color")[1];
  assert.equal(ring, theme.blocked);
});

test("worker completion keeps unfinished work in live Kanban columns", async () => {
  const tasks = ["ship-ready", "ship-held", "ship-paused", "closed-work"].map((id) => ({
    id, kind: "ship", mode: "no-mistakes",
    current_state: { state: "done" },
  }));
  tasks[0].pr = { url: "https://code.example.invalid/maple-workshop/pull/31" };
  const records = tasks.map(({ id }) => ({
    id, state: id === "closed-work" ? "done" : "in_flight",
    repo: "maple-workshop", title: id, structured: true,
  }));
  records[1].hold_kind = "external";
  records[1].hold_reason = "Waiting for the vendor release";
  records.push({
    id: "ship-dependent", state: "queued", repo: "maple-workshop", title: "ship-dependent", structured: true,
    unresolved_blocker_ids: ["ship-held"],
  });

  const b = await board({ snapshot: { schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks, backlog: { records } } });
  assert.deepEqual(Object.fromEntries(b.view.cards.map(({ id, column }) => [id, column])), {
    "ship-ready": "review",
    "ship-held": "held",
    "ship-paused": "paused",
    "closed-work": "done",
    "ship-dependent": "queued",
  });
  assert.match(b.text("waits-ship-dependent"), /Waits on ship-held/);
  assert.match(b.text("head-review"), /Review 1$/);
  assert.match(b.text("head-held"), /Held 1$/);
  assert.match(b.text("head-paused"), /Paused 1$/);
  assert.match(b.text("head-done"), /Done 1$/);
});

test("finished branches and open pull requests count as Ready to land until landed", async () => {
  const makeTask = (id, { kind = "ship", mode = "local-only", state = "done", detail = "ready", prUrl = null, lastEvent = "" } = {}) => ({
    id, kind, project: `${HOME}/projects/maple-workshop`, branch: `fm/${id}`, harness: "claude", backend: "hc",
    mode, yolo: false, spawn_gen: "s1", remote: null, secondmate_projects: [],
    paths: { home: HOME, meta: "", status_log: "", worktree: { path: "", present: false }, report: { path: "", present: false } },
    current_state: { state, source: state === "done" ? "status-log" : "none", detail, raw: detail, observed_at: "2026-11-17T03:00:00Z", freshness: "fresh" },
    endpoint: { target: null, exists: false, agent_alive: "not_checked", status: "absent", observed_at: "2026-11-17T03:00:00Z", freshness: "fresh" },
    pr: { url: prUrl, source: prUrl ? "status_event" : "absent", head: null },
    hints: { pending_decision: false, blocked_event: false, open_decisions: [], scout_report_present: false, last_event_text: lastEvent },
    actions: { watch: "", steer: "", return_channel_note: null },
    backlog: { id, state: "in_flight", kind, repo: "maple-workshop", title: id },
  });
  const tasks = [
    makeTask("local-ready", { mode: "local-only", state: "done", detail: "ready on fm/local-ready" }),
    makeTask("local-codex-ready", { mode: "local-only", state: "unknown", detail: "", lastEvent: "done [at=1]: ready on branch" }),
    makeTask("local-landed", { mode: "local-only", state: "done", detail: "ready on fm/local-landed" }),
    makeTask("local-working", { mode: "local-only", state: "working", detail: "implementing" }),
    makeTask("pr-open", { mode: "no-mistakes", state: "done", detail: "checks green: PR ready", prUrl: "https://github.com/FlitCatz/maple-workshop/pull/91" }),
    makeTask("pr-merged", { mode: "no-mistakes", state: "done", detail: "run passed: PR merged", prUrl: "https://github.com/FlitCatz/maple-workshop/pull/92" }),
    makeTask("pr-review-col", { mode: "no-mistakes", state: "unknown", detail: "", prUrl: "https://github.com/FlitCatz/maple-workshop/pull/93", lastEvent: "done: PR ready" }),
    makeTask("pr-recorded", { mode: "no-mistakes" }),
    makeTask("merge-recorded", { mode: "no-mistakes", state: "unknown" }),
    makeTask("scout-done", { kind: "scout", mode: "", state: "done", detail: "report ready" }),
    makeTask("scout-local-mode", { kind: "scout", mode: "local-only", state: "done", detail: "report ready" }),
  ];
  const records = tasks.map((t) => ({
    id: t.id, state: t.id === "local-landed" ? "done" : "in_flight", kind: t.kind, repo: "maple-workshop", title: t.id, structured: true,
    pr_url: t.id === "pr-recorded" ? "https://code.example.invalid/maple-workshop/pull/95" : null,
    merged: t.id === "merge-recorded" ? "2026-11-17" : null,
  }));
  const theme = { blocked: "#c93c2c", done: "#16a34a" };
  const b = await board({
    theme,
    snapshot: { schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks, backlog: { records } },
  });
  const card = (id) => b.view.cards.find((c) => c.id === id);
  const badge = (id) => b.items.find((x) => x.id === `ready-${id}`);

  // Local-only done & not landed -> Review with the same styling as PR waiting.
  assert.equal(card("local-ready").column, "review");
  assert.equal(card("local-ready").branchReady, true);
  assert.equal(card("local-ready").prWaiting, false);
  assert.equal(badge("local-ready")?.text, "Ready branch");
  assert.equal(badge("local-ready")?.calls.findLast((c) => c[0] === "text_color")?.[1], theme.blocked);
  assert.ok(!b.ids.includes("pr-local-ready"));

  // Unobservable local-only done & not landed -> Review column with Ready branch badge, counted once.
  assert.equal(card("local-codex-ready").column, "review");
  assert.equal(card("local-codex-ready").branchReady, true);
  assert.equal(badge("local-codex-ready")?.text, "Ready branch");

  // Local-only landed -> Done, no badge.
  assert.equal(card("local-landed").column, "done");
  assert.equal(card("local-landed").branchReady, false);
  assert.equal(badge("local-landed"), undefined);

  // Local-only still working -> Working, not ready.
  assert.equal(card("local-working").column, "working");
  assert.equal(card("local-working").branchReady, false);

  // An open PR stays in Review until it merges.
  assert.equal(card("pr-open").column, "review");
  assert.equal(card("pr-open").prWaiting, true);
  assert.equal(card("pr-open").branchReady, false);
  assert.equal(badge("pr-open")?.text, "PR waiting");
  assert.equal(badge("pr-open")?.calls.findLast((c) => c[0] === "text_color")?.[1], theme.blocked);
  assert.equal(card("pr-merged").column, "done");
  assert.equal(card("pr-merged").prWaiting, false);
  assert.equal(badge("pr-merged"), undefined);
  assert.equal(card("pr-review-col").column, "review");
  assert.equal(card("pr-review-col").prWaiting, false);
  assert.equal(card("pr-review-col").branchReady, false);
  assert.equal(card("pr-recorded").column, "review");
  assert.equal(card("merge-recorded").column, "done");

  // A scout without a recorded completion or a branch stays in Paused.
  assert.equal(card("scout-done").column, "paused");
  assert.equal(card("scout-done").prWaiting, false);
  assert.equal(card("scout-done").branchReady, false);
  assert.equal(badge("scout-done"), undefined);
  assert.equal(card("scout-local-mode").column, "paused");
  assert.equal(card("scout-local-mode").branchReady, false);

  // Each of the five Review cards counts once, even if it also has a readiness badge.
  assert.match(b.text("today-ready"), /^Ready to land 5\s*$/);
  assert.deepEqual([...b.view.nodeStatus(card("local-ready"), theme, true)], ["Ready branch", theme.done]);
  assert.deepEqual([...b.view.nodeStatus(card("pr-open"), theme, true)], ["PR waiting", theme.done]);
});

// The cards the Board draws, in drawing order: Kanban cards, and the Chains view's nodes and
// Independent cards. The keyboard cursor must walk exactly these, never a card that is not drawn.
const drawnCards = (b) => b.ids.filter((id) => /^(card-|chain-node-)/.test(id))
  .map((id) => id.replace(/^(card-|chain-node-)/, ""));
// Presses j until the cursor stops moving, returning every card it rested on.
const walkDown = (b) => {
  const seen = [b.view.cursorId];
  for (let i = 0; i < 100; i++) {
    b.keyDown("root", "j");
    if (b.view.cursorId === seen.at(-1)) return seen;
    seen.push(b.view.cursorId);
  }
  assert.fail("j never stopped at the last card");
};

test("fm-board mod.json is focusable and nextCommand focus moves keyboard focus onto the Board", async () => {
  const modJson = JSON.parse(await readFile(new URL("mods/fm-board/mod.json", root), "utf8"));
  assert.equal(modJson.focusable, true);
  const theme = { accent: "#1f62d0", border: "#dddddd", blocked: "#c93c2c" };
  const b = await board({ theme });
  assert.ok(!b.focusedOn("root"));
  assert.equal(b.view.cursorId, null);
  b.sendCommand("focus");
  assert.ok(b.focusedOn("root"));
  assert.equal(b.view.focusMode, false);
  const firstCard = drawnCards(b)[0];
  assert.equal(firstCard, "maple-welcome-tour");
  assert.equal(b.view.cursorId, firstCard);
  const ring = b.items.find((x) => x.id === `card-${firstCard}`).calls;
  assert.equal(ring.findLast((c) => c[0] === "border_color")[1], theme.accent);
  assert.equal(ring.findLast((c) => c[0] === "border")[1], 2);
});

test("Board keys j/k, h/l, and arrows move within/across columns, enter folds and unfolds without answering, and escape returns to terminal", async () => {
  const exec = async (cmd, args) => {
    if (cmd === "hc" && args[0] === "get" && args[1] === "t9w") {
      return { code: 0, stdout: JSON.stringify({ labels: { "firstmate.task": "fm-maple-preview-screen" } }), stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "" };
  };
  const changed = changedSnapshot((s) => {
    const t = s.tasks.find((x) => x.id === "maple-preview-screen");
    t.backend = "hc";
    t.endpoint.target = "default:t9w";
  });
  const b = await board({
    snapshot: changed,
    exec,
    focusedTarget: { space: "s1", tab: "tb1", pane: "p1", terminal: "t1" },
  });
  b.sendCommand("focus");
  const all = drawnCards(b);
  assert.ok(all.length >= 6);
  assert.equal(b.view.cursorId, "maple-welcome-tour");

  // l moves to queued; j / down move down and k / up move back up inside queued without crossing columns.
  b.keyDown("root", "l");
  assert.equal(b.view.cursorId, "orchard-map-labels");
  b.keyDown("root", "j");
  assert.equal(b.view.cursorId, "maple-card-layout");
  b.keyDown("root", "down");
  assert.equal(b.view.cursorId, "orchard-theme-sync");
  b.keyDown("root", "k");
  assert.equal(b.view.cursorId, "maple-card-layout");
  b.keyDown("root", "up");
  assert.equal(b.view.cursorId, "orchard-map-labels");
  // Stops at the first card of the current column (does not cross back into todo).
  b.keyDown("root", "up");
  assert.equal(b.view.cursorId, "orchard-map-labels");

  // Step to orchard-nav-style in parked with l: Enter folds and unfolds it like its fold row, NEVER answers, and keeps the outline on that exact card.
  const bTheme = await board({
    theme: { accent: "#1f62d0", border: "#dddddd", blocked: "#c93c2c", ansi1: "#cc0000" },
    focusedTarget: { space: "s1", tab: "tb1", pane: "p1", terminal: "t1" },
  });
  bTheme.sendCommand("focus");
  for (let i = 0; i < 4; i++) bTheme.keyDown("root", "l");
  assert.equal(bTheme.view.cursorId, "orchard-nav-style");
  assert.ok(bTheme.ids.includes("state-orchard-nav-style"));
  bTheme.keyDown("root", "enter");
  assert.equal(bTheme.view.cursorId, "orchard-nav-style");
  assert.ok(!bTheme.ids.includes("state-orchard-nav-style"), "Enter folds the selected card");
  assert.ok(bTheme.view.folded.has("card:orchard-nav-style"));
  assert.deepEqual(bTheme.drafts, [], "Enter outside Focus mode must never answer anything");
  const cardBorder = (inst, id) => {
    const calls = inst.items.find((x) => x.id === `card-${id}`).calls;
    return { color: calls.findLast((c) => c[0] === "border_color")[1], width: calls.findLast((c) => c[0] === "border")[1] };
  };
  assert.deepEqual(cardBorder(bTheme, "orchard-nav-style"), { color: "#1f62d0", width: 2 });
  assert.equal(cardBorder(bTheme, all[0]).width, 1);

  bTheme.keyDown("root", "enter");
  assert.ok(bTheme.ids.includes("state-orchard-nav-style"), "Enter again unfolds it");
  assert.ok(!bTheme.view.folded.has("card:orchard-nav-style"));

  // Step to a Held decision card with l: outside Focus mode, Enter folds it and NEVER answers.
  b.keyDown("root", "l");
  assert.equal(b.view.cursorId, "maple-icon-set");
  b.keyDown("root", "enter");
  assert.ok(!b.ids.includes("state-maple-icon-set"));
  assert.ok(!b.ids.includes("card-detail"), "Kanban draws no detail box above the columns");
  assert.deepEqual(b.drafts, [], "Enter outside Focus mode must never answer anything");
  b.keyDown("root", "enter");
  assert.ok(b.ids.includes("state-maple-icon-set"));

  // Escape with nothing open on the Board returns focus to the terminal.
  b.keyDown("root", "escape");
  assert.deepEqual(JSON.parse(JSON.stringify(b.commands.filter((c) => c.name === "pane.focus"))), [{ name: "pane.focus", args: { terminal: "t1" } }]);

  // o opens the selected card's worker terminal outside Focus mode too.
  b.keyDown("root", "l");
  b.keyDown("root", "j");
  assert.equal(b.view.cursorId, "maple-preview-screen");
  b.keyDown("root", "o");
  await b.settle();
  assert.ok(b.commands.some((c) => c.name === "agent.focus" && c.args?.terminal === "t9w"));
});

test("Board f enters Focus mode where Enter answers, and Escape closes Focus before returning to terminal", async () => {
  const b = await board({ focusedTarget: { space: "s1", tab: "tb1", pane: "p1", terminal: "t1" } });
  b.sendCommand("focus");
  b.keyDown("root", "f");
  assert.equal(b.view.focusMode, true);

  // Inside Focus mode, Enter keeps answering with the recommended option.
  b.keyDown("root", "enter");
  assert.deepEqual(b.drafts, ["[Board answer] maple-icon-set: A (Rounded)"]);

  // First Escape leaves Focus mode; second Escape returns to the terminal.
  b.keyDown("root", "escape");
  assert.equal(b.view.focusMode, false);
  assert.deepEqual(b.commands.filter((c) => c.name === "pane.focus"), []);
  b.keyDown("root", "escape");
  assert.deepEqual(JSON.parse(JSON.stringify(b.commands.filter((c) => c.name === "pane.focus"))), [{ name: "pane.focus", args: { terminal: "t1" } }]);
});

test("Chains view keyboard navigation moves across chain nodes, Enter opens detail, and Escape closes detail then returns to terminal", async () => {
  const b = await board({
    ui: { viewMode: "chains" },
    focusedTarget: { space: "s1", tab: "tb1", pane: "p1", terminal: "t2" },
  });
  b.sendCommand("focus");
  const chainCards = drawnCards(b);
  assert.ok(chainCards.length >= 2);
  assert.equal(b.view.cursorId, chainCards[0]);
  b.keyDown("root", "j");
  assert.equal(b.view.cursorId, chainCards[1]);
  b.keyDown("root", "enter");
  assert.equal(b.view.selectedCardId, chainCards[1]);
  assert.ok(b.ids.includes("chain-detail"));
  assert.deepEqual(b.drafts, []);

  // First Escape closes chain-detail; second returns to terminal.
  b.keyDown("root", "escape");
  assert.equal(b.view.selectedCardId, null);
  assert.ok(!b.ids.includes("chain-detail"));
  assert.deepEqual(b.commands.filter((c) => c.name === "pane.focus"), []);
  b.keyDown("root", "escape");
  assert.deepEqual(JSON.parse(JSON.stringify(b.commands.filter((c) => c.name === "pane.focus"))), [{ name: "pane.focus", args: { terminal: "t2" } }]);
});

test("Board j walks within a Kanban column and across drawn Chains cards, and scrolls Chains to the cursor's lane", async () => {
  const k = await board({});
  k.sendCommand("focus");
  assert.deepEqual(walkDown(k), ["maple-welcome-tour"]);
  k.keyDown("root", "l");
  assert.deepEqual(walkDown(k), [
    "orchard-map-labels", "maple-card-layout", "orchard-theme-sync", "maple-panel-polish", "maple-release-bundle",
  ]);

  const c = await board({ ui: { viewMode: "chains" } });
  c.click("head-independent");
  c.sendCommand("focus");
  const chains = drawnCards(c);
  assert.ok(chains.includes("orchard-map-labels") && chains.includes("maple-icon-set"));
  assert.deepEqual(walkDown(c), chains);

  // Each step scrolls the Chains board to the drawn lane (or drawer) holding the cursor.
  const c2 = await board({ ui: { viewMode: "chains" } });
  c2.sendCommand("focus");
  const lanes = c2.items.find((x) => x.id === "chains-board").childIds;
  while (c2.view.cursorId !== "orchard-map-labels") c2.keyDown("root", "j");
  assert.equal(c2.scrollsOn("chains-board").at(-1), lanes.indexOf("chain-lane-chain-2"));
  c2.keyDown("root", "k");
  assert.equal(c2.scrollsOn("chains-board").at(-1), lanes.indexOf("chain-lane-chain-1"));
});

test("Board skips folded Chains lanes and collapsed Kanban columns, and does nothing when every column is collapsed", async () => {
  const c = await board({ ui: { viewMode: "chains" } });
  c.click("head-chain-chain-1");
  assert.ok(!c.ids.includes("chain-node-maple-theme-tokens"), "the folded lane draws no nodes");
  c.sendCommand("focus");
  const chains = drawnCards(c);
  assert.deepEqual(chains, ["orchard-map-labels", "orchard-label-polish"]);
  assert.deepEqual(walkDown(c), chains);

  const k = await board({});
  k.click("head-held");
  k.click("head-working");
  k.sendCommand("focus");
  const kanban = drawnCards(k);
  assert.ok(!kanban.includes("maple-icon-set") && !kanban.includes("maple-preview-screen"), "collapsed columns draw no cards");
  k.keyDown("root", "l");
  assert.equal(k.view.cursorId, "orchard-map-labels");
  k.keyDown("root", "l");
  assert.equal(k.view.cursorId, "orchard-nav-style", "l skips collapsed held and working columns");
  k.keyDown("root", "h");
  assert.equal(k.view.cursorId, "orchard-map-labels", "h skips collapsed working and held columns");

  const none = await board({});
  for (const col of none.view.shownColumns()) none.click(`head-${col.id}`);
  none.sendCommand("focus");
  assert.deepEqual(drawnCards(none), []);
  assert.equal(none.view.cursorId, null);
  for (const key of ["j", "k", "h", "l", "down", "up", "left", "right"]) none.keyDown("root", key);
  assert.equal(none.view.cursorId, null);
  assert.deepEqual(drawnCards(none), [], "navigation keys open no collapsed column");
  none.keyDown("root", "enter");
  assert.deepEqual(drawnCards(none), [], "Enter with no selected card folds or opens nothing");
});

test("Board focus puts the cursor back in view when its card's topic group was folded", async () => {
  const b = await board({});
  b.sendCommand("focus");
  b.keyDown("root", "l");
  b.keyDown("root", "l");
  b.keyDown("root", "j");
  assert.equal(b.view.cursorId, "maple-tour-sketch");
  b.click("fold-group:preview-style");
  assert.ok(!drawnCards(b).includes("maple-tour-sketch"), "folding the group hides its cards");
  b.sendCommand("focus");
  assert.equal(b.view.cursorId, "maple-tour-sketch");
  assert.ok(drawnCards(b).includes("maple-tour-sketch"), "the cursor never rests on a card that is not drawn");
});

test("Kanban j/k and down/up stay within the current column and stop at its ends", async () => {
  const b = await board({});
  b.sendCommand("focus");
  assert.equal(b.view.cursorId, "maple-welcome-tour");
  b.keyDown("root", "j");
  b.keyDown("root", "down");
  assert.equal(b.view.cursorId, "maple-welcome-tour", "single-card column stops on j and down");
  b.keyDown("root", "k");
  b.keyDown("root", "up");
  assert.equal(b.view.cursorId, "maple-welcome-tour", "single-card column stops on k and up");

  // Multi-card column: queued has 5 cards.
  b.keyDown("root", "l");
  assert.equal(b.view.cursorId, "orchard-map-labels");
  b.keyDown("root", "k");
  assert.equal(b.view.cursorId, "orchard-map-labels", "k stops at first card without crossing to todo");
  for (let i = 0; i < 6; i++) b.keyDown("root", "j");
  assert.equal(b.view.cursorId, "maple-release-bundle", "j stops at last card without crossing to held or wrapping");
  for (let i = 0; i < 6; i++) b.keyDown("root", "k");
  assert.equal(b.view.cursorId, "orchard-map-labels", "k returns to first card and stops there");

  // Multi-section column: held crosses section headings within the same column and stops at its end.
  b.keyDown("root", "l");
  assert.deepEqual(walkDown(b), [
    "maple-icon-set", "maple-tour-sketch", "maple-empty-state",
    "orchard-license-renewal", "orchard-tile-refresh", "maple-old-palette",
    "orchard-label-polish", "maple-release-notes",
  ]);
  b.keyDown("root", "down");
  assert.equal(b.view.cursorId, "maple-release-notes", "down stops at the last card of held");
});

test("Kanban h/l and left/right preserve row, clamp to shorter columns, and stop at first/last columns", async () => {
  const b = await board({});
  b.sendCommand("focus");
  // At first column (todo): h / left do nothing.
  b.keyDown("root", "h");
  b.keyDown("root", "left");
  assert.equal(b.view.cursorId, "maple-welcome-tour");

  // Move to queued row 4 (5th card) -> held row 4 -> working (only 2 cards, clamps to row 1) -> parked row 1 -> paused (1 card, clamps to row 0) -> done row 0.
  b.keyDown("root", "right");
  for (let i = 0; i < 4; i++) b.keyDown("root", "j");
  assert.equal(b.view.cursorId, "maple-release-bundle");
  b.keyDown("root", "l");
  assert.equal(b.view.cursorId, "orchard-tile-refresh", "lands at row 4 in held");
  b.keyDown("root", "right");
  assert.equal(b.view.cursorId, "maple-preview-screen", "clamps row 4 to last card (row 1) of working");
  b.keyDown("root", "l");
  assert.equal(b.view.cursorId, "maple-button-labels", "lands at row 1 in parked");
  b.keyDown("root", "l");
  assert.equal(b.view.cursorId, "orchard-export-check", "clamps row 1 to last card (row 0) of paused");
  b.keyDown("root", "l");
  assert.equal(b.view.cursorId, "orchard-seed-data", "lands at row 0 in done");

  // At last column (done): l / right do nothing.
  b.keyDown("root", "l");
  b.keyDown("root", "right");
  assert.equal(b.view.cursorId, "orchard-seed-data");

  // Moving left from queued row 2 clamps to todo row 0; from held row 2 returns to queued row 2.
  b.keyDown("root", "left");
  b.keyDown("root", "h");
  b.keyDown("root", "h");
  b.keyDown("root", "h");
  assert.equal(b.view.cursorId, "maple-icon-set");
  b.keyDown("root", "j");
  b.keyDown("root", "j");
  assert.equal(b.view.cursorId, "maple-empty-state");
  b.keyDown("root", "left");
  assert.equal(b.view.cursorId, "orchard-theme-sync", "h from held row 2 lands on queued row 2");
  b.keyDown("root", "h");
  assert.equal(b.view.cursorId, "maple-welcome-tour", "h from queued row 2 clamps to todo row 0");
});

test("Kanban h/l skip empty non-optional columns and no-selection starts at the first card of the first non-empty expanded column", async () => {
  // Drop todo and working cards so non-optional columns todo and working are empty.
  const emptyCols = changedSnapshot((s) => {
    const drop = new Set(["maple-welcome-tour", "maple-theme-tokens", "maple-preview-screen"]);
    s.tasks = s.tasks.filter((t) => !drop.has(t.id));
    s.backlog.records = s.backlog.records.filter((r) => !drop.has(r.id));
  });

  // With no selection (cursorId === null), any of j/k/h/l/arrows selects the first card of the first non-empty expanded column (queued).
  for (const key of ["j", "k", "down", "up", "h", "l", "left", "right"]) {
    const b = await board({ snapshot: emptyCols });
    b.view.keys.focus();
    assert.equal(b.view.cursorId, null);
    b.keyDown("root", key);
    assert.equal(b.view.cursorId, "orchard-map-labels", `${key} with no selection picks first card of first non-empty expanded column`);
  }

  // When queued is also collapsed, no-selection skips empty todo and collapsed queued and lands on held[0];
  // and moving right from held skips empty working and lands in parked.
  const b2 = await board({ snapshot: emptyCols });
  b2.click("head-queued");
  b2.view.keys.focus();
  b2.keyDown("root", "h");
  assert.equal(b2.view.cursorId, "maple-icon-set", "skips empty todo and collapsed queued");
  b2.keyDown("root", "l");
  assert.equal(b2.view.cursorId, "orchard-nav-style", "l skips empty working column");
  b2.keyDown("root", "h");
  assert.equal(b2.view.cursorId, "maple-icon-set", "h skips empty working column");
});

test("Chains Enter on an Independent drawer card opens chain-detail and Escape closes it before returning to terminal", async () => {
  const b = await board({
    ui: { viewMode: "chains" },
    focusedTarget: { space: "s1", tab: "tb1", pane: "p1", terminal: "t3" },
  });
  b.click("head-independent");
  b.sendCommand("focus");
  const indep = b.view.independentCards();
  assert.ok(indep.length > 0);
  while (b.view.cursorId !== indep[0].id) b.keyDown("root", "j");
  b.keyDown("root", "enter");
  assert.equal(b.view.selectedCardId, indep[0].id);
  assert.ok(b.ids.includes("chain-detail"));
  b.keyDown("root", "escape");
  assert.equal(b.view.selectedCardId, null);
  assert.ok(!b.ids.includes("chain-detail"));
  assert.deepEqual(b.commands.filter((c) => c.name === "pane.focus"), []);
  b.keyDown("root", "escape");
  assert.deepEqual(JSON.parse(JSON.stringify(b.commands.filter((c) => c.name === "pane.focus"))), [{ name: "pane.focus", args: { terminal: "t3" } }]);
});

const firstmateLayout = JSON.parse(await readFile(new URL("layouts/firstmate.json", root), "utf8"));
const JOINED_RADII = { tl: 0, tr: 10, br: 10, bl: 0 };
const SQUARE_RADII = { tl: 0, tr: 0, br: 0, bl: 0 };
const CARD_RADII = { tl: 8, tr: 8, br: 8, bl: 8 };
const ROUNDED_RADII = { tl: 10, tr: 10, br: 10, bl: 10 };
const JOINED_BORDERS = { t: 0, r: 1, b: 0, l: 0 };
const PERIMETER_BORDERS = { t: 1, r: 1, b: 1, l: 1 };

function frameBorders(calls) {
  const widths = { t: 0, r: 0, b: 0, l: 0 };
  for (const [fn, v] of calls) {
    if (fn === "border") widths.t = widths.r = widths.b = widths.l = v;
    else if (fn === "border_t") widths.t = v;
    else if (fn === "border_r") widths.r = v;
    else if (fn === "border_b") widths.b = v;
    else if (fn === "border_l") widths.l = v;
  }
  return widths;
}

function frameRadii(calls) {
  const radii = { tl: 0, tr: 0, br: 0, bl: 0 };
  for (const [fn, v] of calls) {
    if (fn === "rounded") radii.tl = radii.tr = radii.br = radii.bl = v;
    else if (fn === "rounded_l") radii.tl = radii.bl = v;
    else if (fn === "rounded_r") radii.tr = radii.br = v;
    else if (fn === "rounded_t") radii.tl = radii.tr = v;
    else if (fn === "rounded_b") radii.bl = radii.br = v;
    else if (fn === "rounded_tl") radii.tl = v;
    else if (fn === "rounded_tr") radii.tr = v;
    else if (fn === "rounded_br") radii.br = v;
    else if (fn === "rounded_bl") radii.bl = v;
  }
  return radii;
}

function framePadding(calls) {
  const pad = { t: 0, r: 0, b: 0, l: 0 };
  for (const [fn, v] of calls) {
    if (fn === "p") pad.t = pad.r = pad.b = pad.l = v;
    else if (fn === "px") pad.l = pad.r = v;
    else if (fn === "py") pad.t = pad.b = v;
    else if (fn === "pt") pad.t = v;
    else if (fn === "pr") pad.r = v;
    else if (fn === "pb") pad.b = v;
    else if (fn === "pl") pad.l = v;
  }
  return pad;
}

test("Board panel-frame in the Firstmate sheet with Pane gaps Off omits the second left border and outer dark inset, flattens inner section boxes, and keeps a right-edge focus cue", async () => {
  const theme = { accent: "#1f62d0", border: "#dddddd", background: "#ffffff", canvas: "#f7f7f7" };
  const b = await board({ theme, rootLayout: firstmateLayout, layoutChoices: { pane_gaps: "off" } });
  b.view.size = { width: 1280, height: 800 };
  b.redraw();
  const byId = (id) => b.items.find((x) => x.id === id);
  const frameCalls = () => byId("panel-frame").calls;
  const borderState = () => ({
    widths: frameBorders(frameCalls()),
    radii: frameRadii(frameCalls()),
    bg: frameCalls().findLast((c) => c[0] === "bg")?.[1],
    color: frameCalls().findLast((c) => c[0] === "border_color")?.[1],
  });

  assert.deepEqual(borderState(), { widths: JOINED_BORDERS, radii: JOINED_RADII, bg: theme.background, color: theme.border });
  assert.equal(byId("root").calls.findLast((c) => c[0] === "bg")?.[1], theme.background);
  assert.deepEqual(framePadding(byId("root").calls), { t: 0, r: 0, b: 0, l: 0 });
  assert.equal(byId("root").calls.findLast((c) => c[0] === "gap")?.[1], undefined);

  // Inner sections sit flush on the sheet background without rounded enclosing frames, while keeping interior spacing.
  assert.deepEqual(frameRadii(byId("today").calls), SQUARE_RADII);
  assert.deepEqual(frameBorders(byId("today").calls), { t: 0, r: 0, b: 1, l: 0 });
  assert.deepEqual(frameRadii(byId("next-move").calls), SQUARE_RADII);
  assert.deepEqual(frameBorders(byId("next-move").calls), { t: 0, r: 0, b: 1, l: 0 });
  assert.deepEqual(frameRadii(byId("board-section").calls), SQUARE_RADII);
  assert.deepEqual(frameBorders(byId("board-section").calls), { t: 0, r: 0, b: 0, l: 0 });
  assert.deepEqual(framePadding(byId("board-section").calls), { t: 6, r: 8, b: 6, l: 8 });
  assert.deepEqual(frameRadii(byId("bottom-group").calls), SQUARE_RADII);
  assert.deepEqual(frameBorders(byId("bottom-group").calls), { t: 1, r: 0, b: 0, l: 0 });
  assert.deepEqual(framePadding(byId("bottom-group").calls), { t: 6, r: 8, b: 6, l: 8 });

  b.sendCommand("focus");
  assert.deepEqual(borderState(), { widths: JOINED_BORDERS, radii: JOINED_RADII, bg: theme.background, color: theme.accent });

  // Focusing a Board input keeps the right-edge focus cue lit after keys loses direct focus, until blur.
  b.focused.push({});
  b.view.search.emit("focus");
  b.redraw();
  assert.deepEqual(borderState(), { widths: JOINED_BORDERS, radii: JOINED_RADII, bg: theme.background, color: theme.accent });
  b.view.search.emit("blur");
  b.redraw();
  assert.deepEqual(borderState(), { widths: JOINED_BORDERS, radii: JOINED_RADII, bg: theme.background, color: theme.border });

  // Open split views keep the joined frame and sheet background across the whole panel.
  b.click("dep-inspector-toggle");
  b.sendCommand("focus");
  const frame = byId("panel-frame");
  assert.ok(frame.childIds.includes("root") && frame.childIds.includes("inspector-wrap"));
  assert.deepEqual(borderState(), { widths: JOINED_BORDERS, radii: JOINED_RADII, bg: theme.background, color: theme.accent });
});

test("Board panel-frame keeps a full 1px perimeter rounded to 10, canvas inset, and rounded section frames inside each Pane gaps preset and outside the joined sheet", async () => {
  const theme = { accent: "#1f62d0", border: "#dddddd", background: "#ffffff", canvas: "#f7f7f7" };
  const cases = [
    ...["4", "8", "12"].map((gaps) => ({ rootLayout: firstmateLayout, layoutChoices: { pane_gaps: gaps } })),
    { rootLayout: null, layoutChoices: {} },
    { rootLayout: { id: "root", type: "row", children: [{ id: "board", type: "block", content: { mod: "fm-board" } }] }, layoutChoices: {} },
  ];
  for (const { rootLayout, layoutChoices } of cases) {
    const b = await board({ theme, rootLayout, layoutChoices });
    b.view.size = { width: 1280, height: 800 };
    b.redraw();
    const byId = (id) => b.items.find((x) => x.id === id);
    const frameState = () => {
      const calls = byId("panel-frame").calls;
      return {
        widths: frameBorders(calls),
        radii: frameRadii(calls),
        bg: calls.findLast((c) => c[0] === "bg")?.[1],
        color: calls.findLast((c) => c[0] === "border_color")?.[1],
      };
    };
    const label = JSON.stringify(layoutChoices) + (rootLayout === firstmateLayout ? " firstmate" : " other layout");
    assert.deepEqual(frameState(), { widths: PERIMETER_BORDERS, radii: ROUNDED_RADII, bg: theme.canvas, color: theme.border }, label);
    assert.equal(byId("root").calls.findLast((c) => c[0] === "bg")?.[1], theme.canvas, label);
    assert.deepEqual(framePadding(byId("root").calls), { t: 2.5, r: 8, b: 3, l: 8 }, label);
    assert.deepEqual(frameRadii(byId("today").calls), CARD_RADII, label);
    assert.deepEqual(frameBorders(byId("today").calls), PERIMETER_BORDERS, label);
    assert.deepEqual(frameRadii(byId("board-section").calls), CARD_RADII, label);
    assert.deepEqual(frameBorders(byId("board-section").calls), PERIMETER_BORDERS, label);
    assert.deepEqual(frameRadii(byId("bottom-group").calls), CARD_RADII, label);
    assert.deepEqual(frameBorders(byId("bottom-group").calls), PERIMETER_BORDERS, label);
    b.sendCommand("focus");
    assert.deepEqual(frameState(), { widths: PERIMETER_BORDERS, radii: ROUNDED_RADII, bg: theme.canvas, color: theme.accent }, label);
  }
});

test("Board panel-frame schedules a next-frame redraw on mouse_down_out while focused so clicking away clears the accent border", async () => {
  const theme = { accent: "#1f62d0", border: "#dddddd", canvas: "#f7f7f7" };
  const b = await board({ theme });
  const frameCalls = () => b.items.find((x) => x.id === "panel-frame").calls;
  const frameColor = () => frameCalls().findLast((c) => c[0] === "border_color")?.[1];
  const mouseDownOut = () => frameCalls().findLast((c) => c[0] === "on_mouse_down_out")?.[1];

  assert.equal(frameColor(), theme.border);
  assert.equal(mouseDownOut(), undefined);

  b.sendCommand("focus");
  assert.equal(frameColor(), theme.accent);
  const handler = mouseDownOut();
  assert.equal(typeof handler, "function");

  let notified = 0;
  const timersBefore = b.timers.length;
  const afterCalls = [];
  const pressCx = {
    notify() { notified += 1; },
    timer: { after(ms, fn) { afterCalls.push({ ms, fn }); b.timers.push({ ms, fn }); } },
  };
  handler({}, pressCx);
  assert.equal(notified, 0);
  assert.equal(b.timers.length, timersBefore + 1);
  assert.equal(afterCalls[0].ms, 0);

  // Focus moves to the clicked pane before the next-frame callback notifies and redraws.
  b.focused.push({});
  b.timers.at(-1).fn({ notify() { notified += 1; } });
  assert.equal(notified, 1);
  b.redraw();
  assert.equal(frameColor(), theme.border);
  assert.equal(mouseDownOut(), undefined);
});

test("clicking or double-clicking a Kanban card only selects it and focuses the Board, and inner controls stop propagation", async () => {
  const theme = { accent: "#1f62d0", border: "#dddddd", canvas: "#f7f7f7" };
  const b = await board({
    theme,
    prViewer: true,
    rootLayout: { id: "root", children: [{ id: "pr" }] },
    terminals: [{ address: "t1", state: "live", labels: { "firstmate.task": "fm-maple-preview-screen" } }],
  });
  b.view.size = { width: 1280, height: 800 };
  b.redraw();
  const layout = () => b.ids.filter((id) => id !== "panel-frame");

  assert.ok(!b.focusedOn("root"));
  const before = layout();
  const timersBefore = b.timers.length;
  b.click("card-maple-card-layout");
  assert.equal(b.view.cursorId, "maple-card-layout");
  assert.ok(b.focusedOn("root"));
  // Nothing is inserted, removed, folded, or deferred, so a double-click's second press hits the same card.
  assert.deepEqual(layout(), before);
  assert.equal(b.timers.length, timersBefore);

  b.click("card-maple-card-layout", { click_count: 2 });
  assert.equal(b.view.cursorId, "maple-card-layout");
  assert.deepEqual(layout(), before);
  assert.deepEqual(b.drafts, []);

  // j/k/h/l continue from the clicked card's cursor position.
  b.keyDown("root", "j");
  assert.equal(b.view.cursorId, "orchard-theme-sync");

  // Inner controls inside a card stop propagation so clicking them does not also select the card.
  const probePropagation = (id) => {
    const item = b.items.find((x) => x.id === id);
    assert.ok(item?.click, `missing click handler for ${id}`);
    let stopped = 0;
    item.click({}, { notify() {}, stop_propagation() { stopped += 1; }, spawn() {}, timer: { after() {}, every() {} } });
    assert.equal(stopped, 1, `${id} must call stop_propagation()`);
  };
  for (const id of [
    "fold-card:maple-theme-tokens",
    "ask-card-card:maple-theme-tokens",
    "blocks-maple-theme-tokens",
    "waits-maple-card-layout",
    "pr-maple-theme-tokens",
    "files-maple-preview-screen",
    "peek-maple-preview-screen",
    "open-maple-preview-screen",
    "opt-card:orchard-license-renewal-B",
    "open-orchard-nav-style-1",
  ]) {
    probePropagation(id);
  }
});

test("clicking a card's title folds or unfolds it once, selects it, and focuses the Board, even on a double-click", async () => {
  const b = await board();
  assert.ok(b.ids.includes("state-maple-card-layout"));
  assert.ok(!b.focusedOn("root"));

  b.click("fold-card:maple-card-layout");
  assert.ok(!b.ids.includes("state-maple-card-layout"));
  assert.equal(b.view.cursorId, "maple-card-layout");
  assert.ok(b.focusedOn("root"));
  b.click("fold-card:maple-card-layout", { click_count: 2 });
  assert.ok(!b.ids.includes("state-maple-card-layout"), "the second press of a double-click keeps the fold");

  // A folded card shows only its title row: clicking it unfolds it and moves the cursor there.
  b.click("card-orchard-theme-sync");
  assert.equal(b.view.cursorId, "orchard-theme-sync");
  b.click("fold-card:maple-card-layout");
  assert.ok(b.ids.includes("state-maple-card-layout"));
  assert.equal(b.view.cursorId, "maple-card-layout");
  b.click("fold-card:maple-card-layout", { click_count: 2 });
  assert.ok(b.ids.includes("state-maple-card-layout"), "the second press of a double-click keeps it open");

  // Enter then folds the card that was clicked, as its title does.
  b.keyDown("root", "enter");
  assert.ok(!b.ids.includes("state-maple-card-layout"));

  // In Focus a call's title moves Focus to it like j/k and leaves the saved folds alone.
  b.click("focus-toggle");
  b.click("fold-card:maple-tour-sketch");
  assert.equal(b.view.focusId, "maple-tour-sketch");
  assert.ok(!b.view.folded.has("card:maple-tour-sketch"));
});

test("clicking an Independent drawer card's title in Chains selects it and folds or unfolds it as drawn", async () => {
  const b = await board({ ui: { viewMode: "chains" } });
  b.click("head-independent");
  const x = b.view.independentCards()[0].id;
  assert.ok(b.ids.includes(`state-${x}`));
  assert.notEqual(b.view.selectedCardId, x);

  b.click(`fold-card:${x}`);
  assert.equal(b.view.selectedCardId, x);
  assert.equal(b.view.cursorId, x);
  assert.ok(b.focusedOn("root"));
  assert.ok(!b.ids.includes(`state-${x}`), "the click folds the card it selected, in the drawer and its detail");
  assert.ok(b.view.folded.has(`card:${x}`));

  b.click(`fold-card:${x}`);
  assert.ok(b.ids.includes(`state-${x}`));
  assert.ok(!b.view.folded.has(`card:${x}`));
});

test("? puts the selected or focused card in the firstmate input like its Ask icon", async () => {
  const b = await board();
  b.click("card-maple-card-layout");
  b.keyDown("root", "/", { shift: true }, "?");
  assert.deepEqual(b.drafts, ["`[Board card] maple-card-layout: Align card layout with tokens`"]);
  b.click("ask-card-card:maple-card-layout");
  assert.equal(b.drafts[1], b.drafts[0], "the key and the Ask icon draft the same text");

  // A plain / is not the ask key.
  b.keyDown("root", "/", {}, "/");
  assert.equal(b.drafts.length, 2);

  // In Focus, ? asks about the focused call.
  b.click("focus-toggle");
  assert.equal(b.view.focusId, "maple-icon-set");
  assert.ok(b.text("focus-hint").includes("ask firstmate"));
  b.keyDown("root", "/", { shift: true }, "?");
  assert.equal(b.drafts.at(-1), "`[Board card] maple-icon-set: Choose the icon set`");
});

test("in Focus a click on a captain's call moves Focus to it like j/k", async () => {
  const b = await board();
  b.click("focus-toggle");
  assert.equal(b.view.focusId, "maple-icon-set");
  const cursorBefore = b.view.cursorId;

  b.click("card-maple-tour-sketch");
  assert.equal(b.view.focusId, "maple-tour-sketch");
  assert.equal(b.view.cursorId, cursorBefore);
  assert.ok(b.focusedOn("root"));
  // j continues from the clicked call, as it would after reaching it with j.
  b.keyDown("root", "j");
  assert.equal(b.view.focusId, "maple-empty-state");

  // A card that is not a captain's call stays out of reach in Focus, as it is for j/k.
  b.click("card-maple-preview-screen");
  assert.equal(b.view.focusId, "maple-empty-state");

  // One Esc leaves Focus.
  b.keyDown("root", "escape");
  assert.equal(b.view.focusMode, false);
});

test("chainNodeSelection keeps double-click open and Chains node click updates cursor", async () => {
  const b = await board({ ui: { viewMode: "chains" } });
  assert.equal(b.chainNodeSelection(null, "A", 1), "A");
  assert.equal(b.chainNodeSelection("A", "B", 1), "B");
  assert.equal(b.chainNodeSelection("A", "A", 1), null);
  assert.equal(b.chainNodeSelection("A", "A", 2), "A");

  b.click("chain-node-maple-card-layout");
  assert.equal(b.view.cursorId, "maple-card-layout");
  assert.equal(b.view.selectedCardId, "maple-card-layout");
  assert.ok(b.ids.includes("chain-detail"));

  // Double-click keeps chain-detail open rather than toggling it closed.
  b.click("chain-node-maple-card-layout", { click_count: 2 });
  assert.equal(b.view.selectedCardId, "maple-card-layout");
  assert.ok(b.ids.includes("chain-detail"));
});

test("Board Esc returnToTerminal and openWorker redraw immediately and on next tick when moving focus away", async () => {
  const theme = { accent: "#1f62d0", border: "#dddddd", canvas: "#f7f7f7" };
  const b = await board({
    theme,
    focusedTarget: { space: "s1", tab: "tb1", pane: "p1", terminal: "t1" },
  });
  b.sendCommand("focus");
  const frameColor = () => b.items.find((x) => x.id === "panel-frame").calls.findLast((c) => c[0] === "border_color")?.[1];
  assert.equal(frameColor(), theme.accent);

  let notified = 0;
  const timersBefore = b.timers.length;
  b.items.find((x) => x.id === "root").keyDown(
    { key: "escape", modifiers: {} },
    {
      notify() { notified += 1; },
      stop_propagation() {},
      timer: { after(ms, fn) { b.timers.push({ ms, fn }); } },
    },
  );
  assert.deepEqual(JSON.parse(JSON.stringify(b.commands.filter((c) => c.name === "pane.focus"))), [{ name: "pane.focus", args: { terminal: "t1" } }]);
  assert.equal(notified, 1);
  assert.equal(b.timers.length, timersBefore + 1);
  assert.equal(b.timers.at(-1).ms, 0);

  b.focused.push({});
  b.timers.at(-1).fn({ notify() { notified += 1; } });
  assert.equal(notified, 2);
  b.redraw();
  assert.equal(frameColor(), theme.border);
});

test("Board panel-frame schedules a next-frame redraw on key_down while focused without swallowing keys", async () => {
  const theme = { accent: "#1f62d0", border: "#dddddd", canvas: "#f7f7f7" };
  const b = await board({ theme });
  const frameCalls = () => b.items.find((x) => x.id === "panel-frame").calls;
  const frameColor = () => frameCalls().findLast((c) => c[0] === "border_color")?.[1];
  const frameKeyDown = () => frameCalls().findLast((c) => c[0] === "on_key_down")?.[1];

  assert.equal(frameColor(), theme.border);
  assert.equal(frameKeyDown(), undefined);

  b.sendCommand("focus");
  assert.equal(frameColor(), theme.accent);
  const handler = frameKeyDown();
  assert.equal(typeof handler, "function");

  let notified = 0;
  let stopped = 0;
  const timersBefore = b.timers.length;
  const afterCalls = [];
  const keyCx = {
    notify() { notified += 1; },
    stop_propagation() { stopped += 1; },
    timer: { after(ms, fn) { afterCalls.push({ ms, fn }); b.timers.push({ ms, fn }); } },
  };
  handler({ key: "left", modifiers: { platform: true, alt: true } }, keyCx);
  assert.equal(stopped, 0);
  assert.equal(notified, 0);
  assert.equal(b.timers.length, timersBefore + 1);
  assert.equal(afterCalls[0].ms, 0);

  // Root key handler also lets unhandled pane-navigation modifiers pass through to panel-frame.
  b.items.find((x) => x.id === "root").keyDown({ key: "left", modifiers: { platform: true, alt: true } }, keyCx);
  assert.equal(stopped, 0);

  // Once focus moves out before the next tick, the deferred notify clears the accent border.
  b.focused.push({});
  b.timers.at(-1).fn({ notify() { notified += 1; } });
  assert.equal(notified, 1);
  b.redraw();
  assert.equal(frameColor(), theme.border);
  assert.equal(frameKeyDown(), undefined);
});

test("Done search matches older Done records beyond the 20 most recent and caps results to the newest 20", async () => {
  const pad = (n) => String(n).padStart(2, "0");
  // 25 Done records in backlog order (done-01 oldest .. done-25 newest).
  // done-01..done-22 carry "early-batch"; only done-01 carries "needle"; all carry "finished".
  const records = Array.from({ length: 25 }, (_, i) => {
    const n = i + 1;
    const id = `done-${pad(n)}`;
    const tags = ["finished", ...(n <= 22 ? ["early-batch"] : []), ...(n === 1 ? ["needle"] : [])];
    return {
      id,
      state: "done",
      done: true,
      repo: n === 1 ? "orchard-atlas" : "maple-workshop",
      title: `Completed item ${pad(n)} ${tags.join(" ")}`,
      structured: true,
    };
  });
  const b = await board({
    snapshot: { schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks: [], backlog: { records } },
  });

  // Without search, Done shows the 20 most recent cards, newest first.
  const unfiltered = Array.from(b.view.cardsIn("done"), (c) => c.id);
  assert.equal(unfiltered.length, 20);
  assert.equal(unfiltered[0], "done-25");
  assert.equal(unfiltered.at(-1), "done-06");
  assert.ok(!unfiltered.includes("done-01"));

  // Searching finds the oldest Done record that was outside the unfiltered top-20 window.
  b.view.search.set_value("needle");
  b.click("search-find");
  assert.deepEqual(matches(b.view), ["done-01"]);
  assert.ok(b.ids.includes("card-done-01"), "matched older Done card is drawn");

  // Respects the selected Kanban project tab alongside Done search.
  b.view.kanbanProjectTab = "maple-workshop";
  b.redraw();
  assert.deepEqual(matches(b.view), []);
  b.view.kanbanProjectTab = "orchard-atlas";
  b.redraw();
  assert.deepEqual(matches(b.view), ["done-01"]);
  b.view.kanbanProjectTab = null;

  // When more than 20 Done records match, search returns the 20 most recent matches in newest-first order.
  b.view.search.set_value("early-batch");
  b.click("search-find");
  const earlyMatches = matches(b.view);
  assert.equal(earlyMatches.length, 20);
  assert.equal(earlyMatches[0], "done-22");
  assert.equal(earlyMatches.at(-1), "done-03");
});

test("card draft clicks exercise real insertCardText and pasteToFirstmate through focus loss, restore failure, and cleanup", async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), "fm-board-paste-"));
  const binDir = join(tempDir, "bin");
  const clipFile = join(tempDir, "clip.txt");
  const countFile = join(tempDir, "count.txt");
  const failCopyFile = join(tempDir, "fail-pbcopy");
  const savedPaths = [];
  await mkdir(binDir, { recursive: true });
  await writeFile(clipFile, "original clipboard");
  await writeFile(countFile, "10\n");
  await writeFile(join(binDir, "pbpaste"), "#!/bin/sh\ncat \"$CLIP_FILE\"\n");
  await writeFile(
    join(binDir, "pbcopy"),
    "#!/bin/sh\nif [ -f \"$FAIL_PBCOPY\" ]; then\n  echo \"pbcopy restore error\" >&2\n  exit 1\nfi\ncat > \"$CLIP_FILE\"\nn=$(cat \"$COUNT_FILE\")\nprintf '%s\\n' \"$((n + 1))\" > \"$COUNT_FILE\"\n",
  );
  await chmod(join(binDir, "pbpaste"), 0o755);
  await chmod(join(binDir, "pbcopy"), 0o755);
  t.after(async () => {
    for (const p of savedPaths) await rm(p, { force: true });
    await rm(tempDir, { recursive: true, force: true });
  });

  const readClip = () => readFile(clipFile, "utf8");
  const fileExists = async (p) => { try { await access(p); return true; } catch { return false; } };

  let pbTypes = "«class utf8», 18";
  let currentFocus = { terminal: "w1:other" };
  let terminalLive = true;
  let loseFocusOnCopy = false;
  const inboxCalls = [];

  const ok = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
  const exec = async (cmd, args = []) => {
    if (cmd === "hc") {
      if (!terminalLive) return { code: 1, stdout: "", stderr: "" };
      if (args[0] === "ls") return ok({ terminals: [{ address: FIRSTMATE_TERMINAL, state: "live" }] });
      if (args[0] === "get" && args[1] === FIRSTMATE_TERMINAL) {
        return ok({ state: "live", pid: 100, foreground: { pid: FIRSTMATE_PID } });
      }
      return { code: 1, stdout: "", stderr: "" };
    }
    const scriptArg = args.find((a) => String(a).includes("/bin/fm-inbox.sh"));
    if (scriptArg) {
      const sub = args[args.indexOf(scriptArg) + 1];
      if (sub === "ready") {
        return terminalLive
          ? ok({ lock: { state: "held", live_harness: true, pid: FIRSTMATE_PID } })
          : { code: 1, stdout: "", stderr: "" };
      }
      if (sub === "note") {
        inboxCalls.push([sub, ...args]);
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "" };
    }
    if (cmd === "/usr/bin/env" && args.includes("osascript")) {
      const expr = args.at(-1);
      if (expr.includes("changeCount")) return { code: 0, stdout: await readFile(countFile, "utf8"), stderr: "" };
      if (expr.includes("clipboard info")) return { code: 0, stdout: `${pbTypes}\n`, stderr: "" };
    }
    if (cmd === "/usr/bin/env" && args[1] === "sh") {
      const script = args[args.indexOf("-c") + 1];
      let res;
      try {
        const out = await runFile("sh", args.slice(2), {
          env: {
            PATH: `${binDir}:/usr/bin:/bin`,
            TMPDIR: tempDir,
            LC_ALL: "en_US.UTF-8",
            CLIP_FILE: clipFile,
            COUNT_FILE: countFile,
            FAIL_PBCOPY: failCopyFile,
          },
          encoding: "utf8",
        });
        res = { code: 0, stdout: out.stdout, stderr: out.stderr };
      } catch (e) {
        res = { code: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? String(e.message ?? e) };
      }
      if (res.code === 0 && script.includes("pbpaste >") && res.stdout) savedPaths.push(res.stdout);
      if (res.code === 0 && loseFocusOnCopy && script.includes("| pbcopy")) {
        currentFocus = { terminal: "w1:stolen" };
      }
      return res;
    }
    return { code: 1, stdout: "", stderr: "" };
  };

  const b = await board({ exec, focusedTarget: () => currentFocus, stubInsert: false });
  const waitTimer = async (ms) => {
    for (let i = 0; i < 400; i++) {
      const idx = b.timers.findIndex((x) => x.ms === ms);
      if (idx >= 0) return b.timers.splice(idx, 1)[0];
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.fail(`expected ${ms}ms timer`);
  };
  const pasteCommands = () => b.commands.filter((c) => c.name === "terminal.paste");

  // 1. Happy path from a real card option click: focuses firstmate, pastes draft with trailing space,
  // restores the original clipboard after 300ms, deletes temp file, and releases the pasting lock.
  b.click("opt-card:maple-icon-set-A");
  const focusTimer1 = await waitTimer(100);
  assert.equal(b.commands.at(-1)?.name, "agent.focus");
  assert.equal(b.commands.at(-1)?.args?.terminal, FIRSTMATE_TERMINAL);
  currentFocus = { terminal: FIRSTMATE_TERMINAL };
  focusTimer1.fn();
  const restoreTimer1 = await waitTimer(300);
  assert.equal(pasteCommands().length, 1);
  assert.equal(await readClip(), "[Board answer] maple-icon-set: A (Rounded) ");
  const saved1 = savedPaths.at(-1);
  assert.equal(await fileExists(saved1), true, "temp file exists on disk while waiting to restore");
  assert.equal(b.view.pasting, true);
  restoreTimer1.fn();
  await b.settle();
  assert.equal(await readClip(), "original clipboard");
  assert.equal(await fileExists(saved1), false);
  assert.equal(b.view.pasting, false);
  assert.equal(b.view.notice, "Text is in the firstmate input, waiting for Enter");

  // 2. Initial focus failure after 100ms: aborts before touching clipboard or pasting, releases lock.
  b.commands.length = 0;
  const savedCountBefore2 = savedPaths.length;
  currentFocus = { terminal: "w1:other" };
  b.click("opt-card:maple-icon-set-A");
  const focusTimer2 = await waitTimer(100);
  // Focus stays on another terminal.
  focusTimer2.fn();
  await b.settle();
  assert.equal(pasteCommands().length, 0);
  assert.equal(await readClip(), "original clipboard");
  assert.equal(savedPaths.length, savedCountBefore2, "no temp file created when initial focus fails");
  assert.equal(b.view.pasting, false);
  assert.equal(b.view.notice, "Could not focus the firstmate terminal");

  // 3. Focus changes mid-flight after pbcopy and before terminal.paste:
  // skips terminal.paste, still restores original clipboard and cleans temp file, and releases lock.
  b.commands.length = 0;
  currentFocus = { terminal: FIRSTMATE_TERMINAL };
  loseFocusOnCopy = true;
  b.click("opt-card:maple-icon-set-A");
  (await waitTimer(100)).fn();
  await b.settle();
  loseFocusOnCopy = false;
  assert.equal(pasteCommands().length, 0, "must not paste after focus changed");
  assert.equal(await readClip(), "original clipboard", "must restore original clipboard after mid-flight focus loss");
  assert.equal(await fileExists(savedPaths.at(-1)), false, "must remove temp file on disk after mid-flight focus loss");
  assert.equal(b.view.pasting, false);
  assert.equal(b.view.notice, "Firstmate terminal focus changed; try again");

  // 4. Clipboard restore failure in finally: real sh restore script runs rm -f even when pbcopy exits 1,
  // surfaces the error notice, and releases the pasting lock so subsequent inserts still work.
  b.commands.length = 0;
  currentFocus = { terminal: FIRSTMATE_TERMINAL };
  b.click("opt-card:maple-icon-set-A");
  (await waitTimer(100)).fn();
  const restoreTimer4 = await waitTimer(300);
  const saved4 = savedPaths.at(-1);
  assert.equal(await fileExists(saved4), true, "temp file exists on disk before failed restore");
  await writeFile(failCopyFile, "1");
  restoreTimer4.fn();
  await b.settle();
  await rm(failCopyFile, { force: true });
  assert.equal(pasteCommands().length, 1);
  assert.equal(await fileExists(saved4), false, "real restore command removes temp file on disk even when pbcopy fails");
  assert.equal(b.view.pasting, false, "pasting lock must clear after restore failure");
  assert.equal(b.view.notice, "Could not restore clipboard text");

  // 5. Concurrent paste guard while a draft is in flight, followed by clean completion.
  b.commands.length = 0;
  await writeFile(clipFile, "after failure");
  b.click("opt-card:maple-icon-set-A");
  const inFlightTimer = await waitTimer(100);
  b.click("ask-card-card:maple-icon-set");
  for (let i = 0; i < 40 && b.view.notice !== "A card is already being inserted; try again"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.equal(b.view.notice, "A card is already being inserted; try again");
  inFlightTimer.fn();
  (await waitTimer(300)).fn();
  await b.settle();
  assert.equal(await readClip(), "after failure");
  assert.equal(await fileExists(savedPaths.at(-1)), false);
  assert.equal(b.view.pasting, false);
  assert.equal(b.view.notice, "Text is in the firstmate input, waiting for Enter");

  // 6. Image clipboard aborts without focusing or pasting; missing terminal reports notice without filing an inbox note.
  b.commands.length = 0;
  pbTypes = "«class PNGf», 1024";
  b.click("opt-card:maple-icon-set-A");
  await b.settle();
  assert.equal(pasteCommands().length, 0);
  assert.equal(b.commands.filter((c) => c.name === "agent.focus").length, 0);
  assert.equal(b.view.pasting, false);
  assert.match(b.view.notice, /Clipboard holds an image or file/);

  pbTypes = "«class utf8», 13";
  terminalLive = false;
  b.click("opt-card:maple-icon-set-A");
  await b.settle();
  assert.equal(b.view.notice, "Could not find the firstmate terminal");
  assert.deepEqual(inboxCalls, [], "insertOnly card drafts never fall back to inbox notes");
});

test("Files viewer keeps its default 1:1 width on first open, then restores the last dragged width across close/reopen and restarts", async () => {
  const store = memoryStore();
  const findViewerSplit = (tree) => {
    const walk = (node, parent) => {
      if (!node || typeof node !== "object") return null;
      if (node.node.kids.some((k) => k?.node?.id === "viewer-wrap")) {
        return { panel: node.node, split: parent?.node ?? null };
      }
      for (const k of node.node.kids) {
        const hit = walk(k, node);
        if (hit) return hit;
      }
      return null;
    };
    return walk(tree, null);
  };
  const viewerSize = (b) => {
    const hit = findViewerSplit(b.view.render({ notify() {} }));
    assert.ok(hit?.panel, "viewer resizable_panel must be rendered");
    return {
      size: hit.panel.calls.find((c) => c[0] === "size")?.[1],
      onResize: hit.split?.calls.find((c) => c[0] === "on_resize")?.[1],
    };
  };
  const openRealViewer = (b, project = "maple-workshop") => {
    b.view.viewer.target = (path) => { b.view.viewer.root = path; };
    b.view.viewer.render = () => null;
    Object.getPrototypeOf(b.view).openView.call(
      b.view,
      project,
      { path: `${HOME}/projects/${project}`, title: `${project} · local copy` },
      { notify() {} },
    );
  };

  // First open ever: keeps today's 1:1 default (half the board width, min 420; 560 when unmeasured).
  const b1 = await board({ store, ui: { bottomTab: "projects" } });
  b1.view.size = { width: 1200, height: 800 };
  openRealViewer(b1);
  const first = viewerSize(b1);
  assert.equal(first.size, 600, "first open uses half of 1200px board (1:1)");
  assert.equal(typeof first.onResize, "function", "viewer split wires on_resize to capture dragged width");

  // User drags the divider to shrink the viewer to 340px.
  first.onResize([860, 340], { notify() {} });

  // Closing and reopening in the same session restores 340px, not 1:1.
  b1.view.viewer.close({ notify() {} });
  b1.redraw();
  b1.view.size = { width: 1200, height: 800 };
  openRealViewer(b1, "orchard-atlas");
  assert.equal(viewerSize(b1).size, 340, "reopening after close restores dragged width");

  // Restarting Herdr (a fresh Board instance reading the same localStorage) still restores 340px.
  const b2 = await board({ store, ui: { bottomTab: "projects" } });
  b2.view.size = { width: 1200, height: 800 };
  openRealViewer(b2);
  assert.equal(viewerSize(b2).size, 340, "fresh Board instance after restart restores saved width");

  // Narrower window clamps saved width so the Board half keeps its 280px minimum.
  b2.view.viewer.close({ notify() {} });
  b2.redraw();
  b2.view.size = { width: 580, height: 800 };
  openRealViewer(b2);
  assert.equal(viewerSize(b2).size, 300, "saved 340px clamps to 580 - 280 = 300px on a 580px board");

  // Corrupt or non-positive stored width falls back to the 1:1 default.
  store.setItem("viewerWidth", "not-a-number");
  const b3 = await board({ store, ui: { bottomTab: "projects" } });
  b3.view.size = { width: 1200, height: 800 };
  openRealViewer(b3);
  assert.equal(viewerSize(b3).size, 600, "corrupt stored width falls back to default");
});

test("each Projects row has a Terminal button next to its directory button that opens a new terminal tab in that project's folder", async () => {
  const b = await board({ ui: { bottomTab: "projects" } });
  for (const name of ["maple-workshop", "orchard-atlas"]) {
    const row = b.items.find((x) => x.id === `project-${name}`);
    assert.ok(row, `project row ${name} must be rendered`);
    const dirIdx = row.childIds.indexOf(`files-${name}`);
    const termIdx = row.childIds.indexOf(`terminal-${name}`);
    assert.ok(dirIdx >= 0, `directory button files-${name} must exist`);
    assert.equal(termIdx, dirIdx + 1, `terminal button terminal-${name} sits right next to files-${name}`);

    const dirBtn = b.items.find((x) => x.id === `files-${name}`);
    const termBtn = b.items.find((x) => x.id === `terminal-${name}`);
    for (const styleCall of ["flex_none", "p", "rounded", "cursor_pointer"]) {
      assert.deepEqual(
        termBtn.calls.find((c) => c[0] === styleCall),
        dirBtn.calls.find((c) => c[0] === styleCall),
        `terminal button matches directory button ${styleCall}`,
      );
    }
    assert.ok(termBtn.calls.some((c) => c[0] === "tooltip" && c[1] === "Open terminal · Right-click for split"), "English tooltip");
    assert.ok(termBtn.calls.some((c) => c[0] === "accessibility_label" && c[1] === "Open terminal"), "English accessibility label");
    assert.ok(termBtn.calls.some((c) => c[0] === "on_mouse_down" && c[1] === "left"), "stops left mouse down so row does not toggle");
  }

  // Clicking the Terminal button opens a new terminal tab in the project's local copy folder without toggling the row.
  b.commands.length = 0;
  b.timers.length = 0;
  b.click("terminal-maple-workshop");
  assert.deepEqual(
    JSON.parse(JSON.stringify(b.commands)),
    [{ name: "tab.new", args: { folder: `${HOME}/projects/maple-workshop` } }],
  );
  assert.equal(b.view.open.has("maple-workshop"), false, "clicking Terminal does not expand the project row");
  assert.ok(b.timers.some((t) => t.ms === 0), "schedules a next-tick redraw via focusAway");

  // Directory button behavior stays unchanged.
  b.opened.length = 0;
  b.click("files-orchard-atlas");
  assert.deepEqual(JSON.parse(JSON.stringify(b.opened)), [{
    project: "orchard-atlas",
    path: `${HOME}/projects/orchard-atlas`,
    label: "local copy",
    title: "orchard-atlas · local copy",
  }]);
  assert.equal(b.view.open.has("orchard-atlas"), false, "clicking directory button still does not expand the row");
});

test("the ui.terminalMenu preview prop shows that project's terminal menu open on first render", async () => {
  const b = await board({ ui: { bottomTab: "projects", terminalMenu: "maple-workshop" } });
  const menu = b.items.find((x) => x.id === "terminal-menu-maple-workshop");
  assert.ok(menu, "maple-workshop's terminal menu is drawn without a right-click");
  assert.deepEqual(menu.childIds, [
    "terminal-menu-maple-workshop-split-vertical",
    "terminal-menu-maple-workshop-split-horizontal",
    "terminal-menu-maple-workshop-new-tab",
  ]);
  assert.ok(!b.ids.includes("terminal-menu-orchard-atlas"), "other projects' menus stay closed");
  assert.deepEqual(b.commands, [], "showing the menu runs no command");
});

test("right-clicking a Projects Terminal button opens a popup menu for Split Vertical, Split Horizontal, and New Tab", async () => {
  const b = await board({ ui: { bottomTab: "projects" } });
  const findPopover = (project) => {
    const walk = (node) => {
      if (!node || typeof node !== "object") return null;
      if (node.node.calls.some((c) => c[0] === "popover_id" && c[1] === `terminal-menu-pop-${project}`)) return node.node;
      for (const k of node.node.kids) { const hit = walk(k); if (hit) return hit; }
      return null;
    };
    return walk(b.view.render({ notify() {} }));
  };

  // Closed by default and configured for right-click opening.
  const popClosed = findPopover("maple-workshop");
  assert.ok(popClosed, "terminal button is wrapped in a Popover");
  assert.ok(popClosed.calls.some((c) => c[0] === "mouse_button" && c[1] === "right"), "Popover opens on right-click");
  assert.ok(popClosed.calls.some((c) => c[0] === "open" && c[1] === false), "Popover starts closed");
  assert.ok(!b.ids.includes("terminal-menu-maple-workshop"), "menu content is not drawn while closed");

  const onOpenChange = popClosed.calls.find((c) => c[0] === "on_open_change")?.[1];
  assert.equal(typeof onOpenChange, "function", "Popover wires on_open_change");

  // Right-clicking opens the popup menu with the three English options in order.
  onOpenChange(true, { notify() {} });
  b.redraw();
  const menu = b.items.find((x) => x.id === "terminal-menu-maple-workshop");
  assert.ok(menu, "popup menu renders when opened");
  assert.deepEqual(menu.childIds, [
    "terminal-menu-maple-workshop-split-vertical",
    "terminal-menu-maple-workshop-split-horizontal",
    "terminal-menu-maple-workshop-new-tab",
  ]);
  assert.equal(b.text("terminal-menu-maple-workshop-split-vertical"), "Split Vertical");
  assert.equal(b.text("terminal-menu-maple-workshop-split-horizontal"), "Split Horizontal");
  assert.equal(b.text("terminal-menu-maple-workshop-new-tab"), "New Tab");

  // Split Vertical opens a right split pane in the project's folder and closes the menu.
  b.commands.length = 0;
  b.click("terminal-menu-maple-workshop-split-vertical");
  assert.deepEqual(
    JSON.parse(JSON.stringify(b.commands)),
    [{ name: "terminal.open", args: { folder: `${HOME}/projects/maple-workshop`, place: "right" } }],
  );
  assert.ok(!b.ids.includes("terminal-menu-maple-workshop"), "choosing an item closes the menu");

  // Split Horizontal opens a down split pane in the project's folder and closes the menu.
  onOpenChange(true, { notify() {} });
  b.redraw();
  b.commands.length = 0;
  b.click("terminal-menu-maple-workshop-split-horizontal");
  assert.deepEqual(
    JSON.parse(JSON.stringify(b.commands)),
    [{ name: "terminal.open", args: { folder: `${HOME}/projects/maple-workshop`, place: "down" } }],
  );
  assert.ok(!b.ids.includes("terminal-menu-maple-workshop"));

  // New Tab opens a new tab in the project's folder and closes the menu.
  onOpenChange(true, { notify() {} });
  b.redraw();
  b.commands.length = 0;
  b.click("terminal-menu-maple-workshop-new-tab");
  assert.deepEqual(
    JSON.parse(JSON.stringify(b.commands)),
    [{ name: "tab.new", args: { folder: `${HOME}/projects/maple-workshop` } }],
  );
  assert.ok(!b.ids.includes("terminal-menu-maple-workshop"));

  // Escape closes the menu without running any command.
  onOpenChange(true, { notify() {} });
  b.redraw();
  b.commands.length = 0;
  b.keyDown("terminal-menu-maple-workshop", "escape");
  assert.deepEqual(b.commands, [], "Escape runs no command");
  assert.ok(!b.ids.includes("terminal-menu-maple-workshop"), "Escape closes the menu");

  // Outside click dismissal (Popover on_open_change(false)) closes without running any command.
  onOpenChange(true, { notify() {} });
  b.redraw();
  b.commands.length = 0;
  onOpenChange(false, { notify() {} });
  b.redraw();
  assert.deepEqual(b.commands, [], "outside click runs no command");
  assert.ok(!b.ids.includes("terminal-menu-maple-workshop"), "outside click closes the menu");

  // Keyboard navigation (Down + Enter) selects Split Horizontal and closes the menu.
  onOpenChange(true, { notify() {} });
  b.redraw();
  b.commands.length = 0;
  b.keyDown("terminal-menu-maple-workshop", "down");
  b.keyDown("terminal-menu-maple-workshop", "enter");
  assert.deepEqual(
    JSON.parse(JSON.stringify(b.commands)),
    [{ name: "terminal.open", args: { folder: `${HOME}/projects/maple-workshop`, place: "down" } }],
  );
  assert.ok(!b.ids.includes("terminal-menu-maple-workshop"));
});

test("Board panel-frame in the Firstmate sheet with Pane gaps Off squares top-left and bottom-left corners across home-required, split viewer, folded bottom, and Chains views", async () => {
  const theme = { accent: "#1f62d0", border: "#dddddd", background: "#ffffff", canvas: "#f7f7f7" };
  const expectedRadii = JOINED_RADII;

  // Home-required placeholder wraps in the same panel-frame geometry.
  const source = (await readFile(new URL("mods/fm-board/main.js", root), "utf8"))
    .replace(/^import .*;$/gm, "").replace("export default class FmBoard", "class FmBoard");
  const cx = {
    notify() {}, stop_propagation() {}, spawn() {},
    timer: { every() {}, after() {} },
    focus_handle: () => ({ focus() {}, is_focused: () => false, release: () => true }),
  };
  const FmBoard = vm.runInNewContext(`${source}\nFmBoard`, {
    View: class {}, div: element, svg: element, v_flex: element, h_flex: element, Input: { new: element },
    h_resizable: element, resizable_panel: element, Popover: { new: (popId) => element().popover_id(popId) },
    InputState: { new: () => ({ on() {}, value: () => "", set_value() {} }) },
    ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    FolderViewer: class { constructor() { this.root = null; } },
    readProjectGit,
    props: () => ({ home: "" }),
    checking: () => true, theme: () => theme, settings: () => ({ font_size: 14 }),
    terminals: () => [], focused: () => null, nextCommand: () => Promise.resolve(null),
    run() {}, openOverlay: () => "o1", layout: () => firstmateLayout, layoutOptions: () => ({ pane_gaps: "off" }), setShared() {}, appHome: () => "/fictional/herdr-home",
    localStorage: { getItem: () => null, setItem() {} },
    readTextFile: async () => null, watchFolder: () => ({ cancel() {} }), exec: async () => ({ code: 1, stdout: "", stderr: "" }),
    pickFolder: async () => null,
  });
  const missingHomeView = new FmBoard();
  missingHomeView.init(null, cx);
  const missingHomeNodes = drawn(missingHomeView.render(cx));
  const missingHomeFrame = missingHomeNodes.find((x) => x.id === "panel-frame");
  assert.deepEqual(frameRadii(missingHomeFrame.calls), expectedRadii);
  assert.deepEqual(frameBorders(missingHomeFrame.calls), JOINED_BORDERS);
  assert.equal(missingHomeFrame.calls.findLast((c) => c[0] === "bg")?.[1], theme.background);
  assert.equal(missingHomeNodes.find((x) => x.id === "home-required").calls.findLast((c) => c[0] === "bg")?.[1], theme.background);

  // Split Files viewer, folded bottom strip, and Chains mode keep square left corners, zero left stroke, and sheet background.
  const b = await board({ theme, rootLayout: firstmateLayout, layoutChoices: { pane_gaps: "off" } });
  b.view.size = { width: 1280, height: 800 };
  b.click("bottom-tab-commands");
  assert.deepEqual(framePadding(b.items.find((x) => x.id === "bottom-group").calls), { t: 6, r: 8, b: 0, l: 8 });
  b.click("bottom-tab-commands");
  assert.deepEqual(framePadding(b.items.find((x) => x.id === "bottom-group").calls), { t: 6, r: 8, b: 6, l: 8 });

  b.click("view-mode-chains");
  assert.deepEqual(frameRadii(b.items.find((x) => x.id === "panel-frame").calls), expectedRadii);
  assert.deepEqual(frameBorders(b.items.find((x) => x.id === "panel-frame").calls), JOINED_BORDERS);

  b.click("view-mode-kanban");
  b.view.viewer = {
    root: `${HOME}/projects/maple-workshop`,
    render: () => element().id("viewer-stub"),
  };
  b.redraw();
  const viewerFrame = b.items.find((x) => x.id === "panel-frame");
  assert.ok(viewerFrame.childIds.includes("viewer-wrap"));
  assert.deepEqual(frameRadii(viewerFrame.calls), expectedRadii);
  assert.deepEqual(frameBorders(viewerFrame.calls), JOINED_BORDERS);
  assert.equal(viewerFrame.calls.findLast((c) => c[0] === "bg")?.[1], theme.background);
  const viewerTree = b.view.render({ notify() {}, timer: { after() {} } });
  const viewerSplitCalls = viewerTree.node.kids[0].node.calls;
  assert.equal(viewerSplitCalls.findLast((c) => c[0] === "bg")?.[1], theme.background);
});

const forkBoard = (root) => chainBoard([[root, []], ["A1", [root]], ["A2", ["A1"]], ["B1", [root]]]);

/** @param {[string, string[], string?][]} tasks each task's id, blockers and repo @param {any} [theme] */
async function chainBoard(tasks, theme) {
  const records = tasks.map(([id, blockers, repo = "demo"]) => ({
    id, title: "Example", state: "queued", structured: true, repo, unresolved_blocker_ids: blockers,
  }));
  return board({ ...(theme && { theme }), ui: { viewMode: "chains" }, snapshot: {
    schema: "fm-fleet-snapshot.v1", fm_home: HOME, tasks: [], backlog: { records },
  } });
}

test("Chains fork labels match the short parent id at both widths", async () => {
  for (const [root, label] of [["home:tools:proj-task-a", "task-a"], ["scope:proj-task-a", "task-a"], ["R0", "R0"]]) {
    const b = await forkBoard(root);
    for (const width of [520, 960]) {
      b.view.size = { width, height: 800 };
      b.redraw();
      const text = (id) => b.items.find((item) => item.id === id).text;
      assert.ok(text(width < 720 ? "chain-node-B1" : "chain-branches-chain-1").includes(`forks from ${label}`), root);
      assert.ok(text(`chain-node-${root}`).split(" ").includes(label));
    }
  }
});

test("Chains fork leaves L0, bypasses L1 and ends inside the common card gutter", async () => {
  const b = await forkBoard("R0");
  b.view.size = { width: 520, height: 800 };
  b.redraw();
  const item = (id) => b.items.find((el) => el.id === id);
  const prop = (id, name) => item(id)?.calls.find(([key]) => key === name)?.[1];
  const rail = (id) => `chain-stepper-conn-${id}`;
  const segment = (id) => `chain-stepper-fork-B1-${id}`;
  const origin = "chain-stepper-origin-B1";
  assert.ok(item(rail("R0"))?.childIds.includes(origin), "arm starts on the parent rail");
  assert.equal(prop(origin, "top"), 18);
  assert.equal(prop(origin, "left"), 32);
  const x = prop(origin, "left") + prop(origin, "w");
  assert.ok(x > 32, "branch clears the spine dot");
  for (const id of ["R0", "A1", "B1"]) {
    assert.ok(item(rail(id)).childIds.includes(segment(id)));
    assert.equal(prop(segment(id), "left"), x);
    assert.equal(prop(segment(id), "top"), id === "R0" ? 18 : 0);
    assert.equal(prop(segment(id), id === "B1" ? "h" : "bottom"), id === "B1" ? 18 : 0);
    assert.equal(prop(rail(id), "w"), prop(rail("A1"), "w"));
    assert.equal(prop(`chain-node-${id}`, "border"), 1);
    assert.equal(prop(`chain-node-${id}`, "p"), 10);
  }
  assert.equal(prop("chain-stepper-edge-B1-line", "left"), x);
  assert.ok(item(rail("B1")).childIds.includes("chain-stepper-edge-B1-head"));
  assert.equal(prop("chain-stepper-edge-B1-head", "right"), 0);
});

// Every fork line of the narrow stepper as the pixels it covers, with each row drawn `rowH` tall,
// plus the color and dash of each pixel.
function rasterForks(b, order, rowH = 90) {
  const item = (id) => b.items.find((el) => el.id === id);
  const prop = (el, name) => el.calls.findLast(([key]) => key === name)?.[1];
  const railW = prop(item(`chain-stepper-conn-${order[0]}`), "w");
  const pixels = new Map();
  order.forEach((id, row) => {
    const rail = item(`chain-stepper-conn-${id}`);
    assert.equal(prop(rail, "w"), railW, `${id}'s card starts at the common left edge`);
    for (const childId of rail.childIds.filter((c) => /^chain-stepper-(origin|fork|edge)-/.test(c))) {
      const el = item(childId);
      if (childId.endsWith("-head")) continue;
      const style = { color: prop(el, "border_color"), dashed: el.calls.some(([key]) => key === "border_dashed") };
      const left = prop(el, "left"), top = prop(el, "top");
      const flat = prop(el, "border_t") === 1;
      const right = !flat ? left + 1 : prop(el, "right") !== undefined ? railW - prop(el, "right") : left + prop(el, "w");
      const bottom = flat ? top + 1 : prop(el, "bottom") !== undefined ? rowH - prop(el, "bottom") : top + prop(el, "h");
      for (let x = left; x < right; x++) {
        for (let y = top; y < bottom; y++) {
          const at = `${x},${row * rowH + y}`;
          pixels.set(at, [...(pixels.get(at) ?? []), { flat, ...style }]);
        }
      }
    }
  });
  return { pixels, railW, rowH };
}

// Follows the line into a card back to where it starts, going straight over a crossing.
// Returns the row it starts in, whether that is at the card or at the spine dot, and its pixels.
function traceFork(b, order, id) {
  const { pixels, railW, rowH } = rasterForks(b, order);
  let x = railW - 7, y = order.indexOf(id) * rowH + 18;
  assert.ok(pixels.has(`${x},${y}`), `a line reaches ${id}`);
  const path = [];
  const has = (px, py, flat) => pixels.get(`${px},${py}`)?.some((p) => p.flat === flat);
  while (has(x - 1, y, true)) { path.push([x, y]); x--; }
  while (has(x, y - 1, false)) { path.push([x, y]); y--; }
  path.push([x, y]);
  const toCard = has(x + 1, y, true);
  const step = toCard ? 1 : -1;
  while (has(x + step, y, true)) { x += step; path.push([x, y]); }
  return {
    parent: order[Math.floor(y / rowH)],
    from: toCard && x === railW - 1 ? "card" : !toCard && x === 32 ? "spine" : `loose end at ${x}`,
    styles: path.map(([px, py]) => pixels.get(`${px},${py}`)),
  };
}

const narrow = (b) => { b.view.size = { width: 520, height: 800 }; b.redraw(); };

test("narrow Chains forks each trace back to their own parent when forks overlap", async () => {
  const spine = [["R0", []], ["A1", ["R0"]], ["A2", ["A1"]], ["A3", ["A2"]]];
  for (const [label, side, order, expected] of /** @type {[string, any[], string[], Record<string, [string, string]>][]} */ ([
    ["consecutive levels", [["B1", ["R0"]], ["C2", ["A1"]]], ["R0", "A1", "B1", "A2", "C2", "A3"],
      { B1: ["R0", "spine"], C2: ["A1", "spine"] }],
    ["every level", [["B1", ["R0"]], ["C2", ["A1"]], ["D3", ["A2"]]], ["R0", "A1", "B1", "A2", "C2", "A3", "D3"],
      { B1: ["R0", "spine"], C2: ["A1", "spine"], D3: ["A2", "spine"] }],
    ["side card as parent", [["B1", ["R0"]], ["B2", ["B1"]]], ["R0", "A1", "B1", "A2", "B2", "A3"],
      { B1: ["R0", "spine"], B2: ["B1", "card"] }],
    ["side card as parent beside a sibling", [["B1", ["R0"]], ["C1", ["R0"]], ["B2", ["B1"]]], ["R0", "A1", "B1", "C1", "A2", "B2", "A3"],
      { B1: ["R0", "spine"], C1: ["R0", "spine"], B2: ["B1", "card"] }],
  ])) {
    const b = await chainBoard([...spine, ...side]);
    narrow(b);
    assert.deepEqual(Array.from(b.view.matchIds()), order, label);
    for (const [id, [parent, from]] of Object.entries(expected)) {
      const traced = traceFork(b, order, id);
      assert.deepEqual([traced.parent, traced.from], [parent, from], `${label}: ${id}`);
    }
    const { pixels } = rasterForks(b, order);
    for (const id of ["A1", "A2", "A3"]) assert.ok(!b.ids.includes(`chain-stepper-edge-${id}-head`), `${label}: no fork arrow into ${id}`);
    assert.ok([...pixels.keys()].every((at) => Number(at.split(",")[0]) >= 32), `${label}: forks stay clear of the spine`);
  }
});

test("a narrow Chains fork shows a highlighted sibling's whole path and dashes only cross-project stretches", async () => {
  const theme = { accent: "#61afef", working: "#e5c07b", ansi6: "#56b6c2", dim: "#6b7280" };
  const order = ["R0", "A1", "B1", "C1", "A2"];
  const tasks = (b1, c1) => [["R0", []], ["A1", ["R0"]], ["A2", ["A1"]], ["B1", ["R0"], b1], ["C1", ["R0"], c1]];
  const colors = (b, id) => new Set(traceFork(b, order, id).styles.map((s) => s.map((p) => p.color)).filter((c) => c.length === 1).flat());
  const b = await chainBoard(/** @type {any} */ (tasks("demo", "demo")), theme);
  narrow(b);
  assert.deepEqual(Array.from(b.view.matchIds()), order);
  b.hover("chain-node-C1", true);
  assert.deepEqual([...colors(b, "C1")], [theme.working], "C1's upstream path is highlighted from R0 on");
  assert.ok(colors(b, "B1").has(theme.dim), "B1's own arrow stays dim");
  b.hover("chain-node-C1", false);
  assert.deepEqual([...colors(b, "C1")], [theme.dim]);

  const dashes = (board, id) => {
    const styles = traceFork(board, order, id).styles.filter((s) => s.length === 1).map(([p]) => p.dashed);
    return { arrow: styles[0], trunk: styles.at(-1) };
  };
  for (const [b1, c1, trunk] of /** @type {[string, string, boolean][]} */ ([
    ["demo", "demo", false], ["other", "demo", false], ["demo", "other", false], ["other", "other", true],
  ])) {
    const mixed = await chainBoard(/** @type {any} */ (tasks(b1, c1)), theme);
    narrow(mixed);
    assert.deepEqual(dashes(mixed, "B1"), { arrow: b1 === "other", trunk }, `${b1}/${c1}: B1`);
    assert.deepEqual(dashes(mixed, "C1"), { arrow: c1 === "other", trunk }, `${b1}/${c1}: C1`);
  }
});

test("a narrow Chains side card that waits on nothing gets no incoming line or arrowhead", async () => {
  const b = await chainBoard([["R0", []], ["S0", []], ["A1", ["R0", "S0"]], ["A2", ["A1"]]]);
  narrow(b);
  assert.deepEqual(Array.from(b.view.matchIds()), ["R0", "S0", "A1", "A2"]);
  assert.match(b.text("chain-node-S0"), /joins A1 ↓/);
  assert.deepEqual(b.ids.filter((id) => /^chain-stepper-(origin|fork|edge)-/.test(id)), []);
});

test("a narrow Chains fork is colored and dashed for the dependency it draws, not for the card's other links", async () => {
  const theme = { accent: "#61afef", working: "#e5c07b", ansi6: "#56b6c2", dim: "#6b7280" };
  const look = (b, order, id) => {
    const styles = traceFork(b, order, id).styles.flat();
    const head = b.items.find((el) => el.id === `chain-stepper-edge-${id}-head`).calls.findLast(([key]) => key === "text_color")[1];
    return { colors: [...new Set([...styles.map((p) => p.color), head])], dashed: [...new Set(styles.map((p) => p.dashed))] };
  };

  const order = ["R0", "A1", "A2", "C2", "A3"];
  const b = await chainBoard([["R0", []], ["A1", ["R0"]], ["A2", ["A1"]], ["A3", ["A2"]], ["C2", ["R0", "A1"]]], theme);
  narrow(b);
  assert.deepEqual(Array.from(b.view.matchIds()), order);
  assert.equal(traceFork(b, order, "C2").parent, "R0");
  for (const [hovered, color] of [["A1", theme.dim], ["R0", theme.ansi6], ["C2", theme.working]]) {
    b.hover(`chain-node-${hovered}`, true);
    assert.deepEqual(look(b, order, "C2").colors, [color], `R0 to C2 while ${hovered} is hovered`);
    b.hover(`chain-node-${hovered}`, false);
  }

  const joinOrder = ["R0", "A1", "B1", "A2", "B2", "A3"];
  const joined = await chainBoard([["R0", []], ["A1", ["R0"]], ["A2", ["A1"]], ["A3", ["A2", "B2"]],
    ["B1", ["R0"], "other"], ["B2", ["B1"], "other"]], theme);
  narrow(joined);
  assert.deepEqual(Array.from(joined.view.matchIds()), joinOrder);
  assert.deepEqual(look(joined, joinOrder, "B1").dashed, [true], "R0 to B1 crosses projects");
  assert.deepEqual(look(joined, joinOrder, "B2").dashed, [false], "B1 to B2 stays in one project although B2 joins another");
});
