//! Per-tab shell integration setup.
//!
//! The previous implementation typed `. /tmp/.clitab_integration.sh\n` into the
//! PTY 300 ms after spawning the shell. That shows up in the terminal, clobbers
//! whatever the user had already typed, races between tabs over one shared temp
//! file, and silently does nothing when the shell is busy at that moment.
//!
//! Instead we hand the shell an rc file that it reads *by itself* on startup:
//!
//!   * bash -> `bash --rcfile <wrapper>`
//!   * zsh  -> `zsh -l` with `ZDOTDIR=<wrapper dir>`
//!
//! A Finder-launched app inherits launchd's minimal PATH, so the shells must
//! come up the way a terminal emulator starts them: as login shells, letting
//! path_helper (`/etc/zprofile`, `/etc/profile`) and the user's profile
//! restore the full PATH. zsh gets `-l`; bash 3.2 ignores `--rcfile` in login
//! mode, so its wrapper sources `/etc/profile` itself.
//!
//! The user's own `.zshenv`, `.zprofile` and `.zlogin` are linked into the zsh
//! wrapper directory, so zsh's startup order is preserved.
//!
//! Each tab gets its own directory under the system temp dir, removed when the
//! session is dropped. Unsupported shells are left completely untouched.

use std::fs;
use std::path::{Path, PathBuf};

/// Sourced after the user's own rc file. Reports the working directory on every
/// prompt (OSC 7) and, when the previous command looked like an agent CLI
/// (`claude`, `qodercli`), signals that the assistant's turn is over (OSC 9).
/// The event name stays `claude-done` for both agents — it is a protocol-level
/// identifier, not a brand statement. When an agent binary is launched as the
/// command itself, preexec also announces the launch (OSC 9 `<agent>-start`)
/// so a never-prompted agent still restores.
const ZSH_SNIPPET: &str = r#"# clitab shell integration
_clitab_claude_running=0
_clitab_preexec() {
    # zsh hands preexec_functions the typed line as $1 and the
    # alias-expanded line as $2: `qoderd` must reach the strict binary match
    # as `qoder --yolo`, or the launch signal (and its args) never fires.
    local _clitab_cmd="${2:-$1}"
    case "$_clitab_cmd" in
        *[cC]laude*|*[qQ]oder*) _clitab_claude_running=1 ;;
    esac
    _clitab_agent_start "$_clitab_cmd"
}
_clitab_agent_start() {
    # Strict launch signal: only the agent binary itself — the command's
    # first word, basename-compared — may announce a start, because restore
    # relaunches it. `vim claude.md` matches the loose glob above (harmless:
    # a title revert) but must never trigger a relaunch. `qodercli`
    # normalizes to the protocol name `qoder`. Any leading arguments are
    # carried along so restore can replay launch flags such as `--yolo`.
    local _clitab_bin="${1%% *}"
    _clitab_bin="${_clitab_bin##*/}"
    local _clitab_rest=""
    case "$1" in
        *" "*) _clitab_rest="${1#* }" ;;
    esac
    case "$_clitab_bin" in
        claude|qoder|qodercli)
            local _clitab_agent="$_clitab_bin"
            [[ $_clitab_agent == qodercli ]] && _clitab_agent=qoder
            if [[ -n $_clitab_rest ]]; then
                printf '\e]9;%s-start %s\e\\' "$_clitab_agent" "$_clitab_rest"
            else
                printf '\e]9;%s-start\e\\' "$_clitab_agent"
            fi
            ;;
    esac
}
_clitab_precmd() {
    printf '\e]7;file://%s%s\e\\' "$(hostname)" "$PWD"
    if [[ $_clitab_claude_running -eq 1 ]]; then
        _clitab_claude_running=0
        printf '\e]9;claude-done\e\\'
    fi
}
typeset -ga preexec_functions precmd_functions
preexec_functions+=(_clitab_preexec)
precmd_functions+=(_clitab_precmd)
"#;

