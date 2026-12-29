import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../dist/config.js";
import {
  BloodshotDiscovery,
  catalogInputSchema,
  executeLauncherProcess,
  filmInputSchema,
  resolveGitBash,
  staticFilmParams,
} from "../dist/discovery.js";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bloodshot-m2-discovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = path.join(root, "engine");
  const packageRoot = path.join(root, "bloodshot-mcp");
  const env = {
    BLOODSHOT_ROOT: engineRoot,
    BLOODSHOT_WORKSPACE: path.join(root, "workspace"),
    BLOOD_CC: path.join(root, "tools", "llvm", "bin", "clang.exe"),
    ProgramFiles: path.join(root, "Program Files"),
    "ProgramFiles(x86)": path.join(root, "Program Files (x86)"),
    SystemRoot: path.join(root, "Windows"),
    PATH: "",
  };
  const config = loadConfig(env, packageRoot);
  return { root, engineRoot, packageRoot, env, config };
}

async function put(root, relative, contents = "fixture") {
  const target = path.join(root, ...relative.split("/"));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, contents);
  return target;
}

function output(stdout = "", stderr = "") {
  return { stdout, stderr };
}

function mockChild(spawnProcess, behavior) {
  return (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 4242;
    spawnProcess?.(command, args, options, child);
    setImmediate(() => behavior(child));
    return child;
  };
}

test("catalog schemas trim valid input and reject unknown or unsafe values", () => {
  assert.deepEqual(catalogInputSchema.parse({ query: " camera.move ", limit: 2 }), { query: "camera.move", limit: 2 });
  assert.equal(catalogInputSchema.parse({ query: "Node" }).limit, 5);
  for (const input of [
    { query: "_private" },
    { query: "node;rm" },
    { query: "é" },
    { query: "node", limit: 0 },
    { query: "node", limit: 13 },
    { query: "node", extra: true },
  ]) {
    assert.equal(catalogInputSchema.safeParse(input).success, false);
  }
  assert.equal(filmInputSchema.safeParse({ name: "../secret" }).success, false);
  assert.equal(filmInputSchema.safeParse({ name: "Uppercase" }).success, false);
});

test("catalog uses exact argv and retains actual signatures and examples", async (t) => {
  const data = await fixture(t);
  await put(data.engineRoot, "target/tool-catalog.exe");
  const result = {
    name: "camera.move",
    signature: "camera.move(t_ns: u64) -> Camera",
    examples: ["camera.move(1_000_000_000)"],
  };
  let argv;
  const discovery = new BloodshotDiscovery(data.config, {
    executor: async (args) => {
      argv = args;
      return output(JSON.stringify({ ok: true, results: [result], revision: "actual" }));
    },
  });
  const response = await discovery.catalogSearch({ query: "camera.move", limit: 3 });
  assert.deepEqual(argv, ["catalog", "camera.move", "--limit", "3", "--json"]);
  assert.deepEqual(response.results[0], result);
  assert.equal(response.results[0].signature, result.signature);
});

test("cold catalog and bad CLI JSON never disguise failures", async (t) => {
  const data = await fixture(t);
  let calls = 0;
  const discovery = new BloodshotDiscovery(data.config, {
    executor: async () => { calls += 1; return output("not-json"); },
  });
  await assert.rejects(discovery.catalogSearch({ query: "node", limit: 5 }), (error) => {
    assert.equal(error.code, "catalog_cold");
    assert.match(error.message, /\.\\scripts\\bloodshot\.cmd catalog "Scene3D\.diffuser" --limit 3 --json/);
    assert.doesNotMatch(error.message, /build tool-catalog/);
    return true;
  });
  assert.equal(calls, 0);
  await put(data.engineRoot, "target/tool-catalog.exe");
  await assert.rejects(discovery.catalogSearch({ query: "node", limit: 5 }), { code: "catalog_json" });
  const wrong = new BloodshotDiscovery(data.config, { executor: async () => output(JSON.stringify({ ok: true, results: "bad" })) });
  await assert.rejects(wrong.catalogSearch({ query: "node", limit: 5 }), { code: "catalog_schema" });
  const overLimit = new BloodshotDiscovery(data.config, {
    executor: async () => output(JSON.stringify({ ok: true, results: [{}, {}] })),
  });
  await assert.rejects(overLimit.catalogSearch({ query: "node", limit: 1 }), { code: "catalog_schema" });
});

