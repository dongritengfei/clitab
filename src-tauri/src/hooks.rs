//! Startup health check for the agent hooks that speak the OSC 7777 protocol.
//!
//! Each agent stores its hooks in a global settings file (`~/.claude/settings.json`,
//! `~/.qoder/settings.json`). Protocol payloads evolve (for example the session
//! binding fields added to UserPromptSubmit), so an old install can silently stop
//! feeding clitab part of its data. When the configured clitab commands do not
//! match [`expected_hooks`], the report carries per-agent issues plus a
//! copy-paste prompt that tells the agent to update its own settings.
//!
//! When a hook command in this module changes, update the wiki's Agent-Setup
//! prompts too (see AGENT_HOOKS.md).

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::status::AgentKind;

const PROMPT_COMMAND_TEMPLATE: &str =
    r#"t=$(ps -o tty= -p $PPID 2>/dev/null | tr -d ' '); j=$(jq -c '{e:"prompt",msg:.prompt,sid:.session_id,tp:.transcript_path,a:"__AGENT__"}' 2>/dev/null || printf '{"e":"prompt"}'); [ -n "$t" ] && [ "$t" != '??' ] && printf '\033]7777;%s\033\\' "$j" > /dev/$t 2>/dev/null; true"#;

const TOOL_COMMAND: &str =
    r#"t=$(ps -o tty= -p $PPID 2>/dev/null | tr -d ' '); j=$(jq -c '{e:"tool",tool:.tool_name}' 2>/dev/null); [ -n "$t" ] && [ "$t" != '??' ] && [ -n "$j" ] && printf '\033]7777;%s\033\\' "$j" > /dev/$t 2>/dev/null; true"#;

const ANSWER_COMMAND: &str =
    r#"t=$(ps -o tty= -p $PPID 2>/dev/null | tr -d ' '); j=$(jq -c 'select(.tool_name=="AskUserQuestion") | {e:"answer",msg:(.tool_response|if type=="string" then (sub("^Your questions have been answered: "; "") | sub("[.]? You can now continue with these answers in mind[.]?$"; "")) elif type=="object" and (.answers|type)=="object" then (.answers|to_entries|map((.key|@json) + "=" + (.value|if type=="array" then join("/") else tostring end|@json))|join(", ")) else tostring end)}' 2>/dev/null); [ -n "$t" ] && [ "$t" != '??' ] && [ -n "$j" ] && printf '\033]7777;%s\033\\' "$j" > /dev/$t 2>/dev/null; true"#;

const STOP_COMMAND: &str =
    r#"t=$(ps -o tty= -p $PPID 2>/dev/null | tr -d ' '); [ -n "$t" ] && [ "$t" != '??' ] && printf '\033]7777;{"e":"stop"}\033\\' > /dev/$t 2>/dev/null; true"#;

const NOTIFY_COMMAND: &str =
    r#"t=$(ps -o tty= -p $PPID 2>/dev/null | tr -d ' '); j=$(jq -c '{e:"notify",msg:.message}' 2>/dev/null || printf '{"e":"notify"}'); [ -n "$t" ] && [ "$t" != '??' ] && printf '\033]7777;%s\033\\' "$j" > /dev/$t 2>/dev/null; true"#;

const QODER_NOTIFY_MATCHER: &str = "permission_prompt|idle_prompt|elicitation_dialog";

struct AgentSpec {
    kind: AgentKind,
    label: &'static str,
    dir: &'static str,
}

const AGENTS: [AgentSpec; 2] = [
    AgentSpec {
        kind: AgentKind::Claude,
        label: "Claude Code",
        dir: ".claude",
    },
    AgentSpec {
        kind: AgentKind::Qoder,
        label: "Qoder CLI",
        dir: ".qoder",
    },
];

struct ExpectedHook {
    event: &'static str,
    matcher: &'static str,
    command: String,
}

fn expected_hooks(agent: AgentKind) -> Vec<ExpectedHook> {
    let prompt_command = PROMPT_COMMAND_TEMPLATE.replace("__AGENT__", agent.cmd());
    let notify_matcher = match agent {
        AgentKind::Claude => "",
        AgentKind::Qoder => QODER_NOTIFY_MATCHER,
    };
    vec![
        ExpectedHook {
            event: "UserPromptSubmit",
            matcher: "",
            command: prompt_command,
        },
        ExpectedHook {
            event: "PreToolUse",
            matcher: "",
            command: TOOL_COMMAND.to_string(),
        },
        ExpectedHook {
            event: "PostToolUse",
            matcher: "",
            command: ANSWER_COMMAND.to_string(),
        },
        ExpectedHook {
            event: "Stop",
            matcher: "",
            command: STOP_COMMAND.to_string(),
        },
        ExpectedHook {
            event: "Notification",
            matcher: notify_matcher,
            command: NOTIFY_COMMAND.to_string(),
        },
    ]
}

