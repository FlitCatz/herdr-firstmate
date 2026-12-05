// Pure state, chat-asks parsing, answer-formatting, hc send result parsing, and keyboard navigation logic
// for fm-decisions. Reads only Firstmate's main-owned `<home>/state/chat-asks.json` (`fm-chat-asks.v1`)
// contract — no Board fleet snapshot, no captain-hold routing, and no new storage or sync schema.

const CONTROL_OR_BREAK = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const CONTROL_AND_BREAKS = new RegExp(`${CONTROL_OR_BREAK.source}+`, "g");

/** @param {unknown} raw */
export function normalizeHome(raw) {
  return typeof raw === "string" ? raw.trim().replace(/(.)\/+$/, "$1") : "";
}

// Match fm-board's primary-home rules. Each mod is installed as a self-contained folder.
function configuredPrimaries(entries) {
  if (!Array.isArray(entries)) return [];
  const ids = new Set();
  const paths = new Set();
  const homes = [];
  for (const entry of entries) {
    const { id, label, path } = entry ?? {};
    const homePath = normalizeHome(path);
    if (typeof id !== "string" || !/^[A-Za-z0-9._-]+$/.test(id) || ids.has(id)
      || typeof label !== "string" || !label.trim() || !homePath.startsWith("/")
      || /[\u0000-\u001f\u007f]/.test(homePath) || paths.has(homePath)) continue;
    ids.add(id);
    paths.add(homePath);
    homes.push({ id, label: label.trim(), homePath });
  }
  return homes;
}

function findBoardConfig(node, select) {
  if (!node || typeof node !== "object") return null;
  if (node.content?.mod === "fm-board") {
    const found = select(node.content.props);
    if (found) return found;
  }
  for (const child of node.children ?? []) {
    const found = findBoardConfig(child, select);
    if (found) return found;
  }
  return null;
}

/**
 * Finds the Firstmate home path from the active layout's fm-board block, so fm-decisions works
 * via `mod.open:fm-decisions` without requiring duplicate layout configuration.
 * @param {any} node
 * @returns {string}
 */
export function resolveHomeFromLayout(node) {
  return findBoardConfig(node, (props) => normalizeHome(props?.home)) ?? "";
}

export function resolveHomes(popupProps, activeLayout, defaultHome) {
  const direct = configuredPrimaries(popupProps?.homes);
  if (direct.length) return direct;
  const fromBoard = findBoardConfig(activeLayout, (props) => {
    const homes = configuredPrimaries(props?.homes);
    return homes.length ? homes : null;
  });
  if (fromBoard) return fromBoard;
  const homePath = normalizeHome(popupProps?.home) || resolveHomeFromLayout(activeLayout) || normalizeHome(defaultHome);
  return homePath ? [{ id: "", label: "", homePath }] : [];
}

