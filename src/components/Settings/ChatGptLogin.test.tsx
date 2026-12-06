import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useSettingsStore } from "@/store";
import { ChatGptLogin } from "./ChatGptLogin";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

const invokeMock = vi.mocked(invoke);

describe("ChatGptLogin", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    useSettingsStore.setState({
      chatgptStatus: { signedIn: false, expired: false, email: null },
      isChatgptLoginPending: false,
      chatgptError: null,
    });
  });

  it("signs in through the backend and shows the account", async () => {
    let finishLogin: (value: unknown) => void = () => {};
    invokeMock.mockImplementation((command) =>
      command === "chatgpt_login"
        ? new Promise((resolve) => {
            finishLogin = resolve;
          })
        : Promise.resolve(undefined)
    );
    render(<ChatGptLogin />);

    fireEvent.click(screen.getByRole("button", { name: "ChatGPT로 로그인" }));

    expect(invokeMock).toHaveBeenCalledWith("chatgpt_login");
    expect(await screen.findByText("브라우저에서 ChatGPT 로그인을 완료해 주세요.")).toBeInTheDocument();

    finishLogin({ signedIn: true, expired: false, email: "me@example.com" });

    expect(await screen.findByText("me@example.com")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "로그아웃" })).toBeInTheDocument();
  });

  it("shows the backend error when sign-in fails", async () => {
    invokeMock.mockRejectedValue("ChatGPT 플랜 사용(token sharing)이 허용되지 않았습니다.");
    render(<ChatGptLogin />);

    fireEvent.click(screen.getByRole("button", { name: "ChatGPT로 로그인" }));

    expect(await screen.findByText(/token sharing/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "ChatGPT로 로그인" })).toBeInTheDocument();
  });

  it("cancels a pending sign-in", async () => {
    invokeMock.mockResolvedValue(undefined);
    useSettingsStore.setState({ isChatgptLoginPending: true });
    render(<ChatGptLogin />);

    fireEvent.click(screen.getByRole("button", { name: "취소" }));

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("cancel_chatgpt_login"));
    expect(await screen.findByRole("button", { name: "ChatGPT로 로그인" })).toBeInTheDocument();
  });

  it("offers to sign in again when the sign-in expired", () => {
    useSettingsStore.setState({
      chatgptStatus: { signedIn: false, expired: true, email: "me@example.com" },
    });
    render(<ChatGptLogin />);

    expect(screen.getByText("로그인 만료")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "다시 로그인" })).toBeInTheDocument();
  });

  it("signs out", async () => {
    invokeMock.mockResolvedValue({ signedIn: false, expired: false, email: null });
    useSettingsStore.setState({
      chatgptStatus: { signedIn: true, expired: false, email: "me@example.com" },
    });
    render(<ChatGptLogin />);

    fireEvent.click(screen.getByRole("button", { name: "로그아웃" }));

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("chatgpt_logout"));
    expect(await screen.findByRole("button", { name: "ChatGPT로 로그인" })).toBeInTheDocument();
  });
});
