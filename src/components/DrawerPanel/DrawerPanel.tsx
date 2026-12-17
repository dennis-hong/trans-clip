import { useEffect, useLayoutEffect, useState, useCallback, useRef, useMemo } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { Event as TauriEvent } from "@tauri-apps/api/event";
import { useClipboardStore } from "@/store";
import { useWindowDrag } from "@/hooks/useWindowDrag";
import { useImageSettings } from "@/hooks/useImageSettings";
import "./ImageClips.css";
import { ImageClipCard, ImagePreview } from "./ImageClipCard";
import { PostItCard, POSTIT_CARD_WIDTH } from "./PostItCard";
import { CreatePostItCard } from "./CreatePostItCard";
import { ShortcutsPopover } from "./ShortcutsPopover";
import {
  Button,
  Icon,
  IconButton,
  Segmented,
  Select,
  Spinner,
  Toast,
} from "@/components/common";
import type { AccessibilityControls } from "@/hooks/useAccessibility";
import { UpdateBadge, UpgradeNotice } from "@/components/Settings/UpdatePanel";
import { SettingsPanel } from "@/components/Settings/SettingsPanel";
import { GlossaryList } from "@/components/GlossaryManager/GlossaryList";
import type { ClipboardItem, ClipboardChangedPayload, TextClip, ClipFilter } from "@/types";

const appIcon = new URL("../../../src-tauri/icons/128x128@2x.png", import.meta.url).href;
const filters: { value: ClipFilter; label: string }[] = [
  { value: "all", label: "전체" },
  { value: "text", label: "텍스트" },
  { value: "image", label: "이미지" },
];

function ImageCapturePrompt({ empty }: { empty: boolean }) {
  const { settings, update, busy, error, reload } = useImageSettings();
  if (!settings && !error) return <Spinner size={16} />;
  if (settings?.enabled && !empty) return null;
  return (
    <div className={`flex shrink-0 flex-col items-center justify-center gap-2 text-center text-body text-label-2 ${empty ? "flex-1" : "w-[204px]"}`}>
      {error && <span role="alert">{error}</span>}
      {!settings ? <Button onClick={reload}>다시 시도</Button> : settings.enabled ? (
        <><span>복사한 이미지가 여기에 표시됩니다.</span><span className="text-sub">⌃⇧⌘4로 화면 일부를 복사해 보세요.</span></>
      ) : (
        <>
          <span className="reading">복사한 이미지와 스크린샷을 이 Mac에 저장할까요?</span>
          <Button variant="primary" loading={busy} onClick={() => void update(true)}>이미지 기록 켜기</Button>
        </>
      )}
    </div>
  );
}

interface MonitorInfo {
  name: string | null;
  positionX: number;
  positionY: number;
  width: number;
  height: number;
  scaleFactor: number;
  isPrimary: boolean;
}

type DrawerView = "history" | "settings" | "glossary";
type DrawerMode = "collapsed" | "expanded" | "full";

/** Gap between notes in the history strip (px). */
const CARD_GAP = 12;

/** True when keystrokes are going into a form control (search box, select, …). */
function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  return (
    target.isContentEditable ||
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT"
  );
}

interface DrawerPanelProps {
  active?: boolean;
  access?: AccessibilityControls;
  onClose?: () => void;
  isStealthMode?: boolean;
  onTranslate?: (text: string) => void;
  onPolish?: (text: string) => void;
  openSettingsSignal?: number;
  settingsPage?: "ai" | "general";
}

