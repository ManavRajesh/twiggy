import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  extractBearerToken,
  getUserFromBearerOrSession,
} from "@/core/auth/service";
import {
  TWIGGY_TOOLS,
  runTwiggyTool,
  type TwiggyToolDefinition,
} from "@/core/tools";
import { getDb } from "@/db";
import { corsPreflight, withCors } from "../_lib/cors";

export const dynamic = "force-dynamic";
const CORS_METHODS = "GET, POST, DELETE, OPTIONS";

function unauthorizedResponse(): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: {
        code: -32001,
        message: "Unauthorized: valid Authorization Bearer token required",
      },
      id: null,
    }),
    {
      status: 401,
      headers: {
        "Content-Type": "application/json",
        "WWW-Authenticate": 'Bearer realm="twiggy-mcp"',
      },
    },
  );
}

function methodNotAllowedResponse(): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Method not allowed in stateless MCP mode",
      },
      id: null,
    }),
    {
      status: 405,
      headers: {
        "Content-Type": "application/json",
        Allow: "POST",
      },
    },
  );
}

function createMcpServerForUser(userId: string): McpServer {
  const db = getDb();
  const server = new McpServer({
    name: "twiggy-mcp",
    version: "0.1.0",
  });

  for (const tool of TWIGGY_TOOLS) {
    const typedTool = tool as unknown as TwiggyToolDefinition;
    server.registerTool(
      typedTool.name,
      {
        title: typedTool.title,
        description: typedTool.description,
        inputSchema: typedTool.inputSchema,
        outputSchema: typedTool.outputSchema,
        annotations: typedTool.annotations,
      },
      async (args: unknown) => {
        const result = await runTwiggyTool(typedTool, db, userId, args);
        return result;
      },
    );
  }

  return server;
}

export async function POST(request: Request): Promise<Response> {
  if (!extractBearerToken(request)) {
    return withCors(unauthorizedResponse(), CORS_METHODS);
  }

  const db = getDb();
  const user = await getUserFromBearerOrSession(request, db, {
    bearerOnly: true,
  });
  if (!user) {
    return withCors(unauthorizedResponse(), CORS_METHODS);
  }

  const server = createMcpServerForUser(user.id);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  try {
    await server.connect(transport);
    return withCors(await transport.handleRequest(request), CORS_METHODS);
  } finally {
    await server.close().catch(() => {});
  }
}

export async function GET(): Promise<Response> {
  return withCors(methodNotAllowedResponse(), CORS_METHODS);
}

export async function DELETE(): Promise<Response> {
  return withCors(methodNotAllowedResponse(), CORS_METHODS);
}

export async function OPTIONS(): Promise<Response> {
  return corsPreflight(CORS_METHODS);
}
