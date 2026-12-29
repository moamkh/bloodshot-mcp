# Bloodshot MCP

Bloodshot MCP is an unofficial, independent, Windows-first MCP server for [Bloodshot](https://github.com/anomalyco/bloodshot). Its 15 tools let an MCP client inspect environments, films, and glTF 2.0 assets, search the local engine API catalog, create and revise film projects, import models, build and verify native source, render previews and final videos, run QA, and manage asynchronous jobs.

The server runs locally and executes native engine code with the server user's permissions. It is not a sandbox.

<img src="examples/precision.png" alt="Exploded precision rotor and bearing assembly rendered by Bloodshot" width="640" height="360">

*Precision, frame f108 at 640×360, rendered with CPU tracing at 8 samples per pixel.*

[Example guide](examples/README.md) · [Film source](examples/precision.blood) · [Silent 9-second MP4](examples/precision.mp4) · [Validation report](docs/assessment.md)

## Quick start

The package build and test suite use local fixtures. They do not require a Bloodshot engine, LLVM, MSVC, or a Windows SDK. Use Node.js 22.16 or newer in the Node.js 22 series, npm, and Git for Windows.

From PowerShell, create a new parent directory and clone the package into it.

```powershell
New-Item -ItemType Directory -Path E:\BloodShot
Set-Location E:\BloodShot
git clone https://github.com/moamkh/bloodshot-mcp.git
Set-Location E:\BloodShot\bloodshot-mcp
npm.cmd ci --ignore-scripts
npm.cmd run build
npm.cmd test
```

Run these commands from the package root. `npm.cmd test` builds the package again before running the tests. On this engine-free path, `npm.cmd run doctor` is expected to report missing native prerequisites until an engine and toolchain are installed.

The sibling layout keeps the package, optional engine, projects, and caches together.

```text
E:\BloodShot\
  bloodshot-mcp\
  engine\
  workspace\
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

## Install the native engine

Native discovery, builds, verification, rendering, and QA need the additional Windows toolchain described in the [Windows guide](docs/windows.md). Git Bash, LLVM 19 or newer, an MSVC x64 C++ toolset, and a Windows 10/11 SDK are separate prerequisites.

After installing them, run this command from the package root in PowerShell.

```powershell
powershell.exe -NoProfile -File .\scripts\setup-windows.ps1 -InstallEngine
```

`-InstallEngine` always requires a fresh sibling `engine` path, even when `BLOODSHOT_ROOT` is set. It clones Bloodshot, checks out commit `439d6419788dd38d121fed7fe892aa8db1f43a65`, runs the pinned upstream setup, and warms the local API catalog. It refuses to modify an existing engine directory.

Engine setup downloads large dependencies and can take substantial time and disk space. That installation and catalog warm-up time is separate from later project build and render time. Rendering cost depends on dimensions, frame count, samples per pixel, scene complexity, and trace mode.

To reuse an existing engine, run setup without `-InstallEngine`. Setup honors fully qualified `BLOODSHOT_ROOT` and `BLOODSHOT_WORKSPACE` overrides, or uses the sibling paths when they are unset. It does not clone the engine or warm the catalog in this mode. See [existing engine setup](docs/windows.md#existing-engine-without--installengine).

## Try it

With the native engine configured and the package built, run this fresh-project tutorial from the package root:

```sh
node examples/preview.mjs ceramic
```

It builds once, performs two clean 48-frame verifications, renders the f23 lighting/material pair at 640×360 and 16 spp, and runs PNG QA. It does not start a final render.

| Gloss | Satin |
| --- | --- |
| [![Celadon gloss lighting preview](examples/ceramic-gloss.png)](examples/ceramic-gloss.png) | [![Celadon satin lighting preview](examples/ceramic-satin.png)](examples/ceramic-satin.png) |

*Both PNGs passed QA with zero warnings and were byte-identical across repeated tutorial runs. Measured on Windows 11 Pro x64 build 26300, Core i3-12100, 32 GB RAM, and Intel UHD Graphics 730 driver 32.0.101.7085; see the [example guide](examples/README.md) for the full toolchain.*

## Connect an MCP client

Configure a stdio server with this command and use the package directory as its working directory.

```text
node E:/BloodShot/bloodshot-mcp/dist/index.js
```

The default sibling paths need no path overrides. Set fully qualified `BLOODSHOT_ROOT`, `BLOODSHOT_WORKSPACE`, and `BLOOD_CC` values in the private client environment when using different locations. Restart the client after changing its launch command or environment.

The Windows guide contains a complete [Codex stdio configuration](docs/windows.md#codex-stdio), local HTTP details, and trust limitations. Keep the client session alive while asynchronous jobs run. One job runs at a time in each server runtime.

## Approval and trust

Three separate checks have different meanings.

- A client's permission to call a write tool allows a workspace operation. The `expectedSha256` argument to `bloodshot_write_film` is an optimistic concurrency check for that edit. Neither grants final-render consent or approves native source for execution.
- Final rendering needs the user's explicit consent for the project, current source hash, settings, and output. Only then may an agent call `bloodshot_render_final` with `confirm: true`. The argument is a tool-level acknowledgement of that consent, not a substitute for it.
- Handwritten native source needs exact operator SHA-256 approval before build, verification, preview, final rendering, or QA can prepare it. Add the project source hash to the comma-separated `BLOODSHOT_TRUSTED_SHA256` value in the private server process environment, then restart the server. This variable is never an MCP argument. Exact unmodified bundled template output is trusted automatically.

Every source edit produces a new hash and needs new native-source approval. Final-render consent for an older hash or different settings does not carry over. Approved jobs stage the film in a private per-project engine runtime copy. This isolation does not sandbox native code or protect against a compromised engine, machine, or server process.

## Paths, assets, and offline use

Users supply models through `workspace/inbox`. Catalog search discovers engine APIs and does not find or download models. Import copies glTF 2.0 assets and their relative dependencies into a unique project asset directory without deleting the originals or adding geometry to film source.

Asset inspection and import paths are workspace-relative and use forward slashes. QA output paths are project-relative. Render outputs use safe basenames, while imported film references use `../assets/<uuid>/<filename>` from the prepared runtime. Environment path overrides must be fully qualified Windows paths. The [agent guide](docs/agent-guide.md) documents these contracts and all 15 tools by category.

Initial cloning, npm installation, and engine setup require network access when their downloads are not cached. After package dependencies, the engine toolchain, and the API catalog are available locally, server discovery and native jobs can run without network access. The server provides no hosted generation or asset service. Missing engine dependencies and a cold catalog still require local setup.

On hardware where automatic GPU tracing fails or loses the device, retry with `trace: "cpu"`. CPU tracing uses the same job workflow but is slower. The recorded Intel UHD 730 acceptance environment required this fallback for the sample rotor. See the [validation report](docs/assessment.md) for the measured evidence and hardware-specific limits.

## Documentation

- [Agent guide and complete tool reference](docs/agent-guide.md)
- [Windows setup, client launch, and troubleshooting](docs/windows.md)
- [Validation report](docs/assessment.md)
- [Example source and media guide](examples/README.md)

## License

[MIT](LICENSE) © 2026 Bloodshot MCP contributors.
