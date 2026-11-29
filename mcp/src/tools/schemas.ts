/**
 * Strict Zod Runtime Validation Schemas for All MCP Tools
 *
 * Eliminates all unchecked `args as { ... }` casts in MCP tool dispatch and
 * enforces bounded sizes, valid IDs, and canonical URL policies from core/security-policy.ts.
 */

import { z } from "zod";
import {
  isValidEntityId,
  isValidNotebookId,
  isValidSessionId,
  SECURITY_LIMITS,
  validateUrlForProfile,
} from "../core/security-policy.js";

const notebookIdSchema = z
  .string()
  .trim()
  .min(1, "notebook_id is required")
  .max(SECURITY_LIMITS.maxNotebookIdLen)
  .refine(isValidNotebookId, "Invalid notebook_id format");

const sessionIdSchema = z
  .string()
  .trim()
  .min(1, "session_id is required")
  .max(SECURITY_LIMITS.maxSessionIdLen)
  .refine(isValidSessionId, "Invalid session_id format");

const entityIdSchema = z
  .string()
  .trim()
  .min(1, "ID is required")
  .max(256)
  .refine(
    isValidEntityId,
    "Invalid ID format (only alphanumeric characters, '.', '_', '-' allowed)"
  );

const notebooklmUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine(
    (u) => validateUrlForProfile(u, "notebooklm").ok,
    "URL must be an HTTPS notebooklm.google.com URL"
  );

const publicUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine(
    (u) => validateUrlForProfile(u, "public_http_or_https").ok,
    "URL must be a valid public HTTP/HTTPS URL"
  );

const publicHttpsUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine(
    (u) => validateUrlForProfile(u, "public_https").ok,
    "URL must be a valid public HTTPS URL"
  );

const youtubeUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine(
    (u) => validateUrlForProfile(u, "youtube").ok,
    "URL must be a valid HTTPS YouTube URL"
  );

const browserOptionsSchema = z
  .object({
    show: z.boolean().optional(),
    headless: z.boolean().optional(),
    timeout_ms: z.number().finite().int().min(1000).max(300_000).optional(),
    stealth: z
      .object({
        enabled: z.boolean().optional(),
        random_delays: z.boolean().optional(),
        human_typing: z.boolean().optional(),
        mouse_movements: z.boolean().optional(),
        typing_wpm_min: z.number().finite().int().min(20).max(1000).optional(),
        typing_wpm_max: z.number().finite().int().min(20).max(1000).optional(),
        delay_min_ms: z.number().finite().int().min(0).max(30_000).optional(),
        delay_max_ms: z.number().finite().int().min(0).max(60_000).optional(),
      })
      .strict()
      .optional(),
    viewport: z
      .object({
        width: z.number().finite().int().min(320).max(7680).optional(),
        height: z.number().finite().int().min(240).max(4320).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .optional();

const sourceItemSchema = z
  .object({
    type: z.enum(["URL", "TEXT", "YOUTUBE"]),
    url: z.string().trim().max(4096).optional(),
    title: z.string().max(SECURITY_LIMITS.maxTitleChars).optional(),
    content: z.string().max(SECURITY_LIMITS.maxTextSourceChars).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.type === "URL") {
      if (!val.url || !validateUrlForProfile(val.url, "public_http_or_https").ok) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Valid public HTTP/HTTPS url is required for URL source",
          path: ["url"],
        });
      }
    } else if (val.type === "YOUTUBE") {
      if (!val.url || !validateUrlForProfile(val.url, "youtube").ok) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Valid HTTPS YouTube url is required for YOUTUBE source",
          path: ["url"],
        });
      }
    } else if (val.type === "TEXT") {
      if (!val.content || val.content.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Non-empty content is required for TEXT source",
          path: ["content"],
        });
      }
    }
  });

const emptyArgsSchema = z.object({}).passthrough();

