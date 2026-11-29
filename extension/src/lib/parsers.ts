// AI Chat Platform Parsers
// Smart content extraction for popular AI platforms and Notion
// Enhanced with canvas support and better selectors

import { isHostExactOrSubdomain } from './security';

export interface Parser {
  name: string;
  icon?: string;
  description: string;
  test: (url: URL) => boolean;
  parse: (doc: Document) => string;
}

/**
 * Notion Page Parser
 * Extracts content from Notion pages (notion.so and notion.site domains)
 */
const notionParser: Parser = {
  name: 'Notion',
  icon: '📝',
  description: 'Notion page content',
  test: (url: URL) => {
    return isHostExactOrSubdomain(url.hostname, ['notion.so', 'notion.site']);
  },
  parse: (doc: Document) => {
    // Try to find the main Notion content frame
    const frame = doc.querySelector('.notion-frame, .notion-page-content, [class*="notion"]');

    if (frame) {
      // Clone to avoid modifying the page
      const clone = frame.cloneNode(true) as Element;

      // Remove unwanted elements
      const unwantedSelectors = [
        'script',
        'style',
        'noscript',
        '[class*="notion-topbar"]',
        '[class*="notion-sidebar"]',
        '[class*="notion-nav"]',
        'nav',
        'header',
        'footer'
      ];

      unwantedSelectors.forEach(selector => {
        clone.querySelectorAll(selector).forEach(el => el.remove());
      });

      // Get clean text content
      const text = clone.textContent || '';
      return cleanText(text);
    }

    // Fallback to body text if frame not found
    return cleanText(doc.body.textContent || '');
  }
};

/**
 * Google Gemini Parser
 * Extracts conversation from Gemini chat interface with canvas support
 * Based on Kortex implementation with exact selectors
 */
const geminiParser: Parser = {
  name: 'Google Gemini',
  icon: '✨',
  description: 'Gemini conversation',
  test: (url: URL) => {
    return url.hostname === 'gemini.google.com';
  },
  parse: (doc: Document) => {
    const messages: Array<{ role: string; content: string }> = [];

    // 1. Check for canvas/code artifacts FIRST
    const canvasElement = doc.querySelector('immersive-editor .ProseMirror');
    if (canvasElement) {
      const canvasContent = canvasElement.textContent?.trim();
      if (canvasContent) {
        messages.push({ role: 'Canvas', content: `\`\`\`\n${canvasContent}\n\`\`\`` });
      }
    }

    // 2. Extract ALL conversation turns from ALL conversation-container divs
    const conversationContainers = doc.querySelectorAll('div.conversation-container');

    conversationContainers.forEach((container) => {
      // Get the user query from this container
      const userQuery = container.querySelector('user-query');
      if (userQuery) {
        const userContent = userQuery.querySelector('div.query-text');
        if (userContent && !userQuery.closest('immersive-panel')) {
          const content = userContent.textContent?.trim();
          if (content && content.length > 5) {
            messages.push({ role: 'User', content });
          }
        }
      }

      // Get the model response from this container
      const modelResponse = container.querySelector('model-response');
      if (modelResponse) {
        const responseContent = modelResponse.querySelector('message-content .markdown');
        if (responseContent && !modelResponse.closest('immersive-panel')) {
          const content = responseContent.textContent?.trim();
          if (content && content.length > 5) {
            messages.push({ role: 'Gemini', content });
          }
        }
      }
    });

    // 3. Move canvas to end if it exists (Kortex pattern)
    if (canvasElement && messages.length > 1) {
      const canvasMsg = messages.shift();
      if (canvasMsg) messages.push(canvasMsg);
    }

    // Format as conversation
    if (messages.length > 0) {
      return messages.map(m => `**${m.role}:**\n${m.content}`).join('\n\n---\n\n');
    }

    // Fallback to full page text
    return cleanText(doc.body.textContent || '');
  }
};

/**
 * ChatGPT Parser
 * Extracts conversation from ChatGPT interface using data-turn-id
 */
