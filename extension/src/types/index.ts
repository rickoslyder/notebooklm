// NotebookLM API Types

export interface Notebook {
  id: string;
  title: string;
  emoji: string;
  sourceCount?: number;
  raw?: unknown;
}

export interface Source {
  type: 'URL' | 'TEXT' | 'YOUTUBE';
  url?: string;
  title?: string;
  content?: string;
}

export interface AddSourceResult {
  id: string;
  title: string;
  status: string;
}

export interface SessionParams {
  at: string;
  sid: string;
  bl: string;
  hasWizData: boolean;
  url: string;
}

export interface ImportStatus {
  url: string;
  status: 'pending' | 'processing' | 'success' | 'failed';
  error?: string;
  sourceId?: string;
}

export interface BulkImportProgress {
  total: number;
  completed: number;
  failed: number;
  items: ImportStatus[];
}

export interface UserSettings {
  defaultNotebookId?: string;
  autoOpenNotebook: boolean;
  showConfirmation: boolean;
  accountIndex: number;
  extractionMode?: 'full' | 'main' | 'ask';
  preserveFormatting?: boolean;
}

export interface ExtractionMetadata {
  title?: string;
  description?: string | null;
  author?: string | null;
  publishDate?: string | null;
  url?: string;
  domain?: string;
  extractedAt?: string;
  parser?: string;
  parserIcon?: string;
  parserDescription?: string;
  extractionMode?: string;
  selectionLength?: number;
  wordCount?: number;
  charCount?: number;
  elementTag?: string;
  elementClass?: string;
  elementId?: string;
}

export interface ExtractionResult {
  success: boolean;
  title: string;
  content: string;
  url?: string;
  error?: string;
  metadata?: ExtractionMetadata;
}

export interface SourceDetails {
  id: string;
  name: string;
  type: 'URL' | 'TEXT' | 'YOUTUBE';
  textContentSnippets?: string[];
  raw?: unknown;
}

// YouTube-related types
export interface YouTubeVideo {
  videoId: string;
  url: string;
  title?: string;
}

export interface YouTubePlaylistInfo {
  playlistId: string;
  title?: string;
  videos: YouTubeVideo[];
  totalVideos?: number;
}

export interface YouTubeChannelInfo {
  channelId: string;
  title?: string;
  videos: YouTubeVideo[];
}

// Multi-account types
export interface GoogleAccount {
  name: string;
  email: string;
  photoUrl?: string;
  index: string;
  id: string;
  isActive: boolean;
  isDefault: boolean;
}

export interface AccountSettings {
  selectedAccountIndex?: string;
  accounts?: GoogleAccount[];
}

// Export types
export interface ExportOptions {
  format: 'md' | 'txt' | 'json';
  notebookName?: string;
  selectedSourceIds?: string[];
}

// Analytics types
export interface AnalyticsData {
  installDate: number;
  userId: string;
  firstImportDate?: number;
}

export interface UsageStats {
  importCount: number;
  exportCount: number;
  notebooksCreated: number;
  lastImportDate: number;
  lastExportDate?: number;
  dailyImports: Record<string, number>;
  streakCurrent: number;
  streakLongest: number;
  milestones: MilestoneFlags;
}

export interface MilestoneFlags {
  imports_10: boolean;
  imports_50: boolean;
  imports_100: boolean;
  imports_500: boolean;
  imports_1000: boolean;
  streak_7: boolean;
  streak_30: boolean;
  streak_100: boolean;
  first_export: boolean;
  notebooks_10: boolean;
  notebooks_50: boolean;
}

export interface Milestone {
  id: keyof MilestoneFlags;
  title: string;
  description: string;
  icon: string;
  threshold?: number;
}
