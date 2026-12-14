import { useEffect, useCallback, useState, useRef } from "react";
import { usePopupActions } from "@/hooks/usePopupActions";
import { PopupNotice, PopupResultActions } from "@/components/common/PopupResultActions";
import { usePolishStream } from "@/hooks/usePolishStream";
import { useWindowDrag } from "@/hooks/useWindowDrag";
import {
  usePolishStore,
  useSettingsStore,
  POLISH_CONTEXTS,
  POLISH_CHANNELS,
  POLISH_OPTIONS,
} from "@/store";
import { Badge, Button, Icon, IconButton, Kbd, Select, Spinner } from "@/components/common";
import type { ModelProfileId, PolishContext, PolishChannel, PolishOption } from "@/types";
import { DEFAULT_MODEL_PROFILE_ID, formatModelProfileOption } from "@/types";

const COMPACT_LAYOUT = "(max-width: 899px), (max-height: 330px)";

interface PolishPopupProps {
  sourceText: string;
  onClose: () => void;
  onTranslate?: (text: string) => void;
  onPreferredHeightChange?: (height: number) => void;
}

export function PolishPopup({
  sourceText,
  onClose,
  onTranslate,
  onPreferredHeightChange,
}: PolishPopupProps) {
  const {
    polish,
    isStreaming,
    streamedText,
    fullText,
    error,
  } = usePolishStream();
  const [compact, setCompact] = useState(() => window.matchMedia?.(COMPACT_LAYOUT).matches ?? false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsToggle = useRef<HTMLButtonElement>(null);
  const contextSelect = useRef<HTMLSelectElement>(null);
  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    settingsToggle.current?.focus();
  }, []);

  useEffect(() => {
    const media = window.matchMedia?.(COMPACT_LAYOUT);
    if (!media) return;
    const onChange = () => {
      setCompact(media.matches);
      setSettingsOpen(false);
    };
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  const actions = usePopupActions({
    sourceText, fullText, isStreaming, error, onClose,
    onEscape: settingsOpen ? closeSettings : onClose,
    resultHidden: settingsOpen,
  });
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

  useEffect(() => {
    if (selectedModel === defaultModel) {
      setSelectedModel(undefined);
    }
  }, [defaultModel, selectedModel]);

  // Get last used settings from store
  const {
    lastContext,
    lastChannel,
    lastOptions,
    setLastContext,
    setLastChannel,
    toggleOption,
  } = usePolishStore();

  // Polish on source text changes (including first mount)
  useEffect(() => {
    if (sourceText) {
      setSettingsOpen(false);
      polish(sourceText, lastContext, lastChannel, lastOptions);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceText]);

  const handleRepolish = useCallback(() => {
    if (!isBusy && !isStreaming && editableText.trim()) {
      if (settingsOpen) closeSettings();
      startRequest(editableText);
      polish(editableText, lastContext, lastChannel, lastOptions, selectedModel);
    }
  }, [editableText, isBusy, isStreaming, settingsOpen, closeSettings, startRequest, lastContext, lastChannel, lastOptions, selectedModel, polish]);

  const handleModelChange = (model: ModelProfileId) => {
    setSelectedModel(model === defaultModel ? undefined : model);
  };

  const notice = isSourceModified && !error && !isStreaming && fullText
    ? "원문이 바뀌었습니다. 다시 다듬어 주세요."
    : actions.actionError;

  useEffect(() => {
    if (notice && resultContainerRef.current) resultContainerRef.current.scrollTop = 0;
  }, [notice]);

  // Determine if we have content to display
  const resultStatusMessage = error
    ? "글 다듬기에 문제가 생겼습니다."
    : isStreaming
      ? "글을 다듬는 중입니다."
      : isSourceModified
        ? "이전 원문의 결과입니다."
        : fullText
          ? "글 다듬기가 완료되었습니다."
          : "글 다듬기를 준비 중입니다.";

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

  const handleContextChange = (context: PolishContext) => {
    setLastContext(context);
  };

  const handleChannelChange = (channel: PolishChannel) => {
    setLastChannel(channel);
  };

  const handleOptionToggle = (option: PolishOption) => {
    toggleOption(option);
  };

  useEffect(() => {
    if (settingsOpen) {
      if (heightMeasureTimeoutRef.current) clearTimeout(heightMeasureTimeoutRef.current);
      return;
    }
    schedulePreferredHeightUpdate();
  }, [
    compact,
    settingsOpen,
    editableText,
    notice,
    fullText,
    streamedText,
    error,
    isStreaming,
    lastContext,
    lastChannel,
    lastOptions,
    selectedModel,
    schedulePreferredHeightUpdate,
  ]);

  useEffect(() => {
    if (settingsOpen) contextSelect.current?.focus();
  }, [settingsOpen]);

  const contextName = POLISH_CONTEXTS.find((item) => item.id === lastContext)?.name;
  const channelName = POLISH_CHANNELS.find((item) => item.id === lastChannel)?.name;
  const repolishButton = (
    <Button
      variant={isSourceModified || error ? "primary" : "tinted"}
      tone="purple"
      onClick={handleRepolish}
      disabled={isStreaming || isBusy || !editableText.trim()}
    >
      다시 다듬기
    </Button>
  );

  return (
    <div ref={containerRef} className="polish-popup tone-purple animate-fade-in flex h-full w-full flex-col">
      <div className="grabber" aria-hidden="true" />

      {/* Toolbar - draggable area */}
      <header className="toolbar" onMouseDown={handleDragStart}>
        <IconButton icon="chevron-left" label="뒤로" variant="glass" iconSize={18} onClick={onClose} />

        <div className="flex items-center gap-2">
          <Icon name="sparkles" size={17} className="text-purple" />
          <h1 className="text-title text-label">글 다듬기</h1>
        </div>

        <div className="ml-auto flex items-center gap-2">
          <Kbd className="hidden sm:inline-flex" aria-hidden="true">
            ESC
          </Kbd>
          <IconButton icon="xmark" label="닫기 (ESC)" variant="glass" onClick={onClose} />
        </div>
      </header>

      {/* Draft → polished, with the tuning controls underneath */}
      <div className="polish-content flex min-h-0 flex-1 flex-col gap-3 px-4 pb-3 pt-3">
        <div hidden={settingsOpen} className={settingsOpen ? "hidden" : "polish-reading flex min-h-0 flex-1 gap-3"}>
          {/* Source text (editable) */}
          <section className="flex min-w-0 flex-1 flex-col" aria-label="원문">
            <div className="mb-2 flex flex-wrap items-center gap-2 px-1">
              <h2 className="text-sub font-semibold text-label-2">원문</h2>
              {isSourceModified && <Badge tone="orange">수정됨</Badge>}
            </div>
            <div className="pane flex min-h-0 flex-1">
              <textarea
                ref={sourceTextareaRef}
                value={editableText}
                onChange={(e) => setEditableText(e.target.value)}
                className="h-full w-full resize-none rounded-pane bg-transparent px-4 py-3 text-reading text-label outline-none [overflow-wrap:anywhere] placeholder:text-label-3"
                placeholder="원문을 수정하여 다시 다듬을 수 있습니다..."
              />
            </div>
          </section>

          {/* Direction */}
          <div className="flex items-center justify-center" aria-hidden="true">
            <span className="flex h-7 w-7 items-center justify-center rounded-full bg-fill text-label-3">
              <Icon name="arrow-right" size={14} strokeWidth={2} />
            </span>
          </div>

          {/* Result */}
          <section className="flex min-w-0 flex-1 flex-col" aria-label="다듬은 글 영역">
            <div className="mb-2 flex flex-wrap items-center gap-2 px-1">
              <h2 className="text-sub font-semibold text-label-2">다듬은 글</h2>
              {isSourceModified && fullText && !error && <Badge tone="orange">이전 원문 기준</Badge>}
            </div>
            <div
              ref={resultContainerRef}
              className={`pane pane-result ${error ? "tone-red" : notice ? "pane-notice" : ""} min-h-0 flex-1 overflow-y-auto px-4 py-3`}
              role="status"
              aria-live="polite"
              aria-atomic="true"
              aria-label="다듬기 결과"
            >
              <span className="sr-only">{resultStatusMessage}</span>
              {notice && <PopupNotice message={notice} />}
              {error ? (
                <div className="flex items-start gap-2.5">
                  <Icon name="warning" size={16} className="mt-0.5 shrink-0 text-red" />
                  <div className="min-w-0">
                    <p className="text-body font-medium text-red-fg">
                      글 다듬기를 완료하지 못했습니다. 다시 시도해 주세요.
                    </p>
                    <p className="selectable mt-1 break-words text-sub text-label-2">{error}</p>
                  </div>
                </div>
              ) : (fullText || streamedText) ? (
                <p className="selectable reading text-reading text-label">
                  {fullText || streamedText}
                  {isStreaming && (
                    <span className="animate-caret ml-0.5 inline-block h-[1.1em] w-[2px] translate-y-[3px] rounded-full bg-purple" />
                  )}
                </p>
              ) : (
                <div className="flex h-full min-h-[3rem] items-center justify-center gap-2 text-body text-label-3">
                  <Spinner size={16} />
                  <span>다듬는 중…</span>
                </div>
              )}
            </div>
          </section>
        </div>

        {/* Tuning controls: what it is for (row 1), how it should read (row 2) */}
        <div
          id="polish-settings"
          hidden={compact && !settingsOpen}
          className={`control-bar space-y-2.5 px-3.5 py-3 ${
            compact ? (settingsOpen ? "min-h-0 flex-1 overflow-y-auto" : "hidden") : "shrink-0"
          }`}
        >
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <div className="flex items-center gap-2">
              <label htmlFor="polish-context" className="text-sub text-label-3">
                상황
              </label>
              <Select
                ref={contextSelect}
                id="polish-context"
                value={lastContext}
                onChange={(e) => handleContextChange(e.target.value as PolishContext)}
              >
                {POLISH_CONTEXTS.map((ctx) => (
                  <option key={ctx.id} value={ctx.id}>
                    {ctx.name}
                  </option>
                ))}
              </Select>
            </div>

            <div className="flex items-center gap-2">
              <label htmlFor="polish-channel" className="text-sub text-label-3">
                채널
              </label>
              <Select
                id="polish-channel"
                value={lastChannel}
                onChange={(e) => handleChannelChange(e.target.value as PolishChannel)}
              >
                {POLISH_CHANNELS.map((ch) => (
                  <option key={ch.id} value={ch.id}>
                    {ch.name}
                  </option>
                ))}
              </Select>
            </div>

            <div className="flex min-w-0 items-center gap-2">
              <label className="shrink-0 text-sub text-label-3" htmlFor="polish-model">
                모델
              </label>
              <Select
                id="polish-model"
                wrapperClassName="min-w-0 max-w-[300px]"
                value={displayModel}
                onChange={(e) => handleModelChange(e.target.value as ModelProfileId)}
              >
                {modelProfiles.map((model) => (
                  <option key={model.id} value={model.id}>
                    {formatModelProfileOption(model, providerConfigs, defaultModel)}
                  </option>
                ))}
              </Select>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            {/* Options */}
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="다듬기 옵션">
              {POLISH_OPTIONS.map((opt) => (
                <label
                  key={opt.id}
                  className="chip"
                  data-on={lastOptions.includes(opt.id)}
                  title={opt.description}
                >
                  <input
                    type="checkbox"
                    checked={lastOptions.includes(opt.id)}
                    onChange={() => handleOptionToggle(opt.id)}
                    className="sr-only"
                  />
                  <span>{opt.name}</span>
                </label>
              ))}
            </div>

            {!compact && repolishButton}
          </div>
        </div>
        {compact && (
          <div className="flex shrink-0 items-center justify-between gap-2">
            <button
              ref={settingsToggle}
              type="button"
              aria-expanded={settingsOpen}
              aria-controls="polish-settings"
              disabled={isBusy}
              className="btn"
              onClick={() => setSettingsOpen(!settingsOpen)}
            >
              <Icon name="chevron-down" size={13} className={settingsOpen ? "rotate-180" : ""} />
              {settingsOpen ? "설정 닫기" : "다듬기 설정"}
            </button>
            <span className="truncate text-sub text-label-2" title={`${contextName} · ${channelName}`}>
              {contextName} · {channelName}
            </span>
            {repolishButton}
          </div>
        )}
      </div>

      {/* Actions */}
      <footer className="footbar flex shrink-0 flex-wrap items-center justify-end gap-2 px-4 py-3">
        <Button
          variant="tinted"
          tone="accent"
          onClick={() => actions.outputText && onTranslate?.(actions.outputText)}
          disabled={!actions.outputText || !onTranslate}
        >
          번역
        </Button>
        <PopupResultActions actions={actions} tone="purple" />
      </footer>
    </div>
  );
}
