import { useEffect, useState } from "react";
import { Check, ChevronLeft, Keyboard, RotateCw } from "lucide-react";
import { Badge, Button, Spinner } from "@/components/common";
import { AiConnection, useActiveConnection } from "@/components/Settings/AiConnection";
import type { AccessibilityControls } from "@/hooks/useAccessibility";
import { useSettingsStore } from "@/store";

const appIcon = new URL("../../src-tauri/icons/128x128@2x.png", import.meta.url).href;

export function AccessibilityOnboarding({ access }: { access: AccessibilityControls }) {
  const { granted, restartRequired, paneName, usesPicker, opening, error, dismiss } = access;
  const ready = granted && !restartRequired;
  const [aiStep, setAiStep] = useState(!!ready);
  const { settings, fetchSettings, isLoading, error: loadError } = useSettingsStore();
  const connected = useActiveConnection(settings);

  useEffect(() => {
    if (aiStep && !settings) void fetchSettings();
  }, [aiStep, fetchSettings, settings]);

  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) dismiss();
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [dismiss]);

  return (
    <main className="panel settings-panel">
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-7 py-6">
        <header className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-headline">
            <img src={appIcon} width={36} height={36} alt="" draggable={false} />
            TransClip 시작하기
          </div>
          <ol className="flex items-center gap-2 text-sub font-medium text-label-2">
            {["접근성", "AI 연결"].map((name, index) => (
              <li
                key={name}
                aria-current={Number(aiStep) === index ? "step" : undefined}
                className="flex items-center gap-1.5 aria-[current=step]:text-accent-fg"
              >
                {index === 1 && <span className="mr-1 h-px w-5 bg-separator" />}
                <span className={`grid h-5 w-5 place-items-center rounded-full text-caption font-semibold ${Number(aiStep) === index ? "bg-accent text-white" : "bg-fill-2"}`}>
                  {index === 0 && ready ? <Check size={13} strokeWidth={2.5} /> : index + 1}
                </span>
                {name}
              </li>
            ))}
          </ol>
        </header>

        <section className="space-y-4">
          <div>
            <h1 aria-live="polite" className="text-[22px] font-bold leading-7 tracking-tight">
              {aiStep ? "AI 연결 방식을 선택하세요" : ready ? "단축키를 사용할 준비가 됐어요" : "접근성 권한을 허용해 주세요"}
            </h1>
            <p className="mt-1.5 text-body text-label-2">
              {aiStep ? "번역과 글 다듬기에 사용합니다. 클립보드 기록은 AI 연결 없이도 쓸 수 있어요."
                : "다른 앱에서 단축키를 감지하고 선택한 클립을 자동으로 붙여넣을 때 필요합니다."}
            </p>
          </div>
          {aiStep ? (
            settings ? <AiConnection settings={settings} /> : loadError ? (
              <div role="alert" className="flex items-center gap-2 text-sub text-red-fg">
                설정을 불러오지 못했습니다.
                <Button size="sm" onClick={fetchSettings}>다시 시도</Button>
              </div>
            ) : <Spinner size={18} />
          ) : (
            <div className="form-group">
              <div className="form-row py-4">
                <span className="grid h-10 w-10 shrink-0 place-items-center rounded-[12px] bg-accent/10 text-accent-fg">
                  <Keyboard size={24} />
                </span>
                <div className="min-w-0 flex-1">
                  <h2 className="text-title">{paneName}</h2>
                  <p className="mt-0.5 text-sub text-label-2">macOS · 개인정보 보호 및 보안</p>
                </div>
                <span role="status">
                  {granted ? <Badge tone="green" icon="check">허용 완료</Badge> : <Badge>권한 필요</Badge>}
                </span>
              </div>
              <div className="form-row flex-col items-start gap-2.5 py-4 text-body">
                {restartRequired ? <p>단축키 감지를 시작하려면 TransClip을 다시 실행해 주세요.</p>
                  : ready ? (
                    <>
                      <p><strong>⌘⌥V</strong>로 클립보드 기록을 열 수 있어요.</p>
                      <p>AI를 연결하고 텍스트를 선택한 뒤 <strong>⌘C</strong>를 두 번 누르면 번역이 시작됩니다.</p>
                    </>
                  ) : (
                    <>
                      <p>1. {usesPicker ? "시스템 설정에서 ＋를 누르고 TransClip을 선택하세요." : "시스템 설정이 열리면 TransClip 아이콘을 권한 목록으로 드래그하세요."}</p>
                      <p>2. TransClip 옆의 스위치를 켜고 이 창으로 돌아오세요.</p>
                    </>
                  )}
              </div>
            </div>
          )}
          {!aiStep && error && <p role="alert" className="text-sub text-red-fg">{error}</p>}
        </section>

        <footer className="mt-auto flex flex-wrap items-center justify-between gap-2">
          {aiStep ? (
            <>
              <Button variant="plain" onClick={() => setAiStep(false)} disabled={isLoading}>
                <ChevronLeft size={15} /> 이전
              </Button>
              <Button size="lg" variant={connected ? "primary" : "secondary"} onClick={dismiss} disabled={isLoading}>
                {connected ? "TransClip 시작하기" : "나중에 설정"}
              </Button>
            </>
          ) : (
            <>
              {!ready && <Button variant="plain" onClick={() => setAiStep(true)}>이 단계 건너뛰기</Button>}
              <div className="ml-auto flex items-center gap-2">
                {!ready && <Button onClick={access.refresh}><RotateCw size={14} /> 다시 확인</Button>}
                <Button
                  variant="primary"
                  size="lg"
                  loading={opening}
                  onClick={restartRequired ? access.restart : ready ? () => setAiStep(true) : access.open}
                >
                  {restartRequired ? "TransClip 재시작" : ready ? "계속" : "시스템 설정에서 허용하기"}
                </Button>
              </div>
            </>
          )}
        </footer>
      </div>
    </main>
  );
}
