// Behavioral tests for the Todo "Later" group and the Kanban waiting-groups visibility toggle in fm-board.
// Run with: node --test tests/board-waiting-groups-toggle.test.mjs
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

async function mountBoard({
  projects = ["maple-workshop", "orchard-atlas"],
  secondmatesMd = null,
  homeSnapshots = null,
  store = memoryStore(),
  snapshot = null,
  ui = {},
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
    FolderViewer: class { constructor() { this.root = null; } close() { this.root = null; } },
    readProjectGit: async () => new Map(),
    props: () => ({ home: HOME, snapshot_file: snapshotFile, collapsed: [], ui }),
    checking: () => false,
    theme: () => theme,
    settings: () => ({ font_size: 14 }),
    terminals: () => [],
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
    exec: async (_cmd, args) => {
      if (args[2] === "registry-exists") return { code: state.secondmatesMd === null ? 1 : 0, stdout: "", stderr: "" };
      if (args[2] !== "home-snapshot") return { code: 1, stdout: "", stderr: "" };
      const id = args[3].split("/").at(-1);
      const snap = state.homeSnapshots?.[id];
      if (!snap || snap.error) return { code: 1, stdout: "", stderr: snap?.error ?? `Home folder not found: ${args[3]}` };
      return { code: 0, stdout: JSON.stringify(snap), stderr: "" };
    },
    watchFolder: () => new Promise(() => {}),
    pickFolder: async () => null,
  };
  const ctx = vm.runInNewContext(`${source}\n({ FmBoard, cardsFrom })`, scope);
  const view = new ctx.FmBoard();
  view.init({}, cx);
  for (let i = 0; i < pending.length; i++) await pending[i];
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
    ...ctx, view, store, cx, redraw, click, keyDown, reload, timers, scrolled,
    get items() { return items; },
    get ids() { return items.map((x) => x.id); },
    item: (id) => items.find((x) => x.id === id),
    text: (id) => items.find((x) => x.id === id)?.text,
    drawnCards: () => items.filter((x) => x.id.startsWith("card-")).map((x) => x.id.slice(5)),
  };
}

test("Todo groups future-held items under Later below any other Todo items without altering hold classification", async () => {
  const snap = makeSnapshot(HOME, [
    makeRecord({
      id: "future-dated",
      title: "Launch seasonal guide",
      repo: "maple-workshop",
      priority: "2",
      hold_kind: "future",
      hold_until: "2026-12-15",
      hold_reason: "After the winter release",
    }),
    makeRecord({
      id: "future-undated",
      title: "Draft yearly retrospective",
      repo: "orchard-atlas",
      priority: "3",
      hold_kind: "future",
      hold_until: null,
      hold_reason: "When Q4 closes",
    }),
    makeRecord({
      id: "done-retained-future",
      title: "Completed future item",
      repo: "maple-workshop",
      state: "done",
      checked: true,
      hold_kind: "future",
      hold_reason: "Retained history",
      completion: { date: "2026-11-29", verb: "done" },
    }),
    makeRecord({
      id: "queued-blocked",
      title: "Queued with blocker",
      repo: "maple-workshop",
      state: "queued",
      hold_kind: null,
      hold_reason: null,
      unresolved_blocker_ids: ["future-dated"],
    }),
    makeRecord({
      id: "held-now",
      title: "Answer now decision",
      repo: "maple-workshop",
      hold_kind: "captain",
      hold_bucket: "live",
      hold_reason: "Pick format",
    }),
    makeRecord({
      id: "held-deferred",
      title: "Deferred renewal",
      repo: "orchard-atlas",
      hold_kind: "captain",
      hold_bucket: "dated",
      hold_until: "2026-12-01",
      hold_reason: "Wait for December",
    }),
    makeRecord({
      id: "held-waiting-blocked",
      title: "Blocked hold",
      repo: "orchard-atlas",
      hold_kind: "captain",
      hold_bucket: "blocked",
      hold_reason: "After prerequisite lands",
      unresolved_blocker_ids: ["queued-blocked"],
    }),
    makeRecord({
      id: "held-waiting-external",
      title: "External hold",
      repo: "maple-workshop",
      hold_kind: "external",
      hold_bucket: null,
      hold_reason: "Waiting on vendor cut",
    }),
  ]);
  const b = await mountBoard({ snapshot: snap });

  // Both dated and undated future-held queued items land in Todo -> Later.
  assert.ok(b.ids.includes("todo-later"), "Todo draws a Later group for future-held items");
  assert.match(b.text("todo-later"), /^Later 2 /);
  assert.deepEqual(
    b.item("todo-later").childIds.filter((id) => id.startsWith("card-")),
    ["card-future-dated", "card-future-undated"],
  );
  // Done record with retained hold_kind: "future" stays in Done, not Todo -> Later.
  assert.ok(b.item("list-done").childIds.includes("card-done-retained-future"));
  // Queued item with unresolved_blocker_ids stays in Queued, not Todo -> Later.
  assert.ok(b.item("list-queued").childIds.includes("card-queued-blocked"));
  // Held groups keep their exact IDs and classification.
  assert.deepEqual(b.ids.filter((id) => id.startsWith("hold-")), ["hold-now", "hold-deferred", "hold-waiting"]);

  // If Todo also contains a non-future Todo card, it appears above Later.
  const regularTodo = {
    ...b.view.cards.find((c) => c.id === "future-dated"),
    id: "regular-todo",
    key: "regular-todo",
    title: "Regular todo item",
    holdKind: null,
    priority: 4,
  };
  b.view.cards.push(regularTodo);
  b.redraw();
  const todoListIds = b.item("list-todo").childIds;
  assert.equal(todoListIds[0], "card-regular-todo", "other Todo items appear above Later");
  assert.equal(todoListIds[1], "todo-later", "Later group sits below other Todo items");
  assert.equal(b.text("head-todo"), "▾ Todo 3");
  assert.match(b.text("todo-later"), /^Later 2 /);
});

