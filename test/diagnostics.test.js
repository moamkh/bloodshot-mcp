import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../dist/config.js";
import {
  collectDiagnostics,
  formatReport,
  parseClangVersion,
  runProcess,
} from "../dist/diagnostics.js";

const PACKAGES = [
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
];
const HEADERS = [
  "ui/ui_host_table.h",
  "ui/mac/shaders_msl.h",
  "ui/mac/ui_abi.h",
  "ui/mac/ui_types.h",
  "ui/linux/ui_linux.h",
  "ui/win/dwrite_c.h",
  "ui/win/ui_win.h",
];
const FFMPEG_HEADERS = [
  "libavcodec/avcodec.h",
  "libavformat/avformat.h",
  "libavutil/avutil.h",
  "libswscale/swscale.h",
  "libswresample/swresample.h",
  "libavfilter/avfilter.h",
  "libavdevice/avdevice.h",
];
const SHA = "f3fc22cb0beab5bef698feaf274a7d472deb61af";

async function file(root, relativeName, contents = "fixture") {
  const target = path.join(root, ...relativeName.split("/"));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, contents);
  return target;
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bloodshot-mcp-doctor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = path.join(root, "bloodshot-mcp");
  const engineRoot = path.join(root, "engine");
  const workspaceRoot = path.join(root, "workspace");
  const win = path.join(engineRoot, "target", "win");
  const stagedBin = path.join(win, "bin");
  const systemBin = path.join(root, "system-bin");
  const gitBin = path.join(root, "git", "bin");
  const llvmBin = path.join(root, "llvm", "bin");
  const builtins = path.join(root, "llvm", "lib", "clang_rt.builtins-x86_64.lib");
  const vsRoot = path.join(root, "visual-studio");
  const msvc = path.join(vsRoot, "VC", "Tools", "MSVC", "14.44.0");
  const sdk = path.join(root, "sdk");

  await mkdir(packageRoot, { recursive: true });
  await mkdir(path.join(engineRoot, ".git"), { recursive: true });
  await file(engineRoot, "README.md", "> **Bloodshot is early (`0.1.0`) and will change.**\n");
  await file(engineRoot, "scripts/BLOOD_SHA", `${SHA}\n`);
  await file(engineRoot, "scripts/windows-setup.ps1");
  await file(engineRoot, "workspace.blood", `Workspace { members: [${PACKAGES.map((member) => `\n  "pkg/${member}",`).join("")}\n] }\n`);
  for (const member of PACKAGES) {
    await file(engineRoot, `pkg/${member}/package.blood`);
  }
  for (const header of HEADERS) {
    await file(engineRoot, `pkg/${header}`);
  }
  for (const relativeName of ["bin/blood.exe", "std-store/sysroot.k2", "env.sh"]) {
    await file(win, relativeName);
  }
  for (const header of FFMPEG_HEADERS) {
    await file(win, `include/${header}`);
  }
  for (const library of ["avcodec.lib", "avformat.lib", "avutil.lib", "avfilter.lib", "avdevice.lib", "swscale.lib", "swresample.lib"]) {
    await file(win, `lib/${library}`);
  }
  for (const prefix of ["avcodec", "avformat", "avutil", "avfilter", "avdevice", "swscale", "swresample"]) {
    await file(win, `bin/${prefix}-62.dll`);
  }
  for (const executable of ["ffmpeg.exe", "ffprobe.exe"]) {
    await file(stagedBin, executable);
    await file(systemBin, executable);
  }
  for (const relativeName of [
    "include/webgpu/webgpu.h",
    "include/webgpu/wgpu.h",
    "lib/wgpu_native.lib",
    "bin/wgpu_native.dll",
    "include/zlib.h",
    "include/zconf.h",
    "lib/zlib.lib",
    "bin/dxcompiler.dll",
  ]) {
    await file(win, relativeName);
  }
  await file(gitBin, "git.exe");
  await file(gitBin, "bash.exe");
  await file(systemBin, "glslc.exe");
  const clang = await file(llvmBin, "clang.exe");
  for (const tool of ["lld-link.exe", "llvm-ar.exe", "llvm-dlltool.exe"]) {
    await file(llvmBin, tool);
  }
  await file(root, "llvm/lib/clang_rt.builtins-x86_64.lib");
  for (const directory of ["include", "lib/x64"]) {
    await mkdir(path.join(msvc, ...directory.split("/")), { recursive: true });
  }
  await file(msvc, "bin/Hostx64/x64/cl.exe");
  for (const directory of ["Include/10.0.22621.0/ucrt", "Include/10.0.22621.0/um", "Include/10.0.22621.0/shared", "Lib/10.0.22621.0/ucrt/x64", "Lib/10.0.22621.0/um/x64"]) {
    await mkdir(path.join(sdk, ...directory.split("/")), { recursive: true });
  }

  const env = {
    PATH: [stagedBin, gitBin, systemBin].join(path.delimiter),
    BLOODSHOT_ROOT: engineRoot,
    BLOODSHOT_WORKSPACE: workspaceRoot,
    BLOOD_CC: clang,
    VCToolsInstallDir: msvc,
    WindowsSdkDir: sdk,
    WindowsSDKVersion: "10.0.22621.0\\",
    ProgramFiles: path.join(root, "Program Files"),
    "ProgramFiles(x86)": path.join(root, "Program Files (x86)"),
    SystemRoot: path.join(root, "Windows"),
  };
  return { root, packageRoot, engineRoot, workspaceRoot, stagedBin, builtins, vsRoot, env };
}

