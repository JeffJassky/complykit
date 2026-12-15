import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser } from 'playwright';
import { storefrontCookies, unlockStorefront } from '../src/collect/browser/evaluation/storefront.js';

const chromiumAvailable = (() => {
  try {
    return fs.existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();
const suite = chromiumAvailable || process.env.COMPLYKIT_BROWSER_CHANNEL ? describe : describe.skip;

/** A Shopify-like storefront: everything redirects to /password until the unlock cookie (as Shopify sets it today) is present. */
function storefront(password: string): http.Server {
  return http.createServer((req, res) => {
    const unlocked = /(?:^|;\s*)_shopify_essential=ok/.test(req.headers.cookie ?? '');
    if (req.url === '/password' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const form = new URLSearchParams(body);
        if (form.get('form_type') === 'storefront_password' && form.get('password') === password) {
          res.writeHead(302, { location: '/', 'set-cookie': '_shopify_essential=ok; Path=/; HttpOnly' });
        } else res.writeHead(302, { location: '/password' });
        res.end();
      });
      return;
    }
    if (req.url === '/password') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<form method="post" action="/password"><input name="password"></form>');
      return;
    }
    if (!unlocked) {
      res.writeHead(302, { location: '/password' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<title>Store</title><h1>Welcome</h1>');
  });
}

suite('storefront password', () => {
  let browser: Browser;
  let server: http.Server;
  let base: string;
  beforeAll(async () => {
    const channel = process.env.COMPLYKIT_BROWSER_CHANNEL || undefined;
    browser = await chromium.launch({ headless: true, ...(channel ? { channel } : {}) });
    server = storefront('s3cret');
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await browser?.close();
    await new Promise((r) => server?.close(r));
  });

  it('logs the visit into the store, not its password page', async () => {
    const context = await browser.newContext();
    try {
      await unlockStorefront(browser, context, `${base}/`, 's3cret');
      const page = await context.newPage();
      await page.goto(`${base}/`);
      expect(new URL(page.url()).pathname).toBe('/');
      expect(await page.title()).toBe('Store');
    } finally {
      await context.close();
    }
  });

  it('fails loudly on a wrong password', async () => {
    await expect(storefrontCookies(browser, `${base}/`, 'nope')).rejects.toThrow(/not accepted/);
  });
});
