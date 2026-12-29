import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { JobManager, registerJobs } from "../dist/jobs.js";
import { MAX_PROCESS_OUTPUT, runProcess } from "../dist/runner.js";

const SHA = "a".repeat(64);
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);

function result(stdout = "", overrides = {}) {
  return {
    exitCode: 0,
    stdout,
    stderr: "",
    timedOut: false,
    cancelled: false,
    ...overrides,
  };
}

async function fixture(t, runner, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bloodshot-mcp-jobs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = {
    packageRoot: path.join(root, "package"),
    engineRoot: path.join(root, "engine"),
    workspaceRoot: path.join(root, "workspace"),
    bloodCc: path.join(root, "tools", "clang.exe"),
    bloodCcSource: "staged",
    clangCandidates: [],
  };
  await mkdir(config.engineRoot, { recursive: true });
  const programFiles = path.join(root, "nonstandard operator programs");
  const bashPath = path.join(programFiles, "Git", "bin", "bash.exe");
  if (options.gitBash !== false) {
    await mkdir(path.dirname(bashPath), { recursive: true });
    await writeFile(bashPath, "fixture bash");
  }
  const sourceProject = path.join(config.workspaceRoot, "projects", "demo");
  await mkdir(sourceProject, { recursive: true });
  await writeFile(path.join(sourceProject, "film.blood"), "source fixture");
  const prepared = [];
  const prepareFilm = async (receivedConfig, project, sha256) => {
    assert.equal(receivedConfig, config);
    assert.equal(sha256, SHA);
    const cwd = path.join(config.workspaceRoot, "projects", project, "runtime");
    const film = path.join(cwd, "src", "examples", "studies", `${project}.blood`);
    await mkdir(path.dirname(film), { recursive: true });
    await writeFile(film, "prepared fixture");
    prepared.push({ project, cwd, film });
    return { cwd, film };
  };
  const manager = new JobManager(config, prepareFilm, {
    runner,
    timeoutMs: 1_000,
    env: { ProgramFiles: programFiles },
  });
  t.after(() => manager.shutdown());
  return { root, config, manager, prepared, bashPath };
}

async function waitUntil(predicate, message = "condition") {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`Timed out waiting for ${message}`);
}

async function settled(manager, jobId) {
  await waitUntil(() => ["succeeded", "failed", "cancelled"].includes(manager.getStatus(jobId).status), jobId);
  return manager.getStatus(jobId);
}

function successfulRunner(calls) {
  return async (request) => {
    calls.push(request);
    request.onOutput({ stream: "stdout", text: "Working 40%\n" });
    const operation = request.args[3];
    if (operation === "verify") {
      return result(JSON.stringify({ clean: true, defects: [] }));
    }
    if (operation === "qa") {
      return result(JSON.stringify({ passed: true }));
    }
    if (operation === "frame") {
      await writeFile(request.args[6], PNG);
    }
    if (operation === "render") {
      await writeFile(request.args[5], "fixture video");
    }
    return result("done\n");
  };
}

function registry(config, manager) {
  const tools = new Map();
  const server = {
    registerTool(name, definition, callback) {
      tools.set(name, { ...definition, callback });
    },
  };
  registerJobs(server, config, manager);
  return tools;
}

function text(response) {
  return JSON.parse(response.content.find((item) => item.type === "text").text);
}

