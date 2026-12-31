// OSC escape sequence parser.
//
// Detects:
//   * OSC 0 / 1 / 2 -> terminal title
//   * OSC 7         -> current working directory (`file://host/path`)
//   * OSC 9         -> custom notifications (`claude-done`, `<agent>-start`)
//   * OSC 7777      -> the clitab hook protocol (JSON, decoded in `status.rs`)
//   * standalone BEL -> attention flash
//
// The parser is byte based and keeps its state between `parse()` calls, so a
// sequence that straddles two PTY reads is still decoded correctly. It is
// deliberately defensive: `cat`-ing a binary file must not make it accumulate
// without bounds or lose every later sequence.
//
// Trust model: every event here originates *from the PTY*, so any program
// running in the tab can emit one — a forged OSC 7777 fakes a status
// transition, a forged OSC 7 fakes a cwd. That is inherent to terminal
// escape sequences (window titles work the same way) and accepted: these
// events drive UI state only (title, badge, timeline), never privilege.

use std::str;

/// Longest OSC payload we are willing to accumulate before giving up on it.
/// OSC 7777 turn-start events carry the user's full submitted prompt (plus
/// session binding fields), which routinely exceeds the old 4 KiB cap — a
/// longer prompt would drop the whole sequence and lose its timeline row.
const MAX_OSC_LEN: usize = 256 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OscEvent {
    TitleChanged(String),
    CwdChanged(String),
    Bell,
    PromptReady,
    /// OSC 9 `<agent>-start [args]`: the shell integration's preexec saw an
    /// agent binary launched as the command itself (strict first-word match —
    /// a `vim claude.md` must NOT count). The agent name (`claude` / `qoder`)
    /// decodes into `status::AgentKind` by the caller; the optional trailing
    /// launch arguments let restore replay flags such as `--yolo`.
    AgentStart { agent: String, args: Vec<String> },
    /// OSC 7777: the clitab hook protocol. The payload is the raw text after
    /// the first `;` (parameters rejoined losslessly); JSON semantics live in
    /// `crate::status`, not here.
    Clitab(String),
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum State {
    /// Outside of any escape sequence.
    #[default]
    Ground,
    /// Saw `ESC` while on the ground.
    AfterEsc,
    /// Collecting the payload of an OSC sequence.
    InOsc,
    /// Inside an OSC payload and just saw `ESC` (possible `ST` terminator).
    InOscAfterEsc,
}

#[derive(Debug, Default)]
pub struct OscParser {
    state: State,
    buffer: Vec<u8>,
    params: Vec<Vec<u8>>,
    /// Bytes accumulated into `params` after the code parameter, including
    /// the `;` separators between them — i.e. the length the rejoined
    /// payload will have. The `buffer` cap alone cannot bound a
    /// many-delimiter sequence, because every `;` empties the buffer; this
    /// runs across the whole sequence instead.
    payload_len: usize,
}

impl OscParser {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feed a chunk of PTY output, returning every OSC event it completed.
    /// Test convenience: production code needs the offsets, so `read_loop`
    /// calls `parse_with_end` directly.
    #[cfg(test)]
    pub fn parse(&mut self, data: &[u8]) -> Vec<OscEvent> {
        self.parse_with_end(data)
            .into_iter()
            .map(|(_, event)| event)
            .collect()
    }

    /// Like `parse`, but pairs every event with the offset in `data` just past
    /// the byte that completed it (for a sequence carried over from a previous
    /// chunk, the offset is relative to this chunk). Splitting the chunk at
    /// these offsets lets the reader forward the bytes preceding an event
    /// before announcing the event itself — that ordering is what allows the
    /// renderer to bind a `tab-status` event to the exact terminal line where
    /// its OSC sequence appeared.
    pub fn parse_with_end(&mut self, data: &[u8]) -> Vec<(usize, OscEvent)> {
        let mut events = Vec::new();

        let mut i = 0;
        while i < data.len() {
            // Ground state reacts only to ESC and BEL: jump straight to the
            // next one instead of dispatching every plain-text byte (the
            // overwhelmingly common case on a busy PTY).
            if self.state == State::Ground {
                let rest = &data[i..];
                let skip = rest
                    .iter()
                    .position(|&b| b == 0x1b || b == 0x07)
                    .unwrap_or(rest.len());
                i += skip;
                if i >= data.len() {
                    break;
                }
            }
            let byte = data[i];
            match self.state {
                State::Ground => match byte {
                    0x1b => self.state = State::AfterEsc,
                    0x07 => events.push((i + 1, OscEvent::Bell)),
                    _ => {}
                },
                State::AfterEsc => {
                    if byte == b']' {
                        self.begin_osc();
                    } else {
                        // CSI / DCS / anything else: we only care about OSC.
                        self.state = State::Ground;
                    }
                }
                State::InOsc => match byte {
                    0x07 => events.extend(self.finish_osc().into_iter().map(|e| (i + 1, e))),
                    b';' => self.push_param(),
                    0x1b => {
                        // Either the start of an `ESC \` (ST) terminator, or a
                        // nested OSC from truncated / binary output.
                        self.flush_param();
                        self.state = State::InOscAfterEsc;
                    }
                    _ => {
                        if self.buffer.len() >= MAX_OSC_LEN
                            || self.payload_len + self.buffer.len() > MAX_OSC_LEN
                        {
                            // Runaway sequence: drop it and resynchronise.
                            self.abort_osc();
                        } else {
                            self.buffer.push(byte);
                        }
                    }
                },
                State::InOscAfterEsc => {
                    if byte == b'\\' {
                        // ST terminator.
                        events.extend(self.finish_osc().into_iter().map(|e| (i + 1, e)));
                    } else if byte == b']' {
                        // A new OSC started before the previous one was
                        // terminated: the partial sequence is garbage, so throw
                        // away everything accumulated so far and start clean.
                        self.begin_osc();
                    } else {
                        // Not a terminator after all: keep the payload going —
                        // but under the same whole-sequence cap as a data byte,
                        // or a payload sitting exactly at the cap grows past it
                        // here, two unchecked bytes per ESC.
                        if self.payload_len + self.buffer.len() + 2 > MAX_OSC_LEN {
                            self.abort_osc();
                        } else {
                            self.buffer.push(0x1b);
                            self.buffer.push(byte);
                            self.state = State::InOsc;
                        }
                    }
                }
            }
            i += 1;
        }

        events
    }

    fn begin_osc(&mut self) {
        self.buffer.clear();
        self.params.clear();
        self.payload_len = 0;
        self.state = State::InOsc;
    }

    /// A `;` inside the payload: always record the segment, even an empty
    /// one, so a rejoined payload (title, JSON) keeps every separator.
    fn push_param(&mut self) {
        let param = std::mem::take(&mut self.buffer);
        match self.params.len() {
            // The code parameter is framing, not payload.
            0 => {}
            // First payload segment: no separator precedes it.
            1 => self.payload_len += param.len(),
            _ => self.payload_len += param.len() + 1,
        }
        self.params.push(param);
        if self.payload_len > MAX_OSC_LEN {
            // Runaway many-delimiter sequence: drop it and resynchronise.
            self.abort_osc();
        }
    }

    /// End-of-sequence flush: a trailing empty segment carries no information
    /// and would corrupt a rejoined payload, so drop it.
    fn flush_param(&mut self) {
        if !self.buffer.is_empty() {
            self.push_param();
        }
    }

    /// Close the current OSC sequence and interpret it.
    fn finish_osc(&mut self) -> Vec<OscEvent> {
        self.flush_param();
        let event = Self::interpret(&self.params);
        self.reset();
        event.into_iter().collect()
    }

    /// Discard an OSC sequence we decided not to trust.
    fn abort_osc(&mut self) {
        self.reset();
    }

    fn reset(&mut self) {
        self.buffer.clear();
        self.params.clear();
        self.payload_len = 0;
        self.state = State::Ground;
    }

    fn interpret(params: &[Vec<u8>]) -> Option<OscEvent> {
        if params.len() < 2 {
            return None;
        }
        let code = str::from_utf8(&params[0]).ok()?;
        // The payload is everything after the first `;`, rejoined: `;` is a
        // legal character inside titles, paths and OSC 7777 JSON, so the
        // parameter split is only a framing convenience.
        let parts: Option<Vec<&str>> = params[1..]
            .iter()
            .map(|p| str::from_utf8(p).ok())
            .collect();
        let value = parts?.join(";");

        match code {
            "0" | "1" | "2" => Some(OscEvent::TitleChanged(value)),
            "7" => Some(OscEvent::CwdChanged(parse_osc7_path(&value))),
            "9" if value == "claude-done" => Some(OscEvent::PromptReady),
            "9" if value.starts_with("claude-start") || value.starts_with("qoder-start") => {
                parse_agent_start(&value)
            }
            "7777" if !value.is_empty() => Some(OscEvent::Clitab(value)),
            _ => None,
        }
    }
}

/// Decode `<agent>-start[ <command line>]` into the normalized agent name and
/// its launch arguments. A malformed or unsafe argument string drops the args
/// (the start signal itself survives) rather than guessing at shell syntax;
/// the arguments are replayed into a shell at resume time, so the parser only
/// accepts plain tokens, quotes and backslash escapes — never expansions or
/// control operators.
fn parse_agent_start(value: &str) -> Option<OscEvent> {
    for (prefix, agent) in [("claude-start", "claude"), ("qoder-start", "qoder")] {
        let Some(rest) = value.strip_prefix(prefix) else {
            continue;
        };
        if rest.is_empty() {
            return Some(OscEvent::AgentStart { agent: agent.into(), args: Vec::new() });
        }
        let raw = rest.strip_prefix(' ')?;
        return Some(OscEvent::AgentStart {
            agent: agent.into(),
            args: parse_launch_args(raw),
        });
    }
    None
}

/// Split a captured launch command line into shell arguments. Conservative on
/// purpose: unquoted shell operators (`;`, `|`, `&`, redirects, `$`, backticks,
/// comments) mean the line was more than a bare agent invocation, and unbalanced
/// quotes or control characters are rejected outright — all degrade to "no
/// args". Quoted values are kept literal; expansion syntax is refused so a
/// stale `$(...)` is never replayed.
fn parse_launch_args(raw: &str) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut has_token = false;
    let mut chars = raw.chars().peekable();

    while let Some(c) = chars.next() {
        match c {
            ' ' | '\t' => {
                if has_token {
                    args.push(std::mem::take(&mut cur));
                    has_token = false;
                }
            }
            '\'' => {
                has_token = true;
                let mut closed = false;
                for c in chars.by_ref() {
                    if c == '\'' {
                        closed = true;
                        break;
                    }
                    if !is_safe_arg_char(c) {
                        return Vec::new();
                    }
                    cur.push(c);
                }
                if !closed {
                    return Vec::new();
                }
            }
            '"' => {
                has_token = true;
                let mut closed = false;
                while let Some(c) = chars.next() {
                    match c {
                        '"' => {
                            closed = true;
                            break;
                        }
                        '\\' => {
                            let Some(next) = chars.next() else {
                                return Vec::new();
                            };
                            if !is_safe_arg_char(next) {
                                return Vec::new();
                            }
                            cur.push(next);
                        }
                        '$' | '`' => return Vec::new(),
                        _ => {
                            if !is_safe_arg_char(c) {
                                return Vec::new();
                            }
                            cur.push(c);
                        }
                    }
                }
                if !closed {
                    return Vec::new();
                }
            }
            '\\' => {
                let Some(next) = chars.next() else {
                    return Vec::new();
                };
                if !is_safe_arg_char(next) {
                    return Vec::new();
                }
                has_token = true;
                cur.push(next);
            }
            ';' | '|' | '&' | '<' | '>' | '(' | ')' | '{' | '}' | '$' | '`' | '#' | '\n'
            | '\r' => return Vec::new(),
            _ => {
                if !is_safe_arg_char(c) {
                    return Vec::new();
                }
                has_token = true;
                cur.push(c);
            }
        }
    }

    if has_token {
        args.push(cur);
    }
    // Bound what gets persisted and replayed: an accidental paste must not
    // bloat the snapshot or the injected resume line. Resume flags stay in
    // the raw args here so a hand-typed `--resume <sid>` can bind its
    // session; `agent_started` strips them before snapshotting the args.
    if !launch_args_within_budget(&args) {
        return Vec::new();
    }
    args
}

