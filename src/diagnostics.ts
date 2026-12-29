import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  findOnPath,
  type DoctorConfig,
  type OperatorEnvironment,
} from "./config.js";

export const diagnosticStatuses = ["ready", "missing", "warning", "unverified"] as const;
export type DiagnosticStatus = (typeof diagnosticStatuses)[number];

export interface Diagnostic {
  readonly id: string;
  readonly title: string;
  readonly status: DiagnosticStatus;
  readonly evidence: readonly string[];
}

export interface DiagnosticReport {
  readonly generatedAt: string;
  readonly engineRoot: string;
  readonly workspaceRoot: string;
  readonly bloodCc: string;
  readonly bloodCcSource: DoctorConfig["bloodCcSource"];
  readonly checks: readonly Diagnostic[];
  readonly summary: Readonly<Record<DiagnosticStatus, number>>;
  readonly scope: string;
}

export interface CommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly error?: string;
}

export type CommandRunner = (
  executable: string,
  args: readonly string[],
  timeoutMs?: number,
) => Promise<CommandResult>;

export interface DiagnosticOptions {
  readonly env?: OperatorEnvironment;
  readonly runner?: CommandRunner;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly now?: () => Date;
}

const COMMAND_TIMEOUT_MS = 5_000;
const INVENTORY_TIMEOUT_MS = 10_000;
const MAX_COMMAND_OUTPUT = 64 * 1024;
const MAX_EVIDENCE_OUTPUT = 1_200;
const LOW_DISK_BYTES = 10 * 1024 ** 3;
const LOW_DISK_RATIO = 0.1;

const PACKAGE_MEMBERS = [
  "abi",
  "ui/authority",
  "ui/doc",
  "ui/handoff",
  "ui/render_plan",
  "ui/tokens",
  "ui",
  "audio",
  "audio/sfx",
  "color",
  "timeline",
  "noise",
  "materials",
  "math",
  "motion",
] as const;

const PACKAGE_HEADERS = [
  "ui/ui_host_table.h",
  "ui/mac/shaders_msl.h",
  "ui/mac/ui_abi.h",
  "ui/mac/ui_types.h",
  "ui/linux/ui_linux.h",
  "ui/win/dwrite_c.h",
  "ui/win/ui_win.h",
] as const;

const FFMPEG_HEADERS = [
  "libavcodec/avcodec.h",
  "libavformat/avformat.h",
  "libavutil/avutil.h",
  "libswscale/swscale.h",
  "libswresample/swresample.h",
  "libavfilter/avfilter.h",
  "libavdevice/avdevice.h",
] as const;
const FFMPEG_IMPORT_LIBRARIES = [
  "avcodec.lib",
  "avformat.lib",
  "avutil.lib",
  "avfilter.lib",
  "avdevice.lib",
  "swscale.lib",
  "swresample.lib",
] as const;
const FFMPEG_DLL_PREFIXES = [
  "avcodec",
  "avformat",
  "avutil",
  "avfilter",
  "avdevice",
  "swscale",
  "swresample",
] as const;

const WINDOWS_INVENTORY_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
  "$result = [ordered]@{}",
  "try { $result['gpus'] = @(Get-CimInstance -ClassName Win32_VideoController | Select-Object Name,DriverVersion) } catch { $result['gpuError'] = $_.Exception.Message }",
  "try { $result['disks'] = @(Get-CimInstance -ClassName Win32_LogicalDisk -Filter \"DriveType=3\" | Select-Object DeviceID,FreeSpace,Size) } catch { $result['diskError'] = $_.Exception.Message }",
  "$result | ConvertTo-Json -Compress -Depth 4",
].join("\n");

export function runProcess(
  executable: string,
  args: readonly string[],
  timeoutMs = COMMAND_TIMEOUT_MS,
): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(
      executable,
      [...args],
      {
        encoding: "utf8",
        shell: false,
        timeout: timeoutMs,
        maxBuffer: MAX_COMMAND_OUTPUT,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const processError = error as (NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: NodeJS.Signals;
        }) | null;
        const numericExitCode = typeof processError?.code === "number"
          ? processError.code
          : null;
        const timedOut = Boolean(processError?.killed && processError.signal);
        resolve({
          exitCode: error ? numericExitCode : 0,
          stdout,
          stderr,
          timedOut,
          ...(error ? { error: error.message } : {}),
        });
      },
    );
  });
}

function check(
  id: string,
  title: string,
  status: DiagnosticStatus,
  ...evidence: string[]
): Diagnostic {
  return { id, title, status, evidence };
}

