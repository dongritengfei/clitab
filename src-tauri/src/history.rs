//! Historical timeline rows from an agent session transcript (JSONL), parsed
//! after a resume so the timeline can show what the user submitted (and the
//! AskUserQuestion answers they picked) before this app run. Streaming by
//! design: transcripts reach 50 MB, and only the tail (last `cap` rows) is
//! ever shown.

use crate::status::{AgentKind, SessionBinding};
use chrono::DateTime;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::borrow::Cow;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

/// Historical rows get their own budget, separate from the live timeline's
/// 500 (`MAX_TIMELINE_EVENTS` in `src/lib/timeline.ts` is the combined cap):
/// a resumed session must show its *complete* prompt history, and real
/// sessions stay far below this bound.
pub const HISTORY_CAP: usize = 2000;

/// What a historical row is: the user's submitted prompt, or their answer to
/// an AskUserQuestion dialog (extracted from the tool_result record, in the
/// same text shape the live answer hook produces).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HistoryKind {
    Prompt,
    Answer,
}

/// One historical timeline row. `at` is epoch ms from the transcript's own
/// timestamp — the renderer displays it like a live row.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPrompt {
    pub at: u64,
    pub msg: String,
    pub kind: HistoryKind,
}

/// What `session_history` returns: the rows plus the sid they belong to, so
/// the renderer can mark that session's history as loaded exactly once (a
/// later `/resume` back to the same sid must not prepend it again).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHistory {
    pub sid: String,
    pub prompts: Vec<HistoryPrompt>,
}

/// Wrappers the agents inject through the user-prompt pipeline: they ride
/// `type:"user"` records but are not the user's own input. Same verdict as
/// `status::is_injected_prompt` for the live path, extended to the other
/// transcript-only wrappers.
const INJECTED_PREFIXES: [&str; 6] = [
    "<task-notification>",
    "<local-command-caveat>",
    "<local-command-stdout>",
    "<command-name>",
    "<command-message>",
    "<cross-session-message",
];

/// The wrapper both agents put around an AskUserQuestion tool_result. The
/// live answer hook (jq) strips the same prefix/suffix, so a historical
/// answer's text matches its live row's text exactly — which is what the
/// renderer's dedupe keys on.
const ANSWER_PREFIX: &str = "Your questions have been answered: ";
const ANSWER_SUFFIXES: [&str; 4] = [
    ". You can now continue with these answers in mind.",
    " You can now continue with these answers in mind.",
    ". You can now continue with these answers in mind",
    " You can now continue with these answers in mind",
];

/// Where the transcript for a binding lives: the hook-supplied path when
/// present, else derived from the agent's projects-dir convention
/// (`~/.claude/projects/<cwd with / as ->/<sid>.jsonl`; Qoder mirrors it).
pub fn transcript_for(binding: &SessionBinding, cwd: &str) -> Option<PathBuf> {
    if let Some(tp) = &binding.transcript {
        return Some(PathBuf::from(tp));
    }
    let home = std::env::var("HOME").ok()?;
    let base = match binding.agent {
        AgentKind::Claude => ".claude",
        AgentKind::Qoder => ".qoder",
    };
    Some(
        PathBuf::from(home)
            .join(base)
            .join("projects")
            .join(cwd.replace('/', "-"))
            .join(format!("{}.jsonl", binding.sid)),
    )
}

/// How far around the recorded launch timestamp an unbound tab's transcript
/// may have been created: agents create the session file at launch/first
/// prompt, so a small clock slack before and a generous startup window after.
const RECOVERY_BEFORE_MS: u64 = 2_000;
const RECOVERY_AFTER_MS: u64 = 120_000;

/// Fallback for a tab whose agent is still running at snapshot time but has
/// no binding (it predates the session-binding hooks): find the transcript
/// created by *that* launch under the agent's projects directory for the
/// tab's cwd. Candidates must have a creation time within the launch window
/// and the closest one wins, so transcripts of previously exited sessions
/// are never resumed. `None` when no candidate matches — restore keeps its
/// plain relaunch.
pub fn recover_binding(
    agent: AgentKind,
    cwd: &str,
    agent_started_at_ms: u64,
) -> Option<SessionBinding> {
    let home = std::env::var("HOME").ok()?;
    recover_binding_in(Path::new(&home), agent, cwd, agent_started_at_ms)
}

