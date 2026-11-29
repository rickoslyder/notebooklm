/**
 * NotebookLM API Types
 *
 * Type definitions for the NotebookLM BatchExecute RPC API
 */

export interface SessionParams {
  at: string;
  sid: string;
  bl: string;
  hasWizData?: boolean;
  url?: string;
}

export interface Notebook {
  id: string;
  title: string;
  emoji?: string;
  raw?: unknown;
}

export interface Source {
  type: "URL" | "TEXT" | "YOUTUBE";
  url?: string;
  title?: string;
  content?: string;
}

export interface AddSourceResult {
  id: string;
  title: string;
  status: "added" | "error";
}

export interface BulkSourceResult {
  success: boolean;
  total: number;
  errors?: string[];
}

export interface NotebookSource {
  id: string;
  name: string;
  type: "URL" | "TEXT" | "YOUTUBE";
  raw?: unknown;
}

export interface YouTubeVideo {
  videoId: string;
  url: string;
  title?: string;
}

export interface PlaylistInfo {
  playlistId: string;
  videos: YouTubeVideo[];
  totalVideos?: number;
}

export interface BulkImportItem {
  id: string;
  title: string;
  url: string;
  type?: "URL" | "YOUTUBE";
  description?: string;
  favicon?: string;
  selected?: boolean;
}
