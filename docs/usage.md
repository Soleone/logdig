# LogDig reference

For the overview, see [the README](../README.md). This page covers behavior, settings, privacy, troubleshooting, and releases.

Remember what you worked on, without writing another status report.

LogDig turns saved [Pi](https://pi.dev), Claude Code, Codex, and Agy sessions into short entries in your Obsidian daily notes. Your handwritten content stays in place. Each work block also gets a cached Markdown note with **Small**, **Medium**, and **Large** summaries, so the details are there when you want them.

No build step or separate model credentials. Try a safe preview before sending any history to a model.

## Start small

You need **Node.js 22.19+**, a supported coding agent (Pi, Claude Code, Codex, or Agy) installed and signed in, and a daily-notes folder using `YYYY-MM-DD.md` filenames. Custom daily-note filename formats are not supported yet.

Install globally to make `logdig` available on your PATH:

```sh
npm install -g logdig
logdig init
logdig doctor
logdig backfill 1 --dry-run
```

Working from a checkout? Run `npm link` once, then use the same commands. No build step is needed. You can also run `node ./bin/logdig.js ...` without installing anything.

For a one-off run without a global install, use `npx logdig --help`.

Setup explains the choices, keeps defaults on Enter, and re-asks only the question you mistyped. It shows a review before saving. Declining that review or pressing Ctrl+C leaves your settings unchanged. Setup does not summarize sessions or write daily notes.

For a comfortable first try:

- Choose the folder **inside your vault** holding your daily notes, such as `My Vault/Daily`.
- Put the summary cache in `My Vault/LogDig` if you want to browse it in Obsidian.
- Keep the `# Projects` heading and **small** summary unless you prefer otherwise. Your personal `# Log` section stays separate.
- Optionally set `# Log` as the anchor heading later, in `logdig config`, to create Projects after your Log section, before the next sibling heading. Leave it unset to append at the end.
- Check the timezone in the review; change it in `logdig config`. It determines the journal date and time.
- Leave automatic capture **off** until you have tried a manual run. Pi integration is optional.

`doctor` checks folder access and Pi availability without requesting a summary. It reports broken paths and a missing Pi executable together, with a next step for each. Interactive terminals use colored Nerd Font status icons; set `LOGDIG_ICONS=0` for text markers, and `NO_COLOR` to disable color.

**`--dry-run` never calls Pi, writes files, or creates folders.** It draws one square per work period, by day: empty squares still need a summary, filled ones already have one, with totals below. Add `--verbose` to list every work period with its destination files instead. The preview does not print transcript excerpts.

When the preview looks right:

```sh
logdig backfill 1
```

This journals work blocks with conversation activity **today in your configured timezone**, not a rolling 24-hour window. Overnight work can update yesterday's note without moving it to today. If today is quiet, preview seven days instead:

```sh
logdig backfill 7 --dry-run
```

See [QUICKSTART.md](../QUICKSTART.md) for the short, copyable walkthrough.

## What you get

With `My Vault/Daily` and `My Vault/LogDig` selected:

```text
My Vault/
├── Daily/
│   └── YYYY-MM-DD.md             your writing, plus project-grouped summaries under # Projects
└── LogDig/
    ├── Sessions/
    │   ├── <session-id>.md       latest summary of the first work block
│   └── <session-id>-<block-id>.md  latest summary of each continuation
    └── Entries/
        └── <entry-id>.md         snapshot of all three layers for a journal entry
```

Daily entries live under `# Projects`, grouped by project in first-seen order, with timestamps sorted within each project. For Git worktrees, LogDig uses the shared repository's name rather than the worktree directory's name. For [try](https://github.com/tobi/try)-style directories, a leading `YYYY-MM-DD-` is omitted from the project label: `2026-01-17-learn` becomes `learn`. The source path is unchanged.

For example:

```markdown
# Projects

## my-project

**[[<entry-id>|20:54]]**

A short summary.

**[[<another-entry-id>|21:19]]**

More work on the same project.

## another-project

**[[<single-entry-id>|23:13]]**: One entry stays compact.
```

Each entry keeps its timestamp inline at the start of its summary, even when a project has multiple entries. Summary wording is preserved, including any edits you made.

Obsidian displays each link as just the timestamp; clicking it opens that entry's detailed summary. The detailed note has two compact frontmatter properties when available: `sessionUsage` for recorded Pi usage within that work block and `logUsage` for LogDig's summary-generation requests, including intermediate chunks. Each shows cost, cached input, uncached input, output, and elapsed time, for example `"$3.73 ⚡12.2M ↑747k ↓62k · 1h 55m"`. Work-block duration is wall-clock time, including idle periods within the block; LogDig duration is the time spent generating that summary. The original session and LogDig calls are counted separately. Historical summaries made before usage tracking have no `logUsage`; their cost cannot be recovered without making new requests. Unknown cost or token counts are omitted, not shown as zero. Keep the summary cache inside your vault so Obsidian can resolve these links. Daily summaries do not create headings or code fences; structured detail stays in the linked note. Custom section headings are supported, with project subheadings one level deeper (or bold project labels beneath a level-six heading).

### Overnight work and continuations

A saved Pi session can contain several **work blocks**. A new block starts only at a new user message when both conditions hold:

- Its local date is later than the current block's starting date.
- At least **four hours** have passed since the preceding conversation activity. Assistant messages and tool results count as activity; session names, model switches, labels, usage records, and extension bookkeeping do not.

The block's **starting date and time** supply its journal timestamp. Continuous work from 10pm to 2am stays one entry on the starting day. Returning at 11am after a long break creates a separate entry on the new day, with a **Continues** link to the preceding block's saved snapshot. Repeated saves are checkpoints, not boundaries. Alternate session branches are included as explorations, not assumed to be the final result.

Date ranges select actual conversation activity, not just assigned journal dates. Today's backfill therefore catches assistant completion or continued work after midnight and updates yesterday's entry. If a selected continuation has no preceding snapshot, LogDig includes the missing earlier block(s) as prerequisites. Status and preview explicitly show these additions, including their summary-generation cost implications.

### Backfill past work without touching today

Use `--skip-today` with CLI `backfill` or `status` to select the last N **complete calendar days**, ending yesterday in your configured timezone. For example, `backfill 1 --skip-today` selects yesterday, and `backfill 7 --skip-today` selects seven days through yesterday. `all --skip-today` selects all past work.

Work periods with conversation activity today are excluded entirely, even if they started before midnight. Earlier periods in the same session remain eligible. This avoids generating partial summaries or updating an ongoing period's existing cache or journal entry. Metadata-only activity does not exclude a period. Missing earlier continuation snapshots are still included as prerequisites.

```sh
logdig backfill 7 --skip-today --dry-run
logdig backfill 7 --skip-today
logdig backfill 14 --skip-today
logdig backfill 30 --skip-today
logdig backfill all --skip-today
```

Widening the range keeps saved summaries and fills in the missing history. Status and preview show the selected dates and the number of excluded work periods; status JSON includes `timeframe.skipToday` and `totals.excludedToday` when the flag is set. Without the flag, the normal range still includes today.

### Summary reuse and existing journals

A saved summary is kept as written. Changes to its session evidence, the model, the thinking level, or the summary prompt do not rewrite it, and LogDig never regenerates a saved summary on its own. Earlier context is drawn from the preceding block's evidence, not its generated summary, and is marked as background rather than work to repeat.

The summary prompts use a natural, informal journal voice without referring to the person doing the work as “the user” or forcing first-person pronouns. They prefer concise, past-tense action-led phrasing with the subject omitted when it reads naturally, such as “Added Claude session discovery” rather than “I added Claude session discovery.” Use “I” or “we” only when they improve clarity, and “we” only for genuine collaboration; completed work should not be phrased as a command. The small summary, shown in daily notes by default, leads with the outcome in a sentence or two and leaves the steps, checks, and commit details to the medium and large versions. Summaries also preserve local dates through chunk extraction, distinguish separate outcomes and pending changes, and attribute reported verification where needed. Saved summaries are not rewritten unless you request `--force`. Use `--force` with `--dry-run` to preview a rewrite before doing it.

The identifier in each timestamp link prevents duplicate entries, without HTML comments. Older project-name links and comment-wrapped entries are still recognized. When `--force` rewrites a block's summary, LogDig replaces only that block's daily-note row with a link to the new summary. Earlier blocks stay in place. Previous linked summary snapshots remain in `Entries/`, and manually edited daily summaries are preserved. A saved summary's usage totals are filled in only when its note has none.

**Upgrading from whole-session journaling:** a real save assigns legacy entries to their work blocks using their recorded journal timestamp, relocates their rows as needed, and keeps the original linked snapshots. Their summaries stay as they are unless you run with `--force`. Run `backfill N --dry-run` first to see the scope and model work. Status and preview never migrate files.

**Summary reuse:** a saved summary is kept until you ask for a rewrite. Plain runs create only missing summaries, and they never rewrite a summary because its session got new messages, because you changed the model or thinking level, or because the prompt was upgraded. To rewrite summaries for the days you select, add `--force`, for example `logdig backfill 14 --force --dry-run` to preview. A forced rewrite uses the model and thinking level of that run, so set those deliberately. Previews count summaries that would be created as `create` and daily entries that would change as `update`.

Saved heading preferences are not overridden by new defaults; rerun setup to change them. New entries keep their timestamps inline even when their project already has entries. Headings inside frontmatter or fenced code are not insertion targets.

Missing daily-note and cache folders are created only by a real save. Raw Pi, Claude Code, Codex, and Agy history stays in its own folders.

**Pi, Claude Code, Codex, and Agy together:** `logdig backfill` reads sessions from all four tools in one run and treats them the same. Each note's front matter says which tool it came from (`agent: pi`, `agent: claude-code`, `agent: codex`, or `agent: agy`). Optional history folders are read automatically when present:

- Claude Code: `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`), override with `PI_JOURNAL_CLAUDE_SESSION_DIR`
- Codex: `~/.codex/sessions` (or `$CODEX_HOME/sessions`), override with `PI_JOURNAL_CODEX_SESSION_DIR`
- Agy: `~/.gemini/antigravity-cli/brain` (or `$AGY_DATA_DIR/brain`), override with `PI_JOURNAL_AGY_SESSION_DIR`

Set any history folder in `logdig config` to read another path, or enter `off` to skip it. Subagent transcripts are skipped. So are throwaway sessions: ones with only a greeting, a connection check such as “reply with OK”, or housekeeping like `/clear`, and no recorded tool use. A resumed Claude Code session copies earlier records into a new file, so each record is counted once, in the earlier session. LogDig only reads those folders and never changes them.

**Summary backend:** `summaryBackend` defaults to `auto`, which picks the first installed backend in order (`pi`, `claude`, `codex`, `agy`) so one run summarizes all sessions with one tool. Pin `pi`, `claude`, `codex`, or `agy` in `logdig config` (or `PI_JOURNAL_SUMMARY_BACKEND`) to choose one, or pass `--agent` for a single run. Each backend runs one-shot and isolated (no tools, no saved summary session) using its configured command (`piCommand`/`PI_JOURNAL_PI_COMMAND`, `claudeCommand`/`PI_JOURNAL_CLAUDE_COMMAND`, `codexCommand`/`PI_JOURNAL_CODEX_COMMAND`, `agyCommand`/`PI_JOURNAL_AGY_COMMAND`).

- **Pi:** `provider/model` format (`pi --list-models`); thinking levels `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`
- **Claude Code:** aliases (`haiku`, `sonnet`, `opus`) or full model names; effort levels `low`, `medium`, `high`, `xhigh`, `max` (reported cost is a list-price estimate, not billed)
- **Codex:** model names such as `gpt-5.4` or `o3`; effort levels `off`, `minimal`, `low`, `medium`, `high`, `xhigh`
- **Agy:** model names such as `gemini-helium-medium` (`agy models` lists available models, and `logdig config` displays them when choosing a model); effort levels `off`, `low`, `medium`, `high`, `xhigh`, `max`

Switching `summaryBackend` in `logdig config` or `logdig init` clears incompatible saved model and thinking overrides automatically. The Pi extension's `/journal` uses Pi when `summaryBackend` is `auto` or `pi`, uses the configured backend when pinned to `claude`, `codex`, or `agy`, and also accepts `--agent`. Changing the backend or model does not rewrite existing summaries unless you pass `--force`.

## Commands

After a global install or `npm link`, use `logdig` from any directory. All commands also work as `node ./bin/logdig.js ...` from the checkout.

```text
logdig init                         configure paths, summaries, and optional Pi integration
logdig doctor                       check paths and summary backend, with no model request
logdig config                       edit settings in an interactive menu
logdig --version                    show the installed version
logdig backfill                     journal the last 3 calendar days
logdig backfill 7 --dry-run          preview seven days without changing anything
logdig backfill all --dry-run        preview every discoverable saved session
logdig backfill 7                    journal seven days
logdig backfill 7 --verbose          list every session instead of the live map
logdig backfill 7 --skip-today       journal seven complete days through yesterday
logdig backfill 7 --agent agy --model gemini-helium-medium --thinking medium
logdig backfill 7 --model default    ignore a saved model override for this run
logdig backfill 7 --thinking default ignore a saved thinking override for this run
logdig status                       show coverage for the last 3 calendar days
logdig status 7                     show coverage for seven days
logdig status 7 --skip-today        show coverage excluding work active today
logdig status all --json            output coverage for every saved session as JSON
logdig pi-install                   install the /journal extension
logdig pi-uninstall                 remove it without deleting notes or summaries
```

`--help` works before setup, including `logdig init --help`, `logdig config --help`, `logdig backfill --help`, and `logdig status --help`.

`status` is a read-only coverage check. It counts work blocks: **logged** means the expected entry is present, **stale** means a previous snapshot exists but the entry needs updating, and **new** means no previous block snapshot was found. Summaries are reported separately as reusable or needing summarization. These are block counts, not exact request counts. It selects blocks by conversation activity in your configured timezone, including overnight updates and any missing continuation prerequisites. It never calls a model or writes files; scan warnings make the command exit nonzero so incomplete coverage is clear. JSON retains `sessions` as the result array, with one row per work block and both `sessionId` and `blockId`; totals use `logged`, `stale`, `new`, and `needsSummarizing`.

New summaries may incur provider charges. Large work blocks are summarized in chunks and may need several model requests each. Backfill shows which project it is working on before the model completes. Failed sessions are reported, other sessions continue, and the command exits nonzero if anything needs attention. Fix the issue and rerun the same command; completed summaries are reused, even if a previous attempt failed to write a daily note.

Run one backfill at a time against a given journal. The extension prevents overlapping saves within one Pi process, but separate CLI/Pi processes and external note editors are not coordinated. Let an existing save or vault sync finish first.

## Inside Pi

Install the extension if you did not choose it during setup:

```sh
logdig pi-install
```

Restart Pi or run `/reload`. Then, **inside Pi**:

```text
/journal                                    journal the current session
/journal --agent agy                        journal the current session with Agy for this run
/journal --force                            rewrite the current session's saved summary
/journal backfill 1 --dry-run               preview today, including the active session
/journal backfill [--agent ...]             journal the last 3 calendar days
/journal backfill 7                         journal seven days
/journal backfill all                       journal every discoverable session
/journal help                               show available commands
```

The extension shows progress in Pi's status area, clears it when the operation ends, and tells you where the note and full summaries live. An empty session gets a next step rather than a false “saved” message.

Automatic capture is opt-in: turn it on in `logdig config` under “Timezone, automatic capture & CLIs”, set `"autoCapture": true` in the settings file, or use `PI_JOURNAL_AUTO=1`. It needs the Pi extension. It catches up recent sessions when Pi shuts down and can delay shutdown while summaries are generated. Capture failures are reported with recovery instructions.

## Models and privacy

CLI backfill uses Pi's normal startup model and existing authentication unless you configure a `provider/model` override. It runs headless requests with **tools, extensions, skills, prompt templates, project context files, and session saving disabled**. Providers supplied only by extensions are therefore not available to CLI backfill.

`/journal` uses the current Pi model, including registered providers, unless a LogDig override is set. The preview needs no available model or authentication. `doctor` checks the executable but does not validate model authentication; open Pi and run `/login` if a real save reports an authentication problem.

Choose a **thinking level** in `logdig config`, or use `--thinking` for one CLI backfill. `--agent auto|pi|claude|codex|agy` picks a summary backend for one run and leaves the saved `summaryBackend` alone. Give it a model for that agent (for example `haiku` for Claude Code, `gpt-5.4` for Codex, `gemini-helium-medium` for Agy, or `provider/model` for Pi). Supported values are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max` (each backend enforces the subset it accepts); `default` removes the LogDig override. Saved settings use `thinkingLevel`, and `PI_JOURNAL_THINKING` overrides it. This applies to intermediate timeline extraction and final summaries, including `/journal` and automatic capture. Support and effort mapping depend on the model and backend, so `max` is not necessarily a distinct supported tier on every model.

More thinking can help separate proposals, failed attempts, and verified outcomes, but can increase latency and token cost. Explicitly enabled thinking allows CLI requests up to 30 minutes each, rather than the usual five; providers may impose their own timeouts. With no LogDig override, CLI backfill keeps Pi's startup thinking policy, while `/journal` keeps its existing provider-default behavior and does **not** inherit the active session's thinking level. Select an explicit level for consistent control in both paths. A new thinking level applies to missing summaries. To rewrite saved summaries at that level, add `--force` for the days you choose, and preview first.

Selected user prompts, assistant conclusions, tool actions, test results, and error excerpts are sent to the chosen model after common credential redaction. System prompts, hidden reasoning, and image payloads are excluded. **Redaction is not a comprehensive secret scanner.** Review your provider's data handling before processing sensitive sessions or enabling automatic capture. Summaries can also contain private project details, so treat your cache and vault accordingly.

Model summaries are aids to memory, not proof of completed work. Keep your saved sessions as the source of truth.

## Settings and troubleshooting

Settings contain paths and preferences, never provider credentials:

- Linux: `$XDG_CONFIG_HOME/logdig/settings.json`, or `~/.config/logdig/settings.json`
- macOS: `~/Library/Application Support/LogDig/settings.json`
- Windows: `%APPDATA%\LogDig\settings.json`

### Change one setting

Run `logdig config` in a terminal to open a menu of settings, each with its current value. Move with the arrow keys and press Enter to change one; long model lists filter as you type. Invalid input re-asks only that field. Each valid change saves immediately and returns to the menu. Choose Done or press Escape to exit; completed saves are kept.

Choose the default option to clear a model or thinking override, and `none` to clear the anchor heading. Active environment overrides are labeled next to their saved preferences and are never copied into the settings file. Changing a preference does not defeat its environment override. Configuration never requests summaries, writes notes, or creates note/cache folders. Run `init` first if those folders have not been configured.

When input or output is redirected, `config` stays read-only and shows effective settings as formatted JSON with the settings path and override names. For example: `logdig config > settings-report.txt`.

### Journal preferences

`dailyHeader` selects the section for project entries (default `# Projects`). The optional `dailyHeaderAnchor` selects where to create that section:

```json
{
  "dailyHeader": "# Projects",
  "dailyHeaderAnchor": "# Log"
}
```

This inserts a new Projects section after the entire Log section, including its subheadings, and before the next same-level or higher-level heading. Use the same heading level for both settings to keep the sections as siblings. The anchor must be one Markdown heading, including its `#` level, and matches the first occurrence outside frontmatter and fenced code. The default is `""` (blank): append at the end of the note. A missing anchor also falls back to the end. Existing Projects sections stay where they are; this setting does not relocate them or regenerate summaries. Run `config` to edit the anchor or choose `none` to clear it. `PI_JOURNAL_DAILY_HEADER_ANCHOR` overrides the saved setting, including an empty value to clear it.

Backfill and automatic capture process up to **four independent sessions concurrently** by default. Set `concurrency` in the settings file or choose “Timezone, automatic capture & CLIs” in `logdig config`. It must be a positive integer; use `1` for sequential processing or to reduce provider rate-limit pressure. Work blocks and extraction requests within each session remain sequential to preserve continuation links. Shared daily-note updates are serialized to avoid overwriting entries. In interactive terminals, `backfill` draws a live map instead of a list: one square per work period, in one row per day. Every square is laid out empty (`□`) before the first model request, then filled (`■`) in its project's color as the period finishes. Blinking squares are being worked on, and the rows below the map name each project with its elapsed time. The seven projects with the most work periods in the run get their own color, fixed for that run, and the rest share grey. A red `✗` marks a failed period. The count beside each day becomes a check mark once every period is saved. Ranges with too many days for the terminal are grouped by week or month; when that does not fit either, the map follows the first unfinished day. The finished map stays in the scrollback with a project key, and an interrupted run leaves its unfilled squares visible. `LOGDIG_ICONS=0` uses `.`, `o`, `#`, and `x` instead of squares, and `NO_COLOR` disables color.

Use `backfill --verbose` for one result row per work period instead of the map. CLI result rows appear in session order even when parallel sessions finish out of order. Session numbers are zero-padded to match the total, for example `[01/65]`, followed by the date, a fixed-width status column, project, and short session ID. Each work period has one final result row; resumed sessions can have multiple dated rows with the same session number. With `--verbose`, a bounded live panel below the permanent results separates active sessions from finished results. Its progress line shows completed, active, and queued (not yet started) session counts. Active rows show the elapsed time in their current stage (`CHECKING` or `SUMMARIZING`), refreshed every second even while the model is silent. Finished sessions no longer occupy active rows. Instead, a message such as “20 finished sessions waiting to print after #021” identifies the earlier session holding up result display; completed counts include these unprinted results. Short terminals show fewer active rows and indicate how many are not shown. The panel redraws in place and clears when the run finishes. A slow earlier session can delay printing later result rows, but other sessions keep processing and picking up queued work. Redirected output and `TERM=dumb` use plain `Active` and `Finished` log lines instead of cursor controls. Dry-run output stays static. Blocks outside the selected range that are needed for continuation links are marked `prerequisite`. The final checked count distinguishes work blocks from sessions. Status reports retain chronological session order. Changing concurrency does not invalidate cached summaries. Avoid running separate LogDig commands against the same notes at the same time; the write queue is local to one run.

Set `LOGDIG_CONFIG_PATH` to choose another settings file. Existing `PI_JOURNAL_*` environment variables remain supported and override saved values. Setup, `config`, and `doctor` name active overrides so you can see why a saved preference is not taking effect.

- **No saved history found:** create a saved Pi session, or choose your history folder under “History sources” in `logdig config`. This is especially useful with a custom Pi session directory.
- **Notes went to the wrong folder:** run `config`, check environment overrides, and edit the daily-notes folder rather than the vault root.
- **Pi cannot start:** run `doctor`, then use `config` to set the executable path.
- **A summary or note failed:** read the error, fix the path, permissions, authentication, or provider issue, and rerun. Successful cached work is kept.
- **Want to stop automatic capture:** turn it off in `logdig config`, set `"autoCapture": false` in the settings file, or `PI_JOURNAL_AUTO=0`.

## Development

```sh
pnpm install --frozen-lockfile
pnpm test
npm link
```

Tests use temporary directories and local fake model responses, including CLI subprocess tests and a packed, globally installed CLI smoke test. They do not use your Pi credentials, call a provider, or write to your actual vault. The package test installs only into a temporary prefix, not your real global npm directory.

`release-it` is a development dependency only. Version 20 supports the same Node.js minimum as LogDig. The `undici` override keeps its pinned HTTP dependency on a patched 7.x version until release-it updates that dependency. Published installations have two small runtime dependencies: `@clack/prompts` for the interactive menus and `fast-string-width` for aligning terminal output.

## Releases

Releases are interactive and run from a clean, committed `main` checkout with its upstream configured. You need npm publishing access and permission to push to `origin`. No GitHub API token is needed; this workflow creates Git tags, not GitHub release pages.

Choose a patch or minor release from the currently published version:

```sh
pnpm login
pnpm install --frozen-lockfile
pnpm release:dry-run patch
pnpm release patch
```

The dry run runs tests and checks the pnpm login and Git access, but does not bump versions, commit, tag, push, or publish. The real command runs tests, updates `package.json`, publishes to npm with pnpm, creates a release commit and `vX.Y.Z` tag, and pushes the commit/tag. Follow pnpm's authentication or two-factor prompts if requested. Future releases can use `pnpm release patch` or choose the version interactively with `pnpm release`. Publishing uses the `pnpm login` credentials; `npm login` stores its token separately and does not apply. Leave `publishConfig.registry` unset, because release-it passes it to pnpm in a form pnpm rejects.

`prepublishOnly` also runs the tests before a direct `pnpm publish`. Use `pnpm pack --dry-run` to inspect the published files: CLI, source, README, quickstart, full reference, manifest, and license only. Launch-media tooling and assets are not published.

After a release, update a global installation with `npm install -g logdig@latest`. Uninstall with `npm uninstall -g logdig`; this does not remove settings or notes. If you installed the Pi extension, run `logdig pi-uninstall` before uninstalling the CLI.

## License

[MIT](../LICENSE).
