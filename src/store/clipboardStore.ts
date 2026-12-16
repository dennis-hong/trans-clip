import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import type {
  ClipboardItem,
  ClipFilter,
  ClipboardHistoryResponse,
  DeleteResponse,
  PinResponse,
  ClearHistoryResponse,
} from "@/types";

let latestFetchRequestId = 0;
const HISTORY_PAGE_SIZE = 50;

interface ClipboardStore {
  items: ClipboardItem[];
  total: number;
  hasMore: boolean;
  isLoading: boolean;
  error: string | null;
  historyQuery: string;
  filter: ClipFilter;
  historyError: "refresh" | "more" | null;

  // Actions
  fetchHistory: (options?: {
    filter?: ClipFilter;
    limit?: number;
    offset?: number;
    searchQuery?: string;
  }) => Promise<void>;
  refreshHistory: () => Promise<void>;
  loadMoreHistory: () => Promise<void>;
  deleteItem: (id: string) => Promise<boolean>;
  clearAll: () => Promise<boolean>;
  togglePin: (id: string) => Promise<boolean>;
  addItem: (item: ClipboardItem) => void;
  createItem: (content: string) => Promise<ClipboardItem | null>;
  updateItemContent: (id: string, content: string) => Promise<boolean>;
  clearError: () => void;
}

export const useClipboardStore = create<ClipboardStore>((set, get) => ({
  items: [],
  total: 0,
  hasMore: false,
  isLoading: false,
  error: null,
  historyQuery: "",
  filter: "all",
  historyError: null,

  // Refresh all loaded pages so clipboard events do not collapse an expanded list.
  refreshHistory: () => {
    const { items, historyQuery, fetchHistory } = get();
    const pageCount = Math.max(1, Math.ceil(items.length / HISTORY_PAGE_SIZE));
    return fetchHistory({ searchQuery: historyQuery || undefined, limit: pageCount * HISTORY_PAGE_SIZE });
  },

  loadMoreHistory: async () => {
    const { isLoading, hasMore, items, historyQuery, fetchHistory } = get();
    if (isLoading || !hasMore) return;
    await fetchHistory({ offset: items.length, searchQuery: historyQuery || undefined });
  },

  fetchHistory: async (options = {}) => {
    const requestId = ++latestFetchRequestId;
    const historyQuery = options.searchQuery ?? "";
    const filter = options.filter ?? get().filter;
    // A refresh can reuse its cards, but another query must not inherit their shortcuts.
    set((state) => ({
      ...(state.historyQuery === historyQuery && state.filter === filter ? {} : { items: [], total: 0, hasMore: false }),
      historyQuery,
      filter,
      isLoading: true,
      historyError: null,
      error: null,
    }));
    try {
      const response = await invoke<ClipboardHistoryResponse>(
        "get_clipboard_history",
        {
          limit: options.limit ?? HISTORY_PAGE_SIZE,
          offset: options.offset ?? 0,
          searchQuery: options.searchQuery,
          ...(filter === "all" ? {} : { kind: filter }),
        }
      );

      if (requestId !== latestFetchRequestId) {
        return;
      }

      // A new clipboard entry can shift the page boundary during a request.
      const existing = options.offset ? get().items : [];
      const rows = new Map(existing.map((item) => [item.id, item]));
      for (const item of response.items) rows.set(item.id, item);
      if (options.offset && !response.hasMore && rows.size !== response.total) {
        // An insertion or deletion shifted the last page. Reconcile from the start
        // before reporting a complete list, even if no change event arrived.
        await get().fetchHistory({ searchQuery: options.searchQuery, limit: response.total || HISTORY_PAGE_SIZE });
        return;
      }
      set({
        items: [...rows.values()],
        total: response.total,
        hasMore: response.hasMore,
        isLoading: false,
      });
    } catch (error) {
      if (requestId !== latestFetchRequestId) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      set({ historyError: options.offset ? "more" : "refresh", error: message, isLoading: false });
    }
  },

  deleteItem: async (id: string) => {
    try {
      const response = await invoke<DeleteResponse>("delete_clipboard_item", {
        id,
      });

      if (response.success) {
        set((state) => ({
          items: state.items.filter((item) => item.id !== id),
          total: state.total - 1,
        }));
        return true;
      } else {
        set({ error: response.error?.message ?? "Failed to delete item" });
        return false;
      }
    } catch (error) {
      set({
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  },

  clearAll: async () => {
    try {
      const response = await invoke<ClearHistoryResponse>("clear_clipboard_history");

      if (response.success) {
        set({
          items: [],
          total: 0,
          hasMore: false,
        });
        return true;
      } else {
        set({ error: response.error?.message ?? "Failed to clear history" });
        return false;
      }
    } catch (error) {
      set({
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  },

  togglePin: async (id: string) => {
    try {
      const response = await invoke<PinResponse>("toggle_pin_clipboard_item", {
        id,
      });

      if (response.success) {
        set((state) => ({
          items: state.items.map((item) =>
            item.id === id ? { ...item, isPinned: response.isPinned } : item
          ),
        }));
        return true;
      } else {
        set({ error: response.error?.message ?? "Failed to toggle pin" });
        return false;
      }
    } catch (error) {
      set({
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  },

  addItem: (item: ClipboardItem) => {
    set((state) => {
      // Check if item with same content already exists
      const existingIndex = state.items.findIndex(
        (i) => i.id === item.id || (item.kind === "text" && i.kind === "text" && !i.protected && !item.protected && i.content === item.content)
      );

      if (existingIndex !== -1) {
        // Update existing item's timestamp
        const newItems = [...state.items];
        newItems.splice(existingIndex, 1);
        return { items: [item, ...newItems] };
      }

      return { items: [item, ...state.items], total: state.total + 1 };
    });
  },

  createItem: async (content: string) => {
    try {
      const response = await invoke<ClipboardItem>("create_clipboard_item", {
        content,
      });

      // Add to the top of the list
      set((state) => ({
        items: [response, ...state.items],
        total: state.total + 1,
      }));

      return response;
    } catch (error) {
      set({
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  },

  updateItemContent: async (id: string, content: string) => {
    try {
      const response = await invoke<ClipboardItem>("update_clipboard_item", {
        id,
        content,
      });

      // Update the item in the list
      set((state) => ({
        items: state.items.map((item) =>
          item.id === id ? response : item
        ),
      }));

      return true;
    } catch (error) {
      set({
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  },

  clearError: () => set({ error: null }),
}));