test("registers seven strict MCP tool schemas", async (t) => {
  const { config, manager } = await fixture(t, successfulRunner([]));
  const tools = registry(config, manager);
  assert.deepEqual([...tools.keys()], [
    "bloodshot_build_film",
    "bloodshot_verify_film",
    "bloodshot_render_preview",
    "bloodshot_render_final",
    "bloodshot_qa",
    "bloodshot_job_status",
    "bloodshot_cancel_job",
  ]);
  const valid = {
    bloodshot_build_film: { project: "demo", sha256: SHA },
    bloodshot_verify_film: {
      project: "demo",
      sha256: SHA,
      set: { duration_ms: "9000ms", enabled: true, exposure: 2 },
    },
    bloodshot_render_preview: { project: "demo", sha256: SHA, frames: ["f0"] },
    bloodshot_render_final: { project: "demo", sha256: SHA, confirm: true },
    bloodshot_qa: { project: "demo", sha256: SHA, output: "previews/shot.png" },
    bloodshot_job_status: { jobId: crypto.randomUUID() },
    bloodshot_cancel_job: { jobId: crypto.randomUUID() },
  };
  for (const [name, input] of Object.entries(valid)) {
    const schema = tools.get(name).inputSchema;
    assert.equal(schema.safeParse(input).success, true, name);
    assert.equal(schema.safeParse({ ...input, unexpected: true }).success, false, name);
  }
  assert.equal(tools.get("bloodshot_render_final").inputSchema.safeParse({
    project: "demo", sha256: SHA, confirm: false,
  }).success, false);
  const verifySchema = tools.get("bloodshot_verify_film").inputSchema;
  for (const value of ["9000", "1234567ms", "9000 seconds", "9000ms;rm", {}, null]) {
    assert.equal(verifySchema.safeParse({
      project: "demo", sha256: SHA, set: { duration_ms: value },
    }).success, false, String(value));
  }
});

test("SDK Client.listTools discovers seven tools and exposes the time regex", async (t) => {
  const { config, manager } = await fixture(t, successfulRunner([]));
  const server = new McpServer({ name: "jobs-test", version: "0.0.0" });
  registerJobs(server, config, manager);
  const client = new Client({ name: "jobs-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  try {
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 7);
    const verify = listed.tools.find((tool) => tool.name === "bloodshot_verify_film");
    assert.ok(verify);
    const set = verify.inputSchema.properties.set;
    assert.ok(JSON.stringify(set).includes("^[+-]?[0-9]{1,6}ms$"));
  } finally {
    await client.close();
    await server.close();
  }
});

test("resolves nonstandard Git Bash and runs one job at a time with exact arguments and minimal environment", async (t) => {
  const calls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const runner = async (request) => {
    calls.push(request);
    request.onOutput({ stream: "stderr", text: "Compiling 40%\n" });
    if (calls.length === 1) {
      await gate;
      return result("built\n");
    }
    return result('{"clean":true,"defects":[]}');
  };
  const { config, manager, prepared, bashPath } = await fixture(t, runner);
  const first = manager.submit("build", { project: "demo", sha256: SHA });
  const second = manager.submit("verify", {
    project: "demo",
    sha256: SHA,
    size: "1280x720",
    scale: 2,
    fps: 30,
    set: { exposure: 2, duration_ms: "9000ms", interpolate: false },
    spp: 16,
    trace: "cpu",
  });
  await waitUntil(() => calls.length === 1, "first process");
  assert.equal(manager.getStatus(second.jobId).status, "queued");
  assert.equal(prepared.length, 1);
  assert.equal(manager.getStatus(first.jobId).progress.percent, 40);
  const request = calls[0];
  assert.equal(request.executable, await realpath(bashPath));
  assert.deepEqual(request.args.slice(0, 4), ["--noprofile", "--norc", "scripts/bloodshot", "build"]);
  assert.equal(request.args[4], "demo");
  assert.equal(request.cwd, prepared[0].cwd);
  assert.equal(request.env.BLOOD_CC, config.bloodCc);
  assert.equal(request.env.BLOOD_JOBS, "1");
  assert.equal(request.env.BLOOD_THREADS, "2");
  assert.equal(request.env.BLOOD_CACHE_DIR, path.resolve(config.packageRoot, "..", "cache", "blood"));
  assert.equal(request.env.TEMP, path.resolve(config.packageRoot, "..", "cache", "temp"));
  assert.equal(request.env.TMP, request.env.TEMP);
  assert.equal("BASH_ENV" in request.env, false);
  assert.equal("ENV" in request.env, false);
  release();
  const built = await settled(manager, first.jobId);
  const verified = await settled(manager, second.jobId);
  assert.equal(built.status, "succeeded");
  assert.equal(verified.status, "succeeded");
  assert.deepEqual(verified.result.verify, { clean: true, defects: [] });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].args.slice(3), [
    "verify", "demo", "--size", "1280x720", "--scale", "2", "--fps", "30",
    "--set", "exposure=2", "--set", "duration_ms=9000ms", "--set", "interpolate=false", "--json",
  ]);
  assert.equal(calls[1].env.BLOODSHOT_SPP, "16");
  assert.equal(calls[1].env.BLOODSHOT_TRACE, "cpu");
  assert.equal(path.isAbsolute(prepared[0].cwd), true);
  assert.equal(path.isAbsolute(prepared[0].film), true);
  assert.equal(prepared[0].film, path.join(
    prepared[0].cwd, "src", "examples", "studies", "demo.blood",
  ));
  assert.match(await readFile(built.logPath, "utf8"), /Compiling 40%/);
  assert.ok(built.logPath.startsWith(path.join(config.workspaceRoot, "projects", "demo", "logs")));
});

