// Behavioral tests for `/` search focus, Escape return to Board, literal `/` in text fields,
// Board search key hint, and `fm-board.search` command support.
// Run with: node --test tests/board-search-slash.test.mjs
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

function findNode(tree, id) {
  if (!tree || typeof tree !== "object") return null;
  if (tree.node.id === id) return tree;
  for (const kid of tree.node.kids) {
    const hit = findNode(kid, id);
    if (hit) return hit;
  }
  return null;
}

function memoryStore(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : undefined),
    setItem: (k, v) => { data.set(k, String(v)); },
  };
}

// Mounts fm-board with a focus-handle stack that models GPUI focus transfer between
// Board handles (`root`) and `InputState` instances, plus bubble-up key dispatch along
// the rendered element ancestor chain from the focused target.
async function mountBoard({
  projects = ["maple-workshop", "orchard-atlas"],
  store = memoryStore(),
  snapshot = null,
  ui = {},
  focusedTarget = null,
  commandQueue = [],
} = {}) {
  const source = (await readFile(new URL("mods/fm-board/main.js", root), "utf8"))
    .replace(/^import .*;$/gm, "").replace("export default class FmBoard", "class FmBoard");
  const pending = [];
  const io = [];
  const focused = [];
  const commands = [];
  const drafts = [];
  const scrolls = [];
  const timers = [];
  const commandWaiters = [];

  const trackIo = (fn) => (...args) => {
    const p = Promise.resolve(fn(...args));
    io.push(p);
    return p;
  };

  const cx = {
    notify() {},
    stop_propagation() {},
    spawn(fn) { pending.push(fn(cx)); },
    timer: {
      every() {},
      after(ms, fn) {
        const timer = { ms, fn, cancelled: false, cancel() { timer.cancelled = true; } };
        timers.push(timer);
        return timer;
      },
    },
    focus_handle() {
      const handle = {
        focus() { focused.push(handle); },
        is_focused: () => focused.at(-1) === handle,
        release: () => true,
      };
      return handle;
    },
  };

  const input = (opts = {}) => {
    let text = opts.value ?? "";
    const listeners = {};
    const handle = {};
    const emit = (ev) => { for (const fn of listeners[ev] ?? []) fn({}, cx); };
    const state = {
      on(ev, fn) { (listeners[ev] ??= []).push(fn); },
      emit,
      value: () => text,
      set_value(v) { text = v; },
      is_focused: () => focused.at(-1) === handle,
      focus() {
        if (focused.at(-1) !== handle) {
          focused.push(handle);
          emit("focus");
        }
      },
      blur() {
        if (focused.at(-1) === handle) {
          focused.push({});
          emit("blur");
        }
      },
    };
    return state;
  };

  const theme = new Proxy({}, { get: () => "#808080" });
  const scope = {
    View: class {},
    div: element,
    svg: element,
    v_flex: element,
    h_flex: element,
    Input: {
      new: (state) => {
        const el = element();
        el.node.inputState = state;
        return el;
      },
    },
    h_resizable: element,
    resizable_panel: element,
    Popover: { new: (popId) => element().popover_id(popId) },
    InputState: { new: input },
    ScrollHandle: { new: () => ({ scroll_to_item(idx) { scrolls.push(idx); } }) },
    FolderViewer: class { constructor() { this.root = null; } close() { this.root = null; } },
    readProjectGit: async () => new Map(),
    props: () => ({ home: HOME, snapshot_file: snapshotFile, collapsed: [], ui }),
    checking: () => false,
    theme: () => theme,
    settings: () => ({ font_size: 14 }),
    terminals: () => [],
    focused: () => (typeof focusedTarget === "function" ? focusedTarget() : focusedTarget),
    nextCommand: () => {
      if (commandQueue.length) return Promise.resolve(commandQueue.shift());
      return new Promise((resolve) => { commandWaiters.push(resolve); });
    },
    run: (name, args) => { commands.push({ name, args }); },
    openOverlay: () => "overlay-1",
    layout: () => null, layoutOptions: () => ({}),
    setShared: () => {},
    appHome: () => "/fictional/herdr-home",
    localStorage: store,
    readTextFile: trackIo(async (file) => {
      if (file === snapshotFile) return JSON.stringify(snapshot ?? baseSnapshot);
      if (file === `${HOME}/data/projects.md`) {
        return projects.map((name) => `- ${name} - Fictional project.\n`).join("");
      }
      throw new Error(`no such file: ${file}`);
    }),
    exec: trackIo(async () => ({ code: 1, stdout: "", stderr: "" })),
    watchFolder: () => new Promise(() => {}),
    pickFolder: async () => null,
  };

  const { FmBoard } = vm.runInNewContext(`${source}\n({ FmBoard })`, scope);
  const view = new FmBoard();
  view.init({}, cx);
  for (let i = 0; i < 5; i++) {
    await Promise.allSettled([...io]);
    await new Promise((r) => setImmediate(r));
  }
  view.insertCardText = (text) => drafts.push(text);

  let tree = view.render(cx);
  let items = drawn(tree);

  const redraw = () => {
    tree = view.render(cx);
    items = drawn(tree);
    return items;
  };

  // Finds the path from root down to the node owning either `inputState` or `id`.
  const pathTo = (predicate, node = tree, trail = []) => {
    if (!node || typeof node !== "object") return null;
    const nextTrail = [...trail, node];
    if (predicate(node)) return nextTrail;
    for (const kid of node.node.kids) {
      const hit = pathTo(predicate, kid, nextTrail);
      if (hit) return hit;
    }
    return null;
  };

  // Simulates GPUI bubbling `on_key_down` from the focused node up to `panel-frame`,
  // stopping when any handler calls `cx.stop_propagation()`. If focus is on an InputState
  // and no handler stops propagation for a printable character, types it literally.
  const dispatchKey = (key, modifiers = {}, keyChar = undefined, keystroke = undefined) => {
    const activeInput = [view.search, view.ask, view.source, view.name].find((st) => st.is_focused());
    const trail = activeInput
      ? pathTo((n) => n.node.inputState === activeInput)
      : pathTo((n) => n.node.calls.some((c) => c[0] === "track_focus" && c[1].is_focused?.()));
    assert.ok(trail, "no focused element in rendered tree");

    let stopped = false;
    const keyCx = {
      notify() {},
      stop_propagation() { stopped = true; },
      timer: cx.timer,
    };
    const event = { key, modifiers, key_char: keyChar, keystroke };
    for (let i = trail.length - 1; i >= 0; i--) {
      const handler = trail[i].node.keyDown;
      if (!handler) continue;
      handler(event, keyCx);
      if (stopped) break;
    }
    if (!stopped && activeInput) {
      if (key === "enter") {
        activeInput.emit("submit");
      } else if (typeof keyChar === "string" && keyChar.length === 1 && !modifiers.control && !modifiers.platform && !modifiers.alt) {
        activeInput.set_value(activeInput.value() + keyChar);
      }
    }
    redraw();
    return { stopped };
  };

  const click = (id, event = {}) => {
    const item = items.find((x) => x.id === id);
    assert.ok(item?.click, `nothing to click at ${id}`);
    item.click(event, cx);
    redraw();
  };

  const sendCommand = async (cmd) => {
    if (commandWaiters.length) {
      const resolve = commandWaiters.shift();
      resolve(cmd);
    } else {
      commandQueue.push(cmd);
    }
    await new Promise((r) => setImmediate(r));
    redraw();
  };

  const closeCommands = async () => {
    while (commandWaiters.length) commandWaiters.shift()(null);
    await new Promise((r) => setImmediate(r));
  };

  return {
    view,
    commands,
    drafts,
    scrolls,
    get items() { return items; },
    get ids() { return items.map((x) => x.id); },
    find: (id) => findNode(tree, id),
    redraw,
    click,
    dispatchKey,
    sendCommand,
    closeCommands,
    focusedOn: (id) => {
      const handle = items.find((x) => x.id === id)?.calls.find((c) => c[0] === "track_focus")?.[1];
      assert.ok(handle, `${id} tracks no focus handle`);
      return focused.at(-1) === handle;
    },
  };
}

