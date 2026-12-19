use crate::downloader::{self, DownloadConfig, DownloadManager};
use crate::store;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::fs;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;

pub const BRIDGE_HOST: &str = "127.0.0.1";
pub const BRIDGE_PORT: u16 = 47821;

#[derive(Clone)]
struct BridgeCtx {
    app: AppHandle,
    downloader: DownloadManager,
    last_sync_at: Arc<Mutex<Option<String>>>,
}

#[derive(Default)]
pub struct BridgeState {
    shutdown_tx: Mutex<Option<oneshot::Sender<()>>>,
    running: Arc<Mutex<bool>>,
    last_sync_at: Arc<Mutex<Option<String>>>,
}

fn is_allowed_origin(origin: &str) -> bool {
    if origin.is_empty() {
        return true;
    }
    let low = origin.to_lowercase();
    low.starts_with("chrome-extension://")
        || low.starts_with("moz-extension://")
        || low.starts_with("safari-web-extension://")
}

fn apply_cors(headers: &mut HeaderMap, origin: &str) {
    headers.insert("Cache-Control", HeaderValue::from_static("no-store"));
    if !origin.is_empty() && is_allowed_origin(origin) {
        if let Ok(v) = HeaderValue::from_str(origin) {
            headers.insert("Access-Control-Allow-Origin", v);
            headers.insert(
                "Access-Control-Allow-Headers",
                HeaderValue::from_static("Content-Type, X-ShardPrism-Ext"),
            );
            headers.insert(
                "Access-Control-Allow-Methods",
                HeaderValue::from_static("GET, POST, OPTIONS"),
            );
        }
    }
}

fn json_resp(status: StatusCode, payload: Value, origin: &str) -> Response {
    let mut resp = (status, Json(payload)).into_response();
    apply_cors(resp.headers_mut(), origin);
    resp
}

fn check_gate(headers: &HeaderMap) -> Result<String, Response> {
    let origin = headers
        .get("origin")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    if !is_allowed_origin(&origin) {
        return Err(json_resp(
            StatusCode::FORBIDDEN,
            json!({ "ok": false, "error": "Zakázaný pôvod požiadavky." }),
            "",
        ));
    }
    let ext = headers
        .get("x-shardprism-ext")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if ext != "1" {
        return Err(json_resp(
            StatusCode::FORBIDDEN,
            json!({ "ok": false, "error": "Chýba hlavička X-ShardPrism-Ext." }),
            &origin,
        ));
    }
    Ok(origin)
}

fn sanitize_cookie_field(v: Option<&Value>) -> String {
    let s = match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    };
    s.replace(['\t', '\r', '\n'], "")
}

