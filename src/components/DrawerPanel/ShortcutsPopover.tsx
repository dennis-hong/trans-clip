import { useEffect, useId, useRef, useState } from "react";
import { IconButton, Kbd } from "@/components/common";

interface Shortcut {
  keys: string;
  label: string;
}

// Mirrors the handlers in DrawerPanel (keyboard) and the global hotkeys in the backend.
const GLOBAL_SHORTCUTS: Shortcut[] = [
  { keys: "⌘CC", label: "선택한 텍스트 번역" },
  { keys: "⌘EE", label: "선택한 텍스트 다듬기" },
  { keys: "⌘⌥V", label: "클립보드 히스토리 열기" },
  { keys: "ESC", label: "닫기" },
];

const HISTORY_SHORTCUTS: Shortcut[] = [
  { keys: "1–9", label: "N번째 항목 복사" },
  { keys: "⇧ 1–9", label: "N번째 텍스트 번역" },
  { keys: "⌃ 1–9", label: "N번째 텍스트 다듬기" },
  { keys: "⌘N", label: "새 메모" },
  { keys: "← →", label: "클립 이동" },
  { keys: "Space", label: "이미지 미리보기" },
  { keys: "⌘S", label: "선택한 이미지 파일로 저장" },
  { keys: "⌥ 1–5", label: "다른 모니터로 이동" },
];

function ShortcutRow({ keys, label }: Shortcut) {
  return (
    <li className="flex items-center gap-2.5">
      <span className="flex w-[52px] shrink-0 justify-end">
        <Kbd>{keys}</Kbd>
      </span>
      <span className="text-sub text-label-2">{label}</span>
    </li>
  );
}

export function ShortcutsPopover() {
  const [mode, setMode] = useState<"hover" | "open" | null>(null);
  const wrapper = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    if (!mode) return;
    if (mode === "open") panel.current?.focus({ preventScroll: true });

    const dismissOutside = (event: Event) => {
      if (!wrapper.current?.contains(event.target as Node)) setMode(null);
    };
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setMode(null);
      if (mode === "open") wrapper.current?.querySelector("button")?.focus();
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("focusin", dismissOutside);
    document.addEventListener("keydown", dismissOnEscape);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("focusin", dismissOutside);
      document.removeEventListener("keydown", dismissOnEscape);
    };
  }, [mode]);

  return (
    <div
      ref={wrapper}
      onMouseLeave={() => setMode((current) => current === "hover" ? null : current)}
    >
      <IconButton
        icon="keyboard"
        label="단축키 보기"
        title=""
        iconSize={17}
        aria-expanded={mode !== null}
        aria-controls={mode ? id : undefined}
        // The count shrinks when the last page loads and can move this button under a stationary pointer.
        onMouseMove={(event) => {
          if (!mode && (event.movementX || event.movementY)) setMode("hover");
        }}
        onClick={() => setMode(mode === "open" ? null : "open")}
      />
      {mode && (
        <div className="shortcut-help" onMouseDown={(event) => event.stopPropagation()}>
          <div
            id={id}
            ref={panel}
            role="region"
            aria-label="단축키 도움말"
            tabIndex={0}
            className="popover grid grid-cols-1 gap-x-3 gap-y-4 min-[490px]:grid-cols-2"
            onKeyDown={(event) => {
              if (event.key !== "Escape") event.stopPropagation();
            }}
          >
            <div>
              <h2 className="mb-2.5 text-caption font-semibold text-label-2">어디서나</h2>
              <ul className="space-y-2">
                {GLOBAL_SHORTCUTS.map((shortcut) => (
                  <ShortcutRow key={shortcut.keys} {...shortcut} />
                ))}
              </ul>
            </div>
            <div>
              <h2 className="mb-2.5 text-caption font-semibold text-label-2">히스토리에서</h2>
              <ul className="space-y-2">
                {HISTORY_SHORTCUTS.map((shortcut) => (
                  <ShortcutRow key={shortcut.keys} {...shortcut} />
                ))}
              </ul>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
