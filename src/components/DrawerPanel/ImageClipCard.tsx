import { type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Maximize2 } from "lucide-react";
import { Button, Icon, IconButton, Kbd, Spinner } from "@/components/common";
import type { ImageClip } from "@/types";
import { POSTIT_CARD_WIDTH, formatTime } from "./PostItCard";

interface ClipActions {
  item: ImageClip;
  onCopy: (item: ImageClip) => void;
  onSave: (id: string) => void;
  savingId: string | null;
  onPaste?: (item: ImageClip) => void;
  onTogglePin: (id: string) => void;
}

function handleSaveShortcut(event: KeyboardEvent, save: () => void) {
  if (event.nativeEvent.isComposing || !event.metaKey || event.ctrlKey || event.altKey || event.shiftKey ||
      event.code !== "KeyS") return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) save();
}

function useImage(id: string, preview = false) {
  const host = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(preview);
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [regenerate, setRegenerate] = useState(false);

  useEffect(() => {
    if (preview || !host.current) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => setVisible(!!entry?.isIntersecting));
    observer.observe(host.current);
    return () => observer.disconnect();
  }, [preview]);

  useEffect(() => {
    if (!visible) return;
    let active = true;
    let objectUrl: string | undefined;
    setUrl(undefined);
    setFailed(false);
    invoke<ArrayBuffer>("get_clip_image", { id, preview, regenerate })
      .then((bytes) => {
        if (!active) return;
        objectUrl = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
        setUrl(objectUrl);
      })
      .catch(() => {
        if (!active) return;
        if (!preview && !regenerate) setRegenerate(true);
        else setFailed(true);
      });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [id, preview, regenerate, visible]);

  const content = (
    <div ref={host} className="clip-art">
      {failed ? (
        <span className="text-sub text-label-2">이미지를 읽을 수 없습니다</span>
      ) : visible && url ? (
        <img src={url} alt="" draggable={false} onError={() => {
          if (preview || regenerate) setFailed(true);
          else setRegenerate(true);
        }} />
      ) : visible && <Spinner size={16} />}
    </div>
  );
  return { content, failed };
}

export function ImageClipCard({ item, index, onCopy, onSave, savingId, onPaste, onDelete, onTogglePin, onPreview }: ClipActions & {
  index: number;
  onDelete: (id: string) => void;
  onPreview: (id: string) => void;
}) {
  const { content, failed } = useImage(item.id);
  const time = formatTime(item.copiedAt);
  return (
    <div className="group note clip-image h-full" style={{ width: POSTIT_CARD_WIDTH }}
      onKeyDown={(event) => handleSaveShortcut(event, () => onSave(item.id))}>
      <button
        type="button"
        data-history-card
        aria-label={`이미지 ${item.width} × ${item.height}, ${time} 복사`}
        aria-disabled={failed}
        className="absolute inset-0 rounded-[inherit]"
        onClick={(event) => { if (!failed && event.detail <= 1) onCopy(item); }}
        onKeyDown={(event) => {
          if (event.key === " " && !event.nativeEvent.isComposing) {
            event.preventDefault();
            if (!event.repeat && !failed) onPreview(item.id);
          }
        }}
      />
      <div className="clip-heading flex h-6 items-center gap-2 text-body text-label-2">
        {index < 9 && <Kbd aria-hidden="true">{index + 1}</Kbd>}
        이미지
        {item.isPinned && <Icon name="pin-fill" size={14} className="text-accent" />}
        <IconButton icon="download" label="이미지 파일로 저장" title="파일로 저장 (⌘S)"
          aria-keyshortcuts="Meta+S" className="relative ml-auto" iconSize={15}
          disabled={savingId !== null} aria-busy={savingId === item.id} onClick={() => onSave(item.id)} />
        <button type="button" className="icon-btn relative" title="미리보기 (Space)"
          aria-label="이미지 미리보기" disabled={failed} onClick={() => onPreview(item.id)}>
          <Maximize2 size={15} aria-hidden />
        </button>
      </div>
      {content}
      <div className="relative flex h-6 shrink-0 items-center">
        <div className="pointer-events-none flex w-full justify-between text-sub tabular-nums text-label-2 group-focus-within:opacity-0 group-hover:opacity-0">
          <span>{time}</span><span>{item.width} × {item.height}</span>
        </div>
        <div className="absolute -inset-x-1 flex items-center justify-between opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
          {onPaste && <IconButton icon="clipboard" label="붙여넣기" size="sm" disabled={failed} onClick={() => onPaste(item)} />}
          <IconButton icon={item.isPinned ? "pin-fill" : "pin"} label={item.isPinned ? "고정 해제" : "고정"} size="sm" onClick={() => onTogglePin(item.id)} />
          <IconButton icon="trash" label="삭제" size="sm" danger onClick={() => onDelete(item.id)} />
        </div>
      </div>
    </div>
  );
}

export function ImagePreview({ item, onCopy, onPaste, onTogglePin, onSave, savingId, onClose, feedback }: ClipActions & {
  onClose: () => void;
  feedback?: ReactNode;
}) {
  const { content, failed } = useImage(item.id, true);
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = dialog.current!;
    const opener = document.activeElement;
    const height = window.innerHeight;
    if (el.showModal) el.showModal();
    else el.setAttribute("open", "");
    el.focus();
    if (height < 450) void invoke("set_drawer_mode", { mode: "full" }).catch(() => {});
    return () => {
      el.close?.();
      if (height < 450) void invoke("set_drawer_mode", { mode: "expanded", preferredHeight: height }).catch(() => {});
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  return (
    <dialog ref={dialog} tabIndex={-1} className="clip-preview" aria-modal="true" aria-label="이미지 미리보기"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onKeyDown={(event) => {
        handleSaveShortcut(event, () => onSave(item.id));
        if (event.key === "Escape" || (event.key === " " && event.target === event.currentTarget)) {
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) onClose();
        }
      }}>
      <header className="flex items-center justify-between gap-3">
        <h2 className="text-title">이미지 미리보기</h2>
        <span className="min-w-0 flex-1 truncate text-sub text-label-2">
          {[item.sourceApp, new Date(item.copiedAt).toLocaleString("ko-KR")].filter(Boolean).join(" · ")}
        </span>
        <IconButton icon="xmark" label="미리보기 닫기" onClick={onClose} variant="glass" />
      </header>
      {content}
      <footer className="flex items-center gap-2">
        <span className="mr-auto min-w-0 truncate text-sub tabular-nums text-label-2">
          {item.width} × {item.height} · {Math.ceil(item.imageSize / 1024).toLocaleString()} KB
        </span>
        <IconButton icon={item.isPinned ? "pin-fill" : "pin"} label={item.isPinned ? "고정 해제" : "고정"} onClick={() => onTogglePin(item.id)} />
        <Button icon="download" aria-label="이미지 파일로 저장" title="파일로 저장 (⌘S)" aria-keyshortcuts="Meta+S"
          loading={savingId === item.id} disabled={savingId !== null} onClick={() => onSave(item.id)}>
          파일로 저장
        </Button>
        <Button icon="copy" disabled={failed} onClick={() => { onClose(); onCopy(item); }}>복사</Button>
        {onPaste && <Button variant="primary" disabled={failed} onClick={() => { onClose(); onPaste(item); }}>붙여넣기</Button>}
      </footer>
      {feedback}
    </dialog>
  );
}
