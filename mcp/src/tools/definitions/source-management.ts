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
  {
    name: "delete_source",
    description: `Delete a source from a NotebookLM notebook.

## Usage
Remove a source that's no longer needed from a notebook.
Use list_notebook_sources first to get the source ID.

## Example
delete_source({
  notebook_id: "abc123",
  source_id: "src456"
})

## Warning
This action cannot be undone. The source will be permanently removed.`,
    inputSchema: {
      type: "object",
      properties: {
        notebook_id: {
          type: "string",
          description: "The notebook ID containing the source",
        },
        source_id: {
          type: "string",
          description: "The source ID to delete (from list_notebook_sources)",
        },
      },
      required: ["notebook_id", "source_id"],
    },
  },
  {
    name: "delete_notebook_permanently",
    description: `Permanently delete a NotebookLM notebook.

## Usage
Delete a notebook from your NotebookLM account. This is different from
remove_notebook which only removes it from the local library.

## Warning
This action CANNOT be undone! The notebook and all its sources will be
permanently deleted from NotebookLM.

## Example
delete_notebook_permanently({
  notebook_id: "abc123"
})`,
    inputSchema: {
      type: "object",
      properties: {
        notebook_id: {
          type: "string",
          description: "The notebook ID to permanently delete",
        },
      },
      required: ["notebook_id"],
    },
  },
  {
    name: "generate_audio_overview",
    description: `Generate an Audio Overview (podcast-style discussion) for a notebook.

## What is Audio Overview?
NotebookLM's signature feature - it creates a podcast-style audio discussion
between two AI hosts who discuss your notebook's content in an engaging way.

## Usage
1. Provide a notebook_id (must have sources added)
2. Optionally customize the focus with a prompt
3. Wait for generation (typically 2-5 minutes)

## Example
generate_audio_overview({
  notebook_id: "abc123",
  custom_prompt: "Focus on the key differences between React hooks"
})

## Returns
- status: Generation status (generating, ready, error)
- audio_url: URL to the generated audio (when ready)
- duration_seconds: Audio length

## Limits
- Free tier: 3 Audio Overviews per day
- Generation time: 2-5 minutes`,
    inputSchema: {
      type: "object",
      properties: {
        notebook_id: {
          type: "string",
          description: "The notebook ID to generate Audio Overview for",
        },
        custom_prompt: {
          type: "string",
          description: "Optional prompt to customize the audio focus (e.g., 'Focus on security implications')",
        },
      },
      required: ["notebook_id"],
    },
  },
  {
    name: "get_audio_overview_status",
    description: `Check the status of Audio Overview generation for a notebook.

## Usage
After calling generate_audio_overview, use this to check if it's ready.

## Example
get_audio_overview_status({ notebook_id: "abc123" })

## Returns
- status: "none" | "generating" | "ready" | "error"
- has_audio: boolean
- message: Human-readable status message`,
    inputSchema: {
      type: "object",
      properties: {
        notebook_id: {
          type: "string",
          description: "The notebook ID to check audio status for",
        },
      },
      required: ["notebook_id"],
    },
  },
  {
    name: "rename_notebook",
    description: `Rename a NotebookLM notebook.

## Usage
Change the title of an existing notebook.

## Example
rename_notebook({
  notebook_id: "abc123",
  new_title: "React Best Practices v2"
})

## Note
This changes the notebook title in NotebookLM. If the notebook is in your
local library, you may also want to update it with update_notebook.`,
    inputSchema: {
      type: "object",
      properties: {
        notebook_id: {
          type: "string",
          description: "The notebook ID to rename",
        },
        new_title: {
          type: "string",
          description: "The new title for the notebook",
        },
      },
      required: ["notebook_id", "new_title"],
    },
  },
  {
    name: "rename_source",
    description: `Rename a source in a NotebookLM notebook.

## Usage
Change the display name of a source (useful for auto-generated names).

## Example
rename_source({
  notebook_id: "abc123",
  source_id: "src456",
  new_name: "React Hooks Documentation"
})`,
    inputSchema: {
      type: "object",
      properties: {
        notebook_id: {
          type: "string",
          description: "The notebook ID containing the source",
        },
        source_id: {
          type: "string",
          description: "The source ID to rename",
        },
        new_name: {
          type: "string",
          description: "The new name for the source",
        },
      },
      required: ["notebook_id", "source_id", "new_name"],
    },
  },
  {
    name: "get_notebook_details",
    description: `Get detailed information about a NotebookLM notebook.

## Usage
Retrieve comprehensive details including source count, audio status, and metadata.

## Example
get_notebook_details({ notebook_id: "abc123" })

## Returns
- title: Notebook title
- source_count: Number of sources
- has_audio_overview: Whether audio overview exists
- sources: List of source summaries`,
    inputSchema: {
      type: "object",
      properties: {
        notebook_id: {
          type: "string",
          description: "The notebook ID to get details for",
        },
      },
      required: ["notebook_id"],
    },
  },
  {
    name: "download_audio_overview",
    description: `Download the Audio Overview (podcast) MP3 file from a notebook.

## Usage
After generating an Audio Overview, use this to download the MP3 file.
The audio must be in "ready" status (check with get_audio_overview_status first).

## Example
download_audio_overview({
  notebook_id: "abc123",
  output_path: "/path/to/save/podcast.mp3"
})

## Returns
- success: Whether download succeeded
- file_path: Path to downloaded file
- file_size: Size in bytes

## Notes
- Audio Overview must be generated first
- File is typically 5-15 MB depending on length`,
    inputSchema: {
      type: "object",
      properties: {
        notebook_id: {
          type: "string",
          description: "The notebook ID to download audio from",
        },
        output_path: {
          type: "string",
          description: "File path to save the MP3 (optional, defaults to /tmp/notebooklm-audio-{id}.mp3)",
        },
      },
      required: ["notebook_id"],
    },
  },
  {
    name: "get_share_link",
    description: `Get a shareable link to a NotebookLM notebook.

## Usage
Generate a public share link that others can use to view the notebook.

## Example
get_share_link({ notebook_id: "abc123" })

## Returns
- share_url: The shareable URL
- is_public: Whether the notebook is publicly accessible

## Notes
- Share links allow read-only access
- Recipients need a Google account to view`,
    inputSchema: {
      type: "object",
      properties: {
        notebook_id: {
          type: "string",
          description: "The notebook ID to get share link for",
        },
      },
      required: ["notebook_id"],
    },
  },
  {
    name: "export_chat_history",
    description: `Export the chat conversation history from a notebook session.

## Usage
Save the Q&A conversation as markdown or plain text.

## Example
export_chat_history({
  notebook_id: "abc123",
  format: "markdown",
  output_path: "/path/to/chat.md"
})

## Returns
- success: Whether export succeeded
- message_count: Number of messages exported
- file_path: Path to exported file (if output_path provided)
- content: Chat content (if no output_path)

## Formats
- markdown: Formatted with headers and code blocks
- text: Plain text format`,
    inputSchema: {
      type: "object",
      properties: {
        notebook_id: {
          type: "string",
          description: "The notebook ID to export chat from",
        },
        format: {
          type: "string",
          enum: ["markdown", "text"],
          description: "Export format (default: markdown)",
        },
        output_path: {
          type: "string",
          description: "File path to save export (optional, returns content if not provided)",
        },
      },
      required: ["notebook_id"],
    },
  },
  {
    name: "create_note",
    description: `Create a saved note in a NotebookLM notebook.

## Usage
Save important information, responses, or custom text as a pinned note.
Notes appear in the notebook's Notes section and persist across sessions.

## Example
create_note({
  notebook_id: "abc123",
  content: "Key insight: The main themes are...",
  title: "Summary Notes"
})

## Returns
- success: Whether note was created
- note_id: ID of the created note

## Notes
- Notes are saved permanently in the notebook
- Can be used to save important Q&A responses
- Title is optional (NotebookLM may auto-generate)`,
    inputSchema: {
      type: "object",
      properties: {
        notebook_id: {
          type: "string",
          description: "The notebook ID to create note in",
        },
        content: {
          type: "string",
          description: "The note content (text or markdown)",
        },
        title: {
          type: "string",
          description: "Optional title for the note",
        },
      },
      required: ["notebook_id", "content"],
    },
  },
  {
    name: "list_notes",
    description: `List all saved notes in a NotebookLM notebook.

## Usage
Get all notes that have been saved in the notebook.

## Example
list_notes({ notebook_id: "abc123" })

## Returns
Array of notes with:
- id: Note ID
- title: Note title (if set)
- preview: First ~100 characters of content
- created_at: When the note was created`,
    inputSchema: {
      type: "object",
      properties: {
        notebook_id: {
          type: "string",
          description: "The notebook ID to list notes from",
        },
      },
      required: ["notebook_id"],
    },
  },
  {
    name: "delete_note",
    description: `Delete a saved note from a NotebookLM notebook.

## Usage
Remove a note that's no longer needed.
Use list_notes first to get the note ID.

## Example
delete_note({
  notebook_id: "abc123",
  note_id: "note456"
})

## Warning
This action cannot be undone. The note will be permanently deleted.`,
    inputSchema: {
      type: "object",
      properties: {
        notebook_id: {
          type: "string",
          description: "The notebook ID containing the note",
        },
        note_id: {
          type: "string",
          description: "The note ID to delete (from list_notes)",
        },
      },
      required: ["notebook_id", "note_id"],
    },
  },
];
