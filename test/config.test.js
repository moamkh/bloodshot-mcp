import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { findOnPath, loadConfig, standardClangCandidates } from "../dist/config.js";

async function temporaryDirectory(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bloodshot-mcp-config-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("config defaults are absolute siblings of the package", async (t) => {
  const root = await temporaryDirectory(t);
  const packageRoot = path.join(root, "bloodshot-mcp");
  const config = loadConfig({ PATH: "" }, packageRoot);
  assert.equal(config.engineRoot, path.join(root, "engine"));
  assert.equal(config.workspaceRoot, path.resolve(packageRoot, "..", "workspace"));
  assert.equal(config.bloodCc, standardClangCandidates({})[0]);
  assert.equal(config.bloodCcSource, "standard");
  assert.ok(path.isAbsolute(config.engineRoot));
  assert.ok(path.isAbsolute(config.workspaceRoot));
  assert.ok(path.isAbsolute(config.bloodCc));
});

test("config prefers an existing staged clang, then operator overrides", async (t) => {
  const root = await temporaryDirectory(t);
  const packageRoot = path.join(root, "bloodshot-mcp");
  const engineRoot = path.join(root, "engine");
  const stagedClang = path.join(root, "tools", "llvm", "bin", "clang.exe");
  await mkdir(path.dirname(stagedClang), { recursive: true });
  await writeFile(stagedClang, "fixture");

  const staged = loadConfig({ PATH: "" }, packageRoot);
  assert.equal(staged.bloodCc, stagedClang);
  assert.equal(staged.bloodCcSource, "staged");

  const override = path.join(packageRoot, "operator", "clang.exe");
  const configured = loadConfig({
    PATH: "",
    BLOODSHOT_ROOT: engineRoot,
    BLOODSHOT_WORKSPACE: path.join(packageRoot, "workspace"),
    BLOOD_CC: override,
  }, packageRoot);
  assert.equal(configured.bloodCc, override);
  assert.equal(configured.bloodCcSource, "environment");
  assert.deepEqual(configured.clangCandidates, [override]);
});

test("config falls back to clang on PATH after staged and standard locations", async (t) => {
  const root = await temporaryDirectory(t);
  const pathBin = path.join(root, "path-bin");
  const clang = path.join(pathBin, "clang.exe");
  await mkdir(pathBin, { recursive: true });
  await writeFile(clang, "fixture");
  const config = loadConfig({
    PATH: pathBin,
    ProgramFiles: path.join(root, "Program Files"),
    "ProgramFiles(x86)": path.join(root, "Program Files (x86)"),
  }, path.join(root, "bloodshot-mcp"));
  assert.equal(config.bloodCc, clang);
  assert.equal(config.bloodCcSource, "path");
});

test("operator path variables reject relative values", () => {
  for (const name of ["BLOODSHOT_ROOT", "BLOODSHOT_WORKSPACE", "BLOOD_CC"]) {
    assert.throws(() => loadConfig({ [name]: "relative/path" }), new RegExp(`${name} must be an absolute path`));
  }
});

test("PATH lookup requires absolute entries and honors exclusions", async (t) => {
  const root = await temporaryDirectory(t);
  const included = path.join(root, "included");
  const excluded = path.join(root, "excluded");
  for (const directory of [included, excluded]) {
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "tool.exe"), "fixture");
  }
  const env = { PATH: ["relative", excluded, included].join(path.delimiter) };
  assert.equal(findOnPath("tool.exe", env, [excluded]), path.join(included, "tool.exe"));
  assert.equal(findOnPath("tool.exe", env, [excluded, included]), undefined);
});
