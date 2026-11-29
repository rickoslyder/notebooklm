// YouTube URL parsing and playlist/channel helpers (strict host & scheme validation)

import { isAllowedYouTubeHost, isSafeHttpUrl } from './security';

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

const VIDEO_ID_PATTERN = /^[a-zA-Z0-9_-]{11}$/;
const PLAYLIST_ID_PATTERN = /^[a-zA-Z0-9_-]{2,128}$/;

function parseYouTubeUrl(url: string): URL | null {
  if (!isSafeHttpUrl(url)) return null;
  try {
    const parsed = new URL(url.trim());
    if (!isAllowedYouTubeHost(parsed.hostname)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function extractVideoId(url: string): string | null {
  const urlObj = parseYouTubeUrl(url);
  if (!urlObj) return null;

  const host = urlObj.hostname.toLowerCase();

  if (host === 'youtu.be') {
    const pathMatch = urlObj.pathname.match(/^\/([a-zA-Z0-9_-]{11})(?:\/|$)/);
    return pathMatch ? pathMatch[1] : null;
  }

  const vParam = urlObj.searchParams.get('v');
  if (vParam && VIDEO_ID_PATTERN.test(vParam)) {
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

export function extractPlaylistId(url: string): string | null {
  const urlObj = parseYouTubeUrl(url);
  if (!urlObj) return null;

  const listParam = urlObj.searchParams.get('list');
  if (!listParam || !PLAYLIST_ID_PATTERN.test(listParam)) {
    return null;
  }

  if (listParam.startsWith('PL') || urlObj.pathname === '/playlist') {
    return listParam;
  }

  return null;
}

export function extractChannelId(url: string): string | null {
  const urlObj = parseYouTubeUrl(url);
  if (!urlObj || urlObj.hostname.toLowerCase() === 'youtu.be') return null;

  const channelMatch = urlObj.pathname.match(/^\/channel\/([a-zA-Z0-9_-]+)/);
  if (channelMatch) return channelMatch[1];

  const usernameMatch = urlObj.pathname.match(/^\/@([a-zA-Z0-9_.-]+)/);
  if (usernameMatch) return `@${usernameMatch[1]}`;

  const customMatch = urlObj.pathname.match(/^\/c\/([a-zA-Z0-9_-]+)/);
  if (customMatch) return `c/${customMatch[1]}`;

  const userMatch = urlObj.pathname.match(/^\/user\/([a-zA-Z0-9_-]+)/);
  if (userMatch) return `user/${userMatch[1]}`;

  return null;
}

export function isYouTubeVideo(url: string): boolean {
  return extractVideoId(url) !== null;
}

export function isYouTubePlaylist(url: string): boolean {
  return extractPlaylistId(url) !== null;
}

export function isYouTubeChannel(url: string): boolean {
  return extractChannelId(url) !== null;
}

export function isYouTubeSearch(url: string): boolean {
  const urlObj = parseYouTubeUrl(url);
  if (!urlObj || urlObj.hostname.toLowerCase() === 'youtu.be') return false;
  return urlObj.pathname === '/results' && urlObj.searchParams.has('search_query');
}

export function videoIdToURL(videoId: string): string {
  if (!VIDEO_ID_PATTERN.test(videoId)) {
    throw new Error('Invalid YouTube video ID');
  }
  return `https://www.youtube.com/watch?v=${videoId}`;
}

export function getYouTubeURLType(
  url: string
): 'video' | 'playlist' | 'channel' | 'search' | 'unknown' {
  if (isYouTubePlaylist(url)) return 'playlist';
  if (isYouTubeChannel(url)) return 'channel';
  if (isYouTubeSearch(url)) return 'search';
  if (isYouTubeVideo(url)) return 'video';
  return 'unknown';
}

export async function fetchPlaylistVideos(
  playlistId: string,
  _maxVideos: number = 50
): Promise<PlaylistInfo> {
  return {
    playlistId,
    videos: [],
    continuation: undefined,
    totalVideos: 0,
  };
}

export async function fetchChannelVideos(
  channelId: string,
  _maxVideos: number = 50
): Promise<ChannelInfo> {
  return {
    channelId,
    videos: [],
    continuation: undefined,
  };
}

export function extractSearchResultVideos(doc: Document): YouTubeVideo[] {
  const videos: YouTubeVideo[] = [];
  const videoLinks = doc.querySelectorAll('[role="main"] #video-title');

  videoLinks.forEach((link) => {
    const href = (link as HTMLAnchorElement).getAttribute('href');
    if (!href) return;

    let videoId: string | null = null;
    if (href.startsWith('/shorts/')) {
      const match = href.match(/^\/shorts\/([a-zA-Z0-9_-]{11})/);
      videoId = match ? match[1] : null;
    } else {
      const queryPart = href.split('?')[1];
      if (queryPart) {
        const v = new URLSearchParams(queryPart).get('v');
        if (v && VIDEO_ID_PATTERN.test(v)) videoId = v;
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

export function extractPlaylistPageVideos(doc: Document): YouTubeVideo[] {
  const videos: YouTubeVideo[] = [];
  const videoElements = doc.querySelectorAll('ytd-playlist-video-renderer');

  videoElements.forEach((element) => {
    const link = element.querySelector('a#video-title') as HTMLAnchorElement | null;
    if (!link) return;

    const href = link.getAttribute('href');
    if (!href) return;

    const queryPart = href.split('?')[1];
    if (!queryPart) return;
    const videoId = new URLSearchParams(queryPart).get('v');

    if (videoId && VIDEO_ID_PATTERN.test(videoId)) {
      videos.push({
        videoId,
        url: videoIdToURL(videoId),
        title: link.textContent?.trim() || undefined,
      });
    }
  });

  return videos;
}

export function getSearchQuery(url: string): string | null {
  const urlObj = parseYouTubeUrl(url);
  if (!urlObj) return null;
  const query = urlObj.searchParams.get('search_query');
  if (!query) return null;
  try {
    return decodeURIComponent(query);
  } catch {
    return query;
  }
}
