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