test("absent operator Git Bash fails before project preparation or process launch", async (t) => {
  const calls = [];
  const { manager, prepared } = await fixture(t, successfulRunner(calls), { gitBash: false });
  const job = manager.submit("build", { project: "demo", sha256: SHA });
  const status = await settled(manager, job.jobId);
  assert.equal(status.status, "failed");
  assert.match(status.error, /Git for Windows bin\/bash\.exe was not found/);
  assert.equal(prepared.length, 0);
  assert.equal(calls.length, 0);
});

test("verify defects and QA passed:false remain visible on failed jobs", async (t) => {
  const runner = async (request) => result(request.args[3] === "verify"
    ? '{"clean":false,"defects":[{"line":7}]}'
    : '{"passed":false,"reason":"fixture"}');
  const { config, manager } = await fixture(t, runner);
  const verify = manager.submit("verify", { project: "demo", sha256: SHA });
  const verified = await settled(manager, verify.jobId);
  assert.equal(verified.status, "failed");
  assert.equal(verified.result.verify.clean, false);
  assert.deepEqual(verified.result.verify.defects, [{ line: 7 }]);
  assert.match(verified.error, /defects/);

  const qaPath = path.join(config.workspaceRoot, "projects", "demo", "previews", "shot.png");
  await mkdir(path.dirname(qaPath), { recursive: true });
  await writeFile(qaPath, PNG);
  const qa = manager.submit("qa", { project: "demo", sha256: SHA, output: "previews/shot.png" });
  const checked = await settled(manager, qa.jobId);
  assert.equal(checked.status, "failed");
  assert.deepEqual(checked.result.qa, { passed: false, reason: "fixture" });
  assert.match(checked.error, /QA failed/);
});

