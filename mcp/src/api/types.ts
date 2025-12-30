/**
 * NotebookLM API Types
 *
 * Type definitions for the NotebookLM BatchExecute RPC API
 */

export interface SessionParams {
  at: string;  // Authentication token
  sid: string; // Session ID
  bl: string;  // Build label
  hasWizData?: boolean;
  url?: string;
}

export interface Notebook {
  id: string;
  title: string;
  emoji?: string;
  raw?: any;
}

export interface Source {
  type: 'URL' | 'TEXT' | 'YOUTUBE';
  url?: string;       // For URL and YOUTUBE types
  title?: string;     // For TEXT type
  content?: string;   // For TEXT type
}

export interface AddSourceResult {
  id: string;
  title: string;
  status: 'added' | 'error';
}

export interface BulkSourceResult {
  success: boolean;
  total: number;
  errors?: string[];
}

export interface NotebookSource {
  id: string;
  name: string;
  type: 'URL' | 'TEXT' | 'YOUTUBE';
  raw?: any;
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
  type?: 'URL' | 'YOUTUBE';
  description?: string;
  favicon?: string;
  selected?: boolean;
}