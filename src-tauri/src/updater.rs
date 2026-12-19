use crate::store;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tauri_plugin_opener::OpenerExt;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UpdatePayload {
    pub ok: Option<bool>,
    pub status: String,
    pub current_version: Option<String>,
    pub latest_version: Option<String>,
    pub release_name: Option<String>,
    pub release_notes: Option<String>,
    pub release_url: Option<String>,
    pub asset_url: Option<String>,
    pub asset_name: Option<String>,
    pub published_at: Option<String>,
    pub can_auto_install: Option<bool>,
    pub file_path: Option<String>,
    pub percent: Option<u8>,
    pub owner: Option<String>,
    pub repo: Option<String>,
    pub message: Option<String>,
    pub error: Option<String>,
}

#[derive(Default)]
pub struct UpdaterState {
    pub latest_info: Mutex<Option<UpdatePayload>>,
    pub downloaded_file: Mutex<Option<PathBuf>>,
}

#[derive(Debug, Deserialize)]
struct GhAsset {
    name: String,
    browser_download_url: String,
}

#[derive(Debug, Deserialize)]
struct GhRelease {
    tag_name: String,
    name: Option<String>,
    html_url: Option<String>,
    body: Option<String>,
    published_at: Option<String>,
    assets: Option<Vec<GhAsset>>,
}

fn compare_semver(a: &str, b: &str) -> i32 {
    let parse = |v: &str| -> [u32; 3] {
        let cleaned = v.trim().trim_start_matches(['v', 'V']);
        let main = cleaned.split('-').next().unwrap_or("0.0.0");
        let mut out = [0u32; 3];
        for (i, part) in main.split('.').take(3).enumerate() {
            out[i] = part.parse::<u32>().unwrap_or(0);
        }
        out
    };
    let pa = parse(a);
    let pb = parse(b);
    for i in 0..3 {
        if pa[i] > pb[i] {
            return 1;
        }
        if pa[i] < pb[i] {
            return -1;
        }
    }
    0
}

fn pick_asset(assets: &[GhAsset]) -> Option<&GhAsset> {
    if cfg!(target_os = "windows") {
        assets
            .iter()
            .find(|a| {
                let n = a.name.to_lowercase();
                n.ends_with(".exe") && (n.contains("setup") || n.contains("windows"))
            })
            .or_else(|| assets.iter().find(|a| a.name.to_lowercase().ends_with(".exe")))
    } else if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            assets
                .iter()
                .find(|a| {
                    let n = a.name.to_lowercase();
                    n.contains("arm64") && n.ends_with(".dmg")
                })
                .or_else(|| assets.iter().find(|a| a.name.to_lowercase().ends_with(".dmg")))
        } else {
            assets
                .iter()
                .find(|a| {
                    let n = a.name.to_lowercase();
                    (n.contains("x64") || n.contains("intel")) && n.ends_with(".dmg")
                })
                .or_else(|| {
                    assets.iter().find(|a| {
                        let n = a.name.to_lowercase();
                        !n.contains("arm64") && n.ends_with(".dmg")
                    })
                })
                .or_else(|| assets.iter().find(|a| a.name.to_lowercase().ends_with(".dmg")))
        }
    } else {
        assets
            .iter()
            .find(|a| a.name.to_lowercase().ends_with(".appimage"))
            .or_else(|| assets.iter().find(|a| a.name.to_lowercase().ends_with(".deb")))
    }
}

fn build_expected_asset(owner: &str, repo: &str, tag: &str, version: &str) -> GhAsset {
    let name = if cfg!(target_os = "windows") {
        format!("ShardPrism-{}-Windows-x64-Setup.exe", version)
    } else if cfg!(target_os = "macos") {
        let arch = if cfg!(target_arch = "aarch64") {
            "arm64"
        } else {
            "x64"
        };
        format!("ShardPrism-{}-macOS-{}.dmg", version, arch)
    } else {
        format!("ShardPrism-{}-Linux-x64.AppImage", version)
    };
    let browser_download_url = format!(
        "https://github.com/{}/{}/releases/download/{}/{}",
        owner, repo, tag, name
    );
    GhAsset {
        name,
        browser_download_url,
    }
}

async fn fetch_via_api(owner: &str, repo: &str) -> Result<Option<GhRelease>, String> {
    let url = format!("https://api.github.com/repos/{}/{}/releases/latest", owner, repo);
    let client = reqwest::Client::builder()
        .user_agent("ShardPrism")
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if resp.status().as_u16() == 404 {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Err(format!("GitHub API vrátilo stav {}.", resp.status().as_u16()));
    }
    let rel: GhRelease = resp
        .json()
        .await
        .map_err(|_| "Neplatná odpoveď z GitHub Releases API.".to_string())?;
    Ok(Some(rel))
}