test("preview frames, exclusive ranges, final settings, and unique outputs are allowlisted", async (t) => {
  const calls = [];
  const { manager } = await fixture(t, successfulRunner(calls));
  const preview = manager.submit("preview", {
    project: "demo",
    sha256: SHA,
    frames: ["f0", "f57"],
    output: "shot.png",
    size: "1280x720",
    fps: 30,
    scale: 2,
    set: { exposure: 2, motion_blur: 0.5 },
    spp: 16,
    trace: "cpu",
  });
  const previewed = await settled(manager, preview.jobId);
  assert.equal(previewed.status, "succeeded");
  assert.equal(previewed.outputPaths.length, 2);
  assert.notEqual(previewed.outputPaths[0], previewed.outputPaths[1]);
  assert.ok(previewed.outputPaths.every((output) => output.includes(preview.jobId)));
  assert.deepEqual(calls[0].args.slice(3, 7), [
    "frame", calls[0].args[4], "f0", previewed.outputPaths[0].replaceAll("\\", "/"),
  ]);
  assert.deepEqual(calls[0].args.slice(7), [
    "--size", "1280x720", "--scale", "2", "--fps", "30",
    "--set", "exposure=2", "--set", "motion_blur=0.5",
  ]);
  assert.equal(calls[0].env.BLOODSHOT_SPP, "16");
  assert.equal(calls[0].env.BLOODSHOT_TRACE, "cpu");

  const range = manager.submit("preview", {
    project: "demo", sha256: SHA, from: "f0", to: "f24", output: "short.mp4",
  });
  const ranged = await settled(manager, range.jobId);
  const rangeArgs = calls[2].args.slice(3);
  assert.deepEqual(rangeArgs.slice(0, 3), [
    "render", "demo", ranged.outputPaths[0].replaceAll("\\", "/"),
  ]);
  assert.deepEqual(rangeArgs.slice(3, 7), ["--from", "f0", "--to", "f24"]);
  assert.equal(ranged.status, "succeeded");
  assert.equal(calls[2].env.BLOODSHOT_SPP, "6");

  assert.throws(() => manager.submit("final", { project: "demo", sha256: SHA }), /confirm:true/);
  const final = manager.submit("final", {
    project: "demo", sha256: SHA, output: "movie.mp4", confirm: true,
  });
  const rendered = await settled(manager, final.jobId);
  assert.equal(rendered.status, "succeeded");
  assert.ok(rendered.outputPaths[0].includes(`${final.jobId}.mp4`));
  assert.deepEqual(calls[3].args.slice(-2), ["--backend", "ffmpeg"]);
  const repeated = manager.submit("final", {
    project: "demo", sha256: SHA, output: "movie.mp4", confirm: true,
  });
  const repeatedResult = await settled(manager, repeated.jobId);
  assert.notEqual(rendered.outputPaths[0], repeatedResult.outputPaths[0]);
});

test("QA uses video syntax and rejects traversal or alternate data streams at submission", async (t) => {
  const calls = [];
  const { config, manager, prepared } = await fixture(t, successfulRunner(calls));
  const video = path.join(config.workspaceRoot, "projects", "demo", "renders", "shot.mp4");
  await mkdir(path.dirname(video), { recursive: true });
  await writeFile(video, "fixture");
  const accepted = manager.submit("qa", {
    project: "demo", sha256: SHA, output: "renders/shot.mp4",
  });
  const completed = await settled(manager, accepted.jobId);
  assert.equal(completed.status, "succeeded");
  assert.deepEqual(calls[0].args.slice(3), ["qa", "--video", video.replaceAll("\\", "/"), "--json"]);
  assert.equal(calls[0].cwd, config.engineRoot);
  const generatedName = `${"a".repeat(80)}-f57-${crypto.randomUUID()}.png`;
  assert.ok(generatedName.length > 80 && generatedName.length <= 150);
  const generated = path.join(config.workspaceRoot, "projects", "demo", "previews", generatedName);
  await mkdir(path.dirname(generated), { recursive: true });
  await writeFile(generated, PNG);
  const generatedQa = manager.submit("qa", {
    project: "demo", sha256: SHA, output: `previews/${generatedName}`,
  });
  assert.equal((await settled(manager, generatedQa.jobId)).status, "succeeded");
  assert.equal(calls[1].args[4], generated.replaceAll("\\", "/"));
  const tools = registry(config, manager);
  const immediate = await tools.get("bloodshot_qa").callback({
    project: "demo", sha256: SHA, output: "../secret.png",
  });
  assert.equal(immediate.isError, true);
  assert.match(text(immediate).error, /QA output/);
  assert.equal(text(immediate).jobId, undefined);
  for (const output of [
    "../secret.png", "previews/../shot.png", "previews/shot.png:stream", "previews/shot.gif",
  ]) {
    assert.throws(() => manager.submit("qa", { project: "demo", sha256: SHA, output }), /QA output/);
  }
  assert.equal(manager.jobs.size, 2);
  assert.equal(prepared.length, 2);
  assert.equal(calls.length, 2);
});

