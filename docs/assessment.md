# Validation report

## Method and scope

The automated package suite builds the TypeScript sources and runs Node's test runner against isolated temporary fixtures. The current integrated run passed all **78 tests**. It covers tool schemas, project and asset safety, process arguments, job failure reporting, setup path parsing, HTTP authentication, and cancellation lifecycle behavior. Tests use fixture process runners where appropriate and real non-engine child processes for process-control checks; they do not require an engine build or render.

Native acceptance was performed separately on the pinned engine with the official MCP SDK. MCP Inspector 1.0.10 was used for discovery and listed all 15 tools. Inspector discovery is distinct from the independent SDK clients that exercised project operations, native jobs, HTTP behavior, cross-request job continuity, and STDIO lifecycle handling.

## Measured MCP acceptance

- **Procedural rotor:** CPU tracing verified 216 frames at 640x360 and 24 fps. The standalone 9-second, 216-frame render at 12 spp completed in approximately 509 seconds. The silent H264 MP4 passed a full decode and video QA with zero warnings. The separate f108 preview used 8 spp.
- **3D Celadon comparisons:** SDK clients over STDIO ran two clean 48-frame verifications with the exact material and lighting controls for the two views. Both f23 PNGs passed QA with zero warnings. Repeated tutorial runs produced byte-identical PNGs for both views.
- **2D Copper Relay:** At 640x360, verification reported 892 clipping/padding findings. Matching the fixed stage coordinates at 960x540 removed all 892 findings without losing others: 60 frames completed with zero findings. The f30 and f39 PNGs both passed QA with zero warnings. CPU tracing is the selected trace mode, not evidence that 2D drawing is CPU-only.
- **STDIO shutdown:** Closing a real client's standard input during a running preview cancelled the job and left no child process behind.
- **Asset and transport checks:** A static GLB import retained matching content and reported 23 nodes, 10 meshes, 6 materials, and no animation. Independent SDK clients also confirmed authenticated tool listing, rejection of missing HTTP authentication and foreign origins, and job continuity across requests.

Sample source and outputs are linked from the [example guide](../examples/README.md). These measurements describe one host and are not performance guarantees.

## Validation environment

All native samples used the same device and toolchain:

- Windows 11 Pro x64 build 26300.
- Intel Core i3-12100, 4 cores/8 logical processors; 32 GB RAM.
- Intel UHD Graphics 730, driver 32.0.101.7085.
- Node.js 22.16.0, LLVM 21.1.8, and Blood 0.0.23.
- Bloodshot 0.1.0 pinned to `439d6419788dd38d121fed7fe892aa8db1f43a65`.
- `BLOOD_JOBS=1` and `BLOOD_THREADS=2`.

The recorded Intel UHD Graphics 730 environment lost the GPU device during a rotor preview under memory pressure. CPU tracing provided a slower working fallback. Optional `glslc` and `dxcompiler` were absent, so their custom-stamp and D3D12 paths remain unverified.

## Limits

Native source runs with the local server process's permissions and is not sandboxed. Exact source-hash approval, private project runtime copies, loopback-only HTTP, and final-render consent are trust controls, not protection against a compromised machine or engine.

No ChatGPT Web or Secure MCP Tunnel connection is claimed. No hosted CI result is claimed; the checked-in workflow definition is not itself execution evidence. Bloodshot and its APIs are pre-1.0 and may change, so validation applies to the pinned revision above.
