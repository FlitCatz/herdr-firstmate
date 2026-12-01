# Firstmate for Herdr

A Herdr layout with a Firstmate task board, independent Captain's Call decision popup (`fm-decisions`), read-only Files viewer, read-only Markdown terminal-link viewer, and tab bar with PR and Board buttons.
Requires Herdr 0.1.18 or later (for terminal `link_handlers`).
It requires a Firstmate installation and home containing its `bin/`, `data/`, `state/`, and `projects/` folders, plus `hc` and the usual Unix command-line tools.
The optional Projects remote lookup and the tests also need Python 3.

To add it using Herdr's sharing steps:

1. Read [RECIPE.md](RECIPE.md) and the files first: the board runs programs, including Firstmate scripts and `hc`, and reads the Firstmate home, its registered local secondmate homes, and selected project folders outside the mod folder.
2. Copy `layouts/firstmate.json` into your Herdr home's `layouts/` and the four `mods/` folders (`fm-board`, `fm-decisions`, `fm-tabs`, `fm-md-viewer`) into its `mods/`, leaving the recipe, preview, and tests out.
   The layout's PR panel shows the separate [herdr-pr-viewer](https://github.com/FlitCatz/herdr-pr-viewer) mod: install it as its README says, or remove the `pr` block from the layout's panel stack if you do not want it (the tab bar's PR button only appears while that block exists).
   The default Herdr home is `~/.config/herdr-app`.
   Never overwrite a name: rename the incoming layout or mod and update its layout references and `mods/<name>/` asset paths if a name is taken.
3. Set the `home` prop on the layout's `fm-board` block to the absolute path of your Firstmate installation and home.
   Run `herdr-app check` on each installed mod folder, then select the Firstmate layout in Herdr settings or run `herdr-app do layout.switch --name firstmate` with your chosen layout name.

## Keyboard shortcuts

`fm-board` sets `"focusable": true` in `mod.json` and accepts the `focus` command (`fm-board.focus`, or `pane.go` onto the visible Board panel) to move keyboard focus onto the Board:

- `j` / `k` or `Down` / `Up`: in Kanban, move selection up and down within the current column and stop at its ends (in Chains and Focus mode, move across drawn cards / decision cards)
- `h` / `l` or `Left` / `Right`: in Kanban, move selection to the previous / next non-empty expanded column at the same row (or its last card when shorter), skipping collapsed and empty columns
- `Enter`: in Kanban, fold or unfold the selected card like its header; in Chains, open its detail (outside Focus mode, `Enter` never drafts an answer)
- `?`: put the selected card (or, in Focus mode, the selected call) into the Firstmate input, like its question-mark icon
- `o`: open the selected card's worker terminal
- `f`: toggle Focus mode across decision cards in Kanban (inside Focus mode, `Enter` still drafts the recommended option)
- `Esc`: close what is open on the Board first (Kanban Home menu, Kanban Projects menu, Files viewer, Focus mode, Dependency Inspector / Chains detail, or NEXT MOVE ring); press `Esc` again when nothing is open to return focus to the terminal (`pane.focus`)

The Board is reached through the separate leader-key mod (herdr-leader-keys): `Ctrl+Space` then `b` runs `layout.select` to show the Board panel and then the Board's key command `fm-board.focus`. The leader keeps every terminal key, including `Ctrl+B`, free for the terminal.

### Captain's Call decision popup (`fm-decisions`)

`fm-decisions` is an independent List-first dialog overlay for the Board's pending actionable captain holds (`Answer now`). It adds a **Captain's Call Decisions** command palette entry (`mod.open` with `{"name": "fm-decisions"}`).

Installing the mod binds no key. To open it with `Cmd+K`, first check that your Herdr home's `keys.json` has no `cmd-k` entry in any section (Herdr 0.1.18's macOS defaults have none), then add this one entry to its `global` section yourself, without removing anything:

```json
"cmd-k": "mod.open:fm-decisions"
```

Pressing `Cmd+K` again closes the popup.

