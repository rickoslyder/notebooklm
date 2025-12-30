/**
 * YouTube URL Parser and Playlist Extractor
 *
 * Utilities for parsing YouTube URLs and extracting playlist/video information.
 * Based on the Chrome extension implementation.
 */

import type { YouTubeVideo, PlaylistInfo } from "../api/types.js";
import { log } from "./logger.js";

/**
 * Extract video ID from various YouTube URL formats
 */
export function extractVideoId(url: string): string | null {
  try {
    const urlObj = new URL(url);

    // Standard watch URL: youtube.com/watch?v=VIDEO_ID
    const vParam = urlObj.searchParams.get("v");
    if (vParam) {
      return vParam;
    }

    // Shorts URL: youtube.com/shorts/VIDEO_ID
    const shortsMatch = urlObj.pathname.match(/\/shorts\/([a-zA-Z0-9_-]+)/);
    if (shortsMatch) {
      return shortsMatch[1];
    }

    // Embed URL: youtube.com/embed/VIDEO_ID
    const embedMatch = urlObj.pathname.match(/\/embed\/([a-zA-Z0-9_-]+)/);
    if (embedMatch) {
      return embedMatch[1];
    }

    // Short URL: youtu.be/VIDEO_ID
    if (urlObj.hostname === "youtu.be") {
      const pathMatch = urlObj.pathname.match(/\/([a-zA-Z0-9_-]+)/);
      if (pathMatch) {
        return pathMatch[1];
      }
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Extract playlist ID from YouTube URL
 */
export function extractPlaylistId(url: string): string | null {
  try {
    const urlObj = new URL(url);
    const listParam = urlObj.searchParams.get("list");

    if (listParam) {
      return listParam;
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Check if URL is a YouTube video
 */
export function isYouTubeVideo(url: string): boolean {
  return extractVideoId(url) !== null;
}

/**
 * Check if URL is a YouTube playlist
 */
export function isYouTubePlaylist(url: string): boolean {
  return extractPlaylistId(url) !== null;
}

/**
 * Convert video ID to full YouTube URL
 */
export function videoIdToURL(videoId: string): string {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

/**
 * Extract video data from YouTube playlist HTML
 */
function extractYouTubeVideosFromHTML(
  html: string
): Array<{ id: string; title: string }> {
  const videos: Array<{ id: string; title: string }> = [];
  const seenIds = new Set<string>();

  // Try to find ytInitialData
  const ytInitialDataMatch = html.match(/var ytInitialData = ({.+?});/);
  if (ytInitialDataMatch) {
    try {
      const data = JSON.parse(ytInitialDataMatch[1]);

      // Navigate through the complex YouTube data structure
      const contents =
        data?.contents?.twoColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer
          ?.content?.sectionListRenderer?.contents;

      if (contents) {
        for (const content of contents) {
          const items =
            content?.itemSectionRenderer?.contents?.[0]
              ?.playlistVideoListRenderer?.contents;
          if (items) {
            for (const item of items) {
              const videoRenderer = item?.playlistVideoRenderer;
              const videoId = videoRenderer?.videoId;

              if (videoId && !seenIds.has(videoId)) {
                seenIds.add(videoId);

                const title =
                  videoRenderer?.title?.runs?.[0]?.text ||
                  videoRenderer?.title?.simpleText ||
                  "Untitled Video";

                videos.push({ id: videoId, title });
              }
            }
          }
        }
      }
    } catch (e) {
      log.warning(`Failed to parse ytInitialData: ${e}`);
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
        videos.push({ id: videoId, title: "Video" });
      }
    }
  }

  return videos;
}

/**
 * Fetch and parse YouTube playlist
 * Note: This requires fetch access, which works in the browser context
 */
export async function fetchPlaylistVideos(
  playlistUrl: string,
  maxVideos: number = 50
): Promise<PlaylistInfo> {
  log.info(`📺 Fetching YouTube playlist: ${playlistUrl}`);

  const playlistId = extractPlaylistId(playlistUrl);
  if (!playlistId) {
    throw new Error("Invalid YouTube playlist URL");
  }

  try {
    // Fetch the playlist page
    const response = await fetch(playlistUrl);
    if (!response.ok) {
      throw new Error(`Failed to fetch playlist: ${response.statusText}`);
    }

    const html = await response.text();
    const extractedVideos = extractYouTubeVideosFromHTML(html);

    // Limit to maxVideos
    const limitedVideos = extractedVideos.slice(0, maxVideos);

    const videos: YouTubeVideo[] = limitedVideos.map((v) => ({
      videoId: v.id,
      url: videoIdToURL(v.id),
      title: v.title,
    }));

    log.success(`✅ Extracted ${videos.length} videos from playlist`);

    return {
      playlistId,
      videos,
      totalVideos: extractedVideos.length,
    };
  } catch (error) {
    log.error(`❌ Failed to fetch playlist: ${error}`);
    throw error;
  }
}

/**
 * Fetch playlist videos using browser context
 * This is used when we need to fetch from within the MCP browser session
 */
export async function fetchPlaylistVideosInBrowser(
  page: any,
  playlistUrl: string,
  maxVideos: number = 50
): Promise<PlaylistInfo> {
  log.info(`📺 Fetching YouTube playlist in browser: ${playlistUrl}`);

  const playlistId = extractPlaylistId(playlistUrl);
  if (!playlistId) {
    throw new Error("Invalid YouTube playlist URL");
  }

  try {
    // Use the page to fetch the playlist
    const result = await page.evaluate(
      async ({
        url,
        maxVideos,
      }: {
        url: string;
        maxVideos: number;
      }) => {
        try {
          const response = await fetch(url);
          if (!response.ok) {
            return { success: false, error: `Fetch failed: ${response.status}` };
          }

          const html = await response.text();

          // Extract videos from HTML
          const videos: Array<{ id: string; title: string }> = [];
          const seenIds = new Set<string>();

          // Try ytInitialData
          const match = html.match(/var ytInitialData = ({.+?});/);
          if (match) {
            try {
              const data = JSON.parse(match[1]);
              const contents =
                data?.contents?.twoColumnBrowseResultsRenderer?.tabs?.[0]
                  ?.tabRenderer?.content?.sectionListRenderer?.contents;

              if (contents) {
                for (const content of contents) {
                  const items =
                    content?.itemSectionRenderer?.contents?.[0]
                      ?.playlistVideoListRenderer?.contents;
                  if (items) {
                    for (const item of items) {
                      const videoRenderer = item?.playlistVideoRenderer;
                      const videoId = videoRenderer?.videoId;

                      if (videoId && !seenIds.has(videoId)) {
                        seenIds.add(videoId);
                        const title =
                          videoRenderer?.title?.runs?.[0]?.text ||
                          videoRenderer?.title?.simpleText ||
                          "Untitled Video";
                        videos.push({ id: videoId, title });
                      }
                    }
                  }
                }
              }
            } catch {
              // Fallback to regex
            }
          }

          // Fallback: regex
          if (videos.length === 0) {
            const pattern = /[?&]v=([a-zA-Z0-9_-]{11})/g;
            let m;
            while ((m = pattern.exec(html)) !== null) {
              const id = m[1];
              if (!seenIds.has(id)) {
                seenIds.add(id);
                videos.push({ id, title: "Video" });
              }
            }
          }

          return {
            success: true,
            videos: videos.slice(0, maxVideos),
            totalVideos: videos.length,
          };
        } catch (error) {
          return { success: false, error: (error as Error).message };
        }
      },
      { url: playlistUrl, maxVideos }
    );

    if (!result.success) {
      throw new Error(result.error);
    }

    const videos: YouTubeVideo[] = result.videos.map(
      (v: { id: string; title: string }) => ({
        videoId: v.id,
        url: videoIdToURL(v.id),
        title: v.title,
      })
    );

    log.success(`✅ Extracted ${videos.length} videos from playlist`);

    return {
      playlistId,
      videos,
      totalVideos: result.totalVideos,
    };
  } catch (error) {
    log.error(`❌ Failed to fetch playlist: ${error}`);
    throw error;
  }
}
