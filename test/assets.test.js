import assert from "node:assert/strict";
import { link, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAssets } from "../dist/assets.js";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bloodshot-assets-"));
  const workspaceRoot = path.join(root, "workspace");
  const projectRoot = path.join(workspaceRoot, "projects", "demo");
  await mkdir(path.join(workspaceRoot, "inbox"), { recursive: true });
  await mkdir(projectRoot, { recursive: true });
  await writeFile(path.join(projectRoot, "film.blood"), "Film {}\n");
  for (const directory of ["assets", "previews", "renders", "logs", "backups"]) {
    await mkdir(path.join(projectRoot, directory));
  }
  const config = {
    packageRoot: path.join(root, "package"),
    engineRoot: path.join(root, "engine"),
    workspaceRoot,
    bloodCc: path.join(root, "clang.exe"),
    bloodCcSource: "standard",
    clangCandidates: [],
  };
  const server = new McpServer({ name: "asset-test", version: "1.0.0" });
  registerAssets(server, config);
  const client = new Client({ name: "asset-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await Promise.allSettled([client.close(), server.close()]);
    await rm(root, { recursive: true, force: true });
  });
  return { root, workspaceRoot, projectRoot, client };
}

async function source(workspaceRoot, relative, contents) {
  const target = path.join(workspaceRoot, ...relative.split("/"));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, contents);
  return target;
}

function document({ fused = false, external = false } = {}) {
  const primitives = fused
    ? [
        { attributes: { POSITION: 0 }, material: 0 },
        { attributes: { POSITION: 0 }, material: 1 },
      ]
    : [{ attributes: { POSITION: 0 }, material: 0 }];
  return {
    asset: { version: "2.0", generator: "temporary test fixture" },
    scene: 0,
    scenes: [{ name: "Default", nodes: fused ? [0] : [0] }],
    nodes: fused
      ? [{ name: "Fused", mesh: 0, translation: [1, 2, 3] }]
      : [
          { name: "Root", children: [1, 2], matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 4, 5, 6, 1] },
          { name: "Left", mesh: 0, translation: [1, 0, 0], skin: 0 },
          { name: "Right", mesh: 1, rotation: [0, 0, 0, 1], scale: [2, 2, 2] },
        ],
    meshes: fused
      ? [{ name: "Combined", primitives }]
      : [{ name: "LeftMesh", primitives }, { name: "RightMesh", primitives }],
    materials: [{ name: "Red" }, { name: "Blue" }],
    accessors: [{ componentType: 5126, count: 3, type: "VEC3" }],
    buffers: [{ byteLength: 4, ...(external ? { uri: "geometry.bin" } : {}) }],
    images: external ? [{ uri: "textures/albedo.png" }] : [],
    ...(fused ? {} : {
      skins: [{ name: "Rig", joints: [0, 1], skeleton: 0 }],
      animations: [{
        name: "Idle",
        samplers: [{ input: 0, output: 0 }],
        channels: [{ sampler: 0, target: { node: 1, path: "translation" } }],
      }],
    }),
  };
}

function glb(json, binary = Buffer.from([0, 0, 0, 0])) {
  const jsonBytes = Buffer.from(JSON.stringify(json));
  const jsonLength = Math.ceil(jsonBytes.length / 4) * 4;
  const jsonChunk = Buffer.alloc(jsonLength, 0x20);
  jsonBytes.copy(jsonChunk);
  const binLength = Math.ceil(binary.length / 4) * 4;
  const binChunk = Buffer.alloc(binLength);
  binary.copy(binChunk);
  const result = Buffer.alloc(12 + 8 + jsonLength + 8 + binLength);
  result.writeUInt32LE(0x46546c67, 0);
  result.writeUInt32LE(2, 4);
  result.writeUInt32LE(result.length, 8);
  result.writeUInt32LE(jsonLength, 12);
  result.writeUInt32LE(0x4e4f534a, 16);
  jsonChunk.copy(result, 20);
  const binHeader = 20 + jsonLength;
  result.writeUInt32LE(binLength, binHeader);
  result.writeUInt32LE(0x004e4942, binHeader + 4);
  binChunk.copy(result, binHeader + 8);
  return result;
}

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.content[0].type, "text");
  const text = result.content[0].text;
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { error: text };
  }
  return { result, body };
}

