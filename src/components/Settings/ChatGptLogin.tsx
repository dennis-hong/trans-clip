import { useSettingsStore } from "@/store";
import { Badge, Button, Spinner } from "@/components/common";

/** Sign-in controls for OpenAI's "Sign in with ChatGPT" connection mode. */
export function ChatGptLogin() {
  const {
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
          <p className="mt-0.5 text-caption text-label-3">
            ChatGPT 플랜으로 번역합니다. API 키가 필요 없습니다.
          </p>
        </div>
        <Button size="sm" onClick={() => void logoutChatgpt()}>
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
          <p className="text-caption text-label-3">
            ChatGPT 계정으로 로그인하면 API 키 없이 플랜 사용량으로 번역합니다.
          </p>
        </div>
        <Button size="sm" variant="primary" onClick={() => void loginChatgpt()}>
          {expired ? "다시 로그인" : "ChatGPT로 로그인"}
        </Button>
      </>
    );
  }

  return (
    <>
      <div className="form-row">{body}</div>
      {chatgptError && !isChatgptLoginPending && (
        <div className="form-row">
          <p className="text-caption text-red-fg">{chatgptError}</p>
        </div>
      )}
    </>
  );
}
