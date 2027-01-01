mod attention;
mod history;
mod hooks;
mod last_cwd;
mod menu;
mod osc;
mod paste;
mod pty;
mod restore;
mod services;
mod status;
mod update;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};

use pty::manager::{ManagerError, TabManager};
use pty::registry::TabRecord;
use serde::{Deserialize, Serialize};
use status::{Notice, TabStatus};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Listener, Manager, RunEvent, State, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

/// Errors cross the IPC boundary as strings, so "the tab is gone" — which the
/// renderer must tolerate silently — gets an explicit marker instead of being
/// guessed from the message wording.
pub const TAB_GONE: &str = "clitab:tab-gone:";

fn ipc_error(error: ManagerError) -> String {
    match error {
        ManagerError::NotFound(id) => format!("{TAB_GONE}{id}"),
        other => other.to_string(),
    }
}

pub struct AppState {
    pub tab_manager: Arc<TabManager>,
}

/// Tab metadata handed to the renderer. `camelCase` so it lines up with the
/// `Tab` type in `src/types.ts` without a mapping step.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TabResponse {
    pub id: String,
    pub title: String,
    pub cwd: String,
    pub has_claude_title: bool,
    /// Hook-protocol turn state; null until the tab's session speaks it.
    pub status: Option<TabStatus>,
    /// Notification awaiting the user; null once acknowledged.
    pub notice: Option<Notice>,
    pub waiting: bool,
    /// The tab the user was looking at when this snapshot was taken.
    pub is_active: bool,
    /// Restored tab whose `--resume` has not been issued yet: the renderer
    /// triggers it on first activation.
    pub pending_resume: bool,
    /// Restored tab with a live resume path: the renderer loads the session
    /// transcript's history the first time it focuses the tab.
    pub restored_session: bool,
}

impl TabResponse {
    /// `is_active` is a property of the response, not of the record (the
    /// registry tracks the active id separately), so callers pass it in.
    pub fn from_record(tab: TabRecord, is_active: bool) -> Self {
        Self {
            id: tab.id,
            title: tab.title,
            cwd: tab.cwd,
            has_claude_title: tab.has_program_title,
            status: tab.status,
            notice: tab.notice,
            // `turn_start`, `prompt_queue`, `last_stop_ms`, `answer`,
            // `session` and `agent_running` are deliberately not exposed:
            // backend-internal, and timeline-only (arrives via `tab-status`).
            waiting: tab.waiting,
            is_active,
            pending_resume: tab.resume_pending,
            restored_session: tab.restored_session,
        }
    }
}

/// Replay bytes (base64) handed to a terminal view on attach, plus the stream
/// position the replay ends at so live chunks can be deduplicated against it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachStreamResponse {
    pub data: String,
    pub replay_end: u64,
}

