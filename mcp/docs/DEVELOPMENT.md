# Development Guide

This guide documents patterns and best practices for developing and testing NotebookLM MCP features.

## Testing Without Restarts

The MCP server keeps a persistent Chrome browser session. To test changes without restarting the MCP server (and losing your session), use test scripts that **copy** the authenticated Chrome profile.

### Profile Copy Pattern

```typescript
import { chromium } from 'patchright';  // NOT playwright!
import { execSync } from 'child_process';
import { existsSync, rmSync } from 'fs';

import os from 'os';
import path from 'path';

const CHROME_PROFILE = path.join(os.homedir(), '.local', 'share', 'notebooklm-mcp', 'chrome_profile');
const TEST_PROFILE = '/tmp/notebooklm-test-profile';

function copyProfile() {
  console.log('Copying Chrome profile for testing...');
  if (existsSync(TEST_PROFILE)) {
    rmSync(TEST_PROFILE, { recursive: true });
  }
  execSync(`cp -r "${CHROME_PROFILE}" "${TEST_PROFILE}"`);

  // Remove lock files that prevent concurrent browser usage
  execSync(`rm -f "${TEST_PROFILE}/Default/Cookies-journal" \
    "${TEST_PROFILE}/SingletonLock" \
    "${TEST_PROFILE}/SingletonCookie" \
    "${TEST_PROFILE}/SingletonSocket" 2>/dev/null || true`);

  console.log('Profile copied to', TEST_PROFILE);
}
```

### Browser Launch Pattern

**Critical**: Use `channel: 'chrome'` to use system Chrome (same as MCP), not bundled Chromium:

```typescript
const browser = await chromium.launchPersistentContext(TEST_PROFILE, {
  headless: false,  // Set true for CI
  channel: 'chrome' as const,  // Use system Chrome!
  args: [
    '--no-sandbox',
    '--disable-blink-features=AutomationControlled',
    '--disable-dev-shm-usage'
  ],
});

const page = browser.pages()[0] || await browser.newPage();
```

### Running Test Scripts

```bash
# With display (headful)
npx tsx test-script.ts

# Headless (CI/server)
DISPLAY=:99 npx tsx test-script.ts
```

## UI Automation Patterns

NotebookLM uses Angular Material components that require special handling.

### Material Chip Click Pattern

Standard Playwright selectors often fail on Material chips because inner elements intercept clicks. Use JavaScript-based clicking with TreeWalker:

```typescript
async function clickMaterialChip(page: Page, chipText: string) {
  const result = await page.evaluate((text) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while (node = walker.nextNode()) {
      if (node.textContent?.trim() === text) {
        let element = node.parentElement;
        // Walk up to find clickable chip element
        for (let i = 0; i < 10 && element; i++) {
          const role = element.getAttribute('role');
          const tagName = element.tagName.toLowerCase();

          // Check for Material chip classes
          if (role === 'button' || role === 'option' ||
              tagName === 'button' || tagName === 'mat-chip' ||
              element.classList.contains('mat-mdc-chip') ||
              element.classList.contains('mdc-evolution-chip')) {
            (element as HTMLElement).click();
            return { success: true, clicked: `${tagName}.${element.className}` };
          }
          element = element.parentElement;
        }

        // Fallback: click grandparent
        const parent = node.parentElement?.parentElement?.parentElement;
        if (parent) {
          (parent as HTMLElement).click();
          return { success: true, clicked: `fallback: ${parent.tagName}` };
        }
      }
    }
    return { success: false, error: `${text} element not found` };
  }, chipText);

  if (!result.success) {
    throw new Error(`Failed to click chip "${chipText}": ${result.error}`);
  }
  return result;
}
```

### Wait for Button Enabled Pattern

NotebookLM validates input (URLs, content) before enabling action buttons. Don't click immediately:

```typescript
async function waitForButtonEnabled(page: Page, selector: string, timeoutMs = 15000) {
  const button = page.locator(selector).first();
  const maxAttempts = timeoutMs / 500;

  for (let i = 0; i < maxAttempts; i++) {
    const isDisabled = await button.getAttribute('disabled');
    if (isDisabled === null) {
      return true;  // Button is enabled
    }
    await page.waitForTimeout(500);
  }

  throw new Error(`Button "${selector}" remained disabled after ${timeoutMs}ms`);
}

// Usage
await waitForButtonEnabled(page, 'button:has-text("Insert")');
await page.locator('button:has-text("Insert")').first().click();
```

### URL Input: Textarea vs Input

The "Website" source dialog uses a **textarea** (for multiple URLs), not an input field:

```typescript
const urlInputSelectors = [
  'textarea[placeholder*="URL"]',
  'textarea[placeholder*="url"]',
  'textarea',  // Try textarea first for Website dialog
  'input[type="url"]',
  'input[type="text"]',
  'input[placeholder*="URL"]',
  'input',
];

for (const selector of urlInputSelectors) {
  const input = page.locator(selector).first();
  if (await input.isVisible({ timeout: 1000 }).catch(() => false)) {
    await input.fill(url);
    break;
  }
}
```

## Common Issues

### "Cannot find package 'playwright'"

NotebookLM MCP uses **patchright** (anti-detection fork), not standard playwright:

```typescript
// Wrong
import { chromium } from 'playwright';

// Correct
import { chromium } from 'patchright';
```

### "Target page, context or browser has been closed"

This usually means the browser crashed due to profile conflicts. Solutions:
1. Use `channel: 'chrome'` to use system Chrome
2. Copy profile before testing (don't use MCP's active profile)
3. Remove lock files after copying

### "locator.click: Timeout exceeded... intercepts pointer events"

Material UI elements have nested structure. Use the JavaScript click pattern above instead of:

```typescript
// This fails on Material chips
await page.click('text=YouTube');

// Use JavaScript click instead (see Material Chip pattern above)
```

### Insert Button Stays Disabled

NotebookLM validates content before enabling Insert:
- **URL sources**: Must be reachable and have extractable content
- **YouTube**: Video must exist and have transcript
- **TEXT**: Content must not be empty

Use the wait-for-enabled pattern and handle validation failures.

## Test Files

- `test-add-source.ts` - Quick YouTube source test
- `test-all-features.ts` - Comprehensive test suite

## Debugging Tips

1. **Screenshots**: Add `await page.screenshot({ path: '/tmp/debug.png' })` liberally
2. **Visible browser**: Set `headless: false` to watch what's happening
3. **Console logs**: Check browser console with `page.on('console', msg => console.log(msg.text()))`
4. **Network**: Monitor API calls with `page.on('request', req => console.log(req.url()))`

## Build and Test Workflow

```bash
# Build TypeScript
npm run build

# Run specific test
npx tsx test-add-source.ts

# Run comprehensive tests
npx tsx test-all-features.ts

# Watch mode during development
npm run build -- --watch
```
