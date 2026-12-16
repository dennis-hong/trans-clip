use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter, Manager};

static LAST_CMD_C_TIME: AtomicU64 = AtomicU64::new(0);
static LAST_CMD_E_TIME: AtomicU64 = AtomicU64::new(0);
static HOTKEY_ENABLED: AtomicBool = AtomicBool::new(false);
static DOUBLE_PRESS_INTERVAL_MS: AtomicU64 = AtomicU64::new(500);
static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();
#[cfg(target_os = "macos")]
static EVENT_TAP_PTR: AtomicUsize = AtomicUsize::new(0);
#[cfg(target_os = "macos")]
static EVENT_RUN_LOOP_PTR: AtomicUsize = AtomicUsize::new(0);

const DEFAULT_DOUBLE_PRESS_INTERVAL_MS: u64 = 500;

fn resolve_restored_window_size(
    monitor_logical_width: i32,
    current_logical_size: Option<(i32, i32)>,
    saved_width: Option<i32>,
) -> (i32, i32) {
    let width = saved_width
        .unwrap_or_else(|| crate::utils::monitor::calculate_adaptive_width(monitor_logical_width))
        .clamp(800, 1600);
    let height = current_logical_size
        .map(|(_, height)| height)
        .unwrap_or(280)
        .clamp(48, 760);

    (width, height)
}

fn get_current_logical_window_size(window: &tauri::WebviewWindow) -> Option<(i32, i32)> {
    let size = window.outer_size().ok()?;
    let scale = window.scale_factor().ok()?;
    if scale <= 0.0 {
        return None;
    }

    Some((
        (size.width as f64 / scale).round() as i32,
        (size.height as f64 / scale).round() as i32,
    ))
}

pub fn set_double_press_interval(interval_ms: u64) {
    let clamped = interval_ms.clamp(200, 1000);
    DOUBLE_PRESS_INTERVAL_MS.store(clamped, Ordering::SeqCst);
    log::info!("Updated hotkey double press interval to {}ms", clamped);
}

/// Show the window and set focus
/// Before showing, restore onto the last-used monitor when available.
/// If that monitor is no longer present after hotplug changes, fall back to
/// the cursor monitor and then the primary monitor.
pub fn show_window_at_position(window: &tauri::WebviewWindow) {
    use crate::utils::monitor::{
        generate_monitor_key, get_logical_bounds, sort_monitors_by_position, WINDOW_BOTTOM_MARGIN,
    };

    // Calculate and set position before showing
    if let Ok(monitors) = window.app_handle().available_monitors() {
        let sorted = sort_monitors_by_position(monitors.iter());
        let resolved_monitor =
            crate::commands::window::resolve_last_used_monitor(window.app_handle(), &sorted);

        if let Some((monitor_index, monitor)) = resolved_monitor {
            let mon_size = monitor.size();
            let scale = monitor.scale_factor();
            let bounds = get_logical_bounds(monitor);
            let monitor_key = generate_monitor_key(mon_size.width, mon_size.height, scale);
            let current_logical_size = get_current_logical_window_size(window);
            let saved_width =
                window
                    .app_handle()
                    .try_state::<crate::AppState>()
                    .and_then(|state| {
                        tauri::async_runtime::block_on(async {
                            match state.db.get_monitor_window_width(&monitor_key).await {
                                Ok(width) => width,
                                Err(err) => {
                                    log::warn!(
                                        "Failed to load saved width for monitor {}: {}",
                                        monitor_key,
                                        err
                                    );
                                    None
                                }
                            }
                        })
                    });

            let (win_width, win_height) =
                resolve_restored_window_size(bounds.width, current_logical_size, saved_width);

            let x = bounds.x + (bounds.width - win_width) / 2;
            let y = bounds.y + bounds.height - win_height - WINDOW_BOTTOM_MARGIN;

            if let Err(err) = window.set_size(tauri::Size::Logical(tauri::LogicalSize {
                width: win_width as f64,
                height: win_height as f64,
            })) {
                log::warn!("Failed to set window size before showing: {}", err);
            }
            if let Err(err) =
                window.set_position(tauri::Position::Logical(tauri::LogicalPosition {
                    x: x as f64,
                    y: y as f64,
                }))
            {
                log::warn!("Failed to set window position before showing: {}", err);
            }

            log::info!(
                "Window positioned at ({}, {}), size {}x{} before showing (monitor_index={}, monitor_key={}, saved_width={:?}, current_size={:?})",
                x,
                y,
                win_width,
                win_height,
                monitor_index,
                monitor_key,
                saved_width,
                current_logical_size
            );
        }
    }

    // A miniaturized macOS window cannot take focus until it is restored.
    if let Err(err) = window.unminimize() {
        log::warn!("Failed to restore window: {}", err);
    }
    if let Err(err) = window.show() {
        log::warn!("Failed to show window: {}", err);
    }
    if let Err(err) = window.set_focus() {
        log::warn!("Failed to focus window: {}", err);
    }

    log::info!("Window shown and focused");
}

