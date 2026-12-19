use crate::engine::{apply_no_window, ensure_engine_ready, is_installing, resolve_ffmpeg, resolve_js_runtime, resolve_ytdlp};
use crate::store::{self, HistoryItem, Settings};
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

const PRIORITY_LANGS: &[&str] = &["sk", "cs", "en", "de", "pl", "es", "fr"];

fn lang_label(code: &str) -> Option<&'static str> {
    match code {
        "sk" => Some("Slovenčina"),
        "cs" => Some("Čeština"),
        "en" => Some("Angličtina"),
        "de" => Some("Nemčina"),
        "pl" => Some("Poľština"),
        "hu" => Some("Maďarčina"),
        "fr" => Some("Francúzština"),
        "es" => Some("Španielčina"),
        "it" => Some("Taliančina"),
        "pt" => Some("Portugalčina"),
        "uk" => Some("Ukrajinčina"),
        "ru" => Some("Ruština"),
        "ja" => Some("Japončina"),
        "ko" => Some("Kórejčina"),
        "zh" => Some("Čínština"),
        _ => None,
    }
}

pub fn is_valid_url(url: &str) -> bool {
    let t = url.trim();
    t.starts_with("http://") || t.starts_with("https://")
}

pub fn get_extension_cookies_path(app: &AppHandle) -> PathBuf {
    store::get_data_dir(app).join("extension-cookies.txt")
}

pub fn format_ytdlp_error(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() {
        return "Neznáma chyba pri spracovaní videa.".to_string();
    }
    let low = s.to_lowercase();
    if low.contains("could not copy") && low.contains("cookie database") {
        return "Prehliadač má zamknutú databázu cookies (je otvorený). Na Windowse prepni v Nastaveniach → Prístup a účet na „Súbor cookies.txt“ alebo „Firefox“.".to_string();
    }
    if low.contains("dpapi") {
        return "Chrome/Edge/Brave na Windowse šifrujú cookies (DPAPI) a yt-dlp ich nevie priamo prečítať. V Nastaveniach → Prístup a účet prepni na „Súbor cookies.txt“ alebo „Firefox“.".to_string();
    }
    if low.contains("could not find") && low.contains("cookies database") {
        return "Databáza cookies pre vybraný prehliadač nebola nájdená. Skontroluj Nastavenia → Prístup a účet.".to_string();
    }
    if low.contains("sign in to confirm") && low.contains("not a bot") {
        return "YouTube vyžaduje prihlásenie (ochrana proti botom). V Nastaveniach → Prístup a účet vyber „Rozšírenie (automatické)“, „Súbor cookies.txt“ alebo „Firefox“.".to_string();
    }
    if low.contains("requested format is not available") {
        return "YouTube pre toto video nevrátil dostupný formát (často spôsobené zastaraným yt-dlp alebo expirovanými cookies). Aktualizuj yt-dlp v Nastaveniach → Jadro a zosynchronizuj cookies.".to_string();
    }
    if let Ok(re) = Regex::new(r"(?i)^ERROR:\s*") {
        return re.replace(s, "").to_string();
    }
    s.to_string()
}

fn format_sec(sec: f64) -> String {
    let s = sec.max(0.0).floor() as u64;
    let h = s / 3600;
    let m = (s % 3600) / 60;
    let rem = s % 60;
    if h > 0 {
        format!("{}:{:02}:{:02}", h, m, rem)
    } else {
        format!("{}:{:02}", m, rem)
    }
}

fn normalize_codec(codec: &str) -> Option<String> {
    if codec.is_empty() || codec == "none" {
        return None;
    }
    let c = codec.to_lowercase();
    let label = if c.starts_with("avc1") || c.contains("h264") {
        "H.264"
    } else if c.starts_with("av01") || c.contains("av1") {
        "AV1"
    } else if c.starts_with("vp9") || c.starts_with("vp09") {
        "VP9"
    } else if c.starts_with("vp8") {
        "VP8"
    } else if c.starts_with("hev1") || c.starts_with("hvc1") || c.contains("hevc") {
        "HEVC"
    } else if c.starts_with("mp4a") {
        "AAC"
    } else if c.contains("opus") {
        "Opus"
    } else if c.contains("vorbis") {
        "Vorbis"
    } else if c.contains("flac") {
        "FLAC"
    } else {
        return Some(codec.split('.').next().unwrap_or(codec).to_uppercase());
    };
    Some(label.to_string())
}

fn estimate_size(fmt: &Value, duration: f64) -> u64 {
    if let Some(fs) = fmt.get("filesize").and_then(|v| v.as_u64()).filter(|&n| n > 0) {
        return fs;
    }
    if let Some(fa) = fmt.get("filesize_approx").and_then(|v| v.as_u64()).filter(|&n| n > 0) {
        return fa;
    }
    if let Some(tbr) = fmt.get("tbr").and_then(|v| v.as_f64()).filter(|&x| x > 0.0) {
        if duration > 0.0 {
            return (((tbr * 1000.0) / 8.0) * duration).round() as u64;
        }
    }
    0
}

fn build_quality_label(height: u64) -> String {
    if height >= 4320 {
        format!("{}p 8K", height)
    } else if height >= 2160 {
        format!("{}p 4K", height)
    } else if height >= 1440 {
        format!("{}p QHD", height)
    } else if height >= 1080 {
        format!("{}p Full HD", height)
    } else if height >= 720 {
        format!("{}p HD", height)
    } else {
        format!("{}p", height)
    }
}

fn parse_url_info(raw_url: &str) -> (bool, Option<String>) {
    if let Ok(u) = url::Url::parse(raw_url.trim()) {
        let mut list_id: Option<String> = None;
        let mut video_id: Option<String> = None;
        for (k, v) in u.query_pairs() {
            if k == "list" && !v.is_empty() {
                list_id = Some(v.to_string());
            }
            if k == "v" && !v.is_empty() {
                video_id = Some(v.to_string());
            }
        }
        let is_pure = list_id.is_some()
            && video_id.is_none()
            && u.path().to_lowercase().contains("playlist");
        let pl_url = list_id.map(|id| {
            format!(
                "https://www.youtube.com/playlist?list={}",
                urlencoding_simple(&id)
            )
        });
        return (is_pure, pl_url);
    }
    (false, None)
}