/// The size budget shared by the capture path (above) and the snapshot
/// deserializer (`restore.rs`): at most 32 arguments and 1024 bytes including
/// separators. One definition so the two ingress points cannot drift.
pub(crate) fn launch_args_within_budget(args: &[String]) -> bool {
    args.len() <= 32 && args.iter().map(|a| a.len() + 1).sum::<usize>() <= 1024
}

/// Drop an existing `--resume`/`-r` invocation before persisting launch args.
/// clitab's own resume injection is also a launch, so without this its
/// `<agent> --resume <sid>` line would be captured and replayed next time as
/// a duplicate `--resume` (and pin an older sid). Restore always appends the
/// canonical binding sid itself.
pub(crate) fn without_resume_flags(args: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(args.len());
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "--resume" || arg == "-r" {
            // Both accept an optional value: skip it when present.
            i += 1;
            if i < args.len() && !args[i].starts_with('-') {
                i += 1;
            }
            continue;
        }
        if arg.starts_with("--resume=") || arg.starts_with("-r=") {
            i += 1;
            continue;
        }
        out.push(args[i].clone());
        i += 1;
    }
    out
}

/// Printable, non-control text (spaces allowed inside quoted arguments).
fn is_safe_arg_char(c: char) -> bool {
    !c.is_control() && c != '\u{7f}'
}

