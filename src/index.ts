import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "./server.js";
import { logger } from "./logger.js";

const server = createMcpServer();
await server.connect(new StdioServerTransport());

logger.info({ message: "sportybet-mcp ready (stdio)" });
