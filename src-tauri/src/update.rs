//! Update checking against GitHub Releases and installer download.
//!
//! clitab ships as ad-hoc signed DMGs attached to GitHub releases, so the
//! updater cannot replace the running bundle in place (that would need a
//! Developer ID signature and Tauri updater keys). Instead it mirrors the
//! manual install: it selects the `.dmg` matching the running architecture,
//! downloads it into `~/Downloads` with progress events, and opens it so the
//! user can drag clitab into Applications. `check_for_update` is safe to call
//! at launch (silent) and from the Check for Updates menu item.

use semver::Version;
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

use crate::services;

const RELEASE_API: &str = "https://api.github.com/repos/dongritengfei/clitab/releases/latest";
const TRUSTED_DOWNLOAD_PREFIX: &str =
    "https://github.com/dongritengfei/clitab/releases/download/";
const USER_AGENT: &str = "clitab-updater";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const READ_TIMEOUT: Duration = Duration::from_secs(30);
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
const COPY_BUFFER: usize = 64 * 1024;

/// Latest-release verdict handed to the renderer. `camelCase` to line up with
/// `UpdateInfo` in `src/types.ts`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub available: bool,
    pub current_version: String,
    pub latest_version: String,
    pub release_url: String,
    /// Direct asset URL, present only when a trusted asset matches this
    /// architecture. Null means the caller should fall back to the release
    /// page.
    pub download_url: Option<String>,
    pub asset_name: Option<String>,
    pub asset_size: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct GitHubRelease {
    tag_name: String,
    html_url: String,
    #[serde(default)]
    assets: Vec<GitHubAsset>,
}

#[derive(Debug, Deserialize)]
struct GitHubAsset {
    name: String,
    browser_download_url: String,
    #[serde(default)]
    size: u64,
}

/// Progress payload for the `update-download-progress` event. Mirrors
/// `UpdateProgressPayload` in `src/types.ts`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProgress {
    downloaded: u64,
    total: Option<u64>,
    done: bool,
}

/// Shared updater state: the last checked release and the downloaded
/// installer path, so the renderer never supplies its own download URL or
/// file path to the privileged commands.
#[derive(Default)]
pub struct UpdateState {
    inner: Arc<Mutex<UpdateInner>>,
}

#[derive(Default)]
struct UpdateInner {
    latest: Option<UpdateInfo>,
    downloading: bool,
    downloaded: Option<PathBuf>,
}

fn lock(inner: &Mutex<UpdateInner>) -> MutexGuard<'_, UpdateInner> {
    inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[tauri::command]
pub async fn check_for_update(
    app: AppHandle,
    state: tauri::State<'_, UpdateState>,
) -> Result<UpdateInfo, String> {
    let current = app.package_info().version.to_string();
    let inner = state.inner.clone();
    let info = tauri::async_runtime::spawn_blocking(move || fetch_latest(&current))
        .await
        .map_err(|err| format!("update check failed: {err}"))??;
    let mut guard = lock(&inner);
    let same_version = guard
        .latest
        .as_ref()
        .is_some_and(|previous| previous.latest_version == info.latest_version);
    if !same_version {
        guard.downloaded = None;
    }
    guard.latest = info.available.then(|| info.clone());
    Ok(info)
}

fn fetch_latest(current_version: &str) -> Result<UpdateInfo, String> {
    let release = fetch_release()?;
    Ok(evaluate_release(release, current_version, asset_arch()))
}

fn fetch_release() -> Result<GitHubRelease, String> {
    let response = http_agent()
        .get(RELEASE_API)
        .set("Accept", "application/vnd.github+json")
        .call()
        .map_err(describe_http_error)?;
    response
        .into_json::<GitHubRelease>()
        .map_err(|err| format!("invalid release response: {err}"))
}

