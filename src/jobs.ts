import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import type { DoctorConfig, OperatorEnvironment } from "./config.js";
import { resolveGitBash } from "./discovery.js";
import {
  runProcess,
  type ProcessOutput,
  type ProcessResult,
  type ProcessRunner,
} from "./runner.js";

const MAX_HISTORY = 100;
const MAX_LOG_BYTES = 256 * 1024;
const MAX_IMAGE_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const projectSchema = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
const sha256Schema = z.string().regex(/^[0-9a-fA-F]{64}$/);
const frameSchema = z.string().regex(/^f(?:0|[1-9][0-9]{0,6})$/);
const sizeSchema = z.string().regex(/^[1-9][0-9]{0,3}x[1-9][0-9]{0,3}$/);
const settingSchema = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,31}$/),
  z.union([
    z.number().finite().min(-1_000_000).max(1_000_000),
    z.string().regex(/^[+-]?[0-9]{1,6}ms$/),
    z.boolean(),
  ]),
);
const renderFields = {
  size: sizeSchema.optional(),
  fps: z.number().int().min(1).max(120).optional(),
  scale: z.union([z.literal(1), z.literal(2)]).optional(),
  set: settingSchema.optional(),
  spp: z.number().int().min(1).max(1024).optional(),
  trace: z.enum(["auto", "cpu"]).optional(),
};
const projectFields = { project: projectSchema, sha256: sha256Schema };
const buildSchema = z.strictObject(projectFields);
const verifySchema = z.strictObject({ ...projectFields, ...renderFields });
const previewSchema = z.strictObject({
  ...projectFields,
  output: z.string().max(100).optional(),
  frames: z.array(frameSchema).min(1).max(6).optional(),
  from: frameSchema.optional(),
  to: frameSchema.optional(),
  ...renderFields,
});
const finalSchema = z.strictObject({
  ...projectFields,
  output: z.string().max(100).optional(),
  confirm: z.literal(true),
  ...renderFields,
});
const qaSchema = z.strictObject({ ...projectFields, output: z.string().max(160) });
const statusSchema = z.strictObject({
  jobId: z.string().uuid(),
  includeImage: z.boolean().optional(),
});
const cancelSchema = z.strictObject({ jobId: z.string().uuid() });

export type JobKind = "build" | "verify" | "preview" | "final" | "qa";
export type JobState = "queued" | "running" | "succeeded" | "failed" | "cancelled";
export type PrepareFilm = (
  config: DoctorConfig,
  name: string,
  expectedSha256: string,
) => Promise<{ cwd: string; film: string }>;

export interface JobInput {
  readonly project: string;
  readonly sha256: string;
  readonly output?: string | undefined;
  readonly frames?: readonly string[] | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly size?: string | undefined;
  readonly fps?: number | undefined;
  readonly scale?: number | undefined;
  readonly set?: Readonly<Record<string, number | string | boolean>> | undefined;
  readonly spp?: number | undefined;
  readonly trace?: "auto" | "cpu" | undefined;
  readonly confirm?: true | undefined;
}

export interface JobSnapshot {
  readonly jobId: string;
  readonly kind: JobKind;
  readonly project: string;
  readonly sha256: string;
  readonly status: JobState;
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly elapsedMs: number;
  readonly progress: {
    readonly message: string;
    readonly percent?: number;
  };
  readonly outputPaths: readonly string[];
  readonly logPath?: string;
  readonly result?: unknown;
  readonly error?: string;
}

export interface JobManagerOptions {
  readonly runner?: ProcessRunner;
  readonly timeoutMs?: number;
  readonly historyLimit?: number;
  readonly env?: OperatorEnvironment;
}

interface MutableJob {
  readonly jobId: string;
  readonly kind: JobKind;
  readonly project: string;
  readonly sha256: string;
  readonly input: JobInput;
  readonly createdAt: string;
  status: JobState;
  startedAt?: string;
  completedAt?: string;
  progress: { message: string; percent?: number };
  outputPaths: string[];
  logPath?: string;
  result?: unknown;
  error?: string;
  abort?: AbortController;
}

