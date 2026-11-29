// YouTube platform integration

import { BasePlatform, type ScrapedContent, type ImportCallback } from './base';
import { DOMObserver } from '../utils/observer';
import { stateManager } from '../utils/state';
import { NotebookLMButton } from '../ui/button';
import { NotebookDropdown } from '../ui/dropdown';
// YouTube helpers not needed for this implementation

export class YouTubePlatform extends BasePlatform {
  name = 'YouTube';
  hostnames = ['youtube.com', 'www.youtube.com'];
  selectors = {
    UI_TARGET_ELEMENT: '[role="main"] yt-button-view-model.ytd-menu-renderer',
    FALLBACK_ELEMENT: 'ytd-watch-metadata',
  };

  private domObserver: DOMObserver | null = null;
  private dropdown: NotebookDropdown | null = null;
  private pageType: 'video' | 'playlist' | 'search' | 'channel' | null = null;

  async scrapeContent(): Promise<ScrapedContent | null> {
    try {
      const url = window.location.href;

      // Handle different page types
      switch (this.pageType) {
        case 'video':
          return this.scrapeVideoPage(url);
        case 'playlist':
          return this.scrapePlaylistPage(url);
        case 'search':
          return this.scrapeSearchResults(url);
        case 'channel':
          return this.scrapeChannelPage(url);
        default:
          return null;
      }
    } catch (error) {
      console.error('[YouTube] Failed to scrape content:', error);
      return null;
    }
  }

  private scrapeVideoPage(url: string): ScrapedContent | null {
    // Get video title
    const titleElement = document.querySelector('h1.ytd-watch-metadata yt-formatted-string') ||
                        document.querySelector('h1 yt-formatted-string');
    const title = titleElement?.textContent?.trim() || 'YouTube Video';

    // Get video description
    const descElement = document.querySelector('ytd-text-inline-expander[slot="content"]') ||
                       document.querySelector('#description');
    const description = descElement?.textContent?.trim() || '';

    return {
      type: 'video',
      title,
      content: description || `YouTube Video: ${title}`,
      url,
      metadata: {
        platform: 'YouTube',
        pageType: 'video',
      },
    };
  }

  private scrapePlaylistPage(url: string): ScrapedContent | null {
    const titleElement = document.querySelector('h1.ytd-playlist-header-renderer yt-formatted-string') ||
                        document.querySelector('.dynamic-text-view-model-wiz__h1');
    const title = titleElement?.textContent?.trim() || 'YouTube Playlist';

    // Get playlist videos
    const videoElements = document.querySelectorAll('ytd-playlist-video-renderer');
    const videos: string[] = [];

    videoElements.forEach((video) => {
      const videoTitle = video.querySelector('#video-title')?.textContent?.trim();
      const videoLink = video.querySelector('a#thumbnail')?.getAttribute('href');

      if (videoTitle && videoLink && videoLink.startsWith('/') && !videoLink.startsWith('//')) {
        const fullUrl = `https://www.youtube.com${videoLink}`;
        videos.push(`- [${videoTitle}](${fullUrl})`);
      }
    });

    const content = videos.length > 0
      ? `**${title}**\n\n${videos.join('\n')}`
      : `Playlist: ${title}`;

    return {
      type: 'video',
      title,
      content,
      url,
      metadata: {
        platform: 'YouTube',
        pageType: 'playlist',
        videoCount: videos.length,
      },
    };
  }

  private scrapeSearchResults(url: string): ScrapedContent | null {
    // Get search query
    const urlParams = new URLSearchParams(window.location.search);
    const query = urlParams.get('search_query') || 'Search Results';
    const title = `YouTube Search: ${query}`;

    // Get search result videos
    const videoElements = document.querySelectorAll('ytd-video-renderer, ytd-grid-video-renderer');
    const sources: Array<{ type: 'YOUTUBE'; url: string; title: string }> = [];

    videoElements.forEach((video, index) => {
      if (index >= 20) return; // Limit to first 20 results

      const videoTitle = video.querySelector('#video-title')?.textContent?.trim();
      const videoLink = video.querySelector('a#thumbnail')?.getAttribute('href');

      if (videoTitle && videoLink && videoLink.startsWith('/') && !videoLink.startsWith('//')) {
        const fullUrl = `https://www.youtube.com${videoLink.split('&')[0]}`; // Remove extra params
        sources.push({
          type: 'YOUTUBE',
          url: fullUrl,
          title: videoTitle,
        });
      }
    });

    if (sources.length === 0) {
      return null;
    }

    // Create a summary content for display
    const content = `Found ${sources.length} videos for search: ${query}`;

    return {
      type: 'video',
      title,
      content,
      url,
      sources, // Include the individual video sources
      metadata: {
        platform: 'YouTube',
        pageType: 'search',
        resultCount: sources.length,
        query,
      },
    };
  }

