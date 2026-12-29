import { createHash, randomUUID } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
} from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import type { DoctorConfig } from "./config.js";

const NAME_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const MAX_SOURCE_BYTES = 128 * 1024;
const templates = ["celadon", "copper_relay", "precision"] as const;
const projectDirectories = ["assets", "previews", "renders", "logs", "backups"] as const;
const runtimeEntries = [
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
] as const;
const windowsReservedNames = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  ...Array.from({ length: 9 }, (_, index) => `com${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `lpt${index + 1}`),
]);
const commandNames = new Set([
  "bloodshot",
  "doctor",
  "project",
  "projects",
  "film",
  "create_project",
  "write_film",
  "list_projects",
  "inspect_project",
  "prepare_film",
  "build_project",
  "render_project",
  "bloodshot_create_project",
  "bloodshot_write_film",
  "bloodshot_list_projects",
  "bloodshot_inspect_project",
  "bloodshot_prepare_film",
  "bloodshot_build_project",
  "bloodshot_render_project",
  "assets",
  "previews",
  "renders",
  "logs",
  "backups",
  "runtime",
  "workspace",
  "qa",
  "render",
  "build",
  "list",
  "verify",
  "catalog",
  "params",
  "inspect",
  "frame",
  "check",
]);

export type ProjectTemplate = (typeof templates)[number];

export interface ProjectInspection {
  readonly name: string;
  readonly source: string;
  readonly sha256: string;
}

export interface PreparedFilm {
  readonly cwd: string;
  readonly film: string;
}

interface WriteFilmResult extends ProjectInspection {
  readonly updated: boolean;
}

const createProjectSchema = z.strictObject({
  name: z.string(),
  template: z.enum(templates).default("celadon"),
});
const writeFilmSchema = z.strictObject({
  name: z.string(),
  source: z.string(),
  expectedSha256: z.string().optional(),
});
const operationQueues = new Map<string, Promise<void>>();

function sha256(source: string): string {
  return createHash("sha256").update(source, "utf8").digest("hex");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`)
    && relative !== ".."
    && !path.isAbsolute(relative));
}

