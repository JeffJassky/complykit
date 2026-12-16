import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser } from 'playwright';
import { hidePreviewBar, isShopifyThemePreview } from '../src/collect/browser/evaluation/storefront.js';

const chromiumAvailable = (() => {
  try {
    return fs.existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();
const suite = chromiumAvailable || process.env.COMPLYKIT_BROWSER_CHANNEL ? describe : describe.skip;

describe('isShopifyThemePreview', () => {
  it('is a preview link only with preview_theme_id', () => {
    expect(isShopifyThemePreview('https://shop.example.com/?preview_theme_id=123')).toBe(true);
    expect(isShopifyThemePreview('https://shop.example.com/products/x?variant=1&preview_theme_id=1')).toBe(true);
    expect(isShopifyThemePreview('https://shop.example.com/')).toBe(false);
    expect(isShopifyThemePreview('not a url')).toBe(false);
  });
});

/** A storefront in theme preview: the banner's Accept sits at the bottom, under a fixed preview-bar wrapper (as Shopify draws it). */
const PAGE = `<!doctype html><title>Store</title>
<div id="banner" style="position:fixed;bottom:0;left:0;right:0;height:80px"><button id="accept" style="width:100%;height:80px" onclick="document.title='accepted'">Accept</button></div>
<div id="PBarNextFrameWrapper" style="position:fixed;bottom:0;left:0;right:0;height:120px;z-index:2147483647;background:#fff"><iframe id="PBarNextFrame" src="https://cdn.shopify.com/shopifycloud/preview-bar/index.html"></iframe></div>`;

suite('Shopify preview bar', () => {
  let browser: Browser;
  let server: http.Server;
  let base: string;
  beforeAll(async () => {
    const channel = process.env.COMPLYKIT_BROWSER_CHANNEL || undefined;
    browser = await chromium.launch({ headless: true, ...(channel ? { channel } : {}) });
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(PAGE);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((r) => server?.close(() => r()));
  });

  it('takes the banner click while shown', async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route('https://cdn.shopify.com/**', (r) => r.fulfill({ body: '' }));
    await page.goto(`${base}/?preview_theme_id=1`);
    await expect(page.click('#accept', { timeout: 1500 })).rejects.toThrow();
    await context.close();
  });

  it('is hidden and its frame not fetched, so the banner takes the click', async () => {
    const context = await browser.newContext();
    await hidePreviewBar(context);
    const fetched: string[] = [];
    context.on('request', (r) => fetched.push(r.url()));
    const page = await context.newPage();
    await page.goto(`${base}/?preview_theme_id=1`);
    await page.click('#accept', { timeout: 3000 });
    expect(await page.title()).toBe('accepted');
    expect(fetched.some((u) => u.includes('shopifycloud/preview-bar') && !u.startsWith('chrome'))).toBe(true); // requested, then aborted
    expect(await page.evaluate(() => getComputedStyle(document.getElementById('PBarNextFrameWrapper')!).display)).toBe('none');
    await context.close();
  });
});
