// HTML Content Extraction Library
// Inspired by Readability.js for smart content detection

import type { ExtractionResult } from '../types';

/**
 * Extract main content from a page using heuristics
 * Attempts to find the article/main content area
 */
export function extractMainContent(doc: Document): Omit<ExtractionResult, 'success'> {
  const metadata = extractMetadata(doc);

  // Try multiple strategies in order of preference
  const content =
    extractFromArticleTag(doc) ||
    extractFromMainTag(doc) ||
    extractFromContentSelectors(doc) ||
    extractFromLargestTextBlock(doc) ||
    extractFullPageText(doc);

  return {
    title: metadata.title,
    content: cleanText(content),
    url: window.location.href,
    metadata
  };
}

/**
 * Extract all visible text from the page
 */
export function extractFullPage(doc: Document): Omit<ExtractionResult, 'success'> {
  const metadata = extractMetadata(doc);
  const content = extractFullPageText(doc);

  return {
    title: metadata.title,
    content: cleanText(content),
    url: window.location.href,
    metadata
  };
}

/**
 * Extract metadata from the page (title, description, author, etc.)
 */
function extractMetadata(doc: Document): Record<string, any> {
  return {
    title: extractTitle(doc),
    description: extractDescription(doc),
    author: extractAuthor(doc),
    publishDate: extractPublishDate(doc),
    url: window.location.href,
    domain: window.location.hostname,
    extractedAt: new Date().toISOString()
  };
}

/**
 * Extract page title from multiple sources
 */
function extractTitle(doc: Document): string {
  // Try meta tags first
  const ogTitle = doc.querySelector('meta[property="og:title"]')?.getAttribute('content');
  if (ogTitle) return ogTitle;

  const twitterTitle = doc.querySelector('meta[name="twitter:title"]')?.getAttribute('content');
  if (twitterTitle) return twitterTitle;

  // Try h1
  const h1 = doc.querySelector('h1');
  if (h1?.textContent) return h1.textContent.trim();

  // Fall back to document title
  return doc.title || 'Untitled';
}

/**
 * Extract description/summary
 */
function extractDescription(doc: Document): string | null {
  const ogDesc = doc.querySelector('meta[property="og:description"]')?.getAttribute('content');
  if (ogDesc) return ogDesc;

  const metaDesc = doc.querySelector('meta[name="description"]')?.getAttribute('content');
  if (metaDesc) return metaDesc;

  return null;
}

/**
 * Extract author information
 */
function extractAuthor(doc: Document): string | null {
  // Try meta tags
  const authorMeta = doc.querySelector('meta[name="author"]')?.getAttribute('content');
  if (authorMeta) return authorMeta;

  const ogAuthor = doc.querySelector('meta[property="article:author"]')?.getAttribute('content');
  if (ogAuthor) return ogAuthor;

  // Try common selectors
  const authorSelectors = [
    '.author',
    '.byline',
    '[rel="author"]',
    '.article-author',
    '.post-author'
  ];

  for (const selector of authorSelectors) {
    const element = doc.querySelector(selector);
    if (element?.textContent) {
      return element.textContent.trim();
    }
  }

  return null;
}

/**
 * Extract publish date
 */
function extractPublishDate(doc: Document): string | null {
  // Try meta tags
  const publishedTime = doc.querySelector('meta[property="article:published_time"]')?.getAttribute('content');
  if (publishedTime) return publishedTime;

  // Try time elements
  const timeElement = doc.querySelector('time[datetime]');
  if (timeElement) {
    return timeElement.getAttribute('datetime');
  }

  return null;
}

/**
 * Strategy 1: Extract from <article> tag
 */
function extractFromArticleTag(doc: Document): string | null {
  const article = doc.querySelector('article');
  if (!article) return null;

  return getTextContent(article);
}

/**
 * Strategy 2: Extract from <main> tag
 */
function extractFromMainTag(doc: Document): string | null {
  const main = doc.querySelector('main');
  if (!main) return null;

  return getTextContent(main);
}

/**
 * Strategy 3: Try common content selectors
 */
function extractFromContentSelectors(doc: Document): string | null {
  const contentSelectors = [
    '.article-content',
    '.post-content',
    '.entry-content',
    '.content',
    '#content',
    '.main-content',
    '[role="main"]',
    '.article-body',
    '.post-body'
  ];

  for (const selector of contentSelectors) {
    const element = doc.querySelector(selector);
    if (element && getTextLength(element) > 200) {
      return getTextContent(element);
    }
  }

  return null;
}

