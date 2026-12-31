//! The authoritative list of tabs and their metadata.
//!
//! The PTY reader threads need to keep titles/cwd in sync, so this lives
//! behind its own lock instead of being buried inside `TabManager`: a session
//! only ever touches the registry, never the session map. That keeps lock
//! ordering trivial (session map and registry are never held at the same time)
//! and means `list_tabs` survives a webview reload with the right titles.

use super::lock;
use crate::restore::{Snapshot, SnapshotTab};
use crate::status::{is_injected_prompt, AgentKind, Answer, Notice, SessionBinding, TabStatus};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::Mutex;

/// PTY silence that marks a "running" turn as stale. An Esc interrupt fires no
/// Stop hook (verified against a live PTY capture), so afterwards the record
/// still looks mid-turn while Claude actually sits at an idle prompt. A live
/// turn repaints its spinner several times a second, so its output gaps stay
/// far below this; a prompt arriving after this much silence starts a fresh
/// turn and drops the stale queue.
const IDLE_GAP_MS: u64 = 3000;

/// A Stop echoing the previous one within this window is the same hook firing
/// from two settings levels, not a turn that ended — ignore it, or it would
/// consume the auto-started turn and pop the queue a second time. A real turn
/// cannot begin and end this fast (even a trivial queued answer needs an API
/// round trip, observed ≥ ~600 ms).
const DUPLICATE_STOP_MS: u64 = 500;

#[derive(Debug, Clone)]
pub struct TabRecord {
    pub id: String,
    pub title: String,
    pub cwd: String,
    /// True when the title was set by a program (e.g. Claude Code) rather than
    /// derived from the working directory.
    pub has_program_title: bool,
    /// True while the tab is waiting for user input — the triage queue.
    /// Set at every `tab-flash` trigger; cleared only when the user types
    /// into the tab (`pty_input`). Switching tabs does NOT clear it.
    pub waiting: bool,
    /// Turn state reported via the OSC 7777 hook protocol; `None` until the
    /// tab's session first speaks it (plain shell tabs never do).
    pub status: Option<TabStatus>,
    /// A Notification-hook message awaiting the user; orthogonal to `status`.
    pub notice: Option<Notice>,
    /// The user's latest answer to an in-terminal question; a point-in-time
    /// record (see `status::Answer`), never cleared.
    pub answer: Option<Answer>,
    /// Epoch ms of the current turn's start, consumed by `end_turn`.
    pub turn_start: Option<u64>,
    /// Prompts submitted while a turn was in flight, oldest first. Claude
    /// Code auto-submits the head at the stop without re-firing the hook, so
    /// `end_turn` pops it and the caller models the submission
    /// (`begin_auto_turn`).
    pub prompt_queue: VecDeque<Option<String>>,
    /// Epoch ms of the last accepted `end_turn`; anchors the duplicate-stop
    /// burst guard.
    pub last_stop_ms: Option<u64>,
    /// The agent session this tab last talked to. Every prompt hook carrying
    /// a binding refreshes it; only the *latest* session per tab is recorded
    /// (spec D7).
    pub session: Option<SessionBinding>,
    /// True while the agent CLI is believed to be running: any hook event
    /// sets it, shell-integration `claude-done` (PromptReady) clears it
    /// (spec D3). Snapshotted — it decides whether restore offers a resume.
    pub agent_running: bool,
    /// The agent binary the shell integration last saw launched in this tab
    /// (OSC 9 `<agent>-start`, strict first-word match). Recorded with no
    /// hook binding in sight — restore relaunches the plain binary when the
    /// binding/transcript path is unavailable.
    pub last_agent: Option<AgentKind>,
    /// Launch arguments captured with `last_agent` (e.g. `--yolo`), replayed
    /// on restore alongside the resume / relaunch line. Cleared on the next
    /// agent launch.
    pub last_agent_args: Vec<String>,
    /// Epoch ms of the launch/resume that started the current agent run.
    /// Unbound-tab recovery only accepts a transcript created around this
    /// time, so an older closed session is never resumed; cleared when the
    /// agent exits.
    pub agent_started_at: Option<u64>,
    /// Restored tab whose resume has not been issued yet. Set at restore for
    /// resumable tabs; cleared by `begin_resume` / `cancel_resume`.
    pub resume_pending: bool,
    /// This tab exists because of a restore AND its resume path is live:
    /// drives the renderer's lazy history load. Stays true through
    /// `begin_resume` (the startup auto-resume clears only `resume_pending`,
    /// and the renderer still owes the history load); cleared by
    /// `cancel_resume`.
    pub restored_session: bool,
}

#[derive(Debug, Default)]
pub struct Registry {
    tabs: Mutex<Vec<TabRecord>>,
    /// The tab the user is looking at; `None` until the first activation.
    /// Snapshotted so the next launch focuses the same tab.
    active: Mutex<Option<String>>,
    /// Directory holding `tab-snapshot.json` (the app config dir). `None` in
    /// unit tests and when the config dir is unavailable — persistence then
    /// silently no-ops, exactly like `last_cwd.rs`.
    persist_dir: Option<PathBuf>,
    /// Serializes snapshot capture with the write+rename. Without it two
    /// persisting threads can snapshot different states and rename out of
    /// order, leaving an older snapshot (a lost session binding or pending
    /// resume) as the final file.
    persist_lock: Mutex<()>,
}