function comparable(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function validateConfig(config: DoctorConfig): void {
  for (const [label, value] of [
    ["packageRoot", config.packageRoot],
    ["engineRoot", config.engineRoot],
    ["workspaceRoot", config.workspaceRoot],
  ] as const) {
    if (!path.isAbsolute(value)) {
      throw new Error(`${label} must be an absolute path`);
    }
  }
  const engine = comparable(config.engineRoot);
  const workspace = comparable(config.workspaceRoot);
  if (isInside(engine, workspace) || isInside(workspace, engine)) {
    throw new Error("workspaceRoot and engineRoot must not overlap");
  }
}

function projectsRoot(config: DoctorConfig): string {
  const root = path.resolve(config.workspaceRoot, "projects");
  if (!isInside(comparable(config.workspaceRoot), comparable(root))) {
    throw new Error("Project storage escapes workspaceRoot");
  }
  return root;
}

function projectRoot(config: DoctorConfig, name: string): string {
  const root = path.resolve(projectsRoot(config), name);
  if (path.dirname(root) !== projectsRoot(config)) {
    throw new Error("Invalid project path");
  }
  return root;
}

function validateNameSyntax(name: string): void {
  if (!NAME_PATTERN.test(name)) {
    throw new Error("Project name must match ^[a-z][a-z0-9_]{0,39}$");
  }
  if (windowsReservedNames.has(name)) {
    throw new Error(`Project name ${JSON.stringify(name)} is reserved by Windows`);
  }
  if (commandNames.has(name)) {
    throw new Error(`Project name ${JSON.stringify(name)} is reserved for a command or project path`);
  }
}

async function walkFiles(root: string, visit: (filePath: string) => Promise<void>): Promise<void> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) {
      return;
    }
    throw error;
  }
  for (const entry of entries) {
    const target = path.join(root, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Links are not allowed: ${target}`);
    }
    if (entry.isDirectory()) {
      await walkFiles(target, visit);
    } else if (entry.isFile()) {
      await visit(target);
    }
  }
}

async function validateName(config: DoctorConfig, name: string): Promise<void> {
  validateNameSyntax(name);
  if (templates.includes(name as ProjectTemplate)) {
    throw new Error(`Project name ${JSON.stringify(name)} collides with a bundled example`);
  }
  const examples = path.join(config.engineRoot, "src", "examples");
  await walkFiles(examples, async (filePath) => {
    if (path.extname(filePath).toLowerCase() === ".blood"
      && (path.basename(filePath, ".blood").toLowerCase() === name
        || (path.basename(filePath).toLowerCase() === "main.blood"
          && path.basename(path.dirname(filePath)).toLowerCase() === name))) {
      throw new Error(`Project name ${JSON.stringify(name)} collides with engine example ${path.relative(config.engineRoot, filePath)}`);
    }
  });
}

async function assertSafePath(targetPath: string): Promise<void> {
  const resolved = path.resolve(targetPath);
  const parsed = path.parse(resolved);
  let current = parsed.root;
  for (const part of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      const details = await lstat(current);
      if (details.isSymbolicLink()) {
        throw new Error(`Symbolic links and junctions are not allowed: ${current}`);
      }
      if (details.isFile() && details.nlink !== 1) {
        throw new Error(`Hard links are not allowed: ${current}`);
      }
    } catch (error) {
      if (isMissing(error)) {
        return;
      }
      throw error;
    }
  }
}

async function assertSafeTree(root: string): Promise<void> {
  await assertSafePath(root);
  const details = await lstat(root);
  if (details.isFile()) {
    if (details.nlink !== 1) {
      throw new Error(`Hard links are not allowed: ${root}`);
    }
    return;
  }
  if (!details.isDirectory()) {
    throw new Error(`Expected a regular file or directory: ${root}`);
  }
  await walkFiles(root, async (filePath) => {
    const fileDetails = await lstat(filePath);
    if (fileDetails.nlink !== 1) {
      throw new Error(`Hard links are not allowed: ${filePath}`);
    }
  });
}

function executableCode(source: string): string {
  let result = "";
  let state: "code" | "line" | "block" | "string" | "character" = "code";
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index] ?? "";
    const next = source[index + 1] ?? "";
    if (state === "code" && character === "/" && next === "/") {
      state = "line";
      result += "  ";
      index += 1;
    } else if (state === "code" && character === "/" && next === "*") {
      state = "block";
      result += "  ";
      index += 1;
    } else if (state === "code" && (character === '"' || character === "'")) {
      state = character === '"' ? "string" : "character";
      result += " ";
    } else if (state === "line") {
      if (character === "\n") {
        state = "code";
        result += character;
      } else {
        result += " ";
      }
    } else if (state === "block") {
      if (character === "*" && next === "/") {
        state = "code";
        result += "  ";
        index += 1;
      } else {
        result += character === "\n" ? character : " ";
      }
    } else if (state === "string" || state === "character") {
      const delimiter = state === "string" ? '"' : "'";
      if (character === "\\" && next) {
        result += "  ";
        index += 1;
      } else {
        if (character === delimiter) {
          state = "code";
        }
        result += character === "\n" ? character : " ";
      }
    } else {
      result += character;
    }
  }
  return result;
}

function validateSource(source: string, name: string): void {
  const size = Buffer.byteLength(source, "utf8");
  if (size > MAX_SOURCE_BYTES) {
    throw new Error(`Film source exceeds the 128 KiB limit (${size} bytes)`);
  }
  const code = executableCode(source);
  const declarations = [...code.matchAll(/\bnamespace\s+([A-Za-z_][A-Za-z0-9_.]*)/g)];
  if (declarations.length !== 1 || declarations[0]?.[1] !== `bloodshot.${name}`) {
    throw new Error(`Film must declare exactly one namespace: bloodshot.${name}`);
  }
  if (!/\bfn\s+main\s*\(/.test(code)) {
    throw new Error("Film must contain its fn main() entry point");
  }
}

function escapeExpression(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function replaceAllCaseVariants(source: string, original: string, replacement: string, title: string): string {
  if (!original || original === replacement) {
    return source;
  }
  const words = original.split("_").filter(Boolean);
  const titleVariant = words.map((part) => `${part[0]?.toUpperCase()}${part.slice(1)}`).join(" ");
  const pascalVariant = words.map((part) => `${part[0]?.toUpperCase()}${part.slice(1)}`).join("");
  const pascalReplacement = replacement.split("_").map((part) => `${part[0]?.toUpperCase()}${part.slice(1)}`).join("");
  let result = source;
  for (const variant of [original.replaceAll("_", " "), titleVariant]) {
    if (variant.includes(" ")) {
      result = result.split(variant).join(title);
    }
  }
  for (const variant of [original, original.toUpperCase(), pascalVariant].sort((left, right) => right.length - left.length)) {
    if (variant === pascalVariant) {
      result = result.replace(
        new RegExp(`(["'])${escapeExpression(variant)}\\1|${escapeExpression(variant)}`, "g"),
        (match, quote: string | undefined) => quote
          ? `${quote}${title}${quote}`
          : pascalReplacement,
      );
    } else {
      result = result.split(variant).join(variant === original.toUpperCase() ? replacement.toUpperCase() : replacement);
    }
  }
  return result;
}

