use crate::AppState;
use chrono::{DateTime, Local};
use std::ffi::{c_char, c_void, CString};
use tauri::State;
use tokio::sync::{oneshot, Mutex};

static SAVING: Mutex<()> = Mutex::const_new(());
const PANEL_FAILED: &str = "저장 창을 열 수 없습니다. 잠시 후 다시 시도해 주세요.";

extern "C" {
    fn tc_save_clip_image(
        window: *mut c_void,
        bytes: *const u8,
        length: usize,
        name: *const c_char,
        context: *mut c_void,
        complete: extern "C" fn(*mut c_void, i32),
    );
}

extern "C" fn complete(context: *mut c_void, result: i32) {
    // SAFETY: tc_save_clip_image completes exactly once for each boxed sender.
    let sender = unsafe { Box::from_raw(context.cast::<oneshot::Sender<i32>>()) };
    let _ = sender.send(result);
}

fn suggested_name(copied_at: &str) -> String {
    let time = DateTime::parse_from_rfc3339(copied_at)
        .map(|date| date.with_timezone(&Local))
        .unwrap_or_else(|_| Local::now());
    format!("TransClip {}.png", time.format("%Y-%m-%d %H.%M.%S"))
}

fn save_result(result: i32) -> Result<bool, String> {
    match result {
        1 => Ok(true),
        0 => Ok(false),
        -1 => Err("이미지를 저장하지 못했습니다. 저장 위치와 여유 공간을 확인해 주세요.".into()),
        -2 => Err("저장된 이미지가 손상되어 파일로 저장할 수 없습니다.".into()),
        _ => Err(PANEL_FAILED.into()),
    }
}

/// Snapshot the full-resolution image before showing the sheet, without holding
/// the database or capture lock while the user chooses a destination.
#[tauri::command]
pub async fn save_clip_image(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    id: String,
) -> Result<bool, String> {
    if window.label() != "main" {
        return Err("메인 창에서만 이미지를 저장할 수 있습니다.".into());
    }
    let _guard = SAVING
        .try_lock()
        .map_err(|_| "이미지 저장이 진행 중입니다.")?;
    let (png, copied_at) = state
        .db
        .image_for_export(&id)
        .await
        .map_err(|_| "히스토리에서 이미지를 불러올 수 없습니다.")?;
    let name = CString::new(suggested_name(&copied_at)).map_err(|_| PANEL_FAILED)?;
    let (sender, done) = oneshot::channel::<i32>();
    let parent = window.clone();
    window
        .run_on_main_thread(move || {
            let Ok(handle) = parent.ns_window() else {
                let _ = sender.send(-3);
                return;
            };
            // SAFETY: AppKit runs on the main thread and copies the name and bytes
            // synchronously. The sender's ownership passes to the completion callback.
            unsafe {
                tc_save_clip_image(
                    handle,
                    png.as_ptr(),
                    png.len(),
                    name.as_ptr(),
                    Box::into_raw(Box::new(sender)).cast(),
                    complete,
                );
            }
        })
        .map_err(|_| PANEL_FAILED)?;
    save_result(done.await.map_err(|_| PANEL_FAILED)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_local_clip_time_and_a_png_extension() {
        let time = Local::now();
        assert_eq!(
            suggested_name(&time.to_rfc3339()),
            format!("TransClip {}.png", time.format("%Y-%m-%d %H.%M.%S"))
        );
        assert!(suggested_name("legacy").ends_with(".png"));
    }

    #[test]
    fn distinguishes_cancel_from_write_or_panel_failure() {
        assert_eq!(save_result(1), Ok(true));
        assert_eq!(save_result(0), Ok(false));
        for code in [-1, -2, -3] {
            assert!(save_result(code).is_err());
        }
    }
}
