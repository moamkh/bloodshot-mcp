# Agent guide

Use the MCP input schemas and discovered engine APIs as the current contracts. Bloodshot runs native local code with the server user's permissions. Do not treat it as sandboxed.

## Working rules

1. **Inspect first.** Call `bloodshot_status`, `bloodshot_list_films`, and `bloodshot_inspect_film`. Inspect relevant assets before changing a project. Report unavailable information.
2. **Discover APIs.** Use `bloodshot_catalog_search` for actual signatures and examples. Catalog search does not discover or download models. Static film inspection extracts parameter declarations without compiling or launching the film.
3. **Preserve source assets.** Users place glTF 2.0 models in `inbox/`. Import copies them into project assets. It does not delete originals or add them to film source.
4. **Guard edits.** Project inspection returns `sha256`. Pass that value as `expectedSha256` when overwriting film source. Reinspect after a mismatch. Example inspection has no project source hash.
5. **Preserve model structure.** Map imported non-skinned mesh nodes by their reported node IDs. Preserve hierarchy, local transforms, and materials. Keep transform-only parent IDs separate.
6. **Iterate on exact revisions.** Build and verify the inspected hash, render small previews, inspect actual images, and make focused changes. Every edit needs a new hash.
7. **QA real outputs.** A successful job is not visual approval. Run QA on previews and the approved final output, then report actual findings and warnings.

## Approval boundaries

Workspace writes, final-render consent, and native-source approval are independent.

`expectedSha256` on `bloodshot_write_film` prevents overwriting a different film revision. A client's write-tool confirmation permits the requested workspace operation. Neither is user consent for a final render or operator approval to execute native code.

Before `bloodshot_render_final`, show the user a preview and identify the project, current source hash, render settings, and output basename. Call the tool with `confirm: true` only after explicit user approval of those details. The schema enforces the boolean, while the agent must obtain the consent.

Handwritten source needs its exact project SHA-256 in the operator-only `BLOODSHOT_TRUSTED_SHA256` server environment. Multiple hashes are comma-separated. Restart the server after changing them. Agents cannot pass this setting through MCP. Exact bundled template output is trusted automatically. Any later source change requires another review and hash.

## Tool reference

### Discovery and inspection

| Tool | Input and result |
| --- | --- |
| `bloodshot_status` | `{}`. Return environment, engine, workspace, and diagnostic evidence. This does not list jobs or prove GPU backend support. |
| `bloodshot_catalog_search` | `{query, limit}`. Search the warmed local API catalog. `limit` defaults to 5 and accepts 1 through 12. |
| `bloodshot_list_films` | `{}`. List engine-advertised examples and workspace projects. |
| `bloodshot_inspect_film` | `{name}`. Return bounded source and static parameter declarations. Project results include `sha256`. |

### Projects and assets

| Tool | Input and result |
| --- | --- |
| `bloodshot_create_project` | `{name, template}`. Create once from `celadon`, `copper_relay`, or `precision`. The default is `celadon`. Template and engine example names are reserved. |
| `bloodshot_write_film` | `{name, source, expectedSha256}`. Write one film of at most 128 KiB with a matching `bloodshot.<name>` namespace and `fn main()`. The hash is required for an existing film and must be omitted when recreating a missing film in an existing project. |
| `bloodshot_inspect_asset` | `{path}`. Inspect a glTF 2.0 asset under `inbox/` or `projects/<name>/assets/`. Return scene, node, mesh, material, animation, skin, warning, and limitation metadata. |
| `bloodshot_import_asset` | `{project, path}`. Copy an `inbox/` asset and relative dependencies into `projects/<name>/assets/<uuid>/`. Existing files are not overwritten. |

Project names match `^[a-z][a-z0-9_]{0,39}$`. Windows device names and server command names are also reserved. `celadon` and `copper_relay` templates come from the engine. The `precision` template is bundled with this package.

### Builds, rendering, QA, and jobs

| Tool | Input and result |
| --- | --- |
| `bloodshot_build_film` | `{project, sha256}`. Queue a build of that exact approved revision. |
| `bloodshot_verify_film` | `{project, sha256}` plus common verification controls. Queue verification and require a boolean `clean` result. |
| `bloodshot_render_preview` | `{project, sha256}`, common controls, optional `output`, and either `frames` or `from` with `to`. Queue PNG frames or a short MP4 range. |
| `bloodshot_render_final` | `{project, sha256}`, common controls, optional `output`, and `confirm: true`. Queue an FFmpeg MP4 after explicit user approval. |
| `bloodshot_qa` | `{project, sha256, output}`. Queue QA for an existing project PNG or MP4 and require a boolean `passed` result. |
| `bloodshot_job_status` | `{jobId, includeImage}`. Return progress, state, paths, logs, results, and errors. `includeImage` is optional and can return the first successful PNG up to 1 MiB. |
| `bloodshot_cancel_job` | `{jobId}`. Cancel a queued job or request termination of the active process tree. Confirm the resulting state with `bloodshot_job_status`. |