- Opens to a numbered list showing each pending hold's project and any available priority or wait age from the existing snapshot (never inventing unavailable context or urgency). The detail page shows the complete hold reason, and for a topic each distinct reason with its tasks.
- `1`–`9` (outside the free-text editor), `j`/`k` or `Down`/`Up` + `Enter`, or clicking a row opens its detail page; `Backspace` / `Left` (outside the editor) or `← Decision inbox` returns to the list; `r` refreshes; `Esc` or `×` closes the dialog.
- Numbers are navigation only: drafting a preset option or multiline free-text reply routes strictly by stable task identity (`[Board answer] <task-ids>: ... `) into the verified live Firstmate terminal input without pressing Enter or merging PRs.
- Distinguishes a drafted reply (`Drafted · waiting`) from an authoritatively recorded one. `Recorded` needs a fresh `fm-fleet-snapshot.v1` refresh in which every covered task carries a new `fm-captain-hold` resolution of that same hold, with `Resolution mode: answered` or `released` and the drafted reply as its text. A vanished row, a different answer, a reconciliation close, a deferred, re-held, or reworded hold, or a changed task body shows `Unconfirmed`; a failed refresh keeps the last status with a note that it is unconfirmed.
- A re-held or reworded hold, or a topic whose tasks changed, opens as a fresh decision without the earlier choice, text, or status. Reply state lasts only while the popup is open.
- Drafting a reply places it in Firstmate's input without sending it, closes the popup, and leaves the keyboard there, as the Board's answer buttons do. Reopening the popup lists the hold until Firstmate records the answer; pasting only adds to Firstmate's input, so change or delete a draft there.
- Before pasting, the popup reads a fresh snapshot and refuses when the hold was re-held, reworded, or is no longer pending, when a reply is being edited, or when the popup does not hold the keyboard. A failure keeps the popup open and stays on screen in every view until the next draft.
- The popup keeps the keyboard until the draft is placed and the clipboard restored, and closes only once no key is held, so a repeating key cannot reach Firstmate's input. If the clipboard could not be restored, or another reply is being edited, it stays open with the draft's receipt.
- `Esc`, `×`, and navigation wait while a draft is being pasted and the clipboard restored. Clicking beside the popup, `Cmd+K`, or quitting can still close it then, which may leave the draft on the clipboard.

### Board focus and look

