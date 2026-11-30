// Pure state, projection, draft-formatting, and receipt-reconciliation logic for fm-decisions.
// Uses only the existing fm-fleet-snapshot.v1 contract — no new storage or sync schema.

const CONTROL_AND_BREAKS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
const HOLD_STAMP = /^Captain hold set:/;
const RESOLUTION_HEADER = /^Resolution recorded by fm-(captain|decision)-hold\.$/;
const ANSWER_MODES = new Set(["answered", "released"]);
const RECONCILE_MODES = new Set(["reconciled", "forge-closed", "forge-released"]);

/** @param {unknown} raw */
export function normalizeHome(raw) {
  return typeof raw === "string" ? raw.trim().replace(/(.)\/+$/, "$1") : "";
}

/**
 * Finds the Firstmate home path from the active layout's fm-board block, so fm-decisions works
 * via `mod.open:fm-decisions` without requiring duplicate layout configuration.
 * @param {any} node
 * @returns {string}
 */
export function resolveHomeFromLayout(node) {
  if (!node || typeof node !== "object") return "";
  if (node.content?.mod === "fm-board") {
    const found = normalizeHome(node.content?.props?.home);
    if (found) return found;
  }
  for (const child of node.children ?? []) {
    const found = resolveHomeFromLayout(child);
    if (found) return found;
  }
  return "";
}