The asynchronous tools are `bloodshot_build_film`, `bloodshot_verify_film`, `bloodshot_render_preview`, `bloodshot_render_final`, and `bloodshot_qa`. Poll the returned `jobId`. One asynchronous job runs at a time in a server runtime. Keep its client session alive. Jobs have a 15-minute timeout and retain at most 100 history entries.

### Common verification and render controls

`bloodshot_verify_film`, `bloodshot_render_preview`, and `bloodshot_render_final` accept these optional controls.

- `size` uses even dimensions at least `16x16`. Previews are limited to `1280x720`. Verification and final renders are limited to `7680x4320`.
- `fps` is an integer from 1 through 120 and defaults to 24.
- `scale` is integer 1 or 2 and defaults to 1.
- `spp` is samples per pixel. Preview accepts 1 through 16 and defaults to 6. Verification and final rendering accept 1 through 1024.
- `trace` is `"auto"` or `"cpu"`. Use CPU tracing when automatic GPU tracing fails or loses the device. Expect longer render times.
- `set` contains at most 32 film properties. Values can be finite numbers, booleans, or time strings such as `"9000ms"`. Confirm each property and unit in current source before setting it.

Precision supports this example after inspection.

```json
{"duration_ms":"9000ms","separation_ms":"2400ms","camera_travel":1}
```

Preview `frames` contains one through six unique string IDs such as `["f0", "f108"]`. An exclusive range requires both `from` and `to` and contains 1 through 48 frames. `from: "f0"` with `to: "f12"` produces `f0` through `f11`.

Preview and final `output` values are safe `.png` or `.mp4` basenames as appropriate. The server adds frame and job identifiers and refuses to overwrite existing outputs.

QA `output` is project-relative and contains one directory and one basename. It accepts either a `.png` or `.mp4` file under `previews/` or `renders/`, such as `previews/shot.png` or `renders/final.mp4`. Absolute paths, traversal, nested paths, and mismatched job revisions are rejected.

## Models and scene source

Import returns a unique asset path. From the prepared project runtime, reference the imported model as `../assets/<uuid>/<filename>` using the returned UUID and filename. Loading that path into a scene is a separate film-source edit.

Use discovered signatures and current source for APIs such as `Geometry3D.glb_scene`, `Geometry3D.gltf_scene_files`, `Scene3D.moving_instance_trs`, `Camera3D.photograph`, `Scene3D.area_light`, and `Scene3D.diffuser`. The last two are lighting APIs, not model sources.

Independent transform animation addresses non-skinned mesh nodes. Transform-only IDs preserve empty parents. Children inherit parent transforms. Skins and fused geometry can prevent independent part animation. Do not invent node boundaries or assume transform animation reproduces skeletal motion.

## Example workflow

### Inspect and discover

> Check diagnostics and list films. Inspect the selected project and its referenced assets. Search the catalog for the APIs needed by the current source. Report actual nodes, controls, and limitations without changing anything.

### Create and edit

> Create project `rotor` from the procedural `precision` template. Inspect its source and hash. Preserve its construction and propose one focused change using the discovered controls.

`precision` is reserved as a project name, so this example uses `rotor`. Reinspect before writing and use the returned project hash for subsequent jobs.

### Build, verify, and preview

> Build and verify `rotor` at the inspected hash. If verification is clean, render frames `f0` and `f108` at `640x360`, 24 fps, scale 1, and the requested spp and trace settings. Report the job ID, poll status, and show the images.

Use `BLOOD_JOBS=1` and `BLOOD_THREADS=2` for the server's native jobs when commit memory is constrained. The server already applies these values to its job environment.

### Approve and finish

> I approve a final render of project `rotor` at SHA-256 `<current-hash>`, using the settings and output basename just shown.

Only after this consent and the separate native-source approval should the agent queue final rendering with `confirm: true`. Run `bloodshot_qa` on the returned project-relative MP4 path and report the result.

## Limits

- The pinned environment uses Bloodshot 0.1.0 and Blood 0.0.23. APIs can change. Use the pinned revision and discovered signatures rather than assuming a newer installation.
- Asset inspection is structural and does not prove engine rendering support.
- High spp, large dimensions, long frame ranges, and large assets increase time, disk use, and commit memory.
- `trace: "auto"` depends on hardware and staged backend support. The recorded Intel UHD 730 environment needed CPU fallback after GPU device loss.
- Optional `glslc` and `dxcompiler` absence limits custom stamps and D3D12 backend validation.
- Initial package and engine setup can require downloads. Local operation after setup provides no hosted models or generation service.
- The [validation report](assessment.md) records acceptance evidence and unverified connections, including ChatGPT Web and Secure MCP Tunnel.
