import { useState, useEffect, useCallback, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { AccessibilityOnboarding } from "@/components/AccessibilityOnboarding";
import { useAccessibility } from "@/hooks/useAccessibility";
import { DrawerPanel } from "@/components/DrawerPanel";
import { TranslationPopup } from "@/components/TranslationPopup";
import { PolishPopup } from "@/components/PolishPopup";
import { useSettingsStore, useUpdateStore } from "@/store";
import type { DoubleCopyPayload, PolishPayload, ShowHistoryPayload } from "@/types";

type PopupMode = "none" | "hidden" | "translate" | "polish" | "history";

function isPopupTextMode(mode: PopupMode): mode is "translate" | "polish" {
  return mode === "translate" || mode === "polish";
}

function App() {
  const [popupMode, setPopupMode] = useState<PopupMode>("none");
  const [sourceText, setSourceText] = useState<string | null>(null);
  const access = useAccessibility(popupMode !== "none" && popupMode !== "hidden");
  const [openedFromHistory, setOpenedFromHistory] = useState(false);
  const [settingsPage, setSettingsPage] = useState<"ai" | "general">("ai");
  const [openSettingsSignal, setOpenSettingsSignal] = useState(0);
  const [savedMonitorIndex, setSavedMonitorIndex] = useState<number | null>(null);
  const [popupPreferredHeight, setPopupPreferredHeight] = useState<number | null>(null);
  const [isPopupAutoHeightEnabled, setIsPopupAutoHeightEnabled] = useState(true);
  const popupModeRef = useRef<PopupMode>("none");
  const popupAutoHeightEnabledRef = useRef(true);
  const previousPopupModeRef = useRef<PopupMode>("none");
  const programmaticResizeUntilRef = useRef(0);
  const lastProgrammaticPopupHeightRef = useRef<number | null>(null);
  const checkForUpdate = useUpdateStore((state) => state.checkForUpdate);

  const markProgrammaticPopupResize = useCallback((expectedHeight?: number) => {
    programmaticResizeUntilRef.current = Date.now() + 900;
    if (typeof expectedHeight === "number") {
      lastProgrammaticPopupHeightRef.current = expectedHeight;
    }
  }, []);

  const handlePreferredPopupHeightChange = useCallback((height: number) => {
    if (!Number.isFinite(height)) {
      return;
    }

    const roundedHeight = Math.round(height);
    setPopupPreferredHeight((previous) => {
      if (previous !== null && Math.abs(previous - roundedHeight) < 24) {
        return previous;
      }
      return roundedHeight;
    });
  }, []);

  const openSettingsFromMenu = useCallback((page: "ai" | "general" = "ai") => {
    setSettingsPage(page);
    setSourceText(null);
    setOpenedFromHistory(false);
    setPopupMode("history");
    setOpenSettingsSignal((prev) => prev + 1);
  }, []);

  useEffect(() => {
    if (access.onboarding !== false) return;
    void useUpdateStore.getState().initCurrentVersion();
    const store = useSettingsStore.getState();
    if (!store.settings && !store.isLoading) void store.fetchSettings();
  }, [access.onboarding]);

  // Check after setup, then keep a long-running menu bar session current.
  useEffect(() => {
    if (access.onboarding !== false) return;
    const first = setTimeout(() => {
      if (useUpdateStore.getState().phase === "idle") void checkForUpdate();
    }, 3000);
    const periodic = setInterval(() => void checkForUpdate(), 6 * 60 * 60 * 1000);
    return () => { clearTimeout(first); clearInterval(periodic); };
  }, [checkForUpdate, access.onboarding]);

  // Note: Keyboard shortcuts for monitor switching are handled in DrawerPanel.tsx
  // to avoid duplicate calls and to update the currentMonitor state

  // Listen for double copy events (Cmd+CC for translation)
  useEffect(() => {
    const unlisten = listen<DoubleCopyPayload>("double_copy_detected", (event) => {
      const { text } = event.payload;
      if (text && text.trim()) {
        setSourceText(text);
        setOpenedFromHistory(false);
        setPopupMode("translate");
      }
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  // Listen for polish events (Cmd+EE for polishing)
  useEffect(() => {
    const unlisten = listen<PolishPayload>("polish_detected", (event) => {
      const { text } = event.payload;
      if (text && text.trim()) {
        setSourceText(text);
        setOpenedFromHistory(false);
        setPopupMode("polish");
      }
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  // Listen for show_history events (Cmd+Option+V or tray click)
  useEffect(() => {
    const unlisten = listen<ShowHistoryPayload>("show_history", () => {
      setOpenSettingsSignal(0);
      setPopupMode("history");
      setSourceText(null);
    });
    const unlistenHidden = listen("history_hidden", () => setPopupMode("hidden"));
    // Dock reopen can arrive without focus, and restoring a minimized window
    // can focus the webview without a Dock reopen. Preserve any active view.
    const restoreHiddenDrawer = () => {
      setPopupMode((mode) => mode === "hidden" ? "history" : mode);
    };
    const unlistenReopen = listen("main_window_reopened", restoreHiddenDrawer);
    window.addEventListener("focus", restoreHiddenDrawer);
    return () => {
      window.removeEventListener("focus", restoreHiddenDrawer);
      unlisten.then((fn) => fn());
      unlistenHidden.then((fn) => fn());
      unlistenReopen.then((fn) => fn());
    };
  }, []);

  // Listen for open_settings events from menu
  useEffect(() => {
    const unlisten = listen("open_settings", () => {
      openSettingsFromMenu();
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, [openSettingsFromMenu]);

  // Listen for manual update check events from menu
  useEffect(() => {
    const unlisten = listen("check_for_updates", () => {
      openSettingsFromMenu("general");
      void checkForUpdate(true).catch((err) => {
        console.error("Failed to check updates from menu:", err);
      });
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, [checkForUpdate, openSettingsFromMenu]);

  useEffect(() => {
    // Menu navigation owns the full-height window until the user leaves it.
    if (popupMode !== "history") setOpenSettingsSignal(0);
    popupModeRef.current = popupMode;
  }, [popupMode]);

  useEffect(() => {
    popupAutoHeightEnabledRef.current = isPopupAutoHeightEnabled;
  }, [isPopupAutoHeightEnabled]);

  // Reset popup auto-height session when entering/leaving translation or polish mode.
  useEffect(() => {
    const previousMode = previousPopupModeRef.current;
    const wasPopupMode = isPopupTextMode(previousMode);
    const isNowPopupMode = isPopupTextMode(popupMode);

    if (isNowPopupMode && !wasPopupMode) {
      setPopupPreferredHeight(null);
      setIsPopupAutoHeightEnabled(true);
      popupAutoHeightEnabledRef.current = true;
      lastProgrammaticPopupHeightRef.current = null;
    }

    if (!isNowPopupMode && wasPopupMode) {
      setPopupPreferredHeight(null);
      setIsPopupAutoHeightEnabled(true);
      popupAutoHeightEnabledRef.current = true;
      lastProgrammaticPopupHeightRef.current = null;
    }

    previousPopupModeRef.current = popupMode;
  }, [popupMode]);

  // Switch between base window modes.
  useEffect(() => {
    const updateWindowMode = async () => {
      if (isPopupTextMode(popupMode)) {
        try {
          markProgrammaticPopupResize(350);
          await invoke("set_drawer_mode", { mode: "popup" });
        } catch (err) {
          console.error("Failed to set popup mode:", err);
        }
      } else if (popupMode === "history" && !openSettingsSignal) {
        try {
          await invoke("set_drawer_mode", { mode: "expanded" });
        } catch (err) {
          console.error("Failed to set expanded mode:", err);
        }
      }
    };
    updateWindowMode();
  }, [popupMode, openSettingsSignal, markProgrammaticPopupResize]);

  // Apply adaptive popup height while auto-height is enabled.
  useEffect(() => {
    if (!isPopupTextMode(popupMode)) {
      return;
    }
    if (!isPopupAutoHeightEnabled) {
      return;
    }
    if (popupPreferredHeight === null) {
      return;
    }

    const applyPreferredPopupHeight = async () => {
      try {
        markProgrammaticPopupResize(popupPreferredHeight);
        await invoke("set_drawer_mode", {
          mode: "popup",
          preferredHeight: popupPreferredHeight,
        });
      } catch (err) {
        console.error("Failed to apply adaptive popup height:", err);
      }
    };

    applyPreferredPopupHeight();
  }, [
    popupMode,
    isPopupAutoHeightEnabled,
    popupPreferredHeight,
    markProgrammaticPopupResize,
  ]);

  // If user manually resizes popup height, pause auto-height for this popup session.
  useEffect(() => {
    const appWindow = getCurrentWindow();

    const unlisten = appWindow.onResized(async (event) => {
      if (!isPopupTextMode(popupModeRef.current)) {
        return;
      }
      if (!popupAutoHeightEnabledRef.current) {
        return;
      }

      try {
        const now = Date.now();
        const scaleFactor = await appWindow.scaleFactor();
        const logicalHeight = Math.round(event.payload.height / scaleFactor);
        const lastProgrammaticHeight = lastProgrammaticPopupHeightRef.current;

        if (typeof lastProgrammaticHeight === "number") {
          const heightDiff = Math.abs(logicalHeight - lastProgrammaticHeight);
          if (heightDiff < 24) {
            return;
          }
          if (now < programmaticResizeUntilRef.current && heightDiff < 80) {
            return;
          }
        } else if (now < programmaticResizeUntilRef.current) {
          return;
        }

        popupAutoHeightEnabledRef.current = false;
        setIsPopupAutoHeightEnabled(false);
      } catch (err) {
        console.error("Failed to detect popup manual resize:", err);
      }
    });

    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  // Hide window completely (stealth mode)
  const hideWindow = useCallback(async () => {
    try {
      const window = getCurrentWindow();
      await window.hide();
    } catch (err) {
      console.error("Failed to hide window:", err);
    }
  }, []);

  const handleClosePopup = useCallback(async () => {
    setSourceText(null);
    
    // If opened from history, go back to history instead of hiding
    if (openedFromHistory) {
      setOpenedFromHistory(false);
      setPopupMode("history");
    } else {
      setPopupMode("hidden");
      // Hide window instead of staying visible (stealth mode)
      await hideWindow();
    }
  }, [hideWindow, openedFromHistory]);

  // Handle closing history panel
  const handleCloseHistory = useCallback(async () => {
    setPopupMode("hidden");
    await hideWindow();
  }, [hideWindow]);

  // Handle translate from history
  const handleTranslateFromHistory = useCallback((text: string) => {
    setSourceText(text);
    setOpenedFromHistory(true);
    setPopupMode("translate");
  }, []);

  // Handle polish from history
  const handlePolishFromHistory = useCallback((text: string) => {
    setSourceText(text);
    setOpenedFromHistory(true);
    setPopupMode("polish");
  }, []);

  // Handle translate from polish popup
  const handleTranslateFromPolish = useCallback((text: string) => {
    setSourceText(text);
    setOpenedFromHistory(false);
    setPopupMode("translate");
  }, []);

  // Show translation/polish popup if active
  if (popupMode === "translate" && sourceText) {
    return (
      <div className="h-screen w-full overflow-hidden bg-transparent">
        <TranslationPopup
          sourceText={sourceText}
          fromHistory={openedFromHistory}
          onClose={handleClosePopup}
          onPreferredHeightChange={handlePreferredPopupHeightChange}
        />
      </div>
    );
  }

  if (popupMode === "polish" && sourceText) {
    return (
      <div className="h-screen w-full overflow-hidden bg-transparent">
        <div className="panel">
          <PolishPopup
            sourceText={sourceText}
            onClose={handleClosePopup}
            onTranslate={handleTranslateFromPolish}
            onPreferredHeightChange={handlePreferredPopupHeightChange}
          />
        </div>
      </div>
    );
  }

  if (access.onboarding === null) return null;
  if (access.onboarding) return <AccessibilityOnboarding access={access} />;

  // History and the hidden drawer share the same view.
  return (
    <div className="h-screen w-full overflow-hidden bg-transparent">
      <DrawerPanel
        active={popupMode !== "hidden"}
        access={access}
        onClose={handleCloseHistory}
        isStealthMode={true}
        onTranslate={handleTranslateFromHistory}
        onPolish={handlePolishFromHistory}
        openSettingsSignal={openSettingsSignal}
        settingsPage={settingsPage}
        savedMonitorIndex={savedMonitorIndex}
        onMonitorChange={setSavedMonitorIndex}
      />
    </div>
  );
}

export default App;
