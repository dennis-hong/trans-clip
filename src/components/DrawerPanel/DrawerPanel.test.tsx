import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DrawerPanel } from "./DrawerPanel";
import { useClipboardStore } from "@/store";
import type { TextClip } from "@/types";

const invokeMock = vi.fn();
type Listener = (event: { payload: Record<string, string> }) => void;
const listeners = new Map<string, Listener>();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, listener: Listener) => {
    listeners.set(name, listener);
    return Promise.resolve(() => listeners.delete(name));
  },
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    outerSize: () => Promise.resolve({ width: 2400, height: 560 }),
    scaleFactor: () => Promise.resolve(2),
    onResized: () => Promise.resolve(() => {}),
  }),
}));

vi.mock("@/components/Settings/SettingsPanel", () => ({ SettingsPanel: () => null }));

function makeItem(id: string, content: string, isPinned = false): TextClip {
  return {
    kind: "text",
    id,
    content,
    contentPreview: content,
    copiedAt: new Date().toISOString(),
    isPinned,
    metadata: { characterCount: content.length, wordCount: 1 },
  };
}

const ITEMS = [makeItem("a", "first note"), makeItem("b", "second note")];

function setClipboardCalls() {
  return invokeMock.mock.calls.filter(([command]) => command === "set_clipboard");
}

async function renderPanel(props: Partial<React.ComponentProps<typeof DrawerPanel>> = {}) {
  render(<DrawerPanel isStealthMode onClose={vi.fn()} {...props} />);
  // Wait for the mocked history to land in the strip.
  await screen.findByRole("button", { name: "메모 first note 복사" });
  return screen.getByLabelText("클립보드 히스토리 검색") as HTMLInputElement;
}