test("waiting-groups toggle shows and hides only Todo Later and Held Waiting on other work with combined hidden count", async () => {
  const b = await mountBoard();

  // Default fixture has 1 Todo Later card (maple-welcome-tour) and 2 Held Waiting on other work cards
  // (orchard-label-polish, maple-release-notes). Both start visible.
  assert.ok(b.ids.includes("kanban-waiting-toggle"), "Kanban toolbar renders the waiting-groups toggle");
  assert.ok(!b.ids.includes("kanban-waiting-badge"), "no hidden count badge while visible");
  assert.ok(b.ids.includes("todo-later"));
  assert.ok(b.ids.includes("hold-waiting"));
  assert.ok(b.drawnCards().includes("maple-welcome-tour"));
  assert.ok(b.drawnCards().includes("orchard-label-polish"));
  assert.ok(b.drawnCards().includes("maple-release-notes"));
  assert.equal(b.text("head-todo"), "▾ Todo 1");
  assert.equal(b.text("head-held"), "▾ Held 8");

  // Click toggle -> hides both Later and Waiting on other work, and shows combined count (1 + 2 = 3).
  b.click("kanban-waiting-toggle");
  assert.equal(b.text("kanban-waiting-badge"), "3 hidden");
  assert.ok(!b.ids.includes("todo-later"), "Todo Later group hides when toggled off");
  assert.ok(!b.ids.includes("hold-waiting"), "Held Waiting on other work hides when toggled off");
  assert.ok(!b.drawnCards().includes("maple-welcome-tour"));
  assert.ok(!b.drawnCards().includes("orchard-label-polish"));
  assert.ok(!b.drawnCards().includes("maple-release-notes"));
  // Todo stays present (non-optional) at count 0; Held keeps Answer now (3) and Deferred (3).
  assert.equal(b.text("head-todo"), "▾ Todo 0");
  assert.equal(b.text("head-held"), "▾ Held 6");
  assert.deepEqual(b.ids.filter((id) => id.startsWith("hold-")), ["hold-now", "hold-deferred"]);
  // Other groups and columns stay untouched.
  assert.ok(b.drawnCards().includes("maple-icon-set"), "Answer now stays visible");
  assert.ok(b.drawnCards().includes("orchard-tile-refresh"), "Deferred stays visible");
  assert.ok(b.drawnCards().includes("maple-old-palette"), "Aged Deferred stays visible");
  assert.ok(b.drawnCards().includes("orchard-map-labels"), "Queued stays visible");
  assert.ok(b.drawnCards().includes("maple-card-layout"), "Blocked-in-Queued stays visible");
  assert.ok(b.drawnCards().includes("maple-preview-screen"), "Working stays visible");
  assert.ok(b.drawnCards().includes("orchard-seed-data"), "Done stays visible");

  // Click toggle again -> restores both groups and clears hidden count badge.
  b.click("kanban-waiting-toggle");
  assert.ok(!b.ids.includes("kanban-waiting-badge"));
  assert.ok(b.ids.includes("todo-later"));
  assert.ok(b.ids.includes("hold-waiting"));
  assert.ok(b.drawnCards().includes("maple-welcome-tour"));
  assert.ok(b.drawnCards().includes("orchard-label-polish"));
  assert.ok(b.drawnCards().includes("maple-release-notes"));
  assert.equal(b.text("head-todo"), "▾ Todo 1");
  assert.equal(b.text("head-held"), "▾ Held 8");

  // When Held only has Waiting on other work cards, hiding them hides the optional Held column cleanly.
  const onlyWaitingSnap = makeSnapshot(HOME, [
    makeRecord({ id: "only-wait", title: "Only waiting hold", hold_kind: "external", hold_reason: "External wait" }),
    makeRecord({ id: "plain-queued", title: "Plain queued", state: "queued" }),
  ]);
  const b2 = await mountBoard({ snapshot: onlyWaitingSnap });
  assert.ok(b2.ids.includes("col-held"));
  b2.click("kanban-waiting-toggle");
  assert.equal(b2.text("kanban-waiting-badge"), "1 hidden");
  assert.ok(!b2.ids.includes("col-held"), "optional Held column hides when all its cards are hidden");
  b2.click("kanban-waiting-toggle");
  assert.ok(b2.ids.includes("col-held"), "Held column reappears when waiting groups are shown again");

  // When no waiting-group cards exist at all, toggling still keeps the control usable with 0 hidden.
  const noWaitingSnap = makeSnapshot(HOME, [
    makeRecord({ id: "only-queued", title: "Only queued", state: "queued" }),
  ]);
  const b3 = await mountBoard({ snapshot: noWaitingSnap });
  b3.click("kanban-waiting-toggle");
  assert.equal(b3.text("kanban-waiting-badge"), "0 hidden");
  b3.click("kanban-waiting-toggle");
  assert.ok(!b3.ids.includes("kanban-waiting-badge"));
});

