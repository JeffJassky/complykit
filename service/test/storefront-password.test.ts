import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import type { CreateBatchResponse } from '../src/shared/api.js';
import { startService, stopAll, waitForStatus } from './helpers.js';

afterEach(stopAll);

describe('storefront password', () => {
  it('reaches the scan in its environment only, never the job, its log or the API', async () => {
    const s = await startService();
    const res = await request(s.app).post('/api/batches').send({ urls: 'site.example.com', quick: true, storefrontPassword: 'pre-launch-42' }).expect(201);
    const id = (res.body as CreateBatchResponse).jobs[0].id;
    await waitForStatus(s, id, ['done']);
    const env = JSON.parse(fs.readFileSync(path.join(s.store.jobDir(id), 'consent', 'env.json'), 'utf8')) as Record<string, string | null>;
    expect(env.COMPLYKIT_STOREFRONT_PASSWORD).toBe('pre-launch-42');
    const job = await request(s.app).get(`/api/jobs/${id}`).expect(200);
    expect(JSON.stringify(job.body)).not.toContain('pre-launch-42');
    expect(JSON.stringify(res.body)).not.toContain('pre-launch-42');
  });

  it('is not passed to a scan that did not ask for it', async () => {
    const s = await startService();
    const res = await request(s.app).post('/api/batches').send({ urls: 'site.example.com', quick: true }).expect(201);
    const id = (res.body as CreateBatchResponse).jobs[0].id;
    await waitForStatus(s, id, ['done']);
    const env = JSON.parse(fs.readFileSync(path.join(s.store.jobDir(id), 'consent', 'env.json'), 'utf8')) as Record<string, string | null>;
    expect(env.COMPLYKIT_STOREFRONT_PASSWORD).toBeNull();
  });

  it('rejects a password that is not a non-empty string', async () => {
    const s = await startService();
    await request(s.app).post('/api/batches').send({ urls: 'site.example.com', storefrontPassword: '' }).expect(400);
    await request(s.app).post('/api/batches').send({ urls: 'site.example.com', storefrontPassword: 42 }).expect(400);
  });
});