async function templateSource(
  config: DoctorConfig,
  name: string,
  template: ProjectTemplate,
): Promise<string> {
  const templatePath = template === "precision"
    ? path.join(config.packageRoot, "examples", "precision.blood")
    : path.join(config.engineRoot, "src", "examples", "flagship", `${template}.blood`);
  await assertSafePath(templatePath);
  const details = await lstat(templatePath);
  if (!details.isFile() || details.nlink !== 1) {
    throw new Error(`Bundled template must be a non-linked file: ${templatePath}`);
  }
  const original = await readFile(templatePath, "utf8");
  const namespace = /\bnamespace\s+([A-Za-z_][A-Za-z0-9_.]*)/.exec(original)?.[1];
  if (!namespace) {
    throw new Error(`Bundled template has no namespace: ${template}`);
  }
  const title = name.split("_").map((part) => `${part[0]?.toUpperCase()}${part.slice(1)}`).join(" ");
  const oldName = namespace.split(".").at(-1) ?? template;
  let source = replaceAllCaseVariants(original, oldName, name, title);
  if (oldName !== template) {
    source = replaceAllCaseVariants(source, template, name, title);
  }
  source = source.replace(
    /\bnamespace\s+[A-Za-z_][A-Za-z0-9_.]*/,
    `namespace bloodshot.${name}`,
  );
  source = source.replace(/(["'])(?:\.\/)?(assets|previews|renders|logs)\//g, "$1../$2/");
  validateSource(source, name);
  return source;
}

async function atomicWrite(filePath: string, source: string): Promise<void> {
  await assertSafePath(path.dirname(filePath));
  const temporary = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  const handle = await open(temporary, "wx");
  try {
    await handle.writeFile(source, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, filePath);
}

async function readInspection(
  config: DoctorConfig,
  name: string,
): Promise<ProjectInspection | undefined> {
  await validateName(config, name);
  const root = projectRoot(config, name);
  const film = path.join(root, "film.blood");
  await assertSafePath(film);
  let details;
  try {
    details = await lstat(film);
  } catch (error) {
    if (isMissing(error)) {
      return undefined;
    }
    throw error;
  }
  if (!details.isFile()) {
    throw new Error(`Project film is not a regular file: ${film}`);
  }
  if (details.nlink !== 1 || details.size > MAX_SOURCE_BYTES) {
    throw new Error(`Project film is linked or exceeds 128 KiB: ${film}`);
  }
  const source = await readFile(film, "utf8");
  if (Buffer.byteLength(source, "utf8") > MAX_SOURCE_BYTES) {
    throw new Error(`Project film exceeds 128 KiB: ${film}`);
  }
  return { name, source, sha256: sha256(source) };
}

async function serialize<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = operationQueues.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => current);
  operationQueues.set(key, queued);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (operationQueues.get(key) === queued) {
      operationQueues.delete(key);
    }
  }
}

async function createProject(
  config: DoctorConfig,
  name: string,
  template: ProjectTemplate,
): Promise<ProjectInspection> {
  validateConfig(config);
  await validateName(config, name);
  const source = await templateSource(config, name, template);
  const root = projectRoot(config, name);
  const key = comparable(root);
  return serialize(key, async () => {
    const parent = projectsRoot(config);
    await assertSafePath(parent);
    await mkdir(parent, { recursive: true });
    await assertSafePath(parent);
    try {
      await mkdir(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "EEXIST") {
        throw new Error(`Project already exists: ${name}`);
      }
      throw error;
    }
    for (const directory of projectDirectories) {
      await mkdir(path.join(root, directory));
    }
    await atomicWrite(path.join(root, "film.blood"), source);
    return { name, source, sha256: sha256(source) };
  });
}

async function backupFilm(root: string, inspection: ProjectInspection): Promise<void> {
  const backup = path.join(root, "backups", `${inspection.sha256}.blood`);
  await assertSafePath(backup);
  try {
    const details = await lstat(backup);
    if (!details.isFile() || details.nlink !== 1 || await readFile(backup, "utf8") !== inspection.source) {
      throw new Error(`Backup revision is invalid: ${inspection.sha256}`);
    }
    return;
  } catch (error) {
    if (!isMissing(error)) {
      throw error;
    }
  }
  await atomicWrite(backup, inspection.source);
}

async function writeFilm(
  config: DoctorConfig,
  name: string,
  source: string,
  expectedSha256?: string,
): Promise<WriteFilmResult> {
  validateConfig(config);
  await validateName(config, name);
  validateSource(source, name);
  const root = projectRoot(config, name);
  return serialize(comparable(root), async () => {
    const current = await readInspection(config, name);
    if (current) {
      if (!expectedSha256) {
        throw new Error("expectedSha256 is required to overwrite an existing film");
      }
      if (!SHA256_PATTERN.test(expectedSha256)) {
        throw new Error("expectedSha256 must be a lowercase SHA-256 hash");
      }
      if (current.sha256 !== expectedSha256) {
        throw new Error(`Film revision mismatch: expected ${expectedSha256}, actual ${current.sha256}`);
      }
      if (current.source === source) {
        return { ...current, updated: false };
      }
      await assertSafeTree(root);
      await backupFilm(root, current);
      await atomicWrite(path.join(root, "film.blood"), source);
      return { name, source, sha256: sha256(source), updated: true };
    }
    if (expectedSha256 !== undefined) {
      throw new Error("Cannot create a missing film with expectedSha256; create the project first");
    }
    await assertSafePath(root);
    const details = await lstat(root);
    if (!details.isDirectory()) {
      throw new Error(`Project is not a directory: ${name}`);
    }
    await assertSafeTree(root);
    await atomicWrite(path.join(root, "film.blood"), source);
    return { name, source, sha256: sha256(source), updated: true };
  });
}

export async function listProjects(config: DoctorConfig): Promise<string[]> {
  validateConfig(config);
  const root = projectsRoot(config);
  await assertSafePath(root);
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) {
      return [];
    }
    throw error;
  }
  const names: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new Error(`Symbolic links and junctions are not allowed: ${path.join(root, entry.name)}`);
    }
    if (!entry.isDirectory() || !NAME_PATTERN.test(entry.name)
      || windowsReservedNames.has(entry.name) || commandNames.has(entry.name)
      || templates.includes(entry.name as ProjectTemplate)) {
      continue;
    }
    await assertSafePath(path.join(root, entry.name));
    names.push(entry.name);
  }
  return names.sort();
}

