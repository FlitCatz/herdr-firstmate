# Firstmate for Herdr

A Herdr window with a task board, read-only Files viewer, read-only Markdown terminal-link viewer, and a tab bar with PR and Board buttons.

![Firstmate for Herdr](preview.png)

## What you see

A 268px left sidebar contains the workspace brand, spaces, agents, and footer.

The main area has a 42px tab bar, a flexible active-tab pane, a hidden right panel, and a 28px status bar.
When the panel is shown it takes two thirds of the row and the active-tab pane one third, so both narrow and widen with the window. The terminal pane uses a 1px `border` outline (radius 10) that switches to `accent` when focused; `fm-board` wraps its entire panel (including any open split viewer or inspector) in the same 1px radius-10 perimeter border so it switches between `border` and `accent` without layout shift when the Board or any of its text inputs holds keyboard focus.

The tab bar sits on the chrome background and shows tabs plus PR, Board, Files, and Changes panel buttons; the PR button appears only while the layout's panel stack holds a `pr` block.

The board shows the Today strip and the NEXT MOVE band at the top, then the task section. The task section holds a `Kanban | Chains` view toggle, a search field with a find icon, and (in Kanban) the `Projects` visibility control, `Inspector`, and `Focus` buttons above a compact `Home` filter popover beside a horizontally scrollable Kanban project tab strip (`All` followed by one tab per project with Kanban cards, each showing its card count) directly above the task board (either Kanban columns or Chains swimlanes). When one or more projects are marked `Invisible` under `All`, the `Projects` button shows the hidden count and its popover lists per-project visibility states alongside a one-step `Show all` action.
Below the task section, one tab group holds `Commands` (command buttons and the Scout, Task, and Memo field), `Projects` (project rows, the add form, and pending requests), and `Checks` (the Registered checks list).
Its tab strip carries the update and watcher status on its right. The Projects tab counts the Board requests Firstmate has not handled yet, such as Memos, as `N pending`, so they stay in view whichever tab is open.
Clicking another tab shows it, and clicking the open tab folds the group down to its strip. The chosen tab and the fold are remembered.
Its surfaces, borders, text, and status dots use the active Herdr theme; project badges use a three-letter abbreviation and a color of its own: a project gets the first palette color no other project holds when it is first seen and keeps it when others are added or removed, and its color is freed once a successful read finds it in neither the registry nor any main-home card, so projects get distinct colors while free palette colors remain.
When none is free, or local storage cannot be used, a project takes a color derived from its name and keeps it even after a color is freed; a project with a chosen color keeps its automatic color reserved for when Auto is chosen again; in those cases two projects can share a color.
Each Board copy's text follows Herdr's terminal font size and grows with that copy's width.
The board uses the Ledger look, which it shares with the separate PR viewer mod. Headings sit on a hairline instead of a filled strip, and Kanban columns are open lanes split by hairlines, each heading underlined in its column's status color. Every card has a 3px bar on its left edge in that color (red for a failed worker). Counts, task ids, project tags, priorities, and wait times use Geist Mono, which ships with Herdr, while the worker screen lines keep the terminal font.
The Today strip shows five counts with one line under each.
`Done today` counts finished backlog items whose merged, reported, or done date is today in Korea time.
`Waiting on you` counts holds to answer now and shows the oldest one's wait, `Working` counts working cards and their background jobs, `Ready to land` counts cards in Review, with a PR waiting, or with a finished `local-only` branch waiting to land, and `Blocked` counts Blocked cards and how many failed.
NEXT MOVE appears below the strip while an in-flight backlog item has an open `needs-decision` request in the current snapshot.
It shows the first request in backlog order and then in the worker's open-decision order, with the number of eligible requests.
The band uses the theme's background and a bar in the held (blocked) color.
Its first line shows the project tag, task id, and title.
Clicking that line switches to Kanban if needed, reveals and scrolls to the card, and rings it in the held color for 4 seconds or until `Esc`.
The question, its options, and `Write answer` use the same decision key as the card's own answer actions.
Held calls are ordered by the backlog's hold-set time or filing date, with ties kept in backlog order.

## How it behaves

Tab clicks select a tab, double-clicking its name starts rename, dragging a tab reorders it, and right-clicking opens Herdr's tab menu.

The active tab has a close control, the plus button opens Herdr's new menu, and scrolling the tab rail changes tabs.

The panel buttons select or hide their panel; the chosen panel is remembered per space.

