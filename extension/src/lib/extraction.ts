// HTML Content Extraction Library (ZERO innerHTML sinks)

import type { ExtractionMetadata, ExtractionResult } from '../types';

export function extractMainContent(doc: Document): Omit<ExtractionResult, 'success'> {
  const metadata = extractMetadata(doc);

  const content =
    extractFromArticleTag(doc) ||
    extractFromMainTag(doc) ||
    extractFromContentSelectors(doc) ||
    extractFromLargestTextBlock(doc) ||
    extractFullPageText(doc);

  return {
    title: metadata.title || 'Untitled',
    content: cleanText(content),
    url: metadata.url,
    metadata,
  };
}

export function extractFullPage(doc: Document): Omit<ExtractionResult, 'success'> {
  const metadata = extractMetadata(doc);
  const content = extractFullPageText(doc);

  return {
    title: metadata.title || 'Untitled',
    content: cleanText(content),
    url: metadata.url,
    metadata,
  };
}

function extractMetadata(doc: Document): ExtractionMetadata {
  const pageUrl =
    typeof window !== 'undefined' && window.location ? window.location.href : '';
  const pageDomain =
    typeof window !== 'undefined' && window.location ? window.location.hostname : '';

  return {
    title: extractTitle(doc),
    description: extractDescription(doc),
    author: extractAuthor(doc),
    publishDate: extractPublishDate(doc),
    url: pageUrl,
    domain: pageDomain,
    extractedAt: new Date().toISOString(),
  };
}

function extractTitle(doc: Document): string {
  const ogTitle = doc.querySelector('meta[property="og:title"]')?.getAttribute('content');
  if (ogTitle) return ogTitle;

  const twitterTitle = doc.querySelector('meta[name="twitter:title"]')?.getAttribute('content');
  if (twitterTitle) return twitterTitle;

  const h1 = doc.querySelector('h1');
  if (h1?.textContent) return h1.textContent.trim();

  return doc.title || 'Untitled';
}

function extractDescription(doc: Document): string | null {
  const ogDesc = doc.querySelector('meta[property="og:description"]')?.getAttribute('content');
  if (ogDesc) return ogDesc;

  const metaDesc = doc.querySelector('meta[name="description"]')?.getAttribute('content');
  if (metaDesc) return metaDesc;

  return null;
}

function extractAuthor(doc: Document): string | null {
  const authorMeta = doc.querySelector('meta[name="author"]')?.getAttribute('content');
  if (authorMeta) return authorMeta;

  const ogAuthor = doc.querySelector('meta[property="article:author"]')?.getAttribute('content');
  if (ogAuthor) return ogAuthor;

  const authorSelectors = [
    '.author',
    '.byline',
    '[rel="author"]',
    '.article-author',
    '.post-author',
  ];

  for (const selector of authorSelectors) {
    const element = doc.querySelector(selector);
    if (element?.textContent) {
      return element.textContent.trim();
    }
  }

  return null;
}

function extractPublishDate(doc: Document): string | null {
  const publishedTime = doc
    .querySelector('meta[property="article:published_time"]')
    ?.getAttribute('content');
  if (publishedTime) return publishedTime;

  const timeElement = doc.querySelector('time[datetime]');
  if (timeElement) {
    return timeElement.getAttribute('datetime');
  }

  return null;
}

function extractFromArticleTag(doc: Document): string | null {
  const article = doc.querySelector('article');
  if (!article) return null;
  return getTextContent(article);
}

function extractFromMainTag(doc: Document): string | null {
  const main = doc.querySelector('main');
  if (!main) return null;
  return getTextContent(main);
}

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
    '.post-body',
  ];

  for (const selector of contentSelectors) {
    const element = doc.querySelector(selector);
    if (element && getTextLength(element) > 200) {
      return getTextContent(element);
    }
  }

  return null;
}

function extractFromLargestTextBlock(doc: Document): string | null {
  const candidates: Array<{ element: Element; score: number }> = [];
  const divs = doc.querySelectorAll('div, section');

  divs.forEach((div) => {
    const textLength = getTextLength(div);
    if (textLength < 200) return;

    let score = textLength;
    if (div.tagName === 'SECTION') score += 500;

    const paragraphs = div.querySelectorAll('p');
    score += paragraphs.length * 100;

    const links = div.querySelectorAll('a');
    const linkDensity = links.length / Math.max(1, paragraphs.length);
    if (linkDensity > 0.5) score -= 1000;

    const className = typeof div.className === 'string' ? div.className.toLowerCase() : '';
    if (
      className.includes('nav') ||
      className.includes('sidebar') ||
      className.includes('footer') ||
      className.includes('header')
    ) {
      score -= 2000;
    }

    candidates.push({ element: div, score });
  });

  candidates.sort((a, b) => b.score - a.score);
  if (candidates.length > 0 && candidates[0].score > 0) {
    return getTextContent(candidates[0].element);
  }
  return null;
}

function extractFullPageText(doc: Document): string {
  return getTextContent(doc.body);
}

export function getTextContent(element: Element): string {
  const clone = element.cloneNode(true) as Element;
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
    '[role="complementary"]',
  ];

  unwantedSelectors.forEach((selector) => {
    clone.querySelectorAll(selector).forEach((el) => el.remove());
  });

  const text = clone.textContent || '';
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

function getTextLength(element: Element): number {
  const text = element.textContent || '';
  return text.replace(/\s+/g, ' ').trim().length;
}

function cleanText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\n\s*\n\s*\n/g, '\n\n')
    .trim();
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  copy: '©',
};

function decodeHtmlEntitiesPure(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full;
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full;
    }
    const lower = entity.toLowerCase();
    return Object.hasOwn(NAMED_HTML_ENTITIES, lower)
      ? NAMED_HTML_ENTITIES[lower]
      : full;
  });
}

/**
 * Pure HTML-to-Markdown conversion without any DOM `innerHTML` execution sink.
 */
export function htmlToMarkdown(html: string): string {
  let markdown = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');

  markdown = markdown.replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, '# $1\n\n');
  markdown = markdown.replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, '## $1\n\n');
  markdown = markdown.replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, '### $1\n\n');

  markdown = markdown.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, '**$2**');
  markdown = markdown.replace(/<(em|i)[^>]*>([\s\S]*?)<\/\1>/gi, '*$2*');

  markdown = markdown.replace(
    /<a\b[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    '[$2]($1)'
  );

  markdown = markdown.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '- $1\n');
  markdown = markdown.replace(/<\/?[uo]l[^>]*>/gi, '\n');
  markdown = markdown.replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, '$1\n\n');
  markdown = markdown.replace(/<br\s*\/?>/gi, '\n');

  markdown = markdown.replace(/<[^>]+>/g, '');
  markdown = decodeHtmlEntitiesPure(markdown);

  return cleanText(markdown);
}
