# Agent hooks ↔ clitab integration

clitab understands a private OSC protocol (**OSC 7777**) that agent CLI hooks
use to turn each tab into a small dashboard: the tool currently running with a
live timer, the last turn's duration, and notification messages waiting for
you. The same hooks also drive the attention flash. Supported agents:

- **Claude Code** — hooks live in `~/.claude/settings.json`.
- **Qoder CLI** — hooks live in `~/.qoder/settings.json` (verified with
  `qodercli` 1.1.65). Its hook system mirrors Claude Code's: same event
  names, same JSON config shape, same stdin fields (`prompt` / `tool_name` /
  `tool_response` / `message`), same `bash -c` execution — and a hook's
  `$PPID` is the `qodercli` process itself, so the tty transport below works
  unchanged.

Other terminals (iTerm2, Terminal.app) silently ignore these sequences, so the
config is safe to keep in your global settings.

**This file is the developer-facing protocol reference.** The copy-paste
installation prompts (both agents) and the user-facing troubleshooting live on
the wiki:
[Agent Setup](https://github.com/dongritengfei/clitab/wiki/Agent-Setup) ·
[Troubleshooting](https://github.com/dongritengfei/clitab/wiki/Troubleshooting).
When a hook command changes, update the wiki's `Agent-Setup.md` and
`Agent-Setup.zh.md` — the two JSON blocks must stay byte-identical.

## Startup hook check

At launch clitab checks each installed agent's settings file (an agent is
checked when its `~/.claude` or `~/.qoder` directory exists) against the
expected OSC 7777 commands in `src-tauri/src/hooks.rs`. If any of the five
events is missing, outdated, duplicated or has a drifted matcher, a modal
lists the offending events and offers a ready-to-paste update prompt with a
Copy button. Dismissing lasts for the current launch. When the protocol
changes, update the expected commands in `hooks.rs` together with the wiki
prompts.

## How it works

- Each hook `printf`s one JSON payload wrapped in `ESC ] 7777 ; … ESC \` to
  **the tty device the agent CLI itself is running on**: hooks are spawned
  without a controlling terminal (`/dev/tty` fails) and their stdout is
  captured by the agent, so the only reliable transport is the parent's tty,
  found with `ps -o tty= -p $PPID` and written as `/dev/$t`. For both Claude
  Code and Qoder CLI, `$PPID` is the agent process itself.
- That tty *is* the clitab tab, so events reach the right tab without any
  tab id — and if the agent runs detached (no tty), the guard clause makes the
  hook a silent no-op.
- Events: `{"e":"prompt","msg":"…","sid":"…","tp":"…","a":"claude"}` turn
  start, with the submitted prompt for the timeline (msg omitted without jq)
  and the session binding session restore runs on (`sid` = session id,
  `tp` = transcript path, `a` = agent kind, `"claude"` or `"qoder"`; all three
  are omitted without jq or with an old hook install — restore then degrades
  to plain-shell tabs) · `{"e":"tool","tool":"Bash"}` running
  a tool · `{"e":"answer","msg":"…"}` the user's choice in an AskUserQuestion
  dialog (PostToolUse, other tools emit nothing) · `{"e":"stop"}` turn end
  (clitab computes the duration) · `{"e":"notify","msg":"…"}` needs attention —
  flashes the tab and shows the message until you switch to it or type into
  it (answering the dialog is typing — no hook fires at that moment).
- [jq](https://jqlang.github.io/jq/) powers tool names, notification text,
  submitted-prompt text, recorded answers and the session binding
  (`sid`/`tp`/`a`) that session restore needs. Without jq everything degrades
  gracefully — turn start/stop and flashing still work, only the detail text
  is missing and restored tabs come back as plain shells.
- Every command ends in `; true`: a failing hook must never block the agent.
  Missing jq produces an empty payload, which clitab ignores.

## Session restore

clitab snapshots its tab list (`tab-snapshot.json` in the app config dir,
written on every snapshot-relevant change — a crash loses nothing) and
recreates it at the next launch: same tabs, order, titles and working
directories. A tab whose agent CLI was still running when the snapshot was
taken comes back with its session resumed — `<agent> --resume <sid>` is
injected into the tab's ordinary shell, which keeps shell integration (cwd
reporting, title revert) working and appends to the same transcript (no
`--fork-session`). A session the user exited is **never** resumed: the shell
integration's `claude-done` clears liveness, so the snapshot records
`agent_running=false` and the tab comes back as its plain shell. For an alive
tab whose snapshot has no session binding (its session predates the binding
hooks), restore may recover a transcript only when it was created around the
recorded launch timestamp — an older closed session in the same cwd is never
picked. Snapshots without a launch timestamp fall back to relaunching the
plain `<agent>` rather than guessing. Launch flags such as `--yolo` are
captured by the shell integration's strict launch signal (preexec reports
the shell-expanded argv) and replayed, shell-quoted, on both the `--resume`
and the plain relaunch.

- The binding (`sid`/`tp`/`a`) rides the UserPromptSubmit payload and
  refreshes on every prompt; only the *latest* session per tab is recorded.
  A fresh agent launch (launch signal without `--resume`) clears the previous
  binding, so an exited session's sid cannot leak into the next launch.
  Agent liveness comes from existing signals: any hook event ⇒ running,
  the shell integration's strict launch signal (OSC 9 `<agent>-start`,
  preexec-matched on the agent binary itself) ⇒ running, with the agent
  kind recorded for the plain relaunch; shell-integration `claude-done`
  (OSC 9) ⇒ exited. `--resume` itself fires no hook, so clitab marks a
  resumed tab alive on injection.
- Only the previously-active tab resumes at startup; the others resume on
  first activation.
- After a resume, the timeline prepends the session's historical rows, parsed
  from the transcript JSONL: real user prompts (plain-string content, and
  text(+image) block arrays — Qoder's `humanInput.text` wins when present)
  plus the user's AskUserQuestion answers (the tool_result wrapper string,
  stripped to the same text the live answer hook produces). Non-sidechain
  `type:"user"` records only; injected wrappers (`<task-notification>`, …),
  meta records, compaction summaries and `[Request interrupted by user …]`
  markers are excluded. History loads on **every** resume path, not just
  restored tabs: a manual `<agent> --resume <sid>` launch binds the session
  from the shell integration's launch args, and any genuine binding change
  (first prompt of a session, in-TUI `/resume` picked up at the next prompt)
  emits `session-bound`, which triggers the load. Each session's rows load
  once per tab; rows a live event already represents are not doubled. These
  **History** rows stay clickable: the resumed TUI repaints its transcript,
  so clicking one locates the entry in the terminal buffer and jumps to it
  (no-op when the text is no longer in the buffer).
- Degradation is silent at every step: hooks not (re)installed or missing jq
  ⇒ no binding ⇒ tabs still restore, recovering only a transcript created
  around the recorded launch timestamp when one exists, else relaunching the
  plain agent; an exited session (`agent_running=false`) is never recovered
  or resumed; deleted transcript ⇒ the plain agent is relaunched instead of
  the exact session; with neither a binding nor a launch signal the resume is
  cancelled and a kept program title reverts to the cwd. The `sid`
  is charset-checked (`[A-Za-z0-9-]`) at decode time because it is
  interpolated into a shell command line.

## Qoder CLI notes

- Hook firing, stdin field names and `$PPID` = `qodercli` were verified live
  on 1.1.65; Qoder's `Notification` payload carries the same `message` field
  plus a `notification_type` (the Qoder install prompt's matcher admits only
  the types that mean "waiting for you": `permission_prompt` / `idle_prompt` /
  `elicitation_dialog`).
- Qoder's `AskUserQuestion` tool wraps answers in the same text as Claude
  Code ("Your questions have been answered: … You can now continue with these
  answers in mind"), so the answer jq works unchanged.
- Qoder-specific events (`StopFailure`, `PermissionRequest`, `SessionStart`,
  `SubagentStop`, …) are deliberately not wired up. A turn that dies on an
  agent error is backstopped by clitab's idle reconcile, same as an
  interrupted Claude turn.
- **Mid-turn prompts never reach the timeline.** Verified live on 1.1.65:
  Qoder shows a prompt typed while a turn runs as `Queued (press ↑ to edit)`,
  but it fires no `UserPromptSubmit` for it — not at queue time, not later.
  The text is injected into the *running* turn's context and answered within
  the same turn, instead of being auto-submitted as a new turn after the stop
  (Claude Code fires the hook at queue time, which is what clitab's queued
  timeline row and the dashboard's prompt-queue modeling key on). With no
  hook event there is nothing to model — a protocol limitation, not a
  misconfiguration.
- The shell-integration title revert recognizes `qoder*` commands alongside
  `claude*`; the `claude-done` OSC 9 event name is protocol-internal and
  fires for both agents. The launch signal normalizes `qodercli` to the
  protocol name `qoder` (`qoder-start`), which is also what the plain
  relaunch injects.

## Legacy notes

- The shell-integration `OSC 9;claude-done` title revert is unaffected and
  keeps working.
- The old `Notification` hook running `printf '\a'` (BEL flash) wrote to
  stdout — current Claude Code versions capture hook stdout instead of
  passing it to the terminal, so that setup is likely inert. The current
  `Notification` hook replaces it.
