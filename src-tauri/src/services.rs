//! Opening tabs from outside the renderer: the Finder "New clitab Tab Here"
//! service (NSServices, macOS only) and the delayed startup that lets a
//! cold launch land directly in the requested folder.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::osc::percent_decode;

/// How long startup waits for a Finder service request before creating the
/// default tab. The request can only be delivered once the event loop runs,
/// so this wait must not block `setup` itself (see the startup thread in
/// `lib.rs`).
pub const STARTUP_GRACE_MS: u64 = 400;

/// Cold-start handshake between the service handler and the startup thread.
/// Both sides hold the mutex, so a request is either stashed (before settle)
/// or answered immediately (after) — it can never be lost in between.
#[derive(Default)]
pub struct ServiceState {
    /// Path requested during the startup grace; the latest one wins.
    pending: Option<PathBuf>,
    /// True once the startup thread has decided what the first tab is.
    settled: bool,
}

impl ServiceState {
    /// Hand a requested path to the state machine. Returns `Some(path)` when
    /// the app is already up (caller must open the tab now), `None` when the
    /// path was stashed for the startup thread.
    pub fn offer(&mut self, path: PathBuf) -> Option<PathBuf> {
        if self.settled {
            Some(path)
        } else {
            self.pending = Some(path);
            None
        }
    }

    /// Startup grace elapsed: mark settled and take the stashed path (if any).
    pub fn settle(&mut self) -> Option<PathBuf> {
        self.settled = true;
        self.pending.take()
    }
}

/// Normalize whatever string the pasteboard carried into a filesystem path:
/// the first non-empty line (multi-selection puts several), `file://` URLs
/// resolved through the shared file-URL parser, anything else taken literally.
pub fn target_from_raw(raw: &str) -> Option<PathBuf> {
    let first = raw.lines().map(str::trim).find(|line| !line.is_empty())?;
    if first.starts_with("file://") {
        return file_url_path(first);
    }
    Some(PathBuf::from(first))
}

/// Resolve a URL string to a filesystem path through NSURL, which understands
/// both the file-reference URLs (`file:///.file/id=<vol>.<fid>`) that
/// pasteboards carry and percent-encoding in ordinary `file://` URLs. `None`
/// when the string does not parse as a URL or carries no path; callers fall
/// back to the pure string parser. Shared by the Finder service and the
/// clipboard paste path so the two cannot drift.
#[cfg(target_os = "macos")]
pub(crate) fn resolve_file_url(raw: &str) -> Option<String> {
    use objc2_foundation::{NSString, NSURL};
    let url = NSURL::URLWithString(&NSString::from_str(raw))?;
    url.path().map(|p| p.to_string())
}

/// What a right-click target means for a new tab: a directory opens as-is;
/// anything else (a file, or a path that no longer exists) defers to its
/// parent — `resolve_cwd` in the manager applies the home fallback for stale
/// parents, so this function must not fail on those.
pub fn classify_path(path: &Path) -> Option<PathBuf> {
    if path.is_dir() {
        Some(path.to_path_buf())
    } else {
        path.parent().map(PathBuf::from)
    }
}

