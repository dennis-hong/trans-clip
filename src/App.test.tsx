import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { useSettingsStore } from "@/store";

type TauriListenEvent = {
  payload: Record<string, unknown>;
};

type ListenerCallback = (event: TauriListenEvent) => void;

const listeners = new Map<string, ListenerCallback>();
const invokeMock = vi.fn();
const listenMock = vi.fn((eventName: string, callback: ListenerCallback) => {
  listeners.set(eventName, callback);
  return Promise.resolve(() => {
    listeners.delete(eventName);
  });
});
const hideMock = vi.fn();
const onResizedMock = vi.fn(() => Promise.resolve(() => {}));
const scaleFactorMock = vi.fn(() => Promise.resolve(1));
const relaunchMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: (...args: unknown[]) => listenMock(...args),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    hide: hideMock,
    onResized: onResizedMock,
    scaleFactor: scaleFactorMock,
  }),
}));

vi.mock("@tauri-apps/plugin-process", () => ({
  relaunch: (...args: unknown[]) => relaunchMock(...args),
}));

vi.mock("@/components/DrawerPanel", () => ({
  DrawerPanel: ({ onTranslate, onPolish, onClose }: { onTranslate?: (text: string) => void; onPolish?: (text: string) => void; onClose?: () => void }) => (
    <div data-testid="drawer-panel">
      <button data-testid="drawer-translate" onClick={() => onTranslate?.("from-history")}>translate</button>
      <button data-testid="drawer-polish" onClick={() => onPolish?.("from-history")}>polish</button>
      <button data-testid="drawer-close" onClick={() => onClose?.()}>close</button>
    </div>
  ),
}));

vi.mock("@/components/TranslationPopup", () => ({
  TranslationPopup: ({ sourceText, onClose }: { sourceText: string; onClose: () => void }) => (
    <div data-testid="translation-popup">
      <span>{sourceText}</span>
      <button data-testid="translation-close" onClick={onClose}>close</button>
    </div>
  ),
}));

vi.mock("@/components/PolishPopup", () => ({
  PolishPopup: ({ sourceText, onClose }: { sourceText: string; onClose: () => void }) => (
    <div data-testid="polish-popup">
      <span>{sourceText}</span>
      <button data-testid="polish-close" onClick={onClose}>close</button>
    </div>
  ),
}));

function emit(eventName: string, payload: Record<string, unknown>) {
  const callback = listeners.get(eventName);
  if (!callback) {
    throw new Error(`No listener registered for ${eventName}`);
  }
  callback({ payload });
}

