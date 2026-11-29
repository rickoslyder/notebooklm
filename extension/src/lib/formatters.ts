// Source content formatters for different export formats

import { sanitizeExportFilename } from './security';

export interface SourceContent {
  id: string;
  name: string;
  snippets: string[];
  metadata?: {
    notebookName?: string;
    dateAdded?: string;
    url?: string;
    type?: string;
  };
}

function escapeYamlString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

/**
 * Format source content as Markdown with escaped YAML front matter
 */
export function formatAsMarkdown(source: SourceContent): string {
  const { name, snippets, metadata = {} } = source;
  const date = metadata.dateAdded || new Date().toISOString().split('T')[0];

  let content = '---\n';
  content += `title: "${escapeYamlString(name)}"\n`;
  if (metadata.notebookName) {
    content += `notebook: "${escapeYamlString(metadata.notebookName)}"\n`;
  }
  content += `date: "${escapeYamlString(date)}"\n`;
  if (metadata.url) {
    content += `url: "${escapeYamlString(metadata.url)}"\n`;
  }
  if (metadata.type) {
    content += `type: "${escapeYamlString(metadata.type)}"\n`;
  }
  content += '---\n\n';

  content += `# ${name}\n\n`;
  content += snippets.join('\n\n');

  return content;
}

/**
 * Format source content as plain text
 */
export function formatAsPlainText(source: SourceContent): string {
  const { name, snippets, metadata = {} } = source;
  const date = metadata.dateAdded || new Date().toISOString().split('T')[0];

  let content = '='.repeat(60) + '\n';
  content += name.toUpperCase() + '\n';
  content += '='.repeat(60) + '\n\n';

  if (metadata.notebookName) {
    content += `Notebook: ${metadata.notebookName}\n`;
  }
  content += `Date: ${date}\n`;
  if (metadata.url) {
    content += `URL: ${metadata.url}\n`;
  }
  content += '\n' + '-'.repeat(60) + '\n\n';

  content += snippets.join('\n\n');

  return content;
}

/**
 * Format source content as JSON
 */
export function formatAsJSON(source: SourceContent): string {
  const exportData = {
    id: source.id,
    name: source.name,
    content: source.snippets.join('\n\n'),
    snippets: source.snippets,
    metadata: {
      notebookName: source.metadata?.notebookName || null,
      dateAdded: source.metadata?.dateAdded || new Date().toISOString(),
      url: source.metadata?.url || null,
      type: source.metadata?.type || 'unknown',
      exportDate: new Date().toISOString(),
    },
  };

  return JSON.stringify(exportData, null, 2);
}

export function getFileExtension(format: 'md' | 'txt' | 'json'): string {
  return format;
}

/**
 * Generate zip-slip-safe filename from source name.
 */
export function generateSafeFilename(
  sourceName: string,
  format: 'md' | 'txt' | 'json'
): string {
  return sanitizeExportFilename(sourceName, format);
}

/**
 * Format all sources for batch export with deterministic deduplication on collisions.
 */
export function formatAllSources(
  sources: SourceContent[],
  format: 'md' | 'txt' | 'json',
  options?: { readonly reservedNames?: readonly string[] }
): Map<string, string> {
  const files = new Map<string, string>();
  const usedLower = new Set<string>(
    (options?.reservedNames ?? []).map((name) => name.toLowerCase())
  );

  sources.forEach((source) => {
    const baseFilename = generateSafeFilename(source.name, format);
    const extSuffix = `.${format}`;
    const stem = baseFilename.endsWith(extSuffix)
      ? baseFilename.slice(0, -extSuffix.length)
      : baseFilename;

    let candidate = baseFilename;
    let counter = 2;
    while (usedLower.has(candidate.toLowerCase())) {
      candidate = `${stem}_${counter}${extSuffix}`;
      counter++;
    }
    usedLower.add(candidate.toLowerCase());

    let content: string;
    switch (format) {
      case 'md':
        content = formatAsMarkdown(source);
        break;
      case 'txt':
        content = formatAsPlainText(source);
        break;
      case 'json':
        content = formatAsJSON(source);
        break;
      default:
        content = formatAsPlainText(source);
    }

    files.set(candidate, content);
  });

  return files;
}