fn recover_binding_in(
    home: &Path,
    agent: AgentKind,
    cwd: &str,
    agent_started_at_ms: u64,
) -> Option<SessionBinding> {
    let base = match agent {
        AgentKind::Claude => ".claude",
        AgentKind::Qoder => ".qoder",
    };
    let projects = home.join(base).join("projects");
    let mut dirs = vec![projects.join(cwd.replace('/', "-"))];
    if let Ok(canonical) = std::fs::canonicalize(cwd) {
        let dir = projects.join(canonical.to_string_lossy().replace('/', "-"));
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    let earliest = agent_started_at_ms.saturating_sub(RECOVERY_BEFORE_MS);
    let latest = agent_started_at_ms.saturating_add(RECOVERY_AFTER_MS);

    let mut best: Option<(u64, u64, PathBuf, String)> = None;
    for dir in dirs {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("jsonl") {
                continue;
            }
            let Some(stem) = path
                .file_stem()
                .and_then(|stem| stem.to_str())
                .map(str::to_string)
            else {
                continue;
            };
            if !crate::status::is_valid_sid(&stem) {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if !meta.is_file() || meta.len() == 0 {
                continue;
            }
            // Creation time, not mtime: a transcript keeps growing long
            // after launch, while an old closed session's mtime could be
            // anything. Filesystems without a creation time are skipped
            // (safer to relaunch plain than to guess a closed session).
            let Ok(created) = meta.created() else {
                continue;
            };
            let Ok(created_ms) = created
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
            else {
                continue;
            };
            if created_ms < earliest || created_ms > latest {
                continue;
            }
            let distance = created_ms.abs_diff(agent_started_at_ms);
            let better = match &best {
                None => true,
                Some((best_distance, best_created, _, best_sid)) => {
                    distance < *best_distance
                        || (distance == *best_distance
                            && (created_ms, stem.as_str()) > (*best_created, best_sid.as_str()))
                }
            };
            if better {
                best = Some((distance, created_ms, path, stem));
            }
        }
    }

    let (_, _, path, sid) = best?;
    Some(SessionBinding {
        agent,
        sid,
        transcript: Some(path.to_string_lossy().into_owned()),
    })
}

/// Block size for the backwards scan below.
const READ_BLOCK: usize = 64 * 1024;

/// The real user prompts and AskUserQuestion answers of a transcript, oldest
/// first, capped to the last `cap` rows. Tolerant line-by-line: a truncated
/// tail line, a non-JSON line or an unknown record shape is skipped, never an
/// error.
///
/// Transcripts grow to tens of megabytes and only the tail is ever shown, so
/// the file is read backwards in blocks and scanning stops as soon as `cap`
/// rows are collected. A row-free tail still degrades to a linear scan.
pub fn history_rows(path: &Path, cap: usize) -> Vec<HistoryPrompt> {
    if cap == 0 {
        return Vec::new();
    }
    let Ok(mut file) = File::open(path) else {
        return Vec::new();
    };
    let Ok(len) = file.metadata().map(|meta| meta.len()) else {
        return Vec::new();
    };
    let mut out: Vec<HistoryPrompt> = Vec::new();
    let mut pos = len;
    // Suffix of a line whose beginning lives in an earlier block.
    let mut carry: Vec<u8> = Vec::new();
    while pos > 0 && out.len() < cap {
        let start = pos.saturating_sub(READ_BLOCK as u64);
        let size = (pos - start) as usize;
        let mut buf = vec![0u8; size + carry.len()];
        if file.seek(SeekFrom::Start(start)).is_err() || file.read_exact(&mut buf[..size]).is_err()
        {
            break;
        }
        buf[size..].copy_from_slice(&carry);
        pos = start;
        let mut end = buf.len();
        let mut leftover: Option<Vec<u8>> = None;
        while end > 0 && out.len() < cap {
            match buf[..end].iter().rposition(|&byte| byte == b'\n') {
                Some(newline) => {
                    if let Some(row) = parse_line(&buf[newline + 1..end]) {
                        out.push(row);
                    }
                    end = newline;
                }
                None => {
                    if pos == 0 {
                        if let Some(row) = parse_line(&buf[..end]) {
                            out.push(row);
                        }
                    } else {
                        leftover = Some(buf[..end].to_vec());
                    }
                    end = 0;
                }
            }
        }
        carry = leftover.unwrap_or_default();
    }
    out.reverse();
    out
}

fn parse_line(raw: &[u8]) -> Option<HistoryPrompt> {
    let raw = raw.strip_suffix(b"\r").unwrap_or(raw);
    if raw.is_empty() {
        return None;
    }
    let line = std::str::from_utf8(raw).ok()?;
    row_of(line)
}

/// Only the fields the row filter reads; `serde` skips everything else.
/// `Cow` borrows the common unescaped strings straight out of the line, and
/// `RawValue` borrows the big nested values (message content, toolUseResult)
/// without building a Value tree — they are only parsed when the record
/// actually qualifies. Flag fields stay Values so a malformed non-boolean is
/// tolerated like an absent one.
#[derive(Deserialize)]
struct TranscriptLine<'a> {
    #[serde(rename = "type")]
    kind: Option<Cow<'a, str>>,
    #[serde(rename = "isSidechain", default)]
    is_sidechain: Option<serde_json::Value>,
    #[serde(rename = "isMeta", default)]
    is_meta: Option<serde_json::Value>,
    #[serde(rename = "isCompactSummary", default)]
    is_compact_summary: Option<serde_json::Value>,
    #[serde(rename = "isVisibleInTranscriptOnly", default)]
    is_visible_in_transcript_only: Option<serde_json::Value>,
    timestamp: Option<Cow<'a, str>>,
    message: Option<TranscriptMessage<'a>>,
    #[serde(rename = "humanInput", default, borrow)]
    human_input: Option<HumanInput<'a>>,
    #[serde(rename = "toolUseResult", default, borrow)]
    tool_use_result: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct TranscriptMessage<'a> {
    role: Option<Cow<'a, str>>,
    #[serde(borrow)]
    content: Option<&'a RawValue>,
}

