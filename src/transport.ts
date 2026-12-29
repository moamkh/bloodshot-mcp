import { createHash, timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createBloodshotRuntime } from "./server.js";

const LOOPBACK = "127.0.0.1";
const DEFAULT_HTTP_PORT = 3000;
const DEFAULT_BODY_LIMIT = 1024 * 1024;

export interface HttpTransportOptions {
  readonly token: string;
  readonly serverFactory?: () => McpServer;
  readonly maxBodyBytes?: number;
  readonly onShutdown?: () => Promise<void>;
}

function tokenDigest(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

export function requireOperatorToken(token: string | undefined): string {
  if (!token || token.length < 32 || Buffer.byteLength(token, "utf8") < 32 || /\s/.test(token)) {
    throw new Error("BLOODSHOT_HTTP_TOKEN must contain at least 32 non-whitespace characters for --http");
  }
  return token;
}

function authorized(header: string | undefined, token: string): boolean {
  const presented = /^Bearer ([^\s]+)$/.exec(header ?? "")?.[1];
  return presented !== undefined && timingSafeEqual(tokenDigest(presented), tokenDigest(token));
}

function validHost(req: IncomingMessage): boolean {
  const host = req.headers.host?.toLowerCase();
  const port = req.socket.localPort;
  return host === LOOPBACK || host === `${LOOPBACK}:${String(port)}`;
}

function validOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "http:"
      && parsed.host.toLowerCase() === req.headers.host?.toLowerCase()
      && validHost(req)
      && parsed.pathname === "/";
  } catch {
    return false;
  }
}

function response(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent || res.destroyed) return;
  const body = JSON.stringify({ error: message });
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

export function createHttpTransportServer(options: HttpTransportOptions): http.Server {
  const token = requireOperatorToken(options.token);
  const runtime = options.serverFactory ? undefined : createBloodshotRuntime();
  const serverFactory = options.serverFactory ?? runtime!.createServer;
  const onShutdown = options.onShutdown ?? (runtime ? () => runtime.jobManager.shutdown() : undefined);
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_BODY_LIMIT;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new Error("HTTP body limit must be a positive integer");
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      if (!validHost(req) || !validOrigin(req)) {
        response(res, 403, "Rejected Host or Origin");
        return;
      }
      if (!authorized(req.headers.authorization, token)) {
        res.setHeader("WWW-Authenticate", "Bearer");
        response(res, 401, "Unauthorized");
        return;
      }
      if (req.url !== "/mcp") {
        response(res, 404, "Not found");
        return;
      }
      if (req.method !== "POST") {
        res.setHeader("Allow", "POST");
        response(res, 405, "Only POST /mcp is supported");
        return;
      }

      const server = serverFactory();
      const transport = new StreamableHTTPServerTransport({
        enableJsonResponse: true,
        maxRequestBodySize: maxBodyBytes,
      });
      res.once("close", () => {
        void transport.close().finally(() => server.close()).catch(() => undefined);
      });
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res);
      } catch {
        response(res, 500, "MCP request failed");
        await transport.close().finally(() => server.close()).catch(() => undefined);
      }
    })().catch(() => response(res, 500, "MCP request failed"));
  });
  if (onShutdown) {
    server.once("close", () => void onShutdown().catch(() => undefined));
  }
  return server;
}

export async function listenHttp(
  options: HttpTransportOptions,
  port = DEFAULT_HTTP_PORT,
): Promise<http.Server> {
  const server = createHttpTransportServer(options);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, LOOPBACK, () => resolve());
  });
  return server;
}
