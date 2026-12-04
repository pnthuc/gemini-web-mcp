#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  askGemini,
  closeBrowserSession,
  getAuthStatus,
  listConversations,
  listModes,
  openBrowserSession,
  readConversation,
} from "./gemini.js";

const server = new McpServer({
  name: "gemini-web",
  version: "1.0.0",
});

function formatJsonResult(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function formatErrorResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `Error: ${message}`,
      },
    ],
  };
}

server.tool(
  "gemini_open_browser",
  "Open or switch the dedicated Chromium browser session at gemini.google.com. Use headless=false (default) once to sign in to Google visibly; afterward pass headless=true (or close the window) so all subsequent calls run silently in the background.",
  {
    headless: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "false (default) opens a visible window for 1-time Google login; true switches the browser to silent background headless mode."
      ),
  },
  async ({ headless }) => {
    try {
      const status = await openBrowserSession({ headless });
      return formatJsonResult(status);
    } catch (error) {
      return formatErrorResult(error);
    }
  }
);

server.tool(
  "gemini_close_browser",
  "Close the running Gemini Web CDP browser process. The next tool call will automatically start silently in background headless mode using the saved profile.",
  {},
  async () => {
    try {
      const result = await closeBrowserSession();
      return formatJsonResult(result);
    } catch (error) {
      return formatErrorResult(error);
    }
  }
);

server.tool(
  "gemini_auth_status",
  "Check whether the Gemini Web CDP browser session is running, signed in, and ready for reading conversations or sending prompts.",
  {
    auto_launch: z
      .boolean()
      .optional()
      .default(false)
      .describe("If true, launch the dedicated browser automatically when it is not running."),
  },
  async ({ auto_launch }) => {
    try {
      const status = await getAuthStatus({ autoLaunch: auto_launch });
      return formatJsonResult(status);
    } catch (error) {
      return formatErrorResult(error);
    }
  }
);

server.tool(
  "gemini_list_conversations",
  "List existing conversations from the Gemini Web sidebar, with optional keyword search and pagination scrolling.",
  {
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .default(20)
      .describe("Maximum number of conversations to return (1-100)."),
    query: z
      .string()
      .optional()
      .describe("Optional case-insensitive substring filter applied to conversation titles or IDs."),
    scroll_more: z
      .number()
      .int()
      .min(0)
      .max(10)
      .optional()
      .default(0)
      .describe("Number of times to scroll down the sidebar to load older conversations (0-10)."),
  },
  async ({ limit, query, scroll_more }) => {
    try {
      const result = await listConversations({
        limit,
        query,
        scrollMore: scroll_more,
      });
      return formatJsonResult(result);
    } catch (error) {
      return formatErrorResult(error);
    }
  }
);

server.tool(
  "gemini_read_conversation",
  "Read turns (user prompts and Gemini Markdown responses) from an existing Gemini Web conversation by ID/URL, or from the currently open conversation if omitted.",
  {
    conversation_id: z
      .string()
      .optional()
      .describe(
        "Hex conversation ID (e.g. 'f831a4b310c69e0f'), 'c_<id>', or full gemini.google.com/app/<id> URL. Omit to read the currently open conversation."
      ),
    load_full_history: z
      .boolean()
      .optional()
      .default(false)
      .describe("If true, scroll to the top of the conversation to load older turns before reading."),
    last_n_turns: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("Optional limit to return only the last N turns."),
    include_thoughts: z
      .boolean()
      .optional()
      .default(false)
      .describe("If true, also include visible thinking/thought text when present."),
  },
  async ({ conversation_id, load_full_history, last_n_turns, include_thoughts }) => {
    try {
      const result = await readConversation({
        conversationId: conversation_id,
        loadFullHistory: load_full_history,
        lastNTurns: last_n_turns,
        includeThoughts: include_thoughts,
      });
      return formatJsonResult(result);
    } catch (error) {
      return formatErrorResult(error);
    }
  }
);

server.tool(
  "gemini_list_modes",
  "List the currently selected and available Gemini Web modes/models (e.g. Auto, Fast, Thinking, Pro) from the mode switcher menu.",
  {},
  async () => {
    try {
      const result = await listModes();
      return formatJsonResult(result);
    } catch (error) {
      return formatErrorResult(error);
    }
  }
);

server.tool(
  "gemini_ask",
  "Send a prompt (e.g. brainstorming, research, critique, drafting) to Gemini Web, wait for the complete response, and return clean Markdown output plus the conversation ID for follow-up turns.",
  {
    prompt: z
      .string()
      .min(1)
      .describe("The prompt text to send to Gemini Web (supports multi-line prompts)."),
    conversation_id: z
      .string()
      .optional()
      .describe(
        "Optional conversation ID or URL to continue an existing Gemini Web chat. If omitted and new_chat is true, starts a fresh chat."
      ),
    new_chat: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "When conversation_id is omitted: true (default) starts a fresh chat; false continues the currently open chat."
      ),
    mode: z
      .string()
      .optional()
      .describe(
        "Optional Gemini Web mode/model name to select before sending (partial case-insensitive match, e.g. 'Tự động', 'Tư duy', 'Pro', 'Thinking')."
      ),
    timeout_seconds: z
      .number()
      .int()
      .min(15)
      .max(600)
      .optional()
      .default(180)
      .describe("Maximum seconds to wait for Gemini Web to finish generating (default 180s)."),
    include_thoughts: z
      .boolean()
      .optional()
      .default(false)
      .describe("If true, also return visible thinking/thought text when present."),
  },
  async ({ prompt, conversation_id, new_chat, mode, timeout_seconds, include_thoughts }) => {
    try {
      const result = await askGemini({
        prompt,
        conversationId: conversation_id,
        newChat: new_chat,
        mode,
        timeoutSeconds: timeout_seconds,
        includeThoughts: include_thoughts,
      });
      return formatJsonResult(result);
    } catch (error) {
      return formatErrorResult(error);
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Fatal error starting gemini-web MCP server:", err);
  process.exit(1);
});
