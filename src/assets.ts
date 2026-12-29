import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import type { DoctorConfig } from "./config.js";

const MAX_PATH_LENGTH = 1_024;
const MAX_MODEL_BYTES = 64 * 1024 ** 2;
const MAX_TOTAL_BYTES = 128 * 1024 ** 2;
const MAX_JSON_BYTES = 16 * 1024 ** 2;
const MAX_NODES = 4_096;
const MAX_REFERENCES = 512;
const MAX_URI_LENGTH = 2_048;
const MAX_DATA_URI_LENGTH = MAX_MODEL_BYTES;
const MAX_DEPTH = 256;
const MAX_RESPONSE_BYTES = 768 * 1024;
const MAX_NAME_BYTES = 256;
const MAX_COLLECTION_ITEMS = 4_096;
const MAX_PRIMITIVES_PER_MESH = 256;
const MAX_TOTAL_PRIMITIVES = 4_096;
const MAX_ATTRIBUTES_PER_PRIMITIVE = 64;
const MAX_TOTAL_ANIMATION_CHANNELS = 4_096;
const MAX_TOTAL_SKIN_JOINTS = 16_384;
const PROJECT_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
const COMPONENT_BYTES: Readonly<Record<number, number>> = {
  5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4,
};
const TYPE_COMPONENTS: Readonly<Record<string, number>> = {
  SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16,
};
const DEVICE_PATTERN = /^(?:con|prn|aux|nul|clock\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

interface SourceFile {
  readonly absolutePath: string;
  readonly bytes: Buffer;
}

interface ParsedModel {
  readonly document: Record<string, unknown>;
  readonly binary?: Buffer;
  readonly format: "glb" | "gltf";
}

interface Inspection {
  readonly document: Record<string, unknown>;
  readonly dependencies: readonly string[];
  readonly externalBufferLengths: ReadonlyMap<string, number>;
  readonly report: Record<string, unknown>;
}

interface NodeReport {
  readonly id: number;
  readonly name: string | null;
  readonly mesh: number | null;
  readonly skin: number | null;
  readonly matrix: readonly number[];
  readonly transform: Record<string, unknown>;
  readonly children: readonly NodeReport[];
}

class AssetError extends Error {}

function fail(message: string): never {
  throw new AssetError(message);
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function array(value: unknown, label: string): unknown[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    fail(`${label} must be an array.`);
  }
  return value;
}

function boundedName(value: unknown, label: string): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > MAX_NAME_BYTES) {
    fail(`${label} must be a string of at most ${MAX_NAME_BYTES} UTF-8 bytes.`);
  }
  return value;
}

function boundedCollection(values: readonly unknown[], maximum: number, label: string): void {
  if (values.length > maximum) {
    fail(`${label} exceeds the ${maximum}-item limit.`);
  }
}

function index(value: unknown, length: number, label: string): number {
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) >= length) {
    fail(`${label} is not a valid index.`);
  }
  return value as number;
}

function finiteNumbers(value: unknown, length: number, label: string): number[] {
  if (!Array.isArray(value) || value.length !== length
    || value.some((entry) => typeof entry !== "number" || !Number.isFinite(entry))) {
    fail(`${label} must contain ${length} finite numbers.`);
  }
  return [...value] as number[];
}

function safeName(value: string): void {
  if (!value || value === "." || value === ".." || value.endsWith(".") || value.endsWith(" ")
    || DEVICE_PATTERN.test(value) || /[\u0000-\u001f\u007f]/.test(value)) {
    fail("Path contains a dot, device, control, or ambiguous Windows name.");
  }
}

function safeRelative(value: string): string {
  if (!value || value.length > MAX_PATH_LENGTH || value.includes("\\")
    || value.includes("?") || value.includes("#") || value.includes(":")
    || value.startsWith("/") || path.isAbsolute(value) || path.win32.isAbsolute(value)) {
    fail("Path must be a canonical workspace-relative path using forward slashes.");
  }
  if (value.includes("%")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(value);
    } catch {
      fail("Path contains invalid percent encoding.");
    }
    if (decoded !== value) {
      fail("Encoded paths are not accepted.");
    }
  }
  const segments = value.split("/");
  if (segments.some((segment) => !segment)) {
    fail("Path contains an empty segment.");
  }
  for (const segment of segments) {
    safeName(segment);
  }
  return value;
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

async function secureDirectory(root: string, relative: string): Promise<string> {
  const absoluteRoot = path.resolve(root);
  const target = path.resolve(absoluteRoot, ...relative.split("/"));
  if (!inside(absoluteRoot, target)) {
    fail("Path escapes the workspace.");
  }
  let current = absoluteRoot;
  try {
    const rootDetails = await lstat(current);
    if (!rootDetails.isDirectory() || rootDetails.isSymbolicLink()) {
      fail("Workspace root must be a real directory.");
    }
    for (const segment of relative.split("/")) {
      current = path.join(current, segment);
      const details = await lstat(current);
      if (!details.isDirectory() || details.isSymbolicLink()) {
        fail("Path contains a non-directory, symlink, or junction.");
      }
    }
    const [realRoot, realTarget] = await Promise.all([realpath(absoluteRoot), realpath(target)]);
    if (!inside(realRoot, realTarget)) {
      fail("Resolved path escapes the workspace.");
    }
  } catch (error) {
    if (error instanceof AssetError) {
      throw error;
    }
    fail("Path does not name an accessible real directory.");
  }
  return target;
}

