# Windows setup and troubleshooting

## Directory layout

The documented end-user layout is:

```text
E:\BloodShot\
  bloodshot-mcp\       This package
  engine\              Optional dedicated pinned engine
  workspace\           Projects and user-supplied inbox assets
    inbox\
  cache\
    temp\
    npm\
    blood\
  tools\
    llvm\
      bin\clang.exe
```

Do not point `BLOODSHOT_ROOT` at a primary development checkout that you expect the setup script to update. The engine installer refuses an existing engine path.

## Prerequisites

Install these separately:

- Node.js 22.16 or newer in the Node.js 22 series and npm.
- Git for Windows and PowerShell.
- LLVM 19 or newer with Clang, `lld-link`, `llvm-ar`, `llvm-dlltool`, and the x86_64 compiler-rt builtins library.
- MSVC x64 C++ build tools and a Windows 10/11 SDK with the required headers and libraries.

Either use an existing `E:\BloodShot\tools\llvm\bin\clang.exe` or configure another LLVM 19+ installation. The upstream engine setup stages pinned dependencies, including its Blood compiler and native libraries. Its downloads are hash-verified by the upstream script. This package does not replace that verification.

Official references:

- Bloodshot source: <https://github.com/anomalyco/bloodshot>
- Pinned upstream setup guide: <https://github.com/anomalyco/bloodshot/blob/439d6419788dd38d121fed7fe892aa8db1f43a65/docs/setup.md>
- LLVM releases and documentation: <https://llvm.org/> and <https://releases.llvm.org/>
- Model Context Protocol: <https://modelcontextprotocol.io/>
- MCP TypeScript SDK: <https://github.com/modelcontextprotocol/typescript-sdk>
- Codex MCP configuration: <https://developers.openai.com/codex/mcp>
- OpenAI Secure MCP Tunnels: <https://developers.openai.com/api/docs/guides/secure-mcp-tunnels>

## Package setup

From `E:\BloodShot\bloodshot-mcp`:

```powershell
powershell.exe -NoProfile -File .\scripts\setup-windows.ps1
```

The script performs these operations in order:

1. Creates the sibling workspace, `workspace\inbox`, and cache directories without clearing them.
2. Sets cache, engine, workspace, and low-memory job environment values for its own process.
3. Uses an existing private `BLOOD_CC`, or the sibling LLVM Clang when present. Otherwise diagnostics searches standard installations.
4. Runs `npm ci --ignore-scripts`, `npm run build`, and `npm run doctor`, checking each exact process exit code.

No global package, environment, or engine change is made. A fresh machine without an engine can still install and build the package, but doctor will report missing engine prerequisites and setup will return a failing exit. Install the missing prerequisites rather than hiding that result.

## Dedicated pinned engine

The following option downloads large dependencies:

```powershell
powershell.exe -NoProfile -File .\scripts\setup-windows.ps1 -InstallEngine
```

It creates a new sibling `engine` clone from `https://github.com/anomalyco/bloodshot.git`, with `core.autocrlf=false`, and checks out detached commit:

```text
439d6419788dd38d121fed7fe892aa8db1f43a65
```

If `engine` already exists, the script stops without modifying it. After verifying the checked-out commit, it invokes the upstream `scripts/windows-setup.ps1`. It then warms API discovery with exactly:

```powershell
scripts/bloodshot.cmd catalog "Scene3D.diffuser" --limit 3 --json
```

`Scene3D.diffuser` is a lighting method. The catalog discovers APIs and is not an asset store. This is the upstream `catalog` command, not `build tool-catalog`. Every native command exit is checked. A partial failed clone is not automatically deleted or overwritten. Inspect it and choose a fresh location or repair it manually.

## Environment

For a manual PowerShell server session:

```powershell
$env:BLOODSHOT_ROOT = "E:\BloodShot\engine"
$env:BLOODSHOT_WORKSPACE = "E:\BloodShot\workspace"
$env:BLOOD_CC = "E:\BloodShot\tools\llvm\bin\clang.exe"
$env:TEMP = "E:\BloodShot\cache\temp"
$env:TMP = "E:\BloodShot\cache\temp"
$env:npm_config_cache = "E:\BloodShot\cache\npm"
$env:BLOOD_CACHE_DIR = "E:\BloodShot\cache\blood"
$env:BLOOD_JOBS = "1"
$env:BLOOD_THREADS = "2"
```

Setup uses the same process-local values. `BLOOD_JOBS=1` and `BLOOD_THREADS=2` reduce commit-memory pressure. Configure persistent values through the private client or service environment, not in film source or a committed file.

## ChatGPT desktop: STDIO

In the desktop app, open **Settings / MCP servers / Add server**, choose **STDIO**, and enter:

