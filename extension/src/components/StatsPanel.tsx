import React, { useState, useEffect } from 'react';
import { TrendingUp, Download, BookOpen, Calendar, Trophy, Award } from 'lucide-react';
import { getUsageStats, MILESTONES, type UsageStats, type Milestone } from '../lib/analytics';

export const StatsPanel: React.FC = () => {
  const [stats, setStats] = useState<UsageStats | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    const loadStats = async () => {
      try {
        const usageStats = await getUsageStats();
        if (!active) return;
        setStats(usageStats);
      } catch (error) {
        console.error('Failed to load stats:', error);
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    };
    void loadStats();
    return () => {
      active = false;
    };
  }, []);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-8">
        <div className="text-gray-500">Loading stats...</div>
      </div>
    );
  }

  if (!stats) {
    return (
      <div className="flex items-center justify-center py-8">
        <div className="text-gray-500">No stats available</div>
      </div>
    );
  }

  const getNextMilestone = (category: 'imports' | 'streak' | 'notebooks'): Milestone | null => {
    if (category === 'imports') {
      const importMilestones = MILESTONES.filter(m => m.id.startsWith('imports_'));
      return importMilestones.find(m => !stats.milestones[m.id]) || null;
    } else if (category === 'streak') {
      const streakMilestones = MILESTONES.filter(m => m.id.startsWith('streak_'));
      return streakMilestones.find(m => !stats.milestones[m.id]) || null;
    } else if (category === 'notebooks') {
      const notebookMilestones = MILESTONES.filter(m => m.id.startsWith('notebooks_'));
      return notebookMilestones.find(m => !stats.milestones[m.id]) || null;
    }
    return null;
  };

  const getProgress = (current: number, threshold: number): number => {
    return Math.min((current / threshold) * 100, 100);
  };

  const unlockedMilestones = MILESTONES.filter(m => stats.milestones[m.id]);
  const lockedMilestones = MILESTONES.filter(m => !stats.milestones[m.id]);

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-2 mb-4">
        <TrendingUp className="h-5 w-5 text-primary-600" />
        <h3 className="text-lg font-semibold">Usage Statistics</h3>
      </div>

      {/* Stats Grid */}
      <div className="grid grid-cols-2 gap-3">
        {/* Total Imports */}
        <div className="bg-gradient-to-br from-blue-50 to-blue-100 border border-blue-200 rounded-lg p-4">
          <div className="flex items-center gap-2 mb-1">
            <BookOpen className="h-4 w-4 text-blue-600" />
            <span className="text-xs font-medium text-blue-700">Total Imports</span>
          </div>
          <div className="text-2xl font-bold text-blue-900">{stats.importCount}</div>
        </div>

        {/* Total Exports */}
        <div className="bg-gradient-to-br from-green-50 to-green-100 border border-green-200 rounded-lg p-4">
          <div className="flex items-center gap-2 mb-1">
            <Download className="h-4 w-4 text-green-600" />
            <span className="text-xs font-medium text-green-700">Total Exports</span>
          </div>
          <div className="text-2xl font-bold text-green-900">{stats.exportCount}</div>
        </div>

        {/* Current Streak */}
        <div className="bg-gradient-to-br from-orange-50 to-orange-100 border border-orange-200 rounded-lg p-4">
          <div className="flex items-center gap-2 mb-1">
            <span className="text-lg">🔥</span>
            <span className="text-xs font-medium text-orange-700">Current Streak</span>
          </div>
          <div className="text-2xl font-bold text-orange-900">
            {stats.streakCurrent} {stats.streakCurrent === 1 ? 'day' : 'days'}
          </div>
        </div>

        {/* Longest Streak */}
        <div className="bg-gradient-to-br from-purple-50 to-purple-100 border border-purple-200 rounded-lg p-4">
          <div className="flex items-center gap-2 mb-1">
            <Trophy className="h-4 w-4 text-purple-600" />
            <span className="text-xs font-medium text-purple-700">Longest Streak</span>
          </div>
          <div className="text-2xl font-bold text-purple-900">
            {stats.streakLongest} {stats.streakLongest === 1 ? 'day' : 'days'}
          </div>
        </div>
      </div>

      {/* Progress to Next Milestone */}
      <div className="space-y-3">
        <h4 className="text-sm font-semibold text-gray-700">Progress to Next Milestone</h4>

        {/* Imports Progress */}
        {(() => {
          const nextMilestone = getNextMilestone('imports');
          if (nextMilestone && nextMilestone.threshold) {
            const progress = getProgress(stats.importCount, nextMilestone.threshold);
            return (
              <div className="bg-white border border-gray-200 rounded-lg p-3">
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-2">
                    <span className="text-lg">{nextMilestone.icon}</span>
                    <span className="text-xs font-medium text-gray-700">
                      {nextMilestone.title}
                    </span>
                  </div>
                  <span className="text-xs text-gray-500">
                    {stats.importCount} / {nextMilestone.threshold}
                  </span>
                </div>
                <div className="w-full bg-gray-200 rounded-full h-2">
                  <div
                    className="bg-blue-600 h-2 rounded-full transition-all duration-300"
                    style={{ width: `${progress}%` }}
                  />
                </div>
              </div>
            );
          }
          return null;
        })()}

        {/* Streak Progress */}
        {(() => {
          const nextMilestone = getNextMilestone('streak');
          if (nextMilestone && nextMilestone.threshold) {
            const progress = getProgress(stats.streakCurrent, nextMilestone.threshold);
            return (
              <div className="bg-white border border-gray-200 rounded-lg p-3">
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-2">
                    <span className="text-lg">{nextMilestone.icon}</span>
                    <span className="text-xs font-medium text-gray-700">
                      {nextMilestone.title}
                    </span>
                  </div>
                  <span className="text-xs text-gray-500">
                    {stats.streakCurrent} / {nextMilestone.threshold}
                  </span>
                </div>
                <div className="w-full bg-gray-200 rounded-full h-2">
                  <div
                    className="bg-orange-600 h-2 rounded-full transition-all duration-300"
                    style={{ width: `${progress}%` }}
                  />
                </div>
              </div>
            );
          }
          return null;
        })()}

        {/* Notebooks Progress */}
        {(() => {
          const nextMilestone = getNextMilestone('notebooks');
          if (nextMilestone && nextMilestone.threshold) {
            const progress = getProgress(stats.notebooksCreated, nextMilestone.threshold);
            return (
              <div className="bg-white border border-gray-200 rounded-lg p-3">
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-2">
                    <span className="text-lg">{nextMilestone.icon}</span>
                    <span className="text-xs font-medium text-gray-700">
                      {nextMilestone.title}
                    </span>
                  </div>
                  <span className="text-xs text-gray-500">
                    {stats.notebooksCreated} / {nextMilestone.threshold}
                  </span>
                </div>
                <div className="w-full bg-gray-200 rounded-full h-2">
                  <div
                    className="bg-purple-600 h-2 rounded-full transition-all duration-300"
                    style={{ width: `${progress}%` }}
                  />
                </div>
              </div>
            );
          }
          return null;
        })()}
      </div>

      {/* Milestones */}
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <Award className="h-4 w-4 text-yellow-600" />
          <h4 className="text-sm font-semibold text-gray-700">
            Milestones ({unlockedMilestones.length}/{MILESTONES.length})
          </h4>
        </div>

        {/* Unlocked Milestones */}
        {unlockedMilestones.length > 0 && (
          <div className="space-y-2">
            <p className="text-xs font-medium text-gray-600">Unlocked</p>
            <div className="grid grid-cols-2 gap-2">
              {unlockedMilestones.map((milestone) => (
                <div
                  key={milestone.id}
                  className="bg-gradient-to-br from-yellow-50 to-yellow-100 border-2 border-yellow-400 rounded-lg p-3"
                >
                  <div className="text-center">
                    <div className="text-2xl mb-1">{milestone.icon}</div>
                    <div className="text-xs font-semibold text-gray-800">{milestone.title}</div>
                    <div className="text-xs text-gray-600 mt-1">{milestone.description}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Locked Milestones */}
        {lockedMilestones.length > 0 && (
          <div className="space-y-2">
            <p className="text-xs font-medium text-gray-600">Locked</p>
            <div className="grid grid-cols-2 gap-2">
              {lockedMilestones.slice(0, 6).map((milestone) => (
                <div
                  key={milestone.id}
                  className="bg-gray-100 border border-gray-300 rounded-lg p-3 opacity-60"
                >
                  <div className="text-center">
                    <div className="text-2xl mb-1 grayscale">{milestone.icon}</div>
                    <div className="text-xs font-semibold text-gray-600">{milestone.title}</div>
                    <div className="text-xs text-gray-500 mt-1">{milestone.description}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Last Activity */}
      <div className="text-xs text-gray-500 pt-2 border-t">
        <div className="flex items-center gap-1">
          <Calendar className="h-3 w-3" />
          <span>
            Last import:{' '}
            {stats.lastImportDate
              ? new Date(stats.lastImportDate).toLocaleDateString()
              : 'Never'}
          </span>
        </div>
        {stats.lastExportDate && (
          <div className="flex items-center gap-1 mt-1">
            <Download className="h-3 w-3" />
            <span>Last export: {new Date(stats.lastExportDate).toLocaleDateString()}</span>
          </div>
        )}
      </div>
    </div>
  );
};