/// Qoder records the exact typed text alongside the (possibly enriched)
/// message content; prefer it when present.
#[derive(Deserialize)]
struct HumanInput<'a> {
    text: Option<Cow<'a, str>>,
}

/// One content block of an array-content user record. `content` is the
/// tool_result payload (a string, or itself an array of text blocks).
#[derive(Deserialize)]
struct Block<'a> {
    #[serde(rename = "type")]
    kind: Option<Cow<'a, str>>,
    text: Option<Cow<'a, str>>,
    #[serde(borrow)]
    content: Option<&'a RawValue>,
}

fn truthy(value: &Option<serde_json::Value>) -> bool {
    value.as_ref().and_then(|v| v.as_bool()).unwrap_or(false)
}

fn row_of(line: &str) -> Option<HistoryPrompt> {
    // Cheap conservative prefilter: every candidate line carries the string
    // "user" in its type/message role.
    if !line.contains("user") {
        return None;
    }
    let v: TranscriptLine = serde_json::from_str(line).ok()?;
    if v.kind.as_deref() != Some("user") {
        return None;
    }
    // Sidechains are subagent conversations; meta records are agent-authored
    // injections; compaction summaries are transcript-only bookkeeping —
    // none of them is the user's own input.
    if truthy(&v.is_sidechain)
        || truthy(&v.is_meta)
        || truthy(&v.is_compact_summary)
        || truthy(&v.is_visible_in_transcript_only)
    {
        return None;
    }
    let message = v.message?;
    if message.role.as_deref() != Some("user") {
        return None;
    }
    let raw = message.content?.get().trim_start();
    let (kind, text) = if raw.starts_with('"') {
        (HistoryKind::Prompt, serde_json::from_str::<String>(raw).ok()?)
    } else if raw.starts_with('[') {
        let blocks: Vec<Block> = serde_json::from_str(raw).ok()?;
        if blocks.iter().any(|b| b.kind.as_deref() == Some("tool_result")) {
            // A tool_result array is never a typed prompt — but the
            // AskUserQuestion answer rides one.
            (HistoryKind::Answer, answer_of(&blocks, v.tool_use_result)?)
        } else {
            // Text (+ image) blocks: a real prompt with attachments. Join the
            // text parts; an image-only record has nothing to display.
            let text = blocks
                .iter()
                .filter(|b| b.kind.as_deref() == Some("text"))
                .filter_map(|b| b.text.as_deref())
                .collect::<Vec<_>>()
                .join("\n");
            (HistoryKind::Prompt, text)
        }
    } else {
        return None;
    };
    let text = match kind {
        HistoryKind::Prompt => v
            .human_input
            .and_then(|h| h.text)
            .map(|t| t.into_owned())
            .unwrap_or(text),
        HistoryKind::Answer => text,
    };
    let text = text.trim().to_string();
    if text.is_empty() {
        return None;
    }
    if INJECTED_PREFIXES.iter().any(|prefix| text.starts_with(prefix)) {
        return None;
    }
    // The agent's own interrupt marker ("[Request interrupted by user …]")
    // rides a user record but is not input the user submitted.
    if text.starts_with("[Request interrupted by user") {
        return None;
    }
    let at = DateTime::parse_from_rfc3339(v.timestamp.as_deref()?)
        .ok()?
        .timestamp_millis();
    if at < 0 {
        return None;
    }
    Some(HistoryPrompt { at: at as u64, msg: text, kind })
}