async fn fetch_via_web_redirect(owner: &str, repo: &str) -> Result<Option<GhRelease>, String> {
    let url = format!("https://github.com/{}/{}/releases/latest", owner, repo);
    let client = reqwest::Client::builder()
        .user_agent("ShardPrism")
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client.get(&url).send().await.map_err(|e| e.to_string())?;
    if resp.status().as_u16() == 404 {
        return Ok(None);
    }
    let loc = resp
        .headers()
        .get("location")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if let Some(pos) = loc.find("/releases/tag/") {
        let tag_raw = &loc[pos + "/releases/tag/".len()..];
        let tag = tag_raw
            .split(['?', '#'])
            .next()
            .unwrap_or(tag_raw)
            .to_string();
        let version = tag.trim_start_matches(['v', 'V']).to_string();
        let asset = build_expected_asset(owner, repo, &tag, &version);
        return Ok(Some(GhRelease {
            tag_name: tag.clone(),
            name: Some(format!("ShardPrism {}", tag)),
            html_url: Some(format!("https://github.com/{}/{}/releases/tag/{}", owner, repo, tag)),
            body: Some(format!(
                "Nová verzia ShardPrism {} je pripravená na stiahnutie z GitHub Releases.",
                tag
            )),
            published_at: None,
            assets: Some(vec![asset]),
        }));
    }
    if loc.ends_with("/releases") {
        return Ok(None);
    }
    Err(format!(
        "Nepodarilo sa zistiť najnovšiu verziu (HTTP {}).",
        resp.status().as_u16()
    ))
}

fn emit_status(app: &AppHandle, payload: &UpdatePayload) {
    let _ = app.emit("event:updateStatus", payload);
}

pub async fn check_for_updates(app: &AppHandle, state: &UpdaterState) -> UpdatePayload {
    let settings = store::get_settings(app);
    let current_version = app.package_info().version.to_string();
    let owner = settings.github_owner;
    let repo = settings.github_repo;

    emit_status(
        app,
        &UpdatePayload {
            status: "checking".to_string(),
            current_version: Some(current_version.clone()),
            owner: Some(owner.clone()),
            repo: Some(repo.clone()),
            ..Default::default()
        },
    );

    let result = match fetch_via_api(&owner, &repo).await {
        Ok(r) => Ok(r),
        // Rate-limit-free redirect fallback against HTTP 403 / 429
        Err(_) => fetch_via_web_redirect(&owner, &repo).await,
    };

    let payload = match result {
        Err(msg) => UpdatePayload {
            status: "error".to_string(),
            current_version: Some(current_version),
            owner: Some(owner),
            repo: Some(repo),
            message: Some(msg),
            ..Default::default()
        },
        Ok(None) => UpdatePayload {
            status: "no-release".to_string(),
            current_version: Some(current_version),
            owner: Some(owner.clone()),
            repo: Some(repo.clone()),
            message: Some(format!(
                "Na GitHube ({}/{}) zatiaľ nie je publikovaný žiadny release.",
                owner, repo
            )),
            ..Default::default()
        },
        Ok(Some(release)) => {
            let latest_version = release.tag_name.trim_start_matches(['v', 'V']).to_string();
            let assets = release.assets.unwrap_or_default();
            let asset = pick_asset(&assets);
            if compare_semver(&latest_version, &current_version) > 0 {
                let p = UpdatePayload {
                    status: "available".to_string(),
                    current_version: Some(current_version),
                    latest_version: Some(latest_version.clone()),
                    release_name: Some(release.name.unwrap_or_else(|| format!("v{}", latest_version))),
                    release_notes: release.body,
                    release_url: Some(
                        release
                            .html_url
                            .unwrap_or_else(|| format!("https://github.com/{}/{}/releases/latest", owner, repo)),
                    ),
                    asset_url: asset.map(|a| a.browser_download_url.clone()),
                    asset_name: asset.map(|a| a.name.clone()),
                    published_at: release.published_at,
                    can_auto_install: Some(asset.is_some()),
                    ..Default::default()
                };
                if let Ok(mut guard) = state.latest_info.lock() {
                    *guard = Some(p.clone());
                }
                p
            } else {
                if let Ok(mut guard) = state.latest_info.lock() {
                    *guard = None;
                }
                UpdatePayload {
                    status: "up-to-date".to_string(),
                    current_version: Some(current_version),
                    latest_version: Some(latest_version),
                    release_url: Some(
                        release
                            .html_url
                            .unwrap_or_else(|| format!("https://github.com/{}/{}/releases", owner, repo)),
                    ),
                    owner: Some(owner),
                    repo: Some(repo),
                    ..Default::default()
                }
            }
        }
    };

    emit_status(app, &payload);
    payload
}