const chatgptParser: Parser = {
  name: 'ChatGPT',
  icon: '🤖',
  description: 'ChatGPT conversation',
  test: (url: URL) => {
    return url.hostname === 'chatgpt.com' || url.hostname === 'chat.openai.com';
  },
  parse: (doc: Document) => {
    const messages: Array<{ role: string; content: string }> = [];

    // ChatGPT uses <article> tags with data-turn-id for messages
    const articles = doc.querySelectorAll('article[data-turn-id], article[data-message-author-role]');

    if (articles.length > 0) {
      articles.forEach((article) => {
        // Get role from data attribute
        let role = 'User';

        const roleAttr = article.getAttribute('data-message-author-role');
        const turnId = article.getAttribute('data-turn-id');

        if (roleAttr === 'assistant' || roleAttr === 'system') {
          role = 'ChatGPT';
        } else if (roleAttr === 'user') {
          role = 'User';
        } else if (turnId) {
          // If we have a turn ID but no clear role, try to infer from structure
          const hasAssistantClass = article.className.toLowerCase().includes('assistant');
          role = hasAssistantClass ? 'ChatGPT' : 'User';
        }

        // Extract content - look for the actual message content
        // ChatGPT wraps content in specific divs
        const contentElement = article.querySelector('[data-message-content], .markdown, [class*="message-content"]');
        const content = contentElement ? contentElement.textContent?.trim() : article.textContent?.trim();

        if (content && content.length > 5) {
          messages.push({ role, content });
        }
      });
    } else {
      // Fallback to generic article tags
      const fallbackArticles = doc.querySelectorAll('article, [class*="message"]');
      fallbackArticles.forEach((article) => {
        const className = article.className.toLowerCase();
        const role = className.includes('assistant') || className.includes('gpt') ? 'ChatGPT' : 'User';
        const content = article.textContent?.trim();

        if (content && content.length > 5) {
          messages.push({ role, content });
        }
      });
    }

    // Format as conversation
    if (messages.length > 0) {
      return messages.map(m => `**${m.role}:**\n${m.content}`).join('\n\n---\n\n');
    }

    // Fallback to full page text
    return cleanText(doc.body.textContent || '');
  }
};

/**
 * Claude.ai Parser
 * Extracts conversation from Claude chat interface with canvas/artifact support
 */
const claudeParser: Parser = {
  name: 'Claude',
  icon: '🎭',
  description: 'Claude conversation',
  test: (url: URL) => {
    return url.hostname === 'claude.ai';
  },
  parse: (doc: Document) => {
    const messages: Array<{ role: string; content: string }> = [];

    // Check for canvas/artifacts first
    const artifactSelectors = [
      '[data-testid="artifact-content"]',
      '[class*="artifact"]',
      'canvas-viewer',
      '[class*="code-block"]'
    ];

    for (const selector of artifactSelectors) {
      const artifact = doc.querySelector(selector);
      if (artifact) {
        const artifactContent = artifact.textContent?.trim();
        if (artifactContent && artifactContent.length > 20) {
          messages.push({
            role: 'Artifact',
            content: `\`\`\`\n${artifactContent}\n\`\`\``
          });
          break;
        }
      }
    }

    // Extract conversation using testid attributes
    const chatContainer = doc.querySelector('[data-testid="conversation"], [class*="conversation"], main');

    if (chatContainer) {
      // Look for message pairs or individual messages
      const messageElements = chatContainer.querySelectorAll(
        '[data-testid*="message"], [class*="message-content"], [class*="chat-turn"]'
      );

      messageElements.forEach((element) => {
        const testId = element.getAttribute('data-testid')?.toLowerCase() || '';
        const className = element.className.toLowerCase();

        // Determine role from attributes
        let role = 'Claude';
        if (testId.includes('user') || testId.includes('human') ||
            className.includes('user') || className.includes('human')) {
          role = 'User';
        }

        const content = element.textContent?.trim();
        if (content && content.length > 5) {
          messages.push({ role, content });
        }
      });
    }

    // If no messages found, try alternative structure
    if (messages.length <= 1) { // Allow 1 for artifact
      const allMessages: Array<{ element: Element; role: string; position: number }> = [];

      const userSelectors = [
        '[data-testid*="user-message"]',
        '[data-testid*="human-message"]',
        '[class*="user-message"]'
      ];

      const assistantSelectors = [
        '[data-testid*="assistant-message"]',
        '[data-testid*="claude-message"]',
        '[class*="assistant-message"]'
      ];

      userSelectors.forEach(selector => {
        doc.querySelectorAll(selector).forEach((el) => {
          const rect = el.getBoundingClientRect();
          allMessages.push({
            element: el,
            role: 'User',
            position: rect.top
          });
        });
      });

      assistantSelectors.forEach(selector => {
        doc.querySelectorAll(selector).forEach((el) => {
          const rect = el.getBoundingClientRect();
          allMessages.push({
            element: el,
            role: 'Claude',
            position: rect.top
          });
        });
      });

      // Sort by position to maintain conversation order
      allMessages.sort((a, b) => a.position - b.position);

      // Extract content
      allMessages.forEach(({ element, role }) => {
        const content = element.textContent?.trim();
        if (content && content.length > 5) {
          messages.push({ role, content });
        }
      });
    }

    // Format as conversation
    if (messages.length > 0) {
      return messages.map(m => `**${m.role}:**\n${m.content}`).join('\n\n---\n\n');
    }

    // Fallback to full page text
    return cleanText(doc.body.textContent || '');
  }
};