  private scrapeChannelPage(url: string): ScrapedContent | null {
    const titleElement = document.querySelector('#channel-name yt-formatted-string, .dynamic-text-view-model-wiz__h1');
    const title = titleElement?.textContent?.trim() || 'YouTube Channel';

    const descElement = document.querySelector('#description');
    const description = descElement?.textContent?.trim() || '';

    return {
      type: 'video',
      title,
      content: description || `YouTube Channel: ${title}`,
      url,
      metadata: {
        platform: 'YouTube',
        pageType: 'channel',
      },
    };
  }

  injectUI(onImport: ImportCallback): void {
    const updateUI = () => {
      // Detect page type
      this.detectPageType();

      const targetElement = this.getTargetElementForPageType();

      if (!targetElement) {
        // Remove button if target is gone
        if (this.button && this.button.parentNode) {
          this.button.parentNode.removeChild(this.button);
        }
        this.buttonComponent?.destroy();
        this.buttonComponent = null;
        this.dropdown?.destroy();
        this.dropdown = null;
        this.button = null;
        return;
      }

      // Check if button already exists
      if (this.button && document.body.contains(this.button)) {
        return; // Button already injected
      }

      // Clean up any stale detached instances before re-creating
      this.buttonComponent?.destroy();
      this.dropdown?.destroy();

      // Create button container
      const container = document.createElement('div');
      container.style.display = 'inline-block';
      container.style.marginRight = '8px';
      container.style.position = 'relative';

      // Use simpler YouTube-compatible styling
      const buttonClasses = this.pageType === 'search'
        ? 'yt-spec-button-shape-next yt-spec-button-shape-next--tonal yt-spec-button-shape-next--mono yt-spec-button-shape-next--size-m'
        : 'yt-spec-button-shape-next yt-spec-button-shape-next--filled yt-spec-button-shape-next--mono yt-spec-button-shape-next--size-m';

      this.buttonComponent = new NotebookLMButton({
        className: buttonClasses,
        onClick: () => this.handleButtonClick(),
      });
      const button = this.buttonComponent.getElement();

      // Create dropdown
      this.dropdown = new NotebookDropdown({
        onCreateNew: async (title) => {
          const content = await this.scrapeContent();
          if (!content) {
            throw new Error('No content found');
          }
          await onImport(content, '', true, title);
        },
        onSelectExisting: async (notebookId) => {
          const content = await this.scrapeContent();
          if (!content) {
            throw new Error('No content found');
          }
          await onImport(content, notebookId, false);
        },
      });

      container.appendChild(button);
      container.appendChild(this.dropdown.getElement());

      // Insert before target element (like YouTube-to-NotebookLM does)
      targetElement.parentNode?.insertBefore(container, targetElement);

      this.button = container;
    };

    // Set up observer
    this.domObserver = new DOMObserver(updateUI, {
      debounce: 200,
    });
    this.domObserver.observe();
  }

  private detectPageType(): void {
    const url = window.location.href;

    if (url.includes('/watch?')) {
      this.pageType = 'video';
    } else if (url.includes('/playlist?')) {
      this.pageType = 'playlist';
    } else if (url.includes('/results?')) {
      this.pageType = 'search';
    } else if (url.includes('/channel/') || url.includes('/@')) {
      this.pageType = 'channel';
    } else {
      this.pageType = null;
    }
  }

  private getTargetElementForPageType(): HTMLElement | null {
    switch (this.pageType) {
      case 'video':
        // Video page - insert before action buttons
        return document.querySelector<HTMLElement>('[role="main"] yt-button-view-model.ytd-menu-renderer') ||
               document.querySelector<HTMLElement>('ytd-watch-metadata #actions');

      case 'playlist':
        // Playlist page - insert in header
        return document.querySelector<HTMLElement>('.dynamic-text-view-model-wiz__h1') ||
               document.querySelector<HTMLElement>('.dynamicTextViewModelH1');

      case 'search':
        // Search results page - back to original position
        return document.querySelector<HTMLElement>('ytd-button-renderer.ytd-search-header-renderer');

      case 'channel':
        // Channel page
        return document.querySelector<HTMLElement>('.dynamic-text-view-model-wiz__h1');

      default:
        return null;
    }
  }

  private async handleButtonClick(): Promise<void> {
    // Check if we can scrape content
    const content = await this.scrapeContent();

    if (!content) {
      // Show error
      stateManager.set('buttonState', 'error');
      stateManager.set('errorMessage', 'No content found');
      return;
    }

    // Toggle dropdown
    this.dropdown?.toggle();
  }

  cleanup(): void {
    super.cleanup();
    this.domObserver?.disconnect();
    this.domObserver = null;
    if (this.button && this.button.parentNode) {
      this.button.parentNode.removeChild(this.button);
    }
    this.button = null;
    this.dropdown?.destroy();
    this.dropdown = null;
  }
}
