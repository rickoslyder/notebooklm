import React, { useEffect, useRef, useState } from 'react';
import { Download, FileText, File, FileJson, Loader2 } from 'lucide-react';
import { Button } from './ui/Button';
import { Select } from './ui/Select';
import { Alert } from './ui/Alert';
import { exportNotebook } from '../lib/export';
import type { Notebook } from '../types';

interface ExportPanelProps {
  notebooks: Notebook[];
}

export const ExportPanel: React.FC<ExportPanelProps> = ({ notebooks }) => {
  const [selectedNotebook, setSelectedNotebook] = useState('');
  const [format, setFormat] = useState<'md' | 'txt' | 'json'>('md');
  const [exporting, setExporting] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleExport = async () => {
    if (!selectedNotebook) {
      setMessage({ type: 'error', text: 'Please select a notebook to export' });
      return;
    }

    const notebook = notebooks.find(nb => nb.id === selectedNotebook);
    if (!notebook) {
      setMessage({ type: 'error', text: 'Notebook not found' });
      return;
    }

    setExporting(true);
    setMessage(null);

    try {
      const result = await exportNotebook(selectedNotebook, notebook.title, format);
      if (!mountedRef.current) return;

      if (result.success) {
        setMessage({
          type: 'success',
          text: `Successfully exported ${result.count} source${result.count !== 1 ? 's' : ''} from "${notebook.title}"`,
        });

        // Track export event
        await chrome.runtime.sendMessage({
          action: 'trackExport',
          count: result.count,
        });
      } else {
        setMessage({
          type: 'error',
          text: result.error || 'Failed to export notebook',
        });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setMessage({
        type: 'error',
        text: (error as Error).message,
      });
    } finally {
      if (mountedRef.current) {
        setExporting(false);
      }
    }
  };

  const notebookOptions = notebooks.map((nb) => ({
    value: nb.id,
    label: `${nb.emoji} ${nb.title}`,
  }));

  const formatOptions = [
    { value: 'md', label: 'Markdown (.md)' },
    { value: 'txt', label: 'Plain Text (.txt)' },
    { value: 'json', label: 'JSON (.json)' },
  ];

  const getFormatIcon = () => {
    switch (format) {
      case 'md':
        return <FileText className="h-4 w-4" />;
      case 'txt':
        return <File className="h-4 w-4" />;
      case 'json':
        return <FileJson className="h-4 w-4" />;
    }
  };

  const getFormatDescription = () => {
    switch (format) {
      case 'md':
        return 'Markdown format with YAML front matter. Compatible with Obsidian, Notion, and other note-taking apps.';
      case 'txt':
        return 'Plain text format with simple headers. Universal compatibility.';
      case 'json':
        return 'Structured JSON format with metadata. Ideal for programmatic processing.';
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 mb-4">
        <Download className="h-5 w-5 text-primary-600" />
        <h3 className="text-lg font-semibold">Export Notebook</h3>
      </div>

      <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 mb-4">
        <p className="text-xs text-blue-700">
          <strong>Export your NotebookLM sources</strong> - Download source content as files.
          Single sources download as individual files, multiple sources are packaged in a ZIP.
        </p>
      </div>

      {/* Notebook Selection */}
      <div>
        <Select
          label="Select Notebook"
          options={notebookOptions}
          value={selectedNotebook}
          onChange={(e) => setSelectedNotebook(e.target.value)}
          disabled={notebooks.length === 0}
        />
        {notebooks.length === 0 && (
          <p className="text-xs text-gray-500 mt-1">
            No notebooks available. Create a notebook first.
          </p>
        )}
      </div>

      {/* Format Selection */}
      <div>
        <label className="block text-sm font-medium text-gray-700 mb-2">
          Export Format
        </label>
        <div className="space-y-2">
          {formatOptions.map((option) => (
            <label
              key={option.value}
              className={`flex items-center gap-3 p-3 border rounded-lg cursor-pointer transition-colors ${
                format === option.value
                  ? 'border-primary-500 bg-primary-50'
                  : 'border-gray-200 hover:border-primary-300'
              }`}
            >
              <input
                type="radio"
                name="format"
                value={option.value}
                checked={format === option.value}
                onChange={(e) => setFormat(e.target.value as 'md' | 'txt' | 'json')}
                className="h-4 w-4 text-primary-600"
              />
              <div className="flex items-center gap-2 flex-1">
                {format === option.value && getFormatIcon()}
                <span className="text-sm font-medium">{option.label}</span>
              </div>
            </label>
          ))}
        </div>
        <p className="text-xs text-gray-500 mt-2">
          {getFormatDescription()}
        </p>
      </div>

      {/* Export Button */}
      <Button
        onClick={handleExport}
        loading={exporting}
        disabled={!selectedNotebook || notebooks.length === 0}
        className="w-full"
      >
        {exporting ? (
          <>
            <Loader2 className="h-4 w-4 mr-2 animate-spin" />
            Exporting...
          </>
        ) : (
          <>
            <Download className="h-4 w-4 mr-2" />
            Export Notebook
          </>
        )}
      </Button>

      {/* Status Message */}
      {message && (
        <Alert
          type={message.type}
          message={message.text}
        />
      )}

      {/* Info */}
      <div className="text-xs text-gray-500 pt-2 border-t space-y-1">
        <p>• Exports will download automatically to your Downloads folder</p>
        <p>• Multiple sources are packaged as a ZIP file</p>
        <p>• Exports include source names and content snippets</p>
      </div>
    </div>
  );
};
