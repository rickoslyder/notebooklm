/**
 * Bulk Import Utilities
 *
 * Utilities for importing content from RSS feeds and other bulk sources.
 * Based on the Chrome extension implementation.
 */

import { JSDOM } from "jsdom";
import type { BulkImportItem } from "../api/types.js";
import { isYouTubeVideo } from "./youtube-parser.js";
import { log } from "./logger.js";

/**
 * Parse RSS/Atom feed and extract article URLs
 */
export async function parseRSSFeed(feedUrl: string): Promise<BulkImportItem[]> {
  log.info(`📰 Parsing RSS feed: ${feedUrl}`);

  try {
    const response = await fetch(feedUrl);
    if (!response.ok) {
      throw new Error(`Failed to fetch RSS feed: ${response.statusText}`);
    }

    const text = await response.text();

    // Parse XML using JSDOM
    const dom = new JSDOM(text, { contentType: "text/xml" });
    const doc = dom.window.document;

    // Check for parsing errors
    const parserError = doc.querySelector("parsererror");
    if (parserError) {
      throw new Error("Failed to parse feed XML. Invalid format.");
    }

    // Detect feed type (RSS or Atom)
    const isAtom = doc.querySelector("feed") !== null;

    let items: BulkImportItem[];

    if (isAtom) {
      items = parseAtomFeed(doc);
    } else {
      items = parseRSSItems(doc);
    }

    if (items.length === 0) {
      throw new Error("No items found in feed.");
    }

    log.success(`✅ Extracted ${items.length} items from feed`);
    return items;
  } catch (error) {
    log.error(`❌ Failed to parse RSS feed: ${error}`);
    throw error;
  }
}

/**
 * Parse RSS 2.0 feed items
 */
function parseRSSItems(doc: globalThis.Document): BulkImportItem[] {
  const items: BulkImportItem[] = [];
  const itemElements = doc.querySelectorAll("item");

  itemElements.forEach((item: Element, index: number) => {
    const title = item.querySelector("title")?.textContent?.trim() || "Untitled";
    const link = item.querySelector("link")?.textContent?.trim();
    const description = item.querySelector("description")?.textContent?.trim();

    if (link) {
      items.push({
        id: `rss-${index}`,
        title,
        url: link,
        type: isYouTubeVideo(link) ? "YOUTUBE" : "URL",
        description: description ? truncate(description, 200) : undefined,
        selected: false,
      });
    }
  });

  return items;
}

/**
 * Parse Atom feed entries
 */
function parseAtomFeed(doc: globalThis.Document): BulkImportItem[] {
  const items: BulkImportItem[] = [];
  const entries = doc.querySelectorAll("entry");

  entries.forEach((entry: Element, index: number) => {
    const title = entry.querySelector("title")?.textContent?.trim() || "Untitled";
    const link = entry.querySelector("link")?.getAttribute("href");
    const summary = entry.querySelector("summary")?.textContent?.trim();

    if (link) {
      items.push({
        id: `atom-${index}`,
        title,
        url: link,
        type: isYouTubeVideo(link) ? "YOUTUBE" : "URL",
        description: summary ? truncate(summary, 200) : undefined,
        selected: false,
      });
    }
  });

  return items;
}

/**
 * Parse RSS feed using browser context
 * This is used when we need to fetch from within the MCP browser session
 */
export async function parseRSSFeedInBrowser(
  page: any,
  feedUrl: string
): Promise<BulkImportItem[]> {
  log.info(`📰 Parsing RSS feed in browser: ${feedUrl}`);

  try {
    const result = await page.evaluate(async (url: string) => {
      try {
        const response = await fetch(url);
        if (!response.ok) {
          return { success: false, error: `Fetch failed: ${response.status}` };
        }

        const text = await response.text();

        // Parse XML
        const parser = new DOMParser();
        const doc = parser.parseFromString(text, "text/xml");

        // Check for parsing errors
        const parserError = doc.querySelector("parsererror");
        if (parserError) {
          return { success: false, error: "Invalid XML format" };
        }

        // Detect feed type
        const isAtom = doc.querySelector("feed") !== null;

        const items: Array<{
          id: string;
          title: string;
          url: string;
          description?: string;
        }> = [];

        if (isAtom) {
          // Atom feed
          const entries = doc.querySelectorAll("entry");
          entries.forEach((entry: Element, index: number) => {
            const title =
              entry.querySelector("title")?.textContent?.trim() || "Untitled";
            const link = entry.querySelector("link")?.getAttribute("href");
            const summary = entry.querySelector("summary")?.textContent?.trim();

            if (link) {
              items.push({
                id: `atom-${index}`,
                title,
                url: link,
                description: summary?.substring(0, 200),
              });
            }
          });
        } else {
          // RSS feed
          const itemElements = doc.querySelectorAll("item");
          itemElements.forEach((item: Element, index: number) => {
            const title =
              item.querySelector("title")?.textContent?.trim() || "Untitled";
            const link = item.querySelector("link")?.textContent?.trim();
            const description = item
              .querySelector("description")
              ?.textContent?.trim();

            if (link) {
              items.push({
                id: `rss-${index}`,
                title,
                url: link,
                description: description?.substring(0, 200),
              });
            }
          });
        }

        return { success: true, items };
      } catch (error) {
        return { success: false, error: (error as Error).message };
      }
    }, feedUrl);

    if (!result.success) {
      throw new Error(result.error);
    }

    // Convert to BulkImportItem with type detection
    const items: BulkImportItem[] = result.items.map(
      (item: { id: string; title: string; url: string; description?: string }) => ({
        id: item.id,
        title: item.title,
        url: item.url,
        type: isYouTubeVideo(item.url) ? ("YOUTUBE" as const) : ("URL" as const),
        description: item.description,
        selected: false,
      })
    );

    log.success(`✅ Extracted ${items.length} items from feed`);
    return items;
  } catch (error) {
    log.error(`❌ Failed to parse RSS feed: ${error}`);
    throw error;
  }
}

/**
 * Helper: Truncate text
 */
function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return text.substring(0, maxLength) + "...";
}
