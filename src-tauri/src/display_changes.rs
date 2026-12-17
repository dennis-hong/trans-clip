use core_graphics::{
    base::kCGErrorSuccess,
    display::{
        CGDirectDisplayID, CGDisplayChangeSummaryFlags, CGDisplayRegisterReconfigurationCallback,
        CGDisplayRemoveReconfigurationCallback,
    },
};
use std::{ffi::c_void, ptr, time::Duration};
use tauri::Emitter;
use tokio::sync::Notify;

static CHANGED: Notify = Notify::const_new();

extern "C" fn display_changed(_: CGDirectDisplayID, flags: u32, _: *const c_void) {
    // Never query displays or call into the webview from a Core Graphics callback.
    if flags & CGDisplayChangeSummaryFlags::kCGDisplayBeginConfigurationFlag.bits() == 0 {
        CHANGED.notify_one();
    }
}

pub fn start(app: tauri::AppHandle) {
    // SAFETY: The callback and notification live for the entire process. No context is borrowed.
    let result = unsafe { CGDisplayRegisterReconfigurationCallback(display_changed, ptr::null()) };
    if result != kCGErrorSuccess {
        log::warn!("Could not watch for display changes: {result}");
        return;
    }
    tauri::async_runtime::spawn(async move {
        loop {
            CHANGED.notified().await;
            // A dock can report several changes per screen while macOS rearranges the desktop.
            while tokio::time::timeout(Duration::from_millis(250), CHANGED.notified())
                .await
                .is_ok()
            {}
            if let Err(err) = app.emit_to("main", "monitors_changed", ()) {
                log::warn!("Failed to notify the drawer of display changes: {err}");
            }
        }
    });
}

pub fn stop() {
    // SAFETY: Match the callback and context registered in start.
    unsafe { CGDisplayRemoveReconfigurationCallback(display_changed, ptr::null()) };
}

#[cfg(test)]
mod tests {
    use super::{display_changed, CGDisplayChangeSummaryFlags as Flags, CHANGED};
    use futures_util::FutureExt;
    use std::ptr;

    #[test]
    fn signals_completed_display_changes_only() {
        display_changed(
            1,
            Flags::kCGDisplayBeginConfigurationFlag.bits(),
            ptr::null(),
        );
        assert!(CHANGED.notified().now_or_never().is_none());

        for flag in [
            Flags::kCGDisplayAddFlag,
            Flags::kCGDisplayMovedFlag,
            Flags::kCGDisplayRemoveFlag,
        ] {
            display_changed(2, flag.bits(), ptr::null());
            assert!(CHANGED.notified().now_or_never().is_some());
        }
    }
}
