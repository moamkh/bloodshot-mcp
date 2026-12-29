# Bloodshot examples

These samples use the local MCP server over STDIO. From the repository root, each command creates a fresh project, builds it once, verifies the exact preview settings, renders only PNG previews, and runs QA on every PNG. It never edits an existing film or starts a final/MP4 render.

```sh
node examples/preview.mjs rotor
node examples/preview.mjs ceramic
node examples/preview.mjs relay
```

All previews use 24 fps, integer scale 1, and CPU tracing. Verification uses the same size, fps, scale, samples per pixel (spp), trace mode, and film controls as its preview.

| Command | Project template | Preview frames | Size | spp |
| --- | --- | --- | --- | --- |
| `rotor` | `precision` | `f108` | 640x360 | 8 |
| `ceramic` | `celadon` | `f23`, two views | 640x360 | 16 |
| `relay` | `copper_relay` | `f30`, `f39` | **960x540** | 16 |

## Precision rotor

The first 3D film uses the original procedural `precision` template. The [standalone silent 9-second MP4](precision.mp4) contains 216 frames at 24 fps, rendered at 640x360 and 12 spp with CPU tracing in approximately 509 seconds. Its verification covered 216 clean frames. The `rotor` command above is a shorter, independent f108 preview at 8 spp.

- [Procedural Blood source](precision.blood)
- [Static GLB asset](precision.glb): 23 nodes, 10 meshes, and 6 materials; no animation.

To experiment with the GLB, place it in the workspace `inbox/`, inspect it there, and then import it into a project. Importing preserves the source asset but does not add the model to film source.

## Ceramic: two lighting/material choices

The two views both verify 48 clean frames and render f23 at 16 spp. Their exact controls are:

- **Gloss:** `{lift:"200ms",key_width:2.4,key_x:-2.2,glaze:0.1}`
- **Satin:** `{lift:"200ms",key_width:4.8,key_x:2.2,glaze:0.55}`

| Gloss | Satin |
| --- | --- |
| ![Ceramic gloss preview at f23](ceramic-gloss.png) | ![Ceramic satin preview at f23](ceramic-satin.png) |

## Copper Relay: travel and contact

Copper Relay is a 2D sample with fixed 960x540 stage coordinates. The 960x540 setting is required for matching verification and preview output; 640x360 introduces clipping/padding findings. Verification covers 60 clean frames. CPU tracing is the selected trace mode, not evidence that the 2D drawing itself is CPU-only.

| Travel — f30 | Contact — f39 |
| --- | --- |
| ![Copper Relay travel preview at f30](relay-travel.png) | ![Copper Relay contact preview at f39](relay-contact.png) |

All four checked-in Ceramic and Copper Relay PNGs were rendered through MCP over STDIO and passed QA with zero warnings. Repeated Ceramic tutorial runs produced byte-identical PNGs for both views.

## Reproduction environment

All samples used the same device and toolchain:

- Windows 11 Pro x64 build 26300.
- Intel Core i3-12100, 4 cores/8 logical processors; 32 GB RAM.
- Intel UHD Graphics 730, driver 32.0.101.7085.
- Node.js 22.16.0, LLVM 21.1.8, and Blood 0.0.23.
- Bloodshot pinned to [`439d6419788dd38d121fed7fe892aa8db1f43a65`](https://github.com/anomalyco/bloodshot/tree/439d6419788dd38d121fed7fe892aa8db1f43a65).
- `BLOOD_JOBS=1` and `BLOOD_THREADS=2`.

## Upstream credit and license

The Ceramic and Copper Relay templates are upstream Bloodshot's MIT-licensed [Celadon](https://github.com/anomalyco/bloodshot/blob/439d6419788dd38d121fed7fe892aa8db1f43a65/src/examples/flagship/celadon.blood) and [Copper Relay](https://github.com/anomalyco/bloodshot/blob/439d6419788dd38d121fed7fe892aa8db1f43a65/src/examples/flagship/copper_relay.blood) samples at the pinned revision. The [upstream MIT license](BLOODSHOT-LICENSE.txt) is included verbatim.
