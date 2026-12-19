use crate::store;
use flate2::read::GzDecoder;
use futures_util::StreamExt;
use regex_lite::Regex;
use serde::Serialize;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};
use tokio::process::Command;

const MIN_YTDLP_VERSION: &str = "2026.12.01";
const PROBE_TIMEOUT_SECS: u64 = 18;
static INSTALLING: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, PartialEq, Eq)]
struct CachedProbe {
    file_len: u64,
    modified_secs: u64,
    version: String,
}

fn probe_cache() -> &'static Mutex<HashMap<String, CachedProbe>> {
    static CACHE: OnceLock<Mutex<HashMap<String, CachedProbe>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn file_signature(path: &str) -> Option<(u64, u64)> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    Some((meta.len(), mtime))
}

fn get_cached_version(path: &str) -> Option<String> {
    let (len, mtime) = file_signature(path)?;
    let guard = probe_cache().lock().ok()?;
    let entry = guard.get(path)?;
    if entry.file_len == len && entry.modified_secs == mtime {
        Some(entry.version.clone())
    } else {
        None
    }
}

fn store_cached_version(path: &str, version: &str) {
    if let Some((len, mtime)) = file_signature(path) {
        if let Ok(mut guard) = probe_cache().lock() {
            guard.insert(
                path.to_string(),
                CachedProbe {
                    file_len: len,
                    modified_secs: mtime,
                    version: version.to_string(),
                },
            );
        }
    }
}