export const TOOL_SCHEMAS = {
  ask_question: z.object({
    question: z.string().trim().min(1).max(SECURITY_LIMITS.maxQuestionChars),
    session_id: sessionIdSchema.optional(),
    notebook_id: notebookIdSchema.optional(),
    notebook_url: notebooklmUrlSchema.optional(),
    show_browser: z.boolean().optional(),
    browser_options: browserOptionsSchema,
  }),
  add_notebook: z.object({
    url: notebooklmUrlSchema,
    name: z.string().trim().min(1).max(SECURITY_LIMITS.maxTitleChars),
    description: z.string().trim().min(1).max(SECURITY_LIMITS.maxDescriptionChars),
    topics: z.array(z.string().trim().min(1).max(100)).min(1).max(SECURITY_LIMITS.maxTopicsCount),
    content_types: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
    use_cases: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
    tags: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
  }),
  list_notebooks: emptyArgsSchema,
  get_notebook: z.object({ id: notebookIdSchema }),
  select_notebook: z.object({ id: notebookIdSchema }),
  update_notebook: z.object({
    id: notebookIdSchema,
    name: z.string().trim().min(1).max(SECURITY_LIMITS.maxTitleChars).optional(),
    description: z.string().trim().min(1).max(SECURITY_LIMITS.maxDescriptionChars).optional(),
    topics: z.array(z.string().trim().min(1).max(100)).max(SECURITY_LIMITS.maxTopicsCount).optional(),
    content_types: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
    use_cases: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
    tags: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
    url: notebooklmUrlSchema.optional(),
  }),
  remove_notebook: z.object({ id: notebookIdSchema }),
  search_notebooks: z.object({
    query: z.string().trim().min(1).max(500),
  }),
  get_library_stats: emptyArgsSchema,
  list_sessions: emptyArgsSchema,
  close_session: z.object({ session_id: sessionIdSchema }),
  reset_session: z.object({ session_id: sessionIdSchema }),
  get_health: emptyArgsSchema,
  setup_auth: z.object({
    show_browser: z.boolean().optional(),
    browser_options: browserOptionsSchema,
  }),
  re_auth: z.object({
    show_browser: z.boolean().optional(),
    browser_options: browserOptionsSchema,
  }),
  cleanup_data: z.object({
    confirm: z.boolean(),
    preserve_library: z.boolean().optional(),
  }),
  create_notebook: z.object({
    title: z.string().max(SECURITY_LIMITS.maxTitleChars).optional(),
  }),
  add_source: z
    .object({
      notebook_id: notebookIdSchema,
      type: z.enum(["URL", "TEXT", "YOUTUBE"]),
      url: z.string().trim().max(4096).optional(),
      title: z.string().max(SECURITY_LIMITS.maxTitleChars).optional(),
      content: z.string().max(SECURITY_LIMITS.maxTextSourceChars).optional(),
    })
    .superRefine((val, ctx) => {
      if (val.type === "URL") {
        if (!val.url || !validateUrlForProfile(val.url, "public_http_or_https").ok) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Valid public HTTP/HTTPS url is required for URL source",
            path: ["url"],
          });
        }
      } else if (val.type === "YOUTUBE") {
        if (!val.url || !validateUrlForProfile(val.url, "youtube").ok) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Valid HTTPS YouTube url is required for YOUTUBE source",
            path: ["url"],
          });
        }
      } else if (val.type === "TEXT") {
        if (!val.content || val.content.length === 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Non-empty content is required for TEXT source",
            path: ["content"],
          });
        }
      }
    }),
  add_sources_bulk: z.object({
    notebook_id: notebookIdSchema,
    sources: z
      .array(sourceItemSchema)
      .min(1, "At least one source is required")
      .max(
        SECURITY_LIMITS.maxBulkSources,
        `At most ${SECURITY_LIMITS.maxBulkSources} sources allowed per batch`
      ),
  }),
  list_notebook_sources: z.object({ notebook_id: notebookIdSchema }),
  list_all_notebooks: emptyArgsSchema,
  import_youtube_playlist: z.object({
    notebook_id: notebookIdSchema,
    playlist_url: youtubeUrlSchema,
    max_videos: z
      .number()
      .finite()
      .int()
      .min(1)
      .max(SECURITY_LIMITS.maxPlaylistVideos)
      .optional(),
  }),
  import_rss_feed: z.object({
    notebook_id: notebookIdSchema,
    feed_url: publicHttpsUrlSchema,
    max_items: z
      .number()
      .finite()
      .int()
      .min(1)
      .max(SECURITY_LIMITS.maxRssItems)
      .optional(),
  }),
  delete_source: z.object({
    notebook_id: notebookIdSchema,
    source_id: entityIdSchema,
  }),
  delete_notebook_permanently: z.object({ notebook_id: notebookIdSchema }),
  generate_audio_overview: z.object({
    notebook_id: notebookIdSchema,
    custom_prompt: z.string().max(5000).optional(),
  }),
  get_audio_overview_status: z.object({ notebook_id: notebookIdSchema }),
  rename_notebook: z.object({
    notebook_id: notebookIdSchema,
    new_title: z.string().trim().min(1).max(SECURITY_LIMITS.maxTitleChars),
  }),
  rename_source: z.object({
    notebook_id: notebookIdSchema,
    source_id: entityIdSchema,
    new_name: z.string().trim().min(1).max(SECURITY_LIMITS.maxTitleChars),
  }),
  get_notebook_details: z.object({ notebook_id: notebookIdSchema }),
  download_audio_overview: z.object({
    notebook_id: notebookIdSchema,
    output_path: z.string().trim().min(1).max(1024).optional(),
  }),
  get_share_link: z.object({ notebook_id: notebookIdSchema }),
  export_chat_history: z.object({
    notebook_id: notebookIdSchema,
    format: z.enum(["markdown", "text"]).optional(),
    output_path: z.string().trim().min(1).max(1024).optional(),
  }),
  create_note: z.object({
    notebook_id: notebookIdSchema,
    content: z.string().min(1).max(SECURITY_LIMITS.maxNoteChars),
    title: z.string().max(SECURITY_LIMITS.maxTitleChars).optional(),
  }),
  list_notes: z.object({ notebook_id: notebookIdSchema }),
  delete_note: z.object({
    notebook_id: notebookIdSchema,
    note_id: entityIdSchema,
  }),
} as const;

export type ValidatedToolName = keyof typeof TOOL_SCHEMAS;

export function parseToolArgs<K extends ValidatedToolName>(
  toolName: K,
  rawArgs: unknown
): z.infer<(typeof TOOL_SCHEMAS)[K]> {
  if (!Object.hasOwn(TOOL_SCHEMAS, toolName)) {
    throw new Error(`Unknown tool: ${String(toolName)}`);
  }
  const schema = TOOL_SCHEMAS[toolName];
  const normalizedInput = rawArgs === undefined ? {} : rawArgs;
  const parsed = schema.safeParse(normalizedInput);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "arguments"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid arguments for ${toolName}: ${details}`);
  }
  return parsed.data as z.infer<(typeof TOOL_SCHEMAS)[K]>;
}

/**
 * Extract optional MCP progress token safely without `any`.
 */
export function extractProgressToken(rawArgs: unknown): string | number | undefined {
  if (!rawArgs || typeof rawArgs !== "object") return undefined;
  const meta = (rawArgs as Record<string, unknown>)._meta;
  if (!meta || typeof meta !== "object") return undefined;
  const token = (meta as Record<string, unknown>).progressToken;
  if (typeof token === "string" || typeof token === "number") {
    return token;
  }
  return undefined;
}

export { publicUrlSchema };
