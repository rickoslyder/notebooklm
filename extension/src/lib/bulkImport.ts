// Advanced Bulk Import Utilities (hardened URL validation, timeouts, no raw unsafe schemes)

import { isYouTubeVideo, extractPlaylistId } from './youtube';
import { isSafeHttpUrl, isSafeHttpsUrl, readResponseTextWithCap } from './security';

export interface BulkImportItem {
  id: string;
  title: string;
  url: string;
  type?: 'URL' | 'YOUTUBE';
  description?: string;
  favicon?: string;
  selected?: boolean;
}

const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const MAX_FEED_ITEMS = 200;
const MAX_BULK_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MiB

async function fetchTextWithTimeout(
  url: string,
  timeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS,
  maxBytes: number = MAX_BULK_RESPONSE_BYTES
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
    });
    if (
      response.type === 'opaqueredirect' ||
      (response.status >= 300 && response.status < 400)
    ) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancel error
      }
      throw new Error(`Unexpected redirect status ${response.status}`);
    }
    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancel error
      }
      throw new Error(`Request failed with status ${response.status}`);
    }
    return await readResponseTextWithCap(response, maxBytes);
  } finally {
    clearTimeout(timer);
  }
}

export async function getBrowserTabs(): Promise<BulkImportItem[]> {
  const hasPermission = await chrome.permissions.contains({
    permissions: ['tabs'],
  });

  if (!hasPermission) {
    throw new Error('Tabs permission not granted. Please enable in extension settings.');
  }

  const tabs = await chrome.tabs.query({});

  return tabs
    .filter(
      (tab): tab is chrome.tabs.Tab & { id: number; url: string } =>
        typeof tab.id === 'number' &&
        typeof tab.url === 'string' &&
        isSafeHttpUrl(tab.url)
    )
    .map((tab) => ({
      id: tab.id.toString(),
      title: tab.title || 'Untitled',
      url: tab.url,
      type: isYouTubeVideo(tab.url) ? 'YOUTUBE' : 'URL',
      favicon: tab.favIconUrl && isSafeHttpUrl(tab.favIconUrl) ? tab.favIconUrl : undefined,
      selected: false,
    }));
}

export async function requestTabsPermission(): Promise<boolean> {
  try {
    return await chrome.permissions.request({
      permissions: ['tabs'],
    });
  } catch (error) {
    console.error('[BulkImport] Failed to request tabs permission:', error);
    return false;
  }
}

export async function parseYouTubePlaylist(playlistUrl: string): Promise<BulkImportItem[]> {
  if (!isSafeHttpsUrl(playlistUrl)) {
    throw new Error('Playlist URL must be an HTTPS YouTube URL.');
  }
  const playlistId = extractPlaylistId(playlistUrl);
  if (!playlistId) {
    throw new Error('Invalid YouTube playlist URL. Must be a YouTube URL with a valid "list" parameter.');
  }

  const html = await fetchTextWithTimeout(playlistUrl);
  const videos = extractYouTubeVideos(html);

  if (videos.length === 0) {
    throw new Error('No videos found in playlist. The playlist may be private or empty.');
  }

  return videos.map((video, index) => ({
    id: video.id,
    title: video.title || `Video ${index + 1}`,
    url: `https://www.youtube.com/watch?v=${video.id}`,
    type: 'YOUTUBE',
    description: `From playlist: ${playlistId}`,
    selected: false,
  }));
}

interface YtInitialData {
  contents?: {
    twoColumnBrowseResultsRenderer?: {
      tabs?: Array<{
        tabRenderer?: {
          content?: {
            sectionListRenderer?: {
              contents?: Array<{
                itemSectionRenderer?: {
                  contents?: Array<{
                    playlistVideoListRenderer?: {
                      contents?: Array<{
                        playlistVideoRenderer?: {
                          videoId?: unknown;
                          title?: {
                            runs?: Array<{ text?: unknown }>;
                            simpleText?: unknown;
                          };
                        };
                      }>;
                    };
                  }>;
                };
              }>;
            };
          };
        };
      }>;
    };
  };
}

function extractYouTubeVideos(html: string): Array<{ id: string; title: string }> {
  const videos: Array<{ id: string; title: string }> = [];
  const seenIds = new Set<string>();

  const ytInitialDataMatch = html.match(/var ytInitialData = ({.+?});/);
  if (ytInitialDataMatch) {
    try {
      const data = JSON.parse(ytInitialDataMatch[1]) as YtInitialData;
      const contents =
        data?.contents?.twoColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer
          ?.content?.sectionListRenderer?.contents;

      if (Array.isArray(contents)) {
        for (const content of contents) {
          const items =
            content?.itemSectionRenderer?.contents?.[0]?.playlistVideoListRenderer
              ?.contents;
          if (Array.isArray(items)) {
            for (const item of items) {
              const videoRenderer = item?.playlistVideoRenderer;
              const videoId = videoRenderer?.videoId;
              if (
                typeof videoId === 'string' &&
                /^[a-zA-Z0-9_-]{11}$/.test(videoId) &&
                !seenIds.has(videoId)
              ) {
                seenIds.add(videoId);
                const runText = videoRenderer?.title?.runs?.[0]?.text;
                const simpleText = videoRenderer?.title?.simpleText;
                const title =
                  typeof runText === 'string' && runText.trim().length > 0
                    ? runText.trim()
                    : typeof simpleText === 'string' && simpleText.trim().length > 0
                      ? simpleText.trim()
                      : 'Untitled Video';
                videos.push({ id: videoId, title });
                if (videos.length >= MAX_FEED_ITEMS) break;
              }
            }
          }
        }
      }
    } catch (e) {
      console.warn('[BulkImport] Failed to parse ytInitialData:', e);
    }
  }

  if (videos.length === 0) {
    const videoUrlPattern = /[?&]v=([a-zA-Z0-9_-]{11})/g;
    let match: RegExpExecArray | null;
    while ((match = videoUrlPattern.exec(html)) !== null) {
      const videoId = match[1];
      if (!seenIds.has(videoId)) {
        seenIds.add(videoId);
        videos.push({ id: videoId, title: 'Video' });
        if (videos.length >= MAX_FEED_ITEMS) break;
      }
    }
  }

  return videos;
}

