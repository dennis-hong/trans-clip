//! Observe the macOS pasteboard without loading images until the user opts in.
use crate::database::ClipboardItemRow;
use crate::image_clips::{FULL, MAX_STORAGE, READ_FAILED};
use crate::pasteboard::{self, Clip};
use crate::AppState;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::mpsc;

static CLIPBOARD_MONITOR_RUNNING: OnceLock<Arc<AtomicBool>> = OnceLock::new();

struct Snapshot {
    clip: Clip,
    generation: u64,
    copied_at: String,
    source: Option<String>,
}

pub struct ClipboardMonitor {
    app_handle: AppHandle,
    running: Arc<AtomicBool>,
}

impl ClipboardMonitor {
    pub fn new(app_handle: AppHandle) -> Self {
        let running = CLIPBOARD_MONITOR_RUNNING
            .get_or_init(|| Arc::new(AtomicBool::new(false)))
            .clone();
        Self {
            app_handle,
            running,
        }
    }

    pub fn start(&self) -> Result<(), String> {
        if self.running.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        let (sender, mut receiver) = mpsc::channel(1);
        let app = self.app_handle.clone();
        let running = self.running.clone();
        let initial = pasteboard::change_count();
        tauri::async_runtime::spawn(async move {
            let mut previous = None;
            while running.load(Ordering::SeqCst) {
                let count = pasteboard::change_count();
                if previous != Some(count) {
                    let state = app.state::<AppState>();
                    let guard = state.capture.lock().await;
                    let generation = guard.generation;
                    let skip = guard.skip_count == Some(count);
                    drop(guard);
                    if !skip {
                        let enabled =
                            count != initial && state.db.images_enabled().await.unwrap_or(false);
                        let read = tokio::task::spawn_blocking(move || pasteboard::read(enabled))
                            .await
                            .unwrap_or(Err(READ_FAILED));
                        if count != pasteboard::change_count() {
                            continue;
                        }
                        match read {
                            Ok(Some(clip)) => {
                                let snapshot = Snapshot {
                                    clip,
                                    generation,
                                    copied_at: chrono::Utc::now().to_rfc3339(),
                                    source: pasteboard::frontmost_name(),
                                };
                                if sender.send(snapshot).await.is_err() {
                                    break;
                                }
                            }
                            Err(message) if enabled => {
                                state.capture.lock().await.notice = Some(message);
                                let _ = app.emit("clipboard_changed", ());
                            }
                            _ => {}
                        }
                    }
                    previous = Some(count);
                }
                tokio::time::sleep(Duration::from_millis(350)).await;
            }
        });

        let app = self.app_handle.clone();
        tauri::async_runtime::spawn(async move {
            while let Some(snapshot) = receiver.recv().await {
                let state = app.state::<AppState>();
                let result = match snapshot.clip {
                    Clip::Image(bytes) => {
                        let decoded =
                            tokio::task::spawn_blocking(move || pasteboard::normalize(bytes))
                                .await
                                .unwrap_or(Err(READ_FAILED));
                        let mut guard = state.capture.lock().await;
                        if snapshot.generation != guard.generation
                            || !state.db.images_enabled().await.unwrap_or(false)
                        {
                            continue;
                        }
                        match decoded {
                            Ok(image) => match state
                                .db
                                .save_image(image, snapshot.source, snapshot.copied_at, MAX_STORAGE)
                                .await
                            {
                                Ok(true) => (),
                                Ok(false) => guard.notice = Some(FULL),
                                Err(_) => {
                                    guard.notice = Some(
                                        "이미지를 저장하지 못했습니다. 저장 공간을 확인해 주세요.",
                                    )
                                }
                            },
                            Err(message) => guard.notice = Some(message),
                        }
                        Ok(())
                    }
                    Clip::Text(text) => {
                        let mut guard = state.capture.lock().await;
                        if snapshot.generation != guard.generation {
                            continue;
                        }
                        if let Some(label) = crate::protected_clips::label(&text) {
                            if state
                                .db
                                .capture_protected(
                                    &text,
                                    label,
                                    snapshot.source,
                                    &snapshot.copied_at,
                                    true,
                                )
                                .await
                                .is_err()
                            {
                                guard.notice = Some(crate::protected_clips::STORE_ERROR);
                            } else if let Ok(settings) = state.db.get_settings().await {
                                let _ = state
                                    .db
                                    .cleanup_old_clipboard_items(settings.max_history_count)
                                    .await;
                            }
                            Ok(())
                        } else {
                            Self::save_text(&state, text, snapshot.source, snapshot.copied_at).await
                        }
                    }
                };
                if result.is_ok() {
                    let _ = app.emit("clipboard_changed", ());
                } else {
                    log::warn!("Could not save clipboard text");
                }
            }
        });
        Ok(())
    }

    async fn save_text(
        state: &AppState,
        text: String,
        source: Option<String>,
        copied_at: String,
    ) -> Result<(), sqlx::Error> {
        let db = &state.db;
        let settings = db.get_settings().await?;
        if let Some(id) = db.find_clipboard_item_by_content(&text).await? {
            db.update_clipboard_item_timestamp(&id).await?;
        } else {
            let count = text.chars().count();
            let preview: String = text
                .chars()
                .take(100)
                .map(|c| if c.is_whitespace() { ' ' } else { c })
                .collect();
            db.insert_clipboard_item(&ClipboardItemRow {
                kind: "text".into(),
                width: None,
                height: None,
                image_size: None,
                id: uuid::Uuid::new_v4().to_string(),
                content_preview: format!(
                    "{}{}",
                    preview.trim(),
                    if count > 100 { "..." } else { "" }
                ),
                copied_at,
                source_app: source,
                is_pinned: 0,
                character_count: Some(count as i32),
                word_count: Some(text.split_whitespace().count() as i32),
                updated_at: None,
                content: text,
            })
            .await?;
        }
        db.cleanup_old_clipboard_items(settings.max_history_count)
            .await
    }
}

pub fn stop_global_monitor() {
    if let Some(running) = CLIPBOARD_MONITOR_RUNNING.get() {
        running.store(false, Ordering::SeqCst);
    }
}