fn write_netscape_cookies(ctx: &BridgeCtx, cookies: &[Value]) -> Value {
    if cookies.is_empty() {
        return json!({ "ok": false, "count": 0 });
    }
    let mut lines = vec![
        "# Netscape HTTP Cookie File".to_string(),
        "# Generated automatically by ShardPrism Browser Extension".to_string(),
        String::new(),
    ];
    let now_sec = chrono::Utc::now().timestamp().max(0) as u64;
    let mut count = 0usize;
    let mut yt_count = 0usize;

    for c in cookies {
        let Some(obj) = c.as_object() else {
            continue;
        };
        let domain = sanitize_cookie_field(obj.get("domain"));
        let name = sanitize_cookie_field(obj.get("name"));
        if domain.is_empty() || name.is_empty() {
            continue;
        }
        let host_only = obj.get("hostOnly").and_then(|v| v.as_bool()).unwrap_or(false);
        let include_sub = if domain.starts_with('.') || !host_only {
            "TRUE"
        } else {
            "FALSE"
        };
        let cpath = {
            let p = sanitize_cookie_field(obj.get("path"));
            if p.is_empty() { "/".to_string() } else { p }
        };
        let secure = if obj.get("secure").and_then(|v| v.as_bool()).unwrap_or(false) {
            "TRUE"
        } else {
            "FALSE"
        };
        let expiry = obj
            .get("expirationDate")
            .and_then(|v| v.as_f64())
            .map(|x| x.max(0.0).floor() as u64)
            .unwrap_or(now_sec + 86400 * 30);
        let value = sanitize_cookie_field(obj.get("value"));
        let prefix = if obj.get("httpOnly").and_then(|v| v.as_bool()).unwrap_or(false) {
            "#HttpOnly_"
        } else {
            ""
        };
        lines.push(format!(
            "{}{}\t{}\t{}\t{}\t{}\t{}\t{}",
            prefix, domain, include_sub, cpath, secure, expiry, name, value
        ));
        count += 1;
        let dl = domain.to_lowercase();
        if dl.contains("youtube.com") || dl.contains("youtu.be") || dl.contains("google.com") {
            yt_count += 1;
        }
    }

    if count == 0 {
        return json!({ "ok": false, "count": 0 });
    }

    let target = downloader::get_extension_cookies_path(&ctx.app);
    if let Some(parent) = target.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let tmp = target.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    if fs::write(&tmp, format!("{}\n", lines.join("\n"))).is_ok() {
        let _ = fs::rename(&tmp, &target);
    }

    let synced_at = chrono::Utc::now().to_rfc3339();
    if let Ok(mut g) = ctx.last_sync_at.lock() {
        *g = Some(synced_at.clone());
    }
    store::save_settings_partial(
        &ctx.app,
        json!({ "cookiesBrowser": "extension", "extensionCookiesCount": count }),
    );
    let info = json!({
        "ok": true,
        "count": count,
        "youtubeCount": yt_count,
        "syncedAt": synced_at
    });
    let _ = ctx.app.emit("event:cookiesSynced", &info);
    info
}

fn derive_thumbnail(raw_url: &str, provided: Option<&str>) -> String {
    if let Some(p) = provided.filter(|s| downloader::is_valid_url(s)) {
        return p.to_string();
    }
    if let Ok(u) = url::Url::parse(raw_url) {
        let v = u
            .query_pairs()
            .find(|(k, _)| k == "v")
            .map(|(_, val)| val.to_string())
            .or_else(|| {
                if u.host_str().unwrap_or("").contains("youtu.be") {
                    u.path().trim_start_matches('/').split('/').next().map(|s| s.to_string())
                } else {
                    None
                }
            });
        if let Some(vid) = v.filter(|s| s.len() >= 6 && s.len() <= 20) {
            return format!("https://i.ytimg.com/vi/{}/hqdefault.jpg", vid);
        }
    }
    String::new()
}

fn is_pure_playlist(raw_url: &str) -> bool {
    if let Ok(u) = url::Url::parse(raw_url) {
        let list_id = u.query_pairs().find(|(k, _)| k == "list").map(|(_, v)| v.to_string());
        let has_v = u.query_pairs().any(|(k, _)| k == "v");
        if let Some(id) = list_id {
            if !id.starts_with("RD") {
                return !has_v;
            }
        }
    }
    false
}

fn build_quality_cfg(format: &str, url: String, title: String, uploader: String, thumbnail: String, output_dir: String) -> DownloadConfig {
    if format == "mp3" {
        DownloadConfig {
            url,
            title: Some(title),
            uploader: Some(uploader),
            thumbnail: Some(thumbnail),
            output_dir: Some(output_dir),
            mode: Some("audio".to_string()),
            audio_format: Some("mp3".to_string()),
            audio_bitrate: Some("320K".to_string()),
            embed_metadata: Some(true),
            ..Default::default()
        }
    } else {
        DownloadConfig {
            url,
            title: Some(title),
            uploader: Some(uploader),
            thumbnail: Some(thumbnail),
            output_dir: Some(output_dir),
            mode: Some("video".to_string()),
            height: Some(Value::String("best".to_string())),
            container: Some("mp4-compat".to_string()),
            audio_track: Some("best".to_string()),
            ..Default::default()
        }
    }
}

