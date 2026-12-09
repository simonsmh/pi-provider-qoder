export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("Aborted"));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export async function withRequestTimeout<T>(
  caller: AbortSignal | undefined,
  timeoutMs: number,
  run: (signal: AbortSignal, armTimeout: (phase?: string) => void) => Promise<T>,
): Promise<T> {
  const timeout = new AbortController();
  const signal = caller ? AbortSignal.any([caller, timeout.signal]) : timeout.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const armTimeout = (phase?: string) => {
    clearTimeout(timer);
    timer = phase
      ? setTimeout(
          () => timeout.abort(new Error(`Qoder request timed out after ${timeoutMs}ms while waiting for ${phase}`)),
          timeoutMs,
        )
      : undefined;
  };
  try {
    signal.throwIfAborted();
    const result = await run(signal, armTimeout);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function fetchWithSignal(input: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
  if (!signal) return fetch(input, init);
  signal.throwIfAborted();
  const response = fetch(input, { ...init, signal }).then((result) => {
    if (signal.aborted) {
      void result.body?.cancel().catch(() => {});
      signal.throwIfAborted();
    }
    return result;
  });
  return waitWithSignal(response, signal);
}

export async function readResponseText(
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
  maxBytes: number,
): Promise<string> {
  if (!body) return "";
  const decoder = new TextDecoder();
  let text = "";
  let remaining = maxBytes;
  const reader = openResponseReader(body, signal);
  try {
    while (remaining > 0) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value.subarray(0, remaining), { stream: true });
      remaining -= value.length;
    }
    return text + decoder.decode();
  } finally {
    reader.close();
  }
}

export async function waitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort = () => {};
  const stopped = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([stopped, promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function openResponseReader(body: ReadableStream<Uint8Array>, signal: AbortSignal, beforeRead?: () => void) {
  const reader = body.getReader();
  let cancelled = false;
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  return {
    async read() {
      signal.throwIfAborted();
      beforeRead?.();
      const result = await reader.read().catch(() => {
        signal.throwIfAborted();
        throw new Error("Qoder server error: connection lost while reading the response body");
      });
      signal.throwIfAborted();
      return result;
    },
    close() {
      signal.removeEventListener("abort", cancel);
      // Cancellation may wait on the remote peer. Release the lock immediately.
      cancel();
      reader.releaseLock();
    },
  };
}
