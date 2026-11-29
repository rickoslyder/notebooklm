import { type ClassValue, clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';
import { isAllowedYouTubeHost, isSafeHttpUrl } from './security';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function isValidURL(url: string): boolean {
  return isSafeHttpUrl(url);
}

export function isYouTubeURL(url: string): boolean {
  if (!isSafeHttpUrl(url)) return false;
  try {
    const urlObj = new URL(url);
    return isAllowedYouTubeHost(urlObj.hostname);
  } catch {
    return false;
  }
}

export function extractYouTubeVideoId(url: string): string | null {
  if (!isSafeHttpUrl(url)) return null;
  try {
    const urlObj = new URL(url);
    const host = urlObj.hostname.toLowerCase();
    if (!isAllowedYouTubeHost(host)) {
      return null;
    }

    if (host === 'youtu.be') {
      const id = urlObj.pathname.slice(1).split('/')[0];
      return /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }

    const v = urlObj.searchParams.get('v');
    return v && /^[a-zA-Z0-9_-]{11}$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

export function parseURLList(text: string): string[] {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.filter((line) => isValidURL(line));
}

export function formatDate(date: Date): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

export function truncate(str: string, length: number): string {
  return str.length > length ? `${str.slice(0, length)}...` : str;
}

export async function getCurrentTab(): Promise<chrome.tabs.Tab> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) {
    throw new Error('No active tab found');
  }
  return tab;
}

export async function getAllTabs(): Promise<chrome.tabs.Tab[]> {
  const tabs = await chrome.tabs.query({});
  return tabs.filter((tab) => typeof tab.url === 'string' && isSafeHttpUrl(tab.url));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class RateLimiter {
  private running = 0;

  constructor(private maxConcurrent: number = 3) {}

  async add<T>(fn: () => Promise<T>): Promise<T> {
    while (this.running >= this.maxConcurrent) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    this.running++;
    try {
      return await fn();
    } finally {
      this.running--;
    }
  }

  getRunning(): number {
    return this.running;
  }
}
