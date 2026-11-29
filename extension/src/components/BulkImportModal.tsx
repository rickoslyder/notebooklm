import React, { useEffect, useRef, useState } from 'react';
import { X, Grid3x3, Youtube, Rss, Link as LinkIcon, AlertCircle } from 'lucide-react';
import { Button } from './ui/Button';
import { Input } from './ui/Input';
import { Tabs, TabsList, TabsTrigger, TabsContent } from './ui/Tabs';
import {
  getBrowserTabs,
  parseYouTubePlaylist,
  parseRSSFeed,
  requestPageLinksExtraction,
  type BulkImportItem
} from '../lib/bulkImport';
import { isAllowedYouTubeHost } from '../lib/security';
import type { Notebook } from '../types';

interface BulkImportModalProps {
  notebookId: string;
  notebooks: Notebook[]; // List of available notebooks
  onImport: (items: BulkImportItem[], notebookId: string, createNew?: boolean, newNotebookTitle?: string) => void;
  onClose: () => void;
}

export const BulkImportModal: React.FC<BulkImportModalProps> = ({
  notebookId: initialNotebookId,
  notebooks,
  onImport,
  onClose
}) => {
  const [selectedNotebook, setSelectedNotebook] = React.useState(initialNotebookId);
  const [createNew, setCreateNew] = React.useState(false);
  const [newNotebookTitle, setNewNotebookTitle] = React.useState('');

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-2">
      <div className="bg-white rounded-xl shadow-2xl max-w-5xl w-full h-full flex flex-col">
        {/* Header */}
        <div className="flex-shrink-0 flex items-center justify-between px-6 py-4 border-b">
          <div className="flex items-center gap-2">
            <Grid3x3 className="h-5 w-5 text-primary-600" />
            <h2 className="text-xl font-semibold">Advanced Bulk Import</h2>
          </div>
          <button
            onClick={onClose}
            className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Notebook Selection */}
        <div className="flex-shrink-0 px-6 py-3 bg-gray-50 border-b">
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-2">
              <input
                type="radio"
                checked={!createNew}
                onChange={() => setCreateNew(false)}
                className="h-4 w-4 text-primary-600"
              />
              <span className="text-sm font-medium">Add to existing:</span>
            </label>
            <select
              value={selectedNotebook}
              onChange={(e) => setSelectedNotebook(e.target.value)}
              disabled={createNew || notebooks.length === 0}
              className="flex-1 px-3 py-1.5 text-sm border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-500 disabled:opacity-50"
            >
              {notebooks.length === 0 ? (
                <option value="">No notebooks available</option>
              ) : (
                notebooks.map((nb) => (
                  <option key={nb.id} value={nb.id}>
                    {nb.emoji} {nb.title}
                  </option>
                ))
              )}
            </select>
          </div>

          <div className="flex items-center gap-3 mt-2">
            <label className="flex items-center gap-2">
              <input
                type="radio"
                checked={createNew}
                onChange={() => setCreateNew(true)}
                className="h-4 w-4 text-primary-600"
              />
              <span className="text-sm font-medium">Create new notebook:</span>
            </label>
            <input
              type="text"
              value={newNotebookTitle}
              onChange={(e) => setNewNotebookTitle(e.target.value)}
              placeholder="New Notebook Title"
              disabled={!createNew}
              className="flex-1 px-3 py-1.5 text-sm border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-500 disabled:opacity-50"
            />
          </div>
        </div>

        {/* Tabs */}
        <Tabs defaultValue="tabs" className="flex-1 flex flex-col min-h-0">
          <TabsList className="flex-shrink-0 mx-6 mt-3">
            <TabsTrigger value="tabs">Browser Tabs</TabsTrigger>
            <TabsTrigger value="youtube">YouTube Playlist</TabsTrigger>
            <TabsTrigger value="rss">RSS Feed</TabsTrigger>
            <TabsTrigger value="links">Page Links</TabsTrigger>
          </TabsList>

          {/* Browser Tabs Tab */}
          <TabsContent value="tabs" className="flex-1 min-h-0">
            <BrowserTabsImport
              onImport={(items) => {
                const notebookId = createNew ? '' : selectedNotebook;
                onImport(items, notebookId, createNew, newNotebookTitle);
              }}
            />
          </TabsContent>

          {/* YouTube Playlist Tab */}
          <TabsContent value="youtube" className="flex-1 min-h-0">
            <YouTubePlaylistImport
              onImport={(items) => {
                const notebookId = createNew ? '' : selectedNotebook;
                onImport(items, notebookId, createNew, newNotebookTitle);
              }}
            />
          </TabsContent>

          {/* RSS Feed Tab */}
          <TabsContent value="rss" className="flex-1 min-h-0">
            <RSSFeedImport
              onImport={(items) => {
                const notebookId = createNew ? '' : selectedNotebook;
                onImport(items, notebookId, createNew, newNotebookTitle);
              }}
            />
          </TabsContent>

          {/* Page Links Tab */}
          <TabsContent value="links" className="flex-1 min-h-0">
            <PageLinksImport
              onImport={(items) => {
                const notebookId = createNew ? '' : selectedNotebook;
                onImport(items, notebookId, createNew, newNotebookTitle);
              }}
            />
          </TabsContent>
        </Tabs>
      </div>
    </div>
  );
};

