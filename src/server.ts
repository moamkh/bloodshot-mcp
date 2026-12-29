import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig, type DoctorConfig, type OperatorEnvironment } from "./config.js";
import {
  BloodshotDiscovery,
  DiscoveryError,
  catalogInputSchema,
  emptyInputSchema,
  filmInputSchema,
  type DiscoveryOptions,
} from "./discovery.js";
import { registerProjects } from "./projects.js";
import { registerAssets } from "./assets.js";
import { JobManager, registerJobs } from "./jobs.js";
import { prepareFilm } from "./projects.js";

export const SERVER_INSTRUCTIONS = [
  "Bloodshot provides one integrated 15-step project and asset workflow:",
  "1. Check status and discover films and catalog capabilities.",
  "2. Select or create a project.",
  "3. Inspect its film source and current SHA-256 before changes.",
  "4. Confirm actual API signatures and examples through catalog search.",
  "5. Inspect existing assets before importing anything.",
  "6. Import the supplied model into project assets without changing the source model.",
  "7. Inspect selected-scene node IDs and preserve geometry, hierarchy, materials, and transforms.",
  "8. Use non-skinned mesh node IDs for independent animation; keep transform-only IDs separate and never invent separation of fused geometry.",
  "9. Plan timings, camera, and lighting around those preserved nodes.",
  "10. Write bounded source with the expected revision hash and explicit control units, for example duration_ms=\"9000ms\".",
  "11. Obtain operator approval of the exact source SHA-256 for handwritten native source.",
  "12. Build only through the prepared private project runtime.",
  "13. Verify and examine defects rather than claiming success; use trace=\"cpu\" when GPU device loss or memory pressure requires it.",
  "14. Render and review previews, iterate, then request explicit final confirmation before final rendering.",
  "15. QA generated output using project-relative previews/<name> or renders/<name> paths and report actual findings and warnings.",
].join("\n");

export interface ServerOptions {
  readonly config?: DoctorConfig;
  readonly env?: OperatorEnvironment;
  readonly discovery?: BloodshotDiscovery;
  readonly discoveryOptions?: DiscoveryOptions;
  readonly jobManager?: JobManager;
}

export interface BloodshotRuntime {
  readonly config: DoctorConfig;
  readonly jobManager: JobManager;
  readonly createServer: () => McpServer;
}

function jsonRecord(value: unknown): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

function success(value: unknown): CallToolResult {
  const structuredContent = jsonRecord(value);
  return {
    content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
    structuredContent,
  };
}

function failure(error: unknown): CallToolResult {
  const code = error instanceof DiscoveryError ? error.code : "internal_error";
  const message = error instanceof DiscoveryError
    ? error.message.slice(0, 2_000)
    : "The discovery operation failed without exposing internal details.";
  const value = { error: { code, message } };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    structuredContent: value,
  };
}

async function guarded(operation: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return success(await operation());
  } catch (error) {
    return failure(error);
  }
}

const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export function registerDiscoveryTools(server: McpServer, discovery: BloodshotDiscovery): void {
  server.registerTool("bloodshot_status", {
    title: "Bloodshot environment status",
    description: "Run the bounded M1 readiness diagnostics and return evidence grouped as ready, missing, warnings, and unverified.",
    inputSchema: emptyInputSchema,
    annotations: readOnly,
  }, () => guarded(() => discovery.status()));

  server.registerTool("bloodshot_catalog_search", {
    title: "Search the warmed Bloodshot catalog",
    description: "Search actual catalog signatures and examples through the fixed Bloodshot CLI. Requires target/tool-catalog.exe to be warmed already.",
    inputSchema: catalogInputSchema,
    annotations: readOnly,
  }, (input) => guarded(() => discovery.catalogSearch(input)));

  server.registerTool("bloodshot_list_films", {
    title: "List Bloodshot example films",
    description: "List CLI-advertised examples and user projects with their validated group and repository-relative path.",
    inputSchema: emptyInputSchema,
    annotations: readOnly,
  }, () => guarded(async () => discovery.listFilms()));

  server.registerTool("bloodshot_inspect_film", {
    title: "Statically inspect a Bloodshot film",
    description: "Return bounded source and unevaluated static parameter controls for an example or user project. Never compiles or launches the film.",
    inputSchema: filmInputSchema,
    annotations: readOnly,
  }, ({ name }) => guarded(() => discovery.inspectFilm(name)));
}

export function createBloodshotServer(options: ServerOptions = {}): McpServer {
  const config = options.config ?? loadConfig(options.env ?? process.env);
  const discovery = options.discovery ?? new BloodshotDiscovery(config, {
    ...(options.env ? { env: options.env } : {}),
    ...options.discoveryOptions,
  });
  const server = new McpServer(
    { name: "bloodshot-mcp", version: "0.3.0" },
    { instructions: SERVER_INSTRUCTIONS },
  );
  registerDiscoveryTools(server, discovery);
  registerProjects(server, config);
  registerAssets(server, config);
  registerJobs(server, config, options.jobManager ?? new JobManager(config, prepareFilm));
  return server;
}

export function createBloodshotRuntime(options: ServerOptions = {}): BloodshotRuntime {
  const config = options.config ?? loadConfig(options.env ?? process.env);
  const jobManager = options.jobManager ?? new JobManager(config, prepareFilm);
  return {
    config,
    jobManager,
    createServer: () => createBloodshotServer({ ...options, config, jobManager }),
  };
}
