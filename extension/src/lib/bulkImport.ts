// Advanced Bulk Import Utilities
// Browser tabs, YouTube playlists, RSS feeds, and page links extraction

import { isYouTubeVideo } from './youtube';

export interface BulkImportItem {
  id: string;
  title: string;
  url: string;
  type?: 'URL' | 'YOUTUBE';
  description?: string;
  favicon?: string;
  selected?: boolean;
}

/**
 * Get all open browser tabs
 * Requires optional 'tabs' permission
 */
export async function getBrowserTabs(): Promise<BulkImportItem[]> {
  try {
    // Check if we have tabs permission
    const hasPermission = await chrome.permissions.contains({
      permissions: ['tabs']
    });

    if (!hasPermission) {
      throw new Error('Tabs permission not granted. Please enable in extension settings.');
    }

    // Get all tabs
    const tabs = await chrome.tabs.query({});

    // Filter and map to BulkImportItem
    return tabs
      .filter(tab => tab.url && (tab.url.startsWith('http://') || tab.url.startsWith('https://')))
      .filter(tab => !tab.url!.startsWith('chrome://') && !tab.url!.startsWith('chrome-extension://'))
      .map(tab => ({
        id: tab.id!.toString(),
        title: tab.title || 'Untitled',
        url: tab.url!,
        type: isYouTubeVideo(tab.url!) ? 'YOUTUBE' : 'URL',
        favicon: tab.favIconUrl,
        selected: false
      }));
  } catch (error) {
    console.error('[BulkImport] Failed to get browser tabs:', error);
    throw error;
  }
}

/**
 * Request tabs permission if not granted
 */
export async function requestTabsPermission(): Promise<boolean> {
  try {
    return await chrome.permissions.request({
      permissions: ['tabs']
    });
  } catch (error) {
    console.error('[BulkImport] Failed to request tabs permission:', error);
    return false;
  }
}

/**
 * Parse YouTube playlist URL and extract all video URLs
 */
export async function parseYouTubePlaylist(playlistUrl: string): Promise<BulkImportItem[]> {
  try {
    // Validate playlist URL
    const url = new URL(playlistUrl);
    const playlistId = url.searchParams.get('list');

    if (!playlistId) {
      throw new Error('Invalid YouTube playlist URL. Must contain a "list" parameter.');
    }

    // Fetch playlist page
    const response = await fetch(playlistUrl);
    if (!response.ok) {
      throw new Error(`Failed to fetch playlist: ${response.statusText}`);
    }

    const html = await response.text();

    // Extract video data from page
    // YouTube embeds video data in ytInitialData script tag
    const videos = extractYouTubeVideos(html);

    if (videos.length === 0) {
      throw new Error('No videos found in playlist. The playlist may be private or empty.');
    }

    // Map to BulkImportItem
    return videos.map((video, index) => ({
      id: video.id,
      title: video.title || `Video ${index + 1}`,
      url: `https://www.youtube.com/watch?v=${video.id}`,
      type: 'YOUTUBE',
      description: `From playlist: ${playlistId}`,
      selected: false
    }));
  } catch (error) {
    console.error('[BulkImport] Failed to parse YouTube playlist:', error);
    throw error;
  }
}

/**
 * Extract video data (ID and title) from YouTube playlist HTML
 */
function extractYouTubeVideos(html: string): Array<{ id: string; title: string }> {
  const videos: Array<{ id: string; title: string }> = [];
  const seenIds = new Set<string>();

  // Try to find ytInitialData
  const ytInitialDataMatch = html.match(/var ytInitialData = ({.+?});/);
  if (ytInitialDataMatch) {
    try {
      const data = JSON.parse(ytInitialDataMatch[1]);

      // Navigate through the complex YouTube data structure
      const contents = data?.contents?.twoColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents;

      if (contents) {
        for (const content of contents) {
          const items = content?.itemSectionRenderer?.contents?.[0]?.playlistVideoListRenderer?.contents;
          if (items) {
            for (const item of items) {
              const videoRenderer = item?.playlistVideoRenderer;
              const videoId = videoRenderer?.videoId;

              if (videoId && !seenIds.has(videoId)) {
                seenIds.add(videoId);

                // Extract title from various possible locations
                const title = videoRenderer?.title?.runs?.[0]?.text ||
                             videoRenderer?.title?.simpleText ||
                             'Untitled Video';

                videos.push({ id: videoId, title });
              }
            }
          }
        }
      }
    } catch (e) {
      console.warn('[BulkImport] Failed to parse ytInitialData:', e);
    }
  }

  // Fallback: Extract just IDs from URLs in HTML (without titles)
  if (videos.length === 0) {
    const videoUrlPattern = /[?&]v=([a-zA-Z0-9_-]{11})/g;
    let match;
    while ((match = videoUrlPattern.exec(html)) !== null) {
      const videoId = match[1];
      if (!seenIds.has(videoId)) {
        seenIds.add(videoId);
        videos.push({ id: videoId, title: 'Video' });
      }
    }
  }

  return videos;
}

