import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DownloadEvent } from "@tauri-apps/plugin-updater";
import App from "./App";
import { useSettingsStore, useUpdateStore } from "@/store";

type Listener = (event: { payload: Record<string, unknown> }) => void;
const { check, relaunch, call, handlers } = vi.hoisted(() => ({
  check: vi.fn(), relaunch: vi.fn(), call: vi.fn(), handlers: new Map<string, Listener>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: call }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, handler: Listener) => {
    handlers.set(name, handler);
    return () => handlers.delete(name);
  },
  emit: vi.fn(),
}));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.30" }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    outerSize: async () => ({ width: 2400, height: 560 }), scaleFactor: async () => 2,
    onResized: async () => () => {}, hide: vi.fn(), show: vi.fn(),
  }),
}));
vi.mock("@tauri-apps/plugin-updater", () => ({ check }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch }));

const update = {
  version: "0.1.31", body: "샘플 변경 사항",
  close: vi.fn(async () => {}), download: vi.fn(), install: vi.fn(),
};
const state = useUpdateStore.getState;
let granted: boolean, monitor: boolean, upgraded: boolean, reserved: boolean, reconnect: boolean;

beforeEach(() => {
  granted = monitor = reserved = true;
  upgraded = reconnect = false;
  localStorage.clear();
  handlers.clear();
  vi.clearAllMocks();
  check.mockResolvedValue(update);
  relaunch.mockResolvedValue(null);
  update.download.mockResolvedValue(undefined);
  update.install.mockResolvedValue(undefined);
  useSettingsStore.setState(useSettingsStore.getInitialState());
  useUpdateStore.setState(useUpdateStore.getInitialState());
  call.mockImplementation(async (command: string) => {
    switch (command) {
      case "was_upgraded": return upgraded;
      case "check_accessibility_permission": return { granted, pane: "accessibility" };
      case "needs_onboarding": return false;
      case "start_hotkey_monitor": return monitor;
      case "reserve_update": return reserved;
      case "get_settings": return { aiProviderConfigs: [], aiModelProfiles: [], maxHistoryCount: 50,
        pasteDelayMs: 100, doublePressInterval: 500, needsAiReconnect: reconnect };
      case "get_clipboard_history": return { items: [], total: 0, hasMore: false };
      case "get_image_settings": return { enabled: false, count: 0, bytes: 0 };
      case "get_monitors": return [];
      case "get_current_monitor_index": return 0;
      case "get_ai_api_key": return { exists: false };
      case "get_chatgpt_status": return { signedIn: false };
      default: return null;
    }
  });
});

afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  // Release native update handles between simulated app launches.
  useUpdateStore.setState(useUpdateStore.getInitialState());
  check.mockResolvedValueOnce(null);
  await state().checkForUpdate(true);
  vi.restoreAllMocks();
  localStorage.clear();
});

const button = (name: string) => screen.getByRole("button", { name });
async function boot() {
  render(<App />);
  await screen.findByLabelText("클립보드 히스토리 검색");
}
async function menu() {
  await boot();
  await act(async () => { handlers.get("check_for_updates")!({ payload: {} }); });
  await screen.findByText("TransClip v0.1.30");
}

it("restores the drawer and reloads history on each Dock reopen after hiding", async () => {
  await boot();
  for (const hide of [
    () => fireEvent.click(button("닫기 (ESC)")),
    () => handlers.get("history_hidden")!({ payload: {} }),
  ]) {
    await act(async () => { hide(); });
    expect(screen.queryByLabelText("클립보드 히스토리 검색")).toBeNull();
    call.mockClear();
    await act(async () => { handlers.get("main_window_reopened")!({ payload: {} }); });
    expect(screen.getByLabelText("클립보드 히스토리 검색")).toBeVisible();
    expect(call).toHaveBeenCalledWith("set_drawer_mode", { mode: "expanded" });
    expect(call.mock.calls.filter(([cmd]) => cmd === "get_clipboard_history")).toHaveLength(1);
  }
});

it("recovers on focus without a Dock event and avoids duplicate loads on reopen", async () => {
  await boot();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByLabelText("클립보드 히스토리 검색")).toBeNull();
  call.mockClear();
  await act(async () => { fireEvent.focus(window); });
  expect(screen.getByLabelText("클립보드 히스토리 검색")).toBeVisible();
  await act(async () => { handlers.get("main_window_reopened")!({ payload: {} }); });
  expect(call.mock.calls.filter(([cmd]) => cmd === "get_clipboard_history")).toHaveLength(1);
});

it("keeps the update screen open when macOS restores an active window", async () => {
  await menu();
  await act(async () => { handlers.get("main_window_reopened")!({ payload: {} }); });
  expect(screen.getByText(update.body)).toBeVisible();
  expect(call).not.toHaveBeenCalledWith("set_drawer_mode", { mode: "expanded" });
});

it("opens General from the menu, with the actual release notes and no AI login calls", async () => {
  await menu();
  expect(check).toHaveBeenCalledOnce();
  expect(screen.getByText(update.body)).toBeVisible();
  expect(button("업데이트 및 재시작")).toBeEnabled();
  expect(call).not.toHaveBeenCalledWith("get_chatgpt_status");
  expect(call).toHaveBeenCalledWith("set_drawer_mode", { mode: "full" });
  expect(call).not.toHaveBeenCalledWith("set_drawer_mode", { mode: "expanded" });
});

