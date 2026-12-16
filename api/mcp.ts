import type { VercelRequest, VercelResponse } from "@vercel/node";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpServer } from "../src/server.js";
import { logger } from "../src/logger.js";

const MAX_BODY_BYTES = 4 * 1024 * 1024;

class RequestBodyTooLargeError extends Error {}

function jsonRpcError(code: number, message: string) {
  return {
    jsonrpc: "2.0",
    id: null,
    error: { code, message },
  };
}

async function readJsonBody(req: VercelRequest): Promise<unknown> {
  const body: unknown = req.body;

  if (body !== undefined) {
    if (typeof body === "string" || Buffer.isBuffer(body)) {
      const rawBody = body.toString();
      if (Buffer.byteLength(rawBody) > MAX_BODY_BYTES) {
        throw new RequestBodyTooLargeError();
      }
      return JSON.parse(rawBody);
    }
    return body;
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new RequestBodyTooLargeError();
    }
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse,
): Promise<void> {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res
      .status(405)
      .json(jsonRpcError(-32600, "Method not allowed. MCP uses POST."));
    return;
  }

  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    if (error instanceof SyntaxError) {
      res.status(400).json(jsonRpcError(-32700, "Parse error"));
    } else if (error instanceof RequestBodyTooLargeError) {
      res.status(413).json(jsonRpcError(-32600, "Request body too large"));
    } else {
      logger.error({
        message: "Failed to read MCP request body",
        errorCode: "INTERNAL",
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json(jsonRpcError(-32603, "Internal server error"));
    }
    return;
  }

  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (error) {
    logger.error({
      message: "Failed to handle MCP request",
      errorCode: "INTERNAL",
      error: error instanceof Error ? error.message : String(error),
    });
    if (!res.headersSent) {
      res.status(500).json(jsonRpcError(-32603, "Internal server error"));
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

export const config = {
  api: {
    bodyParser: false,
  },
};