interface CommandPlan {
  readonly args: readonly (readonly string[])[];
  readonly outputPaths: readonly string[];
}

interface TextContent {
  readonly type: "text";
  readonly text: string;
}

interface ImageContent {
  readonly type: "image";
  readonly data: string;
  readonly mimeType: "image/png";
}

interface ToolResponse {
  readonly [key: string]: unknown;
  readonly content: (TextContent | ImageContent)[];
  readonly isError?: true;
}

const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const SAFE_BASENAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function response(value: unknown, failed = false): ToolResponse {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    ...(failed ? { isError: true as const } : {}),
  };
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!path.isAbsolute(relative)
    && relative !== ".."
    && !relative.startsWith(`..${path.sep}`));
}

function assertProjectName(name: string): void {
  if (!/^[a-z][a-z0-9_]{0,39}$/.test(name) || WINDOWS_DEVICE.test(name)) {
    throw new Error("Invalid or reserved project name");
  }
}

function assertSafeBasename(name: string, extension: ".png" | ".mp4", maxLength = 80): string {
  if (name.length > maxLength
    || !SAFE_BASENAME.test(name)
    || WINDOWS_DEVICE.test(name)
    || name.endsWith(".")
    || name.includes("..")
    || name.includes(":")
    || path.extname(name).toLowerCase() !== extension) {
    throw new Error(`Output must be a safe ${extension} basename`);
  }
  return name.slice(0, -extension.length);
}

function parseQaOutput(output: string): {
  directory: "previews" | "renders";
  basename: string;
  extension: ".png" | ".mp4";
} {
  const match = /^(previews|renders)[\/]([^\\/]+)$/.exec(output);
  if (!match?.[1] || !match[2] || output.includes(":") || output.includes("..")) {
    throw new Error("QA output must be previews/<name> or renders/<name>");
  }
  const extension = path.extname(match[2]).toLowerCase();
  if (extension !== ".png" && extension !== ".mp4") {
    throw new Error("QA output must be a PNG or MP4");
  }
  assertSafeBasename(match[2], extension, 150);
  return {
    directory: match[1] === "previews" ? "previews" : "renders",
    basename: match[2],
    extension,
  };
}

function validateSettings(input: JobInput, kind: JobKind): { size: string; fps: number; scale: number } {
  const size = input.size ?? "640x360";
  const match = /^([1-9][0-9]{0,3})x([1-9][0-9]{0,3})$/.exec(size);
  const width = Number(match?.[1]);
  const height = Number(match?.[2]);
  const maxWidth = kind === "preview" ? 1280 : 7680;
  const maxHeight = kind === "preview" ? 720 : 4320;
  if (!match || width < 16 || height < 16 || width > maxWidth || height > maxHeight
    || width % 2 !== 0 || height % 2 !== 0) {
    throw new Error(`Size must be even, at least 16x16, and at most ${maxWidth}x${maxHeight}`);
  }
  const fps = input.fps ?? 24;
  const scale = input.scale ?? 1;
  if (!Number.isInteger(fps) || fps < 1 || fps > 120 || (scale !== 1 && scale !== 2)) {
    throw new Error("fps must be 1..120 and scale must be integer 1 or 2");
  }
  const entries = Object.entries(input.set ?? {});
  if (entries.length > 32) {
    throw new Error("At most 32 --set parameters are allowed");
  }
  for (const [name, value] of entries) {
    const validNumber = typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1_000_000;
    const validTime = typeof value === "string" && /^[+-]?[0-9]{1,6}ms$/.test(value);
    const validBoolean = typeof value === "boolean";
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(name)
      || (!validNumber && !validTime && !validBoolean)) {
      throw new Error("Invalid --set parameter");
    }
  }
  const maxSpp = kind === "preview" ? 16 : 1024;
  if (input.spp !== undefined && (!Number.isInteger(input.spp) || input.spp < 1 || input.spp > maxSpp)) {
    throw new Error(`spp must be an integer from 1 to ${maxSpp}`);
  }
  return { size, fps, scale };
}