it("retries a failed manual check and confirms the latest version", async () => {
  check.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(null);
  await menu();
  expect(screen.getByRole("alert")).toHaveTextContent("인터넷 연결");
  fireEvent.click(button("다시 확인"));
  expect(await screen.findByText("최신 버전입니다.")).toBeVisible();
});

it("snoozes only the chosen version and still allows manual checks", async () => {
  await boot();
  await act(() => state().checkForUpdate());
  fireEvent.click(button("새 버전"));
  expect(screen.getByText(update.body)).toBeVisible();
  fireEvent.click(button("내일 알림"));
  expect(screen.queryByRole("button", { name: "새 버전" })).toBeNull();
  await act(() => state().checkForUpdate());
  expect(state().reminderUntil).toBeGreaterThan(Date.now());
  await act(() => state().checkForUpdate(true));
  expect(button("새 버전")).toBeVisible();
  check.mockResolvedValueOnce({ ...update, version: "0.1.32" });
  await act(() => state().checkForUpdate());
  expect(state().reminderUntil).toBe(0);
});

it("keeps an editor intact and lets the user retry after closing it", async () => {
  reserved = false;
  await menu();
  fireEvent.click(button("업데이트 및 재시작"));
  expect(await screen.findByRole("alert")).toHaveTextContent("메모");
  expect(update.download).not.toHaveBeenCalled();
  reserved = true;
  fireEvent.click(button("업데이트 다시 시도"));
  await waitFor(() => expect(relaunch).toHaveBeenCalledOnce());
});

it("shows progress, rejects a bad signature and ignores overlapping checks and installs", async () => {
  await menu();
  update.close.mockClear();
  update.download.mockImplementationOnce(async (notify: (event: DownloadEvent) => void) => {
    notify({ event: "Started", data: { contentLength: 200 } });
    notify({ event: "Progress", data: { chunkLength: 100 } });
    expect(state().progress).toBe(50);
    await state().checkForUpdate(true);
    await state().installUpdate();
    notify({ event: "Finished" });
    throw new Error("invalid signature");
  });
  fireEvent.click(button("업데이트 및 재시작"));
  expect(await screen.findByRole("alert")).toHaveTextContent("서명");
  expect(check).toHaveBeenCalledOnce();
  expect(update.close).not.toHaveBeenCalled();
  expect(update.download).toHaveBeenCalledOnce();
  expect(update.install).not.toHaveBeenCalled();
  expect(call).toHaveBeenCalledWith("reserve_update", { reserve: false });
});

it("rechecks after an installation failure and retries a failed restart without reinstalling", async () => {
  update.install.mockRejectedValueOnce(new Error("read-only"));
  relaunch.mockRejectedValueOnce(new Error("restart"));
  await menu();
  fireEvent.click(button("업데이트 및 재시작"));
  expect(await screen.findByRole("alert")).toHaveTextContent("설치 위치");
  fireEvent.click(button("다시 확인"));
  fireEvent.click(await screen.findByRole("button", { name: "업데이트 및 재시작" }));
  fireEvent.click(await screen.findByRole("button", { name: "다시 시작" }));
  await waitFor(() => expect(relaunch).toHaveBeenCalledTimes(2));
  expect(update.install).toHaveBeenCalledTimes(2);
  expect(update.download).toHaveBeenCalledTimes(2);
});

it("unlocks the editor when macOS accepts a restart request but the app stays open", async () => {
  vi.useFakeTimers();
  await state().checkForUpdate(true);
  await state().installUpdate();
  expect(state().phase).toBe("restarting");
  await vi.advanceTimersByTimeAsync(10000);
  expect(state().phase).toBe("restartRequired");
  expect(call).toHaveBeenCalledWith("reserve_update", { reserve: false });
  expect(update.install).toHaveBeenCalledOnce();
});

it("checks the actual running version before announcing a successful upgrade", async () => {
  localStorage.setItem("transclip.installedVersion", "0.1.31");
  await boot();
  expect(state().completedVersion).toBeNull();
  expect(state().error).toContain("적용되지 않았습니다");
  expect(button("업데이트 확인")).toBeVisible();
});

it("shows only a short confirmation when the upgraded app still has access", async () => {
  upgraded = true;
  await boot();
  expect(await screen.findByText("v0.1.30 업데이트 완료")).toBeVisible();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("rechecks on return and resumes shortcuts without replaying onboarding", async () => {
  upgraded = true;
  granted = false;
  await boot();
  expect(await screen.findByRole("dialog", { name: "접근성 권한을 확인해 주세요" })).toBeVisible();
  expect(screen.queryByText("TransClip 시작하기")).toBeNull();
  fireEvent.click(button("시스템 설정 열기"));
  expect(call).toHaveBeenCalledWith("open_accessibility_settings");
  granted = true;
  await act(async () => { fireEvent.focus(window); });
  expect(call).toHaveBeenCalledWith("start_hotkey_monitor");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(relaunch).not.toHaveBeenCalled();
});

it("offers restart when access is granted but monitoring failed", async () => {
  upgraded = true;
  monitor = false;
  await boot();
  expect(await screen.findByText("단축키를 다시 시작해 주세요")).toBeVisible();
  fireEvent.click(button("다시 시작"));
  expect(relaunch).toHaveBeenCalledOnce();
});

it("shows the migration notice once even when the user defers choosing a provider", async () => {
  reconnect = true;
  await boot();
  expect(await screen.findByText("AI 연결을 다시 선택해 주세요")).toBeVisible();
  fireEvent.click(button("나중에"));
  cleanup();
  await boot();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(useSettingsStore.getState().settings?.needsAiReconnect).toBe(true);
});