```text
node E:/BloodShot/bloodshot-mcp/dist/index.js
```

Set the engine, workspace, LLVM, cache, and trusted-source variables in that server's private environment. Restart the app after changing configuration or approval hashes. Keep the session alive while asynchronous jobs run.

## Codex: STDIO

The official configuration guide is <https://developers.openai.com/codex/mcp>. `config/codex.toml` contains this package's STDIO example:

```toml
[mcp_servers.bloodshot]
command = "node"
args = ["E:/BloodShot/bloodshot-mcp/dist/index.js"]
cwd = "E:/BloodShot/bloodshot-mcp"
env = { BLOODSHOT_ROOT = "E:/BloodShot/engine", BLOODSHOT_WORKSPACE = "E:/BloodShot/workspace", BLOOD_CC = "E:/BloodShot/tools/llvm/bin/clang.exe", BLOOD_CACHE_DIR = "E:/BloodShot/cache/blood", TEMP = "E:/BloodShot/cache/temp", TMP = "E:/BloodShot/cache/temp", BLOOD_JOBS = "1", BLOOD_THREADS = "2" }
```

Copy it into the appropriate private Codex configuration and adjust paths to the actual installation. Do not commit private environment overrides.

## Optional local HTTP

STDIO is the default. Use HTTP only when a client requires it:

```powershell
node dist/index.js --http
```

The endpoint is:

```text
POST http://127.0.0.1:3000/mcp
```

HTTP requires `BLOODSHOT_HTTP_TOKEN` with a privately generated random value of at least 32 characters. Configure it privately in the server environment and provide it through the client's authenticated connection settings. Do not put it in source, committed TOML, prompts, or logs. Do not expose the listener on a public interface or bypass authentication.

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

Confirm `BLOODSHOT_ROOT` points to the dedicated pinned engine, not the package, workspace, or an unrelated checkout. Check that the clone completed and that `workspace.blood`, `scripts`, `src`, `pkg`, and `target\win` exist. Do not run the installer over an existing primary checkout.

### Clang, LLVM tools, or compiler-rt is missing

Install the complete LLVM 19+ distribution, not only `clang.exe`. Doctor needs linker and binary utilities plus x86_64 compiler-rt builtins. Set `BLOOD_CC` to the actual `clang.exe` and restart the client afterward. MSVC and the Windows SDK are separate prerequisites.

### Native staged files are missing

Rerun the upstream setup only in the dedicated engine and inspect its exact failing exit. Do not copy arbitrary DLLs from another machine. The upstream setup is responsible for hash-verified dependency downloads.

### Optional `glslc` or `dxcompiler` is absent

These optional diagnostics do not prove that basic CPU tracing failed. Custom stamps and D3D12 backend support remain limited or unverified. Install and diagnose those tools only when required.

### Disk space or commit memory is low

Free space on the workspace and system drives, reduce render size or spp, and use `BLOOD_JOBS=1` with `BLOOD_THREADS=2`. Low system C: space can affect downloads, caches, and rendering even when another drive has space.

### Source approval is rejected

Read the actual SHA-256 in the error. Review that exact native source. An operator must add the hash to `BLOODSHOT_TRUSTED_SHA256` in the server environment and restart the server. A hash for older source does not approve a later edit. No MCP argument can grant this approval.

### A film write reports a revision mismatch

Call `bloodshot_inspect_film` again and compare the current project source. Reapply the intended change to that revision and use its new `expectedSha256`. Do not retry blindly.

### A build or render appears stuck

Use `bloodshot_job_status` with its `jobId`. Only one asynchronous job runs at a time in a server, so another job may be ahead of it. Keep the client or tunnel session alive. Request cancellation with `bloodshot_cancel_job` and confirm the resulting status.

### STDIO server does not appear

Use the absolute `dist/index.js` path, run `npm run build`, check Node.js is on the client's PATH, and restart the client. Inspect client logs without exposing tokens or trusted environment values.

### HTTP returns an authentication error

Confirm the server was started with `--http`, the URL is `http://127.0.0.1:3000/mcp`, the method is POST, and the client has the privately configured token. Never fix this by disabling authentication or binding publicly.

### Tunnel doctor or connection fails

Run `tunnel-client doctor --profile bloodshot --explain` in the operator environment. Verify the tunnel ID, STDIO command, `CONTROL_PLANE_API_KEY`, and separate authentication process. Consult the official tunnel guide and do not guess additional flags.

### API catalog is empty

After pinned engine setup, warm discovery from the engine directory with `scripts/bloodshot.cmd catalog "Scene3D.diffuser" --limit 3 --json`. This discovers a lighting API. It does not supply models. Users place source models in `workspace\inbox` for inspection and import.