fn urlencoding_simple(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.' {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

fn apply_cookie_args(args: &mut Vec<String>, app: &AppHandle, settings: &Settings) -> Result<(), String> {
    let b = settings.cookies_browser.as_str();
    if b.is_empty() || b == "none" {
        return Ok(());
    }
    if b == "extension" {
        let p = get_extension_cookies_path(app);
        if p.exists() {
            args.push("--cookies".to_string());
            args.push(p.to_string_lossy().to_string());
        }
        return Ok(());
    }
    if b == "file" {
        let fp = settings.cookies_file_path.trim();
        if fp.is_empty() || !std::path::Path::new(fp).exists() {
            return Err("Vyber platný súbor cookies.txt v Nastaveniach → Prístup a účet.".to_string());
        }
        args.push("--cookies".to_string());
        args.push(fp.to_string());
        return Ok(());
    }
    if matches!(b, "chrome" | "edge" | "firefox" | "brave") {
        args.push("--cookies-from-browser".to_string());
        args.push(b.to_string());
    }
    Ok(())
}

async fn apply_yt_runtime_args(args: &mut Vec<String>, settings: &Settings) {
    if let Some(rt) = resolve_js_runtime().await {
        args.push("--js-runtimes".to_string());
        args.push(rt);
        args.push("--remote-components".to_string());
        args.push("ejs:github".to_string());
    }
    if !settings.cookies_browser.is_empty() && settings.cookies_browser != "none" {
        args.push("--extractor-args".to_string());
        args.push("youtube:player_client=web_safari,mweb,web".to_string());
    }
}

pub fn validate_cookies_file(file_path: &str) -> Value {
    let p = std::path::Path::new(file_path);
    if file_path.is_empty() || !p.exists() {
        return json!({ "ok": false, "error": "Vybraný súbor neexistuje." });
    }
    let content = match fs::read_to_string(p) {
        Ok(c) => c,
        Err(e) => return json!({ "ok": false, "error": format!("Nepodarilo sa prečítať súbor: {}", e) }),
    };

    let mut total = 0usize;
    let mut yt = 0usize;
    for raw in content.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('#') && !line.starts_with("#HttpOnly_") {
            continue;
        }
        let norm = line.strip_prefix("#HttpOnly_").unwrap_or(line);
        let parts: Vec<&str> = norm.split('\t').collect();
        if parts.len() >= 7 {
            total += 1;
            let dom = parts[0].to_lowercase();
            if dom.contains("youtube.com") || dom.contains("youtu.be") || dom.contains("google.com") {
                yt += 1;
            }
        }
    }
    if total == 0 {
        return json!({
            "ok": false,
            "error": "Súbor nevyzerá ako platný Netscape cookies.txt (použi rozšírenie „Get cookies.txt LOCALLY“)."
        });
    }
    json!({
        "ok": true,
        "filePath": file_path,
        "totalCookies": total,
        "youtubeCookies": yt
    })
}

pub async fn test_cookies(app: &AppHandle) -> Value {
    let settings = store::get_settings(app);
    if settings.cookies_browser.is_empty() || settings.cookies_browser == "none" {
        return json!({ "ok": true, "message": "Cookies sú vypnuté." });
    }
    let mut args = Vec::new();
    if let Err(err) = apply_cookie_args(&mut args, app, &settings) {
        return json!({ "ok": false, "message": err });
    }
    apply_yt_runtime_args(&mut args, &settings).await;
    args.push("--simulate".to_string());
    args.push("--no-warnings".to_string());
    args.push("https://www.youtube.com/watch?v=jNQXAC9IVRw".to_string());

    let (yt_path, _) = resolve_ytdlp(app);
    let mut cmd = Command::new(&yt_path);
    cmd.args(&args)
        .env("PYTHONIOENCODING", "utf-8")
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    apply_no_window(&mut cmd);

    match tokio::time::timeout(Duration::from_secs(20), cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => {
            let msg = match settings.cookies_browser.as_str() {
                "file" => "Súbor cookies.txt funguje správne.".to_string(),
                "extension" => "Cookies z rozšírenia ShardPrism fungujú správne.".to_string(),
                other => format!("Cookies z prehliadača ({}) fungujú správne.", other),
            };
            json!({ "ok": true, "message": msg })
        }
        Ok(Ok(out)) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            let lines: Vec<&str> = stderr.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect();
            let err_line = lines
                .iter()
                .rev()
                .find(|l| l.to_uppercase().contains("ERROR:"))
                .or_else(|| lines.last())
                .copied()
                .unwrap_or("Test cookies zlyhal.");
            json!({ "ok": false, "message": format_ytdlp_error(err_line) })
        }
        Ok(Err(_)) => json!({ "ok": false, "message": "yt-dlp nie je nainštalované." }),
        Err(_) => json!({ "ok": false, "message": "Test cookies vypršal." }),
    }
}

fn extract_subtitles(data: &Value) -> Vec<Value> {
    let mut seen: HashMap<String, (String, bool)> = HashMap::new();
    let mut add_lang = |code: &str, is_auto: bool| {
        let clean = code.trim();
        if clean.is_empty() || clean == "live_chat" {
            return;
        }
        let base = clean.split('-').next().unwrap_or(clean).to_lowercase();
        if seen.contains_key(&base) && clean.contains('-') {
            return;
        }
        if seen.contains_key(clean) {
            return;
        }
        let lbl = lang_label(&base)
            .map(|s| s.to_string())
            .unwrap_or_else(|| if clean.len() <= 5 { clean.to_uppercase() } else { clean.to_string() });
        let key = if PRIORITY_LANGS.contains(&base.as_str()) {
            base
        } else {
            clean.to_string()
        };
        if let Some((_, existing_auto)) = seen.get(&key) {
            if !*existing_auto {
                return;
            }
        }
        let final_lbl = if is_auto {
            format!("{} (auto)", lbl)
        } else {
            lbl
        };
        seen.insert(key, (final_lbl, is_auto));
    };

    if let Some(subs) = data.get("subtitles").and_then(|v| v.as_object()) {
        for k in subs.keys() {
            add_lang(k, false);
        }
    }
    if let Some(auto) = data.get("automatic_captions").and_then(|v| v.as_object()) {
        for k in PRIORITY_LANGS {
            if auto.contains_key(*k) {
                add_lang(k, true);
            }
        }
    }

    let mut list: Vec<(String, String, bool)> = seen
        .into_iter()
        .map(|(k, (lbl, is_auto))| (k, lbl, is_auto))
        .collect();

    list.sort_by(|a, b| {
        let ba = a.0.split('-').next().unwrap_or(&a.0).to_lowercase();
        let bb = b.0.split('-').next().unwrap_or(&b.0).to_lowercase();
        let ra = PRIORITY_LANGS.iter().position(|&x| x == ba).unwrap_or(99);
        let rb = PRIORITY_LANGS.iter().position(|&x| x == bb).unwrap_or(99);
        ra.cmp(&rb).then(a.2.cmp(&b.2)).then(a.1.cmp(&b.1))
    });

    list.into_iter()
        .take(14)
        .map(|(code, label, auto)| json!({ "code": code, "label": label, "auto": auto }))
        .collect()
}