/// One non-conforming hook event (or the settings file itself). `kind` is a
/// stable machine-readable label the renderer maps to display text:
/// `missing` | `outdated` | `duplicate` | `matcher` | `invalid`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HookIssue {
    pub event: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Health verdict for one agent. `prompt` is always populated when the agent's
/// config directory exists, so the renderer can offer it as soon as `ok` is
/// false. `camelCase` to line up with `AgentHookStatus` in `src/types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentHookStatus {
    pub agent: AgentKind,
    pub label: String,
    pub settings_path: String,
    pub ok: bool,
    pub issues: Vec<HookIssue>,
    pub prompt: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HookReport {
    pub agents: Vec<AgentHookStatus>,
}

#[tauri::command]
pub fn check_hooks() -> HookReport {
    let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
        return HookReport::default();
    };
    check_hooks_at(&home)
}

/// Check both agents under an explicit home directory. Agents whose config
/// directory does not exist are skipped: a user who never installed Claude
/// Code or Qoder CLI should not be nagged about that agent's hooks.
fn check_hooks_at(home: &Path) -> HookReport {
    let agents = AGENTS
        .iter()
        .filter_map(|spec| check_agent(home, spec))
        .collect();
    HookReport { agents }
}

fn check_agent(home: &Path, spec: &AgentSpec) -> Option<AgentHookStatus> {
    let dir = home.join(spec.dir);
    let settings_path = dir.join("settings.json");
    if !dir.exists() && !settings_path.exists() {
        return None;
    }
    let expected = expected_hooks(spec.kind);
    let prompt = build_prompt(spec, &expected);
    let settings_display = settings_path.to_string_lossy().into_owned();

    let content = match fs::read_to_string(&settings_path) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let issues = expected
                .iter()
                .map(|hook| issue(hook.event, "missing", None))
                .collect::<Vec<_>>();
            return Some(AgentHookStatus {
                agent: spec.kind,
                label: spec.label.to_string(),
                settings_path: settings_display,
                ok: false,
                issues,
                prompt,
            });
        }
        Err(err) => {
            let issues = vec![issue("settings", "invalid", Some(err.to_string()))];
            return Some(AgentHookStatus {
                agent: spec.kind,
                label: spec.label.to_string(),
                settings_path: settings_display,
                ok: false,
                issues,
                prompt,
            });
        }
    };

    let mut issues = Vec::new();
    let parsed: Option<Value> = match serde_json::from_str(&content) {
        Ok(value) => Some(value),
        Err(err) => {
            issues.push(issue("settings", "invalid", Some(err.to_string())));
            None
        }
    };
    let hooks = parsed
        .as_ref()
        .and_then(|value| value.get("hooks"))
        .and_then(Value::as_object);
    if parsed.is_some() {
        for hook in &expected {
            check_event(hooks, hook, &mut issues);
        }
    }

    Some(AgentHookStatus {
        agent: spec.kind,
        label: spec.label.to_string(),
        settings_path: settings_display,
        ok: issues.is_empty(),
        issues,
        prompt,
    })
}

fn check_event(hooks: Option<&Map<String, Value>>, expected: &ExpectedHook, issues: &mut Vec<HookIssue>) {
    let groups = hooks
        .and_then(|hooks| hooks.get(expected.event))
        .and_then(Value::as_array);
    let mut exact_good = 0usize;
    let mut exact_bad_matcher = 0usize;
    let mut other_clitab = 0usize;

    if let Some(groups) = groups {
        for group in groups {
            let matcher = group.get("matcher").and_then(Value::as_str);
            let matcher_ok = matcher.unwrap_or("") == expected.matcher;
            let Some(list) = group.get("hooks").and_then(Value::as_array) else {
                continue;
            };
            for hook in list {
                let Some(command) = hook.get("command").and_then(Value::as_str) else {
                    continue;
                };
                if !is_clitab_command(command) {
                    continue;
                }
                if command == expected.command {
                    if matcher_ok {
                        exact_good += 1;
                    } else {
                        exact_bad_matcher += 1;
                    }
                } else {
                    other_clitab += 1;
                }
            }
        }
    }

    let total = exact_good + exact_bad_matcher + other_clitab;
    let kind = if total == 0 {
        Some("missing")
    } else if exact_good >= 1 {
        if total > 1 {
            // A valid hook coexists with an old copy (or was duplicated);
            // both fire, so prompts would be reported twice.
            Some("duplicate")
        } else {
            None
        }
    } else if exact_bad_matcher > 0 {
        Some("matcher")
    } else {
        Some("outdated")
    };
    if let Some(kind) = kind {
        issues.push(issue(expected.event, kind, None));
    }
}