test("waiting-groups visibility persists across Board refreshes, fresh mounts (restarts), and handles malformed storage", async () => {
  const store = memoryStore();
  const first = await mountBoard({ store });

  assert.equal(first.view.hideWaitingGroups, false);
  first.click("kanban-waiting-toggle");
  assert.equal(store.getItem("hideWaitingGroups"), "true");
  assert.equal(first.text("kanban-waiting-badge"), "3 hidden");
  assert.ok(!first.ids.includes("todo-later"));
  assert.ok(!first.ids.includes("hold-waiting"));

  // Retained across an in-place Board refresh.
  await first.reload();
  assert.equal(first.view.hideWaitingGroups, true);
  assert.equal(first.text("kanban-waiting-badge"), "3 hidden");
  assert.ok(!first.ids.includes("todo-later"));
  assert.ok(!first.ids.includes("hold-waiting"));

  // Retained across a fresh Board mount sharing storage (Herdr restart).
  const restarted = await mountBoard({ store });
  assert.equal(restarted.view.hideWaitingGroups, true);
  assert.equal(restarted.text("kanban-waiting-badge"), "3 hidden");
  assert.ok(!restarted.ids.includes("todo-later"));
  assert.ok(!restarted.ids.includes("hold-waiting"));
  assert.ok(restarted.drawnCards().includes("maple-icon-set"));

  // Toggling back to Visible persists across the next restart.
  restarted.click("kanban-waiting-toggle");
  assert.equal(store.getItem("hideWaitingGroups"), "false");
  const visibleAgain = await mountBoard({ store });
  assert.equal(visibleAgain.view.hideWaitingGroups, false);
  assert.ok(!visibleAgain.ids.includes("kanban-waiting-badge"));
  assert.ok(visibleAgain.ids.includes("todo-later"));
  assert.ok(visibleAgain.ids.includes("hold-waiting"));

  // Malformed storage values fail safe to Visible without throwing.
  for (const bad of ["{not-bool", "1", "yes", ""]) {
    const safe = await mountBoard({ store: memoryStore({ hideWaitingGroups: bad }) });
    assert.equal(safe.view.hideWaitingGroups, false);
    assert.ok(safe.ids.includes("todo-later"));
    assert.ok(safe.ids.includes("hold-waiting"));
  }

  // ui.hideWaitingGroups supports deterministic preview fixtures without touching storage.
  const preview = await mountBoard({ store: memoryStore(), ui: { hideWaitingGroups: true } });
  assert.equal(preview.view.hideWaitingGroups, true);
  assert.equal(preview.text("kanban-waiting-badge"), "3 hidden");
});