fn get_last_known_version(path: &str) -> Option<String> {
    probe_cache()
        .lock()
        .ok()
        .and_then(|g| g.get(path).map(|e| e.version.clone()))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolStatus {
    pub available: bool,
    pub path: String,
    pub version: Option<String>,
    pub source: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineStatus {
    pub ytdlp: ToolStatus,
    pub ffmpeg: ToolStatus,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineProgress {
    pub phase: Option<String>,
    pub tool: String,
    pub status: String,
    pub percent: Option<u8>,
    pub received: Option<u64>,
    pub total: Option<u64>,
    pub version: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallResult {
    pub ok: bool,
    pub tool: String,
    pub version: String,
    pub path: String,
}

pub fn apply_no_window(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(0x08000000);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = cmd;
    }
}

pub fn exe_name(base: &str) -> String {
    if cfg!(target_os = "windows") {
        format!("{}.exe", base)
    } else {
        base.to_string()
    }
}

pub fn get_bin_dir(app: &AppHandle) -> PathBuf {
    let dir = store::get_data_dir(app).join("bin");
    let _ = fs::create_dir_all(&dir);
    dir
}

pub fn resolve_ytdlp(app: &AppHandle) -> (String, &'static str) {
    let local = get_bin_dir(app).join(exe_name("yt-dlp"));
    if local.exists() {
        return (local.to_string_lossy().to_string(), "managed");
    }
    (exe_name("yt-dlp"), "system")
}

pub fn resolve_ffmpeg(app: &AppHandle) -> (String, &'static str) {
    let local = get_bin_dir(app).join(exe_name("ffmpeg"));
    if local.exists() {
        return (local.to_string_lossy().to_string(), "managed");
    }
    (exe_name("ffmpeg"), "system")
}

pub fn is_installing() -> bool {
    INSTALLING.load(Ordering::SeqCst)
}

async fn probe_once(bin_path: &str, args: &[&str]) -> (bool, Option<String>) {
    let mut cmd = Command::new(bin_path);
    cmd.args(args)
        .env("PYTHONIOENCODING", "utf-8")
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    apply_no_window(&mut cmd);

    let fut = cmd.output();
    match tokio::time::timeout(Duration::from_secs(PROBE_TIMEOUT_SECS), fut).await {
        Ok(Ok(output)) if output.status.success() => {
            let text = String::from_utf8_lossy(&output.stdout);
            let first = text
                .lines()
                .map(|l| l.trim())
                .find(|l| !l.is_empty())
                .map(|s| s.to_string());
            (first.is_some(), first)
        }
        _ => (false, None),
    }
}

pub async fn probe_version(bin_path: &str, args: &[&str]) -> (bool, Option<String>) {
    let res = probe_once(bin_path, args).await;
    if res.0 {
        if let Some(ref v) = res.1 {
            store_cached_version(bin_path, v);
        }
        return res;
    }
    // Single retry after brief delay to absorb transient Windows Defender / AV locks
    tokio::time::sleep(Duration::from_millis(400)).await;
    let retry = probe_once(bin_path, args).await;
    if retry.0 {
        if let Some(ref v) = retry.1 {
            store_cached_version(bin_path, v);
        }
    }
    retry
}

async fn probe_tool_status(bin_path: &str, source: &'static str, args: &[&str]) -> (bool, Option<String>) {
    if let Some(cached) = get_cached_version(bin_path) {
        return (true, Some(cached));
    }
    let res = probe_version(bin_path, args).await;
    if res.0 {
        return res;
    }
    // Never falsely report a managed binary on disk as missing during transient AV/CPU stalls
    if source == "managed" && Path::new(bin_path).is_file() {
        let fallback = get_last_known_version(bin_path).unwrap_or_else(|| "nainštalované".to_string());
        return (true, Some(fallback));
    }
    (false, None)
}

pub async fn resolve_js_runtime() -> Option<String> {
    let deno = exe_name("deno");
    if probe_version(&deno, &["--version"]).await.0 {
        return Some("deno".to_string());
    }
    let node = exe_name("node");
    if probe_version(&node, &["--version"]).await.0 {
        return Some("node".to_string());
    }
    None
}

fn parse_ffmpeg_version(raw: &str) -> String {
    if let Ok(re) = Regex::new(r"(?i)ffmpeg version ([^\s]+)") {
        if let Some(cap) = re.captures(raw) {
            if let Some(m) = cap.get(1) {
                return m.as_str().to_string();
            }
        }
    }
    raw.to_string()
}

fn is_version_older(current: &str, minimum: &str) -> bool {
    let parse = |v: &str| -> [u32; 3] {
        let mut arr = [0u32; 3];
        for (i, part) in v.split('.').take(3).enumerate() {
            arr[i] = part.parse::<u32>().unwrap_or(0);
        }
        arr
    };
    parse(current) < parse(minimum)
}

pub async fn get_engine_status(app: &AppHandle) -> EngineStatus {
    let (yt_path, yt_src) = resolve_ytdlp(app);
    let (ff_path, ff_src) = resolve_ffmpeg(app);

    let (yt_res, ff_res) = tokio::join!(
        probe_tool_status(&yt_path, yt_src, &["--version"]),
        probe_tool_status(&ff_path, ff_src, &["-version"])
    );

    let ff_version = ff_res.1.map(|v| parse_ffmpeg_version(&v));

    EngineStatus {
        ytdlp: ToolStatus {
            available: yt_res.0,
            path: yt_path,
            version: yt_res.1,
            source: if yt_res.0 {
                Some(yt_src.to_string())
            } else {
                None
            },
        },
        ffmpeg: ToolStatus {
            available: ff_res.0,
            path: ff_path,
            version: ff_version,
            source: if ff_res.0 {
                Some(ff_src.to_string())
            } else {
                None
            },
        },
    }
}

fn ytdlp_download_url() -> &'static str {
    let base = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/";
    if cfg!(target_os = "windows") {
        concat!("https://github.com/yt-dlp/yt-dlp/releases/latest/download/", "yt-dlp.exe")
    } else if cfg!(target_os = "macos") {
        concat!("https://github.com/yt-dlp/yt-dlp/releases/latest/download/", "yt-dlp_macos")
    } else {
        let _ = base;
        concat!("https://github.com/yt-dlp/yt-dlp/releases/latest/download/", "yt-dlp_linux")
    }
}

fn ffmpeg_download_url() -> &'static str {
    if cfg!(target_os = "windows") {
        "https://github.com/eugeneware/ffmpeg-static/releases/latest/download/ffmpeg-win32-x64.gz"
    } else if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            "https://github.com/eugeneware/ffmpeg-static/releases/latest/download/ffmpeg-darwin-arm64.gz"
        } else {
            "https://github.com/eugeneware/ffmpeg-static/releases/latest/download/ffmpeg-darwin-x64.gz"
        }
    } else {
        "https://github.com/eugeneware/ffmpeg-static/releases/latest/download/ffmpeg-linux-x64.gz"
    }
}

