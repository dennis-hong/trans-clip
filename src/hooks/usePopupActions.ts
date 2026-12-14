import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useClipboardStore } from "@/store";
import type { PasteResponse } from "@/types";

type Action = "copy" | "replace" | "save";

const failureMessages = {
  copy: "복사에 실패했습니다. 다시 시도해 주세요.",
  replace: "붙여넣기에 실패했습니다. 결과를 복사해 주세요.",
  save: "메모를 저장하지 못했습니다. 다시 시도해 주세요.",
};

interface PopupOptions {
  sourceText: string;
  fullText: string;
  isStreaming: boolean;
  error: string | null;
  onClose: () => void;
  onEscape?: () => void;
  resultHidden?: boolean;
}

export function usePopupActions({
  sourceText, fullText, isStreaming, error, onClose, onEscape = onClose, resultHidden = false,
}: PopupOptions) {
  const { createItem } = useClipboardStore();
  const [editableText, setEditableText] = useState(sourceText);
  const [submittedText, setSubmittedText] = useState(sourceText);
  const [failedAction, setFailedAction] = useState<Action | null>(null);
  const [isSaved, setIsSaved] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const pending = useRef<symbol | null>(null);

  const startRequest = useCallback((text: string) => {
    setSubmittedText(text);
    setFailedAction(null);
    setIsSaved(false);
    setIsBusy(false);
    pending.current = null;
  }, []);

  useEffect(() => {
    setEditableText(sourceText);
    startRequest(sourceText);
    return () => {
      // A late response must never close a newer popup.
      pending.current = null;
    };
  }, [sourceText, startRequest]);

  useEffect(() => {
    if (!isSaved) return;
    const timer = setTimeout(() => setIsSaved(false), 2000);
    return () => clearTimeout(timer);
  }, [isSaved]);

  const isSourceModified = editableText !== submittedText;
  // Partial deltas are display-only, even when streaming has stopped.
  const ready = !isStreaming && !isSourceModified && error === null && !!fullText?.trim();
  const outputText = ready && !isBusy && !resultHidden ? fullText : null;

  const perform = useCallback(async (action: Action) => {
    if (!outputText || pending.current || (action === "save" && isSaved)) return;
    const request = Symbol(action);
    pending.current = request;
    setIsBusy(true);
    setFailedAction(null);

    try {
      if (action === "save") {
        const item = await createItem(outputText);
        if (request === pending.current) {
          if (item) setIsSaved(true);
          else setFailedAction("save");
        }
        return;
      }

      if (action === "replace") {
        const response = await invoke<PasteResponse>("hide_and_paste_text", { text: outputText });
        if (!response.success) {
          if (request === pending.current) setFailedAction("replace");
          return;
        }
      } else {
        await invoke("set_clipboard", { text: outputText });
      }
      if (request === pending.current) onClose();
    } catch {
      if (request === pending.current) setFailedAction(action);
    } finally {
      if (request === pending.current) {
        pending.current = null;
        setIsBusy(false);
      }
    }
  }, [outputText, isSaved, createItem, onClose]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (!event.repeat) onEscape();
      } else if (event.metaKey || event.ctrlKey) {
        if (event.key === "Enter") {
          event.preventDefault();
          if (!event.repeat) void perform("replace");
        } else if (event.code === "KeyC" && event.shiftKey && !event.altKey) {
          // Use code because the Korean input source produces "ㅊ".
          event.preventDefault();
          if (!event.repeat) void perform("copy");
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onEscape, perform]);

  return {
    editableText,
    setEditableText,
    isSourceModified,
    startRequest,
    outputText,
    perform,
    isBusy,
    isSaved,
    pasteFailed: ready && failedAction === "replace",
    actionError: ready && failedAction ? failureMessages[failedAction] : null,
  };
}
