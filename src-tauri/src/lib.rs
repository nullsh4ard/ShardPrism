mod beta;
mod bridge;
mod downloader;
mod engine;
mod store;
mod updater;

use bridge::BridgeState;
use downloader::{DownloadConfig, DownloadManager, Job};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use updater::UpdaterState;

static IS_QUITTING: AtomicBool = AtomicBool::new(false);

pub struct AppState {
    pub downloader: DownloadManager,
    pub bridge: BridgeState,
    pub updater: UpdaterState,
}

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

pub fn show_os_notification(app: &AppHandle, title: &str, body: &str) {
    let _ = app.notification().builder().title(title).body(body).show();
}

pub fn notify_job_event(app: &AppHandle, job: &Job, active_count: usize) {
    if let Some(tray) = app.tray_by_id("main-tray") {
        let tip = if active_count > 0 {
            format!("ShardPrism · Sťahujem ({})", active_count)
        } else {
            "ShardPrism · Beží na pozadí".to_string()
        };
        let _ = tray.set_tooltip(Some(tip));
    }

    if job.status == "error" {
        let err_text = if job.error.is_empty() {
            "Sťahovanie zlyhalo."
        } else {
            &job.error
        };
        show_os_notification(app, "ShardPrism · Chyba sťahovania", &format!("{}: {}", job.title, err_text));
    } else if job.status == "done" {
        let settings = store::get_settings(app);
        if settings.notifications {
            show_os_notification(
                app,
                "ShardPrism · Sťahovanie dokončené",
                &format!("{} ({})", job.title, job.quality_label),
            );
        }
    }
}

fn resolve_extension_dir(app: &AppHandle) -> PathBuf {
    if let Ok(res_dir) = app.path().resource_dir() {
        let bundled = res_dir.join("extension");
        if bundled.exists() {
            return bundled;
        }
    }
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("extension");
    dev
}

fn rebuild_tray(app: &AppHandle) {
    let Some(tray) = app.tray_by_id("main-tray") else {
        return;
    };
    let beta_unlocked = store::get_settings(app).beta_unlocked;
    if let Ok(menu) = build_tray_menu(app, beta_unlocked) {
        let _ = tray.set_menu(Some(menu));
    }
}

fn build_tray_menu(app: &AppHandle, beta_unlocked: bool) -> tauri::Result<Menu<tauri::Wry>> {
    let open = MenuItem::with_id(app, "open", "Otvoriť ShardPrism", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Ukončiť ShardPrism", true, None::<&str>)?;
    if beta_unlocked {
        let ext = MenuItem::with_id(app, "ext", "Otvoriť priečinok rozšírenia", true, None::<&str>)?;
        let sep2 = PredefinedMenuItem::separator(app)?;
        Menu::with_items(app, &[&open, &sep1, &ext, &sep2, &quit])
    } else {
        Menu::with_items(app, &[&open, &sep1, &quit])
    }
}

// --- Commands ---

#[tauri::command]
fn app_meta(app: AppHandle) -> Value {
    let platform = if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else if cfg!(target_arch = "x86_64") {
        "x64"
    } else {
        std::env::consts::ARCH
    };
    json!({
        "platform": platform,
        "arch": arch,
        "appVersion": app.package_info().version.to_string()
    })
}

#[tauri::command]
fn window_minimize(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.minimize();
    }
}

#[tauri::command]
fn window_maximize(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        if win.is_maximized().unwrap_or(false) {
            let _ = win.unmaximize();
        } else {
            let _ = win.maximize();
        }
    }
}

#[tauri::command]
fn window_close(app: AppHandle) {
    if !IS_QUITTING.load(Ordering::SeqCst) && store::get_settings(&app).run_in_background {
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.hide();
        }
    } else if let Some(win) = app.get_webview_window("main") {
        let _ = win.close();
    }
}

#[tauri::command]
fn window_is_maximized(app: AppHandle) -> bool {
    app.get_webview_window("main")
        .and_then(|w| w.is_maximized().ok())
        .unwrap_or(false)
}

#[tauri::command]
fn settings_get(app: AppHandle) -> store::Settings {
    store::get_settings(&app)
}

#[tauri::command]
fn settings_save(app: AppHandle, partial: Value) -> store::Settings {
    store::save_settings_partial(&app, partial)
}

#[tauri::command]
async fn dialog_pick_folder(app: AppHandle) -> Option<String> {
    let default_dir = store::get_settings(&app).download_dir;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Vyber priečinok na ukladanie")
        .set_directory(default_dir)
        .pick_folder(move |folder| {
            let _ = tx.send(folder.map(|f| f.to_string()));
        });
    rx.await.ok().flatten()
}

