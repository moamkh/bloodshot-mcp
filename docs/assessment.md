# M1–M6 assessment

## Compatibility and scope

Bloodshot 0.1.0 is pre-1.0 software; API compatibility can change between revisions. The pinned environment uses Blood 0.0.23 and engine revision `439d6419788dd38d121fed7fe892aa8db1f43a65`. Record discovered API signatures with each result.

This assessment records automated checks, real diagnostics, asset inspection, native Windows acceptance, and MCP transport evidence. It does not claim a ChatGPT Web or Secure MCP Tunnel connection.

## Observed environment

- CPU: Intel i3-12100; GPU: Intel UHD 730.
- Engine diagnostics: **25 ready, 0 missing**.
- Optional `glslc` and `dxcompiler`: absent; system C: drive: low free space.
- Limited-memory settings: `BLOOD_JOBS=1`, `BLOOD_THREADS=2`.

## Evidence matrix

| Milestone | Confirmed evidence | Limits |
| --- | --- | --- |
| M1 | 14 initial tests passed; diagnostics reported 25 ready and 0 missing. | Optional shader tools were absent; diagnostics do not certify GPU backends. |
| M2 | 31 integrated tests passed; Inspector confirmed discovery, film listing, catalog search, and diagnostics. | Catalog results are API evidence, not model or render evidence. |
| M3 | A 1,458,172-byte GLB imported with matching SHA, 23 nodes, 10 meshes, and 6 materials. | Import does not add the model to film source or prove skinned/fused-node animation. |
| M4 | The procedural rotor built and verified cleanly for 216 frames at 640x360 and 24 fps. | Verification alone is not visual QA or a full MP4 render. |
| M5 | Six revised direct-CLI previews were confirmed. | Preview evidence does not establish final-render or transport acceptance. |
| M6 | The final automated suite passed **75 tests**. Inspector 1.0.10 listed all 15 tools. Independent SDK clients verified STDIO native-preview cancellation without an orphan or partial frame, HTTP 401 without authentication and 403 for a foreign origin, authenticated 15-tool listing, and cross-request `verify_film` continuity with 216 clean frames. | No ChatGPT Web or tunnel connection was tested. |

## Native Windows SDK job evidence

Real Windows acceptance used SDK in-memory MCP job tools:

- Live STDIO acceptance confirmed source backup plus stale-hash and unapproved-source rejection.
- A second HTTP `verify_film` run configured with `duration_ms: "8000ms"` at 24 fps produced **192 clean frames**.
- Rotor build passed in **71 seconds**.
- Verification covered **216 frames with zero findings**.
- CPU-trace f108 PNG at **8 spp** passed QA: job `cc423b00-3ddf-4513-8a2c-0350176d4486`.
- Final CPU-trace render at **12 spp, 640x360, 24 fps, 9 seconds** completed in **508.6 seconds**: job `5f4be050-19d7-4f26-b57c-a02c2d9c998a`.
- The resulting H264 silent MP4 contains **216 frames**. FFmpeg full decode succeeded and Bloodshot `qa --video` returned **zero warnings**.
- The copied MP4 SHA-256 is `cf370350d27226bc94fcc0b28009e49c89b5727c34c0349d8757caf114c0bfbf`.
- Revised job controls were tested with `duration_ms: "9000ms"`, `separation_ms: "2400ms"`, and `camera_travel: 1`.

Samples: [film source](../examples/precision.blood), [f108 preview PNG](../examples/precision.png), [final MP4](../examples/precision.mp4).

## Hardware and trust limits

Grain is visible at low spp. Vulkan worked on Celadon, but a rotor preview lost the GPU device under memory pressure. Use `trace: "cpu"` on this hardware. Record trace mode, dimensions, fps, scale, and spp with future results.

Native source remains outside a sandbox. Exact operator hash approval and private per-project runtime copies are trust controls, not protection against a compromised machine or pinned engine. Low disk space and optional-tool/backend limits remain operational concerns.