/// `cwd` is the directory the new tab should start in (the renderer passes the
/// active tab's working directory); `None` or a stale path falls back to home.
#[tauri::command]
fn create_tab(state: State<'_, AppState>, cwd: Option<String>) -> Result<TabResponse, String> {
    state
        .tab_manager
        .create_tab(cwd)
        .map(|record| TabResponse::from_record(record, true))
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn close_tab(state: State<'_, AppState>, tab_id: String) -> Result<(), String> {
    state.tab_manager.close_tab(&tab_id).map_err(ipc_error)
}

/// The renderer dropped a dragged tab at `to_index` (remove-then-insert,
/// matching its own local array move): persist the order so a webview reload
/// restores the user's arrangement instead of the creation order.
#[tauri::command]
fn reorder_tab(state: State<'_, AppState>, tab_id: String, to_index: usize) -> Result<(), String> {
    state
        .tab_manager
        .reorder_tab(&tab_id, to_index)
        .map_err(ipc_error)
}

#[tauri::command]
fn list_tabs(state: State<'_, AppState>) -> Result<Vec<TabResponse>, String> {
    let active = state.tab_manager.active_id();
    Ok(state
        .tab_manager
        .list_tabs()
        .into_iter()
        .map(|tab| {
            let is_active = active.as_deref() == Some(tab.id.as_str());
            TabResponse::from_record(tab, is_active)
        })
        .collect())
}

/// Keystrokes / paste, base64 encoded (a JSON number array per paste would be
/// far more expensive on both sides).
#[tauri::command]
fn pty_input(state: State<'_, AppState>, tab_id: String, data: String) -> Result<(), String> {
    let bytes = BASE64
        .decode(&data)
        .map_err(|e| format!("invalid base64 input: {e}"))?;
    state
        .tab_manager
        .write_input(&tab_id, &bytes)
        .map_err(ipc_error)
}

#[tauri::command]
fn resize_pty(
    state: State<'_, AppState>,
    tab_id: String,
    rows: u16,
    cols: u16,
) -> Result<(), String> {
    state
        .tab_manager
        .resize_pty(&tab_id, rows, cols)
        .map_err(ipc_error)
}

/// Recent output of a tab (base64) plus the stream position that replay ends
/// at, and the signal to stream it live from now on. A terminal view calls
/// this when it mounts, which is what lets a webview reload rebuild its screen
/// instead of showing an empty terminal. The renderer compares `replay_end`
/// against each live chunk's `seq` so a re-attach does not write bytes twice.
#[tauri::command]
fn attach_stream(
    state: State<'_, AppState>,
    tab_id: String,
) -> Result<AttachStreamResponse, String> {
    let (data, replay_end) = state.tab_manager.attach_stream(&tab_id).map_err(ipc_error)?;
    Ok(AttachStreamResponse { data, replay_end })
}

/// The renderer unmounted this tab's view: stop emitting into a dead handler.
#[tauri::command]
fn detach_tab(state: State<'_, AppState>, tab_id: String) -> Result<(), String> {
    state.tab_manager.detach(&tab_id);
    Ok(())
}

/// Keep the View ▸ "Pinned Input Strip" checkbox in sync with the renderer's
/// persisted preference (reported at startup and on every toggle). The pref
/// lives in the renderer, so the native item cannot know it on its own.
#[tauri::command]
fn set_input_strip_checked(enabled: bool) {
    menu::set_input_strip_checked(enabled);
}

/// Open a link clicked in the terminal (http/https URL or file path) with the
/// system default browser/application.
#[tauri::command]
fn open_terminal_link(target: String) -> Result<(), String> {
    services::open_terminal_link(&target)
}

/// Relative path candidates seen in a tab's terminal, resolved against the
/// shell's live working directory. Only the ones that exist come back, keyed
/// by the candidate string the renderer sent; `cwd` lets the renderer cache
/// per directory. The filesystem lookups run off the UI thread.
#[derive(Debug, Serialize)]
struct ResolvedLinks {
    cwd: String,
    resolved: HashMap<String, String>,
}

#[tauri::command]
async fn resolve_terminal_links(
    state: State<'_, AppState>,
    tab_id: String,
    candidates: Vec<String>,
) -> Result<ResolvedLinks, String> {
    let manager = state.tab_manager.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let cwd = manager
            .live_cwd(&tab_id)
            .ok_or_else(|| format!("{TAB_GONE}{tab_id}"))?;
        Ok(ResolvedLinks {
            cwd: cwd.to_string_lossy().into_owned(),
            resolved: services::resolve_relative_links(&cwd, &candidates),
        })
    })
    .await
    .map_err(|err| format!("link resolve failed: {err}"))?
}

#[tauri::command]
fn has_active_process(state: State<'_, AppState>, tab_id: String) -> Result<bool, String> {
    Ok(state.tab_manager.has_active_process(&tab_id))
}

/// The user switched to this tab, so its notification has been seen. Never
/// errors on an unknown tab: a stale ack is harmless.
#[tauri::command]
fn ack_tab_notice(state: State<'_, AppState>, tab_id: String) -> Result<(), String> {
    state.tab_manager.ack_notice(&tab_id);
    Ok(())
}

/// The user cycled onto this tab with Ctrl+Tab: seeing it counts as reading
/// it, so its waiting marker goes out. Never errors on an unknown tab — a
/// stale ack is harmless (same contract as `ack_tab_notice`).
#[tauri::command]
fn ack_tab_waiting(state: State<'_, AppState>, tab_id: String) -> Result<(), String> {
    state.tab_manager.ack_waiting(&tab_id);
    Ok(())
}

/// The renderer switched tabs. Never errors on an unknown tab: a stale
/// report is harmless (same contract as `ack_tab_notice`). The registry
/// persist touches the disk, so run it on a blocking pool thread instead of
/// the webview's main event loop.
#[tauri::command]
async fn set_active_tab(state: State<'_, AppState>, tab_id: String) -> Result<(), String> {
    let manager = state.tab_manager.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || manager.set_active(&tab_id)).await;
    Ok(())
}