async function readRegular(root: string, relative: string, maximum: number): Promise<SourceFile> {
  safeRelative(relative);
  const parent = path.posix.dirname(relative);
  if (parent === ".") {
    fail("An asset must be inside a workspace directory.");
  }
  const absoluteParent = await secureDirectory(root, parent);
  const absolutePath = path.resolve(absoluteParent, path.posix.basename(relative));
  if (!inside(path.resolve(root), absolutePath)) {
    fail("Path escapes the workspace.");
  }
  let handle;
  try {
    const before = await lstat(absolutePath);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) {
      fail("Asset sources must be regular, non-hardlinked files.");
    }
    if (before.size > maximum) {
      fail(`File exceeds the ${maximum}-byte limit.`);
    }
    handle = await open(absolutePath, "r");
    const after = await handle.stat();
    if (!after.isFile() || after.nlink !== 1 || after.size !== before.size
      || after.ino !== before.ino) {
      fail("Asset source changed or is not a regular, non-hardlinked file.");
    }
    const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(absolutePath)]);
    if (!inside(realRoot, realTarget)) {
      fail("Resolved file escapes the workspace.");
    }
    const bytes = await handle.readFile();
    if (bytes.length > maximum) {
      fail(`File exceeds the ${maximum}-byte limit.`);
    }
    return { absolutePath, bytes };
  } catch (error) {
    if (error instanceof AssetError) {
      throw error;
    }
    fail("Asset source is missing or cannot be read safely.");
  } finally {
    if (handle) {
      await handle.close();
    }
  }
  return fail("Asset source could not be read safely.");
}

function decodeDataUri(uri: string): Buffer {
  if (uri.length > MAX_DATA_URI_LENGTH) {
    fail("Embedded data URI exceeds the size limit.");
  }
  const match = /^data:([^,]*),([\s\S]*)$/i.exec(uri);
  if (!match) {
    fail("Malformed data URI.");
  }
  const metadata = match[1] ?? "";
  const data = match[2] ?? "";
  try {
    if (/(?:^|;)base64$/i.test(metadata)) {
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data) || data.length % 4 !== 0) {
        fail("Malformed base64 data URI.");
      }
      return Buffer.from(data, "base64");
    }
    return Buffer.from(decodeURIComponent(data), "utf8");
  } catch (error) {
    if (error instanceof AssetError) {
      throw error;
    }
    fail("Malformed embedded data URI.");
  }
}