describe("App", () => {
  beforeEach(() => {
    listeners.clear();
    useSettingsStore.setState(useSettingsStore.getInitialState());
    invokeMock.mockReset();
    listenMock.mockClear();
    hideMock.mockReset();
    onResizedMock.mockReset();
    onResizedMock.mockImplementation(() => Promise.resolve(() => {}));
    scaleFactorMock.mockReset();
    scaleFactorMock.mockResolvedValue(1);
    relaunchMock.mockReset();

    invokeMock.mockImplementation((command: string) => {
      if (command === "check_accessibility_permission") {
        return Promise.resolve({ granted: true, pane: "accessibility" });
      }
      if (command === "start_hotkey_monitor") return Promise.resolve(true);
      if (command === "move_to_monitor" || command === "set_drawer_mode") {
        return Promise.resolve(null);
      }
      return Promise.resolve(null);
    });
  });

  it("skips the guide when trusted and does not start monitoring twice on focus", async () => {
    render(<App />);
    await screen.findByTestId("drawer-panel");
    await act(async () => { fireEvent.focus(window); });
    expect(invokeMock).toHaveBeenCalledWith("show_startup_window", { onboarding: false });
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "start_hotkey_monitor")).toHaveLength(1);
    expect(invokeMock).not.toHaveBeenCalledWith("open_accessibility_settings");
  });

  it("offers AI setup on a fresh install even with access granted and saves the chosen key", async () => {
    const settings = {
      preferredModelProfileId: "anthropic:claude-haiku-5-5",
      aiProviderConfigs: [{ id: "google", providerKind: "google", authScheme: "x_goog_api_key" }],
      aiModelProfiles: [{ id: "google:gemini-3.8-flash", providerConfigId: "google", displayName: "Gemini 3.8 Flash" }],
    };
    let newInstall = true;
    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "needs_onboarding": return newInstall;
        case "complete_onboarding": newInstall = false; return;
        case "check_accessibility_permission": return { granted: true, pane: "accessibility" };
        case "start_hotkey_monitor": return true;
        case "get_settings": return settings;
        case "get_chatgpt_status": return { signedIn: false };
        case "get_ai_api_key": return { exists: false };
        case "set_ai_api_key": return { success: true };
        case "set_ai_connection": return { ...settings, preferredModelProfileId: "google:gemini-3.8-flash" };
      }
    });
    const first = render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "API 키" }));
    expect(invokeMock).not.toHaveBeenCalledWith("open_accessibility_settings");
    fireEvent.click(screen.getByRole("button", { name: "Gemini" }));
    fireEvent.click(screen.getByRole("button", { name: "Gemini 키 발급" }));
    expect(invokeMock).toHaveBeenCalledWith("open_api_key_page", { request: { provider: "google" } });
    fireEvent.change(screen.getByLabelText("Gemini API 키"), { target: { value: "example-only-key" } });
    fireEvent.click(screen.getByRole("button", { name: "저장하고 사용" }));
    fireEvent.click(await screen.findByRole("button", { name: "TransClip 시작하기" }));
    await screen.findByTestId("drawer-panel");
    expect(invokeMock).toHaveBeenCalledWith("complete_onboarding");
    first.unmount();
    render(<App />);
    expect(await screen.findByTestId("drawer-panel")).toBeInTheDocument();
  });

  it("waits for real permission after the native guide and restores the drawer on Continue", async () => {
    let granted = false;
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "check_accessibility_permission") return { granted, pane: "deviceControl" };
      return command === "needs_onboarding" || command === "start_hotkey_monitor";
    });
    render(<App />);
    expect(await screen.findByText("기기 제어 및 데이터 접근")).toBeInTheDocument();
    expect(screen.getByText(/드래그하세요/)).toBeInTheDocument();
    expect(invokeMock).toHaveBeenCalledWith("show_startup_window", { onboarding: true });
    expect(invokeMock).not.toHaveBeenCalledWith("open_accessibility_settings");
    fireEvent.click(screen.getByRole("button", { name: "시스템 설정에서 허용하기" }));
    expect(invokeMock).toHaveBeenCalledWith("open_accessibility_settings");
    await act(async () => { fireEvent.focus(window); });
    expect(screen.queryByText("허용 완료")).toBeNull();
    expect(invokeMock).not.toHaveBeenCalledWith("start_hotkey_monitor");
    granted = true;
    fireEvent.focus(window);
    expect(await screen.findByText("허용 완료")).toBeInTheDocument();
    expect(invokeMock).toHaveBeenCalledWith("start_hotkey_monitor");
    fireEvent.click(screen.getByRole("button", { name: "계속" }));
    expect(await screen.findByText("AI 연결 방식을 선택하세요")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "나중에 설정" }));
    expect(invokeMock).toHaveBeenCalledWith("complete_onboarding");
    expect(await screen.findByTestId("drawer-panel")).toBeInTheDocument();
    expect(invokeMock).toHaveBeenCalledWith("show_startup_window", { onboarding: false });
  });

  it("uses the app picker on newer macOS and remembers a deferral across restarts", async () => {
    let firstRun = true;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "check_accessibility_permission") return { granted: false, pane: "appPicker" };
      if (cmd === "needs_onboarding") return firstRun;
      if (cmd === "complete_onboarding") firstRun = false;
      return null;
    });
    const first = render(<App />);
    expect(await screen.findByText("시스템 및 앱 보호 무시")).toBeInTheDocument();
    expect(screen.getByText(/＋를 누르고/)).toBeInTheDocument();
    expect(screen.queryByText(/드래그/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "이 단계 건너뛰기" }));
    expect(await screen.findByText("AI 연결 방식을 선택하세요")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "나중에 설정" }));
    await screen.findByTestId("drawer-panel");
    first.unmount();
    render(<App />);
    expect(await screen.findByTestId("drawer-panel")).toBeInTheDocument();
    expect(invokeMock).not.toHaveBeenCalledWith("start_hotkey_monitor");
  });

  it("offers a restart only when the hotkey monitor cannot start after a grant", async () => {
    let granted = false;
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "check_accessibility_permission" ? { granted, pane: "accessibility" } : cmd === "needs_onboarding");
    render(<App />);
    await screen.findByText("손쉬운 사용");
    granted = true;
    fireEvent.focus(window);
    const restart = await screen.findByRole("button", { name: "TransClip 재시작" });
    expect(screen.queryByText("계속")).toBeNull();
    expect(relaunchMock).not.toHaveBeenCalled();
    fireEvent.click(restart);
    expect(relaunchMock).toHaveBeenCalledOnce();
  });

  it("lets tray actions leave onboarding without reopening the drawer after close", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "needs_onboarding" ? true : { granted: false, pane: "deviceControl" });
    render(<App />);
    await screen.findByText("TransClip 시작하기");
    act(() => { emit("main_window_reopened", {}); });
    expect(screen.getByText("TransClip 시작하기")).toBeVisible();
    act(() => { emit("open_settings", {}); });
    fireEvent.click(await screen.findByTestId("drawer-close"));
    await waitFor(() => expect(hideMock).toHaveBeenCalledOnce());
    expect(screen.queryByText("TransClip 시작하기")).toBeNull();
    expect(invokeMock).not.toHaveBeenCalledWith("show_startup_window", { onboarding: false });
  });

  it("leaves the guide retryable if macOS cannot open settings", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === "needs_onboarding") return true;
        if (cmd === "open_accessibility_settings") throw new Error("Unavailable");
        return { granted: false, pane: "accessibility" };
      });
      render(<App />);
      const open = await screen.findByRole("button", { name: "시스템 설정에서 허용하기" });
      fireEvent.click(open);
      expect(await screen.findByRole("alert")).toHaveTextContent("시스템 설정을 열 수 없습니다");
      expect(open).toBeEnabled();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(await screen.findByTestId("drawer-panel")).toBeInTheDocument();
    } finally {
      error.mockRestore();
    }
  });

  it("shows translation popup from double copy and hides window on close", async () => {
    await act(async () => {
      render(<App />);
    });

    await waitFor(() => {
      expect(listenMock).toHaveBeenCalled();
    });

    act(() => {
      emit("double_copy_detected", { text: "hello" });
    });

    expect(await screen.findByTestId("translation-popup")).toBeInTheDocument();
    act(() => { emit("main_window_reopened", {}); });
    expect(screen.getByText("hello")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("translation-close"));

    await waitFor(() => {
      expect(hideMock).toHaveBeenCalledTimes(1);
    });
  });

  it("returns to history when closing popup opened from history", async () => {
    await act(async () => {
      render(<App />);
    });

    await waitFor(() => {
      expect(listenMock).toHaveBeenCalled();
    });

    act(() => {
      emit("show_history", {});
    });
    expect(await screen.findByTestId("drawer-panel")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("drawer-translate"));
    expect(await screen.findByTestId("translation-popup")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("translation-close"));

    await waitFor(() => {
      expect(screen.getByTestId("drawer-panel")).toBeInTheDocument();
    });
    expect(hideMock).not.toHaveBeenCalled();
  });
});
