# Windows setup and troubleshooting

## Directory layout

Use a dedicated parent directory so the package and its runtime data remain siblings.

```text
E:\BloodShot\
  bloodshot-mcp\       This package
  engine\              Dedicated pinned engine
  workspace\           Projects and supplied assets
    inbox\
    projects\
  cache\
    temp\
    npm\
    blood\
  tools\
    llvm\
      bin\clang.exe
```

Do not point the installer at a primary development checkout. `-InstallEngine` refuses every existing engine path.

## Prerequisites

Package installation and tests need only Node.js 22.16 or newer in the Node.js 22 series, npm, and Git for Windows. Follow the [engine-free quick start](../README.md#quick-start) before adding native prerequisites.

Native engine operations require all of these items.

- Windows x64 and PowerShell.
- Git for Windows and Git Bash. Discovery and asynchronous jobs locate Git Bash through Git on `PATH` or standard Git installations.
- LLVM 19 or newer with Clang, `lld-link`, `llvm-ar`, `llvm-dlltool`, and x86_64 compiler-rt builtins.
- A separate MSVC x64 C++ toolset with headers and libraries.
- A Windows 10/11 SDK with UCRT, UM, and shared headers plus x64 UCRT and UM libraries.
- The dedicated pinned Bloodshot engine and its staged dependencies.

Setup can use an existing `BLOOD_CC`, then `E:\BloodShot\tools\llvm\bin\clang.exe`. Server discovery also checks standard LLVM and Visual Studio Clang locations, then `PATH`. Setup does not install LLVM, MSVC, or the Windows SDK.

Official references include [Bloodshot](https://github.com/anomalyco/bloodshot), the [pinned upstream setup guide](https://github.com/anomalyco/bloodshot/blob/439d6419788dd38d121fed7fe892aa8db1f43a65/docs/setup.md), [LLVM releases](https://releases.llvm.org/), and the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk).

## Package and engine setup

From `E:\BloodShot\bloodshot-mcp` in PowerShell, run the package setup without an engine install.

```powershell
powershell.exe -NoProfile -File .\scripts\setup-windows.ps1
```

The script creates the selected workspace, its inbox, and the sibling cache directories without clearing them. It sets process-local cache, engine, workspace, and low-memory job values. It then runs these commands with exit-code checks.

```text
npm.cmd ci --ignore-scripts
npm.cmd run build
npm.cmd run doctor
```

The script does not install global packages, change persistent environment settings, or download an engine without `-InstallEngine`. npm can still download package dependencies. Doctor returns a failing exit when required native diagnostics are missing, including on a fresh machine without an engine. Read the report and install the missing prerequisites rather than ignoring the exit.

For a fresh dedicated engine, use the explicit engine option.

```powershell
powershell.exe -NoProfile -File .\scripts\setup-windows.ps1 -InstallEngine
```

This option clones `https://github.com/anomalyco/bloodshot.git` with `core.autocrlf=false`, checks out detached commit `439d6419788dd38d121fed7fe892aa8db1f43a65`, verifies that revision, and invokes the pinned upstream `scripts/windows-setup.ps1`. Upstream setup downloads and hash-verifies its staged dependencies.

Setup then warms API discovery with this catalog query.

```powershell
scripts/bloodshot.cmd catalog "Scene3D.diffuser" --limit 3 --json
```

`Scene3D.diffuser` is a lighting API. The query does not fetch a model. A partial failed clone is not deleted or overwritten automatically. Inspect it and choose a fresh location or repair it manually.

Engine installation and catalog warm-up are setup costs. They can involve large downloads and substantial disk use. Later build and render jobs have separate durations based on the project and settings. Each project also receives a private runtime copy before its first native job. The [validation report](assessment.md) records timings for one host without presenting them as general performance guarantees.

## Existing engine without -InstallEngine

Run setup without the switch to reuse a prepared engine. Fully qualified `BLOODSHOT_ROOT` and `BLOODSHOT_WORKSPACE` overrides are supported; unset values default to the sibling `engine` and `workspace` paths. Setup installs and builds the package, creates the selected workspace and inbox, and runs diagnostics without cloning or modifying the engine or warming its catalog.

With `-InstallEngine`, setup always installs to a new sibling `engine` directory and ignores any `BLOODSHOT_ROOT` override for the installation. A fully qualified `BLOODSHOT_WORKSPACE` override is still honored.

Warm the catalog manually if `target\tool-catalog.exe` is absent or `bloodshot_catalog_search` reports `catalog_cold`.

```powershell
Set-Location E:\BloodShot\engine
.\scripts\bloodshot.cmd catalog "Scene3D.diffuser" --limit 3 --json
Set-Location E:\BloodShot\bloodshot-mcp
npm.cmd run doctor
```

This PowerShell example runs package setup and then starts a stdio server with fully qualified alternate paths.

```powershell
$env:BLOODSHOT_ROOT = "D:\BloodShotEngine"
$env:BLOODSHOT_WORKSPACE = "D:\BloodShotWorkspace"
$env:BLOOD_CC = "D:\LLVM\bin\clang.exe"
Set-Location E:\BloodShot\bloodshot-mcp
powershell.exe -NoProfile -File .\scripts\setup-windows.ps1
node dist/index.js
```

Engine and workspace directories must not overlap. Keep these values in the private client or service environment for future launches. The server's native job caches remain under the package's sibling `cache` directory.

For manual upstream engine commands, this package's documented cache settings are available for the current PowerShell process.

```powershell
$env:TEMP = "E:\BloodShot\cache\temp"
$env:TMP = "E:\BloodShot\cache\temp"
$env:npm_config_cache = "E:\BloodShot\cache\npm"
$env:BLOOD_CACHE_DIR = "E:\BloodShot\cache\blood"
$env:BLOOD_JOBS = "1"
$env:BLOOD_THREADS = "2"
```

Create cache directories before using custom paths. Low job and thread counts reduce commit-memory pressure. The server applies its sibling cache paths and these two low-memory values to native jobs itself.

## Codex stdio

Configure the client to launch Node over stdio with an absolute server path and the package working directory. The checked-in [config/codex.toml](../config/codex.toml) contains this example for the default layout.

```toml
[mcp_servers.bloodshot]
command = "node"
args = ["E:/BloodShot/bloodshot-mcp/dist/index.js"]
cwd = "E:/BloodShot/bloodshot-mcp"
env = { BLOODSHOT_ROOT = "E:/BloodShot/engine", BLOODSHOT_WORKSPACE = "E:/BloodShot/workspace", BLOOD_CC = "E:/BloodShot/tools/llvm/bin/clang.exe", BLOOD_CACHE_DIR = "E:/BloodShot/cache/blood", TEMP = "E:/BloodShot/cache/temp", TMP = "E:/BloodShot/cache/temp", BLOOD_JOBS = "1", BLOOD_THREADS = "2" }
```

Copy the example into the appropriate private Codex configuration and adjust paths for the installation. Follow the [Codex MCP configuration guide](https://developers.openai.com/codex/mcp). Restart the client after changes. Do not commit private environment values, HTTP tokens, or approval hashes.

The equivalent direct launch command is `node E:/BloodShot/bloodshot-mcp/dist/index.js`. Keep the session alive while jobs run.

## Source approval environment

Review handwritten native source before execution. Add its exact project SHA-256 to the comma-separated `BLOODSHOT_TRUSTED_SHA256` value in the private server process environment, then restart the server. No MCP argument can grant this approval.

This approval is separate from `expectedSha256`, which guards film writes against stale revisions. It is also separate from user consent and `confirm: true`, which together authorize a final render. Exact bundled template output can run without an environment hash. Any source edit needs a new review.

## Optional loopback HTTP

Use stdio by default. HTTP is available for clients that require it and supports only `POST http://127.0.0.1:3000/mcp`.

Set `BLOODSHOT_HTTP_TOKEN` privately to a randomly generated value containing at least 32 non-whitespace characters, then start the server.

```powershell
node dist/index.js --http
```

Configure the client to send that value as an `Authorization: Bearer <token>` header. The listener binds only to `127.0.0.1` and checks the bearer token, Host, and Origin. Do not expose it through a public bind, proxy, or port forward. Keep the listener loopback-only when using the optional supported tunnel configuration below.

The token is a static shared credential, not a user identity or scoped authorization system. HTTP provides no TLS or OAuth server. Anyone who obtains the token and can reach the listener can invoke the same native tools. Keep it out of source, committed TOML, prompts, logs, and chat. Token authentication does not sandbox film source or replace exact SHA approval and final-render consent.

ChatGPT Web and tunnel connectivity remain unvalidated. No public endpoint is claimed; see the optional configuration below.

## Offline operation and paths

Initial Git and npm operations need network access when content is not cached. `-InstallEngine` also downloads the engine and large native dependencies. Once package dependencies, staged engine files, and the catalog are available locally, discovery and native jobs can run offline. A cold catalog and missing prerequisites still require setup. Users must supply models locally because catalog search only discovers APIs.

`BLOODSHOT_ROOT`, `BLOODSHOT_WORKSPACE`, and `BLOOD_CC` overrides must be fully qualified Windows paths. Asset tool paths are canonical workspace-relative paths with forward slashes and must stay under `inbox/` or `projects/<name>/assets/`. QA paths are project-relative under `previews/` or `renders/`. Render tool outputs are safe basenames rather than arbitrary paths.

## Optional Secure MCP Tunnel

The current official guide is <https://developers.openai.com/api/docs/guides/secure-mcp-tunnels>. It supports STDIO MCP servers directly. Set `CONTROL_PLANE_API_KEY` securely in the operator process. Never commit it or send it through an MCP prompt.

Set a PowerShell-friendly placeholder to the actual tunnel ID, then initialize the STDIO sample:

```powershell
$TunnelId = "YOUR_TUNNEL_ID"
tunnel-client init --sample sample_mcp_stdio_local --profile bloodshot --tunnel-id $TunnelId --mcp-command "node E:/BloodShot/bloodshot-mcp/dist/index.js"
tunnel-client doctor --profile bloodshot --explain
tunnel-client run --profile bloodshot
```

Keep authentication in the separate operator process and keep that process alive. In ChatGPT, open **Plugins / Add custom MCP server / Tunnel**, select the approved workspace, and configure its authentication and permissions. Do not create a public listener or broad workspace permission for convenience.

### HTTP endpoint through a tunnel

A supported `tunnel-client` can target the same-host HTTP listener with:

```text
--mcp-server-url http://127.0.0.1:3000/mcp
```

See the [tunnel-client onboarding guide](https://github.com/openai/tunnel-client/blob/master/docs/onboarding.md). Use this option only when the client supports forwarding the `Authorization` header, and configure that bearer privately. The static `BLOODSHOT_HTTP_TOKEN` is separate from `CONTROL_PLANE_API_KEY`; neither value belongs in prompts, source, or committed configuration. If bearer forwarding is unsupported, use the direct STDIO profile above.

This package implements bearer authentication only; it does **not** implement an OAuth server. No ChatGPT Web or tunnel connection has been validated here.

## Troubleshooting

### Doctor reports missing engine markers

Confirm `BLOODSHOT_ROOT` names the dedicated pinned engine. Check for `workspace.blood`, `scripts`, `src`, `pkg`, and `target\win`. Do not run `-InstallEngine` over an existing checkout.

### Clang or LLVM tools are missing

Install the complete LLVM 19+ distribution. Doctor requires the linker, binary utilities, and x86_64 compiler-rt builtins beside Clang or on `PATH`. Set `BLOOD_CC` to an absolute `clang.exe` path and restart the client. MSVC and the Windows SDK remain separate requirements.

### Native staged files are missing

Inspect the upstream setup failure in the dedicated engine. Do not copy arbitrary DLLs from another machine. Upstream setup owns its dependency staging and download verification.

### Optional shader tools are absent

Missing `glslc` or `dxcompiler` does not establish a basic CPU tracing failure. Custom stamps and D3D12 backend validation remain limited or unverified.

### Disk space or commit memory is low

Free space on workspace and system drives. Reduce dimensions, spp, and frame counts. Keep `BLOOD_JOBS=1` and `BLOOD_THREADS=2`. Low system-drive space can affect downloads and caches even when another drive has space.

### Source approval is rejected

Read the actual project SHA-256 in the error and review that exact source. Add it privately to `BLOODSHOT_TRUSTED_SHA256` and restart the server. A hash for older source does not approve a later edit.

### A film write reports a revision mismatch

Inspect the film again, reapply the intended change to the current source, and use its new `expectedSha256`. Do not retry the old write blindly.

### A job appears stuck

Poll `bloodshot_job_status`. Another job may occupy the single queue slot. Keep the session alive. Request cancellation with `bloodshot_cancel_job` and confirm the final state. Jobs time out after 15 minutes.

### A GPU preview fails

Retry with `trace: "cpu"` and lower spp or dimensions. The recorded Intel UHD 730 environment lost the GPU device during a rotor preview under memory pressure. CPU tracing worked but took longer.

### The stdio server does not appear

Run `npm.cmd run build`, use the absolute `dist/index.js` path, and check Node.js on the client's `PATH`. Restart the client and inspect its logs without exposing tokens or approval values.

### HTTP returns an authentication error

Check the `--http` launch flag, loopback URL, POST method, and bearer token. Do not disable authentication or expose the listener to resolve a client configuration problem.

### The API catalog is cold

Run the manual warm-up command in the [existing engine section](#existing-engine-without--installengine). The query discovers a lighting API and does not supply models. Place source models in `workspace\inbox` for inspection and import.
