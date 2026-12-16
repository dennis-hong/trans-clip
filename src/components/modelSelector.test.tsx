import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PolishPopup } from "./PolishPopup";
import { TranslationPopup } from "./TranslationPopup";
import { usePolishStore, useSettingsStore } from "@/store";
import type { UserSettings } from "@/types";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  polish: vi.fn(),
  translate: vi.fn(),
  handleDragStart: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}));

vi.mock("@/hooks/useWindowDrag", () => ({
  useWindowDrag: () => ({
    handleDragStart: mocks.handleDragStart,
  }),
}));

vi.mock("@/hooks/useTranslationStream", () => ({
  useTranslationStream: () => ({
    translate: mocks.translate,
    isStreaming: false,
    streamedText: "번역됨",
    fullText: "번역됨",
    detectedLanguage: "en",
    fromCache: false,
    glossaryApplied: [],
    error: null,
  }),
}));

vi.mock("@/hooks/usePolishStream", () => ({
  usePolishStream: () => ({
    polish: mocks.polish,
    isStreaming: false,
    streamedText: "다듬어짐",
    fullText: "다듬어짐",
    error: null,
  }),
}));

function makeSettings(preferredModelProfileId: string): UserSettings {
  return {
    maxHistoryCount: 50,
    preferredModel: preferredModelProfileId.replace("anthropic:", ""),
    preferredModelProfileId,
    autoDetectLanguage: true,
    doublePressInterval: 500,
    translationCacheDays: 30,
    showSourceApp: true,
    popupPosition: "cursor",
    launchAtLogin: false,
    pasteDelayMs: 120,
    anthropicBaseUrl: "https://api.anthropic.com/v1",
    aiProviderConfigs: [
      {
        id: "anthropic",
        displayName: "Anthropic",
        providerKind: "anthropic",
        endpointMode: "public",
        baseUrl: "https://api.anthropic.com/v1",
        authScheme: "x_api_key",
        enabled: true,
      },
    ],
    aiModelProfiles: [
      {
        id: "anthropic:claude-opus-5-5",
        providerConfigId: "anthropic",
        displayName: "Claude Opus 5.5",
        modelId: "claude-opus-5-5",
        apiInterface: "anthropic_messages",
        supportsStreaming: true,
        maxOutputTokens: 4096,
        sortOrder: 10,
      },
      {
        id: "anthropic:claude-sonnet-5-5",
        providerConfigId: "anthropic",
        displayName: "Claude Sonnet 5.5",
        modelId: "claude-sonnet-5-5",
        apiInterface: "anthropic_messages",
        supportsStreaming: true,
        maxOutputTokens: 4096,
        sortOrder: 20,
      },
      {
        id: "anthropic:claude-haiku-4-5-20251001",
        providerConfigId: "anthropic",
        displayName: "Claude Haiku 5.5",
        modelId: "claude-haiku-4-5-20251001",
        apiInterface: "anthropic_messages",
        supportsStreaming: true,
        maxOutputTokens: 4096,
        sortOrder: 30,
      },
    ],
  };
}

describe("popup model selectors", () => {
  beforeEach(() => {
    mocks.invoke.mockReset();
    mocks.polish.mockReset();
    mocks.translate.mockReset();
    mocks.handleDragStart.mockReset();

    useSettingsStore.setState({
      settings: makeSettings("anthropic:claude-haiku-4-5-20251001"),
      apiKeyStatus: null,
      aiApiKeyStatus: {},
      isLoading: false,
      error: null,
    });

    usePolishStore.setState({
      lastContext: "peer-discussion",
      lastChannel: "slack-message",
      lastOptions: [],
    });
  });

  it("shows the configured translation default as a real model option", () => {
    render(<TranslationPopup sourceText="hello" onClose={vi.fn()} />);

    const modelSelect = screen.getByDisplayValue("Anthropic - Claude Haiku 5.5 (기본)");
    expect(modelSelect).toHaveAccessibleName("모델");
    expect(screen.getByText("Claude Haiku 5.5")).toBeVisible();
    expect(screen.queryByRole("option", { name: "기본값" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "다시 번역" }));
    expect(mocks.translate).toHaveBeenLastCalledWith("hello", undefined);

    fireEvent.change(modelSelect, { target: { value: "anthropic:claude-opus-5-5" } });
    expect(screen.getByText("Claude Opus 5.5")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "다시 번역" }));
    expect(mocks.translate).toHaveBeenLastCalledWith("hello", "anthropic:claude-opus-5-5");
  });

  it("shows the configured polish default as a real model option", () => {
    render(<PolishPopup sourceText="hello" onClose={vi.fn()} />);

    const modelSelect = screen.getAllByRole("combobox")[2];
    expect(modelSelect).toHaveDisplayValue("Anthropic - Claude Haiku 5.5 (기본)");
    expect(screen.queryByRole("option", { name: "기본값" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "다시 다듬기" }));
    expect(mocks.polish).toHaveBeenLastCalledWith(
      "hello",
      "peer-discussion",
      "slack-message",
      [],
      undefined
    );
  });

  it("keeps compact settings usable on resize and repolishes with the selected options", () => {
    const media = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() };
    vi.stubGlobal("matchMedia", () => media);
    try {
      const onClose = vi.fn();
      render(<PolishPopup sourceText="hello" onClose={onClose} />);
      const resize = media.addEventListener.mock.calls[0]![1];
      media.matches = true;
      act(() => resize());
      expect(screen.queryByRole("combobox")).toBeNull();
      const toggle = screen.getByRole("button", { name: "다듬기 설정" });
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByRole("button", { name: "바꾸기" })).toBeDisabled();
      fireEvent.keyDown(window, { key: "Enter", metaKey: true });
      expect(mocks.invoke).not.toHaveBeenCalledWith("hide_and_paste_text", expect.anything());
      expect(screen.getByRole("combobox", { name: "상황" })).toHaveFocus();
      fireEvent.change(screen.getByRole("combobox", { name: "채널" }), { target: { value: "email" } });
      fireEvent.click(screen.getByRole("checkbox", { name: "더 짧게" }));
      fireEvent.keyDown(window, { key: "Escape" });
      expect(onClose).not.toHaveBeenCalled();
      expect(toggle).toHaveFocus();
      expect(screen.getByRole("button", { name: "바꾸기" })).toBeEnabled();
      expect(screen.getByText("동료와 논의 · 이메일")).toBeVisible();
      fireEvent.click(toggle);
      fireEvent.click(screen.getByRole("button", { name: "다시 다듬기" }));
      expect(mocks.polish).toHaveBeenLastCalledWith("hello", "peer-discussion", "email", ["shorter"], undefined);
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(screen.getByText("다듬어짐")).toBeVisible();
      media.matches = false;
      act(() => resize());
      expect(screen.getByRole("combobox", { name: "채널" })).toHaveValue("email");
      expect(screen.queryByRole("button", { name: "다듬기 설정" })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
