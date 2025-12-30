import React, { useState } from 'react';
import { X, FileText, Globe, User, Calendar } from 'lucide-react';
import { Button } from './ui/Button';
import { Input, Textarea } from './ui/Input';
import type { ExtractionResult } from '../types';

interface PreviewModalProps {
  extraction: ExtractionResult;
  onConfirm: (editedTitle: string, editedContent: string) => void;
  onCancel: () => void;
  loading?: boolean;
}

export const PreviewModal: React.FC<PreviewModalProps> = ({
  extraction,
  onConfirm,
  onCancel,
  loading = false
}) => {
  const [title, setTitle] = useState(extraction.title);
  const [content, setContent] = useState(extraction.content);

  const handleConfirm = () => {
    onConfirm(title, content);
  };

  const wordCount = content.split(/\s+/).filter(w => w.length > 0).length;
  const charCount = content.length;

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-xl shadow-2xl max-w-3xl w-full max-h-[90vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between p-6 border-b">
          <div className="flex items-center gap-2">
            <FileText className="h-5 w-5 text-primary-600" />
            <h2 className="text-xl font-semibold">Preview Extracted Content</h2>
          </div>
          <button
            onClick={onCancel}
            className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
            disabled={loading}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Metadata */}
        {extraction.metadata && (
          <div className="px-6 py-4 bg-gray-50 border-b text-sm space-y-2">
            {extraction.metadata.parser && (
              <div className="flex items-center gap-2 mb-2">
                <div className="inline-flex items-center gap-2 px-3 py-1 bg-primary-100 text-primary-700 rounded-full text-xs font-medium">
                  {extraction.metadata.parserIcon && <span>{extraction.metadata.parserIcon}</span>}
                  <span>{extraction.metadata.parserDescription || `Extracted using ${extraction.metadata.parser}`}</span>
                </div>
              </div>
            )}
            {extraction.metadata.url && (
              <div className="flex items-center gap-2 text-gray-600">
                <Globe className="h-4 w-4" />
                <span className="truncate">{extraction.metadata.url}</span>
              </div>
            )}
            <div className="flex items-center gap-4 text-gray-600">
              {extraction.metadata.author && (
                <div className="flex items-center gap-1">
                  <User className="h-4 w-4" />
                  <span>{extraction.metadata.author}</span>
                </div>
              )}
              {extraction.metadata.publishDate && (
                <div className="flex items-center gap-1">
                  <Calendar className="h-4 w-4" />
                  <span>{new Date(extraction.metadata.publishDate).toLocaleDateString()}</span>
                </div>
              )}
            </div>
            <div className="flex items-center gap-4 text-gray-500 text-xs">
              <span>{wordCount.toLocaleString()} words</span>
              <span>{charCount.toLocaleString()} characters</span>
            </div>
          </div>
        )}

        {/* Content Editor */}
        <div className="flex-1 overflow-y-auto p-6 space-y-4">
          <Input
            label="Title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Enter title..."
            disabled={loading}
          />

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-2">
              Content
            </label>
            <Textarea
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="Extracted content..."
              className="min-h-[300px] font-mono text-sm"
              disabled={loading}
            />
            <p className="mt-2 text-xs text-gray-500">
              You can edit the content before importing
            </p>
          </div>
        </div>

        {/* Footer Actions */}
        <div className="flex items-center justify-between p-6 border-t bg-gray-50">
          <Button
            variant="ghost"
            onClick={onCancel}
            disabled={loading}
          >
            Cancel
          </Button>
          <Button
            onClick={handleConfirm}
            loading={loading}
            disabled={!title.trim() || !content.trim()}
          >
            Add to Notebook
          </Button>
        </div>
      </div>
    </div>
  );
};