test("MCP schemas are strict and multi-node inspection reports independent hierarchy and mappings", async (t) => {
  const { workspaceRoot, client } = await fixture(t);
  await source(workspaceRoot, "inbox/multi.glb", glb(document()));
  const tools = await client.listTools();
  for (const name of ["bloodshot_inspect_asset", "bloodshot_import_asset"]) {
    assert.equal(tools.tools.find((tool) => tool.name === name).inputSchema.additionalProperties, false);
  }
  const extraKey = await client.callTool({
    name: "bloodshot_inspect_asset",
    arguments: { path: "inbox/multi.glb", extra: true },
  });
  assert.equal(extraKey.isError, true);
  assert.match(extraKey.content[0].text, /unrecognized|invalid|expected/i);
  const { result, body } = await call(client, "bloodshot_inspect_asset", { path: "inbox/multi.glb" });
  assert.notEqual(result.isError, true);
  assert.equal(body.format, "glb");
  assert.equal(body.defaultScene.id, 0);
  assert.equal(body.defaultScene.selection, "explicit");
  assert.deepEqual(body.independentlyAnimatableNodeIds, [2]);
  assert.deepEqual(body.transformOnlyNodeIds, [0]);
  assert.equal(body.defaultScene.roots[0].id, 0);
  assert.deepEqual(body.defaultScene.roots[0].children.map((node) => node.id), [1, 2]);
  assert.deepEqual(body.defaultScene.roots[0].children.map((node) => node.name), ["Left", "Right"]);
  assert.equal(body.defaultScene.roots[0].transform.source, "matrix");
  assert.deepEqual(body.defaultScene.roots[0].children[0].transform.translation, [1, 0, 0]);
  assert.equal(body.defaultScene.roots[0].matrix.length, 16);
  assert.deepEqual(body.meshes.map((mesh) => mesh.primitives[0].materialName), ["Red", "Red"]);
  assert.equal(body.skins[0].name, "Rig");
  assert.equal(body.animations[0].name, "Idle");
  assert.match(body.limitations.join(" "), /deformation is not evaluated/);
});

test("fused primitives retain material mapping and explain lost object boundaries", async (t) => {
  const { workspaceRoot, client } = await fixture(t);
  await source(workspaceRoot, "inbox/fused.glb", glb(document({ fused: true })));
  const { body } = await call(client, "bloodshot_inspect_asset", { path: "inbox/fused.glb" });
  assert.equal(body.defaultScene.roots[0].id, 0);
  assert.deepEqual(body.independentlyAnimatableNodeIds, [0]);
  assert.match(body.warnings.join(" "), /Only one independently animatable component/);
  assert.equal(body.meshes[0].primitives.length, 2);
  assert.deepEqual(body.meshes[0].primitives.map((primitive) => primitive.materialName), ["Red", "Blue"]);
  assert.match(body.limitations.join(" "), /fuses 2 primitives.*cannot be recovered/);
});

test("external glTF import copies model and dependencies byte-for-byte without source changes", async (t) => {
  const { workspaceRoot, client } = await fixture(t);
  const modelPath = await source(workspaceRoot, "inbox/model.gltf", JSON.stringify(document({ external: true })));
  const bufferPath = await source(workspaceRoot, "inbox/geometry.bin", Buffer.from([1, 2, 3, 4]));
  const imagePath = await source(workspaceRoot, "inbox/textures/albedo.png", Buffer.from([5, 6, 7, 8]));
  const before = await Promise.all([modelPath, bufferPath, imagePath].map((file) => readFile(file)));
  const { result, body } = await call(client, "bloodshot_import_asset", { project: "demo", path: "inbox/model.gltf" });
  assert.notEqual(result.isError, true, JSON.stringify(body));
  assert.equal(body.model, body.inspect.path);
  assert.match(body.model, /^projects\/demo\/assets\/[0-9a-f-]{36}\/model\.gltf$/);
  assert.equal(body.files.length, 3);
  assert.ok(body.files.some((file) => file.endsWith("/geometry.bin")));
  assert.ok(body.files.some((file) => file.endsWith("/textures/albedo.png")));
  const copied = await Promise.all(body.files.map((file) => readFile(path.join(workspaceRoot, ...file.split("/")))));
  assert.deepEqual(copied, before);
  assert.deepEqual(await Promise.all([modelPath, bufferPath, imagePath].map((file) => readFile(file))), before);
  const inspected = await call(client, "bloodshot_inspect_asset", { path: body.inspect.path });
  assert.notEqual(inspected.result.isError, true);
  assert.equal(inspected.body.format, "gltf");
});

