[CmdletBinding()]
param(
    [switch]$InstallEngine
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$EngineUrl = "https://github.com/anomalyco/bloodshot.git"
$EngineCommit = "439d6419788dd38d121fed7fe892aa8db1f43a65"
$PackageRoot = [System.IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$BloodshotRoot = [System.IO.Path]::GetFullPath((Split-Path -Parent $PackageRoot))
$EngineRoot = Join-Path $BloodshotRoot "engine"
$WorkspaceRoot = Join-Path $BloodshotRoot "workspace"
$InboxRoot = Join-Path $WorkspaceRoot "inbox"
$CacheRoot = Join-Path $BloodshotRoot "cache"
$TempRoot = Join-Path $CacheRoot "temp"
$NpmCache = Join-Path $CacheRoot "npm"
$BloodCache = Join-Path $CacheRoot "blood"
$SiblingClang = Join-Path $BloodshotRoot "tools\llvm\bin\clang.exe"

function New-LocalDirectory {
    param([Parameter(Mandatory)][string]$Path)

    if (-not (Test-Path -LiteralPath $Path -PathType Container)) {
        [void](New-Item -ItemType Directory -Path $Path)
    }
}

function Invoke-Checked {
    param(
        [Parameter(Mandatory)][string]$FilePath,
        [Parameter(Mandatory)][string[]]$Arguments
    )

    & $FilePath @Arguments
    $ExitCode = $LASTEXITCODE
    if ($ExitCode -ne 0) {
        throw "$FilePath exited with code $ExitCode while running: $($Arguments -join ' ')"
    }
}

if (-not (Test-Path -LiteralPath (Join-Path $PackageRoot "package.json") -PathType Leaf)) {
    throw "Package root is invalid: $PackageRoot"
}

foreach ($Directory in @($WorkspaceRoot, $InboxRoot, $TempRoot, $NpmCache, $BloodCache)) {
    New-LocalDirectory -Path $Directory
}

$env:TEMP = $TempRoot
$env:TMP = $TempRoot
$env:npm_config_cache = $NpmCache
$env:BLOOD_CACHE_DIR = $BloodCache
$env:BLOOD_JOBS = "1"
$env:BLOOD_THREADS = "2"
$env:BLOODSHOT_ROOT = $EngineRoot
$env:BLOODSHOT_WORKSPACE = $WorkspaceRoot
if ([string]::IsNullOrWhiteSpace($env:BLOOD_CC) -and (Test-Path -LiteralPath $SiblingClang -PathType Leaf)) {
    $env:BLOOD_CC = $SiblingClang
}

if ($InstallEngine) {
    if (Test-Path -LiteralPath $EngineRoot) {
        throw "Refusing to modify an existing engine path: $EngineRoot. Choose a fresh dedicated sibling directory or use the existing engine without -InstallEngine."
    }

    Invoke-Checked -FilePath "git.exe" -Arguments @(
        "-c", "core.autocrlf=false", "clone", "--no-checkout", $EngineUrl, $EngineRoot
    )
    Invoke-Checked -FilePath "git.exe" -Arguments @(
        "-C", $EngineRoot, "config", "core.autocrlf", "false"
    )
    Invoke-Checked -FilePath "git.exe" -Arguments @(
        "-C", $EngineRoot, "checkout", "--detach", $EngineCommit
    )

    $ActualCommit = & "git.exe" -C $EngineRoot rev-parse HEAD
    if ($LASTEXITCODE -ne 0) {
        throw "git.exe rev-parse HEAD exited with code $LASTEXITCODE"
    }
    if (($ActualCommit | Out-String).Trim() -ne $EngineCommit) {
        throw "Engine revision mismatch after checkout. Expected $EngineCommit."
    }

    $UpstreamSetup = Join-Path $EngineRoot "scripts\windows-setup.ps1"
    if (-not (Test-Path -LiteralPath $UpstreamSetup -PathType Leaf)) {
        throw "Pinned engine setup script is missing: $UpstreamSetup"
    }
    Invoke-Checked -FilePath "powershell.exe" -Arguments @(
        "-NoProfile", "-File", $UpstreamSetup
    )

    $CatalogCommand = Join-Path $EngineRoot "scripts\bloodshot.cmd"
    if (-not (Test-Path -LiteralPath $CatalogCommand -PathType Leaf)) {
        throw "Pinned engine catalog command is missing: $CatalogCommand"
    }
    Push-Location $EngineRoot
    try {
        Invoke-Checked -FilePath $CatalogCommand -Arguments @(
            "catalog", "Scene3D.diffuser", "--limit", "3", "--json"
        )
    }
    finally {
        Pop-Location
    }
}

Push-Location $PackageRoot
try {
    Invoke-Checked -FilePath "npm.cmd" -Arguments @("ci", "--ignore-scripts")
    Invoke-Checked -FilePath "npm.cmd" -Arguments @("run", "build")
    Invoke-Checked -FilePath "npm.cmd" -Arguments @("run", "doctor")
}
finally {
    Pop-Location
}

Write-Host "Bloodshot MCP setup and diagnostics completed successfully."
Write-Host "Environment changes applied only to this setup process. Configure the MCP client with the documented paths."