function validateExternalUri(uri: string): void {
  if (!uri || uri.length > MAX_URI_LENGTH || /[?#]/.test(uri)
    || /^[a-z][a-z0-9+.-]*:/i.test(uri) || uri.startsWith("//")) {
    fail("External references must be short relative URIs without queries or fragments.");
  }
}

function dependencyPath(modelRelative: string, uri: string): string {
  validateExternalUri(uri);
  let decoded: string;
  try {
    decoded = decodeURIComponent(uri);
  } catch {
    fail("External reference contains invalid percent encoding.");
  }
  safeRelative(decoded);
  const parent = path.posix.dirname(modelRelative);
  const resolved = path.posix.normalize(path.posix.join(parent, decoded));
  safeRelative(resolved);
  const fromParent = path.posix.relative(parent, resolved);
  if (!fromParent || fromParent === ".." || fromParent.startsWith("../")) {
    fail("External reference escapes the model directory.");
  }
  return resolved;
}

function localMatrix(node: Record<string, unknown>, label: string): {
  matrix: number[];
  transform: Record<string, unknown>;
} {
  if (node.matrix !== undefined) {
    if (node.translation !== undefined || node.rotation !== undefined || node.scale !== undefined) {
      fail(`${label} cannot combine matrix with TRS properties.`);
    }
    const matrix = finiteNumbers(node.matrix, 16, `${label}.matrix`);
    return { matrix, transform: { source: "matrix", matrix } };
  }
  const translation = node.translation === undefined
    ? [0, 0, 0] : finiteNumbers(node.translation, 3, `${label}.translation`);
  const rotation = node.rotation === undefined
    ? [0, 0, 0, 1] : finiteNumbers(node.rotation, 4, `${label}.rotation`);
  const scale = node.scale === undefined
    ? [1, 1, 1] : finiteNumbers(node.scale, 3, `${label}.scale`);
  const [x = 0, y = 0, z = 0, w = 1] = rotation;
  if (Math.abs(x * x + y * y + z * z + w * w - 1) > 1e-4) {
    fail(`${label}.rotation must be a unit quaternion.`);
  }
  const [sx = 1, sy = 1, sz = 1] = scale;
  const [tx = 0, ty = 0, tz = 0] = translation;
  const matrix = [
    (1 - 2 * y * y - 2 * z * z) * sx,
    (2 * x * y + 2 * w * z) * sx,
    (2 * x * z - 2 * w * y) * sx,
    0,
    (2 * x * y - 2 * w * z) * sy,
    (1 - 2 * x * x - 2 * z * z) * sy,
    (2 * y * z + 2 * w * x) * sy,
    0,
    (2 * x * z + 2 * w * y) * sz,
    (2 * y * z - 2 * w * x) * sz,
    (1 - 2 * x * x - 2 * y * y) * sz,
    0,
    tx, ty, tz, 1,
  ];
  return { matrix, transform: { source: "trs", translation, rotation, scale } };
}

function inspectDocument(document: Record<string, unknown>, binary: Buffer | undefined): Inspection {
  const asset = object(document.asset, "asset");
  if (asset.version !== "2.0") {
    fail("Only glTF 2.0 assets are supported.");
  }
  const nodes = array(document.nodes, "nodes").map((node, i) => object(node, `nodes[${i}]`));
  if (nodes.length > MAX_NODES) {
    fail(`Asset exceeds the ${MAX_NODES}-node limit.`);
  }
  const scenes = array(document.scenes, "scenes").map((scene, i) => object(scene, `scenes[${i}]`));
  const meshes = array(document.meshes, "meshes").map((mesh, i) => object(mesh, `meshes[${i}]`));
  const materials = array(document.materials, "materials").map((material, i) => object(material, `materials[${i}]`));
  const skins = array(document.skins, "skins").map((skin, i) => object(skin, `skins[${i}]`));
  const animations = array(document.animations, "animations").map((animation, i) => object(animation, `animations[${i}]`));
  const accessors = array(document.accessors, "accessors").map((accessor, i) => object(accessor, `accessors[${i}]`));
  const buffers = array(document.buffers, "buffers").map((buffer, i) => object(buffer, `buffers[${i}]`));
  const bufferViews = array(document.bufferViews, "bufferViews").map((view, i) => object(view, `bufferViews[${i}]`));
  const images = array(document.images, "images").map((image, i) => object(image, `images[${i}]`));
  for (const [label, values] of [
    ["scenes", scenes], ["meshes", meshes], ["materials", materials], ["skins", skins],
    ["animations", animations], ["accessors", accessors], ["buffers", buffers],
    ["bufferViews", bufferViews], ["images", images],
  ] as const) {
    boundedCollection(values, MAX_COLLECTION_ITEMS, label);
  }
  boundedName(asset.generator, "asset.generator");
  for (const [label, values] of [
    ["nodes", nodes], ["scenes", scenes], ["meshes", meshes], ["materials", materials],
    ["skins", skins], ["animations", animations],
  ] as const) {
    values.forEach((value, i) => boundedName(value.name, `${label}[${i}].name`));
  }
  const dependencies = new Set<string>();
  const externalBufferLengths = new Map<string, number>();

  for (const [i, buffer] of buffers.entries()) {
    const byteLength = buffer.byteLength;
    if (!Number.isSafeInteger(byteLength) || (byteLength as number) < 0
      || (byteLength as number) > MAX_MODEL_BYTES) {
      fail(`buffers[${i}].byteLength is invalid or too large.`);
    }
    if (typeof buffer.uri === "string") {
      if (/^data:/i.test(buffer.uri)) {
        if (decodeDataUri(buffer.uri).length < (byteLength as number)) {
          fail(`buffers[${i}] has a truncated embedded URI.`);
        }
      } else {
        validateExternalUri(buffer.uri);
        dependencies.add(buffer.uri);
        externalBufferLengths.set(buffer.uri, Math.max(
          externalBufferLengths.get(buffer.uri) ?? 0,
          byteLength as number,
        ));
      }
    } else if (i !== 0 || binary === undefined || binary.length < (byteLength as number)) {
      fail(`buffers[${i}] has no usable binary chunk or URI.`);
    }
  }
  for (const [i, view] of bufferViews.entries()) {
    const bufferIndex = index(view.buffer, buffers.length, `bufferViews[${i}].buffer`);
    const byteLength = view.byteLength;
    const byteOffset = view.byteOffset ?? 0;
    if (!Number.isSafeInteger(byteLength) || (byteLength as number) < 0
      || !Number.isSafeInteger(byteOffset) || (byteOffset as number) < 0) {
      fail(`bufferViews[${i}] has invalid bounds.`);
    }
    const declared = buffers[bufferIndex]?.byteLength;
    if (typeof declared !== "number"
      || (byteOffset as number) + (byteLength as number) > declared) {
      fail(`bufferViews[${i}] exceeds its buffer.`);
    }
  }
  for (const [i, accessor] of accessors.entries()) {
    const componentSize = typeof accessor.componentType === "number"
      ? COMPONENT_BYTES[accessor.componentType] : undefined;
    const components = typeof accessor.type === "string" ? TYPE_COMPONENTS[accessor.type] : undefined;
    const count = accessor.count;
    if (componentSize === undefined || components === undefined
      || !Number.isSafeInteger(count) || (count as number) < 0) {
      fail(`accessors[${i}] has an invalid type or count.`);
    }
    const elementSize = componentSize * components;
    if (accessor.bufferView !== undefined) {
      const viewIndex = index(accessor.bufferView, bufferViews.length, `accessors[${i}].bufferView`);
      const view = bufferViews[viewIndex] ?? fail(`accessors[${i}] has no buffer view.`);
      const offset = accessor.byteOffset ?? 0;
      const stride = view.byteStride ?? elementSize;
      if (!Number.isSafeInteger(offset) || (offset as number) < 0
        || !Number.isSafeInteger(stride) || (stride as number) < elementSize
        || typeof view.byteLength !== "number") {
        fail(`accessors[${i}] has invalid buffer bounds.`);
      }
      const used = count === 0 ? 0 : ((count as number) - 1) * (stride as number) + elementSize;
      if ((offset as number) + used > view.byteLength) {
        fail(`accessors[${i}] exceeds its buffer view.`);
      }
    }
    if (accessor.sparse !== undefined) {
      const sparse = object(accessor.sparse, `accessors[${i}].sparse`);
      const sparseCount = sparse.count;
      if (!Number.isSafeInteger(sparseCount) || (sparseCount as number) < 1
        || (sparseCount as number) > (count as number)) {
        fail(`accessors[${i}].sparse.count is invalid.`);
      }
      const sparseIndices = object(sparse.indices, `accessors[${i}].sparse.indices`);
      const sparseValues = object(sparse.values, `accessors[${i}].sparse.values`);
      index(sparseIndices.bufferView, bufferViews.length, `accessors[${i}].sparse.indices.bufferView`);
      index(sparseValues.bufferView, bufferViews.length, `accessors[${i}].sparse.values.bufferView`);
    }
  }
  for (const [i, image] of images.entries()) {
    if (typeof image.uri === "string") {
      if (/^data:/i.test(image.uri)) {
        decodeDataUri(image.uri);
      } else {
        validateExternalUri(image.uri);
        dependencies.add(image.uri);
      }
    } else {
      index(image.bufferView, bufferViews.length, `images[${i}].bufferView`);
    }
  }
  if (dependencies.size > MAX_REFERENCES) {
    fail(`Asset exceeds the ${MAX_REFERENCES}-reference limit.`);
  }

  const parents = new Array<number>(nodes.length).fill(0);
  const children = nodes.map((node, i) => {
    const childIndices = array(node.children, `nodes[${i}].children`)
      .map((child, j) => index(child, nodes.length, `nodes[${i}].children[${j}]`));
    if (new Set(childIndices).size !== childIndices.length) {
      fail(`nodes[${i}] repeats a child.`);
    }
    for (const child of childIndices) {
      parents[child] = (parents[child] ?? 0) + 1;
    }
    if (node.mesh !== undefined) {
      index(node.mesh, meshes.length, `nodes[${i}].mesh`);
    }
    if (node.skin !== undefined) {
      index(node.skin, skins.length, `nodes[${i}].skin`);
    }
    localMatrix(node, `nodes[${i}]`);
    return childIndices;
  });
  const childReferenceCount = children.reduce((total, entries) => total + entries.length, 0);
  if (childReferenceCount > MAX_NODES) {
    fail("Node graph has excessive child references.");
  }
  if (parents.some((count) => count > 1)) {
    fail("Node graph contains multiple parents.");
  }
  const visiting = new Set<number>();
  const visited = new Set<number>();
  function visit(nodeIndex: number, depth: number): void {
    if (depth > MAX_DEPTH) {
      fail("Node hierarchy exceeds the depth limit.");
    }
    if (visiting.has(nodeIndex)) {
      fail("Node graph contains a cycle.");
    }
    if (visited.has(nodeIndex)) {
      return;
    }
    visiting.add(nodeIndex);
    for (const child of children[nodeIndex] ?? []) {
      visit(child, depth + 1);
    }
    visiting.delete(nodeIndex);
    visited.add(nodeIndex);
  }
  for (let i = 0; i < nodes.length; i += 1) {
    visit(i, 0);
  }
  const sceneRoots = scenes.map((scene, i) => {
    const roots = array(scene.nodes, `scenes[${i}].nodes`)
      .map((root) => index(root, nodes.length, `scenes[${i}].nodes`));
    if (new Set(roots).size !== roots.length) {
      fail(`scenes[${i}] repeats a root node.`);
    }
    for (const root of roots) {
      if (parents[root] !== 0) {
        fail(`scenes[${i}] includes a non-root node.`);
      }
    }
    return roots;
  });
  boundedCollection(sceneRoots.flat(), MAX_NODES, "Scene root references");
  let sceneReferenceCount = 0;
  for (const [sceneIndex, roots] of sceneRoots.entries()) {
    const sceneMembership = new Set<number>();
    const stack = roots.map((id) => ({ id, depth: 0 })).reverse();
    while (stack.length > 0) {
      const current = stack.pop() ?? fail("Scene traversal failed.");
      if (current.depth > MAX_DEPTH) {
        fail(`scenes[${sceneIndex}] exceeds the depth limit.`);
      }
      if (sceneMembership.has(current.id)) {
        fail(`Node ${current.id} overlaps roots within scene ${sceneIndex}.`);
      }
      sceneMembership.add(current.id);
      sceneReferenceCount += 1;
      if (sceneReferenceCount > MAX_NODES) {
        fail("Scenes contain excessive node references.");
      }
      for (const child of [...(children[current.id] ?? [])].reverse()) {
        stack.push({ id: child, depth: current.depth + 1 });
      }
    }
  }

  let totalPrimitives = 0;
  const meshReports = meshes.map((mesh, i) => {
    const primitives = array(mesh.primitives, `meshes[${i}].primitives`);
    if (primitives.length === 0) {
      fail(`meshes[${i}] has no primitives.`);
    }
    boundedCollection(primitives, MAX_PRIMITIVES_PER_MESH, `meshes[${i}].primitives`);
    totalPrimitives += primitives.length;
    if (totalPrimitives > MAX_TOTAL_PRIMITIVES) {
      fail("Asset has excessive mesh primitives.");
    }
    return {
      id: i,
      name: boundedName(mesh.name, `meshes[${i}].name`),
      primitives: primitives.map((value, j) => {
        const primitive = object(value, `meshes[${i}].primitives[${j}]`);
        const attributes = object(primitive.attributes, `meshes[${i}].primitives[${j}].attributes`);
        const attributeEntries = Object.entries(attributes);
        boundedCollection(attributeEntries, MAX_ATTRIBUTES_PER_PRIMITIVE, `meshes[${i}].primitives[${j}].attributes`);
        for (const [attribute, accessor] of attributeEntries) {
          boundedName(attribute, `meshes[${i}].primitives[${j}] attribute name`);
          index(accessor, accessors.length, `meshes[${i}].primitives[${j}] attribute`);
        }
        if (primitive.indices !== undefined) {
          index(primitive.indices, accessors.length, `meshes[${i}].primitives[${j}].indices`);
        }
        if (primitive.mode !== undefined
          && (!Number.isInteger(primitive.mode) || (primitive.mode as number) < 0 || (primitive.mode as number) > 6)) {
          fail(`meshes[${i}].primitives[${j}].mode is invalid.`);
        }
        const material = primitive.material === undefined
          ? null : index(primitive.material, materials.length, `meshes[${i}].primitives[${j}].material`);
        return {
          id: j,
          attributes: Object.keys(attributes).sort(),
          indices: primitive.indices ?? null,
          material,
          materialName: material === null ? null
            : boundedName(materials[material]?.name, `materials[${material}].name`),
          mode: primitive.mode ?? 4,
        };
      }),
    };
  });
  let totalSkinJoints = 0;
  const skinReports = skins.map((skin, i) => {
    const joints = array(skin.joints, `skins[${i}].joints`)
      .map((joint, j) => index(joint, nodes.length, `skins[${i}].joints[${j}]`));
    totalSkinJoints += joints.length;
    if (totalSkinJoints > MAX_TOTAL_SKIN_JOINTS) {
      fail("Asset has excessive skin joint mappings.");
    }
    if (joints.length === 0 || new Set(joints).size !== joints.length) {
      fail(`skins[${i}] has empty or duplicate joints.`);
    }
    return {
      id: i,
      name: boundedName(skin.name, `skins[${i}].name`),
      joints,
      skeleton: skin.skeleton === undefined ? null : index(skin.skeleton, nodes.length, `skins[${i}].skeleton`),
      inverseBindMatrices: skin.inverseBindMatrices === undefined
        ? null : index(skin.inverseBindMatrices, accessors.length, `skins[${i}].inverseBindMatrices`),
    };
  });
  let totalAnimationChannels = 0;
  const animationReports = animations.map((animation, i) => {
    const samplers = array(animation.samplers, `animations[${i}].samplers`);
    boundedCollection(samplers, MAX_TOTAL_ANIMATION_CHANNELS, `animations[${i}].samplers`);
    for (const [j, value] of samplers.entries()) {
      const sampler = object(value, `animations[${i}].samplers[${j}]`);
      index(sampler.input, accessors.length, `animations[${i}].samplers[${j}].input`);
      index(sampler.output, accessors.length, `animations[${i}].samplers[${j}].output`);
    }
    const channelValues = array(animation.channels, `animations[${i}].channels`);
    totalAnimationChannels += channelValues.length;
    if (totalAnimationChannels > MAX_TOTAL_ANIMATION_CHANNELS) {
      fail("Asset has excessive animation channel mappings.");
    }
    const channels = channelValues.map((value, j) => {
      const channel = object(value, `animations[${i}].channels[${j}]`);
      const sampler = index(channel.sampler, samplers.length, `animations[${i}].channels[${j}].sampler`);
      const target = object(channel.target, `animations[${i}].channels[${j}].target`);
      if (target.node !== undefined) {
        index(target.node, nodes.length, `animations[${i}].channels[${j}].target.node`);
      }
      if (typeof target.path !== "string") {
        fail(`animations[${i}].channels[${j}].target.path is missing.`);
      }
      return { sampler, node: target.node ?? null, path: target.path };
    });
    return {
      id: i,
      name: boundedName(animation.name, `animations[${i}].name`),
      channels,
    };
  });

  function hierarchy(nodeIndex: number, depth: number): NodeReport {
    if (depth > MAX_DEPTH) {
      fail("Scene hierarchy exceeds the depth limit.");
    }
    const node = nodes[nodeIndex] ?? fail("Scene references a missing node.");
    const local = localMatrix(node, `nodes[${nodeIndex}]`);
    return {
      id: nodeIndex,
      name: boundedName(node.name, `nodes[${nodeIndex}].name`),
      mesh: typeof node.mesh === "number" ? node.mesh : null,
      skin: typeof node.skin === "number" ? node.skin : null,
      matrix: local.matrix,
      transform: local.transform,
      children: (children[nodeIndex] ?? []).map((child) => hierarchy(child, depth + 1)),
    };
  }
  const warnings: string[] = [];
  let selectedSceneIndex: number | null = null;
  let selectedRoots: number[];
  let selection: "explicit" | "first-scene" | "root-nodes";
  if (document.scene !== undefined) {
    selectedSceneIndex = index(document.scene, scenes.length, "scene");
    selectedRoots = sceneRoots[selectedSceneIndex] ?? fail("Default scene is missing.");
    selection = "explicit";
  } else if (scenes.length > 0) {
    selectedSceneIndex = 0;
    selectedRoots = sceneRoots[0] ?? [];
    selection = "first-scene";
    warnings.push("No explicit default scene is declared; showing hierarchy from first scene 0.");
  } else {
    selectedRoots = parents.flatMap((count, id) => count === 0 ? [id] : []);
    selection = "root-nodes";
    warnings.push("No explicit default scene or scenes are declared; showing all root nodes.");
  }
  const selectedScene = selectedSceneIndex === null ? undefined : scenes[selectedSceneIndex];
  const defaultScene = {
    id: selectedSceneIndex,
    name: selectedScene ? boundedName(selectedScene.name, `scenes[${selectedSceneIndex}].name`) : null,
    selection,
    roots: selectedRoots.map((root) => hierarchy(root, 0)),
  };
  const independentlyAnimatableNodeIds: number[] = [];
  const transformOnlyNodeIds: number[] = [];
  function collectAnimatable(nodeIndex: number, inheritedSkin: boolean): void {
    const node = nodes[nodeIndex] ?? fail("Selected hierarchy references a missing node.");
    const skinned = inheritedSkin || node.skin !== undefined;
    const hasExplicitTransform = node.matrix !== undefined || node.translation !== undefined
      || node.rotation !== undefined || node.scale !== undefined;
    if (!skinned) {
      if (node.mesh !== undefined) {
        independentlyAnimatableNodeIds.push(nodeIndex);
      } else if (hasExplicitTransform) {
        transformOnlyNodeIds.push(nodeIndex);
      }
    }
    for (const child of children[nodeIndex] ?? []) {
      collectAnimatable(child, skinned);
    }
  }
  for (const root of selectedRoots) {
    collectAnimatable(root, false);
  }
  if (independentlyAnimatableNodeIds.length === 1) {
    warnings.push("Only one independently animatable component is addressable; primitive or material splits do not add node IDs.");
  } else if (independentlyAnimatableNodeIds.length === 0) {
    warnings.push("No independently animatable non-skinned mesh nodes are addressable in the selected hierarchy; transform-only node IDs are reported separately.");
  }
  const limitations = [
    "Structural inspection only; rendering and Bloodshot engine support were not tested.",
    "Independent animation addresses non-skinned mesh node transforms; transformOnlyNodeIds preserves empty transformation parents separately, children inherit parent transforms, and skinned ancestry excludes descendants from independentlyAnimatableNodeIds.",
  ];
  for (const mesh of meshReports) {
    if (mesh.primitives.length > 1) {
      limitations.push(`Mesh ${mesh.id} fuses ${mesh.primitives.length} primitives; original object boundaries cannot be recovered, but primitive/material mappings are reported.`);
    }
  }
  if (skinReports.length > 0) {
    limitations.push("Skins are declared but deformation is not evaluated; fused skinned geometry cannot be separated into original objects.");
  }
  const required = array(document.extensionsRequired, "extensionsRequired");
  boundedCollection(required, 128, "extensionsRequired");
  if (required.length > 0) {
    const names = required.map((entry, i) => boundedName(entry, `extensionsRequired[${i}]`) ?? fail("Extension name is missing."));
    limitations.push(`Required extensions (${names.join(", ")}) are not interpreted; consumer support must be checked separately.`);
  }
  return {
    document,
    dependencies: [...dependencies],
    externalBufferLengths,
    report: {
      asset: {
        version: asset.version,
        generator: boundedName(asset.generator, "asset.generator"),
      },
      defaultScene,
      independentlyAnimatableNodeIds,
      transformOnlyNodeIds,
      meshes: meshReports,
      materials: materials.map((material, i) => ({
        id: i,
        name: boundedName(material.name, `materials[${i}].name`),
      })),
      skins: skinReports,
      animations: animationReports,
      warnings,
      limitations,
    },
  };
}

function parseJson(bytes: Buffer): Record<string, unknown> {
  if (bytes.length > MAX_JSON_BYTES) {
    fail("glTF JSON exceeds the size limit.");
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return object(JSON.parse(text.trim()), "glTF JSON");
  } catch (error) {
    if (error instanceof AssetError) {
      throw error;
    }
    fail("Asset contains invalid UTF-8 or JSON.");
  }
}

function parseModel(source: SourceFile, relative: string): ParsedModel {
  const extension = path.posix.extname(relative).toLowerCase();
  if (extension === ".gltf") {
    return { document: parseJson(source.bytes), format: "gltf" };
  }
  if (extension !== ".glb") {
    fail("Asset must have a .gltf or .glb extension.");
  }
  const bytes = source.bytes;
  if (bytes.length < 20 || bytes.readUInt32LE(0) !== 0x46546c67
    || bytes.readUInt32LE(4) !== 2 || bytes.readUInt32LE(8) !== bytes.length) {
    fail("Invalid GLB v2 header or declared length.");
  }
  let offset = 12;
  let json: Buffer | undefined;
  let binary: Buffer | undefined;
  let chunkCount = 0;
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) {
      fail("Truncated GLB chunk header.");
    }
    const length = bytes.readUInt32LE(offset);
    const type = bytes.readUInt32LE(offset + 4);
    offset += 8;
    if (length % 4 !== 0 || offset + length > bytes.length) {
      fail("Invalid or unaligned GLB chunk bounds.");
    }
    const chunk = bytes.subarray(offset, offset + length);
    if (chunkCount === 0 && type !== 0x4e4f534a) {
      fail("The first GLB chunk must contain JSON.");
    }
    if (type === 0x4e4f534a) {
      if (json !== undefined || chunkCount !== 0) {
        fail("GLB contains a misplaced or duplicate JSON chunk.");
      }
      json = chunk;
    } else if (type === 0x004e4942) {
      if (binary !== undefined || json === undefined) {
        fail("GLB contains a misplaced or duplicate BIN chunk.");
      }
      binary = chunk;
    }
    offset += length;
    chunkCount += 1;
    if (chunkCount > 8) {
      fail("GLB contains too many chunks.");
    }
  }
  if (json === undefined) {
    fail("GLB has no JSON chunk.");
  }
  return { document: parseJson(json), ...(binary ? { binary } : {}), format: "glb" };
}