test("GLB import preserves embedded BIN and data URIs and repeated imports never overwrite", async (t) => {
  const { workspaceRoot, client } = await fixture(t);
  const embedded = document({ fused: true });
  embedded.buffers = [{ byteLength: 4 }];
  embedded.images = [{ uri: "data:image/png;base64,AA==" }];
  const original = glb(embedded);
  const modelPath = await source(workspaceRoot, "inbox/embedded.glb", original);
  const first = await call(client, "bloodshot_import_asset", { project: "demo", path: "inbox/embedded.glb" });
  const second = await call(client, "bloodshot_import_asset", { project: "demo", path: "inbox/embedded.glb" });
  assert.notEqual(first.result.isError, true, JSON.stringify(first.body));
  assert.notEqual(second.result.isError, true, JSON.stringify(second.body));
  assert.notEqual(first.body.model, second.body.model);
  assert.equal(first.body.files.length, 1);
  assert.deepEqual(await readFile(path.join(workspaceRoot, ...first.body.model.split("/"))), original);
  assert.deepEqual(await readFile(modelPath), original);
  const inspected = await call(client, "bloodshot_inspect_asset", { path: first.body.model });
  assert.notEqual(inspected.result.isError, true);
});

test("inspection and import reject rooted, traversal, encoded, network, ADS, dot, and device paths", async (t) => {
  const { client } = await fixture(t);
  const malicious = [
    "../outside.glb", "inbox/../../outside.glb", "inbox/%2e%2e/outside.glb",
    "inbox/%252e%252e/outside.glb", "inbox\\model.glb", "//server/share/model.glb",
    "C:/model.glb", "/inbox/model.glb", "inbox/model.glb:stream", "inbox/model.glb?x=1",
    "inbox/model.glb#scene", "inbox/./model.glb", "inbox/../model.glb", "inbox/CON.glb",
    "inbox/name./model.glb", "projects/demo/assets/model.glb",
  ];
  for (const assetPath of malicious) {
    const inspected = await call(client, "bloodshot_inspect_asset", { path: assetPath });
    assert.equal(inspected.result.isError, true, assetPath);
    const imported = await call(client, "bloodshot_import_asset", { project: "demo", path: assetPath });
    assert.equal(imported.result.isError, true, assetPath);
  }
  for (const project of ["CON", "Demo", "1demo", "a".repeat(41), "../demo"]) {
    const imported = await call(client, "bloodshot_import_asset", { project, path: "inbox/model.glb" });
    assert.equal(imported.result.isError, true, project);
  }
});

test("external URI escapes and network references fail before creating output", async (t) => {
  const { workspaceRoot, projectRoot, client } = await fixture(t);
  await source(workspaceRoot, "outside.bin", Buffer.from([9, 9, 9, 9]));
  for (const [name, uri] of [
    ["parent", "../outside.bin"],
    ["encoded", "%2e%2e/outside.bin"],
    ["rooted", "/outside.bin"],
    ["network", "https://example.invalid/model.bin"],
    ["query", "geometry.bin?secret"],
  ]) {
    const model = document({ external: true });
    model.buffers[0].uri = uri;
    await source(workspaceRoot, `inbox/${name}.gltf`, JSON.stringify(model));
    const imported = await call(client, "bloodshot_import_asset", { project: "demo", path: `inbox/${name}.gltf` });
    assert.equal(imported.result.isError, true, name);
  }
  assert.deepEqual(await readdir(path.join(projectRoot, "assets")), []);
});

test("junctions, hardlinks, and nonregular sources are rejected without mutation", async (t) => {
  const { root, workspaceRoot, client } = await fixture(t);
  const outsideModel = await source(root, "outside/model.glb", glb(document({ fused: true })));
  const junction = path.join(workspaceRoot, "inbox", "linked");
  try {
    await symlink(path.dirname(outsideModel), junction, "junction");
  } catch (error) {
    if (error.code === "EPERM" || error.code === "EACCES") {
      t.skip("This Windows account cannot create a junction fixture.");
      return;
    }
    throw error;
  }
  const linked = await call(client, "bloodshot_import_asset", { project: "demo", path: "inbox/linked/model.glb" });
  assert.equal(linked.result.isError, true);
  const hardlink = await source(workspaceRoot, "inbox/hardlink.glb", glb(document({ fused: true })));
  await link(hardlink, path.join(workspaceRoot, "inbox", "hardlink-other.glb"));
  const hardlinked = await call(client, "bloodshot_import_asset", { project: "demo", path: "inbox/hardlink.glb" });
  assert.equal(hardlinked.result.isError, true);
  await mkdir(path.join(workspaceRoot, "inbox", "directory.glb"));
  const nonregular = await call(client, "bloodshot_import_asset", { project: "demo", path: "inbox/directory.glb" });
  assert.equal(nonregular.result.isError, true);
  assert.deepEqual(await readFile(outsideModel), glb(document({ fused: true })));
});