#[tauri::command]
async fn dialog_pick_cookies_file(app: AppHandle) -> Value {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Vyber súbor cookies.txt (Netscape formát)")
        .add_filter("Cookies súbor", &["txt"])
        .pick_file(move |file| {
            let _ = tx.send(file.map(|f| f.to_string()));
        });
    let Some(fp) = rx.await.ok().flatten() else {
        return json!({ "ok": false, "canceled": true });
    };
    let check = downloader::validate_cookies_file(&fp);
    if check.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
        store::save_settings_partial(
            &app,
            json!({ "cookiesBrowser": "file", "cookiesFilePath": fp }),
        );
    }
    check
}

#[tauri::command]
fn clipboard_read_text(app: AppHandle) -> String {
    app.clipboard().read_text().unwrap_or_default()
}

#[tauri::command]
async fn engine_status(app: AppHandle) -> engine::EngineStatus {
    engine::get_engine_status(&app).await
}

#[tauri::command]
async fn engine_update_ytdlp(app: AppHandle) -> Result<engine::InstallResult, String> {
    engine::install_or_update_ytdlp(&app, None).await
}

#[tauri::command]
async fn engine_update_ffmpeg(app: AppHandle) -> Result<engine::InstallResult, String> {
    engine::install_or_update_ffmpeg(&app, None).await
}

#[tauri::command]
async fn engine_ensure_ready(app: AppHandle) -> engine::EngineStatus {
    engine::ensure_engine_ready(&app).await
}

#[tauri::command]
async fn engine_test_cookies(app: AppHandle) -> Value {
    downloader::test_cookies(&app).await
}

#[tauri::command]
fn bridge_status(app: AppHandle, state: State<AppState>) -> Value {
    state.bridge.status(&app)
}