/// What a Stop hook means for the caller (session.rs): `Idle` is the cue to
/// flash and enter the waiting queue; `AutoSubmit` carries the queued prompt
/// Claude Code is submitting right now (text is None when the hook had no jq
/// to extract it) — no flash, the caller models the turn via
/// `begin_auto_turn`; `Ignored` (duplicate, unknown tab) changes nothing.
#[derive(Debug, PartialEq, Eq)]
pub enum StopOutcome {
    Ignored,
    Idle,
    AutoSubmit(Option<String>),
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl Registry {
    pub fn new() -> Self {
        Self::default()
    }

    /// A registry that persists the tab snapshot to `dir` on every
    /// snapshot-relevant change (spec Q6: continuously, not only at quit —
    /// a crash must leave the same state a graceful quit would).
    pub fn with_persist_dir(dir: PathBuf) -> Self {
        Self { persist_dir: Some(dir), ..Self::default() }
    }

    /// Register a fresh tab whose title starts out as its working directory.
    pub fn insert(&self, id: String, cwd: String) -> TabRecord {
        let record = TabRecord {
            id: id.clone(),
            title: cwd.clone(),
            cwd,
            has_program_title: false,
            waiting: false,
            status: None,
            notice: None,
            answer: None,
            turn_start: None,
            prompt_queue: VecDeque::new(),
            last_stop_ms: None,
            session: None,
            agent_running: false,
            last_agent: None,
            last_agent_args: Vec::new(),
            agent_started_at: None,
            resume_pending: false,
            restored_session: false,
        };
        lock(&self.tabs).push(record.clone());
        self.persist();
        record
    }

    /// Register a pre-built record (restore path: title and flags come from
    /// the snapshot, not from the cwd defaults).
    pub fn insert_record(&self, record: TabRecord) -> TabRecord {
        lock(&self.tabs).push(record.clone());
        self.persist();
        record
    }

    pub fn remove(&self, id: &str) -> bool {
        // Successor rule matches the renderer's `abandonTab`: the neighbor at
        // the closed index takes over (next tab slides into place; at the end
        // of the list, the new last one). Computed in its own scope — the
        // tabs lock is released before `active` is touched (lock rule).
        let successor = {
            let mut tabs = lock(&self.tabs);
            let Some(index) = tabs.iter().position(|t| t.id == id) else {
                return false;
            };
            tabs.remove(index);
            tabs.get(index.min(tabs.len().saturating_sub(1))).map(|t| t.id.clone())
        };
        {
            let mut active = lock(&self.active);
            if active.as_deref() == Some(id) {
                *active = successor;
            }
        }
        self.persist();
        true
    }

    /// Move a tab to `to_index` (remove-then-insert, index clamped to the
    /// list); false when the tab is unknown. The renderer performs the same
    /// array move locally while dragging, so both sides converge on one order
    /// and a webview reload restores it via `list`.
    pub fn reorder(&self, id: &str, to_index: usize) -> bool {
        let mut tabs = lock(&self.tabs);
        let Some(from) = tabs.iter().position(|t| t.id == id) else {
            return false;
        };
        let record = tabs.remove(from);
        let target = to_index.min(tabs.len());
        tabs.insert(target, record);
        drop(tabs); // persist() re-locks tabs — release first (lock rule)
        self.persist();
        true
    }

    /// Current metadata for `id`, as the reader threads last left it.
    pub fn get(&self, id: &str) -> Option<TabRecord> {
        lock(&self.tabs).iter().find(|t| t.id == id).cloned()
    }

    /// Apply a change-gated mutation to one tab: lock, find, run `f` (which
    /// returns whether anything changed), and persist only on a real change.
    /// Every snapshot-relevant tab mutator funnels through here so the
    /// lock-then-persist rule lives in one place.
    fn mutate(&self, id: &str, f: impl FnOnce(&mut TabRecord) -> bool) -> bool {
        let changed = {
            let mut tabs = lock(&self.tabs);
            match tabs.iter_mut().find(|t| t.id == id) {
                Some(tab) => f(tab),
                None => false,
            }
        };
        if changed {
            self.persist();
        }
        changed
    }

    /// A program (shell prompt, TUI, `echo -e`) set the terminal title.
    /// Change-gated: a repaint storm must not become a write storm. Returns
    /// true only when the stored title/flags actually changed.
    pub fn set_title(&self, id: &str, title: &str, is_program_title: bool) -> bool {
        self.mutate(id, |tab| {
            if tab.title == title && tab.has_program_title == is_program_title {
                return false;
            }
            tab.title = title.to_string();
            tab.has_program_title = is_program_title;
            true
        })
    }

    /// OSC 7 reported a new working directory. Returns true only when the
    /// value actually changed: the hook fires on every prompt, and only a
    /// real change is worth persisting (see the CwdChanged handler).
    pub fn set_cwd(&self, id: &str, cwd: &str) -> bool {
        self.mutate(id, |tab| {
            if tab.cwd == cwd {
                return false;
            }
            tab.cwd = cwd.to_string();
            if !tab.has_program_title {
                tab.title = cwd.to_string();
            }
            true
        })
    }

    /// Forget a program title and fall back to the working directory.
    /// Change-gated: fires on every turn end.
    pub fn clear_program_title(&self, id: &str) {
        self.mutate(id, |tab| {
            if !tab.has_program_title {
                return false;
            }
            tab.has_program_title = false;
            tab.title = tab.cwd.clone();
            true
        });
    }

    /// The user is looking at this tab (the renderer reports every switch).
    /// Change-gated: tab clicks are frequent, disk writes must not be.
    /// Returns false for an unknown tab (a stale report is a no-op).
    pub fn set_active(&self, id: &str) -> bool {
        if !lock(&self.tabs).iter().any(|t| t.id == id) {
            return false;
        }
        let changed = {
            let mut active = lock(&self.active);
            if active.as_deref() == Some(id) {
                false
            } else {
                *active = Some(id.to_string());
                true
            }
        };
        if changed {
            self.persist();
        }
        true
    }

    pub fn active_id(&self) -> Option<String> {
        lock(&self.active).clone()
    }

    /// A prompt hook (or a manual `--resume <sid>` launch) carried a session
    /// binding: record it. Change-gated — the same binding re-arrives on
    /// every prompt of a session, and only the first (or a genuinely new
    /// session) is worth a write. Returns true only on a real change, which
    /// is the caller's cue to tell the renderer to load transcript history.
    pub fn set_session(&self, id: &str, binding: SessionBinding) -> bool {
        self.mutate(id, |tab| {
            if tab.session.as_ref() == Some(&binding) {
                return false;
            }
            tab.session = Some(binding);
            true
        })
    }

    /// Drop the previous session binding when a new agent launch has no
    /// `--resume` targeting it: keeping the old sid would make a later quit
    /// resume an already-closed session instead of the new one.
    pub fn clear_session(&self, id: &str) {
        self.mutate(id, |tab| {
            if tab.session.is_none() {
                return false;
            }
            tab.session = None;
            true
        });
    }

    /// Agent liveness (spec D3): any hook event ⇒ `true`; shell-integration
    /// `claude-done` (PromptReady) ⇒ `false`. Change-gated: hook events are
    /// dense, transitions are rare.
    pub fn set_agent_running(&self, id: &str, running: bool) {
        self.mutate(id, |tab| {
            if tab.agent_running == running {
                return false;
            }
            tab.agent_running = running;
            if running {
                if tab.agent_started_at.is_none() {
                    tab.agent_started_at = Some(now_ms());
                }
            } else {
                tab.agent_started_at = None;
            }
            true
        });
    }

    /// The shell integration saw the agent binary itself launch (OSC 9
    /// `<agent>-start`): liveness with no hook event — a never-prompted
    /// agent fires none — plus the kind restore needs for a plain relaunch.
    /// Change-gated like every other snapshot-relevant mutator.
    pub fn agent_started(&self, id: &str, agent: AgentKind, args: Vec<String>) {
        self.mutate(id, |tab| {
            if tab.agent_running && tab.last_agent == Some(agent) && tab.last_agent_args == args {
                return false;
            }
            tab.agent_running = true;
            tab.last_agent = Some(agent);
            tab.last_agent_args = args;
            tab.agent_started_at = Some(now_ms());
            true
        });
    }

    /// The `<agent> --resume <sid>` line was injected into the tab's shell.
    /// `claude --resume` fires NO hook at startup, so `agent_running` must be
    /// set HERE: quitting right after a restore must still snapshot the tab
    /// as alive, or the next launch would not offer the resume again and the
    /// restore chain would silently break (spec D3). `restored_session`
    /// stays true — the renderer still owes this tab its history load.
    ///
    /// Test-and-set: flips `resume_pending` true→false and sets
    /// `agent_running` only when it won the flip. Returns true only when this
    /// caller actually issued the resume — the startup race (webview-mount
    /// slow path fires `resume_tab` while the startup thread's own
    /// `resume_tab` is in flight) would otherwise inject the command twice,
    /// and the second write lands in the just-launched agent's stdin as a
    /// submitted prompt. Persists only on a win, matching the change-gated
    /// style of every other mutator.
    pub fn begin_resume(&self, id: &str) -> bool {
        self.mutate(id, |tab| {
            if !tab.resume_pending {
                return false;
            }
            tab.resume_pending = false;
            tab.agent_running = true;
            tab.agent_started_at = Some(now_ms());
            true
        })
    }

    /// Resume is impossible (transcript deleted, binding lost): the tab stays
    /// a plain shell (spec D4). A program title kept from the snapshot is
    /// reverted — the agent it belonged to is not running. The binding is
    /// deliberately KEPT: `session_history` can still serve the transcript
    /// if it reappears, and a later prompt hook revives the tab normally.
    pub fn cancel_resume(&self, id: &str) {
        self.mutate(id, |tab| {
            tab.resume_pending = false;
            tab.restored_session = false;
            tab.agent_started_at = None;
            if tab.has_program_title {
                tab.has_program_title = false;
                tab.title = tab.cwd.clone();
            }
            true
        });
    }

    /// Mark a tab as waiting for input. Returns true only on the
    /// false→true transition, so repeated signals (BEL spam, the idle
    /// watcher re-firing) notify exactly once per queue entry.
    pub fn set_waiting(&self, id: &str) -> bool {
        let mut tabs = lock(&self.tabs);
        match tabs.iter_mut().find(|t| t.id == id) {
            Some(tab) if !tab.waiting => {
                tab.waiting = true;
                true
            }
            _ => false,
        }
    }

    /// Take a tab out of the waiting queue (the user typed in it). Returns
    /// true only on the true→false transition.
    pub fn clear_waiting(&self, id: &str) -> bool {
        let mut tabs = lock(&self.tabs);
        match tabs.iter_mut().find(|t| t.id == id) {
            Some(tab) if tab.waiting => {
                tab.waiting = false;
                true
            }
            _ => false,
        }
    }

    /// How many tabs are in the triage queue; drives the Dock badge.
    pub fn waiting_count(&self) -> usize {
        lock(&self.tabs).iter().filter(|t| t.waiting).count()
    }

    /// UserPromptSubmit: a turn began — or, when one is already in flight, a
    /// prompt was queued (`idle_gap_ms` is the PTY silence before the chunk
    /// carrying the hook; see `IDLE_GAP_MS`). A queued prompt must NOT restart
    /// `turn_start`: the running turn's duration ends at its own stop. Any
    /// stale notice is by definition answered — the user just typed.
    pub fn begin_turn(&self, id: &str, now_ms: u64, msg: Option<String>, idle_gap_ms: u64) {
        let mut tabs = lock(&self.tabs);
        if let Some(tab) = tabs.iter_mut().find(|t| t.id == id) {
            // Classify from the raw text and keep the msg verbatim: when the
            // prompt is queued, `begin_auto_turn` re-derives the flag from the
            // popped text at stop time (a rewritten msg would misclassify it).
            let system = msg.as_deref().map(is_injected_prompt).unwrap_or(false);
            let running = tab.turn_start.is_some() && idle_gap_ms < IDLE_GAP_MS;
            if running {
                tab.prompt_queue.push_back(msg.clone());
            } else {
                // Fresh turn — also the self-heal after an Esc interrupt
                // (which fires no Stop): a gap this large means Claude is
                // genuinely idle, so the stale start mark is replaced and any
                // stale queue dropped. (An interrupt with a non-empty queue
                // never lands here: Claude auto-submits the head immediately,
                // its output keeps the gap small, and the next prompt
                // classifies as queued — which is what it is.)
                tab.prompt_queue.clear();
                tab.turn_start = Some(now_ms);
            }
            tab.status = Some(TabStatus::Thinking { since: now_ms, msg, auto: false, system });
            tab.notice = None;
        }
    }

    /// The stop popped Claude's auto-submit: model it. `since` must be the
    /// stop's own timestamp so the renderer sees `done.at == auto.since`.
    pub fn begin_auto_turn(&self, id: &str, now_ms: u64, msg: Option<String>) {
        let mut tabs = lock(&self.tabs);
        if let Some(tab) = tabs.iter_mut().find(|t| t.id == id) {
            let system = msg.as_deref().map(is_injected_prompt).unwrap_or(false);
            tab.status = Some(TabStatus::Thinking { since: now_ms, msg, auto: true, system });
            tab.turn_start = Some(now_ms);
        }
    }

    /// PreToolUse: a tool is running. When hooks are only partially installed
    /// (no UserPromptSubmit), the first tool starts the clock so `end_turn`
    /// can still report a duration.
    pub fn set_tool(&self, id: &str, name: &str, now_ms: u64) {
        let mut tabs = lock(&self.tabs);
        if let Some(tab) = tabs.iter_mut().find(|t| t.id == id) {
            tab.status = Some(TabStatus::Tool {
                name: name.to_string(),
                since: now_ms,
            });
            if tab.turn_start.is_none() {
                tab.turn_start = Some(now_ms);
            }
            tab.notice = None;
        }
    }

    /// Stop: the turn ended. Duration is None when no start was ever
    /// observed; the start mark is consumed either way.
    ///
    /// A duplicate Stop (hooks fire once per settings level) must not
    /// clobber the first duration, pop the queue twice, nor re-trigger the
    /// caller's flash/waiting side effects — it reports `Ignored`, as does
    /// an unknown tab. The idle-duplicate is caught by the missing start
    /// mark + already-`Done` status, the burst (a second level's hook
    /// milliseconds later, now racing an auto-started turn) by
    /// `DUPLICATE_STOP_MS`.
    pub fn end_turn(&self, id: &str, now_ms: u64) -> StopOutcome {
        let mut tabs = lock(&self.tabs);
        let tab = match tabs.iter_mut().find(|t| t.id == id) {
            Some(tab) => tab,
            None => return StopOutcome::Ignored,
        };
        if let Some(last) = tab.last_stop_ms {
            if now_ms.saturating_sub(last) < DUPLICATE_STOP_MS {
                return StopOutcome::Ignored;
            }
        }
        if tab.turn_start.is_none() && matches!(tab.status, Some(TabStatus::Done { .. })) {
            return StopOutcome::Ignored;
        }
        let duration = tab.turn_start.map(|start| now_ms.saturating_sub(start));
        tab.status = Some(TabStatus::Done {
            duration,
            at: now_ms,
        });
        tab.turn_start = None;
        tab.notice = None;
        tab.last_stop_ms = Some(now_ms);
        match tab.prompt_queue.pop_front() {
            Some(msg) => StopOutcome::AutoSubmit(msg),
            None => StopOutcome::Idle,
        }
    }

    /// The turn ended without a Stop: an Esc interrupt (or a crashed turn)
    /// fires no hook, and the live-turn model — turn_start, status, whatever
    /// sits in prompt_queue — goes stale and poisons what follows: the next
    /// typed prompt's own keystroke echo keeps `idle_gap` tiny, so it is
    /// enqueued behind the dead turn instead of starting a fresh one, and its
    /// real stop then pops the phantom and models a nonexistent auto turn
    /// (the persistent hourglass over an idle Claude). The attention watcher
    /// calls this on every PTY silence ≥ `TURN_IDLE`: a live turn repaints
    /// its spinner constantly, so silence that long proves the turn ended
    /// when the output did (`ended_at_ms`, the silence start).
    ///
    /// Pending dialogs are exempt — their silence is the user deliberating,
    /// not a dead turn: a permission notice awaits an answer, and an
    /// `AskUserQuestion` tool turn *is* the question. Returns true only on a
    /// real demotion, so the watcher's 200ms poll emits once and then stays
    /// silent (idempotent). A genuinely late Stop arriving afterwards hits
    /// `end_turn`'s missing-start + already-`Done` guard and is ignored.
    pub fn reconcile_idle_turn(&self, id: &str, ended_at_ms: u64) -> bool {
        let mut tabs = lock(&self.tabs);
        match tabs.iter_mut().find(|t| t.id == id) {
            Some(tab)
                if tab.turn_start.is_some()
                    && tab.notice.is_none()
                    && !matches!(
                        &tab.status,
                        Some(TabStatus::Tool { name, .. }) if name.as_str() == "AskUserQuestion"
                    ) =>
            {
                let duration = tab.turn_start.map(|start| ended_at_ms.saturating_sub(start));
                tab.status = Some(TabStatus::Done { duration, at: ended_at_ms });
                tab.turn_start = None;
                // Anything still queued is stale by definition: a real
                // auto-submission repaints within TURN_IDLE of the stop.
                tab.prompt_queue.clear();
                true
            }
            _ => false,
        }
    }

    /// Notification: park a message for the user without touching the turn
    /// state underneath.
    pub fn set_notice(&self, id: &str, msg: Option<String>, now_ms: u64) {
        let mut tabs = lock(&self.tabs);
        if let Some(tab) = tabs.iter_mut().find(|t| t.id == id) {
            tab.notice = Some(Notice { msg, at: now_ms });
        }
    }

    /// Record the user's answer to an in-terminal question.
    pub fn set_answer(&self, id: &str, msg: String, now_ms: u64) {
        let mut tabs = lock(&self.tabs);
        if let Some(tab) = tabs.iter_mut().find(|t| t.id == id) {
            tab.answer = Some(Answer { msg, at: now_ms });
        }
    }

    /// The user has seen the notice: they switched to the tab, or typed into
    /// it — answering a permission dialog fires no hook event of its own
    /// (PreToolUse ran *before* the dialog), so the keystroke is the only
    /// "answered" signal. Returns true only on the Some→None transition, so
    /// callers know whether a fresh snapshot is worth emitting.
    pub fn clear_notice(&self, id: &str) -> bool {
        let mut tabs = lock(&self.tabs);
        match tabs.iter_mut().find(|t| t.id == id) {
            Some(tab) if tab.notice.is_some() => {
                tab.notice = None;
                true
            }
            _ => false,
        }
    }

    pub fn list(&self) -> Vec<TabRecord> {
        lock(&self.tabs).clone()
    }

    /// Everything the next launch needs to recreate this moment, in sidebar
    /// order. Clone-and-release per the lock rule: `tabs` and `active` are
    /// locked one after the other, never at the same time — `persist()` is
    /// called from mutators that have just released their own guards.
    pub fn snapshot(&self) -> Snapshot {
        let tabs = lock(&self.tabs).clone();
        let active = lock(&self.active).clone();
        let active_index = active
            .as_deref()
            .and_then(|id| tabs.iter().position(|t| t.id == id));
        Snapshot::current(
            tabs.into_iter()
                .map(|t| SnapshotTab {
                    cwd: t.cwd,
                    title: t.title,
                    has_program_title: t.has_program_title,
                    session: t.session,
                    // A pending lazy resume must survive repeated restarts:
                    // a tab the user never activated before quitting still
                    // owes its `--resume`, and `restore_tab`'s resumable
                    // gate reads this field.
                    agent_running: t.agent_running || t.resume_pending,
                    agent: t.last_agent,
                    agent_args: t.last_agent_args,
                    agent_started_at: t.agent_started_at,
                })
                .collect(),
            active_index,
        )
    }

    // Persistence map (spec Q6). Snapshot-relevant mutators write the file:
    //   insert, insert_record, remove, reorder, set_title, set_cwd,
    //   clear_program_title, set_active, set_session, clear_session,
    //   set_agent_running, agent_started, begin_resume, cancel_resume
    // Turn-protocol mutators deliberately do NOT (turn state is not part of
    // the snapshot; a restored tab starts protocol-fresh):
    //   set_waiting, clear_waiting, begin_turn, begin_auto_turn, set_tool,
    //   end_turn, reconcile_idle_turn, set_notice, set_answer, clear_notice

    /// Write `tab-snapshot.json`. MUST NOT be called while any registry lock
    /// is held (it re-locks via `snapshot()`). Best-effort like everything
    /// else in this file's persistence story.
    fn persist(&self) {
        let Some(dir) = &self.persist_dir else {
            return;
        };
        let _guard = lock(&self.persist_lock);
        crate::restore::save(dir, &self.snapshot());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn insert_starts_with_cwd_title() {
        let registry = Registry::new();
        let record = registry.insert("t1".into(), "/tmp".into());
        assert_eq!(record.title, "/tmp");
        assert!(!record.has_program_title);
    }

    #[test]
    fn program_title_survives_cwd_change() {
        let registry = Registry::new();
        registry.insert("t1".into(), "/tmp".into());
        registry.set_title("t1", "Claude Code", true);
        registry.set_cwd("t1", "/tmp/project");

        let tab = registry.get("t1").unwrap();
        assert_eq!(tab.title, "Claude Code");
        assert_eq!(tab.cwd, "/tmp/project");
    }

    #[test]
    fn plain_title_follows_cwd() {
        let registry = Registry::new();
        registry.insert("t1".into(), "/tmp".into());
        registry.set_cwd("t1", "/tmp/project");
        assert_eq!(registry.get("t1").unwrap().title, "/tmp/project");
    }

    #[test]
    fn prompt_ready_restores_cwd_title() {
        let registry = Registry::new();
        registry.insert("t1".into(), "/tmp".into());
        registry.set_title("t1", "Claude Code", true);
        registry.clear_program_title("t1");

        let tab = registry.get("t1").unwrap();
        assert!(!tab.has_program_title);
        assert_eq!(tab.title, "/tmp");
    }

    #[test]
    fn set_cwd_reports_whether_the_directory_changed() {
        // OSC 7 fires on every prompt: only a real change may trigger the
        // last-cwd file write (see the CwdChanged handler in session.rs).
        let registry = Registry::new();
        registry.insert("t1".into(), "/tmp/a".into());
        assert!(!registry.set_cwd("t1", "/tmp/a"), "same cwd is no change");
        assert!(registry.set_cwd("t1", "/tmp/b"));
        assert!(!registry.set_cwd("t1", "/tmp/b"), "second report of /tmp/b");
        assert!(!registry.set_cwd("nope", "/tmp/c"), "unknown tab");
    }

    #[test]
    fn unknown_tab_is_ignored() {
        let registry = Registry::new();
        registry.set_title("nope", "x", true);
        registry.set_cwd("nope", "/x");
        registry.clear_program_title("nope");
        assert!(!registry.remove("nope"));
        assert!(registry.list().is_empty());
    }

    #[test]
    fn waiting_transitions_fire_only_once() {
        let registry = Registry::new();
        registry.insert("t1".into(), "/tmp".into());
        assert!(registry.set_waiting("t1"));
        assert!(!registry.set_waiting("t1"), "second signal is not a transition");
        assert_eq!(registry.waiting_count(), 1);
        assert!(registry.clear_waiting("t1"));
        assert!(!registry.clear_waiting("t1"), "already out of the queue");
        assert_eq!(registry.waiting_count(), 0);
        assert!(
            registry.set_waiting("t1"),
            "responding and ringing again re-enters the queue"
        );
    }

    #[test]
    fn removed_tabs_leave_the_queue() {
        let registry = Registry::new();
        registry.insert("t1".into(), "/a".into());
        registry.insert("t2".into(), "/b".into());
        registry.set_waiting("t1");
        registry.set_waiting("t2");
        registry.remove("t1");
        assert_eq!(registry.waiting_count(), 1);
    }

    #[test]
    fn unknown_tab_waiting_is_ignored() {
        let registry = Registry::new();
        assert!(!registry.set_waiting("nope"));
        assert!(!registry.clear_waiting("nope"));
        assert_eq!(registry.waiting_count(), 0);
    }

    #[test]
    fn list_keeps_insertion_order() {
        let registry = Registry::new();
        registry.insert("a".into(), "/a".into());
        registry.insert("b".into(), "/b".into());
        registry.remove("a");
        registry.insert("c".into(), "/c".into());
        assert_eq!(
            registry
                .list()
                .iter()
                .map(|t| t.id.as_str())
                .collect::<Vec<_>>(),
            vec!["b", "c"]
        );
    }

    fn ids(registry: &Registry) -> Vec<String> {
        registry.list().into_iter().map(|t| t.id).collect()
    }

    fn abc() -> Registry {
        let registry = Registry::new();
        registry.insert("a".into(), "/a".into());
        registry.insert("b".into(), "/b".into());
        registry.insert("c".into(), "/c".into());
        registry
    }

    #[test]
    fn reorder_moves_a_tab_to_a_later_position() {
        let registry = abc();
        assert!(registry.reorder("a", 2));
        assert_eq!(ids(&registry), ["b", "c", "a"]);
    }

    #[test]
    fn reorder_moves_a_tab_to_an_earlier_position() {
        let registry = abc();
        assert!(registry.reorder("c", 0));
        assert_eq!(ids(&registry), ["c", "a", "b"]);
    }

    #[test]
    fn reorder_clamps_an_out_of_range_index() {
        let registry = abc();
        assert!(registry.reorder("a", 99));
        assert_eq!(ids(&registry), ["b", "c", "a"]);
    }

    #[test]
    fn reorder_of_an_unknown_tab_returns_false() {
        let registry = abc();
        assert!(!registry.reorder("nope", 0));
        assert_eq!(ids(&registry), ["a", "b", "c"]);
    }

    use crate::status::{Answer, Notice, TabStatus};

    fn status_fixture() -> Registry {
        let registry = Registry::new();
        registry.insert("t1".into(), "/tmp".into());
        registry
    }

    #[test]
    fn turn_lifecycle_thinking_tool_done() {
        let r = status_fixture();
        r.begin_turn("t1", 1000, Some("fix the bug".into()), 0);
        let tab = r.get("t1").unwrap();
        assert_eq!(
            tab.status,
            Some(TabStatus::Thinking { since: 1000, msg: Some("fix the bug".into()), auto: false, system: false })
        );
        assert_eq!(tab.turn_start, Some(1000));

        r.set_tool("t1", "Bash", 1500);
        let tab = r.get("t1").unwrap();
        assert_eq!(
            tab.status,
            Some(TabStatus::Tool { name: "Bash".into(), since: 1500 })
        );
        assert_eq!(tab.turn_start, Some(1000), "tool must not restart the clock");

        assert_eq!(r.end_turn("t1", 4200), StopOutcome::Idle, "nothing queued to auto-submit");
        let tab = r.get("t1").unwrap();
        assert_eq!(
            tab.status,
            Some(TabStatus::Done { duration: Some(3200), at: 4200 })
        );
        assert_eq!(tab.turn_start, None, "end_turn consumes the start mark");
    }

    /// A prompt submitted mid-turn is queued by Claude Code: its hook fires at
    /// queue time, but the running turn keeps its own clock (the duration must
    /// cover the whole turn, not start over at every queued prompt).
    #[test]
    fn queued_prompt_keeps_the_running_turns_clock() {
        let r = status_fixture();
        r.begin_turn("t1", 1000, Some("A".into()), 0);
        r.begin_turn("t1", 5000, Some("B".into()), 100);
        let tab = r.get("t1").unwrap();
        assert_eq!(
            tab.status,
            Some(TabStatus::Thinking { since: 5000, msg: Some("B".into()), auto: false, system: false })
        );
        assert_eq!(tab.turn_start, Some(1000), "queued prompt must not restart the clock");
        assert_eq!(tab.prompt_queue.len(), 1);
    }

    /// Stop with a non-empty queue: Claude Code auto-submits the head without
    /// re-firing the hook, so end_turn hands it back and the caller models the
    /// submission (begin_auto_turn) after emitting the Done snapshot.
    #[test]
    fn stop_with_queue_hands_back_the_auto_submit() {
        let r = status_fixture();
        r.begin_turn("t1", 1000, Some("A".into()), 0);
        r.begin_turn("t1", 5000, Some("B".into()), 100);
        assert_eq!(r.end_turn("t1", 8000), StopOutcome::AutoSubmit(Some("B".into())));
        assert_eq!(
            r.get("t1").unwrap().status,
            Some(TabStatus::Done { duration: Some(7000), at: 8000 }),
            "duration covers the whole A turn"
        );

        r.begin_auto_turn("t1", 8000, Some("B".into()));
        let tab = r.get("t1").unwrap();
        assert_eq!(
            tab.status,
            Some(TabStatus::Thinking { since: 8000, msg: Some("B".into()), auto: true, system: false })
        );
        assert_eq!(tab.turn_start, Some(8000));

        assert_eq!(r.end_turn("t1", 12000), StopOutcome::Idle);
        assert_eq!(
            r.get("t1").unwrap().status,
            Some(TabStatus::Done { duration: Some(4000), at: 12000 }),
            "the auto-started turn gets its own duration and stop"
        );
    }

    /// Claude Code injects background-task notifications through the user
    /// prompt pipeline: the turn is real (the clock runs, the duration is
    /// reported) but flagged `system` so the renderer keeps it out of the
    /// timeline.
    #[test]
    fn injected_prompt_turn_is_flagged_system_and_keeps_the_clock() {
        let r = status_fixture();
        let xml = "<task-notification>x</task-notification>";
        r.begin_turn("t1", 1000, Some(xml.into()), 5000);
        let tab = r.get("t1").unwrap();
        assert_eq!(tab.turn_start, Some(1000), "the turn is real: the clock runs");
        assert_eq!(
            tab.status,
            Some(TabStatus::Thinking { since: 1000, msg: Some(xml.into()), auto: false, system: true })
        );
        assert_eq!(r.end_turn("t1", 3000), StopOutcome::Idle);
        assert_eq!(
            r.get("t1").unwrap().status,
            Some(TabStatus::Done { duration: Some(2000), at: 3000 })
        );
    }

    /// An injected prompt arriving mid-turn is queued like a user one — the
    /// queue models Claude Code's own, which holds both — without restarting
    /// the running turn's clock.
    #[test]
    fn injected_prompt_queued_mid_turn_keeps_the_running_clock() {
        let r = status_fixture();
        let xml = "<task-notification>x</task-notification>";
        r.begin_turn("t1", 1000, Some("A".into()), 0);
        r.begin_turn("t1", 5000, Some(xml.into()), 100);
        let tab = r.get("t1").unwrap();
        assert_eq!(tab.turn_start, Some(1000));
        assert_eq!(tab.prompt_queue.len(), 1);
        assert_eq!(
            tab.status,
            Some(TabStatus::Thinking { since: 5000, msg: Some(xml.into()), auto: false, system: true })
        );
    }

    /// Mixed FIFO: the injected head pops first as `{auto, system}` (the
    /// renderer must NOT flip any row for it), then the user's prompt pops as
    /// `{auto, system:false}` (its row flips). The raw queue text carries the
    /// classification across the pop — msg must never be rewritten.
    #[test]
    fn mixed_queue_pops_injected_head_then_user_prompt() {
        let r = status_fixture();
        let xml = "<task-notification>x</task-notification>";
        r.begin_turn("t1", 1000, Some("A".into()), 0);
        r.begin_turn("t1", 2000, Some(xml.into()), 100); // injected, queued
        r.begin_turn("t1", 3000, Some("P".into()), 100); // user, queued
        assert_eq!(r.end_turn("t1", 4000), StopOutcome::AutoSubmit(Some(xml.into())));
        r.begin_auto_turn("t1", 4000, Some(xml.into()));
        assert_eq!(
            r.get("t1").unwrap().status,
            Some(TabStatus::Thinking { since: 4000, msg: Some(xml.into()), auto: true, system: true })
        );
        assert_eq!(r.end_turn("t1", 6000), StopOutcome::AutoSubmit(Some("P".into())));
        r.begin_auto_turn("t1", 6000, Some("P".into()));
        assert_eq!(
            r.get("t1").unwrap().status,
            Some(TabStatus::Thinking { since: 6000, msg: Some("P".into()), auto: true, system: false }),
            "a user's auto-submit must still flip its row"
        );
    }

    /// The interrupt self-heal: Esc fires no Stop, so a stale "running" turn
    /// must not swallow the next prompt as queued. PTY silence before the
    /// prompt's chunk (idle_gap_ms) is the classifier — a live turn repaints
    /// its spinner several times a second and never goes silent this long.
    #[test]
    fn idle_gap_makes_a_prompt_fresh_and_drops_the_queue() {
        let r = status_fixture();
        r.begin_turn("t1", 1000, Some("A".into()), 0);
        r.begin_turn("t1", 2000, Some("B".into()), 100); // queued behind A
        // A was interrupted; 5s of silence later the user submits C.
        r.begin_turn("t1", 9000, Some("C".into()), 5000);
        let tab = r.get("t1").unwrap();
        assert_eq!(tab.turn_start, Some(9000), "fresh turn, stale clock replaced");
        assert!(tab.prompt_queue.is_empty(), "stale queue dropped");
        assert_eq!(r.end_turn("t1", 10000), StopOutcome::Idle);
        assert_eq!(
            r.get("t1").unwrap().status,
            Some(TabStatus::Done { duration: Some(1000), at: 10000 })
        );
    }

    /// Hooks merged across settings levels fire back-to-back. The burst must
    /// not consume the auto-started turn nor pop the queue a second time.
    #[test]
    fn burst_duplicate_stop_spares_the_auto_turn() {
        let r = status_fixture();
        r.begin_turn("t1", 1000, Some("A".into()), 0);
        r.begin_turn("t1", 2000, Some("B".into()), 100);
        assert_eq!(r.end_turn("t1", 5000), StopOutcome::AutoSubmit(Some("B".into())));
        r.begin_auto_turn("t1", 5000, Some("B".into()));
        assert_eq!(r.end_turn("t1", 5100), StopOutcome::Ignored, "burst duplicate ignored");
        assert_eq!(
            r.get("t1").unwrap().status,
            Some(TabStatus::Thinking { since: 5000, msg: Some("B".into()), auto: true, system: false }),
            "the auto turn is still running"
        );
        assert_eq!(r.end_turn("t1", 9000), StopOutcome::Idle, "its real stop, queue empty");
        assert_eq!(
            r.get("t1").unwrap().status,
            Some(TabStatus::Done { duration: Some(4000), at: 9000 })
        );
    }

    /// The caller flashes for an accepted stop with an empty queue but must
    /// stay silent for a duplicate (session.rs): a burst duplicate landing
    /// right after a queued-prompt stop would otherwise re-enter the waiting
    /// queue — badge, notification, flash — while the auto turn is running.
    /// So the two outcomes have to be tellable apart: `Ignored` vs `Idle`.
    #[test]
    fn accepted_stop_with_empty_queue_differs_from_a_duplicate() {
        let r = status_fixture();
        r.begin_turn("t1", 1000, None, 0);
        assert_eq!(
            r.end_turn("t1", 2000),
            StopOutcome::Idle,
            "accepted stop, nothing queued: the caller flashes"
        );
        assert_eq!(
            r.end_turn("t1", 2100),
            StopOutcome::Ignored,
            "burst duplicate: the caller stays silent"
        );
        assert_eq!(
            r.end_turn("nope", 2200),
            StopOutcome::Ignored,
            "unknown tab: nothing to flash"
        );
    }

    /// Hooks may be only partially installed: without UserPromptSubmit the
    /// first tool starts the clock, so Stop can still report a duration.
    #[test]
    fn tool_without_prompt_starts_the_clock() {
        let r = status_fixture();
        r.set_tool("t1", "Read", 500);
        r.end_turn("t1", 900);
        assert_eq!(
            r.get("t1").unwrap().status,
            Some(TabStatus::Done { duration: Some(400), at: 900 })
        );
    }

    #[test]
    fn stop_without_any_start_has_no_duration() {
        let r = status_fixture();
        r.end_turn("t1", 900);
        assert_eq!(
            r.get("t1").unwrap().status,
            Some(TabStatus::Done { duration: None, at: 900 })
        );
    }

    /// Claude Code merges hooks across settings levels, so one turn can
    /// receive two Stop events. The second must not erase the duration the
    /// first one computed.
    #[test]
    fn duplicate_stop_keeps_first_duration() {
        let r = status_fixture();
        r.begin_turn("t1", 1000, None, 0);
        r.end_turn("t1", 4200);
        r.end_turn("t1", 4300);
        assert_eq!(
            r.get("t1").unwrap().status,
            Some(TabStatus::Done { duration: Some(3200), at: 4200 })
        );
    }

    #[test]
    fn notice_is_orthogonal_to_status() {
        let r = status_fixture();
        r.set_tool("t1", "Bash", 100);
        r.set_notice("t1", Some("needs permission".into()), 200);
        let tab = r.get("t1").unwrap();
        assert_eq!(
            tab.status,
            Some(TabStatus::Tool { name: "Bash".into(), since: 100 }),
            "a notice must not clobber the turn state"
        );
        assert_eq!(
            tab.notice,
            Some(Notice { msg: Some("needs permission".into()), at: 200 })
        );

        r.clear_notice("t1");
        let tab = r.get("t1").unwrap();
        assert_eq!(tab.notice, None);
        assert!(matches!(tab.status, Some(TabStatus::Tool { .. })));
    }

    /// Typing into a tab answers a pending notice (answering a permission
    /// dialog fires no hook event of its own, so input is the only signal);
    /// the transition report lets the caller decide whether a fresh
    /// `tab-status` snapshot is worth emitting — every keystroke goes
    /// through that path, so a no-op clear must stay silent.
    #[test]
    fn clear_notice_reports_the_transition() {
        let r = status_fixture();
        assert!(!r.clear_notice("t1"), "no notice: nothing cleared");
        r.set_notice("t1", Some("needs permission".into()), 200);
        assert!(r.clear_notice("t1"), "Some→None is the transition");
        assert!(!r.clear_notice("t1"), "already cleared");
        assert!(!r.clear_notice("nope"), "unknown tab");
    }

    /// An Esc interrupt fires no Stop hook, and the stale turn_start used to
    /// misclassify the user's next typed prompt as queued (the keystroke echo
    /// keeps idle_gap tiny, so the fresh-turn self-heal never triggers): the
    /// prompt's real stop then popped the phantom and modeled a nonexistent
    /// auto turn — the persistent hourglass over an idle Claude. Reconciling
    /// the missed stop at TURN_IDLE of PTY silence both stamps the interrupted
    /// turn Done and makes the next prompt classify fresh.
    #[test]
    fn reconciling_a_missed_stop_prevents_the_phantom_auto_turn() {
        let r = status_fixture();
        r.begin_turn("t1", 1000, Some("essay".into()), 5000);
        // The user interrupts; no Stop ever arrives. PTY silence starts at 3000.
        assert!(r.reconcile_idle_turn("t1", 3000));
        assert_eq!(
            r.get("t1").unwrap().status,
            Some(TabStatus::Done { duration: Some(2000), at: 3000 })
        );
        // The next prompt arrives with a tiny gap (typing echo): fresh turn,
        // not a phantom queue entry behind the dead one.
        r.begin_turn("t1", 10_000, Some("hi".into()), 14);
        assert_eq!(r.get("t1").unwrap().prompt_queue.len(), 0);
        // Its stop is the real end: Idle, not a phantom AutoSubmit.
        assert!(matches!(r.end_turn("t1", 20_000), StopOutcome::Idle));
        assert_eq!(
            r.get("t1").unwrap().status,
            Some(TabStatus::Done { duration: Some(10_000), at: 20_000 })
        );
    }

    /// Silence during a pending dialog is the user deliberating, not a missed
    /// stop: a permission notice or an AskUserQuestion turn must survive
    /// reconciliation untouched. A regular tool turn must not — and stale
    /// queue entries die with it (2s of silence proves no auto turn runs: a
    /// live one repaints its spinner constantly).
    #[test]
    fn reconcile_skips_dialogs_and_clears_stale_queues() {
        let r = status_fixture();
        r.begin_turn("t1", 1000, None, 5000);
        // Permission dialog: notice pending.
        r.set_notice("t1", Some("needs permission".into()), 1500);
        assert!(!r.reconcile_idle_turn("t1", 4000));
        assert!(matches!(r.get("t1").unwrap().status, Some(TabStatus::Thinking { .. })));
        // In-terminal question: no notice, but the tool says it all.
        r.clear_notice("t1");
        r.set_tool("t1", "AskUserQuestion", 2000);
        assert!(!r.reconcile_idle_turn("t1", 5000));
        assert!(matches!(r.get("t1").unwrap().status, Some(TabStatus::Tool { .. })));
        // A regular tool turn does reconcile, taking stale queue entries along.
        r.begin_turn("t1", 6000, Some("queued".into()), 10);
        assert_eq!(r.get("t1").unwrap().prompt_queue.len(), 1);
        r.set_tool("t1", "Bash", 6500);
        assert!(r.reconcile_idle_turn("t1", 9000));
        assert_eq!(r.get("t1").unwrap().prompt_queue.len(), 0);
        // Already-idle states and unknown tabs are no-ops.
        assert!(!r.reconcile_idle_turn("t1", 9500));
        assert!(!r.reconcile_idle_turn("nope", 9500));
    }

    #[test]
    fn turn_events_clear_the_notice() {
        let r = status_fixture();
        for apply in [
            |r: &Registry| r.begin_turn("t1", 300, None, 0),
            |r: &Registry| r.set_tool("t1", "Bash", 300),
            // end_turn now returns the queued prompt; discard it here.
            |r: &Registry| { r.end_turn("t1", 300); },
        ] {
            r.set_notice("t1", Some("stale".into()), 200);
            apply(&r);
            assert_eq!(r.get("t1").unwrap().notice, None);
        }
    }

    #[test]
    fn set_answer_records_the_users_choice() {
        let r = status_fixture();
        r.set_answer("t1", "Option B".into(), 1200);
        let tab = r.get("t1").unwrap();
        assert_eq!(tab.answer, Some(Answer { msg: "Option B".into(), at: 1200 }));
        // A recorded answer is history, not pending state: a new turn must
        // not wipe it (the renderer dedups answers by `at`).
        r.begin_turn("t1", 1300, None, 0);
        assert_eq!(
            r.get("t1").unwrap().answer,
            Some(Answer { msg: "Option B".into(), at: 1200 })
        );
    }

    #[test]
    fn unknown_tab_status_ops_are_noops() {
        let r = status_fixture();
        r.begin_turn("nope", 1, None, 0);
        r.set_tool("nope", "Bash", 1);
        r.end_turn("nope", 1);
        r.set_notice("nope", None, 1);
        r.clear_notice("nope");
        let tab = r.get("t1").unwrap();
        assert_eq!(tab.status, None);
        assert_eq!(tab.notice, None);
    }

    #[test]
    fn fresh_tab_has_no_protocol_state() {
        let r = status_fixture();
        let tab = r.get("t1").unwrap();
        assert_eq!(tab.status, None);
        assert_eq!(tab.notice, None);
        assert_eq!(tab.turn_start, None);
    }

    use crate::status::AgentKind;

    fn binding(sid: &str) -> SessionBinding {
        SessionBinding { agent: AgentKind::Claude, sid: sid.into(), transcript: None }
    }

    fn persist_dir() -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("clitab-registry-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A tab as the restore path builds it: snapshot said an agent session
    /// was alive, resume not yet issued.
    fn restored_record(id: &str) -> TabRecord {
        TabRecord {
            id: id.into(),
            title: "Fix build".into(),
            cwd: "/proj".into(),
            has_program_title: true,
            waiting: false,
            status: None,
            notice: None,
            answer: None,
            turn_start: None,
            prompt_queue: VecDeque::new(),
            last_stop_ms: None,
            session: Some(binding("s-1")),
            agent_running: true,
            last_agent: None,
            last_agent_args: Vec::new(),
            agent_started_at: None,
            resume_pending: true,
            restored_session: true,
        }
    }

    #[test]
    fn session_and_agent_running_track_the_hook_signals() {
        let registry = Registry::new();
        registry.insert("t1".into(), "/tmp".into());
        assert_eq!(registry.get("t1").unwrap().session, None);
        registry.set_session("t1", binding("s-1"));
        registry.set_agent_running("t1", true);
        let tab = registry.get("t1").unwrap();
        assert_eq!(tab.session.as_ref().unwrap().sid, "s-1");
        assert!(tab.agent_running);
        // shell integration's claude-done (PromptReady): the agent exited
        registry.set_agent_running("t1", false);
        assert!(!registry.get("t1").unwrap().agent_running);
        // the binding survives the exit — history still knows which session
        // the tab belongs to
        assert_eq!(registry.get("t1").unwrap().session.unwrap().sid, "s-1");
    }

    /// A fresh launch without `--resume` drops the old binding: the next
    /// quit must not resume the session the user already exited.
    #[test]
    fn clear_session_drops_a_stale_binding() {
        let registry = Registry::new();
        registry.insert("t1".into(), "/tmp".into());
        registry.set_session("t1", binding("s-old"));
        registry.clear_session("t1");
        assert!(registry.get("t1").unwrap().session.is_none());
        assert!(registry.snapshot().tabs[0].session.is_none());
        // No-op when already empty.
        registry.clear_session("t1");
    }

    /// The shell integration's strict launch signal: `agent_running` without
    /// any hook event (a never-prompted agent fires none), plus the kind for
    /// the restore's plain relaunch.
    #[test]
    fn agent_started_records_liveness_and_kind() {
        let registry = Registry::new();
        registry.insert("t1".into(), "/tmp".into());
        registry.agent_started("t1", AgentKind::Claude, vec![]);
        let tab = registry.get("t1").unwrap();
        assert!(tab.agent_running, "the agent binary is running — no hook needed");
        assert_eq!(tab.last_agent, Some(AgentKind::Claude));
        let started = tab.agent_started_at.expect("launch timestamp recorded");
        assert_eq!(registry.snapshot().tabs[0].agent_started_at, Some(started));
        // Latest launch wins (claude exited, qoder started in the same tab).
        registry.agent_started("t1", AgentKind::Qoder, vec![]);
        assert_eq!(registry.get("t1").unwrap().last_agent, Some(AgentKind::Qoder));
        // claude-done clears liveness but keeps the kind: restore gates on
        // agent_running, and the next launch re-records anyway.
        registry.set_agent_running("t1", false);
        assert_eq!(registry.get("t1").unwrap().last_agent, Some(AgentKind::Qoder));
        assert_eq!(registry.get("t1").unwrap().agent_started_at, None);
        // Unknown tabs are a silent no-op, like every other mutator.
        registry.agent_started("nope", AgentKind::Claude, vec![]);
    }

    #[test]
    fn agent_started_records_launch_args_and_snapshots_them() {
        let registry = Registry::new();
        registry.insert("t1".into(), "/tmp".into());
        registry.agent_started("t1", AgentKind::Qoder, vec!["--yolo".into()]);
        let tab = registry.get("t1").unwrap();
        assert_eq!(tab.last_agent_args, vec!["--yolo".to_string()]);
        assert_eq!(registry.snapshot().tabs[0].agent_args, vec!["--yolo".to_string()]);
        // A later bare launch clears the stale arguments.
        registry.agent_started("t1", AgentKind::Qoder, vec![]);
        assert!(registry.get("t1").unwrap().last_agent_args.is_empty());
        assert!(registry.snapshot().tabs[0].agent_args.is_empty());
    }

    #[test]
    fn snapshot_carries_the_last_agent() {
        let registry = Registry::new();
        registry.insert("t1".into(), "/tmp".into());
        assert_eq!(registry.snapshot().tabs[0].agent, None);
        registry.agent_started("t1", AgentKind::Claude, vec![]);
        assert_eq!(registry.snapshot().tabs[0].agent, Some(AgentKind::Claude));
    }

    #[test]
    fn resume_flags_transition() {
        let registry = Registry::new();
        registry.insert_record(restored_record("t1"));
        let tab = registry.get("t1").unwrap();
        assert!(tab.resume_pending);
        assert!(tab.restored_session);
        assert!(tab.agent_running, "snapshot said the agent was alive");

        assert!(registry.begin_resume("t1"), "first caller wins the flip");
        let tab = registry.get("t1").unwrap();
        assert!(!tab.resume_pending, "resume issued");
        assert!(tab.agent_running, "--resume fires no hook; the flag must be set here");
        assert!(tab.restored_session, "history still belongs to the restored session");
    }

    /// Test-and-set gate (Fix 3): the second caller must NOT re-inject the
    /// resume command — the second write would land in the just-launched
    /// agent's stdin as a submitted prompt. State must be unchanged after
    /// the losing call.
    #[test]
    fn begin_resume_is_test_and_set() {
        let registry = Registry::new();
        registry.insert_record(restored_record("t1"));
        // First caller wins, flips resume_pending→false, sets agent_running.
        assert!(registry.begin_resume("t1"));
        let after_first = registry.get("t1").unwrap();
        // Second caller loses — state unchanged, returns false.
        assert!(!registry.begin_resume("t1"));
        let after_second = registry.get("t1").unwrap();
        assert_eq!(after_second.resume_pending, after_first.resume_pending);
        assert_eq!(after_second.agent_running, after_first.agent_running);
        assert_eq!(after_second.restored_session, after_first.restored_session);
        // Unknown tab also returns false (no panic, no state change).
        assert!(!registry.begin_resume("nope"));
        // Non-pending known tab returns false too.
        let registry2 = Registry::new();
        registry2.insert("fresh".into(), "/tmp".into());
        assert!(!registry2.begin_resume("fresh"));
    }

    /// Review Focus 5 (deleted transcript): cancel keeps the tab a usable
    /// plain shell — title reverts to the cwd, but the session binding stays
    /// so the transcript's history can still be served.
    #[test]
    fn cancel_resume_reverts_to_a_plain_shell_tab() {
        let registry = Registry::new();
        registry.insert_record(restored_record("t1"));
        registry.cancel_resume("t1");
        let tab = registry.get("t1").unwrap();
        assert!(!tab.resume_pending);
        assert!(!tab.restored_session);
        assert!(!tab.has_program_title);
        assert_eq!(tab.title, "/proj");
        assert_eq!(tab.session.unwrap().sid, "s-1", "binding is kept for history");
    }

    #[test]
    fn active_defaults_to_the_closed_tabs_neighbor() {
        let registry = abc();
        registry.set_active("b");
        assert_eq!(registry.active_id().unwrap(), "b");
        registry.remove("b");
        assert_eq!(registry.active_id().unwrap(), "c", "next tab slides into place");
        registry.remove("c");
        assert_eq!(registry.active_id().unwrap(), "a", "clamped to the new last");
        registry.remove("a");
        assert_eq!(registry.active_id(), None, "no tabs, no active tab");
    }

    #[test]
    fn removing_a_background_tab_keeps_the_active_one() {
        let registry = abc();
        registry.set_active("a");
        registry.remove("b");
        assert_eq!(registry.active_id().unwrap(), "a");
    }

    #[test]
    fn snapshot_captures_tabs_order_session_and_active_index() {
        let dir = persist_dir();
        let registry = Registry::with_persist_dir(dir.clone());
        registry.insert("a".into(), "/a".into());
        registry.insert("b".into(), "/b".into());
        registry.set_session("b", binding("s-1"));
        registry.set_agent_running("b", true);
        registry.set_title("b", "Fix build", true);
        registry.reorder("a", 1);
        registry.set_active("a");

        let snapshot = registry.snapshot();
        assert_eq!(snapshot.tabs.len(), 2);
        assert_eq!(snapshot.tabs[0].cwd, "/b");
        assert_eq!(snapshot.tabs[0].title, "Fix build");
        assert!(snapshot.tabs[0].has_program_title);
        assert_eq!(snapshot.tabs[0].session.as_ref().unwrap().sid, "s-1");
        assert!(snapshot.tabs[0].agent_running);
        assert_eq!(snapshot.tabs[1].cwd, "/a");
        assert_eq!(snapshot.active, Some(1), "a is second after the reorder");
        // every change above persisted: the file matches the in-memory state
        assert_eq!(crate::restore::load(&dir).unwrap(), snapshot);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Turn-protocol state is deliberately NOT part of the snapshot: a
    /// restored tab starts protocol-fresh (see `SnapshotTab`'s doc).
    #[test]
    fn turn_protocol_mutators_do_not_persist() {
        let dir = persist_dir();
        let registry = Registry::with_persist_dir(dir.clone());
        registry.insert("a".into(), "/a".into());
        registry.begin_turn("a", 1000, Some("hi".into()), 99_999);
        registry.set_notice("a", Some("permission?".into()), 1100);
        registry.set_waiting("a");
        let on_disk = crate::restore::load(&dir).unwrap();
        assert_eq!(on_disk.tabs.len(), 1);
        assert!(!on_disk.tabs[0].agent_running);
        // the in-memory turn state exists but never reached the file
        assert!(registry.get("a").unwrap().status.is_some());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A lazy restored tab (resume owed, agent not yet running) must look
    /// agent-alive in the snapshot, or a second restart before the user
    /// activates the tab would compute `resumable=false` in `restore_tab`
    /// and silently lose the resume forever.
    #[test]
    fn snapshot_keeps_lazy_resume_alive_across_restarts() {
        // A plain tab with a session but no owed resume: snapshot is honest.
        let baseline = Registry::new();
        let mut plain = restored_record("plain");
        plain.agent_running = false;
        plain.resume_pending = false;
        plain.restored_session = false;
        baseline.insert_record(plain);
        assert!(
            !baseline.snapshot().tabs[0].agent_running,
            "no owed resume → snapshot is honest"
        );

        // A lazy restored tab (restore_tab's shape for a non-active tab):
        // session bound, resume owed, agent not yet running.
        let registry = Registry::new();
        let mut lazy = restored_record("lazy");
        lazy.agent_running = false;
        registry.insert_record(lazy);

        // Load-bearing: resume_pending alone must make the snapshot report true.
        // Without the fix, `SnapshotTab.agent_running` reads only `t.agent_running`
        // and a second restart before activation would lose the resume.
        assert!(
            registry.snapshot().tabs[0].agent_running,
            "resume_pending alone must make the snapshot report agent_alive"
        );

        // begin_resume clears resume_pending and sets agent_running; snapshot
        // stays true via the explicit flag.
        registry.begin_resume("lazy");
        assert!(
            registry.snapshot().tabs[0].agent_running,
            "begin_resume keeps the snapshot true via agent_running"
        );
    }
}
