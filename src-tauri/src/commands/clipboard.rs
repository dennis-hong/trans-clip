#![allow(unexpected_cfgs, deprecated)]

use crate::pasteboard;
use crate::AppState;
use tauri::{Emitter, Manager, State};

use super::types::{
    ClearHistoryResponse, ClipboardHistoryResponse, ClipboardItemResponse, DeleteResponse,
    ErrorDetail, PasteResponse, PinResponse,
};

#[cfg(target_os = "macos")]
use std::sync::Mutex;

/// Stores the bundle identifier of the frontmost app before our popup was shown.
/// This allows us to activate that specific app when pasting, instead of using Cmd+Tab.
#[cfg(target_os = "macos")]
static PREVIOUS_APP_BUNDLE_ID: Mutex<Option<String>> = Mutex::new(None);

/// Save the currently frontmost application's bundle identifier.
/// Called from hotkey handlers before showing the TransClip popup.
#[cfg(target_os = "macos")]
pub fn save_frontmost_app() {
    if let Ok(mut prev) = PREVIOUS_APP_BUNDLE_ID.lock() {
        *prev = None;
    }
    use objc::runtime::Object;
    use objc::{class, msg_send, sel, sel_impl};
    use std::ffi::CStr;

    unsafe {
        let workspace: *mut Object = msg_send![class!(NSWorkspace), sharedWorkspace];
        let front_app: *mut Object = msg_send![workspace, frontmostApplication];
        if front_app.is_null() {
            log::warn!("save_frontmost_app: frontmostApplication is nil");
            return;
        }

        let bundle_id: *mut Object = msg_send![front_app, bundleIdentifier];
        if bundle_id.is_null() {
            log::warn!("save_frontmost_app: bundleIdentifier is nil");
            return;
        }

        let c_str: *const std::os::raw::c_char = msg_send![bundle_id, UTF8String];
        if c_str.is_null() {
            log::warn!("save_frontmost_app: UTF8String is nil");
            return;
        }

        let bundle_id_str = CStr::from_ptr(c_str).to_string_lossy().to_string();
        log::info!("save_frontmost_app: saved '{}'", bundle_id_str);

        if let Ok(mut prev) = PREVIOUS_APP_BUNDLE_ID.lock() {
            *prev = Some(bundle_id_str);
        }
    }
}

/// Get the saved bundle identifier of the previous frontmost app.
#[cfg(target_os = "macos")]
fn get_previous_app_bundle_id() -> Option<String> {
    match PREVIOUS_APP_BUNDLE_ID.lock() {
        Ok(guard) => guard.clone(),
        Err(_) => None,
    }
}

#[derive(serde::Serialize)]
pub struct ImageSettings {
    enabled: bool,
    count: i64,
    bytes: i64,
}

#[tauri::command]
pub async fn get_image_settings(state: State<'_, AppState>) -> Result<ImageSettings, String> {
    let enabled = state.db.images_enabled().await.map_err(|e| e.to_string())?;
    let (count, bytes) = sqlx::query_as(
        "SELECT count(*), coalesce(sum(length(png)+length(thumbnail)),0) FROM clipboard_images",
    )
    .fetch_one(&state.db.pool)
    .await
    .map_err(|e| e.to_string())?;
    Ok(ImageSettings {
        enabled,
        count,
        bytes,
    })
}

#[tauri::command]
pub async fn take_capture_notice(
    state: State<'_, AppState>,
) -> Result<Option<&'static str>, String> {
    Ok(state.capture.lock().await.notice.take())
}

#[tauri::command]
pub async fn set_image_capture(state: State<'_, AppState>, enabled: bool) -> Result<(), String> {
    let mut guard = state.capture.lock().await;
    sqlx::query("UPDATE user_settings SET capture_images=? WHERE id='default'")
        .bind(enabled)
        .execute(&state.db.pool)
        .await
        .map_err(|e| e.to_string())?;
    guard.reset();
    Ok(())
}

