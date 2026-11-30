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

async function mountBoard({
  projects = ["maple-workshop", "orchard-atlas"],
  secondmatesMd = null,
  homeSnapshots = null,
  store = memoryStore(),
  snapshot = null,
  ui = {},
  terminals = [],
  exec = async () => ({ code: 1, stdout: "", stderr: "" }),
  preview = true,
} = {}) {
  const source = (await readFile(new URL("mods/fm-board/main.js", root), "utf8"))
    .replace(/^import .*;$/gm, "").replace("export default class FmBoard", "class FmBoard");
  const pending = [];
  const focused = [];
  const timers = [];
  const scrolled = [];
  const cx = {
    notify() {},
    stop_propagation() {},
    spawn(fn) { pending.push(fn(cx)); },
    timer: { every() {}, after(ms, fn) { timers.push({ ms, fn }); } },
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
    FolderViewer: class { constructor() { this.root = null; } close() { this.root = null; } },
    readProjectGit: async () => new Map(),
    props: () => ({
      home: HOME,
      ...(preview ? { snapshot_file: snapshotFile } : {}),
      ...(state.homeSnapshots ? { home_snapshots: state.homeSnapshots } : {}),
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
    layout: () => null,
    setShared: () => {},
    appHome: () => "/fictional/herdr-home",
    localStorage: store,
    readTextFile: async (file) => {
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
    exec,
    watchFolder: () => new Promise(() => {}),
    pickFolder: async () => null,
  };
  const ctx = vm.runInNewContext(
    `${source}\n({ FmBoard, parseSecondmates, cardsFrom, dependencyGraph })`,
    scope,
  );
  const view = new ctx.FmBoard();
  view.init({}, cx);
  await Promise.all(preview ? pending : pending.slice(0, 1));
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
    await Promise.all(pending.slice(before));
    return redraw();
  };
  return {
    ...ctx, view, store, cx, redraw, click, keyDown, reload, timers, scrolled,
    get items() { return items; },
    get ids() { return items.map((x) => x.id); },
    item: (id) => items.find((x) => x.id === id),
    text: (id) => items.find((x) => x.id === id)?.text,
    drawnCards: () => items.filter((x) => x.id.startsWith("card-")).map((x) => x.id.slice(5)),
    tabIds: () => items.find((x) => x.id === "kanban-project-tabs")?.childIds ?? [],
  };
}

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

  const store = memoryStore();
  const b = await mountBoard({
    snapshot: mainSnap,
    secondmatesMd: mate1Md,
    homeSnapshots: { "mate-one": mate1Snap },
    store,
    ui: { homeMenu: true },
  });

  // Compact home filter lives inside kanban-project-tabs-wrap beside kanban-project-tabs (no nested tab strip).
  const wrap = b.item("kanban-project-tabs-wrap");
  assert.ok(wrap);
  assert.ok(wrap.childIds.includes("kanban-home-toggle") || b.ids.includes("kanban-home-toggle"));
  assert.ok(b.ids.indexOf("kanban-home-toggle") > b.ids.indexOf("kanban-search"));
  assert.ok(b.ids.indexOf("kanban-home-toggle") < b.ids.indexOf("kanban-project-tabs"));
  assert.ok(b.ids.indexOf("kanban-project-tabs") < b.ids.indexOf("board"));
  assert.match(b.text("kanban-home-toggle"), /Home.*All/);

  // Home menu lists All, Firstmate, and mate-one with counts.
  assert.ok(b.ids.includes("kanban-home-menu"));
  assert.match(b.text("kanban-home-option-all"), /All.*4/);
  assert.match(b.text("kanban-home-option-firstmate"), /Firstmate.*2/);
  assert.match(b.text("kanban-home-option-mate:mate-one"), /mate-one.*2/);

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
  b.view.homeMenuOpen = true;
  b.redraw();
  b.click("kanban-home-option-all");
  assert.deepEqual(b.drawnCards().sort(), ["main-maple", "mate:mate-one:m1-maple"]);

  // Return to All projects and test composition with Projects Visible/Invisible under All.
  b.click("kanban-project-tab-all");
  b.view.projectMenuOpen = true;
  b.redraw();
  b.click("kanban-project-row-maple-workshop");
  assert.deepEqual(b.drawnCards().sort(), ["main-orchard", "mate:mate-one:m1-cedar"]);
  b.view.homeMenuOpen = true;
  b.redraw();
  b.click("kanban-home-option-firstmate");
  assert.deepEqual(b.drawnCards(), ["main-orchard"], "Firstmate + hidden maple-workshop leaves only main-orchard");

  // Reset hidden projects and register a new secondmate (mate-two) without modifying the Board.
  b.view.projectMenuOpen = true;
  b.redraw();
  b.click("kanban-show-all");
  await b.reload({ nextSecondmatesMd: bothMatesMd, nextHomeSnapshots: { "mate-one": mate1Snap, "mate-two": mate2Snap } });
  b.view.homeMenuOpen = true;
  b.redraw();
  assert.ok(b.ids.includes("kanban-home-option-mate:mate-two"), "newly registered secondmate appears in home filter on reload");
  assert.match(b.text("kanban-home-option-mate:mate-two"), /mate-two.*1/);
  b.click("kanban-home-option-mate:mate-two");
  assert.deepEqual(b.drawnCards(), ["mate:mate-two:m2-orchard"]);
  assert.equal(b.text("home-tag-mate:mate-two:m2-orchard"), "mate-two");
});