fn evaluate_release(
    release: GitHubRelease,
    current_version: &str,
    arch: Option<&str>,
) -> UpdateInfo {
    let latest_version = release
        .tag_name
        .trim()
        .trim_start_matches(['v', 'V'])
        .to_string();
    let available = is_newer(&latest_version, current_version);
    let asset = if available {
        arch.and_then(|arch| pick_asset(&release.assets, arch))
            .filter(|asset| asset.browser_download_url.starts_with(TRUSTED_DOWNLOAD_PREFIX))
    } else {
        None
    };
    UpdateInfo {
        available,
        current_version: current_version.to_string(),
        latest_version,
        release_url: release.html_url,
        download_url: asset.map(|asset| asset.browser_download_url.clone()),
        asset_name: asset.map(|asset| asset.name.clone()),
        asset_size: asset.and_then(|asset| (asset.size > 0).then_some(asset.size)),
    }
}

fn is_newer(latest: &str, current: &str) -> bool {
    match (Version::parse(latest), Version::parse(current)) {
        (Ok(latest), Ok(current)) => latest > current,
        _ => false,
    }
}

fn asset_arch() -> Option<&'static str> {
    match std::env::consts::ARCH {
        "aarch64" => Some("aarch64"),
        "x86_64" => Some("x64"),
        _ => None,
    }
}

fn pick_asset<'a>(assets: &'a [GitHubAsset], arch: &str) -> Option<&'a GitHubAsset> {
    let token = format!("_{arch}.");
    assets.iter().find(|asset| {
        let name = asset.name.as_str();
        name.ends_with(".dmg") && name.contains(&token)
    })
}

fn http_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(CONNECT_TIMEOUT)
        .timeout_read(READ_TIMEOUT)
        .user_agent(USER_AGENT)
        .build()
}

fn describe_http_error(err: ureq::Error) -> String {
    match err {
        ureq::Error::Status(403, _) => {
            "GitHub API rate limit reached; try again later".to_string()
        }
        ureq::Error::Status(code, _) => format!("GitHub returned HTTP {code}"),
        other => format!("network error: {other}"),
    }
}

#[tauri::command]
pub async fn download_update(
    app: AppHandle,
    state: tauri::State<'_, UpdateState>,
) -> Result<String, String> {
    let inner = state.inner.clone();
    let (url, asset_name, expected_size) = {
        let mut guard = lock(&inner);
        if guard.downloading {
            return Err("an update download is already in progress".to_string());
        }
        let Some(info) = guard.latest.clone() else {
            return Err("no update available".to_string());
        };
        if let Some(path) = guard.downloaded.as_ref().filter(|path| path.is_file()) {
            return Ok(path.to_string_lossy().into_owned());
        }
        let url = info.download_url.clone().ok_or_else(|| {
            "no installer is available for this platform; download it from the release page"
                .to_string()
        })?;
        let asset_name = info
            .asset_name
            .clone()
            .unwrap_or_else(|| format!("clitab_{}.dmg", info.latest_version));
        guard.downloading = true;
        (url, asset_name, info.asset_size)
    };

    let worker_app = app.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        download_installer(&worker_app, &url, &asset_name, expected_size)
    })
    .await
    .unwrap_or_else(|err| Err(format!("download task failed: {err}")));

    let mut guard = lock(&inner);
    guard.downloading = false;
    match outcome {
        Ok(path) => {
            guard.downloaded = Some(path.clone());
            Ok(path.to_string_lossy().into_owned())
        }
        Err(err) => Err(err),
    }
}

