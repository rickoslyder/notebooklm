/**
 * YouTube URL Parser and Playlist Extractor
 *
 * Enforces canonical YouTube host allowlist from core/security-policy.ts
 * and routes all HTTP fetches through primitives/http-safe.ts (zero raw fetch).
 */

import type { Page } from "patchright";
import type { YouTubeVideo, PlaylistInfo } from "../api/types.js";
import { log } from "./logger.js";
import {
  SECURITY_LIMITS,
  validateUrlForProfile,
} from "../core/security-policy.js";
import { safeFetchText } from "../primitives/http-safe.js";

const VIDEO_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;
const PLAYLIST_ID_REGEX = /^[a-zA-Z0-9_-]{2,128}$/;

function parseValidatedYouTubeUrl(url: string): URL | null {
  const check = validateUrlForProfile(url, "youtube");
  if (!check.ok || !check.normalizedUrl) {
    return null;
  }
  try {
    return new URL(check.normalizedUrl);
  } catch {
    return null;
  }
}

/**
 * Extract video ID strictly from allowlisted HTTPS YouTube URLs.
 */
export function extractVideoId(url: string): string | null {
  const urlObj = parseValidatedYouTubeUrl(url);
  if (!urlObj) {
    return null;
  }

  const host = urlObj.hostname.toLowerCase();

  if (host === "youtu.be") {
    const pathMatch = urlObj.pathname.match(/^\/([a-zA-Z0-9_-]{11})(?:\/|$)/);
    return pathMatch ? pathMatch[1] : null;
  }

  const vParam = urlObj.searchParams.get("v");
  if (vParam && VIDEO_ID_REGEX.test(vParam)) {
    return vParam;
  }

  const shortsMatch = urlObj.pathname.match(/^\/shorts\/([a-zA-Z0-9_-]{11})(?:\/|$)/);
  if (shortsMatch) {
    return shortsMatch[1];
  }

  const embedMatch = urlObj.pathname.match(/^\/embed\/([a-zA-Z0-9_-]{11})(?:\/|$)/);
  if (embedMatch) {
    return embedMatch[1];
  }

  return null;
}

/**
 * Extract playlist ID strictly from allowlisted HTTPS YouTube URLs.
 */
export function extractPlaylistId(url: string): string | null {
  const urlObj = parseValidatedYouTubeUrl(url);
  if (!urlObj) {
    return null;
  }

  const listParam = urlObj.searchParams.get("list");
  if (listParam && PLAYLIST_ID_REGEX.test(listParam)) {
    return listParam;
  }

  return null;
}

export function isYouTubeVideo(url: string): boolean {
  return extractVideoId(url) !== null;
}

export function isYouTubePlaylist(url: string): boolean {
  return extractPlaylistId(url) !== null;
}

export function videoIdToURL(videoId: string): string {
  if (!VIDEO_ID_REGEX.test(videoId)) {
    throw new Error("Invalid YouTube video ID");
  }
  return `https://www.youtube.com/watch?v=${videoId}`;
}

interface YtPlaylistVideoRenderer {
  videoId?: unknown;
  title?: {
    runs?: Array<{ text?: unknown }>;
    simpleText?: unknown;
  };
}

/**
 * Pure HTML extractor for YouTube playlist pages (exported for offline unit/fuzz tests).
 */
export function extractYouTubeVideosFromHTML(
  html: string
): Array<{ id: string; title: string }> {
  const videos: Array<{ id: string; title: string }> = [];
  const seenIds = new Set<string>();

  const ytInitialDataMatch = html.match(/var ytInitialData = ({.+?});/);
  if (ytInitialDataMatch) {
    try {
      const data = JSON.parse(ytInitialDataMatch[1]) as {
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
                              playlistVideoRenderer?: YtPlaylistVideoRenderer;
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
      };

      const contents =
        data?.contents?.twoColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer
          ?.content?.sectionListRenderer?.contents;

      if (Array.isArray(contents)) {
        for (const content of contents) {
          const items =
            content?.itemSectionRenderer?.contents?.[0]
              ?.playlistVideoListRenderer?.contents;
          if (Array.isArray(items)) {
            for (const item of items) {
              const renderer = item?.playlistVideoRenderer;
              const videoId = renderer?.videoId;
              if (
                typeof videoId === "string" &&
                VIDEO_ID_REGEX.test(videoId) &&
                !seenIds.has(videoId)
              ) {
                seenIds.add(videoId);
                const runText = renderer?.title?.runs?.[0]?.text;
                const simpleText = renderer?.title?.simpleText;
                const title =
                  typeof runText === "string" && runText.trim().length > 0
                    ? runText.trim()
                    : typeof simpleText === "string" && simpleText.trim().length > 0
                      ? simpleText.trim()
                      : "Untitled Video";
                videos.push({ id: videoId, title });
              }
            }
          }
        }
      }
    } catch (error) {
      log.warning(`Failed to parse ytInitialData: ${error}`);
    }
  }

  if (videos.length === 0) {
    const videoUrlPattern = /[?&]v=([a-zA-Z0-9_-]{11})/g;
    let match: RegExpExecArray | null;
    while ((match = videoUrlPattern.exec(html)) !== null) {
      const videoId = match[1];
      if (VIDEO_ID_REGEX.test(videoId) && !seenIds.has(videoId)) {
        seenIds.add(videoId);
        videos.push({ id: videoId, title: "Video" });
        if (videos.length >= SECURITY_LIMITS.maxPlaylistVideos) {
          break;
        }
      }
    }
  }

  return videos;
}

/**
 * Fetch and parse a public YouTube playlist through hardened http-safe primitive.
 */
export async function fetchPlaylistVideos(
  playlistUrl: string,
  maxVideos: number = 50,
  fetchImpl?: typeof fetch
): Promise<PlaylistInfo> {
  log.info(`📺 Fetching YouTube playlist: ${playlistUrl}`);

  const playlistId = extractPlaylistId(playlistUrl);
  if (!playlistId) {
    throw new Error("Invalid YouTube playlist URL");
  }

  const boundedMax = Math.max(
    1,
    Math.min(Math.floor(maxVideos), SECURITY_LIMITS.maxPlaylistVideos)
  );

  const response = await safeFetchText(playlistUrl, {
    profile: "youtube",
    fetchImpl,
  });

  const extractedVideos = extractYouTubeVideosFromHTML(response.text);
  const limitedVideos = extractedVideos.slice(0, boundedMax);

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
}

/**
 * Compatibility wrapper: fetches public YouTube playlist safely via Node-side
 * http-safe (never executes untrusted cross-origin fetches inside the
 * authenticated NotebookLM browser page).
 */
export async function fetchPlaylistVideosInBrowser(
  _page: Page,
  playlistUrl: string,
  maxVideos: number = 50
): Promise<PlaylistInfo> {
  return fetchPlaylistVideos(playlistUrl, maxVideos);
}