function settingArgs(input: JobInput): string[] {
  return Object.entries(input.set ?? {}).flatMap(([name, value]) => ["--set", `${name}=${String(value)}`]);
}

function launcherPath(filePath: string): string {
  return filePath.replaceAll("\\", "/");
}

async function assertNoSymlinks(root: string, target: string): Promise<void> {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  if (!isInside(resolvedRoot, resolvedTarget)) {
    throw new Error("Path escapes its allowed root");
  }
  const rootInfo = await lstat(resolvedRoot);
  if (rootInfo.isSymbolicLink()) {
    throw new Error("Symbolic links are not allowed");
  }
  const relative = path.relative(resolvedRoot, resolvedTarget);
  let current = resolvedRoot;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    if ((await lstat(current)).isSymbolicLink()) {
      throw new Error("Symbolic links are not allowed");
    }
  }
}

async function makeDirectory(parent: string, name: string): Promise<string> {
  const directory = path.join(parent, name);
  await mkdir(directory, { recursive: true });
  await assertNoSymlinks(parent, directory);
  return directory;
}

async function existingFile(filePath: string): Promise<void> {
  const info = await lstat(filePath);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error("Expected a regular, non-symlink file");
  }
}

function frameNumber(frame: string): number {
  if (!/^f(?:0|[1-9][0-9]{0,6})$/.test(frame)) {
    throw new Error("Frames must be formatted f0, f1, ...");
  }
  return Number(frame.slice(1));
}

