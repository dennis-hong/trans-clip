import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { STREAMING_TIMEOUT_MS } from "@/utils/invokeWithTimeout";
import { TranslationPopup } from "./TranslationPopup";
import { PolishPopup } from "./PolishPopup";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
  Channel: class {},
}));

interface StreamArgs {
  text: string;
  onEvent: { onmessage: (message: { event: string; data: Record<string, string> }) => void };
}

function button(name: string) {
  return screen.getByRole("button", { name });
}

describe.each([
  { mode: "translate", retry: "다시 번역" },
  { mode: "polish", retry: "다시 다듬기" },
])("$mode result actions", ({ mode, retry }) => {
  const onClose = vi.fn();
  const onTranslate = vi.fn();
  let stream: "complete" | "throw" | "error" | "fallback" | "timeout";

  function popup(sourceText = "Friday") {
    return mode === "translate"
      ? <TranslationPopup sourceText={sourceText} onClose={onClose} />
      : <PolishPopup sourceText={sourceText} onClose={onClose} onTranslate={onTranslate} />;
  }

  beforeEach(() => {
    onClose.mockClear();
    onTranslate.mockClear();
    stream = "complete";
    invokeMock.mockReset().mockImplementation(async (command: string, args: StreamArgs) => {
      if (command === mode + "_stream") {
        const { text, onEvent } = args;
        onEvent.onmessage({ event: "delta", data: { text: "partial" } });
        if (stream === "timeout") return new Promise(() => {});
        if (stream === "throw") throw new Error("연결 끊김");
        if (stream === "error") {
          onEvent.onmessage({ event: "error", data: { message: "연결 끊김" } });
        }
        if (stream === "complete") {
          onEvent.onmessage({ event: "completed", data: { fullText: text + " result" } });
        }
      }
      if (command === mode) {
        return { success: false, translatedText: "partial", polishedText: "partial" };
      }
      if (command === "hide_and_paste_text") return { success: true };
      if (command === "create_clipboard_item") return { id: "saved" };
      if (command === "get_settings") return {};
    });
  });

  function expectActionsBlocked() {
    for (const name of ["메모로 저장", "복사", "바꾸기"]) {
      expect(button(name)).toBeDisabled();
      fireEvent.click(button(name));
    }
    if (mode === "polish") {
      expect(button("번역")).toBeDisabled();
      fireEvent.click(button("번역"));
      expect(onTranslate).not.toHaveBeenCalled();
    }
    fireEvent.keyDown(window, { ctrlKey: true, key: "Enter" });
    fireEvent.keyDown(window, { metaKey: true, shiftKey: true, code: "KeyC" });
    expect(invokeMock).not.toHaveBeenCalledWith("set_clipboard", expect.anything());
    expect(invokeMock).not.toHaveBeenCalledWith("create_clipboard_item", expect.anything());
    expect(invokeMock).not.toHaveBeenCalledWith("hide_and_paste_text", expect.anything());
    expect(onClose).not.toHaveBeenCalled();
  }

  it("only replaces text for the most recently submitted draft", async () => {
    render(popup());
    await screen.findByText("Friday result");
    const source = screen.getByRole("textbox");
    fireEvent.change(source, { target: { value: "Monday" } });
    expect(screen.getByText("이전 원문 기준")).toBeVisible();
    expectActionsBlocked();

    fireEvent.click(button(retry));
    await screen.findByText("Monday result");
    expect(screen.queryByText("이전 원문 기준")).toBeNull();
    expect(button("바꾸기")).toBeEnabled();
    fireEvent.change(source, { target: { value: "Friday" } });
    expectActionsBlocked();
    fireEvent.change(source, { target: { value: "Monday" } });
    fireEvent.keyDown(window, { key: "Enter", metaKey: true });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(invokeMock).toHaveBeenCalledWith("hide_and_paste_text", { text: "Monday result" });
  });

  it("blocks partial text during streaming and after the request times out", async () => {
    vi.useFakeTimers();
    try {
      stream = "timeout";
      render(popup());
      expect(screen.getByText("partial")).toBeVisible();
      expectActionsBlocked();
      await act(() => vi.advanceTimersByTimeAsync(STREAMING_TIMEOUT_MS));
      expect(screen.queryByText("partial")).toBeNull();
      expect(screen.getByText(/응답 시간이 초과/)).toBeVisible();
      expectActionsBlocked();
      expect(button(retry)).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores repeated shortcuts and a late paste response for a different source", async () => {
    const view = render(popup());
    await screen.findByText("Friday result");
    let finishPaste!: () => void;
    invokeMock.mockImplementationOnce(() => new Promise((resolve) => {
      finishPaste = () => resolve({ success: true });
    }));
    fireEvent.keyDown(window, { key: "Enter", metaKey: true });
    fireEvent.keyDown(window, { key: "Enter", metaKey: true, repeat: true });
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "hide_and_paste_text")).toHaveLength(1);
    view.rerender(popup("Monday"));
    await screen.findByText("Monday result");
    await act(async () => finishPaste());
    expect(onClose).not.toHaveBeenCalled();
    expect(button("바꾸기")).toBeEnabled();
  });

  it.each(["throw", "error", "fallback"] as const)("blocks a partial result after %s and allows retry", async (failure) => {
    stream = failure;
    render(popup());
    await screen.findByText(/완료하지 못했습니다/);
    expect(screen.queryByText("partial")).toBeNull();
    expectActionsBlocked();
    stream = "complete";
    fireEvent.click(button(retry));
    await screen.findByText("Friday result");
    if (mode === "polish") {
      fireEvent.click(button("번역"));
      expect(onTranslate).toHaveBeenCalledWith("Friday result");
    }
    fireEvent.click(button("메모로 저장"));
    await screen.findByText("저장됨!");
    expect(invokeMock).toHaveBeenCalledWith("create_clipboard_item", { content: "Friday result" });
  });

  it.each(["reject", "unsuccessful"])("retains the result for manual copy on paste failure (%s)", async (failure) => {
    render(popup());
    await screen.findByText("Friday result");
    if (failure === "reject") invokeMock.mockRejectedValueOnce("paste failed");
    else invokeMock.mockResolvedValueOnce({ success: false });
    fireEvent.click(button("바꾸기"));

    expect(await screen.findByRole("alert")).toHaveTextContent("붙여넣기에 실패했습니다");
    expect(screen.getByText("Friday result")).toBeVisible();
    expect(onClose).not.toHaveBeenCalled();
    expect(button("복사")).toHaveClass("btn-primary");
    fireEvent.click(button("복사"));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(invokeMock).toHaveBeenCalledWith("set_clipboard", { text: "Friday result" });
  });
});