test("waiting-groups toggle composes with Home filter, secondmates, Project tabs, and Projects visibility", async () => {
  const mainSnap = makeSnapshot(HOME, [
    makeRecord({ id: "main-later-maple", title: "Main later maple", repo: "maple-workshop", hold_kind: "future", hold_reason: "Later" }),
    makeRecord({ id: "main-wait-maple", title: "Main wait maple", repo: "maple-workshop", hold_kind: "external", hold_reason: "Wait ext" }),
    makeRecord({ id: "main-wait-orchard", title: "Main wait orchard", repo: "orchard-atlas", hold_kind: "captain", hold_bucket: "blocked", hold_reason: "Wait blocker" }),
    makeRecord({ id: "main-later-untagged", title: "Main later untagged", repo: "-", hold_kind: "future", hold_reason: "Later untagged" }),
    makeRecord({ id: "main-now-maple", title: "Main answer now", repo: "maple-workshop", hold_kind: "captain", hold_bucket: "live", hold_reason: "Decide now" }),
  ]);
  const mateSnap = makeSnapshot("/fictional/mates/mate-alpha", [
    makeRecord({ id: "mate-later-orchard", title: "Mate later orchard", repo: "orchard-atlas", hold_kind: "future", hold_reason: "Mate later" }),
    makeRecord({ id: "mate-wait-maple", title: "Mate wait maple", repo: "maple-workshop", hold_kind: "external", hold_reason: "Mate wait" }),
    makeRecord({ id: "mate-queued-maple", title: "Mate queued", repo: "maple-workshop", state: "queued" }),
  ]);
  const secondmatesMd = "- mate-alpha - Alpha mate (home: /fictional/mates/mate-alpha; scope: alpha; projects: maple-workshop, orchard-atlas; added 2026-11-26)\n";

  const b = await mountBoard({
    snapshot: mainSnap,
    secondmatesMd,
    homeSnapshots: { "mate-alpha": mateSnap },
    ui: { projectMenu: true },
  });

  // All homes + All projects: 3 Later (main-later-maple, main-later-untagged, mate-later-orchard)
  // + 3 Waiting on other work (main-wait-maple, main-wait-orchard, mate-wait-maple) = 6 combined.
  assert.match(b.text("todo-later"), /^Later 3 /);
  assert.match(b.text("hold-waiting"), /^Waiting on other work 3 /);
  assert.equal(b.text("kanban-project-tab-count-all"), "8");

  b.click("kanban-waiting-toggle");
  assert.equal(b.text("kanban-waiting-badge"), "6 hidden");
  assert.ok(!b.ids.includes("todo-later"));
  assert.ok(!b.ids.includes("hold-waiting"));
  assert.ok(b.drawnCards().includes("main-now-maple"), "Answer now stays visible");
  assert.ok(b.drawnCards().includes("mate:mate-alpha:mate-queued-maple"), "secondmate Queued stays visible");
  // Project tab counts stay stable across waiting-group toggles, matching Projects visibility behavior.
  assert.equal(b.text("kanban-project-tab-count-all"), "8");

  // Composes with Projects visibility under All: hiding orchard-atlas removes 2 waiting cards from scope -> 4 hidden.
  b.click("kanban-project-row-orchard-atlas");
  assert.equal(b.text("kanban-waiting-badge"), "4 hidden");

  // Composes with Project tab: selecting maple-workshop scopes to maple-workshop waiting cards (3: main-later-maple, main-wait-maple, mate-wait-maple).
  b.click("kanban-project-tab-maple-workshop");
  assert.equal(b.text("kanban-waiting-badge"), "3 hidden");

  // Composes with Home filter: selecting Firstmate + maple-workshop -> 2 hidden (main-later-maple, main-wait-maple).
  b.click("kanban-home-toggle");
  b.click("kanban-home-option-firstmate");
  assert.equal(b.text("kanban-waiting-badge"), "2 hidden");

  // Selecting mate-alpha + maple-workshop -> 1 hidden (mate-wait-maple).
  b.click("kanban-home-toggle");
  b.click("kanban-home-option-mate:mate-alpha");
  assert.equal(b.text("kanban-waiting-badge"), "1 hidden");

  // Switching back to All homes + All projects with orchard-atlas still hidden -> 4 hidden; toggling visible reveals only visible-project waiting cards.
  b.click("kanban-home-toggle");
  b.click("kanban-home-option-all");
  b.click("kanban-project-tab-all");
  assert.equal(b.text("kanban-waiting-badge"), "4 hidden");
  b.click("kanban-waiting-toggle");
  assert.ok(b.drawnCards().includes("main-later-maple"));
  assert.ok(b.drawnCards().includes("main-later-untagged"));
  assert.ok(b.drawnCards().includes("main-wait-maple"));
  assert.ok(b.drawnCards().includes("mate:mate-alpha:mate-wait-maple"));
  assert.ok(!b.drawnCards().includes("main-wait-orchard"), "hidden orchard-atlas stays hidden");
  assert.ok(!b.drawnCards().includes("mate:mate-alpha:mate-later-orchard"), "hidden orchard-atlas mate card stays hidden");
});