/// Create a tab from outside the renderer (startup thread or Finder service)
/// and announce it. The renderer merges `tab-created` with its `list_tabs`
/// snapshot using the same id-dedup as its own `createTab`, so the order of
/// "event" vs. "webview mounted" does not matter. `focus` additionally brings
/// the window to the front — wanted for the service path, not for startup
/// (the window is already coming up).
pub fn open_tab(app: &tauri::AppHandle, cwd: Option<String>, focus: bool) {
    use tauri::{Emitter, Manager};
    use tauri_plugin_dialog::DialogExt;

    let manager = &app.state::<crate::AppState>().tab_manager;
    match manager.create_tab(cwd) {
        Ok(record) => {
            // Backend-created tabs (startup fallback, Finder service) are
            // always the focused one.
            let _ = app.emit("tab-created", crate::TabResponse::from_record(record, true));
            if focus {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.unminimize();
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
        }
        Err(e) => {
            // Same contract as the old synchronous startup path: without a
            // PTY the window is useless, so say so out loud.
            eprintln!("clitab: failed to open a terminal tab: {e}");
            app.dialog()
                .message(format!("Could not start a terminal session:\n{e}"))
                .title("clitab")
                .show(|_| {});
        }
    }
}

/// Open a link clicked in the terminal: http(s) URLs go to the default browser,
/// absolute/`~` file paths (including optional `:line[:col]` suffixes and
/// shell-escaped spaces) to the default application.
pub fn open_terminal_link(raw: &str) -> Result<(), String> {
    let target = raw.trim();
    if target.is_empty() {
        return Err("empty link".to_string());
    }
    if is_http_url(target) {
        return launch_with_default_app(target);
    }
    if let Some(path) = file_url_path(target) {
        return open_file_path(&path);
    }
    if !is_absolute_or_home(target) {
        return Err(format!("unsupported link: {target}"));
    }
    let candidates = file_path_candidates(target);
    let Some(path) = first_existing(&candidates) else {
        return Err(format!("path does not exist: {}", candidates[0].display()));
    };
    open_file_path(path)
}

fn open_file_path(path: &Path) -> Result<(), String> {
    if !path.exists() {
        return Err(format!("path does not exist: {}", path.display()));
    }
    let target = path
        .to_str()
        .ok_or_else(|| format!("path is not valid UTF-8: {}", path.display()))?;
    launch_with_default_app(target)
}

fn is_http_url(target: &str) -> bool {
    let has_scheme = ["http://", "https://"].iter().any(|scheme| {
        target
            .get(..scheme.len())
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(scheme))
            && target.len() > scheme.len()
    });
    has_scheme && !target.chars().any(|c| c.is_whitespace() || c.is_control())
}

fn file_url_path(target: &str) -> Option<PathBuf> {
    let rest = target.strip_prefix("file://")?;
    let after_host = if rest.starts_with('/') {
        rest
    } else {
        // file://localhost/tmp/x — drop the authority, keep the absolute path.
        &rest[rest.find('/')?..]
    };
    let decoded = percent_decode(after_host.split(['?', '#']).next().unwrap_or(after_host));
    (!decoded.is_empty()).then(|| PathBuf::from(decoded))
}

fn strip_trailing_number(path: &str) -> Option<&str> {
    let idx = path.rfind(':')?;
    let suffix = &path[idx + 1..];
    (!suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit())).then(|| &path[..idx])
}

fn strip_line_suffix(path: &str) -> &str {
    let Some(first) = strip_trailing_number(path) else {
        return path;
    };
    strip_trailing_number(first).unwrap_or(first)
}

fn expand_home(raw: &str) -> Option<PathBuf> {
    if raw != "~" && !raw.starts_with("~/") {
        return None;
    }
    let home = std::env::var_os("HOME")?;
    let rest = raw.strip_prefix('~').unwrap_or(raw).trim_start_matches('/');
    Some(PathBuf::from(home).join(rest))
}

fn file_path_candidates(raw: &str) -> Vec<PathBuf> {
    let mut variants: Vec<String> = vec![raw.to_string()];
    let stripped = strip_line_suffix(raw);
    if stripped != raw {
        variants.push(stripped.to_string());
    }
    let unescaped = raw.replace("\\ ", " ");
    if unescaped != raw {
        variants.push(unescaped.clone());
        let stripped_unescaped = strip_line_suffix(&unescaped);
        if stripped_unescaped != unescaped {
            variants.push(stripped_unescaped.to_string());
        }
    }
    variants
        .into_iter()
        .map(|candidate| expand_home(&candidate).unwrap_or_else(|| PathBuf::from(candidate)))
        .collect()
}

fn is_absolute_or_home(target: &str) -> bool {
    target.starts_with('/') || target.starts_with('~')
}

fn first_existing(candidates: &[PathBuf]) -> Option<&PathBuf> {
    candidates.iter().find(|path| path.exists())
}

/// How many candidates one resolve request may carry; a single terminal line
/// stays far below this, and the cap keeps a hostile buffer from turning a
/// hover into thousands of stat calls.
const MAX_RELATIVE_CANDIDATES: usize = 64;
const MAX_RELATIVE_CANDIDATE_LEN: usize = 512;

