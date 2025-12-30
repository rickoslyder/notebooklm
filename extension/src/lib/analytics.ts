// Usage tracking and analytics
// Based on YouTube-to-NotebookLM extension implementation

export interface AnalyticsData {
  // Persistent data (chrome.storage.sync)
  installDate: number;
  userId: string;
  firstImportDate?: number;
}

export interface UsageStats {
  // Session data (chrome.storage.local)
  importCount: number;
  exportCount: number;
  notebooksCreated: number;
  lastImportDate: number;
  lastExportDate?: number;
  dailyImports: Record<string, number>; // { "2024-01-01": 5 }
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

export const MILESTONES: Milestone[] = [
  { id: 'imports_10', title: 'Getting Started', description: 'Import 10 sources', icon: '🌱', threshold: 10 },
  { id: 'imports_50', title: 'Power User', description: 'Import 50 sources', icon: '⚡', threshold: 50 },
  { id: 'imports_100', title: 'Century Club', description: 'Import 100 sources', icon: '💯', threshold: 100 },
  { id: 'imports_500', title: 'Knowledge Master', description: 'Import 500 sources', icon: '🧠', threshold: 500 },
  { id: 'imports_1000', title: 'Legend', description: 'Import 1000 sources', icon: '🏆', threshold: 1000 },
  { id: 'streak_7', title: 'Week Warrior', description: '7-day streak', icon: '📅', threshold: 7 },
  { id: 'streak_30', title: 'Monthly Master', description: '30-day streak', icon: '🗓️', threshold: 30 },
  { id: 'streak_100', title: 'Centurion', description: '100-day streak', icon: '🔥', threshold: 100 },
  { id: 'first_export', title: 'Data Exporter', description: 'Export your first notebook', icon: '📦' },
  { id: 'notebooks_10', title: 'Organizer', description: 'Create 10 notebooks', icon: '📚', threshold: 10 },
  { id: 'notebooks_50', title: 'Master Organizer', description: 'Create 50 notebooks', icon: '🗂️', threshold: 50 },
];

/**
 * Initialize analytics on extension install
 */
export async function initializeAnalytics(): Promise<void> {
  // Check if already initialized
  const { analytics } = await chrome.storage.sync.get('analytics');

  if (!analytics) {
    // First install
    const analyticsData: AnalyticsData = {
      installDate: Date.now(),
      userId: generateUserId(),
    };

    await chrome.storage.sync.set({ analytics: analyticsData });
  }

  // Initialize usage stats if not present
  const { usageStats } = await chrome.storage.local.get('usageStats');

  if (!usageStats) {
    const initialStats: UsageStats = {
      importCount: 0,
      exportCount: 0,
      notebooksCreated: 0,
      lastImportDate: 0,
      dailyImports: {},
      streakCurrent: 0,
      streakLongest: 0,
      milestones: {
        imports_10: false,
        imports_50: false,
        imports_100: false,
        imports_500: false,
        imports_1000: false,
        streak_7: false,
        streak_30: false,
        streak_100: false,
        first_export: false,
        notebooks_10: false,
        notebooks_50: false,
      },
    };

    await chrome.storage.local.set({ usageStats: initialStats });
  }
}

/**
 * Generate unique user ID
 */
function generateUserId(): string {
  return 'user_' + Date.now() + '_' + Math.random().toString(36).substring(2, 15);
}

/**
 * Get current usage stats
 */
export async function getUsageStats(): Promise<UsageStats> {
  const { usageStats } = await chrome.storage.local.get('usageStats');
  return usageStats || {
    importCount: 0,
    exportCount: 0,
    notebooksCreated: 0,
    lastImportDate: 0,
    dailyImports: {},
    streakCurrent: 0,
    streakLongest: 0,
    milestones: {},
  };
}

/**
 * Track an import event
 */
export async function trackImport(count: number = 1): Promise<{ newMilestones: Milestone[] }> {
  const stats = await getUsageStats();
  const today = getTodayString();
  const now = Date.now();

  // Update counts
  stats.importCount += count;
  stats.lastImportDate = now;
  stats.dailyImports[today] = (stats.dailyImports[today] || 0) + count;

  // Update first import date if not set
  const { analytics } = await chrome.storage.sync.get('analytics');
  if (analytics && !analytics.firstImportDate) {
    analytics.firstImportDate = now;
    await chrome.storage.sync.set({ analytics });
  }

  // Calculate streak
  const { streakCurrent, streakLongest } = calculateStreak(stats.dailyImports);
  stats.streakCurrent = streakCurrent;
  stats.streakLongest = Math.max(streakLongest, stats.streakLongest);

  // Check for new milestones
  const newMilestones = checkMilestones(stats);

  // Save updated stats
  await chrome.storage.local.set({ usageStats: stats });

  return { newMilestones };
}

/**
 * Track an export event
 */
export async function trackExport(count: number = 1): Promise<{ newMilestones: Milestone[] }> {
  const stats = await getUsageStats();

  stats.exportCount += count;
  stats.lastExportDate = Date.now();

  // Check for new milestones
  const newMilestones = checkMilestones(stats);

  await chrome.storage.local.set({ usageStats: stats });

  return { newMilestones };
}

/**
 * Track notebook creation
 */
export async function trackNotebookCreated(): Promise<{ newMilestones: Milestone[] }> {
  const stats = await getUsageStats();

  stats.notebooksCreated += 1;

  // Check for new milestones
  const newMilestones = checkMilestones(stats);

  await chrome.storage.local.set({ usageStats: stats });

  return { newMilestones };
}

/**
 * Calculate current streak from daily imports
 */
function calculateStreak(dailyImports: Record<string, number>): {
  streakCurrent: number;
  streakLongest: number;
} {
  const dates = Object.keys(dailyImports).sort().reverse(); // Most recent first
  if (dates.length === 0) return { streakCurrent: 0, streakLongest: 0 };

  let currentStreak = 0;
  let longestStreak = 0;
  let tempStreak = 0;
  const today = getTodayString();
  let expectedDate = new Date(today);

  // Calculate current streak (from today backwards)
  for (const dateStr of dates) {
    const expectedStr = expectedDate.toISOString().split('T')[0];

    if (dateStr === expectedStr) {
      currentStreak++;
      expectedDate.setDate(expectedDate.getDate() - 1);
    } else {
      break;
    }
  }

  // Calculate longest streak (scan all history)
  let prevDate: Date | null = null;
  for (const dateStr of dates.reverse()) {
    const date = new Date(dateStr);

    if (!prevDate) {
      tempStreak = 1;
    } else {
      const dayDiff = Math.floor((date.getTime() - prevDate.getTime()) / (1000 * 60 * 60 * 24));
      if (dayDiff === 1) {
        tempStreak++;
      } else {
        longestStreak = Math.max(longestStreak, tempStreak);
        tempStreak = 1;
      }
    }

    prevDate = date;
  }
  longestStreak = Math.max(longestStreak, tempStreak);

  return { streakCurrent: currentStreak, streakLongest: longestStreak };
}

/**
 * Check for newly achieved milestones
 */
function checkMilestones(stats: UsageStats): Milestone[] {
  const newMilestones: Milestone[] = [];

  // Import milestones
  if (!stats.milestones.imports_10 && stats.importCount >= 10) {
    stats.milestones.imports_10 = true;
    newMilestones.push(MILESTONES.find(m => m.id === 'imports_10')!);
  }
  if (!stats.milestones.imports_50 && stats.importCount >= 50) {
    stats.milestones.imports_50 = true;
    newMilestones.push(MILESTONES.find(m => m.id === 'imports_50')!);
  }
  if (!stats.milestones.imports_100 && stats.importCount >= 100) {
    stats.milestones.imports_100 = true;
    newMilestones.push(MILESTONES.find(m => m.id === 'imports_100')!);
  }
  if (!stats.milestones.imports_500 && stats.importCount >= 500) {
    stats.milestones.imports_500 = true;
    newMilestones.push(MILESTONES.find(m => m.id === 'imports_500')!);
  }
  if (!stats.milestones.imports_1000 && stats.importCount >= 1000) {
    stats.milestones.imports_1000 = true;
    newMilestones.push(MILESTONES.find(m => m.id === 'imports_1000')!);
  }

  // Streak milestones
  if (!stats.milestones.streak_7 && stats.streakCurrent >= 7) {
    stats.milestones.streak_7 = true;
    newMilestones.push(MILESTONES.find(m => m.id === 'streak_7')!);
  }
  if (!stats.milestones.streak_30 && stats.streakCurrent >= 30) {
    stats.milestones.streak_30 = true;
    newMilestones.push(MILESTONES.find(m => m.id === 'streak_30')!);
  }
  if (!stats.milestones.streak_100 && stats.streakCurrent >= 100) {
    stats.milestones.streak_100 = true;
    newMilestones.push(MILESTONES.find(m => m.id === 'streak_100')!);
  }

  // Export milestone
  if (!stats.milestones.first_export && stats.exportCount >= 1) {
    stats.milestones.first_export = true;
    newMilestones.push(MILESTONES.find(m => m.id === 'first_export')!);
  }

  // Notebook milestones
  if (!stats.milestones.notebooks_10 && stats.notebooksCreated >= 10) {
    stats.milestones.notebooks_10 = true;
    newMilestones.push(MILESTONES.find(m => m.id === 'notebooks_10')!);
  }
  if (!stats.milestones.notebooks_50 && stats.notebooksCreated >= 50) {
    stats.milestones.notebooks_50 = true;
    newMilestones.push(MILESTONES.find(m => m.id === 'notebooks_50')!);
  }

  return newMilestones;
}

/**
 * Get today's date as string (YYYY-MM-DD)
 */
function getTodayString(): string {
  return new Date().toISOString().split('T')[0];
}

/**
 * Get days since install
 */
export async function getDaysSinceInstall(): Promise<number> {
  const { analytics } = await chrome.storage.sync.get('analytics');
  if (!analytics || !analytics.installDate) return 0;

  const now = Date.now();
  const daysDiff = Math.floor((now - analytics.installDate) / (1000 * 60 * 60 * 24));
  return daysDiff;
}

/**
 * Reset all statistics (for testing or user request)
 */
export async function resetStatistics(): Promise<void> {
  const initialStats: UsageStats = {
    importCount: 0,
    exportCount: 0,
    notebooksCreated: 0,
    lastImportDate: 0,
    dailyImports: {},
    streakCurrent: 0,
    streakLongest: 0,
    milestones: {
      imports_10: false,
      imports_50: false,
      imports_100: false,
      imports_500: false,
      imports_1000: false,
      streak_7: false,
      streak_30: false,
      streak_100: false,
      first_export: false,
      notebooks_10: false,
      notebooks_50: false,
    },
  };

  await chrome.storage.local.set({ usageStats: initialStats });
}
