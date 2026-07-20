import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import * as fs from "fs/promises";
import * as path from "path";
// 1. Enforce the secure root directory
const VAULT_ROOT = process.env.OBSIDIAN_VAULT_PATH;
if (!VAULT_ROOT) {
    console.error("Error: OBSIDIAN_VAULT_PATH environment variable is required.");
    process.exit(1);
}
// Helper to resolve paths safely and prevent directory traversal (e.g., ../../../)
function safeResolve(subPath) {
    const resolved = path.resolve(VAULT_ROOT, subPath);
    if (!resolved.startsWith(path.resolve(VAULT_ROOT))) {
        throw new Error("Security Violation: Attempted directory traversal outside vault root.");
    }
    return resolved;
}
const server = new Server({
    name: "obsidian-vault-manager",
    version: "1.0.0",
}, {
    capabilities: {
        tools: {},
    },
});
// 2. Define the tools available to Claude
server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
        tools: [
            {
                name: "read_note",
                description: "Read the full markdown content of a specific note in the Obsidian vault.",
                inputSchema: {
                    type: "object",
                    properties: {
                        notePath: { type: "string", description: "Relative path to the note (e.g., 'Projects/AI-Brain.md')" },
                    },
                    required: ["notePath"],
                },
            },
            {
                name: "write_note",
                description: "Create a new note or overwrite an existing note with fresh content.",
                inputSchema: {
                    type: "object",
                    properties: {
                        notePath: { type: "string", description: "Relative path (e.g., 'Inbox/NewNote.md')" },
                        content: { type: "string", description: "Full Markdown text string, including optional YAML frontmatter" },
                    },
                    required: ["notePath", "content"],
                },
            },
            {
                name: "append_note",
                description: "Append content to the end of an existing note without modifying current text.",
                inputSchema: {
                    type: "object",
                    properties: {
                        notePath: { type: "string", description: "Relative path to the note" },
                        content: { type: "string", description: "The markdown content to append" },
                    },
                    required: ["notePath", "content"],
                },
            }
        ],
    };
});
// 3. Handle tool execution requests
server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    try {
        switch (name) {
            case "read_note": {
                const { notePath } = z.object({ notePath: z.string() }).parse(args);
                const fullPath = safeResolve(notePath);
                const data = await fs.readFile(fullPath, "utf-8");
                return { content: [{ type: "text", text: data }] };
            }
            case "write_note": {
                const { notePath, content } = z.object({ notePath: z.string(), content: z.string() }).parse(args);
                const fullPath = safeResolve(notePath);
                // Automatically create parent subdirectories if they don't exist yet
                await fs.mkdir(path.dirname(fullPath), { recursive: true });
                await fs.writeFile(fullPath, content, "utf-8");
                return { content: [{ type: "text", text: `Successfully wrote note to ${notePath}` }] };
            }
            case "append_note": {
                const { notePath, content } = z.object({ notePath: z.string(), content: z.string() }).parse(args);
                const fullPath = safeResolve(notePath);
                await fs.appendFile(fullPath, `\n${content}`, "utf-8");
                return { content: [{ type: "text", text: `Successfully appended content to ${notePath}` }] };
            }
            default:
                throw new Error(`Unknown tool: ${name}`);
        }
    }
    catch (error) {
        return {
            isError: true,
            content: [{ type: "text", text: error.message || "An error occurred during tool execution." }],
        };
    }
});
// 4. Connect the transport layer over standard I/O
async function main() {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error("Obsidian MCP server running on stdio");
}
main().catch((error) => {
    console.error("Server crashed:", error);
    process.exit(1);
});