test("MCP responses return queued IDs and attach completed PNG images", async (t) => {
  const calls = [];
  const { config, manager } = await fixture(t, successfulRunner(calls));
  const tools = registry(config, manager);
  const queued = await tools.get("bloodshot_render_preview").callback({
    project: "demo", sha256: SHA, frames: ["f57"], output: "preview.png",
  });
  assert.equal(queued.isError, undefined);
  const { jobId } = text(queued);
  await settled(manager, jobId);
  const status = await tools.get("bloodshot_job_status").callback({ jobId, includeImage: true });
  assert.equal(text(status).status, "succeeded");
  const image = status.content.find((item) => item.type === "image");
  assert.equal(image.mimeType, "image/png");
  assert.deepEqual(Buffer.from(image.data, "base64"), PNG);
  const missing = await tools.get("bloodshot_job_status").callback({ jobId: crypto.randomUUID() });
  assert.equal(missing.isError, true);
  assert.match(text(missing).error, /Unknown job/);
});

test("cancels active and queued jobs and shutdown rejects new work", async (t) => {
  const calls = [];
  const runner = (request) => new Promise((resolve) => {
    calls.push(request);
    request.signal.addEventListener("abort", () => resolve(result("", {
      exitCode: null,
      cancelled: true,
      error: "cancelled",
    })), { once: true });
  });
  const { manager } = await fixture(t, runner);
  const active = manager.submit("build", { project: "demo", sha256: SHA });
  const queued = manager.submit("build", { project: "demo", sha256: SHA });
  await waitUntil(() => calls.length === 1, "active process");
  assert.equal(manager.cancel(queued.jobId).status, "cancelled");
  manager.cancel(active.jobId);
  assert.equal((await settled(manager, active.jobId)).status, "cancelled");
  assert.equal((await settled(manager, queued.jobId)).status, "cancelled");
  await manager.shutdown();
  assert.throws(() => manager.submit("build", { project: "demo", sha256: SHA }), /shut down/);
  assert.equal(calls[0].signal.aborted, true);
});

