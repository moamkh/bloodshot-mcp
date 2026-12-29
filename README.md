# Bloodshot MCP

Bloodshot MCP is a local Windows bridge between an MCP client and a pinned Bloodshot engine. It provides project, asset, film, build, preview, render, and QA tools. The engine runs native code. It is not a sandbox.

## Prerequisites

- Windows x64.
- Node.js 22.16 or newer in the Node.js 22 series, with npm.
- Git for Windows and PowerShell.
- LLVM 19 or newer, including Clang, LLD, LLVM binary utilities, and x86_64 compiler-rt.
- A separate MSVC x64 toolset and Windows 10/11 SDK installation.
- A pinned Bloodshot engine for engine operations.

Install LLVM and the Microsoft build prerequisites separately. Setup can use an existing `E:\BloodShot\tools\llvm\bin\clang.exe`. It does not download LLVM.

## Setup

From the package directory:

```powershell
powershell.exe -NoProfile -File .\scripts\setup-windows.ps1
```

The default path is local to the package and its sibling directories. It runs:

```text
npm ci --ignore-scripts
npm run build
npm run doctor
```

It creates sibling `cache\temp`, `cache\npm`, `cache\blood`, `workspace`, and `workspace\inbox` directories. Environment variables apply only to the setup process. It does not install global packages or change global environment settings. `npm run doctor` returns a nonzero exit if required diagnostics are missing. Read its output rather than ignoring it.

To create a dedicated engine, use:

```powershell
powershell.exe -NoProfile -File .\scripts\setup-windows.ps1 -InstallEngine
```

This option clones `https://github.com/anomalyco/bloodshot.git` into a fresh sibling `engine` directory, checks out commit `439d6419788dd38d121fed7fe892aa8db1f43a65` with `core.autocrlf=false`, invokes the upstream Windows setup, and warms API discovery with up to three results for `Scene3D.diffuser`. That API is a lighting method, not a model. It refuses to use an existing engine path and never updates or repairs a primary checkout. The engine option downloads large dependencies. The default package setup does not invoke it.

See [Windows setup and troubleshooting](docs/windows.md) before installing the engine.

## Connect a client

For the ChatGPT desktop app, open **Settings / MCP servers / Add server**, choose **STDIO**, and configure:

```text
node E:/BloodShot/bloodshot-mcp/dist/index.js
```

Restart the desktop app after changing the server or its trusted-source environment. Codex users can copy `config/codex.toml` into their private client configuration and adjust paths. Do not put tokens or approval hashes in a committed configuration file.

Optional local HTTP and Secure MCP Tunnel instructions are in [docs/windows.md](docs/windows.md). Neither mode should be exposed publicly.

## Work with an agent

Start with read-only discovery:

> Check Bloodshot diagnostics, list the available films, and inspect the project before proposing changes. Preserve existing models and show me the current project source hash.

Catalog search discovers APIs. Users supply source models through `inbox/`. Importing a model copies it into project assets but does not add it to film source. Map imported mesh nodes by node ID and preserve their hierarchy, transforms, and materials.

A typical loop is inspect, make a small source change, build, verify, render preview frames, inspect the result, iterate, and run QA. Final rendering requires explicit user approval and `confirm: true`. Run final QA on the approved output. Only one asynchronous job runs at a time in a server, and the client session must remain alive while it runs.

[The agent guide](docs/agent-guide.md) contains the complete tool list, real API guidance, natural-language prompts, and limiting factors.

## Source approval

Exact bundled templates produced by the trusted project tool can run directly. Reviewed handwritten native source requires its exact SHA-256 in the operator-only `BLOODSHOT_TRUSTED_SHA256` environment variable. Multiple hashes are comma-separated. Set that variable privately in the server process environment and restart the server. Agents cannot supply it through MCP.

Each project stages its approved film in a private runtime copy. Native source still has the permissions of the local server process. Use only a trusted local environment.

## M1–M6 evidence and samples

The integrated suite exposes 15 tools. Native Windows acceptance covered the procedural rotor build, clean 216-frame verification, CPU preview and final render, full MP4 decode, and PNG/video QA. MCP Inspector 1.0.10 listed all 15 tools; independent SDK clients verified STDIO native cancellation, HTTP authentication/origin enforcement, and cross-request job continuity. See the [M1–M6 assessment](docs/assessment.md) for exact evidence and limits.

- [Precision sample film](examples/precision.blood)
- [f108 CPU preview, 8 spp](examples/precision.png)
- [9-second H264 silent MP4, CPU 12 spp](examples/precision.mp4)

Grain is visible at low spp. Vulkan worked on Celadon, but a rotor preview lost the GPU device under memory pressure; use `trace: "cpu"` on this hardware. No ChatGPT Web or tunnel connection is claimed.
