import { spawn, type ChildProcessByStdio, type SpawnOptions } from "node:child_process";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { z } from "zod";
import { findOnPath, type DoctorConfig, type OperatorEnvironment } from "./config.js";
import { collectDiagnostics, type DiagnosticReport } from "./diagnostics.js";
import { inspectProject, listProjects } from "./projects.js";

export const catalogInputSchema = z.object({
  query: z.string().trim().min(1).max(96).regex(/^[A-Za-z0-9][A-Za-z0-9._ ]*$/),
  limit: z.number().int().min(1).max(12).default(5),
}).strict();

export const filmInputSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
}).strict();

export const emptyInputSchema = z.object({}).strict();

const FILM_GROUPS = ["flagship", "studies", "bgrep", "hex"] as const;
const MAX_CHILD_OUTPUT = 256 * 1024;
const MAX_ERROR_OUTPUT = 2_000;
const MAX_SOURCE_BYTES = 128 * 1024;
const MAX_FILM_PARAMS = 8;
const MAX_FILM_PARAMS_LENGTH = 16 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;

export class DiscoveryError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DiscoveryError";
  }
}

export interface FilmEntry {
  readonly name: string;
  readonly group: string;
  readonly path: string;
}

export interface LauncherOutput {
  readonly stdout: string;
  readonly stderr: string;
}

export type LauncherExecutor = (args: readonly string[]) => Promise<LauncherOutput>;

type SpawnProcess = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcessByStdio<null, Readable, Readable>;

export interface ProcessDependencies {
  readonly spawnProcess?: SpawnProcess;
  readonly terminateProcess?: (pid: number | undefined, abort: () => void) => void;
  readonly platform?: NodeJS.Platform;
}

export interface DiscoveryOptions {
  readonly env?: OperatorEnvironment;
  readonly executor?: LauncherExecutor;
  readonly statusProvider?: () => Promise<DiagnosticReport>;
  readonly process?: ProcessDependencies;
  readonly timeoutMs?: number;
}

export interface FilmInspection {
  readonly film: FilmEntry;
  readonly source: string;
  readonly sha256?: string;
  readonly sourceTruncated: boolean;
  readonly filmParams: readonly string[];
  readonly filmParamsLabel: string;
}

const defaultSpawn: SpawnProcess = (command, args, options) => spawn(
  command,
  [...args],
  { ...options, stdio: ["ignore", "pipe", "pipe"] },
);

function bounded(value: string): string {
  const normalized = value.replaceAll("\u0000", "").trim();
  return normalized.length <= MAX_ERROR_OUTPUT
    ? normalized
    : `${normalized.slice(0, MAX_ERROR_OUTPUT)}… [output capped]`;
}

function containedPath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function realDirectory(directory: string): Promise<string> {
  try {
    const resolved = await realpath(directory);
    return (await lstat(resolved)).isDirectory() ? resolved : Promise.reject(new Error("not a directory"));
  } catch {
    throw new DiscoveryError("engine_missing", `Trusted engine directory is unavailable: ${directory}`);
  }
}

async function realFile(filePath: string): Promise<string> {
  try {
    const resolved = await realpath(filePath);
    return (await lstat(resolved)).isFile() ? resolved : Promise.reject(new Error("not a file"));
  } catch {
    throw new DiscoveryError("launcher_missing", `Required launcher file is unavailable: ${filePath}`);
  }
}