test("unmodified / focuses Search tasks when Board has keyboard focus in Kanban or Chains", async () => {
  for (const viewMode of ["kanban", "chains"]) {
    const b = await mountBoard({ ui: { viewMode } });
    try {
      await b.sendCommand("focus");
      assert.ok(b.focusedOn("root"), `${viewMode}: Board starts focused`);
      assert.equal(b.view.search.is_focused(), false);

      const res = b.dispatchKey("/", {}, "/", "/");
      assert.equal(res.stopped, true, `${viewMode}: / is handled by Board`);
      assert.equal(b.view.search.is_focused(), true, `${viewMode}: / focuses Search tasks`);
      assert.equal(b.focusedOn("root"), false, `${viewMode}: Board root handle yields focus to search`);
      assert.equal(b.view.panelFocused(), true, `${viewMode}: panel perimeter stays focused`);
      assert.equal(b.view.search.value(), "", `${viewMode}: / is not typed into Search tasks`);
    } finally {
      await b.closeCommands();
    }
  }
});

test("Escape from Search tasks clears search and returns focus to Board navigation in Kanban and Chains", async () => {
  // Kanban: empty search Escape returns to Board without closing inspector or returning to terminal.
  const b = await mountBoard({
    focusedTarget: { space: "s1", tab: "tb1", pane: "p1", terminal: "t1" },
  });
  try {
    await b.sendCommand("focus");
    b.dispatchKey("l");
    assert.equal(b.view.cursorId, "orchard-map-labels");
    b.click("dep-inspector-toggle");
    assert.equal(b.view.inspectorOpen, true);

    b.dispatchKey("/", {}, "/", "/");
    assert.equal(b.view.search.is_focused(), true);

    const emptyEsc = b.dispatchKey("escape", {}, undefined, "escape");
    assert.equal(emptyEsc.stopped, true);
    assert.equal(b.view.search.is_focused(), false, "Escape blurs Search tasks");
    assert.equal(b.focusedOn("root"), true, "Escape returns keyboard focus to Board");
    assert.equal(b.view.cursorId, "orchard-map-labels", "Board cursor stays on previous card");
    assert.equal(b.view.inspectorOpen, true, "Escape from search does not close inspector");
    assert.deepEqual(b.commands, [], "Escape from search does not return focus to terminal");

    // Board navigation works immediately after Escape returns from search.
    b.dispatchKey("j");
    assert.equal(b.view.cursorId, "maple-card-layout");

    // Active typed + submitted search: Escape clears search and returns focus to Board.
    b.dispatchKey("/", {}, "/", "/");
    assert.equal(b.view.search.is_focused(), true);
    for (const ch of "maple") b.dispatchKey(ch, {}, ch, ch);
    b.dispatchKey("enter");
    assert.equal(b.view.query, "maple");
    assert.ok(!b.ids.includes("card-orchard-map-labels"), "non-matching card filtered while query is active");

    const queryEsc = b.dispatchKey("escape", {}, undefined, "escape");
    assert.equal(queryEsc.stopped, true);
    assert.equal(b.view.query, "", "Escape clears active search query");
    assert.equal(b.view.search.value(), "", "Escape clears search field value");
    assert.equal(b.view.search.is_focused(), false);
    assert.equal(b.focusedOn("root"), true, "Escape after query returns focus to Board");
    assert.equal(b.view.cursorId, "maple-card-layout", "cursor remains restored on Board");
    assert.ok(b.ids.includes("card-orchard-map-labels"), "full board is restored");

    // Subsequent Escape on Board closes inspector first, then returns to terminal.
    b.dispatchKey("escape");
    assert.equal(b.view.inspectorOpen, false);
    assert.deepEqual(b.commands, []);
    b.dispatchKey("escape");
    assert.deepEqual(JSON.parse(JSON.stringify(b.commands)), [{ name: "pane.focus", args: { terminal: "t1" } }]);
  } finally {
    await b.closeCommands();
  }

  // Chains: typed (unsubmitted) search Escape clears value and returns focus to Board without closing detail.
  const c = await mountBoard({
    ui: { viewMode: "chains" },
    focusedTarget: { space: "s1", tab: "tb1", pane: "p1", terminal: "t2" },
  });
  try {
    await c.sendCommand("focus");
    c.dispatchKey("j");
    const chosen = c.view.cursorId;
    c.dispatchKey("enter");
    assert.equal(c.view.selectedCardId, chosen);

    c.dispatchKey("/", {}, "/", "/");
    assert.equal(c.view.search.is_focused(), true);
    for (const ch of "draft") c.dispatchKey(ch, {}, ch, ch);
    assert.equal(c.view.search.value(), "draft");

    c.dispatchKey("escape", {}, undefined, "escape");
    assert.equal(c.view.search.value(), "");
    assert.equal(c.view.search.is_focused(), false);
    assert.equal(c.focusedOn("root"), true);
    assert.equal(c.view.cursorId, chosen);
    assert.equal(c.view.selectedCardId, chosen, "Escape from search does not close Chains detail");
    assert.deepEqual(c.commands, []);
  } finally {
    await c.closeCommands();
  }
});