/// The AskUserQuestion answer text from a tool_result block array, in the
/// same shape the live answer hook's jq produces: the wrapper string with
/// prefix/suffix stripped, or the structured `toolUseResult.answers` map
/// formatted as `"question"="answer"` pairs.
fn answer_of(blocks: &[Block], tool_use_result: Option<&RawValue>) -> Option<String> {
    for block in blocks {
        if block.kind.as_deref() != Some("tool_result") {
            continue;
        }
        let Some(raw) = block.content else { continue };
        let text = block_text(raw)?;
        let Some(rest) = text.strip_prefix(ANSWER_PREFIX) else { continue };
        let mut msg = rest;
        for suffix in ANSWER_SUFFIXES {
            if let Some(stripped) = msg.strip_suffix(suffix) {
                msg = stripped;
                break;
            }
        }
        let msg = msg.trim();
        if !msg.is_empty() {
            return Some(msg.to_string());
        }
    }
    // Fallback for transcripts whose tool_result carries no wrapper string:
    // mirror the jq object branch (`answers` map → `"q"="a", …`).
    let value: serde_json::Value = serde_json::from_str(tool_use_result?.get()).ok()?;
    let answers = value.get("answers")?.as_object()?;
    let pairs: Vec<String> = answers
        .iter()
        .map(|(question, answer)| {
            let answer_text = match answer {
                serde_json::Value::Array(items) => items
                    .iter()
                    .filter_map(|item| item.as_str())
                    .collect::<Vec<_>>()
                    .join("/"),
                serde_json::Value::String(text) => text.clone(),
                other => other.to_string(),
            };
            format!(
                "{}={}",
                serde_json::to_string(question).unwrap_or_default(),
                serde_json::to_string(&answer_text).unwrap_or_default()
            )
        })
        .collect();
    if pairs.is_empty() {
        return None;
    }
    Some(pairs.join(", "))
}