test("malformed GLB bounds, node cycles, and invalid indices return MCP errors", async (t) => {
  const { workspaceRoot, client } = await fixture(t);
  const truncated = glb(document({ fused: true }));
  truncated.writeUInt32LE(truncated.length + 4, 8);
  await source(workspaceRoot, "inbox/truncated.glb", truncated);
  const cyclic = document({ fused: true });
  cyclic.nodes = [{ name: "A", children: [1] }, { name: "B", children: [0] }];
  cyclic.scenes = [{ nodes: [0] }];
  await source(workspaceRoot, "inbox/cyclic.glb", glb(cyclic));
  const invalid = document({ fused: true });
  invalid.meshes[0].primitives[0].material = 99;
  await source(workspaceRoot, "inbox/invalid.glb", glb(invalid));
  const badAccessor = document({ fused: true });
  badAccessor.accessors[0].bufferView = 9;
  await source(workspaceRoot, "inbox/accessor.glb", glb(badAccessor));
  const multipleBinaryBuffers = document({ fused: true });
  multipleBinaryBuffers.buffers = [{ byteLength: 4 }, { byteLength: 4 }];
  await source(workspaceRoot, "inbox/buffers.glb", glb(multipleBinaryBuffers));
  const badQuaternion = document({ fused: true });
  badQuaternion.nodes[0].rotation = [0, 0, 0, 0];
  await source(workspaceRoot, "inbox/quaternion.glb", glb(badQuaternion));
  for (const name of ["truncated", "cyclic", "invalid", "accessor", "buffers", "quaternion"]) {
    const inspected = await call(client, "bloodshot_inspect_asset", { path: `inbox/${name}.glb` });
    assert.equal(inspected.result.isError, true, name);
    assert.equal(typeof inspected.body.error, "string");
  }
});


test("scene fallbacks are explicit and skinned ancestry excludes inherited mesh nodes", async (t) => {
  const { workspaceRoot, client } = await fixture(t);
  const firstScene = document({ fused: true });
  delete firstScene.scene;
  await source(workspaceRoot, "inbox/first-scene.glb", glb(firstScene));
  const first = await call(client, "bloodshot_inspect_asset", { path: "inbox/first-scene.glb" });
  assert.equal(first.body.defaultScene.id, 0);
  assert.equal(first.body.defaultScene.selection, "first-scene");
  assert.match(first.body.warnings.join(" "), /No explicit default scene.*first scene 0/);

  const rootsOnly = document();
  delete rootsOnly.scene;
  rootsOnly.scenes = [];
  await source(workspaceRoot, "inbox/roots-only.glb", glb(rootsOnly));
  const roots = await call(client, "bloodshot_inspect_asset", { path: "inbox/roots-only.glb" });
  assert.equal(roots.body.defaultScene.id, null);
  assert.equal(roots.body.defaultScene.selection, "root-nodes");
  assert.deepEqual(roots.body.defaultScene.roots.map((node) => node.id), [0]);
  assert.match(roots.body.warnings.join(" "), /showing all root nodes/);

  const inheritedSkin = document({ fused: true });
  inheritedSkin.nodes = [
    { name: "Skinned parent", mesh: 0, skin: 0, children: [1] },
    { name: "Inherited child", mesh: 0, translation: [1, 0, 0] },
  ];
  inheritedSkin.skins = [{ joints: [0] }];
  await source(workspaceRoot, "inbox/inherited-skin.glb", glb(inheritedSkin));
  const skinned = await call(client, "bloodshot_inspect_asset", { path: "inbox/inherited-skin.glb" });
  assert.deepEqual(skinned.body.independentlyAnimatableNodeIds, []);
  assert.match(skinned.body.limitations.join(" "), /children inherit parent transforms.*skinned ancestry/);
});