test("list resolves CLI names to unique groups and inspect reads static declarations only", async (t) => {
  const data = await fixture(t);
  await put(data.engineRoot, "src/examples/flagship/copper_relay.blood", `let p = FilmParams {\n title: "brace } in string",\n nested: Thing { value: 1 },\n}\n`);
  await put(data.engineRoot, "src/examples/studies/foam/main.blood", "// foam\n");
  let calls = 0;
  const discovery = new BloodshotDiscovery(data.config, {
    executor: async (args) => {
      calls += 1;
      assert.deepEqual(args, ["list", "--names"]);
      return output("copper_relay\nfoam\n");
    },
  });
  assert.deepEqual(await discovery.listFilms(), { films: [
    { name: "copper_relay", group: "flagship", path: "src/examples/flagship/copper_relay.blood" },
    { name: "foam", group: "studies", path: "src/examples/studies/foam/main.blood" },
  ] });
  const inspection = await discovery.inspectFilm("copper_relay");
  assert.equal(inspection.filmParams.length, 1);
  assert.match(inspection.filmParams[0], /nested: Thing/);
  assert.match(inspection.filmParamsLabel, /not evaluated/i);
  assert.equal(calls, 1, "inspect must not invoke the CLI");
});

test("bad names, missing and duplicate films are rejected", async (t) => {
  const data = await fixture(t);
  await put(data.engineRoot, "src/examples/flagship/twin.blood");
  await put(data.engineRoot, "src/examples/hex/twin/main.blood");
  const discovery = new BloodshotDiscovery(data.config, { executor: async () => output("twin\n") });
  await assert.rejects(discovery.listFilms(), { code: "film_duplicate" });
  await assert.rejects(discovery.inspectFilm("absent"), { code: "film_missing" });
  const invalid = new BloodshotDiscovery(data.config, { executor: async () => output("Bad-Name\n") });
  await assert.rejects(invalid.listFilms(), { code: "film_name" });
  const duplicates = new BloodshotDiscovery(data.config, { executor: async () => output("twin\ntwin\n") });
  await assert.rejects(duplicates.listFilms(), { code: "film_duplicate" });
});

test("symlinked film paths are rejected without reading their target", async (t) => {
  const data = await fixture(t);
  await put(data.root, "outside/escape.blood", "do not read");
  await mkdir(path.join(data.engineRoot, "src", "examples", "flagship"), { recursive: true });
  await symlink(
    path.join(data.root, "outside", "escape.blood"),
    path.join(data.engineRoot, "src", "examples", "flagship", "escape.blood"),
    "file",
  );
  const discovery = new BloodshotDiscovery(data.config);
  await assert.rejects(discovery.inspectFilm("escape"), { code: "path_escape" });
});

test("inspection caps source and extracts only bounded static declarations", async (t) => {
  const data = await fixture(t);
  await put(data.engineRoot, "src/examples/bgrep/large.blood", `FilmParams { value: 1 }\n${"x".repeat(140 * 1024)}`);
  const inspection = await new BloodshotDiscovery(data.config).inspectFilm("large");
  assert.equal(inspection.sourceTruncated, true);
  assert.ok(Buffer.byteLength(inspection.source) <= 128 * 1024);
  assert.deepEqual(staticFilmParams("FilmParams { text: \"}\" }"), ["FilmParams { text: \"}\" }"]);
});

test("Git Bash resolves from a real mingw64 Git executable on PATH", async (t) => {
  const data = await fixture(t);
  const gitRoot = path.join(data.root, "path-git");
  await put(gitRoot, "mingw64/bin/git.exe");
  const bash = await put(gitRoot, "bin/bash.exe");
  assert.equal(await resolveGitBash({
    ...data.env,
    ProgramFiles: path.join(data.root, "missing-program-files"),
    "ProgramFiles(x86)": path.join(data.root, "missing-program-files-x86"),
    PATH: path.join(gitRoot, "mingw64", "bin"),
  }), await realpath(bash));
});