const BASH_SNIPPET: &str = r#"# clitab shell integration
_clitab_claude_running=0
_clitab_preexec() {
    # The DEBUG trap passes "$BASH_COMMAND" so the function reads "$1" like
    # its zsh twin (and is directly callable from tests).
    case "$1" in
        *[cC]laude*|*[qQ]oder*) _clitab_claude_running=1 ;;
    esac
    _clitab_agent_start "$1"
}
_clitab_agent_start() {
    # Strict launch signal — see the zsh snippet for the rationale.
    local _clitab_bin="${1%% *}"
    _clitab_bin="${_clitab_bin##*/}"
    local _clitab_rest=""
    case "$1" in
        *" "*) _clitab_rest="${1#* }" ;;
    esac
    case "$_clitab_bin" in
        claude|qoder|qodercli)
            local _clitab_agent="$_clitab_bin"
            [[ $_clitab_agent == qodercli ]] && _clitab_agent=qoder
            if [[ -n $_clitab_rest ]]; then
                printf '\e]9;%s-start %s\e\\' "$_clitab_agent" "$_clitab_rest"
            else
                printf '\e]9;%s-start\e\\' "$_clitab_agent"
            fi
            ;;
    esac
}
_clitab_prompt() {
    printf '\e]7;file://%s%s\e\\' "$(hostname)" "$PWD"
    if [[ $_clitab_claude_running -eq 1 ]]; then
        _clitab_claude_running=0
        printf '\e]9;claude-done\e\\'
    fi
}
trap '_clitab_preexec "$BASH_COMMAND"' DEBUG
PROMPT_COMMAND="_clitab_prompt${PROMPT_COMMAND:+; $PROMPT_COMMAND}"
"#;

/// Files zsh reads before `.zshrc`; linked into the wrapper dir so the user's
/// PATH / completions / prompt framework keep working.
const ZSH_PASSTHROUGH: [&str; 3] = [".zshenv", ".zprofile", ".zlogin"];

/// Everything the caller needs to spawn an integrated shell.
pub struct Prepared {
    pub shell: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    /// Directory to delete once the session goes away.
    pub dir: Option<PathBuf>,
}

impl Prepared {
    pub fn cleanup(&self) {
        if let Some(dir) = &self.dir {
            let _ = fs::remove_dir_all(dir);
        }
    }

    fn plain(shell: &str) -> Self {
        Self {
            shell: shell.to_string(),
            args: Vec::new(),
            env: Vec::new(),
            dir: None,
        }
    }
}