function outputText(result: CommandResult): string {
  const text = (result.stdout.trim() || result.stderr.trim())
    .replaceAll("\u0000", "")
    .split(/\r?\n/)
    .slice(0, 4)
    .join(" | ")
    .trim();
  if (text.length <= MAX_EVIDENCE_OUTPUT) {
    return text;
  }
  return `${text.slice(0, MAX_EVIDENCE_OUTPUT)}… [output capped]`;
}

function commandFailure(result: CommandResult): string {
  if (result.timedOut) {
    return `command timed out; ${outputText(result) || "no output"}`;
  }
  return `${result.error ?? `exit code ${String(result.exitCode)}`}; ${outputText(result) || "no output"}`;
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(directoryPath: string): Promise<boolean> {
  try {
    return (await stat(directoryPath)).isDirectory();
  } catch {
    return false;
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function isNonEmptyFile(filePath: string): Promise<boolean> {
  try {
    const details = await stat(filePath);
    return details.isFile() && details.size > 0;
  } catch {
    return false;
  }
}

async function readText(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return undefined;
  }
}

async function missingFiles(root: string, relativeNames: readonly string[]): Promise<string[]> {
  const missing: string[] = [];
  for (const relativeName of relativeNames) {
    if (!await isNonEmptyFile(path.join(root, ...relativeName.split("/")))) {
      missing.push(relativeName);
    }
  }
  return missing;
}

export function parseClangVersion(output: string): { major: number; version: string } | undefined {
  const match = /(?:Apple\s+)?clang version\s+(\d+\.\d+(?:\.\d+)?)/i.exec(output);
  if (!match?.[1]) {
    return undefined;
  }
  return { major: Number.parseInt(match[1], 10), version: match[1] };
}

function versionParts(value: string): number[] {
  return value.split(".").map((part) => Number.parseInt(part, 10) || 0);
}

function compareVersions(left: string, right: string): number {
  const a = versionParts(left);
  const b = versionParts(right);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
}

async function directoryNames(directoryPath: string): Promise<string[]> {
  try {
    const entries = await readdir(directoryPath, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

async function findVersionedDll(binDirectory: string, prefix: string): Promise<string | undefined> {
  try {
    const entries = await readdir(binDirectory, { withFileTypes: true });
    return entries
      .find((entry) => entry.isFile()
        && entry.name.toLowerCase().startsWith(`${prefix}-`)
        && entry.name.toLowerCase().endsWith(".dll"))?.name;
  } catch {
    return undefined;
  }
}

async function repositoryChecks(config: DoctorConfig): Promise<Diagnostic[]> {
  const markers = [
    ".git",
    "workspace.blood",
    "README.md",
    "scripts/BLOOD_SHA",
    "scripts/windows-setup.ps1",
  ];
  const missing: string[] = [];
  for (const marker of markers) {
    if (!await pathExists(path.join(config.engineRoot, ...marker.split("/")))) {
      missing.push(marker);
    }
  }
  return [
    check(
      "repository.markers",
      "Bloodshot repository markers",
      missing.length === 0 ? "ready" : "missing",
      missing.length === 0
        ? `${config.engineRoot}: ${markers.join(", ")}`
        : `Missing: ${missing.join(", ")}`,
    ),
  ];
}

async function sourceChecks(config: DoctorConfig): Promise<Diagnostic[]> {
  const readmePath = path.join(config.engineRoot, "README.md");
  const shaPath = path.join(config.engineRoot, "scripts", "BLOOD_SHA");
  const readme = await readText(readmePath);
  const sourceVersion = readme
    ? /Bloodshot is early\s*\(`([^`]+)`\)/i.exec(readme)?.[1]
    : undefined;
  const bloodSha = (await readText(shaPath))?.trim();
  return [
    check(
      "source.version",
      "Bloodshot source version",
      sourceVersion === "0.1.0" ? "ready" : readme ? "missing" : "unverified",
      sourceVersion
        ? `README.md declares ${sourceVersion}; expected 0.1.0`
        : `Could not confirm the README.md 0.1.0 declaration at ${readmePath}`,
    ),
    check(
      "source.blood-sha",
      "Pinned Blood source revision",
      bloodSha && /^[0-9a-f]{40}$/.test(bloodSha)
        ? "ready"
        : bloodSha === undefined ? "unverified" : "missing",
      bloodSha
        ? `scripts/BLOOD_SHA: ${bloodSha}`
        : `Could not read ${shaPath}`,
    ),
  ];
}

async function gitChecks(
  config: DoctorConfig,
  env: OperatorEnvironment,
  runner: CommandRunner,
): Promise<Diagnostic[]> {
  const git = findOnPath("git.exe", env);
  const checks: Diagnostic[] = [];
  if (!git) {
    checks.push(check("git", "Git for Windows", "missing", "git.exe was not found on an absolute PATH entry"));
  } else {
    const result = await runner(git, ["--version"]);
    checks.push(check(
      "git",
      "Git for Windows",
      result.exitCode === 0 ? "ready" : "unverified",
      result.exitCode === 0 ? `${git}: ${outputText(result)}` : `${git}: ${commandFailure(result)}`,
    ));
  }

  const bashCandidates = [
    path.join(env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe"),
    path.join(env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Git", "bin", "bash.exe"),
  ];
  if (git) {
    const gitDirectory = path.dirname(git);
    if (["bin", "cmd"].includes(path.basename(gitDirectory).toLowerCase())) {
      bashCandidates.unshift(path.join(path.dirname(gitDirectory), "bin", "bash.exe"));
    }
  }
  const bash = [...new Set(bashCandidates)].find((candidate) => existsSync(candidate));
  if (!bash) {
    checks.push(check("git-bash", "Git Bash", "missing", "bin/bash.exe was not found beside Git or in standard Git for Windows locations"));
  } else {
    const result = await runner(bash, ["--version"]);
    checks.push(check(
      "git-bash",
      "Git Bash",
      result.exitCode === 0 ? "ready" : "unverified",
      result.exitCode === 0 ? `${bash}: ${outputText(result)}` : `${bash}: ${commandFailure(result)}`,
    ));
  }

  if (!git) {
    checks.push(check("repository.revision", "Actual engine Git revision", "unverified", "Cannot run git rev-parse because Git is missing"));
  } else if (!await pathExists(path.join(config.engineRoot, ".git"))) {
    checks.push(check("repository.revision", "Actual engine Git revision", "missing", `${config.engineRoot} has no .git marker`));
  } else {
    const result = await runner(git, ["-C", config.engineRoot, "rev-parse", "HEAD"]);
    const revision = result.stdout.trim();
    checks.push(check(
      "repository.revision",
      "Actual engine Git revision",
      result.exitCode === 0 && /^[0-9a-fA-F]{40}$/.test(revision) ? "ready" : "unverified",
      result.exitCode === 0
        ? revision || "git returned an empty revision"
        : commandFailure(result),
    ));
  }
  return checks;
}

async function packageChecks(config: DoctorConfig): Promise<Diagnostic> {
  const workspace = await readText(path.join(config.engineRoot, "workspace.blood"));
  const declaredMembers = workspace
    ? [...workspace.matchAll(/"pkg\/([a-z0-9_/]+)"/g)].map((match) => match[1]).filter((member): member is string => Boolean(member))
    : [];
  const members = [...new Set([...PACKAGE_MEMBERS, ...declaredMembers])];
  const missing: string[] = [];
  let presentMembers = 0;
  for (const member of members) {
    const manifest = path.join(config.engineRoot, "pkg", ...member.split("/"), "package.blood");
    if (await isNonEmptyFile(manifest)) {
      presentMembers += 1;
    } else {
      missing.push(`pkg/${member}/package.blood`);
    }
  }
  let presentHeaders = 0;
  for (const header of PACKAGE_HEADERS) {
    if (await isNonEmptyFile(path.join(config.engineRoot, "pkg", ...header.split("/")))) {
      presentHeaders += 1;
    } else {
      missing.push(`pkg/${header}`);
    }
  }
  return check(
    "packages",
    "Pinned workspace packages and native UI headers",
    missing.length === 0 ? "ready" : "missing",
    missing.length === 0
      ? `${presentMembers}/${members.length} package.blood manifests, including pkg/abi; ${presentHeaders}/${PACKAGE_HEADERS.length} required UI headers`
      : `Missing or empty: ${missing.join(", ")}`,
  );
}

async function bloodChecks(
  config: DoctorConfig,
  runner: CommandRunner,
): Promise<Diagnostic[]> {
  const blood = path.join(config.engineRoot, "target", "win", "bin", "blood.exe");
  const sysroot = path.join(config.engineRoot, "target", "win", "std-store", "sysroot.k2");
  const checks: Diagnostic[] = [];
  if (!await isFile(blood)) {
    checks.push(check("blood.staged", "Staged Blood compiler", "missing", blood));
  } else {
    const result = await runner(blood, ["--version"]);
    const output = outputText(result);
    const status: DiagnosticStatus = result.exitCode !== 0
      ? "unverified"
      : output.includes("0.0.23") ? "ready" : "warning";
    checks.push(check(
      "blood.staged",
      "Staged Blood compiler",
      status,
      result.exitCode === 0
        ? `${blood}: ${output || "empty version output"}; expected Blood 0.0.23`
        : `${blood}: ${commandFailure(result)}`,
    ));
  }
  checks.push(check(
    "blood.std-store",
    "Staged Blood standard library",
    await isNonEmptyFile(sysroot) ? "ready" : "missing",
    sysroot,
  ));
  return checks;
}

async function clangChecks(
  config: DoctorConfig,
  env: OperatorEnvironment,
  runner: CommandRunner,
): Promise<Diagnostic[]> {
  const clang = config.bloodCc;
  const checks: Diagnostic[] = [];
  let version: ReturnType<typeof parseClangVersion>;
  if (!await isFile(clang)) {
    checks.push(check(
      "clang",
      "Clang 19 or newer",
      "missing",
      `${clang} (source: ${config.bloodCcSource})`,
      `Candidates: ${config.clangCandidates.join(", ")}`,
    ));
  } else {
    const result = await runner(clang, ["--version"]);
    version = parseClangVersion(`${result.stdout}\n${result.stderr}`);
    checks.push(check(
      "clang",
      "Clang 19 or newer",
      result.exitCode !== 0 ? "unverified" : version && version.major >= 19 ? "ready" : "missing",
      result.exitCode === 0
        ? `${clang}: ${version ? `clang ${version.version}` : outputText(result) || "unrecognized version output"}`
        : commandFailure(result),
    ));
  }

  const clangBin = path.dirname(clang);
  const missingTools: string[] = [];
  const foundTools: string[] = [];
  for (const tool of ["lld-link.exe", "llvm-ar.exe", "llvm-dlltool.exe"]) {
    const besideClang = path.join(clangBin, tool);
    const resolved = await isFile(besideClang) ? besideClang : findOnPath(tool, env);
    if (resolved) {
      foundTools.push(`${tool}: ${resolved}`);
    } else {
      missingTools.push(tool);
    }
  }
  checks.push(check(
    "llvm.tools",
    "LLVM linker and binary utilities",
    missingTools.length === 0 ? "ready" : "missing",
    ...foundTools,
    ...(missingTools.length ? [`Missing: ${missingTools.join(", ")}`] : []),
  ));

  if (!await isFile(clang)) {
    checks.push(check("clang.compiler-rt", "compiler-rt x86_64 builtins", "unverified", "Cannot query builtins without clang.exe"));
  } else {
    const result = await runner(clang, [
      "--target=x86_64-pc-windows-msvc",
      "--rtlib=compiler-rt",
      "--print-libgcc-file-name",
    ]);
    const builtins = result.stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
    const builtinsExists = builtins && path.isAbsolute(builtins) ? await isFile(builtins) : false;
    checks.push(check(
      "clang.compiler-rt",
      "compiler-rt x86_64 builtins",
      result.exitCode !== 0 ? "unverified" : builtinsExists ? "ready" : "missing",
      result.exitCode === 0
        ? builtinsExists
          ? `${builtins} (expected clang_rt.builtins-x86_64.lib)`
          : `clang reported a missing or invalid builtins path: ${builtins || "<empty>"}`
        : commandFailure(result),
    ));
  }
  return checks;
}

async function msvcToolDirectory(vsRoot: string): Promise<{ directory: string; version: string } | undefined> {
  const msvcRoot = path.join(vsRoot, "VC", "Tools", "MSVC");
  const versions = (await directoryNames(msvcRoot)).sort(compareVersions).reverse();
  for (const version of versions) {
    const directory = path.join(msvcRoot, version);
    if (await isDirectory(path.join(directory, "include"))
      && await isDirectory(path.join(directory, "lib", "x64"))
      && await isFile(path.join(directory, "bin", "Hostx64", "x64", "cl.exe"))) {
      return { directory, version };
    }
  }
  return undefined;
}

async function directMsvcToolDirectory(directory: string): Promise<{ directory: string; version: string } | undefined> {
  if (await isDirectory(path.join(directory, "include"))
    && await isDirectory(path.join(directory, "lib", "x64"))
    && await isFile(path.join(directory, "bin", "Hostx64", "x64", "cl.exe"))) {
    return { directory, version: path.basename(directory) };
  }
  return msvcToolDirectory(directory);
}

async function msvcCheck(
  env: OperatorEnvironment,
  runner: CommandRunner,
): Promise<Diagnostic> {
  const notes: string[] = [];
  const configured = env.VCToolsInstallDir?.trim();
  if (configured && path.isAbsolute(configured)) {
    const tool = await directMsvcToolDirectory(path.normalize(configured));
    if (tool) {
      return check("msvc", "MSVC x64 C++ toolset", "ready", `${tool.version}: ${tool.directory}`, `cl.exe: ${path.join(tool.directory, "bin", "Hostx64", "x64", "cl.exe")}`);
    }
    notes.push(`VCToolsInstallDir did not contain the x64 toolset: ${configured}`);
  }

  const roots: string[] = [];
  const vswhere = path.join(
    env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
    "Microsoft Visual Studio",
    "Installer",
    "vswhere.exe",
  );
  if (await isFile(vswhere)) {
    const result = await runner(vswhere, [
      "-latest",
      "-products",
      "*",
      "-requires",
      "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
      "-property",
      "installationPath",
    ]);
    const installationPath = result.stdout.trim().split(/\r?\n/).find((line) => line.trim())?.trim();
    if (result.exitCode === 0 && installationPath && path.isAbsolute(installationPath)) {
      roots.push(installationPath);
      notes.push(`vswhere: ${installationPath}`);
    } else {
      notes.push(`vswhere: ${commandFailure(result)}`);
    }
  } else {
    notes.push(`vswhere not found: ${vswhere}`);
  }

  for (const year of ["2026", "2022"]) {
    for (const edition of ["BuildTools", "Community", "Professional", "Enterprise"]) {
      roots.push(path.join(
        env.ProgramFiles ?? "C:\\Program Files",
        "Microsoft Visual Studio",
        year,
        edition,
      ));
    }
  }
  for (const root of [...new Set(roots)]) {
    const tool = await msvcToolDirectory(root);
    if (tool) {
      return check(
        "msvc",
        "MSVC x64 C++ toolset",
        "ready",
        `${tool.version}: ${tool.directory}`,
        `cl.exe: ${path.join(tool.directory, "bin", "Hostx64", "x64", "cl.exe")}`,
        ...notes,
      );
    }
  }
  return check("msvc", "MSVC x64 C++ toolset", "missing", "No include, lib/x64, and bin/Hostx64/x64/cl.exe toolset found", ...notes);
}

async function windowsSdkCheck(env: OperatorEnvironment): Promise<Diagnostic> {
  const configuredRoot = env.WindowsSdkDir?.trim();
  const sdkRoot = configuredRoot && path.isAbsolute(configuredRoot)
    ? path.normalize(configuredRoot)
    : path.join(env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Windows Kits", "10");
  const includeRoot = path.join(sdkRoot, "Include");
  const libRoot = path.join(sdkRoot, "Lib");
  const configuredVersion = env.WindowsSDKVersion?.trim().replace(/[\\/]+$/, "");
  const versions = configuredVersion
    ? [configuredVersion]
    : (await directoryNames(includeRoot))
      .filter((name) => /^(?:10|11)\.\d+(?:\.\d+){1,2}$/.test(name))
      .sort(compareVersions)
      .reverse();
  for (const version of versions) {
    const required = [
      path.join(includeRoot, version, "ucrt"),
      path.join(includeRoot, version, "um"),
      path.join(includeRoot, version, "shared"),
      path.join(libRoot, version, "ucrt", "x64"),
      path.join(libRoot, version, "um", "x64"),
    ];
    let complete = true;
    for (const directory of required) {
      if (!await isDirectory(directory)) {
        complete = false;
        break;
      }
    }
    if (complete) {
      return check("windows-sdk", "Windows 10/11 SDK x64 headers and libraries", "ready", `Version: ${version}`, `Root: ${sdkRoot}`);
    }
  }
  return check(
    "windows-sdk",
    "Windows 10/11 SDK x64 headers and libraries",
    "missing",
    `No complete SDK version under ${sdkRoot}`,
    "Required per version: Include/{ucrt,um,shared} and Lib/{ucrt,um}/x64",
  );
}

async function stagedFfmpegFilesCheck(config: DoctorConfig): Promise<Diagnostic> {
  const win = path.join(config.engineRoot, "target", "win");
  const missing = await missingFiles(path.join(win, "include"), FFMPEG_HEADERS);
  missing.push(...await missingFiles(path.join(win, "lib"), FFMPEG_IMPORT_LIBRARIES));
  const dlls: string[] = [];
  for (const prefix of FFMPEG_DLL_PREFIXES) {
    const dll = await findVersionedDll(path.join(win, "bin"), prefix);
    if (dll) {
      dlls.push(dll);
    } else {
      missing.push(`bin/${prefix}-*.dll`);
    }
  }
  return check(
    "ffmpeg.staged-files",
    "Staged FFmpeg headers, import libraries, and DLLs",
    missing.length === 0 ? "ready" : "missing",
    missing.length === 0
      ? `${FFMPEG_HEADERS.length} headers; ${FFMPEG_IMPORT_LIBRARIES.join(", ")}; ${dlls.join(", ")}`
      : `Missing or empty: ${missing.join(", ")}`,
  );
}

async function ffmpegCommandCheck(
  config: DoctorConfig,
  env: OperatorEnvironment,
  runner: CommandRunner,
  executableName: "ffmpeg.exe" | "ffprobe.exe",
  staged: boolean,
): Promise<Diagnostic> {
  const stagedBin = path.join(config.engineRoot, "target", "win", "bin");
  const executable = staged
    ? path.join(stagedBin, executableName)
    : findOnPath(executableName, env, [stagedBin]);
  const id = `${executableName.slice(0, -4)}.${staged ? "staged" : "system"}`;
  const title = `${staged ? "Staged" : "System"} ${executableName.slice(0, -4)} version`;
  if (!executable || !await isFile(executable)) {
    return check(
      id,
      title,
      staged ? "missing" : "warning",
      staged
        ? path.join(stagedBin, executableName)
        : `${executableName} was not found on PATH outside ${stagedBin}`,
    );
  }
  const result = await runner(executable, ["-version"]);
  if (result.exitCode !== 0) {
    return check(id, title, "unverified", `${executable}: ${commandFailure(result)}`);
  }
  const versionLine = result.stdout.trim().split(/\r?\n/)[0] ?? "";
  const output = versionLine.slice(0, MAX_EVIDENCE_OUTPUT);
  const expectedMismatch = staged && !output.includes("8.1.3");
  return check(
    id,
    title,
    expectedMismatch ? "warning" : "ready",
    `${executable}: ${output || "empty version output"}`,
    ...(expectedMismatch ? ["Staged setup pins FFmpeg 8.1.3"] : []),
  );
}

async function stagedNativeChecks(config: DoctorConfig): Promise<Diagnostic[]> {
  const win = path.join(config.engineRoot, "target", "win");
  const wgpuFiles = [
    "include/webgpu/webgpu.h",
    "include/webgpu/wgpu.h",
    "lib/wgpu_native.lib",
    "bin/wgpu_native.dll",
  ];
  const missingWgpu = await missingFiles(win, wgpuFiles);
  const zlibFiles = ["include/zlib.h", "include/zconf.h", "lib/zlib.lib"];
  const missingZlib = await missingFiles(win, zlibFiles);
  const envSh = path.join(win, "env.sh");
  return [
    check(
      "wgpu-native.staged",
      "Staged wgpu-native headers, import library, and DLL",
      missingWgpu.length === 0 ? "ready" : "missing",
      missingWgpu.length === 0 ? wgpuFiles.join(", ") : `Missing or empty: ${missingWgpu.join(", ")}`,
    ),
    check(
      "zlib.staged",
      "Staged zlib headers and library",
      missingZlib.length === 0 ? "ready" : "missing",
      missingZlib.length === 0 ? zlibFiles.join(", ") : `Missing or empty: ${missingZlib.join(", ")}`,
    ),
    check(
      "environment.env-sh",
      "Staged Git Bash environment",
      await isNonEmptyFile(envSh) ? "ready" : "missing",
      envSh,
    ),
  ];
}

async function optionalShaderChecks(
  config: DoctorConfig,
  env: OperatorEnvironment,
  runner: CommandRunner,
): Promise<Diagnostic[]> {
  const stagedBin = path.join(config.engineRoot, "target", "win", "bin");
  const glslcCandidates = [path.join(stagedBin, "glslc.exe")];
  if (env.VULKAN_SDK && path.isAbsolute(env.VULKAN_SDK)) {
    glslcCandidates.push(path.join(env.VULKAN_SDK, "Bin", "glslc.exe"));
  }
  const sdkRoot = "C:\\VulkanSDK";
  for (const version of (await directoryNames(sdkRoot)).sort(compareVersions).reverse()) {
    glslcCandidates.push(path.join(sdkRoot, version, "Bin", "glslc.exe"));
  }
  const pathGlslc = findOnPath("glslc.exe", env);
  if (pathGlslc) {
    glslcCandidates.push(pathGlslc);
  }
  const glslc = glslcCandidates.find((candidate) => existsSync(candidate));
  const checks: Diagnostic[] = [];
  if (!glslc) {
    checks.push(check("optional.glslc", "Optional glslc for custom stamps", "warning", "glslc.exe not found; custom stamp compilation was not tested"));
  } else {
    const result = await runner(glslc, ["--version"]);
    checks.push(check(
      "optional.glslc",
      "Optional glslc for custom stamps",
      result.exitCode === 0 ? "ready" : "unverified",
      result.exitCode === 0 ? `${glslc}: ${outputText(result)}` : `${glslc}: ${commandFailure(result)}`,
    ));
  }

  const dxcompilerCandidates = [
    path.join(stagedBin, "dxcompiler.dll"),
    path.join(env.SystemRoot ?? "C:\\Windows", "System32", "dxcompiler.dll"),
  ];
  const pathDxcompiler = findOnPath("dxcompiler.dll", env);
  if (pathDxcompiler) {
    dxcompilerCandidates.push(pathDxcompiler);
  }
  const dxcompiler = dxcompilerCandidates.find((candidate) => existsSync(candidate));
  checks.push(check(
    "optional.dxcompiler",
    "Optional DXC shader compiler library",
    dxcompiler ? "ready" : "warning",
    dxcompiler
      ? `${dxcompiler}; presence only, D3D12 backend support was not tested`
      : "dxcompiler.dll not found beside staged tools, in System32, or on PATH; D3D12 backend support was not tested",
  ));
  return checks;
}

interface WindowsInventory {
  readonly gpus?: unknown;
  readonly gpuError?: unknown;
  readonly disks?: unknown;
  readonly diskError?: unknown;
}

function inventoryRecords(value: unknown): Record<string, unknown>[] {
  const values = Array.isArray(value) ? value : value && typeof value === "object" ? [value] : [];
  return values.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object");
}

function gibibytes(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

function driveName(targetPath: string): string {
  return path.parse(targetPath).root.replace(/[\\/]+$/, "").toUpperCase();
}

function diskCheck(
  id: string,
  title: string,
  targetPath: string,
  disks: readonly Record<string, unknown>[],
): Diagnostic {
  const drive = driveName(targetPath);
  const disk = disks.find((entry) => String(entry.DeviceID ?? "").toUpperCase() === drive);
  const free = Number(disk?.FreeSpace);
  const size = Number(disk?.Size);
  if (!disk || !Number.isFinite(free) || !Number.isFinite(size) || size <= 0) {
    return check(id, title, "unverified", `No fixed-disk data for ${drive || targetPath}`);
  }
  const low = free < LOW_DISK_BYTES || free / size < LOW_DISK_RATIO;
  return check(
    id,
    title,
    low ? "warning" : "ready",
    `${drive} ${gibibytes(free)} free of ${gibibytes(size)} (${(free / size * 100).toFixed(1)}% free)`,
    ...(low ? [`Low free space threshold: less than ${gibibytes(LOW_DISK_BYTES)} or ${LOW_DISK_RATIO * 100}%`] : []),
  );
}

async function windowsInventoryChecks(
  config: DoctorConfig,
  env: OperatorEnvironment,
  runner: CommandRunner,
  platform: NodeJS.Platform,
): Promise<Diagnostic[]> {
  if (platform !== "win32") {
    return [
      check("gpu.inventory", "GPU name and driver", "unverified", "Windows inventory is only available on Windows; render support was not tested"),
      check("disk.workspace", "Workspace disk free space", "unverified", config.workspaceRoot),
      check("disk.system", "System disk free space", "unverified", "Windows inventory is only available on Windows"),
    ];
  }
  const result = await runner("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_INVENTORY_SCRIPT], INVENTORY_TIMEOUT_MS);
  if (result.exitCode !== 0) {
    return [
      check("gpu.inventory", "GPU name and driver", "unverified", commandFailure(result)),
      check("disk.workspace", "Workspace disk free space", "unverified", commandFailure(result)),
      check("disk.system", "System disk free space", "unverified", commandFailure(result)),
    ];
  }
  let inventory: WindowsInventory;
  try {
    inventory = JSON.parse(result.stdout) as WindowsInventory;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [
      check("gpu.inventory", "GPU name and driver", "unverified", `Invalid PowerShell inventory JSON: ${message}`),
      check("disk.workspace", "Workspace disk free space", "unverified", "Invalid PowerShell inventory JSON"),
      check("disk.system", "System disk free space", "unverified", "Invalid PowerShell inventory JSON"),
    ];
  }
  const gpus = inventoryRecords(inventory.gpus);
  const gpuEvidence = gpus.map((gpu) => `${String(gpu.Name ?? "unknown")}; driver ${String(gpu.DriverVersion ?? "unknown")}`);
  const gpu = check(
    "gpu.inventory",
    "GPU name and driver",
    gpus.length ? "ready" : inventory.gpuError ? "unverified" : "warning",
    ...(gpuEvidence.length ? gpuEvidence : [String(inventory.gpuError ?? "Windows reported no video controllers")]),
    "Inventory only; Vulkan, D3D12, and render support were not tested",
  );
  const disks = inventoryRecords(inventory.disks);
  if (inventory.diskError) {
    return [
      gpu,
      check("disk.workspace", "Workspace disk free space", "unverified", String(inventory.diskError)),
      check("disk.system", "System disk free space", "unverified", String(inventory.diskError)),
    ];
  }
  return [
    gpu,
    diskCheck("disk.workspace", "Workspace disk free space", config.workspaceRoot, disks),
    diskCheck("disk.system", "System disk free space", env.SystemRoot ?? "C:\\Windows", disks),
  ];
}

function hostCheck(platform: NodeJS.Platform, arch: string): Diagnostic {
  const processors = os.cpus();
  const evidence = [
    `OS: ${os.version()} (${os.release()})`,
    `Architecture: ${arch}; CPU: ${processors[0]?.model ?? "unknown"}; logical CPUs: ${processors.length}`,
    `Memory: ${gibibytes(os.totalmem())} total; ${gibibytes(os.freemem())} currently free`,
  ];
  return check(
    "host",
    "Windows OS, CPU, and memory",
    platform === "win32" && arch === "x64" ? "ready" : "warning",
    ...evidence,
    ...(platform !== "win32" || arch !== "x64" ? ["The staged dependency layout checked here targets Windows x64"] : []),
  );
}

export async function collectDiagnostics(
  config: DoctorConfig,
  options: DiagnosticOptions = {},
): Promise<DiagnosticReport> {
  const env = options.env ?? process.env;
  const execute = options.runner ?? runProcess;
  const runner: CommandRunner = (executable, args, timeoutMs = COMMAND_TIMEOUT_MS) => execute(executable, args, timeoutMs);
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const checks: Diagnostic[] = [];

  checks.push(hostCheck(platform, arch));
  checks.push(...await repositoryChecks(config));
  checks.push(...await sourceChecks(config));
  checks.push(...await gitChecks(config, env, runner));
  checks.push(await packageChecks(config));
  checks.push(...await bloodChecks(config, runner));
  checks.push(...await clangChecks(config, env, runner));
  checks.push(await msvcCheck(env, runner));
  checks.push(await windowsSdkCheck(env));
  checks.push(await stagedFfmpegFilesCheck(config));
  for (const executable of ["ffmpeg.exe", "ffprobe.exe"] as const) {
    checks.push(await ffmpegCommandCheck(config, env, runner, executable, true));
    checks.push(await ffmpegCommandCheck(config, env, runner, executable, false));
  }
  checks.push(...await stagedNativeChecks(config));
  checks.push(...await optionalShaderChecks(config, env, runner));
  checks.push(...await windowsInventoryChecks(config, env, runner, platform));

  const summary: Record<DiagnosticStatus, number> = {
    ready: 0,
    missing: 0,
    warning: 0,
    unverified: 0,
  };
  for (const diagnostic of checks) {
    summary[diagnostic.status] += 1;
  }
  return {
    generatedAt: (options.now ?? (() => new Date()))().toISOString(),
    engineRoot: config.engineRoot,
    workspaceRoot: config.workspaceRoot,
    bloodCc: config.bloodCc,
    bloodCcSource: config.bloodCcSource,
    checks,
    summary,
    scope: "File, version, and inventory diagnostics only; no build, render, encoder, or GPU backend support was tested.",
  };
}

export function formatReport(report: DiagnosticReport): string {
  const lines = [
    "Bloodshot M1 diagnostic",
    `Engine: ${report.engineRoot}`,
    `Workspace: ${report.workspaceRoot}`,
    `BLOOD_CC: ${report.bloodCc} (${report.bloodCcSource})`,
    `Generated: ${report.generatedAt}`,
    `Summary: ${report.summary.ready} ready, ${report.summary.missing} missing, ${report.summary.warning} warnings, ${report.summary.unverified} unverified`,
  ];
  for (const status of diagnosticStatuses) {
    lines.push("", status === "warning" ? "WARNINGS" : status.toUpperCase());
    const matching = report.checks.filter((diagnostic) => diagnostic.status === status);
    if (matching.length === 0) {
      lines.push("- none");
      continue;
    }
    for (const diagnostic of matching) {
      lines.push(`- [${diagnostic.id}] ${diagnostic.title}`);
      for (const evidence of diagnostic.evidence) {
        lines.push(`  ${evidence}`);
      }
    }
  }
  lines.push("", report.scope);
  return lines.join("\n");
}
