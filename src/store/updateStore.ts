import { create } from "zustand";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";

export type UpdatePhase = "idle" | "checking" | "current" | "available" | "preparing"
  | "downloading" | "verifying" | "installing" | "restarting" | "restartRequired" | "failed";

interface UpdateStore {
  phase: UpdatePhase;
  currentVersion: string | null;
  latestVersion: string | null;
  releaseNotes: string | null;
  progress: number | null;
  error: string | null;
  completedVersion: string | null;
  reminderUntil: number;
  initCurrentVersion: () => Promise<void>;
  checkForUpdate: (manual?: boolean) => Promise<void>;
  installUpdate: () => Promise<void>;
  dismissUpdate: () => void;
  clearCompletion: () => void;
}

const TARGET = "transclip.installedVersion";
const REMINDER = "transclip.reminder.";
const DAY = 24 * 60 * 60 * 1000;

function read(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function remember(key: string, value: string) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch { /* Storage failures must not block installation. */ }
}

export function updateBusy(phase: UpdatePhase) {
  return ["preparing", "downloading", "verifying", "installing", "restarting"].includes(phase);
}

// An Update owns native resources. Keep its lifetime independent of mounted views.
let pending: Update | null = null;
function replaceUpdate(next: Update | null) {
  if (pending && pending !== next) void pending.close().catch(() => {});
  pending = next;
}

const failure = {
  preparing: "메모 창을 확인하지 못했습니다. 창을 닫고 다시 시도해 주세요.",
  downloading: "업데이트를 다운로드하지 못했습니다. 네트워크 연결을 확인해 주세요.",
  verifying: "업데이트 서명을 확인할 수 없어 설치를 중단했습니다. 다시 다운로드해 주세요.",
  installing: "설치하지 못했습니다. 앱의 설치 위치와 쓰기 권한을 확인해 주세요.",
  restarting: "설치는 끝났습니다. 다시 시작하거나 앱을 완전히 종료한 뒤 열어 주세요.",
};

export const useUpdateStore = create<UpdateStore>((set, get) => ({
  currentVersion: null,
  latestVersion: null,
  releaseNotes: null,
  phase: "idle",
  error: null,
  progress: null,
  completedVersion: null,
  reminderUntil: 0,

  initCurrentVersion: async () => {
    if (get().currentVersion) return;
    try {
      const [version, upgraded] = await Promise.all([
        getVersion(), invoke<boolean>("was_upgraded").catch(() => false),
      ]);
      if (!version || get().currentVersion) return;
      const target = read(TARGET);
      remember(TARGET, "");
      const completed = target ? target === version : upgraded === true;
      set({ currentVersion: version, completedVersion: completed ? version : null });
      if (target && target !== version) {
        set({ phase: "failed", error: "새 버전이 적용되지 않았습니다. 업데이트를 다시 확인해 주세요." });
      }
    } catch { /* A manual check can retry version lookup. */ }
  },

  checkForUpdate: async (manual = false) => {
    const { phase } = get();
    if (phase === "checking" || updateBusy(phase) || phase === "restartRequired") return;
    if (!manual && !["idle", "available", "current"].includes(phase)) return;
    set({ phase: "checking", error: null });
    try {
      await get().initCurrentVersion();
      const update = await check({ timeout: 15000 });
      replaceUpdate(update);
      const version = update?.version ?? null;
      set({
        phase: update ? "available" : "current",
        latestVersion: version,
        releaseNotes: update?.body?.trim() || null,
        progress: null,
        reminderUntil: version && !manual ? Number(read(REMINDER + version)) || 0 : 0,
      });
    } catch {
      set({
        phase: pending ? "available" : manual ? "failed" : "idle",
        error: manual ? "업데이트를 확인하지 못했습니다. 인터넷 연결을 확인하고 다시 시도해 주세요." : null,
      });
    }
  },

  installUpdate: async () => {
    const { phase, latestVersion } = get();
    const restartOnly = phase === "restartRequired";
    const update = pending;
    if (!restartOnly && (phase !== "available" || !update)) return;
    if (!latestVersion) return;
    let stage: keyof typeof failure = "preparing";
    set({ phase: stage, error: null, progress: null });
    let reserved = false;
    try {
      reserved = await invoke<boolean>("reserve_update", { reserve: true });
      if (!reserved) {
        set({ phase, error: "열려 있는 메모를 저장하거나 닫은 후 다시 시도해 주세요." });
        return;
      }
      if (!restartOnly && update) {
        let downloaded = 0;
        let size = 0;
        stage = "downloading";
        set({ phase: stage });
        await update.download((event) => {
          if (get().phase !== "downloading") return;
          if (event.event === "Started") {
            size = event.data.contentLength ?? 0;
          } else if (event.event === "Progress") {
            downloaded += event.data.chunkLength;
            if (size) set({ progress: Math.min(100, Math.round(100 * downloaded / size)) });
          } else {
            set({ phase: "verifying", progress: 100 });
          }
        });
        stage = "installing";
        set({ phase: stage, progress: 100 });
        await update.install();
        replaceUpdate(null);
        remember(REMINDER + latestVersion, "");
        remember(TARGET, latestVersion);
      }
      stage = "restarting";
      set({ phase: stage });
      // The native call acknowledges a restart request before the process exits.
      // If the app is still alive, leave the already installed version intact.
      const watchdog = setTimeout(() => {
        if (get().phase !== "restarting") return;
        void invoke("reserve_update", { reserve: false }).catch(() => {});
        set({ phase: "restartRequired", error: failure.restarting, progress: null });
      }, 10000);
      try {
        await relaunch();
      } catch (error) {
        clearTimeout(watchdog);
        throw error;
      }
    } catch {
      if (reserved) await invoke("reserve_update", { reserve: false }).catch(() => {});
      if (get().phase === "verifying") stage = "verifying";
      const restart = restartOnly || stage === "restarting";
      // Failed native installs may consume the downloaded resource. Recheck
      // before a second download, never reinstall a successfully applied bundle.
      if (stage === "installing") replaceUpdate(null);
      set({
        phase: restart ? "restartRequired" : pending ? "available" : "failed",
        error: failure[stage],
        progress: null,
      });
    }
  },

  dismissUpdate: () => {
    const { latestVersion, phase } = get();
    if (phase !== "available" || !latestVersion) return;
    const reminderUntil = Date.now() + DAY;
    remember(REMINDER + latestVersion, String(reminderUntil));
    set({ reminderUntil, error: null });
  },
  clearCompletion: () => set({ completedVersion: null }),
}));