/**
 * Perplexity Parser
 * Extracts question and answer from Perplexity search results
 * Based on Kortex implementation with exact selectors
 */
const perplexityParser: Parser = {
  name: 'Perplexity',
  icon: '🔍',
  description: 'Perplexity search',
  test: (url: URL) => {
    return url.hostname === 'www.perplexity.ai' || url.hostname === 'perplexity.ai';
  },
  parse: (doc: Document) => {
    const messages: Array<{ role: string; content: string }> = [];

    // 1. Query from title - Use Tailwind escape syntax for group/title
    const queryElement = doc.querySelector('.group\\/title');
    if (queryElement) {
      const query = queryElement.textContent?.trim();
      if (query && query.length > 3) {
        messages.push({ role: 'Query', content: query });
      }
    }

    // 2. Answer from ALL prose blocks - Join multiple elements
    const responseElements = doc.querySelectorAll('div.prose');
    if (responseElements.length > 0) {
      const responseBlocks: string[] = [];

      responseElements.forEach((el) => {
        const text = el.textContent?.trim();
        if (text && text.length > 10) {
          responseBlocks.push(text);
        }
      });

      if (responseBlocks.length > 0) {
        messages.push({
          role: 'Answer',
          content: responseBlocks.join('\n\n')
        });
      }
    }

    // Format as Q&A
    if (messages.length > 0) {
      return messages.map(m => `**${m.role}:**\n${m.content}`).join('\n\n---\n\n');
    }

    // Fallback: Try to get main content
    const mainContent = doc.querySelector('main, article, [role="main"]');
    if (mainContent) {
      return cleanText(mainContent.textContent || '');
    }

    return cleanText(doc.body.textContent || '');
  }
};

/**
 * All available parsers
 */
export const parsers: Parser[] = [
  notionParser,
  geminiParser,
  chatgptParser,
  claudeParser,
  perplexityParser
];

function parseHttpUrl(urlString: string): URL | null {
  try {
    const url = new URL(urlString);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

/**
 * Detect if current URL matches any parser and extract content
 */
export function detectAndParse(urlString: string, doc: Document): { parser: Parser; content: string } | null {
  try {
    const url = parseHttpUrl(urlString);
    if (!url) {
      return null;
    }

    // Find matching parser
    const parser = parsers.find(p => p.test(url));

    if (parser) {
      const content = parser.parse(doc);

      // Only return if content is meaningful (more than 50 characters)
      if (content && content.trim().length > 50) {
        return { parser, content };
      }
    }

    return null;
  } catch (error) {
    console.error('[Parsers] Error detecting/parsing:', error);
    return null;
  }
}

/**
 * Check if URL matches any parser
 */
export function hasParser(urlString: string): boolean {
  const url = parseHttpUrl(urlString);
  if (!url) return false;
  return parsers.some(p => p.test(url));
}

/**
 * Get parser info for URL
 */
export function getParserInfo(urlString: string): Parser | null {
  const url = parseHttpUrl(urlString);
  if (!url) return null;
  return parsers.find(p => p.test(url)) || null;
}

/**
 * Clean extracted text
 */
function cleanText(text: string): string {
  return text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .join('\n')
    .trim();
}
