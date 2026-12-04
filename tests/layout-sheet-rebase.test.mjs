// Offline behavioral and semantic-contract tests for the Herdr 0.1.20 sheet layout rebase
// (layouts/firstmate.json and mods/fm-tabs).
// Run with: node --test tests/layout-sheet-rebase.test.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";

const rootUrl = new URL("..", import.meta.url);

function walkNodes(node, visit) {
  if (!node || typeof node !== "object") return;
  visit(node);
  for (const child of node.children ?? []) walkNodes(child, visit);
}

function indexLayout(layoutJson) {
  const byId = new Map();
  const duplicates = [];
  walkNodes(layoutJson, (node) => {
    if (typeof node.id !== "string" || !node.id) return;
    if (byId.has(node.id)) duplicates.push(node.id);
    else byId.set(node.id, node);
  });
  return { byId, duplicates };
}

test("layouts/firstmate.json is a valid Herdr 0.1.20 main clone with Firstmate integrations and no private paths", async () => {
  const raw = await readFile(new URL("layouts/firstmate.json", rootUrl), "utf8");
  const layout = JSON.parse(raw);

  // Cloned from Herdr 0.1.20 main with root chrome, preview, and link handler preserved.
  assert.deepEqual(layout.cloned_from, { name: "main", version: "0.1.20" });
  assert.equal(layout.id, "root");
  assert.equal(layout.type, "row");
  assert.equal(layout.titlebar, "none");
  assert.deepEqual(layout.traffic_lights, [12, 16]);
  assert.equal(layout.background, "chrome");
  assert.deepEqual(layout.terminal_padding, [6, 18]);
  assert.equal(layout.preview, "mods/sheet-tabs/preview.svg");
  assert.ok(Array.isArray(layout.link_handlers) && layout.link_handlers.includes("fm-md-viewer"));

  // Every node ID is unique.
  const { byId, duplicates } = indexLayout(layout);
  assert.deepEqual(duplicates, [], `duplicate layout node ids: ${duplicates.join(", ")}`);

  // Layout options match Herdr 0.1.20 main with no extra Look toggle, and every set patch targets a valid node without altering panel sizing.
  assert.deepEqual(Object.keys(layout.options ?? {}), ["pane_gaps", "sidebar_button", "space_marks", "helpers"]);
  assert.equal(layout.options.pane_gaps.default, "off");
  assert.equal(layout.options.sidebar_button.default, "rail");
  assert.equal(layout.options.space_marks.default, "color");
  assert.equal(layout.options.helpers.default, "show");
  for (const [choice, patches] of Object.entries(layout.options.pane_gaps.set ?? {})) {
    for (const [nodeId, patch] of Object.entries(patches)) {
      assert.ok(byId.has(nodeId), `pane_gaps choice ${choice} references missing node ${nodeId}`);
      assert.equal(patch.size, undefined, `pane_gaps choice ${choice} must not overwrite ${nodeId}.size`);
      assert.equal(patch.min, undefined, `pane_gaps choice ${choice} must not overwrite ${nodeId}.min`);
      assert.equal(patch.max, undefined, `pane_gaps choice ${choice} must not overwrite ${nodeId}.max`);
    }
  }

  // Sidebar uses sheet-side parts and keeps the standard width/min/max and public agents slot.
  const sidebar = byId.get("sidebar");
  assert.deepEqual(sidebar.size, { px: 268 });
  assert.equal(sidebar.min, 44);
  assert.equal(sidebar.max, 480);
  assert.equal(sidebar.resizable, false);
  assert.deepEqual(byId.get("sidebar-top").content, { mod: "sheet-side", props: { part: "top" } });
  assert.deepEqual(byId.get("sidebar-top").size, { px: 46 });
  assert.equal(byId.get("sidebar-top").window_drag, true);
  assert.deepEqual(byId.get("spaces").content, { mod: "sheet-side", props: { part: "spaces" } });
  assert.deepEqual(byId.get("agents").content, { mod: "sheet-side", props: { part: "agents" } });
  assert.deepEqual(byId.get("sidebar-footer").content, { mod: "sheet-side", props: { part: "foot" } });
  assert.deepEqual(byId.get("sidebar-footer").size, { px: 32 });
  assert.equal(byId.has("usage"), false, "live-only token viewer block must stay out of the public layout");

  // Work column: 46px fm-tabs, sheet work-body with margins, 8px work-bottom spacer, always-visible 32px workspace-status.
  const work = byId.get("work");
  assert.deepEqual(work.children.map((c) => c.id), ["tabs", "work-body", "work-bottom", "status"]);
  const tabs = byId.get("tabs");
  assert.deepEqual(tabs.content, { mod: "fm-tabs" });
  assert.deepEqual(tabs.size, { px: 46 });
  assert.equal(tabs.window_drag, true);

  const workBody = byId.get("work-body");
  assert.deepEqual(workBody.children.map((c) => c.id), ["sheet-left-margin", "sheet", "sheet-right-margin"]);
  assert.equal(byId.get("sheet-left-margin").hidden, true);
  assert.deepEqual(byId.get("sheet-left-margin").size, { px: 8 });
  assert.deepEqual(byId.get("sheet-right-margin").size, { px: 8 });

  const sheet = byId.get("sheet");
  assert.equal(sheet.background, "background");
  assert.deepEqual(sheet.corners, { radii: [11, 11, 11, 11], outside: "chrome" });
  assert.deepEqual(sheet.divider, { width: 1, color: "border" });
  assert.deepEqual(sheet.children.map((c) => c.id), ["main", "panel"]);

  // Main active-tab block uses sheet-pane while preserving proportional 1:2 sizing and 480px minimum.
  const main = byId.get("main");
  assert.deepEqual(main.size, { weight: 1 });
  assert.equal(main.min, 480);
  assert.equal(main.content.tab, "active");
  assert.deepEqual(main.content.pane.header, { content: { mod: "sheet-pane" }, program_background: true, height: 32 });
  assert.equal(main.content.pane.focus_lone, false);
  assert.equal(main.content.pane.veil, 0.15);
  assert.equal(main.content.pane.corners, undefined);
  assert.equal(main.content.pane.radius, undefined);

  // Panel stays hidden, proportional (weight 2, min 280, no max cap), and leaves sheet corners intact.
  const panel = byId.get("panel");
  assert.equal(panel.hidden, true);
  assert.deepEqual(panel.size, { weight: 2 });
  assert.equal(panel.min, 280);
  assert.equal(panel.max, undefined, "panel must not cap width with max: 900 so wide Board and Inspector fit");
  assert.deepEqual(panel.padding, [1, 0]);
  assert.equal(panel.corners, undefined);
  assert.equal(panel.radius, undefined);
  assert.equal(panel.border, undefined);
  assert.equal(panel.focus, undefined);
  assert.equal(panel.shadow, undefined);

  // Panel stack keeps Files/Changes (bare for sheet) plus Board (empty public home prop) and PR viewer (no private repos).
  const panelBody = byId.get("panel-body");
  assert.equal(panelBody.type, "stack");
  assert.equal(panelBody.active, "files");
  assert.deepEqual(panelBody.children.map((c) => c.id), ["files", "changes", "board", "pr"]);
  assert.deepEqual(byId.get("files").content, { mod: "files", props: { bare: true } });
  assert.deepEqual(byId.get("changes").content, { mod: "changes", props: { bare: true } });
  assert.deepEqual(byId.get("board").content, { mod: "fm-board", props: { home: "" } });
  assert.deepEqual(byId.get("pr").content, { mod: "herdr-pr-viewer" });

  // Bottom status bar stays always visible below the 8px sheet margin.
  assert.deepEqual(byId.get("work-bottom").size, { px: 8 });
  assert.deepEqual(byId.get("status").content, { mod: "workspace-status" });
  assert.deepEqual(byId.get("status").size, { px: 32 });
  assert.notEqual(byId.get("status").hidden, true);

  // No local user paths leak into the public layout.
  walkNodes(layout, (node) => {
    const props = node.content?.props;
    if (!props) return;
    for (const value of Object.values(props)) {
      if (typeof value === "string") {
        assert.doesNotMatch(value, /^\/(?:Users|home)\//, `public layout prop must not contain local path: ${value}`);
      }
    }
  });
});

function element(tag = "div", arg = null) {
  const node = { tag, arg, id: null, click: null, kids: [], calls: [] };
  const self = new Proxy(node, {
    get(target, name) {
      if (name === "node") return target;
      return (...args) => {
        if (!["child", "children", "when", "id", "on_click"].includes(name)) target.calls.push([name, ...args]);
        if (name === "id") target.id = args[0];
        else if (name === "on_click") target.click = args[0];
        else if (name === "child") target.kids.push(args[0]);
        else if (name === "children") target.kids.push(...args[0]);
        else if (name === "when" && args[0]) args[1](self);
        return self;
      };
    },
  });
  return self;
}

function collectNodes(tree) {
  const out = [];
  const walk = (kid) => {
    if (kid === null || kid === undefined) return "";
    if (typeof kid !== "object") return String(kid);
    const { tag, arg, id, click, kids, calls } = kid.node;
    const entry = { tag, arg, id, click, calls, kids, text: "" };
    out.push(entry);
    entry.text = kids.map(walk).filter(Boolean).join(" ");
    return entry.text;
  };
  walk(tree);
  return out;
}

async function loadRealLayout() {
  return JSON.parse(await readFile(new URL("layouts/firstmate.json", rootUrl), "utf8"));
}

async function mountFmTabs({
  rootLayout,
  spaceList = [],
  paneList = [],
  options = {},
  platform = "macos",
  windowButtons = false,
  sharedMap = { layout: "firstmate", "workspace.panels": ["files", "changes"] },
  storageMap = {},
  checkMode = false,
} = {}) {
  const source = (await readFile(new URL("mods/fm-tabs/main.js", rootUrl), "utf8"))
    .replace(/^import .*;$/gm, "")
    .replace("export default class Tabs", "class Tabs");
  const actions = [];
  const sharedStore = new Map(Object.entries(sharedMap));
  const sharedWrites = [];
  const storageOps = [];
  const timers = [];
  let now = 1000;
  let currentLayout = rootLayout;
  let currentSpaces = spaceList;
  let currentPanes = paneList;
  let currentOptions = options;
  let currentPlatform = platform;

  const cx = {
    notify() {},
    stop_propagation() {},
    timer: { after(ms, fn) { timers.push({ ms, fn }); } },
  };
  const scope = {
    View: class {},
    div: () => element("div"),
    svg: (src) => element("svg", src),
    image: (src) => element("image", src),
    h_flex: () => element("h_flex"),
    Button: { new: (id) => element("Button", id).id(id) },
    Scrollbar: { horizontal: (id) => element("Scrollbar", id).id(`scrollbar-${id}`) },
    ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    spaces: () => currentSpaces,
    panes: () => currentPanes,
    layout: () => currentLayout,
    layoutOptions: () => currentOptions,
    run: (action, args) => actions.push({ action, args }),
    openOverlay() {},
    theme: () => ({
      background: "#1e1f22",
      chrome: "#18191c",
      foreground: "#f0f2f5",
      muted: "#a0a6b0",
      dim: "#707680",
      hover: "#2a2d33",
      selected: "#343840",
      raised: "#25282e",
      border: "#30343c",
      accent: "#5ea1ff",
      working: "#e5a00d",
      blocked: "#e05252",
      done: "#3fb950",
    }),
    window: () => ({ platform: currentPlatform, titlebar: "none", buttons: windowButtons, fullscreen: false, maximized: false }),
    shared: (key) => sharedStore.get(key),
    setShared: (key, value) => { sharedStore.set(key, value); sharedWrites.push([key, value]); },
    settings: () => ({ zoom: 1 }),
    checking: () => checkMode,
    Date: { now: () => now },
    localStorage: {
      getItem(key) { storageOps.push(["get", key]); return Object.hasOwn(storageMap, key) ? storageMap[key] : null; },
      setItem(key, value) { storageOps.push(["set", key, value]); storageMap[key] = value; },
    },
  };

  const Tabs = vm.runInNewContext(`${source}\nTabs`, scope);
  const view = new Tabs();
  view.init();
  let tree, nodes;
  const redraw = () => { tree = view.render(cx); nodes = collectNodes(tree); return nodes; };
  redraw();

  return {
    view,
    actions,
    sharedStore,
    sharedWrites,
    storageMap,
    storageOps,
    redraw,
    setLayout(next) { currentLayout = next; },
    setSpaces(next) { currentSpaces = next; },
    setPanes(next) { currentPanes = next; },
    setOptions(next) { currentOptions = next; },
    setPlatform(next) { currentPlatform = next; },
    setNow(next) { now = next; },
    byId: (id) => nodes.find((n) => n.id === id),
    ids: () => nodes.map((n) => n.id).filter(Boolean),
    svgs: () => nodes.filter((n) => n.tag === "svg").map((n) => n.arg),
    click(id) {
      const target = nodes.find((n) => n.id === id);
      assert.ok(target && typeof target.click === "function", `missing clickable node ${id}`);
      target.click({}, cx);
    },
    resizeRow(width) {
      const row = nodes.find((n) => n.id === "sheet-tab-row");
      assert.ok(row, "missing sheet-tab-row");
      const handler = row.calls.find((c) => c[0] === "on_size_change")?.[1];
      assert.equal(typeof handler, "function", "sheet-tab-row missing on_size_change");
      handler({ width, height: 46 }, cx);
      redraw();
    },
  };
}

test("mods/fm-tabs/mod.json declares cloned_from sheet-tabs 0.1.20", async () => {
  const mod = JSON.parse(await readFile(new URL("mods/fm-tabs/mod.json", rootUrl), "utf8"));
  assert.deepEqual(mod.cloned_from, { name: "sheet-tabs", version: "0.1.20" });
});

test("fm-tabs renders 0.1.20 sheet active-tab feet, program_background contrast, unzoom icon, and horizontal scrollbar", async () => {
  const rootLayout = await loadRealLayout();
  const spaceList = [{
    id: "s1",
    active: true,
    tabs: [
      { id: "t1", name: "Editor", named: true, active: true, zoomed: true, status: "working" },
      { id: "t2", name: "Shell", named: true, active: false, zoomed: false, status: null },
    ],
  }];
  const paneList = [{
    pane: "p1",
    tab: "t1",
    terminal: "term1",
    title: "nvim",
    zoomed: true,
    program_background: "#ffffff",
    program: { name: "Neovim", key: "nvim", icon: "icons/nvim.svg", tint: true, agent: false },
  }];
  const t = await mountFmTabs({ rootLayout, spaceList, paneList });

  assert.ok(t.svgs().includes("mods/sheet-tabs/foot-left.svg"), "active sheet tab draws left curved foot");
  assert.ok(t.svgs().includes("mods/sheet-tabs/foot-right.svg"), "active sheet tab draws right curved foot");
  assert.ok(t.svgs().includes("mods/pane/unzoom.svg"), "zoomed tab draws unzoom icon");
  assert.ok(t.ids().includes("scrollbar-tab-scroll"), "tab strip attaches horizontal Scrollbar");

  const activeTab = t.byId("tab-t1");
  assert.equal(activeTab.calls.find((c) => c[0] === "bg")?.[1], "#ffffff", "active tab adopts program_background");
  assert.equal(activeTab.calls.find((c) => c[0] === "text_color")?.[1], "#000000", "light program_background selects dark ink");
  assert.deepEqual(
    t.ids().filter((id) => id.startsWith("panel-")),
    ["panel-pr", "panel-board", "panel-files", "panel-changes"],
    "PR and Board buttons sit before Files and Changes on the real layout",
  );
});

test("fm-tabs syncs sheet-left-margin, restore-sidebar button, and sidebar_button option transitions on the real layout", async () => {
  const rootLayout = await loadRealLayout();
  const byId = indexLayout(rootLayout).byId;
  const sidebar = byId.get("sidebar");
  const leftMargin = byId.get("sheet-left-margin");

  // Hidden sidebar with hidden left margin -> shows margin and renders restore-sidebar button.
  sidebar.hidden = true;
  leftMargin.hidden = true;
  const t = await mountFmTabs({
    rootLayout,
    spaceList: [{ id: "s1", active: true, tabs: [] }],
    options: { sidebar_button: "hide" },
  });
  assert.deepEqual(
    JSON.parse(JSON.stringify(t.actions.filter((a) => a.args?.id === "sheet-left-margin"))),
    [{ action: "layout.show", args: { id: "sheet-left-margin" } }],
  );
  assert.ok(t.byId("restore-sidebar"), "hidden sidebar renders restore-sidebar control");

  // Clicking restore-sidebar restores width, shows sidebar, and hides sheet-left-margin.
  t.actions.length = 0;
  t.click("restore-sidebar");
  assert.deepEqual(
    JSON.parse(JSON.stringify(t.actions.map((a) => [a.action, a.args]))),
    [
      ["layout.resize", { id: "sidebar", px: 268 }],
      ["layout.show", { id: "sidebar" }],
      ["layout.hide", { id: "sheet-left-margin" }],
    ],
  );

  // Switching sidebar_button from hide (while hidden) to rail folds sidebar to macOS rail (76px) and shows it.
  t.actions.length = 0;
  leftMargin.hidden = false;
  t.setOptions({ sidebar_button: "rail" });
  t.redraw();
  assert.ok(
    t.actions.some((a) => a.action === "layout.resize" && a.args?.id === "sidebar" && a.args?.px === 76),
    "switching from hide to rail resizes hidden sidebar to macOS rail width 76px",
  );
  assert.ok(
    t.actions.some((a) => a.action === "layout.show" && a.args?.id === "sidebar"),
    "switching from hide to rail shows sidebar",
  );

  // Switching sidebar_button from rail (visible at 76px) to hide hides sidebar and restores expanded width.
  sidebar.hidden = false;
  sidebar.size.px = 76;
  leftMargin.hidden = true;
  t.actions.length = 0;
  t.setOptions({ sidebar_button: "hide" });
  t.redraw();
  assert.ok(
    t.actions.some((a) => a.action === "layout.hide" && a.args?.id === "sidebar"),
    "switching from rail to hide hides the railed sidebar",
  );
  assert.ok(
    t.actions.some((a) => a.action === "layout.resize" && a.args?.id === "sidebar" && a.args?.px === 268),
    "switching from rail to hide restores expanded width for next show",
  );
});

test("fm-tabs restores Board and PR per space, collapses panel buttons on narrow widths, and stays side-effect free during check", async () => {
  const rootLayout = await loadRealLayout();
  const byId = indexLayout(rootLayout).byId;
  const panel = byId.get("panel");
  const body = byId.get("panel-body");

  const t = await mountFmTabs({
    rootLayout,
    spaceList: [
      { id: "s1", active: true, tabs: [{ id: "t1", name: "Main", named: true, active: true }] },
      { id: "s2", active: false, tabs: [{ id: "t2", name: "Second", named: true, active: true }] },
    ],
    storageMap: { panels: JSON.stringify({ s1: "board", s2: "pr" }) },
  });
  assert.deepEqual(
    JSON.parse(JSON.stringify(t.actions.slice(0, 2).map((a) => [a.action, a.args]))),
    [
      ["layout.select", { stack: "panel-body", child: "board" }],
      ["layout.show", { id: "panel" }],
    ],
  );

  // Reflect the layout state, then switch to s2 -> restores PR panel.
  panel.hidden = false;
  body.active = "board";
  t.actions.length = 0;
  t.setSpaces([
    { id: "s1", active: false, tabs: [{ id: "t1", name: "Main", named: true, active: true }] },
    { id: "s2", active: true, tabs: [{ id: "t2", name: "Second", named: true, active: true }] },
  ]);
  t.redraw();
  assert.deepEqual(
    JSON.parse(JSON.stringify(t.actions.map((a) => [a.action, a.args]))),
    [
      ["layout.select", { stack: "panel-body", child: "pr" }],
      ["layout.show", { id: "panel" }],
    ],
  );

  // Responsive panel buttons: wide shows labels, narrower widths collapse to icon-only with tooltips but keep every button.
  t.resizeRow(800);
  assert.equal(t.byId("panel-board").text, "Board");
  assert.equal(t.byId("panel-pr").text, "PR");
  t.resizeRow(320);
  assert.equal(t.byId("panel-board").text, "", "medium width switches panel buttons to icon-only");
  assert.equal(t.byId("panel-board").calls.find((c) => c[0] === "tooltip")?.[1], "Board");
  assert.equal(t.byId("panel-pr").calls.find((c) => c[0] === "tooltip")?.[1], "PR");
  t.resizeRow(200);
  for (const [id, title] of [["panel-pr", "PR"], ["panel-board", "Board"], ["panel-files", "Files"], ["panel-changes", "Changes"]]) {
    assert.ok(t.byId(id), `very narrow width keeps ${id}`);
    assert.equal(t.byId(id).text, "", `very narrow width shows ${id} icon-only`);
    assert.equal(t.byId(id).calls.find((c) => c[0] === "tooltip")?.[1], title);
  }

  // Check mode produces zero layout, shared, or storage side effects even when sidebar and margin disagree.
  byId.get("sidebar").hidden = true;
  byId.get("sheet-left-margin").hidden = true;
  const checked = await mountFmTabs({
    rootLayout,
    spaceList: [{ id: "s1", active: true, tabs: [] }],
    storageMap: { panels: JSON.stringify({ s1: "board" }) },
    checkMode: true,
  });
  assert.deepEqual(checked.actions, []);
  assert.deepEqual(checked.sharedWrites, []);
  assert.deepEqual(checked.storageOps, []);
});

test("fm-tabs keeps panel buttons and active-tab affordances in a narrow Windows row with a full sidebar and caption buttons", async () => {
  // Half of a 1280px screen beside the 268px sidebar leaves a ~372px tab row; the previous fm-tabs
  // always offered PR, Board, Files and Changes plus the active tab's close, zoom and status marks.
  const rootLayout = await loadRealLayout();
  const byId = indexLayout(rootLayout).byId;
  const panel = byId.get("panel");
  const body = byId.get("panel-body");
  assert.deepEqual(byId.get("sidebar").size, { px: 268 });
  panel.hidden = true;
  const tabsFor = (status) => [{
    id: "s1",
    active: true,
    tabs: [
      { id: "t1", name: "A long agent conversation title", named: true, active: true, zoomed: true, status },
      { id: "t2", name: "Shell", named: true, active: false, zoomed: false, status: null },
    ],
  }];
  const t = await mountFmTabs({ rootLayout, spaceList: tabsFor("working"), platform: "windows", windowButtons: true });
  t.resizeRow(372);

  for (const id of ["minimize", "maximize", "close-window"]) assert.ok(t.byId(id), `caption button ${id} renders`);
  assert.deepEqual(
    t.ids().filter((id) => id.startsWith("panel-")),
    ["panel-pr", "panel-board", "panel-files", "panel-changes"],
    "every enabled panel button stays in the narrow row",
  );
  for (const [id, title] of [["panel-pr", "PR"], ["panel-board", "Board"], ["panel-files", "Files"], ["panel-changes", "Changes"]]) {
    assert.equal(t.byId(id).calls.find((c) => c[0] === "tooltip")?.[1], title, `${id} keeps its name as a tooltip`);
  }

  t.actions.length = 0;
  t.click("panel-board");
  assert.deepEqual(
    JSON.parse(JSON.stringify(t.actions.map((a) => [a.action, a.args]))),
    [["layout.select", { stack: "panel-body", child: "board" }], ["layout.show", { id: "panel" }]],
  );
  t.actions.length = 0;
  t.click("panel-pr");
  assert.deepEqual(
    JSON.parse(JSON.stringify(t.actions.map((a) => [a.action, a.args]))),
    [["layout.select", { stack: "panel-body", child: "pr" }], ["layout.show", { id: "panel" }]],
  );
  panel.hidden = false;
  body.active = "pr";
  t.redraw();
  t.actions.length = 0;
  t.click("panel-pr");
  assert.deepEqual(JSON.parse(JSON.stringify(t.actions)), [{ action: "layout.hide", args: { id: "panel" } }]);

  assert.ok(t.svgs().includes("mods/pane/unzoom.svg"), "squeezed active tab keeps the zoom mark");
  assert.ok(t.svgs().includes("mods/workspace-chrome/spinner.svg"), "squeezed active tab keeps the working spinner");
  t.actions.length = 0;
  t.click("close-t1");
  assert.deepEqual(JSON.parse(JSON.stringify(t.actions)), [{ action: "tab.close", args: { id: "t1" } }]);

  for (const status of ["blocked", "done"]) {
    t.setSpaces(tabsFor(status));
    const dotColor = { blocked: "#e05252", done: "#3fb950" }[status];
    assert.ok(
      t.redraw().some((n) => n.calls.some((c) => c[0] === "bg" && c[1] === dotColor)),
      `squeezed active tab keeps the ${status} status dot`,
    );
  }
});

function renderedWidth(kid) {
  if (!kid || typeof kid !== "object") return 0;
  const { calls, kids } = kid.node;
  return calls.find((c) => c[0] === "size")?.[1] ?? kids.reduce((sum, k) => sum + renderedWidth(k), 0);
}

test("fm-tabs never caps the active tab below its icon, marks and close button on narrow or compact rows", async () => {
  const rootLayout = await loadRealLayout();
  const paneList = [{
    pane: "p1",
    tab: "t1",
    terminal: "term1",
    title: "claude",
    program: { name: "Claude", key: "claude", icon: "icons/claude.svg", tint: true, agent: true },
  }];
  const statusFor = (status) => [{
    id: "s1",
    active: true,
    tabs: [
      { id: "t1", name: "A long agent conversation title", named: true, active: true, zoomed: true, status },
      { id: "t2", name: "Shell", named: true, active: false, zoomed: false, status: null },
    ],
  }];
  const t = await mountFmTabs({ rootLayout, spaceList: statusFor("working"), paneList, platform: "windows", windowButtons: true });
  const fit = () => {
    const tab = t.byId("tab-t1");
    const call = (name) => tab.calls.find((c) => c[0] === name)?.[1];
    const need = 2 * call("px") + tab.kids.reduce((sum, k) => sum + renderedWidth(k), 0) + (tab.kids.length - 1) * call("gap");
    return { cap: call("max_w"), need };
  };

  // Windows caption buttons beside a 268px sidebar: 340 squeezes the active tab, 230 also makes the row compact.
  for (const width of [372, 340, 230, 120]) {
    t.setSpaces(statusFor("working"));
    t.resizeRow(width);
    const working = fit();
    // 4px padding each side, 14px icon, 12px zoom, spinner and close, and four 4px gaps around the name.
    assert.ok(working.need >= 74, `row ${width}: squeezed tab still lays out its icon, zoom, spinner and close`);
    assert.ok(working.cap >= working.need, `row ${width}: cap ${working.cap} leaves room for ${working.need}px of tab chrome`);
    for (const status of ["blocked", "done", null]) {
      t.setSpaces(statusFor(status));
      t.redraw();
      const { cap, need } = fit();
      assert.ok(cap >= need, `row ${width} (${status}): cap ${cap} leaves room for ${need}px of tab chrome`);
    }
    assert.ok(t.byId("close-t1"), `row ${width}: active tab keeps its close button`);
  }
});

test("fm-tabs toggles an open panel closed, preserves saved PR across layouts without a PR slot, and works in a top row beside a sibling block", async () => {
  const rootLayout = await loadRealLayout();
  const byId = indexLayout(rootLayout).byId;
  const panel = byId.get("panel");
  const body = byId.get("panel-body");
  panel.hidden = false;
  body.active = "board";

  // Wrap tabs inside a top row beside a sibling block (the live tab-namer shape).
  const work = byId.get("work");
  const tabsNode = work.children[0];
  work.children[0] = {
    id: "top",
    type: "row",
    size: { px: 46 },
    resizable: false,
    children: [
      { id: tabsNode.id, type: "block", window_drag: true, content: tabsNode.content },
      { id: "tab-namer", type: "block", size: { px: 112 }, window_drag: true, content: { mod: "herdr-tab-namer" } },
    ],
  };

  const t = await mountFmTabs({
    rootLayout,
    spaceList: [
      { id: "s1", active: true, tabs: [{ id: "t1", name: "Main", named: true, active: true }] },
      { id: "s2", active: false, tabs: [{ id: "t2", name: "Other", named: true, active: true }] },
    ],
    storageMap: { panels: JSON.stringify({ s1: "board", s2: "pr" }) },
  });

  // Clicking the active Board button hides the panel and stores null for s1.
  t.actions.length = 0;
  t.click("panel-board");
  assert.deepEqual(JSON.parse(JSON.stringify(t.actions)), [{ action: "layout.hide", args: { id: "panel" } }]);
  assert.equal(JSON.parse(t.storageMap.panels).s1, null);

  // Removing the PR child from panel-body hides the PR button and does not overwrite s2's saved "pr" choice.
  body.children = body.children.filter((c) => c.id !== "pr");
  panel.hidden = true;
  t.setSpaces([
    { id: "s1", active: false, tabs: [{ id: "t1", name: "Main", named: true, active: true }] },
    { id: "s2", active: true, tabs: [{ id: "t2", name: "Other", named: true, active: true }] },
  ]);
  t.redraw();
  assert.equal(t.byId("panel-pr"), undefined, "PR button hides when panel-body has no pr block");
  assert.equal(JSON.parse(t.storageMap.panels).s2, "pr", "saved pr preference survives a layout without a pr slot");
});

test("fm-tabs preserves tab select, drag reorder, double-click rename, and active-tab close controls", async () => {
  const rootLayout = await loadRealLayout();
  const spaceList = [{
    id: "s1",
    active: true,
    tabs: [
      { id: "t1", name: "One", named: true, active: true },
      { id: "t2", name: "Two", named: true, active: false },
    ],
  }];
  const t = await mountFmTabs({ rootLayout, spaceList });
  const callHandler = (id, eventName, event = {}) => {
    const node = t.byId(id);
    assert.ok(node, `missing node ${id}`);
    const fn = node.calls.find((c) => c[0] === eventName && (c.length === 2 || c[1] === "left"))?.at(-1);
    assert.equal(typeof fn, "function", `${id} missing ${eventName}`);
    fn(event, { stop_propagation() {}, notify() {} });
  };

  // Drag t1 onto t2 -> tab.move to 1-based index 2.
  t.actions.length = 0;
  callHandler("tab-t1", "on_mouse_down", { click_count: 1 });
  callHandler("tab-t2", "on_mouse_up", {});
  assert.deepEqual(JSON.parse(JSON.stringify(t.actions)), [{ action: "tab.move", args: { id: "t1", index: 2 } }]);

  // Double-click t2 -> tab.rename.
  t.actions.length = 0;
  callHandler("tab-t2", "on_mouse_down", { click_count: 2 });
  assert.deepEqual(JSON.parse(JSON.stringify(t.actions)), [{ action: "tab.rename", args: { id: "t2" } }]);

  // Close active tab t1 -> tab.close.
  t.actions.length = 0;
  t.click("close-t1");
  assert.deepEqual(JSON.parse(JSON.stringify(t.actions)), [{ action: "tab.close", args: { id: "t1" } }]);
});
