// Platform registry and detection

import type { PlatformConfig } from './base';
import { isHostExactOrSubdomain } from '../../lib/security';

// Platform implementations will be registered here
const platforms: PlatformConfig[] = [];

/**
 * Register a platform configuration
 */
export function registerPlatform(platform: PlatformConfig): void {
  platforms.push(platform);
}

/**
 * Detect which platform the current page belongs to
 */
export function detectPlatform(): PlatformConfig | null {
  const hostname = window.location.hostname;

  for (const platform of platforms) {
    if (isHostExactOrSubdomain(hostname, platform.hostnames)) {
      return platform;
    }
  }

  return null;
}

/**
 * Get all registered platforms
 */
export function getAllPlatforms(): PlatformConfig[] {
  return [...platforms];
}

/**
 * Clear all registered platforms (for testing)
 */
export function clearPlatforms(): void {
  platforms.length = 0;
}