function jsonOutput(stdout: string): Record<string, unknown> | undefined {
  const candidates = [stdout.trim(), ...stdout.split(/\r?\n/).map((line) => line.trim()).reverse()];
  for (const candidate of candidates) {
    if (!candidate.startsWith("{")) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

function failureMessage(result: ProcessResult): string {
  const base = result.error ?? `Bloodshot exited with code ${String(result.exitCode)}`;
  const detail = (result.stderr.trim() || result.stdout.trim()).split(/\r?\n/).filter(Boolean).at(-1)?.slice(0, 500);
  return detail ? `${base}; ${detail}` : base;
}

export class JobManager {
  private readonly jobs = new Map<string, MutableJob>();
  private readonly queue: string[] = [];
  private readonly runner: ProcessRunner;
  private readonly timeoutMs: number;
  private readonly historyLimit: number;
  private readonly env: OperatorEnvironment;
  private activeId: string | undefined;
  private activeCompletion: Promise<void> | undefined;
  private accepting = true;

  public constructor(
    private readonly config: DoctorConfig,
    private readonly prepareFilm: PrepareFilm,
    options: JobManagerOptions = {},
  ) {
    this.runner = options.runner ?? runProcess;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.historyLimit = options.historyLimit ?? MAX_HISTORY;
    this.env = options.env ?? process.env;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0
      || !Number.isInteger(this.historyLimit) || this.historyLimit < 1) {
      throw new Error("Invalid job manager limits");
    }
  }

  public submit(kind: JobKind, input: JobInput): { jobId: string; status: "queued" } {
    if (!this.accepting) {
      throw new Error("Job manager is shut down");
    }
    assertProjectName(input.project);
    if (!/^[0-9a-fA-F]{64}$/.test(input.sha256)) {
      throw new Error("sha256 must contain exactly 64 hexadecimal characters");
    }
    if (kind === "final" && input.confirm !== true) {
      throw new Error("Final render requires explicit confirm:true after user approval");
    }
    if (kind === "preview" || kind === "final" || kind === "verify") {
      validateSettings(input, kind);
    }
    if (kind === "preview") {
      const frames = input.frames !== undefined;
      const range = input.from !== undefined || input.to !== undefined;
      if (frames === range) {
        throw new Error("Preview requires either frames or an exclusive from/to range");
      }
      if (input.from !== undefined && input.to !== undefined) {
        const from = frameNumber(input.from);
        const to = frameNumber(input.to);
        if (to <= from || to - from > 48) {
          throw new Error("Preview range must contain 1 to 48 frames");
        }
      } else if (range) {
        throw new Error("Both from and to are required");
      }
      if (input.frames !== undefined) {
        if (input.frames.length < 1 || input.frames.length > 6) {
          throw new Error("Preview accepts one to six frames");
        }
        if (new Set(input.frames).size !== input.frames.length) {
          throw new Error("Preview frames must not contain duplicates");
        }
        input.frames.forEach(frameNumber);
      }
      assertSafeBasename(
        input.output ?? (input.frames ? "preview.png" : "preview.mp4"),
        input.frames ? ".png" : ".mp4",
      );
    } else if (kind === "final") {
      assertSafeBasename(input.output ?? "final.mp4", ".mp4");
    } else if (kind === "qa") {
      parseQaOutput(input.output ?? "");
    }
    this.trimHistory();
    if (this.jobs.size >= this.historyLimit) {
      throw new Error("Job queue is full");
    }
    const jobId = randomUUID();
    const normalizedInput: JobInput = { ...input, sha256: input.sha256.toLowerCase() };
    const job: MutableJob = {
      jobId,
      kind,
      project: input.project,
      sha256: input.sha256.toLowerCase(),
      input: normalizedInput,
      createdAt: new Date().toISOString(),
      status: "queued",
      progress: { message: "Waiting for the job queue" },
      outputPaths: [],
    };
    this.jobs.set(jobId, job);
    this.queue.push(jobId);
    this.pump();
    return { jobId, status: "queued" };
  }

  public getStatus(jobId: string): JobSnapshot {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error("Unknown job ID");
    }
    const end = job.completedAt ? Date.parse(job.completedAt) : Date.now();
    const start = job.startedAt ? Date.parse(job.startedAt) : Date.parse(job.createdAt);
    return {
      jobId: job.jobId,
      kind: job.kind,
      project: job.project,
      sha256: job.sha256,
      status: job.status,
      createdAt: job.createdAt,
      ...(job.startedAt ? { startedAt: job.startedAt } : {}),
      ...(job.completedAt ? { completedAt: job.completedAt } : {}),
      elapsedMs: Math.max(0, end - start),
      progress: {
        message: job.progress.message,
        ...(job.progress.percent !== undefined ? { percent: job.progress.percent } : {}),
      },
      outputPaths: [...job.outputPaths],
      ...(job.logPath ? { logPath: job.logPath } : {}),
      ...(job.result !== undefined ? { result: job.result } : {}),
      ...(job.error ? { error: job.error } : {}),
    };
  }

  public cancel(jobId: string): JobSnapshot {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error("Unknown job ID");
    }
    if (job.status === "queued") {
      job.status = "cancelled";
      job.completedAt = new Date().toISOString();
      job.progress = { message: "Cancelled while queued" };
    } else if (job.status === "running") {
      job.progress = { message: "Cancellation requested" };
      job.abort?.abort();
    }
    return this.getStatus(jobId);
  }

  public async shutdown(): Promise<void> {
    if (!this.accepting) {
      await this.activeCompletion;
      return;
    }
    this.accepting = false;
    for (const job of this.jobs.values()) {
      if (job.status === "queued") {
        this.cancel(job.jobId);
      }
    }
    if (this.activeId) {
      this.cancel(this.activeId);
    }
    await this.activeCompletion;
  }

  private trimHistory(): void {
    for (const [jobId, job] of this.jobs) {
      if (this.jobs.size < this.historyLimit) {
        break;
      }
      if (["succeeded", "failed", "cancelled"].includes(job.status)) {
        this.jobs.delete(jobId);
      }
    }
  }

  private pump(): void {
    if (this.activeId) {
      return;
    }
    const jobId = this.queue.shift();
    if (!jobId) {
      return;
    }
    const job = this.jobs.get(jobId);
    if (!job || job.status !== "queued") {
      this.pump();
      return;
    }
    this.activeId = jobId;
    job.status = "running";
    job.startedAt = new Date().toISOString();
    job.progress = { message: "Preparing a private project copy" };
    job.abort = new AbortController();
    this.activeCompletion = this.execute(job)
      .catch((error: unknown) => {
        job.status = job.abort?.signal.aborted ? "cancelled" : "failed";
        job.error = message(error);
        job.progress = { message: job.status === "cancelled" ? "Cancelled" : "Failed" };
      })
      .finally(() => {
        job.completedAt = new Date().toISOString();
        this.activeId = undefined;
        this.activeCompletion = undefined;
        this.pump();
      });
  }

  private async execute(job: MutableJob): Promise<void> {
    const bash = await resolveGitBash(this.env);
    const projectRoot = await this.projectDirectory(job.project);
    const cacheRoot = path.resolve(this.config.packageRoot, "..", "cache");
    await Promise.all([
      mkdir(path.join(cacheRoot, "blood"), { recursive: true }),
      mkdir(path.join(cacheRoot, "temp"), { recursive: true }),
    ]);
    const logs = await makeDirectory(projectRoot, "logs");
    const logPath = path.join(logs, `${job.createdAt.replaceAll(/[:.]/g, "-")}-${job.jobId}-${job.kind}.log`);
    const log = await open(logPath, "wx");
    job.logPath = logPath;
    let remainingLogBytes = MAX_LOG_BYTES;
    let logWrite = Promise.resolve();
    const appendLog = (text: string): void => {
      if (remainingLogBytes <= 0) {
        return;
      }
      const data = Buffer.from(text);
      const chunk = data.subarray(0, remainingLogBytes);
      remainingLogBytes -= chunk.length;
      logWrite = logWrite.then(() => log.write(chunk)).then(() => undefined);
      if (remainingLogBytes === 0) {
        logWrite = logWrite.then(() => log.write("\n[log capped]\n")).then(() => undefined);
      }
    };
    const onOutput = (output: ProcessOutput): void => {
      appendLog(output.text);
      const line = output.text.split(/\r?\n/).map((part) => part.trim()).filter(Boolean).at(-1);
      if (line) {
        const percentages = [...line.matchAll(/(?:^|\s)(\d{1,3})%(?:\s|$)/g)];
        const rawPercent = percentages.at(-1)?.[1];
        const percent = rawPercent === undefined ? undefined : Math.min(100, Number(rawPercent));
        job.progress = {
          message: line.slice(0, 500),
          ...(percent !== undefined ? { percent } : job.progress.percent !== undefined
            ? { percent: job.progress.percent }
            : {}),
        };
      }
    };

    try {
      appendLog(`Job ${job.jobId} (${job.kind}) started for project ${job.project}\n`);
      const prepared = await this.prepareFilm(this.config, job.project, job.sha256);
      if (job.abort?.signal.aborted) {
        throw new Error("Job cancelled");
      }
      const film = await this.validatePrepared(prepared, projectRoot);
      job.progress = { message: "Prepared project; starting Bloodshot" };
      const plan = await this.commandPlan(job, film, projectRoot);
      job.outputPaths = [...plan.outputPaths];
      const abort = job.abort;
      if (!abort) {
        throw new Error("Job cancellation controller is unavailable");
      }
      const deadline = Date.now() + this.timeoutMs;
      let lastResult: ProcessResult | undefined;
      for (const args of plan.args) {
        if (abort.signal.aborted) {
          throw new Error("Job cancelled");
        }
        const timeoutMs = deadline - Date.now();
        if (timeoutMs <= 0) {
          throw new Error(`Job timed out after ${this.timeoutMs} ms`);
        }
        appendLog(`> scripts/bloodshot ${args.join(" ")}\n`);
        lastResult = await this.runner({
          executable: bash,
          args: ["--noprofile", "--norc", "scripts/bloodshot", ...args],
          cwd: job.kind === "qa" ? this.config.engineRoot : prepared.cwd,
          env: this.environment(job.input, job.kind),
          timeoutMs,
          signal: abort.signal,
          onOutput,
        });
        if (lastResult.cancelled || abort.signal.aborted) {
          throw new Error("Job cancelled");
        }
        if (job.kind === "verify") {
          const verify = jsonOutput(lastResult.stdout);
          if (typeof verify?.clean === "boolean") {
            job.result = { verify };
          }
        } else if (job.kind === "qa") {
          const qa = jsonOutput(lastResult.stdout);
          if (typeof qa?.passed === "boolean") {
            job.result = { qa };
          }
        }
        if (lastResult.timedOut || lastResult.exitCode !== 0) {
          throw new Error(failureMessage(lastResult));
        }
      }
      if (!lastResult) {
        throw new Error("No Bloodshot command was executed");
      }
      if (job.kind === "verify") {
        const verify = jsonOutput(lastResult.stdout);
        if (typeof verify?.clean !== "boolean") {
          throw new Error("Verify did not return JSON with a boolean clean field");
        }
        job.result = { verify };
        if (!verify.clean) {
          throw new Error("Verification reported defects");
        }
      } else if (job.kind === "qa") {
        const qa = jsonOutput(lastResult.stdout);
        if (typeof qa?.passed !== "boolean") {
          throw new Error("QA did not return JSON with a boolean passed field");
        }
        job.result = { qa };
        if (!qa.passed) {
          throw new Error("QA failed");
        }
      } else {
        if (job.kind === "preview" || job.kind === "final") {
          for (const output of job.outputPaths) {
            await assertNoSymlinks(projectRoot, output);
            await existingFile(output);
          }
        }
        job.result = { outputPaths: [...job.outputPaths] };
      }
      job.status = "succeeded";
      job.progress = { message: "Completed", percent: 100 };
    } catch (error: unknown) {
      job.status = job.abort?.signal.aborted || message(error) === "Job cancelled" ? "cancelled" : "failed";
      job.error = message(error);
      job.progress = { message: job.status === "cancelled" ? "Cancelled" : "Failed" };
      appendLog(`${job.status}: ${job.error}\n`);
    } finally {
      await logWrite;
      await log.close();
    }
  }

  private async projectDirectory(project: string): Promise<string> {
    const workspace = path.resolve(this.config.workspaceRoot);
    const projectRoot = path.join(workspace, "projects", project);
    await assertNoSymlinks(workspace, projectRoot);
    const workspaceInfo = await lstat(workspace);
    const projectInfo = await lstat(projectRoot);
    if (!workspaceInfo.isDirectory() || workspaceInfo.isSymbolicLink()
      || !projectInfo.isDirectory() || projectInfo.isSymbolicLink()) {
      throw new Error("Project and workspace must be existing real directories");
    }
    const marker = path.join(projectRoot, "film.blood");
    await assertNoSymlinks(projectRoot, marker);
    await existingFile(marker);
    return projectRoot;
  }

  private async validatePrepared(
    prepared: { cwd: string; film: string },
    projectRoot: string,
  ): Promise<string> {
    if (!path.isAbsolute(prepared.cwd) || !path.isAbsolute(prepared.film)) {
      throw new Error("Prepared cwd and film must be absolute");
    }
    const cwd = path.resolve(prepared.cwd);
    await assertNoSymlinks(projectRoot, cwd);
    if (!(await lstat(cwd)).isDirectory()) {
      throw new Error("Prepared cwd must be a directory");
    }
    const realProject = await realpath(projectRoot);
    const realCwd = await realpath(cwd);
    if (!isInside(realProject, realCwd)) {
      throw new Error("Prepared cwd escapes the project directory");
    }
    if (prepared.film.includes("\0")) {
      throw new Error("Unsafe prepared film path");
    }
    const project = path.basename(projectRoot);
    const filmPath = path.resolve(prepared.film);
    const expectedFilm = path.join(cwd, "src", "examples", "studies", `${project}.blood`);
    if (!isInside(cwd, filmPath) || path.relative(expectedFilm, filmPath) !== "") {
      throw new Error(`Prepared film must be src/examples/studies/${project}.blood inside cwd`);
    }
    await assertNoSymlinks(cwd, filmPath);
    await existingFile(filmPath);
    return project;
  }

  private async uniqueOutput(
    projectRoot: string,
    directory: "previews" | "renders",
    basename: string,
  ): Promise<string> {
    const parent = await makeDirectory(projectRoot, directory);
    const output = path.join(parent, basename);
    try {
      await lstat(output);
      throw new Error("Refusing to overwrite an existing output");
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    return output;
  }

  private async commandPlan(
    job: MutableJob,
    film: string,
    projectRoot: string,
  ): Promise<CommandPlan> {
    const input = job.input;
    if (job.kind === "build") {
      return { args: [["build", film]], outputPaths: [] };
    }
    if (job.kind === "verify") {
      const args = ["verify", film];
      if (input.size !== undefined) {
        args.push("--size", input.size);
      }
      if (input.scale !== undefined) {
        args.push("--scale", String(input.scale));
      }
      if (input.fps !== undefined) {
        args.push("--fps", String(input.fps));
      }
      args.push(...settingArgs(input), "--json");
      return { args: [args], outputPaths: [] };
    }
    if (job.kind === "qa") {
      const output = parseQaOutput(input.output ?? "");
      await assertNoSymlinks(projectRoot, path.join(projectRoot, output.directory));
      const target = path.join(projectRoot, output.directory, output.basename);
      await assertNoSymlinks(projectRoot, target);
      await existingFile(target);
      const args = output.extension === ".mp4"
        ? ["qa", "--video", launcherPath(target), "--json"]
        : ["qa", launcherPath(target), "--json"];
      return { args: [args], outputPaths: [target] };
    }
    const settings = validateSettings(input, job.kind);
    const common = [
      "--size", settings.size,
      "--scale", String(settings.scale),
      "--fps", String(settings.fps),
      ...settingArgs(input),
    ];
    if (job.kind === "final") {
      const basename = assertSafeBasename(input.output ?? "final.mp4", ".mp4");
      const output = await this.uniqueOutput(projectRoot, "renders", `${basename}-${job.jobId}.mp4`);
      return {
        args: [["render", film, launcherPath(output), ...common, "--backend", "ffmpeg"]],
        outputPaths: [output],
      };
    }
    if (input.frames) {
      const basename = assertSafeBasename(input.output ?? "preview.png", ".png");
      const outputs: string[] = [];
      const args: string[][] = [];
      for (const frame of input.frames) {
        const output = await this.uniqueOutput(
          projectRoot,
          "previews",
          `${basename}-${frame}-${job.jobId}.png`,
        );
        outputs.push(output);
        args.push(["frame", film, frame, launcherPath(output), ...common]);
      }
      return { args, outputPaths: outputs };
    }
    const from = input.from;
    const to = input.to;
    if (!from || !to) {
      throw new Error("Both from and to are required");
    }
    const basename = assertSafeBasename(input.output ?? "preview.mp4", ".mp4");
    const output = await this.uniqueOutput(projectRoot, "renders", `${basename}-${job.jobId}.mp4`);
    return {
      args: [["render", film, launcherPath(output), "--from", from, "--to", to, ...common]],
      outputPaths: [output],
    };
  }

  private environment(input: JobInput, kind: JobKind): Readonly<Record<string, string>> {
    const env: Record<string, string> = {};
    for (const name of [
      "SystemRoot",
      "PATH",
      "USERPROFILE",
      "ComSpec",
      "PATHEXT",
      "SystemDrive",
      "ProgramFiles",
      "ProgramFiles(x86)",
      "ProgramData",
    ]) {
      const value = process.env[name];
      if (value) {
        env[name] = value;
      }
    }
    env.TEMP = path.resolve(this.config.packageRoot, "..", "cache", "temp");
    env.TMP = env.TEMP;
    env.BLOOD_CC = this.config.bloodCc;
    env.BLOOD_JOBS = "1";
    env.BLOOD_THREADS = "2";
    env.BLOOD_CACHE_DIR = path.resolve(this.config.packageRoot, "..", "cache", "blood");
    env.BLOODSHOT_TRACE = input.trace ?? "auto";
    if (input.spp !== undefined || kind === "preview") {
      env.BLOODSHOT_SPP = String(input.spp ?? 6);
    }
    return env;
  }
}