#[cfg(test)]
mod tests {
    use super::resolve_restored_window_size;

    #[test]
    fn resolve_restored_window_size_prefers_saved_width_and_preserves_height() {
        let size = resolve_restored_window_size(1512, Some((1209, 428)), Some(1344));
        assert_eq!(size, (1344, 428));
    }

    #[test]
    fn resolve_restored_window_size_falls_back_to_adaptive_defaults() {
        let size = resolve_restored_window_size(1512, None, None);
        assert_eq!(size, (1209, 280));
    }

    #[test]
    fn resolve_restored_window_size_clamps_height_bounds() {
        assert_eq!(
            resolve_restored_window_size(1920, Some((1400, 12)), None),
            (1344, 48)
        );
        assert_eq!(
            resolve_restored_window_size(1920, Some((1400, 999)), None),
            (1344, 760)
        );
    }
}

#[derive(Clone, serde::Serialize)]
pub struct DoubleCopyPayload {
    pub text: String,
    pub timestamp: String,
}

#[derive(Clone, serde::Serialize)]
pub struct PolishPayload {
    pub text: String,
    pub timestamp: String,
}

#[derive(Clone, serde::Serialize)]
pub struct ShowHistoryPayload {
    pub timestamp: String,
}

// ============================================
// macOS Implementation using CGEventTap (raw FFI)
// ============================================

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use core_graphics::event::CGEventTapLocation;
    use std::ffi::c_void;
    use std::thread;
    use std::time::{SystemTime, UNIX_EPOCH};

    // Key codes on macOS
    const KEY_C: i64 = 8;
    const KEY_E: i64 = 14;
    const KEY_V: i64 = 9;

    // CGEventFlags
    const K_CG_EVENT_FLAG_MASK_COMMAND: u64 = 0x00100000;
    const K_CG_EVENT_FLAG_MASK_SHIFT: u64 = 0x00020000;
    const K_CG_EVENT_FLAG_MASK_OPTION: u64 = 0x00080000;

    // CGEventTap types
    type CGEventRef = *mut c_void;
    type CGEventTapProxy = *mut c_void;

    type CGEventTapCallBack = extern "C" fn(
        proxy: CGEventTapProxy,
        event_type: u32,
        event: CGEventRef,
        user_info: *mut c_void,
    ) -> CGEventRef;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventTapCreate(
            tap: u32,     // CGEventTapLocation
            place: u32,   // CGEventTapPlacement
            options: u32, // CGEventTapOptions
            events_of_interest: u64,
            callback: CGEventTapCallBack,
            user_info: *mut c_void,
        ) -> *mut c_void; // CFMachPortRef

        fn CGEventGetIntegerValueField(event: CGEventRef, field: u32) -> i64;
        fn CGEventGetFlags(event: CGEventRef) -> u64;
        fn CFMachPortCreateRunLoopSource(
            allocator: *const c_void,
            port: *mut c_void,
            order: i64,
        ) -> *mut c_void;
        fn CFRunLoopAddSource(run_loop: *mut c_void, source: *mut c_void, mode: *const c_void);
        fn CFRunLoopGetCurrent() -> *mut c_void;
        fn CFRunLoopRun();
        fn CFRunLoopStop(run_loop: *mut c_void);
        fn CGEventTapEnable(tap: *mut c_void, enable: bool);
        fn CGEventTapIsEnabled(tap: *mut c_void) -> bool;
    }

    // Event field constants
    const K_CG_KEYBOARD_EVENT_KEYCODE: u32 = 9;

    pub async fn start_event_tap(app_handle: AppHandle, interval_ms: u64) -> Result<(), String> {
        // Startup and a webview permission refresh can race. Both must wait
        // for the event tap itself, not just the creation of its thread.
        static START: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _guard = START.lock().await;
        if HOTKEY_ENABLED.load(Ordering::SeqCst) {
            return Ok(());
        }

        // Store app handle for callback use
        APP_HANDLE.get_or_init(|| app_handle);
        DOUBLE_PRESS_INTERVAL_MS.store(interval_ms, Ordering::SeqCst);
        let (ready, started) = tokio::sync::oneshot::channel();
        thread::spawn(move || run_event_tap(ready));
        started
            .await
            .map_err(|_| "Hotkey monitor failed to start".to_string())
    }

    pub fn stop_event_tap() {
        HOTKEY_ENABLED.store(false, Ordering::SeqCst);

        let tap_ptr = EVENT_TAP_PTR.swap(0, Ordering::SeqCst) as *mut c_void;
        if !tap_ptr.is_null() {
            unsafe {
                CGEventTapEnable(tap_ptr, false);
            }
        }

        let run_loop_ptr = EVENT_RUN_LOOP_PTR.swap(0, Ordering::SeqCst) as *mut c_void;
        if !run_loop_ptr.is_null() {
            unsafe {
                CFRunLoopStop(run_loop_ptr);
            }
        }
    }

    extern "C" fn event_callback(
        _proxy: CGEventTapProxy,
        event_type: u32,
        event: CGEventRef,
        _user_info: *mut c_void,
    ) -> CGEventRef {
        if !HOTKEY_ENABLED.load(Ordering::SeqCst) {
            return event;
        }

        // CGEventType::KeyDown is 10
        const CG_EVENT_KEY_DOWN: u32 = 10;

        if event_type != CG_EVENT_KEY_DOWN {
            return event;
        }

        unsafe {
            let keycode = CGEventGetIntegerValueField(event, K_CG_KEYBOARD_EVENT_KEYCODE);
            let flags = CGEventGetFlags(event);

            let is_cmd_pressed = (flags & K_CG_EVENT_FLAG_MASK_COMMAND) != 0;
            let is_shift_pressed = (flags & K_CG_EVENT_FLAG_MASK_SHIFT) != 0;
            let is_option_pressed = (flags & K_CG_EVENT_FLAG_MASK_OPTION) != 0;
            let is_c_key = keycode == KEY_C;
            let is_e_key = keycode == KEY_E;
            let is_v_key = keycode == KEY_V;

            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;

            let interval = DOUBLE_PRESS_INTERVAL_MS.load(Ordering::SeqCst);

            // Cmd+Option+V detected - show clipboard history
            if is_cmd_pressed && is_option_pressed && is_v_key {
                log::info!("Cmd+Option+V detected! Showing clipboard history");

                // Reset timers to prevent interference
                LAST_CMD_C_TIME.store(0, Ordering::SeqCst);
                LAST_CMD_E_TIME.store(0, Ordering::SeqCst);

                // Save the frontmost app before our popup steals focus
                crate::commands::clipboard::save_frontmost_app();

                thread::spawn(|| {
                    trigger_show_history();
                });

                return event;
            }

            // Cmd+C detected - check for double-press for Translation
            if is_cmd_pressed && !is_shift_pressed && is_c_key {
                let last_time = LAST_CMD_C_TIME.swap(now, Ordering::SeqCst);

                // Reset E timer to prevent cross-triggering
                LAST_CMD_E_TIME.store(0, Ordering::SeqCst);

                if last_time > 0 && (now - last_time) < interval {
                    log::info!("Double Cmd+C detected! Interval: {}ms", now - last_time);

                    // Reset the timer to prevent triple-press triggers
                    LAST_CMD_C_TIME.store(0, Ordering::SeqCst);

                    // Small delay to let the clipboard update from the copy action
                    // Save the frontmost app before our popup steals focus
                    crate::commands::clipboard::save_frontmost_app();
                    thread::spawn(|| {
                        thread::sleep(std::time::Duration::from_millis(100));
                        trigger_translation_or_history();
                    });
                }
            }

            // Cmd+E detected - check for double-press for Polish
            if is_cmd_pressed && !is_shift_pressed && is_e_key {
                let last_time = LAST_CMD_E_TIME.swap(now, Ordering::SeqCst);

                // Reset C timer to prevent cross-triggering
                LAST_CMD_C_TIME.store(0, Ordering::SeqCst);

                if last_time > 0 && (now - last_time) < interval {
                    log::info!("Double Cmd+E detected! Interval: {}ms", now - last_time);

                    // Reset the timer to prevent triple-press triggers
                    LAST_CMD_E_TIME.store(0, Ordering::SeqCst);

                    // Small delay then trigger polish
                    // Save the frontmost app before our popup steals focus
                    crate::commands::clipboard::save_frontmost_app();
                    thread::spawn(|| {
                        thread::sleep(std::time::Duration::from_millis(100));
                        trigger_polish();
                    });
                }
            }
        }

        event
    }

    fn run_event_tap(ready: tokio::sync::oneshot::Sender<()>) {
        unsafe {
            // CGEventMaskBit for KeyDown (10) = 1 << 10 = 1024
            let event_mask: u64 = 1 << 10;

            let tap = CGEventTapCreate(
                CGEventTapLocation::HID as u32,
                0, // kCGHeadInsertEventTap
                1, // kCGEventTapOptionListenOnly
                event_mask,
                event_callback,
                std::ptr::null_mut(),
            );

            if tap.is_null() {
                log::error!(
                    "Failed to create CGEventTap. Accessibility permission may be required."
                );
                HOTKEY_ENABLED.store(false, Ordering::SeqCst);
                return;
            }

            let source = CFMachPortCreateRunLoopSource(std::ptr::null(), tap, 0);
            if source.is_null() {
                log::error!("Failed to create run loop source");
                CGEventTapEnable(tap, false);
                HOTKEY_ENABLED.store(false, Ordering::SeqCst);
                return;
            }

            let run_loop = CFRunLoopGetCurrent();
            EVENT_TAP_PTR.store(tap as usize, Ordering::SeqCst);
            EVENT_RUN_LOOP_PTR.store(run_loop as usize, Ordering::SeqCst);

            // kCFRunLoopCommonModes
            #[link(name = "CoreFoundation", kind = "framework")]
            extern "C" {
                static kCFRunLoopCommonModes: *const c_void;
            }

            CFRunLoopAddSource(run_loop, source, kCFRunLoopCommonModes);
            CGEventTapEnable(tap, true);
            if CGEventTapIsEnabled(tap) {
                HOTKEY_ENABLED.store(true, Ordering::SeqCst);
                let _ = ready.send(());
                log::info!("CGEventTap is running");
                CFRunLoopRun();
            }

            EVENT_TAP_PTR.store(0, Ordering::SeqCst);
            EVENT_RUN_LOOP_PTR.store(0, Ordering::SeqCst);
            HOTKEY_ENABLED.store(false, Ordering::SeqCst);
            log::info!("CGEventTap stopped");
        }
    }

    fn trigger_translation_or_history() {
        if let Some(app_handle) = APP_HANDLE.get() {
            // Get clipboard text
            match get_clipboard_text() {
                Ok(text) if crate::protected_clips::label(&text).is_some() => {
                    let _ = app_handle.emit("show_history", ());
                    if let Some(window) = app_handle.get_webview_window("main") {
                        show_window_at_position(&window);
                    }
                }
                Ok(text) if !text.trim().is_empty() => {
                    let payload = DoubleCopyPayload {
                        text,
                        timestamp: chrono::Utc::now().to_rfc3339(),
                    };

                    if let Err(e) = app_handle.emit("double_copy_detected", payload) {
                        log::error!("Failed to emit double_copy_detected event: {}", e);
                    } else {
                        log::info!("Emitted double_copy_detected event");

                        // Show and focus the window at the configured position
                        if let Some(window) = app_handle.get_webview_window("main") {
                            show_window_at_position(&window);
                        }
                    }
                }
                Ok(_) => {
                    // Clipboard is empty - show history instead
                    log::info!("Clipboard is empty, showing history panel");
                    trigger_show_history();
                }
                Err(e) => {
                    log::error!("Failed to get clipboard text: {}", e);
                    // On error, also show history as fallback
                    trigger_show_history();
                }
            }
        }
    }

    fn trigger_show_history() {
        if let Some(app_handle) = APP_HANDLE.get() {
            if let Some(window) = app_handle.get_webview_window("main") {
                // A minimized window can still report itself as visible.
                if window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false) {
                    log::info!("Window is visible, hiding it (toggle)");
                    if let Err(err) = window.hide() {
                        log::warn!("Failed to hide window during toggle: {}", err);
                    } else {
                        let _ = app_handle.emit("history_hidden", ());
                    }
                    return;
                }
            }

            let payload = ShowHistoryPayload {
                timestamp: chrono::Utc::now().to_rfc3339(),
            };

            if let Err(e) = app_handle.emit("show_history", payload) {
                log::error!("Failed to emit show_history event: {}", e);
            } else {
                log::info!("Emitted show_history event");

                // Show and focus the window at the configured position
                if let Some(window) = app_handle.get_webview_window("main") {
                    show_window_at_position(&window);
                }
            }
        }
    }

    fn trigger_polish() {
        if let Some(app_handle) = APP_HANDLE.get() {
            // First, simulate Cmd+C to copy the selected text
            // since Cmd+E doesn't copy anything
            log::info!("trigger_polish: Simulating Cmd+C to copy selected text");
            if let Err(e) = simulate_copy() {
                log::error!("Failed to simulate copy: {}", e);
                return;
            }

            // Wait for clipboard to update (need more time for AppleScript + clipboard sync)
            thread::sleep(std::time::Duration::from_millis(200));

            // Get clipboard text
            match get_clipboard_text() {
                Ok(text) if crate::protected_clips::label(&text).is_some() => {
                    let _ = app_handle.emit("show_history", ());
                    if let Some(window) = app_handle.get_webview_window("main") {
                        show_window_at_position(&window);
                    }
                }
                Ok(text) if !text.trim().is_empty() => {
                    let payload = PolishPayload {
                        text,
                        timestamp: chrono::Utc::now().to_rfc3339(),
                    };

                    if let Err(e) = app_handle.emit("polish_detected", payload) {
                        log::error!("Failed to emit polish_detected event: {}", e);
                    } else {
                        log::info!("Emitted polish_detected event");

                        // Show and focus the window at the configured position
                        if let Some(window) = app_handle.get_webview_window("main") {
                            show_window_at_position(&window);
                        }
                    }
                }
                Ok(_) => {
                    log::info!("Clipboard is empty, skipping polish");
                }
                Err(e) => {
                    log::error!("Failed to get clipboard text: {}", e);
                }
            }
        }
    }

    /// Simulate Cmd+C to copy selected text to clipboard
    fn simulate_copy() -> Result<(), String> {
        use std::process::Command;

        // Use key code 8 (c key) with command down - more reliable than keystroke
        let script = r#"
            tell application "System Events"
                key code 8 using command down
            end tell
        "#;

        let output = Command::new("osascript")
            .arg("-e")
            .arg(script)
            .output()
            .map_err(|e| format!("Failed to execute osascript: {}", e))?;

        if output.status.success() {
            log::info!("Simulated Cmd+C (key code 8) successfully");
            Ok(())
        } else {
            let stderr = String::from_utf8_lossy(&output.stderr);
            Err(format!("osascript failed: {}", stderr))
        }
    }
}