async fn handle_options(headers: HeaderMap) -> Response {
    let origin = headers
        .get("origin")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !is_allowed_origin(origin) {
        return json_resp(
            StatusCode::FORBIDDEN,
            json!({ "ok": false, "error": "Zakázaný pôvod požiadavky." }),
            "",
        );
    }
    let mut resp = StatusCode::NO_CONTENT.into_response();
    apply_cors(resp.headers_mut(), origin);
    resp
}

async fn handle_ping(State(ctx): State<BridgeCtx>, headers: HeaderMap, method: Method) -> Response {
    if method == Method::OPTIONS {
        return handle_options(headers).await;
    }
    let origin = match check_gate(&headers) {
        Ok(o) => o,
        Err(r) => return r,
    };
    let settings = store::get_settings(&ctx.app);
    let cookies_ready = downloader::get_extension_cookies_path(&ctx.app).exists()
        || settings.cookies_browser == "file";
    json_resp(
        StatusCode::OK,
        json!({
            "ok": true,
            "app": "ShardPrism",
            "version": ctx.app.package_info().version.to_string(),
            "activeJobs": ctx.downloader.active_count(),
            "cookiesReady": cookies_ready,
            "cookiesCount": settings.extension_cookies_count
        }),
        &origin,
    )
}

async fn handle_cookies(State(ctx): State<BridgeCtx>, headers: HeaderMap, body: Result<Json<Value>, axum::extract::rejection::JsonRejection>) -> Response {
    let origin = match check_gate(&headers) {
        Ok(o) => o,
        Err(r) => return r,
    };
    let Ok(Json(val)) = body else {
        return json_resp(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": "Neplatný JSON." }), &origin);
    };
    let cookies = val
        .get("cookies")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let res = write_netscape_cookies(&ctx, &cookies);
    if !res.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
        return json_resp(
            StatusCode::BAD_REQUEST,
            json!({ "ok": false, "error": "Žiadne platné cookies na uloženie." }),
            &origin,
        );
    }
    json_resp(StatusCode::OK, res, &origin)
}

