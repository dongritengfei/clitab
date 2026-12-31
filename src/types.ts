/**
 * Turn state reported via the OSC 7777 hook protocol. `kind` discriminates;
 * all timestamps are epoch milliseconds from the backend's clock. Mirrors
 * `TabStatus` in `src-tauri/src/status.rs`.
 */
export type TabStatus =
  /** `auto`: a turn Claude Code started by itself (auto-submitted queue head
   *  after a stop, hook not re-fired) — modeled by the backend. The renderer
   *  must not add a timeline row; it flips the queued prompt's existing row.
   *  `system`: the prompt was authored by Claude Code, not the user (an
   *  injected background-task notification). The turn is real — timer and
   *  duration apply — but it never gets a timeline row, and its
   *  auto-submission flips no queued row (there is none). */
  | { kind: 'thinking'; since: number; msg: string | null; auto: boolean; system: boolean }
  | { kind: 'tool'; name: string; since: number }
  | { kind: 'done'; duration: number | null; at: number };

/** A Notification-hook message awaiting the user. Mirrors `Notice` in Rust. */
export interface TabNotice {
  msg: string | null;
  at: number;
}

/** The user's answer to an in-terminal question. Mirrors `Answer` in Rust. */
export interface TabAnswer {
  msg: string;
  at: number;
}

/** A historical timeline row from a session transcript. Mirrors
 *  `HistoryPrompt` in `src-tauri/src/history.rs`. */
export interface HistoryPrompt {
  /** Epoch ms from the transcript's own record timestamp. */
  at: number;
  msg: string;
  /** The user's submitted prompt, or their AskUserQuestion answer (same
   *  text shape the live answer hook produces). */
  kind: 'prompt' | 'answer';
}

/** What `session_history` returns. Mirrors `SessionHistory` in Rust. */
export interface SessionHistory {
  /** The binding's session id; empty when the tab has no binding. */
  sid: string;
  prompts: HistoryPrompt[];
}

/** A tab as the renderer holds it: the backend's `TabResponse` plus the
 *  renderer-only flash flag. Contract changes stay in one place. */
export interface Tab extends TabResponse {
  /** Renderer-only: the tab is asking for attention. */
  flashing: boolean;
}

/** Shape returned by the `create_tab` / `list_tabs` commands. */
export interface TabResponse {
  id: string;
  title: string;
  cwd: string;
  hasClaudeTitle: boolean;
  /** Hook-protocol turn state; null until this tab's session speaks it. */
  status: TabStatus | null;
  /** Notification awaiting the user; null once acknowledged. */
  notice: TabNotice | null;
  waiting: boolean;
  /** Backend-owned: this tab was the looked-at one when the payload was
   *  built (restore focuses it; backend-created tabs always set it). */
  isActive: boolean;
  /** Restored tab whose `--resume` has not been issued yet: the renderer
   *  triggers it on first activation. */
  pendingResume: boolean;
  /** Restored tab with a live resume path: its session transcript's history
   *  loads on first focus. */
  restoredSession: boolean;
}

export interface PtyOutputPayload {
  tab_id: string;
  /** Raw PTY bytes, base64 encoded (Tauri event payloads are JSON). */
  data: string;
  /**
   * Absolute stream position of `data`'s first byte. Compared against an
   * attach's `replayEnd` so a re-attach drops bytes the replay already covered.
   */
  seq: number;
}

export interface TabTitlePayload {
  tab_id: string;
  title: string;
  /** True when a program (not the shell prompt) set the title. */
  program_title: boolean;
}

/** Shape returned by the `attach_stream` command. */
export interface AttachStreamResponse {
  /** Replay ring contents, base64 encoded, oldest byte first. */
  data: string;
  /** Stream position the replay ends at; live chunks at or past it are new. */
  replayEnd: number;
}

export interface TabCwdPayload {
  tab_id: string;
  cwd: string;
}

export interface TabFlashPayload {
  tab_id: string;
}

/**
 * Emitted when Claude's turn ends (OSC 9 `claude-done`): the program title
 * is cleared and the tab reverts to its cwd title.
 */
export interface PromptReadyPayload {
  tab_id: string;
}

/** Emitted when a tab's session binding genuinely changes (first prompt of
 *  a session, a manual `--resume <sid>` launch, or an in-TUI `/resume`):
 *  the cue to load that session's transcript history. */
export interface SessionBoundPayload {
  tab_id: string;
  sid: string;
}

/** Full replacement state for one tab's protocol fields. */
export interface TabStatusPayload {
  tab_id: string;
  status: TabStatus | null;
  notice: TabNotice | null;
  answer: TabAnswer | null;
}

export interface TabExitPayload {
  tab_id: string;
  code: number;
}

/** Emitted by the native menu when a tab accelerator is pressed. */
export interface MenuShortcutPayload {
  id: string;
}

export interface TabWaitingPayload {
  tab_id: string;
  waiting: boolean;
}

/** Emitted when the user clicks a "Waiting for input" notification. */
export interface FocusTabPayload {
  tab_id: string;
}

/** Latest-release verdict from `check_for_update`. Mirrors `UpdateInfo` in
 *  `src-tauri/src/update.rs`. */
export interface UpdateInfo {
  available: boolean;
  currentVersion: string;
  latestVersion: string;
  releaseUrl: string;
  /** Direct DMG URL for this architecture; null means use `releaseUrl`. */
  downloadUrl: string | null;
  assetName: string | null;
  assetSize: number | null;
}

/** Progress of an in-flight installer download (`update-download-progress`). */
export interface UpdateProgressPayload {
  downloaded: number;
  total: number | null;
  done: boolean;
}

/** One hook event that does not match clitab's expected config. Mirrors
 *  `HookIssue` in `src-tauri/src/hooks.rs`. */
export interface HookIssue {
  event: string;
  /** `missing` | `outdated` | `duplicate` | `matcher` | `invalid` */
  kind: string;
  detail?: string | null;
}

/** Startup hook-config verdict for one agent. Mirrors `AgentHookStatus` in
 *  `src-tauri/src/hooks.rs`. */
export interface AgentHookStatus {
  agent: 'claude' | 'qoder';
  label: string;
  settingsPath: string;
  ok: boolean;
  issues: HookIssue[];
  /** Copy-paste prompt that tells the agent how to update its own hooks. */
  prompt: string;
}

/** Result of `check_hooks`. Mirrors `HookReport` in `src-tauri/src/hooks.rs`. */
export interface HookCheckReport {
  agents: AgentHookStatus[];
}

/**
 * Prefix of the error a command returns when the tab it names no longer
 * exists. Mirrors `TAB_GONE` in `src-tauri/src/lib.rs`.
 */
export const TAB_GONE = 'clitab:tab-gone:';
