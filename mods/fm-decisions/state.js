// Pure state, projection, draft-formatting, and receipt-reconciliation logic for fm-decisions.
// Uses only the existing fm-fleet-snapshot.v1 contract — no new storage or sync schema.

const CONTROL_AND_BREAKS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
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
 * @param {number} [now]
 */
export function waitAge(stamp, now = Date.now()) {
  if (typeof stamp !== "string" || !stamp.trim()) return "";
  const trimmed = stamp.trim();
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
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
  if (state === "unknown") {
    if (task?.core_status === "working") return false;
    const last = /^([a-z-]+)/.exec(task?.hints?.last_event_text ?? "")?.[1];
    if (["done", "needs-decision", "blocked", "paused", "working", "resolved"].includes(last ?? "")) return false;
  } else if (["blocked", "paused", "parked", "unknown", "working"].includes(state ?? "")) {
    return false;
  }
  if (record.state !== "queued") return false;
  if (record.hold_kind === "future") return false;
  if (!record.hold_reason) return false;
  return holdGroupOf(record) === "now";
}

/**
 * Extracts authoritative fm-captain-hold / fm-decision-hold resolution blocks from a backlog
 * record's body_lines as projected in fm-fleet-snapshot.v1.
 * @param {string[] | null | undefined} bodyLines
 */
export function parseResolutionRecords(bodyLines) {
  const lines = Array.isArray(bodyLines) ? bodyLines.map((l) => String(l ?? "").trim()) : [];
  const hasLeadingHoldStamp = /^Captain hold set:/.test(lines[0] ?? "");
  const records = [];
  let current = null;
  let inDecision = false;

  const flush = () => {
    if (!current) return;
    records.push(current);
    current = null;
    inDecision = false;
  };

  for (const line of lines) {
    if (RESOLUTION_HEADER.test(line)) {
      flush();
      current = { digest: "", mode: "", selectedAnswer: "", decisionLines: [] };
      continue;
    }
    if (!current) continue;
    if (/^Captain hold set:/.test(line) || /^Captain hold origin:/.test(line)) {
      flush();
      continue;
    }
    if (line.startsWith("Decision digest: ")) {
      current.digest = line.slice("Decision digest: ".length).trim();
      inDecision = false;
    } else if (line.startsWith("Resolution mode: ")) {
      current.mode = line.slice("Resolution mode: ".length).trim();
      inDecision = false;
    } else if (line.startsWith("Selected answer: ")) {
      current.selectedAnswer = line.slice("Selected answer: ".length).trim();
      inDecision = false;
    } else if (line === "Captain decision:" || line === "Reconciliation evidence:") {
      inDecision = true;
    } else if (inDecision && line) {
      current.decisionLines.push(line);
    }
  }
  flush();

  const digests = records.map((r) => r.digest).filter(Boolean);
  return { hasLeadingHoldStamp, records, digests };
}

/**
 * Projects live actionable captain holds from fm-fleet-snapshot.v1, ordered longest-waiting first
 * (matching the Board's waitingHolds order). Groups explicit `[topic=<slug>]` holds under one
 * stable identity while keeping all covered task IDs in backlog order.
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
    const holdReason = String(record.hold_reason ?? "").trim();
    const decision = parseDecision(holdReason);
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
      baseline: parseResolutionRecords(record.body_lines),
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
    const baselines = Object.fromEntries(members.map((m) => [m.id, m.baseline]));
    const first = members[0];
    items.push({
      stableKey,
      topic: leadDecision?.topic ?? null,
      taskIds: members.map((m) => m.id),
      title: leadDecision?.topic ? (leadDecision.question || first.title) : first.title,
      titles: members.map((m) => ({ id: m.id, title: m.title })),
      project: projects[0] ?? "",
      projects,
      priority,
      heldSince: oldest.heldSince,
      waitAge: waitAge(oldest.heldSince, nowMs),
      holdReason: first.holdReason,
      decision: leadDecision,
      stampMs: oldest.stampMs,
      backlogOrder: first.backlogOrder,
      baselines,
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
  const head = `[Board answer] ${ids.join(", ")}:`;

  if (choice === "free") {
    const trimmed = String(freeText ?? "").trim();
    if (!trimmed) return { ok: false, error: "Write a reply before drafting" };
    const singleLine = trimmed.replace(CONTROL_AND_BREAKS, " ").replace(/ {2,}/g, " ").trim();
    if (!singleLine) return { ok: false, error: "Write a reply before drafting" };
    return {
      ok: true,
      displayReply: trimmed,
      terminalLine: `${head} ${singleLine} `,
      multilineFlattened: /[\r\n\u2028\u2029]/.test(trimmed),
    };
  }

  const opt = options.find((o) => o.label === choice);
  if (!opt) return { ok: false, error: "Choose an option or write a reply" };
  const rawAnswer = `${opt.label} (${opt.text})`;
  const singleLine = rawAnswer.replace(CONTROL_AND_BREAKS, " ").trim();
  return {
    ok: true,
    displayReply: rawAnswer,
    terminalLine: `${head} ${singleLine} `,
    multilineFlattened: false,
  };
}

/**
 * Reconciles session-tracked drafted replies against the latest snapshot (or refresh error).
 * Only promotes a reply to `"recorded"` when authoritative backlog resolution evidence proves
 * a new `answered` or `released` resolution block for every covered task ID.
 * @param {Map<string, any>} trackedMap
 * @param {any} snapshot
 * @param {string | null} refreshError
 */
