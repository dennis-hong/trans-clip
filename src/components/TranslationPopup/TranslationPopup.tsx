import { useEffect, useCallback, useState, useRef } from "react";
import { Pencil, RotateCw } from "lucide-react";
import { usePopupActions } from "@/hooks/usePopupActions";
import { PopupNotice, PopupResultActions } from "@/components/common/PopupResultActions";
import { useTranslationStream } from "@/hooks/useTranslationStream";
import { useWindowDrag } from "@/hooks/useWindowDrag";
import { useSettingsStore } from "@/store";
import { Badge, Button, Icon, IconButton, Spinner } from "@/components/common";
import {
  DEFAULT_MODEL_PROFILE_ID,
  formatModelProfileOption,
  type ModelProfileId,
} from "@/types";
import "./TranslationPopup.css";

const appIcon = new URL("../../../src-tauri/icons/128x128@2x.png", import.meta.url).href;

interface TranslationPopupProps {
  sourceText: string;
  fromHistory?: boolean;
  onClose: () => void;
  onPreferredHeightChange?: (height: number) => void;
}

export function TranslationPopup({
  sourceText,
  fromHistory = false,
  onClose,
  onPreferredHeightChange,
}: TranslationPopupProps) {
  const {
    translate,
    isStreaming,
    streamedText,
    fullText,
    detectedLanguage,
    fromCache,
    glossaryApplied,
    error,
  } = useTranslationStream();
  const actions = usePopupActions({ sourceText, fullText, isStreaming, error, onClose });
  const { editableText, setEditableText, isSourceModified, startRequest, isBusy } = actions;
  const { settings, fetchSettings } = useSettingsStore();
  const { handleDragStart } = useWindowDrag();
  const [selectedModel, setSelectedModel] = useState<ModelProfileId | undefined>(undefined);
  const heightMeasureTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSuggestedHeightRef = useRef<number | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const sourceTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const resultContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return () => {
      if (heightMeasureTimeoutRef.current) {
        clearTimeout(heightMeasureTimeoutRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!settings) {
      void fetchSettings();
    }
  }, [fetchSettings, settings]);

  const modelProfiles = settings?.aiModelProfiles ?? [];
  const providerConfigs = settings?.aiProviderConfigs ?? [];
  const defaultModel = settings?.preferredModelProfileId ?? DEFAULT_MODEL_PROFILE_ID;
  const displayModel = selectedModel ?? defaultModel;
  const currentProfile = modelProfiles.find((profile) => profile.id === displayModel);

  useEffect(() => {
    if (selectedModel === defaultModel) {
      setSelectedModel(undefined);
    }
  }, [defaultModel, selectedModel]);

  // Translate on mount only
  useEffect(() => {
    if (sourceText) {
      translate(sourceText);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceText]);  // Intentionally exclude translate to prevent re-runs

  const handleRetranslate = useCallback(() => {
    if (!isBusy && !isStreaming && editableText.trim()) {
      startRequest(editableText);
      translate(editableText, selectedModel);
    }
  }, [editableText, isBusy, isStreaming, startRequest, selectedModel, translate]);

  const handleModelChange = (model: ModelProfileId) => {
    setSelectedModel(model === defaultModel ? undefined : model);
  };

  const notice = isSourceModified && !error && !isStreaming && fullText
    ? "원문이 바뀌었습니다. 다시 번역해 주세요."
    : actions.actionError;

  useEffect(() => {
    if (notice && resultContainerRef.current) resultContainerRef.current.scrollTop = 0;
  }, [notice]);

  const displayLanguage = detectedLanguage ?? "en";
  const targetLanguage = displayLanguage === "ko" ? "en" : "ko";
  const sourceLabel = displayLanguage === "ko" ? "한국어" : "English";
  const targetLabel = targetLanguage === "ko" ? "한국어" : "English";

  // Determine if we have content to display
  const resultStatusMessage = error
    ? "번역에 문제가 생겼습니다."
    : isStreaming
      ? "번역 중입니다."
      : isSourceModified
        ? "이전 원문의 결과입니다."
        : fullText
          ? "번역이 완료되었습니다."
          : "번역을 준비 중입니다.";

  const schedulePreferredHeightUpdate = useCallback(() => {
    if (!onPreferredHeightChange) {
      return;
    }

    if (heightMeasureTimeoutRef.current) {
      clearTimeout(heightMeasureTimeoutRef.current);
    }

    heightMeasureTimeoutRef.current = setTimeout(() => {
      const containerEl = containerRef.current;
      const sourceEl = sourceTextareaRef.current;
      const resultEl = resultContainerRef.current;

      if (!containerEl || !sourceEl || !resultEl) {
        return;
      }

      const visibleContentHeight = Math.max(
        sourceEl.clientHeight,
        resultEl.clientHeight,
        1
      );
      const baseChromeHeight = Math.max(containerEl.clientHeight - visibleContentHeight, 0);
      const desiredContentHeight = Math.max(
        sourceEl.scrollHeight,
        resultEl.scrollHeight,
        180
      );

      let suggestedHeight = Math.round(baseChromeHeight + desiredContentHeight + 20);
      if (isStreaming && lastSuggestedHeightRef.current !== null) {
        suggestedHeight = Math.max(suggestedHeight, lastSuggestedHeightRef.current);
      }

      if (
        lastSuggestedHeightRef.current === null
        || Math.abs(suggestedHeight - lastSuggestedHeightRef.current) >= 24
      ) {
        lastSuggestedHeightRef.current = suggestedHeight;
        onPreferredHeightChange(suggestedHeight);
      }
    }, 120);
  }, [isStreaming, onPreferredHeightChange]);

  useEffect(() => {
    schedulePreferredHeightUpdate();
  }, [
    editableText,
    notice,
    fullText,
    streamedText,
    error,
    isStreaming,
    schedulePreferredHeightUpdate,
  ]);

  return (
    <div ref={containerRef} className="panel translation-popup tone-accent animate-fade-in">
      <div className="grabber" aria-hidden="true" />

      {/* Toolbar - draggable area */}
      <header className="toolbar" onMouseDown={handleDragStart}>
        {fromHistory && <IconButton icon="chevron-left" label="뒤로" iconSize={18} onClick={onClose} />}
        <img src={appIcon} alt="" draggable={false} className="translation-icon" />
        <span className="translation-brand">TransClip</span>
        <h1 className="translation-title">번역</h1>

        <div className="ml-auto flex items-center gap-2">
          {glossaryApplied && glossaryApplied.length > 0 && (
            <Badge icon="book">용어집 {glossaryApplied.length}개 적용</Badge>
          )}
          {fromCache && (
            <Badge tone="green" icon="check">
              캐시
            </Badge>
          )}
          <kbd className="hidden font-sans font-medium text-label-2 sm:inline" aria-hidden="true">ESC</kbd>
          <IconButton icon="xmark" label="닫기 (ESC)" variant="glass" iconSize={18} onClick={onClose} />
        </div>
      </header>

      {/* Source → result */}
      <div className="translation-body">
        {/* Source text (editable) */}
        <section className="translation-column" aria-label="원문">
          <div className="translation-language">
            <label htmlFor="translate-source" className="flex items-center gap-2">
              <Pencil size={17} strokeWidth={1.8} aria-hidden="true" />
              {sourceLabel}
            </label>
            {isSourceModified && <Badge tone="orange">수정됨</Badge>}
          </div>
          <textarea
            id="translate-source"
            aria-label={`원문 (${sourceLabel})`}
            ref={sourceTextareaRef}
            value={editableText}
            onChange={(e) => setEditableText(e.target.value)}
            className="translation-text reading w-full resize-none rounded-control bg-transparent placeholder:text-label-3"
            placeholder="원문을 수정하여 다시 번역할 수 있습니다..."
          />
        </section>

        {/* Direction */}
        <div className="translation-direction" aria-hidden="true">
          <span>
            <Icon name="arrow-right" size={20} strokeWidth={1.8} />
          </span>
        </div>

        {/* Translated text */}
        <section className="translation-column" aria-label="번역 결과 영역">
          <div className="translation-language">
            <h2 className="text-accent-fg">{targetLabel}</h2>
            {isSourceModified && fullText && !error && <Badge tone="orange">이전 원문 기준</Badge>}
          </div>
          <div
            ref={resultContainerRef}
            className="translation-text overflow-y-auto"
            role="status"
            tabIndex={0}
            aria-live="polite"
            aria-atomic="true"
            aria-label="번역 결과"
          >
            <span className="sr-only">{resultStatusMessage}</span>
            {notice && <PopupNotice message={notice} />}
            {error ? (
              <div className="flex items-start gap-2.5">
                <Icon name="warning" size={16} className="mt-0.5 shrink-0 text-red" />
                <div className="min-w-0">
                  <p className="text-body font-medium text-red-fg">
                    번역을 완료하지 못했습니다. 다시 번역해 주세요.
                  </p>
                  <p className="selectable mt-1 break-words text-sub text-label-2">{error}</p>
                </div>
              </div>
            ) : (fullText || streamedText) ? (
              <p className="selectable reading font-semibold" lang={targetLanguage}>
                {fullText || streamedText}
                {isStreaming && (
                  <span className="animate-caret ml-0.5 inline-block h-[1.1em] w-[2px] translate-y-[3px] rounded-full bg-accent" />
                )}
              </p>
            ) : (
              <div className="flex h-full items-center justify-center gap-2 text-body text-label-2">
                <Spinner size={16} />
                <span>번역 중…</span>
              </div>
            )}
          </div>
        </section>
      </div>

      {/* Actions */}
      <footer className="translation-footer">
        {/* Keep provider and default details in the native menu. */}
        <div className="translation-model">
          <span className="truncate" aria-hidden="true">{currentProfile?.displayName ?? "모델"}</span>
          <Icon name="chevron-down" size={16} strokeWidth={2} className="shrink-0" />
          <select
            aria-label="모델"
            value={displayModel}
            onChange={(e) => handleModelChange(e.target.value)}
          >
            {modelProfiles.map((model) => (
              <option key={model.id} value={model.id}>
                {formatModelProfileOption(model, providerConfigs, defaultModel)}
              </option>
            ))}
          </select>
        </div>
        <Button
          variant={isSourceModified || error ? "primary" : "plain"}
          onClick={handleRetranslate}
          disabled={isStreaming || isBusy || !editableText.trim()}
          aria-label="다시 번역"
          title="다시 번역"
        >
          <RotateCw size={16} strokeWidth={1.9} aria-hidden="true" />
          <span className="translation-retry-label">다시 번역</span>
        </Button>
        <div className="translation-actions">
          <PopupResultActions actions={actions} compact />
        </div>
      </footer>
    </div>
  );
}
