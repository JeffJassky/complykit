// GET /api/jobs/:id/report (plans/simple-report.md): the owner report page in
// one poll — the job (status, progress), the owner report the CLI writes
// (owner-report.json: live after every visit, final when done and after each
// re-render) and the site's to-do list with its status from the workspace.
//
// The to-do list is made without a button: when a consent scan finishes, the
// service generates the site's consent tool config + checklist from it and
// re-renders the report (rerender with `generate`), unless complykit's tool is
// deployed from the earlier list (its install task done or verified) —
// regenerating then could move the install hash under that tool. The rescan's
// report then still shows that list, with its status.

import fsp from 'node:fs/promises';
import path from 'node:path';
import { RUN_ID_RE, isFinal, type JobFiles } from './job-files.js';
import { firstScan, latestScan, newerScan, siteHistory } from './history.js';
import { scoreReport } from '../shared/score.js';
import type { CompanionCmp, JobDetail, JobReportResponse, OwnerReport, SiteWorkspace } from '../shared/api.js';
import { toSummary } from './store.js';
import { detectedBannerOf, storedConsentSettings } from './consent-settings.js';
import { checklistProgress, mergeTaskStatus, rehomeHostedUrl, storedTasks } from './remediation.js';
import { rerenderJob, rerenderRunning, type RerenderDeps } from './rerender.js';
import type { WorkspaceStore } from './workspace.js';

export const OWNER_REPORT_FILE = 'owner-report.json';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** consent-report.json beside the finished job's HTML report (older jobs have it too). */
async function jsonReportExists(job: JobDetail, files: JobFiles): Promise<boolean> {
  const runId = job.result?.consent?.runId;
  if (!runId || !RUN_ID_RE.test(runId) || !job.result?.consent?.reportUrl.endsWith('.html')) return false;
  return (await files.head(job, `consent/.comply/runs/${runId}/consent-report.json`)) !== null;
}

/**
 * Where the job's owner report is (a path relative to the job): beside its consent report once done; while
 * running, in its (only) run directory, the most recently written one.
 */
export async function ownerReportRel(job: JobDetail, files: JobFiles): Promise<string | undefined> {
  const runId = job.result?.consent?.runId;
  if (runId) return RUN_ID_RE.test(runId) ? `consent/.comply/runs/${runId}/${OWNER_REPORT_FILE}` : undefined;
  const runs = path.join(files.scratchDir(job.id), 'consent', '.comply', 'runs');
  let best: { rel: string; at: number } | undefined;
  try {
    for (const d of await fsp.readdir(runs)) {
      if (!RUN_ID_RE.test(d)) continue;
      try {
        const { mtimeMs } = await fsp.stat(path.join(runs, d, OWNER_REPORT_FILE));
        if (!best || mtimeMs > best.at) best = { rel: `consent/.comply/runs/${d}/${OWNER_REPORT_FILE}`, at: mtimeMs };
      } catch {
        /* not written yet */
      }
    }
  } catch {
    /* no scratch run directory (a finished job's files are in blobs) */
  }
  if (best || files.local || !isFinal(job)) return best?.rel;
  // A finished job without a run id (failed after writing a live report): published, so look in blobs.
  const prefix = `jobs/${job.id}/consent/.comply/runs/`;
  for await (const b of files.blobs.list(prefix)) {
    if (!b.key.endsWith(`/${OWNER_REPORT_FILE}`)) continue;
    const at = Date.parse(b.modified);
    if (!RUN_ID_RE.test(b.key.slice(prefix.length).split('/')[0])) continue;
    if (!best || at > best.at) best = { rel: b.key.slice(`jobs/${job.id}/`.length), at };
  }
  return best?.rel;
}

function toOwnerReport(raw: unknown): OwnerReport | null {
  if (!isObj(raw) || raw.version !== 1 || !isObj(raw.matrix) || !Array.isArray(raw.matrix.columns) || !Array.isArray(raw.matrix.tools) || !isObj(raw.scan) || !isObj(raw.banner)) return null;
  return { ...(raw as unknown as OwnerReport), decisions: Array.isArray(raw.decisions) ? (raw.decisions as OwnerReport['decisions']) : [] };
}