#[tauri::command]
pub async fn clear_image_history(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    expected_count: i64,
) -> Result<(), String> {
    let mut guard = state.capture.lock().await;
    let mut tx = state
        .db
        .pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(|e| e.to_string())?;
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM clipboard_images")
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    if count != expected_count {
        return Err("이미지 개수가 바뀌었습니다. 다시 확인해 주세요.".into());
    }
    sqlx::query("DELETE FROM clipboard_items WHERE kind='image'")
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    tx.commit().await.map_err(|e| e.to_string())?;
    guard.reset();
    let _ = app.emit("clipboard_changed", ());
    Ok(())
}

#[tauri::command]
pub async fn get_clip_image(
    state: State<'_, AppState>,
    id: String,
    preview: bool,
    regenerate: bool,
) -> Result<tauri::ipc::Response, String> {
    if !preview && !regenerate {
        let bytes = state
            .db
            .image_data(&id, true)
            .await
            .map_err(|e| e.to_string())?;
        return Ok(tauri::ipc::Response::new(bytes));
    }
    let png = state
        .db
        .image_data(&id, false)
        .await
        .map_err(|e| e.to_string())?;
    let bytes = tokio::task::spawn_blocking(move || {
        pasteboard::preview(&png, if preview { 2048 } else { 480 })
    })
    .await
    .map_err(|e| e.to_string())??;
    if regenerate && !preview {
        sqlx::query("UPDATE clipboard_images SET thumbnail=? WHERE clip_id=?")
            .bind(&bytes)
            .bind(id)
            .execute(&state.db.pool)
            .await
            .map_err(|e| e.to_string())?;
    }
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn copy_clip_image(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    paste: bool,
) -> Result<(), String> {
    let before_copy = pasteboard::change_count();
    let count = {
        let mut guard = state.capture.lock().await;
        let png = state
            .db
            .image_data(&id, false)
            .await
            .map_err(|_| "이미지를 찾을 수 없습니다.")?;
        let count = tokio::task::spawn_blocking(move || pasteboard::copy(&png, before_copy))
            .await
            .map_err(|_| "이미지를 복사하지 못했습니다.")??;
        guard.skip_count = Some(count);
        if state.db.update_clipboard_item_timestamp(&id).await.is_ok() {
            let _ = app.emit("clipboard_changed", ());
        }
        count
    };
    if !paste {
        return Ok(());
    }

    paste_current_clip(
        &app,
        &state.db,
        count,
        "이미지는 복사됐습니다. 원하는 앱에서 ⌘V를 눌러 주세요.",
    )
    .await
}

// Never paste into whatever app happens to be active after decryption/decoding.
async fn paste_current_clip(
    app: &tauri::AppHandle,
    db: &crate::database::Database,
    count: i64,
    manual: &'static str,
) -> Result<(), String> {
    let target = get_previous_app_bundle_id().ok_or(manual)?;
    let delay = db
        .get_settings()
        .await
        .map(|s| s.paste_delay_ms)
        .unwrap_or(200)
        .clamp(50, 500);
    let window = app.get_webview_window("main").ok_or(manual)?;
    window.hide().map_err(|_| manual)?;
    if let Some(pid) = pasteboard::activate(&target) {
        tokio::time::sleep(std::time::Duration::from_millis(delay as u64)).await;
        if pasteboard::paste(pid, count) {
            let _ = app.emit("history_hidden", ());
            return Ok(());
        }
    }
    let _ = window.show();
    let _ = window.set_focus();
    if pasteboard::change_count() == count {
        Err(manual.into())
    } else {
        Err("클립보드가 바뀌어 붙여넣기를 중단했습니다.".into())
    }
}

#[tauri::command]
pub async fn get_clipboard_history(
    state: State<'_, AppState>,
    limit: Option<i32>,
    offset: Option<i32>,
    search_query: Option<String>,
    kind: Option<String>,
) -> Result<ClipboardHistoryResponse, String> {
    let db = &state.db;
    let limit = limit.unwrap_or(50).clamp(1, 200);
    let offset = offset.unwrap_or(0).max(0);

    let (items, total) = db
        .get_clipboard_history(limit, offset, search_query.as_deref(), kind.as_deref())
        .await
        .map_err(|e| e.to_string())?;

    Ok(ClipboardHistoryResponse {
        items: items.into_iter().map(ClipboardItemResponse::from).collect(),
        total,
        has_more: i64::from(offset) + i64::from(limit) < total,
    })
}

#[tauri::command]
pub async fn delete_clipboard_item(
    state: State<'_, AppState>,
    id: String,
) -> Result<DeleteResponse, String> {
    let db = &state.db;
    let mut guard = state.capture.lock().await;
    let deleted = db
        .delete_clipboard_item(&id)
        .await
        .map_err(|e| e.to_string())?;

    if deleted {
        guard.reset();
        Ok(DeleteResponse {
            success: true,
            error: None,
        })
    } else {
        Ok(DeleteResponse {
            success: false,
            error: Some(ErrorDetail {
                code: "NOT_FOUND".to_string(),
                message: "Clipboard item not found".to_string(),
            }),
        })
    }
}

#[tauri::command]
pub async fn get_clipboard_item(
    state: State<'_, AppState>,
    id: String,
) -> Result<ClipboardItemResponse, String> {
    let db = &state.db;
    let item = db
        .get_clipboard_item_by_id(&id)
        .await
        .map_err(|e| e.to_string())?;

    item.map(ClipboardItemResponse::from)
        .ok_or_else(|| "Clipboard item not found".to_string())
}

#[tauri::command]
pub async fn toggle_pin_clipboard_item(
    state: State<'_, AppState>,
    id: String,
) -> Result<PinResponse, String> {
    let db = &state.db;
    let result = db
        .toggle_pin_clipboard_item(&id)
        .await
        .map_err(|e| e.to_string())?;

    if let Some(is_pinned) = result {
        Ok(PinResponse {
            success: true,
            is_pinned,
            error: None,
        })
    } else {
        Ok(PinResponse {
            success: false,
            is_pinned: false,
            error: Some(ErrorDetail {
                code: "NOT_FOUND".to_string(),
                message: "Clipboard item not found".to_string(),
            }),
        })
    }
}

#[tauri::command]
pub async fn clear_clipboard_history(
    state: State<'_, AppState>,
) -> Result<ClearHistoryResponse, String> {
    let db = &state.db;
    let mut guard = state.capture.lock().await;
    let deleted_count = db
        .clear_all_clipboard_items()
        .await
        .map_err(|e| e.to_string())?;

    guard.reset();
    Ok(ClearHistoryResponse {
        success: true,
        deleted_count,
        error: None,
    })
}

/// Create a new clipboard item manually (not from clipboard)
#[tauri::command]
pub async fn create_clipboard_item(
    state: State<'_, AppState>,
    content: String,
) -> Result<ClipboardItemResponse, String> {
    // Validation
    if content.is_empty() {
        return Err("Content cannot be empty".to_string());
    }

    if content.len() > 50000 {
        return Err("Content is too long (max 50000 characters)".to_string());
    }

    if let Some(label) = crate::protected_clips::label(&content) {
        let id = state
            .db
            .capture_protected(
                &content,
                label,
                None,
                &chrono::Utc::now().to_rfc3339(),
                false,
            )
            .await?;
        return get_clipboard_item(state, id).await;
    }

    // Generate content preview (first 100 chars, UTF-8 safe)
    let content_preview = {
        let char_count = content.chars().count();
        if char_count > 100 {
            let preview: String = content.chars().take(100).collect();
            format!("{}...", preview)
        } else {
            content.clone()
        }
    };

    // Calculate metadata
    let character_count = content.chars().count() as i32;
    let word_count = content.split_whitespace().count() as i32;

    let id = uuid::Uuid::new_v4().to_string();

    let db = &state.db;
    let item = db
        .create_clipboard_item(&id, &content, &content_preview, character_count, word_count)
        .await
        .map_err(|e| e.to_string())?;

    Ok(ClipboardItemResponse::from(item))
}

/// Update the content of an existing clipboard item
#[tauri::command]
pub async fn update_clipboard_item(
    state: State<'_, AppState>,
    id: String,
    content: String,
) -> Result<ClipboardItemResponse, String> {
    // Validation
    if content.is_empty() {
        return Err("Content cannot be empty".to_string());
    }

    if content.len() > 50000 {
        return Err("Content is too long (max 50000 characters)".to_string());
    }

    if let Some(label) = crate::protected_clips::label(&content) {
        state.db.protect_text(&id, &content, label).await?;
        return get_clipboard_item(state, id).await;
    }

    // Generate content preview (first 100 chars, UTF-8 safe)
    let content_preview = {
        let char_count = content.chars().count();
        if char_count > 100 {
            let preview: String = content.chars().take(100).collect();
            format!("{}...", preview)
        } else {
            content.clone()
        }
    };

    // Calculate metadata
    let character_count = content.chars().count() as i32;
    let word_count = content.split_whitespace().count() as i32;

    let db = &state.db;
    let item = db
        .update_clipboard_item_content(&id, &content, &content_preview, character_count, word_count)
        .await
        .map_err(|e| e.to_string())?;

    item.map(ClipboardItemResponse::from)
        .ok_or_else(|| "Clipboard item not found".to_string())
}

#[tauri::command]
pub async fn copy_protected_clip(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    id: String,
    paste: bool,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("메인 창에서만 복사할 수 있습니다.".into());
    }
    let before_copy = pasteboard::change_count();
    let count = {
        let mut guard = state.capture.lock().await;
        let text = zeroize::Zeroizing::new(state.db.open_protected_clip(&id).await?);
        let count =
            tokio::task::spawn_blocking(move || pasteboard::copy_protected(&text, before_copy))
                .await
                .map_err(|_| "보호된 기록을 복사하지 못했습니다.")??;
        guard.skip_count = Some(count);
        if state.db.update_clipboard_item_timestamp(&id).await.is_ok() {
            let _ = window.emit("clipboard_changed", ());
        }
        count
    };
    if paste {
        paste_current_clip(
            window.app_handle(),
            &state.db,
            count,
            "보호된 기록을 복사했습니다. 원하는 앱에서 ⌘V를 눌러 주세요.",
        )
        .await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn set_clipboard(text: String) -> Result<(), String> {
    // Use macOS NSPasteboard directly (faster and more reliable than pbcopy)
    #[cfg(target_os = "macos")]
    {
        use cocoa::base::nil;
        use cocoa::foundation::NSString;
        use objc::runtime::Object;
        use objc::{class, msg_send, sel, sel_impl};

        unsafe {
            let pasteboard: *mut Object = msg_send![class!(NSPasteboard), generalPasteboard];
            let _: i64 = msg_send![pasteboard, clearContents];

            let ns_string = NSString::alloc(nil).init_str(&text);

            // Use writeObjects: with an NSArray containing the NSString
            // NSString conforms to NSPasteboardWriting, so this sets the proper UTI types
            let objects: *mut Object = msg_send![class!(NSArray), arrayWithObject: ns_string];
            let result: objc::runtime::BOOL = msg_send![pasteboard, writeObjects: objects];

            if result == objc::runtime::NO {
                return Err("Failed to write to NSPasteboard".to_string());
            }

            log::info!("set_clipboard: Set via NSPasteboard (native)");
        }
        Ok(())
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = text;
        Err("Clipboard operations only supported on macOS".to_string())
    }
}

/// Hide the main window first, then paste text.
/// This avoids a frontend timing race where hiding the WebView can pause JS
/// before the subsequent `paste_text` invoke is dispatched.
#[tauri::command]
pub async fn hide_and_paste_text(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    text: String,
) -> Result<PasteResponse, String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "Main window is unavailable".to_string())?;
    window.hide().map_err(|err| err.to_string())?;

    let result = paste_text(state, text).await;
    // A hidden WebView can suspend JS. Restore the existing popup here, before
    // returning either an unsuccessful paste response or a command error.
    restore_on_paste_failure(&result, || {
        if let Err(err) = window.show() {
            log::warn!("Failed to restore popup after paste failure: {}", err);
        }
        if let Err(err) = window.set_focus() {
            log::warn!("Failed to focus popup after paste failure: {}", err);
        }
    });
    result
}

