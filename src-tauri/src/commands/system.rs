use super::types::{PermissionStatus, Position};
use tauri::Manager;
use tauri::State;

#[cfg(target_os = "macos")]
extern "C" {
    fn tc_accessibility_pane() -> i32;
    fn tc_open_accessibility_guide(window: *mut std::ffi::c_void) -> bool;
}

#[tauri::command]
pub fn was_upgraded(state: State<'_, crate::AppState>) -> bool {
    state.upgraded
}

#[tauri::command]
pub async fn check_accessibility_permission() -> Result<PermissionStatus, String> {
    let granted = crate::hotkey::check_accessibility_permission();
    #[cfg(target_os = "macos")]
    // SAFETY: This only reads NSProcessInfo's OS version, without touching UI.
    let pane = match unsafe { tc_accessibility_pane() } {
        1 => "deviceControl",
        2 => "appPicker",
        _ => "accessibility",
    };
    #[cfg(not(target_os = "macos"))]
    let pane = "accessibility";
    Ok(PermissionStatus { granted, pane })
}

// Wait for the first permission check before showing the main window. The
// temporary onboarding dimensions must never become the saved drawer width.
#[tauri::command]
pub fn show_startup_window(window: tauri::WebviewWindow, onboarding: bool) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Expected the main window".into());
    }
    if onboarding {
        window
            .set_size(tauri::LogicalSize::new(560., 448.))
            .map_err(|e| e.to_string())?;
        window.center().map_err(|e| e.to_string())?;
        window.show().map_err(|e| e.to_string())?;
        window.set_focus().map_err(|e| e.to_string())?;
    } else {
        window
            .set_size(tauri::LogicalSize::new(1200., 280.))
            .map_err(|e| e.to_string())?;
        crate::hotkey::show_window_at_position(&window);
    }
    Ok(())
}

#[tauri::command]
pub async fn start_hotkey_monitor(
    app: tauri::AppHandle,
    state: State<'_, crate::AppState>,
) -> Result<bool, String> {
    if !crate::hotkey::check_accessibility_permission() {
        return Ok(false);
    }

    let interval_ms = {
        let db = &state.db;
        match db.get_settings().await {
            Ok(settings) if settings.double_press_interval > 0 => {
                settings.double_press_interval as u64
            }
            Ok(_) => 500,
            Err(err) => {
                log::warn!(
                    "Failed to read settings for hotkey interval, using default: {}",
                    err
                );
                500
            }
        }
    };

    let manager = crate::hotkey::HotkeyManager::new(app, interval_ms);
    manager.start().await?;
    Ok(true)
}

#[tauri::command]
pub async fn open_accessibility_settings(window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Expected the main window".into());
    }
    #[cfg(target_os = "macos")]
    {
        let (send, result) = tokio::sync::oneshot::channel();
        let main = window.clone();
        window
            .run_on_main_thread(move || {
                let opened = main.ns_window().map(|ptr| {
                    // SAFETY: The main window is live on AppKit's main thread.
                    // The panel only keeps a weak reference to this NSWindow.
                    unsafe { tc_open_accessibility_guide(ptr) }
                });
                let _ = send.send(opened);
            })
            .map_err(|e| e.to_string())?;
        if !result
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?
        {
            return Err("Could not open System Settings".into());
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn show_translation_popup(
    app: tauri::AppHandle,
    _text: String,
    _position: Option<Position>,
) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        crate::hotkey::show_window_at_position(&window);
    }
    Ok(())
}

#[tauri::command]
pub async fn hide_translation_popup(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        window.hide().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn open_feedback_page() -> Result<(), String> {
    open::that("https://github.com/dennis-hong/trans-clip/issues")
        .map_err(|e| format!("Failed to open feedback page: {}", e))?;
    Ok(())
}
