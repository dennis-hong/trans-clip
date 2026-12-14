import { invoke } from "@tauri-apps/api/core";

const DEFAULT_TIMEOUT_MS = 30_000;
export const STREAMING_TIMEOUT_MS = 120_000;

/**
 * Wraps Tauri invoke with a timeout to prevent infinite hangs.
 */
export async function invokeWithTimeout<T>(
  cmd: string,
  args?: Record<string, unknown>,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(
      () => reject(new DOMException(`invoke("${cmd}") timed out after ${timeoutMs}ms`, "TimeoutError")),
      timeoutMs
    );
  });

  try {
    return await Promise.race([invoke<T>(cmd, args), timeoutPromise]);
  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
  }
}