function successfulRunner(fixtureData, options = {}) {
  const calls = [];
  const runner = async (executable, args, timeoutMs) => {
    calls.push({ executable, args: [...args], timeoutMs });
    const name = path.basename(executable).toLowerCase();
    const succeed = (stdout = "") => ({ exitCode: 0, stdout, stderr: "", timedOut: false });
    if (name === "git.exe" && args[0] === "--version") return succeed("git version 2.52.0.windows.1\n");
    if (name === "bash.exe") return succeed("GNU bash, version 5.2.37(1)-release\n");
    if (name === "git.exe" && args.at(-1) === "HEAD") return succeed(`${SHA}\n`);
    if (name === "blood.exe") return succeed("blood 0.0.23\n");
    if (name === "clang.exe" && args[0] === "--version") return succeed("clang version 19.1.7\nTarget: x86_64-pc-windows-msvc\n");
    if (name === "clang.exe") return succeed(`${fixtureData.builtins}\n`);
    if (name === "ffmpeg.exe" || name === "ffprobe.exe") {
      const staged = path.dirname(executable).toLowerCase() === fixtureData.stagedBin.toLowerCase();
      return succeed(`${name.slice(0, -4)} version ${staged ? "n8.1.3-staged" : "7.1-system"}\n`);
    }
    if (name === "glslc.exe") return succeed("shaderc v2025.1\n");
    if (name === "vswhere.exe") return succeed(`${fixtureData.vsRoot}\n`);
    if (name === "powershell.exe") {
      const free = options.lowDisk ? 1024 ** 3 : 50 * 1024 ** 3;
      return succeed(JSON.stringify({
        gpus: [{ Name: "Fixture GPU", DriverVersion: "32.0.0.1" }],
        disks: [{ DeviceID: path.parse(fixtureData.root).root.slice(0, 2), FreeSpace: free, Size: 100 * 1024 ** 3 }],
      }));
    }
    return { exitCode: 1, stdout: "", stderr: `Unexpected command: ${executable}`, timedOut: false };
  };
  return { calls, runner };
}

test("complete Windows fixture reports distinct staged/system evidence without missing checks", async (t) => {
  const data = await fixture(t);
  const { calls, runner } = successfulRunner(data);
  const report = await collectDiagnostics(loadConfig(data.env, data.packageRoot), {
    env: data.env,
    runner,
    platform: "win32",
    arch: "x64",
    now: () => new Date("2026-01-02T03:04:05.000Z"),
  });
  assert.deepEqual(
    report.summary,
    { ready: report.checks.length, missing: 0, warning: 0, unverified: 0 },
    JSON.stringify(report.checks.filter((item) => item.status !== "ready"), null, 2),
  );
  assert.equal(report.generatedAt, "2026-01-02T03:04:05.000Z");
  assert.equal(report.checks.find((item) => item.id === "repository.revision").evidence[0], SHA);
  assert.match(report.checks.find((item) => item.id === "packages").evidence[0], /15\/15.*pkg\/abi/);
  assert.match(report.checks.find((item) => item.id === "ffmpeg.staged").evidence[0], /8\.1\.3-staged/);
  assert.match(report.checks.find((item) => item.id === "ffmpeg.system").evidence[0], /7\.1-system/);
  assert.match(report.checks.find((item) => item.id === "ffprobe.staged").evidence[0], /8\.1\.3-staged/);
  assert.match(report.checks.find((item) => item.id === "ffprobe.system").evidence[0], /7\.1-system/);
  assert.match(report.scope, /no build, render, encoder, or GPU backend support was tested/i);
  assert.ok(calls.some((call) => call.args.includes("--print-libgcc-file-name")));
  assert.ok(calls.every((call) => call.timeoutMs > 0));
});

