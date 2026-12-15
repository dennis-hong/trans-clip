import { useEffect } from "react";
import { Badge, Button, Icon } from "@/components/common";
import type { AccessibilityControls } from "@/hooks/useAccessibility";

const appIcon = new URL("../../src-tauri/icons/128x128@2x.png", import.meta.url).href;

export function AccessibilityOnboarding({ access }: { access: AccessibilityControls }) {
  const { granted, restartRequired, paneName, usesPicker, opening, error, dismiss } = access;
  const ready = granted && !restartRequired;

  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") dismiss();
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [dismiss]);

  return (
    <main className="panel">
      <div className="flex min-h-full flex-col items-center overflow-auto px-7 py-6 text-center">
        <img src={appIcon} width={66} height={66} alt="" draggable={false} className="mb-3 mt-1" />
        <h1 className="text-[23px] font-bold leading-7 tracking-tight">
          {ready ? "TransClip을 사용할 준비가 됐어요" : "TransClip 시작하기"}
        </h1>
        <p className="mt-2 text-body text-label-2">
          {ready ? "텍스트를 선택하고 ⌘C를 두 번 누르면 번역이 시작됩니다."
            : "다른 앱에서 단축키로 번역하고 결과를 붙여넣을 수 있어요."}
        </p>
        <div className="my-auto w-full py-5">
          <div className="flex items-center gap-3 rounded-[18px] bg-surface px-4 py-3.5 text-left shadow-note">
            <span className="grid h-10 w-10 shrink-0 place-items-center rounded-[11px] bg-accent text-white shadow-note">
              <Icon name="keyboard" size={27} />
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="text-title">{paneName}</h2>
              <p className="mt-0.5 text-sub text-label-2">단축키 감지 및 자동 붙여넣기</p>
            </div>
            <span role="status">
              {granted ? <Badge tone="green" icon="check">허용 완료</Badge>
                : <Badge>권한 필요</Badge>}
            </span>
          </div>
          <p className={`mt-3 text-sub ${error ? "text-red-fg" : "text-label-2"}`} role={error ? "alert" : undefined}>
            {error || (restartRequired ? "단축키를 시작하지 못했습니다. TransClip을 다시 시작해 주세요."
              : ready ? "이제 단축키를 사용할 수 있어요."
              : usesPicker ? "시스템 설정에서 ＋를 누르고 TransClip을 선택하세요."
              : "시스템 설정이 열리면 TransClip을 권한 목록으로 드래그하세요.")}
          </p>
        </div>
        <div className="flex w-full items-center justify-between">
          {!ready && <Button variant="plain" onClick={dismiss}>나중에 설정</Button>}
          <Button
            variant="primary"
            size="lg"
            className="ml-auto"
            loading={opening}
            onClick={restartRequired ? access.restart : ready ? dismiss : access.open}
          >
            {restartRequired ? "TransClip 재시작" : ready ? "계속" : "시스템 설정에서 허용하기"}
          </Button>
        </div>
      </div>
    </main>
  );
}