export async function parseRSSFeed(feedUrl: string): Promise<BulkImportItem[]> {
  if (!isSafeHttpUrl(feedUrl)) {
    throw new Error('Invalid feed URL. Only HTTP/HTTPS URLs are supported.');
  }

  const text = await fetchTextWithTimeout(feedUrl);
  const parser = new DOMParser();
  const doc = parser.parseFromString(text, 'text/xml');

  const parserError = doc.querySelector('parsererror');
  if (parserError) {
    throw new Error('Failed to parse feed XML. Invalid format.');
  }

  const isAtom = doc.querySelector('feed') !== null;
  const items = isAtom ? parseAtomFeed(doc) : parseRSSItems(doc);

  if (items.length === 0) {
    throw new Error('No items found in feed. The feed may be empty or in an unsupported format.');
  }

  return items;
}

function parseRSSItems(doc: Document): BulkImportItem[] {
  const items: BulkImportItem[] = [];
  const itemElements = doc.querySelectorAll('item');

  itemElements.forEach((item, index) => {
    if (items.length >= MAX_FEED_ITEMS) return;
    const title = item.querySelector('title')?.textContent?.trim() || 'Untitled';
    const link = item.querySelector('link')?.textContent?.trim();
    const description = item.querySelector('description')?.textContent?.trim();

    if (link && isSafeHttpUrl(link)) {
      items.push({
        id: `rss-${index}`,
        title,
        url: link,
        type: isYouTubeVideo(link) ? 'YOUTUBE' : 'URL',
        description: description ? truncate(description, 200) : undefined,
        selected: false,
      });
    }
  });

  return items;
}

function parseAtomFeed(doc: Document): BulkImportItem[] {
  const items: BulkImportItem[] = [];
  const entries = doc.querySelectorAll('entry');

  entries.forEach((entry, index) => {
    if (items.length >= MAX_FEED_ITEMS) return;
    const title = entry.querySelector('title')?.textContent?.trim() || 'Untitled';
    const link = entry.querySelector('link')?.getAttribute('href')?.trim();
    const summary = entry.querySelector('summary')?.textContent?.trim();

    if (link && isSafeHttpUrl(link)) {
      items.push({
        id: `atom-${index}`,
        title,
        url: link,
        type: isYouTubeVideo(link) ? 'YOUTUBE' : 'URL',
        description: summary ? truncate(summary, 200) : undefined,
        selected: false,
      });
    }
  });

  return items;
}

export function extractPageLinks(doc: Document, baseUrl: string): BulkImportItem[] {
  const links: BulkImportItem[] = [];
  const seenUrls = new Set<string>();
  const anchors = doc.querySelectorAll('a[href]');

  anchors.forEach((anchor, index) => {
    const href = anchor.getAttribute('href');
    if (!href) return;

    try {
      const absoluteUrl = new URL(href, baseUrl).href;
      if (!isSafeHttpUrl(absoluteUrl)) return;
      if (seenUrls.has(absoluteUrl)) return;

      const currentUrlWithoutHash = baseUrl.split('#')[0];
      const linkUrlWithoutHash = absoluteUrl.split('#')[0];
      if (linkUrlWithoutHash === currentUrlWithoutHash) return;

      seenUrls.add(absoluteUrl);

      const linkText = anchor.textContent?.trim() || '';
      const title =
        linkText.length > 0 && linkText.length < 200
          ? linkText
          : new URL(absoluteUrl).hostname;

      links.push({
        id: `link-${index}`,
        title,
        url: absoluteUrl,
        type: isYouTubeVideo(absoluteUrl) ? 'YOUTUBE' : 'URL',
        selected: false,
      });
    } catch {
      // Invalid URL, skip
    }
  });

  return links;
}

export async function requestPageLinksExtraction(): Promise<BulkImportItem[]> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) {
    throw new Error('No active tab found');
  }

  const response = (await chrome.tabs.sendMessage(tab.id, {
    action: 'extractPageLinks',
  })) as { success?: boolean; links?: BulkImportItem[]; error?: string };

  if (response && response.success && Array.isArray(response.links)) {
    return response.links;
  }
  throw new Error(response?.error || 'Failed to extract page links');
}

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.substring(0, maxLength)}...`;
}