/// First activation of a restored tab: issue its pending `--resume`. Degrades
/// silently to a plain shell when the transcript is gone (see
/// `TabManager::resume_tab`); only a vanished tab is an error, and it carries
/// the `TAB_GONE` marker so the renderer can ignore it.
#[tauri::command]
fn resume_tab(state: State<'_, AppState>, tab_id: String) -> Result<(), String> {
    state.tab_manager.resume_tab(&tab_id).map_err(ipc_error)
}

/// The session's historical timeline rows (user prompts and AskUserQuestion
/// answers), oldest first, capped at `HISTORY_CAP`. Empty (not an error) when
/// the tab has no binding, the transcript is gone, or hooks were never
/// installed. The transcript scan can take milliseconds on a large file, so
/// it runs off the UI thread.
#[tauri::command]
async fn session_history(
    state: State<'_, AppState>,
    tab_id: String,
) -> Result<history::SessionHistory, String> {
    let record = state
        .tab_manager
        .record(&tab_id)
        .ok_or_else(|| format!("{TAB_GONE}{tab_id}"))?;
    let Some(binding) = record.session else {
        return Ok(history::SessionHistory { sid: String::new(), prompts: Vec::new() });
    };
    let sid = binding.sid.clone();
    let Some(path) = history::transcript_for(&binding, &record.cwd) else {
        return Ok(history::SessionHistory { sid, prompts: Vec::new() });
    };
    tauri::async_runtime::spawn_blocking(move || {
        history::history_rows(&path, history::HISTORY_CAP)
    })
    .await
    .map(|prompts| history::SessionHistory { sid, prompts })
    .map_err(|err| format!("history load failed: {err}"))
}

/// Ask the user to confirm quitting, then exit if they do. Shared by both
/// quit paths (the window close button and ⌘Q): quitting kills every tab,
/// so unlike a single-tab close it always asks. `quit_confirmed` lets the
/// `app.exit(0)` below re-enter `ExitRequested` without a second dialog.
fn confirm_quit(app: &AppHandle, quit_confirmed: Arc<AtomicBool>) {
    let handle = app.clone();
    app.dialog()
        .message("All open terminals will be closed. Quit clitab?")
        .title("Quit clitab")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancel)
        .show(move |quit| {
            if quit {
                quit_confirmed.store(true, Ordering::Relaxed);
                handle.exit(0);
            }
        });
}