test("vswhere and installed SDK version scanning discover complete toolsets", async (t) => {
  const data = await fixture(t);
  const env = { ...data.env };
  delete env.VCToolsInstallDir;
  delete env.WindowsSDKVersion;
  await file(env["ProgramFiles(x86)"], "Microsoft Visual Studio/Installer/vswhere.exe");
  const { calls, runner } = successfulRunner(data);
  const report = await collectDiagnostics(loadConfig(env, data.packageRoot), {
    env,
    runner,
    platform: "win32",
    arch: "x64",
  });
  assert.equal(report.checks.find((item) => item.id === "msvc").status, "ready");
  assert.match(report.checks.find((item) => item.id === "msvc").evidence.join(" "), /vswhere/);
  assert.equal(report.checks.find((item) => item.id === "windows-sdk").status, "ready");
  assert.match(report.checks.find((item) => item.id === "windows-sdk").evidence.join(" "), /10\.0\.22621\.0/);
  assert.ok(calls.some((call) => path.basename(call.executable).toLowerCase() === "vswhere.exe"
    && call.args.includes("Microsoft.VisualStudio.Component.VC.Tools.x86.x64")));
});

test("all seven staged FFmpeg import libraries are required", async (t) => {
  const data = await fixture(t);
  await rm(path.join(data.engineRoot, "target", "win", "lib", "avfilter.lib"));
  const { runner } = successfulRunner(data);
  const report = await collectDiagnostics(loadConfig(data.env, data.packageRoot), {
    env: data.env,
    runner,
    platform: "win32",
    arch: "x64",
  });
  const ffmpeg = report.checks.find((item) => item.id === "ffmpeg.staged-files");
  assert.equal(ffmpeg.status, "missing");
  assert.match(ffmpeg.evidence.join(" "), /avfilter\.lib/);
});

test("low free disk space produces warnings rather than ready evidence", async (t) => {
  const data = await fixture(t);
  const { runner } = successfulRunner(data, { lowDisk: true });
  const report = await collectDiagnostics(loadConfig(data.env, data.packageRoot), {
    env: data.env,
    runner,
    platform: "win32",
    arch: "x64",
  });
  for (const id of ["disk.workspace", "disk.system"]) {
    const diagnostic = report.checks.find((item) => item.id === id);
    assert.equal(diagnostic.status, "warning");
    assert.match(diagnostic.evidence.join(" "), /Low free space threshold/);
  }
});

test("empty fixture separates ready, missing, warnings, and unverified", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bloodshot-mcp-empty-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = {
    PATH: "",
    BLOODSHOT_ROOT: path.join(root, "absent-engine"),
    BLOODSHOT_WORKSPACE: path.join(root, "workspace"),
    BLOOD_CC: path.join(root, "absent-clang.exe"),
    ProgramFiles: path.join(root, "Program Files"),
    "ProgramFiles(x86)": path.join(root, "Program Files (x86)"),
    SystemRoot: path.join(root, "Windows"),
  };
  const runner = async () => ({ exitCode: 1, stdout: "", stderr: "unavailable", timedOut: false });
  const report = await collectDiagnostics(loadConfig(env, root), {
    env,
    runner,
    platform: "win32",
    arch: "x64",
  });
  assert.ok(report.summary.ready > 0);
  assert.ok(report.summary.missing > 0);
  assert.ok(report.summary.warning > 0);
  assert.ok(report.summary.unverified > 0);
  const formatted = formatReport(report);
  for (const section of ["READY", "MISSING", "WARNINGS", "UNVERIFIED"]) {
    assert.match(formatted, new RegExp(`\\n${section}\\n`));
  }
  assert.match(formatted, /Summary: \d+ ready, \d+ missing, \d+ warnings, \d+ unverified/);
});

test("clang version parser requires a real version and compares the major", () => {
  assert.deepEqual(parseClangVersion("clang version 19.1.7\n"), { major: 19, version: "19.1.7" });
  assert.deepEqual(parseClangVersion("Apple clang version 20.0.0"), { major: 20, version: "20.0.0" });
  assert.equal(parseClangVersion("not a compiler"), undefined);
});

test("process runner captures output without a shell", async () => {
  const result = await runProcess(process.execPath, ["-e", "console.log('stdout'); console.error('stderr')"]);
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.match(result.stdout, /stdout/);
  assert.match(result.stderr, /stderr/);
});

test("process runner enforces timeouts", async () => {
  const result = await runProcess(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], 50);
  assert.equal(result.timedOut, true);
  assert.notEqual(result.exitCode, 0);
});

test("process runner caps captured output", async () => {
  const result = await runProcess(process.execPath, ["-e", "process.stdout.write('x'.repeat(70000))"]);
  assert.notEqual(result.exitCode, 0);
  assert.match(result.error, /maxBuffer/);
  assert.ok(result.stdout.length <= 65536);
});