test("Bloodshot-scale precision shape exposes all 23 node IDs, 10 meshes, and 6 materials", async (t) => {
  const { workspaceRoot, client } = await fixture(t);
  const precision = document({ fused: true });
  precision.materials = Array.from({ length: 6 }, (_, i) => ({ name: `Material ${i}` }));
  precision.meshes = Array.from({ length: 10 }, (_, i) => ({
    name: `Mesh ${i}`,
    primitives: [{ attributes: { POSITION: 0 }, material: i % 6 }],
  }));
  precision.nodes = Array.from({ length: 23 }, (_, i) => ({
    name: `Precision node ${i}`,
    translation: [i, 0, 0],
    ...(i < 10 ? { mesh: i } : {}),
    ...(i === 0 ? { children: Array.from({ length: 22 }, (_, child) => child + 1) } : {}),
  }));
  await source(workspaceRoot, "inbox/precision-shape.glb", glb(precision));
  const { result, body } = await call(client, "bloodshot_inspect_asset", { path: "inbox/precision-shape.glb" });
  assert.notEqual(result.isError, true, JSON.stringify(body));
  assert.equal(body.defaultScene.roots[0].children.length, 22);
  assert.deepEqual(body.independentlyAnimatableNodeIds, Array.from({ length: 10 }, (_, i) => i));
  assert.deepEqual(body.transformOnlyNodeIds, Array.from({ length: 13 }, (_, i) => i + 10));
  assert.equal(body.meshes.length, 10);
  assert.equal(body.materials.length, 6);
});

test("response and name bounds fail clearly before returning oversized JSON", async (t) => {
  const { workspaceRoot, client } = await fixture(t);
  const oversized = document({ fused: true });
  delete oversized.scene;
  oversized.scenes = [];
  oversized.nodes = Array.from({ length: 3000 }, (_, i) => ({
    name: `${i}-${"n".repeat(255 - String(i).length)}`,
    translation: [i, 0, 0],
  }));
  await source(workspaceRoot, "inbox/oversized.glb", glb(oversized));
  const response = await call(client, "bloodshot_inspect_asset", { path: "inbox/oversized.glb" });
  assert.equal(response.result.isError, true);
  assert.match(response.body.error, /JSON response exceeds the 786432-byte limit/);
  assert.ok(Buffer.byteLength(response.result.content[0].text, "utf8") < 768 * 1024);

  const longName = document({ fused: true });
  longName.nodes[0].name = "x".repeat(257);
  await source(workspaceRoot, "inbox/long-name.glb", glb(longName));
  const named = await call(client, "bloodshot_inspect_asset", { path: "inbox/long-name.glb" });
  assert.equal(named.result.isError, true);
  assert.match(named.body.error, /at most 256 UTF-8 bytes/);
});

test("scene membership is per scene while global traversal work remains capped", async (t) => {
  const { workspaceRoot, client } = await fixture(t);
  const shared = document();
  shared.scenes = [{ name: "First", nodes: [0] }, { name: "Second", nodes: [0] }];
  await source(workspaceRoot, "inbox/shared-scenes.glb", glb(shared));
  const allowed = await call(client, "bloodshot_inspect_asset", { path: "inbox/shared-scenes.glb" });
  assert.notEqual(allowed.result.isError, true, JSON.stringify(allowed.body));
  assert.equal(allowed.body.defaultScene.id, 0);
  assert.deepEqual(allowed.body.independentlyAnimatableNodeIds, [2]);

  const duplicate = document({ fused: true });
  duplicate.scenes = [{ nodes: [0, 0] }];
  const overlap = document();
  overlap.scenes = [{ nodes: [0, 1] }];
  const nonRoot = document();
  nonRoot.scenes = [{ nodes: [1] }];
  const deep = document({ fused: true });
  deep.nodes = Array.from({ length: 258 }, (_, i) => ({
    ...(i + 1 < 258 ? { children: [i + 1] } : {}),
  }));
  const excessiveScenes = document();
  excessiveScenes.scenes = Array.from({ length: 2000 }, () => ({ nodes: [0] }));
  for (const [name, model] of Object.entries({ duplicate, overlap, nonRoot, deep, excessiveScenes })) {
    await source(workspaceRoot, `inbox/${name}.glb`, glb(model));
    const inspected = await call(client, "bloodshot_inspect_asset", { path: `inbox/${name}.glb` });
    assert.equal(inspected.result.isError, true, name);
  }
});

test("import rejects an external buffer smaller than its declared byteLength", async (t) => {
  const { workspaceRoot, projectRoot, client } = await fixture(t);
  const model = document({ external: true });
  model.buffers[0].byteLength = 8;
  await source(workspaceRoot, "inbox/short-buffer.gltf", JSON.stringify(model));
  await source(workspaceRoot, "inbox/geometry.bin", Buffer.from([1, 2, 3, 4]));
  await source(workspaceRoot, "inbox/textures/albedo.png", Buffer.from([5, 6, 7, 8]));
  const imported = await call(client, "bloodshot_import_asset", { project: "demo", path: "inbox/short-buffer.gltf" });
  assert.equal(imported.result.isError, true);
  assert.match(imported.body.error, /smaller than its declared byteLength/);
  assert.deepEqual(await readdir(path.join(projectRoot, "assets")), []);
});