test("/ in text fields remains literal input, modified / is untouched, and Focus mode stays unchanged", async () => {
  const b = await mountBoard({ ui: { bottomTab: "commands" } });
  try {
    // 1) In Search tasks, / is literal input and Enter keeps stepping through matches.
    await b.sendCommand("focus");
    b.dispatchKey("/", {}, "/", "/");
    assert.equal(b.view.search.is_focused(), true);
    for (const ch of "a/b") b.dispatchKey(ch, {}, ch, ch);
    assert.equal(b.view.search.value(), "a/b", "/ inside Search tasks stays literal");

    b.view.search.set_value("maple");
    b.dispatchKey("enter");
    assert.equal(b.view.query, "maple");
    const firstMatch = b.view.currentMatch;
    b.dispatchKey("enter");
    assert.notEqual(b.view.currentMatch, firstMatch, "repeated Enter in Search tasks still steps matches");
    b.dispatchKey("escape");
    assert.equal(b.focusedOn("root"), true);

    // 2) In Commands ask input and Projects add-form inputs, / stays literal and never focuses Search tasks.
    b.view.ask.focus();
    const askRes = b.dispatchKey("/", {}, "/", "/");
    assert.equal(askRes.stopped, false);
    assert.equal(b.view.ask.value(), "/", "/ in Commands input stays literal");
    assert.equal(b.view.search.is_focused(), false);

    b.click("bottom-tab-projects");
    b.click("add-open");
    b.view.source.focus();
    b.dispatchKey("/", {}, "/", "/");
    assert.equal(b.view.source.value(), "/", "/ in source input stays literal");
    assert.equal(b.view.search.is_focused(), false);

    b.view.name.focus();
    b.dispatchKey("/", {}, "/", "/");
    assert.equal(b.view.name.value(), "/", "/ in name input stays literal");
    assert.equal(b.view.search.is_focused(), false);

    // 3) On focused Board, modified / never focuses Search tasks, and Shift+/ (?) still drafts Ask.
    await b.sendCommand("focus");
    const selected = b.view.cursorId;
    for (const mod of [
      { shift: true },
      { control: true },
      { alt: true },
      { platform: true },
      { function: true },
    ]) {
      const res = b.dispatchKey("/", mod, undefined);
      assert.equal(b.view.search.is_focused(), false, `modified / (${JSON.stringify(mod)}) must not focus Search tasks`);
      assert.equal(res.stopped, false, `modified / (${JSON.stringify(mod)}) passes through`);
    }
    const askKey = b.dispatchKey("/", { shift: true }, "?", "shift-/");
    assert.equal(askKey.stopped, true, "Shift+/ (?) triggers Ask firstmate");
    assert.equal(b.view.search.is_focused(), false);
    assert.equal(b.drafts.length, 1);
    assert.ok(b.drafts[0].startsWith(`\`[Board card] ${selected}:`));

    const plainAskChar = b.dispatchKey("/", {}, "?");
    assert.equal(plainAskChar.stopped, true, "key_char ? triggers Ask firstmate even without shift flag");
    assert.equal(b.view.search.is_focused(), false);
    assert.equal(b.drafts.length, 2);

    // 4) In Focus mode, unmodified / does not hijack Focus mode into Search tasks.
    b.dispatchKey("f");
    assert.equal(b.view.focusMode, true);
    const focusRes = b.dispatchKey("/", {}, "/", "/");
    assert.equal(focusRes.stopped, false);
    assert.equal(b.view.search.is_focused(), false);
    assert.equal(b.focusedOn("root"), true);
  } finally {
    await b.closeCommands();
  }
});

