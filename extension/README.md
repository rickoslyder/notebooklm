# NotebookLM Web Importer

A Chrome extension that lets you save web pages, text, and YouTube videos directly to your NotebookLM notebooks using the reverse-engineered NotebookLM API.

## ✨ Features

- 📚 **Add current page** - Save any webpage to NotebookLM
- ✍️ **Add custom text** - Create notes directly from the extension
- 🎥 **Add YouTube videos** - Import video transcripts
- 🔗 **Context menu** - Right-click to add selected text or links
- 📂 **Manage notebooks** - List, create, and select notebooks

## 🚀 Installation

### Step 1: Load in Chrome

1. Download or clone this repository
2. Open Chrome and go to `chrome://extensions/`
3. Enable "Developer mode" (toggle in top right)
4. Click "Load unpacked"
5. Select the `notebooklm-extension` folder

### Step 2: First Use

**IMPORTANT:** Before using the extension:

1. Open https://notebooklm.google.com in a tab
2. Make sure you're logged in
3. Now you can use the extension!

The extension needs an open NotebookLM tab to extract your session tokens. Keep a NotebookLM tab open while using the extension.

## 📖 How to Use

### Quick Add (Popup)

1. Click the extension icon
2. Select a notebook from the dropdown
3. Click "Add Current Page"
4. The page will be added to your notebook!

### Custom Add

1. Click the extension icon
2. Go to the "Custom" tab
3. Choose source type (URL/Text/YouTube)
4. Enter your content
5. Click "Add to Notebook"

### Context Menu

1. Right-click on any page
2. Select "Add to NotebookLM"
3. The page will be added to your first notebook

## 🔧 How It Works

This extension reverse-engineers NotebookLM's internal BatchExecute RPC API:

- **Base URL**: `/_/LabsTailwindUi/data/batchexecute`
- **RPC Operations**:
  - `CCqFvf` - Create notebook
  - `wXbhsf` - List notebooks
  - `izAoDd` - Add source (URL/Text/YouTube)
  - `gArtLc` - List sources

The extension extracts your session parameters from the NotebookLM page and uses them to make authenticated API calls.

## 🛠️ Development

### File Structure

```
notebooklm-extension/
├── manifest.json           # Extension manifest
├── popup.html             # Popup UI
├── popup.js               # Popup logic
├── src/
│   ├── api.js            # NotebookLM API client
│   └── background.js     # Background service worker
└── icons/                # Extension icons
```

### API Client (`src/api.js`)

The core API client that handles:
- Session parameter extraction
- BatchExecute RPC requests
- Response parsing
- CRUD operations on notebooks/sources

### Debugging

1. Open `chrome://extensions/`
2. Click "Inspect views: service worker" (for background)
3. Or right-click popup → "Inspect" (for popup)

## 📝 API Reference

### List Notebooks

```javascript
const client = new NotebookLMClient();
const notebooks = await client.listNotebooks();
// Returns: [{ id, title, emoji }, ...]
```

### Create Notebook

```javascript
const notebook = await client.createNotebook('My Notebook');
// Returns: { id, title }
```

### Add Source

```javascript
// URL
await client.addSource(notebookId, {
  type: 'URL',
  url: 'https://example.com'
});

// Text
await client.addSource(notebookId, {
  type: 'TEXT',
  title: 'My Note',
  content: 'Note content here...'
});

// YouTube
await client.addSource(notebookId, {
  type: 'YOUTUBE',
  url: 'https://youtube.com/watch?v=...'
});
```

## ⚠️ Limitations

- **Requires open NotebookLM tab**: The extension needs a NotebookLM tab to extract session tokens
- **Session expires**: If your NotebookLM session expires, refresh the NotebookLM page
- **Unofficial API**: This uses reverse-engineered endpoints that could change

## 🤝 Contributing

Contributions welcome! This is a reverse-engineered implementation, so there's lots to explore:

- More source types (Google Docs, PDFs, etc.)
- Audio overview generation
- Better notebook selection UI
- Offline queue for failed requests

## 📄 License

MIT License - feel free to use and modify!

## 🙏 Acknowledgments

Built by reverse-engineering the NotebookLM BatchExecute RPC system. Thanks to Google for creating NotebookLM!

---

**Disclaimer**: This is an unofficial extension and is not affiliated with Google or NotebookLM. Use at your own risk.
