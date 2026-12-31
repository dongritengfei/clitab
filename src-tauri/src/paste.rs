//! Pasteboard → terminal paste payload. A paste into the terminal turns
//! copied files into their absolute paths, copied images into a PNG in a
//! dedicated cache directory, and leaves plain text untouched (see the
//! product rules in `clipboard_paste`). The renderer intercepts the DOM paste
//! event and calls this command instead of letting xterm read the plain-text
//! view of the pasteboard, which Finder files and screenshots do not have.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use chrono::Local;

/// Pasted images stay on disk for a week: an agent session can reference the
/// path days later, so clearing on exit or reboot would break it.
pub const IMAGE_RETENTION: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const IMAGE_PREFIX: &str = "pasted-image-";
const IMAGE_SUFFIX: &str = ".png";
const IMAGE_DIR_NAME: &str = "pasted-images";

/// Serializes dedupe-scan + write so two tabs pasting at once cannot both
/// create a file for the same image.
static PASTE_LOCK: Mutex<()> = Mutex::new(());

/// Directory holding pasted images, under the app's cache dir
/// (`~/Library/Caches/com.clitab.app/pasted-images` on macOS).
pub fn image_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("could not resolve the app cache directory: {e}"))?;
    Ok(cache.join(IMAGE_DIR_NAME))
}

/// Drop pasted images older than [`IMAGE_RETENTION`]. Best-effort: a missing
/// or unreadable directory is not an error (nothing to clean). Only our own
/// files are touched, so a mis-pointed directory can never lose user data.
pub fn cleanup_stale(dir: &Path, now: SystemTime) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if !name.starts_with(IMAGE_PREFIX) || !name.ends_with(IMAGE_SUFFIX) {
            continue;
        }
        let stale = meta
            .modified()
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age > IMAGE_RETENTION);
        if stale {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Escape a path for pasting into an interactive shell. Spaces and shell
/// metacharacters get a backslash; non-ASCII characters (CJK, emoji) are
/// valid word characters and stay untouched so the path stays readable.
pub fn escape_path(path: &str) -> String {
    const SPECIAL: &[char] = &[
        ' ', '\t', '\n', '\r', '\\', '\'', '"', '$', '&', ';', '|', '<', '>', '(', ')', '{', '}',
        '[', ']', '*', '?', '!', '#', '~', '`',
    ];
    let mut out = String::with_capacity(path.len() + 8);
    for ch in path.chars() {
        if SPECIAL.contains(&ch) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// One-line, space-separated, trailing space: matches how dragging files
/// into a terminal leaves the prompt ready for the next word.
pub fn format_path_payload(paths: &[String]) -> String {
    let mut out = String::new();
    for (i, path) in paths.iter().enumerate() {
        if i > 0 {
            out.push(' ');
        }
        out.push_str(&escape_path(path));
    }
    out.push(' ');
    out
}

/// Find an existing pasted image with identical bytes (same clipboard image
/// pasted again, even across restarts) or write a new timestamped PNG. The
/// caller must hold [`PASTE_LOCK`].
pub fn save_pasted_image(dir: &Path, png: &[u8]) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;

    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !name.starts_with(IMAGE_PREFIX) || !name.ends_with(IMAGE_SUFFIX) {
                continue;
            }
            // Identical bytes imply identical length: skip the full read for
            // any file whose size already rules out a match.
            let Ok(meta) = entry.metadata() else { continue };
            if meta.len() != png.len() as u64 {
                continue;
            }
            if std::fs::read(&path).is_ok_and(|existing| existing == png) {
                return Ok(path);
            }
        }
    }

    let stamp = Local::now().format("%Y-%m-%d-%H%M%S");
    let mut path = dir.join(format!("{IMAGE_PREFIX}{stamp}{IMAGE_SUFFIX}"));
    let mut suffix = 2;
    while path.exists() {
        path = dir.join(format!("{IMAGE_PREFIX}{stamp}-{suffix}{IMAGE_SUFFIX}"));
        suffix += 1;
    }
    std::fs::write(&path, png).map_err(|e| format!("cannot write {}: {e}", path.display()))?;
    Ok(path)
}