/**
 * Parse RSS/Atom feed and extract article URLs
 */
export async function parseRSSFeed(feedUrl: string): Promise<BulkImportItem[]> {
  try {
    // Fetch feed
    const response = await fetch(feedUrl);
    if (!response.ok) {
      throw new Error(`Failed to fetch RSS feed: ${response.statusText}`);
    }

    const text = await response.text();

    // Parse XML
    const parser = new DOMParser();
    const doc = parser.parseFromString(text, 'text/xml');

    // Check for parsing errors
    const parserError = doc.querySelector('parsererror');
    if (parserError) {
      throw new Error('Failed to parse feed XML. Invalid format.');
    }

    // Detect feed type (RSS or Atom)
    const isAtom = doc.querySelector('feed') !== null;

    let items: BulkImportItem[] = [];

    if (isAtom) {
      // Parse Atom feed
      items = parseAtomFeed(doc);
    } else {
      // Parse RSS feed
      items = parseRSSItems(doc);
    }

    if (items.length === 0) {
      throw new Error('No items found in feed. The feed may be empty or in an unsupported format.');
    }

    return items;
  } catch (error) {
    console.error('[BulkImport] Failed to parse RSS feed:', error);
    throw error;
  }
}

/**
 * Parse RSS 2.0 feed items
 */
function parseRSSItems(doc: Document): BulkImportItem[] {
  const items: BulkImportItem[] = [];
  const itemElements = doc.querySelectorAll('item');

  itemElements.forEach((item, index) => {
    const title = item.querySelector('title')?.textContent?.trim() || 'Untitled';
    const link = item.querySelector('link')?.textContent?.trim();
    const description = item.querySelector('description')?.textContent?.trim();

    if (link) {
      items.push({
        id: `rss-${index}`,
        title,
        url: link,
        type: 'URL',
        description: description ? truncate(description, 200) : undefined,
        selected: false
      });
    }
  });

  return items;
}

/**
 * Parse Atom feed entries
 */
function parseAtomFeed(doc: Document): BulkImportItem[] {
  const items: BulkImportItem[] = [];
  const entries = doc.querySelectorAll('entry');

  entries.forEach((entry, index) => {
    const title = entry.querySelector('title')?.textContent?.trim() || 'Untitled';
    const link = entry.querySelector('link')?.getAttribute('href');
    const summary = entry.querySelector('summary')?.textContent?.trim();

    if (link) {
      items.push({
        id: `atom-${index}`,
        title,
        url: link,
        type: 'URL',
        description: summary ? truncate(summary, 200) : undefined,
        selected: false
      });
    }
  });

  return items;
}

/**
 * Extract all links from a page
 * This runs in the content script context
 */
export function extractPageLinks(doc: Document, baseUrl: string): BulkImportItem[] {
  const links: BulkImportItem[] = [];
  const seenUrls = new Set<string>();

  // Get all anchor tags
  const anchors = doc.querySelectorAll('a[href]');

  anchors.forEach((anchor, index) => {
    const href = anchor.getAttribute('href');
    if (!href) return;

    try {
      // Resolve relative URLs
      const absoluteUrl = new URL(href, baseUrl).href;

      // Filter: Only HTTP/HTTPS, no duplicates
      if (!absoluteUrl.startsWith('http://') && !absoluteUrl.startsWith('https://')) return;
      if (seenUrls.has(absoluteUrl)) return;

      // Skip same-page anchors
      const currentUrlWithoutHash = baseUrl.split('#')[0];
      const linkUrlWithoutHash = absoluteUrl.split('#')[0];
      if (linkUrlWithoutHash === currentUrlWithoutHash) return;

      seenUrls.add(absoluteUrl);

      // Get link text
      const linkText = anchor.textContent?.trim() || '';
      const title = linkText.length > 0 && linkText.length < 200
        ? linkText
        : new URL(absoluteUrl).hostname;

      links.push({
        id: `link-${index}`,
        title,
        url: absoluteUrl,
        type: isYouTubeVideo(absoluteUrl) ? 'YOUTUBE' : 'URL',
        selected: false
      });
    } catch (e) {
      // Invalid URL, skip
    }
  });

  return links;
}

/**
 * Request page links extraction from current tab
 */
export async function requestPageLinksExtraction(): Promise<BulkImportItem[]> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) {
      throw new Error('No active tab found');
    }

    const response = await chrome.tabs.sendMessage(tab.id, {
      action: 'extractPageLinks'
    });

    if (response && response.success) {
      return response.links;
    } else {
      throw new Error(response?.error || 'Failed to extract page links');
    }
  } catch (error) {
    console.error('[BulkImport] Failed to request page links:', error);
    throw error;
  }
}

/**
 * Helper: Truncate text
 */
function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return text.substring(0, maxLength) + '...';
}
