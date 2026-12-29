import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const setupScript = fileURLToPath(new URL("../scripts/setup-windows.ps1", import.meta.url));

function resolveSetupPaths(cases) {
  const harness = String.raw`
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile(
    $env:BLOODSHOT_SETUP_TEST_SCRIPT,
    [ref]$tokens,
    [ref]$parseErrors
)
if ($parseErrors.Count -ne 0) {
    throw ($parseErrors | ForEach-Object Message | Out-String)
}
$definitions = $ast.FindAll({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
        $node.Name -in @("Resolve-SetupPath", "Resolve-SetupPaths")
}, $true)
if ($definitions.Count -ne 2) {
    throw "Could not isolate the setup path resolver functions."
}
foreach ($definition in $definitions) {
    . ([scriptblock]::Create($definition.Extent.Text))
}
$cases = $env:BLOODSHOT_SETUP_TEST_CASES | ConvertFrom-Json
$results = foreach ($case in $cases) {
    try {
        $paths = Resolve-SetupPaths -DefaultEngineRoot "C:\BloodShot\engine" -DefaultWorkspaceRoot "C:\BloodShot\workspace" -EngineOverride $case.engineOverride -WorkspaceOverride $case.workspaceOverride -InstallEngine:([bool]$case.installEngine)
        [pscustomobject]@{
            name = $case.name
            engine = $paths.EngineRoot
            workspace = $paths.WorkspaceRoot
            error = $null
        }
    }
    catch {
        [pscustomobject]@{
            name = $case.name
            engine = $null
            workspace = $null
            error = $_.Exception.Message
        }
    }
}
ConvertTo-Json -Compress -InputObject @($results)
`;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", harness], {
    encoding: "utf8",
    env: {
      ...process.env,
      BLOODSHOT_SETUP_TEST_SCRIPT: setupScript,
      BLOODSHOT_SETUP_TEST_CASES: JSON.stringify(cases),
    },
    windowsHide: true,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

test("setup parses and resolves reusable paths without running setup or engine commands", () => {
  const results = resolveSetupPaths([
    {
      name: "reuse",
      engineOverride: "D:\\Reusable\\engine",
      workspaceOverride: "D:\\Reusable\\workspace",
      installEngine: false,
    },
    { name: "defaults", engineOverride: null, workspaceOverride: "  ", installEngine: false },
    {
      name: "relative engine",
      engineOverride: "relative\\engine",
      workspaceOverride: null,
      installEngine: false,
    },
    {
      name: "relative workspace",
      engineOverride: null,
      workspaceOverride: "relative\\workspace",
      installEngine: false,
    },
    {
      name: "drive-relative engine",
      engineOverride: "C:engine",
      workspaceOverride: null,
      installEngine: false,
    },
    {
      name: "drive-less rooted workspace",
      engineOverride: null,
      workspaceOverride: "\\workspace",
      installEngine: false,
    },
    {
      name: "drive slash and UNC",
      engineOverride: "D:/Reusable/engine",
      workspaceOverride: "\\\\server\\share\\workspace",
      installEngine: false,
    },
    {
      name: "explicit install",
      engineOverride: "D:\\External\\engine",
      workspaceOverride: "D:\\Reusable\\workspace",
      installEngine: true,
    },
  ]);

  assert.deepEqual(results, [
    {
      name: "reuse",
      engine: "D:\\Reusable\\engine",
      workspace: "D:\\Reusable\\workspace",
      error: null,
    },
    {
      name: "defaults",
      engine: "C:\\BloodShot\\engine",
      workspace: "C:\\BloodShot\\workspace",
      error: null,
    },
    {
      name: "relative engine",
      engine: null,
      workspace: null,
      error: "BLOODSHOT_ROOT must be an absolute path; received 'relative\\engine'.",
    },
    {
      name: "relative workspace",
      engine: null,
      workspace: null,
      error: "BLOODSHOT_WORKSPACE must be an absolute path; received 'relative\\workspace'.",
    },
    {
      name: "drive-relative engine",
      engine: null,
      workspace: null,
      error: "BLOODSHOT_ROOT must be an absolute path; received 'C:engine'.",
    },
    {
      name: "drive-less rooted workspace",
      engine: null,
      workspace: null,
      error: "BLOODSHOT_WORKSPACE must be an absolute path; received '\\workspace'.",
    },
    {
      name: "drive slash and UNC",
      engine: "D:\\Reusable\\engine",
      workspace: "\\\\server\\share\\workspace",
      error: null,
    },
    {
      name: "explicit install",
      engine: "C:\\BloodShot\\engine",
      workspace: "D:\\Reusable\\workspace",
      error: null,
    },
  ]);
});