fn download_installer(
    app: &AppHandle,
    url: &str,
    asset_name: &str,
    expected_size: Option<u64>,
) -> Result<PathBuf, String> {
    let filename = sanitize_filename(asset_name);
    let dir = downloads_dir()?;
    std::fs::create_dir_all(&dir)
        .map_err(|err| format!("could not create {}: {err}", dir.display()))?;
    let dest = dir.join(&filename);
    if let Some(size) = expected_size {
        if std::fs::metadata(&dest).map(|meta| meta.len()).ok() == Some(size) {
            emit_progress(app, size, Some(size), true);
            return Ok(dest);
        }
    }

    let part = dir.join(format!("{filename}.part"));
    let response = http_agent()
        .get(url)
        .call()
        .map_err(describe_http_error)?;
    let total = response
        .header("Content-Length")
        .and_then(|value| value.parse::<u64>().ok())
        .or(expected_size);
    let mut reader = response.into_reader();
    let mut file = File::create(&part)
        .map_err(|err| format!("could not create {}: {err}", part.display()))?;
    let mut buffer = vec![0u8; COPY_BUFFER];
    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now();
    emit_progress(app, 0, total, false);

    let copy_result = (|| -> Result<(), String> {
        loop {
            let read = reader
                .read(&mut buffer)
                .map_err(|err| format!("download failed: {err}"))?;
            if read == 0 {
                break;
            }
            file.write_all(&buffer[..read])
                .map_err(|err| format!("could not write download: {err}"))?;
            downloaded += read as u64;
            if last_emit.elapsed() >= PROGRESS_INTERVAL {
                emit_progress(app, downloaded, total, false);
                last_emit = Instant::now();
            }
        }
        file.sync_all()
            .map_err(|err| format!("could not finish download: {err}"))
    })();
    drop(file);
    if let Err(err) = copy_result {
        let _ = std::fs::remove_file(&part);
        return Err(err);
    }
    if let Some(total) = total {
        if downloaded != total {
            let _ = std::fs::remove_file(&part);
            return Err(format!(
                "download incomplete ({downloaded} of {total} bytes)"
            ));
        }
    }
    std::fs::rename(&part, &dest).map_err(|err| {
        let _ = std::fs::remove_file(&part);
        format!("could not save installer: {err}")
    })?;
    emit_progress(app, downloaded, Some(downloaded), true);
    Ok(dest)
}

fn downloads_dir() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME")
        .ok_or_else(|| "could not locate the home directory".to_string())?;
    Ok(PathBuf::from(home).join("Downloads"))
}

fn sanitize_filename(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name).trim();
    let cleaned: String = base
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '+'))
        .collect();
    let trimmed = cleaned.trim_start_matches('.');
    if trimmed.is_empty() {
        "clitab-update.dmg".to_string()
    } else {
        trimmed.to_string()
    }
}

fn emit_progress(app: &AppHandle, downloaded: u64, total: Option<u64>, done: bool) {
    let _ = app.emit(
        "update-download-progress",
        UpdateProgress {
            downloaded,
            total,
            done,
        },
    );
}

