import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import type {
  UserSettings,
  ApiKeyStatus,
  SetApiKeyResponse,
  DeleteResponse,
  AiMethod,
  ProviderKind,
  ChatGptStatus,
} from "@/types";

interface SettingsStore {
  settings: UserSettings | null;
  aiApiKeyStatus: Partial<Record<ProviderKind, ApiKeyStatus>>;
  chatgptStatus: ChatGptStatus | null;
  isChatgptLoginPending: boolean;
  chatgptError: string | null;
  isLoading: boolean;
  error: string | null;

  // Actions
  fetchSettings: () => Promise<void>;
  updateSettings: (settings: Partial<UserSettings>) => Promise<boolean>;
  setAiConnection: (method: AiMethod, modelProfileId: string) => Promise<boolean>;
  fetchAiApiKeyStatus: (provider: ProviderKind) => Promise<void>;
  setAiApiKey: (provider: ProviderKind, apiKey: string) => Promise<SetApiKeyResponse>;
  deleteAiApiKey: (provider: ProviderKind) => Promise<boolean>;
  fetchChatgptStatus: () => Promise<void>;
  loginChatgpt: () => Promise<boolean>;
  cancelChatgptLogin: () => Promise<void>;
  logoutChatgpt: () => Promise<boolean>;
  clearError: () => void;
}

let loginAttempt = 0;

export const useSettingsStore = create<SettingsStore>((set) => ({
  settings: null,
  aiApiKeyStatus: {},
  chatgptStatus: null,
  isChatgptLoginPending: false,
  chatgptError: null,
  isLoading: false,
  error: null,

  fetchSettings: async () => {
    set({ isLoading: true, error: null });
    try {
      const settings = await invoke<UserSettings>("get_settings");
      set({ settings, isLoading: false });
    } catch (error) {
      set({
        error: error instanceof Error ? error.message : String(error),
        isLoading: false,
      });
    }
  },

  updateSettings: async (newSettings: Partial<UserSettings>) => {
    set({ isLoading: true, error: null });
    try {
      const settings = await invoke<UserSettings>("update_settings", {
        settings: newSettings,
      });
      set({ settings, isLoading: false });
      return true;
    } catch (error) {
      set({
        error: error instanceof Error ? error.message : String(error),
        isLoading: false,
      });
      return false;
    }
  },

  setAiConnection: async (method, modelProfileId) => {
    set({ isLoading: true, error: null });
    try {
      const settings = await invoke<UserSettings>("set_ai_connection", {
        request: { method, modelProfileId },
      });
      set({ settings, isLoading: false });
      return true;
    } catch (error) {
      set({ error: String(error), isLoading: false });
      return false;
    }
  },

  fetchAiApiKeyStatus: async (provider: ProviderKind) => {
    try {
      const status = await invoke<ApiKeyStatus>("get_ai_api_key", {
        request: { provider },
      });
      set((state) => ({
        aiApiKeyStatus: { ...state.aiApiKeyStatus, [provider]: status },
      }));
    } catch (error) {
      set({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },

  setAiApiKey: async (provider: ProviderKind, apiKey: string) => {
    set({ isLoading: true, error: null });
    try {
      const response = await invoke<SetApiKeyResponse>("set_ai_api_key", {
        request: { provider },
        apiKey,
      });
      if (response.success) {
        set((state) => ({
          aiApiKeyStatus: {
            ...state.aiApiKeyStatus,
            [provider]: { exists: true },
          },
          isLoading: false,
        }));
      } else {
        set({
          error: response.error?.message ?? "API 키를 저장하지 못했습니다.",
          isLoading: false,
        });
      }
      return response;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set({ error: message, isLoading: false });
      return {
        success: false,
        error: { code: "KEYCHAIN_ERROR" as const, message },
      };
    }
  },

  deleteAiApiKey: async (provider: ProviderKind) => {
    set({ isLoading: true, error: null });
    try {
      const response = await invoke<DeleteResponse>("delete_ai_api_key", {
        request: { provider },
      });
      if (response.success) {
        set((state) => ({
          aiApiKeyStatus: {
            ...state.aiApiKeyStatus,
            [provider]: { exists: false },
          },
          isLoading: false,
        }));
        return true;
      }
      set({
        error: response.error?.message ?? "API 키를 삭제하지 못했습니다.",
        isLoading: false,
      });
      return false;
    } catch (error) {
      set({
        error: error instanceof Error ? error.message : String(error),
        isLoading: false,
      });
      return false;
    }
  },

  fetchChatgptStatus: async () => {
    try {
      const chatgptStatus = await invoke<ChatGptStatus>("get_chatgpt_status");
      set({ chatgptStatus, chatgptError: null });
    } catch (error) {
      set({ chatgptError: error instanceof Error ? error.message : String(error) });
    }
  },

  loginChatgpt: async () => {
    const attempt = ++loginAttempt;
    set({ isChatgptLoginPending: true, chatgptError: null });
    try {
      // Resolves once the browser sign-in finishes (or fails / is cancelled).
      const chatgptStatus = await invoke<ChatGptStatus>("chatgpt_login");
      if (attempt !== loginAttempt) return false;
      set({ chatgptStatus, isChatgptLoginPending: false });
      return chatgptStatus.signedIn;
    } catch (error) {
      if (attempt !== loginAttempt) return false;
      set({
        chatgptError: error instanceof Error ? error.message : String(error),
        isChatgptLoginPending: false,
      });
      return false;
    }
  },

  cancelChatgptLogin: async () => {
    ++loginAttempt;
    try {
      await invoke("cancel_chatgpt_login");
    } catch (error) {
      set({ chatgptError: String(error) });
    } finally {
      set({ isChatgptLoginPending: false });
    }
  },

  logoutChatgpt: async () => {
    set({ chatgptError: null });
    try {
      const chatgptStatus = await invoke<ChatGptStatus>("chatgpt_logout");
      set({ chatgptStatus, chatgptError: null });
      return true;
    } catch (error) {
      set({ chatgptError: error instanceof Error ? error.message : String(error) });
      return false;
    }
  },

  clearError: () => set({ error: null }),
}));
