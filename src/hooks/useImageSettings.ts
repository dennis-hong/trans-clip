import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useClipboardStore } from "@/store";

interface ImageSettings {
  enabled: boolean;
  count: number;
  bytes: number;
}

export function useImageSettings() {
  const [settings, setSettings] = useState<ImageSettings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const items = useClipboardStore((state) => state.items);
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    let active = true;
    invoke<ImageSettings>("get_image_settings")
      .then((result) => { if (active) setSettings(result); })
      .catch(() => { if (active) setError("이미지 설정을 읽지 못했습니다."); });
    return () => { active = false; };
  }, [items, revision]);

  const update = async (enabled?: boolean) => {
    setBusy(true);
    setError("");
    try {
      if (enabled === undefined) {
        await invoke("clear_image_history", { expectedCount: settings?.count });
        await useClipboardStore.getState().refreshHistory();
      } else {
        await invoke("set_image_capture", { enabled });
        setSettings((prev) => prev && { ...prev, enabled });
      }
    } catch (reason) {
      setError(typeof reason === "string" ? reason : "이미지 기록 설정을 변경하지 못했습니다.");
    } finally {
      reload();
      setBusy(false);
    }
  };
  return { settings, busy, error, update, reload };
}