pub async fn download_update(app: &AppHandle, state: &UpdaterState) -> UpdatePayload {
    let info = state.latest_info.lock().ok().and_then(|g| g.clone());
    let Some(info) = info else {
        let p = UpdatePayload {
            ok: Some(false),
            status: "error".to_string(),
            message: Some("Najprv skontroluj dostupnú aktualizáciu.".to_string()),
            error: Some("Najprv skontroluj dostupnú aktualizáciu.".to_string()),
            ..Default::default()
        };
        emit_status(app, &p);
        return p;
    };
    let asset_url = info.asset_url.unwrap_or_default();
    if asset_url.is_empty() {
        let p = UpdatePayload {
            ok: Some(false),
            status: "error".to_string(),
            message: Some("Chýba URL inštalátora pre túto platformu.".to_string()),
            error: Some("Chýba URL inštalátora pre túto platformu.".to_string()),
            ..Default::default()
        };
        emit_status(app, &p);
        return p;
    }

    let downloads_dir = dirs::download_dir().unwrap_or_else(|| store::get_data_dir(app));
    let safe_name = info
        .asset_name
        .as_deref()
        .and_then(|n| std::path::Path::new(n).file_name())
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| {
            format!(
                "ShardPrism-v{}-installer",
                info.latest_version.clone().unwrap_or_else(|| "latest".to_string())
            )
        });

    let target = downloads_dir.join(safe_name);
    let tmp = target.with_extension("part");

    emit_status(
        app,
        &UpdatePayload {
            status: "downloading".to_string(),
            percent: Some(0),
            ..Default::default()
        },
    );

    let res: Result<PathBuf, String> = async {
        let client = reqwest::Client::builder()
            .user_agent("ShardPrism")
            .connect_timeout(Duration::from_secs(20))
            .build()
            .map_err(|e| e.to_string())?;
        let resp = client.get(&asset_url).send().await.map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("GitHub vrátil chybu HTTP {}.", resp.status().as_u16()));
        }
        let total = resp.content_length();
        let mut received: u64 = 0;
        let mut last_pct: u8 = 0;
        let mut file = File::create(&tmp).map_err(|e| e.to_string())?;
        let mut stream = resp.bytes_stream();

        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(|e| e.to_string())?;
            file.write_all(&bytes).map_err(|e| e.to_string())?;
            received += bytes.len() as u64;
            if let Some(t) = total.filter(|&x| x > 0) {
                let pct = ((received as f64 / t as f64) * 100.0).round().clamp(0.0, 99.0) as u8;
                if pct != last_pct {
                    last_pct = pct;
                    emit_status(
                        app,
                        &UpdatePayload {
                            status: "downloading".to_string(),
                            percent: Some(pct),
                            ..Default::default()
                        },
                    );
                }
            }
        }
        file.flush().map_err(|e| e.to_string())?;
        drop(file);

        if target.exists() {
            let _ = fs::remove_file(&target);
        }
        fs::rename(&tmp, &target).map_err(|e| e.to_string())?;

        #[cfg(target_os = "linux")]
        {
            if target.to_string_lossy().to_lowercase().ends_with(".appimage") {
                use std::os::unix::fs::PermissionsExt;
                if let Ok(meta) = fs::metadata(&target) {
                    let mut p = meta.permissions();
                    p.set_mode(0o755);
                    let _ = fs::set_permissions(&target, p);
                }
            }
        }

        Ok(target.clone())
    }
    .await;

    match res {
        Ok(file_path) => {
            if let Ok(mut guard) = state.downloaded_file.lock() {
                *guard = Some(file_path.clone());
            }
            let p = UpdatePayload {
                ok: Some(true),
                status: "downloaded".to_string(),
                latest_version: info.latest_version,
                file_path: Some(file_path.to_string_lossy().to_string()),
                can_auto_install: Some(true),
                ..Default::default()
            };
            emit_status(app, &p);
            p
        }
        Err(err) => {
            let _ = fs::remove_file(&tmp);
            let p = UpdatePayload {
                ok: Some(false),
                status: "error".to_string(),
                message: Some(err.clone()),
                error: Some(err),
                ..Default::default()
            };
            emit_status(app, &p);
            p
        }
    }
}

pub fn install_update(app: &AppHandle, state: &UpdaterState) -> serde_json::Value {
    let path = state.downloaded_file.lock().ok().and_then(|g| g.clone());
    let Some(path) = path.filter(|p| p.exists()) else {
        return serde_json::json!({ "ok": false, "error": "Inštalačný súbor nebol nájdený." });
    };
    let path_str = path.to_string_lossy().to_string();

    if cfg!(target_os = "linux") && path_str.to_lowercase().ends_with(".appimage") {
        let _ = app.opener().reveal_item_in_dir(&path);
        return serde_json::json!({ "ok": true });
    }

    match app.opener().open_path(&path_str, None::<&str>) {
        Ok(_) => {
            if cfg!(target_os = "windows") {
                let app_clone = app.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(450));
                    app_clone.exit(0);
                });
            }
            serde_json::json!({ "ok": true })
        }
        Err(e) => serde_json::json!({ "ok": false, "error": e.to_string() }),
    }
}