When the Board or one of its inputs holds keyboard focus, `fm-board` outlines its full perimeter with a 1px `accent` border (radius `10`, matching the terminal pane over the unfocused `border` outline with no layout shift). The border clears after mouse presses outside the panel, `Esc` or worker focus moves, leader keys, and any key pressed in the panel. The Files, Changes, and PR panels do not get this focus border; [RECIPE.md](RECIPE.md#built-from) explains why.

The board uses the Ledger look it shares with the separate PR viewer mod: hairline-ruled headings, columns split by hairlines, a status-colored bar on each card's left edge, and Geist Mono for counts and ids.
A Today strip counts what was done today, what waits on you, what is working, what is ready to land (unmerged PRs and finished local-only branches waiting for landing approval), and what is blocked. Below it, a NEXT MOVE band appears only while in-flight work waits on an open decision, showing that decision with its options as answer drafts. Its first line names the card the decision belongs to, and clicking it brings that card into view on the board.
`Focus` (or `f`) dims everything but your calls, `j`/`k` move between them while peeking at each worker's terminal beside the board, and `Enter` drafts the recommended answer.
PR links show the PR in the layout's PR panel (the separate herdr-pr-viewer mod, opened with the tab bar's PR button) when that mod is installed and the layout has that panel, and in the browser otherwise.
Card headers fold and unfold and select the card (a double-click toggles once); clicking a Kanban card's body only selects it; `?` or their Ask icons and held decisions' options prepare editable chat input as described in [RECIPE.md](RECIPE.md#how-it-behaves).
The Todo column groups future-held items under `Later` below any other Todo items, and the Held column groups its cards under the headings `Answer now`, `Deferred` (with a card's `until` date when it has one), and `Waiting on other work`. A `Later & waiting` toggle on the Kanban toolbar shows or hides both `Later` and `Waiting on other work` together, as described in [RECIPE.md](RECIPE.md#how-it-behaves).
There is no Failed column: a task whose worker reported `failed:` is drawn in the Blocked column with a red `Failed` label and a red border.
A card lists every decision its worker still has open, and answering one from the card names its key in the draft so Firstmate can close exactly that decision.
Cards whose worker has its own copy of the project open it in the Files viewer with a `Files` button. File contents open in Herdr's read-only code editor, with selection and copy, and syntax colors taken from Herdr `theme()` when the file opens, so a light or dark theme switch applies to the next file opened.
Cards with a live worker terminal end in a separate Live strip with Open worker and Peek icons, where Peek opens that terminal over the current tab, and the last lines of the worker's screen, refreshed every few seconds.
A card whose worker terminal still runs a job after its agent's turn ended, such as a build, a test run, or a CI wait, says so with `백그라운드 실행 중: <job>`, and a Paused card is drawn in Working while that job runs.
A Paused card shows `Waiting for: <reason>` from its worker's latest `paused` status line (with machine noise stripped and `until` times shown in local time; the row puts any waiting, `until`, or resume clause first, while the tooltip keeps the full cleaned text in its original order), alongside any background-job row when both apply.
Cards in every column show dependency badges derived from `unresolved_blocker_ids`: `★ Blocks N →` on tasks that downstream work waits on, and `← Waits on …` on tasks waiting on unfinished blockers.
Hovering a card in a dependency chain highlights its upstream, selected, and downstream tasks by color, and clicking one marks them with `Upstream`, `Selected`, and `Downstream` labels; clicking a badge or the toolbar `Inspector` button opens the connected chain grouped by topological level in the Dependency Inspector (in the right `h_resizable` split when the Board half beside it stays at least 720px wide, otherwise pinned as a compact chain card at the top of the board), dims unrelated cards while a chain is selected, and lets you click any node to highlight its card, show it unfolded, and scroll to it (`Esc` or `Close` clears it).
A `Kanban | Chains` toggle beside the search bar switches between the default Kanban columns and the Chains swimlane view (and remembers the choice): in Kanban, cards from the main Firstmate home and every registered secondmate (discovered from `data/secondmates.md` and each declared local `home:` path, so newly registered secondmates appear without changing the Board) appear in the existing columns, and every card, folded or not, carries a home tag (`Firstmate` or the secondmate's registered ID). Secondmate cards are read-only, and every other Board view keeps to the main home. Above the columns, a compact `Home` filter popover sits beside the horizontally scrollable project tab strip (`All` first followed by one tab per project with Kanban cards and its card count, keeping any selected or hidden project's tab even at zero so you can change it back, keeping the selected home across refreshes and remembering the project tab across Board reloads and Herdr restarts, and keeping untagged cards visible under `All`); home selection composes with project selection and the secondary `Projects` visibility popover (which marks repository tags `Visible` or `Invisible` under `All`, starts with all projects visible, remembers the choice in local storage, leaves Today/NEXT MOVE, Chains, and backlog data untouched, and offers a one-step `Show all` action while any project is hidden). A registered secondmate whose home files are missing, unreadable, or remote stays visible in the `Home` filter and explains the unavailability when selected, with a `Show all homes` action. Clicking a Dependency Inspector node of a card filtered out by the active home filter, active project tab, or hidden under `All` shows only that card briefly, with the NEXT MOVE ring, without changing the saved selection or visibility choice. Chains groups unfinished tasks into one collapsible swimlane per connected dependency component (ordered by most-blocking and deepest chain first), lays out each chain on a dependency-level grid (`L0`…`Ln`) with fixed-width hairline cards joined by right-angle connectors with rounded elbows and arrowheads (dashed for cross-project links) and side branches aligned by level (switching below 720px wide to a vertical stepper), highlights upstream and downstream paths by color and opacity against an always-visible legend, puts tasks without dependencies into a collapsible `Independent` drawer at the bottom, applies the same search filtering, and opens the card's detail below its lane when a node is clicked.

The Commands section's Memo button saves what is typed in the field as a Firstmate inbox note that asks Firstmate to file it in the backlog without starting work. Unlike Scout and Task it never types into the Firstmate terminal, so a note jotted while Firstmate is stopped on a usage limit is still written to disk at once and shows in the Projects tab as a pending request, counted on the tab itself (`2 pending`) so it is not missed.

Below the board, one tab strip holds `Commands`, `Projects` (with its count of unhandled requests), and `Checks`, with supervision watcher status and the latest refresh time on its right.
Each project row shows its delivery-mode chip and, when auto-merge is on, a small `Auto-merge` tag beside the project name on wide panels or below it on narrow panels.
Mapped working copies also show `↑` commits to push, `↓` commits to pull, and `●` uncommitted changes. A bare `↓` means the remote has a commit the working copy does not have yet. See [Projects Git status](RECIPE.md#projects-git-status) for the opt-in mapping and Git and Python prerequisites.
The `Files` and `Open terminal` buttons stay on the title line.
Left-clicking `Open terminal` opens a focused terminal tab at the project's folder, and right-clicking opens a `Split Vertical` / `Split Horizontal` / `New Tab` menu.
Clicking the strip's open tab folds the group away, and the chosen tab is remembered. Dragging the `Files` split divider remembers its width locally across closes, reopens, and Herdr restarts (first open keeps the 1:1 default). The Checks tab lists `state/*.check.sh` filenames alongside the home-wide `state/.last-check` sweep time in local time (`Last sweep (all checks)`). Per-check running state, last-run time, and results are not recorded by Firstmate and are not displayed, and the Board never reads check scripts, outputs, or private check state directories.

Cmd/Ctrl-clicking an existing local Markdown file path (`.md`) printed in a Herdr terminal opens it in a focused, read-only tab in the current space (`fm-md-viewer`, registered via `layouts/firstmate.json` `link_handlers`), rendered with Herdr's native `TextView.markdown` with raw HTML disabled; clicking the same file again selects and focuses that space's open tab. URLs, remote terminal paths, non-Markdown files (including `.markdown`), and missing or unreadable files pass through unchanged to Herdr's default link path.

The preview is a headless render of an HTML replica of the board, using fictional projects and tasks.

`node --test tests/` runs the tests outside Herdr with Node.js, Git 2.45 or later, and Python 3. [RECIPE.md](RECIPE.md#done-when) lists what they check.
This repository has no CI and declares that to no-mistakes in `.no-mistakes.yaml`.