// Browser Tabs Import Component
const BrowserTabsImport: React.FC<{ onImport: (items: BulkImportItem[]) => void }> = ({ onImport }) => {
  const [tabs, setTabs] = useState<BulkImportItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleLoadTabs = async () => {
    setLoading(true);
    setError(null);

    try {
      const browserTabs = await getBrowserTabs();
      if (!mountedRef.current) return;
      setTabs(browserTabs);
    } catch (err) {
      if (!mountedRef.current) return;
      setError((err as Error).message);
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  };

  const toggleTab = (id: string) => {
    setTabs(tabs.map(tab =>
      tab.id === id ? { ...tab, selected: !tab.selected } : tab
    ));
  };

  const toggleAll = () => {
    const allSelected = tabs.every(t => t.selected);
    setTabs(tabs.map(tab => ({ ...tab, selected: !allSelected })));
  };

  const handleImport = () => {
    const selected = tabs.filter(t => t.selected);
    if (selected.length > 0) {
      onImport(selected);
    }
  };

  const selectedCount = tabs.filter(t => t.selected).length;

  return (
    <div className="flex flex-col h-full">
      <div className="flex-shrink-0 px-6 pt-4 pb-3">
        <p className="text-xs text-gray-600 mb-2">
          Import all your open browser tabs at once.
        </p>

        {tabs.length === 0 && (
          <Button onClick={handleLoadTabs} loading={loading} className="w-full">
            Load Open Tabs
          </Button>
        )}

        {error && (
          <div className="mt-2 p-2 bg-red-50 border border-red-200 rounded-lg flex items-start gap-2">
            <AlertCircle className="h-4 w-4 text-red-600 flex-shrink-0 mt-0.5" />
            <div className="text-xs text-red-700">{error}</div>
          </div>
        )}
      </div>

      {tabs.length > 0 && (
        <>
          <div className="flex-shrink-0 flex items-center justify-between px-6 py-2 border-t border-b bg-gray-50">
            <span className="text-xs text-gray-600">
              {tabs.length} tabs • {selectedCount} selected
            </span>
            <Button variant="ghost" size="sm" onClick={toggleAll}>
              {tabs.every(t => t.selected) ? 'Deselect All' : 'Select All'}
            </Button>
          </div>

          <div className="flex-1 overflow-y-auto">
            <div className="divide-y">
              {tabs.map(tab => (
                <label
                  key={tab.id}
                  className="flex items-center gap-3 px-6 py-2.5 hover:bg-gray-50 cursor-pointer"
                >
                  <input
                    type="checkbox"
                    checked={tab.selected}
                    onChange={() => toggleTab(tab.id)}
                    className="h-4 w-4 text-primary-600 rounded"
                  />
                  {tab.favicon && (
                    <img src={tab.favicon} alt="" className="h-4 w-4" />
                  )}
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium truncate">{tab.title}</div>
                    <div className="text-xs text-gray-500 truncate">{tab.url}</div>
                  </div>
                  {tab.type === 'YOUTUBE' && (
                    <Youtube className="h-4 w-4 text-red-600" />
                  )}
                </label>
              ))}
            </div>
          </div>

          <div className="flex-shrink-0 px-6 py-3 border-t bg-gray-50">
            <Button
              onClick={handleImport}
              disabled={selectedCount === 0}
              className="w-full"
            >
              Import {selectedCount} {selectedCount === 1 ? 'Tab' : 'Tabs'}
            </Button>
          </div>
        </>
      )}
    </div>
  );
};

// YouTube Playlist Import Component
const YouTubePlaylistImport: React.FC<{ onImport: (items: BulkImportItem[]) => void }> = ({ onImport }) => {
  const [playlistUrl, setPlaylistUrl] = useState('');
  const [videos, setVideos] = useState<BulkImportItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [currentPagePlaylist, setCurrentPagePlaylist] = useState<string | null>(null);
  const mountedRef = useRef(true);

  // Check if current page is a YouTube playlist
  useEffect(() => {
    mountedRef.current = true;
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (!mountedRef.current) return;
      const currentTab = tabs[0];
      if (currentTab?.url) {
        try {
          const url = new URL(currentTab.url);
          if (
            (url.protocol === 'https:' || url.protocol === 'http:') &&
            isAllowedYouTubeHost(url.hostname) &&
            url.searchParams.has('list')
          ) {
            setCurrentPagePlaylist(currentTab.url);
            // Auto-populate the URL
            setPlaylistUrl((prev) => prev || currentTab.url || '');
          }
        } catch {
          // Invalid URL, ignore
        }
      }
    });
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleParse = async () => {
    if (!playlistUrl.trim()) return;

    setLoading(true);
    setError(null);

    try {
      const parsedVideos = await parseYouTubePlaylist(playlistUrl);
      if (!mountedRef.current) return;
      setVideos(parsedVideos);
    } catch (err) {
      if (!mountedRef.current) return;
      setError((err as Error).message);
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  };

  const toggleVideo = (id: string) => {
    setVideos(videos.map(video =>
      video.id === id ? { ...video, selected: !video.selected } : video
    ));
  };

  const toggleAll = () => {
    const allSelected = videos.every(v => v.selected);
    setVideos(videos.map(video => ({ ...video, selected: !allSelected })));
  };

  const handleImport = () => {
    const selected = videos.filter(v => v.selected);
    if (selected.length > 0) {
      onImport(selected);
    }
  };

  const selectedCount = videos.filter(v => v.selected).length;

  return (
    <div className="flex flex-col h-full">
      {videos.length === 0 && (
        <div className="flex-shrink-0 px-6 pt-4 pb-3">
          {currentPagePlaylist && (
            <div className="mb-2 p-1.5 bg-blue-50 border border-blue-200 rounded flex items-center gap-2">
              <Youtube className="h-3.5 w-3.5 text-blue-600 flex-shrink-0" />
              <div className="flex-1 text-xs text-blue-700">
                <strong>Playlist detected!</strong> Click Parse.
              </div>
            </div>
          )}

          {!currentPagePlaylist && (
            <p className="text-xs text-gray-600 mb-2">
              Parse a YouTube playlist URL and import all videos at once.
            </p>
          )}

          <div className="flex gap-2">
            <Input
              placeholder="https://www.youtube.com/playlist?list=..."
              value={playlistUrl}
              onChange={(e) => setPlaylistUrl(e.target.value)}
              disabled={loading}
              className="flex-1"
            />
            <Button onClick={handleParse} loading={loading}>
              Parse
            </Button>
          </div>

          {error && (
            <div className="mt-2 p-2 bg-red-50 border border-red-200 rounded-lg flex items-start gap-2">
              <AlertCircle className="h-4 w-4 text-red-600 flex-shrink-0 mt-0.5" />
              <div className="text-xs text-red-700">{error}</div>
            </div>
          )}
        </div>
      )}

      {videos.length > 0 && (
        <>
          <div className="flex-shrink-0 flex items-center justify-between px-6 py-2 border-t border-b bg-gray-50">
            <span className="text-xs text-gray-600">
              {videos.length} videos • {selectedCount} selected
            </span>
            <Button variant="ghost" size="sm" onClick={toggleAll}>
              {videos.every(v => v.selected) ? 'Deselect All' : 'Select All'}
            </Button>
          </div>

          <div className="flex-1 overflow-y-auto">
            <div className="divide-y">
              {videos.map(video => (
                <label
                  key={video.id}
                  className="flex items-center gap-3 px-6 py-2.5 hover:bg-gray-50 cursor-pointer"
                >
                  <input
                    type="checkbox"
                    checked={video.selected}
                    onChange={() => toggleVideo(video.id)}
                    className="h-4 w-4 text-primary-600 rounded"
                  />
                  <Youtube className="h-4 w-4 text-red-600 flex-shrink-0" />
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium">{video.title}</div>
                    <div className="text-xs text-gray-500 truncate">{video.url}</div>
                  </div>
                </label>
              ))}
            </div>
          </div>

          <div className="flex-shrink-0 px-6 py-3 border-t bg-gray-50">
            <Button
              onClick={handleImport}
              disabled={selectedCount === 0}
              className="w-full"
            >
              Import {selectedCount} {selectedCount === 1 ? 'Video' : 'Videos'}
            </Button>
          </div>
        </>
      )}
    </div>
  );
};

// RSS Feed Import Component
const RSSFeedImport: React.FC<{ onImport: (items: BulkImportItem[]) => void }> = ({ onImport }) => {
  const [feedUrl, setFeedUrl] = useState('');
  const [items, setItems] = useState<BulkImportItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleParse = async () => {
    if (!feedUrl.trim()) return;

    setLoading(true);
    setError(null);

    try {
      const parsedItems = await parseRSSFeed(feedUrl);
      if (!mountedRef.current) return;
      setItems(parsedItems);
    } catch (err) {
      if (!mountedRef.current) return;
      setError((err as Error).message);
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  };

  const toggleItem = (id: string) => {
    setItems(items.map(item =>
      item.id === id ? { ...item, selected: !item.selected } : item
    ));
  };

  const toggleAll = () => {
    const allSelected = items.every(i => i.selected);
    setItems(items.map(item => ({ ...item, selected: !allSelected })));
  };

  const handleImport = () => {
    const selected = items.filter(i => i.selected);
    if (selected.length > 0) {
      onImport(selected);
    }
  };

  const selectedCount = items.filter(i => i.selected).length;

  return (
    <div className="flex flex-col h-full">
      <div className="flex-shrink-0 px-6 pt-4 pb-3">
        <p className="text-xs text-gray-600 mb-2">
          Parse an RSS or Atom feed and import all articles at once.
        </p>

        <div className="flex gap-2">
          <Input
            placeholder="https://example.com/feed.xml"
            value={feedUrl}
            onChange={(e) => setFeedUrl(e.target.value)}
            disabled={loading}
            className="flex-1"
          />
          <Button onClick={handleParse} loading={loading}>
            Parse
          </Button>
        </div>

        {error && (
          <div className="mt-2 p-2 bg-red-50 border border-red-200 rounded-lg flex items-start gap-2">
            <AlertCircle className="h-4 w-4 text-red-600 flex-shrink-0 mt-0.5" />
            <div className="text-xs text-red-700">{error}</div>
          </div>
        )}
      </div>

      {items.length > 0 && (
        <>
          <div className="flex-shrink-0 flex items-center justify-between px-6 py-2 border-t border-b bg-gray-50">
            <span className="text-xs text-gray-600">
              {items.length} items • {selectedCount} selected
            </span>
            <Button variant="ghost" size="sm" onClick={toggleAll}>
              {items.every(i => i.selected) ? 'Deselect All' : 'Select All'}
            </Button>
          </div>

          <div className="flex-1 overflow-y-auto">
            <div className="divide-y">
              {items.map(item => (
                <label
                  key={item.id}
                  className="flex items-center gap-3 px-6 py-2.5 hover:bg-gray-50 cursor-pointer"
                >
                  <input
                    type="checkbox"
                    checked={item.selected}
                    onChange={() => toggleItem(item.id)}
                    className="h-4 w-4 text-primary-600 rounded"
                  />
                  <Rss className="h-4 w-4 text-orange-600 flex-shrink-0" />
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium">{item.title}</div>
                    {item.description && (
                      <div className="text-xs text-gray-500 line-clamp-2">{item.description}</div>
                    )}
                    <div className="text-xs text-gray-400 truncate mt-1">{item.url}</div>
                  </div>
                </label>
              ))}
            </div>
          </div>

          <div className="flex-shrink-0 px-6 py-3 border-t bg-gray-50">
            <Button
              onClick={handleImport}
              disabled={selectedCount === 0}
              className="w-full"
            >
              Import {selectedCount} {selectedCount === 1 ? 'Item' : 'Items'}
            </Button>
          </div>
        </>
      )}
    </div>
  );
};

// Page Links Import Component
const PageLinksImport: React.FC<{ onImport: (items: BulkImportItem[]) => void }> = ({ onImport }) => {
  const [links, setLinks] = useState<BulkImportItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleExtractLinks = async () => {
    setLoading(true);
    setError(null);

    try {
      const extractedLinks = await requestPageLinksExtraction();
      if (!mountedRef.current) return;
      setLinks(extractedLinks);
    } catch (err) {
      if (!mountedRef.current) return;
      setError((err as Error).message);
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  };

  const toggleLink = (id: string) => {
    setLinks(links.map(link =>
      link.id === id ? { ...link, selected: !link.selected } : link
    ));
  };

  const toggleAll = () => {
    const allSelected = links.every(l => l.selected);
    setLinks(links.map(link => ({ ...link, selected: !allSelected })));
  };

  const handleImport = () => {
    const selected = links.filter(l => l.selected);
    if (selected.length > 0) {
      onImport(selected);
    }
  };

  const selectedCount = links.filter(l => l.selected).length;

  return (
    <div className="flex flex-col h-full">
      <div className="flex-shrink-0 px-6 pt-4 pb-3">
        <p className="text-xs text-gray-600 mb-2">
          Extract all links from the current page and import them at once.
        </p>

        {links.length === 0 && (
          <Button onClick={handleExtractLinks} loading={loading} className="w-full">
            Extract Links from Current Page
          </Button>
        )}

        {error && (
          <div className="mt-2 p-2 bg-red-50 border border-red-200 rounded-lg flex items-start gap-2">
            <AlertCircle className="h-4 w-4 text-red-600 flex-shrink-0 mt-0.5" />
            <div className="text-xs text-red-700">{error}</div>
          </div>
        )}
      </div>

      {links.length > 0 && (
        <>
          <div className="flex-shrink-0 flex items-center justify-between px-6 py-2 border-t border-b bg-gray-50">
            <span className="text-xs text-gray-600">
              {links.length} links • {selectedCount} selected
            </span>
            <Button variant="ghost" size="sm" onClick={toggleAll}>
              {links.every(l => l.selected) ? 'Deselect All' : 'Select All'}
            </Button>
          </div>

          <div className="flex-1 overflow-y-auto">
            <div className="divide-y">
              {links.map(link => (
                <label
                  key={link.id}
                  className="flex items-center gap-3 px-6 py-2.5 hover:bg-gray-50 cursor-pointer"
                >
                  <input
                    type="checkbox"
                    checked={link.selected}
                    onChange={() => toggleLink(link.id)}
                    className="h-4 w-4 text-primary-600 rounded"
                  />
                  <LinkIcon className="h-4 w-4 text-blue-600 flex-shrink-0" />
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium truncate">{link.title}</div>
                    <div className="text-xs text-gray-500 truncate">{link.url}</div>
                  </div>
                  {link.type === 'YOUTUBE' && (
                    <Youtube className="h-4 w-4 text-red-600" />
                  )}
                </label>
              ))}
            </div>
          </div>

          <div className="flex-shrink-0 px-6 py-3 border-t bg-gray-50">
            <Button
              onClick={handleImport}
              disabled={selectedCount === 0}
              className="w-full"
            >
              Import {selectedCount} {selectedCount === 1 ? 'Link' : 'Links'}
            </Button>
          </div>
        </>
      )}
    </div>
  );
};