/// What the pasteboard carries that matters to a terminal paste, in product
/// priority order: files > text > image.
pub enum ClipboardContent {
    Files(Vec<String>),
    Text(String),
    Image(Vec<u8>),
    Empty,
}

#[cfg(target_os = "macos")]
fn read_clipboard() -> Result<ClipboardContent, String> {
    use objc2_app_kit::{
        NSBitmapImageFileType, NSBitmapImageRep, NSPasteboard, NSPasteboardTypeFileURL,
        NSPasteboardTypePNG, NSPasteboardTypeString, NSPasteboardTypeTIFF,
    };
    use objc2_foundation::NSDictionary;

    let pboard = NSPasteboard::generalPasteboard();
    // SAFETY: the pasteboard type constants are immutable `extern static`s.
    let (file_url_type, string_type, png_type, tiff_type) = unsafe {
        (
            &*NSPasteboardTypeFileURL,
            &*NSPasteboardTypeString,
            &*NSPasteboardTypePNG,
            &*NSPasteboardTypeTIFF,
        )
    };

    let mut paths: Vec<String> = Vec::new();
    if let Some(items) = pboard.pasteboardItems() {
        for item in items.iter() {
            let Some(raw) = item.stringForType(file_url_type) else {
                continue;
            };
            if let Some(path) = crate::services::resolve_file_url(&raw.to_string()) {
                paths.push(path);
            }
        }
    }
    if paths.is_empty() {
        if let Some(raw) = pboard.stringForType(file_url_type) {
            if let Some(path) = crate::services::resolve_file_url(&raw.to_string()) {
                paths.push(path);
            }
        }
    }
    if !paths.is_empty() {
        return Ok(ClipboardContent::Files(paths));
    }

    if let Some(text) = pboard.stringForType(string_type) {
        if !text.is_empty() {
            return Ok(ClipboardContent::Text(text.to_string()));
        }
    }

    // Already PNG: keep the bytes verbatim (screenshots on modern macOS).
    if let Some(png) = pboard.dataForType(png_type) {
        return Ok(ClipboardContent::Image(png.to_vec()));
    }
    // Other bitmap formats (TIFF from Preview/Safari, …): decode and encode
    // as PNG so the saved file has one predictable format.
    if let Some(tiff) = pboard.dataForType(tiff_type) {
        let rep = NSBitmapImageRep::imageRepWithData(&tiff)
            .ok_or_else(|| "unsupported clipboard image format".to_string())?;
        let props: objc2::rc::Retained<
            NSDictionary<objc2_app_kit::NSBitmapImageRepPropertyKey, objc2::runtime::AnyObject>,
        > = NSDictionary::new();
        // SAFETY: PNG output expects an empty properties dictionary, which is
        // what `NSDictionary::new()` provides.
        let png = unsafe {
            rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &props)
        }
        .ok_or_else(|| "could not encode the clipboard image as PNG".to_string())?;
        return Ok(ClipboardContent::Image(png.to_vec()));
    }

    Ok(ClipboardContent::Empty)
}

#[cfg(not(target_os = "macos"))]
fn read_clipboard() -> Result<ClipboardContent, String> {
    Ok(ClipboardContent::Empty)
}

#[cfg(target_os = "macos")]
fn write_clipboard(text: &str) -> Result<(), String> {
    use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
    use objc2_foundation::NSString;

    let pboard = NSPasteboard::generalPasteboard();
    pboard.clearContents();
    // SAFETY: the pasteboard type constant is an immutable `extern static`.
    let string_type = unsafe { &*NSPasteboardTypeString };
    if pboard.setString_forType(&NSString::from_str(text), string_type) {
        Ok(())
    } else {
        Err("could not write to the clipboard".to_string())
    }
}

#[cfg(not(target_os = "macos"))]
fn write_clipboard(_text: &str) -> Result<(), String> {
    Err("clipboard copy is only supported on macOS".to_string())
}

/// Replace the pasteboard with plain text (used by the hook-update prompt's
/// Copy button, where WKWebView's async clipboard API is unreliable).
#[tauri::command]
pub fn copy_text(text: String) -> Result<(), String> {
    write_clipboard(&text)
}