/// Stretch the main window to the full height of its screen's work area:
/// the menu bar and Dock insets are per-user settings, so no static
/// `height` in tauri.conf.json can fill the screen. The configured size is
/// applied first and stays the fallback for when the work area cannot be
/// queried; the width keeps its configured value (clamped to the work area)
/// and re-centers horizontally, while the top edge lands flush under the
/// menu bar.
fn fill_work_area(app: &tauri::App) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let Ok(Some(monitor)) = window.current_monitor() else {
        return;
    };
    let Ok(inner) = window.inner_size() else {
        return;
    };
    let scale = monitor.scale_factor();
    let work = monitor.work_area();
    let work_width = work.size.width as f64 / scale;
    let width = (inner.width as f64 / scale).min(work_width);
    let x = work.position.x as f64 / scale + (work_width - width) / 2.0;
    let y = work.position.y as f64 / scale;
    let height = work.size.height as f64 / scale;
    let _ = window.set_size(tauri::LogicalSize::new(width, height));
    let _ = window.set_position(tauri::LogicalPosition::new(x, y));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let quit_confirmed = Arc::new(AtomicBool::new(false));

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .menu(menu::build)
        .on_menu_event({
            let quit_confirmed = quit_confirmed.clone();
            move |app, event| {
                if event.id().as_ref() == menu::QUIT {
                    // The custom Quit item (see menu.rs for why it is not the
                    // predefined one): confirm here, exit only on yes. The
                    // `app.exit(0)` re-enters `ExitRequested` below, where
                    // the flag lets it through without asking twice.
                    confirm_quit(app, quit_confirmed.clone());
                } else {
                    menu::forward(app, event.id().as_ref());
                }
            }
        })
        .on_window_event({
            let quit_confirmed = quit_confirmed.clone();
            move |window, event| {
                // Closing the window quits the app, so it gets the same
                // confirmation as the Quit menu item (handled in
                // `on_menu_event` above).
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    confirm_quit(window.app_handle(), quit_confirmed.clone());
                }
            }
        })
        .setup(|app| {
            fill_work_area(app);
            if let Ok(dir) = paste::image_dir(app.handle()) {
                paste::cleanup_stale(&dir, std::time::SystemTime::now());
            }
            let tab_manager = Arc::new(TabManager::new(app.handle().clone()));
            app.manage(AppState {
                tab_manager: tab_manager.clone(),
            });
            app.manage(update::UpdateState::default());

            // A shell that exits on its own (`exit`, a crash, ...) must not
            // leave a dead tab behind.
            let manager = tab_manager.clone();
            app.listen("tab-exit", move |event| {
                if let Ok(payload) = serde_json::from_str::<TabExitPayload>(event.payload()) {
                    manager.remove_session(&payload.tab_id);
                }
            });

            let service_state = Arc::new(Mutex::new(services::ServiceState::default()));
            #[cfg(target_os = "macos")]
            {
                // NSApp keeps the provider by unretained reference; leaking
                // the singleton is the cheapest way to outlive this scope.
                std::mem::forget(services::register(app.handle(), service_state.clone()));
                // UNUserNotificationCenter keeps its delegate by weak
                // reference: leak the singleton the same way.
                std::mem::forget(attention::init_notifications(app.handle()));
            }

            // The first tab is created shortly *after* startup: an app
            // launched from Finder only receives the service request once the
            // event loop runs, so waiting briefly lets that request become
            // the first tab instead of stacking on an unwanted home tab.
            // The wait must live on a thread — sleeping in `setup` would
            // block the very event loop that delivers the request.
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(
                    services::STARTUP_GRACE_MS,
                ));
                let pending = pty::lock(&service_state).settle();
                // Borrow through the state guard: `handle.state::<AppState>()`
                // hands out a reference that must outlive `manager`.
                let state = handle.state::<AppState>();
                let manager = &state.tab_manager;
                // A tab already exists only if the user beat the grace
                // (e.g. ⌘T while the webview was loading); don't stack.
                if !manager.list_tabs().is_empty() {
                    return;
                }
                // Restore wins over both other startup paths (spec Q3): the
                // previous run's sidebar comes back as-is, active tab's agent
                // session already resuming. A Finder request during the grace
                // becomes an EXTRA focused tab on top of the restore (spec
                // D5) — it never replaces a restored tab.
                if manager.restore_snapshot().is_some() {
                    if let Some(path) = pending {
                        services::open_tab(
                            &handle,
                            Some(path.to_string_lossy().into_owned()),
                            true,
                        );
                    }
                    return;
                }
                // No snapshot (first launch, or corrupt/old file): today's
                // behavior. The Finder service request wins; a normal launch
                // restores the last-used working directory (no file, or a
                // directory that has since vanished → `resolve_cwd` applies
                // the default fallback).
                let cwd = pending
                    .map(|p| p.to_string_lossy().into_owned())
                    .or_else(|| last_cwd::dir(&handle).and_then(|dir| last_cwd::load(&dir)));
                services::open_tab(&handle, cwd, false);
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            create_tab,
            close_tab,
            list_tabs,
            reorder_tab,
            pty_input,
            resize_pty,
            attach_stream,
            detach_tab,
            has_active_process,
            ack_tab_notice,
            ack_tab_waiting,
            set_active_tab,
            resume_tab,
            session_history,
            set_input_strip_checked,
            open_terminal_link,
            resolve_terminal_links,
            paste::clipboard_paste,
            paste::copy_text,
            hooks::check_hooks,
            update::check_for_update,
            update::download_update,
            update::open_update_installer
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(move |app_handle, event| {
            // Safety net for any exit request that still reaches the event
            // loop (e.g. the last window being destroyed): hold it until the
            // user confirms. A confirmed `app.exit(0)` re-enters here; the
            // flag lets that one through.
            if let RunEvent::ExitRequested { api, .. } = event {
                if !quit_confirmed.load(Ordering::Relaxed) {
                    api.prevent_exit();
                    confirm_quit(app_handle, quit_confirmed.clone());
                }
            }
        });
}

