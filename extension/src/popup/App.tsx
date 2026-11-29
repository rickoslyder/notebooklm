import React, { useState, useEffect, useRef } from 'react';
import { Book, Settings as SettingsIcon, Plus, Loader2, X, FileText, MousePointer, Grid3x3 as AdvancedIcon, Search, Trash2, ExternalLink } from 'lucide-react';
import { Button } from '../components/ui/Button';
import { Alert } from '../components/ui/Alert';
import { Input, Textarea } from '../components/ui/Input';
import { Select } from '../components/ui/Select';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '../components/ui/Tabs';
import { PreviewModal } from '../components/PreviewModal';
import { BulkImportModal } from '../components/BulkImportModal';
import { SettingsPanel } from '../components/SettingsPanel';
import { ExportPanel } from '../components/ExportPanel';
import { StatsPanel } from '../components/StatsPanel';
import { MilestoneToastContainer } from '../components/MilestoneToast';
import type { Notebook, Source, ImportStatus, ExtractionResult, Milestone } from '../types';
import type { BulkImportItem } from '../lib/bulkImport';
import { isYouTubeURL, parseURLList } from '../lib/utils';
import { isValidNotebookId } from '../lib/security';

interface StatusMessage {
  type: 'success' | 'error' | 'info';
  message: string;
  action?: {
    label: string;
    onClick: () => void;
  };
}

