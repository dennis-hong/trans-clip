import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useSettingsStore } from "@/store";
import type { AuthScheme, UserSettings } from "@/types";
import { SettingsPanel } from "./SettingsPanel";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: () => Promise.resolve("0.0.0-test"),
}));

vi.mock("@tauri-apps/plugin-process", () => ({
  relaunch: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-updater", () => ({
  check: vi.fn(() => Promise.resolve(null)),
}));

const invokeMock = vi.mocked(invoke);

function makeSettings(openaiAuthScheme: AuthScheme): UserSettings {
  return {
    maxHistoryCount: 50,
    preferredModel: "gpt-6.1-sol",
    preferredModelProfileId: "openai:gpt-6.1-sol",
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
      {
        id: "openai",
        displayName: "OpenAI",
        providerKind: "openai",
        endpointMode: "public",
        baseUrl: "https://api.openai.com/v1",
        authScheme: openaiAuthScheme,
        enabled: true,
      },
    ],
    aiModelProfiles: [
      {
        id: "openai:gpt-6.1-sol",
        providerConfigId: "openai",
        displayName: "GPT-6.1 Sol",
        modelId: "gpt-6.1-sol",
        apiInterface: "openai_responses",
        supportsStreaming: true,
        maxOutputTokens: 4096,
        sortOrder: 100,
      },
    ],
  };
}

function mockBackend(settings: UserSettings) {
  invokeMock.mockImplementation((command) => {
    switch (command) {
      case "get_settings":
      case "update_ai_provider_config":
        return Promise.resolve(settings);
      case "get_chatgpt_status":
        return Promise.resolve({ signedIn: false, expired: false, email: null });
      case "check_accessibility_permission":
        return Promise.resolve({ granted: true });
      case "get_api_key":
      case "get_ai_api_key":
        return Promise.resolve({ exists: false });
      default:
        return Promise.resolve(undefined);
    }
  });
}

async function openAdvanced() {
  fireEvent.click(await screen.findByRole("button", { name: /고급 설정/ }));
}

describe("SettingsPanel ChatGPT connection", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    useSettingsStore.setState({
      settings: null,
      chatgptStatus: null,
      isChatgptLoginPending: false,
      chatgptError: null,
    });
  });

  it("offers ChatGPT sign-in for OpenAI only", async () => {
    mockBackend(makeSettings("bearer"));
    render(<SettingsPanel />);
    await openAdvanced();

    const openai = screen.getByRole("group", { name: "OpenAI 연결 방식" });
    expect(within(openai).getByRole("button", { name: "ChatGPT" })).toBeInTheDocument();
    const anthropic = screen.getByRole("group", { name: "Anthropic 연결 방식" });
    expect(within(anthropic).queryByRole("button", { name: "ChatGPT" })).toBeNull();
  });

  it("switches OpenAI to ChatGPT sign-in", async () => {
    mockBackend(makeSettings("bearer"));
    render(<SettingsPanel />);
    await openAdvanced();

    const openai = screen.getByRole("group", { name: "OpenAI 연결 방식" });
    fireEvent.click(within(openai).getByRole("button", { name: "ChatGPT" }));

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("update_ai_provider_config", {
        request: {
          id: "openai",
          endpointMode: "public",
          baseUrl: "https://api.openai.com/v1",
          enabled: true,
          authScheme: "chatgpt_oauth",
        },
      })
    );
  });

  it("shows the sign-in button instead of an API key field in ChatGPT mode", async () => {
    mockBackend(makeSettings("chatgpt_oauth"));
    render(<SettingsPanel />);
    await openAdvanced();

    expect(screen.getByRole("button", { name: "ChatGPT로 로그인" })).toBeInTheDocument();
    expect(screen.queryByLabelText("OpenAI 엔드포인트 URL")).toBeNull();
    const openai = screen.getByRole("group", { name: "OpenAI 연결 방식" });
    expect(within(openai).getByRole("button", { name: "ChatGPT" })).toHaveAttribute(
      "aria-pressed",
      "true"
    );

    fireEvent.click(within(openai).getByRole("button", { name: "Public" }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        "update_ai_provider_config",
        expect.objectContaining({
          request: expect.objectContaining({ authScheme: "bearer", endpointMode: "public" }),
        })
      )
    );
  });
});