async function statusResponse(
  manager: JobManager,
  config: DoctorConfig,
  jobId: string,
  includeImage: boolean,
): Promise<ToolResponse> {
  const job = manager.getStatus(jobId);
  const base = response(job, job.status === "failed" || job.status === "cancelled");
  if (!includeImage || job.status !== "succeeded") {
    return base;
  }
  const png = job.outputPaths.find((output) => path.extname(output).toLowerCase() === ".png");
  if (!png) {
    return base;
  }
  const projectRoot = path.resolve(config.workspaceRoot, "projects", job.project);
  if (!isInside(projectRoot, png)) {
    throw new Error("Requested PNG escapes the project directory");
  }
  await assertNoSymlinks(projectRoot, png);
  const realProject = await realpath(projectRoot);
  const realPng = await realpath(png);
  if (!isInside(realProject, realPng)) {
    throw new Error("Requested PNG escapes the project directory");
  }
  const info = await lstat(realPng);
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_IMAGE_BYTES) {
    throw new Error("Requested PNG is unavailable or too large");
  }
  const data = await readFile(realPng);
  if (data.length < 8 || !data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    throw new Error("Requested preview is not a PNG");
  }
  return {
    content: [
      ...base.content,
      { type: "image", data: data.toString("base64"), mimeType: "image/png" },
    ],
    ...(base.isError ? { isError: true as const } : {}),
  };
}