fn emit_progress(app: &AppHandle, progress: EngineProgress) {
    let _ = app.emit("event:engineProgress", progress);
}

async fn download_binary(
    app: &AppHandle,
    tool: &str,
    label: &str,
    url: &str,
    target_path: &Path,
    gunzip: bool,
    version_args: &[&str],
    phase: Option<&str>,
) -> Result<InstallResult, String> {
    let phase_opt = phase.map(|s| s.to_string());
    emit_progress(
        app,
        EngineProgress {
            phase: phase_opt.clone(),
            tool: tool.to_string(),
            status: "starting".to_string(),
            percent: Some(0),
            received: Some(0),
            total: None,
            version: None,
            message: format!("Pripájam sa na GitHub pre {}…", label),
        },
    );

    let tmp_path = target_path.with_extension(format!("{}.part", uuid::Uuid::new_v4()));
    let gz_path = target_path.with_extension(format!("{}.gz.part", uuid::Uuid::new_v4()));
    let write_path = if gunzip { &gz_path } else { &tmp_path };

    let res: Result<InstallResult, String> = async {
        let client = reqwest::Client::builder()
            .user_agent("ShardPrism")
            .connect_timeout(Duration::from_secs(20))
            .build()
            .map_err(|e| e.to_string())?;

        let response = client
            .get(url)
            .send()
            .await
            .map_err(|e| format!("Chyba spojenia s GitHubom: {}", e))?;

        if !response.status().is_success() {
            return Err(format!("GitHub vrátil chybu HTTP {}.", response.status().as_u16()));
        }

        let total = response.content_length();
        let mut received: u64 = 0;
        let mut last_pct: Option<u8> = None;
        let mut file = File::create(write_path).map_err(|e| e.to_string())?;
        let mut stream = response.bytes_stream();

        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(|e| format!("Chyba pri sťahovaní: {}", e))?;
            file.write_all(&bytes).map_err(|e| e.to_string())?;
            received += bytes.len() as u64;

            let pct = total
                .filter(|&t| t > 0)
                .map(|t| ((received as f64 / t as f64) * 100.0).round().clamp(0.0, 99.0) as u8);

            if pct != last_pct {
                last_pct = pct;
                let msg = match pct {
                    Some(p) => format!("Sťahujem {} z GitHubu… {}%", label, p),
                    None => format!("Sťahujem {} z GitHubu…", label),
                };
                emit_progress(
                    app,
                    EngineProgress {
                        phase: phase_opt.clone(),
                        tool: tool.to_string(),
                        status: "downloading".to_string(),
                        percent: pct,
                        received: Some(received),
                        total,
                        version: None,
                        message: msg,
                    },
                );
            }
        }
        file.flush().map_err(|e| e.to_string())?;
        drop(file);

        if gunzip {
            let src = gz_path.clone();
            let dst = tmp_path.clone();
            tokio::task::spawn_blocking(move || -> Result<(), String> {
                let gz_file = File::open(&src).map_err(|e| e.to_string())?;
                let mut decoder = GzDecoder::new(gz_file);
                let mut out = File::create(&dst).map_err(|e| e.to_string())?;
                io::copy(&mut decoder, &mut out).map_err(|e| e.to_string())?;
                out.flush().map_err(|e| e.to_string())?;
                let _ = fs::remove_file(&src);
                Ok(())
            })
            .await
            .map_err(|e| e.to_string())??;
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&tmp_path).map_err(|e| e.to_string())?.permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&tmp_path, perms).map_err(|e| e.to_string())?;
        }

        if target_path.exists() {
            let _ = fs::remove_file(target_path);
        }
        fs::rename(&tmp_path, target_path).map_err(|e| e.to_string())?;

        emit_progress(
            app,
            EngineProgress {
                phase: phase_opt.clone(),
                tool: tool.to_string(),
                status: "verifying".to_string(),
                percent: Some(99),
                received: Some(received),
                total,
                version: None,
                message: format!("Overujem {}…", label),
            },
        );

        let target_str = target_path.to_string_lossy().to_string();
        let (ok, raw_ver) = probe_version(&target_str, version_args).await;
        if !ok {
            return Err(format!("Stiahnutý súbor {} sa nepodarilo spustiť.", label));
        }

        let version = raw_ver
            .map(|v| if tool == "ffmpeg" { parse_ffmpeg_version(&v) } else { v })
            .unwrap_or_else(|| "ok".to_string());

        emit_progress(
            app,
            EngineProgress {
                phase: phase_opt.clone(),
                tool: tool.to_string(),
                status: "done".to_string(),
                percent: Some(100),
                received: Some(received),
                total,
                version: Some(version.clone()),
                message: format!("{} {} je pripravené.", label, version),
            },
        );

        Ok(InstallResult {
            ok: true,
            tool: tool.to_string(),
            version,
            path: target_str,
        })
    }
    .await;

    if let Err(ref err) = res {
        let _ = fs::remove_file(&tmp_path);
        let _ = fs::remove_file(&gz_path);
        emit_progress(
            app,
            EngineProgress {
                phase: phase_opt,
                tool: tool.to_string(),
                status: "error".to_string(),
                percent: Some(0),
                received: None,
                total: None,
                version: None,
                message: err.clone(),
            },
        );
    }

    res
}