#[tauri::command]
fn bridge_open_extension_folder(app: AppHandle) -> Value {
    if !store::get_settings(&app).beta_unlocked {
        return json!({ "ok": false, "error": "Vyžaduje aktivovaný NullShard Beta prístup." });
    }
    let dir = resolve_extension_dir(&app);
    if !dir.exists() {
        return json!({ "ok": false, "error": "Priečinok rozšírenia nebol nájdený." });
    }
    let dir_str = dir.to_string_lossy().to_string();
    match app.opener().open_path(&dir_str, None::<&str>) {
        Ok(_) => json!({ "ok": true, "dir": dir_str }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn beta_open_portal(app: AppHandle) -> bool {
    let _ = app.opener().open_url(beta::BETA_PORTAL_URL, None::<&str>);
    true
}

#[tauri::command]
fn beta_activate(app: AppHandle, state: State<AppState>, code: String) -> Value {
    if !beta::verify_beta_code(&code) {
        return json!({ "ok": false, "error": "Neplatný 6-miestny beta kód." });
    }
    store::save_settings_partial(&app, json!({ "betaUnlocked": true }));
    state.bridge.start(app.clone(), state.downloader.clone());
    rebuild_tray(&app);
    json!({ "ok": true, "bridge": state.bridge.status(&app) })
}

#[tauri::command]
fn beta_deactivate(app: AppHandle, state: State<AppState>) -> Value {
    let cur = store::get_settings(&app);
    let next_cookies = if cur.cookies_browser == "extension" {
        "none"
    } else {
        cur.cookies_browser.as_str()
    };
    store::save_settings_partial(
        &app,
        json!({ "betaUnlocked": false, "cookiesBrowser": next_cookies }),
    );
    state.bridge.stop();
    rebuild_tray(&app);
    json!({ "ok": true })
}

#[tauri::command]
async fn media_fetch_info(app: AppHandle, url: String) -> Result<Value, String> {
    downloader::fetch_media_info(&app, &url).await
}

#[tauri::command]
async fn media_fetch_playlist(app: AppHandle, url: String) -> Result<Value, String> {
    downloader::fetch_playlist_info(&app, &url).await
}

#[tauri::command]
fn media_download(app: AppHandle, state: State<AppState>, config: DownloadConfig) -> Result<Job, String> {
    state.downloader.start_download(&app, config)
}

#[tauri::command]
fn media_queue_batch(app: AppHandle, state: State<AppState>, configs: Vec<DownloadConfig>) -> Result<Vec<Job>, String> {
    state.downloader.queue_batch(&app, configs)
}

#[tauri::command]
fn media_cancel(app: AppHandle, state: State<AppState>, job_id: String) -> bool {
    state.downloader.cancel_download(&app, &job_id)
}

#[tauri::command]
fn media_retry(app: AppHandle, state: State<AppState>, job_id: String) -> Option<Job> {
    state.downloader.retry_download(&app, &job_id)
}

#[tauri::command]
fn media_clear_finished(state: State<AppState>) -> Vec<Job> {
    state.downloader.clear_finished_jobs()
}

#[tauri::command]
fn media_get_jobs(state: State<AppState>) -> Vec<Job> {
    state.downloader.get_all_jobs()
}

#[tauri::command]
fn history_get(app: AppHandle) -> Vec<store::HistoryItem> {
    store::get_history(&app)
}

#[tauri::command]
fn history_remove(app: AppHandle, id: String) -> Vec<store::HistoryItem> {
    store::remove_history_item(&app, &id)
}

#[tauri::command]
fn history_clear(app: AppHandle) -> Vec<store::HistoryItem> {
    store::clear_history(&app)
}

#[tauri::command]
fn shell_open_file(app: AppHandle, file_path: String) -> Value {
    if file_path.is_empty() || !std::path::Path::new(&file_path).exists() {
        return json!({ "ok": false, "error": "Súbor už neexistuje." });
    }
    match app.opener().open_path(&file_path, None::<&str>) {
        Ok(_) => json!({ "ok": true }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn shell_show_in_folder(app: AppHandle, file_path: String) -> Value {
    if file_path.is_empty() || !std::path::Path::new(&file_path).exists() {
        return json!({ "ok": false, "error": "Súbor už neexistuje." });
    }
    match app.opener().reveal_item_in_dir(&file_path) {
        Ok(_) => json!({ "ok": true }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
fn shell_open_external(app: AppHandle, url: String) -> bool {
    if downloader::is_valid_url(&url) {
        return app.opener().open_url(&url, None::<&str>).is_ok();
    }
    false
}

#[tauri::command]
async fn updates_check(app: AppHandle, state: State<'_, AppState>) -> Result<updater::UpdatePayload, String> {
    Ok(updater::check_for_updates(&app, &state.updater).await)
}

#[tauri::command]
async fn updates_download(app: AppHandle, state: State<'_, AppState>) -> Result<updater::UpdatePayload, String> {
    Ok(updater::download_update(&app, &state.updater).await)
}

#[tauri::command]
fn updates_install(app: AppHandle, state: State<AppState>) -> Value {
    updater::install_update(&app, &state.updater)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState {
            downloader: DownloadManager::default(),
            bridge: BridgeState::default(),
            updater: UpdaterState::default(),
        })
        .setup(|app| {
            let handle = app.handle().clone();

            #[cfg(target_os = "macos")]
            {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = window_vibrancy::apply_vibrancy(
                        &win,
                        window_vibrancy::NSVisualEffectMaterial::UnderWindowBackground,
                        None,
                        Some(22.0),
                    );
                }
            }

            let beta_unlocked = store::get_settings(&handle).beta_unlocked;
            let menu = build_tray_menu(&handle, beta_unlocked)?;
            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .tooltip("ShardPrism · Beží na pozadí")
                .menu(&menu)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open" => show_main_window(app),
                    "ext" => {
                        let dir = resolve_extension_dir(app);
                        if dir.exists() {
                            let _ = app.opener().open_path(dir.to_string_lossy().as_ref(), None::<&str>);
                        }
                    }
                    "quit" => {
                        IS_QUITTING.store(true, Ordering::SeqCst);
                        let state = app.state::<AppState>();
                        state.bridge.stop();
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _ = tray_builder.build(app)?;

            if beta_unlocked {
                let state = app.state::<AppState>();
                state.bridge.start(handle.clone(), state.downloader.clone());
            }

            // Auto-ensure yt-dlp & FFmpeg on startup
            let h_eng = handle.clone();
            tauri::async_runtime::spawn(async move {
                let _ = engine::ensure_engine_ready(&h_eng).await;
            });

            // Delayed update check (3s after launch)
            let h_upd = handle.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                if store::get_settings(&h_upd).auto_check_updates {
                    let st = h_upd.state::<AppState>();
                    let _ = updater::check_for_updates(&h_upd, &st.updater).await;
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                let app = window.app_handle();
                if !IS_QUITTING.load(Ordering::SeqCst) && store::get_settings(app).run_in_background {
                    api.prevent_close();
                    let _ = window.hide();
                } else {
                    let st = app.state::<AppState>();
                    st.bridge.stop();
                }
            }
            WindowEvent::Focused(focused) => {
                if *focused {
                    let _ = window.emit("event:windowFocused", true);
                }
            }
            WindowEvent::Resized(_) => {
                let is_max = window.is_maximized().unwrap_or(false);
                let _ = window.emit("event:maximizeChange", is_max);
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            app_meta,
            window_minimize,
            window_maximize,
            window_close,
            window_is_maximized,
            settings_get,
            settings_save,
            dialog_pick_folder,
            dialog_pick_cookies_file,
            clipboard_read_text,
            engine_status,
            engine_update_ytdlp,
            engine_update_ffmpeg,
            engine_ensure_ready,
            engine_test_cookies,
            bridge_status,
            bridge_open_extension_folder,
            beta_open_portal,
            beta_activate,
            beta_deactivate,
            media_fetch_info,
            media_fetch_playlist,
            media_download,
            media_queue_batch,
            media_cancel,
            media_retry,
            media_clear_finished,
            media_get_jobs,
            history_get,
            history_remove,
            history_clear,
            shell_open_file,
            shell_show_in_folder,
            shell_open_external,
            updates_check,
            updates_download,
            updates_install
        ])
        .run(tauri::generate_context!())
        .expect("error while running ShardPrism");
}
