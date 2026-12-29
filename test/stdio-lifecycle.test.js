import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { JobManager } from "../dist/jobs.js";
import { wireStdioLifecycle } from "../dist/stdio-lifecycle.js";

const SHA = "a".repeat(64);

async function waitUntil(predicate) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("Timed out waiting for active process");
}

test("stdin EOF cancels active work and repeated shutdown closes the server once", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bloodshot-stdio-lifecycle-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = {
    packageRoot: path.join(root, "package"),
    engineRoot: path.join(root, "engine"),
    workspaceRoot: path.join(root, "workspace"),
    bloodCc: path.join(root, "tools", "clang.exe"),
    bloodCcSource: "staged",
    clangCandidates: [],
  };
  const programFiles = path.join(root, "operator programs");
  const bashPath = path.join(programFiles, "Git", "bin", "bash.exe");
  await mkdir(path.dirname(bashPath), { recursive: true });
  await writeFile(bashPath, "fixture bash");
  const projectRoot = path.join(config.workspaceRoot, "projects", "demo");
  await mkdir(projectRoot, { recursive: true });
  await writeFile(path.join(projectRoot, "film.blood"), "source fixture");

  let activeRequest;
  const runner = (request) => new Promise((resolve) => {
    activeRequest = request;
    request.signal.addEventListener("abort", () => resolve({
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      cancelled: true,
      error: "cancelled",
    }), { once: true });
  });
  const manager = new JobManager(config, async () => {
    const cwd = path.join(projectRoot, "runtime");
    const film = path.join(cwd, "src", "examples", "studies", "demo.blood");
    await mkdir(path.dirname(film), { recursive: true });
    await writeFile(film, "prepared fixture");
    return { cwd, film };
  }, { runner, env: { ProgramFiles: programFiles } });
  t.after(() => manager.shutdown());

  let shutdownCalls = 0;
  let closeCalls = 0;
  const input = new EventEmitter();
  const signalSource = new EventEmitter();
  const stop = wireStdioLifecycle({
    input,
    signalSource,
    jobManager: {
      shutdown: () => {
        shutdownCalls += 1;
        return manager.shutdown();
      },
    },
    server: {
      close: async () => {
        closeCalls += 1;
        assert.equal(manager.getStatus(job.jobId).status, "cancelled");
      },
    },
  });
  const job = manager.submit("build", { project: "demo", sha256: SHA });
  await waitUntil(() => activeRequest !== undefined);

  input.emit("end");
  input.emit("close");
  signalSource.emit("SIGINT");
  signalSource.emit("SIGTERM");
  const first = stop();
  const second = stop();
  assert.strictEqual(first, second);
  await first;

  assert.equal(activeRequest.signal.aborted, true);
  assert.equal(manager.getStatus(job.jobId).status, "cancelled");
  assert.equal(shutdownCalls, 1);
  assert.equal(closeCalls, 1);
});
