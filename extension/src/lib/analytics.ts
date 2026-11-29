// Usage tracking and analytics (prototype-safe lookups & normalized defaults)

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

function createEmptyMilestones(): MilestoneFlags {
  return {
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
  };
}

function createInitialUsageStats(): UsageStats {
  return {
    importCount: 0,
    exportCount: 0,
    notebooksCreated: 0,
    lastImportDate: 0,
    dailyImports: {},
    streakCurrent: 0,
    streakLongest: 0,
    milestones: createEmptyMilestones(),
  };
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

export async function initializeAnalytics(): Promise<void> {
  const { analytics } = await chrome.storage.sync.get('analytics');
  if (!analytics) {
    const analyticsData: AnalyticsData = {
      installDate: Date.now(),
      userId: generateUserId(),
    };
    await chrome.storage.sync.set({ analytics: analyticsData });
  }

  const { usageStats } = await chrome.storage.local.get('usageStats');
  if (!usageStats) {
    await chrome.storage.local.set({ usageStats: createInitialUsageStats() });
  }
}

function generateUserId(): string {
  return `user_${Date.now()}_${Math.random().toString(36).substring(2, 15)}`;
}

export async function getUsageStats(): Promise<UsageStats> {
  const { usageStats } = await chrome.storage.local.get('usageStats');
  if (!usageStats || typeof usageStats !== 'object') {
    return createInitialUsageStats();
  }
  const raw = usageStats as Partial<UsageStats>;
  const safeDaily: Record<string, number> = {};
  if (raw.dailyImports && typeof raw.dailyImports === 'object') {
    for (const [k, v] of Object.entries(raw.dailyImports)) {
      if (
        /^\d{4}-\d{2}-\d{2}$/.test(k) &&
        Object.hasOwn(raw.dailyImports, k) &&
        typeof v === 'number' &&
        Number.isFinite(v)
      ) {
        safeDaily[k] = v;
      }
    }
  }
  return {
    importCount: typeof raw.importCount === 'number' ? raw.importCount : 0,
    exportCount: typeof raw.exportCount === 'number' ? raw.exportCount : 0,
    notebooksCreated: typeof raw.notebooksCreated === 'number' ? raw.notebooksCreated : 0,
    lastImportDate: typeof raw.lastImportDate === 'number' ? raw.lastImportDate : 0,
    lastExportDate: typeof raw.lastExportDate === 'number' ? raw.lastExportDate : undefined,
    dailyImports: safeDaily,
    streakCurrent: typeof raw.streakCurrent === 'number' ? raw.streakCurrent : 0,
    streakLongest: typeof raw.streakLongest === 'number' ? raw.streakLongest : 0,
    milestones: {
      ...createEmptyMilestones(),
      ...(raw.milestones || {}),
    },
  };
}

export async function trackImport(count: number = 1): Promise<{ newMilestones: Milestone[] }> {
  const safeCount = Math.max(0, Math.floor(count));
  const stats = await getUsageStats();
  const today = getTodayString();
  const now = Date.now();

  stats.importCount += safeCount;
  stats.lastImportDate = now;
  const prevToday = Object.hasOwn(stats.dailyImports, today) ? stats.dailyImports[today] : 0;
  stats.dailyImports[today] = prevToday + safeCount;

  const { analytics } = await chrome.storage.sync.get('analytics');
  if (analytics && typeof analytics === 'object' && !analytics.firstImportDate) {
    await chrome.storage.sync.set({
      analytics: { ...analytics, firstImportDate: now },
    });
  }

  const { streakCurrent, streakLongest } = calculateStreak(stats.dailyImports);
  stats.streakCurrent = streakCurrent;
  stats.streakLongest = Math.max(streakLongest, stats.streakLongest);

  const newMilestones = checkMilestones(stats);
  await chrome.storage.local.set({ usageStats: stats });

  return { newMilestones };
}

export async function trackExport(count: number = 1): Promise<{ newMilestones: Milestone[] }> {
  const safeCount = Math.max(0, Math.floor(count));
  const stats = await getUsageStats();
  stats.exportCount += safeCount;
  stats.lastExportDate = Date.now();

  const newMilestones = checkMilestones(stats);
  await chrome.storage.local.set({ usageStats: stats });
  return { newMilestones };
}

export async function trackNotebookCreated(): Promise<{ newMilestones: Milestone[] }> {
  const stats = await getUsageStats();
  stats.notebooksCreated += 1;

  const newMilestones = checkMilestones(stats);
  await chrome.storage.local.set({ usageStats: stats });
  return { newMilestones };
}

function calculateStreak(dailyImports: Record<string, number>): {
  streakCurrent: number;
  streakLongest: number;
} {
  const dates = Object.keys(dailyImports).sort().reverse();
  if (dates.length === 0) return { streakCurrent: 0, streakLongest: 0 };

  let currentStreak = 0;
  let longestStreak = 0;
  let tempStreak = 0;
  const today = getTodayString();
  const expectedDate = new Date(today);

  for (const dateStr of dates) {
    const expectedStr = expectedDate.toISOString().split('T')[0];
    if (dateStr === expectedStr) {
      currentStreak++;
      expectedDate.setDate(expectedDate.getDate() - 1);
    } else {
      break;
    }
  }

  let prevDate: Date | null = null;
  for (const dateStr of [...dates].reverse()) {
    const date = new Date(dateStr);
    if (!prevDate) {
      tempStreak = 1;
    } else {
      const dayDiff = Math.floor(
        (date.getTime() - prevDate.getTime()) / (1000 * 60 * 60 * 24)
      );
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

function checkMilestones(stats: UsageStats): Milestone[] {
  const newMilestones: Milestone[] = [];
  const unlock = (id: keyof MilestoneFlags) => {
    stats.milestones[id] = true;
    const found = MILESTONES.find((m) => m.id === id);
    if (found) newMilestones.push(found);
  };

  if (!stats.milestones.imports_10 && stats.importCount >= 10) unlock('imports_10');
  if (!stats.milestones.imports_50 && stats.importCount >= 50) unlock('imports_50');
  if (!stats.milestones.imports_100 && stats.importCount >= 100) unlock('imports_100');
  if (!stats.milestones.imports_500 && stats.importCount >= 500) unlock('imports_500');
  if (!stats.milestones.imports_1000 && stats.importCount >= 1000) unlock('imports_1000');

  if (!stats.milestones.streak_7 && stats.streakCurrent >= 7) unlock('streak_7');
  if (!stats.milestones.streak_30 && stats.streakCurrent >= 30) unlock('streak_30');
  if (!stats.milestones.streak_100 && stats.streakCurrent >= 100) unlock('streak_100');

  if (!stats.milestones.first_export && stats.exportCount >= 1) unlock('first_export');

  if (!stats.milestones.notebooks_10 && stats.notebooksCreated >= 10) unlock('notebooks_10');
  if (!stats.milestones.notebooks_50 && stats.notebooksCreated >= 50) unlock('notebooks_50');

  return newMilestones;
}

function getTodayString(): string {
  return new Date().toISOString().split('T')[0];
}

export async function getDaysSinceInstall(): Promise<number> {
  const { analytics } = await chrome.storage.sync.get('analytics');
  if (!analytics || typeof analytics.installDate !== 'number') return 0;
  return Math.floor((Date.now() - analytics.installDate) / (1000 * 60 * 60 * 24));
}

export async function resetStatistics(): Promise<void> {
  await chrome.storage.local.set({ usageStats: createInitialUsageStats() });
}
