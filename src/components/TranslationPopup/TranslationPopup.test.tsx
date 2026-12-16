import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TranslationPopup } from "./TranslationPopup";

const invokeMock = vi.fn();
const streamState = {
  translate: vi.fn(),
  isStreaming: false,
  streamedText: "",
  fullText: "Pinned items are excluded." as string | null,
  detectedLanguage: "ko",
  fromCache: false,
  glossaryApplied: [] as string[],
  error: null,
};

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("@/hooks/useTranslationStream", () => ({
  useTranslationStream: () => streamState,
}));

vi.mock("@/hooks/useWindowDrag", () => ({
  useWindowDrag: () => ({ handleDragStart: vi.fn() }),
}));

vi.mock("@/store", () => ({
  useClipboardStore: () => ({ createItem: vi.fn() }),
  useSettingsStore: () => ({ settings: null, fetchSettings: vi.fn() }),
}));

describe("TranslationPopup", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
    streamState.isStreaming = false;
    streamState.fullText = "Pinned items are excluded.";
  });

  it("identifies both languages and keeps the source editable from the pencil label", () => {
    render(<TranslationPopup sourceText="고정한 항목" onClose={vi.fn()} />);

    const source = screen.getByRole("textbox", { name: "원문 (한국어)" });
    expect(screen.getByText("한국어").closest("label")).toHaveAttribute("for", source.id);
    expect(screen.getByRole("heading", { name: "English" })).toBeVisible();
    expect(screen.getByRole("status", { name: "번역 결과" })).toHaveTextContent("Pinned items are excluded.");
    expect(screen.getByRole("button", { name: "메모로 저장" })).toHaveAttribute("title", "메모로 저장");
  });

  it("shows a back action only for translations opened from history", () => {
    const onClose = vi.fn();
    const view = render(<TranslationPopup sourceText="고정한 항목" onClose={onClose} />);
    expect(screen.queryByRole("button", { name: "뒤로" })).toBeNull();
    expect(screen.getByRole("button", { name: "닫기 (ESC)" })).toBeEnabled();

    view.rerender(<TranslationPopup sourceText="고정한 항목" fromHistory onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "뒤로" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("copies the result and closes on Cmd+Shift+C", async () => {
    const onClose = vi.fn();
    render(<TranslationPopup sourceText="고정한 항목" onClose={onClose} />);

    fireEvent.keyDown(window, { key: "C", code: "KeyC", metaKey: true, shiftKey: true });

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(invokeMock).toHaveBeenCalledWith("set_clipboard", {
      text: "Pinned items are excluded.",
    });
  });

  it("works under the Korean input source (key is ㅊ)", async () => {
    const onClose = vi.fn();
    render(<TranslationPopup sourceText="고정한 항목" onClose={onClose} />);

    fireEvent.keyDown(window, { key: "ㅊ", code: "KeyC", metaKey: true, shiftKey: true });

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(invokeMock).toHaveBeenCalledWith("set_clipboard", expect.anything());
  });

  it("ignores plain Cmd+C so normal text copy is untouched", () => {
    const onClose = vi.fn();
    render(<TranslationPopup sourceText="고정한 항목" onClose={onClose} />);

    fireEvent.keyDown(window, { key: "c", code: "KeyC", metaKey: true });

    expect(invokeMock).not.toHaveBeenCalledWith("set_clipboard", expect.anything());
    expect(onClose).not.toHaveBeenCalled();
  });

  it("does nothing while streaming", () => {
    streamState.isStreaming = true;
    const onClose = vi.fn();
    render(<TranslationPopup sourceText="고정한 항목" onClose={onClose} />);

    fireEvent.keyDown(window, { key: "C", code: "KeyC", metaKey: true, shiftKey: true });

    expect(invokeMock).not.toHaveBeenCalledWith("set_clipboard", expect.anything());
    expect(onClose).not.toHaveBeenCalled();
  });
});