export async function inspectProject(
  config: DoctorConfig,
  name: string,
): Promise<ProjectInspection | undefined> {
  validateConfig(config);
  return readInspection(config, name);
}

async function automaticallyTrusted(config: DoctorConfig, name: string, source: string): Promise<boolean> {
  for (const template of templates) {
    try {
      if (await templateSource(config, name, template) === source) {
        return true;
      }
    } catch (error) {
      if (!isMissing(error)) {
        throw error;
      }
    }
  }
  return false;
}

async function ensureRuntime(config: DoctorConfig, root: string): Promise<string> {
  const runtime = path.join(root, "runtime");
  await assertSafePath(runtime);
  try {
    const details = await lstat(runtime);
    if (!details.isDirectory()) {
      throw new Error("Project runtime is not a directory");
    }
    await assertSafeTree(runtime);
    return runtime;
  } catch (error) {
    if (!isMissing(error)) {
      throw error;
    }
  }

  const staging = path.join(root, `.runtime-${process.pid}-${randomUUID()}.tmp`);
  await mkdir(staging);
  for (const relativeName of runtimeEntries) {
    const parts = relativeName.split("/");
    const source = path.join(config.engineRoot, ...parts);
    const destination = path.join(staging, ...parts);
    if (!isInside(comparable(config.engineRoot), comparable(source))
      || !isInside(comparable(staging), comparable(destination))) {
      throw new Error("Runtime copy path escaped its configured root");
    }
    await assertSafeTree(source);
    await mkdir(path.dirname(destination), { recursive: true });
    await cp(source, destination, {
      recursive: true,
      force: false,
      errorOnExist: true,
      dereference: false,
      verbatimSymlinks: true,
    });
  }
  await assertSafeTree(staging);
  await rename(staging, runtime);
  await assertSafeTree(runtime);
  return runtime;
}

