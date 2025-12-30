// Source content formatters for different export formats
// Based on Kortex extension implementation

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

/**
 * Format source content as Markdown with YAML front matter
 */
export function formatAsMarkdown(source: SourceContent): string {
  const { name, snippets, metadata = {} } = source;
  const date = metadata.dateAdded || new Date().toISOString().split('T')[0];

  // YAML front matter
  let content = '---\n';
  content += `title: "${name}"\n`;
  if (metadata.notebookName) {
    content += `notebook: "${metadata.notebookName}"\n`;
  }
  content += `date: "${date}"\n`;
  if (metadata.url) {
    content += `url: "${metadata.url}"\n`;
  }
  if (metadata.type) {
    content += `type: "${metadata.type}"\n`;
  }
  content += '---\n\n';

  // Content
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

/**
 * Get file extension for format
 */
export function getFileExtension(format: 'md' | 'txt' | 'json'): string {
  return format;
}

/**
 * Generate safe filename from source name
 */
export function generateSafeFilename(sourceName: string, format: 'md' | 'txt' | 'json'): string {
  // Remove or replace invalid filename characters
  const safeName = sourceName
    .replace(/[/\\?%*:|"<>]/g, '-')
    .replace(/\s+/g, '_')
    .substring(0, 100); // Limit length

  return `${safeName}.${format}`;
}

/**
 * Format all sources for batch export
 */
export function formatAllSources(
  sources: SourceContent[],
  format: 'md' | 'txt' | 'json'
): Map<string, string> {
  const files = new Map<string, string>();

  sources.forEach(source => {
    const filename = generateSafeFilename(source.name, format);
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

    files.set(filename, content);
  });

  return files;
}
