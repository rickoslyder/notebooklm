// YouTube URL parsing and playlist/channel fetching
// Based on YouTube-to-NotebookLM extension implementation

export interface YouTubeVideo {
  videoId: string;
  url: string;
  title?: string;
}

export interface PlaylistInfo {
  playlistId: string;
  videos: YouTubeVideo[];
  continuation?: string;
  totalVideos?: number;
}

export interface ChannelInfo {
  channelId: string;
  videos: YouTubeVideo[];
  continuation?: string;
}

/**
 * Extract video ID from various YouTube URL formats
 */
export function extractVideoId(url: string): string | null {
  try {
    const urlObj = new URL(url);

    // Standard watch URL: youtube.com/watch?v=VIDEO_ID
    const vParam = urlObj.searchParams.get('v');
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
    if (urlObj.hostname === 'youtu.be') {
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
    const listParam = urlObj.searchParams.get('list');

    if (listParam && listParam.startsWith('PL')) {
      return listParam;
    }

    // Playlist URL: youtube.com/playlist?list=PLAYLIST_ID
    if (urlObj.pathname === '/playlist' && listParam) {
      return listParam;
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Extract channel ID from YouTube URL
 */
export function extractChannelId(url: string): string | null {
  try {
    const urlObj = new URL(url);

    // Direct channel URL: youtube.com/channel/CHANNEL_ID
    const channelMatch = urlObj.pathname.match(/\/channel\/([a-zA-Z0-9_-]+)/);
    if (channelMatch) {
      return channelMatch[1];
    }

    // Handle @username format: youtube.com/@username
    const usernameMatch = urlObj.pathname.match(/\/@([a-zA-Z0-9_-]+)/);
    if (usernameMatch) {
      // Note: This requires fetching the page to get the actual channel ID
      // For now, return the username with @ prefix as an identifier
      return `@${usernameMatch[1]}`;
    }

    // Custom URL: youtube.com/c/CUSTOM_NAME
    const customMatch = urlObj.pathname.match(/\/c\/([a-zA-Z0-9_-]+)/);
    if (customMatch) {
      return `c/${customMatch[1]}`;
    }

    // User URL: youtube.com/user/USERNAME
    const userMatch = urlObj.pathname.match(/\/user\/([a-zA-Z0-9_-]+)/);
    if (userMatch) {
      return `user/${userMatch[1]}`;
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
 * Check if URL is a YouTube channel
 */
export function isYouTubeChannel(url: string): boolean {
  try {
    const urlObj = new URL(url);
    return (
      urlObj.hostname.includes('youtube.com') &&
      (urlObj.pathname.startsWith('/channel/') ||
        urlObj.pathname.startsWith('/@') ||
        urlObj.pathname.startsWith('/c/') ||
        urlObj.pathname.startsWith('/user/'))
    );
  } catch {
    return false;
  }
}

/**
 * Check if URL is YouTube search results
 */
export function isYouTubeSearch(url: string): boolean {
  try {
    const urlObj = new URL(url);
    return (
      urlObj.hostname.includes('youtube.com') &&
      urlObj.pathname === '/results' &&
      urlObj.searchParams.has('search_query')
    );
  } catch {
    return false;
  }
}

/**
 * Convert video ID to full YouTube URL
 */
export function videoIdToURL(videoId: string): string {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

/**
 * Determine YouTube URL type
 */
export function getYouTubeURLType(url: string): 'video' | 'playlist' | 'channel' | 'search' | 'unknown' {
  if (isYouTubePlaylist(url)) return 'playlist';
  if (isYouTubeChannel(url)) return 'channel';
  if (isYouTubeSearch(url)) return 'search';
  if (isYouTubeVideo(url)) return 'video';
  return 'unknown';
}

/**
 * Parse YouTube playlist (simplified - real implementation would use YouTube API)
 * This is a placeholder for the full implementation that would require:
 * - YouTube API key or internal API authentication
 * - Pagination handling with continuation tokens
 * - Video metadata extraction
 */
export async function fetchPlaylistVideos(
  playlistId: string,
  _maxVideos: number = 50
): Promise<PlaylistInfo> {
  // This is a simplified version. Full implementation would:
  // 1. Fetch playlist data from YouTube internal API with authentication
  // 2. Parse video list with continuation tokens for pagination
  // 3. Return up to maxVideos (capped at 300 like the YouTube extension)

  console.warn(
    '[YouTube] fetchPlaylistVideos requires YouTube API integration. ' +
    'Use the YouTube-to-NotebookLM extension for full playlist support.'
  );

  return {
    playlistId,
    videos: [],
    continuation: undefined,
    totalVideos: 0,
  };
}

/**
 * Parse YouTube channel videos (simplified - real implementation would use YouTube API)
 */
export async function fetchChannelVideos(
  channelId: string,
  _maxVideos: number = 50
): Promise<ChannelInfo> {
  console.warn(
    '[YouTube] fetchChannelVideos requires YouTube API integration. ' +
    'Use the YouTube-to-NotebookLM extension for full channel support.'
  );

  return {
    channelId,
    videos: [],
    continuation: undefined,
  };
}

/**
 * Extract video URLs from current YouTube search results page
 * This would be called from a content script on youtube.com/results
 */
export function extractSearchResultVideos(doc: Document): YouTubeVideo[] {
  const videos: YouTubeVideo[] = [];

  // Find all video links in search results
  const videoLinks = doc.querySelectorAll('[role="main"] #video-title');

  videoLinks.forEach((link) => {
    const href = (link as HTMLAnchorElement).getAttribute('href');
    if (!href) return;

    let videoId: string | null = null;

    // Handle shorts format
    if (href.startsWith('/shorts/')) {
      const match = href.match(/\/shorts\/([a-zA-Z0-9_-]+)/);
      videoId = match ? match[1] : null;
    } else {
      // Regular video format
      try {
        const params = new URLSearchParams(href.split('?')[1]);
        videoId = params.get('v');
      } catch {
        // Invalid URL
      }
    }

    if (videoId) {
      videos.push({
        videoId,
        url: videoIdToURL(videoId),
        title: (link as HTMLElement).textContent?.trim() || undefined,
      });
    }
  });

  return videos;
}

/**
 * Extract video URLs from current YouTube playlist page
 * This would be called from a content script on youtube.com/playlist
 */
export function extractPlaylistPageVideos(doc: Document): YouTubeVideo[] {
  const videos: YouTubeVideo[] = [];

  // Find all video elements in playlist
  const videoElements = doc.querySelectorAll('ytd-playlist-video-renderer');

  videoElements.forEach((element) => {
    const link = element.querySelector('a#video-title') as HTMLAnchorElement;
    if (!link) return;

    const href = link.getAttribute('href');
    if (!href) return;

    try {
      const params = new URLSearchParams(href.split('?')[1]);
      const videoId = params.get('v');

      if (videoId) {
        videos.push({
          videoId,
          url: videoIdToURL(videoId),
          title: link.textContent?.trim() || undefined,
        });
      }
    } catch {
      // Invalid URL
    }
  });

  return videos;
}

/**
 * Get search query from YouTube search URL
 */
export function getSearchQuery(url: string): string | null {
  try {
    const urlObj = new URL(url);
    const query = urlObj.searchParams.get('search_query');
    return query ? decodeURIComponent(query) : null;
  } catch {
    return null;
  }
}
