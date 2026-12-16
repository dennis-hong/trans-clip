import { useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ExternalLink, Eye, EyeOff, LockKeyhole } from "lucide-react";
import { useSettingsStore } from "@/store";
import { Badge, Button } from "@/components/common";
import type { ProviderKind } from "@/types";

interface ApiKeyInputProps {
  provider: ProviderKind;
  label: string;
  onSaved: () => Promise<void>;
}

export function ApiKeyInput({ provider, label, onSaved }: ApiKeyInputProps) {
  const { aiApiKeyStatus, setAiApiKey, deleteAiApiKey, isLoading, clearError } = useSettingsStore();
  const saved = !!aiApiKeyStatus[provider]?.exists;
  const [mode, setMode] = useState<"view" | "replace" | "delete">("view");
  const [key, setKey] = useState("");
  const [visible, setVisible] = useState(false);

  const [pageError, setPageError] = useState(false);
  const openKeyPage = async () => {
    setPageError(false);
    try {
      await invoke("open_api_key_page", { request: { provider } });
    } catch {
      setPageError(true);
    }
  };

  const reset = () => {
    setPageError(false);
    setMode("view");
    setKey("");
    setVisible(false);
    clearError();
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!key.trim() || isLoading) return;
    if ((await setAiApiKey(provider, key.trim())).success) {
      reset();
      await onSaved();
    }
  };

  if (saved && mode !== "replace") {
    return (
      <div className="form-row flex-wrap gap-2">
        {mode === "delete" ? (
          <>
            <span className="mr-auto text-body">{label} API 키를 키체인에서 삭제할까요?</span>
            <Button size="sm" onClick={reset} disabled={isLoading}>취소</Button>
            <Button size="sm" tone="red" variant="primary" disabled={isLoading} onClick={async () => {
              if (await deleteAiApiKey(provider)) reset();
            }}>키 삭제</Button>
          </>
        ) : (
          <>
            <Badge icon="check" tone="green">키 저장됨</Badge>
            <span className="mr-auto text-sub text-label-2">{label} API 키</span>
            <Button size="sm" onClick={() => setMode("replace")} disabled={isLoading}>교체</Button>
            <Button size="sm" variant="plain" tone="red" disabled={isLoading} onClick={() => setMode("delete")}>삭제</Button>
          </>
        )}
      </div>
    );
  }

  return (
    <form className="form-row flex-col items-stretch gap-2 py-3" onSubmit={save}>
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[140px] flex-1">
          <input
            className="field pr-9"
            type={visible ? "text" : "password"}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            aria-label={`${label} API 키`}
            placeholder={`${label} API 키 붙여넣기`}
            value={key}
            onChange={(event) => { setKey(event.target.value); clearError(); }}
            disabled={isLoading}
          />
          <button
            type="button"
            className="absolute inset-y-0 right-0 grid w-9 place-items-center rounded-lg text-label-2 hover:text-label"
            aria-label={visible ? "키 숨기기" : "키 보기"}
            onClick={() => setVisible(!visible)}
          >
            {visible ? <EyeOff size={15} /> : <Eye size={15} />}
          </button>
        </div>
        {saved && <Button onClick={reset} disabled={isLoading}>취소</Button>}
        <Button type="submit" variant="primary" disabled={isLoading || !key.trim()}>저장하고 사용</Button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-sub">
        <span className="flex items-center gap-1.5 text-label-2">
          <LockKeyhole size={12} /> 이 Mac의 키체인에 저장됩니다.
        </span>
        <button type="button" className="flex items-center gap-1 text-accent-fg hover:underline" onClick={openKeyPage}>
          {label} 키 발급 <ExternalLink size={12} />
        </button>
      </div>
      {pageError && <p role="alert" className="text-sub text-red-fg">키 관리 페이지를 열지 못했습니다.</p>}
    </form>
  );
}