#[cfg(target_os = "macos")]
fn get_clipboard_text() -> Result<String, String> {
    let count = crate::pasteboard::change_count();
    match crate::pasteboard::read(false)? {
        Some(crate::pasteboard::Clip::Text(text)) if count == crate::pasteboard::change_count() => {
            Ok(text)
        }
        _ => Ok(String::new()),
    }
}

#[cfg(not(target_os = "macos"))]
fn get_clipboard_text() -> Result<String, String> {
    Err("Clipboard not supported on this platform".to_string())
}

// ============================================
// HotkeyManager - Public API
// ============================================

pub struct HotkeyManager {
    app_handle: AppHandle,
    double_press_interval_ms: u64,
}

impl HotkeyManager {
    pub fn new(app_handle: AppHandle, interval_ms: u64) -> Self {
        Self {
            app_handle,
            double_press_interval_ms: if interval_ms > 0 {
                interval_ms
            } else {
                DEFAULT_DOUBLE_PRESS_INTERVAL_MS
            },
        }
    }

    #[cfg(target_os = "macos")]
    pub async fn start(&self) -> Result<(), String> {
        macos::start_event_tap(self.app_handle.clone(), self.double_press_interval_ms).await
    }

    #[cfg(not(target_os = "macos"))]
    pub async fn start(&self) -> Result<(), String> {
        log::warn!("Hotkey monitoring is only supported on macOS");
        Ok(())
    }
}

#[cfg(target_os = "macos")]
pub fn stop_hotkey_monitor() {
    macos::stop_event_tap();
}

#[cfg(not(target_os = "macos"))]
pub fn stop_hotkey_monitor() {
    HOTKEY_ENABLED.store(false, Ordering::SeqCst);
}

// ============================================
// Accessibility Permission Check
// ============================================

#[cfg(target_os = "macos")]
pub fn check_accessibility_permission() -> bool {
    use std::ffi::c_void;

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrustedWithOptions(options: *const c_void) -> bool;
    }

    unsafe {
        // Check without prompting
        AXIsProcessTrustedWithOptions(std::ptr::null())
    }
}

#[cfg(not(target_os = "macos"))]
pub fn check_accessibility_permission() -> bool {
    true
}