test("timeouts fail with logs and bounded runtime", async (t) => {
  const calls = [];
  const runner = async (request) => {
    calls.push(request);
    request.onOutput({ stream: "stderr", text: "fixture timeout\n" });
    return result("", { exitCode: null, timedOut: true, error: "Command timed out" });
  };
  const root = await mkdtemp(path.join(os.tmpdir(), "bloodshot-mcp-timeout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = {
    packageRoot: path.join(root, "package"),
    engineRoot: path.join(root, "engine"),
    workspaceRoot: path.join(root, "workspace"),
    bloodCc: path.join(root, "clang.exe"),
    bloodCcSource: "staged",
    clangCandidates: [],
  };
  const sourceProject = path.join(config.workspaceRoot, "projects", "demo");
  await mkdir(sourceProject, { recursive: true });
  await writeFile(path.join(sourceProject, "film.blood"), "source fixture");
  const manager = new JobManager(config, async () => {
    const cwd = path.join(sourceProject, "runtime");
    const film = path.join(cwd, "src", "examples", "studies", "demo.blood");
    await mkdir(path.dirname(film), { recursive: true });
    await writeFile(film, "prepared fixture");
    return { cwd, film };
  }, { runner, timeoutMs: 25 });
  t.after(() => manager.shutdown());
  const job = manager.submit("build", { project: "demo", sha256: SHA });
  const status = await settled(manager, job.jobId);
  assert.equal(status.status, "failed");
  assert.match(status.error, /timed out/);
  assert.ok(calls[0].timeoutMs > 0 && calls[0].timeoutMs <= 25);
  assert.match(await readFile(status.logPath, "utf8"), /fixture timeout/);
});

test("nonzero exits and malformed result JSON are failures", async (t) => {
  const runner = async (request) => request.args[3] === "build"
    ? result("", { exitCode: 2, stderr: "fixture compiler error" })
    : result("not-json");
  const { manager } = await fixture(t, runner);
  const build = manager.submit("build", { project: "demo", sha256: SHA });
  const built = await settled(manager, build.jobId);
  assert.equal(built.status, "failed");
  assert.match(built.error, /code 2.*fixture compiler error/);
  const verify = manager.submit("verify", { project: "demo", sha256: SHA });
  const verified = await settled(manager, verify.jobId);
  assert.equal(verified.status, "failed");
  assert.match(verified.error, /boolean clean field/);
});

test("nonzero verify and QA exits retain parsed JSON results", async (t) => {
  const runner = async (request) => request.args[3] === "verify"
    ? result('{"clean":false,"defects":["nonzero verify"]}', { exitCode: 3 })
    : result('{"passed":false,"reason":"nonzero qa"}', { exitCode: 4 });
  const { config, manager } = await fixture(t, runner);
  const verify = manager.submit("verify", { project: "demo", sha256: SHA });
  const verified = await settled(manager, verify.jobId);
  assert.equal(verified.status, "failed");
  assert.deepEqual(verified.result.verify, { clean: false, defects: ["nonzero verify"] });
  assert.match(verified.error, /code 3/);
  const qaPath = path.join(config.workspaceRoot, "projects", "demo", "previews", "shot.png");
  await mkdir(path.dirname(qaPath), { recursive: true });
  await writeFile(qaPath, PNG);
  const qa = manager.submit("qa", { project: "demo", sha256: SHA, output: "previews/shot.png" });
  const checked = await settled(manager, qa.jobId);
  assert.equal(checked.status, "failed");
  assert.deepEqual(checked.result.qa, { passed: false, reason: "nonzero qa" });
  assert.match(checked.error, /code 4/);
});

test("missing projects and log setup failures settle without runner calls or new project dirs", async (t) => {
  const calls = [];
  const { config, manager } = await fixture(t, successfulRunner(calls));
  const missingRoot = path.join(config.workspaceRoot, "projects", "missing");
  const missing = manager.submit("build", { project: "missing", sha256: SHA });
  const missingStatus = await settled(manager, missing.jobId);
  assert.equal(missingStatus.status, "failed");
  await assert.rejects(stat(missingRoot));
  const projectRoot = path.join(config.workspaceRoot, "projects", "demo");
  await writeFile(path.join(projectRoot, "logs"), "not a directory");
  const logFailure = manager.submit("build", { project: "demo", sha256: SHA });
  const logStatus = await settled(manager, logFailure.jobId);
  assert.equal(logStatus.status, "failed");
  assert.equal(logStatus.progress.message, "Failed");
  assert.equal(calls.length, 0);
});

test("successful render exits still require every declared output file", async (t) => {
  const runner = async () => result("claimed success");
  const { manager } = await fixture(t, runner);
  const preview = manager.submit("preview", { project: "demo", sha256: SHA, frames: ["f0"] });
  const previewed = await settled(manager, preview.jobId);
  assert.equal(previewed.status, "failed");
  assert.match(previewed.error, /ENOENT/);
  const final = manager.submit("final", { project: "demo", sha256: SHA, confirm: true });
  const rendered = await settled(manager, final.jobId);
  assert.equal(rendered.status, "failed");
  assert.match(rendered.error, /ENOENT/);
});

test("render basenames reject invalid shapes immediately without queueing or runtime copies", async (t) => {
  const calls = [];
  const { config, manager, prepared } = await fixture(t, successfulRunner(calls));
  for (const output of ["bad..name.png", `${"a".repeat(81)}.png`]) {
    assert.throws(
      () => manager.submit("preview", { project: "demo", sha256: SHA, frames: ["f0"], output }),
      /safe \.png basename/,
    );
  }
  assert.throws(() => manager.submit("preview", {
    project: "demo", sha256: SHA, from: "f0", to: "f1", output: "range.png",
  }), /safe \.mp4 basename/);
  assert.throws(() => manager.submit("final", {
    project: "demo", sha256: SHA, confirm: true, output: "../escape.mp4",
  }), /safe \.mp4 basename/);
  const tools = registry(config, manager);
  const immediate = await tools.get("bloodshot_render_preview").callback({
    project: "demo", sha256: SHA, frames: ["f0"], output: "../escape.png",
  });
  assert.equal(immediate.isError, true);
  assert.match(text(immediate).error, /safe \.png basename/);
  assert.equal(text(immediate).jobId, undefined);
  assert.equal(manager.jobs.size, 0);
  assert.equal(prepared.length, 0);
  assert.equal(calls.length, 0);
});

test("rejects reserved projects and unsafe render options", async (t) => {
  const calls = [];
  const { manager } = await fixture(t, successfulRunner(calls));
  for (const project of ["con", "aux", "1bad", "Bad"]) {
    assert.throws(() => manager.submit("build", { project, sha256: SHA }), /project name/);
  }
  assert.throws(() => manager.submit("preview", {
    project: "demo", sha256: SHA, frames: ["f0"], size: "641x360",
  }), /Size must be even/);
  assert.throws(() => manager.submit("preview", {
    project: "demo", sha256: SHA, from: "f20", to: "f20",
  }), /Preview range/);
  assert.throws(() => manager.submit("preview", {
    project: "demo", sha256: SHA, frames: ["f0"], set: { "bad-name": 1 },
  }), /--set/);
  assert.throws(() => manager.submit("verify", {
    project: "demo", sha256: SHA, set: { duration_ms: "9000 seconds" },
  }), /--set/);
  assert.throws(() => manager.submit("preview", {
    project: "demo", sha256: SHA, frames: ["f0", "f0"],
  }), /duplicates/);
  assert.throws(() => manager.submit("preview", {
    project: "demo", sha256: SHA, frames: ["f0"], size: "14x16",
  }), /at least 16x16/);
  assert.throws(() => manager.submit("preview", {
    project: "demo", sha256: SHA, frames: ["f0"], size: "1920x1080",
  }), /1280x720/);
  assert.throws(() => manager.submit("preview", {
    project: "demo", sha256: SHA, frames: ["f0"], spp: 17,
  }), /1 to 16/);
  assert.throws(() => manager.submit("final", {
    project: "demo", sha256: SHA, confirm: true, spp: 1025,
  }), /1 to 1024/);
  assert.throws(() => manager.submit("preview", {
    project: "demo", sha256: SHA, frames: ["f0"], scale: 1.5,
  }), /scale/);
  assert.throws(() => manager.submit("preview", {
    project: "demo", sha256: SHA, from: "f0", to: "f49",
  }), /1 to 48/);
  assert.equal(calls.length, 0);
});


test("real process runner preserves the final JSON within its output cap", async () => {
  const request = {
    executable: process.execPath,
    args: ["-e", "process.stdout.write('x'.repeat(270000) + '\\n{\"clean\":true}')"],
    cwd: os.tmpdir(),
    env: {
      SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
      PATH: process.env.PATH ?? "",
      TEMP: os.tmpdir(),
      TMP: os.tmpdir(),
    },
    timeoutMs: 2_000,
    signal: new AbortController().signal,
    onOutput: () => undefined,
  };
  const completed = await runProcess(request);
  assert.equal(completed.exitCode, 0);
  assert.equal(completed.stdout.length, MAX_PROCESS_OUTPUT);
  assert.ok(completed.stdout.endsWith('{"clean":true}'));
});

test("real process runner terminates a non-engine child on timeout", async () => {
  const started = Date.now();
  const completed = await runProcess({
    executable: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000)"],
    cwd: os.tmpdir(),
    env: {
      SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
      PATH: process.env.PATH ?? "",
      TEMP: os.tmpdir(),
      TMP: os.tmpdir(),
    },
    timeoutMs: 50,
    signal: new AbortController().signal,
    onOutput: () => undefined,
  });
  assert.equal(completed.timedOut, true);
  assert.notEqual(completed.exitCode, 0);
  assert.ok(Date.now() - started < 6_000);
});