test("Board search hint displays / only in Kanban and Chains outside Focus mode", async () => {
  const b = await mountBoard({ ui: { viewMode: "kanban" } });
  try {
    const searchFind = () => b.items.find((x) => x.id === "search-find");
    const tooltipOf = (entry) => entry.calls.findLast((c) => c[0] === "tooltip")?.[1] ?? "";

    assert.equal(searchFind().text, "/", "Kanban search control shows / key hint");
    assert.match(tooltipOf(searchFind()), /\(\/\)/, "Kanban search tooltip documents /");

    // In Focus mode, / is unsupported and omitted from both search-find and focus-hint.
    b.click("focus-toggle");
    assert.equal(b.view.focusMode, true);
    assert.equal(searchFind().text, "", "Focus mode omits / key hint from search-find");
    assert.ok(!tooltipOf(searchFind()).includes("(/)"), "Focus mode tooltip omits /");
    assert.ok(!b.items.find((x) => x.id === "focus-hint").text.includes("/"), "focus-hint documents only Focus keys");

    b.click("focus-toggle");
    assert.equal(b.view.focusMode, false);
    assert.equal(searchFind().text, "/");

    // Chains mode also shows / key hint.
    b.click("view-mode-chains");
    assert.equal(b.view.viewMode, "chains");
    assert.equal(searchFind().text, "/", "Chains search control shows / key hint");
    assert.match(tooltipOf(searchFind()), /\(\/\)/, "Chains search tooltip documents /");
  } finally {
    await b.closeCommands();
  }
});