function oneLine(text) {
  return text.replace(CONTROL_AND_BREAKS, " ").replace(/\s+/g, " ").trim();
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parses `<home>/state/chat-asks.json` (`fm-chat-asks.v1`), preserving exact file order.
 * A missing file (`null` from Herdr's `readTextFile`) or valid empty `asks` list is treated as an
 * empty waiting list (not an error); an existing blank/whitespace-only file, malformed JSON,
 * unknown schema, or invalid ask entries return `{ ok: false, error }` so callers clear stale rows.
 * @param {string | null | undefined} raw
 */
export function parseChatAsks(raw) {
  if (raw === null || raw === undefined) {
    return { ok: true, asks: [], updatedAt: "" };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "Could not read state/chat-asks.json as text" };
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return { ok: false, error: `Invalid JSON in state/chat-asks.json: ${e instanceof Error ? e.message : String(e)}` };
  }

  if (!isPlainObject(data)) {
    return { ok: false, error: "Expected a JSON object in state/chat-asks.json" };
  }
  if (data.schema !== "fm-chat-asks.v1") {
    return { ok: false, error: `Unknown chat-asks schema ${data.schema ?? "(none)"}` };
  }
  if (!Array.isArray(data.asks)) {
    return { ok: false, error: "Expected an asks array in state/chat-asks.json" };
  }
  const updatedAt = typeof data.updated_at === "string" ? data.updated_at.trim() : "";

  const asks = [];
  const seenIds = new Set();
  for (let i = 0; i < data.asks.length; i++) {
    const entry = data.asks[i];
    if (!isPlainObject(entry)) {
      return { ok: false, error: `Ask #${i + 1} in state/chat-asks.json is not an object` };
    }
    if (typeof entry.id !== "string" || !entry.id.trim() || CONTROL_OR_BREAK.test(entry.id)) {
      return { ok: false, error: `Ask #${i + 1} in state/chat-asks.json has an invalid id` };
    }
    const id = entry.id.trim();
    if (seenIds.has(id)) {
      return { ok: false, error: `Duplicate ask id "${id}" in state/chat-asks.json` };
    }
    seenIds.add(id);

    if (typeof entry.question !== "string" || !entry.question.trim()) {
      return { ok: false, error: `Ask "${id}" in state/chat-asks.json is missing a question` };
    }
    const question = entry.question.trim();

    if (entry.detail !== undefined && entry.detail !== null && typeof entry.detail !== "string") {
      return { ok: false, error: `Ask "${id}" in state/chat-asks.json has a non-string detail` };
    }
    const detail = typeof entry.detail === "string" ? entry.detail.trim() : "";

    if (entry.recommended !== undefined && entry.recommended !== null && typeof entry.recommended !== "string") {
      return { ok: false, error: `Ask "${id}" in state/chat-asks.json has a non-string recommended option` };
    }
    const recommended = typeof entry.recommended === "string" ? entry.recommended.trim() : "";

    if (entry.options !== undefined && entry.options !== null && !Array.isArray(entry.options)) {
      return { ok: false, error: `Ask "${id}" in state/chat-asks.json has a non-array options field` };
    }
    const rawOptions = entry.options ?? [];
    const options = [];
    const seenKeys = new Set();
    for (let j = 0; j < rawOptions.length; j++) {
      const opt = rawOptions[j];
      if (!isPlainObject(opt)) {
        return { ok: false, error: `Option #${j + 1} of ask "${id}" is not an object` };
      }
      if (typeof opt.key !== "string" || !opt.key.trim() || CONTROL_OR_BREAK.test(opt.key)) {
        return { ok: false, error: `Option #${j + 1} of ask "${id}" has an invalid key` };
      }
      if (typeof opt.label !== "string" || !opt.label.trim()) {
        return { ok: false, error: `Option "${opt.key.trim()}" of ask "${id}" is missing a label` };
      }
      const key = opt.key.trim();
      if (seenKeys.has(key)) {
        return { ok: false, error: `Duplicate option key "${key}" on ask "${id}"` };
      }
      seenKeys.add(key);
      options.push({ key, label: opt.label.trim() });
    }

    asks.push({
      id,
      askKey: JSON.stringify([id, question, detail, options]),
      question,
      detail,
      options,
      recommended,
    });
  }

  return { ok: true, asks, updatedAt };
}

/**
 * Formats a single-line `[Chat answer]` reply for `hc send` using the ask's stable ID (never
 * display numbers). Preset replies use `<key> <label>`; free-text replies use the reply text
 * directly without inventing an option key. Newlines and control characters are collapsed to
 * single spaces so the submitted line stays cleanly on one line.
 * @param {string} askId
 * @param {{ free: boolean, choice: string, options?: { key: string, label: string }[], freeText?: string }} input
 */
export function formatChatAnswer(askId, { free, choice, options = [], freeText = "" }) {
  const id = typeof askId === "string" ? oneLine(askId) : "";
  if (!id) return { ok: false, error: "No question identity available" };
  const answer = (replyText) => ({
    ok: true,
    terminalLine: `[Chat answer] ${id}: ${replyText}`.replace(CONTROL_AND_BREAKS, " ").trim(),
  });

  if (free) {
    const trimmed = String(freeText ?? "").trim();
    if (!oneLine(trimmed)) return { ok: false, error: "Write a reply before sending" };
    return answer(trimmed);
  }

  const opt = options.find((o) => o.key === choice);
  if (!opt) return { ok: false, error: "Choose an option or write a reply" };
  return answer(`${opt.key} ${opt.label}`);
}

function parseJsonObject(text) {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function formatHcError(err) {
  if (typeof err === "string" && err.trim()) return err.trim();
  if (!isPlainObject(err)) return "";
  const msg = typeof err.message === "string" ? err.message.trim() : "";
  const hint = typeof err.hint === "string" ? err.hint.trim() : "";
  const kind = typeof err.kind === "string" ? err.kind.trim() : "";
  if (msg && hint && !msg.includes(hint)) return `${msg} (${hint})`;
  return msg || hint || kind;
}

/**
 * Inspects the result of `hc send --json -- <terminal> <text>`.
 * A successful send reports the turn and status at submission. For an already working
 * terminal, a new turn is unnecessary for the submitted reply to be queued.
 * @param {{ code?: number, stdout?: string, stderr?: string } | null | undefined} result
 */
export function parseHcSendResult(result) {
  const code = result?.code;
  const stdout = typeof result?.stdout === "string" ? result.stdout.trim() : "";
  const stderr = typeof result?.stderr === "string" ? result.stderr.trim() : "";

  if (code !== 0) {
    const errDoc = parseJsonObject(stderr) ?? parseJsonObject(stdout);
    const structured = formatHcError(errDoc?.error);
    if (structured) return { ok: false, error: structured };
    const fallback = stderr || stdout || (Number.isInteger(code) ? `hc send failed (exit ${code})` : "hc send failed");
    return { ok: false, error: fallback };
  }

  const data = parseJsonObject(stdout);
  if (!data) {
    return { ok: false, error: "hc send returned an unexpected response; check Firstmate chat before retrying." };
  }
  if (data.error) {
    return {
      ok: false,
      error: formatHcError(data.error) || "hc send reported an error; check Firstmate chat before retrying.",
    };
  }
  if (data.skipped === true || data.refused === true || data.sent === false || data.ok === false) {
    const reason =
      (typeof data.reason === "string" && data.reason.trim()) ||
      (typeof data.message === "string" && data.message.trim()) ||
      "hc send skipped or refused delivery; nothing was sent.";
    return { ok: false, error: reason };
  }
  const { turn, status = null, started = null } = data;
  if (
    !Number.isSafeInteger(turn) || turn < 0 ||
    (status !== null && typeof status !== "string") ||
    (started !== null && typeof started !== "boolean")
  ) {
    return { ok: false, error: "hc send did not confirm delivery; check Firstmate chat before retrying." };
  }
  // hc 0.1.23 returns turn and status after paste and submit. started tracks agent activity afterwards.
  if (started === false && status !== "working") {
    return {
      ok: false,
      error: "Reply was sent to Firstmate, but it did not start working; check Firstmate chat before retrying.",
    };
  }
  return { ok: true, turn, status };
}

const SHIFT_OPTION_LETTERS = new Set(["r", "j", "k"]);

/**
 * Keyboard navigation state transitions for the List-first popup.
 * Numbers 1-9 are navigation shortcuts only and are disabled whenever the free-text editor holds focus.
 * In detail view outside the editor, plain letters choose displayed options except R/J/K, which need
 * Shift because plain r refreshes and plain j/k move; Enter sends the reply and ignores held key
 * repeats (`is_held`).
 * @param {{ view: "list" | "detail", cursorKey: string | null, selectedKey: string | null }} state
 * @param {{ key?: string, is_held?: boolean, modifiers?: { control?: boolean, platform?: boolean, alt?: boolean, shift?: boolean } }} event
 * @param {{ askKey: string, options: { key: string, label: string }[] }[]} items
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
    return { action: "open-detail", key: target.askKey };
  }

  if (state.view === "list") {
    if (key === "j" || key === "down") {
      if (!items.length) return { action: "noop" };
      const idx = items.findIndex((x) => x.askKey === state.cursorKey);
      const nextIdx = idx < 0 ? 0 : Math.min(items.length - 1, idx + 1);
      return { action: "move-cursor", key: items[nextIdx].askKey };
    }
    if (key === "k" || key === "up") {
      if (!items.length) return { action: "noop" };
      const idx = items.findIndex((x) => x.askKey === state.cursorKey);
      const nextIdx = idx < 0 ? items.length - 1 : Math.max(0, idx - 1);
      return { action: "move-cursor", key: items[nextIdx].askKey };
    }
    if (key === "enter") {
      if (!items.length) return { action: "noop" };
      const target = items.find((x) => x.askKey === state.cursorKey) ?? items[0];
      return { action: "open-detail", key: target.askKey };
    }
    if (key === "r" && !mod.shift) return { action: "refresh" };
    return { action: "pass" };
  }

  if (state.view === "detail") {
    if (key === "backspace" || key === "left") return { action: "back" };
    if (key === "r" && !mod.shift) return { action: "refresh" };
    if ((key === "j" && !mod.shift) || key === "down") return { action: "move-choice", delta: 1 };
    if ((key === "k" && !mod.shift) || key === "up") return { action: "move-choice", delta: -1 };
    if (key === "enter" && !mod.shift) return { action: event.is_held ? "noop" : "submit-detail" };
    const letter = key.toLowerCase();
    if (/^[a-z]$/.test(letter) && Boolean(mod.shift) === SHIFT_OPTION_LETTERS.has(letter)) {
      const match = items
        .find((x) => x.askKey === state.selectedKey)
        ?.options.find((o) => o.key.toLowerCase() === letter);
      if (match) return { action: "select-option", key: match.key };
    }
  }
  return { action: "pass" };
}