/// Open the downloaded DMG in Finder (mounts it and shows the drag-to-
/// Applications window). The path never comes from the renderer.
#[tauri::command]
pub fn open_update_installer(state: tauri::State<'_, UpdateState>) -> Result<(), String> {
    let path = {
        let guard = lock(&state.inner);
        guard.downloaded.clone()
    };
    let Some(path) = path else {
        return Err("the update has not been downloaded yet".to_string());
    };
    let target = path
        .to_str()
        .ok_or_else(|| format!("installer path is not valid UTF-8: {}", path.display()))?;
    services::open_terminal_link(target)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(tag: &str, assets: Vec<(&str, &str, u64)>) -> GitHubRelease {
        GitHubRelease {
            tag_name: tag.to_string(),
            html_url: format!("https://github.com/dongritengfei/clitab/releases/tag/{tag}"),
            assets: assets
                .into_iter()
                .map(|(name, url, size)| GitHubAsset {
                    name: name.to_string(),
                    browser_download_url: url.to_string(),
                    size,
                })
                .collect(),
        }
    }

    #[test]
    fn newer_versions_are_detected() {
        assert!(is_newer("0.9.0", "0.8.1"));
        assert!(is_newer("1.0.0", "0.9.9"));
        assert!(is_newer("0.8.2", "0.8.1"));
        assert!(is_newer("0.9.0", "0.9.0-beta.1"));
        assert!(!is_newer("0.8.1", "0.8.1"));
        assert!(!is_newer("0.8.0", "0.8.1"));
        assert!(!is_newer("not-a-version", "0.8.1"));
        assert!(!is_newer("0.9.0", "dev"));
    }

    #[test]
    fn release_selects_the_matching_dmg() {
        let info = evaluate_release(
            release(
                "v0.9.0",
                vec![
                    (
                        "clitab_0.9.0_x64.dmg",
                        "https://github.com/dongritengfei/clitab/releases/download/v0.9.0/clitab_0.9.0_x64.dmg",
                        5_462_689,
                    ),
                    (
                        "clitab_0.9.0_aarch64.dmg",
                        "https://github.com/dongritengfei/clitab/releases/download/v0.9.0/clitab_0.9.0_aarch64.dmg",
                        5_232_193,
                    ),
                ],
            ),
            "0.8.1",
            Some("aarch64"),
        );
        assert!(info.available);
        assert_eq!(info.latest_version, "0.9.0");
        assert_eq!(
            info.download_url.as_deref(),
            Some("https://github.com/dongritengfei/clitab/releases/download/v0.9.0/clitab_0.9.0_aarch64.dmg")
        );
        assert_eq!(info.asset_name.as_deref(), Some("clitab_0.9.0_aarch64.dmg"));
        assert_eq!(info.asset_size, Some(5_232_193));

        let intel = evaluate_release(
            release(
                "v0.9.0",
                vec![
                    (
                        "clitab_0.9.0_x64.dmg",
                        "https://github.com/dongritengfei/clitab/releases/download/v0.9.0/clitab_0.9.0_x64.dmg",
                        5_462_689,
                    ),
                    (
                        "clitab_0.9.0_aarch64.dmg",
                        "https://github.com/dongritengfei/clitab/releases/download/v0.9.0/clitab_0.9.0_aarch64.dmg",
                        5_232_193,
                    ),
                ],
            ),
            "0.8.1",
            Some("x64"),
        );
        assert_eq!(intel.asset_name.as_deref(), Some("clitab_0.9.0_x64.dmg"));
    }

    #[test]
    fn same_version_has_nothing_to_download() {
        let info = evaluate_release(
            release(
                "v0.8.1",
                vec![(
                    "clitab_0.8.1_aarch64.dmg",
                    "https://github.com/dongritengfei/clitab/releases/download/v0.8.1/clitab_0.8.1_aarch64.dmg",
                    5_232_193,
                )],
            ),
            "0.8.1",
            Some("aarch64"),
        );
        assert!(!info.available);
        assert!(info.download_url.is_none());
    }

    #[test]
    fn download_urls_outside_our_releases_are_rejected() {
        let info = evaluate_release(
            release(
                "v0.9.0",
                vec![(
                    "clitab_0.9.0_aarch64.dmg",
                    "https://evil.example/clitab_0.9.0_aarch64.dmg",
                    123,
                )],
            ),
            "0.8.1",
            Some("aarch64"),
        );
        assert!(info.available);
        assert!(info.download_url.is_none());
        assert!(info.asset_name.is_none());
    }

    #[test]
    fn missing_platform_asset_falls_back_to_the_release_page() {
        let info = evaluate_release(
            release("v0.9.0", vec![]),
            "0.8.1",
            Some("x64"),
        );
        assert!(info.available);
        assert!(info.download_url.is_none());
        assert_eq!(
            info.release_url,
            "https://github.com/dongritengfei/clitab/releases/tag/v0.9.0"
        );
    }

    #[test]
    fn installer_filenames_are_sanitized() {
        assert_eq!(
            sanitize_filename("clitab_0.9.0_aarch64.dmg"),
            "clitab_0.9.0_aarch64.dmg"
        );
        assert_eq!(sanitize_filename("../../evil.dmg"), "evil.dmg");
        assert_eq!(sanitize_filename("..\\..\\evil.dmg"), "evil.dmg");
        assert_eq!(sanitize_filename(".hidden"), "hidden");
        assert_eq!(sanitize_filename(""), "clitab-update.dmg");
        assert_eq!(sanitize_filename("/"), "clitab-update.dmg");
    }
}
