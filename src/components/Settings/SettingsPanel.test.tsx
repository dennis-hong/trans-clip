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

describe("SettingsPanel", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    useSettingsStore.setState({
      settings: null,
      aiApiKeyStatus: {},
      chatgptStatus: null,
      isChatgptLoginPending: false,
      chatgptError: null,
    });
  });

  it("uses the shared permission guide and reflects grants while settings stays open", async () => {
    mockBackend(makeSettings("bearer"));
    const access = {
      granted: false, paneName: "기기 제어 및 데이터 접근", usesPicker: false, onboarding: false,
      restartRequired: false, opening: false, error: "", refresh: vi.fn(),
      dismiss: vi.fn(), open: vi.fn(), restart: vi.fn(),
    };
    const { rerender } = render(<SettingsPanel access={access} />);
    fireEvent.click(await screen.findByRole("button", { name: "시스템 설정에서 허용" }));
    expect(access.open).toHaveBeenCalledOnce();
    expect(screen.getByText(access.paneName)).toBeInTheDocument();
    rerender(<SettingsPanel access={{ ...access, granted: true }} />);
    expect(screen.getByText("허용됨")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "새로고침" }));
    expect(access.refresh).toHaveBeenCalledOnce();
    expect(invokeMock).not.toHaveBeenCalledWith("request_accessibility_permission");
  });

  it("keeps long model names available on the selector and labels the controls", async () => {
    const settings = makeSettings("bearer");
    const name = "LongModelName".repeat(12);
    settings.aiModelProfiles[0].displayName = name;
    mockBackend(settings);
    render(<SettingsPanel />);
    const model = await screen.findByRole("combobox", { name: "기본 모델" });
    expect(model.title).toContain(name);
    expect(screen.getByRole("heading", { name: "서비스 연결 상태" })).toBeInTheDocument();
    expect(screen.getAllByRole("slider")).toHaveLength(3);
  });

  it("opens at the first key, hides public URLs and restores focus and scroll on Escape", async () => {
    mockBackend(makeSettings("bearer"));
    const { container } = render(<SettingsPanel />);
    const opener = await screen.findByRole("button", { name: /고급 설정/ });
    const scroller = container.firstElementChild!;
    scroller.scrollTop = 51;
    fireEvent.click(opener);
    const first = screen.getByLabelText("Anthropic API 키");
    expect(first).toHaveFocus();
    expect(screen.queryByLabelText(/엔드포인트 URL/)).toBeNull();
    scroller.scrollTop = 510;
    fireEvent.keyDown(first, { key: "Escape" });
    expect(opener).toHaveFocus();
    expect(opener).toHaveAttribute("aria-expanded", "false");
    expect(scroller.scrollTop).toBe(51);
    expect(screen.queryByLabelText("Anthropic API 키")).toBeNull();
  });

  it("links a missing key to its service and returns to the same button on collapse", async () => {
    mockBackend(makeSettings("bearer"));
    render(<SettingsPanel />);
    const opener = await screen.findByRole("button", { name: "OpenAI API 키 설정" });
    fireEvent.click(opener);
    expect(screen.getByLabelText("OpenAI API 키")).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "접기" }));
    expect(opener).toHaveFocus();
  });

  it("shows an editable URL only for Gateway and links to the shared key", async () => {
    const settings = makeSettings("bearer");
    settings.aiProviderConfigs[1].endpointMode = "custom";
    mockBackend(settings);
    render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "OpenAI API 키 설정" }));
    expect(screen.getByLabelText("Gateway 공통 API 키")).toHaveFocus();
    expect(screen.getByLabelText("OpenAI 엔드포인트 URL")).toBeEnabled();
    expect(screen.queryByLabelText("Anthropic 엔드포인트 URL")).toBeNull();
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
