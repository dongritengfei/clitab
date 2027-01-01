# clitab

[中文 README](README.zh-CN.md) · 📖 [User Manual (Wiki)](https://github.com/dongritengfei/clitab/wiki)

A tabbed terminal built for agent CLI sessions (Claude Code, Qoder CLI):
every tab is a real PTY running your shell, named after its working directory
— or after the session, once the agent gives it a title. Tabs flash when a
session needs your attention, so a row of parallel agents stays glanceable.

![clitab demo: parallel Claude Code sessions at a glance, a new session lighting up, jumping to it, and switching between tabs](docs/screenshots/demo.gif)

Built with [Tauri 2](https://tauri.app) (Rust + portable-pty) and
[xterm.js](https://xtermjs.org).

## Features

- **Real PTY tabs** named after their working directory — or after the agent
  session (Claude Code, Qoder CLI) running in them. `⌘T` new tab, `⌘W` close,
  drag to reorder.
- **Live agent status in the tab list** — see at a glance which session is
  working: each tab carries a live turn timer while its agent runs.
- **Jump to what needs you** — `⌘J` (next tab waiting for input); flashing
  tabs, a Dock badge and macOS notifications point the way.
- **Fast switching** — `⌘1–9` go straight to a tab; `⌃Tab` / `⌃⇧Tab`
  cycle forward and backward from anywhere, wrapping at the ends.
- **Tab dashboard** — live tool timer, last turn's duration and waiting
  notices, via the optional agent hooks.
- **Session timeline** — a clickable log of every prompt you submitted and
  every answer you picked; clicking an entry scrolls the terminal back to
  that point. It even spans agent sessions within a tab.
- **Session restore** — relaunch to the tabs you left behind: same order,
  same names, and the agent session you were in resumes where it stopped
  (the active tab automatically, the others on first click); a session you
  exited stays closed, an agent you had launched but never prompted comes
  back as a fresh launch, and launch flags such as `--yolo` are replayed too. Resumed sessions show their full
  earlier history — prompts and AskUserQuestion answers — as **History** rows
  in the timeline, on every resume path (restored tabs, a manual
  `--resume <sid>`, or `/resume` inside the agent); clicking one jumps to
  that entry in the resumed terminal.
- **Read history while agents run** — scroll away from the bottom and the
  view stays where you stopped while output keeps streaming below; a
  `New output ↓` pill appears when new output arrives — click it, or scroll
  back to the bottom, to follow live output again. Submitting a prompt or
  interrupting jumps back to the tail automatically.
- **Pinned input strip** — scroll up to read and the terminal's bottom rows
  stay on screen as a live, typeable mirror: answer long agent questions
  without losing your place. `⌘⇧B` moves the caret in and out; Tab
  completion, multi-line input (`Shift+Enter`) and IME work as usual.
- **Paste files and images as paths** — `⌘V` in the terminal turns
  Finder-copied files and folders into shell-escaped absolute paths, and
  saves clipboard images (screenshots, copied web images) as PNGs in the app
  cache before pasting their absolute paths. Multiple items paste as one
  space-separated line; plain text is pasted unchanged.
- **Open from Finder** — Services → "New clitab Tab Here".
- **Resizable layout and font zoom** — drag the dividers between the three
  columns (double-click to reset); `⌘=` / `⌘-` / `⌘0` zoom the terminal text.
  Resizing keeps your current reading position — even in repainting TUIs
  such as Qoder CLI, without jumping to the top first.
- **TUI-aware copy** — selecting across a hard-wrapped agent paragraph puts
  the logical line back together instead of adding a newline per visual row;
  real line breaks, lists and blank lines are preserved.
- **Clickable links** — hold `⌘` while hovering a link to underline it and
  click to open: `http(s)` URLs open in your browser; absolute, `~/` and
  relative file paths (with optional `:line[:col]`) open in the default app.
  Relative paths and bare filenames are resolved against the tab's current
  working directory and only become links when the file exists. Links stay
  clickable across soft-wrapped and hard-wrapped rows.
- **Check for updates** — clitab checks GitHub Releases at launch; when a
  newer version is available, an update button appears in the top-right
  corner. One click downloads the matching DMG with a progress indicator and
  opens the installer (drag clitab into Applications to finish). The app
  menu's **Check for Updates…** runs the check on demand and reports when
  you are already up to date.
- **Terminal search** `⌘F`, scroll to top/bottom `⌘↑` / `⌘↓`,
  desktop-grade shortcuts, 5000-line scrollback.

## Install (macOS)

Download the `.dmg` for your chip from [Releases](../../releases) —
`aarch64` for Apple Silicon (M1–M4), `x64` for Intel — and drag **clitab**
into Applications. Release builds are ad-hoc signed but **not notarized**, so
a fresh download trips macOS Gatekeeper twice;
[Getting Started](https://github.com/dongritengfei/clitab/wiki/Getting-Started)
walks through both one-time **Open Anyway** clicks.

## Agent integration

Run `claude` or `qodercli` in any tab like you would in a normal terminal —
clitab picks up the session title and flashes for attention with zero config.
The dashboard, timeline, notifications and waiting queue are powered by agent
hooks:
[Agent Setup](https://github.com/dongritengfei/clitab/wiki/Agent-Setup)
carries a copy-paste setup prompt for each agent (Claude Code and Qoder CLI).
[AGENT_HOOKS.md](AGENT_HOOKS.md) is the developer-facing protocol reference.

## Documentation

[Getting Started](https://github.com/dongritengfei/clitab/wiki/Getting-Started) ·
[Everyday Use](https://github.com/dongritengfei/clitab/wiki/Everyday-Use) ·
[Agent Setup](https://github.com/dongritengfei/clitab/wiki/Agent-Setup) ·
[Agent Features](https://github.com/dongritengfei/clitab/wiki/Agent-Features) ·
[Shortcuts](https://github.com/dongritengfei/clitab/wiki/Shortcuts) ·
[Troubleshooting](https://github.com/dongritengfei/clitab/wiki/Troubleshooting)

## Development

```bash
npm install
npm run tauri dev     # vite + tauri dev build
npm run dev:log       # the same, tee'd to /tmp/clitab-dev.log for reporting
npm run tauri build   # release bundle
```

Checks and tests:

```bash
npm run typecheck   # tsc --noEmit
npm run build       # typecheck + vite build
npm test            # cargo test --lib: OSC parser, registry, shell
                    # integration, replay ring, menu ids
```

## License

MIT — see [LICENSE](LICENSE).