/// Clitab's hook commands are recognizable by the OSC 7777 frame they print.
/// Unrelated hooks in the same event (sound, title, ...) are ignored.
fn is_clitab_command(command: &str) -> bool {
    command.contains("]7777;")
}

fn issue(event: &str, kind: &str, detail: Option<String>) -> HookIssue {
    HookIssue {
        event: event.to_string(),
        kind: kind.to_string(),
        detail,
    }
}

fn expected_config(expected: &[ExpectedHook]) -> Value {
    let mut hooks = Map::new();
    for hook in expected {
        hooks.insert(
            hook.event.to_string(),
            json!([{
                "matcher": hook.matcher,
                "hooks": [{
                    "type": "command",
                    "command": hook.command,
                }],
            }]),
        );
    }
    json!({ "hooks": hooks })
}

fn build_prompt(spec: &AgentSpec, expected: &[ExpectedHook]) -> String {
    let settings = format!("~/{}/settings.json", spec.dir);
    let config = serde_json::to_string_pretty(&expected_config(expected))
        .expect("expected hook config is always serializable");
    format!(
        "Update the clitab terminal's {label} hooks config in my {settings}:\n\
- Read the existing file first (create it if missing) and preserve everything else in it;\n\
- For the five clitab hook events (UserPromptSubmit / PreToolUse / PostToolUse / Stop / Notification), remove any existing clitab hook commands (commands that contain `]7777;`), including outdated or duplicate ones, then add the entries below; keep any non-clitab hooks untouched;\n\
- Merge the command strings verbatim — do not alter any escaping, quoting or whitespace;\n\
- When done, validate the file with `jq . {settings}` (or `python3 -m json.tool` if jq is unavailable);\n\
- Check for jq with `command -v jq`; if it is missing, tell me `brew install jq` is optional (without it the dashboard omits tool names, notification text and session restore);\n\
- Finally, remind me to restart {label} so the hooks take effect.\n\
\n\
```json\n\
{config}\n\
```",
        label = spec.label,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_home() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("clitab-hooks-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_settings(home: &Path, agent_dir: &str, value: &Value) {
        let dir = home.join(agent_dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("settings.json"), serde_json::to_string_pretty(value).unwrap())
            .unwrap();
    }

    fn config_for(agent: AgentKind) -> Value {
        expected_config(&expected_hooks(agent))
    }

    #[test]
    fn canonical_config_passes_and_ignores_unrelated_hooks() {
        let home = temp_home();
        let mut claude = config_for(AgentKind::Claude);
        claude["hooks"]["Stop"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "hooks": [{"type": "command", "command": "afplay /System/Library/Sounds/Glass.aiff"}]
            }));
        write_settings(&home, ".claude", &claude);
        write_settings(&home, ".qoder", &config_for(AgentKind::Qoder));

        let report = check_hooks_at(&home);
        assert_eq!(report.agents.len(), 2);
        for agent in &report.agents {
            assert!(agent.ok, "{} should pass: {:?}", agent.agent.cmd(), agent.issues);
            assert!(agent.issues.is_empty());
        }
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn absent_agent_config_is_skipped() {
        let home = temp_home();
        assert!(check_hooks_at(&home).agents.is_empty());

        write_settings(&home, ".claude", &config_for(AgentKind::Claude));
        let report = check_hooks_at(&home);
        assert_eq!(report.agents.len(), 1);
        assert_eq!(report.agents[0].agent, AgentKind::Claude);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn old_prompt_hook_is_reported_as_outdated() {
        let home = temp_home();
        let mut config = config_for(AgentKind::Claude);
        config["hooks"]["UserPromptSubmit"][0]["hooks"][0]["command"] = json!(
            r#"t=$(ps -o tty= -p $PPID 2>/dev/null | tr -d ' '); j=$(jq -c '{e:"prompt",msg:.prompt}' 2>/dev/null || printf '{"e":"prompt"}'); [ -n "$t" ] && [ "$t" != '??' ] && printf '\033]7777;%s\033\\' "$j" > /dev/$t 2>/dev/null; true"#
        );
        write_settings(&home, ".claude", &config);

        let report = check_hooks_at(&home);
        let claude = &report.agents[0];
        assert!(!claude.ok);
        assert_eq!(
            claude.issues,
            vec![issue("UserPromptSubmit", "outdated", None)]
        );
        assert!(claude.prompt.contains(r#"sid:.session_id"#));
        assert!(claude.prompt.contains(r#"a:\"claude\""#));
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn missing_event_is_reported_and_prompt_has_all_five_events() {
        let home = temp_home();
        let mut config = config_for(AgentKind::Qoder);
        let hooks = config["hooks"].as_object_mut().unwrap();
        hooks.remove("PreToolUse");
        hooks.remove("Notification");
        write_settings(&home, ".qoder", &config);

        let report = check_hooks_at(&home);
        let qoder = &report.agents[0];
        assert!(!qoder.ok);
        assert_eq!(
            qoder.issues,
            vec![
                issue("PreToolUse", "missing", None),
                issue("Notification", "missing", None),
            ]
        );
        assert!(qoder.prompt.contains(r#"a:\"qoder\""#));
        assert!(qoder.prompt.contains(QODER_NOTIFY_MATCHER));
        for event in ["UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "Notification"] {
            assert!(qoder.prompt.contains(event), "prompt misses {event}");
        }
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn qoder_notification_matcher_is_enforced() {
        let home = temp_home();
        let mut qoder = config_for(AgentKind::Qoder);
        qoder["hooks"]["Notification"][0]["matcher"] = json!("");
        write_settings(&home, ".qoder", &qoder);

        let report = check_hooks_at(&home);
        let qoder = &report.agents[0];
        assert!(!qoder.ok);
        assert_eq!(qoder.issues, vec![issue("Notification", "matcher", None)]);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn old_and_new_prompt_hooks_together_are_duplicates() {
        let home = temp_home();
        let mut config = config_for(AgentKind::Claude);
        config["hooks"]["UserPromptSubmit"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "hooks": [{
                    "type": "command",
                    "command": "t=$(ps -o tty= -p $PPID 2>/dev/null | tr -d ' '); j=$(jq -c '{e:\"prompt\",msg:.prompt}' 2>/dev/null || printf '{\"e\":\"prompt\"}'); [ -n \"$t\" ] && [ \"$t\" != '??' ] && printf '\\033]7777;%s\\033\\\\' \"$j\" > /dev/$t 2>/dev/null; true"
                }]
            }));
        write_settings(&home, ".claude", &config);

        let report = check_hooks_at(&home);
        assert_eq!(
            report.agents[0].issues,
            vec![issue("UserPromptSubmit", "duplicate", None)]
        );
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn invalid_json_is_reported_without_panicking() {
        let home = temp_home();
        let dir = home.join(".claude");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("settings.json"), "{ not json").unwrap();

        let report = check_hooks_at(&home);
        let claude = &report.agents[0];
        assert!(!claude.ok);
        assert_eq!(claude.issues.len(), 1);
        assert_eq!(claude.issues[0].event, "settings");
        assert_eq!(claude.issues[0].kind, "invalid");
        assert!(claude.issues[0].detail.is_some());
        assert!(claude.prompt.contains("UserPromptSubmit"));
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn missing_settings_file_reports_every_event_missing() {
        let home = temp_home();
        fs::create_dir_all(home.join(".qoder")).unwrap();
        let report = check_hooks_at(&home);
        let qoder = &report.agents[0];
        assert!(!qoder.ok);
        assert_eq!(qoder.issues.len(), 5);
        assert!(qoder.issues.iter().all(|issue| issue.kind == "missing"));
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn report_serializes_camel_case_for_the_renderer() {
        let home = temp_home();
        write_settings(&home, ".claude", &config_for(AgentKind::Claude));
        let json = serde_json::to_value(check_hooks_at(&home)).unwrap();
        let agent = &json["agents"][0];
        assert_eq!(agent["agent"], "claude");
        assert_eq!(agent["label"], "Claude Code");
        assert_eq!(agent["ok"], true);
        assert!(agent["settingsPath"].as_str().unwrap().ends_with("/.claude/settings.json"));
        assert!(agent["prompt"].as_str().unwrap().contains("Claude Code"));
        let _ = fs::remove_dir_all(&home);
    }
}
