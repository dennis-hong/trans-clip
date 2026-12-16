import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useClipboardStore } from "./clipboardStore";
import type { TextClip } from "@/types";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

const invokeMock = vi.mocked(invoke);

function makeItem(id: string, content: string): TextClip {
  return {
    kind: "text",
    id,
    content,
    contentPreview: content,
    copiedAt: new Date().toISOString(),
    isPinned: false,
  };
}

describe("useClipboardStore", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    useClipboardStore.setState(useClipboardStore.getInitialState());
  });

  it("fetchHistory replaces items on fresh load", async () => {
    const items = [makeItem("1", "hello"), makeItem("2", "world")];
    invokeMock.mockResolvedValueOnce({
      items,
      total: 2,
      hasMore: false,
    });

    await useClipboardStore.getState().fetchHistory();

    const state = useClipboardStore.getState();
    expect(state.items).toEqual(items);
    expect(state.total).toBe(2);
    expect(state.hasMore).toBe(false);
    expect(state.isLoading).toBe(false);
  });

  it("fetchHistory appends items when offset is provided", async () => {
    useClipboardStore.setState({
      items: [makeItem("1", "first")],
      total: 1,
      hasMore: true,
      isLoading: false,
      error: null,
    });
    invokeMock.mockResolvedValueOnce({
      items: [makeItem("2", "second")],
      total: 2,
      hasMore: false,
    });

    await useClipboardStore.getState().fetchHistory({ offset: 1 });

    const state = useClipboardStore.getState();
    expect(state.items.map((item) => item.id)).toEqual(["1", "2"]);
    expect(state.total).toBe(2);
    expect(state.hasMore).toBe(false);
  });

  it("pages the active search once and keeps the expanded results on refresh", async () => {
    const all = Array.from({ length: 65 }, (_, index) => makeItem(String(index), `note ${index}`));
    const { fetchHistory, refreshHistory, loadMoreHistory } = useClipboardStore.getState();
    invokeMock
      .mockResolvedValueOnce({ items: all.slice(0, 50), total: 65, hasMore: true })
      .mockResolvedValueOnce({ items: all.slice(50), total: 65, hasMore: false })
      .mockResolvedValueOnce({ items: all, total: 65, hasMore: false });

    await fetchHistory({ searchQuery: "note" });
    await Promise.all([loadMoreHistory(), loadMoreHistory()]);
    await loadMoreHistory();
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(invokeMock).toHaveBeenLastCalledWith("get_clipboard_history", {
      searchQuery: "note", offset: 50, limit: 50,
    });
    expect(useClipboardStore.getState()).toMatchObject({ items: all, total: 65, hasMore: false });

    await refreshHistory();
    expect(invokeMock).toHaveBeenLastCalledWith("get_clipboard_history", {
      searchQuery: "note", offset: 0, limit: 100,
    });
    expect(useClipboardStore.getState().items).toEqual(all);
  });

  it("reconciles overlapping pages after a new clipboard item changes the offset", async () => {
    const all = ["new", "first", "second"].map((id) => makeItem(id, id));
    useClipboardStore.setState({ items: [all[1]], total: 2, hasMore: true });
    invokeMock
      .mockResolvedValueOnce({ items: all.slice(1), total: 3, hasMore: false })
      .mockResolvedValueOnce({ items: all, total: 3, hasMore: false });
    await useClipboardStore.getState().loadMoreHistory();
    expect(useClipboardStore.getState()).toMatchObject({ items: all, total: 3, hasMore: false });
  });

  it("fetchHistory ignores stale responses when calls overlap", async () => {
    let resolveFirst: ((value: unknown) => void) | undefined;
    let resolveSecond: ((value: unknown) => void) | undefined;

    invokeMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        })
    );
    invokeMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSecond = resolve;
        })
    );

    const firstRequest = useClipboardStore.getState().fetchHistory({ searchQuery: "old" });
    const secondRequest = useClipboardStore.getState().fetchHistory({ searchQuery: "new" });

    resolveSecond?.({
      items: [makeItem("2", "new-result")],
      total: 1,
      hasMore: false,
    });
    await secondRequest;

    resolveFirst?.({
      items: [makeItem("1", "old-result")],
      total: 1,
      hasMore: false,
    });
    await firstRequest;

    const state = useClipboardStore.getState();
    expect(state.items.map((item) => item.id)).toEqual(["2"]);
    expect(state.items[0]).toMatchObject({ content: "new-result" });
  });

  it("ignores a late refresh error after the query changes", async () => {
    const { fetchHistory, refreshHistory } = useClipboardStore.getState();
    invokeMock.mockResolvedValueOnce({ items: [makeItem("1", "Friday")], total: 1, hasMore: false });
    await fetchHistory({ searchQuery: "Friday" });
    let failRefresh!: () => void;
    invokeMock.mockImplementationOnce(() => new Promise((_, reject) => {
      failRefresh = () => reject(new Error("old request failed"));
    }));
    const pending = refreshHistory();
    const monday = makeItem("2", "Monday");
    invokeMock.mockResolvedValueOnce({ items: [monday], total: 1, hasMore: false });
    await fetchHistory({ searchQuery: "Monday" });
    failRefresh();
    await pending;

    expect(useClipboardStore.getState()).toMatchObject({
      historyQuery: "Monday", historyError: null, items: [monday], isLoading: false,
    });
  });

  it("keeps a failed mutation separate from a successful history lookup", async () => {
    const { fetchHistory, deleteItem } = useClipboardStore.getState();
    const item = makeItem("1", "Friday");
    invokeMock.mockResolvedValueOnce({ items: [item], total: 1, hasMore: false });
    await fetchHistory();
    invokeMock.mockRejectedValueOnce("delete failed");
    await deleteItem("1");
    expect(useClipboardStore.getState()).toMatchObject({
      items: [item], error: "delete failed", historyError: null,
    });
  });

  it("preserves the image filter while paging, searching and refreshing", async () => {
    const item = { kind: "image", id: "im", sourceApp: "Safari" };
    invokeMock.mockResolvedValue({ items: [item], total: 2, hasMore: true });
    const { fetchHistory, loadMoreHistory, refreshHistory } = useClipboardStore.getState();
    await fetchHistory({ filter: "image" });
    await fetchHistory({ searchQuery: "Safari" });
    await loadMoreHistory();
    expect(invokeMock).toHaveBeenLastCalledWith("get_clipboard_history",
      { kind: "image", searchQuery: "Safari", offset: 1, limit: 50 });
    await refreshHistory();
    expect(invokeMock).toHaveBeenLastCalledWith("get_clipboard_history",
      { kind: "image", searchQuery: "Safari", offset: 0, limit: 50 });
  });

  it("addItem deduplicates by content and moves latest to top", () => {
    useClipboardStore.setState({
      items: [makeItem("1", "same"), makeItem("2", "other")],
      total: 2,
      hasMore: false,
      isLoading: false,
      error: null,
    });

    useClipboardStore.getState().addItem(makeItem("3", "same"));
    const state = useClipboardStore.getState();

    expect(state.items.map((item) => item.id)).toEqual(["3", "2"]);
    expect(state.total).toBe(2);
  });

  it("deleteItem removes row and decrements total on success", async () => {
    useClipboardStore.setState({
      items: [makeItem("1", "a"), makeItem("2", "b")],
      total: 2,
      hasMore: false,
      isLoading: false,
      error: null,
    });
    invokeMock.mockResolvedValueOnce({ success: true, error: null });

    const ok = await useClipboardStore.getState().deleteItem("1");

    const state = useClipboardStore.getState();
    expect(ok).toBe(true);
    expect(state.items.map((item) => item.id)).toEqual(["2"]);
    expect(state.total).toBe(1);
  });
});