export function DrawerPanel({
  active = true,
  access,
  onClose,
  isStealthMode,
  onTranslate,
  onPolish,
  openSettingsSignal,
  settingsPage = "ai",
}: DrawerPanelProps) {
  const [initialPage, setInitialPage] = useState<"ai" | "general">("ai");
  const [currentView, setCurrentView] = useState<DrawerView>("history");
  const [drawerMode, setDrawerMode] = useState<DrawerMode>("expanded");
  const [toast, setToast] = useState<{ message: string; type: "success" | "error" } | null>(null);
  const [monitors, setMonitors] = useState<MonitorInfo[]>([]);
  const [toolbarSlot, setToolbarSlot] = useState<HTMLDivElement | null>(null);
  const [currentMonitor, setMonitorIndex] = useState(0);
  const monitorMove = useRef(0);
  const setCurrentMonitor = useCallback((index: number) => {
    monitorMove.current++;
    setMonitorIndex(index);
  }, []);
  const { handleDragStart } = useWindowDrag({
    onDragEnd: async () => {
      try {
        const currentIdx = await invoke<number>("get_current_monitor_index");
        setCurrentMonitor(currentIdx);
        const win = getCurrentWindow();
        const size = await win.outerSize();
        const scaleFactor = await win.scaleFactor();
        lastSavedWidthRef.current = Math.round(size.width / scaleFactor);
      } catch (err) {
        console.error("Failed to update monitor after drag:", err);
      }
    },
  });
  const scrollRef = useRef<HTMLDivElement>(null);
  const nextPageRef = useRef<{ query: string; offset: number } | null>(null);
  const lastSavedWidthRef = useRef<number>(0);
  const resizeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingTimeoutsRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());

  const scheduleTimeout = useCallback((callback: () => void | Promise<void>, delayMs: number) => {
    const timeoutId = setTimeout(() => {
      pendingTimeoutsRef.current.delete(timeoutId);
      void callback();
    }, delayMs);
    pendingTimeoutsRef.current.add(timeoutId);
    return timeoutId;
  }, []);

  const clearPendingTimeouts = useCallback(() => {
    pendingTimeoutsRef.current.forEach((timeoutId) => clearTimeout(timeoutId));
    pendingTimeoutsRef.current.clear();
  }, []);

  const {
    items, total, hasMore, isLoading, filter, historyError, historyQuery: searchQuery,
    fetchHistory, refreshHistory, loadMoreHistory, deleteItem, togglePin,
  } = useClipboardStore();

  const [savingId, setSavingId] = useState<string | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const preview = items.find((item) => item.id === previewId);
  const changeFilter = (value: ClipFilter) => {
    if (scrollRef.current) scrollRef.current.scrollLeft = 0;
    nextPageRef.current = null;
    void fetchHistory({ filter: value, searchQuery: searchQuery || undefined });
  };

  const checkNotice = useCallback(() => {
    void invoke<string | null>("take_capture_notice").then((message) => {
      if (message) setToast({ type: "error", message });
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!active) return;
    let latestRequest = 0;
    const refresh = async () => {
      const request = ++latestRequest;
      const move = monitorMove.current;
      try {
        const result = await invoke<MonitorInfo[]>("get_monitors");
        if (request !== latestRequest) return;
        setMonitors(result);
        // Keep a newer move, but always apply the latest list of buttons.
        if (move !== monitorMove.current) return;
        // The laptop can get a new number even when its old index is still valid.
        const index = result.length > 1 ? await invoke<number>("get_current_monitor_index") : 0;
        if (request === latestRequest && move === monitorMove.current) {
          setMonitorIndex(index < result.length ? index : 0);
        }
      } catch (err) {
        console.error("Failed to get monitors:", err);
      }
    };
    const unlisten = listen("monitors_changed", refresh);
    window.addEventListener("focus", refresh);
    void refresh();
    return () => {
      latestRequest++;
      window.removeEventListener("focus", refresh);
      unlisten.then((fn) => fn());
    };
  }, [active]);

  // Cards and number shortcuts always use the same ordering.
  const sortedItems = useMemo(() => [
    ...items.filter((item) => item.isPinned),
    ...items.filter((item) => !item.isPinned),
  ], [items]);

  const handleLoadMore = () => {
    if (isLoading || !hasMore) return;
    nextPageRef.current = { query: searchQuery, offset: items.length };
    void loadMoreHistory();
  };

  useLayoutEffect(() => {
    const page = nextPageRef.current;
    if (!page || isLoading) return;
    nextPageRef.current = null;
    if (page.query !== searchQuery || historyError || items.length <= page.offset) return;
    // Make the new cards reachable without scrolling through the preceding 50.
    const firstNew = scrollRef.current?.querySelectorAll<HTMLButtonElement>("[data-history-card]")[page.offset];
    firstNew?.scrollIntoView?.({ block: "nearest", inline: "start" });
    firstNew?.focus({ preventScroll: true });
  }, [items, isLoading, historyError, searchQuery]);

  // Enter the loading state before painting a provisional count of zero.
  useLayoutEffect(() => {
    if (active) {
      void fetchHistory({ filter: "all" });
    } else {
      setPreviewId(null);
      setCurrentView("history");
      setToast(null);
    }
  }, [active, fetchHistory]);

  useEffect(() => {
    // Initialize lastSavedWidth with current window width
    const initWidth = async () => {
      try {
        const window = getCurrentWindow();
        const size = await window.outerSize();
        const scaleFactor = await window.scaleFactor();
        lastSavedWidthRef.current = Math.round(size.width / scaleFactor);
      } catch (err) {
        console.error("Failed to get initial window size:", err);
      }
    };
    initWidth();
  }, []);

  useEffect(() => {
    return () => {
      clearPendingTimeouts();
    };
  }, [clearPendingTimeouts]);

  useEffect(() => {
    if (access?.error) setToast({ message: access.error, type: "error" });
  }, [access?.error]);

  // Listen for postit_saved event from editor window
  useEffect(() => {
    const unlisten = listen<{ mode: string; itemId?: string }>("postit_saved", async (event) => {
      // Refresh history when a postit is saved
      await refreshHistory();
      const message = event.payload.mode === "edit" ? "수정되었습니다" : "메모가 생성되었습니다";
      setToast({ message, type: "success" });
    });

    return () => {
      unlisten.then((fn) => fn());
    };
  }, [refreshHistory]);

  // Listen for window resize events and save the width when user manually resizes
  useEffect(() => {
    const appWindow = getCurrentWindow();

    const handleResize = async (event: TauriEvent<{ width: number; height: number }>) => {
      // Clear any pending save timeout
      if (resizeTimeoutRef.current) {
        clearTimeout(resizeTimeoutRef.current);
      }

      // Get scale factor to convert to logical width
      const scaleFactor = await appWindow.scaleFactor();
      const logicalWidth = Math.round(event.payload.width / scaleFactor);

      // Only save if width changed significantly (more than 10px) and not from our own programmatic changes
      const widthDiff = Math.abs(logicalWidth - lastSavedWidthRef.current);
      if (widthDiff > 10) {
        // Debounce save to avoid saving during continuous resize
        resizeTimeoutRef.current = setTimeout(async () => {
          try {
            await invoke("save_window_width_for_monitor", { width: logicalWidth });
            lastSavedWidthRef.current = logicalWidth;
          } catch (err) {
            console.error("Failed to save window width:", err);
          }
        }, 500); // Wait 500ms after resize stops
      }
    };

    const unlisten = appWindow.onResized(handleResize);

    return () => {
      if (resizeTimeoutRef.current) {
        clearTimeout(resizeTimeoutRef.current);
      }
      unlisten.then((fn) => fn());
    };
  }, []);

  // Listen for clipboard changes (debounced to avoid redundant fetches)
  const clipboardDebounceRef = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => {
    if (!active) return;
    checkNotice();
    const unlisten = listen<ClipboardChangedPayload>("clipboard_changed", () => {
      clearTimeout(clipboardDebounceRef.current);
      clipboardDebounceRef.current = setTimeout(() => { checkNotice(); void refreshHistory(); }, 100);
    });
    return () => {
      clearTimeout(clipboardDebounceRef.current);
      unlisten.then((fn) => fn());
    };
  }, [active, checkNotice, refreshHistory]);

  // Handler for creating new post-it (defined before keyboard shortcuts useEffect)
  const handleCreateNewItem = useCallback(async () => {
    try {
      await invoke("open_postit_editor", {
        mode: "create",
      });
    } catch (err) {
      console.error("Failed to open editor:", err);
      setToast({ message: "편집기를 열 수 없습니다", type: "error" });
    }
  }, []);

  const handleSaveImage = async (id: string) => {
    if (savingId !== null) return;
    setSavingId(id);
    setToast(null);
    try {
      const saved = await invoke<boolean>("save_clip_image", { id });
      if (saved) setToast({ type: "success", message: "PNG 파일로 저장했습니다." });
    } catch (error) {
      setToast({ type: "error", message: typeof error === "string" ? error : "이미지를 저장하지 못했습니다." });
    } finally {
      setSavingId(null);
    }
  };

  const handleCopy = useCallback(async (item: ClipboardItem) => {
    try {
      if (item.kind === "image") await invoke("copy_clip_image", { id: item.id, paste: false });
      else if (item.protected) await invoke("copy_protected_clip", { id: item.id, paste: false });
      else await invoke("set_clipboard", { text: item.content });
      setToast({ message: "클립보드에 복사됨!", type: "success" });
      // In stealth mode, close after copying
      if (isStealthMode && onClose) {
        scheduleTimeout(() => onClose(), 300);
      }
    } catch (err) {
      console.error("Failed to copy:", err);
      setToast({ message: typeof err === "string" ? err : "복사 실패", type: "error" });
    }
  }, [isStealthMode, onClose, scheduleTimeout]);

  // Keyboard shortcuts for monitor switching (Alt+1, Alt+2, Alt+3)
  // and quick selection (number keys 1-9) and ESC to close
  useEffect(() => {
    if (!active) return;
    const handleKeyDown = async (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || document.querySelector('[aria-modal="true"]')) return;
      // ESC key - close the panel (in stealth mode)
      if (e.key === "Escape" && isStealthMode && onClose) {
        e.preventDefault();
        if (!e.repeat) onClose();
        return;
      }

      // Cmd+N - create new post-it (only in history view)
      if (e.key === "n" && e.metaKey && !e.altKey && !e.ctrlKey && !e.shiftKey && currentView === "history") {
        e.preventDefault();
        handleCreateNewItem();
        return;
      }

      // Alt/Option + number keys (1, 2, 3) - monitor switching
      // Use e.code instead of e.key because Option+number produces special characters on macOS
      if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
        let monitorIndex = -1;

        // Map key codes to monitor indices
        if (e.code === "Digit1" || e.code === "Numpad1") monitorIndex = 0;
        else if (e.code === "Digit2" || e.code === "Numpad2") monitorIndex = 1;
        else if (e.code === "Digit3" || e.code === "Numpad3") monitorIndex = 2;
        else if (e.code === "Digit4" || e.code === "Numpad4") monitorIndex = 3;
        else if (e.code === "Digit5" || e.code === "Numpad5") monitorIndex = 4;

        if (monitorIndex >= 0 && monitorIndex < monitors.length) {
          e.preventDefault();
          try {
            await invoke("move_to_monitor", { monitorIndex, anchor: "bottom" });
            setCurrentMonitor(monitorIndex);

            // Update lastSavedWidthRef with the new window width after monitor change
            scheduleTimeout(async () => {
              try {
                const win = getCurrentWindow();
                const size = await win.outerSize();
                const scaleFactor = await win.scaleFactor();
                lastSavedWidthRef.current = Math.round(size.width / scaleFactor);
              } catch (err) {
                console.error("Failed to update lastSavedWidth:", err);
              }
            }, 100);
          } catch (err) {
            console.error(`Failed to move to monitor ${monitorIndex + 1}:`, err);
          }
        }
        return;
      }

      // History view keyboard shortcuts
      if (currentView === "history") {
        // While typing (e.g. in the search box) plain keys belong to the text field:
        // digits, Shift+digits ("!", "@", …) and the arrow keys must not fire shortcuts.
        // Ctrl/Cmd/Alt combinations stay available.
        if (isTypingTarget(e.target) && !e.metaKey && !e.ctrlKey && !e.altKey) {
          return;
        }

        // Arrow keys for scrolling (left/right) - no modifiers
        if (!e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            if (scrollRef.current) {
              const cards = Array.from(scrollRef.current.querySelectorAll<HTMLButtonElement>("[data-history-card]"));
              const current = cards.findIndex((card) => card === document.activeElement);
              const scrollAmount = POSTIT_CARD_WIDTH + CARD_GAP;
              const direction = e.key === "ArrowLeft" ? -1 : 1;
              const next = cards[current < 0 ? 0 : current + direction];
              if (next) next.focus({ preventScroll: true });
              if (next?.scrollIntoView) {
                next.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
                return;
              }
              scrollRef.current.scrollBy({
                left: scrollAmount * direction,
                behavior: "smooth",
              });
            }
            return;
          }
        }

        // Get item index from number key (use e.code for consistency)
        let itemIndex = -1;
        if (e.code === "Digit1" || e.code === "Numpad1") itemIndex = 0;
        else if (e.code === "Digit2" || e.code === "Numpad2") itemIndex = 1;
        else if (e.code === "Digit3" || e.code === "Numpad3") itemIndex = 2;
        else if (e.code === "Digit4" || e.code === "Numpad4") itemIndex = 3;
        else if (e.code === "Digit5" || e.code === "Numpad5") itemIndex = 4;
        else if (e.code === "Digit6" || e.code === "Numpad6") itemIndex = 5;
        else if (e.code === "Digit7" || e.code === "Numpad7") itemIndex = 6;
        else if (e.code === "Digit8" || e.code === "Numpad8") itemIndex = 7;
        else if (e.code === "Digit9" || e.code === "Numpad9") itemIndex = 8;

        if (itemIndex >= 0 && itemIndex < sortedItems.length) {
          const item = sortedItems[itemIndex];
          if (!item) return;

          if ((item.kind === "image" || item.protected) && (e.shiftKey || e.ctrlKey)) return;

          // Shift + number: Translate
          if (e.shiftKey && !e.metaKey && !e.ctrlKey && item.kind === "text" && onTranslate) {
            e.preventDefault();
            onTranslate(item.content);
            return;
          }

          // Ctrl + number: Polish (using Ctrl instead of Alt because Alt+number is for monitor switching)
          if (e.ctrlKey && !e.metaKey && !e.shiftKey && item.kind === "text" && onPolish) {
            e.preventDefault();
            onPolish(item.content);
            return;
          }

          // Number keys without modifiers: quick copy
          if (!e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
            e.preventDefault();
            void handleCopy(item);
          }
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [active, handleCopy, monitors.length, currentView, sortedItems, isStealthMode, onClose, onTranslate, onPolish, handleCreateNewItem, scheduleTimeout, setCurrentMonitor]);

  const updateDrawerMode = useCallback(async (mode: DrawerMode) => {
    setDrawerMode(mode);
    try {
      await invoke("set_drawer_mode", { mode });

      // Update lastSavedWidthRef after mode change (width might have changed)
      scheduleTimeout(async () => {
        try {
          const window = getCurrentWindow();
          const size = await window.outerSize();
          const scaleFactor = await window.scaleFactor();
          lastSavedWidthRef.current = Math.round(size.width / scaleFactor);
        } catch (err) {
          console.error("Failed to update lastSavedWidth:", err);
        }
      }, 100);
    } catch (err) {
      console.error("Failed to set drawer mode:", err);
    }
  }, [scheduleTimeout]);

  const handlePaste = useCallback(async (item: ClipboardItem) => {
    try {
      if (item.kind === "image" || item.protected) {
        // Rust hides and notifies the drawer before the webview can suspend.
        await invoke(item.kind === "image" ? "copy_clip_image" : "copy_protected_clip", { id: item.id, paste: true });
        return;
      }
      const response = await invoke<{ success: boolean; error?: { message?: string } }>("paste_text", {
        text: item.content,
      });
      if (response.success) {
        setToast({ message: "붙여넣기 완료!", type: "success" });
        // In stealth mode, close after pasting
        if (isStealthMode && onClose) {
          scheduleTimeout(() => onClose(), 100);
        }
      } else {
        setToast({
          message: response.error?.message ?? "붙여넣기 실패",
          type: "error",
        });
      }
    } catch (err) {
      if (item.kind === "text") console.error("Failed to paste:", err);
      setToast({ message: typeof err === "string" ? err : "붙여넣기 실패", type: "error" });
    }
  }, [isStealthMode, onClose, scheduleTimeout]);

  const handleDelete = useCallback(
    async (id: string) => {
      await deleteItem(id);
    },
    [deleteItem]
  );

  const handleTogglePin = useCallback(
    async (id: string) => {
      await togglePin(id);
    },
    [togglePin]
  );

  const handleTranslateItem = useCallback((item: TextClip) => {
    if (onTranslate) {
      onTranslate(item.content);
    }
  }, [onTranslate]);

  const handlePolishItem = useCallback((item: TextClip) => {
    if (onPolish) {
      onPolish(item.content);
    }
  }, [onPolish]);

  const handleEditItem = useCallback(async (item: ClipboardItem) => {
    try {
      await invoke("open_postit_editor", {
        mode: "edit",
        itemId: item.id,
      });
    } catch (err) {
      console.error("Failed to open editor:", err);
      setToast({ message: "편집기를 열 수 없습니다", type: "error" });
    }
  }, []);

  const handleMoveToMonitor = async (index: number) => {
    try {
      await invoke("move_to_monitor", { monitorIndex: index, anchor: "bottom" });
      setCurrentMonitor(index);

      // Update lastSavedWidthRef with the new window width after monitor change
      scheduleTimeout(async () => {
        try {
          const window = getCurrentWindow();
          const size = await window.outerSize();
          const scaleFactor = await window.scaleFactor();
          lastSavedWidthRef.current = Math.round(size.width / scaleFactor);
        } catch (err) {
          console.error("Failed to update lastSavedWidth:", err);
        }
      }, 100);
    } catch (err) {
      console.error("Failed to move window:", err);
    }
  };

  const handleToggleCollapse = async () => {
    if (drawerMode === "collapsed") {
      await updateDrawerMode("expanded");
    } else {
      await updateDrawerMode("collapsed");
    }
  };

  const handleOpenSettings = useCallback(async (page: "ai" | "general" = "ai") => {
    setInitialPage(page);
    setPreviewId(null);
    setCurrentView("settings");
    await updateDrawerMode("full");
  }, [updateDrawerMode]);

  const handleOpenGlossary = async () => {
    setCurrentView("glossary");
    await updateDrawerMode("full");
  };

  const handleBackToHistory = async () => {
    setCurrentView("history");
    await updateDrawerMode("expanded");
  };

  // Open settings when requested by App-level menu events.
  useEffect(() => {
    if (!openSettingsSignal) {
      return;
    }

    void handleOpenSettings(settingsPage);
  }, [openSettingsSignal, settingsPage, handleOpenSettings]);


  // Horizontal scroll with mouse wheel
  const handleWheel = (e: React.WheelEvent) => {
    if (scrollRef.current) {
      scrollRef.current.scrollLeft += e.deltaY;
    }
  };

  if (!active) return null;

  const isCollapsed = drawerMode === "collapsed";
  const showBackButton = currentView !== "history";
  const needsPermission = access && (!access.granted || access.restartRequired);
  const hasExtraControls = monitors.length > 1 || needsPermission;
  const countLabel = `${searchQuery ? "검색 결과 " : ""}${hasMore ? `${items.length} / ` : ""}${total}개`;
  const moreButton = (
    <Button variant="tinted" onClick={handleLoadMore} disabled={isLoading} className="tabular-nums">
      {countLabel} · {isLoading ? "불러오는 중…" : "더 보기"}
    </Button>
  );

  // A modal dialog is in the top layer, so its feedback must be inside it.
  const feedback = toast && <Toast message={toast.message} type={toast.type} onClose={() => setToast(null)} />;
  return (
    <div className="panel">
      {preview?.kind === "image" && currentView === "history" ? (
        <ImagePreview key={preview.id} item={preview} onCopy={handleCopy}
          onSave={handleSaveImage} savingId={savingId} feedback={feedback}
          onPaste={isStealthMode ? handlePaste : undefined} onTogglePin={handleTogglePin}
          onClose={() => setPreviewId(null)} />
      ) : feedback}
      {active && access && currentView === "history" && (
        <UpgradeNotice access={access} onConnect={() => void handleOpenSettings()} />
      )}

      <div className="grabber" aria-hidden="true" />

      {/* Toolbar - draggable area */}
      <header
        className={`toolbar drawer-toolbar ${hasExtraControls ? "drawer-with-tools" : ""}`}
        onMouseDown={handleDragStart}
      >
        {showBackButton && (
          <div className="flex items-center gap-2.5">
            <IconButton
              icon="chevron-left"
              label="뒤로"
              variant="glass"
              iconSize={18}
              onClick={handleBackToHistory}
            />
            <h1 className="text-title text-label">
              {currentView === "settings" ? "설정" : "용어집"}
            </h1>
          </div>
        )}

        {currentView === "history" && (
          <div className="clip-brand">
            <img src={appIcon} width="28" height="28" alt="" draggable={false} />
            TransClip
          </div>
        )}

        {/* Search (history) */}
        {currentView === "history" && (
          <div className="drawer-search relative w-[260px] min-w-0 shrink">
            <label htmlFor="drawer-history-search" className="sr-only">
              클립보드 히스토리 검색
            </label>
            <Icon
              name="search"
              size={14}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-label-3"
            />
            <input
              id="drawer-history-search"
              type="text"
              value={searchQuery}
              onChange={(e) => {
                if (scrollRef.current) scrollRef.current.scrollLeft = 0;
                void fetchHistory({ searchQuery: e.target.value || undefined });
              }}
              aria-label="클립보드 히스토리 검색"
              placeholder="기록 검색"
              className="field field-search"
            />
          </div>
        )}

        {currentView === "history" && (
          <>
            <Segmented className="clip-filters" ariaLabel="기록 종류" options={filters} value={filter} onChange={changeFilter} />
            <Select wrapperClassName="clip-filter-menu" aria-label="기록 종류" value={filter}
              onChange={(event) => changeFilter(event.target.value as ClipFilter)}>
              {filters.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
            </Select>
          </>
        )}

        {/* Glossary controls are portaled into this slot by GlossaryList */}
        {currentView === "glossary" && (
          <div ref={setToolbarSlot} className="flex min-w-0 flex-1 items-center gap-2.5" />
        )}

        {/* Monitor selector - show only when multiple monitors are connected */}
        {monitors.length > 1 && (
          <div className="drawer-monitors flex shrink-0 items-center gap-2">
            <Icon name="display" size={15} className="text-label-3" />
            {monitors.length > 3 ? (
              <Select
                aria-label="모니터 선택"
                value={currentMonitor}
                wrapperClassName="max-w-[150px]"
                onChange={(e) => void handleMoveToMonitor(Number(e.target.value))}
              >
                {monitors.map((monitor, index) => (
                  <option key={index} value={index}>
                    {index + 1} · {monitor.name || "모니터"}
                  </option>
                ))}
              </Select>
            ) : (
              <Segmented
                ariaLabel="모니터 선택"
                value={currentMonitor}
                options={monitors.map((_, index) => ({
                  value: index,
                  label: String(index + 1),
                  title: `모니터 ${index + 1}로 이동 (⌥${index + 1})`,
                }))}
                onChange={handleMoveToMonitor}
              />
            )}
          </div>
        )}

        {/* Accessibility warning */}
        {access && needsPermission && (
          <Button
            size="sm"
            variant="tinted"
            tone="orange"
            icon="warning"
            className="drawer-permission"
            title={access.restartRequired ? "단축키를 시작하려면 TransClip을 다시 시작하세요"
              : `단축키(⌘CC, ⌘EE)를 쓰려면 ${access.paneName} 권한이 필요합니다`}
            loading={access.opening}
            onClick={access.restartRequired ? access.restart : access.granted === undefined ? access.refresh : access.open}
          >
            {access.restartRequired ? "TransClip 재시작" : access.granted === undefined ? "권한 다시 확인" : "접근성 권한 필요"}
          </Button>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-2.5">
          {currentView === "history" && (
            <>
              <UpdateBadge />
              <ShortcutsPopover />

              {/* Item count */}
              {historyError === null && (!isLoading || items.length > 0) && (
                <span className="drawer-count whitespace-nowrap text-caption font-medium tabular-nums text-label-2" aria-live="polite">
                  {hasMore ? moreButton : countLabel}
                </span>
              )}

              <div className="cluster">
                <IconButton icon="book" label="용어집" onClick={handleOpenGlossary} />
                <IconButton icon="gear" label="설정" onClick={() => void handleOpenSettings()} />
              </div>
            </>
          )}

          {/* Collapse button - only show when not in stealth mode */}
          {!isStealthMode && (
            <button
              type="button"
              onClick={handleToggleCollapse}
              className="icon-btn icon-btn-glass"
              aria-label={isCollapsed ? "펼치기" : "접기"}
              title={isCollapsed ? "펼치기" : "접기"}
            >
              <Icon
                name="chevron-down"
                size={16}
                className={`transition-transform duration-200 ${isCollapsed ? "rotate-180" : ""}`}
              />
            </button>
          )}

          {/* Close button - only show in stealth mode */}
          {isStealthMode && onClose && (
            <IconButton
              icon="xmark"
              label="닫기 (ESC)"
              variant="glass"
              onClick={onClose}
            />
          )}
        </div>
      </header>

      {/* Content */}
      {!isCollapsed && (
        <div key={currentView} className="animate-fade-in min-h-0 flex-1 overflow-hidden">
          {currentView === "history" && (
            <div className="relative flex h-full flex-col">
              <p id="history-scroll-hint" className="sr-only">
                좌우로 스크롤
              </p>
              {historyError !== null && items.length > 0 && (
                <div role="alert" className="flex shrink-0 items-center justify-center gap-2 px-3 pt-2 text-sub text-orange-fg">
                  <Icon name="warning" size={15} />
                  {historyError === "more" ? "다음 기록을 불러오지 못했습니다" : "기록을 갱신하지 못했습니다"}
                  <Button size="sm" variant="tinted" onClick={historyError === "more" ? handleLoadMore : refreshHistory}>
                    다시 불러오기
                  </Button>
                </div>
              )}
              <div
                ref={scrollRef}
                onWheel={handleWheel}
                aria-describedby="history-scroll-hint"
                className="history-strip scroll-fade-x flex min-h-0 flex-1 scroll-ps-4 overflow-x-auto overflow-y-hidden px-4 py-4"
                style={{ gap: CARD_GAP }}
              >
                {filter !== "image" && <CreatePostItCard onClick={handleCreateNewItem} />}
                {filter === "image" && !isLoading && !historyError && !searchQuery &&
                  <ImageCapturePrompt empty={!items.length} />}

                {isLoading && items.length === 0 ? (
                  <div
                    className="flex flex-1 items-center justify-center gap-2 text-body text-label-3"
                    role="status"
                    aria-live="polite"
                  >
                    <Spinner size={16} />
                    <span>히스토리를 불러오는 중…</span>
                  </div>
                ) : historyError !== null && items.length === 0 ? (
                  <div role="alert" className="history-retry flex min-w-0 flex-1 flex-col items-center justify-center text-center">
                    <Icon name="warning" size={24} className="text-orange-fg" />
                    <strong className="mt-2 text-body text-label">기록을 불러올 수 없습니다</strong>
                    <p className="mt-1 text-sub text-label-2">잠시 후 다시 시도해 주세요.</p>
                    <Button className="mt-3" variant="tinted" onClick={refreshHistory}>다시 불러오기</Button>
                  </div>
                ) : items.length === 0 && filter === "image" && !searchQuery ? null : items.length === 0 ? (
                  <div className="flex min-w-0 flex-1 flex-col items-center justify-center text-center">
                    <Icon name="clipboard" size={30} strokeWidth={1.3} className="text-label-3" />
                    <p className="mt-2.5 text-body font-medium text-label-2">
                      {searchQuery ? "검색 결과가 없습니다" : "새 메모를 만들어보세요"}
                    </p>
                    <p className="mt-0.5 text-sub text-label-3">
                      {searchQuery
                        ? "다른 검색어를 입력해 보세요."
                        : "복사한 텍스트는 자동으로 이곳에 쌓입니다."}
                    </p>
                    {searchQuery && <Button className="mt-2" size="sm" onClick={() => void fetchHistory()}>검색 지우기</Button>}
                  </div>
                ) : (
                  sortedItems.map((item, index) => item.kind === "image" ? (
                    <ImageClipCard key={item.id} item={item} index={index} onCopy={handleCopy}
                      onSave={handleSaveImage} savingId={savingId}
                      onPaste={isStealthMode ? handlePaste : undefined} onDelete={handleDelete}
                      onTogglePin={handleTogglePin} onPreview={setPreviewId} />
                  ) : (
                    <PostItCard
                      key={item.id}
                      item={item}
                      index={index}
                      onCopy={handleCopy}
                      onPaste={handlePaste}
                      onDelete={handleDelete}
                      onTogglePin={handleTogglePin}
                      onTranslate={onTranslate ? handleTranslateItem : undefined}
                      onPolish={onPolish ? handlePolishItem : undefined}
                      onEdit={handleEditItem}
                      showPasteButton={isStealthMode}
                    />
                  ))
                )}
                {hasMore && historyError === null && (
                  <div className="history-end shrink-0 self-center pr-3">{moreButton}</div>
                )}
              </div>
            </div>
          )}

          {currentView === "settings" && (
            <div className="h-full">
              <SettingsPanel key={openSettingsSignal} initialPage={initialPage} access={access} />
            </div>
          )}

          {currentView === "glossary" && (
            <div className="h-full">
              <GlossaryList toolbarSlot={toolbarSlot} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