function inspectPath(value: string): string {
  const relative = safeRelative(value);
  if (relative.startsWith("inbox/")) {
    return relative;
  }
  const match = /^projects\/([^/]+)\/assets\/(.+)$/.exec(relative);
  if (!match || !PROJECT_PATTERN.test(match[1] ?? "")) {
    fail("Inspection paths must be under inbox/ or projects/<name>/assets/.");
  }
  safeName(match[1] ?? "");
  return relative;
}

async function loadInspection(config: DoctorConfig, relative: string): Promise<Inspection> {
  const source = await readRegular(config.workspaceRoot, relative, MAX_MODEL_BYTES);
  const model = parseModel(source, relative);
  const inspection = inspectDocument(model.document, model.binary);
  return {
    ...inspection,
    report: { path: relative, format: model.format, ...inspection.report },
  };
}

async function validateProject(config: DoctorConfig, project: string): Promise<void> {
  if (!PROJECT_PATTERN.test(project)) {
    fail("Project name must match ^[a-z][a-z0-9_]{0,39}$.");
  }
  safeName(project);
  const base = `projects/${project}`;
  await Promise.all([
    secureDirectory(config.workspaceRoot, base),
    ...["assets", "previews", "renders", "logs", "backups"]
      .map((directory) => secureDirectory(config.workspaceRoot, `${base}/${directory}`)),
    readRegular(config.workspaceRoot, `${base}/film.blood`, MAX_MODEL_BYTES),
  ]);
}

