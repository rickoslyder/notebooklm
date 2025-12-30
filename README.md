# NotebookLM Tools

A collection of tools for interacting with Google NotebookLM, including a Chrome extension and an enhanced MCP (Model Context Protocol) server.

## Project Structure

```
notebooklm/
├── extension/          # Chrome extension for NotebookLM
├── mcp/                # Enhanced MCP server for Claude Code integration
└── refs/               # Reference implementations from other extensions
```

## MCP Server (Enhanced)

An enhanced fork of [notebooklm-mcp](https://github.com/PleasePrompto/notebooklm-mcp) with additional features for programmatic notebook and source management.

### Features

**Original Features:**
- Session-based contextual conversations with Gemini 2.5
- Auto re-login on session expiry
- Human-like typing and mouse movements
- Persistent browser fingerprint
- Stealth mode with Patchright

**Enhanced Features:**
- Direct API client using reverse-engineered BatchExecute RPC
- Create notebooks programmatically
- Add sources (URL, Text, YouTube) individually or in bulk
- Import YouTube playlists
- Import RSS/Atom feeds
- List all notebooks and their sources

### New MCP Tools

| Tool | Description |
|------|-------------|
| `create_notebook` | Create a new NotebookLM notebook |
| `add_source` | Add a single source (URL, Text, or YouTube) |
| `add_sources_bulk` | Add multiple sources at once |
| `list_notebook_sources` | List all sources in a notebook |
| `list_all_notebooks` | List all notebooks in your account |
| `import_youtube_playlist` | Import videos from a YouTube playlist |
| `import_rss_feed` | Import articles from an RSS/Atom feed |

### Installation

```bash
cd mcp
npm install
npm run build
```

### Usage with Claude Code

```bash
# Add as an MCP server
claude mcp add notebooklm-enhanced node /path/to/mcp/dist/index.js

# Or run directly
npx notebooklm-mcp-enhanced
```

### Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `NOTEBOOK_URL` | Default NotebookLM notebook URL | - |
| `AUTO_LOGIN_ENABLED` | Enable automatic login | `false` |
| `LOGIN_EMAIL` | Google email for auto-login | - |
| `LOGIN_PASSWORD` | Google password for auto-login | - |
| `HEADLESS` | Run browser in headless mode | `true` |
| `MAX_SESSIONS` | Maximum concurrent sessions | `10` |
| `SESSION_TIMEOUT` | Session timeout in seconds | `900` |

## Chrome Extension

A Chrome extension for enhanced NotebookLM functionality.

### Features

- Add sources via popup UI
- Bulk import from open tabs
- YouTube playlist import
- RSS feed import
- Export sources and flashcards

### Building

```bash
cd extension
npm install
npm run build
```

Load the `dist/` folder as an unpacked extension in Chrome.

## API Reference

The MCP uses NotebookLM's internal BatchExecute RPC API:

| RPC ID | Operation |
|--------|-----------|
| `CCqFvf` | Create notebook |
| `wXbhsf` | List notebooks |
| `izAoDd` | Add source |
| `rLM1Ne` | Get notebook sources |
| `WWINqb` | Delete notebook |

## License

MIT

## Credits

- Original MCP: [PleasePrompto/notebooklm-mcp](https://github.com/PleasePrompto/notebooklm-mcp)
- Reference extensions in `refs/` folder from various Chrome Web Store authors