export async function prepareFilm(
  config: DoctorConfig,
  name: string,
  expectedSha256: string,
): Promise<PreparedFilm> {
  validateConfig(config);
  if (!SHA256_PATTERN.test(expectedSha256)) {
    throw new Error("expectedSha256 must be a lowercase SHA-256 hash");
  }
  const root = projectRoot(config, name);
  return serialize(comparable(root), async () => {
    const inspection = await readInspection(config, name);
    if (!inspection) {
      throw new Error(`Project does not exist: ${name}`);
    }
    if (inspection.sha256 !== expectedSha256) {
      throw new Error(`Film revision mismatch: expected ${expectedSha256}, actual ${inspection.sha256}`);
    }
    const trusted = new Set((process.env.BLOODSHOT_TRUSTED_SHA256 ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean));
    if (!trusted.has(inspection.sha256)
      && !await automaticallyTrusted(config, name, inspection.source)) {
      throw new Error(`Native source approval required for project ${JSON.stringify(name)}. Ask the operator to add exact SHA-256 ${inspection.sha256} to BLOODSHOT_TRUSTED_SHA256, then retry with that approved revision.`);
    }
    await assertSafeTree(root);
    const runtime = await ensureRuntime(config, root);
    if (!isInside(comparable(root), comparable(runtime))) {
      throw new Error("Runtime escaped its project folder");
    }
    const studies = path.join(runtime, "src", "examples", "studies");
    await mkdir(studies, { recursive: true });
    await assertSafePath(studies);
    const film = path.join(studies, `${name}.blood`);
    if (!isInside(comparable(runtime), comparable(film))) {
      throw new Error("Staged film escaped the private runtime");
    }
    await assertSafePath(film);
    try {
      const staged = await readFile(film, "utf8");
      const details = await lstat(film);
      if (!details.isFile() || details.nlink !== 1) {
        throw new Error("Staged film must be a non-linked regular file");
      }
      if (staged === inspection.source) {
        return { cwd: runtime, film };
      }
    } catch (error) {
      if (!isMissing(error)) {
        throw error;
      }
    }
    await atomicWrite(film, inspection.source);
    return { cwd: runtime, film };
  });
}

function toolResponse(value: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  };
}

export function registerProjects(server: McpServer, config: DoctorConfig): void {
  server.registerTool(
    "bloodshot_create_project",
    {
      description: "Create a Bloodshot project from a bundled single-file template.",
      inputSchema: createProjectSchema,
    },
    async ({ name, template }) => {
      try {
        return toolResponse(await createProject(config, name, template));
      } catch (error) {
        return toolResponse({ error: errorMessage(error) }, true);
      }
    },
  );
  server.registerTool(
    "bloodshot_write_film",
    {
      description: "Create or update a project's film.blood with an expected-revision concurrency check.",
      inputSchema: writeFilmSchema,
    },
    async ({ name, source, expectedSha256 }) => {
      try {
        return toolResponse(await writeFilm(config, name, source, expectedSha256));
      } catch (error) {
        return toolResponse({ error: errorMessage(error) }, true);
      }
    },
  );
}
