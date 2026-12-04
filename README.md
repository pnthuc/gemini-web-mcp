# Gemini Web MCP Server

Local Model Context Protocol (MCP) server for fast, programmatic interaction with **Gemini Web (`gemini.google.com`)** over a real logged-in Chromium browser session (Chrome, Brave, or Microsoft Edge) via Chrome DevTools Protocol (CDP) with a persistent profile.

## How it works (Silent Headless Background Mode)
1. **Sign in once**: Call `gemini_open_browser` (`headless: false`) to open a dedicated real browser window and sign in to your Google account. Your session is saved locally in `.browser-profile/`.
2. **Run silently in the background**: Close that window (or call `gemini_open_browser` with `headless: true`). Every subsequent MCP call (`gemini_list_conversations`, `gemini_read_conversation`, `gemini_ask`, `gemini_list_modes`) automatically runs silently via `--headless=new` with **no visible window popping up**.

## Tools
- `gemini_open_browser` (`headless?: boolean`): Opens a visible browser window for 1-time Google sign-in, or switches to silent background headless mode (`headless: true`).
- `gemini_close_browser`: Closes the running CDP browser session cleanly.
- `gemini_auth_status`: Checks CDP connection, headless state, login status, active mode/model, and composer readiness.
- `gemini_list_conversations`: Lists conversations from the sidebar with optional search filtering (`query`) and scrolling (`scroll_more`).
- `gemini_read_conversation`: Extracts existing conversation turns as clean Markdown (code fences, headings, lists, tables).
- `gemini_list_modes`: Lists available Gemini Web modes/models from the mode picker.
- `gemini_ask`: Sends a prompt (fresh chat or continuing an existing `conversation_id`), optionally switches `mode`, waits for completion, and returns clean Markdown + `conversationId`.

## Quick Setup
```bash
npm install
npm run build
npm test
```

Register in your MCP config (`~/.gemini/config/mcp_config.json`):
```json
{
  "mcpServers": {
    "gemini-web": {
      "command": "node",
      "args": ["/absolute/path/to/gemini-web-mcp/dist/index.js"]
    }
  }
}
```

## Environment Variables (Optional)
- `GEMINI_WEB_CDP_PORT` (default: `9231`)
- `GEMINI_WEB_CDP_URL` (default: `http://127.0.0.1:9231`)
- `GEMINI_WEB_USER_DATA_DIR` (default: `./.browser-profile`)
- `GEMINI_WEB_BROWSER_PATH` (auto-detects Chrome, Brave, or Edge on Windows)
- `GEMINI_WEB_HEADLESS` (default: `true` for background auto-launch; set `false` to default to visible window)