/// How the renderer should deliver the payload to the terminal. Paths are
/// sent as literal input so agent CLIs do not rewrite a bracketed paste into
/// their own file/image syntax (`@path`, `[Image #N]`); text keeps xterm's
/// usual paste handling (line endings, bracketed paste, multi-line safety).
#[derive(serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PasteKind {
    Text,
    Paths,
}

#[derive(serde::Serialize)]
pub struct PasteResponse {
    pub kind: PasteKind,
    pub text: String,
}

/// Resolve the pasteboard into the exact text to insert into the terminal.
/// Empty text means "nothing to paste".
#[tauri::command]
pub fn clipboard_paste(app: tauri::AppHandle) -> Result<PasteResponse, String> {
    let _guard = crate::pty::lock(&PASTE_LOCK);
    match read_clipboard()? {
        ClipboardContent::Files(paths) => Ok(PasteResponse {
            kind: PasteKind::Paths,
            text: format_path_payload(&paths),
        }),
        ClipboardContent::Text(text) => Ok(PasteResponse {
            kind: PasteKind::Text,
            text,
        }),
        ClipboardContent::Image(png) => {
            let dir = image_dir(&app)?;
            let path = save_pasted_image(&dir, &png)
                .map_err(|e| format!("Could not save pasted image: {e}"))?;
            let path = path.to_string_lossy().into_owned();
            Ok(PasteResponse {
                kind: PasteKind::Paths,
                text: format_path_payload(&[path]),
            })
        }
        ClipboardContent::Empty => Ok(PasteResponse {
            kind: PasteKind::Text,
            text: String::new(),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> PathBuf {
        std::env::temp_dir().join(format!("clitab-paste-test-{}", uuid::Uuid::new_v4()))
    }

    #[test]
    fn escapes_spaces_and_shell_metacharacters_only() {
        assert_eq!(escape_path("/Users/me/photo.png"), "/Users/me/photo.png");
        assert_eq!(
            escape_path("/Users/me/My Docs/a (1) & b$.png"),
            "/Users/me/My\\ Docs/a\\ \\(1\\)\\ \\&\\ b\\$.png"
        );
        // Non-ASCII characters are valid word characters: readable, unquoted.
        assert_eq!(escape_path("/Users/me/图片/截图 1.png"), "/Users/me/图片/截图\\ 1.png");
    }

    #[test]
    fn path_payload_is_single_line_with_trailing_space() {
        let paths = vec!["/a b".to_string(), "/c/d.png".to_string()];
        assert_eq!(format_path_payload(&paths), "/a\\ b /c/d.png ");
        assert_eq!(format_path_payload(&["/a/图片.png".to_string()]), "/a/图片.png ");
    }

    #[test]
    fn cleanup_removes_only_stale_pasted_images() {
        let dir = temp_dir();
        std::fs::create_dir_all(&dir).unwrap();
        let now = SystemTime::now();
        let old = now - Duration::from_secs(8 * 24 * 60 * 60);
        let stale = dir.join("pasted-image-old.png");
        let fresh = dir.join("pasted-image-new.png");
        let foreign = dir.join("notes.png");
        for path in [&stale, &fresh, &foreign] {
            std::fs::write(path, b"x").unwrap();
        }
        for path in [&stale, &foreign] {
            let file = std::fs::File::options().write(true).open(path).unwrap();
            file.set_modified(old).unwrap();
        }
        cleanup_stale(&dir, now);
        assert!(!stale.exists());
        assert!(fresh.exists());
        // Files outside our naming scheme are never touched.
        assert!(foreign.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn identical_image_reuses_the_same_file() {
        let dir = temp_dir();
        let first = save_pasted_image(&dir, b"png-bytes").unwrap();
        let second = save_pasted_image(&dir, b"png-bytes").unwrap();
        assert_eq!(first, second);
        let name = first.file_name().unwrap().to_str().unwrap();
        assert!(name.starts_with(IMAGE_PREFIX) && name.ends_with(IMAGE_SUFFIX));
        assert_eq!(std::fs::read(&first).unwrap(), b"png-bytes");
        // A different image gets its own file, even within the same second.
        let other = save_pasted_image(&dir, b"other-bytes").unwrap();
        assert_ne!(first, other);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