test("nextCommand search focuses Search tasks in Kanban and Chains and Escape restores Board navigation", async () => {
  for (const viewMode of ["kanban", "chains"]) {
    const b = await mountBoard({ ui: { viewMode } });
    try {
      assert.equal(b.focusedOn("root"), false);
      assert.equal(b.view.search.is_focused(), false);
      assert.equal(b.view.cursorId, null);

      await b.sendCommand("unknown");
      assert.equal(b.view.search.is_focused(), false);
      assert.equal(b.focusedOn("root"), false);

      b.view.search.set_value("existing");
      await b.sendCommand("search");
      assert.equal(b.view.search.is_focused(), true, `${viewMode}: search command focuses Search tasks`);
      assert.equal(b.view.search.value(), "existing", `${viewMode}: search command preserves input text`);
      assert.equal(b.view.panelFocused(), true, `${viewMode}: panel perimeter highlights`);

      b.dispatchKey("escape", {}, undefined, "escape");
      assert.equal(b.view.search.is_focused(), false);
      assert.equal(b.view.search.value(), "");
      assert.equal(b.focusedOn("root"), true, `${viewMode}: Escape after search command focuses Board`);
      assert.ok(b.view.cursorId, `${viewMode}: Escape places Board cursor so navigation works immediately`);
    } finally {
      await b.closeCommands();
    }
  }
});

test("Escape from Search tasks keeps Inspector-revealed cards and the scroll position", async () => {
  const b = await mountBoard();
  try {
    await b.sendCommand("focus");
    for (let i = 0; i < 3; i++) b.dispatchKey("l");
    assert.equal(b.view.cursorId, "maple-theme-tokens", "cursor starts in Working");
    b.view.folded.add("card:maple-card-layout");
    b.click("head-queued");
    assert.ok(!b.ids.includes("list-queued"), "Queued starts collapsed");
    b.click("dep-inspector-toggle");
    const searches = {
      empty: [],
      typed: ["m", "a"],
      submitted: ["m", "a", "enter"],
    };
    for (const [name, keys] of Object.entries(searches)) {
      b.click("dep-node-maple-card-layout");
      assert.ok(b.ids.includes("tag-maple-card-layout"), "the Inspector reveals the folded card");
      b.scrolls.length = 0;

      b.dispatchKey("/", {}, "/", "/");
      for (const key of keys) b.dispatchKey(key, {}, key.length === 1 ? key : undefined);
      b.dispatchKey("escape");
      assert.ok(b.focusedOn("root"), `${name}: Escape focuses the Board`);
      assert.ok(b.ids.includes("list-queued"), `${name}: revealed column stays open`);
      assert.ok(b.ids.includes("tag-maple-card-layout"), `${name}: revealed card stays unfolded`);
      assert.equal(b.view.cursorId, "maple-theme-tokens", `${name}: cursor is unchanged`);
      assert.deepEqual(b.scrolls, [], `${name}: nothing scrolls`);
    }
  } finally {
    await b.closeCommands();
  }
});

test("Escape from Search tasks opened by mouse places the missing cursor without scrolling", async () => {
  for (const viewMode of ["kanban", "chains"]) {
    const b = await mountBoard({ ui: { viewMode } });
    try {
      assert.equal(b.view.cursorId, null);
      b.view.search.focus();
      b.dispatchKey("escape");
      assert.ok(b.focusedOn("root"), `${viewMode}: Escape focuses the Board`);
      assert.deepEqual(b.scrolls, [], `${viewMode}: nothing scrolls`);
      assert.ok(b.ids.includes(`${viewMode === "chains" ? "chain-node" : "card"}-${b.view.cursorId}`), `${viewMode}: cursor is a drawn card`);
    } finally {
      await b.closeCommands();
    }
  }
});

test("modified Escape in Search tasks still clears the search before closing the Inspector", async () => {
  for (const mod of ["control", "alt", "platform", "shift"]) {
    const b = await mountBoard();
    try {
      b.click("dep-inspector-toggle");
      b.view.search.focus();
      for (const ch of "maple") b.dispatchKey(ch, {}, ch, ch);
      b.dispatchKey("enter");
      assert.equal(b.view.query, "maple");

      b.dispatchKey("escape", { [mod]: true });
      assert.equal(b.view.query, "", `${mod}-Escape clears the query`);
      assert.equal(b.view.search.value(), "", `${mod}-Escape clears the field`);
      assert.equal(b.view.inspectorOpen, true, `${mod}-Escape leaves the Inspector open`);
    } finally {
      await b.closeCommands();
    }
  }
});