async function makeDestinationDirectories(root: string, folder: string, relative: string): Promise<void> {
  const nested = path.posix.relative(folder, path.posix.dirname(relative));
  if (nested === ".." || nested.startsWith("../")) {
    fail("Import destination escapes its unique folder.");
  }
  const segments = nested.split("/").filter((segment) => segment && segment !== ".");
  let current = folder;
  for (const segment of segments) {
    current = path.posix.join(current, segment);
    const absolute = path.resolve(root, ...current.split("/"));
    try {
      await mkdir(absolute);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        fail("Could not create the unique import directory.");
      }
      const details = await lstat(absolute).catch(() => fail("Could not validate an import directory."));
      if (!details.isDirectory() || details.isSymbolicLink()) {
        fail("Import directory contains a link or non-directory.");
      }
    }
  }
}

async function importAsset(config: DoctorConfig, project: string, value: string): Promise<Record<string, unknown>> {
  const modelRelative = safeRelative(value);
  if (!modelRelative.startsWith("inbox/")) {
    fail("Imports are accepted only from inbox/.");
  }
  await validateProject(config, project);
  const source = await readRegular(config.workspaceRoot, modelRelative, MAX_MODEL_BYTES);
  const model = parseModel(source, modelRelative);
  const inspection = inspectDocument(model.document, model.binary);
  const dependencies: { relative: string; source: SourceFile }[] = [];
  let totalBytes = source.bytes.length;
  const seen = new Map<string, SourceFile>();
  for (const uri of inspection.dependencies) {
    const relative = dependencyPath(modelRelative, uri);
    const declaredByteLength = inspection.externalBufferLengths.get(uri) ?? 0;
    const existing = seen.get(relative);
    if (existing) {
      if (existing.bytes.length < declaredByteLength) {
        fail(`External buffer ${uri} is smaller than its declared byteLength.`);
      }
      continue;
    }
    const dependency = await readRegular(config.workspaceRoot, relative, MAX_MODEL_BYTES);
    if (dependency.bytes.length < declaredByteLength) {
      fail(`External buffer ${uri} is smaller than its declared byteLength.`);
    }
    seen.set(relative, dependency);
    totalBytes += dependency.bytes.length;
    if (totalBytes > MAX_TOTAL_BYTES) {
      fail(`Import exceeds the ${MAX_TOTAL_BYTES}-byte total limit.`);
    }
    dependencies.push({ relative, source: dependency });
  }

  const folder = `projects/${project}/assets/${randomUUID()}`;
  const importedModel = path.posix.join(folder, path.posix.basename(modelRelative));
  const destinationRoot = path.resolve(config.workspaceRoot, ...folder.split("/"));
  try {
    await mkdir(destinationRoot);
  } catch {
    fail("Could not allocate a unique import directory.");
  }
  const copies = [
    { bytes: source.bytes, relative: importedModel },
    ...dependencies.map((dependency) => ({
      bytes: dependency.source.bytes,
      relative: path.posix.join(folder, path.posix.relative(path.posix.dirname(modelRelative), dependency.relative)),
    })),
  ];
  for (const copy of copies) {
    await makeDestinationDirectories(config.workspaceRoot, folder, copy.relative);
    const destination = path.resolve(config.workspaceRoot, ...copy.relative.split("/"));
    if (!inside(destinationRoot, destination)) {
      fail("Import destination escapes its unique folder.");
    }
    try {
      await writeFile(destination, copy.bytes, { flag: "wx" });
    } catch {
      fail("Import copy failed; no existing file was overwritten.");
    }
  }
  return {
    project,
    source: modelRelative,
    model: importedModel,
    files: copies.map((copy) => copy.relative),
    totalBytes,
    inspect: { path: importedModel },
  };
}