/// Typed mirror of the `tab-exit` payload, so the listener does not have to fish
/// through an untyped `serde_json::Value`.
#[derive(Debug, Deserialize)]
struct TabExitPayload {
    tab_id: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `src/types.ts` mirrors `TAB_GONE` as a literal: the renderer uses it to
    /// tell "the tab vanished mid-call" apart from a failure it must surface.
    #[test]
    fn missing_tabs_report_the_shared_marker() {
        let gone = ipc_error(ManagerError::NotFound("abc-123".into()));
        assert!(gone.starts_with(TAB_GONE), "{gone}");
        assert!(gone.contains("abc-123"), "the id should survive: {gone}");

        let real = ipc_error(ManagerError::Session(pty::session::SessionError::Pty(
            "boom".into(),
        )));
        assert!(
            !real.starts_with(TAB_GONE),
            "other failures must not match: {real}"
        );
        assert!(real.contains("boom"), "{real}");
    }

    use crate::status::{Notice, TabStatus};

    /// Pins the IPC contract for `src/types.ts`: camelCase, `kind`-tagged
    /// status, nulls (not absent keys) for missing protocol state, and the
    /// backend-internal `turn_start` never leaks.
    #[test]
    fn tab_response_serializes_protocol_state() {
        let record = TabRecord {
            id: "t1".into(),
            title: "Fix build".into(),
            cwd: "/tmp".into(),
            has_program_title: true,
            waiting: false,
            status: Some(TabStatus::Tool {
                name: "Bash".into(),
                since: 1700000000000,
            }),
            notice: None,
            answer: None,
            turn_start: Some(1700000000000),
            prompt_queue: Default::default(),
            last_stop_ms: None,
            session: None,
            agent_running: false,
            last_agent: None,
            last_agent_args: Vec::new(),
            agent_started_at: None,
            resume_pending: false,
            restored_session: false,
        };
        let json = serde_json::to_value(TabResponse::from_record(record, true)).unwrap();
        assert_eq!(
            json["status"],
            serde_json::json!({"kind": "tool", "name": "Bash", "since": 1700000000000u64})
        );
        assert_eq!(json["notice"], serde_json::Value::Null);
        assert_eq!(json["waiting"], serde_json::json!(false));
        assert!(json.get("turnStart").is_none());
        assert_eq!(json["isActive"], serde_json::json!(true));
        assert_eq!(json["pendingResume"], serde_json::json!(false));
        assert_eq!(json["restoredSession"], serde_json::json!(false));

        let idle = TabRecord {
            id: "t2".into(),
            title: "/tmp".into(),
            cwd: "/tmp".into(),
            has_program_title: false,
            waiting: false,
            status: None,
            notice: Some(Notice {
                msg: Some("needs permission".into()),
                at: 5,
            }),
            answer: None,
            turn_start: None,
            prompt_queue: Default::default(),
            last_stop_ms: None,
            session: None,
            agent_running: false,
            last_agent: None,
            last_agent_args: Vec::new(),
            agent_started_at: None,
            resume_pending: false,
            restored_session: false,
        };
        let json = serde_json::to_value(TabResponse::from_record(idle, true)).unwrap();
        assert_eq!(json["status"], serde_json::Value::Null);
        assert_eq!(
            json["notice"],
            serde_json::json!({"msg": "needs permission", "at": 5})
        );
    }

    /// The restore flags must reach the renderer inside `tab-created` /
    /// `list_tabs` payloads — lazy resume and history loading key off them.
    /// `session` and `agent_running` stay backend-internal.
    #[test]
    fn restore_flags_travel_in_the_response() {
        let record = TabRecord {
            id: "t3".into(),
            title: "Fix build".into(),
            cwd: "/proj".into(),
            has_program_title: true,
            waiting: false,
            status: None,
            notice: None,
            answer: None,
            turn_start: None,
            prompt_queue: Default::default(),
            last_stop_ms: None,
            session: None,
            agent_running: false,
            last_agent: None,
            last_agent_args: Vec::new(),
            agent_started_at: None,
            resume_pending: true,
            restored_session: true,
        };
        let json = serde_json::to_value(TabResponse::from_record(record, false)).unwrap();
        assert_eq!(json["isActive"], serde_json::json!(false));
        assert_eq!(json["pendingResume"], serde_json::json!(true));
        assert_eq!(json["restoredSession"], serde_json::json!(true));
        assert!(json.get("session").is_none());
        assert!(json.get("agentRunning").is_none());
    }
}
