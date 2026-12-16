import { useEffect, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { UpdatePanel } from "./UpdatePanel";
import type { AccessibilityControls } from "@/hooks/useAccessibility";
import { useSettingsStore, useUpdateStore } from "@/store";
import { ClipboardList, Keyboard, SlidersHorizontal, Sparkles } from "lucide-react";
import { AiConnection } from "./AiConnection";
import { useImageSettings } from "@/hooks/useImageSettings";
import { Badge, Button, Icon, Modal, Slider, Spinner, Switch } from "@/components/common";

const categories = [
  { id: "ai", name: "AI 연결", icon: Sparkles, hint: "번역과 글 다듬기에 사용할 계정 또는 API 키를 선택하세요." },
  { id: "clipboard", name: "클립보드", icon: ClipboardList, hint: "복사한 기록을 보관하고 붙여넣는 방식을 설정합니다." },
  { id: "access", name: "단축키 및 권한", icon: Keyboard, hint: "다른 앱에서 단축키와 자동 붙여넣기를 사용하려면 접근성을 허용하세요." },
  { id: "general", name: "일반", icon: SlidersHorizontal, hint: "앱 시작과 업데이트를 관리합니다." },
] as const;

export function SettingsPanel({ access, initialPage = "ai" }: { access?: AccessibilityControls; initialPage?: "ai" | "general" }) {
  const [page, setPage] = useState<(typeof categories)[number]["id"]>(initialPage);
  const category = categories.find((item) => item.id === page)!;
  const { settings, fetchSettings, updateSettings, error, isLoading } = useSettingsStore();
  const initCurrentVersion = useUpdateStore((s) => s.initCurrentVersion);
  useEffect(() => {
    void fetchSettings();
    void initCurrentVersion();
  }, [fetchSettings, initCurrentVersion]);

  const handleMaxHistoryChange = (value: number) => {
    updateSettings({ maxHistoryCount: value });
  };

  const handleDoublePressIntervalChange = (value: number) => {
    updateSettings({ doublePressInterval: value });
  };

  const handleLaunchAtLoginChange = (enabled: boolean) => {
    updateSettings({ launchAtLogin: enabled });
  };

  const handlePasteDelayChange = (value: number) => {
    updateSettings({ pasteDelayMs: value });
  };

  return (
    <div className="settings-panel mx-auto flex h-full w-full max-w-[920px] flex-col gap-3 px-5 py-4 sm:flex-row sm:gap-6 sm:py-5">
      <nav aria-label="설정 메뉴" className="flex shrink-0 gap-1 overflow-auto sm:w-[178px] sm:flex-col sm:border-r sm:border-separator sm:pr-4">
        {categories.map(({ id, name, icon: Icon }) => (
          <button
            type="button"
            key={id}
            aria-current={id === page ? "page" : undefined}
            className={`flex shrink-0 items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-body transition-colors sm:px-3 sm:py-2.5 ${id === page
              ? "bg-accent/10 font-semibold text-accent-fg"
              : "text-label hover:bg-fill"}`}
            onClick={() => setPage(id)}
          >
            <Icon size={17} className="hidden sm:block" />
            {name}
            {id === "access" && access && (!access.granted || access.restartRequired) && (
              <span className="ml-auto h-1.5 w-1.5 rounded-full bg-orange" title="권한 확인 필요" />
            )}
          </button>
        ))}
      </nav>
      <div key={page} className="min-w-0 flex-1 space-y-4 overflow-y-auto px-1 pb-4">
        <header className={page === "general" ? "[@media(max-height:360px)]:hidden" : ""}>
          <h2 className="text-[18px] font-semibold tracking-tight">{category.name}</h2>
          <p className="mt-1 text-sub text-label-2">{category.hint}</p>
        </header>
        {error && (!settings || page !== "ai") && (
          <div role="alert" className="flex items-center gap-2 text-sub text-red-fg">
            {error}
            {!settings && <Button size="sm" onClick={fetchSettings}>다시 시도</Button>}
          </div>
        )}
        {!settings && isLoading && <Spinner size={20} />}
        {settings && page === "ai" && <AiConnection settings={settings} />}
        {settings && page === "clipboard" && (
          <div className="form-group">
            <SliderRow
              title="기록 보관 개수"
              valueLabel={`${settings.maxHistoryCount}개`}
              description="최근 복사 기록을 보관할 최대 개수입니다."
              min={10}
              max={200}
              step={10}
              value={settings.maxHistoryCount}
              onChange={handleMaxHistoryChange}
              disabled={isLoading}
            />
            <ImageSettingsRow />
            <SettingsRow title="API 키 기록" description="인식한 API 키는 이 Mac에서 암호화해 보관합니다. 복사하거나 붙여넣을 때만 원문을 사용합니다.">
              <Badge icon="check" tone="green">자동 보호</Badge>
            </SettingsRow>
            <SliderRow
              title="붙여넣기 지연 시간"
              valueLabel={`${settings.pasteDelayMs}ms`}
              description="붙여넣기 실패가 있을 때만 값을 조금 높여보세요."
              min={50}
              max={500}
              step={25}
              value={settings.pasteDelayMs}
              onChange={handlePasteDelayChange}
              disabled={isLoading}
            />
          </div>
        )}
        {settings && page === "access" && (
          <>
            <div className="form-group">
              {access && (
                <SettingsRow
                  title={access.paneName}
                  description={access.restartRequired
                    ? "권한이 허용됐지만 단축키를 시작하지 못했습니다."
                    : "macOS 접근성 권한"}
                >
                  {access.granted ? (
                    <Badge tone="green" icon="check">허용됨</Badge>
                  ) : (
                    <Badge tone="orange">{access.granted === false ? "필요" : "확인 필요"}</Badge>
                  )}
                  {access.restartRequired ? (
                    <Button size="sm" variant="primary" onClick={access.restart}>TransClip 재시작</Button>
                  ) : access.granted === false ? (
                    <Button size="sm" variant="primary" loading={access.opening} onClick={access.open}>
                      시스템 설정에서 허용
                    </Button>
                  ) : (
                    <Button size="sm" onClick={access.refresh}>새로고침</Button>
                  )}
                </SettingsRow>
              )}
              <SliderRow
                title="단축키 감지"
                valueLabel={`${settings.doublePressInterval}ms`}
                description="⌘C를 두 번 누를 때 허용하는 최대 간격입니다."
                min={200}
                max={1000}
                step={50}
                value={settings.doublePressInterval}
                onChange={handleDoublePressIntervalChange}
                disabled={isLoading}
              />
            </div>
            {access?.error && <p role="alert" className="text-sub text-red-fg">{access.error}</p>}
          </>
        )}
        {page === "general" && (
          <>
            <SettingsSection title="업데이트">
              <UpdatePanel />
            </SettingsSection>
            <div className="form-group">
              {settings && <SettingsRow
                title="로그인 시 시작"
                description="macOS 로그인 후 TransClip을 자동으로 실행합니다."
              >
                <Switch
                  checked={settings.launchAtLogin}
                  onChange={handleLaunchAtLoginChange}
                  disabled={isLoading}
                  label="로그인 시 시작"
                />
              </SettingsRow>}
              <button
                type="button"
                className="form-row w-full text-left transition-colors hover:bg-fill"
                onClick={() => {
                  void invoke("open_feedback_page").catch((err) => {
                    console.error("Failed to open feedback page:", err);
                  });
                }}
              >
                <span className="min-w-0 flex-1 text-body text-label">버그 제보 · 기능 제안</span>
                <Icon name="external-link" size={15} className="shrink-0 text-label-3" />
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

interface SettingsSectionProps {
  title: string;
  footer?: ReactNode;
  children: ReactNode;
}

/** Titled, inset group of rows — the System Settings pattern. */
function SettingsSection({ title, footer, children }: SettingsSectionProps) {
  return (
    <section>
      <h2 className="mb-1.5 px-1 text-sub font-semibold text-label-2">{title}</h2>
      <div className="form-group">{children}</div>
      {footer && <p className="mt-1.5 space-y-0.5 px-1 text-caption text-label-2">{footer}</p>}
    </section>
  );
}

function ImageSettingsRow() {
  const { settings, update, busy, error } = useImageSettings();
  const [confirm, setConfirm] = useState(false);
  return (
    <>
      <SettingsRow title="이미지 기록" description="복사한 이미지와 스크린샷을 이 Mac에 저장합니다. 꺼도 기존 기록은 남습니다.">
        <Switch checked={!!settings?.enabled} disabled={busy || !settings} label="이미지 기록" onChange={update} />
      </SettingsRow>
      {!!settings?.count && (
        <SettingsRow title={`이미지 ${settings.count}개`} description={`${(settings.bytes / 1048576).toFixed(1)} / 500 MiB`}>
          <Button tone="red" size="sm" disabled={busy} onClick={() => setConfirm(true)}>이미지 기록 삭제</Button>
        </SettingsRow>
      )}
      {error && <p role="alert" className="text-sub text-red-fg">{error}</p>}
      <Modal isOpen={confirm} onClose={() => setConfirm(false)} title="이미지 기록을 삭제할까요?">
        <p className="mb-4 text-body text-label-2">고정한 이미지를 포함해 이미지 {settings?.count}개가 삭제됩니다. 텍스트 기록은 유지됩니다.</p>
        <div className="flex justify-end gap-2">
          <Button onClick={() => setConfirm(false)}>취소</Button>
          <Button tone="red" variant="primary" onClick={() => { setConfirm(false); void update(); }}>모두 삭제</Button>
        </div>
      </Modal>
    </>
  );
}

interface SettingsRowProps {
  title: ReactNode;
  description?: string;
  children?: ReactNode;
  wideControl?: boolean;
}

function SettingsRow({ title, description, children, wideControl }: SettingsRowProps) {
  return (
    <div className="form-row flex-wrap gap-y-1.5">
      <div className={wideControl ? "min-w-0 flex-[1_1_200px]" : "min-w-0 flex-[1_1_88px]"}>
        <div className="text-body text-label">{title}</div>
        {description && <p className="mt-0.5 text-caption text-label-2">{description}</p>}
      </div>
      {children && (
        <div className={`flex min-w-0 flex-wrap items-center gap-2 ${wideControl ? "flex-[1_1_250px]" : ""}`}>
          {children}
        </div>
      )}
    </div>
  );
}

interface SliderRowProps {
  title: string;
  valueLabel: string;
  description: string;
  min: number;
  max: number;
  step: number;
  value: number;
  onChange: (value: number) => void;
  disabled?: boolean;
}

function SliderRow({
  title,
  valueLabel,
  description,
  min,
  max,
  step,
  value,
  onChange,
  disabled,
}: SliderRowProps) {
  return (
    <SettingsRow wideControl title={title} description={description}>
      <Slider
        label={title}
        className="min-w-0 flex-1"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={onChange}
        disabled={disabled}
      />
      <span className="w-[52px] text-right text-sub tabular-nums text-label-2">{valueLabel}</span>
    </SettingsRow>
  );
}
