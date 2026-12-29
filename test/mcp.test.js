import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DiscoveryError } from "../dist/discovery.js";
import { createBloodshotServer } from "../dist/server.js";

async function temporaryRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bloodshot-m2-mcp-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("official MCP Client starts stdio, lists strict tools, and rejects negative inputs", async (t) => {
  const root = await temporaryRoot(t);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve("dist/index.js")],
    cwd: path.resolve("."),
    env: {
      BLOODSHOT_ROOT: path.join(root, "engine"),
      BLOODSHOT_WORKSPACE: path.join(root, "workspace"),
      BLOOD_CC: path.join(root, "clang.exe"),
      PATH: "",
      SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
      TEMP: os.tmpdir(),
      TMP: os.tmpdir(),
    },
    stderr: "pipe",
    maxBufferSize: 1024 * 1024,
  });
  const client = new Client({ name: "bloodshot-test-client", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    "bloodshot_build_film",
    "bloodshot_cancel_job",
    "bloodshot_catalog_search",
    "bloodshot_create_project",
    "bloodshot_import_asset",
    "bloodshot_inspect_asset",
    "bloodshot_inspect_film",
    "bloodshot_job_status",
    "bloodshot_list_films",
    "bloodshot_qa",
    "bloodshot_render_final",
    "bloodshot_render_preview",
    "bloodshot_status",
    "bloodshot_verify_film",
    "bloodshot_write_film",
  ]);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
  assert.match(client.getInstructions(), /15-step project and asset workflow/i);
  for (const request of [
    { name: "bloodshot_catalog_search", arguments: { query: "bad;command" } },
    { name: "bloodshot_catalog_search", arguments: { query: "node", limit: 0 } },
    { name: "bloodshot_catalog_search", arguments: { query: "node", unknown: true } },
    { name: "bloodshot_inspect_film", arguments: { name: "../escape" } },
    { name: "bloodshot_list_films", arguments: { unexpected: true } },
  ]) {
    const result = await client.callTool(request);
    assert.equal(result.isError, true, JSON.stringify(result));
    assert.match(result.content[0].text, /Input validation error/i);
  }
});

test("registered tools return readable structured JSON and bounded isError failures", async (t) => {
  const discovery = {
    status: async () => ({ summary: { ready: 1, missing: 0, warning: 0, unverified: 0 }, checks: [] }),
    catalogSearch: async (input) => ({ ok: true, results: [{ signature: `actual(${input.query})`, examples: ["actual example"] }] }),
    listFilms: async () => { throw new DiscoveryError("cli_failed", `bounded ${"x".repeat(4000)}`); },
    inspectFilm: async (name) => ({
      film: { name, group: "flagship", path: `src/examples/flagship/${name}.blood` },
      source: "FilmParams { value: 1 }",
      sourceTruncated: false,
      filmParams: ["FilmParams { value: 1 }"],
      filmParamsLabel: "Static declarations; not evaluated",
    }),
  };
  const config = {
    packageRoot: path.resolve("."),
    engineRoot: path.resolve("engine"),
    workspaceRoot: path.resolve("workspace"),
    bloodCc: path.resolve("clang.exe"),
    bloodCcSource: "environment",
    clangCandidates: [],
  };
  const server = createBloodshotServer({ discovery, config, env: { BLOODSHOT_ROOT: "unused-relative-path" } });
  const client = new Client({ name: "linked-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(() => client.close());
  t.after(() => server.close());
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

  const catalog = await client.callTool({ name: "bloodshot_catalog_search", arguments: { query: "node", limit: 1 } });
  assert.equal(catalog.isError, undefined);
  assert.equal(catalog.structuredContent.results[0].signature, "actual(node)");
  assert.match(catalog.content[0].text, /actual example/);

  const inspection = await client.callTool({ name: "bloodshot_inspect_film", arguments: { name: "copper_relay" } });
  assert.equal(inspection.structuredContent.film.group, "flagship");
  assert.match(inspection.content[0].text, /Static declarations/);

  const failure = await client.callTool({ name: "bloodshot_list_films", arguments: {} });
  assert.equal(failure.isError, true);
  assert.equal(failure.structuredContent.error.code, "cli_failed");
  assert.ok(failure.content[0].text.length < 2400);
});