Todo, Queued, Working, and Done columns always appear.
Held, Parked, Blocked, Paused, Review, and Unknown appear while they contain cards.
The Held column draws its cards in up to three labelled groups, each with its card count and shown only while it holds a card: `Answer now`, then `Deferred`, then `Waiting on other work`.
Each group starts with a hairline-ruled heading that carries its name and card count.
The fleet snapshot's `hold_bucket` places a card: `live` is answered now, `dated` and `aged` are deferred, and `blocked` waits on other work.
Only captain holds have a bucket: an `external` hold waits on other work, and a captain hold with no bucket is answered now.
A deferred card that has a `hold_until` date shows it on its state row as `until <month>-<day>`, such as `until 12-01`.
There is no Failed column: a task whose worker reported `failed:` sits in the Blocked column, marked with a red `Failed` label on its state row and a red border (and `failed` in red in the Dependency Inspector and on its Chains node), and keeps its detail text.
Their heading rules and card bars (and a folded column's dot) use the theme's idle, working, blocked, done, and unknown colors as appropriate.
Queued uses the theme's `ansi2` (green), distinct from Todo and Paused (`idle`), Done and Review (`done`), and Working (`working`).
Held and Blocked use the blocked color. Parked uses the theme's `ansi5`, because a parked task waits on review activity rather than on the captain.
A hold to answer now shows how long it has waited on its state row, such as `2h 14m` from a hold-set time or `3d` from a date.
Clicking a column header folds it; below 720px wide the columns stack vertically and the board scrolls as one list.
The board search matches task ids and the title, note, and decision text on cards, ignoring case.
Enter or the find icon applies it: in Kanban each column then shows only matching cards, columns and cards holding a match open even when folded, and the current match gets an accent border; in Chains only lanes holding a match are shown, open even when folded, with non-matching nodes dimmed, and the `Independent` drawer opens to list only matching tasks.
Pressing Enter or the icon again steps through the matches with an `n/m` count; fold and collapse clicks on cards, columns, lanes, and the `Independent` drawer do nothing while a search is set.
Esc, or Enter or the icon with an empty field, restores the full board and the remembered folds.
In Kanban, cards from the main Firstmate home and every registered secondmate (discovered from the main home's `data/secondmates.md` and each entry's declared local `home:` path, so newly registered secondmates appear without changing the Board) appear together in the existing columns, with duplicate task ids across homes kept distinct internally. Above the columns, a compact `Home` filter popover sits beside a horizontally scrollable project tab strip on the same row (no nested tabs or sections). The `Home` menu lists `All` (default), `Firstmate`, and every registered secondmate, and composes with project selection and `Projects` visibility: selecting a home scopes both the columns and the project tab counts to that home, while a registered secondmate whose home files are missing, unreadable, remote, or too slow to read, or whose registry entry is malformed, stays visible in the `Home` menu as `Unavailable` and displays an explanation banner with a `Show all homes` button when selected; the selected home is kept across refreshes, not across Herdr restarts, which start at `All` (it also returns to `All` once the registry was read and no longer lists that secondmate; while it cannot be read, the known homes, their cards, and the selection stay, and the `Home` menu says why). Beside it, the project tab strip puts `All` first (the default multi-project view), followed by one tab for each project that has Kanban cards in the active home filter, showing its three-letter tag, project color dot, and card count derived from the active home's Kanban card set before applying the project tab or visibility filter (so switching tabs or hiding projects never zeros other counts). Each count caps its Done cards at the 20 most recent within that tab (in backlog order for one home; across homes by completion date, with an undated card whose backlog record is still active, so its worker just finished, as the newest and an undated Done record as the oldest), across every project for `All` and within the project for a project tab, so a project tab's count matches what it shows and a project whose only Done cards are older than the 20 most recent overall still gets a tab; the `All` count is that capped total before visibility filtering, so it still includes cards of projects marked `Invisible`. A selected or hidden project keeps its tab even when its count is zero so it can still be changed back, and overflowing tabs stay on one row and scroll horizontally (scrolling the selected tab into view). Selecting a project tab shows only that project's cards without resetting saved hide preferences, while `All` returns to the multi-project view with saved hide preferences applied and untagged cards (`repo: "-"` or unset) visible; the selected tab is remembered locally in `localStorage` (`kanbanProjectTab`) across Board reloads and Herdr restarts. In Kanban, a project row's `Show on board` button in the Projects tab selects and remembers that project's tab (even when it has no Kanban cards), and its `Show all` button selects `All` without changing saved hide preferences. As a secondary control applied to `All`, the toolbar's `Projects` button opens a popover listing every canonical project repository tag with a `Visible` or `Invisible` state pill (all projects start `Visible`). Clicking a project row toggles it between `Visible` and `Invisible` to hide or show that project's cards under `All` without closing the popover; cards without a project tag always remain visible under `All`. Whenever projects are hidden, the `Projects` button shows the hidden count (`N hidden`), and its popover lists every project's `Visible`/`Invisible` state alongside a single `Show all` button to restore every project's visibility in one step; a single project is made `Visible` again by clicking its row in the popover. Clicking a Dependency Inspector node or chain tab whose card is excluded by the active home filter, active project tab, or marked `Invisible` under `All` shows only that card, scrolled to and ringed like the NEXT MOVE card line, until the ring clears, without changing the home selection, `kanbanProjectTab`, or `hiddenProjects`; opening the Inspector, which selects a chain's root on its own, shows no excluded card. The selected home filter, selected project tab, and hidden project choices apply only to Kanban, leaving Today counts, Held/NEXT MOVE rules, Chains, bottom tabs, and backlog data untouched; the selected project tab and hidden projects are remembered locally in `localStorage` (`kanbanProjectTab` and `hiddenProjects`) across Board reloads and Herdr restarts.

Secondmate cards are read-only: they have no Ask icon, their decisions and options are plain text, `?` and Focus skip them, they show no `★ Blocks N →` badge, and their `← Waits on …` badge opens no chain; `Open worker`, Peek, the Live strip, `Files`, and PR links still work. Today, NEXT MOVE, Focus, the Dependency Inspector, Chains, project rows and colors, and the Files source picker use the main home's cards only.

Kanban cards, folded ones too, show a home tag (`Firstmate` or the registered secondmate ID).
Cards show their project, priority when present, the task's state, and available detail.
Firstmate's validation detail reads as short text such as `Validating: running`, `Waiting for a firstmate decision at review`, or `Checks passed · PR ready for review`, without run ids or the PR link, which the card shows separately, taking it from Firstmate's detail when the worker never reported one; other detail keeps Firstmate's own text without run ids, and shows the worker's last status text only when nothing else is left.
The search still matches Firstmate's original detail text.
Clicking a card header folds or unfolds it, selects the card, and moves keyboard focus onto the Board; the second press of a double-click there keeps the first toggle. Its question-mark icon puts the task id and full title into the Firstmate chat input without pressing Enter.
Topic-group headers have the same icon for all their task ids and the group question.
The board derives reverse dependencies (`blocks` and `blocksCount`), topological levels (with a cycle guard), cross-project joins, and connected chain components from `unresolved_blocker_ids` across the main home's cards without changing the snapshot format.
Cards in every column show `★ Blocks N →` when downstream tasks wait on them and `← Waits on …` when they wait on unfinished blockers; queued cards that still wait on other work are dimmed until highlighted.
Hovering a card in a chain highlights its upstream, selected, and downstream cards by color without changing layout or dimming other work; clicking a dependency badge or the toolbar `Inspector` toggle selects the chain (adding `Upstream`, `Selected`, and `Downstream` labels), dims unrelated cards, and opens the Dependency Inspector showing the whole connected chain (upstream, downstream, parallel branches, and cross-project joins) grouped by level (`L0`, `L1`, …).
The Dependency Inspector uses the right-hand `h_resizable` split slot only when the Board half beside it would still be at least 720px wide (about 1,090px for the whole Board); on narrower boards it pins a compact chain card between the search row and the columns instead, so the columns never squeeze unstacked beside it. Dragging the split divider keeps the split, and the Board half stacks its columns once it measures below 720px.
Clicking a node in the inspector highlights that task, clears a search that hides it (a card excluded by the `Home` filter, the Kanban project tab, or hidden projects is shown only briefly, as described above), shows its card, topic group, and column open for now without changing the saved folds, and scrolls its column's list to the card (or to its Held group), or scrolls the stacked board to its column on narrow boards; pressing `Esc` or clicking `Close` clears the selection and closes the inspector.
The `Kanban | Chains` toggle beside the search field switches between Kanban (the default) and the Chains view, remembering the chosen mode locally.
The Chains view groups unfinished tasks (`column !== "done"`) by connected dependency component into collapsible swimlanes ordered by most-blocking and deepest chain first (marking the top multi-step chain `CRITICAL PATH` and cross-project lanes `CROSS-PROJECT`), above an always-visible legend (`upstream`, `selected`, `downstream`, `cross-project`, and `L0…Ln = dependency level`): each hairline card shows its project badge, short task id, priority, title, status meta, PR link (`repo#number`), and compact live indicator; wide boards (`>= 720px`) align cards onto a `L0`…`Ln` level grid (spine on the top row, side branches below) joined by right-angle 1px connectors with rounded elbows and arrowheads (dashed across projects; a link that would pass through a card detours through the gap between rows instead), while narrower boards switch each lane to a vertical stepper with branch arms off the rail.
Clicking a lane header folds or unfolds that lane, hovering or clicking a node highlights its upstream and downstream cards and edges by color and opacity without changing card sizes or positions, and clicking a node dims other chains and opens the card's detail below its lane (the full card, including Ask, Live strip, Held/open decision answering, `Open worker`, and `Files`; `Esc` or `Close` clears the selection).
Unfinished tasks with no dependencies are placed in a collapsible `Independent` drawer at the bottom (collapsed by default and remembered locally), and search filtering applies in both Kanban and Chains views.
Held decisions with the same explicit topic share a question and options; in the Held column a topic box is drawn inside each group that holds one of its cards.
A card lists every decision its worker's status log still holds open, from the snapshot's `hints.open_decisions`, oldest first: the decision's verb (`needs-decision` or `blocked`) and key, its text up to 240 characters, and its options when the text has them.
A detail line that would only repeat one of those decisions is left out.
An unobservable worker uses recorded status evidence when available, otherwise it appears in Unknown.
Cards with a finished worker and a review link show a PR waiting badge while the backlog and worker detail still indicate pending review; finished `local-only` ship tasks whose backlog item is not yet done show a Ready branch badge in the same slot and styling.
Clicking a PR link on a card or a Chains node shows that PR in the layout's PR panel when the separate `herdr-pr-viewer` mod is installed in the Herdr home, following that mod's panel contract. It sets the shared value `herdr-pr-viewer.show` to the link, the card's task (`<task id> · <project>`, with `<secondmate id> · ` in front for a secondmate card), its project tag and color, and the click time, which makes every click a new request. Then it selects the `pr` child of the panel stack and shows the panel. Without the mod, or in a layout without that panel, the link opens in the browser.
The board does not query the forge to check whether the link has merged.

Clicking an option of a held decision puts `[Board answer] <ids>: <label> (<option text>) ` into the Firstmate chat input, ready to edit and confirm with Enter.
The Ask icon inserts `` `[Board card] <ids>: <title or group question>` `` followed by one space for questions about the task; backticks inside the title or group question are inserted as single quotes so they cannot close the code span early.
Clicking an open decision's text puts `[Board answer] <id> [key=<key>]: ` there, and clicking one of its options puts `[Board answer] <id> [key=<key>]: <label> (<option text>) `; the key names that one decision, so Firstmate can close it with `fm-send.sh --resolve-key <key>` even when the card has several.
All these drafts stay on one line with a trailing space, and the input receives focus so you can keep typing.
Held cards without options use the chat input for free-text answers; a hold's options outside the Held column are shown as plain text. A done card shows no decision: its record may keep the last hold text and its worker's log may still list open decisions, but the Board hides both without changing the backlog. A released hold needs no such step, because `tasks-axi unhold` removes its hold text.
The NEXT MOVE band's options put the same keyed drafts in the chat input as that open decision's options on its card. Its options are the board's ordinary raised buttons, with the recommended one as the solid primary button, and `Write answer` starts a free-text draft.
In Kanban, the toolbar's `Focus` button (or `f` while the Board itself has the keyboard) turns Focus on and off.
Focus dims everything except the captain's calls (holds to answer now and failed workers) and rings the selected call in the held (blocked) color, starting with the longest-waiting hold to answer now. A key row under the search field lists its keys.
`j`/`k` (or the arrow keys) move between the calls in drawing order, showing each card open and scrolling to it; clicking a call moves Focus to it the same way and gives the Board the keyboard, while clicks on other cards do nothing. When the call has a live worker terminal, Focus runs Herdr's peek of that terminal, which shows it over the tab beside the Board without taking the keyboard.
`Enter` drafts the recommended answer (or starts a free-text draft), `?` asks Firstmate about the call, `o` opens the worker, and `Esc` or `f` leaves Focus; switching to Chains also leaves it.

Outside Focus mode, `fm-board` is focusable (`"focusable": true` in `mod.json`) and accepts `focus` via `nextCommand()` (from `fm-board.focus` or `pane.go`):
- `j`/`k` or `Down`/`Up` move selection within the current column in Kanban (stopping at its first and last card) or across all drawn cards in Chains, ringing the selected card in the accent color and scrolling to it.
- `h`/`l` or `Left`/`Right` in Kanban move selection to the previous/next non-empty expanded column at the same position (or its last card when the column is shorter), skipping collapsed and empty columns; when nothing is selected yet, any of `h`/`j`/`k`/`l` or arrow keys selects the first card of the first non-empty expanded column.
- `Enter` folds or unfolds the selected card in Kanban, as clicking its header does, and opens `#chain-detail` in Chains; it never answers any decision. Clicking or double-clicking a Kanban card's body selects it and moves keyboard focus onto the Board without changing its fold or the layout, so a double-click's second press lands on the same card.
- `?` puts the selected card's id and title into the Firstmate chat input, as its question-mark icon does.
- `o` opens the selected card's worker terminal.
- `Esc` closes any open view first (Kanban Home menu, Kanban Projects menu, Files viewer, Focus mode, Dependency Inspector / Chains detail, or NEXT MOVE ring), and when nothing is open returns keyboard focus to the terminal that last had it (`pane.focus`).
Live cards can open their worker with a terminal icon, and the read-only Files viewer with a `Files` button when the snapshot reports the worker's copy of the project as present (`paths.worktree`); the viewer's source picker then offers that copy beside the project's local copy.
When the card's worker terminal is live, still labeled with the card's task, and not tagged with another home on the Board, the card ends in a Live strip set apart by a light tint of the theme's working color, so the card body above keeps the shape of cards in other columns.
The strip's header holds a working-color dot, the worker terminal's own status as Herdr reports it (`Worker working`, `Worker blocked`, or `Worker idle`, which also covers a finished turn; `Live` when the terminal reports none), the Open worker icon, and a Peek icon that opens Herdr's peek of that terminal over the current tab without focusing, switching, or typing anything; both icons have tooltips and screen reader labels.
That status describes the worker terminal, not the task, so a card can read `working` while its strip reads `Worker idle`, for example while validation runs in the background after the worker ended its turn.
Below the header, in the terminal font, the strip shows the last one or two lines of the worker's screen that hold text above its input row, the last row starting with a prompt glyph (`›`, `❯`, or `>`, bare or inside a box edge), so a coding agent's input box, status line, and key hints below it are left out; escape codes, blank rows, and rule, box, or spinner-only rows are left out too, and each line is cut to the card width.
A screen with no input row, such as a plain shell, shows its last such lines, and a card whose screen has none shows no lines; the strip keeps room for two lines, so the card's height does not change as lines come and go.
Every 4 seconds the board reads the screen of each such card it last drew (not folded, filtered out, or in a collapsed column), at most once per terminal per round, and a new round waits up to 10 seconds for the previous one to finish; a failed read shows no lines, and hovering the lines tells why until a read of that terminal succeeds.
A read can outlast its 1.5-second timeout when a process it started keeps its output open, so a round still unfinished after 10 seconds is dropped and the next round starts, instead of stopping the lines for good; a terminal whose read is still running is read again only once that read is 10 seconds old, with at most two reads under a minute old running for it, so it is read again within a minute of reads working again, and its lines stay empty, with the age of its oldest unfinished read in the tooltip, until a read of it succeeds.
Herdr tells a mod nothing when its panel is hidden, so these reads continue while the Board panel is hidden, and stop when no drawn card has a live worker.
These lines are only drawn on the card; the board does not log or save them.

A card with a live worker terminal shows `백그라운드 실행 중: <job>` on a tinted row with a working-color dot while that terminal still runs a job after its agent's turn ended, such as a build, a test run, a validation run, or a CI wait.
A Paused card is also drawn in the Working column for as long as the job runs and returns to Paused when it ends; cards in other columns keep their column and only gain the row.
Paused cards also show `Waiting for: <reason>` from the worker's latest `paused` status line, with machine noise stripped, `until <UTC>` shown in local time (with the month and day when it is not today), a PR link shortened to `owner/repo#N`, the row text starting at any waiting, `until`, or resume clause (rotated at the `;` or `, ` before it, or at the `;` when an `until` follows a comma) with the rest after it, and the full cleaned text in its original order in the tooltip, alongside any background-job row when both apply.
A worker that Herdr reports as working gains nothing, because the commands it runs are part of its turn.
The job comes from the processes under the worker's terminal, not from the worker's status text, so a worker that only reported a wait and stopped stays Paused.
Every 5 seconds the board takes one process listing with `/bin/ps` for all such cards, drawn or not, and looks at the processes started under each terminal's own program.
Only known commands count, because an agent keeps helpers such as tool servers running the whole time: `no-mistakes`; `dotnet`, `npm`, `pnpm`, `yarn`, `bun`, `cargo`, `go`, `swift`, and `make` with a subcommand that tests, builds, checks, or installs, such as `test`, `build`, `format`, `typecheck`, or `restore`, and `npm`, `pnpm`, `yarn`, and `bun` running a script, with or without `run`, whose name, or the part of it before the first `:`, is such a subcommand, such as `npm run test`, `npm run test:e2e`, `pnpm run build:prod`, or `pnpm test:e2e`; `pytest`, `jest`, `vitest`, `node --test`, `xcodebuild`, and `tsc`; `gh run watch` and `gh pr checks`, also through `gh-axi`, shown as a CI wait; a script whose file name has `test`, `tests`, `check`, `lint`, `build`, `validate`, or `verify` as a word, shown by its name; and an inline shell command that contains `sleep`, which is a wait loop.
A program started with `run`, such as `dotnet run`, `go run`, `cargo run`, or `npm run dev`, a script with any other name, such as `npm run serve`, `npm run start`, or `npm run watch`, a script with a later `:` part of `watch`, `dev`, `serve`, or `start`, such as `npm run test:watch` or `npm run build:watch`, a dev server, `dotnet watch`, and any command with a `--watch` option (or `tsc -w`) never count, because they keep running after the work is done; `gh pr checks --watch` still counts as a CI wait.
The agent itself, a tool server, and an idle MSBuild or compiler server never count, and neither does a command the board does not know or a job detached from the terminal's process tree.
The row names one job: the one nearest the terminal's program, with a wait loop named only when nothing else runs.
A listing that fails, or is stopped after 3 seconds, clears the row from every card, so no card is shown as running on old evidence.
A round still unfinished after 10 seconds is dropped the same way and the next one starts, with at most two listings under a minute old running at once, so the rows come back within a minute of listings working again.
The command lines are only read to find these jobs; the board does not log or save them.

The Projects list shows up to about 260px of rows and scrolls with the mouse wheel beyond that, so every project is reachable.
Each project row ends with a folder button that toggles its Files viewer and a terminal button beside it that opens a new focused terminal tab in that project's local copy (`tab.new`), or on right-click opens a popup menu (`Split Vertical`, `Split Horizontal`, `New Tab`) using `terminal.open` / `tab.new` at that project's folder.
Each collapsed project row shows its delivery mode as a small chip (`Validate product changes`, `Always validate`, `Direct PR`, or `Local only`) and a small outlined `Auto-merge` tag when auto-merge is on for that project.
Rows with a mapped working copy also show its Git counts (see [Projects Git status](#projects-git-status)).
Wide panels put the tags and Git counts beside the project name.
Narrow panels put the tags, Git counts, and task counts below the title line so the name has more space and the tags and Git counts can wrap.
Project rows can be expanded to show details (including the delivery mode and `Auto-merge on` or `off`), a project filter (selecting the project's tab in Kanban and filtering lanes in Chains), color choices that replace the automatic color, a folder button, and a removal request.
The project section can add a repository URL or a selected local repository by sending a request to Firstmate.
Folded sections, lanes, and cards, collapsed columns, the `Independent` drawer state, the `Kanban | Chains` view mode, the selected Kanban project tab, Kanban hidden projects, the dragged Files viewer split width, and project colors, automatic and chosen, are remembered locally (persisted in `localStorage` across closes, reopens, and Herdr restarts; the first open keeps the 1:1 split default).
Command buttons submit Bearings, Ahoy, Stow, Quiet, Quiet off, AFK, or Update commands to the verified Firstmate terminal; the Scout and Task fields also submit requests there.
On each insertion or send, the board asks `home/bin/fm-inbox.sh ready` to inspect the session lock and uses its PID only when the lock is held by a live harness.
It matches that PID to a live terminal's foreground PID, checking its ancestry against terminal PIDs only when no foreground match exists.
If the lock cannot be read or no terminal can be proven, commands and Scout or Task requests fall back to the Firstmate inbox, while card drafts only show a notice and file nothing.
The Memo button beside Task never types into the terminal: it always saves the text as a Firstmate inbox note (`fm-inbox.sh note`) that asks Firstmate to file it in the backlog without starting work, so it is written to disk at once whether Firstmate is running, stopped on a usage limit, or closed, and it shows in the Projects tab as a pending request, counted on the tab.
A failed save keeps the text in the field.

The tab bar marks working tabs with a spinner, blocked and done tabs with status dots, and zoomed tabs with a `Z` suffix.
Idle tabs have no activity marker.
Tabs without a custom name follow useful live agent session titles, and the active tab scrolls into view when selection or tab sizes change.
Smooth wheel gestures accumulate and debounce small events, while each wheel notch switches one tab.
Invalid saved panel data falls back to an empty per-space panel history.

Cmd/Ctrl-clicking an existing local `.md` file path in a terminal opens that document inside Herdr in a focused, read-only tab in the source space instead of launching the system default application.
Clicking the same file again in that space selects and focuses its open viewer tab, and a repeat click while that tab is still opening does not open another; clicking the same file from a different space opens a separate tab in that space.
URLs, remote terminal paths, non-Markdown paths (including `.markdown`), directories, binary files, and missing files pass through untouched to Herdr's default opener path.
Controls highlight on hover, and project badges and several buttons have explanatory tooltips.
The board watches the home's state and data folders and has a 30-second refresh fallback; each refresh that reads the main home's cards then starts reading the registered secondmates, whose own folders are not watched, apart from the main home's refresh and with a 15-second deadline each, so a slow or failed secondmate holds back neither the main home nor another secondmate; the main home's refresh is bounded by a 15-second deadline (showing `Update failed` on timeout while keeping the last board on screen so later refreshes can still run), and the `Updated` time on the tab strip is displayed in Korea time; clicking it, or the `Update failed` notice, refreshes immediately.
The Checks tab's Registered checks section lists one row per `state/*.check.sh` file (named from the filename) and shows the home-wide last check-sweep timestamp from `state/.last-check` in the viewer's local time, labeled `Last sweep (all checks)` (or `Not recorded` when absent); when the read fails or times out, it shows `Could not read registered checks` instead of a list or sweep time. Per-check running state, per-check last-run time, and check results are not recorded by Firstmate, so the board does not display per-check values and never reads check scripts, outputs, or private check state directories.

### Projects Git status

Create `config/board-project-git.json` under the Firstmate home named in the Board's `home` prop. Use the exact registered project name from `data/projects.md` as the key, enter its expected origin URL, and give the absolute path to your working copy's Git root. Use trusted local working copies outside Firstmate's projects directory. A working copy whose Git directory or common directory is inside Firstmate's projects directory, or cannot be identified, is not checked.

```json
{
  "maple-workshop": {
    "origin": "git@code.example.invalid:woodland/maple-workshop.git",
    "path": "/Users/example/Work/Maple Workshop"
  },
  "orchard-atlas": {
    "origin": "https://code.example.invalid/woodland/orchard-atlas.git",
    "path": "/Users/example/Work/Orchard Atlas"
  }
}
```

The Board checks only registered rows with a mapping. It compares the expected URL to the working copy's single Git fetch URL for `origin` (as printed by `git remote get-url --all origin`). Copy that URL in the same spelling, including its protocol and any SSH alias. A missing mapping leaves the row as it was. Hover the counts for their labels and the reason for any unavailable value.

`↑` and `↓` count unique commits on each side when the remote's current upstream commit is already available locally. A bare `↓` means the remote reported a different commit that is unavailable locally. The tooltip says that a fetch is needed to determine the pull count. `↓–` means the remote status is unavailable. In either case `↑` can still count against the local tracking branch. `●` counts staged, unstaged, and untracked file entries, with renames counted once. Nonzero `↑` and staged-only `●` use the theme's green token (`ansi2`), nonzero `↓`, bare `↓`, and `●` with any unstaged or untracked change use red (`ansi1`), and zero or unavailable values stay muted (`dim`).

A background pass checks the mapping on Board load and roughly every three minutes, one checkout at a time. It asks for the configured upstream branch's commit ID with `git ls-remote` from the working copy, using its existing Git settings and noninteractive credentials. The Board downloads no objects and writes no Git refs, index, or working files. Mapped status uses Git 2.45 or later to disable lazy fetching. Remote lookups also use Python 3 on Herdr's PATH to give each lookup and its transport helpers their own process group with a 10-second deadline. If Python 3 is unavailable, local values can still be counted.

SSH host aliases and identities from your SSH config work as usual, the host key must already be known, and `GIT_SSH_COMMAND` is ignored. A working copy's effective `core.sshCommand` is supported only as `ssh` or `/usr/bin/ssh` with one or more `-i` identity files and optionally `-o IdentitiesOnly=yes`:

```sh
git config core.sshCommand "ssh -i ~/.ssh/example_work -o IdentitiesOnly=yes"
```

Each identity path must be absolute or start with `~/`, and may contain letters (A-Z), digits, and `_@+=:,./-`. The Board passes the accepted paths to `/usr/bin/ssh` as separate arguments and never runs the configured command. With any other `core.sshCommand`, including for a non-SSH origin, it skips the remote lookup and the tooltip says `Unsupported core.sshCommand`. With a supported `core.sshCommand`, an SSH origin must use `user@host:path` or `ssh://user@host:port/path` without percent escapes or IPv6 brackets. The user and port are optional.

## Built from

`layouts/firstmate.json` is a row with a 268px sidebar and a flexible work column. The work column contains the 42px `fm-tabs` block, a row with an active-tab block (weight 1, at least 480px) and a hidden panel stack (weight 2, at least 280px), and a 28px `workspace-status` block. Its root `"link_handlers": ["fm-md-viewer"]` routes matching terminal Cmd/Ctrl-clicks to `fm-md-viewer`.

The panel stack contains Herdr's shipped `files` and `changes` mods, the `fm-board` mod, and a `pr` block showing the separate `herdr-pr-viewer` mod. Its `home` prop is the path to the Firstmate home; set it before using the layout. Because Herdr 0.1.16's layout `focus` node property only reacts to focused terminal panes and not mod focus handles, `fm-board` draws its own 1px radius-10 perimeter focus border (`border` when unfocused, `accent` when `this.keys` or a Board `InputState` is focused); `files`, `changes`, and `herdr-pr-viewer` are outside this repository and do not receive a layout-level focus border. gpui-kit has no blur event for the Board's focus handle, so the border clears on a next-tick redraw after a mouse press outside the Board, when the Board moves focus away itself (`Esc`, Open worker, or a draft put into the Firstmate input), or on any key pressed in the focused panel (covering leader keys and direct pane-navigation bindings without a polling timer).

`fm-tabs` is based on Herdr 0.1.16's shipped `tabs` mod. It uses `spaces`, `panes`, `layout`, `shared`, `theme`, `window`, `settings`, and `checking`, and runs `tab.select`, `tab.rename`, `tab.move`, `tab.close`, `tab.prev`, `tab.next`, `layout.select`, `layout.show`, and `layout.hide`. It opens Herdr's `menu` and `new-menu` overlays and uses its own `board.svg` and `pr.svg` icons.

`fm-board` uses `props`, `theme`, `settings`, `exec`, `readTextFile`, `watchFolder`, `pickFolder`, `run`, `focused`, `terminals`, `checking`, `appHome`, `layout`, `setShared`, and `nextCommand` from `herdr`.
It draws Herdr's shipped `files` folder icon and `workspace-chrome` search, terminal, and layers icons.
It reads a fleet snapshot, project registry, and `data/secondmates.md`, invokes Firstmate's `fm-fleet-snapshot.sh` (for the main home and, with `FM_HOME` and `FM_ROOT_OVERRIDE` set to that home, for each readable local secondmate home, where the script may refresh its own cache under `state/`) and `fm-inbox.sh` under `home/bin`, and calls `hc` to inspect or message terminals (matching `firstmate.task`, and skipping a terminal whose `firstmate.home` tag names another home on the Board) and `hc read` to read live worker screens for the card lines.
Its Peek icon and Focus mode run Herdr's `terminal.peek` command, each project row's Terminal icon runs `tab.new` on left-click and offers a right-click `Popover` menu (`Split Vertical`, `Split Horizontal`, `New Tab`) using `terminal.open` (`place: "right" | "down"`) and `tab.new` at that project's folder, and its PR links run `layout.select` and `layout.show` to show the PR panel.
Card drafts use macOS `pbpaste` and `pbcopy` to save clipboard text to a temporary file and restore it around Herdr's `terminal.paste` action, checking the pasteboard change counter around reading, saving, and restoring so concurrent clipboard changes are not overwritten; they verify terminal focus before pasting and leave Enter to the owner.
They first read the clipboard types with `osascript`; plain text is restored as is, and rich text such as HTML, RTF, or a web archive is restored as plain text with its formatting dropped.
If the clipboard holds an image, files, or RTFD, which can carry attachments, or holds no plain text at all, nothing is inserted, the clipboard is left untouched, and a notice asks you to paste it first.
It uses `agent.focus` to focus Firstmate or show a matching worker, `ps` to check supervision processes and the session lock holder's parent processes, `/bin/ps` to list processes for the cards' background job rows, `sh` with `stat` to list `state/*.check.sh` filenames and read the `state/.last-check` mtime (bounded by a 3-second timeout, without reading file contents), and `open` for folders, and for validated HTTPS PR URLs when the PR viewer mod or the layout's PR panel is missing.
Its `viewer.js` reads selected project or worker folders (skipping symlinks without following them and limiting Git status marks to the selected subpath), lists files through `sh`, and runs read-only Git status commands with optional locks disabled.
Its `project-git.js` checks mapped working copies by running `git` through `/usr/bin/env`, `python3` for the remote lookup deadline, `/bin/pwd` to resolve folders, and `/usr/bin/printenv` to expand `~` in accepted SSH identity paths, as described in [Projects Git status](#projects-git-status).
The viewer cancels its pending folder watch when its root changes or it closes.
The viewer shows read-only syntax-highlighted file contents (colored from Herdr `theme()` tokens in `highlight.js`, adapted from `herdr-pr-viewer`: `ansi5` keyword, `ansi2` string, `dim` comment, `ansi1` number, `ansi3` type, `ansi4` function, `ansi6` constant, boolean, and string escape, `foreground` plain, variable, operator, and punctuation; file contents use a read-only `Editor` whose `EditorState` gets that table from `editorSyntax(t)` when the file opens and passes `"cs"` for C# and `"js"` for TypeScript/JavaScript so Herdr's grammar set recognizes them), Git status decorations (`A`, `M`, `D`, `U`), a source picker for local or worker copies, and a draggable divider beside the board. Known limit in the Files viewer `Editor`: TypeScript files use the JavaScript grammar (keywords, strings, comments, numbers, and functions highlight while TS-only type annotations may stay plain), and Markdown stays plain because Herdr's `EditorState` `syntax` keys do not map `markup.*` scopes.
Optional `snapshot_file`, `collapsed`, and `ui` props supply saved board data and initial UI state for previews. Among the `ui` props, `focus` opens Focus on a card, `point` rings a card as the NEXT MOVE card line does, `terminalMenu` shows that project's terminal right-click menu open, and `projectMenu` opens the Kanban Projects visibility popover, so previews can show those states without key presses.
`fm-md-viewer` pairs a `link.js` terminal link handler (`mod.json` rule `{"kind": "file", "pattern": "(?i)\\.md$"}`) with a minimal read-only `main.js` tab view and shared path/tab helpers in `state.js`.
Its `link.js` imports `home`, `panes`, `readTextFile`, `run`, `setShared`, `shared`, and `spaces` from `herdr` (making no shell calls or network requests), validates local readable Markdown files with `readTextFile`, reconciles open viewer tabs in `shared("fm-md-viewer.tabs")` against live `spaces()` and `panes()`, and either selects/focuses the existing tab or runs `tab.new` in the source space with `focus: true`.
Herdr publishes a new tab to `spaces()` after `run("tab.new")` returns, not during it, so each open gets a unique tag: the tab starts with the name `<file name> · <tag>`, the view gets `{file, tag}` as props, and the open is listed in `shared("fm-md-viewer.pending")` for up to 10 seconds so repeat clicks on the same file in that space wait for it instead of opening more tabs.
Once the view sees a published tab with exactly that tagged name holding an `fm-md-viewer` pane, it records that tab for its exact file path in `shared("fm-md-viewer.tabs")`, clears its pending entry, and renames the tab to the plain file name with `tab.rename`; the registry persists across restarts and is pruned only against live tabs and panes.
Its `main.js` renders the file with Herdr's native `TextView.markdown` (`.selectable(true).raw_html(false)`), displays the filename, a `Read-only` badge, and the truncated path using active `theme()` colors.

During `herdr-app check`, the Board skips startup reads, helper commands, watches, and refresh timers, the tab bar skips panel persistence and layout commands, and `fm-md-viewer` skips its file read and tab binding.

## Watch out

The board is trusted code: it runs `hc`, Firstmate scripts, Git, and other local programs through Herdr, and it reads the configured Firstmate home and the local secondmate homes its `data/secondmates.md` registers, all outside its own mod folder.
With a [Projects Git status](#projects-git-status) mapping, it also reads the mapped working copies and contacts their origins in the background.
It reads the screens of live worker terminals every 4 seconds, so whatever a worker prints can appear on its card.
While a card has a live worker it also lists every process on the machine with its command line every 5 seconds, and the file name of a script a worker runs can appear on its card.
Its request controls communicate with the Firstmate session and can ask it to make changes.

The layout ships with an empty `home` prop.
Fill it with the absolute Firstmate installation and home path or the board shows a setup card.
The home must contain the matching `bin`, `data`, `state`, and `projects` folders and produce `fm-fleet-snapshot.v1` snapshots.
This build assumes Unix tools such as `sh`, `ps`, Git, and `/usr/bin/env`; the optional Projects remote lookup and the tests also need Python 3, while local values work without it; opening folders and URLs uses macOS's `open` command.

The panel is sized as a share of the row, not in pixels, because Herdr never shrinks a node sized in pixels: in a narrow window such a panel keeps its width, takes the active-tab pane's room, and runs past the window's right edge.
The active-tab pane keeps at least 480px and the panel at least 280px; with the sidebar open, a window narrower than about 1,053px leaves the panel running past the right edge.
`layout.resize` with `weight` on `panel` changes the share and keeps it flexible; with `px` it pins a pixel width, and then only the pane's 480px minimum still holds in a narrow window.
Whether dragging the divider saves a share or a pixel width has not been tested.
With all 11 columns open at about 1,320px pane width, card titles wrap heavily.
A Done card's PR waiting or Ready branch badge can overlap its title and leave the title wrapping one letter per line.
Collapse some columns or give the board more width when this happens.
The board shows at most 20 Done cards; searching filters all Done records first and shows up to the 20 most recent matches.
The viewer bounds listings to 500 entries per folder and 5,000 total.
The Files viewer does not edit, commit, stage, or discard files.

The layout and mods expect Herdr's shipped `workspace-chrome`, `spaces`, `agents`, `workspace-status`, `pane`, `files`, `changes`, `menu`, and `new-menu` mods.

## Done when

All three mod folders (`fm-board`, `fm-tabs`, `fm-md-viewer`) pass `herdr-app check`.

`node --test tests/` passes: it draws the board outside Herdr from `tests/fixtures/snapshot.json`, a fictional snapshot in the shape `fm-fleet-snapshot.sh` prints, and checks the `Files` button, Files viewer syntax colors, the Held groups, the open decisions with their answer drafts, hiding retained decision options on done cards, the Today strip, NEXT MOVE, card bars, Focus keys, Kanban home attribution and filtering (including multiple registered secondmates, dynamic mate addition, duplicate task ids across homes, unavailable or unreadable homes, and home/project filter composition), Kanban project focus tabs, Projects row tags and Git counts, per-project visibility filtering, and persistence, Board keyboard navigation/folding/escape, PR links with and without the PR viewer mod, the tab group below the board, the Registered checks section, folder-watch cleanup, Files viewer Git status marks and path guards, check-mode side-effect guards, and `fm-md-viewer` link routing, same-file tab reuse, and read-only Markdown rendering. Temporary Git repositories also exercise origin matching, divergence, working-copy changes, and read-only remote lookups, including timeouts.

The layout opens with the configured Firstmate home, displays the board and panel controls, and switching spaces restores each space's selected panel.

The board loads projects and cards, its Kanban search narrows the columns to matching cards and steps through them, and its file viewer shows read-only files and Git status marks for a selected project.

With `home` missing or blank, a clear Firstmate home required card appears without reading home files or running helper programs.