test("real Celadon, Copper Relay, and Precision forms expose their static controls", async (t) => {
  const data = await fixture(t);
  await put(data.engineRoot, "src/examples/flagship/celadon.blood", `namespace bloodshot.celadon
priv fn controls(mut params: bloodshot.FilmParams) {
  let lift = params.time_ms(bloodshot.TimeParam {
    name: "lift", domain: .Camera, default_ms: LIFT_START_MS, min_ms: 0, max_ms: 500
    duration_ms: .Some(LIFT_MS), help: "Start of the camera rise"
  })?
  let key_x = params.float(bloodshot.FloatParam {
    name: "key_x", domain: .Look, initial: KEY_X, min: -5.0, max: 5.0
    help: "Left or right position of the key in scene units"
  })?
  let width = params.float(bloodshot.FloatParam {
    name: "key_width", domain: .Look, initial: KEY_WIDTH, min: 0.5, max: 6.0
    help: "Width of the key in scene units, at fixed flux"
  })?
  let glaze = params.float(bloodshot.FloatParam {
    name: "glaze", domain: .Look, initial: GLAZE_ROUGHNESS, min: 0.05, max: 0.8
    help: "Coat roughness of the cup"
  })?
}
pub fn main() -> u8 { 0 }
`);
  const celadon = await new BloodshotDiscovery(data.config).inspectFilm("celadon");
  assert.equal(celadon.filmParams.length, 4);
  for (const name of ["lift", "key_x", "key_width", "glaze"]) {
    assert.ok(celadon.filmParams.some((declaration) => declaration.includes(`name: "${name}"`)), name);
  }
  assert.deepEqual(staticFilmParams("namespace bloodshot.copper_relay\npub fn main() -> u8 { 0 }\n"), []);
  const scalarControls = staticFilmParams("bloodshot.IntParam { name: \"count\" }\nbloodshot.BoolParam { name: \"enabled\" }");
  assert.equal(scalarControls.length, 2);
  assert.match(scalarControls[0], /IntParam/);
  assert.match(scalarControls[1], /BoolParam/);
  const precision = staticFilmParams(await readFile(path.resolve("examples/precision.blood"), "utf8"));
  assert.equal(precision.length, 3);
  for (const name of ["duration_ms", "separation_ms", "camera_travel"]) {
    assert.ok(precision.some((declaration) => declaration.includes(`name: "${name}"`)), name);
  }
});

test("user projects merge into film listing and inspect with revision and controls", async (t) => {
  const data = await fixture(t);
  await put(data.engineRoot, "src/examples/flagship/copper_relay.blood", "namespace bloodshot.copper_relay\npub fn main() -> u8 { 0 }\n");
  await put(data.engineRoot, "src/examples/studies/existing.blood", "namespace bloodshot.existing\npub fn main() -> u8 { 0 }\n");
  const projectSource = "namespace bloodshot.user_film\nlet speed = params.float(bloodshot.FloatParam { name: \"speed\", initial: 1.0 })\npub fn main() -> u8 { 0 }\n";
  await put(data.config.workspaceRoot, "projects/user_film/film.blood", projectSource);
  await put(data.config.workspaceRoot, "projects/existing/film.blood", "namespace bloodshot.existing\npub fn main() -> u8 { 1 }\n");
  const discovery = new BloodshotDiscovery(data.config, {
    executor: async () => output("copper_relay\nexisting\n"),
  });
  const listed = await discovery.listFilms();
  assert.ok(listed.films.some((film) => film.name === "user_film" && film.group === "projects"));
  assert.equal(listed.films.filter((film) => film.name === "existing").length, 1);
  const project = await discovery.inspectFilm("user_film");
  assert.equal(project.sha256, createHash("sha256").update(projectSource, "utf8").digest("hex"));
  assert.equal(project.source, projectSource);
  assert.match(project.filmParams[0], /FloatParam/);
  const example = await discovery.inspectFilm("existing");
  assert.equal(example.film.group, "studies");
  assert.equal(example.sha256, undefined);
});

