/**
 * Bulk Import Utilities
 *
 * Parses RSS/Atom feeds safely using primitives/http-safe.ts (zero raw fetch,
 * SSRF/redirect/timeout/byte-cap protected) and filters extracted item links
 * against core/security-policy.ts.
 */

import type { Page } from "patchright";
import { JSDOM } from "jsdom";
import type { BulkImportItem } from "../api/types.js";
import { isYouTubeVideo } from "./youtube-parser.js";
import { log } from "./logger.js";
import { safeFetchText } from "../primitives/http-safe.js";
import {
  SECURITY_LIMITS,
  validateUrlForProfile,
} from "../core/security-policy.js";

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.substring(0, maxLength)}...`;
}

function parseRSSItems(doc: Document): BulkImportItem[] {
  const items: BulkImportItem[] = [];
  const itemElements = doc.querySelectorAll("item");

  itemElements.forEach((item: Element, index: number) => {
    if (items.length >= SECURITY_LIMITS.maxRssItems) return;

    const title = item.querySelector("title")?.textContent?.trim() || "Untitled";
    const link = item.querySelector("link")?.textContent?.trim();
    const description = item.querySelector("description")?.textContent?.trim();

    if (!link) return;
    const urlCheck = validateUrlForProfile(link, "public_http_or_https");
    if (!urlCheck.ok || !urlCheck.normalizedUrl) return;

    items.push({
      id: `rss-${index}`,
      title,
      url: urlCheck.normalizedUrl,
      type: isYouTubeVideo(urlCheck.normalizedUrl) ? "YOUTUBE" : "URL",
      description: description ? truncate(description, 200) : undefined,
      selected: false,
    });
  });

  return items;
}

function parseAtomFeed(doc: Document): BulkImportItem[] {
  const items: BulkImportItem[] = [];
  const entries = doc.querySelectorAll("entry");

  entries.forEach((entry: Element, index: number) => {
    if (items.length >= SECURITY_LIMITS.maxRssItems) return;

    const title = entry.querySelector("title")?.textContent?.trim() || "Untitled";
    const link = entry.querySelector("link")?.getAttribute("href")?.trim();
    const summary = entry.querySelector("summary")?.textContent?.trim();

    if (!link) return;
    const urlCheck = validateUrlForProfile(link, "public_http_or_https");
    if (!urlCheck.ok || !urlCheck.normalizedUrl) return;

    items.push({
      id: `atom-${index}`,
      title,
      url: urlCheck.normalizedUrl,
      type: isYouTubeVideo(urlCheck.normalizedUrl) ? "YOUTUBE" : "URL",
      description: summary ? truncate(summary, 200) : undefined,
      selected: false,
    });
  });

  return items;
}

/**
 * Pure XML parser for RSS 2.0 and Atom 1.0 feeds (exported for offline unit/fuzz tests).
 */
export function parseFeedXml(xmlText: string): BulkImportItem[] {
  const dom = new JSDOM(xmlText, { contentType: "text/xml" });
  const doc = dom.window.document;

  const parserError = doc.querySelector("parsererror");
  if (parserError) {
    throw new Error("Failed to parse feed XML. Invalid format.");
  }

  const isAtom = doc.querySelector("feed") !== null;
  const items = isAtom ? parseAtomFeed(doc) : parseRSSItems(doc);

  if (items.length === 0) {
    throw new Error("No valid public HTTP/HTTPS items found in feed.");
  }

  return items;
}

/**
 * Fetch and parse an RSS/Atom feed via hardened http-safe primitive.
 */
export async function parseRSSFeed(
  feedUrl: string,
  fetchImpl?: typeof fetch
): Promise<BulkImportItem[]> {
  log.info(`📰 Parsing RSS feed: ${feedUrl}`);

  const response = await safeFetchText(feedUrl, {
    profile: "public_https",
    fetchImpl,
  });

  const items = parseFeedXml(response.text);
  log.success(`✅ Extracted ${items.length} items from feed`);
  return items;
}

/**
 * Compatibility wrapper: fetches RSS/Atom feeds via hardened Node-side http-safe
 * rather than executing untrusted cross-origin fetches inside the authenticated
 * NotebookLM browser page.
 */
export async function parseRSSFeedInBrowser(
  _page: Page,
  feedUrl: string
): Promise<BulkImportItem[]> {
  return parseRSSFeed(feedUrl);
}
