import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  inspectProject,
  listProjects,
  prepareFilm,
  registerProjects,
} from "../dist/projects.js";

const RUNTIME_ENTRIES = [
  "workspace.blood",
  "scripts",
  "src",
  "tools",
  "pkg",
  "assets",
  "target/win/bin",
  "target/win/include",
  "target/win/lib",
  "target/win/share",
  "target/win/std-store",
  "target/win/env.sh",
];

function hash(source) {
  return createHash("sha256").update(source, "utf8").digest("hex");
}

function filmSource(name, body = "// handwritten native source") {
  return `namespace bloodshot.${name}\n${body}\nfn main() {}\n`;
}

async function file(root, relativeName, contents = "fixture") {
  const target = path.join(root, ...relativeName.split("/"));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, contents);
  return target;
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bloodshot-mcp-projects-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = path.join(root, "package");
  const engineRoot = path.join(root, "engine");
  const workspaceRoot = path.join(root, "workspace");
  const config = {
    packageRoot,
    engineRoot,
    workspaceRoot,
    bloodCc: path.join(root, "clang.exe"),
    bloodCcSource: "environment",
    clangCandidates: [],
  };
  await file(engineRoot, "src/examples/flagship/celadon.blood", [
    "namespace bloodshot.celadon",
    'title = "Celadon"',
    'output = "renders/celadon.png"',
    'model = "assets/celadon.model"',
    "fn Celadon() {}",
    "priv fn controls(mut params: bloodshot.FilmParams) {",
    "  let lift = params.time_ms(bloodshot.TimeParam { name: \"lift\", domain: .Camera, default_ms: 0, min_ms: 0, max_ms: 500 })?",
    "  let key_x = params.float(bloodshot.FloatParam { name: \"key_x\", domain: .Look, initial: 0.0, min: -5.0, max: 5.0 })?",
    "  let width = params.float(bloodshot.FloatParam { name: \"key_width\", domain: .Look, initial: 2.0, min: 0.5, max: 6.0 })?",
    "  let glaze = params.float(bloodshot.FloatParam { name: \"glaze\", domain: .Look, initial: 0.2, min: 0.05, max: 0.8 })?",
    "}",
    "pub fn main() -> u8 { celadon(); }",
    "",
  ].join("\n"));
  await file(engineRoot, "src/examples/flagship/copper_relay.blood", [
    "namespace bloodshot.copper_relay",
    'title = "Copper Relay"',
    'output = "previews/copper_relay.png"',
    'model = "assets/copper_relay.model"',
    "pub fn main() -> u8 { copper_relay(); }",
    "",
  ].join("\n"));
  await file(
    packageRoot,
    "examples/precision.blood",
    await readFile(path.resolve("examples/precision.blood"), "utf8"),
  );
  await file(engineRoot, "src/examples/studies/existing.blood", "namespace examples.existing\nfn main() {}\n");
  await file(engineRoot, "src/examples/studies/grouped/main.blood", "namespace examples.grouped\nfn main() {}\n");
  for (const entry of RUNTIME_ENTRIES) {
    if (entry.includes("/") || entry === "workspace.blood") {
      await file(engineRoot, entry);
    } else {
      await file(engineRoot, `${entry}/fixture.txt`);
    }
  }
  await file(engineRoot, ".git/private", "not copied");
  await file(engineRoot, "unrelated.txt", "not copied");
  return { root, config, packageRoot, engineRoot, workspaceRoot };
}

