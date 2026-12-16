import type { Browser, BrowserContext } from 'playwright';

/**
 * A password-protected Shopify storefront (pre-launch) sends every visitor to /password. With the
 * owner's storefront password the scanner logs in first, in a throwaway context that records nothing
 * (so the password never reaches a HAR or the evidence), and copies the session cookies Shopify sets
 * (storefront_digest on older stores, _shopify_essential now) into the visit's context. The visit then starts as a visitor who
 * already typed the password: every other cookie and request is the site's own.
 */
export async function storefrontCookies(browser: Browser, targetUrl: string, password: string, timeoutMs = 30000): Promise<Awaited<ReturnType<BrowserContext['cookies']>>> {
  const origin = new URL(targetUrl).origin;
  const tmp = await browser.newContext();
  try {
    const res = await tmp.request.post(`${origin}/password`, {
      form: { form_type: 'storefront_password', utf8: '✓', password },
      timeout: timeoutMs,
      maxRedirects: 5,
    });
    const landed = new URL(res.url());
    if (landed.pathname.replace(/\/+$/, '') === '/password') throw new Error('the storefront password was not accepted');
    // Shopify keeps the unlock in a session cookie (storefront_digest on older stores, _shopify_essential now):
    // check that the store's home page no longer sends this session to /password, whatever the cookie is called.
    const home = await tmp.request.get(`${origin}/`, { timeout: timeoutMs, maxRedirects: 5 });
    if (new URL(home.url()).pathname.replace(/\/+$/, '') === '/password') throw new Error('the storefront still asks for its password after logging in');
    return await tmp.cookies(origin);
  } finally {
    await tmp.close().catch(() => undefined);
  }
}

/** Log the visit's context into a password-protected storefront (see storefrontCookies). */
export async function unlockStorefront(browser: Browser, context: BrowserContext, targetUrl: string, password: string): Promise<void> {
  await context.addCookies(await storefrontCookies(browser, targetUrl, password));
}

/** A Shopify theme preview link (`?preview_theme_id=`): how an unpublished theme is scanned before it goes live. */
export function isShopifyThemePreview(targetUrl: string): boolean {
  try {
    return new URL(targetUrl).searchParams.has('preview_theme_id');
  } catch {
    return false;
  }
}

/** Shopify's preview bar: an iframe from this path, in a popover wrapper fixed over the page's bottom edge. */
export const SHOPIFY_PREVIEW_BAR_FRAME = 'https://cdn.shopify.com/shopifycloud/preview-bar/**';
export const SHOPIFY_PREVIEW_BAR_CSS = '#PBarNextFrameWrapper,#PBarNextFrame,#preview-bar-iframe{display:none!important}';

/**
 * A theme preview shows Shopify's preview bar, an admin overlay no visitor of the published theme sees.
 * It sits over the bottom of the page, where the cookie banner's buttons are, and takes their clicks
 * (an accept never reached the banner), and its sandboxed frame is storage the scan cannot read. The
 * visit drops it: its frame is never fetched and its wrapper is hidden. The preview itself is kept by
 * Shopify's session cookie, not by the bar.
 */
export async function hidePreviewBar(context: BrowserContext): Promise<void> {
  await context.route(SHOPIFY_PREVIEW_BAR_FRAME, (route) => route.abort('blockedbyclient').catch(() => undefined));
  await context.addInitScript((css: string) => {
    const apply = (): void => {
      const style = document.createElement('style');
      style.setAttribute('data-complykit', 'preview-bar');
      style.textContent = css;
      document.documentElement.appendChild(style);
    };
    if (window.top !== window) return;
    if (document.documentElement) apply();
    else document.addEventListener('DOMContentLoaded', apply);
  }, SHOPIFY_PREVIEW_BAR_CSS);
}