pub async fn install_or_update_ytdlp(
    app: &AppHandle,
    phase: Option<&str>,
) -> Result<InstallResult, String> {
    let target = get_bin_dir(app).join(exe_name("yt-dlp"));
    download_binary(
        app,
        "ytdlp",
        "yt-dlp",
        ytdlp_download_url(),
        &target,
        false,
        &["--version"],
        phase,
    )
    .await
}

pub async fn install_or_update_ffmpeg(
    app: &AppHandle,
    phase: Option<&str>,
) -> Result<InstallResult, String> {
    let target = get_bin_dir(app).join(exe_name("ffmpeg"));
    download_binary(
        app,
        "ffmpeg",
        "FFmpeg",
        ffmpeg_download_url(),
        &target,
        true,
        &["-version"],
        phase,
    )
    .await
}

pub async fn ensure_engine_ready(app: &AppHandle) -> EngineStatus {
    if INSTALLING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return get_engine_status(app).await;
    }

    let status = get_engine_status(app).await;
    let needs_ytdlp = !status.ytdlp.available
        || (status.ytdlp.source.as_deref() == Some("system")
            && status
                .ytdlp
                .version
                .as_deref()
                .map(|v| is_version_older(v, MIN_YTDLP_VERSION))
                .unwrap_or(false));

    if needs_ytdlp {
        let _ = install_or_update_ytdlp(app, Some("auto-install")).await;
    }
    if !status.ffmpeg.available {
        let _ = install_or_update_ffmpeg(app, Some("auto-install")).await;
    }

    INSTALLING.store(false, Ordering::SeqCst);
    let final_status = get_engine_status(app).await;
    if final_status.ytdlp.available && final_status.ffmpeg.available {
        emit_progress(
            app,
            EngineProgress {
                phase: Some("auto-install".to_string()),
                tool: "all".to_string(),
                status: "ready".to_string(),
                percent: Some(100),
                received: None,
                total: None,
                version: None,
                message: "Jadro je pripravené.".to_string(),
            },
        );
    }
    final_status
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_versions_correctly() {
        assert!(is_version_older("2026.10.21", "2026.12.01"));
        assert!(!is_version_older("2026.12.12", "2026.12.01"));
        assert!(!is_version_older("2026.12.01", "2026.12.01"));
    }

    #[test]
    fn cache_matches_file_signature() {
        let tmp = std::env::temp_dir().join(format!("shardprism-probe-test-{}.bin", uuid::Uuid::new_v4()));
        fs::write(&tmp, b"dummy-binary").expect("write temp file");
        let p = tmp.to_string_lossy().to_string();

        assert!(get_cached_version(&p).is_none());
        store_cached_version(&p, "2026.12.12");
        assert_eq!(get_cached_version(&p).as_deref(), Some("2026.12.12"));

        // Modifying file length invalidates cache signature
        fs::write(&tmp, b"dummy-binary-updated").expect("overwrite temp file");
        assert!(get_cached_version(&p).is_none());

        let _ = fs::remove_file(&tmp);
    }
}