fn parse_media_metadata(data: &Value, original_url: &str) -> Value {
    let formats = data
        .get("formats")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let duration = data.get("duration").and_then(|v| v.as_f64()).unwrap_or(0.0);

    let mut best_audio: Option<(f64, String, u64, String, u64)> = None;
    for f in &formats {
        let vc = f.get("vcodec").and_then(|v| v.as_str()).unwrap_or("");
        let ac = f.get("acodec").and_then(|v| v.as_str()).unwrap_or("");
        if vc == "none" && !ac.is_empty() && ac != "none" {
            let score = f
                .get("abr")
                .or_else(|| f.get("tbr"))
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0);
            if best_audio.as_ref().map(|b| score > b.0).unwrap_or(true) {
                best_audio = Some((
                    score,
                    normalize_codec(ac).unwrap_or_else(|| "Audio".to_string()),
                    score.round() as u64,
                    f.get("ext").and_then(|v| v.as_str()).unwrap_or("m4a").to_string(),
                    estimate_size(f, duration),
                ));
            }
        }
    }
    let audio_size = best_audio.as_ref().map(|b| b.4).unwrap_or(0);

    struct QualAgg {
        height: u64,
        label: String,
        fps: u64,
        is_hdr: bool,
        codecs: HashSet<String>,
        estimated_size: u64,
        best_score: f64,
    }

    let mut by_height: BTreeMap<u64, QualAgg> = BTreeMap::new();
    for f in &formats {
        let vc = f.get("vcodec").and_then(|v| v.as_str()).unwrap_or("");
        if vc.is_empty() || vc == "none" {
            continue;
        }
        let h = f.get("height").and_then(|v| v.as_u64()).unwrap_or(0);
        if h < 144 {
            continue;
        }
        let fps = f.get("fps").and_then(|v| v.as_f64()).unwrap_or(30.0).round() as u64;
        let fps_val = if fps > 0 { fps } else { 30 };
        let dr = f
            .get("dynamic_range")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_uppercase();
        let is_hdr = dr.contains("HDR") || dr.contains("DV") || dr.contains("PQ") || dr.contains("HLG");
        let size = estimate_size(f, duration);
        let ac = f.get("acodec").and_then(|v| v.as_str()).unwrap_or("");
        let has_audio = !ac.is_empty() && ac != "none";
        let total_est = if has_audio { size } else { size + audio_size };
        let vbr = f
            .get("vbr")
            .or_else(|| f.get("tbr"))
            .and_then(|v| v.as_f64())
            .unwrap_or(0.0);
        let score = (fps_val as f64) * 1000.0 + vbr;

        let entry = by_height.entry(h).or_insert_with(|| QualAgg {
            height: h,
            label: build_quality_label(h),
            fps: fps_val,
            is_hdr,
            codecs: HashSet::new(),
            estimated_size: total_est,
            best_score: score,
        });
        if fps_val > entry.fps {
            entry.fps = fps_val;
        }
        if is_hdr {
            entry.is_hdr = true;
        }
        if let Some(c) = normalize_codec(vc) {
            entry.codecs.insert(c);
        }
        if score >= entry.best_score && total_est > 0 {
            entry.best_score = score;
            entry.estimated_size = total_est;
        } else if entry.estimated_size == 0 && total_est > 0 {
            entry.estimated_size = total_est;
        }
    }

    let qualities: Vec<Value> = by_height
        .into_values()
        .rev()
        .map(|q| {
            let mut codecs: Vec<String> = q.codecs.into_iter().collect();
            codecs.sort();
            json!({
                "height": q.height,
                "label": q.label,
                "fps": q.fps,
                "isHdr": q.is_hdr,
                "codecs": codecs,
                "estimatedSize": q.estimated_size
            })
        })
        .collect();

    let mut thumbnail = data
        .get("thumbnail")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if let Some(thumbs) = data.get("thumbnails").and_then(|v| v.as_array()) {
        if let Some(best) = thumbs
            .iter()
            .filter(|t| t.get("url").is_some() && t.get("width").and_then(|w| w.as_u64()).is_some())
            .max_by_key(|t| t.get("width").and_then(|w| w.as_u64()).unwrap_or(0))
        {
            if let Some(u) = best.get("url").and_then(|v| v.as_str()) {
                thumbnail = u.to_string();
            }
        }
    }

    let chapters: Vec<Value> = data
        .get("chapters")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .take(60)
                .map(|c| {
                    json!({
                        "title": c.get("title").and_then(|v| v.as_str()).unwrap_or("Kapitola"),
                        "start": c.get("start_time").and_then(|v| v.as_f64()).unwrap_or(0.0),
                        "end": c.get("end_time").and_then(|v| v.as_f64()).unwrap_or(0.0)
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let webpage_url = data
        .get("webpage_url")
        .or_else(|| data.get("original_url"))
        .and_then(|v| v.as_str())
        .unwrap_or(original_url);
    let (_, playlist_url) = parse_url_info(if !original_url.is_empty() {
        original_url
    } else {
        webpage_url
    });

    let audio_info = match best_audio {
        Some((_, codec, abr, ext, size)) => json!({
            "codec": codec,
            "abr": abr,
            "ext": ext,
            "estimatedSize": size
        }),
        None => json!({ "codec": "AAC", "abr": 128, "ext": "m4a", "estimatedSize": 0 }),
    };

    json!({
        "kind": "video",
        "id": data.get("id").and_then(|v| v.as_str()).unwrap_or(""),
        "url": webpage_url,
        "playlistUrl": playlist_url.unwrap_or_default(),
        "title": data.get("title").and_then(|v| v.as_str()).unwrap_or("Bez názvu"),
        "uploader": data.get("uploader").or_else(|| data.get("channel")).and_then(|v| v.as_str()).unwrap_or("Neznámy autor"),
        "channel": data.get("channel").or_else(|| data.get("uploader")).and_then(|v| v.as_str()).unwrap_or(""),
        "duration": duration,
        "thumbnail": thumbnail,
        "viewCount": data.get("view_count").and_then(|v| v.as_u64()).unwrap_or(0),
        "uploadDate": data.get("upload_date").and_then(|v| v.as_str()).unwrap_or(""),
        "extractor": data.get("extractor_key").or_else(|| data.get("extractor")).and_then(|v| v.as_str()).unwrap_or("YouTube"),
        "qualities": qualities,
        "subtitles": extract_subtitles(data),
        "chapters": chapters,
        "audioInfo": audio_info
    })
}

async fn run_ytdlp_json(app: &AppHandle, args: &[String], timeout_secs: u64) -> Result<Value, String> {
    let (yt_path, _) = resolve_ytdlp(app);
    let mut cmd = Command::new(&yt_path);
    cmd.args(args)
        .env("PYTHONIOENCODING", "utf-8")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    apply_no_window(&mut cmd);

    let output = tokio::time::timeout(Duration::from_secs(timeout_secs), cmd.output())
        .await
        .map_err(|_| "Načítavanie trvalo príliš dlho.".to_string())?
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                "yt-dlp nebolo nájdené. Prejdi do Nastavení a klikni na „Aktualizovať z GitHubu“.".to_string()
            } else {
                format!("Nepodarilo sa spustiť yt-dlp: {}", e)
            }
        })?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    if !output.status.success() || stdout.trim().is_empty() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let lines: Vec<&str> = stderr.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect();
        let raw_err = lines
            .iter()
            .rev()
            .find(|l| l.to_uppercase().contains("ERROR:"))
            .or_else(|| lines.last())
            .copied()
            .unwrap_or("Nepodarilo sa načítať obsah.");
        return Err(format_ytdlp_error(raw_err));
    }

    serde_json::from_str(&stdout).map_err(|_| "Nepodarilo sa spracovať údaje z yt-dlp.".to_string())
}

