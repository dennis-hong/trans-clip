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
}: {
  actions: PopupActions;
  tone?: "accent" | "purple";
}) {
  return (
    <>
      <Button
        variant={isSaved ? "tinted" : "secondary"}
        tone={isSaved ? "green" : "accent"}
        icon={isSaved ? "check" : undefined}
        onClick={() => perform("save")}
        disabled={!outputText || isSaved}
      >
        {isSaved ? "저장됨!" : "메모로 저장"}
      </Button>
      <Button
        variant={pasteFailed ? "primary" : "secondary"}
        onClick={() => perform("copy")}
        disabled={!outputText}
        title="복사 (⌘+Shift+C)"
      >
        복사
        <span className="text-micro font-medium opacity-70" aria-hidden="true">
          ⌘⇧C
        </span>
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
