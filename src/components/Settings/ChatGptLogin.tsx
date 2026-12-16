import { useSettingsStore } from "@/store";
import { Badge, Button, Spinner } from "@/components/common";

/** Sign-in controls for OpenAI's "Sign in with ChatGPT" connection mode. */
export function ChatGptLogin({ onConnected }: { onConnected?: () => Promise<void> }) {
  const {
    isLoading,
    chatgptStatus,
    isChatgptLoginPending,
    chatgptError,
    loginChatgpt,
    cancelChatgptLogin,
    logoutChatgpt,
  } = useSettingsStore();

  let body;
  if (isChatgptLoginPending) {
    body = (
      <>
        <div className="flex min-w-0 flex-1 items-center gap-2 text-caption text-label-2">
          <Spinner size={14} />
          브라우저에서 ChatGPT 로그인을 완료해 주세요.
        </div>
        <Button size="sm" onClick={() => void cancelChatgptLogin()}>
          취소
        </Button>
      </>
    );
  } else if (chatgptStatus?.signedIn) {
    body = (
      <>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <Badge tone="green" icon="check">
              로그인됨
            </Badge>
            {chatgptStatus.email && (
              <span className="truncate text-caption text-label-2">{chatgptStatus.email}</span>
            )}
          </div>
          <p className="mt-0.5 text-sub text-label-2">
            API 키 없이 사용할 수 있습니다.
          </p>
        </div>
        <Button size="sm" disabled={isLoading} onClick={() => void logoutChatgpt()}>
          로그아웃
        </Button>
      </>
    );
  } else {
    const expired = chatgptStatus?.expired ?? false;
    body = (
      <>
        <div className="min-w-0 flex-1">
          {expired && (
            <Badge tone="orange" className="mb-1">
              로그인 만료
            </Badge>
          )}
          <p className="text-sub text-label-2">
            브라우저에서 로그인한 뒤 이 창으로 돌아오세요.
          </p>
        </div>
        <Button variant="primary" disabled={isLoading} onClick={async () => {
          if (await loginChatgpt()) await onConnected?.();
        }}>
          {expired ? "다시 로그인" : "ChatGPT로 로그인"}
        </Button>
      </>
    );
  }

  return (
    <>
      <div className="form-row min-h-[60px]">{body}</div>
      {chatgptError && !isChatgptLoginPending && (
        <div className="form-row">
          <p role="alert" className="text-caption text-red-fg">{chatgptError}</p>
        </div>
      )}
    </>
  );
}