test("waiting-groups toggle leaves Today Waiting on you, NEXT MOVE, Focus, Chains, bottom tabs, and backlog data untouched, and composes with Inspector and keyboard nav", async () => {
  const snapshotCopy = structuredClone(baseSnapshot);
  const beforeJson = JSON.stringify(snapshotCopy);
  const store = memoryStore();

  const b = await mountBoard({ store, snapshot: snapshotCopy });
  const baselineToday = {
    done: b.text("today-done"),
    waiting: b.text("today-waiting"),
    working: b.text("today-working"),
    ready: b.text("today-ready"),
    blocked: b.text("today-blocked"),
  };
  const baselineNextMove = b.text("next-move");

  // Hide waiting groups.
  b.click("kanban-waiting-toggle");
  assert.deepEqual({
    done: b.text("today-done"),
    waiting: b.text("today-waiting"),
    working: b.text("today-working"),
    ready: b.text("today-ready"),
    blocked: b.text("today-blocked"),
  }, baselineToday, "Today strip including Waiting on you is untouched");
  assert.equal(b.text("next-move"), baselineNextMove, "NEXT MOVE is untouched");

  // Focus mode still steps through captain calls (Answer now + failed) unaffected.
  b.click("focus-toggle");
  assert.equal(b.view.focusMode, true);
  assert.equal(b.view.focusId, "maple-icon-set");
  b.click("focus-toggle");

  // Keyboard navigation skips empty Todo (whose only card is in hidden Later) and hidden Waiting on other work cards.
  b.view.handleCommand("focus", b.cx);
  b.redraw();
  assert.equal(b.view.cursorId, "orchard-map-labels", "cursor skips empty Todo and starts on first Queued card");
  b.keyDown("root", "l");
  assert.equal(b.view.cursorId, "maple-icon-set", "l moves to Held");
  for (let i = 0; i < 10; i++) b.keyDown("root", "j");
  assert.equal(b.view.cursorId, "maple-old-palette", "j stops at last Deferred card and never reaches hidden Waiting on other work");

  // Explicit Dependency Inspector click temporarily reveals a hidden Waiting on other work card without changing saved setting.
  b.click("dep-inspector-toggle");
  assert.ok(!b.drawnCards().includes("orchard-label-polish"), "opening Inspector alone does not reveal hidden waiting card");
  b.click("dep-chain-chain-2");
  b.click("dep-node-orchard-label-polish");
  assert.ok(b.drawnCards().includes("orchard-label-polish"), "explicit Inspector node click temporarily reveals hidden Waiting on other work card");
  assert.ok(!b.drawnCards().includes("maple-release-notes"), "other Waiting on other work cards stay hidden");
  assert.equal(store.getItem("hideWaitingGroups"), "true", "saved toggle setting is unchanged");
  assert.equal(b.text("kanban-waiting-badge"), "3 hidden", "hidden count badge stays unchanged during temporary reveal");
  const ring = b.timers.findLast((x) => x.ms === 4000);
  assert.ok(ring);
  ring.fn(b.cx);
  b.redraw();
  assert.ok(!b.drawnCards().includes("orchard-label-polish"), "card hides again once ring clears");
  b.click("dep-inspector-close");

  // Switching to Chains omits the Kanban toggle and keeps Chains + Independent unfiltered.
  b.click("view-mode-chains");
  assert.ok(!b.ids.includes("kanban-waiting-toggle"), "Chains view omits Kanban waiting-groups toggle");
  assert.ok(b.ids.includes("chain-node-orchard-label-polish"), "Chains still draws Waiting on other work node");
  b.click("head-independent");
  assert.ok(b.drawnCards().includes("maple-welcome-tour"), "Chains Independent drawer still draws Todo Later card");
  assert.ok(b.drawnCards().includes("maple-release-notes"), "Chains Independent drawer still draws Waiting on other work card");

  // Switching back to Kanban restores the hidden state and count badge.
  b.click("view-mode-kanban");
  assert.equal(b.text("kanban-waiting-badge"), "3 hidden");
  assert.ok(!b.drawnCards().includes("maple-welcome-tour"));

  // Bottom tabs stay untouched.
  b.click("bottom-tab-projects");
  assert.ok(b.ids.includes("project-maple-workshop"));
  b.click("bottom-tab-commands");
  assert.ok(b.ids.includes("ask-maple-workshop"));

  // Backlog snapshot data was never mutated.
  assert.equal(JSON.stringify(snapshotCopy), beforeJson, "backlog snapshot data is untouched");
});

test("scrollToCard targets the exact direct child index when Todo has both regular and Later items", async () => {
  const snap = makeSnapshot(HOME, [
    makeRecord({ id: "future-a", title: "Future A", hold_kind: "future", hold_reason: "Later A", priority: "1" }),
    makeRecord({ id: "future-b", title: "Future B", hold_kind: "future", hold_reason: "Later B", priority: "2" }),
  ]);
  const b = await mountBoard({ snapshot: snap });
  const base = b.view.cards[0];
  b.view.cards.push(
    { ...base, id: "reg-1", key: "reg-1", title: "Regular 1", holdKind: null, priority: 1 },
    { ...base, id: "reg-2", key: "reg-2", title: "Regular 2", holdKind: null, priority: 2 },
  );
  b.redraw();
  b.scrolled.length = 0;
  b.view.scrollToCard(b.view.cards.find((c) => c.id === "reg-1"));
  b.view.scrollToCard(b.view.cards.find((c) => c.id === "reg-2"));
  b.view.scrollToCard(b.view.cards.find((c) => c.id === "future-b"));
  assert.deepEqual(b.scrolled.map((s) => s.idx), [0, 1, 2], "direct children are reg-1 (0), reg-2 (1), and todo-later container (2)");
});