test("selected Kanban home filter persists across reloads and restarts, handles malformed values, and closes on Escape", async () => {
  const mainSnap = makeSnapshot(HOME, [makeRecord({ id: "m-1", title: "Main task" })]);
  const mateSnap = makeSnapshot("/fictional/mates/mate-one", [makeRecord({ id: "s-1", title: "Mate task" })]);
  const secondmatesMd = "- mate-one - Mate one (home: /fictional/mates/mate-one; scope: one; projects: maple-workshop; added 2026-11-26)";
  const store = memoryStore();

  const first = await mountBoard({ snapshot: mainSnap, secondmatesMd, homeSnapshots: { "mate-one": mateSnap }, store, ui: { homeMenu: true } });
  first.click("kanban-home-option-mate:mate-one");
  assert.equal(store.getItem("kanbanHomeFilter"), "mate:mate-one");
  assert.deepEqual(first.drawnCards(), ["mate:mate-one:s-1"]);

  // Reload retains selection.
  await first.reload();
  assert.equal(first.view.kanbanHomeFilter, "mate:mate-one");
  assert.deepEqual(first.drawnCards(), ["mate:mate-one:s-1"]);

  // Restart with shared store retains selection.
  const restarted = await mountBoard({ snapshot: mainSnap, secondmatesMd, homeSnapshots: { "mate-one": mateSnap }, store });
  assert.equal(restarted.view.kanbanHomeFilter, "mate:mate-one");
  assert.deepEqual(restarted.drawnCards(), ["mate:mate-one:s-1"]);

  // Escape closes the open home menu before anything else.
  restarted.view.homeMenuOpen = true;
  restarted.view.keys.focus();
  restarted.redraw();
  assert.ok(restarted.ids.includes("kanban-home-menu"));
  restarted.keyDown("root", "escape");
  assert.equal(restarted.view.homeMenuOpen, false);
  assert.ok(!restarted.ids.includes("kanban-home-menu"));

  // Switching to Chains omits the Kanban home filter and closes its menu.
  restarted.view.homeMenuOpen = true;
  restarted.redraw();
  restarted.click("view-mode-chains");
  assert.equal(restarted.view.homeMenuOpen, false);
  assert.ok(!restarted.ids.includes("kanban-home-toggle"));

  // Malformed stored values fall back cleanly to All.
  for (const bad of ["", "   ", "mate:", "invalid-value"]) {
    const safe = await mountBoard({ snapshot: mainSnap, secondmatesMd, homeSnapshots: { "mate-one": mateSnap }, store: memoryStore({ kanbanHomeFilter: bad }) });
    assert.equal(safe.view.kanbanHomeFilter, null, `malformed ${JSON.stringify(bad)} falls back to All`);
  }

  // If a persisted mate is retired (removed from data/secondmates.md), selection resets cleanly to All.
  const retired = await mountBoard({ snapshot: mainSnap, secondmatesMd: "", store: memoryStore({ kanbanHomeFilter: "mate:mate-one" }) });
  assert.equal(retired.view.kanbanHomeFilter, null);
  assert.deepEqual(retired.drawnCards(), ["m-1"]);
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
    { address: "t1m", state: "live", status: "working", pid: 4001, labels: { "firstmate.task": "fm-shared-id", "firstmate.home": HOME } },
    { address: "t2s", state: "live", status: "idle", pid: 4002, labels: { "firstmate.task": "fm-shared-id", "firstmate.home": mateHome } },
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

  // Dependency graph keeps chains isolated per home (2 separate 2-node chains, not merged into 1).
  assert.equal(b.view.graph.components.length, 2, "each home's shared-id -> shared-child forms its own chain");
  assert.ok(b.ids.includes("blocks-shared-id"));
  assert.ok(b.ids.includes("blocks-mate:mate-dup:shared-id"));
  assert.equal(b.text("blocks-shared-id"), "★ Blocks 1 →");
  assert.equal(b.text("blocks-mate:mate-dup:shared-id"), "★ Blocks 1 →");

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

  // Dependency Inspector node click temporarily reveals a home-filtered card without changing home filter.
  b.view.homeMenuOpen = true;
  b.redraw();
  b.click("kanban-home-option-firstmate");
  assert.ok(!b.drawnCards().includes("mate:mate-dup:shared-id"));
  b.click("dep-inspector-toggle");
  const mateNodeId = "dep-node-mate:mate-dup:shared-id";
  const chainTabs = b.ids.filter((id) => id.startsWith("dep-chain-chain-"));
  for (const tabId of chainTabs) {
    if (b.ids.includes(mateNodeId)) break;
    b.click(tabId);
  }
  assert.ok(b.ids.includes(mateNodeId));
  b.click(mateNodeId);
  assert.ok(b.drawnCards().includes("mate:mate-dup:shared-id"), "Inspector click temporarily reveals card excluded by home filter");
  assert.equal(b.view.kanbanHomeFilter, "firstmate", "home filter stays unchanged");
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
    ui: { homeMenu: true },
  });

  // Main and good mate still load normally despite unavailable registered homes.
  assert.deepEqual(b.drawnCards().sort(), ["main-ok", "mate:good-mate:good-task"]);

  // Every unavailable registered home stays visible in the home filter menu with an Unavailable pill.
  assert.ok(b.ids.includes("kanban-home-warning-dot"));
  assert.equal(b.text("kanban-home-state-mate:missing-mate"), "Unavailable");
  assert.equal(b.text("kanban-home-state-mate:remote-mate"), "Unavailable");
  assert.equal(b.text("kanban-home-state-mate:nohome-mate"), "Unavailable");

  // Selecting missing-mate explains the unavailability and offers Show all homes.
  b.click("kanban-home-option-mate:missing-mate");
  assert.deepEqual(b.drawnCards(), []);
  assert.ok(b.ids.includes("kanban-home-unavailable"));
  assert.match(b.text("kanban-home-unavailable"), /missing-mate home files are unavailable/);
  assert.match(b.text("kanban-home-unavailable-reason"), /Home folder not found: \/fictional\/mates\/missing-mate/);

  // Selecting remote-mate explains that remote homes are not read locally.
  b.view.homeMenuOpen = true;
  b.redraw();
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
      props: () => ({ home: mainDir, collapsed: [], ui: { homeMenu: true } }),
      checking: () => false, theme: () => theme, settings: () => ({ font_size: 14 }),
      terminals: () => [], focused: () => null, nextCommand: () => Promise.resolve(null),
      run: () => {}, layout: () => null, setShared: () => {}, appHome: () => sandbox,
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
    assert.equal(view.error, null);
    let items = drawn(view.render(cx));
    const text = (id) => items.find((x) => x.id === id)?.text;
    const click = (id) => { items.find((x) => x.id === id).click({}, cx); items = drawn(view.render(cx)); };

    assert.equal(text("home-tag-live-main-card"), "Firstmate");
    assert.equal(text("home-tag-mate:mate-ok:live-mate-card"), "mate-ok");
    assert.equal(text("kanban-home-state-mate:mate-unreadable"), "Unavailable");
    assert.equal(text("kanban-home-state-mate:mate-missing-backlog"), "Unavailable");
    assert.equal(text("kanban-home-state-mate:mate-missing-dir"), "Unavailable");

    click("kanban-home-option-mate:mate-unreadable");
    assert.match(text("kanban-home-unavailable-reason"), /Backlog file is unreadable/);

    view.homeMenuOpen = true;
    items = drawn(view.render(cx));
    click("kanban-home-option-mate:mate-missing-backlog");
    assert.match(text("kanban-home-unavailable-reason"), /Backlog file not found/);

    view.homeMenuOpen = true;
    items = drawn(view.render(cx));
    click("kanban-home-option-mate:mate-missing-dir");
    assert.match(text("kanban-home-unavailable-reason"), /Home folder not found/);
  } finally {
    await chmod(join(mateUnreadableBacklog, "data", "backlog.md"), 0o644).catch(() => {});
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("Done cap across multiple homes keeps newest completion dates and ignores mismatched firstmate.home terminal labels", async () => {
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
    terminals: [{ address: "t9z", state: "live", status: "working", pid: 9001, labels: { "firstmate.task": "fm-dup-live", "firstmate.home": mateHome } }],
  });

  // Main's 2026-11-30 Done card stays at the top of Done even when mate-old has 22 older Done cards.
  const doneCards = b.item("list-done").childIds;
  assert.equal(doneCards.length, 20);
  assert.equal(doneCards[0], "card-main-newest");

  // Reused terminal belonging to mateHome is not shown as live on main's dup-live card.
  assert.ok(!b.ids.includes("live-dup-live"), "mismatched firstmate.home terminal must not attach to another home's card");
});

test("scheduleWatchRefresh coalesces watch bursts inside MIN_GAP_MS into one trailing refresh", async () => {
  const b = await mountBoard({
    snapshot: makeSnapshot(HOME, [
      makeRecord({ id: "main-1", title: "Main task", repo: "maple-workshop", state: "queued" }),
    ]),
  });

  // Simulate a recent refresh so watch events arrive inside MIN_GAP_MS.
  b.view.last = Date.now();
  const timersBefore = b.timers.length;
  b.view.scheduleWatchRefresh(b.cx);
  b.view.scheduleWatchRefresh(b.cx);
  assert.equal(b.timers.length, timersBefore + 1, "burst of watch events schedules only one trailing timer");

  // Once MIN_GAP_MS has elapsed and the trailing timer fires, refresh runs.
  let refreshCount = 0;
  const origRefresh = b.view.refresh.bind(b.view);
  b.view.refresh = (...args) => { refreshCount += 1; return origRefresh(...args); };
  b.view.last = Date.now() - 10_000;
  b.timers.at(-1).fn(b.cx);
  assert.equal(refreshCount, 1);
  assert.equal(b.view.pendingWatchRefresh, null);
});