/** @param {number} ms */
export function koreaDate(ms) {
  return new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

/**
 * Formats how long a hold has waited from hold_set (UTC ISO or YYYY-MM-DD) or since date.
 * Returns "" when no valid timestamp exists (never invents an age or urgency).
 * @param {string | null | undefined} stamp
 * @param {number} now
 */
export function waitAge(stamp, now) {
  if (typeof stamp !== "string") return "";
  const ms = Date.parse(stamp);
  if (Number.isNaN(ms)) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(stamp)) {
    const days = Math.round((Date.parse(koreaDate(now)) - ms) / 86400000);
    return days <= 0 ? "today" : `${days}d`;
  }
  const minutes = Math.max(0, Math.floor((now - ms) / 60000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** @param {any} record */
export function holdGroupOf(record) {
  const bucket = record?.hold_bucket;
  if (bucket === "dated" || bucket === "aged") return "deferred";
  if (bucket === "blocked" || record?.hold_kind === "external") return "waiting";
  return "now";
}

/**
 * Parses the Board's explicit pipe-delimited hold format without guessing from free prose:
 * "[topic=<slug>] question | A: option | B: option | Recommended: A"
 * @param {string | null | undefined} text
 */
export function parseDecision(text) {
  if (!text) return null;
  const tagged = /^\s*\[topic=([^\]\s]+)\]\s*/.exec(text);
  const parts = text.slice(tagged?.[0].length ?? 0).split(/\s*\|\s*/);
  const options = [];
  let recommended = "";
  for (const part of parts.slice(1)) {
    const option = /^([A-Z])[:：]\s*(.+)$/.exec(part);
    const rec = /^(?:권장|Recommended)[:：]\s*(.+)$/.exec(part);
    if (option) options.push({ label: option[1], text: option[2] });
    else if (rec) recommended = rec[1];
  }
  if (!tagged && !options.length) return null;
  return { topic: tagged?.[1] ?? null, question: parts[0], options, recommended };
}

function baseName(path) {
  return (typeof path === "string" ? path : "").split("/").filter(Boolean).pop() ?? "";
}

function projectOf(...paths) {
  return paths.map(baseName).find((p) => p && p !== "-") ?? "";
}

function parsePriority(raw) {
  return /^[0-4]$/.test(String(raw ?? "")) ? Number(raw) : null;
}

// Mirrors fm-board's column classification so the popup surfaces the exact same "Answer now" holds.
function isActionableHold(record, task) {
  if (!record?.structured) return false;
  const state = task?.current_state?.state;
  if (state === "failed" || state === "done" || record.state === "done") return false;
  if (task?.hints?.pending_decision || task?.hints?.blocked_event) return false;
  if (["blocked", "paused", "parked", "unknown", "working"].includes(state)) return false;
  if (record.state !== "queued") return false;
  if (record.hold_kind === "future") return false;
  if (!record.hold_reason) return false;
  return holdGroupOf(record) === "now";
}

function bodyLinesOf(record) {
  return (record?.body_lines ?? []).map((l) => String(l ?? "").trim());
}

function holdReasonOf(record) {
  return String(record?.hold_reason ?? "").trim();
}

// Identifies one hold of a task, not just the task: fm-captain-hold gives every re-hold a new
// stamp, and an unstamped hold is told apart by how many resolutions the task already carries.
function holdInstance(record) {
  const lines = bodyLinesOf(record);
  return JSON.stringify([
    record.id,
    record.hold_set ?? lines.filter((l) => RESOLUTION_HEADER.test(l)).length,
    holdReasonOf(record),
  ]);
}

/**
 * Reads the single resolution block fm-captain-hold prepended to the body a held task had when its
 * reply was drafted. The snapshot drops blank lines, so only that earlier body shows where the
 * block ends; returns null when the rest of the body is not exactly the earlier one.
 * @param {string[]} heldBody the held task's body lines without the leading hold stamp
 * @param {any} record
 */
export function newResolution(heldBody, record) {
  const lines = bodyLinesOf(record);
  const added = lines.length - heldBody.length;
  if (added < 5 || heldBody.some((l, i) => l !== lines[added + i])) return null;
  const [header, digest, mode, label, ...text] = lines.slice(0, added);
  if (!RESOLUTION_HEADER.test(header) || text.some((l) => RESOLUTION_HEADER.test(l))) return null;
  if (!digest.startsWith("Decision digest: ") || !mode.startsWith("Resolution mode: ")) return null;
  return { mode: mode.slice("Resolution mode: ".length), label, text };
}

function oneLine(text) {
  return text.replace(CONTROL_AND_BREAKS, " ").replace(/\s+/g, " ").trim();
}

// The recorded wording when it is the drafted reply, else "".
function matchingAnswer(entry, text) {
  const last = text[text.length - 1];
  const selected = last.startsWith("Selected answer: ") ? last.slice("Selected answer: ".length) : "";
  const decision = (selected ? text.slice(0, -1) : text).join("\n");
  const drafted = [entry.displayReply, entry.terminalLine].map(oneLine);
  return [selected, decision].find((t) => t && drafted.includes(oneLine(t))) ?? "";
}

/**
 * Projects live actionable captain holds from fm-fleet-snapshot.v1, ordered longest-waiting first
 * (matching the Board's waitingHolds order). Groups explicit `[topic=<slug>]` holds under one
 * stable identity while keeping all covered task IDs in backlog order. `stableKey` names the task
 * or topic; `holdKey` names this particular hold of it, so reply state never outlives the hold.
 * @param {any} snapshot
 * @param {number} [nowMs]
 */
export function pendingDecisionsFromSnapshot(snapshot, nowMs = Date.now()) {
  if (!snapshot || typeof snapshot !== "object") return [];
  const tasks = new Map((snapshot.tasks ?? []).map((t) => [t.id, t]));
  const rawRecords = (snapshot.backlog?.records ?? []).filter((r) => r?.structured);

  const actionable = [];
  for (let i = 0; i < rawRecords.length; i++) {
    const record = rawRecords[i];
    const task = tasks.get(record.id) ?? null;
    if (!isActionableHold(record, task)) continue;
    const holdReason = holdReasonOf(record);
    const decision = parseDecision(record.hold_reason);
    const heldSince = record.hold_set ?? record.since ?? null;
    const parsedStamp = typeof heldSince === "string" ? Date.parse(heldSince) : NaN;
    actionable.push({
      id: record.id,
      title: record.title ?? record.id,
      project: projectOf(task?.project, record.repo),
      priority: parsePriority(record.priority),
      holdReason,
      decision,
      heldSince,
      stampMs: Number.isNaN(parsedStamp) ? Infinity : parsedStamp,
      backlogOrder: i,
      instance: holdInstance(record),
      body: bodyLinesOf(record).filter((l, n) => n > 0 || !HOLD_STAMP.test(l)),
    });
  }

  // Group explicit topics together while keeping standalone holds as single-task items.
  /** @type {Map<string, any[]>} */
  const groups = new Map();
  for (const entry of actionable) {
    const key = entry.decision?.topic ? `topic:${entry.decision.topic}` : `task:${entry.id}`;
    const list = groups.get(key);
    if (list) list.push(entry);
    else groups.set(key, [entry]);
  }

  const items = [];
  for (const [stableKey, members] of groups.entries()) {
    const leadDecision = (members.find((m) => m.decision?.options.length) ?? members[0]).decision;
    const oldest = members.reduce((a, b) => (b.stampMs < a.stampMs ? b : a), members[0]);
    const priorities = members.map((m) => m.priority).filter((p) => p !== null);
    const priority = priorities.length ? Math.min(...priorities) : null;
    const projects = [...new Set(members.map((m) => m.project).filter(Boolean))];
    const first = members[0];
    items.push({
      stableKey,
      holdKey: [stableKey, ...members.map((m) => m.instance).sort()].join("\n"),
      topic: leadDecision?.topic ?? null,
      taskIds: members.map((m) => m.id),
      title: leadDecision?.topic ? (leadDecision.question || first.title) : first.title,
      members: members.map(({ id, title, holdReason, instance, body }) => ({ id, title, holdReason, instance, body })),
      project: projects[0] ?? "",
      projects,
      priority,
      heldSince: oldest.heldSince,
      waitAge: waitAge(oldest.heldSince, nowMs),
      holdReason: first.holdReason,
      holdReasons: [...new Set(members.map((m) => m.holdReason))].map((text) => ({
        text,
        taskIds: members.filter((m) => m.holdReason === text).map((m) => m.id),
      })),
      decision: leadDecision,
      stampMs: oldest.stampMs,
      backlogOrder: first.backlogOrder,
    });
  }

  items.sort((a, b) => a.stampMs - b.stampMs || a.backlogOrder - b.backlogOrder);
  return items;
}

/**
 * Formats a safe single-line `[Board answer]` draft for Firstmate's terminal input using stable
 * task IDs (never display numbers). Multiline free text is preserved in `displayReply` while
 * newlines/control characters are collapsed in `terminalLine` so pasting can never press Enter.
 * @param {string[]} taskIds
 * @param {{ choice: string, options?: { label: string, text: string }[], freeText?: string }} input
 */
export function formatAnswerDraft(taskIds, { choice, options = [], freeText = "" }) {
  const ids = Array.isArray(taskIds) ? taskIds.filter(Boolean) : [];
  if (!ids.length) return { ok: false, error: "No task identity available for this hold" };
  const draft = (displayReply) => ({
    ok: true,
    displayReply,
    terminalLine: `${`[Board answer] ${ids.join(", ")}: ${displayReply}`.replace(CONTROL_AND_BREAKS, " ").trim()} `,
    multilineFlattened: /[\r\n\u2028\u2029]/.test(displayReply),
  });

  if (choice === "free") {
    const trimmed = String(freeText ?? "").trim();
    if (!oneLine(trimmed)) return { ok: false, error: "Write a reply before drafting" };
    return draft(trimmed);
  }

  const opt = options.find((o) => o.label === choice);
  if (!opt) return { ok: false, error: "Choose an option or write a reply" };
  return draft(`${opt.label} (${opt.text})`);
}

function memberOutcome(entry, member, record, task) {
  if (!record) return { kind: "missing", note: "No longer in backlog snapshot — recording unconfirmed" };
  const reason = holdReasonOf(record);
  // A done record keeps its last hold text but not the hold stamp.
  if (reason && (reason !== member.holdReason || (record.state !== "done" && holdInstance(record) !== member.instance))) {
    return { kind: "changed", note: "The hold was replaced after this draft — reply unconfirmed" };
  }
  if (isActionableHold(record, task)) return { kind: "waiting" };
  if (record.state === "queued" && reason && (record.hold_kind === "future" || holdGroupOf(record) !== "now")) {
    return { kind: "moved", note: "Hold moved to deferred or waiting — reply not recorded" };
  }
  const resolution = newResolution(member.body, record);
  if (resolution && ANSWER_MODES.has(resolution.mode) && resolution.label === "Captain decision:") {
    const text = matchingAnswer(entry, resolution.text);
    if (text) return { kind: "recorded", mode: resolution.mode, text };
    return { kind: "different", note: "The recorded answer does not match this draft — unconfirmed" };
  }
  if (resolution && RECONCILE_MODES.has(resolution.mode)) {
    return { kind: "reconciled", note: `Closed via ${resolution.mode}, not a recorded captain answer — unconfirmed` };
  }
  return { kind: "missing", note: "No longer pending, but no new recorded answer receipt found — unconfirmed" };
}

/**
 * Reconciles drafted replies against the latest snapshot (or refresh error).
 * Only promotes a reply to `"recorded"` when every covered task carries a new `answered` or
 * `released` resolution of the drafted hold whose text is the drafted reply.
 * @param {Map<string, any>} trackedMap
 * @param {any} snapshot
 * @param {string | null} refreshError
 */
export function reconcileTrackedDrafts(trackedMap, snapshot, refreshError) {
  const next = new Map();
  const tasks = new Map((snapshot?.tasks ?? []).map((t) => [t.id, t]));
  const recordsById = new Map(
    (snapshot?.backlog?.records ?? []).filter((r) => r?.structured && r.id).map((r) => [r.id, r]),
  );

  for (const [key, entry] of trackedMap) {
    if (entry.status === "recorded" || entry.superseded) {
      next.set(key, entry);
      continue;
    }
    if (refreshError || !snapshot) {
      next.set(key, {
        ...entry,
        statusNote: `Refresh failed (${refreshError || "no snapshot"}) — reply status unconfirmed`,
      });
      continue;
    }

    const results = entry.members.map((m) => memberOutcome(entry, m, recordsById.get(m.id), tasks.get(m.id)));
    const changed = results.find((r) => r.kind === "changed");
    if (changed) {
      next.set(key, { ...entry, status: "unconfirmed", superseded: true, statusNote: changed.note });
    } else if (results.every((r) => r.kind === "recorded")) {
      const [first] = results;
      next.set(key, {
        ...entry,
        status: "recorded",
        recordedMode: first.mode,
        recordedText: first.text,
        statusNote: `Recorded in backlog (${first.mode})`,
      });
    } else if (results.some((r) => r.note)) {
      next.set(key, { ...entry, status: "unconfirmed", statusNote: results.find((r) => r.note).note });
    } else {
      next.set(key, {
        ...entry,
        status: "drafted",
        statusNote: "Drafted in Firstmate input — waiting for Enter and backlog recording",
      });
    }
  }
  return next;
}

/**
 * Keyboard navigation state transitions for the List-first popup.
 * Numbers 1-9 are navigation shortcuts only and are disabled whenever the free-text editor holds focus.
 * @param {{ view: "list" | "detail", cursorKey: string | null, selectedKey: string | null }} state
 * @param {{ key?: string, modifiers?: { control?: boolean, platform?: boolean, alt?: boolean, shift?: boolean } }} event
 * @param {{ holdKey: string }[]} items
 * @param {{ editorFocused: boolean }} opts
 */
export function handlePopupKey(state, event, items, { editorFocused }) {
  const key = event?.key ?? "";
  const mod = event?.modifiers ?? {};
  if (key === "escape") return { action: "close" };
  if (editorFocused) return { action: "pass" };
  if (mod.control || mod.platform || mod.alt) return { action: "pass" };

  if (!mod.shift && /^[1-9]$/.test(key)) {
    const target = items[Number(key) - 1];
    if (!target) return { action: "noop" };
    return { action: "open-detail", key: target.holdKey };
  }

  if (state.view === "list") {
    if (key === "j" || key === "down") {
      if (!items.length) return { action: "noop" };
      const idx = items.findIndex((x) => x.holdKey === state.cursorKey);
      const nextIdx = idx < 0 ? 0 : Math.min(items.length - 1, idx + 1);
      return { action: "move-cursor", key: items[nextIdx].holdKey };
    }
    if (key === "k" || key === "up") {
      if (!items.length) return { action: "noop" };
      const idx = items.findIndex((x) => x.holdKey === state.cursorKey);
      const nextIdx = idx < 0 ? items.length - 1 : Math.max(0, idx - 1);
      return { action: "move-cursor", key: items[nextIdx].holdKey };
    }
    if (key === "enter") {
      if (!items.length) return { action: "noop" };
      const target = items.find((x) => x.holdKey === state.cursorKey) ?? items[0];
      return { action: "open-detail", key: target.holdKey };
    }
    if (key === "r" && !mod.shift) return { action: "refresh" };
    return { action: "pass" };
  }

  if (state.view === "detail") {
    if (key === "backspace" || key === "left") return { action: "back" };
    if (key === "r" && !mod.shift) return { action: "refresh" };
  }
  return { action: "pass" };
}
