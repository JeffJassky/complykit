import { describe, it, expect } from 'vitest';
import { buildKnowledgeBase, lookupEntry, lookupStore } from '../src/registry/kb/index.js';

// Fuchs Audio (Shopify, 2026-12-16): Shopify's own asset host and its Forms app showed up as
// "unclassified", and Clarity's sessionStorage _cltk survived a withdrawal.
const kb = buildKnowledgeBase();

describe('KB: Shopify first-party hosts', () => {
  it('shopifycdn.com asset hosts are Shopify CDN', () => {
    expect(lookupEntry(kb, 'shopify-assets.shopifycdn.com', '/shopifycloud/arrive-server/pay/vite-pay/assets/client.js')?.id).toBe('shopify.cdn');
    expect(lookupEntry(kb, 'sandbox.shopifycdn.com')?.id).toBe('shopify.cdn');
    expect(lookupEntry(kb, 'cdn.shopifycdn.net')?.id).toBe('shopify.cdn');
  });

  it('forms.shopifyapps.com is Shopify Forms (functional), and its counters are its stores', () => {
    const e = lookupEntry(kb, 'forms.shopifyapps.com', '/api/v2/form_instances');
    expect(e?.id).toBe('shopify.forms');
    expect(e?.categories).toEqual(['functional']);
    expect(lookupStore(kb, 'local', 'forms_visit_count')?.id).toBe('shopify.forms');
  });

  it('other shopifyapps.com subdomains stay unrecognized', () => {
    expect(lookupEntry(kb, 'unknown-app.shopifyapps.com')).toBeUndefined();
  });
});

describe('KB: Microsoft Clarity stores', () => {
  it('_cltk in sessionStorage belongs to Clarity, so a withdrawal clears it', () => {
    expect(lookupStore(kb, 'session', '_cltk')?.id).toBe('microsoft.clarity');
    expect(lookupStore(kb, 'cookie', '_clck')?.id).toBe('microsoft.clarity');
  });
});