pub async fn fetch_playlist_info(app: &AppHandle, raw_url: &str) -> Result<Value, String> {
    if !is_valid_url(raw_url) {
        return Err("Zadaj platný HTTP/HTTPS odkaz na playlist.".to_string());
    }
    if is_installing() {
        let _ = ensure_engine_ready(app).await;
    }
    let settings = store::get_settings(app);
    let mut args = vec![
        "--flat-playlist".to_string(),
        "-J".to_string(),
        "--no-warnings".to_string(),
        "--playlist-end".to_string(),
        "100".to_string(),
    ];
    apply_cookie_args(&mut args, app, &settings)?;
    apply_yt_runtime_args(&mut args, &settings).await;
    args.push(raw_url.trim().to_string());

    let data = run_ytdlp_json(app, &args, 60).await?;
    let uploader_fallback = data
        .get("uploader")
        .or_else(|| data.get("channel"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let entries: Vec<Value> = data
        .get("entries")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|e| e.get("id").is_some() || e.get("url").is_some())
                .map(|e| {
                    let id = e.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    let entry_url = e
                        .get("url")
                        .and_then(|v| v.as_str())
                        .filter(|u| is_valid_url(u))
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| {
                            format!("https://www.youtube.com/watch?v={}", urlencoding_simple(id))
                        });
                    let thumb = e
                        .get("thumbnails")
                        .and_then(|v| v.as_array())
                        .and_then(|t| t.first())
                        .and_then(|t| t.get("url"))
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| {
                            if !id.is_empty() {
                                format!("https://i.ytimg.com/vi/{}/hqdefault.jpg", urlencoding_simple(id))
                            } else {
                                String::new()
                            }
                        });
                    json!({
                        "id": id,
                        "url": entry_url,
                        "title": e.get("title").and_then(|v| v.as_str()).unwrap_or("Bez názvu"),
                        "uploader": e.get("uploader").or_else(|| e.get("channel")).and_then(|v| v.as_str()).unwrap_or(uploader_fallback),
                        "duration": e.get("duration").and_then(|v| v.as_f64()).unwrap_or(0.0),
                        "thumbnail": thumb
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    Ok(json!({
        "kind": "playlist",
        "id": data.get("id").and_then(|v| v.as_str()).unwrap_or(""),
        "url": data.get("webpage_url").and_then(|v| v.as_str()).unwrap_or(raw_url.trim()),
        "title": data.get("title").and_then(|v| v.as_str()).unwrap_or("Playlist"),
        "uploader": data.get("uploader").or_else(|| data.get("channel")).and_then(|v| v.as_str()).unwrap_or("YouTube"),
        "entries": entries
    }))
}

pub async fn fetch_media_info(app: &AppHandle, raw_url: &str) -> Result<Value, String> {
    if !is_valid_url(raw_url) {
        return Err("Zadaj platný HTTP/HTTPS odkaz na video alebo playlist.".to_string());
    }
    if is_installing() {
        let _ = ensure_engine_ready(app).await;
    }
    let (is_pure, _) = parse_url_info(raw_url);
    if is_pure {
        return fetch_playlist_info(app, raw_url).await;
    }
    let settings = store::get_settings(app);
    let mut args = vec!["-J".to_string(), "--no-playlist".to_string(), "--no-warnings".to_string()];
    apply_cookie_args(&mut args, app, &settings)?;
    apply_yt_runtime_args(&mut args, &settings).await;
    args.push(raw_url.trim().to_string());

    let data = run_ytdlp_json(app, &args, 45).await?;
    if data.get("_type").and_then(|v| v.as_str()) == Some("playlist")
        && data.get("entries").and_then(|v| v.as_array()).is_some()
    {
        return fetch_playlist_info(app, raw_url).await;
    }
    Ok(parse_media_metadata(&data, raw_url.trim()))
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct DownloadConfig {
    pub url: String,
    pub title: Option<String>,
    pub uploader: Option<String>,
    pub thumbnail: Option<String>,
    pub mode: Option<String>,
    pub height: Option<Value>,
    pub container: Option<String>,
    pub audio_track: Option<String>,
    pub audio_format: Option<String>,
    pub audio_bitrate: Option<String>,
    pub embed_metadata: Option<bool>,
    pub sub_lang: Option<String>,
    pub sub_mode: Option<String>,
    pub trim_enabled: Option<bool>,
    pub trim_start: Option<f64>,
    pub trim_end: Option<f64>,
    pub output_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: String,
    pub url: String,
    pub title: String,
    pub uploader: String,
    pub thumbnail: String,
    pub mode: String,
    pub quality_label: String,
    pub output_dir: String,
    pub status: String,
    pub stage: String,
    pub percent: f64,
    pub speed: String,
    pub eta: String,
    pub file_path: String,
    pub file_size: u64,
    pub error: String,
    pub created_at: String,
}

fn height_string(h: &Option<Value>) -> Option<String> {
    match h {
        Some(Value::String(s)) if !s.is_empty() && s != "best" => Some(s.clone()),
        Some(Value::Number(n)) => n.as_u64().map(|x| x.to_string()),
        _ => None,
    }
}

fn build_video_args(cfg: &DownloadConfig) -> Vec<String> {
    let h_val = height_string(&cfg.height).and_then(|s| s.parse::<u64>().ok());
    let container = cfg.container.as_deref().unwrap_or("mp4-compat");
    let audio_track = cfg.audio_track.as_deref().unwrap_or("best");
    let h_filter = match h_val {
        Some(h) if h > 0 => format!("[height<={}]", h),
        _ => String::new(),
    };

    let (format_selector, merge_format, extra) = if audio_track == "none" {
        match container {
            "mp4-compat" => (
                format!("bv*{0}[vcodec^=avc1]/bv*{0}[ext=mp4]/bv*{0}", h_filter),
                "mp4",
                vec![],
            ),
            "webm" => (
                format!("bv*{0}[ext=webm]/bv*{0}", h_filter),
                "webm",
                vec![],
            ),
            "mkv" => (format!("bv*{}", h_filter), "mkv", vec![]),
            _ => (format!("bv*{}", h_filter), "mp4", vec![]),
        }
    } else {
        let audio_sel = match audio_track {
            "aac256" => "ba[acodec^=mp4a]/ba",
            "opus" => "ba[acodec*=opus]/ba",
            _ => "ba",
        };
        let (sel, mf) = match container {
            "mp4-compat" => {
                let a_compat = if audio_track == "opus" {
                    "ba[acodec*=opus]/ba"
                } else {
                    "ba[ext=m4a]/ba"
                };
                (
                    format!(
                        "bv*{0}[vcodec^=avc1]+{1}/bv*{0}[ext=mp4]+ba[ext=m4a]/bv*{0}+ba/b{0}",
                        h_filter, a_compat
                    ),
                    "mp4",
                )
            }
            "mp4-best" => (format!("bv*{0}+{1}/b{0}", h_filter, audio_sel), "mp4"),
            "webm" => (
                format!(
                    "bv*{0}[ext=webm]+ba[ext=webm]/bv*{0}+{1}/b{0}",
                    h_filter, audio_sel
                ),
                "webm",
            ),
            _ => (format!("bv*{0}+{1}/b{0}", h_filter, audio_sel), "mkv"),
        };
        let extra_args = if audio_track == "aac256" {
            vec![
                "--postprocessor-args".to_string(),
                "Merger:-c:a aac -b:a 256k".to_string(),
            ]
        } else {
            vec![]
        };
        (sel, mf, extra_args)
    };

    let mut out = vec![
        "-f".to_string(),
        format_selector,
        "--merge-output-format".to_string(),
        merge_format.to_string(),
    ];
    out.extend(extra);
    out
}

fn build_audio_args(cfg: &DownloadConfig) -> Vec<String> {
    let raw_fmt = cfg.audio_format.as_deref().unwrap_or("mp3");
    let fmt = if matches!(raw_fmt, "mp3" | "m4a" | "flac" | "wav" | "opus") {
        raw_fmt
    } else {
        "mp3"
    };
    let bitrate = cfg.audio_bitrate.as_deref().unwrap_or("320K");
    let embed = cfg.embed_metadata.unwrap_or(false);

    let mut args = vec![
        "-f".to_string(),
        "bestaudio/best".to_string(),
        "-x".to_string(),
        "--audio-format".to_string(),
        fmt.to_string(),
        "--audio-quality".to_string(),
        if fmt == "flac" || fmt == "wav" {
            "0".to_string()
        } else {
            bitrate.to_string()
        },
    ];
    if embed {
        args.push("--add-metadata".to_string());
        if fmt != "wav" {
            args.push("--embed-thumbnail".to_string());
        }
    }
    args
}

fn resolve_output_template(output_dir: &str, template_key: &str) -> String {
    let file = match template_key {
        "uploader-title" => "%(uploader).60B - %(title).120B.%(ext)s",
        "title-id" => "%(title).150B [%(id)s].%(ext)s",
        _ => "%(title).160B.%(ext)s",
    };
    PathBuf::from(output_dir).join(file).to_string_lossy().to_string()
}

fn build_quality_summary(cfg: &DownloadConfig, mode: &str) -> String {
    let mut label = if mode == "audio" {
        let fmt = cfg.audio_format.as_deref().unwrap_or("mp3").to_uppercase();
        if fmt == "FLAC" || fmt == "WAV" {
            format!("{} · Bezstratové", fmt)
        } else if cfg.audio_bitrate.as_deref() == Some("0") {
            format!("{} · VBR", fmt)
        } else {
            let br = cfg.audio_bitrate.as_deref().unwrap_or("320K").replace('K', " kbps");
            format!("{} · {}", fmt, br)
        }
    } else {
        let res = match height_string(&cfg.height) {
            Some(h) => format!("{}p", h),
            None => "Najlepšia".to_string(),
        };
        let cont = match cfg.container.as_deref().unwrap_or("mp4-compat") {
            "mkv" => "MKV",
            "webm" => "WebM",
            _ => "MP4",
        };
        let suffix = if cfg.audio_track.as_deref() == Some("none") {
            " (bez zvuku)"
        } else {
            ""
        };
        format!("{} · {}{}", res, cont, suffix)
    };
    if cfg.trim_enabled.unwrap_or(false) {
        if let (Some(s), Some(e)) = (cfg.trim_start, cfg.trim_end) {
            label.push_str(&format!(" · {}–{}", format_sec(s), format_sec(e)));
        }
    }
    label
}

fn parse_percent(s: &str) -> Option<f64> {
    let re = Regex::new(r"([\d.]+)").ok()?;
    let m = re.captures(s)?.get(1)?;
    let v = m.as_str().parse::<f64>().ok()?;
    Some(v.clamp(0.0, 100.0))
}

fn clean_metric(s: &str) -> String {
    let t = s.trim();
    if t.is_empty() || t == "NA" || t == "Unknown" || t.eq_ignore_ascii_case("none") {
        String::new()
    } else {
        t.to_string()
    }
}

struct InnerState {
    jobs: HashMap<String, Job>,
    configs: HashMap<String, DownloadConfig>,
    running_pids: HashMap<String, Option<u32>>,
    queue: VecDeque<String>,
}

#[derive(Clone)]
pub struct DownloadManager {
    inner: Arc<Mutex<InnerState>>,
}

impl Default for DownloadManager {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(InnerState {
                jobs: HashMap::new(),
                configs: HashMap::new(),
                running_pids: HashMap::new(),
                queue: VecDeque::new(),
            })),
        }
    }
}

impl DownloadManager {
    pub fn get_all_jobs(&self) -> Vec<Job> {
        self.inner
            .lock()
            .map(|g| g.jobs.values().cloned().collect())
            .unwrap_or_default()
    }

    pub fn active_count(&self) -> usize {
        self.inner
            .lock()
            .map(|g| {
                g.jobs
                    .values()
                    .filter(|j| matches!(j.status.as_str(), "queued" | "downloading" | "processing"))
                    .count()
            })
            .unwrap_or(0)
    }

    pub fn start_download(&self, app: &AppHandle, mut cfg: DownloadConfig) -> Result<Job, String> {
        if !is_valid_url(&cfg.url) {
            return Err("Neplatná URL adresa.".to_string());
        }
        let settings = store::get_settings(app);
        let output_dir = cfg
            .output_dir
            .clone()
            .filter(|d| !d.trim().is_empty())
            .unwrap_or(settings.download_dir);
        if output_dir.is_empty() || !std::path::Path::new(&output_dir).exists() {
            return Err("Cieľový priečinok neexistuje.".to_string());
        }
        cfg.output_dir = Some(output_dir.clone());
        let mode = if cfg.mode.as_deref() == Some("audio") {
            "audio".to_string()
        } else {
            "video".to_string()
        };
        cfg.mode = Some(mode.clone());

        let id = uuid::Uuid::new_v4().to_string();
        let job = Job {
            id: id.clone(),
            url: cfg.url.trim().to_string(),
            title: cfg.title.clone().unwrap_or_else(|| "Načítavam…".to_string()),
            uploader: cfg.uploader.clone().unwrap_or_default(),
            thumbnail: cfg.thumbnail.clone().unwrap_or_default(),
            mode: mode.clone(),
            quality_label: build_quality_summary(&cfg, &mode),
            output_dir,
            status: "queued".to_string(),
            stage: "Čaká vo fronte…".to_string(),
            percent: 0.0,
            speed: String::new(),
            eta: String::new(),
            file_path: String::new(),
            file_size: 0,
            error: String::new(),
            created_at: chrono::Utc::now().to_rfc3339(),
        };

        {
            let mut g = self.inner.lock().map_err(|_| "Interná chyba stavu.")?;
            g.jobs.insert(id.clone(), job.clone());
            g.configs.insert(id.clone(), cfg);
            g.queue.push_back(id);
        }

        self.emit_job(app, &job);
        self.pump(app);
        Ok(job)
    }

    pub fn queue_batch(&self, app: &AppHandle, configs: Vec<DownloadConfig>) -> Result<Vec<Job>, String> {
        let mut created = Vec::new();
        for cfg in configs {
            created.push(self.start_download(app, cfg)?);
        }
        Ok(created)
    }

    pub fn cancel_download(&self, app: &AppHandle, job_id: &str) -> bool {
        let (job_opt, pid_opt) = {
            let Ok(mut g) = self.inner.lock() else {
                return false;
            };
            if let Some(pos) = g.queue.iter().position(|x| x == job_id) {
                g.queue.remove(pos);
            }
            let pid = g.running_pids.get(job_id).and_then(|p| *p);
            let job = g.jobs.get_mut(job_id).map(|j| {
                j.status = "cancelled".to_string();
                j.stage = "Zrušené".to_string();
                j.speed.clear();
                j.eta.clear();
                j.clone()
            });
            (job, pid)
        };

        let Some(job) = job_opt else {
            return false;
        };

        if let Some(pid) = pid_opt {
            kill_pid_tree(pid);
        } else {
            self.emit_job(app, &job);
        }
        true
    }

    pub fn retry_download(&self, app: &AppHandle, job_id: &str) -> Option<Job> {
        let job = {
            let mut g = self.inner.lock().ok()?;
            if !g.configs.contains_key(job_id) {
                return None;
            }
            let j = g.jobs.get_mut(job_id)?;
            if matches!(j.status.as_str(), "queued" | "downloading" | "processing") {
                return Some(j.clone());
            }
            j.status = "queued".to_string();
            j.stage = "Čaká vo fronte…".to_string();
            j.percent = 0.0;
            j.speed.clear();
            j.eta.clear();
            j.error.clear();
            let cloned = j.clone();
            g.queue.push_back(job_id.to_string());
            cloned
        };
        self.emit_job(app, &job);
        self.pump(app);
        Some(job)
    }

    pub fn clear_finished_jobs(&self) -> Vec<Job> {
        if let Ok(mut g) = self.inner.lock() {
            let remove_ids: Vec<String> = g
                .jobs
                .iter()
                .filter(|(_, j)| matches!(j.status.as_str(), "done" | "error" | "cancelled"))
                .map(|(k, _)| k.clone())
                .collect();
            for id in remove_ids {
                g.jobs.remove(&id);
                g.configs.remove(&id);
                g.running_pids.remove(&id);
            }
            return g.jobs.values().cloned().collect();
        }
        Vec::new()
    }

    fn emit_job(&self, app: &AppHandle, job: &Job) {
        let _ = app.emit("event:jobUpdate", job);
        crate::notify_job_event(app, job, self.active_count());
    }

    fn pump(&self, app: &AppHandle) {
        let limit = store::get_settings(app).max_concurrent.clamp(1, 3);
        let to_launch: Vec<String> = {
            let Ok(mut g) = self.inner.lock() else {
                return;
            };
            let mut ids = Vec::new();
            while g.running_pids.len() < limit && !g.queue.is_empty() {
                if let Some(next_id) = g.queue.pop_front() {
                    if let Some(j) = g.jobs.get(&next_id) {
                        if j.status == "queued" {
                            g.running_pids.insert(next_id.clone(), None);
                            ids.push(next_id);
                        }
                    }
                }
            }
            ids
        };

        for id in to_launch {
            let mgr = self.clone();
            let app_clone = app.clone();
            tauri::async_runtime::spawn(async move {
                mgr.run_job(app_clone, id, false).await;
            });
        }
    }

    async fn run_job(&self, app: AppHandle, id: String, use_fallback_client: bool) {
        if is_installing() {
            let _ = ensure_engine_ready(&app).await;
        }

        let (job_snapshot, cfg) = {
            let Ok(g) = self.inner.lock() else {
                return;
            };
            match (g.jobs.get(&id).cloned(), g.configs.get(&id).cloned()) {
                (Some(j), Some(c)) if j.status == "queued" => (j, c),
                _ => return,
            }
        };

        let settings = store::get_settings(&app);
        let mode = cfg.mode.as_deref().unwrap_or("video").to_string();
        let (yt_path, _) = resolve_ytdlp(&app);
        let (ff_path, ff_src) = resolve_ffmpeg(&app);

        let mut args = if mode == "audio" {
            build_audio_args(&cfg)
        } else {
            build_video_args(&cfg)
        };

        let out_dir = cfg.output_dir.as_deref().unwrap_or(&settings.download_dir);
        let out_tmpl = resolve_output_template(out_dir, &settings.filename_template);

        args.extend([
            "--no-playlist".to_string(),
            "--newline".to_string(),
            "--no-warnings".to_string(),
            "--progress-template".to_string(),
            "download:PRISM|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(info.ext)s".to_string(),
            "--print".to_string(),
            "after_move:PRISM_FILE:%(filepath)s".to_string(),
            "-o".to_string(),
            out_tmpl,
        ]);

        if mode == "video" {
            if let Some(sub_lang) = cfg.sub_lang.as_deref().filter(|s| !s.is_empty() && *s != "none") {
                args.extend([
                    "--write-subs".to_string(),
                    "--write-auto-subs".to_string(),
                    "--sub-langs".to_string(),
                    sub_lang.to_string(),
                ]);
                if cfg.sub_mode.as_deref() == Some("srt") {
                    args.extend(["--convert-subs".to_string(), "srt".to_string()]);
                } else if cfg.container.as_deref() != Some("webm") {
                    args.push("--embed-subs".to_string());
                }
            }
        }

        if settings.embed_chapters && mode == "video" && cfg.container.as_deref() != Some("webm") {
            args.push("--embed-chapters".to_string());
        }
        if settings.sponsor_block {
            args.extend(["--sponsorblock-remove".to_string(), "sponsor".to_string()]);
        }

        if cfg.trim_enabled.unwrap_or(false) {
            let start = cfg.trim_start.unwrap_or(0.0).max(0.0).floor();
            let end = cfg.trim_end.unwrap_or(start + 1.0).max(start + 1.0).floor();
            args.extend([
                "--download-sections".to_string(),
                format!("*{}-{}", format_sec(start), format_sec(end)),
                "--force-keyframes-at-cuts".to_string(),
            ]);
        }

        if use_fallback_client {
            if let Some(rt) = resolve_js_runtime().await {
                args.extend([
                    "--js-runtimes".to_string(),
                    rt,
                    "--remote-components".to_string(),
                    "ejs:github".to_string(),
                ]);
            }
            args.extend([
                "--extractor-args".to_string(),
                "youtube:player_client=android,ios,mweb".to_string(),
            ]);
        } else {
            if let Err(err) = apply_cookie_args(&mut args, &app, &settings) {
                if let Ok(mut g) = self.inner.lock() {
                    g.running_pids.remove(&id);
                    if let Some(j) = g.jobs.get_mut(&id) {
                        j.status = "error".to_string();
                        j.stage = "Chyba cookies".to_string();
                        j.error = err;
                        let cloned = j.clone();
                        drop(g);
                        self.emit_job(&app, &cloned);
                    }
                }
                self.pump(&app);
                return;
            }
            apply_yt_runtime_args(&mut args, &settings).await;
        }

        if ff_src == "managed" && std::path::Path::new(&ff_path).exists() {
            args.extend(["--ffmpeg-location".to_string(), ff_path]);
        }
        args.push(job_snapshot.url.clone());

        if let Ok(mut g) = self.inner.lock() {
            if let Some(j) = g.jobs.get_mut(&id) {
                j.status = "downloading".to_string();
                j.stage = "Spúšťam sťahovanie…".to_string();
                j.percent = 0.0;
                j.error.clear();
                let cloned = j.clone();
                drop(g);
                self.emit_job(&app, &cloned);
            }
        }

        let mut cmd = Command::new(&yt_path);
        cmd.args(&args)
            .env("PYTHONIOENCODING", "utf-8")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        apply_no_window(&mut cmd);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let err_msg = if e.kind() == std::io::ErrorKind::NotFound {
                    "yt-dlp nebolo nájdené. Stiahni ho v Nastaveniach.".to_string()
                } else {
                    e.to_string()
                };
                if let Ok(mut g) = self.inner.lock() {
                    g.running_pids.remove(&id);
                    if let Some(j) = g.jobs.get_mut(&id) {
                        if j.status != "cancelled" {
                            j.status = "error".to_string();
                            j.stage = "Chyba pri sťahovaní".to_string();
                            j.error = err_msg;
                            let cloned = j.clone();
                            drop(g);
                            self.emit_job(&app, &cloned);
                        }
                    }
                }
                self.pump(&app);
                return;
            }
        };

        if let Ok(mut g) = self.inner.lock() {
            g.running_pids.insert(id.clone(), child.id());
        }

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let final_file = Arc::new(Mutex::new(String::new()));
        let last_err = Arc::new(Mutex::new(String::new()));
        let stream_phase = Arc::new(Mutex::new(0u32));

        let mgr_out = self.clone();
        let app_out = app.clone();
        let id_out = id.clone();
        let mode_out = mode.clone();
        let file_out = final_file.clone();
        let err_out = last_err.clone();
        let phase_out = stream_phase.clone();
        let t_out = tokio::spawn(async move {
            if let Some(so) = stdout {
                let mut reader = BufReader::new(so).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    mgr_out.handle_line(&app_out, &id_out, &mode_out, &line, &file_out, &err_out, &phase_out);
                }
            }
        });

        let mgr_err = self.clone();
        let app_err = app.clone();
        let id_err = id.clone();
        let mode_err = mode.clone();
        let file_err = final_file.clone();
        let err_err = last_err.clone();
        let phase_err = stream_phase.clone();
        let t_err = tokio::spawn(async move {
            if let Some(se) = stderr {
                let mut reader = BufReader::new(se).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    let t = line.trim();
                    if !t.is_empty() {
                        if let Ok(mut le) = err_err.lock() {
                            if t.starts_with("ERROR:") || le.is_empty() {
                                *le = t.trim_start_matches("ERROR:").trim().to_string();
                            }
                        }
                        mgr_err.handle_line(&app_err, &id_err, &mode_err, t, &file_err, &err_err, &phase_err);
                    }
                }
            }
        });

        let status = child.wait().await;
        let _ = t_out.await;
        let _ = t_err.await;

        let success = status.map(|s| s.success()).unwrap_or(false);
        let fp_val = final_file.lock().ok().map(|s| s.clone()).unwrap_or_default();
        let le_val = last_err.lock().ok().map(|s| s.clone()).unwrap_or_default();

        // Check cancellation
        let is_cancelled = self
            .inner
            .lock()
            .ok()
            .and_then(|g| g.jobs.get(&id).map(|j| j.status == "cancelled"))
            .unwrap_or(false);

        if is_cancelled {
            if let Ok(mut g) = self.inner.lock() {
                g.running_pids.remove(&id);
                if let Some(j) = g.jobs.get(&id).cloned() {
                    drop(g);
                    self.emit_job(&app, &j);
                }
            }
            self.pump(&app);
            return;
        }

        if success {
            let final_path = if !fp_val.is_empty() {
                fp_val
            } else {
                out_dir.to_string()
            };
            let file_size = fs::metadata(&final_path)
                .ok()
                .filter(|m| m.is_file())
                .map(|m| m.len())
                .unwrap_or(0);

            let finished_job = {
                let Ok(mut g) = self.inner.lock() else {
                    return;
                };
                g.running_pids.remove(&id);
                g.jobs.get_mut(&id).map(|j| {
                    j.file_path = final_path.clone();
                    j.file_size = file_size;
                    j.status = "done".to_string();
                    j.stage = "Dokončené".to_string();
                    j.percent = 100.0;
                    j.speed.clear();
                    j.eta.clear();
                    j.clone()
                })
            };

            if let Some(job) = finished_job {
                store::add_history_item(
                    &app,
                    HistoryItem {
                        id: job.id.clone(),
                        url: job.url.clone(),
                        title: job.title.clone(),
                        uploader: job.uploader.clone(),
                        thumbnail: job.thumbnail.clone(),
                        mode: job.mode.clone(),
                        quality_label: job.quality_label.clone(),
                        file_path: job.file_path.clone(),
                        file_size: job.file_size,
                        created_at: job.created_at.clone(),
                    },
                );
                self.emit_job(&app, &job);
            }
            self.pump(&app);
            return;
        }

        // Auto-retry once with fallback mobile client on YouTube 429 / unavailable format / missing player URL
        let low = le_val.to_lowercase();
        let should_retry = !use_fallback_client
            && (low.contains("no player url available")
                || low.contains("requested format is not available")
                || low.contains("the page needs to be reloaded")
                || low.contains("http error 429"));

        if should_retry {
            let queued_job = {
                let Ok(mut g) = self.inner.lock() else {
                    return;
                };
                g.jobs.get_mut(&id).map(|j| {
                    j.status = "queued".to_string();
                    j.stage = "Skúšam záložný YouTube klient…".to_string();
                    j.speed.clear();
                    j.eta.clear();
                    j.clone()
                })
            };
            if let Some(j) = queued_job {
                self.emit_job(&app, &j);
            }
            Box::pin(self.run_job(app, id, true)).await;
            return;
        }

        let err_job = {
            let Ok(mut g) = self.inner.lock() else {
                return;
            };
            g.running_pids.remove(&id);
            g.jobs.get_mut(&id).map(|j| {
                j.status = "error".to_string();
                j.stage = "Sťahovanie zlyhalo".to_string();
                j.error = format_ytdlp_error(if le_val.is_empty() {
                    "Neznáma chyba počas sťahovania."
                } else {
                    &le_val
                });
                j.clone()
            })
        };
        if let Some(j) = err_job {
            self.emit_job(&app, &j);
        }
        self.pump(&app);
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_line(
        &self,
        app: &AppHandle,
        id: &str,
        mode: &str,
        raw_line: &str,
        final_file: &Arc<Mutex<String>>,
        last_err: &Arc<Mutex<String>>,
        stream_phase: &Arc<Mutex<u32>>,
    ) {
        let line = raw_line.trim();
        if line.is_empty() {
            return;
        }

        if let Some(rest) = line.strip_prefix("PRISM_FILE:") {
            if let Ok(mut f) = final_file.lock() {
                *f = rest.trim().to_string();
            }
            return;
        }

        if line.starts_with("PRISM|") {
            let parts: Vec<&str> = line.split('|').collect();
            let pct = parts.get(1).and_then(|s| parse_percent(s));
            let speed = parts.get(2).map(|s| clean_metric(s)).unwrap_or_default();
            let eta = parts.get(3).map(|s| clean_metric(s)).unwrap_or_default();

            let updated = {
                let Ok(mut g) = self.inner.lock() else {
                    return;
                };
                g.jobs.get_mut(id).map(|j| {
                    if let Some(p) = pct {
                        if p < j.percent - 15.0 {
                            if let Ok(mut ph) = stream_phase.lock() {
                                *ph += 1;
                            }
                        }
                        j.percent = p;
                    }
                    let ph = stream_phase.lock().map(|x| *x).unwrap_or(0);
                    j.speed = speed;
                    j.eta = eta;
                    j.status = "downloading".to_string();
                    j.stage = if mode == "audio" {
                        "Sťahujem zvuk…".to_string()
                    } else if ph > 0 {
                        "Sťahujem zvukovú stopu…".to_string()
                    } else {
                        "Sťahujem video…".to_string()
                    };
                    j.clone()
                })
            };
            if let Some(j) = updated {
                self.emit_job(app, &j);
            }
            return;
        }

        let proc_stage = if line.starts_with("[Merger]") {
            Some(("Spájam cez FFmpeg…", 96.0))
        } else if line.starts_with("[ExtractAudio]") {
            Some(("Konvertujem zvuk…", 94.0))
        } else if line.starts_with("[EmbedSubtitle]") {
            Some(("Vkladám titulky…", 97.0))
        } else if line.starts_with("[EmbedThumbnail]") || line.starts_with("[Metadata]") {
            Some(("Vkladám metadáta…", 98.0))
        } else if line.starts_with("[ModifyChapters]") || line.starts_with("[SponsorBlock]") {
            Some(("Spracovávam kapitoly…", 95.0))
        } else {
            None
        };

        if let Some((stage, min_pct)) = proc_stage {
            let updated = {
                let Ok(mut g) = self.inner.lock() else {
                    return;
                };
                g.jobs.get_mut(id).map(|j| {
                    j.status = "processing".to_string();
                    j.stage = stage.to_string();
                    j.speed.clear();
                    j.eta.clear();
                    j.percent = j.percent.max(min_pct);
                    j.clone()
                })
            };
            if let Some(j) = updated {
                self.emit_job(app, &j);
            }
        } else if let Some(rest) = line.strip_prefix("ERROR:") {
            if let Ok(mut le) = last_err.lock() {
                *le = rest.trim().to_string();
            }
        }
    }
}

fn kill_pid_tree(pid: u32) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("taskkill")
            .args(["/pid", &pid.to_string(), "/T", "/F"])
            .creation_flags(0x08000000)
            .spawn();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = std::process::Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .spawn();
    }
}
