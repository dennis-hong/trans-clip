import { useEffect, useState } from "react";
import { ArrowUpCircle, RotateCw } from "lucide-react";
import { Badge, Button, Modal, Spinner, Toast } from "@/components/common";
import { updateBusy, useUpdateStore } from "@/store/updateStore";
import { useSettingsStore } from "@/store";
import type { AccessibilityControls } from "@/hooks/useAccessibility";

const status = {
  idle: "",
  current: "최신 버전입니다.",
  available: "설치 후 TransClip이 자동으로 다시 시작됩니다.",
  preparing: "열려 있는 메모 확인 중…",
  checking: "업데이트 확인 중…",
  downloading: "다운로드 중",
  verifying: "서명 확인 중…",
  installing: "설치 중…",
  restarting: "다시 시작하는 중…",
  failed: "",
  restartRequired: "설치가 완료되었습니다.",
};

export function UpdatePanel({ compact = false }: { compact?: boolean }) {
  const {
    phase, currentVersion, latestVersion, releaseNotes, progress, error,
    checkForUpdate, installUpdate, dismissUpdate, reminderUntil,
  } = useUpdateStore();
  const busy = updateBusy(phase) || phase === "checking";
  const available = phase === "available";
  const restart = phase === "restartRequired";
  const notes = releaseNotes && releaseNotes !== "See release notes on GitHub." ? releaseNotes : null;
  return (
    <div className={compact ? "space-y-2.5" : "space-y-2 px-3.5 py-2.5"}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-auto text-headline">TransClip v{currentVersion ?? "…"}</span>
        {latestVersion && (available || updateBusy(phase) || restart) && (
          <Badge tone="green">{restart ? "설치됨" : "새 버전"} v{latestVersion}</Badge>
        )}
        {!busy && !restart && !compact && (
          <Button size="sm" onClick={() => void checkForUpdate(true)}>
            <RotateCw size={12} /> {phase === "failed" ? "다시 확인" : "업데이트 확인"}
          </Button>
        )}
      </div>
      {available && notes && (
        <p tabIndex={0} aria-label="변경 사항" className={`overflow-y-auto whitespace-pre-line break-words rounded-lg bg-fill px-3 py-2 text-sub text-label ${compact ? "max-h-[74px]" : "max-h-24 [@media(max-height:360px)]:max-h-10"}`}>{notes}</p>
      )}
      {status[phase] && !error && (
        <div role="status" className="flex items-center gap-2 text-sub text-label-2">
          {busy && <Spinner size={14} />}
          {status[phase]}{phase === "downloading" && progress !== null && ` ${progress}%`}
        </div>
      )}
      {phase === "downloading" && (
        <progress aria-label="업데이트 다운로드 진행률" className="block h-1.5 w-full accent-accent" value={progress ?? undefined} max={100} />
      )}
      {error && <p role="alert" className="text-sub text-red-fg">{error}</p>}
      {compact && phase === "failed" && <Button onClick={() => void checkForUpdate(true)}>다시 확인</Button>}
      {(available || restart) && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {available && (reminderUntil > Date.now()
            ? <span className="mr-auto text-caption text-label-2">알림을 하루 미뤘습니다.</span>
            : <Button variant="plain" onClick={dismissUpdate}>내일 알림</Button>)}
          <Button variant="primary" onClick={() => void installUpdate()}>
            {restart ? "다시 시작" : error ? "업데이트 다시 시도" : "업데이트 및 재시작"}
          </Button>
        </div>
      )}
    </div>
  );
}

export function UpdateBadge() {
  const { phase, reminderUntil, error } = useUpdateStore();
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(Date.now);
  const busy = updateBusy(phase);
  useEffect(() => {
    if (reminderUntil <= Date.now()) return;
    const timer = setTimeout(() => setNow(Date.now()), reminderUntil - Date.now() + 10);
    return () => clearTimeout(timer);
  }, [reminderUntil]);
  useEffect(() => {
    if (reminderUntil > Date.now()) setOpen(false);
  }, [reminderUntil]);

  if (!open && !busy && phase !== "restartRequired" && !error &&
    (phase !== "available" || reminderUntil > Math.max(now, Date.now()))) return null;

  const title = phase === "restartRequired" ? "재시작 필요" : busy ? "업데이트 중" : error ? "업데이트 확인" : "새 버전";
  return (
    <>
      <Button size="sm" variant="tinted" aria-label={title} title={title} onClick={() => setOpen(true)}>
        {busy ? <Spinner size={14} /> : <ArrowUpCircle size={16} />}
        <span className="hidden lg:inline">{title}</span>
      </Button>
      <Modal isOpen={open} onClose={() => setOpen(false)} title="TransClip 업데이트">
        <UpdatePanel compact />
      </Modal>
    </>
  );
}

/** A prior installation never runs the first-launch wizard again. */
export function UpgradeNotice({ access, onConnect }: {
  access: AccessibilityControls;
  onConnect: () => void;
}) {
  const { completedVersion, clearCompletion } = useUpdateStore();
  const reconnect = useSettingsStore((s) => s.settings?.needsAiReconnect);
  const [deferred, setDeferred] = useState(false);
  const [skipAccess, setSkipAccess] = useState(false);
  const repair = !!completedVersion && !skipAccess && (!access.granted || access.restartRequired);

  if (repair) {
    const close = () => { setSkipAccess(true); clearCompletion(); };
    return (
      <Modal isOpen title={access.restartRequired ? "단축키를 다시 시작해 주세요" : "접근성 권한을 확인해 주세요"} onClose={close}>
        <div className="space-y-3">
          <Badge tone="green" icon="check">v{completedVersion} 업데이트 완료</Badge>
          <p className="text-body text-label-2">
            {access.restartRequired ? "권한은 허용됐지만 단축키를 시작하지 못했습니다."
              : `단축키와 자동 붙여넣기를 사용하려면 macOS ‘${access.paneName}’에서 TransClip을 허용하세요.`}
          </p>
          {access.error && <p className="text-sub text-red-fg" role="alert">{access.error}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="plain" onClick={close}>나중에</Button>
            <Button onClick={access.refresh}>다시 확인</Button>
            <Button variant="primary" loading={access.opening} onClick={access.restartRequired ? access.restart : access.open}>
              {access.restartRequired ? "다시 시작" : "시스템 설정 열기"}
            </Button>
          </div>
        </div>
      </Modal>
    );
  }
  if (reconnect && !deferred && !readNotice()) {
    const close = () => {
      setDeferred(true);
      try { localStorage.setItem("transclip.aiMigrationShown", "1"); } catch { /* session only */ }
      clearCompletion();
    };
    return (
      <Modal isOpen title="AI 연결을 다시 선택해 주세요" onClose={close}>
        <p className="text-body text-label-2">
          기존 연결 지원이 종료되었습니다. 새 연결을 선택할 때까지 AI에 텍스트를 보내지 않습니다. 클립보드 기록은 계속 사용할 수 있어요.
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="plain" onClick={close}>나중에</Button>
          <Button variant="primary" onClick={() => { close(); onConnect(); }}>AI 연결 설정</Button>
        </div>
      </Modal>
    );
  }
  return completedVersion
    ? <Toast message={`v${completedVersion} 업데이트 완료`} type="success" duration={3000} onClose={clearCompletion} />
    : null;
}

function readNotice() {
  try { return localStorage.getItem("transclip.aiMigrationShown") === "1"; } catch { return false; }
}