test("launcher spawn uses fixed argv, shell false, and a scrubbed compiler environment", async (t) => {
  const data = await fixture(t);
  await put(data.engineRoot, "scripts/bloodshot");
  await put(data.env.ProgramFiles, "Git/bin/bash.exe");
  let observed;
  const result = await executeLauncherProcess(data.config, {
    ...data.env,
    BASH_ENV: "attacker",
    ENV: "attacker",
    SECRET_TOKEN: "do-not-inherit",
    BLOODSHOT_HTTP_TOKEN: "do-not-inherit",
  }, ["list", "--names"], {
    platform: "win32",
    spawnProcess: mockChild((command, args, options) => { observed = { command, args, options }; }, (child) => {
      child.stdout.emit("data", Buffer.from("copper_relay\n"));
      child.emit("close", 0);
    }),
  });
  assert.equal(result.stdout, "copper_relay\n");
  assert.deepEqual(observed.args, ["--noprofile", "--norc", "scripts/bloodshot", "list", "--names"]);
  assert.equal(observed.options.shell, false);
  assert.equal(observed.options.cwd, await realpath(data.engineRoot));
  assert.equal(observed.options.env.BLOOD_JOBS, "1");
  assert.equal(observed.options.env.BLOOD_THREADS, "2");
  assert.equal(observed.options.env.BLOOD_CACHE_DIR, path.join(data.root, "cache", "blood"));
  assert.equal(observed.options.env.TEMP, path.join(data.root, "cache", "temp"));
  for (const name of ["BASH_ENV", "ENV", "SECRET_TOKEN", "BLOODSHOT_HTTP_TOKEN"]) {
    assert.equal(name in observed.options.env, false);
  }
});

test("nonzero CLI failures include bounded stderr", async (t) => {
  const data = await fixture(t);
  await put(data.engineRoot, "scripts/bloodshot");
  await put(data.env.ProgramFiles, "Git/bin/bash.exe");
  await assert.rejects(executeLauncherProcess(data.config, data.env, ["list", "--names"], {
    spawnProcess: mockChild(undefined, (child) => {
      child.stderr.emit("data", Buffer.from(`bad: ${"x".repeat(5000)}`));
      child.emit("close", 2);
    }),
  }), (error) => {
    assert.equal(error.code, "cli_failed");
    assert.ok(error.message.includes("bad:"));
    assert.ok(error.message.length < 2100);
    assert.match(error.message, /output capped/);
    return true;
  });
});

test("launcher timeout aborts and terminates the Windows process tree", async (t) => {
  const data = await fixture(t);
  await put(data.engineRoot, "scripts/bloodshot");
  await put(data.env.ProgramFiles, "Git/bin/bash.exe");
  let killed;
  let signal;
  await assert.rejects(executeLauncherProcess(data.config, data.env, ["catalog", "node", "--limit", "5", "--json"], {
    platform: "win32",
    spawnProcess: mockChild((_command, _args, options) => { signal = options.signal; }, () => {}),
    terminateProcess: (pid, abort) => { killed = pid; abort(); },
  }, 15), { code: "timeout" });
  assert.equal(killed, 4242);
  assert.equal(signal.aborted, true);
});

test("launcher output cap terminates the child", async (t) => {
  const data = await fixture(t);
  await put(data.engineRoot, "scripts/bloodshot");
  await put(data.env.ProgramFiles, "Git/bin/bash.exe");
  let killed = false;
  await assert.rejects(executeLauncherProcess(data.config, data.env, ["list", "--names"], {
    spawnProcess: mockChild(undefined, (child) => child.stdout.emit("data", Buffer.alloc(257 * 1024))),
    terminateProcess: (_pid, abort) => { killed = true; abort(); },
  }, 1000), { code: "output_limit" });
  assert.equal(killed, true);
});