async fn handle_enqueue(State(ctx): State<BridgeCtx>, headers: HeaderMap, body: Result<Json<Value>, axum::extract::rejection::JsonRejection>) -> Response {
    let origin = match check_gate(&headers) {
        Ok(o) => o,
        Err(r) => return r,
    };
    let Ok(Json(val)) = body else {
        return json_resp(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": "Neplatný JSON." }), &origin);
    };
    let url = val.get("url").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if !downloader::is_valid_url(&url) {
        return json_resp(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": "Neplatná URL adresa." }), &origin);
    }
    if let Some(cookies) = val.get("cookies").and_then(|v| v.as_array()).filter(|a| !a.is_empty()) {
        let _ = write_netscape_cookies(&ctx, cookies);
    }
    let format = if val.get("format").and_then(|v| v.as_str()) == Some("mp3") {
        "mp3".to_string()
    } else {
        "mp4".to_string()
    };
    let title = val
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("Načítavam z prehliadača…")
        .to_string();
    let thumb = derive_thumbnail(&url, val.get("thumbnail").and_then(|v| v.as_str()));
    let want_playlist = val.get("isPlaylist").and_then(|v| v.as_bool()).unwrap_or(false)
        || is_pure_playlist(&url);

    let ctx_bg = ctx.clone();
    let fmt_bg = format.clone();
    tokio::spawn(async move {
        let output_dir = store::get_settings(&ctx_bg.app).download_dir;
        if want_playlist {
            match downloader::fetch_playlist_info(&ctx_bg.app, &url).await {
                Ok(pl) => {
                    let entries = pl.get("entries").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                    if entries.is_empty() {
                        crate::show_os_notification(
                            &ctx_bg.app,
                            "ShardPrism · Chyba sťahovania",
                            "Playlist neobsahuje žiadne dostupné položky.",
                        );
                        return;
                    }
                    let configs: Vec<DownloadConfig> = entries
                        .iter()
                        .map(|e| {
                            build_quality_cfg(
                                &fmt_bg,
                                e.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                e.get("title").and_then(|v| v.as_str()).unwrap_or("Bez názvu").to_string(),
                                e.get("uploader").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                e.get("thumbnail").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                output_dir.clone(),
                            )
                        })
                        .collect();
                    if let Err(err) = ctx_bg.downloader.queue_batch(&ctx_bg.app, configs) {
                        crate::show_os_notification(&ctx_bg.app, "ShardPrism · Chyba sťahovania", &err);
                    }
                }
                Err(err) => {
                    crate::show_os_notification(
                        &ctx_bg.app,
                        "ShardPrism · Chyba sťahovania",
                        &downloader::format_ytdlp_error(&err),
                    );
                }
            }
        } else {
            let cfg = build_quality_cfg(&fmt_bg, url, title, String::new(), thumb, output_dir);
            if let Err(err) = ctx_bg.downloader.start_download(&ctx_bg.app, cfg) {
                crate::show_os_notification(&ctx_bg.app, "ShardPrism · Chyba sťahovania", &err);
            }
        }
    });

    json_resp(StatusCode::OK, json!({ "ok": true, "queued": true, "format": format }), &origin)
}

async fn handle_fallback(headers: HeaderMap, method: Method) -> Response {
    if method == Method::OPTIONS {
        return handle_options(headers).await;
    }
    let origin = match check_gate(&headers) {
        Ok(o) => o,
        Err(r) => return r,
    };
    json_resp(
        StatusCode::NOT_FOUND,
        json!({ "ok": false, "error": "Endpoint nenájdený." }),
        &origin,
    )
}

impl BridgeState {
    pub fn start(&self, app: AppHandle, downloader: DownloadManager) {
        let already = self
            .shutdown_tx
            .lock()
            .map(|g| g.is_some())
            .unwrap_or(false);
        if already {
            return;
        }
        let (tx, rx) = oneshot::channel::<()>();
        if let Ok(mut g) = self.shutdown_tx.lock() {
            *g = Some(tx);
        }

        let running_flag = self.running.clone();
        let ctx = BridgeCtx {
            app,
            downloader,
            last_sync_at: self.last_sync_at.clone(),
        };

        tauri::async_runtime::spawn(async move {
            let addr: SocketAddr = format!("{}:{}", BRIDGE_HOST, BRIDGE_PORT)
                .parse()
                .expect("valid bridge addr");
            let router = Router::new()
                .route("/api/ping", get(handle_ping).options(handle_options))
                .route("/api/cookies", post(handle_cookies).options(handle_options))
                .route("/api/enqueue", post(handle_enqueue).options(handle_options))
                .fallback(any(handle_fallback))
                .layer(DefaultBodyLimit::max(2 * 1024 * 1024))
                .with_state(ctx);

            let Ok(listener) = tokio::net::TcpListener::bind(addr).await else {
                if let Ok(mut r) = running_flag.lock() {
                    *r = false;
                }
                return;
            };
            if let Ok(mut r) = running_flag.lock() {
                *r = true;
            }
            let _ = axum::serve(listener, router)
                .with_graceful_shutdown(async {
                    let _ = rx.await;
                })
                .await;
            if let Ok(mut r) = running_flag.lock() {
                *r = false;
            }
        });
    }

    pub fn stop(&self) {
        if let Ok(mut g) = self.shutdown_tx.lock() {
            if let Some(tx) = g.take() {
                let _ = tx.send(());
            }
        }
        if let Ok(mut r) = self.running.lock() {
            *r = false;
        }
    }

    pub fn status(&self, app: &AppHandle) -> Value {
        let settings = store::get_settings(app);
        let running = self.running.lock().map(|r| *r).unwrap_or(false);
        let last_sync = self.last_sync_at.lock().ok().and_then(|g| g.clone());
        json!({
            "running": running,
            "host": BRIDGE_HOST,
            "port": BRIDGE_PORT,
            "cookiesReady": downloader::get_extension_cookies_path(app).exists(),
            "cookiesCount": settings.extension_cookies_count,
            "lastSyncAt": last_sync
        })
    }
}