describe("DrawerPanel history actions", () => {
  beforeEach(() => {
    listeners.clear();
    invokeMock.mockReset();
    invokeMock.mockImplementation((command: string, args?: { searchQuery?: string }) => {
      switch (command) {
        case "get_clipboard_history": {
          const items = ITEMS.filter((item) => item.content.includes(args?.searchQuery ?? ""));
          return Promise.resolve({ items, total: items.length, hasMore: false });
        }
        case "get_glossary_entries":
          return Promise.resolve({ entries: [], total: 0 });
        case "get_monitors":
          return Promise.resolve([]);
        case "get_current_monitor_index":
          return Promise.resolve(0);
        default:
          return Promise.resolve(null);
      }
    });
    useClipboardStore.setState(useClipboardStore.getInitialState());
    // jsdom does not implement element scrolling.
    Element.prototype.scrollBy = vi.fn();
  });

  it("copies a protected card by ID only, without editing or sending the key to AI", async () => {
    const translate = vi.fn();
    const polish = vi.fn();
    await renderPanel({ onTranslate: translate, onPolish: polish });
    const item = { ...makeItem("secret-id", "••••••••"), protected: true, contentPreview: "OpenAI API 키" };
    act(() => { useClipboardStore.setState({ items: [item] }); });
    const card = await screen.findByRole("button", { name: "메모 🔒 OpenAI API 키 복사" });
    expect(screen.getByText(/암호화된 기록/)).toBeVisible();
    fireEvent.keyDown(window, { code: "Digit1", shiftKey: true });
    fireEvent.keyDown(window, { code: "Digit1", ctrlKey: true });
    expect(translate).not.toHaveBeenCalled();
    expect(polish).not.toHaveBeenCalled();
    fireEvent.click(card);
    await screen.findByText("클립보드에 복사됨!");
    expect(invokeMock).toHaveBeenCalledWith("copy_protected_clip", { id: "secret-id", paste: false });
    expect(setClipboardCalls()).toHaveLength(0);
  });

  describe("image clips", () => {
    const image = { kind: "image", id: "image-a", width: 1440, height: 900, imageSize: 64000,
      copiedAt: new Date().toISOString(), isPinned: false, sourceApp: "Safari" };
    const createUrl = vi.fn(() => "blob:test");
    const revokeUrl = vi.fn();
    const saveImage = vi.fn<() => Promise<boolean>>();

    beforeEach(() => {
      saveImage.mockReset().mockResolvedValue(true);
      vi.stubGlobal("URL", class extends URL {
        static createObjectURL = createUrl;
        static revokeObjectURL = revokeUrl;
      });
      const original = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "get_clipboard_history") {
          const items = args.kind === "text" ? ITEMS : args.kind === "image" ? [image] : [ITEMS[0], image];
          return Promise.resolve({ items, total: items.length, hasMore: false });
        }
        if (cmd === "get_image_settings") return Promise.resolve({ enabled: true, count: 1, bytes: 65000 });
        if (cmd === "get_clip_image") return Promise.resolve(new ArrayBuffer(4));
        if (cmd === "save_clip_image") return saveImage();
        return original(cmd, args);
      });
    });

    afterEach(() => {
      cleanup();
      vi.unstubAllGlobals();
    });

    it("opens Space preview without copying and restores focus and scroll on Escape", async () => {
      const onClose = vi.fn();
      const { unmount } = render(<DrawerPanel isStealthMode onClose={onClose} />);
      const card = await screen.findByRole("button", { name: /이미지 1440 × 900/ });
      card.focus();
      fireEvent.keyDown(card, { key: " ", code: "Space" });
      const dialog = await screen.findByRole("dialog", { name: "이미지 미리보기" });
      expect(invokeMock).toHaveBeenCalledWith("get_clip_image", { id: image.id, preview: true, regenerate: false });
      expect(dialog).toHaveTextContent("Safari");
      expect(invokeMock.mock.calls.some(([cmd]) => cmd === "copy_clip_image")).toBe(false);
      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(card).toHaveFocus();
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).toBeNull();
      unmount();
      expect(revokeUrl).toHaveBeenCalledWith("blob:test");
    });

    it("saves the selected image by ID without copying, closing or changing the filter", async () => {
      const onClose = vi.fn();
      await renderPanel({ onClose });
      fireEvent.click(screen.getByRole("button", { name: "이미지" }));
      fireEvent.click(await screen.findByRole("button", { name: "이미지 파일로 저장" }));
      expect(await screen.findByText("PNG 파일로 저장했습니다.")).toBeVisible();
      expect(invokeMock).toHaveBeenCalledWith("save_clip_image", { id: image.id });
      expect(invokeMock.mock.calls.some(([cmd]) => cmd === "copy_clip_image")).toBe(false);
      expect(useClipboardStore.getState().filter).toBe("image");
      expect(onClose).not.toHaveBeenCalled();
    });

    it("keeps the preview open after cancellation and lets the user retry a failed save", async () => {
      await renderPanel();
      fireEvent.click(screen.getByRole("button", { name: "이미지 미리보기" }));
      const preview = await screen.findByRole("dialog");
      const save = within(preview).getByRole("button", { name: "이미지 파일로 저장" });
      saveImage.mockResolvedValueOnce(false).mockRejectedValueOnce("저장 위치를 확인해 주세요.");
      fireEvent.click(save);
      await waitFor(() => expect(save).toBeEnabled());
      expect(screen.queryByText("PNG 파일로 저장했습니다.")).toBeNull();
      fireEvent.click(save);
      expect(await within(preview).findByText("저장 위치를 확인해 주세요.")).toBeVisible();
      fireEvent.keyDown(preview, { code: "KeyS", metaKey: true });
      expect(await within(preview).findByText("PNG 파일로 저장했습니다.")).toBeVisible();
      expect(saveImage).toHaveBeenCalledTimes(3);
      expect(invokeMock.mock.calls.some(([cmd]) => cmd === "copy_clip_image")).toBe(false);
    });

    it("opens one save dialog for Command-S on a focused image and ignores key repeats", async () => {
      const search = await renderPanel();
      const card = screen.getByRole("button", { name: /이미지 1440/ });
      const save = screen.getByRole("button", { name: "이미지 파일로 저장" });
      const shortcut = { code: "KeyS", metaKey: true };
      fireEvent.keyDown(search, shortcut);
      card.focus();
      fireEvent.keyDown(card, { ...shortcut, repeat: true });
      fireEvent.keyDown(card, { ...shortcut, isComposing: true });
      expect(saveImage).not.toHaveBeenCalled();
      let finish!: (saved: boolean) => void;
      saveImage.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      fireEvent.keyDown(card, shortcut);
      expect(save).toBeDisabled();
      fireEvent.keyDown(card, shortcut);
      expect(saveImage).toHaveBeenCalledOnce();
      await act(async () => { finish(false); });
      expect(save).toBeEnabled();
      expect(card).toHaveFocus();
    });

    it("uses filtered numbers for binary copies and excludes images from text shortcuts", async () => {
      const translate = vi.fn();
      const polish = vi.fn();
      await renderPanel({ onTranslate: translate, onPolish: polish });
      fireEvent.click(screen.getByRole("button", { name: "이미지" }));
      await screen.findByRole("button", { name: /이미지 1440/ });
      expect(screen.queryByRole("button", { name: "새 메모 만들기" })).toBeNull();
      fireEvent.keyDown(window, { code: "Digit1", shiftKey: true });
      fireEvent.keyDown(window, { code: "Digit1", ctrlKey: true });
      expect(translate).not.toHaveBeenCalled();
      expect(polish).not.toHaveBeenCalled();
      fireEvent.keyDown(window, { code: "Digit1" });
      await screen.findByText("클립보드에 복사됨!");
      expect(invokeMock).toHaveBeenCalledWith("copy_clip_image", { id: image.id, paste: false });
      expect(setClipboardCalls()).toHaveLength(0);
    });

    it("sends only the clip ID for direct paste and keeps failure visible", async () => {
      const onClose = vi.fn();
      await renderPanel({ onClose });
      fireEvent.click(screen.getByRole("button", { name: "이미지 미리보기" }));
      const preview = await screen.findByRole("dialog");
      invokeMock.mockRejectedValueOnce("클립보드가 바뀌어 붙여넣기를 중단했습니다.");
      fireEvent.click(within(preview).getByRole("button", { name: "붙여넣기" }));
      await screen.findByText(/클립보드가 바뀌어/);
      expect(invokeMock).toHaveBeenCalledWith("copy_clip_image", { id: image.id, paste: true });
      expect(onClose).not.toHaveBeenCalled();
    });

    async function openEmptyImageHistory(enabled: boolean) {
      const original = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((cmd, args) => {
        if (cmd === "get_clipboard_history" && args.kind === "image") {
          return Promise.resolve({ items: [], total: 0, hasMore: false });
        }
        if (cmd === "get_image_settings") return Promise.resolve({ enabled, count: 0, bytes: 0 });
        if (cmd === "set_image_capture") enabled = args.enabled;
        return original(cmd, args);
      });
      await renderPanel();
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "이미지" }));
      });
    }

    it("shows the screenshot shortcut without an activation prompt when recording is on", async () => {
      await openEmptyImageHistory(true);
      await screen.findByText(/화면 일부를 복사/);
      expect(screen.queryByRole("button", { name: "이미지 기록 켜기" })).toBeNull();
    });

    it("lets users turn image recording back on from the image filter", async () => {
      await openEmptyImageHistory(false);
      fireEvent.click(await screen.findByRole("button", { name: "이미지 기록 켜기" }));
      await screen.findByText(/화면 일부를 복사/);
      expect(invokeMock).toHaveBeenCalledWith("set_image_capture", { enabled: true });
    });
  });

  it("retries a failed page in place and focuses the first new card without copying", async () => {
    invokeMock.mockResolvedValueOnce({ items: ITEMS.slice(0, 1), total: 2, hasMore: true });
    await renderPanel();
    const toolbar = within(screen.getByRole("banner"));
    invokeMock.mockRejectedValueOnce("temporary failure");
    fireEvent.click(toolbar.getByRole("button", { name: "1 / 2개 · 더 보기" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("다음 기록을 불러오지 못했습니다");
    expect(screen.getByRole("button", { name: "메모 first note 복사" })).toBeInTheDocument();
    invokeMock.mockResolvedValueOnce({ items: ITEMS.slice(1), total: 2, hasMore: false });
    fireEvent.click(screen.getByRole("button", { name: "다시 불러오기" }));
    expect(await screen.findByRole("button", { name: "메모 second note 복사" })).toHaveFocus();
    expect(toolbar.getByText("2개")).toBeInTheDocument();
    expect(screen.queryByText(/더 보기/)).toBeNull();
    expect(setClipboardCalls()).toHaveLength(0);
  });

  it("dismisses shortcut help before the drawer and returns keyboard focus", async () => {
    const onClose = vi.fn();
    const search = await renderPanel({ onClose });
    const trigger = screen.getByRole("button", { name: "단축키 보기" });
    expect(screen.queryByText("어디서나")).toBeNull();
    fireEvent.mouseEnter(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);
    const help = screen.getByRole("region", { name: "단축키 도움말" });
    expect(help).toHaveFocus();
    expect(within(help).getAllByRole("listitem")).toHaveLength(12);
    expect(within(help).getByText("⌘S").closest("li")).toHaveTextContent("선택한 이미지 파일로 저장");
    fireEvent.keyDown(help, { key: "1", code: "Digit1" });
    expect(setClipboardCalls()).toHaveLength(0);
    fireEvent.keyDown(help, { key: "Escape" });
    expect(trigger).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByText("히스토리에서")).toBeNull();
    fireEvent.click(trigger);
    fireEvent.pointerDown(search);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("uses the latest query for delayed clipboard updates, editor saves and number keys", async () => {
    const search = await renderPanel();
    listeners.get("clipboard_changed")!({ payload: {} });
    fireEvent.change(search, { target: { value: "second" } });
    await screen.findByText("검색 결과 1개");
    const queries = () => invokeMock.mock.calls
      .filter(([cmd]) => cmd === "get_clipboard_history")
      .map(([, args]) => args.searchQuery);
    await waitFor(() => expect(queries()).toEqual([undefined, "second", "second"]));
    await act(async () => listeners.get("postit_saved")!({ payload: { mode: "edit" } }));
    expect(queries()).toEqual([undefined, "second", "second", "second"]);
    expect(search).toHaveValue("second");
    expect(screen.queryByRole("button", { name: "메모 first note 복사" })).toBeNull();
    fireEvent.keyDown(window, { key: "1", code: "Digit1" });
    await screen.findByText("클립보드에 복사됨!");
    expect(setClipboardCalls()).toEqual([["set_clipboard", { text: "second note" }]]);
  });

  it("does not expose cards or shortcuts from another query during a failed search", async () => {
    const search = await renderPanel();
    invokeMock.mockRejectedValueOnce("database unavailable");
    fireEvent.change(search, { target: { value: "second" } });
    fireEvent.keyDown(window, { key: "1", code: "Digit1" });
    expect(setClipboardCalls()).toHaveLength(0);
    expect(await screen.findByRole("alert")).toHaveTextContent("기록을 불러올 수 없습니다");
    expect(screen.queryByText("검색 결과가 없습니다")).toBeNull();
    expect(screen.queryByText("검색 결과 0개")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "다시 불러오기" }));
    await screen.findByText("검색 결과 1개");
    expect(search).toHaveValue("second");
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.change(search, { target: { value: "missing" } });
    await screen.findByText("검색 결과가 없습니다");
    expect(screen.getByText("검색 결과 0개")).toBeVisible();
  });

  it("distinguishes failed first load from an empty history and recovers on retry", async () => {
    invokeMock.mockRejectedValueOnce("unavailable");
    render(<DrawerPanel isStealthMode />);
    await screen.findByText("기록을 불러올 수 없습니다");
    expect(screen.queryByText("새 메모를 만들어보세요")).toBeNull();
    expect(screen.queryByText("0개")).toBeNull();
    invokeMock.mockResolvedValueOnce({ items: [], total: 0, hasMore: false });
    fireEvent.click(screen.getByRole("button", { name: "다시 불러오기" }));
    await screen.findByText("새 메모를 만들어보세요");
    expect(screen.getByText("0개")).toBeVisible();
  });

  it("retains matching cards when a refresh fails and retries with the filter", async () => {
    const search = await renderPanel();
    fireEvent.change(search, { target: { value: "second" } });
    await screen.findByText("검색 결과 1개");
    invokeMock.mockRejectedValueOnce("unavailable");
    await act(async () => listeners.get("postit_saved")!({ payload: { mode: "create" } }));
    expect(screen.getByText("기록을 갱신하지 못했습니다")).toBeVisible();
    expect(screen.getByRole("button", { name: "메모 second note 복사" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "다시 불러오기" }));
    await screen.findByText("검색 결과 1개");
    expect(screen.queryByText("기록을 갱신하지 못했습니다")).toBeNull();
  });

  it("keeps Esc inside the glossary editor and returns focus to the toolbar", async () => {
    const onClose = vi.fn();
    await renderPanel({ onClose });
    fireEvent.click(screen.getByRole("button", { name: "용어집" }));
    const opener = await screen.findByRole("button", { name: "추가" });
    await screen.findByText("용어집이 비어있습니다");
    fireEvent.click(opener);
    const dialog = within(screen.getByRole("dialog"));
    const input = dialog.getByRole("textbox", { name: "용어" });
    const submit = dialog.getByRole("button", { name: "추가" });
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    expect(submit).toHaveFocus();
    fireEvent.keyDown(submit, { key: "Tab" });
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(opener, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("opens the editor once from the labeled edit icon without copying or hiding the drawer", async () => {
    const onClose = vi.fn();
    await renderPanel({ onClose });
    const edit = screen.getAllByRole("button", { name: "편집" })[0]!;
    expect(edit).toHaveAttribute("title", "편집");
    expect(edit).not.toHaveTextContent("편집");
    fireEvent.click(edit, { detail: 1 });
    fireEvent.click(edit, { detail: 2 });
    fireEvent.doubleClick(edit);

    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "open_postit_editor")).toEqual([
      ["open_postit_editor", { mode: "edit", itemId: "a" }],
    ]);
    expect(setClipboardCalls()).toHaveLength(0);
    expect(onClose).not.toHaveBeenCalled();
  });

  describe("display changes", () => {
    const laptop = { name: "Laptop" };
    const docked = [{ name: "Left" }, laptop, { name: "Right" }];
    let displays: typeof docked;
    let index: number;

    beforeEach(() => {
      displays = [laptop];
      index = 0;
      const original = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation((command, args) => {
        if (command === "get_monitors") return Promise.resolve(displays);
        if (command === "get_current_monitor_index") return Promise.resolve(index);
        return original(command, args);
      });
    });

    const notify = () => act(async () => {
      listeners.get("monitors_changed")!({ payload: {} });
    });

    it("adds and removes both the buttons and shortcuts while the drawer stays open", async () => {
      await renderPanel();
      expect(screen.queryByLabelText("모니터 선택")).toBeNull();
      displays = docked;
      index = 1;
      await notify();
      const selector = within(screen.getByRole("group", { name: "모니터 선택" }));
      expect(selector.getAllByRole("button")).toHaveLength(3);
      expect(selector.getByRole("button", { name: "2" })).toHaveAttribute("aria-pressed", "true");
      fireEvent.click(selector.getByRole("button", { name: "1" }));
      await waitFor(() => expect(selector.getByRole("button", { name: "1" })).toHaveAttribute("aria-pressed", "true"));
      expect(invokeMock).toHaveBeenCalledWith("move_to_monitor", { monitorIndex: 0, anchor: "bottom" });
      await act(async () => { fireEvent.keyDown(window, { code: "Digit3", altKey: true }); });
      expect(invokeMock).toHaveBeenCalledWith("move_to_monitor", { monitorIndex: 2, anchor: "bottom" });

      displays = [laptop];
      index = 0;
      await notify();
      expect(screen.queryByLabelText("모니터 선택")).toBeNull();
      invokeMock.mockClear();
      fireEvent.keyDown(window, { code: "Digit3", altKey: true });
      expect(invokeMock).not.toHaveBeenCalledWith("move_to_monitor", expect.anything());
    });

    it("reads the new layout on reopen and refreshes the selected number on focus", async () => {
      const { rerender } = render(<DrawerPanel />);
      await screen.findByLabelText("클립보드 히스토리 검색");
      await act(async () => { rerender(<DrawerPanel active={false} />); });
      expect(listeners.has("monitors_changed")).toBe(false);
      displays = docked;
      index = 1;
      await act(async () => { rerender(<DrawerPanel />); });
      const selector = within(screen.getByLabelText("모니터 선택"));
      expect(selector.getByRole("button", { name: "2" })).toHaveAttribute("aria-pressed", "true");
      index = 2;
      await act(async () => { fireEvent.focus(window); });
      expect(selector.getByRole("button", { name: "3" })).toHaveAttribute("aria-pressed", "true");
    });

    it("ignores a late laptop-only response after the hub reconnects", async () => {
      await renderPanel();
      let finish!: (result: typeof docked) => void;
      invokeMock.mockImplementationOnce(() => new Promise<typeof docked>((resolve) => { finish = resolve; }));
      await notify();
      displays = docked;
      index = 1;
      await notify();
      await act(async () => { finish([laptop]); });
      expect(within(screen.getByLabelText("모니터 선택")).getAllByRole("button")).toHaveLength(3);
    });
  });

  it("switches to a menu for many monitors and keeps permission and close actions", async () => {
    const original = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command, args) => command === "get_monitors"
      ? Promise.resolve(Array.from({ length: 6 }, (_, i) => ({ name: "Display " + i })))
      : original(command, args));
    const onClose = vi.fn();
    const open = vi.fn();
    await renderPanel({
      access: {
        granted: false, paneName: "손쉬운 사용", usesPicker: false, onboarding: false,
        restartRequired: false, opening: false, error: "", refresh: vi.fn(),
        dismiss: vi.fn(), open, restart: vi.fn(),
      },
      onClose,
    });
    const menu = await screen.findByRole("combobox", { name: "모니터 선택" });
    fireEvent.change(menu, { target: { value: "5" } });
    await waitFor(() => expect(menu).toHaveValue("5"));
    expect(invokeMock).toHaveBeenCalledWith("move_to_monitor", { monitorIndex: 5, anchor: "bottom" });
    fireEvent.click(screen.getByRole("button", { name: "접근성 권한 필요" }));
    expect(open).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "닫기 (ESC)" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("copies only once and never opens the editor on a double click", async () => {
    await renderPanel();
    const copy = screen.getByRole("button", { name: "메모 first note 복사" });
    fireEvent.click(copy, { detail: 1 });
    fireEvent.click(copy, { detail: 2 });
    fireEvent.doubleClick(copy);

    await screen.findByText("클립보드에 복사됨!");
    expect(setClipboardCalls()).toEqual([["set_clipboard", { text: "first note" }]]);
    expect(invokeMock).not.toHaveBeenCalledWith("open_postit_editor", expect.anything());
  });

  it("copies the Nth note when a number key is pressed", async () => {
    await renderPanel();

    fireEvent.keyDown(window, { key: "2", code: "Digit2" });

    await screen.findByText("클립보드에 복사됨!");
    expect(setClipboardCalls()).toEqual([["set_clipboard", { text: "second note" }]]);
  });

  it("scrolls the strip with the arrow keys", async () => {
    await renderPanel();

    const notPrevented = fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight" });

    expect(notPrevented).toBe(false);
    expect(Element.prototype.scrollBy).toHaveBeenCalledTimes(1);
  });

  it("leaves digits to the search field instead of quick-copying", async () => {
    const search = await renderPanel();
    search.focus();

    const notPrevented = fireEvent.keyDown(search, { key: "1", code: "Digit1" });

    expect(notPrevented).toBe(true);
    expect(setClipboardCalls()).toHaveLength(0);
  });

  it("leaves the arrow keys to the search field's caret", async () => {
    const search = await renderPanel();
    search.focus();

    const notPrevented = fireEvent.keyDown(search, { key: "ArrowLeft", code: "ArrowLeft" });

    expect(notPrevented).toBe(true);
    expect(Element.prototype.scrollBy).not.toHaveBeenCalled();
  });

  it("does not treat Shift+digit typed in the search field as translate", async () => {
    const onTranslate = vi.fn();
    const search = await renderPanel({ onTranslate });
    search.focus();

    // Shift+1 types "!" in the search field.
    const notPrevented = fireEvent.keyDown(search, { key: "!", code: "Digit1", shiftKey: true });

    expect(notPrevented).toBe(true);
    expect(onTranslate).not.toHaveBeenCalled();
  });

  it("still translates the Nth note with Shift+digit outside of text fields", async () => {
    const onTranslate = vi.fn();
    await renderPanel({ onTranslate });

    fireEvent.keyDown(window, { key: "!", code: "Digit1", shiftKey: true });

    expect(onTranslate).toHaveBeenCalledWith("first note");
  });

  it("keeps modifier shortcuts working while the search field is focused", async () => {
    const onPolish = vi.fn();
    const search = await renderPanel({ onPolish });
    search.focus();

    fireEvent.keyDown(search, { key: "1", code: "Digit1", ctrlKey: true });

    expect(onPolish).toHaveBeenCalledWith("first note");
  });
});
