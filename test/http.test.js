import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { createBloodshotRuntime } from "../dist/server.js";
import { JobManager } from "../dist/jobs.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHttpTransportServer, requireOperatorToken } from "../dist/transport.js";

const TOKEN = "test-only-operator-token-with-32-plus-characters";

async function endpoint(t, maxBodyBytes = 4096) {
  const runtime = createBloodshotRuntime({ discovery: {} });
  const server = createHttpTransportServer({
    token: TOKEN,
    maxBodyBytes,
    serverFactory: runtime.createServer,
    onShutdown: () => runtime.jobManager.shutdown(),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await runtime.jobManager.shutdown();
  });
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

function rawPost(url, requestHeaders, body) {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method: "POST", headers: requestHeaders }, (response) => {
      response.resume();
      response.once("end", () => resolve(response.statusCode));
    });
    request.once("error", reject);
    request.end(body);
  });
}

function initializeBody(id = 1) {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "http-test", version: "1.0.0" },
    },
  };
}

function headers(token = TOKEN) {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
}

test("HTTP transport requires a strong operator token", () => {
  assert.throws(() => requireOperatorToken("short"), /at least 32/);
  assert.throws(() => createHttpTransportServer({ token: `token with spaces ${"x".repeat(32)}` }), /non-whitespace/);
  assert.equal(requireOperatorToken(TOKEN), TOKEN);
});

test("HTTP rejects invalid bearer, Host, Origin, methods, and oversized bodies", async (t) => {
  const url = await endpoint(t, 512);
  const unauthorized = await fetch(`${url}/mcp`, { method: "POST", headers: headers("wrong-token"), body: "{}" });
  assert.equal(unauthorized.status, 401);
  const badHost = await rawPost(`${url}/mcp`, { ...headers(), Host: "evil.example" }, "{}");
  assert.equal(badHost, 403);
  const wrongPort = await rawPost(`${url}/mcp`, { ...headers(), Host: "127.0.0.1:9999" }, "{}");
  assert.equal(wrongPort, 403);
  const unauthenticatedPath = await fetch(`${url}/other`, { method: "POST", headers: headers("wrong-token"), body: "{}" });
  assert.equal(unauthenticatedPath.status, 401);
  const badOrigin = await fetch(`${url}/mcp`, { method: "POST", headers: { ...headers(), Origin: "http://evil.example" }, body: "{}" });
  assert.equal(badOrigin.status, 403);
  const wrongMethod = await fetch(`${url}/mcp`, { method: "GET", headers: headers() });
  assert.equal(wrongMethod.status, 405);
  const missingPath = await fetch(`${url}/other`, { method: "POST", headers: headers(), body: "{}" });
  assert.equal(missingPath.status, 404);
  const oversized = await fetch(`${url}/mcp`, { method: "POST", headers: headers(), body: JSON.stringify({ padding: "x".repeat(2048) }) });
  assert.equal(oversized.status, 413);
});

test("HTTP serves a stateless loopback MCP initialize without a session identifier", async (t) => {
  const url = await endpoint(t);
  const response = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(initializeBody()),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("mcp-session-id"), null);
  const payload = await response.json();
  assert.equal(payload.id, 1);
  assert.equal(payload.result.serverInfo.name, "bloodshot-mcp");
  assert.match(payload.result.instructions, /15-step project and asset workflow/i);

  const list = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  });
  assert.equal(list.status, 200);
  const tools = await list.json();
  assert.equal(tools.result.tools.length, 15);
  assert.equal(list.headers.get("mcp-session-id"), null);
});


test("HTTP POST requests share job state without cancelling on response close", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bloodshot-http-jobs-"));
  const config = {
    packageRoot: path.join(root, "package"),
    engineRoot: path.join(root, "engine"),
    workspaceRoot: path.join(root, "workspace"),
    bloodCc: path.join(root, "clang.exe"),
    bloodCcSource: "environment",
    clangCandidates: [],
  };
  const projectRoot = path.join(config.workspaceRoot, "projects", "demo");
  await mkdir(config.engineRoot, { recursive: true });
  await mkdir(projectRoot, { recursive: true });
  await writeFile(path.join(projectRoot, "film.blood"), "fixture");

  let release;
  let markStarted;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { markStarted = resolve; });
  const runner = async () => {
    markStarted();
    await gate;
    return { exitCode: 0, stdout: "done\n", stderr: "", timedOut: false, cancelled: false };
  };
  const manager = new JobManager(config, async () => {
    const cwd = path.join(projectRoot, "runtime");
    const film = path.join(cwd, "src", "examples", "studies", "demo.blood");
    await mkdir(path.dirname(film), { recursive: true });
    await writeFile(film, "prepared fixture");
    return { cwd, film };
  }, { runner, timeoutMs: 1_000 });
  const runtime = createBloodshotRuntime({ config, discovery: {}, jobManager: manager });
  const server = createHttpTransportServer({
    token: TOKEN,
    serverFactory: runtime.createServer,
    onShutdown: () => manager.shutdown(),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    release();
    await manager.shutdown();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  const post = async (body) => {
    const response = await fetch(url, { method: "POST", headers: headers(), body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    return response.json();
  };

  const queued = await post({
    jsonrpc: "2.0", id: 10, method: "tools/call",
    params: { name: "bloodshot_build_film", arguments: { project: "demo", sha256: "a".repeat(64) } },
  });
  const submission = JSON.parse(queued.result.content[0].text);
  await started;
  const running = await post({
    jsonrpc: "2.0", id: 11, method: "tools/call",
    params: { name: "bloodshot_job_status", arguments: { jobId: submission.jobId } },
  });
  assert.equal(JSON.parse(running.result.content[0].text).status, "running");
  release();
  const deadline = Date.now() + 2_000;
  while (manager.getStatus(submission.jobId).status !== "succeeded" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const completed = await post({
    jsonrpc: "2.0", id: 12, method: "tools/call",
    params: { name: "bloodshot_job_status", arguments: { jobId: submission.jobId } },
  });
  assert.equal(JSON.parse(completed.result.content[0].text).status, "succeeded");
});