/** Parsed owner reports of finished jobs, by blob etag (a 2-second poll must not refetch and reparse 9 MB). Newest use last. */
const parsed = new Map<string, { etag: string; report: OwnerReport | null }>();
const PARSED_MAX = 6;

/** The owner report, when it is there and has the shape the page reads (else null: the page waits for the next one). */
export async function readOwnerReport(job: JobDetail, files: JobFiles, rel: string | undefined): Promise<OwnerReport | null> {
  if (!rel) return null;
  try {
    const stable = isFinal(job);
    const info = stable ? await files.head(job, rel) : null;
    if (stable && !info) return null;
    const cacheKey = `${job.id}/${rel}`;
    const hit = info && parsed.get(cacheKey);
    if (info && hit && hit.etag === info.etag) {
      parsed.delete(cacheKey);
      parsed.set(cacheKey, hit);
      return hit.report;
    }
    const buf = await files.get(job, rel);
    if (!buf) return null;
    const report = toOwnerReport(JSON.parse(buf.toString('utf8')));
    if (info) {
      parsed.set(cacheKey, { etag: info.etag, report });
      while (parsed.size > PARSED_MAX) parsed.delete(parsed.keys().next().value as string);
    }
    return report;
  } catch {
    return null; // not written yet, or a reader caught a writer (the CLI renames into place, so rarely)
  }
}

/**
 * Should the finished scan `runId` (re)make the site's checklist? The newest scan
 * is what the site does now, so yes, unless complykit's consent tool is deployed
 * from the stored config (its install task done or verified): regenerating then
 * could move the install hash under that deployed tool. Work on other tasks does
 * not hold the list back; their status carries over by task id. (2026-10-10: a
 * failed check on a since-dropped task kept a clean site's nine stale to-dos.)
 */
export function shouldGenerate(ws: SiteWorkspace, runId: string, jobUrl?: string): boolean {
  // A Shopify theme preview (`?preview_theme_id=`) scans an unpublished theme on the live domain. Its
  // config must not replace one made from the published site, which visitors are served right now
  // (2026-12-16: a draft-theme scan dropped Walrus's Klaviyo and Gorgias rules from the live config).
  if (jobUrl && isShopifyThemePreview(jobUrl) && ws.config && ws.config.runId !== runId) {
    const from = ws.runs.find((r) => r.id === ws.config?.runId)?.url;
    if (!from || !isShopifyThemePreview(from)) return false;
  }
  const tasks = mergeTaskStatus(storedTasks(ws), ws);
  if (!tasks.length) return true;
  if (ws.config?.runId === runId) return true;
  return !tasks.some((t) => t.kind === 'install' && (t.status === 'verified' || t.status === 'done-unverified'));
}

/** A Shopify theme preview link: the scan saw an unpublished theme, not what the site's visitors get. */
export function isShopifyThemePreview(url: string): boolean {
  try {
    return new URL(url).searchParams.has('preview_theme_id');
  } catch {
    return false;
  }
}

type AutoState ={ status: 'preparing' } | { status: 'error'; error: string };

/** Makes the to-do list when a consent scan finishes (config + checklist + re-rendered report). */
export class ChecklistMaker {
  private readonly states = new Map<string, AutoState>();
  private readonly pending = new Set<Promise<unknown>>();

  constructor(private readonly deps: RerenderDeps) {}

  state(jobId: string): AutoState | undefined {
    return this.states.get(jobId);
  }

