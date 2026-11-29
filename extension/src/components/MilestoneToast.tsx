import React, { useEffect, useRef } from 'react';
import { X, Sparkles } from 'lucide-react';
import confetti from 'canvas-confetti';
import type { Milestone } from '../lib/analytics';

interface MilestoneToastProps {
  milestone: Milestone;
  onClose: () => void;
}

export const MilestoneToast: React.FC<MilestoneToastProps> = ({ milestone, onClose }) => {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    // Trigger confetti animation
    const duration = 3000;
    const animationEnd = Date.now() + duration;
    const defaults = { startVelocity: 30, spread: 360, ticks: 60, zIndex: 0 };

    const randomInRange = (min: number, max: number) => {
      return Math.random() * (max - min) + min;
    };

    const interval = setInterval(() => {
      const timeLeft = animationEnd - Date.now();

      if (timeLeft <= 0) {
        clearInterval(interval);
        return;
      }

      const particleCount = 50 * (timeLeft / duration);

      confetti({
        ...defaults,
        particleCount,
        origin: { x: randomInRange(0.1, 0.3), y: Math.random() - 0.2 },
      });
      confetti({
        ...defaults,
        particleCount,
        origin: { x: randomInRange(0.7, 0.9), y: Math.random() - 0.2 },
      });
    }, 250);

    // Auto-dismiss after 5 seconds
    const timeout = setTimeout(() => {
      onCloseRef.current();
    }, 5000);

    return () => {
      clearInterval(interval);
      clearTimeout(timeout);
    };
  }, [milestone.id]);

  return (
    <div className="fixed top-4 right-4 z-50 animate-slide-in-right">
      <div className="bg-gradient-to-br from-yellow-50 to-yellow-100 border-2 border-yellow-400 rounded-lg shadow-2xl p-4 min-w-[300px] max-w-[400px]">
        <div className="flex items-start gap-3">
          {/* Icon */}
          <div className="text-4xl flex-shrink-0">{milestone.icon}</div>

          {/* Content */}
          <div className="flex-1">
            <div className="flex items-center gap-2 mb-1">
              <Sparkles className="h-4 w-4 text-yellow-600" />
              <h4 className="text-sm font-bold text-gray-900">Milestone Unlocked!</h4>
            </div>
            <p className="text-base font-semibold text-gray-800 mb-1">{milestone.title}</p>
            <p className="text-sm text-gray-600">{milestone.description}</p>
          </div>

          {/* Close Button */}
          <button
            onClick={onClose}
            className="flex-shrink-0 text-gray-400 hover:text-gray-600 transition-colors"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
  );
};

interface MilestoneToastContainerProps {
  milestones: Milestone[];
  onDismiss: (milestoneId: string) => void;
}

export const MilestoneToastContainer: React.FC<MilestoneToastContainerProps> = ({
  milestones,
  onDismiss,
}) => {
  return (
    <>
      {milestones.map((milestone, index) => (
        <div
          key={milestone.id}
          style={{
            top: `${16 + index * 120}px`, // Stack toasts vertically
          }}
        >
          <MilestoneToast
            milestone={milestone}
            onClose={() => onDismiss(milestone.id)}
          />
        </div>
      ))}
    </>
  );
};
