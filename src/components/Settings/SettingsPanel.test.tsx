import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
    preferredModelProfileId: "openai:gpt-6.1-sol",
    autoDetectLanguage: true,
    doublePressInterval: 500,
    translationCacheDays: 30,
    showSourceApp: true,
    popupPosition: "cursor",
    launchAtLogin: false,
    pasteDelayMs: 120,
    aiProviderConfigs: [
      {
        id: "anthropic",
        displayName: "Anthropic",
        providerKind: "anthropic",
        authScheme: "x_api_key",
        enabled: true,
      },
      {
        id: "openai",
        displayName: "OpenAI",
        providerKind: "openai",
        authScheme: openaiAuthScheme,
        enabled: true,
      },
      { id: "google", displayName: "Gemini", providerKind: "google", authScheme: "x_goog_api_key", enabled: true },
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

function mockBackend(settings: UserSettings, saved: string[] = [], signedIn = false) {
  const template = settings.aiModelProfiles[0];
  settings.aiModelProfiles.push(
    { ...template, id: "openai:gpt-6-luna", displayName: "GPT-6 Luna" },
    { ...template, id: "anthropic:claude-sonnet-5-5", providerConfigId: "anthropic", displayName: "Claude Sonnet 5.5" },
    { ...template, id: "google:gemini-3.8-flash", providerConfigId: "google", displayName: "Gemini 3.8 Flash" }
  );
  invokeMock.mockImplementation(async (command, args) => {
    const request = (args as { request?: { provider: string; modelProfileId: string; method: string } })?.request;
    switch (command) {
      case "get_settings":
        return settings;
      case "set_ai_connection":
        return {
          ...settings,
          needsAiReconnect: false,
          preferredModelProfileId: request?.modelProfileId,
          aiProviderConfigs: settings.aiProviderConfigs.map((provider) => provider.id === "openai"
            ? { ...provider, authScheme: request?.method === "chatgpt" ? "chatgpt_oauth" : "bearer" }
            : provider),
        };
      case "get_chatgpt_status":
        return { signedIn, expired: false };
      case "chatgpt_login":
        return { signedIn: true, expired: false, email: "user@example.org" };
      case "get_ai_api_key":
        return { exists: saved.includes(request!.provider) };
      case "set_ai_api_key":
      case "delete_ai_api_key":
        return { success: true };
    }
  });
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

  it("requires confirmation to use an existing key after migrating from a retired connection", async () => {
    mockBackend({ ...makeSettings("bearer"), needsAiReconnect: true }, ["openai"]);
    render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "API 키" }));
    expect(screen.getByText(/기존 연결 지원이 종료/)).toBeVisible();
    expect(screen.queryByLabelText("기본 모델")).toBeNull();
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === "set_ai_connection")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "기본으로 사용" }));
    expect(await screen.findByLabelText("기본 모델")).toBeEnabled();
    expect(screen.queryByText(/기존 연결 지원이 종료/)).toBeNull();
  });

  it("keeps stored images when switching capture off and requires confirmation to clear them", async () => {
    mockBackend(makeSettings("bearer"));
    const original = invokeMock.getMockImplementation()!;
    let enabled = true;
    invokeMock.mockImplementation((cmd, args) => {
      if (cmd === "get_image_settings") return Promise.resolve({ enabled, count: 3, bytes: 1048576 });
      if (cmd === "set_image_capture") enabled = false;
      if (cmd === "get_clipboard_history") return Promise.resolve({ items: [], total: 0, hasMore: false });
      return original(cmd, args);
    });
    render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "클립보드" }));
    const remove = await screen.findByRole("button", { name: "이미지 기록 삭제" });
    fireEvent.click(screen.getByRole("switch", { name: "이미지 기록" }));
    await waitFor(() => expect(remove).toBeEnabled());
    expect(invokeMock).toHaveBeenCalledWith("set_image_capture", { enabled: false });
    fireEvent.click(remove);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("이미지 3개");
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === "clear_image_history")).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "모두 삭제" }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("clear_image_history", { expectedCount: 3 }));
  });

  it("uses the shared permission guide and reflects grants while settings stays open", async () => {
    mockBackend(makeSettings("bearer"));
    const access = {
      granted: false, paneName: "기기 제어 및 데이터 접근", usesPicker: false, onboarding: false,
      restartRequired: false, opening: false, error: "", refresh: vi.fn(),
      dismiss: vi.fn(), open: vi.fn(), restart: vi.fn(),
    };
    const { rerender } = render(<SettingsPanel access={access} />);
    fireEvent.click(await screen.findByRole("button", { name: "단축키 및 권한" }));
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
    mockBackend(settings, ["openai"]);
    render(<SettingsPanel />);
    const model = await screen.findByRole("combobox", { name: "기본 모델" });
    expect(model.title).toContain(name);
    fireEvent.change(model, { target: { value: "openai:gpt-6-luna" } });
    await waitFor(() => expect(model).toHaveValue("openai:gpt-6-luna"));
    expect(invokeMock).toHaveBeenCalledWith("set_ai_connection", {
      request: { method: "apiKey", modelProfileId: "openai:gpt-6-luna" },
    });
  });

  it("only offers the two supported methods and makes ChatGPT the default after sign-in", async () => {
    const settings = makeSettings("bearer");
    settings.preferredModelProfileId = "anthropic:claude-sonnet-5-5";
    mockBackend(settings);
    render(<SettingsPanel />);
    const choices = within(await screen.findByRole("group", { name: "AI 연결 방식" }));
    expect(choices.getAllByRole("button")).toHaveLength(2);
    expect(choices.getByRole("button", { name: "Sign in with ChatGPT" })).toHaveAttribute("aria-pressed", "true");
    expect(choices.getByRole("button", { name: "API 키" })).toBeInTheDocument();
    expect(screen.queryByText(/Gateway|엔드포인트|고급 설정/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "ChatGPT로 로그인" }));
    expect(await screen.findByText("사용 중")).toBeInTheDocument();
    expect(invokeMock).toHaveBeenCalledWith("set_ai_connection", {
      request: { method: "chatgpt", modelProfileId: "openai:gpt-6.1-sol" },
    });
  });

  it("cancels browser login on navigation and ignores a late result", async () => {
    mockBackend(makeSettings("bearer"));
    const original = invokeMock.getMockImplementation()!;
    let finish: (value: unknown) => void = () => {};
    invokeMock.mockImplementation((cmd, args) => cmd === "chatgpt_login"
      ? new Promise((resolve) => { finish = resolve; })
      : original(cmd, args));
    render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "ChatGPT로 로그인" }));
    expect(screen.getByRole("button", { name: "API 키" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "일반" }));
    expect(invokeMock).toHaveBeenCalledWith("cancel_chatgpt_login");
    await act(async () => { finish({ signedIn: true }); });
    expect(invokeMock).not.toHaveBeenCalledWith("set_ai_connection", expect.anything());
  });

  it("switches between a saved OpenAI key and ChatGPT only on explicit selection", async () => {
    mockBackend(makeSettings("chatgpt_oauth"), ["openai"], true);
    render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "API 키" }));
    expect(invokeMock).not.toHaveBeenCalledWith("set_ai_connection", expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "기본으로 사용" }));
    expect(await screen.findByText("사용 중")).toBeInTheDocument();
    expect(invokeMock).toHaveBeenCalledWith("set_ai_connection", {
      request: { method: "apiKey", modelProfileId: "openai:gpt-6.1-sol" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in with ChatGPT" }));
    fireEvent.click(screen.getByRole("button", { name: "기본으로 사용" }));
    expect(await screen.findByText("사용 중")).toBeInTheDocument();
    expect(invokeMock).not.toHaveBeenCalledWith("chatgpt_login");
    expect(invokeMock).not.toHaveBeenCalledWith("chatgpt_logout");
  });

  it.each([
    ["OpenAI", "openai", "openai:gpt-6.1-sol"],
    ["Claude", "anthropic", "anthropic:claude-sonnet-5-5"],
    ["Gemini", "google", "google:gemini-3.8-flash"],
  ])("saves and deletes only the %s key and applies a matching default", async (name, provider, modelProfileId) => {
    mockBackend(makeSettings("chatgpt_oauth"));
    render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "API 키" }));
    const choices = within(screen.getByRole("group", { name: "API 키 서비스" }));
    expect(choices.getAllByRole("button")).toHaveLength(3);
    fireEvent.click(choices.getByRole("button", { name }));
    const field = screen.getByLabelText(name + " API 키");
    expect(field).toHaveAttribute("type", "password");
    fireEvent.change(field, { target: { value: "   example-key-12345 " } });
    fireEvent.click(screen.getByRole("button", { name: "저장하고 사용" }));
    expect(await screen.findByText("사용 중")).toBeInTheDocument();
    expect(invokeMock).toHaveBeenCalledWith("set_ai_api_key", {
      request: { provider }, apiKey: "example-key-12345",
    });
    expect(invokeMock).toHaveBeenCalledWith("set_ai_connection", {
      request: { method: "apiKey", modelProfileId },
    });
    fireEvent.click(screen.getByRole("button", { name: "삭제" }));
    expect(invokeMock).not.toHaveBeenCalledWith("delete_ai_api_key", expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "키 삭제" }));
    expect(await screen.findByLabelText(name + " API 키")).toHaveValue("");
    expect(invokeMock).toHaveBeenCalledWith("delete_ai_api_key", { request: { provider } });
  });

  it("keeps failed saves inactive and drops unsaved input when switching provider", async () => {
    mockBackend(makeSettings("bearer"));
    const original = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd, args) => cmd === "set_ai_api_key"
      ? Promise.resolve({ success: false, error: { message: "잘못된 키" } })
      : original(cmd, args));
    render(<SettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "API 키" }));
    fireEvent.change(screen.getByLabelText("OpenAI API 키"), { target: { value: "short" } });
    fireEvent.click(screen.getByRole("button", { name: "저장하고 사용" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("잘못된 키");
    expect(invokeMock).not.toHaveBeenCalledWith("set_ai_connection", expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "Claude" }));
    expect(screen.getByLabelText("Claude API 키")).toHaveValue("");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