function text(value: unknown, isError = false) {
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded, "utf8") > MAX_RESPONSE_BYTES) {
    fail(`JSON response exceeds the ${MAX_RESPONSE_BYTES}-byte limit; reduce scene, node, or mapping complexity.`);
  }
  return {
    content: [{ type: "text" as const, text: encoded }],
    ...(isError ? { isError: true } : {}),
  };
}

function errorResult(error: unknown) {
  return text({
    error: error instanceof AssetError ? error.message : "Asset operation failed safely.",
  }, true);
}

export function registerAssets(server: McpServer, config: DoctorConfig): void {
  server.registerTool(
    "bloodshot_inspect_asset",
    {
      description: "Inspect a workspace glTF 2.0 asset without modifying it.",
      inputSchema: z.strictObject({ path: z.string().min(1).max(MAX_PATH_LENGTH) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ path: assetPath }) => {
      try {
        const relative = inspectPath(assetPath);
        return text((await loadInspection(config, relative)).report);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "bloodshot_import_asset",
    {
      description: "Copy an inbox glTF 2.0 asset and its relative dependencies into a project.",
      inputSchema: z.strictObject({
        project: z.string().min(1).max(40),
        path: z.string().min(1).max(MAX_PATH_LENGTH),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ project, path: assetPath }) => {
      try {
        return text(await importAsset(config, project, assetPath));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