export const App: React.FC = () => {
  const [notebooks, setNotebooks] = useState<Notebook[]>([]);
  const [selectedNotebook, setSelectedNotebook] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState<StatusMessage | null>(null);
  const [currentPage, setCurrentPage] = useState<{ url: string; title: string } | null>(null);

  // Custom source states
  const [sourceType, setSourceType] = useState<'URL' | 'TEXT' | 'YOUTUBE'>('URL');
  const [customURL, setCustomURL] = useState('');
  const [textTitle, setTextTitle] = useState('');
  const [textContent, setTextContent] = useState('');

  // Bulk import states
  const [bulkURLs, setBulkURLs] = useState('');
  const [bulkProgress, setBulkProgress] = useState<ImportStatus[]>([]);
  const [bulkImporting, setBulkImporting] = useState(false);

  // Extraction states
  const [showPreview, setShowPreview] = useState(false);
  const [extraction, setExtraction] = useState<ExtractionResult | null>(null);
  const [extracting, setExtracting] = useState(false);

  // Advanced bulk import states
  const [showBulkModal, setShowBulkModal] = useState(false);

  // Active tab state
  const [activeTab, setActiveTab] = useState<string>('quick');

  // Notebook management states
  const [notebookSearch, setNotebookSearch] = useState('');
  const [deletingNotebook, setDeletingNotebook] = useState(false);

  // Milestone states
  const [milestones, setMilestones] = useState<Milestone[]>([]);
  const mountedRef = useRef(true);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const openNotebookTab = (notebookId: string) => {
    if (!isValidNotebookId(notebookId)) {
      return;
    }
    chrome.tabs.create({
      url: `https://notebooklm.google.com/notebook/${encodeURIComponent(notebookId)}`,
    });
  };

  const sleepCancellable = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pollTimerRef.current === timer) {
          pollTimerRef.current = null;
        }
        resolve();
      }, ms);
      pollTimerRef.current = timer;
    });

  useEffect(() => {
    mountedRef.current = true;
    void loadNotebooks();
    void loadCurrentPage();
    void checkForPendingContent();
    return () => {
      mountedRef.current = false;
      if (pollTimerRef.current !== null) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, []);

  const checkForPendingContent = async () => {
    // Check for pending selection from context menu
    try {
      const selectionResponse = await chrome.runtime.sendMessage({ action: 'getPendingSelection' });
      if (!mountedRef.current) return;
      if (selectionResponse.success && selectionResponse.selection) {
        const { text, url, title } = selectionResponse.selection;
        const extraction: ExtractionResult = {
          success: true,
          title: title || 'Selected Text',
          content: text,
          url: url,
          metadata: {
            url: url,
            selectionLength: text.length,
            extractionMode: 'selection'
          }
        };
        setExtraction(extraction);
        setShowPreview(true);
        return;
      }
    } catch (error) {
      console.error('Failed to check pending selection:', error);
    }

    // Check for pending element from picker
    try {
      const elementResponse = await chrome.runtime.sendMessage({ action: 'getPendingElement' });
      if (!mountedRef.current) return;
      if (elementResponse.success && elementResponse.element) {
        setExtraction(elementResponse.element.extraction);
        setShowPreview(true);
        return;
      }
    } catch (error) {
      console.error('Failed to check pending element:', error);
    }
  };

  const loadNotebooks = async () => {
    try {
      const response = await chrome.runtime.sendMessage({ action: 'listNotebooks' });
      if (!mountedRef.current) return;
      if (response.success) {
        setNotebooks(response.notebooks);
        if (response.notebooks.length > 0 && !selectedNotebook) {
          setSelectedNotebook(response.notebooks[0].id);
        }
      } else {
        setStatus({
          type: 'error',
          message: response.error || 'Failed to load notebooks',
        });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setStatus({
        type: 'error',
        message: (error as Error).message,
      });
    }
  };

  const loadCurrentPage = async () => {
    try {
      const response = await chrome.runtime.sendMessage({ action: 'getCurrentTab' });
      if (!mountedRef.current) return;
      if (response.success && response.tab) {
        setCurrentPage(response.tab);
        setCustomURL(response.tab.url);
      }
    } catch (error) {
      console.error('Failed to load current page:', error);
    }
  };

  const showMilestoneNotifications = (newMilestones: Milestone[]) => {
    if (newMilestones.length > 0) {
      setMilestones((prev) => [...prev, ...newMilestones]);
    }
  };

  const dismissMilestone = (milestoneId: string) => {
    setMilestones((prev) => prev.filter((m) => m.id !== milestoneId));
  };

  const handleQuickAdd = async () => {
    if (!selectedNotebook) {
      setStatus({ type: 'error', message: 'Please select a notebook' });
      return;
    }

    if (!currentPage) {
      setStatus({ type: 'error', message: 'No page loaded' });
      return;
    }

    setLoading(true);
    setStatus(null);

    try {
      const source: Source = {
        type: isYouTubeURL(currentPage.url) ? 'YOUTUBE' : 'URL',
        url: currentPage.url,
      };

      const response = await chrome.runtime.sendMessage({
        action: 'addSource',
        notebookId: selectedNotebook,
        source,
      });
      if (!mountedRef.current) return;

      if (response.success) {
        // Track import
        const trackResponse = await chrome.runtime.sendMessage({
          action: 'trackImport',
          count: 1,
        });
        if (!mountedRef.current) return;
        if (trackResponse.newMilestones) {
          showMilestoneNotifications(trackResponse.newMilestones);
        }

        setStatus({
          type: 'success',
          message: 'Page added successfully!',
          action: {
            label: 'Open Notebook',
            onClick: () => openNotebookTab(selectedNotebook),
          },
        });
      } else {
        setStatus({ type: 'error', message: response.error || 'Failed to add page' });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setStatus({ type: 'error', message: (error as Error).message });
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  };

  const handleCustomAdd = async () => {
    if (!selectedNotebook) {
      setStatus({ type: 'error', message: 'Please select a notebook' });
      return;
    }

    let source: Source;

    if (sourceType === 'TEXT') {
      if (!textContent) {
        setStatus({ type: 'error', message: 'Please enter some text' });
        return;
      }
      source = {
        type: 'TEXT',
        title: textTitle || 'Note',
        content: textContent,
      };
    } else {
      if (!customURL) {
        setStatus({ type: 'error', message: 'Please enter a URL' });
        return;
      }
      source = {
        type: sourceType,
        url: customURL,
      };
    }

    setLoading(true);
    setStatus(null);

    try {
      const response = await chrome.runtime.sendMessage({
        action: 'addSource',
        notebookId: selectedNotebook,
        source,
      });
      if (!mountedRef.current) return;

      if (response.success) {
        // Track import
        const trackResponse = await chrome.runtime.sendMessage({
          action: 'trackImport',
          count: 1,
        });
        if (!mountedRef.current) return;
        if (trackResponse.newMilestones) {
          showMilestoneNotifications(trackResponse.newMilestones);
        }

        setStatus({
          type: 'success',
          message: 'Added successfully!',
          action: {
            label: 'Open Notebook',
            onClick: () => openNotebookTab(selectedNotebook),
          },
        });

        // Clear form
        setTextContent('');
        setTextTitle('');
      } else {
        setStatus({ type: 'error', message: response.error || 'Failed to add' });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setStatus({ type: 'error', message: (error as Error).message });
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  };

  const handleBulkImport = async () => {
    if (!selectedNotebook) {
      setStatus({ type: 'error', message: 'Please select a notebook' });
      return;
    }

    const urls = parseURLList(bulkURLs);
    if (urls.length === 0) {
      setStatus({ type: 'error', message: 'Please enter valid URLs (one per line)' });
      return;
    }

    setBulkImporting(true);
    setStatus(null);

    const progress: ImportStatus[] = urls.map((url) => ({
      url,
      status: 'processing', // All start as processing
    }));
    setBulkProgress(progress);

    try {
      // Convert URLs to sources
      const sources: Source[] = urls.map(url => ({
        type: isYouTubeURL(url) ? 'YOUTUBE' : 'URL',
        url,
      }));

      // Send all sources at once (like YouTube-to-NotebookLM)
      setStatus({
        type: 'info',
        message: `Adding ${sources.length} sources to notebook...`,
      });

      const response = await chrome.runtime.sendMessage({
        action: 'addSourcesBulk',
        notebookId: selectedNotebook,
        sources,
      });
      if (!mountedRef.current) return;

      if (response.success) {
        // Mark all as success
        const successProgress = progress.map(p => ({
          ...p,
          status: 'success' as const,
        }));
        setBulkProgress(successProgress);

        // Poll notebook status to know when processing is complete
        setStatus({
          type: 'info',
          message: 'Sources added! Waiting for notebook to finish processing...',
        });

        let ready = false;
        let attempts = 0;
        const maxAttempts = 60; // 60 seconds max

        while (!ready && attempts < maxAttempts && mountedRef.current) {
          await sleepCancellable(1000);
          if (!mountedRef.current) return;

          const pollResponse = await chrome.runtime.sendMessage({
            action: 'pollNotebookStatus',
            notebookId: selectedNotebook,
          });
          if (!mountedRef.current) return;

          if (pollResponse.success && pollResponse.ready) {
            ready = true;
          }

          attempts++;
        }

        if (!mountedRef.current) return;
        setBulkImporting(false);

        // Track bulk import
        const trackResponse = await chrome.runtime.sendMessage({
          action: 'trackImport',
          count: sources.length,
        });
        if (!mountedRef.current) return;
        if (trackResponse.newMilestones) {
          showMilestoneNotifications(trackResponse.newMilestones);
        }

        setStatus({
          type: 'success',
          message: `Successfully added ${sources.length} sources to notebook!`,
          action: {
            label: 'Open Notebook',
            onClick: () => openNotebookTab(selectedNotebook),
          },
        });
      } else {
        // Mark all as failed
        const failedProgress = progress.map(p => ({
          ...p,
          status: 'failed' as const,
          error: response.result?.errors?.[0] || 'Failed to add sources',
        }));
        setBulkProgress(failedProgress);

        setBulkImporting(false);
        setStatus({
          type: 'error',
          message: response.result?.errors?.[0] || 'Failed to add sources to notebook',
        });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      // Mark all as failed
      const failedProgress = progress.map(p => ({
        ...p,
        status: 'failed' as const,
        error: (error as Error).message,
      }));
      setBulkProgress(failedProgress);

      setBulkImporting(false);
      setStatus({
        type: 'error',
        message: (error as Error).message,
      });
    }
  };

  const handleCreateNotebook = async () => {
    const title = prompt('Enter notebook title:', 'New Notebook');
    if (!title) return;

    setLoading(true);
    try {
      const response = await chrome.runtime.sendMessage({
        action: 'createNotebook',
        title,
      });
      if (!mountedRef.current) return;

      if (response.success) {
        // Track notebook creation
        const trackResponse = await chrome.runtime.sendMessage({
          action: 'trackNotebookCreated',
        });
        if (!mountedRef.current) return;
        if (trackResponse.newMilestones) {
          showMilestoneNotifications(trackResponse.newMilestones);
        }

        setStatus({ type: 'success', message: 'Notebook created!' });
        await loadNotebooks();
        if (!mountedRef.current) return;
        setSelectedNotebook(response.notebook.id);
      } else {
        setStatus({ type: 'error', message: response.error || 'Failed to create notebook' });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setStatus({ type: 'error', message: (error as Error).message });
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  };

  const handleExtractText = async () => {
    if (!selectedNotebook) {
      setStatus({ type: 'error', message: 'Please select a notebook' });
      return;
    }

    setExtracting(true);
    setStatus(null);

    try {
      const response = await chrome.runtime.sendMessage({
        action: 'extractContent',
        mode: 'main',
      });
      if (!mountedRef.current) return;

      if (response.success && response.extraction) {
        setExtraction(response.extraction);
        setShowPreview(true);
      } else {
        setStatus({
          type: 'error',
          message: response.error || 'Failed to extract content from page',
        });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setStatus({
        type: 'error',
        message: 'Could not extract content. Make sure the page is fully loaded.',
      });
    } finally {
      if (mountedRef.current) {
        setExtracting(false);
      }
    }
  };

  const handlePickElement = async () => {
    if (!selectedNotebook) {
      setStatus({ type: 'error', message: 'Please select a notebook' });
      return;
    }

    try {
      // Close popup and start element picker
      await chrome.runtime.sendMessage({ action: 'startElementPicker' });
      if (!mountedRef.current) return;
      window.close();
    } catch (error) {
      if (!mountedRef.current) return;
      setStatus({
        type: 'error',
        message: 'Failed to start element picker',
      });
    }
  };

  const handlePreviewConfirm = async (editedTitle: string, editedContent: string) => {
    if (!selectedNotebook) return;

    setLoading(true);
    setStatus(null);

    try {
      const source: Source = {
        type: 'TEXT',
        title: editedTitle,
        content: editedContent,
      };

      const response = await chrome.runtime.sendMessage({
        action: 'addSource',
        notebookId: selectedNotebook,
        source,
      });
      if (!mountedRef.current) return;

      if (response.success) {
        // Track import
        const trackResponse = await chrome.runtime.sendMessage({
          action: 'trackImport',
          count: 1,
        });
        if (!mountedRef.current) return;
        if (trackResponse.newMilestones) {
          showMilestoneNotifications(trackResponse.newMilestones);
        }

        setStatus({
          type: 'success',
          message: 'Content added successfully!',
          action: {
            label: 'Open Notebook',
            onClick: () => openNotebookTab(selectedNotebook),
          },
        });
        setShowPreview(false);
        setExtraction(null);
      } else {
        setStatus({
          type: 'error',
          message: response.error || 'Failed to add content',
        });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setStatus({ type: 'error', message: (error as Error).message });
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  };

  const handlePreviewCancel = () => {
    setShowPreview(false);
    setExtraction(null);
  };

  const handleAdvancedBulkImport = async (
    items: BulkImportItem[],
    notebookId: string,
    createNew?: boolean,
    newNotebookTitle?: string
  ) => {
    setShowBulkModal(false);
    setBulkImporting(true);
    setStatus(null);

    const progress: ImportStatus[] = items.map((item) => ({
      url: item.url,
      status: 'processing', // All start as processing
    }));
    setBulkProgress(progress);

    try {
      let targetNotebookId = notebookId;

      // Create new notebook if requested
      if (createNew) {
        const title = newNotebookTitle || 'New Notebook';
        setStatus({
          type: 'info',
          message: `Creating notebook "${title}"...`,
        });

        const createResponse = await chrome.runtime.sendMessage({
          action: 'createNotebook',
          title,
        });
        if (!mountedRef.current) return;

        if (createResponse.success) {
          targetNotebookId = createResponse.notebook.id;
          await loadNotebooks(); // Refresh notebook list
          if (!mountedRef.current) return;
          setSelectedNotebook(targetNotebookId);
        } else {
          throw new Error('Failed to create notebook');
        }
      }

      if (!targetNotebookId) {
        throw new Error('No notebook selected');
      }

      // Convert items to sources
      const sources: Source[] = items.map(item => ({
        type: item.type || 'URL',
        url: item.url,
      }));

      // Send all sources at once (like YouTube-to-NotebookLM)
      setStatus({
        type: 'info',
        message: `Adding ${sources.length} sources to notebook...`,
      });

      const response = await chrome.runtime.sendMessage({
        action: 'addSourcesBulk',
        notebookId: targetNotebookId,
        sources,
      });
      if (!mountedRef.current) return;

      if (response.success) {
        // Mark all as success
        const successProgress = progress.map(p => ({
          ...p,
          status: 'success' as const,
        }));
        setBulkProgress(successProgress);

        // Poll notebook status to know when processing is complete
        setStatus({
          type: 'info',
          message: 'Sources added! Waiting for notebook to finish processing...',
        });

        let ready = false;
        let attempts = 0;
        const maxAttempts = 60; // 60 seconds max

        while (!ready && attempts < maxAttempts && mountedRef.current) {
          await sleepCancellable(1000);
          if (!mountedRef.current) return;

          const pollResponse = await chrome.runtime.sendMessage({
            action: 'pollNotebookStatus',
            notebookId: targetNotebookId,
          });
          if (!mountedRef.current) return;

          if (pollResponse.success && pollResponse.ready) {
            ready = true;
          }

          attempts++;
        }

        if (!mountedRef.current) return;
        setBulkImporting(false);

        // Track bulk import
        const trackResponse = await chrome.runtime.sendMessage({
          action: 'trackImport',
          count: sources.length,
        });
        if (!mountedRef.current) return;
        if (trackResponse.newMilestones) {
          showMilestoneNotifications(trackResponse.newMilestones);
        }

        setStatus({
          type: 'success',
          message: `Successfully added ${sources.length} sources to notebook!`,
          action: {
            label: 'Open Notebook',
            onClick: () => openNotebookTab(targetNotebookId),
          },
        });
      } else {
        // Mark all as failed
        const failedProgress = progress.map(p => ({
          ...p,
          status: 'failed' as const,
          error: response.result?.errors?.[0] || 'Failed to add sources',
        }));
        setBulkProgress(failedProgress);

        setBulkImporting(false);
        setStatus({
          type: 'error',
          message: response.result?.errors?.[0] || 'Failed to add sources to notebook',
        });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      // Mark all as failed
      const failedProgress = progress.map(p => ({
        ...p,
        status: 'failed' as const,
        error: (error as Error).message,
      }));
      setBulkProgress(failedProgress);

      setBulkImporting(false);
      setStatus({
        type: 'error',
        message: (error as Error).message,
      });
    }
  };

  const handleDeleteNotebook = async (notebookId: string, notebookTitle: string) => {
    if (!confirm(`Delete notebook "${notebookTitle}"?\n\nThis action cannot be undone.`)) {
      return;
    }

    setDeletingNotebook(true);
    setStatus(null);

    try {
      const response = await chrome.runtime.sendMessage({
        action: 'deleteNotebook',
        notebookId,
      });
      if (!mountedRef.current) return;

      if (response.success) {
        setStatus({
          type: 'success',
          message: `Notebook "${notebookTitle}" deleted successfully`,
        });

        // Reload notebooks
        await loadNotebooks();
        if (!mountedRef.current) return;

        // Clear selection if deleted notebook was selected
        if (selectedNotebook === notebookId) {
          setSelectedNotebook('');
        }
      } else {
        setStatus({
          type: 'error',
          message: response.error || 'Failed to delete notebook',
        });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setStatus({
        type: 'error',
        message: (error as Error).message,
      });
    } finally {
      if (mountedRef.current) {
        setDeletingNotebook(false);
      }
    }
  };

  // Filter notebooks
  const filteredNotebooks = notebooks.filter((nb) =>
    notebookSearch
      ? nb.title.toLowerCase().includes(notebookSearch.toLowerCase())
      : true
  );

  const notebookOptions = filteredNotebooks.map((nb) => ({
    value: nb.id,
    label: nb.title,
    emoji: nb.emoji,
  }));

  return (
    <div className="w-[400px] h-[600px] bg-white">
      {/* Header */}
      <div className="bg-gradient-brand px-6 py-5 text-white text-center">
        <div className="flex items-center justify-between mb-2">
          <div className="flex-1" />
          <Book className="h-6 w-6" />
          <div className="flex-1 flex justify-end">
            <button
              onClick={() => setActiveTab('settings')}
              className="p-1 hover:bg-white/20 rounded transition-colors"
              title="Settings"
            >
              <SettingsIcon className="h-5 w-5" />
            </button>
          </div>
        </div>
        <h1 className="text-xl font-semibold">NotebookLM</h1>
        <p className="text-sm opacity-90">Save content to your notebooks</p>
      </div>

      {/* Content */}
      <div className="p-5">
        <Tabs value={activeTab} onValueChange={setActiveTab}>
          <TabsList>
            <TabsTrigger value="quick">Quick</TabsTrigger>
            <TabsTrigger value="custom">Custom</TabsTrigger>
            <TabsTrigger value="bulk">Bulk</TabsTrigger>
            <TabsTrigger value="export">Export</TabsTrigger>
            <TabsTrigger value="stats">Stats</TabsTrigger>
            <TabsTrigger value="settings">Settings</TabsTrigger>
          </TabsList>

          {/* Quick Add Tab */}
          <TabsContent value="quick">
            {currentPage ? (
              <div className="bg-gray-50 p-3 rounded-lg mb-4">
                <div className="text-sm font-medium text-primary-700 mb-1">Current Page</div>
                <div className="text-sm font-medium truncate">{currentPage.title}</div>
                <div className="text-xs text-gray-500 truncate">{currentPage.url}</div>
              </div>
            ) : (
              <div className="bg-gray-50 p-3 rounded-lg mb-4 flex items-center gap-2">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span className="text-sm text-gray-600">Loading current page...</span>
              </div>
            )}

            {/* Notebook Search & Select */}
            <div className="mb-4">
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Select Notebook
              </label>

              {notebooks.length > 3 && (
                <div className="relative mb-2">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-400" />
                  <input
                    type="text"
                    placeholder="Search notebooks..."
                    value={notebookSearch}
                    onChange={(e) => setNotebookSearch(e.target.value)}
                    className="w-full pl-10 pr-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
                  />
                </div>
              )}

              <div className="flex gap-2 items-start">
                <div className="flex-1 min-w-0">
                  <select
                    value={selectedNotebook}
                    onChange={(e) => setSelectedNotebook(e.target.value)}
                    disabled={notebooks.length === 0}
                    className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 truncate"
                  >
                    {notebookOptions.length === 0 && notebookSearch ? (
                      <option value="">No notebooks found</option>
                    ) : (
                      notebookOptions.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.emoji} {opt.label}
                        </option>
                      ))
                    )}
                  </select>
                </div>

                {selectedNotebook && (
                  <>
                    <button
                      onClick={() => openNotebookTab(selectedNotebook)}
                      className="flex-shrink-0 p-2 text-primary-600 hover:bg-primary-50 rounded-lg transition-colors"
                      title="Open notebook"
                    >
                      <ExternalLink className="h-5 w-5" />
                    </button>
                    <button
                      onClick={() => {
                        const notebook = notebooks.find(nb => nb.id === selectedNotebook);
                        if (notebook) {
                          handleDeleteNotebook(selectedNotebook, notebook.title);
                        }
                      }}
                      disabled={deletingNotebook}
                      className="flex-shrink-0 p-2 text-red-600 hover:bg-red-50 rounded-lg transition-colors disabled:opacity-50"
                      title="Delete notebook"
                    >
                      <Trash2 className="h-5 w-5" />
                    </button>
                  </>
                )}
              </div>

              {notebookSearch && filteredNotebooks.length === 0 && (
                <p className="text-xs text-gray-500 mt-1">
                  No notebooks match "{notebookSearch}"
                </p>
              )}
            </div>

            <Button onClick={handleQuickAdd} loading={loading} className="w-full mb-2">
              Add Current Page
            </Button>

            <Button
              onClick={handleExtractText}
              loading={extracting}
              variant="secondary"
              className="w-full mb-2"
            >
              <FileText className="h-4 w-4 mr-2" />
              Extract & Add Text
            </Button>

            <Button
              onClick={handlePickElement}
              variant="secondary"
              className="w-full mb-2"
            >
              <MousePointer className="h-4 w-4 mr-2" />
              Pick Element from Page
            </Button>

            <Button onClick={handleCreateNotebook} variant="secondary" className="w-full">
              <Plus className="h-4 w-4 mr-2" />
              Create New Notebook
            </Button>
          </TabsContent>

          {/* Custom Tab */}
          <TabsContent value="custom">
            <Select
              label="Select Notebook"
              options={notebookOptions}
              value={selectedNotebook}
              onChange={(e) => setSelectedNotebook(e.target.value)}
              disabled={notebooks.length === 0}
              className="mb-4"
            />

            <Select
              label="Source Type"
              options={[
                { value: 'URL', label: 'URL' },
                { value: 'TEXT', label: 'Text' },
                { value: 'YOUTUBE', label: 'YouTube' },
              ]}
              value={sourceType}
              onChange={(e) => {
                const value = e.target.value;
                if (value === 'URL' || value === 'TEXT' || value === 'YOUTUBE') {
                  setSourceType(value);
                }
              }}
              className="mb-4"
            />

            {sourceType === 'TEXT' ? (
              <>
                <Input
                  label="Title (optional)"
                  placeholder="My Note"
                  value={textTitle}
                  onChange={(e) => setTextTitle(e.target.value)}
                  className="mb-4"
                />
                <Textarea
                  label="Content"
                  placeholder="Enter your text here..."
                  value={textContent}
                  onChange={(e) => setTextContent(e.target.value)}
                  className="mb-4"
                />
              </>
            ) : (
              <Input
                label="URL"
                type="url"
                placeholder="https://example.com"
                value={customURL}
                onChange={(e) => setCustomURL(e.target.value)}
                className="mb-4"
              />
            )}

            <Button onClick={handleCustomAdd} loading={loading} className="w-full">
              Add to Notebook
            </Button>
          </TabsContent>

          {/* Bulk Import Tab */}
          <TabsContent value="bulk">
            <Select
              label="Select Notebook"
              options={notebookOptions}
              value={selectedNotebook}
              onChange={(e) => setSelectedNotebook(e.target.value)}
              disabled={notebooks.length === 0}
              className="mb-4"
            />

            <div className="mb-4">
              <Button
                onClick={() => setShowBulkModal(true)}
                variant="secondary"
                className="w-full mb-4"
              >
                <AdvancedIcon className="h-4 w-4 mr-2" />
                Advanced Bulk Import
              </Button>
              <p className="text-xs text-gray-500 text-center mb-4">
                Import browser tabs, YouTube playlists, RSS feeds, or page links
              </p>
            </div>

            <Textarea
              label="URLs (one per line)"
              placeholder="https://example.com/page1&#10;https://example.com/page2&#10;https://youtube.com/watch?v=..."
              value={bulkURLs}
              onChange={(e) => setBulkURLs(e.target.value)}
              className="mb-4 min-h-[120px]"
              disabled={bulkImporting}
            />

            {bulkProgress.length > 0 && (
              <div className="mb-4 space-y-2 max-h-[200px] overflow-y-auto">
                {bulkProgress.map((item, idx) => (
                  <div key={idx} className="flex items-center gap-2 text-xs p-2 bg-gray-50 rounded">
                    {item.status === 'pending' && (
                      <div className="h-4 w-4 rounded-full border-2 border-gray-300" />
                    )}
                    {item.status === 'processing' && (
                      <Loader2 className="h-4 w-4 animate-spin text-blue-500" />
                    )}
                    {item.status === 'success' && (
                      <div className="h-4 w-4 rounded-full bg-green-500 flex items-center justify-center">
                        <span className="text-white text-xs">✓</span>
                      </div>
                    )}
                    {item.status === 'failed' && (
                      <div className="h-4 w-4 rounded-full bg-red-500 flex items-center justify-center">
                        <X className="h-3 w-3 text-white" />
                      </div>
                    )}
                    <span className="flex-1 truncate">{item.url}</span>
                  </div>
                ))}
              </div>
            )}

            <Button onClick={handleBulkImport} loading={bulkImporting} className="w-full">
              Import All URLs
            </Button>
          </TabsContent>

          {/* Export Tab */}
          <TabsContent value="export">
            <ExportPanel notebooks={notebooks} />
          </TabsContent>

          {/* Stats Tab */}
          <TabsContent value="stats">
            <StatsPanel />
          </TabsContent>

          {/* Settings Tab */}
          <TabsContent value="settings">
            <SettingsPanel notebooks={notebooks} />
          </TabsContent>
        </Tabs>

        {/* Status Message */}
        {status && (
          <div className="mt-4">
            <Alert type={status.type} message={status.message} action={status.action} />
          </div>
        )}
      </div>

      {/* Preview Modal */}
      {showPreview && extraction && (
        <PreviewModal
          extraction={extraction}
          onConfirm={handlePreviewConfirm}
          onCancel={handlePreviewCancel}
          loading={loading}
        />
      )}

      {/* Advanced Bulk Import Modal */}
      {showBulkModal && (
        <BulkImportModal
          notebookId={selectedNotebook}
          notebooks={notebooks}
          onImport={handleAdvancedBulkImport}
          onClose={() => setShowBulkModal(false)}
        />
      )}

      {/* Milestone Toast Notifications */}
      <MilestoneToastContainer
        milestones={milestones}
        onDismiss={dismissMilestone}
      />
    </div>
  );
};
