use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

const MAX_HISTORY: usize = 300;
const VALID_COOKIES: &[&str] = &["none", "extension", "file", "firefox", "chrome", "edge", "brave"];
const VALID_TEMPLATES: &[&str] = &["title", "uploader-title", "title-id"];
const VALID_THEMES: &[&str] = &["system", "light", "dark"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub download_dir: String,
    pub theme: String,
    pub github_owner: String,
    pub github_repo: String,
    pub auto_check_updates: bool,
    pub embed_metadata: bool,
    pub embed_chapters: bool,
    pub sponsor_block: bool,
    pub notifications: bool,
    pub max_concurrent: usize,
    pub cookies_browser: String,
    pub cookies_file_path: String,
    pub extension_cookies_count: usize,
    pub beta_unlocked: bool,
    pub run_in_background: bool,
    pub filename_template: String,
    pub default_container: String,
    pub default_audio_format: String,
    pub default_audio_bitrate: String,
}

impl Default for Settings {
    fn default() -> Self {
        let download_dir = dirs::download_dir()
            .or_else(dirs::home_dir)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        Self {
            download_dir,
            theme: "system".to_string(),
            github_owner: "nullsh4ard".to_string(),
            github_repo: "ShardPrism".to_string(),
            auto_check_updates: true,
            embed_metadata: true,
            embed_chapters: true,
            sponsor_block: false,
            notifications: true,
            max_concurrent: 2,
            cookies_browser: "none".to_string(),
            cookies_file_path: String::new(),
            extension_cookies_count: 0,
            beta_unlocked: false,
            run_in_background: true,
            filename_template: "title".to_string(),
            default_container: "mp4-compat".to_string(),
            default_audio_format: "mp3".to_string(),
            default_audio_bitrate: "320K".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct HistoryItem {
    pub id: String,
    pub url: String,
    pub title: String,
    pub uploader: String,
    pub thumbnail: String,
    pub mode: String,
    pub quality_label: String,
    pub file_path: String,
    pub file_size: u64,
    pub created_at: String,
}

pub fn get_data_dir(app: &AppHandle) -> PathBuf {
    let dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| dirs::data_dir().unwrap_or_else(|| PathBuf::from(".")).join("ShardPrism"));
    let _ = fs::create_dir_all(&dir);
    dir
}

fn settings_path(app: &AppHandle) -> PathBuf {
    get_data_dir(app).join("settings.json")
}

fn history_path(app: &AppHandle) -> PathBuf {
    get_data_dir(app).join("history.json")
}

fn write_json_atomic<T: Serialize>(path: &Path, data: &T) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension(format!("{}.{}.tmp", std::process::id(), uuid::Uuid::new_v4()));
    let json = serde_json::to_string_pretty(data).map_err(|e| e.to_string())?;
    fs::write(&tmp, json).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())?;
    Ok(())
}

fn sanitize_settings(mut s: Settings) -> Settings {
    if s.github_owner == "NullShard" && s.github_repo == "nullshard-prism" {
        s.github_owner = "nullsh4ard".to_string();
        s.github_repo = "ShardPrism".to_string();
    }
    if !VALID_THEMES.contains(&s.theme.as_str()) {
        s.theme = "system".to_string();
    }
    if !VALID_COOKIES.contains(&s.cookies_browser.as_str()) {
        s.cookies_browser = "none".to_string();
    }
    if !s.beta_unlocked && s.cookies_browser == "extension" {
        s.cookies_browser = "none".to_string();
    }
    s.cookies_file_path = s.cookies_file_path.trim().to_string();
    if !VALID_TEMPLATES.contains(&s.filename_template.as_str()) {
        s.filename_template = "title".to_string();
    }
    s.max_concurrent = s.max_concurrent.clamp(1, 3);

    let owner: String = s
        .github_owner
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .collect();
    s.github_owner = if owner.is_empty() {
        "nullsh4ard".to_string()
    } else {
        owner
    };

    let repo: String = s
        .github_repo
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '_' || *c == '-')
        .collect();
    s.github_repo = if repo.is_empty() {
        "ShardPrism".to_string()
    } else {
        repo
    };

    if s.download_dir.trim().is_empty() {
        s.download_dir = Settings::default().download_dir;
    }
    s
}

pub fn get_settings(app: &AppHandle) -> Settings {
    let p = settings_path(app);
    let parsed: Settings = fs::read_to_string(&p)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    sanitize_settings(parsed)
}

pub fn save_settings_partial(app: &AppHandle, partial: serde_json::Value) -> Settings {
    let current = get_settings(app);
    let mut base = serde_json::to_value(current).unwrap_or_else(|_| serde_json::json!({}));
    if let (Some(base_obj), Some(part_obj)) = (base.as_object_mut(), partial.as_object()) {
        for (k, v) in part_obj {
            if base_obj.contains_key(k) {
                base_obj.insert(k.clone(), v.clone());
            }
        }
    }
    let next: Settings = serde_json::from_value(base).unwrap_or_default();
    let sanitized = sanitize_settings(next);
    let _ = write_json_atomic(&settings_path(app), &sanitized);
    sanitized
}

pub fn get_history(app: &AppHandle) -> Vec<HistoryItem> {
    let p = history_path(app);
    fs::read_to_string(&p)
        .ok()
        .and_then(|raw| serde_json::from_str::<Vec<HistoryItem>>(&raw).ok())
        .unwrap_or_default()
}

pub fn add_history_item(app: &AppHandle, item: HistoryItem) -> Vec<HistoryItem> {
    let mut list: Vec<HistoryItem> = get_history(app)
        .into_iter()
        .filter(|x| x.id != item.id)
        .collect();
    list.insert(0, item);
    list.truncate(MAX_HISTORY);
    let _ = write_json_atomic(&history_path(app), &list);
    list
}

pub fn remove_history_item(app: &AppHandle, id: &str) -> Vec<HistoryItem> {
    let list: Vec<HistoryItem> = get_history(app)
        .into_iter()
        .filter(|x| x.id != id)
        .collect();
    let _ = write_json_atomic(&history_path(app), &list);
    list
}

pub fn clear_history(app: &AppHandle) -> Vec<HistoryItem> {
    let empty: Vec<HistoryItem> = Vec::new();
    let _ = write_json_atomic(&history_path(app), &empty);
    empty
}
