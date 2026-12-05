// Behavioral tests for Kanban home attribution, home filter, and multi-home loading in fm-board.
// Run with: node --test tests/board-home-groups.test.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";

const root = new URL("..", import.meta.url);
const snapshotFile = new URL("tests/fixtures/snapshot.json", root).pathname;
const baseSnapshot = JSON.parse(await readFile(snapshotFile, "utf8"));
const HOME = baseSnapshot.fm_home;

function element() {
  const node = { id: null, click: null, hover: null, keyDown: null, openChange: null, kids: [], calls: [] };
  const self = new Proxy(node, {
    get(target, name) {
      if (name === "node") return target;
      return (...args) => {
        if (!["child", "children", "trigger", "content", "when", "id", "on_click"].includes(name)) target.calls.push([name, ...args]);
        if (name === "id") target.id = args[0];
        else if (name === "on_click") target.click = args[0];
        else if (name === "on_hover") target.hover = args[0];
        else if (name === "on_key_down") target.keyDown = args[0];
        else if (name === "on_open_change") target.openChange = args[0];
        else if (name === "child" || name === "trigger" || name === "content") target.kids.push(args[0]);
        else if (name === "children") target.kids.push(...args[0]);
        else if (name === "when" && args[0]) args[1](self);
        return self;
      };
    },
  });
  return self;
}

function drawn(tree) {
  const out = [];
  const walk = (kid, collectIds) => {
    if (kid === null || kid === undefined) return "";
    if (typeof kid !== "object") return String(kid);
    const { id, click, hover, keyDown, openChange, kids, calls } = kid.node;
    const childIds = [];
    if (id !== null && collectIds) collectIds.push(id);
    const entry = id === null ? null : { id, click, hover, keyDown, calls, childIds, text: "" };
    if (entry) out.push(entry);
    // A popover opens when its trigger, its first child, is pressed.
    if (openChange) kids[0].node.click = (_e, cx) => openChange(true, cx);
    const text = kids.map((k) => walk(k, entry ? childIds : collectIds)).filter(Boolean).join(" ");
    if (entry) entry.text = text;
    return text;
  };
  walk(tree, null);
  return out;
}

function memoryStore(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k) => (data.has(k) ? data.get(k) : undefined),
    setItem: (k, v) => { data.set(k, String(v)); },
  };
}

function makeRecord(overrides = {}) {
  const template = baseSnapshot.backlog.records[0];
  return {
    ...structuredClone(template),
    id: "sample-task",
    title: "Sample task",
    repo: "maple-workshop",
    state: "queued",
    priority: "2",
    hold_reason: null,
    hold_kind: null,
    hold_until: null,
    hold_set: null,
    hold_bucket: null,
    unresolved_blocker_ids: [],
    blocked_by_ids: [],
    ...overrides,
  };
}

function makeSnapshot(homePath, records = [], tasks = [], extra = {}) {
  return {
    schema: "fm-fleet-snapshot.v1",
    generated: "2026-11-30T08:00:00Z",
    fm_home: homePath,
    roots: {
      fm_root: homePath,
      state: `${homePath}/state`,
      data: `${homePath}/data`,
      config: `${homePath}/config`,
      projects: `${homePath}/projects`,
    },
    backlog: {
      path: `${homePath}/data/backlog.md`,
      present: true,
      records,
    },
    tasks,
    ...extra,
  };
}

function scriptAt(args, script) {
  return args.findIndex((arg) => arg.endsWith(`/bin/${script}`));
}

async function mountBoard({
  projects = ["maple-workshop", "orchard-atlas"],
  secondmatesMd = null,
  homeSnapshots = null,
  store = memoryStore(),
  snapshot = null,
  ui = {},
  terminals = [],
  exec = async () => ({ code: 1, stdout: "", stderr: "" }),
  hung = [],
  primaryProps = { home: HOME, snapshot_file: snapshotFile },
  files = {},
  watch = () => new Promise(() => {}),
  useTerminalRouting = false,
  projectGit = async () => new Map(),
} = {}) {
  const source = (await readFile(new URL("mods/fm-board/main.js", root), "utf8"))
    .replace(/^import .*;$/gm, "").replace("export default class FmBoard", "class FmBoard");
  const pending = [];
  const focused = [];
  const timers = [];
  const scrolled = [];
  const drafts = [];
  const cx = {
    notify() {},
    stop_propagation() {},
    spawn(fn) { pending.push(fn(cx)); },
    timer: { every() {}, after(ms, fn) { const timer = { ms, fn, cancelled: false, cancel() { timer.cancelled = true; } }; timers.push(timer); return timer; } },
    focus_handle() {
      const handle = { focus() { focused.push(handle); }, is_focused: () => focused.at(-1) === handle, release: () => true };
      return handle;
    },
  };
  const input = (opts = {}) => {
    let text = opts.value ?? "";
    const listeners = {};
    return {
      on(ev, fn) { (listeners[ev] ??= []).push(fn); },
      emit(ev) { for (const fn of listeners[ev] ?? []) fn({}, cx); },
      value: () => text,
      set_value(v) { text = v; },
    };
  };
  const theme = new Proxy({}, { get: () => "#808080" });
  const state = { secondmatesMd, snapshot: snapshot ?? baseSnapshot, homeSnapshots };
  const scope = {
    View: class {}, div: element, svg: element, v_flex: element, h_flex: element, Input: { new: element },
    h_resizable: element, resizable_panel: element,
    Popover: { new: (popId) => element().popover_id(popId) },
    InputState: { new: input },
    ScrollHandle: {
      new: () => {
        const handle = { scroll_to_item(idx) { scrolled.push({ handle, idx }); } };
        return handle;
      },
    },
    FolderViewer: class {
      constructor() { this.root = null; }
      close() { this.root = null; }
      target(path) { this.root = path; }
      render(_theme, _font, sources) { return element().id("test-viewer").children(sources.map((source) => source.path)); }
    },
    readProjectGit: projectGit,
    props: () => ({
      ...primaryProps,
      collapsed: [],
      ui,
    }),
    checking: () => false,
    theme: () => theme,
    settings: () => ({ font_size: 14 }),
    terminals: () => terminals,
    focused: () => null,
    nextCommand: () => Promise.resolve(null),
    run: () => {},
    layout: () => null, layoutOptions: () => ({}),
    setShared: () => {},
    appHome: () => "/fictional/herdr-home",
    localStorage: store,
    readTextFile: async (file) => {
      if (Object.hasOwn(files, file)) return files[file];
      if (file === snapshotFile) return JSON.stringify(state.snapshot);
      if (file === `${HOME}/data/projects.md`) {
        return projects.map((name) => `- ${name} - Fictional project.\n`).join("");
      }
      if (file === `${HOME}/data/secondmates.md`) {
        if (state.secondmatesMd === null) throw new Error(`no such file: ${file}`);
        if (state.secondmatesMd instanceof Error) throw state.secondmatesMd;
        return state.secondmatesMd;
      }
      throw new Error(`no such file: ${file}`);
    },
    // The Board's shell reads: a mate home's snapshot by its path, and whether the registry exists.
    exec: async (cmd, args, opts) => {
      if (args[2] === "registry-exists") return { code: state.secondmatesMd === null ? 1 : 0, stdout: "", stderr: "" };
      if (args[2] !== "home-snapshot") return exec(cmd, args, opts);
      const id = args[3].split("/").at(-1);
      if (hung.includes(id)) return new Promise(() => {});
      const snap = state.homeSnapshots?.[id];
      if (!snap || snap.error) return { code: 1, stdout: "", stderr: snap?.error ?? `Home folder not found: ${args[3]}` };
      return { code: 0, stdout: JSON.stringify(snap), stderr: "" };
    },
    watchFolder: watch,
    pickFolder: async () => null,
  };
  const ctx = vm.runInNewContext(
    `${source}\n({ FmBoard, parseSecondmates, cardsFrom, dependencyGraph })`,
    scope,
  );
  const view = new ctx.FmBoard();
  const draftHomes = [];
  if (useTerminalRouting) {
    view.pasteToFirstmate = async (terminal, text) => { drafts.push({ terminal, text }); };
  } else {
    view.insertCardText = (text, _cx, primary) => { drafts.push(text); draftHomes.push(primary?.homePath ?? HOME); };
  }
  view.init({}, cx);
  if (hung.length || !primaryProps.snapshot_file) await new Promise(setImmediate);
  else for (let i = 0; i < pending.length; i++) await pending[i];
  assert.equal(view.error, null);
  let tree = view.render(cx);
  let items = drawn(tree);
  const redraw = () => {
    tree = view.render(cx);
    items = drawn(tree);
    return items;
  };
  const click = (id, event = {}) => {
    const item = items.find((x) => x.id === id);
    assert.ok(item?.click, `nothing to click at ${id}`);
    item.click(event, cx);
    return redraw();
  };
  const keyDown = (id, key, modifiers = {}, keyChar = undefined) => {
    const item = items.find((x) => x.id === id);
    assert.ok(item?.keyDown, `no keyDown at ${id}`);
    item.keyDown({ key, modifiers, key_char: keyChar }, cx);
    return redraw();
  };
  const reload = async ({ nextSnapshot, nextSecondmatesMd, nextHomeSnapshots } = {}) => {
    if (nextSnapshot !== undefined) state.snapshot = nextSnapshot;
    if (nextSecondmatesMd !== undefined) state.secondmatesMd = nextSecondmatesMd;
    if (nextHomeSnapshots !== undefined) state.homeSnapshots = nextHomeSnapshots;
    view.last = 0;
    const before = pending.length;
    view.refresh(cx);
    for (let i = before; i < pending.length; i++) await pending[i];
    return redraw();
  };
  return {
    ...ctx, view, store, cx, redraw, click, keyDown, reload, timers, scrolled, drafts, draftHomes,
    get items() { return items; },
    get ids() { return items.map((x) => x.id); },
    item: (id) => items.find((x) => x.id === id),
    text: (id) => items.find((x) => x.id === id)?.text,
    drawnCards: () => items.filter((x) => x.id.startsWith("card-")).map((x) => x.id.slice(5)),
    tabIds: () => items.find((x) => x.id === "kanban-project-tabs")?.childIds ?? [],
  };
}