/// `OSC 7` payloads look like `file://<hostname><path>`, where the path may be
/// percent-encoded. Some shells emit a bare path instead.
fn parse_osc7_path(value: &str) -> String {
    let rest = match value.strip_prefix("file:") {
        Some(rest) => {
            // Skip the `//` and the authority component.
            let rest = rest.strip_prefix("//").unwrap_or(rest);
            match rest.find('/') {
                Some(pos) => &rest[pos..],
                None => return String::from("/"),
            }
        }
        None => value,
    };
    percent_decode(rest)
}

/// Percent-decode byte-wise, so multi-byte UTF-8 (e.g. Chinese directory
/// names) reassembles correctly. Malformed escapes stay literal rather than
/// erroring — a weird path should still open a tab; bytes that don't
/// reassemble into UTF-8 become U+FFFD.
pub(crate) fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;

    while i < bytes.len() {
        // Work on bytes, never on &str slices: a literal '%' inside a raw
        // UTF-8 path can be followed by a multi-byte character, and slicing
        // two bytes off it would panic mid-char.
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push(hi << 4 | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }

    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Heuristic: does this title look like a filesystem path (i.e. a shell prompt)
/// rather than a name set by a TUI such as Claude Code?
pub fn looks_like_path(title: &str) -> bool {
    title.is_empty() || title.starts_with('/') || title.starts_with("~/")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn title_osc0() {
        let mut parser = OscParser::new();
        let events = parser.parse(b"\x1b]0;Hello World\x07");
        assert_eq!(events, vec![OscEvent::TitleChanged("Hello World".into())]);
    }

    #[test]
    fn title_osc2() {
        let mut parser = OscParser::new();
        let events = parser.parse(b"\x1b]2;Claude Code\x07");
        assert_eq!(events, vec![OscEvent::TitleChanged("Claude Code".into())]);
    }

    #[test]
    fn st_terminated_osc() {
        let mut parser = OscParser::new();
        let events = parser.parse(b"\x1b]0;Claude Code\x1b\\then some text");
        assert_eq!(events, vec![OscEvent::TitleChanged("Claude Code".into())]);
        // The parser must be back on the ground and still see later sequences.
        let events = parser.parse(b"\x1b]0;Again\x07");
        assert_eq!(events, vec![OscEvent::TitleChanged("Again".into())]);
    }

    #[test]
    fn standalone_bell() {
        let mut parser = OscParser::new();
        let events = parser.parse(b"\x07");
        assert_eq!(events, vec![OscEvent::Bell]);
    }

    #[test]
    fn bell_only_when_not_inside_osc() {
        let mut parser = OscParser::new();
        let events = parser.parse(b"prompt\x07\x1b]0;Title\x07more");
        assert_eq!(
            events,
            vec![OscEvent::Bell, OscEvent::TitleChanged("Title".into())]
        );
    }

    #[test]
    fn osc7_cwd_with_authority() {
        let mut parser = OscParser::new();
        let events = parser.parse(b"\x1b]7;file://myhost/Users/yiyi/projects\x07");
        assert_eq!(
            events,
            vec![OscEvent::CwdChanged("/Users/yiyi/projects".into())]
        );
    }

    #[test]
    fn osc7_percent_decoded() {
        let mut parser = OscParser::new();
        let events = parser.parse(b"\x1b]7;file://h/Users/yiyi/my%20dir\x07");
        assert_eq!(
            events,
            vec![OscEvent::CwdChanged("/Users/yiyi/my dir".into())]
        );
    }

    /// A literal '%' followed by a multi-byte character must not panic (the
    /// bytes after it are not a char-boundary-aligned pair), and a fully
    /// percent-encoded path must still decode.
    #[test]
    fn osc7_raw_percent_and_multibyte() {
        let mut parser = OscParser::new();
        let events = parser.parse("\x1b]7;file://h/tmp/100%中文\x07".as_bytes());
        assert_eq!(events, vec![OscEvent::CwdChanged("/tmp/100%中文".into())]);

        let mut parser = OscParser::new();
        let events = parser.parse("\x1b]7;file://h/tmp/%E4%B8%AD%E6%96%87\x07".as_bytes());
        assert_eq!(events, vec![OscEvent::CwdChanged("/tmp/中文".into())]);
    }

    /// Undecodable bytes cost only themselves (lossy replacement), not the
    /// whole path: rolling back to the raw input would discard every escape
    /// that *did* decode, leaving a worse path than the partial decode.
    #[test]
    fn percent_decode_is_lossy_on_invalid_utf8() {
        assert_eq!(percent_decode("/tmp/a%20b%FF"), "/tmp/a b\u{FFFD}");
    }

    #[test]
    fn osc7_bare_path() {
        let mut parser = OscParser::new();
        let events = parser.parse(b"\x1b]7;/tmp/work\x07");
        assert_eq!(events, vec![OscEvent::CwdChanged("/tmp/work".into())]);
    }

    #[test]
    fn osc9_claude_done() {
        let mut parser = OscParser::new();
        let events = parser.parse(b"\x1b]9;claude-done\x1b\\");
        assert_eq!(events, vec![OscEvent::PromptReady]);
    }

    /// The shell integration's strict agent-launch signal: the payload names
    /// the agent, normalized to the protocol spelling (`qodercli` → `qoder`).
    #[test]
    fn osc9_agent_start() {
        let mut parser = OscParser::new();
        let events = parser.parse(b"\x1b]9;claude-start\x1b\\");
        assert_eq!(
            events,
            vec![OscEvent::AgentStart { agent: "claude".into(), args: Vec::new() }]
        );
        let events = parser.parse(b"\x1b]9;qoder-start\x1b\\");
        assert_eq!(
            events,
            vec![OscEvent::AgentStart { agent: "qoder".into(), args: Vec::new() }]
        );
        // Any other OSC 9 payload stays ignored.
        let events = parser.parse(b"\x1b]9;vim-start\x1b\\");
        assert!(events.is_empty());
    }

    #[test]
    fn osc9_agent_start_carries_launch_args() {
        let mut parser = OscParser::new();
        let events = parser.parse(b"\x1b]9;qoder-start --yolo\x1b\\");
        assert_eq!(
            events,
            vec![OscEvent::AgentStart {
                agent: "qoder".into(),
                args: vec!["--yolo".into()]
            }]
        );
        let events =
            parser.parse(b"\x1b]9;claude-start --dangerously-skip-permissions --model 'opus x'\x1b\\");
        assert_eq!(
            events,
            vec![OscEvent::AgentStart {
                agent: "claude".into(),
                args: vec![
                    "--dangerously-skip-permissions".into(),
                    "--model".into(),
                    "opus x".into(),
                ]
            }]
        );
        // Resume flags survive parsing so a hand-typed `--resume <sid>`
        // binds the session before the next prompt; persistence strips them
        // from `last_agent_args` so restore cannot replay a duplicate.
        let events =
            parser.parse(b"\x1b]9;qoder-start --resume old-sid --yolo\x1b\\");
        assert_eq!(
            events,
            vec![OscEvent::AgentStart {
                agent: "qoder".into(),
                args: vec!["--resume".into(), "old-sid".into(), "--yolo".into()]
            }]
        );
        let events = parser.parse(b"\x1b]9;qoder-start --resume=old-sid -r old2\x1b\\");
        assert_eq!(
            events,
            vec![OscEvent::AgentStart {
                agent: "qoder".into(),
                args: vec![
                    "--resume=old-sid".into(),
                    "-r".into(),
                    "old2".into(),
                ]
            }]
        );
    }

    #[test]
    fn osc9_agent_start_rejects_shell_syntax_and_expansions() {
        let mut parser = OscParser::new();
        for payload in [
            "claude-start --yolo; rm -rf /",
            "claude-start --yolo | tee log",
            "claude-start --model $(whoami)",
            "claude-start --model \"$(whoami)\"",
            "claude-start --model 'unclosed",
        ] {
            let bytes = format!("\x1b]9;{payload}\x1b\\");
            assert_eq!(
                parser.parse(bytes.as_bytes()),
                vec![OscEvent::AgentStart { agent: "claude".into(), args: Vec::new() }],
                "payload {payload:?} must degrade to no args"
            );
        }
    }

    #[test]
    fn unknown_osc_is_ignored() {
        let mut parser = OscParser::new();
        assert!(parser.parse(b"\x1b]133;C\x07").is_empty());
        // ...and must not leak into the next sequence.
        let events = parser.parse(b"\x1b]0;Title\x07");
        assert_eq!(events, vec![OscEvent::TitleChanged("Title".into())]);
    }

    #[test]
    fn sequence_split_across_reads() {
        let mut parser = OscParser::new();
        assert!(parser.parse(b"text \x1b]0;Clau").is_empty());
        let events = parser.parse(b"de\x07");
        assert_eq!(events, vec![OscEvent::TitleChanged("Claude".into())]);
    }

    #[test]
    fn split_st_terminator_across_reads() {
        let mut parser = OscParser::new();
        assert!(parser.parse(b"\x1b]0;Ti").is_empty());
        assert!(parser.parse(b"tle\x1b").is_empty());
        let events = parser.parse(b"\\rest");
        assert_eq!(events, vec![OscEvent::TitleChanged("Title".into())]);
    }

    #[test]
    fn runaway_osc_is_capped() {
        let mut parser = OscParser::new();
        let noise = vec![b'a'; MAX_OSC_LEN * 2];
        let mut prefixed = vec![0x1b_u8, b']'];
        prefixed.extend_from_slice(b"0;");
        prefixed.extend_from_slice(&noise);
        assert!(parser.parse(&prefixed).is_empty());
        assert!(parser.buffer.len() <= MAX_OSC_LEN);
        // The runaway payload was dropped, so a fresh sequence still parses.
        let events = parser.parse(b"\x1b]0;OK\x07");
        assert_eq!(events, vec![OscEvent::TitleChanged("OK".into())]);
    }

    /// A many-delimiter sequence must not accumulate without bounds: the cap
    /// has to hold across parameter separators, not just within one parameter
    /// (an unterminated `ESC ] 7777 ; ; ; …` stream must not pin every
    /// segment forever).
    #[test]
    fn semicolon_run_osc_is_capped() {
        let mut parser = OscParser::new();
        let mut flood = vec![0x1b_u8, b']'];
        flood.extend_from_slice(b"7777");
        flood.resize(flood.len() + MAX_OSC_LEN * 50, b';');
        assert!(parser.parse(&flood).is_empty());
        assert!(
            parser.params.len() <= MAX_OSC_LEN + 2,
            "params grew to {} segments",
            parser.params.len()
        );
        // The flood was dropped, so a fresh sequence still parses.
        let events = parser.parse(b"\x1b]0;OK\x07");
        assert_eq!(events, vec![OscEvent::TitleChanged("OK".into())]);
    }

    /// The re-entry arm (an `ESC` inside the payload that turned out not to
    /// start an ST terminator) pushes two more bytes: a payload flushed to
    /// exactly `MAX_OSC_LEN` — which `push_param`'s `> MAX` check lets
    /// through — plus that pair accumulates `MAX_OSC_LEN + 2` against the
    /// whole-sequence cap unless the re-entry consults it too.
    #[test]
    fn esc_reentry_honors_the_whole_sequence_cap() {
        let mut parser = OscParser::new();
        let mut flood = vec![0x1b_u8, b']'];
        flood.extend_from_slice(b"7777;");
        flood.resize(flood.len() + MAX_OSC_LEN, b'a');
        flood.extend_from_slice(b"\x1bx");
        assert!(parser.parse(&flood).is_empty());
        let accumulated = parser.payload_len + parser.buffer.len();
        assert!(
            accumulated <= MAX_OSC_LEN,
            "accumulated {accumulated} bytes against a cap of {MAX_OSC_LEN}"
        );
        // The flood was dropped, so a fresh sequence still parses.
        let events = parser.parse(b"\x1b]0;OK\x07");
        assert_eq!(events, vec![OscEvent::TitleChanged("OK".into())]);
    }

    #[test]
    fn deeply_nested_osc_resynchronises() {
        let mut parser = OscParser::new();
        let mut junk = Vec::new();
        for _ in 0..10 {
            junk.extend_from_slice(b"\x1b]\x1b");
        }
        parser.parse(&junk);
        let events = parser.parse(b"]0;Back\x07");
        assert!(events.contains(&OscEvent::TitleChanged("Back".into())));
    }

    #[test]
    fn csi_sequences_are_skipped() {
        let mut parser = OscParser::new();
        assert!(parser.parse(b"\x1b[31mred\x1b[0m").is_empty());
        let events = parser.parse(b"\x1b]0;Title\x07");
        assert_eq!(events, vec![OscEvent::TitleChanged("Title".into())]);
    }

    #[test]
    fn parse_with_end_reports_completion_offsets() {
        let mut parser = OscParser::new();
        // a(0) b(1) ESC(2) ](3) 0(4) ;(5) T(6) BEL(7) c(8) d(9):
        // the event completes just past the BEL, at offset 8.
        let events = parser.parse_with_end(b"ab\x1b]0;T\x07cd");
        assert_eq!(events, vec![(8, OscEvent::TitleChanged("T".into()))]);

        // A standalone BEL at index 0 ends at 1.
        let events = parser.parse_with_end(b"\x07x");
        assert_eq!(events, vec![(1, OscEvent::Bell)]);

        // An ST-terminated sequence ends just past the backslash:
        // ESC(0) ](1) 7777(2..5) ;(6) {(7) }(8) ESC(9) \(10) r(11) → end = 11.
        let events = parser.parse_with_end(b"\x1b]7777;{}\x1b\\rest");
        assert_eq!(events, vec![(11, OscEvent::Clitab("{}".into()))]);

        // A sequence carried over from a previous chunk completes in this
        // one; the offset is relative to the current chunk:
        // t(0) l(1) e(2) BEL(3) t(4) … → end = 4.
        let mut parser = OscParser::new();
        assert!(parser.parse_with_end(b"\x1b]0;Ti").is_empty());
        let events = parser.parse_with_end(b"tle\x07tail");
        assert_eq!(events, vec![(4, OscEvent::TitleChanged("Title".into()))]);
    }

    #[test]
    fn path_heuristic() {
        assert!(looks_like_path("/Users/yiyi/code"));
        assert!(looks_like_path("~/code"));
        assert!(!looks_like_path("✳ Fix the build"));
    }

    #[test]
    fn osc7777_json_payload() {
        let mut parser = OscParser::new();
        let events = parser.parse(b"\x1b]7777;{\"e\":\"stop\"}\x1b\\");
        assert_eq!(events, vec![OscEvent::Clitab("{\"e\":\"stop\"}".into())]);
    }

    /// `;` is legal inside JSON strings; the parameter splitter must not eat
    /// it, and consecutive semicolons must survive the rejoin.
    #[test]
    fn semicolons_inside_json_survive_rejoin() {
        let mut parser = OscParser::new();
        let events = parser.parse(b"\x1b]7777;{\"e\":\"notify\",\"msg\":\"a;b;;c\"}\x07");
        assert_eq!(
            events,
            vec![OscEvent::Clitab("{\"e\":\"notify\",\"msg\":\"a;b;;c\"}".into())]
        );
    }

    #[test]
    fn osc7777_empty_payload_is_ignored() {
        let mut parser = OscParser::new();
        assert!(parser.parse(b"\x1b]7777;\x07").is_empty());
        assert!(parser.parse(b"\x1b]7777;\x1b\\").is_empty());
        // The parser is still healthy afterwards.
        let events = parser.parse(b"\x1b]7777;{\"e\":\"prompt\"}\x07");
        assert_eq!(events, vec![OscEvent::Clitab("{\"e\":\"prompt\"}".into())]);
    }

    #[test]
    fn osc7777_split_across_reads() {
        let mut parser = OscParser::new();
        assert!(parser.parse(b"\x1b]7777;{\"e\":").is_empty());
        let events = parser.parse(b"\"tool\",\"tool\":\"Bash\"}\x1b\\");
        assert_eq!(
            events,
            vec![OscEvent::Clitab("{\"e\":\"tool\",\"tool\":\"Bash\"}".into())]
        );
    }

    /// A submitted prompt is echoed verbatim in the OSC 7777 payload: long
    /// prompts (multi-KB pasted code / Chinese text) must still decode whole,
    /// also when the sequence spans several PTY reads.
    #[test]
    fn osc7777_long_prompt_survives_chunked_reads() {
        let msg = "长提示词".repeat(1000);
        let payload = format!("{{\"e\":\"prompt\",\"msg\":\"{msg}\"}}");
        assert!(payload.len() > 4096, "test payload must exceed the old cap");
        let sequence = format!("\x1b]7777;{payload}\x1b\\");

        let mut parser = OscParser::new();
        let mut events = Vec::new();
        for chunk in sequence.as_bytes().chunks(1024) {
            events.extend(parser.parse(chunk));
        }
        assert_eq!(events, vec![OscEvent::Clitab(payload)]);
    }

    /// The rejoin also makes multi-semicolon titles faithful instead of
    /// truncating at the first `;`.
    #[test]
    fn title_with_semicolon_keeps_full_payload() {
        let mut parser = OscParser::new();
        let events = parser.parse(b"\x1b]0;user@host;project\x07");
        assert_eq!(
            events,
            vec![OscEvent::TitleChanged("user@host;project".into())]
        );
    }
}