export function reconcileTrackedDrafts(trackedMap, snapshot, refreshError) {
  const next = new Map();
  if (!(trackedMap instanceof Map) || !trackedMap.size) return next;

  if (refreshError || !snapshot) {
    for (const [key, entry] of trackedMap.entries()) {
      if (entry.status === "recorded") {
        next.set(key, entry);
      } else {
        next.set(key, {
          ...entry,
          statusNote: `Refresh failed (${refreshError || "no snapshot"}) — reply status unconfirmed`,
        });
      }
    }
    return next;
  }

  const tasks = new Map((snapshot.tasks ?? []).map((t) => [t.id, t]));
  const recordsById = new Map(
    (snapshot.backlog?.records ?? []).filter((r) => r?.structured && r.id).map((r) => [r.id, r]),
  );

  for (const [key, entry] of trackedMap.entries()) {
    if (entry.status === "recorded") {
      next.set(key, entry);
      continue;
    }

    const ids = Array.isArray(entry.taskIds) ? entry.taskIds : [];
    const results = ids.map((id) => {
      const record = recordsById.get(id);
      const task = tasks.get(id) ?? null;
      if (record && isActionableHold(record, task)) {
        return { kind: "waiting" };
      }
      if (!record) {
        return { kind: "missing", note: "No longer in backlog snapshot — recording unconfirmed" };
      }
      if (
        record.state === "queued" &&
        record.hold_reason &&
        (record.hold_kind === "future" || holdGroupOf(record) !== "now")
      ) {
        return {
          kind: "moved",
          note: "Hold moved to deferred or waiting — reply not recorded",
        };
      }

      const parsed = parseResolutionRecords(record.body_lines);
      const baseline = entry.baselines?.[id] ?? { records: [], digests: [] };
      const baseDigests = new Set(baseline.digests ?? []);
      const baseCount = baseline.records?.length ?? 0;
      const top = parsed.records[0] ?? null;
      const isNew = Boolean(top) && !parsed.hasLeadingHoldStamp && (
        top.digest ? !baseDigests.has(top.digest) : parsed.records.length > baseCount
      );

      if (isNew && ANSWER_MODES.has(top.mode)) {
        return {
          kind: "recorded",
          mode: top.mode,
          text: top.selectedAnswer || top.decisionLines.join("\n"),
        };
      }
      if (isNew && RECONCILE_MODES.has(top.mode)) {
        return {
          kind: "reconciled",
          note: `Closed via ${top.mode}, not a recorded captain answer — unconfirmed`,
        };
      }
      return {
        kind: "missing",
        note: "No longer pending, but no new recorded answer receipt found — unconfirmed",
      };
    });

    if (results.length && results.every((r) => r.kind === "recorded")) {
      const first = results[0];
      next.set(key, {
        ...entry,
        status: "recorded",
        recordedMode: first.mode,
        recordedText: first.text,
        statusNote: `Recorded in backlog (${first.mode})`,
      });
    } else if (results.some((r) => r.kind === "waiting")) {
      next.set(key, {
        ...entry,
        status: "drafted",
        statusNote: "Drafted in Firstmate input — waiting for Enter and backlog recording",
      });
    } else {
      const reason = results.find((r) => r.note)?.note ?? "No longer in pending holds — recording unconfirmed";
      next.set(key, {
        ...entry,
        status: "unconfirmed",
        statusNote: reason,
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
 * @param {{ stableKey: string }[]} items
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
    return { action: "open-detail", key: target.stableKey };
  }

  if (state.view === "list") {
    if (key === "j" || key === "down") {
      if (!items.length) return { action: "noop" };
      const idx = items.findIndex((x) => x.stableKey === state.cursorKey);
      const nextIdx = idx < 0 ? 0 : Math.min(items.length - 1, idx + 1);
      return { action: "move-cursor", key: items[nextIdx].stableKey };
    }
    if (key === "k" || key === "up") {
      if (!items.length) return { action: "noop" };
      const idx = items.findIndex((x) => x.stableKey === state.cursorKey);
      const nextIdx = idx < 0 ? items.length - 1 : Math.max(0, idx - 1);
      return { action: "move-cursor", key: items[nextIdx].stableKey };
    }
    if (key === "enter") {
      if (!items.length) return { action: "noop" };
      const target = items.find((x) => x.stableKey === state.cursorKey) ?? items[0];
      return { action: "open-detail", key: target.stableKey };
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
