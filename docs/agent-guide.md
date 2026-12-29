# Agent guide

Use the real MCP tools and their discovered schemas. Do not invent engine commands, node properties, asset formats, or render flags. Bloodshot runs native local code, not sandboxed code.

## Working rules

1. **Inspect before changing.** Run `bloodshot_status`, `bloodshot_list_films`, and `bloodshot_inspect_film`. Inspect relevant assets and scene nodes. Report what is present and identify unavailable information.
2. **Discover the real API.** Read MCP input schemas and generated source. Catalog search discovers APIs, not models. Source inspection is authoritative for film properties.
3. **Preserve models.** Do not delete or overwrite source assets. Users place source models in `inbox/`. Import them into `projects/<name>/assets` without changing the originals.
4. **Make focused edits.** Project inspection returns a source hash. Use it as `expectedSha256`. Example inspection does not return a project hash. Reinspect after a mismatch.
5. **Map imported nodes explicitly.** Match mesh nodes by stable node ID. Preserve hierarchy, original transforms, and materials. Imports do not automatically add models to a film.
6. **Animate transforms deliberately.** Inspect nodes and existing animation first. Use `Scene3D.moving_instance_trs` for supported instance translation, rotation, and scale animation. Keep camera and object roles distinct.
7. **Iterate with small previews.** Build and verify the exact source revision, render selected frames, inspect images, and adjust one issue at a time.
8. **QA actual outputs.** Run QA on previews and on the final approved output. A completed job is not visual approval.
9. **Get final approval.** Show the preview, settings, output, and current project hash. Call final rendering with `confirm: true` only after explicit user approval.

## Complete tool list

Every tool has the `bloodshot_` prefix.

| Tool | Inputs and purpose |
| --- | --- |
| `bloodshot_status` | `{}`. Report server, engine, workspace, and diagnostic status. It does not report jobs. |
| `bloodshot_catalog_search` | `{query, limit}`. Discover APIs from the warmed catalog. It is not an asset store. |
| `bloodshot_list_films` | `{}`. List available examples and workspace films. |
| `bloodshot_inspect_film` | `{name}`. Inspect an example or project film. Source SHA-256 is returned for projects only. |
| `bloodshot_inspect_asset` | `{path}`. Inspect workspace-relative `inbox/...` or `projects/<name>/assets/...`. Other paths are rejected. |
| `bloodshot_import_asset` | `{project, path}`. Import an asset from `inbox` without deleting the source. This does not edit film source. |
| `bloodshot_create_project` | `{name, template}` where template is `celadon`, `copper_relay`, or `precision`. Creation is create-only. Template and engine example names are reserved as project names. |
| `bloodshot_write_film` | `{name, source, expectedSha256}`. Write exact single-file source. The hash is required to overwrite an existing film. Omit it only when creating a missing film. |
| `bloodshot_build_film` | `{project, sha256}` plus supported build options. Queue a build for that exact approved revision. |
| `bloodshot_verify_film` | `{project, sha256}` plus supported verification options. Queue verification for that exact revision. |
| `bloodshot_render_preview` | `{project, sha256}` and preview options below. Queue selected preview frames. |
| `bloodshot_render_final` | `{project, sha256}`, render options, and `confirm: true`. Requires prior explicit user approval. |
| `bloodshot_qa` | `{project, sha256}` and a project-relative output in `previews/...png` or `renders/...mp4`. Queue QA for the actual output. |
| `bloodshot_job_status` | `{jobId}` and optional `includeImage`. Inspect a job. Request images only when needed. |
| `bloodshot_cancel_job` | `{jobId}`. Request cancellation. Confirm the resulting state through `bloodshot_job_status`. |

The five asynchronous tools are `build_film`, `verify_film`, `render_preview`, `render_final`, and `qa`. They return job information. Poll `bloodshot_job_status` with the returned `jobId`. A running server processes one asynchronous job at a time, and its session must stay alive.

### Render and QA arguments

Use only options exposed by the discovered tool schema. Supported render controls include:

- `size`, for example `"640x360"`.
- `fps`, for example `24`.
- `scale`, an integer value of `1` or `2`.
- `spp` for samples per pixel.
- `trace`, either `"auto"` or `"cpu"`.
- `set`, a property object such as `{duration_ms:"9000ms",separation_ms:"2400ms",camera_travel:1}` after confirming that each property exists. Time-valued controls require an explicit `ms` suffix; numeric controls remain numbers.
- `output`, a safe basename for render outputs. Absolute paths and traversal are rejected.

Preview selection accepts either `frames`, such as `["f0", "f108"]`, or string `from` and `to` values. For example, `from: "f0"` and `to: "f12"` select the exclusive range `f0..f12`, which contains `f0` through `f11`. Frame identifiers are strings.

