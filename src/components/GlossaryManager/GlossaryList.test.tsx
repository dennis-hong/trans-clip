import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useGlossaryStore } from "@/store";
import { GlossaryList } from "./GlossaryList";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const entry = { id: "a", keyword: "API", description: "기존 설명", usageCount: 0 };
const invokeMock = vi.mocked(invoke);

async function openEditor(edit = false) {
  render(<GlossaryList />);
  const card = await screen.findByRole("button", { name: "용어 API 수정" });
  fireEvent.click(edit ? card : screen.getByRole("button", { name: "추가" }));
  const dialog = within(screen.getByRole("dialog"));
  return {
    card,
    keyword: dialog.getByRole("textbox", { name: "용어" }),
    description: dialog.getByRole("textbox", { name: /설명/ }),
    submit: dialog.getByRole("button", { name: edit ? "수정" : "추가" }),
  };
}

describe("Glossary saves", () => {
  beforeEach(() => {
    useGlossaryStore.setState(useGlossaryStore.getInitialState());
    invokeMock.mockReset().mockResolvedValueOnce({ entries: [entry], total: 1 });
  });

  it("keeps the draft, focuses a duplicate keyword and retries without losing the list", async () => {
    const { card, keyword, description, submit } = await openEditor();
    fireEvent.change(keyword, { target: { value: "API" } });
    fireEvent.change(description, { target: { value: "새 설명" } });
    description.focus();
    invokeMock.mockRejectedValueOnce("DUPLICATE_KEYWORD");
    fireEvent.click(submit);

    expect(await screen.findByRole("alert")).toHaveTextContent("이미 등록된 용어");
    expect(card).toBeInTheDocument();
    expect(keyword).toHaveFocus();
    expect(keyword).toHaveValue("API");
    expect(keyword).toHaveAttribute("aria-invalid", "true");
    expect(description).toHaveValue("새 설명");

    fireEvent.change(keyword, { target: { value: "SDK" } });
    expect(screen.queryByRole("alert")).toBeNull();
    invokeMock.mockResolvedValueOnce({ ...entry, id: "b", keyword: "SDK", description: "새 설명" });
    fireEvent.click(submit);
    await screen.findByRole("button", { name: "용어 SDK 수정" });
    expect(invokeMock).toHaveBeenLastCalledWith("add_glossary_entry", { keyword: "SDK", description: "새 설명" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(card).toBeInTheDocument();
  });

  it("keeps unsaved edits and lets the user retry a failed update", async () => {
    const { card, description, submit } = await openEditor(true);
    fireEvent.change(description, { target: { value: "고친 설명" } });
    invokeMock.mockRejectedValueOnce(new Error("database is locked"));
    fireEvent.click(submit);

    expect(await screen.findByRole("alert")).toHaveTextContent("저장에 실패했습니다");
    expect(card).toHaveTextContent("기존 설명");
    expect(description).toHaveValue("고친 설명");
    expect(submit).toBeEnabled();
    invokeMock.mockResolvedValueOnce({ ...entry, description: "고친 설명" });
    fireEvent.click(submit);
    await screen.findByText("고친 설명", { selector: "p" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("validates Unicode code points while typing, without truncating the draft", async () => {
    const { keyword, description, submit } = await openEditor();
    fireEvent.change(keyword, { target: { value: "가".repeat(101) } });
    expect(screen.getByRole("alert")).toHaveTextContent("100자");
    expect(submit).toBeDisabled();
    fireEvent.change(keyword, { target: { value: "가".repeat(99) + "🌐" } });
    fireEvent.change(description, { target: { value: "나".repeat(501) } });
    expect(screen.getByRole("alert")).toHaveTextContent("500자");
    expect(description).toHaveValue("나".repeat(501));
    expect(submit).toBeDisabled();
    fireEvent.change(description, { target: { value: "나".repeat(500) } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(submit).toBeEnabled();
  });
});