/// A block's textual payload: a plain string, or an array of text blocks.
fn block_text(raw: &RawValue) -> Option<String> {
    let raw = raw.get().trim_start();
    if raw.starts_with('"') {
        return serde_json::from_str::<String>(raw).ok();
    }
    if raw.starts_with('[') {
        let blocks: Vec<Block> = serde_json::from_str(raw).ok()?;
        let text = blocks
            .iter()
            .filter(|b| b.kind.as_deref() == Some("text"))
            .filter_map(|b| b.text.as_deref())
            .collect::<Vec<_>>()
            .join("\n");
        if !text.is_empty() {
            return Some(text);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::status::{AgentKind, SessionBinding};
    use chrono::DateTime;
    use std::path::PathBuf;

    fn temp_path(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!("clitab-history-{tag}-{}.jsonl", uuid::Uuid::new_v4()))
    }

    fn user_line(text: &str, ts: &str) -> String {
        format!(r#"{{"type":"user","timestamp":"{ts}","message":{{"role":"user","content":"{text}"}}}}"#)
    }

    fn answer_line(content: &str, ts: &str) -> String {
        format!(
            r#"{{"type":"user","timestamp":"{ts}","message":{{"role":"user","content":[{{"type":"tool_result","tool_use_id":"t1","content":"{content}"}}]}}}}"#
        )
    }

    #[test]
    fn extracts_only_real_user_prompts() {
        let path = temp_path("extract");
        let ts = "2026-10-19T08:30:00.000Z";
        let expected_at = DateTime::parse_from_rfc3339(ts).unwrap().timestamp_millis() as u64;
        let lines = vec![
            user_line("fix the bug", ts),
            // tool_result without an answer wrapper: never a typed prompt
            r#"{"type":"user","timestamp":"2026-10-19T08:31:00.000Z","message":{"role":"user","content":[{"type":"tool_result","content":"ok"}]}}"#.to_string(),
            // wrappers the agent injects through the user-prompt pipeline
            user_line("<task-notification>x</task-notification>", "2026-10-19T08:32:00.000Z"),
            user_line("<local-command-stdout>done</local-command-stdout>", "2026-10-19T08:33:00.000Z"),
            user_line("<command-name>/clear</command-name>", "2026-10-19T08:33:30.000Z"),
            // assistant record
            r#"{"type":"assistant","timestamp":"2026-10-19T08:34:00.000Z","message":{"role":"assistant","content":"hi"}}"#.to_string(),
            // sidechain (subagent) prompt
            r#"{"type":"user","isSidechain":true,"timestamp":"2026-10-19T08:35:00.000Z","message":{"role":"user","content":"agent prompt"}}"#.to_string(),
            // meta injection and compaction bookkeeping
            r#"{"type":"user","isMeta":true,"timestamp":"2026-10-19T08:35:10.000Z","message":{"role":"user","content":"injected"}}"#.to_string(),
            r#"{"type":"user","isCompactSummary":true,"isVisibleInTranscriptOnly":true,"timestamp":"2026-10-19T08:35:20.000Z","message":{"role":"user","content":[{"type":"text","text":"This session is being continued…"}]}}"#.to_string(),
            // the agent's interrupt marker (array text block, as recorded)
            r#"{"type":"user","timestamp":"2026-10-19T08:35:30.000Z","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user for tool use]"}]}}"#.to_string(),
            // garbage and a truncated tail line (crash mid-write)
            "not json at all".to_string(),
            r#"{"type":"user","timest"#.to_string(),
            // whitespace-only prompt
            user_line("   ", "2026-10-19T08:36:00.000Z"),
            user_line("second real prompt", "2026-10-19T08:37:00.000Z"),
        ];
        std::fs::write(&path, lines.join("\n")).unwrap();
        let rows = history_rows(&path, HISTORY_CAP);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].msg, "fix the bug");
        assert_eq!(rows[0].at, expected_at);
        assert_eq!(rows[0].kind, HistoryKind::Prompt);
        assert_eq!(rows[1].msg, "second real prompt");
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn extracts_array_prompts_with_attachments() {
        let path = temp_path("array-prompt");
        // Qoder's text+image prompt: humanInput holds the exact typed text.
        let lines = vec![
            r#"{"type":"user","timestamp":"2026-12-31T08:30:00.000Z","humanInput":{"text":"look at this screenshot","mode":"prompt"},"origin":{"kind":"human"},"message":{"role":"user","content":[{"type":"text","text":"look at this screenshot"},{"type":"image","source":{"data":"xxx"}}]}}"#.to_string(),
            // Claude-style attachment prompt without humanInput: join texts.
            r#"{"type":"user","timestamp":"2026-12-31T08:31:00.000Z","message":{"role":"user","content":[{"type":"text","text":"first part"},{"type":"image","source":{"data":"xxx"}},{"type":"text","text":"second part"}]}}"#.to_string(),
            // image-only record: nothing to display
            r#"{"type":"user","timestamp":"2026-12-31T08:32:00.000Z","message":{"role":"user","content":[{"type":"image","source":{"data":"xxx"}}]}}"#.to_string(),
        ];
        std::fs::write(&path, lines.join("\n")).unwrap();
        let rows = history_rows(&path, HISTORY_CAP);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].msg, "look at this screenshot");
        assert_eq!(rows[0].kind, HistoryKind::Prompt);
        assert_eq!(rows[1].msg, "first part\nsecond part");
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn extracts_answers_in_the_live_hook_shape() {
        let path = temp_path("answers");
        let ts = "2026-12-31T08:30:00.000Z";
        let expected_at = DateTime::parse_from_rfc3339(ts).unwrap().timestamp_millis() as u64;
        let lines = vec![
            // The wrapper string both agents record; the live jq strips the
            // same prefix/suffix, so the texts must match exactly.
            answer_line(
                "Your questions have been answered: \\\"Ship it?\\\"=\\\"Yes (Recommended)\\\". You can now continue with these answers in mind.",
                ts,
            ),
            // Structured fallback: no wrapper string, answers in toolUseResult.
            r#"{"type":"user","timestamp":"2026-12-31T08:31:00.000Z","toolUseResult":{"answers":{"Ship it?":["Yes","Now"]}},"message":{"role":"user","content":[{"type":"tool_result","content":"ok"}]}}"#.to_string(),
            // A plain tool_result is still not a row.
            answer_line("file written", "2026-12-31T08:32:00.000Z"),
        ];
        std::fs::write(&path, lines.join("\n")).unwrap();
        let rows = history_rows(&path, HISTORY_CAP);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].kind, HistoryKind::Answer);
        assert_eq!(rows[0].msg, "\"Ship it?\"=\"Yes (Recommended)\"");
        assert_eq!(rows[0].at, expected_at);
        assert_eq!(rows[1].kind, HistoryKind::Answer);
        assert_eq!(rows[1].msg, "\"Ship it?\"=\"Yes/Now\"");
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn keeps_only_the_last_cap_rows_in_order() {
        let path = temp_path("cap");
        let lines: Vec<String> = (0..5)
            .map(|i| user_line(&format!("p{i}"), "2026-10-19T08:30:00.000Z"))
            .collect();
        std::fs::write(&path, lines.join("\n")).unwrap();
        let rows = history_rows(&path, 2);
        assert_eq!(
            rows.iter().map(|p| p.msg.as_str()).collect::<Vec<_>>(),
            ["p3", "p4"]
        );
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn missing_or_unreadable_file_is_empty() {
        assert!(history_rows(Path::new("/clitab-no-such-transcript.jsonl"), 10).is_empty());
    }

    fn created_ms(path: &Path) -> u64 {
        std::fs::metadata(path)
            .unwrap()
            .created()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64
    }

    #[test]
    fn recover_binding_only_matches_a_transcript_created_by_that_launch() {
        let home = std::env::temp_dir()
            .join(format!("clitab-history-recover-{}", uuid::Uuid::new_v4()));
        let dir = home.join(".qoder/projects/-tmp-proj");
        std::fs::create_dir_all(&dir).unwrap();
        let old = dir.join("old-sid.jsonl");
        let new = dir.join("new-sid.jsonl");
        std::fs::write(&old, "{}").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(&new, "{}").unwrap();
        // Invalid sid and empty files are not candidates.
        std::fs::write(dir.join("bad name.jsonl"), "{}").unwrap();
        std::fs::write(dir.join("empty-sid.jsonl"), "").unwrap();
        // A different cwd's directory is never consulted.
        let other = home.join(".qoder/projects/-tmp-other");
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(other.join("other-sid.jsonl"), "{}").unwrap();

        let new_created = created_ms(&new);
        let found = recover_binding_in(&home, AgentKind::Qoder, "/tmp/proj", new_created).unwrap();
        assert_eq!(found.sid, "new-sid");
        assert_eq!(found.agent, AgentKind::Qoder);
        assert_eq!(found.transcript.as_deref(), Some(new.to_string_lossy().as_ref()));

        // A session launched much later must not resurrect an older, closed
        // transcript in the same cwd: no file was created in that window.
        assert!(
            recover_binding_in(&home, AgentKind::Qoder, "/tmp/proj", new_created + 300_000)
                .is_none()
        );
        assert!(recover_binding_in(&home, AgentKind::Claude, "/tmp/proj", new_created).is_none());
        assert!(recover_binding_in(&home, AgentKind::Qoder, "/tmp/missing", new_created).is_none());
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn transcript_path_prefers_the_hook_then_derives() {
        let with_tp = SessionBinding {
            agent: AgentKind::Claude,
            sid: "s1".into(),
            transcript: Some("/custom/s1.jsonl".into()),
        };
        assert_eq!(
            transcript_for(&with_tp, "/proj").unwrap(),
            PathBuf::from("/custom/s1.jsonl")
        );

        let home = std::env::var("HOME").unwrap();
        let derived = SessionBinding { agent: AgentKind::Claude, sid: "s1".into(), transcript: None };
        assert_eq!(
            transcript_for(&derived, "/Users/x/proj").unwrap(),
            PathBuf::from(format!("{home}/.claude/projects/-Users-x-proj/s1.jsonl"))
        );
        let qoder = SessionBinding { agent: AgentKind::Qoder, sid: "s2".into(), transcript: None };
        assert_eq!(
            transcript_for(&qoder, "/Users/x/proj").unwrap(),
            PathBuf::from(format!("{home}/.qoder/projects/-Users-x-proj/s2.jsonl"))
        );
    }
}