/// Resolve relative path candidates against `cwd`, keeping only the ones that
/// exist. Keys are the candidate strings exactly as sent; values are absolute
/// paths the renderer can hand to `open_terminal_link` (which deliberately
/// refuses relative targets). Absolute/`~` candidates are skipped: those keep
/// the unchecked behavior of an absolute link.
pub fn resolve_relative_links(cwd: &Path, candidates: &[String]) -> HashMap<String, String> {
    let mut resolved = HashMap::new();
    for raw in candidates.iter().take(MAX_RELATIVE_CANDIDATES) {
        let candidate = raw.trim();
        if candidate.is_empty()
            || candidate.len() > MAX_RELATIVE_CANDIDATE_LEN
            || candidate.contains('\0')
            || is_absolute_or_home(candidate)
        {
            continue;
        }
        let variants: Vec<PathBuf> = file_path_candidates(candidate)
            .into_iter()
            .map(|variant| cwd.join(variant))
            .collect();
        if let Some(path) =
            first_existing(&variants).and_then(|path| path.to_str().map(str::to_string))
        {
            resolved.insert(raw.clone(), path);
        }
    }
    resolved
}

fn launch_with_default_app(target: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = std::process::Command::new("open");
        command.arg(target);
        command
    };
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = std::process::Command::new("cmd");
        command.args(["/C", "start", "", target]);
        command
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = {
        let mut command = std::process::Command::new("xdg-open");
        command.arg(target);
        command
    };
    let status = command
        .status()
        .map_err(|e| format!("failed to launch opener: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("failed to open {target}: {status}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percent_decodes_paths() {
        assert_eq!(percent_decode("/Users/x/a%20b"), "/Users/x/a b");
        assert_eq!(percent_decode("/Users/x/%E6%88%91"), "/Users/x/我");
        assert_eq!(percent_decode("100%"), "100%"); // dangling % stays literal
        assert_eq!(percent_decode("%zz"), "%zz"); // malformed escape stays literal
    }

    #[test]
    fn file_urls_become_paths() {
        assert_eq!(
            target_from_raw("file:///tmp/a%20dir/").unwrap(),
            PathBuf::from("/tmp/a dir/")
        );
        assert_eq!(target_from_raw("/tmp/plain").unwrap(), PathBuf::from("/tmp/plain"));
    }

    #[test]
    fn first_line_wins_for_multi_selection() {
        assert_eq!(
            target_from_raw("file:///tmp/one\nfile:///tmp/two").unwrap(),
            PathBuf::from("/tmp/one")
        );
    }

    #[test]
    fn empty_input_is_rejected() {
        assert_eq!(target_from_raw(""), None);
        assert_eq!(target_from_raw("\n  \n"), None);
    }

    #[test]
    fn directories_pass_through_files_become_parent() {
        let dir = std::env::temp_dir();
        assert_eq!(classify_path(&dir).unwrap(), dir);

        let file = dir.join("clitab-classify-test");
        std::fs::write(&file, b"x").unwrap();
        assert_eq!(classify_path(&file).unwrap(), dir);
        std::fs::remove_file(&file).unwrap();
    }

    #[test]
    fn missing_paths_pass_through() {
        // Neither dir nor file: hand back the parent so `resolve_cwd` can
        // apply its home fallback; classification must not fail here.
        assert_eq!(
            classify_path(Path::new("/clitab-no-such/file")).unwrap(),
            PathBuf::from("/clitab-no-such")
        );
    }

    #[test]
    fn offer_before_settle_stashes_and_settle_returns_it() {
        let mut state = ServiceState::default();
        assert_eq!(state.offer(PathBuf::from("/a")), None);
        assert_eq!(state.settle().unwrap(), PathBuf::from("/a"));
    }

    #[test]
    fn offer_after_settle_returns_immediately() {
        let mut state = ServiceState::default();
        state.settle();
        assert_eq!(state.offer(PathBuf::from("/b")).unwrap(), PathBuf::from("/b"));
    }

    #[test]
    fn last_pending_wins_and_settle_is_one_shot() {
        let mut state = ServiceState::default();
        state.offer(PathBuf::from("/a"));
        state.offer(PathBuf::from("/b"));
        assert_eq!(state.settle().unwrap(), PathBuf::from("/b"));
        assert_eq!(state.settle(), None);
    }

    #[test]
    fn recognizes_http_urls_only_with_a_body() {
        assert!(is_http_url("http://example.com"));
        assert!(is_http_url("HTTPS://example.com/a?b=1"));
        assert!(!is_http_url("http://"));
        assert!(!is_http_url("https://exa mple.com"));
        assert!(!is_http_url("/tmp/example.com"));
        assert!(!is_http_url("file:///tmp/x"));
    }

    #[test]
    fn strips_optional_line_and_column_suffixes() {
        assert_eq!(strip_line_suffix("/tmp/a.ts"), "/tmp/a.ts");
        assert_eq!(strip_line_suffix("/tmp/a.ts:12"), "/tmp/a.ts");
        assert_eq!(strip_line_suffix("/tmp/a.ts:12:5"), "/tmp/a.ts");
        assert_eq!(strip_line_suffix("/tmp/a:12.ts"), "/tmp/a:12.ts");
    }

    #[test]
    fn expands_tilde_paths() {
        let home = std::env::var_os("HOME").unwrap();
        assert_eq!(expand_home("~").unwrap(), PathBuf::from(&home));
        assert_eq!(expand_home("~/notes.txt").unwrap(), PathBuf::from(&home).join("notes.txt"));
        assert_eq!(expand_home("~other/notes.txt"), None);
        assert_eq!(expand_home("/tmp/notes.txt"), None);
    }

    #[test]
    fn file_candidates_handle_escaped_spaces_and_line_suffixes() {
        let candidates = file_path_candidates("/tmp/a\\ b.ts:12:5");
        assert_eq!(candidates[0], PathBuf::from("/tmp/a\\ b.ts:12:5"));
        assert_eq!(candidates[1], PathBuf::from("/tmp/a\\ b.ts"));
        assert_eq!(candidates[2], PathBuf::from("/tmp/a b.ts:12:5"));
        assert_eq!(candidates[3], PathBuf::from("/tmp/a b.ts"));
    }

    #[test]
    fn file_urls_resolve_to_paths() {
        assert_eq!(
            file_url_path("file:///tmp/a%20dir/file.ts#L1").unwrap(),
            PathBuf::from("/tmp/a dir/file.ts")
        );
        assert_eq!(
            file_url_path("file://localhost/tmp/x").unwrap(),
            PathBuf::from("/tmp/x")
        );
        assert_eq!(file_url_path("https://example.com"), None);
    }

    #[test]
    fn unsupported_links_are_rejected_before_launching() {
        assert!(open_terminal_link("").is_err());
        assert!(open_terminal_link("javascript:alert(1)").is_err());
        assert!(open_terminal_link("relative/file.ts").is_err());
        assert!(open_terminal_link("/clitab-no-such/file.ts").is_err());
    }

    #[test]
    fn relative_candidates_resolve_only_when_they_exist() {
        let cwd = Path::new(env!("CARGO_MANIFEST_DIR"));
        let resolved = resolve_relative_links(
            cwd,
            &[
                "Cargo.toml".to_string(),
                "src/lib.rs".to_string(),
                "src/no-such-file.ts".to_string(),
                "README.md/README.zh-CN.md".to_string(),
            ],
        );
        assert_eq!(
            resolved.get("Cargo.toml").map(String::as_str),
            cwd.join("Cargo.toml").to_str()
        );
        assert_eq!(
            resolved.get("src/lib.rs").map(String::as_str),
            cwd.join("src/lib.rs").to_str()
        );
        assert!(!resolved.contains_key("src/no-such-file.ts"));
        assert!(!resolved.contains_key("README.md/README.zh-CN.md"));
    }

    #[test]
    fn relative_candidates_reject_what_is_not_relative() {
        let cwd = Path::new(env!("CARGO_MANIFEST_DIR"));
        let resolved = resolve_relative_links(
            cwd,
            &[
                "/etc/hosts".to_string(),
                "~/notes.txt".to_string(),
                "  ".to_string(),
                "a\0b".to_string(),
                "x".repeat(MAX_RELATIVE_CANDIDATE_LEN + 1),
            ],
        );
        assert!(resolved.is_empty(), "{resolved:?}");
    }

    #[test]
    fn relative_candidates_may_leave_the_cwd() {
        let cwd = Path::new(env!("CARGO_MANIFEST_DIR"));
        let resolved = resolve_relative_links(cwd, &["../src-tauri/Cargo.toml".to_string()]);
        assert_eq!(
            resolved.get("../src-tauri/Cargo.toml").map(String::as_str),
            cwd.join("../src-tauri/Cargo.toml").to_str()
        );
    }

    #[test]
    fn relative_candidates_handle_escaped_spaces() {
        let dir = std::env::temp_dir().join("clitab-relative-escape");
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("a b.ts");
        std::fs::write(&file, b"x").unwrap();
        let resolved = resolve_relative_links(&dir, &["a\\ b.ts".to_string()]);
        assert_eq!(resolved.get("a\\ b.ts").map(String::as_str), file.to_str());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

/// The NSServices provider: an ObjC class created at runtime with objc2.
/// Registered from `lib.rs` setup; `Info.plist` declares the matching
/// `openTab` service so Finder shows "New clitab Tab Here".
#[cfg(target_os = "macos")]
mod provider {
    use super::{classify_path, open_tab, target_from_raw, ServiceState};
    use objc2::rc::Retained;
    use objc2::runtime::{Bool, NSObject};
    use objc2::{define_class, msg_send, AnyThread, DefinedClass, MainThreadMarker};
    use objc2_app_kit::{
        NSApplication, NSPasteboard, NSPasteboardTypeFileURL, NSPasteboardTypeString,
    };
    use objc2_foundation::NSString;
    use std::sync::{Arc, Mutex};
    use tauri::AppHandle;

    pub(crate) struct ProviderIvars {
        app: AppHandle,
        state: Arc<Mutex<ServiceState>>,
    }

    define_class!(
        // SAFETY: `NSObject` has no subclassing requirements, the ivars are
        // `Send + Sync`, and the class does not implement `Drop`. Left
        // any-thread (not `MainThreadOnly`) so the type stays `Send + Sync`
        // for the caller that keeps it alive.
        #[unsafe(super(NSObject))]
        #[name = "ClitabServices"]
        #[ivars = ProviderIvars]
        pub(crate) struct ServicesProvider;

        impl ServicesProvider {
            /// Finder → Services → "New clitab Tab Here". The selector MUST
            /// be the three-argument `openTab:userData:error:`: AppKit only
            /// dispatches to `<name>:userData:error:` (or `<name>::`) — the
            /// two-argument form registers fine and shows the menu item but
            /// is never invoked. The error out-param stays untouched:
            /// returning `NO` ("not handled") is the spec'd failure mode.
            #[unsafe(method(openTab:userData:error:))]
            fn open_tab_service(
                &self,
                pboard: &NSPasteboard,
                _user_data: Option<&NSString>,
                _error: *mut *mut NSString,
            ) -> Bool {
                let Some(path) = read_pasteboard_path(pboard)
                    .as_deref()
                    .and_then(target_from_raw)
                    .and_then(|p| classify_path(&p))
                else {
                    return Bool::NO;
                };
                let ivars = self.ivars();
                // Settled → open now; still within the startup grace → stash
                // for the startup thread, which turns it into the first tab.
                if let Some(path) = crate::pty::lock(&ivars.state).offer(path) {
                    open_tab(&ivars.app, Some(path.to_string_lossy().into_owned()), true);
                }
                Bool::YES
            }
        }
    );

    impl ServicesProvider {
        fn new(app: AppHandle, state: Arc<Mutex<ServiceState>>) -> Retained<Self> {
            let this = Self::alloc().set_ivars(ProviderIvars { app, state });
            // SAFETY: plain `NSObject` initialization of a fresh allocation.
            unsafe { msg_send![super(this), init] }
        }
    }

    /// First usable path on the pasteboard: the file URL (what Finder writes
    /// for file selections) or, failing that, the plain-text path string
    /// (both types are declared in `Info.plist`'s `NSSendTypes`).
    fn read_pasteboard_path(pboard: &NSPasteboard) -> Option<String> {
        // SAFETY: reading two `extern static` pasteboard-type constants.
        let (file_url, string) = unsafe { (&*NSPasteboardTypeFileURL, &*NSPasteboardTypeString) };
        let fu = pboard
            .stringForType(file_url)
            .map(|s| s.to_string())
            // The services pasteboard carries file *reference* URLs
            // (file:///.file/id=…); only NSURL resolves those to a path.
            .map(|raw| super::resolve_file_url(&raw).unwrap_or(raw));
        let st = pboard.stringForType(string).map(|s| s.to_string());
        fu.or(st)
    }

    #[cfg(test)]
    mod tests {
        use super::ServicesProvider;
        use objc2::runtime::Bool;
        use objc2::{msg_send, sel, ClassType};

        /// The services pasteboard carries file *reference* URLs
        /// (`file:///.file/id=<vol>.<fid>`) — verified on macOS 15 with real
        /// Finder clicks. String surgery turns those into garbage (`/.file`);
        /// only NSURL resolves them to the actual path, and it percent-decodes
        /// while at it.
        #[test]
        fn file_urls_resolve_through_nsurl() {
            use crate::services::resolve_file_url;
            use objc2_foundation::{NSString, NSURL};
            assert_eq!(resolve_file_url("file:///tmp").as_deref(), Some("/tmp"));
            assert_eq!(
                resolve_file_url("file:///tmp/a%20b").as_deref(),
                Some("/tmp/a b")
            );
            // The field failure, pinned end to end: convert a path URL to
            // the file-reference form the services pasteboard actually
            // carries (file:///.file/id=…), then resolve it back.
            let reference = NSURL::fileURLWithPath(&NSString::from_str("/tmp"))
                .fileReferenceURL().unwrap()
                .absoluteString().unwrap()
                .to_string();
            assert!(reference.starts_with("file:///.file/id="), "{reference}");
            assert_eq!(resolve_file_url(&reference).as_deref(), Some("/tmp"));
        }

        /// AppKit dispatches a service only to `<name>:userData:error:` (or
        /// the unnamed `<name>::` fallback) — a provider exposing only the
        /// two-argument `<name>:userData:` form shows the Finder menu item
        /// but is never invoked (verified on macOS 15: real Finder clicks
        /// produced zero handler calls). Pin the selector the dispatcher
        /// actually looks up.
        #[test]
        fn provider_implements_the_dispatched_service_selector() {
            let cls = ServicesProvider::class();
            // SAFETY: plain `+instancesRespondToSelector:` query on a
            // registered class object.
            let responds: Bool =
                unsafe { msg_send![cls, instancesRespondToSelector: sel!(openTab:userData:error:)] };
            assert!(
                responds.as_bool(),
                "AppKit never dispatches to a provider lacking openTab:userData:error:"
            );
        }
    }

    /// Make `NSApp` route service requests to a fresh provider. Must run on
    /// the main thread before the event loop starts pumping (Tauri `setup`).
    /// The caller must keep the returned provider alive: `servicesProvider`
    /// is an unretained reference.
    pub(crate) fn register(
        app: &AppHandle,
        state: Arc<Mutex<ServiceState>>,
    ) -> Retained<ServicesProvider> {
        let mtm =
            MainThreadMarker::new().expect("services registration must happen on the main thread");
        let provider = ServicesProvider::new(app.clone(), state);
        // SAFETY: main thread (marker above); the provider is handed back to
        // the caller, so it outlives this assignment.
        unsafe { NSApplication::sharedApplication(mtm).setServicesProvider(Some(&provider)) };
        provider
    }
}

#[cfg(target_os = "macos")]
pub(crate) use provider::register;