  /** Fire and forget; `settled()` waits for every one in flight (shutdown, tests). */
  afterScan(job: JobDetail): void {
    const runId = job.result?.consent?.runId;
    if (job.status !== 'done' || !job.checks.includes('consent') || !runId) return;
    this.states.set(job.id, { status: 'preparing' });
    const p = (async () => {
      const ws = await this.deps.workspaces.get(this.deps.workspaces.domain(new URL(job.url).hostname));
      await rerenderJob(job, { generate: shouldGenerate(ws, runId, job.url), by: 'complykit' }, this.deps);
    })()
      .then(() => this.states.delete(job.id))
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[report] to-do list for job ${job.id}: ${message}`);
        this.states.set(job.id, { status: 'error', error: message });
      });
    this.pending.add(p);
    void p.finally(() => this.pending.delete(p));
  }

  async settled(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }
}

// --- Classifications reach the report (plans/report-truth.md C2) -----------------
// The server owns the re-render: a `class:` write re-renders the newest scan's
// report, and a report older than the newest `class:` entry (written from another
// tab, a failed earlier try, a restart) is re-rendered when someone reads it.

/** The newest `class:` entry stamp of the workspace (a cleared one counts: the report changes too). */
export function newestClassAt(ws: SiteWorkspace): string | undefined {
  let best: string | undefined;
  for (const [k, e] of Object.entries(ws.entries)) {
    if (!k.startsWith('class:') || Number.isNaN(Date.parse(e.at))) continue;
    if (best === undefined || Date.parse(e.at) > Date.parse(best)) best = e.at;
  }
  return best;
}

/** Re-renders that failed, by "<jobId>|<class stamp>": not retried for that stamp (a later classification is a new stamp). */
const failedClassRerenders = new Map<string, string>();
const FAILED_MAX = 200;
const failKey = (jobId: string, stamp: string): string => `${jobId}|${stamp}`;
/** When the last successful re-render for "<jobId>|<stamp>" started: a stamp in the future (clock skew) is satisfied by a report made after that. */
const renderedAt = new Map<string, number>();
/** Re-renders started by a classification, for shutdown and tests. */
const classPending = new Set<Promise<unknown>>();
/**
 * Jobs whose re-render loop is active. `again` is set by a classification written while the loop runs
 * (at most one re-render is queued per job); the loop re-checks before it ends, so no write is lost.
 */
const classLoops = new Map<string, { again: boolean }>();

/** Wait for every classification re-render in flight. */
export async function classRerendersSettled(): Promise<void> {
  while (classPending.size) await Promise.allSettled([...classPending]);
}

/** A classification re-render is running or queued (the process must stay up for it). */
export function classRerendersPending(): boolean {
  return classPending.size > 0 || classLoops.size > 0;
}

function remember<V>(map: Map<string, V>, key: string, value: V): void {
  map.set(key, value);
  while (map.size > FAILED_MAX) map.delete(map.keys().next().value as string);
}

/** The class stamp as the staleness test reads it: never later than the server's clock (or when the last re-render for it began). */
function effectiveStampMs(jobId: string, stamp: string, now = Date.now()): number {
  return Math.min(Date.parse(stamp), renderedAt.get(failKey(jobId, stamp)) ?? now);
}

/**
 * Re-render the job's report for its workspace's newest classification, until the report has caught up.
 * Fire and forget. Already running: nothing starts (a classification write, `fromWrite`, queues one more pass
 * instead); the stamp already failed: nothing starts.
 */
function startClassRerender(job: JobDetail, deps: RerenderDeps, fromWrite: boolean): void {
  const running = classLoops.get(job.id);
  if (running) {
    if (fromWrite) running.again = true;
    return;
  }
  const state = { again: false };
  classLoops.set(job.id, state);
  const domain = deps.workspaces.domain(new URL(job.url).hostname);
  const p = (async () => {
    try {
      for (let pass = 0; pass < 20; pass++) {
        state.again = false;
        const stamp = newestClassAt(await deps.workspaces.get(domain));
        if (!stamp || failedClassRerenders.has(failKey(job.id, stamp))) return;
        const started = Date.now();
        try {
          await rerenderJob(job, { by: 'complykit' }, deps);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`[report] re-render of job ${job.id} for classifications: ${message}`);
          remember(failedClassRerenders, failKey(job.id, stamp), message);
          if (state.again) continue; // a newer classification came in meanwhile: that is a new stamp
          return;
        }
        remember(renderedAt, failKey(job.id, stamp), started);
        // Did the report catch up? A classification written meanwhile (newer stamp, or a queued pass) goes round again.
        const after = newestClassAt(await deps.workspaces.get(domain));
        const newer = !!after && after !== stamp && Date.parse(after) > Date.parse(stamp);
        if (newer || state.again) continue;
        const report = await readOwnerReport(job, deps.files, await ownerReportRel(job, deps.files));
        if (state.again) continue; // no await from here to the end of the loop: a write is either seen here or starts its own
        if (report && Date.parse(report.generatedAt) < effectiveStampMs(job.id, stamp)) {
          remember(failedClassRerenders, failKey(job.id, stamp), 'the report was re-rendered but does not include your latest classification');
        }
        return;
      }
    } finally {
      classLoops.delete(job.id);
    }
  })()
    .catch((err: unknown) => console.error(`[report] re-render of job ${job.id} for classifications: ${err instanceof Error ? err.message : String(err)}`))
    .finally(() => classPending.delete(p));
  classPending.add(p);
}

/** A workspace write that touched `class:` entries: re-render the site's newest finished scan (queued behind one already running). */
export async function afterClassWrite(domain: string, jobs: JobDetail[], deps: RerenderDeps): Promise<void> {
  const job = latestScan(domain, jobs, (h) => deps.workspaces.domain(h));
  if (!job) return;
  startClassRerender(job, deps, true);
}

/** First-scan scores by job id, kept while the owner report is unchanged (a re-render with new classifications rewrites it). */
const baselineCache = new Map<string, { etag: string; score: number | undefined }>();

async function baselineScore(job: JobDetail, files: JobFiles): Promise<number | undefined> {
  const rel = await ownerReportRel(job, files);
  if (!rel) return undefined;
  const info = await files.head(job, rel);
  if (!info) return undefined;
  const hit = baselineCache.get(job.id);
  if (hit && hit.etag === info.etag) return hit.score;
  const score = scoreReport(await readOwnerReport(job, files, rel)).score;
  baselineCache.set(job.id, { etag: info.etag, score });
  return score;
}

export async function jobReport(job: JobDetail, deps: { files: JobFiles; workspaces: WorkspaceStore; maker?: ChecklistMaker; jobs?: JobDetail[]; publicOrigin?: string; rerender?: RerenderDeps }): Promise<JobReportResponse> {
  const consent = job.checks.includes('consent');
  const domain = deps.workspaces.domain(new URL(job.url).hostname);
  const report = consent ? await readOwnerReport(job, deps.files, await ownerReportRel(job, deps.files)) : null;
  // Per-law live reports (collectors'), only while the job is not done: a finished job's live files are gone and its final report covers every location.
  const laws =
    job.metrics.laws?.length
      ? await Promise.all(
          job.metrics.laws.map(async (progress) => ({
            id: progress.id,
            progress,
            report: job.status === 'done' ? null : await readOwnerReport(job, deps.files, `consent/live/${progress.id}.json`),
          })),
        )
      : undefined;
  const ws = await deps.workspaces.get(domain);
  const refusals = new Map<string, string>();
  for (const t of report?.matrix.tools ?? []) if (t.answer?.applied === false) refusals.set(t.classKey, t.answer.reason ?? 'complykit treats it as needing consent');
  // A decided classification complykit did not apply (the tool behaves like a tracker): the task says so.
  const tasks = mergeTaskStatus(storedTasks(ws, deps.publicOrigin), ws)
    .map((t) => {
      if (!t.classKey || !refusals.has(t.classKey)) return t;
      const v = ws.entries[t.classKey]?.value;
      const category = isObj(v) && typeof v.category === 'string' ? v.category : undefined;
      return { ...t, refused: refusals.get(t.classKey), ...(category ? { answered: category } : {}) };
    })
    .sort((a, b) => a.order - b.order);
  const runId = job.result?.consent?.runId;

  // A report older than the newest classification is stale: update it now (once per stamp).
  let updateError: string | undefined;
  if (consent && job.status === 'done' && runId && report && deps.rerender) {
    const stamp = newestClassAt(ws);
    const made = Date.parse(report.generatedAt);
    if (stamp && !Number.isNaN(made) && made < effectiveStampMs(job.id, stamp)) {
      updateError = failedClassRerenders.get(failKey(job.id, stamp));
      if (updateError === undefined) startClassRerender(job, deps.rerender, false);
    }
  }
  const auto = deps.maker?.state(job.id);

  let state: JobReportResponse['todo']['state'];
  if (!consent) state = 'none';
  else if (job.status === 'queued' || job.status === 'running') state = 'waiting';
  else if (job.status !== 'done') state = 'none';
  else if (auto?.status === 'preparing') state = 'preparing';
  else if (tasks.length) state = 'ready';
  else if (auto?.status === 'error') state = 'error';
  else state = 'none';

  const ready = state === 'ready';
  const storedValue = ws.config?.value as { hostedScriptUrl?: unknown } | null | undefined;
  const hostedScriptUrl = typeof storedValue?.hostedScriptUrl === 'string' ? (deps.publicOrigin ? rehomeHostedUrl(storedValue.hostedScriptUrl, deps.publicOrigin) : storedValue.hostedScriptUrl) : undefined;
  const jobs = deps.jobs ?? [job];
  const domainOf = (host: string) => deps.workspaces.domain(host);
  const newer = newerScan(job, jobs, domainOf);
  const first = consent ? firstScan(job, jobs, domainOf) : undefined;
  const firstScore = first && first.id !== job.id ? await baselineScore(first, deps.files) : undefined;
  const progress = ready ? checklistProgress(ws) : undefined;
  return {
    job: toSummary(job),
    domain,
    report,
    ...(laws ? { laws } : {}),
    todo: {
      state,
      tasks: ready ? tasks : [],
      ...(progress ? { progress } : {}),
      ...(state === 'error' && auto?.status === 'error' ? { error: auto.error } : {}),
      ...(ready && ws.config?.at ? { configAt: ws.config.at } : {}),
      ...(ready && ws.config?.runId ? { runId: ws.config.runId, fromThisRun: ws.config.runId === runId } : {}),
    },
    updating: rerenderRunning(job.id) || classLoops.has(job.id),
    ...(updateError !== undefined ? { updateError } : {}),
    ...(job.result?.consent?.reportUrl ? { technicalReportUrl: job.result.consent.reportUrl } : {}),
    ...(job.result?.accessibility?.reportUrl ? { accessibilityReportUrl: job.result.accessibility.reportUrl } : {}),
    ...((await jsonReportExists(job, deps.files)) && job.result?.consent ? { jsonReportUrl: job.result.consent.reportUrl.replace(/\.html$/, '.json') } : {}),
    ...(job.result?.downloadUrl ? { downloadUrl: job.result.downloadUrl } : {}),
    ...(ready && hostedScriptUrl ? { hostedScriptUrl } : {}),
    ...(ready ? { consentSettings: consentSettingsView(ws) } : {}),
    history: siteHistory(domain, jobs, ws, domainOf, job.id),
    ...(newer ? { newerScan: { jobId: newer.id, at: newer.createdAt } } : {}),
    ...(first ? { firstScan: { jobId: first.id, at: first.createdAt, ...(first.id === job.id ? { current: true as const } : {}), ...(firstScore !== undefined ? { score: firstScore } : {}) } } : {}),
  };
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What the install task's form needs: the settings, the banner the scan saw, and the site's own category ids and defaults. */
function consentSettingsView(ws: SiteWorkspace): NonNullable<JobReportResponse['consentSettings']> {
  const v = ws.config?.value;
  const cfg = isRec(v) && isRec(v.config) ? v.config : {};
  const detected = isRec(v) && typeof v.detectedCmp === 'string' ? (v.detectedCmp as CompanionCmp) : undefined;
  const banner = detectedBannerOf(v);
  const categoryIds = Array.isArray(cfg.categories) ? cfg.categories.filter((c): c is { id: string } => isRec(c) && typeof c.id === 'string').map((c) => c.id) : [];
  return {
    settings: storedConsentSettings(ws) ?? { mode: 'full' },
    ...(detected ? { detectedCmp: detected } : {}),
    ...(banner ? { detectedBanner: banner } : {}),
    categoryIds,
    defaults: { ...(typeof cfg.layout === 'string' ? { layout: cfg.layout } : {}), ...(typeof cfg.blockPage === 'boolean' ? { blockPage: cfg.blockPage } : {}), ...(typeof cfg.privacyPolicyUrl === 'string' ? { privacyPolicyUrl: cfg.privacyPolicyUrl } : {}) },
  };
}
