import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { relaunch } from "@tauri-apps/plugin-process";
import type { PermissionStatus } from "@/types";

const DEFERRED_KEY = "transclip.accessibility.deferred";
const PANE_NAMES = {
  accessibility: "손쉬운 사용",
  deviceControl: "기기 제어 및 데이터 접근",
  appPicker: "시스템 및 앱 보호 무시",
};

// Storage may be disabled or full. It must never prevent the app from opening.
function shouldOfferSetup(granted: boolean) {
  try {
    if (granted) localStorage.removeItem(DEFERRED_KEY);
    return !granted && !localStorage.getItem(DEFERRED_KEY);
  } catch {
    return !granted;
  }
}

export function useAccessibility(hasActiveView: boolean) {
  const [permission, setPermission] = useState<PermissionStatus | null>(null);
  const [onboarding, setOnboarding] = useState<boolean | null>(null);
  const [restartRequired, setRestartRequired] = useState(false);
  const [error, setError] = useState("");
  const [opening, setOpening] = useState(false);
  const request = useRef<symbol | null>(null);
  const monitoring = useRef(false);
  const startupWindow = useRef<boolean | null>(null);

  const refresh = useCallback(async () => {
    const current = Symbol();
    request.current = current;
    let status: PermissionStatus;
    try {
      status = await invoke<PermissionStatus>("check_accessibility_permission");
    } catch (err) {
      if (current !== request.current) return;
      console.error("Failed to check accessibility permission:", err);
      setError("권한을 확인하지 못했습니다. 다시 확인해 주세요.");
      setOnboarding((previous) => previous ?? false);
      return;
    }
    if (current !== request.current) return;
    setError("");
    const needsSetup = shouldOfferSetup(status.granted);
    if (status.granted) {
      if (!monitoring.current) {
        try {
          const started = await invoke<boolean>("start_hotkey_monitor");
          if (current !== request.current) return;
          monitoring.current = started;
        } catch (err) {
          if (current !== request.current) return;
          console.error("Failed to start hotkey monitor:", err);
        }
      }
    } else {
      monitoring.current = false;
    }
    setRestartRequired(status.granted && !monitoring.current);
    setPermission(status);
    setOnboarding((previous) => previous ?? needsSetup);
  }, []);

  useEffect(() => {
    void refresh();
    // macOS can restore the webview without making TransClip the active app.
    const onVisibilityChange = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", refresh);
    return () => {
      request.current = null;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", refresh);
    };
  }, [refresh]);

  useEffect(() => {
    // A tray action or a shortcut takes precedence over initial positioning.
    // Do not reopen the window when the user later closes that view.
    if (hasActiveView) {
      startupWindow.current = false;
      setOnboarding(false);
      return;
    }
    if (onboarding === null || startupWindow.current === onboarding) return;
    startupWindow.current = onboarding;
    void invoke("show_startup_window", { onboarding }).catch((err) => {
      console.error("Failed to position TransClip:", err);
      void getCurrentWindow().show();
    });
  }, [hasActiveView, onboarding]);

  const dismiss = useCallback(() => {
    if (!permission?.granted) {
      try {
        localStorage.setItem(DEFERRED_KEY, "1");
      } catch (err) {
        console.warn("Could not save permission deferral:", err);
      }
    }
    setError("");
    setOnboarding(false);
  }, [permission?.granted]);

  const open = async () => {
    setOpening(true);
    setError("");
    try {
      await invoke("open_accessibility_settings");
    } catch (err) {
      console.error("Failed to open accessibility guide:", err);
      setError("시스템 설정을 열 수 없습니다. 개인정보 보호 및 보안에서 권한을 허용해 주세요.");
    } finally {
      setOpening(false);
    }
  };

  const restart = async () => {
    try {
      await relaunch();
    } catch (err) {
      console.error("Failed to relaunch TransClip:", err);
      setError("TransClip을 종료한 뒤 다시 열어 주세요.");
    }
  };

  return {
    granted: permission?.granted,
    paneName: PANE_NAMES[permission?.pane ?? "accessibility"],
    usesPicker: permission?.pane === "appPicker",
    onboarding, restartRequired, opening, error, refresh, dismiss, open, restart,
  };
}

export type AccessibilityControls = ReturnType<typeof useAccessibility>;