export async function resolveGitBash(env: OperatorEnvironment): Promise<string> {
  const candidates = [
    path.join(env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe"),
    path.join(env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Git", "bin", "bash.exe"),
  ];
  const git = findOnPath("git.exe", env);
  if (git) {
    const gitDirectory = path.dirname(git);
    const directoryName = path.basename(gitDirectory).toLowerCase();
    const parentName = path.basename(path.dirname(gitDirectory)).toLowerCase();
    const gitRoot = directoryName === "bin" && parentName === "mingw64"
      ? path.dirname(path.dirname(gitDirectory))
      : ["bin", "cmd"].includes(directoryName)
        ? path.dirname(gitDirectory)
        : undefined;
    if (gitRoot) {
      candidates.unshift(path.join(gitRoot, "bin", "bash.exe"));
    }
  }
  for (const candidate of [...new Set(candidates)]) {
    try {
      const resolved = await realpath(candidate);
      if ((await lstat(resolved)).isFile() && path.basename(resolved).toLowerCase() === "bash.exe") {
        return resolved;
      }
    } catch {
      continue;
    }
  }
  throw new DiscoveryError("bash_missing", "Resolved Git for Windows bin/bash.exe was not found");
}

export function compilerEnvironment(
  config: DoctorConfig,
  env: OperatorEnvironment,
  bashPath: string,
): Record<string, string> {
  const cacheRoot = path.resolve(config.packageRoot, "..", "cache");
  const gitRoot = path.dirname(path.dirname(bashPath));
  const systemRoot = env.SystemRoot ?? "C:\\Windows";
  const searchPath = [
    path.join(gitRoot, "bin"),
    path.join(gitRoot, "usr", "bin"),
    path.join(gitRoot, "mingw64", "bin"),
    path.join(config.engineRoot, "target", "win", "bin"),
    path.dirname(config.bloodCc),
    path.join(systemRoot, "System32"),
  ];
  return {
    BLOOD_CACHE_DIR: path.join(cacheRoot, "blood"),
    BLOOD_JOBS: "1",
    BLOOD_THREADS: "2",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C.UTF-8",
    PATH: [...new Set(searchPath)].join(path.delimiter),
    SystemDrive: env.SystemDrive ?? "C:",
    SystemRoot: systemRoot,
    TEMP: path.join(cacheRoot, "temp"),
    TMP: path.join(cacheRoot, "temp"),
  };
}

export async function executeLauncherProcess(
  config: DoctorConfig,
  env: OperatorEnvironment,
  args: readonly string[],
  dependencies: ProcessDependencies = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<LauncherOutput> {
  const engineRoot = await realDirectory(config.engineRoot);
  const script = await realFile(path.join(engineRoot, "scripts", "bloodshot"));
  if (!containedPath(engineRoot, script)) {
    throw new DiscoveryError("launcher_escape", "Resolved Bloodshot launcher escapes the trusted engine checkout");
  }
  const bash = await resolveGitBash(env);
  const cacheRoot = path.resolve(config.packageRoot, "..", "cache");
  await mkdir(path.join(cacheRoot, "blood"), { recursive: true });
  await mkdir(path.join(cacheRoot, "temp"), { recursive: true });
  const childEnvironment = compilerEnvironment(config, env, bash);
  const spawnProcess = dependencies.spawnProcess ?? defaultSpawn;
  const platform = dependencies.platform ?? process.platform;
  const terminate = dependencies.terminateProcess ?? ((pid: number | undefined, abort: () => void) => {
    if (platform === "win32" && pid !== undefined) {
      const taskkill = path.join(env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
      spawn(taskkill, ["/PID", String(pid), "/T", "/F"], {
        shell: false,
        stdio: "ignore",
        windowsHide: true,
      }).on("error", () => undefined);
    }
    abort();
  });

  return new Promise<LauncherOutput>((resolve, reject) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      child = spawnProcess(bash, ["--noprofile", "--norc", "scripts/bloodshot", ...args], {
        cwd: engineRoot,
        env: childEnvironment,
        shell: false,
        windowsHide: true,
        signal: controller.signal,
      });
    } catch {
      reject(new DiscoveryError("spawn_failed", "Unable to start the resolved Git Bash launcher"));
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    const cleanup = () => clearTimeout(timer);
    const fail = (error: DiscoveryError) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(error);
      }
    };
    const stop = () => terminate(child.pid, abort);
    const append = (chunk: Buffer, stream: "stdout" | "stderr") => {
      if (settled) return;
      if (stream === "stdout") stdout += chunk.toString("utf8");
      else stderr += chunk.toString("utf8");
      if (Buffer.byteLength(stdout) > MAX_CHILD_OUTPUT || Buffer.byteLength(stderr) > MAX_CHILD_OUTPUT) {
        stop();
        fail(new DiscoveryError("output_limit", `Bloodshot launcher output exceeded ${MAX_CHILD_OUTPUT} bytes`));
      }
    };
    const timer = setTimeout(() => {
      stop();
      fail(new DiscoveryError("timeout", `Bloodshot launcher exceeded ${timeoutMs} ms`));
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => append(chunk, "stdout"));
    child.stderr.on("data", (chunk: Buffer) => append(chunk, "stderr"));
    child.once("error", () => fail(new DiscoveryError("spawn_failed", "Git Bash launcher failed to execute")));
    child.once("close", (code) => {
      if (settled) return;
      if (code === 0) {
        settled = true;
        cleanup();
        resolve({ stdout, stderr });
      } else {
        fail(new DiscoveryError(
          "cli_failed",
          `Bloodshot launcher exited with code ${String(code)}: ${bounded(stderr || stdout) || "no diagnostic output"}`,
        ));
      }
    });
  });
}

async function assertNoLinkComponents(root: string, relative: string): Promise<void> {
  let current = root;
  const rootDetails = await lstat(root);
  if (rootDetails.isSymbolicLink()) {
    throw new DiscoveryError("path_escape", "Symbolic links and junctions are not accepted in film paths");
  }
  for (const component of relative.split(/[\\/]/).filter(Boolean)) {
    current = path.join(current, component);
    const details = await lstat(current);
    if (details.isSymbolicLink()) {
      throw new DiscoveryError("path_escape", "Symbolic links and junctions are not accepted in film paths");
    }
  }
}

async function resolveFilm(config: DoctorConfig, name: string): Promise<FilmEntry & { absolutePath: string }> {
  const engineRoot = await realDirectory(config.engineRoot);
  const examplesRoot = path.join(engineRoot, "src", "examples");
  const matches: (FilmEntry & { absolutePath: string })[] = [];
  for (const group of FILM_GROUPS) {
    for (const suffix of [`${name}.blood`, `${name}/main.blood`]) {
      const relative = path.join("src", "examples", group, suffix);
      const candidate = path.join(engineRoot, relative);
      try {
        await assertNoLinkComponents(engineRoot, relative);
        if (!(await lstat(candidate)).isFile()) continue;
        const resolved = await realpath(candidate);
        if (!containedPath(examplesRoot, resolved)) {
          throw new DiscoveryError("path_escape", "Resolved film escapes src/examples");
        }
        matches.push({
          name,
          group,
          path: relative.split(path.sep).join("/"),
          absolutePath: resolved,
        });
      } catch (error) {
        if (error instanceof DiscoveryError) throw error;
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  if (matches.length === 0) {
    throw new DiscoveryError("film_missing", `No existing film named ${JSON.stringify(name)} was found in the allowed example groups`);
  }
  if (matches.length > 1) {
    throw new DiscoveryError("film_duplicate", `More than one film named ${JSON.stringify(name)} exists in the allowed example groups`);
  }
  return matches[0]!;
}

async function readBoundedSource(filePath: string): Promise<{ source: string; truncated: boolean }> {
  const handle = await open(filePath, "r");
  try {
    const details = await handle.stat();
    const length = Math.min(details.size, MAX_SOURCE_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, 0);
    return {
      source: buffer.toString("utf8"),
      truncated: details.size > MAX_SOURCE_BYTES,
    };
  } finally {
    await handle.close();
  }
}

function declarationEnd(source: string, openBrace: number): number | undefined {
  let depth = 0;
  let quote = "";
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let index = openBrace; index < source.length; index += 1) {
    const char = source[index]!;
    const next = source[index + 1] ?? "";
    if (lineComment) {
      if (char === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (char === "*" && next === "/") {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === "/" && next === "/") {
      lineComment = true;
      index += 1;
    } else if (char === "/" && next === "*") {
      blockComment = true;
      index += 1;
    } else if (["\"", "'", "`"].includes(char)) {
      quote = char;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return undefined;
}

export function staticFilmParams(source: string): string[] {
  const declarations: string[] = [];
  const pattern = /\b(?:FilmParams|TimeParam|FloatParam|IntParam|BoolParam)\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) && declarations.length < MAX_FILM_PARAMS) {
    const openBrace = source.indexOf("{", match.index);
    const end = declarationEnd(source, openBrace);
    if (!end || end - match.index > MAX_FILM_PARAMS_LENGTH) continue;
    declarations.push(source.slice(match.index, end));
    pattern.lastIndex = end;
  }
  return declarations;
}

const catalogResultSchema = z.object({
  ok: z.literal(true),
  results: z.array(z.record(z.string(), z.unknown())),
}).loose();

export class BloodshotDiscovery {
  private readonly env: OperatorEnvironment;
  private readonly executor: LauncherExecutor | undefined;
  private readonly statusProvider: (() => Promise<DiagnosticReport>) | undefined;
  private readonly process: ProcessDependencies | undefined;
  private readonly timeoutMs: number;

  constructor(
    private readonly config: DoctorConfig,
    options: DiscoveryOptions = {},
  ) {
    this.env = options.env ?? process.env;
    this.executor = options.executor;
    this.statusProvider = options.statusProvider;
    this.process = options.process;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  status(): Promise<DiagnosticReport> {
    return this.statusProvider
      ? this.statusProvider()
      : collectDiagnostics(this.config, { env: this.env });
  }

  private async launch(args: readonly string[]): Promise<LauncherOutput> {
    return this.executor
      ? this.executor(args)
      : executeLauncherProcess(this.config, this.env, args, this.process, this.timeoutMs);
  }

  async catalogSearch(input: z.output<typeof catalogInputSchema>): Promise<{ ok: true; results: Record<string, unknown>[] }> {
    const warmCatalog = path.join(this.config.engineRoot, "target", "tool-catalog.exe");
    try {
      const details = await lstat(warmCatalog);
      if (!details.isFile() || details.isSymbolicLink()) throw new Error("invalid catalog");
    } catch {
      throw new DiscoveryError(
        "catalog_cold",
        "Catalog is not warmed: target/tool-catalog.exe is missing. Warm it in the trusted engine checkout with .\\scripts\\bloodshot.cmd catalog \"Scene3D.diffuser\" --limit 3 --json, then retry.",
      );
    }
    const { stdout } = await this.launch(["catalog", input.query, "--limit", String(input.limit), "--json"]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new DiscoveryError("catalog_json", "Catalog returned invalid JSON");
    }
    const validated = catalogResultSchema.safeParse(parsed);
    if (!validated.success || validated.data.results.length > input.limit) {
      throw new DiscoveryError("catalog_schema", "Catalog JSON did not contain the expected ok/results payload within the requested limit");
    }
    return { ok: true, results: validated.data.results };
  }

  async listFilms(): Promise<{ films: FilmEntry[] }> {
    const { stdout } = await this.launch(["list", "--names"]);
    const names = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (new Set(names).size !== names.length) {
      throw new DiscoveryError("film_duplicate", "Bloodshot list returned duplicate film names");
    }
    const films: FilmEntry[] = [];
    for (const name of names) {
      if (!/^[a-z][a-z0-9_]{0,39}$/.test(name)) {
        throw new DiscoveryError("film_name", `Bloodshot list returned an invalid film name: ${JSON.stringify(name)}`);
      }
      const { absolutePath: _, ...film } = await resolveFilm(this.config, name);
      films.push(film);
    }
    const exampleNames = new Set(names);
    for (const name of await listProjects(this.config)) {
      if (!exampleNames.has(name)) {
        films.push({ name, group: "projects", path: `projects/${name}/film.blood` });
      }
    }
    return { films };
  }

  async inspectFilm(name: string): Promise<FilmInspection> {
    try {
      const film = await resolveFilm(this.config, name);
      const { source, truncated } = await readBoundedSource(film.absolutePath);
      return {
        film: { name: film.name, group: film.group, path: film.path },
        source,
        sourceTruncated: truncated,
        filmParams: staticFilmParams(source),
        filmParamsLabel: "Static FilmParams and TimeParam/FloatParam/IntParam/BoolParam control declarations extracted from bounded source; not evaluated. No film was launched or compiled.",
      };
    } catch (error) {
      if (!(error instanceof DiscoveryError) || error.code !== "film_missing") throw error;
    }
    const project = await inspectProject(this.config, name);
    if (!project) throw new DiscoveryError("film_missing", `No example or user project named ${JSON.stringify(name)} was found`);
    return {
      film: { name, group: "projects", path: `projects/${name}/film.blood` },
      source: project.source,
      sha256: project.sha256,
      sourceTruncated: false,
      filmParams: staticFilmParams(project.source),
      filmParamsLabel: "Static FilmParams and TimeParam/FloatParam/IntParam/BoolParam control declarations extracted from bounded project source; not evaluated. No film was launched or compiled.",
    };
  }
}
