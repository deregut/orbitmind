// Built-in tool definitions — shared so the server can advertise them to the
// model and the web UI can render permission/risk hints.

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
  risk: "safe" | "read" | "write" | "dangerous";
}

export const BUILTIN_TOOLS: ToolDefinition[] = [
  {
    name: "web_search",
    description: "Search the web. Returns title, URL and snippet results.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" }, max_results: { type: "integer" } },
    },
    risk: "read",
  },
  {
    name: "web_fetch",
    description: "Fetch a web page and convert to Markdown (main content).",
    parameters: {
      type: "object",
      properties: { url: { type: "string" }, max_chars: { type: "integer" } },
    },
    risk: "dangerous",
  },
  {
    name: "file_list",
    description: "List project files.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, recursive: { type: "boolean" } },
    },
    risk: "read",
  },
  {
    name: "file_read",
    description: "Read a project text file.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, offset: { type: "integer" }, length: { type: "integer" } },
    },
    risk: "read",
  },
  {
    name: "file_search",
    description: "Search project file text content.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" }, glob: { type: "string" } },
    },
    risk: "read",
  },
  {
    name: "file_write",
    description: "Create or overwrite a project text file.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" }, mode: { type: "string" } },
    },
    risk: "write",
  },
  {
    name: "file_edit",
    description: "Edit a file by string replacement.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" }, replace_all: { type: "boolean" } },
    },
    risk: "write",
  },
  {
    name: "file_delete",
    description: "Delete a project file",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
    },
    risk: "dangerous",
  },
  {
    name: "kb_search",
    description: "Retrieve relevant passages from the knowledge base (hybrid semantic + full-text search).",
    parameters: {
      type: "object",
      properties: { query: { type: "string" }, top_k: { type: "integer" }, collections: { type: "array" } },
    },
    risk: "read",
  },
  {
    name: "memory_search",
    description: "Search long-term memories (semantic or keyword search).",
    parameters: {
      type: "object",
      properties: { query: { type: "string" }, limit: { type: "integer" } },
    },
    risk: "read",
  },
  {
    name: "memory_save",
    description: "Save a long-term memory (user preference, fact, decision).",
    parameters: {
      type: "object",
      properties: { content: { type: "string" }, scope: { type: "string" } },
    },
    risk: "write",
  },
  {
    name: "memory_update",
    description: "Update a memory's content by id.",
    parameters: {
      type: "object",
      properties: { id: { type: "string" }, content: { type: "string" } },
    },
    risk: "write",
  },
  {
    name: "memory_delete",
    description: "Delete a memory.",
    parameters: {
      type: "object",
      properties: { id: { type: "string" } },
    },
    risk: "dangerous",
  },
  {
    name: "skill_load",
    description: "Load a Skills's full instructions and attached files.",
    parameters: {
      type: "object",
      properties: { name: { type: "string" }, path: { type: "string" } },
    },
    risk: "read",
  },
  {
    name: "skill_write",
    description: "Create or modify a Skill.",
    parameters: {
      type: "object",
      properties: { name: { type: "string" }, description: { type: "string" }, content: { type: "string" } },
    },
    risk: "write",
  },
  {
    name: "code_run",
    description: "Run code. language \"javascript\": server sandbox (QuickJS WASM, no network/filesystem). language \"python\": server sandbox (Pyodide WASM, no network/filesystem; numpy/pandas etc. auto-load from imports). Print results to stdout.",
    parameters: {
      type: "object",
      properties: {
        language: { type: "string", enum: ["javascript", "python"] },
        code: { type: "string" },
        timeoutSec: { type: "number" },
      },
      required: ["code"],
    },
    risk: "write",
  },
  {
    name: "http_request",
    description: "Send an HTTP request. Secret values are injected server-side and never shown.",
    parameters: {
      type: "object",
      properties: { method: { type: "string" }, url: { type: "string" }, headers: { type: "object" }, query: { type: "object" }, body: { type: "object" }, bodyType: { type: "string" } },
    },
    risk: "dangerous",
  },
  {
    name: "image_generate",
    description: "Generate an image from a text prompt with the configured image provider. Returns Markdown to display it.",
    parameters: {
      type: "object",
      properties: { prompt: { type: "string" }, size: { type: "string", description: "e.g. 1024x1024" } },
      required: ["prompt"],
    },
    risk: "write",
  },
  {
    name: "subagent",
    description: "Dispatch a sub-agent for one independent research/lookup task.",
    parameters: {
      type: "object",
      properties: { task: { type: "string" }, maxSteps: { type: "integer" } },
    },
    risk: "safe",
  },
  {
    name: "todo",
    description: "Manage a task list. Passing a complete list replaces the whole list.",
    parameters: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              content: { type: "string", description: "The task" },
              status: { type: "string", enum: ["pending", "in_progress", "done"] },
            },
            required: ["content"],
          },
        },
      },
      required: ["items"],
    },
    risk: "safe",
  },
  {
    name: "ask_user",
    description: "Ask the user a question and pause until they answer. Offer choices when there are a few clear options.",
    parameters: {
      type: "object",
      properties: { question: { type: "string" }, choices: { type: "array", items: { type: "string" } } },
      required: ["question"],
    },
    risk: "safe",
  },
  {
    name: "a2a_call",
    description: "Send a message to a registered remote agent over the A2A protocol and return its reply. Use the agent's name as configured in Console → Remote agents.",
    parameters: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Remote agent name or id" },
        message: { type: "string" },
        context_id: { type: "string", description: "Continue an earlier exchange (optional)" },
      },
      required: ["agent", "message"],
    },
    risk: "write",
  },
  {
    name: "mcp_call",
    description: "Call a tool offered by a configured external MCP server (executes a sub-task on that server).",
    parameters: {
      type: "object",
      properties: {
        server_id: { type: "string" },
        tool: { type: "string" },
        arguments: { type: "object" },
      },
    },
    risk: "write",
  },
];

export const TOOL_BY_NAME: Record<string, ToolDefinition> = Object.fromEntries(
  BUILTIN_TOOLS.map((t) => [t.name, t]),
);
