import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type http from "node:http";
import { createBloodshotRuntime } from "./server.js";
import { listenHttp, requireOperatorToken } from "./transport.js";

function closeHttp(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args[0] !== undefined && args[0] !== "--http")) {
    console.error("Usage: npm start [-- --http]");
    process.exitCode = 2;
    return;
  }

  const runtime = createBloodshotRuntime();
  if (args[0] === "--http") {
    const token = requireOperatorToken(process.env.BLOODSHOT_HTTP_TOKEN);
    const server = await listenHttp({
      token,
      serverFactory: runtime.createServer,
      onShutdown: () => runtime.jobManager.shutdown(),
    });
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      void runtime.jobManager.shutdown()
        .finally(() => closeHttp(server))
        .catch(() => undefined);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    const address = server.address();
    if (address && typeof address === "object") {
      console.error(`Bloodshot MCP listening on http://127.0.0.1:${address.port}/mcp`);
    }
    return;
  }

  const server = runtime.createServer();
  let shutdown: Promise<void> | undefined;
  const stopJobs = () => {
    shutdown ??= runtime.jobManager.shutdown();
    return shutdown;
  };
  server.server.onclose = () => {
    void stopJobs().catch(() => undefined);
  };
  const stop = () => {
    void stopJobs()
      .finally(() => server.close())
      .catch(() => undefined);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await server.connect(new StdioServerTransport());
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : "Unknown startup failure";
  console.error(message.slice(0, 500));
  process.exitCode = 1;
}
