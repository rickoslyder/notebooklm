/**
 * Source Management Tool Definitions
 *
 * MCP tools for adding sources to NotebookLM notebooks,
 * creating notebooks, and bulk import operations.
 */

import { Tool } from "@modelcontextprotocol/sdk/types.js";

export const sourceManagementTools: Tool[] = [
  {
    name: "create_notebook",
    description: `Create a new NotebookLM notebook.

## Usage
Creates an empty notebook that you can then add sources to.

## Example
User: "Create a notebook for my React project"
→ Call create_notebook with title "React Project Documentation"

## Returns
- notebook_id: The ID of the created notebook
- url: Direct link to the notebook

## After Creation
After creating a notebook, you can:
1. Add it to the library with add_notebook
2. Add sources with add_source or add_sources_bulk
3. Start querying with ask_question`,
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Title for the new notebook (optional, defaults to 'Untitled Notebook')",
        },
      },
      required: [],
    },
  },
  {
    name: "add_source",
    description: `Add a source to a NotebookLM notebook.

## Source Types
- **URL**: Add a webpage (NotebookLM will crawl and extract content)
- **TEXT**: Add plain text content with a title
- **YOUTUBE**: Add a YouTube video (NotebookLM will use the transcript)

## Usage
1. First ensure you have a notebook_id (from create_notebook, list_notebooks, or the library)
2. Specify the source type and content
3. NotebookLM will process the source (may take a few seconds)

## Examples

### Add a URL
add_source({
  notebook_id: "abc123",
  type: "URL",
  url: "https://react.dev/learn"
})

### Add text content
add_source({
  notebook_id: "abc123",
  type: "TEXT",
  title: "Project Requirements",
  content: "The system shall support..."
})

### Add a YouTube video
add_source({
  notebook_id: "abc123",
  type: "YOUTUBE",
  url: "https://youtube.com/watch?v=dQw4w9WgXcQ"
})

## Limits
- Free tier: 50 sources per notebook
- Plus tier: 300 sources per notebook`,
    inputSchema: {
      type: "object",
      properties: {
        notebook_id: {
          type: "string",
          description: "The notebook ID to add the source to (from library or create_notebook)",
        },
        type: {
          type: "string",
          enum: ["URL", "TEXT", "YOUTUBE"],
          description: "The type of source to add",
        },
        url: {
          type: "string",
          description: "URL to add (required for URL and YOUTUBE types)",
        },
        title: {
          type: "string",
          description: "Title for text content (required for TEXT type)",
        },
        content: {
          type: "string",
          description: "Text content to add (required for TEXT type)",
        },
      },
      required: ["notebook_id", "type"],
    },
  },
  {
    name: "add_sources_bulk",
    description: `Add multiple sources to a notebook in a single operation.

## Performance
Much faster than calling add_source multiple times!
All sources are added in a single API call.

## Usage
Provide an array of sources, each with type and content.

## Example
add_sources_bulk({
  notebook_id: "abc123",
  sources: [
    { type: "URL", url: "https://react.dev/learn" },
    { type: "URL", url: "https://react.dev/reference" },
    { type: "YOUTUBE", url: "https://youtube.com/watch?v=..." }
  ]
})

## Limits
- Recommended: 10-20 sources per batch
- Maximum: ~50 sources per batch (API limit)`,
    inputSchema: {
      type: "object",
      properties: {
        notebook_id: {
          type: "string",
          description: "The notebook ID to add sources to",
        },
        sources: {
          type: "array",
          items: {
            type: "object",
            properties: {
              type: {
                type: "string",
                enum: ["URL", "TEXT", "YOUTUBE"],
              },
              url: {
                type: "string",
                description: "URL (for URL/YOUTUBE types)",
              },
              title: {
                type: "string",
                description: "Title (for TEXT type)",
              },
              content: {
                type: "string",
                description: "Content (for TEXT type)",
              },
            },
            required: ["type"],
          },
          description: "Array of sources to add",
        },
      },
      required: ["notebook_id", "sources"],
    },
  },
  {
    name: "list_notebook_sources",
    description: `List all sources in a specific notebook.

## Usage
Get details about sources already added to a notebook.

## Returns
Array of sources with:
- id: Source ID
- name: Source title/name
- type: URL, TEXT, or YOUTUBE

## Example
list_notebook_sources({ notebook_id: "abc123" })
→ [
    { id: "src1", name: "React Documentation", type: "URL" },
    { id: "src2", name: "Project Notes", type: "TEXT" }
  ]`,
    inputSchema: {
      type: "object",
      properties: {
        notebook_id: {
          type: "string",
          description: "The notebook ID to list sources for",
        },
      },
      required: ["notebook_id"],
    },
  },
  {
    name: "list_all_notebooks",
    description: `List all notebooks in your NotebookLM account.

## Usage
Get a list of all notebooks, not just those in your library.
This queries the NotebookLM API directly.

## Returns
Array of notebooks with:
- id: Notebook ID
- title: Notebook title
- emoji: Notebook emoji (if set)

## Note
This is different from list_notebooks which only shows library notebooks.
Use this to discover notebooks you haven't added to the library yet.`,
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "import_youtube_playlist",
    description: `Import all videos from a YouTube playlist into a notebook.

## Usage
Provide a YouTube playlist URL and the target notebook ID.
Each video in the playlist will be added as a separate source.

## Example
import_youtube_playlist({
  notebook_id: "abc123",
  playlist_url: "https://youtube.com/playlist?list=PLxxx",
  max_videos: 20
})

## Limits
- Default max: 50 videos
- Recommended: 20-30 videos per import
- Videos are added in bulk for performance`,
    inputSchema: {
      type: "object",
      properties: {
        notebook_id: {
          type: "string",
          description: "The notebook ID to add videos to",
        },
        playlist_url: {
          type: "string",
          description: "YouTube playlist URL",
        },
        max_videos: {
          type: "number",
          description: "Maximum number of videos to import (default: 50)",
        },
      },
      required: ["notebook_id", "playlist_url"],
    },
  },
  {
    name: "import_rss_feed",
    description: `Import articles from an RSS/Atom feed into a notebook.

## Usage
Provide an RSS or Atom feed URL and the target notebook ID.
Each article/entry will be added as a URL source.

## Example
import_rss_feed({
  notebook_id: "abc123",
  feed_url: "https://blog.example.com/feed.xml",
  max_items: 10
})

## Supported Formats
- RSS 2.0
- Atom 1.0

## Limits
- Default max: 20 items
- Recommended: 10-20 items per import`,
    inputSchema: {
      type: "object",
      properties: {
        notebook_id: {
          type: "string",
          description: "The notebook ID to add articles to",
        },
        feed_url: {
          type: "string",
          description: "RSS or Atom feed URL",
        },
        max_items: {
          type: "number",
          description: "Maximum number of items to import (default: 20)",
        },
      },
      required: ["notebook_id", "feed_url"],
    },
  },
];