/// Build the integration for `shell_path` (normally `$SHELL`).
pub fn prepare(tab_id: &str, shell_path: &str) -> Prepared {
    let name = Path::new(shell_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();

    match name.as_str() {
        "zsh" => zsh(tab_id, shell_path),
        "bash" => bash(tab_id, shell_path),
        // fish / nu / dash / ...: never inject what we cannot express.
        _ => Prepared::plain(shell_path),
    }
}

fn wrapper_dir(tab_id: &str) -> Option<PathBuf> {
    // Sanitize rather than truncate: two tabs must never share a directory, or
    // closing one would delete the rc file the other is still reading.
    let slug: String = tab_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let dir = std::env::temp_dir().join(format!("clitab-{slug}"));
    match fs::create_dir_all(&dir) {
        Ok(()) => Some(dir),
        // Failing to create the wrapper dir must not stop a tab from opening.
        Err(_) => None,
    }
}

fn bash(tab_id: &str, shell_path: &str) -> Prepared {
    let Some(dir) = wrapper_dir(tab_id) else {
        return Prepared::plain(shell_path);
    };

    // An interactive non-login bash only reads ~/.bashrc, and `--rcfile`
    // overrides exactly that. Source /etc/profile (what a login bash runs
    // first; on macOS it invokes path_helper to build the full PATH) and then
    // the first rc file the user actually has. `bash --login` is not an
    // option: bash 3.2 ignores --rcfile in login mode, losing these hooks.
    let contents = "\
# clitab shell integration wrapper
[ -r /etc/profile ] && . /etc/profile
for __clitab_rc in \"$HOME/.bashrc\" \"$HOME/.bash_profile\" \"$HOME/.bash_login\" \"$HOME/.profile\"; do
    if [ -f \"$__clitab_rc\" ]; then
        . \"$__clitab_rc\"
        break
    fi
done
unset __clitab_rc
"
    .to_string()
        + BASH_SNIPPET;

    let rc_path = dir.join("bashrc");
    if fs::write(&rc_path, contents).is_err() {
        let _ = fs::remove_dir_all(&dir);
        return Prepared::plain(shell_path);
    }

    Prepared {
        shell: shell_path.to_string(),
        args: vec![String::from("--rcfile"), rc_path.display().to_string()],
        env: vec![(String::from("CLITAB_SHELL_INTEGRATION"), String::from("1"))],
        dir: Some(dir),
    }
}

/// Resolve the user's real ZDOTDIR from the app's environment. When the app
/// was launched from an already-integrated shell (e.g. `npm run tauri dev` run
/// inside a tab), the inherited ZDOTDIR points at that tab's wrapper dir and
/// CLITAB_ZDOTDIR carries the real one — trusting ZDOTDIR there would chain
/// the new wrapper to the old one, which then sources itself until zsh aborts
/// with "job table full or recursion limit exceeded".
fn real_zdotdir(get: impl Fn(&str) -> Option<String>) -> String {
    get("CLITAB_ZDOTDIR")
        .or_else(|| get("ZDOTDIR"))
        .or_else(|| get("HOME"))
        .unwrap_or_else(|| "/".to_string())
}

fn zsh(tab_id: &str, shell_path: &str) -> Prepared {
    let real_zdotdir = real_zdotdir(|k| std::env::var(k).ok());

    let Some(dir) = wrapper_dir(tab_id) else {
        return Prepared::plain(shell_path);
    };

    for file in ZSH_PASSTHROUGH {
        let source = Path::new(&real_zdotdir).join(file);
        if source.is_file() {
            let _ = link_file(&source, &dir.join(file));
        }
    }

    let contents = "\
# clitab shell integration wrapper
[[ -f \"${CLITAB_ZDOTDIR}/.zshrc\" ]] && source \"${CLITAB_ZDOTDIR}/.zshrc\"
"
    .to_string()
        + ZSH_SNIPPET;

    if fs::write(dir.join(".zshrc"), contents).is_err() {
        let _ = fs::remove_dir_all(&dir);
        return Prepared::plain(shell_path);
    }

    Prepared {
        shell: shell_path.to_string(),
        // Login shell: without -l, zsh skips /etc/zprofile (path_helper) and
        // ~/.zprofile, leaving a GUI-launched app's shell with launchd's
        // minimal PATH.
        args: vec![String::from("-l")],
        env: vec![
            (String::from("CLITAB_ZDOTDIR"), real_zdotdir),
            (String::from("ZDOTDIR"), dir.display().to_string()),
            (String::from("CLITAB_SHELL_INTEGRATION"), String::from("1")),
        ],
        dir: Some(dir),
    }
}

/// Symlink where the platform supports it, otherwise copy the file.
fn link_file(source: &Path, target: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(source, target)
    }
    #[cfg(not(unix))]
    {
        fs::copy(source, target).map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unsupported_shell_is_left_alone() {
        let prepared = prepare("aaaa-bbbb", "/usr/bin/fish");
        assert!(prepared.args.is_empty());
        assert!(prepared.env.is_empty());
        assert!(prepared.dir.is_none());
        assert_eq!(prepared.shell, "/usr/bin/fish");
    }

    #[test]
    fn bash_wrapper_sources_user_rc_then_snippet() {
        let prepared = prepare("1111-2222", "/bin/bash");
        assert_eq!(prepared.args.first().map(String::as_str), Some("--rcfile"));
        assert!(prepared
            .env
            .iter()
            .any(|(k, v)| k == "CLITAB_SHELL_INTEGRATION" && v == "1"));

        let dir = prepared.dir.clone().expect("wrapper dir");
        let contents = fs::read_to_string(dir.join("bashrc")).expect("rc file");
        assert!(contents.contains(".bashrc"), "must source the user's rc");
        assert!(contents.contains("PROMPT_COMMAND"), "must install the hook");
        // The snippet must come *after* the user's rc.
        assert!(
            contents.find(".bashrc").unwrap() < contents.find("PROMPT_COMMAND").unwrap(),
            "user rc should be sourced first"
        );

        prepared.cleanup();
        assert!(!dir.exists(), "temp dir must be removed on cleanup");
    }

    #[test]
    fn zsh_wrapper_sets_zdotdir_and_keeps_user_rc() {
        let prepared = prepare("3333-4444", "/bin/zsh");
        let dir = prepared.dir.clone().expect("wrapper dir");
        assert!(prepared
            .env
            .iter()
            .any(|(k, v)| k == "ZDOTDIR" && Path::new(v) == dir));
        let expected_real = real_zdotdir(|k| std::env::var(k).ok());
        assert!(prepared
            .env
            .iter()
            .any(|(k, v)| k == "CLITAB_ZDOTDIR" && v == &expected_real));

        let contents = fs::read_to_string(dir.join(".zshrc")).expect("rc file");
        assert!(contents.contains("${CLITAB_ZDOTDIR}/.zshrc"));
        assert!(contents.contains("precmd_functions"));

        prepared.cleanup();
        assert!(!dir.exists());
    }

    /// The reported bug: launching the app from inside an already-integrated
    /// tab (e.g. `npm run tauri dev` run in a tab) inherits ZDOTDIR=<that
    /// tab's wrapper dir>. Trusting it points the new tab's CLITAB_ZDOTDIR at
    /// the old wrapper, whose line 2 then sources itself forever — zsh aborts
    /// with "job table full or recursion limit exceeded" and the user's real
    /// ~/.zshrc never loads. CLITAB_ZDOTDIR carries the real dir through any
    /// nesting depth and must win.
    #[test]
    fn nested_launch_resolves_through_clitab_zdotdir() {
        let env = |k: &str| match k {
            "CLITAB_ZDOTDIR" => Some("/Users/dev".to_string()),
            "ZDOTDIR" => Some("/tmp/clitab-old-tab".to_string()),
            "HOME" => Some("/Users/dev".to_string()),
            _ => None,
        };
        assert_eq!(real_zdotdir(env), "/Users/dev");
    }

    #[test]
    fn plain_launch_prefers_zdotdir_then_home() {
        let zdotdir_only = |k: &str| (k == "ZDOTDIR").then(|| "/cfg/zsh".to_string());
        assert_eq!(real_zdotdir(zdotdir_only), "/cfg/zsh");
        let home_only = |k: &str| (k == "HOME").then(|| "/Users/dev".to_string());
        assert_eq!(real_zdotdir(home_only), "/Users/dev");
        assert_eq!(real_zdotdir(|_| None), "/");
    }

    /// A Finder-launched clitab inherits launchd's minimal PATH. The shell
    /// must come up as a login shell (zsh) or emulate one (bash) so
    /// path_helper and the user's profile restore the full PATH.
    #[test]
    fn zsh_is_prepared_as_login_shell() {
        let prepared = prepare("5555-6666", "/bin/zsh");
        assert!(
            prepared.args.iter().any(|a| a == "-l"),
            "zsh must be spawned as a login shell, got args {:?}",
            prepared.args
        );
        prepared.cleanup();
    }

    #[test]
    fn bash_wrapper_sources_etc_profile_before_user_rc() {
        let prepared = prepare("7777-8888", "/bin/bash");
        let dir = prepared.dir.clone().expect("wrapper dir");
        let contents = fs::read_to_string(dir.join("bashrc")).expect("rc file");
        let profile = contents
            .find("/etc/profile")
            .expect("wrapper must source /etc/profile for path_helper");
        let user_rc = contents.find("__clitab_rc").expect("user rc loop");
        assert!(
            profile < user_rc,
            "/etc/profile must be sourced before the user's rc:\n{contents}"
        );
        prepared.cleanup();
    }

    /// The reported bug: under a GUI app's minimal launchd PATH, tools in
    /// /usr/local/bin (e.g. `claude`) were not found because path_helper never
    /// ran. Spawn with a cleared env and demand /usr/local/bin shows up.
    #[cfg(target_os = "macos")]
    #[test]
    fn minimal_gui_env_still_yields_full_path() {
        use portable_pty::{CommandBuilder, NativePtySystem, PtySize, PtySystem};
        use std::io::{Read, Write};

        // Both shells always exist on macOS; a spawn failure is a real bug,
        // so fail loudly instead of skipping silently.
        for (id, shell_path) in [
            ("probe-gui-path-zsh", "/bin/zsh"),
            ("probe-gui-path-bash", "/bin/bash"),
        ] {
            let pair = NativePtySystem::default()
                .openpty(PtySize {
                    rows: 24,
                    cols: 120,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .expect("openpty");

            let prepared = prepare(id, shell_path);
            let mut cmd = CommandBuilder::new(&prepared.shell);
            for arg in &prepared.args {
                cmd.arg(arg);
            }
            cmd.env_clear();
            cmd.env("HOME", std::env::var("HOME").unwrap_or_else(|_| "/".into()));
            cmd.env("TERM", "xterm-256color");
            // What launchd hands a Finder-launched app: no /usr/local/bin.
            cmd.env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
            for (key, value) in &prepared.env {
                cmd.env(key, value);
            }

            let mut child = pair
                .slave
                .spawn_command(cmd)
                .unwrap_or_else(|e| panic!("spawning {shell_path}: {e}"));
            drop(pair.slave);
            let mut reader = pair.master.try_clone_reader().expect("reader");
            let mut writer = pair.master.take_writer().expect("writer");

            // The marker is split so the tty's echo of the typed command
            // (`HAS_LO""CAL_BIN`) cannot satisfy the assertion by itself.
            writer
                .write_all(
                    b"case \":$PATH:\" in *\":/usr/local/bin:\"*) echo HAS_LO\"\"CAL_BIN ;; esac\nexit\n",
                )
                .ok();
            writer.flush().ok();

            let mut output = String::new();
            let mut buf = [0u8; 4096];
            while output.len() < 64 * 1024 {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => output.push_str(&String::from_utf8_lossy(&buf[..n])),
                }
            }
            let _ = child.wait();
            prepared.cleanup();
            assert!(
                output.contains("HAS_LOCAL_BIN"),
                "{shell_path}: /usr/local/bin missing from PATH under a GUI-like env:\n{output}"
            );
        }
    }

    #[test]
    fn wrapper_dirs_are_unique_per_tab() {
        // Ids that share their first segment must not share a directory: one
        // tab closing would otherwise delete the rc file another is reading.
        let a = prepare("1111-2222-3333", "/bin/bash");
        let b = prepare("1111-9999-8888", "/bin/bash");
        assert_ne!(a.dir, b.dir);
        a.cleanup();
        b.cleanup();
    }

    /// Spawn a real shell in a real PTY with the wrapper applied, run one
    /// command, and return everything the shell printed. Skipped when no PTY
    /// device is available (some sandboxes), since that is not our bug.
    #[cfg(unix)]
    fn probe(id: &str, shell_path: &str, command: &str) -> Option<String> {
        use portable_pty::{CommandBuilder, NativePtySystem, PtySize, PtySystem};
        use std::io::{Read, Write};

        if !Path::new(shell_path).exists() {
            return None;
        }

        let pair = NativePtySystem::default()
            .openpty(PtySize {
                rows: 24,
                cols: 120,
                pixel_width: 0,
                pixel_height: 0,
            })
            .ok()?;

        let prepared = prepare(id, shell_path);
        let mut cmd = CommandBuilder::new(&prepared.shell);
        for arg in &prepared.args {
            cmd.arg(arg);
        }
        for (key, value) in &prepared.env {
            cmd.env(key, value);
        }

        let mut child = pair.slave.spawn_command(cmd).ok()?;
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().ok()?;
        let mut writer = pair.master.take_writer().ok()?;

        writer
            .write_all(format!("{command}\nexit\n").as_bytes())
            .ok()?;
        writer.flush().ok()?;

        let mut output = String::new();
        let mut buf = [0u8; 4096];
        while output.len() < 256 * 1024 {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => output.push_str(&String::from_utf8_lossy(&buf[..n])),
            }
        }
        let _ = child.wait();
        prepared.cleanup();
        Some(output)
    }

    /// Run `script` in a shell that has sourced the generated wrapper, without
    /// needing a PTY device, so this works on any machine.
    #[cfg(unix)]
    fn source_wrapper(id: &str, shell_path: &str, rc_name: &str, script: &str) -> Option<String> {
        use std::process::{Command as OsCommand, Stdio};

        if !Path::new(shell_path).exists() {
            return None;
        }
        let prepared = prepare(id, shell_path);
        let dir = prepared.dir.clone()?;
        let rc = dir.join(rc_name);

        let output = OsCommand::new(shell_path)
            // -f / --norc: skip the user's own startup files, we source the
            // wrapper explicitly so the test stays deterministic.
            .arg(match shell_path {
                p if p.ends_with("zsh") => "-f",
                _ => "--norc",
            })
            .arg("-c")
            .arg(format!("source '{}'; {script}", rc.display()))
            .stdin(Stdio::null())
            .output()
            .ok()?;

        prepared.cleanup();
        Some(String::from_utf8_lossy(&output.stdout).into_owned())
    }

    #[cfg(unix)]
    #[test]
    fn bash_wrapper_installs_working_hooks() {
        let output = source_wrapper(
            "probe-bash-hooks",
            "/bin/bash",
            "bashrc",
            r#"printf 'PC=[%s]\n' "$PROMPT_COMMAND"; trap -p DEBUG; _clitab_prompt"#,
        )
        .expect("bash unavailable");
        assert!(
            output.contains("PC=[_clitab_prompt"),
            "PROMPT_COMMAND was not installed:\n{output}"
        );
        assert!(
            output.contains("_clitab_preexec"),
            "DEBUG trap was not installed:\n{output}"
        );
        assert!(
            output.contains("\u{1b}]7;file://"),
            "the prompt hook emitted no OSC 7:\n{output}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn zsh_wrapper_appends_hooks_without_clobbering_the_user() {
        let output = source_wrapper(
            "probe-zsh-hooks",
            "/bin/zsh",
            ".zshrc",
            r#"print -r -- "PC[$precmd_functions]"; print -r -- "EX[$preexec_functions]"; _clitab_precmd"#,
        )
        .expect("zsh unavailable");
        assert!(
            output.contains("_clitab_precmd"),
            "precmd hook was not installed:\n{output}"
        );
        assert!(
            output.contains("_clitab_preexec"),
            "preexec hook was not installed:\n{output}"
        );
        assert!(
            output.contains("\u{1b}]7;file://"),
            "the prompt hook emitted no OSC 7:\n{output}"
        );
    }

    /// A claude invocation must raise the flag, and the next prompt must report
    /// the turn as done exactly once.
    #[cfg(unix)]
    #[test]
    fn claude_done_is_reported_once_per_turn() {
        let output = source_wrapper(
            "probe-bash-once",
            "/bin/bash",
            "bashrc",
            r#"_clitab_preexec 'claude -p hi'; _clitab_prompt; _clitab_prompt"#,
        )
        .expect("bash unavailable");
        assert_eq!(
            output.matches("\u{1b}]9;claude-done").count(),
            1,
            "expected exactly one done notification:\n{output}"
        );
        // Two prompts means two cwd reports as well.
        assert_eq!(
            output.matches("\u{1b}]7;file://").count(),
            2,
            "every prompt should report the cwd:\n{output}"
        );
    }

    /// Qoder CLI is a second agent whose exit must trigger the same title
    /// revert, so its invocation has to raise the flag in both shells.
    #[cfg(unix)]
    #[test]
    fn qoder_done_is_reported_once_per_turn() {
        for (shell, rc_name, prompt_fn) in [
            ("/bin/bash", "bashrc", "_clitab_prompt"),
            ("/bin/zsh", ".zshrc", "_clitab_precmd"),
        ] {
            let name = Path::new(shell)
                .file_name()
                .unwrap()
                .to_string_lossy()
                .into_owned();
            let script = format!("_clitab_preexec 'qodercli'; {prompt_fn}; {prompt_fn}");
            let Some(output) =
                source_wrapper(&format!("probe-qoder-{name}"), shell, rc_name, &script)
            else {
                eprintln!("skipped: {shell} unavailable");
                continue;
            };
            assert_eq!(
                output.matches("\u{1b}]9;claude-done").count(),
                1,
                "{shell}: expected exactly one done notification after qodercli:\n{output}"
            );
        }
    }

    /// The strict agent-launch signal: only the agent binary *itself* — the
    /// command's first word, basename-compared — may announce a start, because
    /// restore will relaunch it. `vim claude.md` matches the loose turn-end
    /// glob (harmless: a title revert) but must NOT trigger a relaunch.
    #[cfg(unix)]
    #[test]
    fn agent_start_is_reported_only_for_a_real_agent_launch() {
        for (shell, rc_name) in [("/bin/bash", "bashrc"), ("/bin/zsh", ".zshrc")] {
            let name = Path::new(shell)
                .file_name()
                .unwrap()
                .to_string_lossy()
                .into_owned();
            let script = "_clitab_preexec 'claude -p hi'; \
                          _clitab_preexec '/usr/local/bin/claude'; \
                          _clitab_preexec 'qodercli'; \
                          _clitab_preexec 'qoder'; \
                          _clitab_preexec 'vim claude.md'; \
                          _clitab_preexec 'grep -r claude src'; \
                          _clitab_preexec 'echo qoder'";
            let Some(output) =
                source_wrapper(&format!("probe-start-{name}"), shell, rc_name, script)
            else {
                eprintln!("skipped: {shell} unavailable");
                continue;
            };
            assert_eq!(
                output.matches("\u{1b}]9;claude-start").count(),
                2,
                "{shell}: only real claude launches may announce a start:\n{output}"
            );
            assert_eq!(
                output.matches("\u{1b}]9;qoder-start").count(),
                2,
                "{shell}: qoder/qodercli launches announce qoder-start:\n{output}"
            );
        }
    }

    /// Launch flags (e.g. `--yolo`) travel with the start signal so restore
    /// can replay them.
    #[cfg(unix)]
    #[test]
    fn agent_start_carries_launch_args() {
        for (shell, rc_name) in [("/bin/bash", "bashrc"), ("/bin/zsh", ".zshrc")] {
            let name = Path::new(shell)
                .file_name()
                .unwrap()
                .to_string_lossy()
                .into_owned();
            let script = "_clitab_preexec 'qoder --yolo'; \
                          _clitab_preexec 'qodercli --dangerously-skip-permissions'";
            let Some(output) =
                source_wrapper(&format!("probe-start-args-{name}"), shell, rc_name, script)
            else {
                eprintln!("skipped: {shell} unavailable");
                continue;
            };
            assert!(
                output.contains("\u{1b}]9;qoder-start --yolo\u{1b}\\"),
                "{shell}: launch args missing from the start signal:\n{output:?}"
            );
            assert!(
                output.contains("\u{1b}]9;qoder-start --dangerously-skip-permissions\u{1b}\\"),
                "{shell}: qodercli args missing from the start signal:\n{output:?}"
            );
        }
    }

    /// Aliases expand before zsh invokes preexec_functions: the typed `$1`
    /// is `qoderd` while the expanded `$2` is `qoder --yolo`. The wrapper
    /// must inspect the expanded line or alias-launched agents never restore
    /// (and lose their flags).
    #[cfg(unix)]
    #[test]
    fn zsh_agent_start_uses_the_alias_expanded_command() {
        let Some(output) = source_wrapper(
            "probe-zsh-alias",
            "/bin/zsh",
            ".zshrc",
            "_clitab_preexec 'qoderd' 'qoder --yolo'",
        ) else {
            eprintln!("skipped: /bin/zsh unavailable");
            return;
        };
        assert!(
            output.contains("\u{1b}]9;qoder-start --yolo\u{1b}\\"),
            "the expanded alias must carry its launch args:\n{output:?}"
        );
    }

    /// End-to-end: a real shell wrapper emits the launch signal, the OSC
    /// parser decodes it, and the registry writes the args into the persisted
    /// snapshot — the same path a `qoder --yolo` session walks before quit.
    #[cfg(unix)]
    #[test]
    fn launch_args_round_trip_into_the_snapshot() {
        use crate::osc::{OscEvent, OscParser};

        let Some(output) = source_wrapper(
            "probe-args-e2e",
            "/bin/zsh",
            ".zshrc",
            "_clitab_preexec 'qoder --yolo'",
        ) else {
            eprintln!("skipped: /bin/zsh unavailable");
            return;
        };
        let events = OscParser::new().parse(output.as_bytes());
        let (agent, args) = events
            .into_iter()
            .find_map(|e| match e {
                OscEvent::AgentStart { agent, args } => Some((agent, args)),
                _ => None,
            })
            .expect("the wrapper must emit an agent-start signal");
        assert_eq!(agent, "qoder");
        assert_eq!(args, vec!["--yolo".to_string()]);

        let dir = std::env::temp_dir().join(format!("clitab-e2e-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let registry = crate::pty::registry::Registry::with_persist_dir(dir.clone());
        registry.insert("t1".into(), "/tmp".into());
        let kind = crate::status::AgentKind::from_cmd(&agent).expect("known agent");
        registry.agent_started("t1", kind, args);

        let snapshot = crate::restore::load(&dir).expect("snapshot was persisted");
        assert_eq!(snapshot.tabs[0].agent, Some(crate::status::AgentKind::Qoder));
        assert_eq!(snapshot.tabs[0].agent_args, vec!["--yolo".to_string()]);
        assert!(snapshot.tabs[0].agent_running);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The wrapper and the OSC parser were written independently, so nothing yet
    /// proves they agree: the shell must emit terminators and parameter shapes
    /// that `osc::OscParser` actually decodes. Pipe one side's real bytes
    /// through the other.
    #[cfg(unix)]
    #[test]
    fn parser_understands_what_the_wrapper_emits() {
        use crate::osc::{OscEvent, OscParser};

        // The prompt hook has a different name per shell; the preexec hook does
        // not, so the claude detection is spelled the same for both.
        for (shell, rc_name, prompt_fn) in [
            ("/bin/bash", "bashrc", "_clitab_prompt"),
            ("/bin/zsh", ".zshrc", "_clitab_precmd"),
        ] {
            let name = Path::new(shell)
                .file_name()
                .unwrap()
                .to_string_lossy()
                .into_owned();
            let script = format!("_clitab_preexec 'claude -p hi'; {prompt_fn}; {prompt_fn}");
            let Some(output) =
                source_wrapper(&format!("probe-roundtrip-{name}"), shell, rc_name, &script)
            else {
                eprintln!("skipped: {shell} unavailable");
                continue;
            };

            // Pin the OSC 7 terminator itself: the snippets use ST (`ESC \`),
            // which is the harder one to get right when a read splits it in
            // half. ST must arrive before any BEL in that sequence.
            let osc7 = output
                .find("\u{1b}]7;file://")
                .unwrap_or_else(|| panic!("{shell} emitted no OSC 7 at all:\n{output:?}"));
            let rest = &output[osc7..];
            let st = rest.find("\u{1b}\\").unwrap_or(usize::MAX);
            let bel = rest.find('\u{7}').unwrap_or(usize::MAX);
            assert!(st < bel, "{shell}: OSC 7 is not ST-terminated:\n{output:?}");

            let bytes = output.into_bytes();
            let events = OscParser::new().parse(&bytes);

            let cwd = events.iter().find_map(|e| match e {
                OscEvent::CwdChanged(path) => Some(path.clone()),
                _ => None,
            });
            assert!(
                matches!(&cwd, Some(path) if path.starts_with('/') && path.len() > 1),
                "{shell}: OSC 7 did not decode to a path (got {cwd:?})"
            );
            assert!(
                events.iter().any(|e| matches!(e, OscEvent::PromptReady)),
                "{shell}: OSC 9 claude-done did not decode to PromptReady"
            );
            // Two prompts, and each one reports the directory.
            let reported = events
                .iter()
                .filter(|e| matches!(e, OscEvent::CwdChanged(_)))
                .count();
            assert!(
                reported >= 2,
                "{shell}: expected a cwd report per prompt, got {reported}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn bash_hook_is_live_in_a_real_pty() {
        let Some(output) = probe(
            "probe-bash-pty",
            "/bin/bash",
            r#"printf 'HOOK[%s]\n' "$PROMPT_COMMAND""#,
        ) else {
            eprintln!("skipped: no bash or no PTY device available");
            return;
        };
        assert!(
            output.contains("HOOK[_clitab_prompt"),
            "integration hook missing from PROMPT_COMMAND:\n{output}"
        );
        assert!(
            output.contains("\u{1b}]7;file://"),
            "no OSC 7 cwd report was emitted:\n{output}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn zsh_hook_is_live_in_a_real_pty() {
        let Some(output) = probe(
            "probe-zsh-pty",
            "/bin/zsh",
            r#"print -r -- "HOOK[$precmd_functions]""#,
        ) else {
            eprintln!("skipped: no zsh or no PTY device available");
            return;
        };
        assert!(
            output.contains("_clitab_precmd"),
            "precmd hook was not installed:\n{output}"
        );
        assert!(
            output.contains("\u{1b}]7;file://"),
            "no OSC 7 cwd report was emitted:\n{output}"
        );
    }
}