async function createThroughMcp(t, config, name, template) {
  const server = new McpServer({ name: "fixture-server", version: "1.0.0" });
  const client = new Client({ name: "fixture-client", version: "1.0.0" });
  registerProjects(server, config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const args = { name, ...(template ? { template } : {}) };
  return client.callTool({ name: "bloodshot_create_project", arguments: args });
}

function resultJson(result) {
  assert.equal(result.content[0].type, "text");
  return JSON.parse(result.content[0].text);
}

test("MCP create defaults to celadon, rewrites the template, and rejects extra keys", async (t) => {
  const { config } = await fixture(t);
  const result = await createThroughMcp(t, config, "demo_project");
  assert.notEqual(result.isError, true);
  const created = resultJson(result);
  assert.equal(created.name, "demo_project");
  assert.equal(created.sha256, hash(created.source));
  assert.match(created.source, /namespace bloodshot\.demo_project/);
  assert.match(created.source, /Demo Project/);
  assert.match(created.source, /fn DemoProject\(\)/);
  assert.match(created.source, /\.\.\/renders\/demo_project\.png/);
  assert.match(created.source, /\.\.\/assets\/demo_project\.model/);
  assert.doesNotMatch(created.source, /celadon/i);
  for (const directory of ["assets", "previews", "renders", "logs", "backups"]) {
    assert.ok((await stat(path.join(config.workspaceRoot, "projects", "demo_project", directory))).isDirectory());
  }
  assert.deepEqual(await listProjects(config), ["demo_project"]);
  assert.deepEqual(await inspectProject(config, "demo_project"), created);

  const server = new McpServer({ name: "strict-server", version: "1.0.0" });
  const client = new Client({ name: "strict-client", version: "1.0.0" });
  registerProjects(server, config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const extraKey = await client.callTool({
    name: "bloodshot_create_project",
    arguments: { name: "another_project", unexpected: true },
  });
  assert.equal(extraKey.isError, true);
  assert.match(extraKey.content[0].text, /unrecognized|invalid/i);
  assert.deepEqual(await listProjects(config), ["demo_project"]);
});

test("template names containing the template name replace the namespace once", async (t) => {
  const { config } = await fixture(t);
  const result = await createThroughMcp(t, config, "celadon_test");
  assert.notEqual(result.isError, true);
  const created = resultJson(result);
  assert.match(created.source, /namespace bloodshot\.celadon_test(?:\r?\n|$)/);
  assert.match(created.source, /title = "Celadon Test"/);
  assert.doesNotMatch(created.source, /CeladonTest Test/);
  assert.doesNotMatch(created.source, /celadon_test_test/);
});

test("MCP write requires the current revision, preserves backups, and reports failures as JSON", async (t) => {
  const { config } = await fixture(t);
  const created = resultJson(await createThroughMcp(t, config, "revisioned"));
  const server = new McpServer({ name: "write-server", version: "1.0.0" });
  const client = new Client({ name: "write-client", version: "1.0.0" });
  registerProjects(server, config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  const source = filmSource("revisioned", 'model = "../assets/custom.model"');
  const missingRevision = await client.callTool({
    name: "bloodshot_write_film",
    arguments: { name: "revisioned", source },
  });
  assert.equal(missingRevision.isError, true);
  assert.match(resultJson(missingRevision).error, /expectedSha256 is required/);
  assert.equal((await inspectProject(config, "revisioned")).source, created.source);

  const updated = await client.callTool({
    name: "bloodshot_write_film",
    arguments: { name: "revisioned", source, expectedSha256: created.sha256 },
  });
  assert.notEqual(updated.isError, true);
  assert.equal(resultJson(updated).updated, true);
  assert.equal(await readFile(path.join(config.workspaceRoot, "projects", "revisioned", "backups", `${created.sha256}.blood`), "utf8"), created.source);

  const unchanged = await client.callTool({
    name: "bloodshot_write_film",
    arguments: { name: "revisioned", source, expectedSha256: hash(source) },
  });
  assert.equal(resultJson(unchanged).updated, false);
  const extraKey = await client.callTool({
    name: "bloodshot_write_film",
    arguments: { name: "revisioned", source, expectedSha256: hash(source), unexpected: true },
  });
  assert.equal(extraKey.isError, true);
  assert.match(extraKey.content[0].text, /unrecognized|invalid/i);
  const stale = await client.callTool({
    name: "bloodshot_write_film",
    arguments: { name: "revisioned", source: filmSource("revisioned", "// stale"), expectedSha256: created.sha256 },
  });
  assert.equal(stale.isError, true);
  assert.match(resultJson(stale).error, new RegExp(`actual ${hash(source)}`));
});

test("project names reject traversal, Windows and command reservations, and engine collisions", async (t) => {
  const { config } = await fixture(t);
  for (const name of [
    "../escape", "Absolute", "con", "com1", "create_project", "celadon", "existing", "grouped",
    "qa", "render", "build", "list", "verify", "catalog", "params", "inspect", "frame", "check",
    "a".repeat(41),
  ]) {
    const result = await createThroughMcp(t, config, name);
    assert.equal(result.isError, true);
    await assert.rejects(inspectProject(config, name));
  }
  assert.deepEqual(await listProjects(config), []);
  assert.equal(await inspectProject(config, "missing_project"), undefined);
});

test("project creation is create-only and validates source size, namespace, and main", async (t) => {
  const { config, workspaceRoot } = await fixture(t);
  const created = resultJson(await createThroughMcp(t, config, "safe_project"));
  const duplicate = await createThroughMcp(t, config, "safe_project", "precision");
  assert.equal(duplicate.isError, true);
  assert.match(resultJson(duplicate).error, /already exists/);
  assert.equal((await inspectProject(config, "safe_project")).sha256, created.sha256);

  const server = new McpServer({ name: "validation-server", version: "1.0.0" });
  const client = new Client({ name: "validation-client", version: "1.0.0" });
  registerProjects(server, config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  for (const source of [
    filmSource("wrong_namespace"),
    "namespace bloodshot.safe_project\n// main\n",
    "namespace bloodshot.safe_project\nconst main = 1\n",
    "namespace bloodshot.safe_project\nnamespace /* hidden */ bloodshot.other\nfn main() {}\n",
    `namespace bloodshot.safe_project\nfn main() {}\n${"x".repeat(128 * 1024)}`,
  ]) {
    const result = await client.callTool({
      name: "bloodshot_write_film",
      arguments: { name: "safe_project", source, expectedSha256: created.sha256 },
    });
    assert.equal(result.isError, true);
  }
  assert.equal((await inspectProject(config, "safe_project")).sha256, created.sha256);
  assert.equal(await readdir(path.dirname(workspaceRoot)).then((entries) => entries.includes("escape")), false);
});

test("overlapping engine and workspace configurations are rejected before writes", async (t) => {
  const { config, engineRoot } = await fixture(t);
  const overlapping = { ...config, workspaceRoot: path.join(engineRoot, "workspace") };
  await assert.rejects(listProjects(overlapping), /must not overlap/);
  await assert.rejects(inspectProject(overlapping, "demo"), /must not overlap/);
  await assert.rejects(prepareFilm(overlapping, "demo", "0".repeat(64)), /must not overlap/);
});

test("generated templates are automatically trusted and runtime copies only pinned allowlisted files", async (t) => {
  const { config, engineRoot } = await fixture(t);
  const created = resultJson(await createThroughMcp(t, config, "trusted_demo", "copper_relay"));
  const engineWorkspace = await readFile(path.join(engineRoot, "workspace.blood"), "utf8");
  const prepared = await prepareFilm(config, "trusted_demo", created.sha256);
  const root = path.join(config.workspaceRoot, "projects", "trusted_demo");
  assert.equal(prepared.cwd, path.join(root, "runtime"));
  assert.equal(prepared.film, path.join(root, "runtime", "src", "examples", "studies", "trusted_demo.blood"));
  assert.equal(await readFile(prepared.film, "utf8"), created.source);
  assert.equal(await readFile(path.join(prepared.cwd, "workspace.blood"), "utf8"), engineWorkspace);
  await assert.rejects(stat(path.join(prepared.cwd, ".git")), /ENOENT/);
  await assert.rejects(stat(path.join(prepared.cwd, "unrelated.txt")), /ENOENT/);
  await assert.rejects(stat(path.join(root, "assets", "fixture.txt")), /ENOENT/);

  const before = await stat(prepared.film);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const repeated = await prepareFilm(config, "trusted_demo", created.sha256);
  assert.deepEqual(repeated, prepared);
  assert.equal((await stat(prepared.film)).mtimeMs, before.mtimeMs);
});

test("handwritten source requires exact operator hash approval and stale revisions cannot stage", async (t) => {
  const { config } = await fixture(t);
  const created = resultJson(await createThroughMcp(t, config, "approval_demo"));
  const source = filmSource("approval_demo", 'model = "../assets/model.bin"');
  const server = new McpServer({ name: "approval-server", version: "1.0.0" });
  const client = new Client({ name: "approval-client", version: "1.0.0" });
  registerProjects(server, config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await client.callTool({
    name: "bloodshot_write_film",
    arguments: { name: "approval_demo", source, expectedSha256: created.sha256 },
  });
  const approvedHash = hash(source);
  const previousTrust = process.env.BLOODSHOT_TRUSTED_SHA256;
  t.after(() => {
    if (previousTrust === undefined) delete process.env.BLOODSHOT_TRUSTED_SHA256;
    else process.env.BLOODSHOT_TRUSTED_SHA256 = previousTrust;
  });
  delete process.env.BLOODSHOT_TRUSTED_SHA256;
  await assert.rejects(prepareFilm(config, "approval_demo", approvedHash), (error) => {
    assert.match(error.message, new RegExp(`approval required.*${approvedHash}`, "i"));
    assert.match(error.message, /BLOODSHOT_TRUSTED_SHA256/);
    return true;
  });
  process.env.BLOODSHOT_TRUSTED_SHA256 = `${"0".repeat(64)}, ${approvedHash}`;
  const prepared = await prepareFilm(config, "approval_demo", approvedHash);
  assert.equal(await readFile(prepared.film, "utf8"), source);
  await assert.rejects(prepareFilm(config, "approval_demo", created.sha256), /revision mismatch/);
});

test("concurrent writes with one expected revision have a single winner", async (t) => {
  const { config } = await fixture(t);
  const created = resultJson(await createThroughMcp(t, config, "concurrent_demo"));
  const server = new McpServer({ name: "concurrent-server", version: "1.0.0" });
  const client = new Client({ name: "concurrent-client", version: "1.0.0" });
  registerProjects(server, config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const writes = ["// first", "// second"].map((body) => client.callTool({
    name: "bloodshot_write_film",
    arguments: {
      name: "concurrent_demo",
      source: filmSource("concurrent_demo", body),
      expectedSha256: created.sha256,
    },
  }));
  const results = await Promise.all(writes);
  assert.equal(results.filter((result) => result.isError !== true).length, 1);
  assert.equal(results.filter((result) => result.isError === true).length, 1);
  assert.equal(await readdir(path.join(config.workspaceRoot, "projects", "concurrent_demo", "backups")).then((entries) => entries.length), 1);
});

test("junctions in project storage and hard-linked films are rejected", async (t) => {
  const { config, root } = await fixture(t);
  const outside = path.join(root, "outside");
  await mkdir(outside);
  await mkdir(path.join(config.workspaceRoot, "projects"), { recursive: true });
  await symlink(outside, path.join(config.workspaceRoot, "projects", "linked_project"), "junction");
  await assert.rejects(listProjects(config), /links.*not allowed/i);

  await rm(path.join(config.workspaceRoot, "projects"), { recursive: true });
  const created = resultJson(await createThroughMcp(t, config, "hardlink_demo"));
  const film = path.join(config.workspaceRoot, "projects", "hardlink_demo", "film.blood");
  await link(film, path.join(config.workspaceRoot, "projects", "hardlink_demo", "backups", "linked.blood"));
  await assert.rejects(inspectProject(config, "hardlink_demo"), /linked|hard links/i);
  assert.equal((await inspectProject(config, "missing_project")), undefined);
  assert.ok(created.sha256);
});

test("links in the pinned engine copy tree are rejected before staging", async (t) => {
  const { config, root } = await fixture(t);
  const created = resultJson(await createThroughMcp(t, config, "engine_link_demo", "precision"));
  const outside = path.join(root, "outside-engine");
  await mkdir(outside);
  await symlink(outside, path.join(config.engineRoot, "tools", "linked"), "junction");
  await assert.rejects(prepareFilm(config, "engine_link_demo", created.sha256), /links.*not allowed/i);
  await assert.rejects(stat(path.join(config.workspaceRoot, "projects", "engine_link_demo", "runtime")), /ENOENT/);
});