export function registerJobs(server: McpServer, config: DoctorConfig, manager: JobManager): void {
  const submit = (kind: JobKind, input: JobInput): ToolResponse => {
    try {
      return response(manager.submit(kind, input));
    } catch (error: unknown) {
      return response({ error: message(error) }, true);
    }
  };
  server.registerTool("bloodshot_build_film", {
    description: "Queue a Bloodshot build in a prepared private project copy.",
    inputSchema: buildSchema,
  }, (input) => submit("build", input));
  server.registerTool("bloodshot_verify_film", {
    description: "Queue Bloodshot verification and parse its clean/defects JSON result.",
    inputSchema: verifySchema,
  }, (input) => submit("verify", input));
  server.registerTool("bloodshot_render_preview", {
    description: "Queue one to six PNG frames or a short exclusive-range MP4 preview.",
    inputSchema: previewSchema,
  }, (input) => submit("preview", input));
  server.registerTool("bloodshot_render_final", {
    description: "Queue an FFmpeg final render; requires confirm:true after user approval.",
    inputSchema: finalSchema,
  }, (input) => submit("final", input));
  server.registerTool("bloodshot_qa", {
    description: "Queue QA for an existing project previews/ or renders/ PNG or MP4.",
    inputSchema: qaSchema,
  }, (input) => submit("qa", input));
  server.registerTool("bloodshot_job_status", {
    description: "Get job progress, results, errors, and paths; optionally include a small PNG.",
    inputSchema: statusSchema,
  }, async (input) => {
    try {
      return await statusResponse(manager, config, input.jobId, input.includeImage ?? false);
    } catch (error: unknown) {
      return response({ error: message(error) }, true);
    }
  });
  server.registerTool("bloodshot_cancel_job", {
    description: "Cancel a queued job or terminate the active Windows child process tree.",
    inputSchema: cancelSchema,
  }, (input) => {
    try {
      const job = manager.cancel(input.jobId);
      return response(job, false);
    } catch (error: unknown) {
      return response({ error: message(error) }, true);
    }
  });
}