QA paths are project-relative. They must remain under `previews/` with a `.png` extension or `renders/` with an `.mp4` extension. They are never workspace-relative. Render output basenames and QA relative paths are different contracts.

## Models and real scene APIs

Catalog queries such as `Scene3D.diffuser` and `Scene3D.area_light` discover lighting APIs. They do not find or download models. Users supply models in `inbox/`.

Use these real APIs when their signatures match the discovered catalog and current source:

- `Geometry3D.glb_scene` loads a GLB scene.
- `Geometry3D.gltf_scene_files` loads glTF scene files and their external resources.
- `Scene3D.moving_instance_trs` animates an instance transform.
- `Camera3D.photograph` defines the camera photograph operation.
- `Scene3D.area_light` adds area lighting.
- `Scene3D.diffuser` provides a lighting method.

From the project runtime, reference an imported asset as `../assets/<uuid>/file.glb`, using the actual imported UUID and filename. Loading a scene is a film-source edit. `bloodshot_import_asset` alone does not create geometry in the film.

Map imported mesh nodes by node ID. Preserve parent-child hierarchy, original local transforms, and material assignments when connecting them to scene instances. Do not flatten the scene for convenience.

Skinned meshes require explicit support for their skeleton and skin data. Do not assume instance transform animation reproduces skeletal motion. Parts fused into one mesh may no longer have independent node IDs or transforms. Report that limitation instead of inventing separate nodes.

## Example workflow

### Discover and inspect

> Check diagnostics and list films. Inspect the project film and referenced assets. Describe actual scene nodes, animations, and limitations. Do not change anything yet.

### Discover lighting and import a user model

> Search the API catalog for `Scene3D.area_light` and `Scene3D.diffuser` with a limit of three. Explain the discovered lighting APIs. Use the GLB I supplied in `inbox/`, inspect it, and import it without changing the original.

After import, inspect the returned asset metadata. Map its mesh node IDs into film source with `Geometry3D.glb_scene`. Preserve hierarchy, transforms, and materials. Add or animate instances separately with `Scene3D.moving_instance_trs`.

### Create a procedural precision film

The `precision` template is procedural. It does not contain an imported model hierarchy. Use a project name such as `rotor` because `precision` is reserved.

> Create project `rotor` from the procedural `precision` template and inspect its source. Set `{duration_ms:"9000ms",separation_ms:"2400ms",camera_travel:1}` when supported. Preserve the procedural construction and animate the documented `camera_travel` transform. Show the old and new project hashes.

Inspect the actual source before writing. Use `Camera3D.photograph` and `Scene3D.area_light` only with their discovered signatures.

### Review native source

Exact trusted template output can run without another approval entry. An operator must review handwritten native source and add its actual SHA-256 to `BLOODSHOT_TRUSTED_SHA256` in the server environment, then restart the server.

This variable is never an MCP argument. Do not copy it into film source or committed configuration. Changed source needs a new review and hash.

### Build, verify, and preview

> Build and verify `rotor` at the inspected project hash. If verification is clean, render frames `f0` and `f108` at `640x360`, 24 fps, integer scale 1, using the requested spp and trace settings. Keep the session open, report the job ID, and poll job status. Show the images before further changes.

For a short continuous preview, use `from: "f0"` and `to: "f12"`. The exclusive range produces twelve frames. Use `BLOOD_JOBS=1` and `BLOOD_THREADS=2` when commit memory is low.

### Iterate and QA

> Inspect the preview images. Identify concrete visual problems, make one focused source change, and repeat build, verify, and preview for the new project hash. Run QA against the project-relative `previews/...png` output and report the actual result.

### Final render and final QA

> I approve a final render of project `rotor` at SHA-256 `<current-hash>`, using the settings and output basename just shown.

Only after explicit approval call `bloodshot_render_final` with that exact hash and `confirm: true`. Approval for an older hash or different settings is insufficient. After the final job completes, run `bloodshot_qa` on its project-relative `renders/...mp4` output and report the result.

## Limiting factors

- Native source is not sandboxed. Use a trusted local machine and exact operator approval.
- Bloodshot 0.1.0 is pre-1.0. APIs can change. The pinned environment uses Blood 0.0.23.
- Do not assume a global engine installation or a newer API.
- One asynchronous job runs at a time per server. Closing the session interrupts access to its jobs.
- Large assets, high spp, large sizes, and long frame ranges increase time and commit memory.
- `trace: "auto"` depends on hardware and staged support. CPU tracing is slower but useful for diagnosis.
- Optional `glslc` and `dxcompiler` may be absent. This limits custom stamps and D3D12 backend testing.
- Catalog search discovers APIs. It does not supply models.
- Skin and fused geometry can limit independent node animation.
- Asset inspection and import are confined to approved workspace paths.
- A successful build or job exit is not proof of visual quality. Inspect previews and run final QA.
