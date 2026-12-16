import { useEffect, useState } from "react";
import { Check, KeyRound, MessageCircle } from "lucide-react";
import { Badge, Button, Segmented, Select, Spinner } from "@/components/common";
import { useSettingsStore } from "@/store";
import type { AiMethod, ProviderKind, UserSettings } from "@/types";
import { ApiKeyInput } from "./ApiKeyInput";
import { ChatGptLogin } from "./ChatGptLogin";

const providers = [
  { value: "openai", label: "OpenAI" },
  { value: "anthropic", label: "Claude" },
  { value: "google", label: "Gemini" },
] as const;

const methods = [
  { value: "chatgpt", title: "Sign in with ChatGPT", detail: "ChatGPT 계정으로 로그인", icon: MessageCircle },
  { value: "apiKey", title: "API 키", detail: "OpenAI · Claude · Gemini", icon: KeyRound },
] as const;

function currentConnection(settings: UserSettings) {
  const model = settings.aiModelProfiles.find((m) => m.id === settings.preferredModelProfileId);
  const provider = settings.aiProviderConfigs.find((p) => p.id === model?.providerConfigId);
  const method: AiMethod = provider?.authScheme === "chatgpt_oauth" ? "chatgpt" : "apiKey";
  return { method, provider: provider?.providerKind, model };
}

export function useActiveConnection(settings: UserSettings | null) {
  const { chatgptStatus, aiApiKeyStatus } = useSettingsStore();
  const current = settings && currentConnection(settings);
  return !settings?.needsAiReconnect && !!(current?.method === "chatgpt"
    ? chatgptStatus?.signedIn
    : current?.provider && aiApiKeyStatus[current.provider]?.exists);
}

/** The same controls apply the default for both translation and polishing. */
export function AiConnection({ settings }: { settings: UserSettings }) {
  const { fetchChatgptStatus, fetchAiApiKeyStatus, clearError } = useSettingsStore();
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let cancelled = false;
    clearError();
    void Promise.all([
      fetchChatgptStatus(),
      ...providers.map(({ value }) => fetchAiApiKeyStatus(value)),
    ]).then(() => {
      if (!cancelled) setLoaded(true);
    });
    return () => {
      cancelled = true;
      const store = useSettingsStore.getState();
      if (store.isChatgptLoginPending) void store.cancelChatgptLogin();
    };
  }, [fetchChatgptStatus, fetchAiApiKeyStatus, clearError]);

  if (!loaded) return <div className="grid h-32 place-items-center"><Spinner size={18} /></div>;
  return <ConnectionForm settings={settings} />;
}

function ConnectionForm({ settings }: { settings: UserSettings }) {
  const {
    chatgptStatus, aiApiKeyStatus, setAiConnection, isChatgptLoginPending,
    isLoading, clearError, error,
  } = useSettingsStore();
  const current = currentConnection(settings);
  const currentReady = useActiveConnection(settings);
  const [method, setMethod] = useState<AiMethod>(
    current.method === "apiKey" && currentReady ? "apiKey" : "chatgpt"
  );
  const [keyProvider, setKeyProvider] = useState<ProviderKind>(
    currentReady && current.provider ? current.provider : "openai"
  );
  const provider = method === "chatgpt" ? "openai" : keyProvider;
  const label = providers.find((item) => item.value === provider)!.label;
  const models = settings.aiModelProfiles.filter((m) => m.providerConfigId === provider);
  const selected = models.find((m) => m.id === current.model?.id) ?? models[0];
  const saved = method === "chatgpt" ? chatgptStatus?.signedIn : aiApiKeyStatus[provider]?.exists;
  const active = !settings.needsAiReconnect && saved && current.method === method && current.provider === provider;
  const busy = isLoading || isChatgptLoginPending;
  const activate = async () => {
    if (selected) await setAiConnection(method, selected.id);
  };

  return (
    <div className="space-y-3">
      {settings.needsAiReconnect && (
        <p role="status" className="rounded-xl bg-orange/10 p-3 text-sub text-label">
          기존 연결 지원이 종료되었습니다. 사용할 계정이나 키를 선택하기 전까지 번역과 글 다듬기는 일시 중지됩니다.
        </p>
      )}
      <div role="group" aria-label="AI 연결 방식" className="grid grid-cols-2 gap-2.5">
        {methods.map(({ value, title, detail, icon: Icon }) => (
          <button
            type="button"
            key={value}
            aria-pressed={value === method}
            aria-label={title}
            disabled={busy}
            className={`flex min-w-0 items-center gap-2.5 rounded-[14px] border p-3 text-left transition-colors disabled:cursor-default ${value === method
              ? "border-accent bg-accent/10"
              : "border-separator bg-surface hover:bg-fill"}`}
            onClick={() => { clearError(); setMethod(value); }}
          >
            <Icon size={21} className={`hidden shrink-0 min-[480px]:block ${value === method ? "text-accent-fg" : "text-label-2"}`} />
            <span className="min-w-0 flex-1">
              <span className="block text-body font-semibold tracking-tight">{title}</span>
              <span className="mt-0.5 block text-caption text-label-2">{detail}</span>
            </span>
            <span aria-hidden="true" className={`grid h-4 w-4 shrink-0 place-items-center rounded-full ${value === method ? "bg-accent text-white" : "border border-label-4"}`}>
              {value === method && <Check size={12} strokeWidth={3} />}
            </span>
          </button>
        ))}
      </div>
      <div className="form-group">
        {method === "chatgpt" ? (
          <ChatGptLogin onConnected={activate} />
        ) : (
          <>
            <div className="form-row flex-wrap gap-2">
              <span className="mr-auto text-body">서비스</span>
              <Segmented<ProviderKind>
                className="w-[285px] max-w-full"
                ariaLabel="API 키 서비스"
                value={keyProvider}
                options={providers.map((option) => ({ ...option }))}
                disabled={busy}
                onChange={(value) => { clearError(); setKeyProvider(value); }}
              />
            </div>
            <ApiKeyInput key={provider} provider={provider} label={label} onSaved={activate} />
          </>
        )}
        {saved && selected && (
          <div className="form-row flex-wrap gap-2">
            <span className="mr-auto text-body">기본 모델</span>
            {active ? (
              <>
                <Badge tone="green" icon="check">사용 중</Badge>
                <Select
                  aria-label="기본 모델"
                  title={selected.displayName}
                  value={selected.id}
                  wrapperClassName="max-w-[60%]"
                  className="truncate"
                  disabled={busy}
                  onChange={(e) => void setAiConnection(method, e.target.value)}
                >
                  {models.map((model) => <option key={model.id} value={model.id}>{model.displayName}</option>)}
                </Select>
              </>
            ) : (
              <>
                <span className="truncate text-sub text-label-2">{selected.displayName}</span>
                <Button size="sm" variant="primary" disabled={busy} onClick={activate}>기본으로 사용</Button>
              </>
            )}
          </div>
        )}
      </div>
      {error && <p role="alert" className="text-sub text-red-fg">{error}</p>}
      {currentReady && !active && (
        <p className="text-sub text-label-2">
          현재 사용 중인 연결은 {current.method === "chatgpt" ? "ChatGPT" : providers.find((item) => item.value === current.provider)?.label + " API 키"}입니다.
        </p>
      )}
    </div>
  );
}
