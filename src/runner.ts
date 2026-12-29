import { spawn } from "node:child_process";
import path from "node:path";

export const MAX_PROCESS_OUTPUT = 256 * 1024;

export interface ProcessOutput {
  readonly stream: "stdout" | "stderr";
  readonly text: string;
}

export interface ProcessRequest {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly onOutput: (output: ProcessOutput) => void;
}

export interface ProcessResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly error?: string;
}

export type ProcessRunner = (request: ProcessRequest) => Promise<ProcessResult>;

function killTree(pid: number, systemRoot: string | undefined, fallback: () => void): void {
  if (process.platform === "win32") {
    const windowsRoot = systemRoot && path.isAbsolute(systemRoot) ? systemRoot : "C:\\Windows";
    const taskkill = path.join(windowsRoot, "System32", "taskkill.exe");
    const killer = spawn(taskkill, ["/PID", String(pid), "/T", "/F"], {
      shell: false,
      windowsHide: true,
      stdio: "ignore",
    });
    killer.on("error", fallback);
    killer.once("exit", (code) => {
      if (code !== 0) {
        fallback();
      }
    });
    killer.unref();
  }
}

export const runProcess: ProcessRunner = (request) => new Promise((resolve) => {
  if (request.signal.aborted) {
    resolve({
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      cancelled: true,
      error: "Operation cancelled",
    });
    return;
  }

  const child = spawn(request.executable, [...request.args], {
    cwd: request.cwd,
    env: { ...request.env },
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let settled = false;
  let killed = false;
  let exited = false;
  let killFallback: NodeJS.Timeout | undefined;

  const finish = (result: ProcessResult): void => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(timeout);
    if (killFallback) {
      clearTimeout(killFallback);
    }
    request.signal.removeEventListener("abort", abort);
    resolve(result);
  };
  const forceKill = (): void => {
    if (!exited) {
      child.kill("SIGKILL");
    }
  };
  const kill = (): void => {
    if (killed || exited || settled) {
      return;
    }
    killed = true;
    if (child.pid !== undefined) {
      if (process.platform === "win32") {
        killTree(child.pid, request.env.SystemRoot, forceKill);
      } else {
        child.kill("SIGTERM");
      }
    }
    killFallback = setTimeout(() => {
      forceKill();
      finish({
        exitCode: null,
        stdout,
        stderr,
        timedOut,
        cancelled: request.signal.aborted,
        error: timedOut
          ? `Command timed out after ${request.timeoutMs} ms`
          : "Process did not terminate cleanly after cancellation",
      });
    }, 5_000);
    killFallback.unref();
  };
  const timeout = setTimeout(() => {
    timedOut = true;
    kill();
  }, request.timeoutMs);
  timeout.unref();
  const abort = (): void => kill();
  request.signal.addEventListener("abort", abort, { once: true });

  const capture = (stream: "stdout" | "stderr", text: string): void => {
    if (stream === "stdout") {
      stdout = `${stdout}${text}`.slice(-MAX_PROCESS_OUTPUT);
    } else {
      stderr = `${stderr}${text}`.slice(-MAX_PROCESS_OUTPUT);
    }
    request.onOutput({ stream, text });
  };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (text: string) => capture("stdout", text));
  child.stderr.on("data", (text: string) => capture("stderr", text));
  child.once("exit", () => {
    exited = true;
  });
  child.once("error", (error) => {
    finish({
      exitCode: null,
      stdout,
      stderr,
      timedOut,
      cancelled: request.signal.aborted,
      error: error.message,
    });
  });
  child.once("close", (exitCode) => {
    finish({
      exitCode,
      stdout,
      stderr,
      timedOut,
      cancelled: request.signal.aborted,
      ...(timedOut ? { error: `Command timed out after ${request.timeoutMs} ms` } : {}),
    });
  });
});