fn restore_on_paste_failure(result: &Result<PasteResponse, String>, restore: impl FnOnce()) {
    if !matches!(result, Ok(response) if response.success) {
        restore();
    }
}

#[tauri::command]
pub async fn paste_text(state: State<'_, AppState>, text: String) -> Result<PasteResponse, String> {
    // Get paste delay from settings
    let paste_delay_ms = {
        let db = &state.db;
        db.get_settings()
            .await
            .map(|s| s.paste_delay_ms)
            .unwrap_or(200)
    };
    let delay_seconds = paste_delay_ms as f64 / 1000.0;
    log::info!(
        "paste_text: Using paste delay: {}ms ({:.3}s)",
        paste_delay_ms,
        delay_seconds
    );

    // First set the clipboard (native NSPasteboard)
    set_clipboard(text).await?;
    log::info!("paste_text: Clipboard set successfully");

    // Wait for clipboard to be fully committed
    tokio::time::sleep(tokio::time::Duration::from_millis(200)).await;

    // Activate previous app and paste in a SINGLE AppleScript execution.
    // Combining activate + delay + Cmd+V in one script ensures proper sequencing
    // (separating them into Rust activate + osascript Cmd+V caused timing issues).
    #[cfg(target_os = "macos")]
    {
        use std::process::Command;

        let bundle_id = get_previous_app_bundle_id();

        let script = if let Some(ref bid) = bundle_id {
            log::info!("paste_text: Using bundle ID '{}' for activation", bid);
            format!(
                r#"
                tell application id "{}" to activate
                delay {:.3}
                tell application "System Events"
                    key code 9 using command down
                end tell
            "#,
                bid, delay_seconds
            )
        } else {
            log::warn!("paste_text: No saved bundle ID, falling back to Cmd+Tab");
            format!(
                r#"
                tell application "System Events"
                    key code 48 using command down
                    delay {:.3}
                    key code 9 using command down
                end tell
            "#,
                delay_seconds
            )
        };

        let result = Command::new("osascript").arg("-e").arg(&script).output();

        match result {
            Ok(output) => {
                let stderr = String::from_utf8_lossy(&output.stderr);
                if output.status.success() {
                    log::info!("paste_text: Success!");
                    Ok(PasteResponse {
                        success: true,
                        error: None,
                    })
                } else {
                    log::error!("paste_text: AppleScript failed: {}", stderr);
                    Ok(PasteResponse {
                        success: false,
                        error: Some(ErrorDetail {
                            code: "PASTE_FAILED".to_string(),
                            message: format!("AppleScript failed: {}", stderr),
                        }),
                    })
                }
            }
            Err(e) => {
                log::error!("paste_text: Failed to execute osascript: {}", e);
                Ok(PasteResponse {
                    success: false,
                    error: Some(ErrorDetail {
                        code: "PASTE_FAILED".to_string(),
                        message: format!("Failed to execute paste: {}", e),
                    }),
                })
            }
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        Ok(PasteResponse {
            success: false,
            error: Some(ErrorDetail {
                code: "PASTE_FAILED".to_string(),
                message: "Paste operations only supported on macOS".to_string(),
            }),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{restore_on_paste_failure, PasteResponse};

    #[test]
    fn only_a_successful_paste_leaves_the_popup_hidden() {
        let response = |success| {
            Ok(PasteResponse {
                success,
                error: None,
            })
        };
        for (result, should_restore) in [
            (response(true), false),
            (response(false), true),
            (Err("clipboard unavailable".to_string()), true),
        ] {
            let mut restored = false;
            restore_on_paste_failure(&result, || restored = true);
            assert_eq!(restored, should_restore);
        }
    }
}
