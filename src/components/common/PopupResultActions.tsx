import type { usePopupActions } from "@/hooks/usePopupActions";
import { Button } from "./Button";
import { Icon } from "./Icon";

type PopupActions = ReturnType<typeof usePopupActions>;

export function PopupNotice({ message }: { message: string }) {
  return (
    <div role="alert" className="mb-3 flex items-start gap-1.5 rounded-control bg-orange/10 p-2.5 text-sub font-medium text-orange-fg">
      <Icon name="warning" size={15} className="mt-px shrink-0" />
      {message}
    </div>
  );
}

export function PopupResultActions({
  actions: { outputText, perform, pasteFailed, isSaved },
  tone = "accent",
  compact = false,
}: {
  actions: PopupActions;
  tone?: "accent" | "purple";
  compact?: boolean;
}) {
  const saveLabel = isSaved ? "저장됨!" : "메모로 저장";
  const secondary = compact ? "plain" : "secondary";
  return (
    <>
      <Button
        variant={isSaved ? "tinted" : secondary}
        tone={isSaved ? "green" : "accent"}
        icon={isSaved ? "check" : compact ? "square-pencil" : undefined}
        title={compact ? saveLabel : undefined}
        onClick={() => perform("save")}
        disabled={!outputText || isSaved}
      >
        <span className={compact ? "sr-only" : undefined} aria-live="polite">{saveLabel}</span>
      </Button>
      {compact && <span aria-hidden="true" className="h-[18px] w-px bg-separator" />}
      <Button
        variant={pasteFailed ? "primary" : secondary}
        icon={compact ? "copy" : undefined}
        onClick={() => perform("copy")}
        disabled={!outputText}
        title="복사 (⌘+Shift+C)"
      >
        복사
        {!compact && (
          <span className="text-micro font-medium opacity-70" aria-hidden="true">
            ⌘⇧C
          </span>
        )}
      </Button>
      <Button
        variant={outputText && !pasteFailed ? "primary" : "secondary"}
        tone={tone}
        onClick={() => perform("replace")}
        disabled={!outputText}
        title="바꾸기 (⌘+Enter)"
      >
        바꾸기
        <span className="text-micro font-medium opacity-70" aria-hidden="true">
          ⌘↵
        </span>
      </Button>
    </>
  );
}