/**
 * Strategy 4: Find the largest text block
 * Uses heuristics to identify the main content area
 */
function extractFromLargestTextBlock(doc: Document): string | null {
  const candidates: Array<{ element: Element; score: number }> = [];

  // Look for divs with substantial text
  const divs = doc.querySelectorAll('div, section');

  divs.forEach(div => {
    const textLength = getTextLength(div);

    // Must have at least 200 characters
    if (textLength < 200) return;

    // Calculate score based on various factors
    let score = textLength;

    // Bonus for semantic tags
    if (div.tagName === 'SECTION') score += 500;

    // Bonus for having paragraphs
    const paragraphs = div.querySelectorAll('p');
    score += paragraphs.length * 100;

    // Penalty for having lots of links (likely navigation)
    const links = div.querySelectorAll('a');
    const linkDensity = links.length / Math.max(1, paragraphs.length);
    if (linkDensity > 0.5) score -= 1000;

    // Penalty for common non-content classes
    const className = div.className.toLowerCase();
    if (className.includes('nav') ||
        className.includes('sidebar') ||
        className.includes('footer') ||
        className.includes('header')) {
      score -= 2000;
    }

    candidates.push({ element: div, score });
  });

  // Sort by score and return the best candidate
  candidates.sort((a, b) => b.score - a.score);

  if (candidates.length > 0 && candidates[0].score > 0) {
    return getTextContent(candidates[0].element);
  }

  return null;
}

/**
 * Strategy 5 (fallback): Extract all body text
 */
function extractFullPageText(doc: Document): string {
  return getTextContent(doc.body);
}

/**
 * Get text content from an element, preserving structure
 */
export function getTextContent(element: Element): string {
  // Clone element to avoid modifying the page
  const clone = element.cloneNode(true) as Element;

  // Remove unwanted elements
  const unwantedSelectors = [
    'script',
    'style',
    'nav',
    'header',
    'footer',
    '.ad',
    '.advertisement',
    '.comments',
    '.related-posts',
    '.share-buttons',
    '[role="navigation"]',
    '[role="complementary"]'
  ];

  unwantedSelectors.forEach(selector => {
    clone.querySelectorAll(selector).forEach(el => el.remove());
  });

  // Get text content
  let text = clone.textContent || '';

  // Preserve some structure
  text = text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .join('\n');

  return text;
}

/**
 * Get approximate text length (excluding whitespace)
 */
function getTextLength(element: Element): number {
  const text = element.textContent || '';
  return text.replace(/\s+/g, ' ').trim().length;
}

/**
 * Clean extracted text
 */
function cleanText(text: string): string {
  return text
    // Remove excessive whitespace
    .replace(/\n\s*\n\s*\n/g, '\n\n')
    // Remove leading/trailing whitespace
    .trim()
    // Normalize line endings
    .replace(/\r\n/g, '\n');
}

/**
 * Convert HTML to Markdown (simple version)
 */
export function htmlToMarkdown(html: string): string {
  // Create a temporary div to parse HTML
  const div = document.createElement('div');
  div.innerHTML = html;

  // Simple conversions
  let markdown = div.innerHTML;

  // Headers
  markdown = markdown.replace(/<h1[^>]*>(.*?)<\/h1>/gi, '# $1\n\n');
  markdown = markdown.replace(/<h2[^>]*>(.*?)<\/h2>/gi, '## $1\n\n');
  markdown = markdown.replace(/<h3[^>]*>(.*?)<\/h3>/gi, '### $1\n\n');

  // Bold/Italic
  markdown = markdown.replace(/<(strong|b)[^>]*>(.*?)<\/\1>/gi, '**$2**');
  markdown = markdown.replace(/<(em|i)[^>]*>(.*?)<\/\1>/gi, '*$2*');

  // Links
  markdown = markdown.replace(/<a[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gi, '[$2]($1)');

  // Lists
  markdown = markdown.replace(/<li[^>]*>(.*?)<\/li>/gi, '- $1\n');
  markdown = markdown.replace(/<\/?[uo]l[^>]*>/gi, '\n');

  // Paragraphs
  markdown = markdown.replace(/<p[^>]*>(.*?)<\/p>/gi, '$1\n\n');

  // Remove remaining HTML tags
  markdown = markdown.replace(/<[^>]+>/g, '');

  // Decode HTML entities
  const textarea = document.createElement('textarea');
  textarea.innerHTML = markdown;
  markdown = textarea.value;

  return cleanText(markdown);
}