const MAPLE = "/fictional/primaries/maple";
const CEDAR = "/fictional/primaries/cedar";
const PRIMARIES = [
  { id: "maple", label: "Maple", path: MAPLE },
  { id: "cedar", label: "Cedar", path: CEDAR },
];

test("legacy props.home layout keeps the same cards, single inbox, and Groups controls", async () => {
  const notes = [];
  const b = await mountBoard({
    primaryProps: { home: HOME, snapshot_file: snapshotFile },
    snapshot: makeSnapshot(HOME, [makeRecord()]),
    exec: async (_cmd, args, opts) => {
      if (args[1] === `${HOME}/bin/fm-inbox.sh` && args[2] === "note") {
        notes.push([opts.cwd, args.at(-1)]);
        return { code: 0, stdout: "{}", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "" };
    },
  });
  assert.deepEqual(b.drawnCards(), ["sample-task"]);
  assert.equal(b.text("home-tag-sample-task"), "Firstmate");
  assert.match(b.text("kanban-home-toggle"), /Home.*All/);
  assert.ok(!b.ids.includes("command-homes"));
  b.click("cmd-bearings");
  await new Promise(setImmediate);
  assert.deepEqual(notes, [[HOME, "[Board request] Run /bearings"]]);
});

test("configured primaries share Kanban and scope duplicate cards and watches by home", async () => {
  const reads = [], watched = [];
  const b = await mountBoard({
    primaryProps: { homes: PRIMARIES },
    files: { [`${MAPLE}/data/projects.md`]: "", [`${CEDAR}/data/projects.md`]: "" },
    watch: (path) => { watched.push(path); return new Promise(() => {}); },
    exec: async (_command, args, opts) => {
      if (scriptAt(args, "fm-fleet-snapshot.sh") < 0) return { code: 1, stdout: "", stderr: "" };
      reads.push(opts.cwd);
      return { code: 0, stdout: JSON.stringify(makeSnapshot(opts.cwd, [
        makeRecord({ id: "shared-id", title: opts.cwd === MAPLE ? "Maple work" : "Cedar work" }),
      ])) };
    },
  });
  assert.deepEqual(reads.sort(), [CEDAR, MAPLE]);
  assert.deepEqual(watched.sort(), [`${CEDAR}/data`, `${CEDAR}/state`, `${MAPLE}/data`, `${MAPLE}/state`]);
  assert.deepEqual(b.drawnCards().sort(), ["home:cedar:shared-id", "home:maple:shared-id"]);
  assert.equal(b.text("home-tag-home:maple:shared-id"), "Maple");
  b.click("kanban-home-toggle");
  b.click("kanban-home-option-home:cedar");
  assert.deepEqual(b.drawnCards(), ["home:cedar:shared-id"]);
});

test("a bad primary shows its own error while a watch can still refresh the other primary", async () => {
  for (const failure of ["missing", "corrupt"]) {
    const reads = [];
    const changes = new Map();
    let title = "Original Cedar work";
    const b = await mountBoard({
      primaryProps: { homes: PRIMARIES },
      files: { [`${CEDAR}/data/projects.md`]: "" },
      watch: (path) => new Promise((resolve) => changes.set(path, resolve)),
      exec: async (_command, args, opts) => {
        if (scriptAt(args, "fm-fleet-snapshot.sh") < 0) return { code: 1, stdout: "", stderr: "" };
        reads.push(opts.cwd);
        if (opts.cwd === MAPLE) return failure === "missing"
          ? { code: 1, stdout: "", stderr: "Snapshot not found" }
          : { code: 0, stdout: "broken JSON", stderr: "" };
        return { code: 0, stdout: JSON.stringify(makeSnapshot(CEDAR, [makeRecord({ title })])) };
      },
    });
    b.click("kanban-home-toggle");
    assert.equal(b.text("kanban-home-state-home:maple"), "Unavailable");
    assert.match(b.text("card-home:cedar:sample-task"), /Original Cedar work/);
    b.click("kanban-home-option-home:maple");
    assert.match(b.text("kanban-home-unavailable"), /Maple home files are unavailable/);
    b.click("kanban-home-show-all");
    title = "Updated Cedar work";
    changes.get(`${CEDAR}/data`)();
    await new Promise(setImmediate);
    for (const timer of b.timers.filter((t) => !t.cancelled && t.ms <= 2000)) timer.fn(b.cx);
    await new Promise(setImmediate);
    b.redraw();
    assert.match(b.text("card-home:cedar:sample-task"), /Updated Cedar work/);
    assert.deepEqual(reads, [MAPLE, CEDAR, CEDAR]);
  }
});

test("Focus answers identical topic holds separately and Chains keeps their blockers within each primary", async () => {
  const b = await mountBoard({
    primaryProps: { homes: PRIMARIES },
    files: { [`${MAPLE}/data/projects.md`]: "", [`${CEDAR}/data/projects.md`]: "" },
    exec: async (_command, args, opts) => {
      if (scriptAt(args, "fm-fleet-snapshot.sh") < 0) return { code: 1, stdout: "", stderr: "" };
      return { code: 0, stdout: JSON.stringify(makeSnapshot(opts.cwd, [
        makeRecord({ id: "root", title: "Prerequisite" }),
        makeRecord({ id: "held", title: "Decision", hold_kind: "captain", hold_bucket: "live",
          hold_reason: "[topic=shared] Pick one? | A: Keep | B: Change | Recommended: A",
          unresolved_blocker_ids: ["root"] }),
      ])) };
    },
  });
  b.click("kanban-home-toggle");
  b.click("kanban-home-option-home:maple");
  b.click("focus-toggle");
  b.keyDown("root", "enter");
  b.keyDown("root", "j");
  b.keyDown("root", "enter");
  assert.deepEqual(b.draftHomes, [MAPLE, CEDAR]);
  assert.ok(b.drafts.every((draft) => /^\[Board answer\] held:/.test(draft)));
  b.keyDown("root", "f");
  b.click("view-mode-chains");
  for (const id of ["maple", "cedar"]) {
    assert.ok(b.ids.includes(`chain-node-home:${id}:root`));
    assert.ok(b.ids.includes(`chain-node-home:${id}:held`));
  }
  b.click("chain-node-home:cedar:held");
  assert.match(b.text("chain-detail"), /Cedar/);
});

test("card drafts and commands use only the verified target home's terminal", async () => {
  let cedarLive = true;
  const sends = [], notes = [];
  const b = await mountBoard({
    primaryProps: { homes: PRIMARIES },
    useTerminalRouting: true,
    files: { [`${MAPLE}/data/projects.md`]: "", [`${CEDAR}/data/projects.md`]: "" },
    exec: async (command, args, opts) => {
      const ok = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
      if (scriptAt(args, "fm-fleet-snapshot.sh") >= 0) return ok(makeSnapshot(opts.cwd, [
        makeRecord({ id: "same", hold_kind: "captain", hold_bucket: "live", hold_reason: "Pick a date | A: Today" }),
      ]));
      const inbox = scriptAt(args, "fm-inbox.sh");
      if (inbox >= 0) {
        if (args[inbox + 1] === "ready") return ok({ lock: { state: "held", live_harness: true, pid: opts.cwd === MAPLE ? 501 : 502 } });
        if (args[inbox + 1] === "note") notes.push(opts.cwd);
      }
      if (command === "hc" && args[0] === "ls") return ok({ terminals: [
        { address: "t-maple", state: "live" },
        ...(cedarLive ? [{ address: "t-cedar", state: "live" }] : []),
      ] });
      if (command === "hc" && args[0] === "get") return ok({ state: "live", foreground: { pid: args.includes("t-maple") ? 501 : 502 } });
      if (command === "hc" && args[0] === "send") { sends.push(args); return ok({}); }
      return { code: 1, stdout: "", stderr: "" };
    },
  });
  b.click("opt-card:home:cedar:same-A");
  await new Promise(setImmediate);
  assert.deepEqual(b.drafts, [{ terminal: "t-cedar", text: "[Board answer] same: A (Today) " }]);
  b.click("ask-card-card:home:maple:same");
  await new Promise(setImmediate);
  assert.equal(b.drafts[1]?.terminal, "t-maple");
  b.click("command-home-home:cedar");
  b.click("cmd-bearings");
  await new Promise(setImmediate);
  assert.equal(sends.length, 1);
  assert.ok(sends[0].includes("t-cedar"));
  assert.ok(sends[0].includes("/bearings"));
  cedarLive = false;
  b.click("opt-card:home:cedar:same-A");
  b.click("cmd-bearings");
  await new Promise(setImmediate);
  b.redraw();
  assert.equal(b.drafts.length, 2);
  assert.equal(sends.length, 1);
  assert.deepEqual(notes, []);
  assert.match(b.text("board-status"), /Could not find the Firstmate terminal for Cedar/);
});

test("projects, Git counts, Checks, and inbox writes stay with the owning primary", async () => {
  const gitHomes = [], notes = [];
  const b = await mountBoard({
    primaryProps: { homes: PRIMARIES },
    ui: { bottomTab: "projects" },
    files: {
      [`${MAPLE}/data/projects.md`]: "- maple-workshop - First registry",
      [`${CEDAR}/data/projects.md`]: "- maple-workshop - Second registry",
      [`${CEDAR}/state/.watch.lock/pid`]: "722",
    },
    projectGit: async (_exec, _read, path, names, projects) => {
      gitHomes.push([path, ...names, projects]);
      return new Map([["maple-workshop", { ahead: path === MAPLE ? 1 : 2, behind: 0, dirty: 0 }]]);
    },
    exec: async (command, args, opts) => {
      const ok = (stdout) => ({ code: 0, stdout, stderr: "" });
      if (scriptAt(args, "fm-fleet-snapshot.sh") >= 0) return ok(JSON.stringify(makeSnapshot(opts.cwd)));
      const inbox = scriptAt(args, "fm-inbox.sh");
      if (inbox >= 0) {
        if (args[inbox + 1] === "note") { notes.push([opts.cwd, args[inbox], args.at(-1), args.slice(0, inbox)]); return ok("{}"); }
        return ok("{}");
      }
      if (command === "ps" && args.includes("722")) return ok("722 02:00");
      if (args[2] === "checks") return ok(`check\0${args[3].startsWith(MAPLE) ? "maple-sweep" : "cedar-sweep"}\0`);
      return { code: 1, stdout: "", stderr: "" };
    },
  });
  assert.deepEqual(gitHomes.sort(), [
    [CEDAR, "maple-workshop", `${CEDAR}/projects`], [MAPLE, "maple-workshop", `${MAPLE}/projects`],
  ]);
  assert.match(b.text("project-home:maple:maple-workshop"), /Maple/);
  assert.match(b.text("project-home:cedar:maple-workshop"), /Cedar/);
  assert.match(b.text("project-git-home:maple:maple-workshop"), /↑1/);
  assert.match(b.text("project-git-home:cedar:maple-workshop"), /↑2/);
  b.click("files-home:cedar:maple-workshop");
  assert.equal(b.text("test-viewer"), `${CEDAR}/projects/maple-workshop`);
  b.click("project-home:cedar:maple-workshop");
  b.click("rm-home:cedar:maple-workshop");
  b.click("rm-yes-home:cedar:maple-workshop");
  b.click("add-open");
  b.click("add-home-home:maple");
  b.view.source.set_value("https://example.invalid/owner/test.git");
  b.click("add-send");
  await new Promise(setImmediate);
  b.redraw();
  assert.deepEqual(notes.map(([cwd, script]) => [cwd, script]), [
    [CEDAR, `${CEDAR}/bin/fm-inbox.sh`], [MAPLE, `${MAPLE}/bin/fm-inbox.sh`],
  ]);
  assert.match(notes[0][2], /Remove project.*maple-workshop/);
  assert.match(notes[1][2], /Add project.*example\.invalid/);
  for (const [cwd, , , bindings] of notes) {
    assert.ok(bindings.includes(`FM_HOME=${cwd}`));
    for (const field of ["FM_STATE_OVERRIDE", "FM_CONFIG_OVERRIDE", "FM_DATA_OVERRIDE"]) {
      const unset = bindings.indexOf(field);
      assert.ok(unset > 0 && bindings[unset - 1] === "-u", `${field} must not redirect this request`);
    }
  }
  assert.match(b.text("home:cedar:board-status"), /Watcher 2m/);
  assert.match(b.text("home:maple:board-status"), /No watcher/);
  b.click("bottom-tab-checks");
  assert.match(b.text("home:maple:checks-section"), /Maple.*maple-sweep/);
  assert.match(b.text("home:cedar:checks-section"), /Cedar.*cedar-sweep/);
});

test("parseSecondmates extracts local, remote, and malformed routes from data/secondmates.md", async () => {
  const b = await mountBoard();
  const md = [
    "# Secondmates",
    "",
    "- herdr-mods - Owns Herdr mods (Board & tabs) (home: /fictional/mates/herdr-mods/; scope: Herdr mods (UI; layout); projects: herdr-firstmate, herdr-tabs; added 2026-11-25)",
    "- ops-mate - Owns CI and releases (home: /fictional/mates/ops-mate; scope: builds and releases; projects: maple-workshop; added 2026-11-26)",
    "- build-box - Remote builder (host: build-ssh; root: /srv/fm; home: /srv/mates/build-box; scope: Linux builds; projects: maple-workshop; added 2026-11-26)",
    "- broken-mate - Missing home path",
    "- rel-mate - Relative home (home: relative/path; scope: bad; projects: a; added 2026-11-26)",
    "- dup-mate - First entry (home: /fictional/mates/dup-a; scope: a; projects: a; added 2026-11-26)",
    "- dup-mate - Second entry (home: /fictional/mates/dup-b; scope: b; projects: b; added 2026-11-26)",
    "Not a route line",
  ].join("\n");
  const parsed = b.parseSecondmates(md, HOME);
  assert.deepEqual(Array.from(parsed, (m) => m.id), ["herdr-mods", "ops-mate", "build-box", "broken-mate", "rel-mate", "dup-mate"]);
  assert.equal(parsed[0].homePath, "/fictional/mates/herdr-mods");
  assert.equal(parsed[0].remote, false);
  assert.equal(parsed[0].registryError, null);
  assert.equal(parsed[1].homePath, "/fictional/mates/ops-mate");
  assert.equal(parsed[2].remote, true);
  assert.equal(parsed[2].host, "build-ssh");
  assert.equal(parsed[2].homePath, "/srv/mates/build-box");
  assert.ok(parsed[3].registryError);
  assert.ok(parsed[4].registryError);
  assert.match(parsed[5].registryError, /duplicate/i);

  // Firstmate tries the local form first, anchored to the end of the line, so remote fields or a
  // home: in the summary never change where a home is read from.
  const [prose, summaryHome] = b.parseSecondmates([
    "- m1 - Docs on (host: a; root: b; home: c; scope: d) syntax (home: /fictional/m1; scope: s; projects: p; added 2026-11-26)",
    "- m2 - Once at (home: /fictional/old) before (home: /fictional/m2; scope: s; projects: p; added 2026-11-26)",
  ].join("\n"), HOME);
  assert.deepEqual([prose.remote, prose.homePath, prose.registryError], [false, "/fictional/m1", null]);
  assert.deepEqual([summaryHome.homePath, summaryHome.registryError], ["/fictional/m2", null]);

  // Lines Firstmate rejects stay listed with a reason, and are never read as homes.
  for (const line of [
    "- loose - Not canonical (home: /fictional/loose)",
    "- bad:id - Colon (home: /fictional/bad; scope: s; projects: p; added 2026-11-26)",
    "- nosummary (home: /fictional/none; scope: s; projects: p; added 2026-11-26)",
  ]) assert.match(b.parseSecondmates(line, HOME)[0].registryError, /malformed/i, line);
});

test("Kanban shows cards from Firstmate and registered secondmates in existing columns, each tagged with its home", async () => {
  const mainSnap = makeSnapshot(HOME, [
    makeRecord({ id: "main-queued", title: "Main queued card", repo: "maple-workshop", state: "queued" }),
  ]);
  const mate1Snap = makeSnapshot("/fictional/mates/mate-alpha", [
    makeRecord({ id: "alpha-queued", title: "Alpha queued card", repo: "orchard-atlas", state: "queued" }),
    makeRecord({ id: "alpha-done", title: "Alpha done card", repo: "cedar-tools", state: "done", completion: { date: "2026-11-30", verb: "done" } }),
  ]);
  const mate2Snap = makeSnapshot("/fictional/mates/mate-beta", [
    makeRecord({ id: "beta-held", title: "Beta held card", repo: "maple-workshop", state: "queued", hold_reason: "Pick format", hold_kind: "captain", hold_bucket: "live" }),
  ]);
  const secondmatesMd = [
    "- mate-alpha - Alpha mate (home: /fictional/mates/mate-alpha; scope: alpha; projects: orchard-atlas, cedar-tools; added 2026-11-26)",
    "- mate-beta - Beta mate (home: /fictional/mates/mate-beta; scope: beta; projects: maple-workshop; added 2026-11-26)",
  ].join("\n");

  const b = await mountBoard({
    snapshot: mainSnap,
    secondmatesMd,
    homeSnapshots: { "mate-alpha": mate1Snap, "mate-beta": mate2Snap },
  });

  // Cards from main and both registered secondmates appear in existing columns.
  assert.ok(b.ids.includes("card-main-queued"));
  assert.ok(b.ids.includes("card-mate:mate-alpha:alpha-queued"));
  assert.ok(b.ids.includes("card-mate:mate-alpha:alpha-done"));
  assert.ok(b.ids.includes("card-mate:mate-beta:beta-held"));

  // Every card carries its home attribution tag: Firstmate or the secondmate's registered ID.
  assert.equal(b.text("home-tag-main-queued"), "Firstmate");
  assert.equal(b.text("home-tag-mate:mate-alpha:alpha-queued"), "mate-alpha");
  assert.equal(b.text("home-tag-mate:mate-alpha:alpha-done"), "mate-alpha");
  assert.equal(b.text("home-tag-mate:mate-beta:beta-held"), "mate-beta");

  // Cards land in the existing Queued, Held, and Done columns.
  assert.ok(b.item("list-queued").childIds.includes("card-main-queued"));
  assert.ok(b.item("list-queued").childIds.includes("card-mate:mate-alpha:alpha-queued"));
  assert.ok(b.item("list-done").childIds.includes("card-mate:mate-alpha:alpha-done"));
  assert.ok(b.item("hold-now").childIds.includes("card-mate:mate-beta:beta-held"));
});

test("compact home filter sits next to project tabs, composes with project tabs and visibility, and adds newly registered mates on reload", async () => {
  const mainSnap = makeSnapshot(HOME, [
    makeRecord({ id: "main-maple", title: "Main maple work", repo: "maple-workshop", state: "queued" }),
    makeRecord({ id: "main-orchard", title: "Main orchard work", repo: "orchard-atlas", state: "queued" }),
  ]);
  const mate1Snap = makeSnapshot("/fictional/mates/mate-one", [
    makeRecord({ id: "m1-maple", title: "Mate one maple work", repo: "maple-workshop", state: "queued" }),
    makeRecord({ id: "m1-cedar", title: "Mate one cedar work", repo: "cedar-tools", state: "queued" }),
  ]);
  const mate2Snap = makeSnapshot("/fictional/mates/mate-two", [
    makeRecord({ id: "m2-orchard", title: "Mate two orchard work", repo: "orchard-atlas", state: "queued" }),
  ]);
  const mate1Md = "- mate-one - First mate (home: /fictional/mates/mate-one; scope: one; projects: maple-workshop, cedar-tools; added 2026-11-26)";
  const bothMatesMd = `${mate1Md}\n- mate-two - Second mate (home: /fictional/mates/mate-two; scope: two; projects: orchard-atlas; added 2026-11-27)`;

  const b = await mountBoard({
    snapshot: mainSnap,
    secondmatesMd: mate1Md,
    homeSnapshots: { "mate-one": mate1Snap },
  });

  // Compact home filter lives inside kanban-project-tabs-wrap beside kanban-project-tabs (no nested tab strip).
  const wrap = b.item("kanban-project-tabs-wrap");
  assert.ok(wrap);
  assert.ok(wrap.childIds.includes("kanban-home-toggle"));
  assert.ok(b.ids.indexOf("kanban-home-toggle") > b.ids.indexOf("kanban-search"));
  assert.ok(b.ids.indexOf("kanban-home-toggle") < b.ids.indexOf("kanban-project-tabs"));
  assert.ok(b.ids.indexOf("kanban-project-tabs") < b.ids.indexOf("board"));
  assert.match(b.text("kanban-home-toggle"), /Home.*All/);

  // Home menu lists All, Firstmate, and mate-one.
  assert.ok(!b.ids.includes("kanban-home-menu"));
  b.click("kanban-home-toggle");
  assert.ok(b.ids.includes("kanban-home-menu"));
  assert.equal(b.text("kanban-home-option-all"), "✓ All");
  assert.equal(b.text("kanban-home-option-firstmate"), "Firstmate");
  assert.equal(b.text("kanban-home-option-mate:mate-one"), "mate-one");

  // Project tabs initially show combined counts across both homes.
  assert.equal(b.text("kanban-project-tab-all"), "All 4");
  assert.equal(b.text("kanban-project-tab-maple-workshop"), "MAW 2");
  assert.equal(b.text("kanban-project-tab-orchard-atlas"), "ORA 1");
  assert.equal(b.text("kanban-project-tab-cedar-tools"), "CET 1");

  // Filter by mate-one: only mate-one cards show, and project tabs update counts to compose with home.
  b.click("kanban-home-option-mate:mate-one");
  assert.match(b.text("kanban-home-toggle"), /mate-one/);
  assert.deepEqual(b.drawnCards().sort(), ["mate:mate-one:m1-cedar", "mate:mate-one:m1-maple"]);
  assert.equal(b.text("kanban-project-tab-all"), "All 2");
  assert.equal(b.text("kanban-project-tab-maple-workshop"), "MAW 1");
  assert.equal(b.text("kanban-project-tab-cedar-tools"), "CET 1");
  assert.ok(!b.tabIds().includes("kanban-project-tab-orchard-atlas"));

  // Compose with project tab: mate-one + maple-workshop -> only m1-maple.
  b.click("kanban-project-tab-maple-workshop");
  assert.deepEqual(b.drawnCards(), ["mate:mate-one:m1-maple"]);

  // Switch home back to All while keeping maple-workshop project tab -> both main-maple and m1-maple.
  b.click("kanban-home-toggle");
  b.click("kanban-home-option-all");
  assert.deepEqual(b.drawnCards().sort(), ["main-maple", "mate:mate-one:m1-maple"]);

  // Return to All projects and test composition with Projects Visible/Invisible under All.
  b.click("kanban-project-tab-all");
  b.view.projectMenuOpen = true;
  b.redraw();
  b.click("kanban-project-row-maple-workshop");
  assert.deepEqual(b.drawnCards().sort(), ["main-orchard", "mate:mate-one:m1-cedar"]);
  b.click("kanban-home-toggle");
  b.click("kanban-home-option-firstmate");
  assert.deepEqual(b.drawnCards(), ["main-orchard"], "Firstmate + hidden maple-workshop leaves only main-orchard");

  // Reset hidden projects and register a new secondmate (mate-two) without modifying the Board.
  b.view.projectMenuOpen = true;
  b.redraw();
  b.click("kanban-show-all");
  await b.reload({ nextSecondmatesMd: bothMatesMd, nextHomeSnapshots: { "mate-one": mate1Snap, "mate-two": mate2Snap } });
  b.click("kanban-home-toggle");
  assert.ok(b.ids.includes("kanban-home-option-mate:mate-two"), "newly registered secondmate appears in home filter on reload");
  assert.equal(b.text("kanban-home-option-mate:mate-two"), "mate-two");
  b.click("kanban-home-option-mate:mate-two");
  assert.deepEqual(b.drawnCards(), ["mate:mate-two:m2-orchard"]);
  assert.equal(b.text("home-tag-mate:mate-two:m2-orchard"), "mate-two");
});

test("selected Kanban home stays across refreshes but not restarts, and its menu closes on Escape and in Chains", async () => {
  const mainSnap = makeSnapshot(HOME, [makeRecord({ id: "m-1", title: "Main task" })]);
  const mateSnap = makeSnapshot("/fictional/mates/mate-one", [makeRecord({ id: "s-1", title: "Mate task" })]);
  const secondmatesMd = "- mate-one - Mate one (home: /fictional/mates/mate-one; scope: one; projects: maple-workshop; added 2026-11-26)";
  const store = memoryStore();

  const first = await mountBoard({ snapshot: mainSnap, secondmatesMd, homeSnapshots: { "mate-one": mateSnap }, store });
  first.click("kanban-home-toggle");
  first.click("kanban-home-option-mate:mate-one");
  assert.deepEqual(first.drawnCards(), ["mate:mate-one:s-1"]);
  await first.reload();
  assert.deepEqual(first.drawnCards(), ["mate:mate-one:s-1"]);

  const restarted = await mountBoard({ snapshot: mainSnap, secondmatesMd, homeSnapshots: { "mate-one": mateSnap }, store });
  assert.match(restarted.text("kanban-home-toggle"), /All/);
  assert.deepEqual(restarted.drawnCards().sort(), ["m-1", "mate:mate-one:s-1"]);

  // Escape closes the open home menu before anything else.
  restarted.click("kanban-home-toggle");
  restarted.view.keys.focus();
  restarted.redraw();
  assert.ok(restarted.ids.includes("kanban-home-menu"));
  restarted.keyDown("root", "escape");
  assert.ok(!restarted.ids.includes("kanban-home-menu"));

  // Switching to Chains omits the Kanban home filter and closes its menu.
  restarted.click("kanban-home-toggle");
  restarted.click("view-mode-chains");
  assert.ok(!restarted.ids.includes("kanban-home-toggle"));
  restarted.click("view-mode-kanban");
  assert.ok(!restarted.ids.includes("kanban-home-menu"));

  // A mate removed from data/secondmates.md returns the selection to All.
  await first.reload({ nextSecondmatesMd: "" });
  assert.match(first.text("kanban-home-toggle"), /All/);
  assert.deepEqual(first.drawnCards(), ["m-1"]);
});

test("the Board focus command and its keys act only on drawn cards, by home and id", async () => {
  const hold = (title) => [captainHold("hold", title, "Pick | A: One | B: Two | Recommended: A")];
  const b = await mountBoard({
    snapshot: makeSnapshot(HOME, hold("Main hold")),
    secondmatesMd: mateLine("mate-a"),
    homeSnapshots: { "mate-a": makeSnapshot("/fictional/mates/mate-a", hold("Mate hold")) },
  });
  const pick = (id) => { b.click("kanban-home-toggle"); b.click(`kanban-home-option-${id}`); };
  const focusCommand = () => { b.view.handleCommand("focus", b.cx); b.redraw(); };

  pick("mate:mate-a");
  focusCommand();
  b.keyDown("root", "/", {}, "?");
  assert.deepEqual(b.drafts, [], "the main task with the same id is hidden and must not be drafted");
  b.keyDown("root", "enter");
  assert.ok(!b.ids.includes("state-mate:mate-a:hold"), "Enter folds the drawn mate card");
  b.keyDown("root", "enter");
  focusCommand();
  assert.equal(b.view.cursorId, "mate:mate-a:hold");

  // Under All the remembered mate card is restored, not the main card with the same id.
  pick("all");
  focusCommand();
  assert.equal(b.view.cursorId, "mate:mate-a:hold");

  // A main card picked earlier takes no keys once the filter hides it, in or out of Focus.
  b.click("card-hold");
  pick("mate:mate-a");
  b.keyDown("root", "/", {}, "?");
  assert.deepEqual(b.drafts, []);
  pick("all");
  b.keyDown("root", "f");
  assert.equal(b.view.focusId, "hold");
  pick("mate:mate-a");
  b.keyDown("root", "enter");
  assert.deepEqual(b.drafts, []);
  pick("all");
  b.keyDown("root", "enter");
  assert.deepEqual(b.drafts, ["[Board answer] hold: A (One)"]);
});

test("duplicate task IDs across homes stay distinct in Kanban, folding, search, cursor nav, dependencies, topics, and live workers", async () => {
  const mateHome = "/fictional/mates/mate-dup";
  const makeTask = (id, addr, project) => ({
    id, kind: "ship", project: `${HOME}/projects/${project}`, branch: `fm/${id}`, harness: "claude", backend: "hc",
    mode: "no-mistakes", yolo: false, spawn_gen: "s1", remote: null, secondmate_projects: [],
    paths: { home: HOME, meta: "", status_log: "", worktree: { path: "", present: false }, report: { path: "", present: false } },
    current_state: { state: "working", source: "status-log", detail: "working", raw: "working", observed_at: "2026-11-30T08:00:00Z", freshness: "fresh" },
    endpoint: { target: `default:${addr}`, exists: true, agent_alive: "not_checked", status: "live", observed_at: "2026-11-30T08:00:00Z", freshness: "fresh" },
    pr: { url: null, source: "absent", head: null },
    hints: { pending_decision: false, blocked_event: false, open_decisions: [], scout_report_present: false, last_event_text: "working: running" },
    actions: { watch: "", steer: "", return_channel_note: null },
    backlog: null,
  });

  const mainSnap = makeSnapshot(HOME, [
    makeRecord({ id: "shared-id", title: "Main shared login task", repo: "maple-workshop", state: "in_flight" }),
    makeRecord({ id: "shared-child", title: "Main blocked child", repo: "maple-workshop", state: "queued", unresolved_blocker_ids: ["shared-id"] }),
    makeRecord({ id: "shared-hold", title: "Main topic hold", repo: "maple-workshop", state: "queued", hold_kind: "captain", hold_bucket: "live", hold_reason: "[topic=deploy] Main deploy choice | A: Now | B: Later" }),
  ], [makeTask("shared-id", "t1m", "maple-workshop")]);

  const mateSnap = makeSnapshot(mateHome, [
    makeRecord({ id: "shared-id", title: "Mate shared login task", repo: "orchard-atlas", state: "in_flight" }),
    makeRecord({ id: "shared-child", title: "Mate blocked child", repo: "orchard-atlas", state: "queued", unresolved_blocker_ids: ["shared-id"] }),
    makeRecord({ id: "shared-hold", title: "Mate topic hold", repo: "orchard-atlas", state: "queued", hold_kind: "captain", hold_bucket: "live", hold_reason: "[topic=deploy] Mate deploy choice | A: Blue | B: Green" }),
  ], [makeTask("shared-id", "t2s", "orchard-atlas")]);

  const terminals = [
    { address: "t1m", state: "live", status: "working", pid: 4001, labels: { "firstmate.task": "fm-shared-id", "firstmate.home": "firstmate-1a2b3c4d" } },
    { address: "t2s", state: "live", status: "idle", pid: 4002, labels: { "firstmate.task": "fm-shared-id", "firstmate.home": "2ndmate-mate-dup-9f8e7d6c" } },
  ];

  const b = await mountBoard({
    snapshot: mainSnap,
    secondmatesMd: `- mate-dup - Duplicate ID mate (home: ${mateHome}; scope: dup; projects: orchard-atlas; added 2026-11-26)`,
    homeSnapshots: { "mate-dup": mateSnap },
    terminals,
  });

  // No duplicate element IDs across the rendered tree.
  const uniqueIds = new Set(b.ids);
  assert.equal(uniqueIds.size, b.ids.length, "every drawn element ID must be unique even with duplicate task IDs across homes");

  // Both duplicate-ID cards appear in Working with distinct home tags and distinct live worker strips.
  assert.ok(b.ids.includes("card-shared-id"));
  assert.ok(b.ids.includes("card-mate:mate-dup:shared-id"));
  assert.equal(b.text("home-tag-shared-id"), "Firstmate");
  assert.equal(b.text("home-tag-mate:mate-dup:shared-id"), "mate-dup");
  assert.ok(b.ids.includes("live-shared-id"));
  assert.ok(b.ids.includes("live-mate:mate-dup:shared-id"));
  assert.match(b.text("live-shared-id"), /Worker working/);
  assert.match(b.text("live-mate:mate-dup:shared-id"), /Worker idle/);

  // Folding one duplicate-ID card leaves the other home's card unfolded.
  b.click("fold-card:mate:mate-dup:shared-id");
  assert.ok(!b.ids.includes("state-mate:mate-dup:shared-id"), "mate card folded");
  assert.ok(b.ids.includes("state-shared-id"), "main card remains unfolded");
  b.click("fold-card:mate:mate-dup:shared-id");
  assert.ok(b.ids.includes("state-mate:mate-dup:shared-id"), "mate card unfolded again");

  // Topic groups stay scoped per home rather than merging main and mate topics.
  assert.ok(b.ids.includes("group-deploy"));
  assert.ok(b.ids.includes("group-mate:mate-dup:deploy"));
  assert.match(b.text("group-deploy"), /Main deploy choice/);
  assert.match(b.text("group-mate:mate-dup:deploy"), /Mate deploy choice/);

  // Chains stay the main home's own: the mate's chain is not added, and its card opens no Inspector.
  assert.equal(b.view.graph.components.length, 1);
  assert.equal(b.text("blocks-shared-id"), "★ Blocks 1 →");
  assert.ok(!b.ids.includes("blocks-mate:mate-dup:shared-id"));
  assert.ok(b.item("waits-shared-child").click);
  assert.match(b.text("waits-mate:mate-dup:shared-child"), /Mate shared login task/);
  assert.equal(b.item("waits-mate:mate-dup:shared-child").click, null);

  // Search steps through both duplicate-ID cards distinctly.
  b.view.search.set_value("shared login task");
  b.click("search-find");
  assert.equal(b.view.currentMatch, "shared-id");
  b.click("search-find");
  assert.equal(b.view.currentMatch, "mate:mate-dup:shared-id");
  b.view.clearSearch(b.cx);
  b.redraw();

  // Keyboard navigation steps from main shared-id to mate shared-id cleanly.
  b.click("card-shared-id");
  assert.equal(b.view.cursorId, "shared-id");
  b.keyDown("root", "j");
  assert.equal(b.view.cursorId, "mate:mate-dup:shared-id");

  // Dependency Inspector node click temporarily reveals a home-filtered main card without changing the filter.
  b.click("kanban-home-toggle");
  b.click("kanban-home-option-mate:mate-dup");
  assert.ok(!b.drawnCards().includes("shared-id"));
  b.click("dep-inspector-toggle");
  assert.ok(!b.ids.some((id) => id.startsWith("dep-node-mate:")));
  b.click("dep-node-shared-id");
  assert.ok(b.drawnCards().includes("shared-id"), "Inspector click temporarily reveals card excluded by home filter");
  assert.equal(b.view.kanbanHomeFilter, "mate:mate-dup", "home filter stays unchanged");
});

test("unavailable registered homes stay visible in the home filter and explain the unavailability when selected", async () => {
  const mainSnap = makeSnapshot(HOME, [
    makeRecord({ id: "main-ok", title: "Main card still loads", repo: "maple-workshop", state: "queued" }),
  ]);
  const goodMateSnap = makeSnapshot("/fictional/mates/good-mate", [
    makeRecord({ id: "good-task", title: "Good mate card", repo: "orchard-atlas", state: "queued" }),
  ]);
  const secondmatesMd = [
    "- good-mate - Healthy mate (home: /fictional/mates/good-mate; scope: good; projects: orchard-atlas; added 2026-11-26)",
    "- missing-mate - Missing folder mate (home: /fictional/mates/missing-mate; scope: missing; projects: maple-workshop; added 2026-11-26)",
    "- remote-mate - Remote builder (host: build-box; root: /srv/fm; home: /srv/mates/remote-mate; scope: remote; projects: maple-workshop; added 2026-11-26)",
    "- nohome-mate - Broken registration",
  ].join("\n");

  const b = await mountBoard({
    snapshot: mainSnap,
    secondmatesMd,
    homeSnapshots: {
      "good-mate": goodMateSnap,
      "missing-mate": { error: "Home folder not found: /fictional/mates/missing-mate" },
    },
  });
  b.click("kanban-home-toggle");

  // Main and good mate still load normally despite unavailable registered homes.
  assert.deepEqual(b.drawnCards().sort(), ["main-ok", "mate:good-mate:good-task"]);

  // Every unavailable registered home stays visible in the home filter menu with an Unavailable pill.
  assert.ok(!b.ids.includes("kanban-home-warning-dot"), "nothing unavailable is selected");
  assert.equal(b.text("kanban-home-state-mate:missing-mate"), "Unavailable");
  assert.equal(b.text("kanban-home-state-mate:remote-mate"), "Unavailable");
  assert.equal(b.text("kanban-home-state-mate:nohome-mate"), "Unavailable");

  // Selecting missing-mate explains the unavailability and offers Show all homes.
  b.click("kanban-home-option-mate:missing-mate");
  assert.deepEqual(b.drawnCards(), []);
  assert.ok(b.ids.includes("kanban-home-unavailable"));
  assert.ok(b.ids.includes("kanban-home-warning-dot"));
  assert.match(b.text("kanban-home-unavailable"), /missing-mate home files are unavailable/);
  assert.match(b.text("kanban-home-unavailable-reason"), /Home folder not found: \/fictional\/mates\/missing-mate/);

  // Selecting remote-mate explains that remote homes are not read locally.
  b.click("kanban-home-toggle");
  b.click("kanban-home-option-mate:remote-mate");
  assert.match(b.text("kanban-home-unavailable-reason"), /Remote home on build-box is not read locally/);

  // Show all homes returns to All and hides the unavailability banner.
  b.click("kanban-home-show-all");
  assert.equal(b.view.kanbanHomeFilter, null);
  assert.ok(!b.ids.includes("kanban-home-unavailable"));
  assert.deepEqual(b.drawnCards().sort(), ["main-ok", "mate:good-mate:good-task"]);
});

test("live HOME_SNAPSHOT_SCRIPT reads real fictional mate homes read-only and reports missing/unreadable files cleanly", async () => {
  const { execFile } = await import("node:child_process");
  const { chmod, mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { promisify } = await import("node:util");
  const runFile = promisify(execFile);

  const sandbox = await mkdtemp(join(tmpdir(), "fm-board-homes-"));
  const mainDir = join(sandbox, "main");
  const mateOk = join(sandbox, "mate-ok");
  const mateUnreadableBacklog = join(sandbox, "mate-unreadable");
  const mateMissingBacklog = join(sandbox, "mate-missing-backlog");
  const mateMissingDir = join(sandbox, "mate-does-not-exist");

  try {
    await mkdir(join(mainDir, "bin"), { recursive: true });
    await mkdir(join(mainDir, "data"), { recursive: true });
    await mkdir(join(mainDir, "state"), { recursive: true });
    await mkdir(join(mateOk, "data"), { recursive: true });
    await mkdir(join(mateOk, "state"), { recursive: true });
    await mkdir(join(mateUnreadableBacklog, "data"), { recursive: true });
    await mkdir(join(mateUnreadableBacklog, "state"), { recursive: true });
    await mkdir(join(mateMissingBacklog, "data"), { recursive: true });
    await mkdir(join(mateMissingBacklog, "state"), { recursive: true });

    // Minimal fictional fm-fleet-snapshot.sh that emits fm-fleet-snapshot.v1 from $FM_HOME/data/backlog.md.
    const fakeSnapshotBin = join(mainDir, "bin", "fm-fleet-snapshot.sh");
    await writeFile(fakeSnapshotBin, `#!/bin/sh
set -eu
home="$FM_HOME"
# Workers are labeled from the root of the home they belong to.
if [ "\${FM_ROOT_OVERRIDE:-$(cd "$(dirname "$0")/.." && pwd)}" != "$home" ]; then echo "wrong root" >&2; exit 1; fi
backlog="$home/data/backlog.md"
if [ ! -f "$backlog" ]; then
  printf '{"schema":"fm-fleet-snapshot.v1","generated":"2026-11-30T08:00:00Z","fm_home":"%s","backlog":{"path":"%s","present":false,"records":[]},"tasks":[]}\n' "$home" "$backlog"
  exit 0
fi
cat "$backlog"
`, { mode: 0o755 });

    const okSnap = makeSnapshot(mateOk, [
      makeRecord({ id: "live-mate-card", title: "Read from fictional mate home", repo: "maple-workshop", state: "queued" }),
    ]);
    await writeFile(join(mateOk, "data", "backlog.md"), JSON.stringify(okSnap));
    await writeFile(join(mateUnreadableBacklog, "data", "backlog.md"), JSON.stringify(okSnap));
    await chmod(join(mateUnreadableBacklog, "data", "backlog.md"), 0o000);

    const mainSnap = makeSnapshot(mainDir, [
      makeRecord({ id: "live-main-card", title: "Read from fictional main home", repo: "maple-workshop", state: "queued" }),
    ]);
    await writeFile(join(mainDir, "data", "backlog.md"), JSON.stringify(mainSnap));
    await writeFile(join(mainDir, "data", "projects.md"), "- maple-workshop - Fictional project.\n");
    await writeFile(join(mainDir, "data", "secondmates.md"), [
      `- mate-ok - Healthy local mate (home: ${mateOk}; scope: ok; projects: maple-workshop; added 2026-11-26)`,
      `- mate-unreadable - Unreadable backlog mate (home: ${mateUnreadableBacklog}; scope: bad; projects: maple-workshop; added 2026-11-26)`,
      `- mate-missing-backlog - Missing backlog mate (home: ${mateMissingBacklog}; scope: empty; projects: maple-workshop; added 2026-11-26)`,
      `- mate-missing-dir - Missing folder mate (home: ${mateMissingDir}; scope: gone; projects: maple-workshop; added 2026-11-26)`,
    ].join("\n"));

    const realExec = async (cmd, args, opts = {}) => {
      if (cmd !== "sh" && cmd !== "/usr/bin/env") return { code: 1, stdout: "", stderr: "" };
      try {
        const { stdout, stderr } = await runFile(cmd, args, { cwd: opts.cwd, timeout: opts.timeout });
        return { code: 0, stdout, stderr };
      } catch (e) {
        return { code: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? String(e.message) };
      }
    };

    const { readFile: fsReadFile } = await import("node:fs/promises");
    const source = (await fsReadFile(new URL("mods/fm-board/main.js", root), "utf8"))
      .replace(/^import .*;$/gm, "").replace("export default class FmBoard", "class FmBoard");
    const pending = [];
    const cx = {
      notify() {}, stop_propagation() {},
      spawn(fn) { pending.push(fn(cx)); },
      timer: { every() {}, after() {} },
      focus_handle: () => ({ focus() {}, is_focused: () => false, release: () => true }),
    };
    const theme = new Proxy({}, { get: () => "#808080" });
    const scope = {
      View: class {}, div: element, svg: element, v_flex: element, h_flex: element, Input: { new: element },
      h_resizable: element, resizable_panel: element,
      Popover: { new: (popId) => element().popover_id(popId) },
      InputState: { new: () => ({ on() {}, value: () => "", set_value() {} }) },
      ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
      FolderViewer: class { constructor() { this.root = null; } close() {} },
      readProjectGit: async () => new Map(),
      props: () => ({ home: mainDir, collapsed: [] }),
      checking: () => false, theme: () => theme, settings: () => ({ font_size: 14 }),
      terminals: () => [], focused: () => null, nextCommand: () => Promise.resolve(null),
      run: () => {}, layout: () => null, layoutOptions: () => ({}), setShared: () => {}, appHome: () => sandbox,
      localStorage: memoryStore(),
      readTextFile: (p) => fsReadFile(p, "utf8"),
      exec: realExec,
      watchFolder: () => new Promise(() => {}),
      pickFolder: async () => null,
    };
    const { FmBoard } = vm.runInNewContext(`${source}\n({ FmBoard })`, scope);
    const view = new FmBoard();
    view.init({}, cx);
    await Promise.all(pending.slice(0, 2));
    while (view.matesLoading) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(view.error, null);
    let items = drawn(view.render(cx));
    const text = (id) => items.find((x) => x.id === id)?.text;
    const click = (id) => { items.find((x) => x.id === id).click({}, cx); items = drawn(view.render(cx)); };
    click("kanban-home-toggle");

    assert.equal(text("home-tag-live-main-card"), "Firstmate");
    assert.equal(text("home-tag-mate:mate-ok:live-mate-card"), "mate-ok");
    assert.equal(text("kanban-home-state-mate:mate-unreadable"), "Unavailable");
    assert.equal(text("kanban-home-state-mate:mate-missing-backlog"), "Unavailable");
    assert.equal(text("kanban-home-state-mate:mate-missing-dir"), "Unavailable");

    click("kanban-home-option-mate:mate-unreadable");
    assert.match(text("kanban-home-unavailable-reason"), /Backlog file is unreadable/);

    click("kanban-home-toggle");
    click("kanban-home-option-mate:mate-missing-backlog");
    assert.match(text("kanban-home-unavailable-reason"), /Backlog file not found/);

    click("kanban-home-toggle");
    click("kanban-home-option-mate:mate-missing-dir");
    assert.match(text("kanban-home-unavailable-reason"), /Home folder not found/);
  } finally {
    await chmod(join(mateUnreadableBacklog, "data", "backlog.md"), 0o644).catch(() => {});
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("Done cap across multiple homes keeps newest completion dates and a terminal tagged for another home stays off a card", async () => {
  const mateHome = "/fictional/mates/mate-old";
  const mainRecords = [
    makeRecord({ id: "main-newest", title: "Main finished today", repo: "maple-workshop", state: "done", completion: { date: "2026-11-30", verb: "done" } }),
    makeRecord({ id: "dup-live", title: "Main task with reused address", repo: "maple-workshop", state: "in_flight" }),
  ];
  const mateRecords = Array.from({ length: 22 }, (_, i) => makeRecord({
    id: `old-done-${i}`,
    title: `Old mate done ${i}`,
    repo: "orchard-atlas",
    state: "done",
    completion: { date: "2026-11-01", verb: "done" },
  }));
  const mainTask = {
    id: "dup-live", kind: "ship", project: `${HOME}/projects/maple-workshop`, branch: "fm/dup-live", harness: "claude", backend: "hc",
    mode: "no-mistakes", yolo: false, spawn_gen: "s1", remote: null, secondmate_projects: [],
    paths: { home: HOME, meta: "", status_log: "", worktree: { path: "", present: false }, report: { path: "", present: false } },
    current_state: { state: "working", source: "status-log", detail: "working", raw: "working", observed_at: "2026-11-30T08:00:00Z", freshness: "fresh" },
    endpoint: { target: "default:t9z", exists: true, agent_alive: "not_checked", status: "live", observed_at: "2026-11-30T08:00:00Z", freshness: "fresh" },
    pr: { url: null, source: "absent", head: null },
    hints: { pending_decision: false, blocked_event: false, open_decisions: [], scout_report_present: false, last_event_text: "working" },
    actions: { watch: "", steer: "", return_channel_note: null },
    backlog: null,
  };
  const b = await mountBoard({
    snapshot: makeSnapshot(HOME, mainRecords, [mainTask]),
    secondmatesMd: `- mate-old - Older mate (home: ${mateHome}; scope: old; projects: orchard-atlas; added 2026-11-01)`,
    homeSnapshots: { "mate-old": makeSnapshot(mateHome, mateRecords) },
    // Terminal t9z has the same task id but belongs to mateHome, not main HOME.
    terminals: [{ address: "t9z", state: "live", status: "working", pid: 9001, labels: { "firstmate.task": "fm-dup-live", "firstmate.home": "2ndmate-mate-old-9f8e7d6c" } }],
  });

  // Main's 2026-11-30 Done card stays at the top of Done even when mate-old has 22 older Done cards.
  const doneCards = b.item("list-done").childIds;
  assert.equal(doneCards.length, 20);
  assert.equal(doneCards[0], "card-main-newest");

  // Reused terminal belonging to mateHome is not shown as live on main's dup-live card.
  assert.ok(!b.ids.includes("live-dup-live"), "mismatched firstmate.home terminal must not attach to another home's card");

  // A just-merged PR without a backlog completion date counts as the newest.
  const merged = {
    ...mainTask, id: "just-merged", pr: { url: "https://code.example.invalid/maple-workshop/pull/32" },
    current_state: { ...mainTask.current_state, state: "done", detail: "checks green: PR merged (ci monitor ended)" },
  };
  await b.reload({ nextSnapshot: makeSnapshot(HOME, mainRecords, [mainTask, merged]) });
  assert.deepEqual(b.item("list-done").childIds.slice(0, 2), ["card-just-merged", "card-main-newest"]);

  // Undated Done records are history: 22 of them never push a dated card out of the 20 shown.
  const undated = mateRecords.map((r) => ({ ...r, completion: { date: null, verb: null } }));
  await b.reload({ nextHomeSnapshots: { "mate-old": makeSnapshot(mateHome, undated) } });
  assert.deepEqual(b.item("list-done").childIds.slice(0, 2), ["card-just-merged", "card-main-newest"]);
});

const mateLine = (id) => `- ${id} - Fictional mate (home: /fictional/mates/${id}; scope: s; projects: p; added 2026-11-26)`;

function makeTask(id, overrides = {}) {
  return {
    id, kind: "ship", project: `${HOME}/projects/maple-workshop`, backend: "hc",
    paths: { worktree: { path: "", present: false } },
    current_state: { state: "working", detail: "working" },
    endpoint: { target: "default:t1x" },
    pr: { url: null },
    hints: { pending_decision: false, blocked_event: false, open_decisions: [], last_event_text: "working: running" },
    ...overrides,
  };
}

const captainHold = (id, title, hold) => makeRecord({
  id, title, repo: "maple-workshop", state: "queued", hold_kind: "captain", hold_bucket: "live", hold_reason: hold,
});

test("mate cards draft nothing in the main Firstmate input, while main cards keep their actions", async () => {
  const opened = { open_decisions: [{ key: "k1", verb: "needs-decision", summary: "Pick one | A: Yes | B: No" }] };
  const records = () => [
    captainHold("hold", "Own hold", "Pick a color | A: Blue | B: Green | Recommended: A"),
    captainHold("topic", "Topic hold", "[topic=deploy]"),
    makeRecord({ id: "run", title: "Running work", repo: "maple-workshop", state: "in_flight" }),
  ];
  const tasks = () => [makeTask("run", { hints: { ...makeTask("run").hints, ...opened } })];
  const b = await mountBoard({
    snapshot: makeSnapshot(HOME, records(), tasks()),
    secondmatesMd: mateLine("mate-a"),
    homeSnapshots: { "mate-a": makeSnapshot("/fictional/mates/mate-a", records(), tasks()) },
  });
  const actions = (prefix) => [
    `ask-card-card:${prefix}hold`, `ask-card-card:${prefix}run`, `ask-card-group:${prefix}deploy`,
    `opt-card:${prefix}hold-B`, `open-${prefix}run-0`, `opt-open-${prefix}run-0-A`,
  ];
  for (const id of actions("")) b.click(id);
  assert.equal(b.drafts.length, 6);
  assert.ok(b.drafts.includes("[Board answer] hold: B (Green)"));
  assert.ok(b.text("opt-card:mate:mate-a:hold-B"), "a mate card still shows its options");
  for (const id of actions("mate:mate-a:")) assert.ok(!b.item(id)?.click, `${id} must not act`);

  b.click("card-mate:mate-a:hold");
  b.keyDown("root", "/", {}, "?");
  assert.equal(b.drafts.length, 6, "the ? key leaves a mate card alone");
  b.click("card-hold");
  b.keyDown("root", "/", {}, "?");
  assert.equal(b.drafts.length, 7);

  // Focus steps through main's calls only.
  b.keyDown("root", "f");
  assert.equal(b.view.focusId, "hold");
  b.click("card-mate:mate-a:hold");
  assert.deepEqual(Array.from(b.view.captainCards(), (c) => c.key), ["hold", "topic"]);

  // A topic with no question is headed by the topic, never by the Board's own key.
  b.keyDown("root", "f");
  assert.match(b.text("fold-group:mate:mate-a:deploy"), /deploy/);
  assert.doesNotMatch(b.text("fold-group:mate:mate-a:deploy"), /mate:/);
});

test("folded Kanban cards keep their home tag", async () => {
  const b = await mountBoard({
    snapshot: makeSnapshot(HOME, [makeRecord({ id: "same", title: "Same title" })]),
    secondmatesMd: mateLine("mate-a"),
    homeSnapshots: { "mate-a": makeSnapshot("/fictional/mates/mate-a", [makeRecord({ id: "same", title: "Same title" })]) },
  });
  b.click("fold-card:same");
  b.click("fold-card:mate:mate-a:same");
  assert.ok(!b.ids.includes("state-same") && !b.ids.includes("state-mate:mate-a:same"));
  assert.equal(b.text("home-tag-same"), "Firstmate");
  assert.equal(b.text("home-tag-mate:mate-a:same"), "mate-a");
});

test("a registered mate leaves Today, NEXT MOVE, Projects, Files sources, Chains and saved colors as they were", async () => {
  const mainSnap = () => makeSnapshot(HOME, [captainHold("main-hold", "Main hold", "Choose | A: One | B: Two")]);
  const mateSnap = makeSnapshot("/fictional/mates/mate-a", [
    captainHold("mate-hold", "Mate hold", "Choose | A: One | B: Two"),
    makeRecord({ id: "mate-run", title: "Mate run", repo: "maple-works", state: "in_flight" }),
    makeRecord({ id: "mate-wait", title: "Mate wait", repo: "maple-works", unresolved_blocker_ids: ["mate-run"] }),
  ], [makeTask("mate-run", {
    paths: { worktree: { path: "/fictional/wt", present: true } },
    hints: { ...makeTask("x").hints, open_decisions: [{ key: "k", verb: "needs-decision", summary: "Mate asks" }] },
  })]);
  const look = (b) => {
    b.view.independentOpen = true;
    const kanban = b.redraw();
    const seen = kanban.filter((x) => /^(today-|next-move|project-maple)/.test(x.id)).map((x) => [x.id, x.text]);
    const sources = JSON.stringify(b.view.viewSources("maple-workshop"));
    const tag = b.view.tags.get("maple-workshop");
    b.view.setViewMode("chains", b.cx);
    const chains = b.redraw().filter((x) => /^(card-|chain|cnode|independent|home-tag)/.test(x.id)).map((x) => x.id);
    return { seen, sources, tag, chains, colors: b.store.getItem("autoProjectColors") };
  };
  const ui = { bottomTab: "projects" };
  const alone = look(await mountBoard({ snapshot: mainSnap(), ui }));
  const withMate = await mountBoard({ snapshot: mainSnap(), ui, secondmatesMd: mateLine("mate-a"), homeSnapshots: { "mate-a": mateSnap } });
  assert.ok(withMate.ids.includes("card-mate:mate-a:mate-run"), "Kanban shows the mate's cards");
  assert.ok(alone.seen.length >= 5);
  assert.deepEqual(look(withMate), alone);
});

test("a mate whose backlog file is missing is Unavailable even with live workers", async () => {
  const snap = makeSnapshot("/fictional/mates/ops", [], [makeTask("run")]);
  snap.backlog.present = false;
  const b = await mountBoard({
    snapshot: makeSnapshot(HOME, [makeRecord({ id: "main-task", title: "Main" })]),
    secondmatesMd: mateLine("ops"),
    homeSnapshots: { ops: snap },
  });
  assert.deepEqual(b.drawnCards(), ["main-task"]);
  b.click("kanban-home-toggle");
  assert.equal(b.text("kanban-home-state-mate:ops"), "Unavailable");
  b.click("kanban-home-option-mate:ops");
  assert.match(b.text("kanban-home-unavailable-reason"), /Backlog file not found: \/fictional\/mates\/ops/);
});

test("a hung or broken mate leaves the main home and other mates drawn and becomes Unavailable", async () => {
  const one = (id) => makeSnapshot(`/fictional/mates/${id}`, [makeRecord({ id: `${id}-task`, title: id })]);
  const unobserved = makeTask("odd", { current_state: { state: "unknown" } });
  const b = await mountBoard({
    snapshot: makeSnapshot(HOME, [makeRecord({ id: "main-task", title: "Main" })]),
    secondmatesMd: ["slow", "good", "odd"].map(mateLine).join("\n"),
    homeSnapshots: { good: one("good"), odd: makeSnapshot("/fictional/mates/odd", [], [unobserved]) },
    exec: async (cmd) => (cmd === "hc" ? { code: 0, stdout: "not json", stderr: "" } : { code: 0, stdout: "{}", stderr: "" }),
    hung: ["slow"],
  });
  b.click("kanban-home-toggle");
  b.click("kanban-home-option-mate:slow");
  assert.ok(!b.ids.includes("kanban-home-unavailable"), "a home still being read is not called unavailable");
  b.click("kanban-home-toggle");
  b.click("kanban-home-option-all");
  b.click("kanban-home-toggle");
  assert.equal(b.view.loading, false, "the main refresh ended without the hung mate");
  assert.deepEqual(b.drawnCards().sort(), ["main-task", "mate:good:good-task"]);
  assert.equal(b.text("kanban-home-state-mate:odd"), "Unavailable");
  for (const timer of b.timers.filter((x) => !x.cancelled && x.ms === 15000)) timer.fn(b.cx);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  b.redraw();
  assert.equal(b.text("kanban-home-state-mate:slow"), "Unavailable");
  assert.equal(b.view.error, null);
  assert.equal(b.view.matesLoading, false, "later refreshes can read mates again");
  assert.deepEqual(b.drawnCards().sort(), ["main-task", "mate:good:good-task"]);
});

test("a registry that cannot be read keeps the known homes, cards, and selection; a missing one clears them", async () => {
  const opts = {
    snapshot: makeSnapshot(HOME, [makeRecord({ id: "main-task", title: "Main" })]),
    homeSnapshots: { ops: makeSnapshot("/fictional/mates/ops", [makeRecord({ id: "ops-task", title: "Ops" })]) },
  };
  const b = await mountBoard({ ...opts, secondmatesMd: mateLine("ops") });
  b.click("kanban-home-toggle");
  b.click("kanban-home-option-mate:ops");
  await b.reload({ nextSecondmatesMd: new Error("I/O error") });
  assert.deepEqual(b.drawnCards(), ["mate:ops:ops-task"]);
  assert.match(b.text("kanban-home-toggle"), /ops/);
  assert.ok(!b.ids.includes("kanban-home-unavailable"));
  b.click("kanban-home-toggle");
  assert.match(b.text("kanban-home-registry-error"), /I\/O error/);
  await b.reload({ nextSecondmatesMd: mateLine("ops") });
  assert.ok(!b.ids.includes("kanban-home-registry-error"));

  await b.reload({ nextSecondmatesMd: null });
  assert.deepEqual(b.drawnCards(), ["main-task"]);
  assert.match(b.text("kanban-home-toggle"), /All/);
});
