interface StdioLifecycleOptions {
  readonly server: { close: () => Promise<void> };
  readonly jobManager: { shutdown: () => Promise<void> };
  readonly input?: {
    once: (event: "end" | "close", listener: () => void) => unknown;
  };
  readonly signalSource?: {
    once: (event: "SIGINT" | "SIGTERM", listener: () => void) => unknown;
  };
}

export function wireStdioLifecycle(options: StdioLifecycleOptions): () => Promise<void> {
  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      try {
        await options.jobManager.shutdown();
      } finally {
        await options.server.close();
      }
    })();
    return stopping;
  };
  const onStop = (): void => {
    void stop().catch(() => undefined);
  };
  const input = options.input ?? process.stdin;
  const signalSource = options.signalSource ?? process;
  input.once("end", onStop);
  input.once("close", onStop);
  signalSource.once("SIGINT", onStop);
  signalSource.once("SIGTERM", onStop);
  return stop;
}
