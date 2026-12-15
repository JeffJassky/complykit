#!/usr/bin/env node
// A stand-in for complykit's dist/cli.js. Speaks the same argv and writes the
// same files/events as the real CLI, fast. Behaviour is chosen by the target
// URL's hostname so one service instance can exercise every path:
//   fail.*        consent exits 1 with stderr (no `done`)
//   error.*       consent writes an `error` event and exits 2
//   slow.*        300ms between events (for cancel / concurrency tests)
//   unverified.*  location unverified, no scenarios
//   hold.*        collect-only waits ~500 ms before its first visit and ~1500 ms after
//                 its last (a test can see a law mid-scan); other modes ignore it
//   anything else 30ms between events (FAKE_CLI_DELAY overrides)
// consent also writes env.json (the KB dir it was given) into its cwd, and the
// owner report (owner-report.json in the run dir) after every visit (stage
// live, with a `live` event) and once more at the end (final), like the real
// CLI. widget.* hosts also find an unclassified tool (classKey class:fake-widget):
// its row needs a decision until the workspace classifies it, and
// consent-config then lists a 'classify' task first.
// --runs N (N > 1) adds the real CLI's repeat events: the location plans `runs`,
// each tested scenario gets scenario-start/-done with `run: 2..N`, and a
// not-applicable one a skipped-repeat scenario-done per run.
//
// `kb <sub>` keeps a tiny JSON store at <--dir>/fake-kb.json, seeded on first
// use, and appends every invocation's argv to <--dir>/calls.ndjson so tests
// can see exactly what the service passed. Exit 2 + stderr = user error, like
// the real CLI. `research` waits FAKE_KB_RESEARCH_MS (default 50).

import fs from 'node:fs';
import path from 'node:path';

const [cmd, ...rest] = process.argv.slice(2);
const opts = {};
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith('--')) {
    const key = rest[i].slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith('--')) opts[key] = true;
    else opts[key] = rest[++i];
  }
}
const host = opts.url ? new URL(opts.url).hostname : '';
const delay = host.startsWith('slow.') ? 300 : Number(process.env.FAKE_CLI_DELAY ?? 30);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const runId = new Date().toISOString().replace(/:/g, '-');
const cwd = opts.cwd ?? process.cwd();

function emit(ev) {
  if (!opts.events) return;
  fs.appendFileSync(opts.events, JSON.stringify({ at: new Date().toISOString(), ...ev }) + '\n');
}

// --- the owner report (plans/simple-report.md), fake ---------------------------
const SCENARIOS = ['do-nothing', 'reject', 'gpc'];
const LABEL = { 'do-nothing': 'Before a choice', reject: 'After rejection', gpc: 'Privacy signal (GPC)' };
const decided = (v) => !!v && typeof v === 'object' && v.categoryChosen !== false && [v.category, ...(v.categories ?? [])].some((c) => typeof c === 'string' && c && c !== 'other' && c !== 'unknown');

/** done: finished scenario names; current: the one running; widget: the host finds the unknown widget. */
function ownerReport({ stage, url, done, current, widget, ws }) {
  const u = new URL(url);
  const columns = SCENARIOS.map((sc, i) => ({
    id: `local:${sc}`, location: 'local', scenario: sc, label: LABEL[sc],
    ...(stage === 'final' || done.includes(sc) ? (i === 1 ? { state: 'not-checked', note: 'There was no consent banner, so this choice couldn’t be made.' } : { state: 'done' }) : { state: current === sc ? 'running' : 'pending' }),
  }));
  // Part 2 D1: a done cell carries the comparison facts the browser judges with (opt-in rules; the tool was active).
  const facts = (i) => ({ scenario: SCENARIOS[i], regime: 'opt-in', regimeLabel: 'Opt-in (EU/EEA)', wiretap: false, hasActivity: true, limitedOnly: false, captureGap: false });
  const cell = (i, judged) => (columns[i].state === 'done' ? { state: judged, expected: 'Off until the visitor gives permission', observed: '2 data request(s) observed', reason: judged === 'mismatch' ? 'Active when opt-in rules expect it to be off.' : 'Working as expected.', facts: facts(i) } : columns[i].state === 'not-checked' ? { state: 'not-checked', reason: columns[i].note } : { state: 'pending' });
  const tools = [];
  if (stage === 'final' || done.length >= 1) {
    tools.push({ id: 'tool:meta.pixel', partyId: 'meta.pixel', label: 'Meta Pixel', domain: 'facebook.com', purpose: 'Advertising', categories: ['advertising'], classified: true, recognized: true, classKey: 'class:fake-meta', judge: { base: ['advertising'], trackerReason: 'its knowledge-base entry classifies it as advertising' }, cells: [cell(0, 'mismatch'), cell(1, 'ok'), cell(2, 'ok')], cookies: [{ id: '["meta.pixel","cookie","_fbp"]', name: '_fbp', kind: 'cookie', purpose: 'Advertising', classified: true, judge: { name: [], site: [] }, cells: [cell(0, 'mismatch'), cell(1, 'ok'), cell(2, 'ok')] }] });
  }
  const widgetDecided = decided(ws?.entries?.['class:fake-widget']?.value);
  if (widget && (stage === 'final' || done.length >= 2)) {
    // What owner-judge makes of the answer on these facts (opt-in rules, the widget active in every visit): any accepted
    // purpose is a mismatch before a choice; "necessary" is refused (the fake widget behaves like a tracker) and judged
    // as advertising, as the real tracker guard does. The fake must agree with the judge, or the page would flicker.
    const chosen = ws?.entries?.['class:fake-widget']?.value?.category;
    const refused = widgetDecided && chosen === 'necessary';
    const LABELS = { necessary: 'Necessary', functional: 'Functional', analytics: 'Analytics', advertising: 'Advertising', payments: 'Payments', chat: 'Chat', embed: 'Embedded content', reviews: 'Reviews' };
    const judged = widgetDecided ? 'mismatch' : 'needs-decision';
    const answer = !widgetDecided ? undefined : refused ? { categories: ['necessary'], applied: false, reason: 'sends a stored id before consent' } : { categories: [chosen], applied: true };
    tools.push({ id: 'tool:unknown:widgets.test', partyId: 'unknown:widgets.test', label: 'widgets.test', domain: 'widgets.test', purpose: refused ? 'Needs consent (behaves like a tracker)' : widgetDecided ? (LABELS[chosen] ?? chosen) : 'Unclassified', categories: refused ? ['advertising'] : widgetDecided ? [chosen] : [], classified: widgetDecided, recognized: widgetDecided, classKey: 'class:fake-widget', judge: { base: [], trackerReason: 'sends a stored id before consent' }, ...(answer ? { answer } : {}), cells: [cell(0, judged), cell(1, judged), cell(2, judged)], cookies: [] });
  }
  const counts = { ok: 0, mismatch: 0, needsDecision: 0, pending: 0, notChecked: 0 };
  const key = { ok: 'ok', mismatch: 'mismatch', 'needs-decision': 'needsDecision', pending: 'pending', 'not-checked': 'notChecked' };
  for (const t of tools) for (const c of [...t.cells, ...t.cookies.flatMap((k) => k.cells)]) counts[key[c.state]]++;
  const visitsDone = stage === 'final' ? SCENARIOS.length : done.length;
  return {
    version: 1, stage, runId, generatedAt: new Date().toISOString(),
    site: { url, host: u.hostname, domain: u.hostname.split('.').slice(-2).join('.') },
    scan: { startedAt: new Date().toISOString(), visitsDone, visitsTotal: SCENARIOS.length, pagesVisited: 2 * visitsDone, ...(current ? { current: LABEL[current] } : {}), location: { id: 'local', label: 'This machine', observed: 'US-FL', verified: true } },
    banner: visitsDone ? { state: 'detected', provider: 'OneTrust', visitsWithBanner: visitsDone, visitsChecked: visitsDone } : { state: 'pending', visitsWithBanner: 0, visitsChecked: 0 },
    matrix: { columns, tools, counts },
    decisions: tools.filter((t) => !t.classified).map((t) => ({ partyId: t.partyId, label: t.label, domain: t.domain, classKey: t.classKey })),
    answers: Object.fromEntries(tools.filter((t) => t.answer).map((t) => [t.classKey, t.answer.categories])),
  };
}

function writeOwner(dir, report) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'owner-report.json');
  fs.writeFileSync(file + '.tmp', JSON.stringify(report, null, 2));
  fs.renameSync(file + '.tmp', file);
  emit({ type: 'live', file, stage: report.stage, visitsDone: report.scan.visitsDone, visitsTotal: report.scan.visitsTotal });
}

// A collect-only run's live owner report: minimal and valid, one location, banner provider FakeCMP.
function collectorReport(loc, visitsDone, total, startedAt) {
  const banner = visitsDone === 0 ? { state: 'pending', visitsWithBanner: 0, visitsChecked: 0 } : { state: 'detected', provider: 'FakeCMP', visitsWithBanner: visitsDone, visitsChecked: visitsDone };
  const names = ['do-nothing', 'reject'];
  const columns = names.map((sc, i) => ({ id: `${loc}:${sc}`, location: loc, scenario: sc, label: sc, state: i < visitsDone ? 'done' : 'pending' }));
  const cells = names.map((_, i) => (i < visitsDone ? { state: 'ok', expected: 'Off until the visitor gives permission', observed: '1 data request(s) observed', reason: 'Working as expected.' } : { state: 'pending' }));
  const u = new URL(opts.url);
  return {
    version: 1, stage: 'live', runId, generatedAt: new Date().toISOString(),
    site: { url: opts.url, host: u.hostname, domain: u.hostname.split('.').slice(-2).join('.') },
    scan: { startedAt, visitsDone, visitsTotal: total, pagesVisited: visitsDone, location: { id: loc, label: loc, observed: loc, verified: true } },
    banner,
    matrix: {
      columns,
      tools: [{ id: 'tool:fake', partyId: 'fake', label: 'Fake Tool', domain: 'fake.test', purpose: 'Analytics', categories: ['analytics'], classified: true, recognized: true, classKey: 'class:fake', cells, cookies: [] }],
      counts: { ok: visitsDone, mismatch: 0, needsDecision: 0, pending: total - visitsDone, notChecked: 0 },
    },
    decisions: [],
    locations: [{ id: loc, label: loc, verified: true, observed: loc, visitsDone, visitsTotal: total, banner }],
  };
}

// `consent --collect-only` (multi-region): writes argv.json in --cwd, the usual
// start/location/scenario events for --locations, then `collected`, and a run
// dir holding collection.json. Each visit rewrites the run dir's owner-report.json
// and emits `live`. fail.* hosts exit 1.
async function collectOnly() {
  fs.writeFileSync(path.join(cwd, 'argv.json'), JSON.stringify(process.argv.slice(2)));
  const loc = String(opts.locations);
  emit({ type: 'start', runId, url: opts.url, locations: [loc] });
  await sleep(delay);
  if (host.startsWith('fail.')) {
    process.stderr.write('Error: page.goto: net::ERR_NAME_NOT_RESOLVED\n');
    process.exit(1);
  }
  emit({ type: 'location', location: loc, verdict: 'verified', observed: loc, scenarios: ['do-nothing', 'reject'], runs: Number(opts.runs ?? 1) || 1 });
  const dir = path.join(cwd, '.comply', 'runs', runId);
  const startedAt = new Date().toISOString();
  if (host.startsWith('hold.')) await sleep(500);
  let visits = 0;
  for (const scenario of ['do-nothing', 'reject']) {
    emit({ type: 'scenario-start', location: loc, scenario });
    await sleep(delay);
    emit({ type: 'scenario-done', location: loc, scenario, status: 'tested', requests: 5, thirdPartyRequests: 2, parties: 1, cookies: 1, durationMs: delay });
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'owner-report.json');
    fs.writeFileSync(file + '.tmp', JSON.stringify(collectorReport(loc, ++visits, 2, startedAt)));
    fs.renameSync(file + '.tmp', file);
    emit({ type: 'live', file, stage: 'live', visitsDone: visits, visitsTotal: 2 });
  }
  if (host.startsWith('hold.')) await sleep(1500);
  fs.mkdirSync(path.join(dir, 'evidence'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'collection.json'), JSON.stringify({ location: loc }));
  fs.writeFileSync(path.join(dir, 'evidence', `${loc}.txt`), 'raw');
  emit({ type: 'collected', runId, runDir: dir, locations: [loc] });
  process.stdout.write(`run ${runId}: collected 1 location(s) · ${dir}\n`);
}

// `consent --merge a,b --failed id=why`: writes merge-argv.json in --cwd, then a
// normal-looking run (report, tracking.json, owner report) that names the merged
// and the failed locations; no scenario events (the collectors emitted them).
async function mergeRuns() {
  fs.writeFileSync(path.join(cwd, 'merge-argv.json'), JSON.stringify(process.argv.slice(2)));
  const dirs = String(opts.merge).split(',').filter(Boolean);
  const locs = dirs.map((d) => JSON.parse(fs.readFileSync(path.join(d, 'collection.json'), 'utf8')).location);
  const failed = [].concat(opts.failed ?? []);
  emit({ type: 'start', runId, url: opts.url, locations: locs });
  await sleep(delay);
  const runDir = path.join(cwd, '.comply', 'runs', runId);
  fs.mkdirSync(path.join(runDir, 'evidence'), { recursive: true });
  fs.writeFileSync(path.join(runDir, 'tracking.json'), JSON.stringify({ url: opts.url, locations: locs, failed }));
  fs.writeFileSync(path.join(runDir, 'findings.jsonl'), '{"ruleId":"fake"}\n');
  fs.writeFileSync(path.join(runDir, 'consent-report.json'), JSON.stringify({ url: opts.url }));
  fs.writeFileSync(path.join(runDir, 'consent-report.html'), `<!doctype html><title>consent report</title><h1>Merged ${locs.join(',')}; not scanned: ${failed.join(';')}</h1>\n`);
  fs.writeFileSync(path.join(runDir, 'change-list.md'), `# Change list — ${opts.url}\n`);
  emit({ type: 'done', runId, runDir, report: path.join(runDir, 'consent-report.html'), changeList: path.join(runDir, 'change-list.md'), findings: 1, totals: { violation: 1, 'needs-review': 0, exposure: 0, practice: 0 }, parties: 1, unrecognized: 0 });
  process.stdout.write(`wrote ${runDir}\n`);
}

async function consent() {
  if (opts['collect-only']) return collectOnly();
  if (opts.merge !== undefined) return mergeRuns();
  fs.writeFileSync(path.join(cwd, 'env.json'), JSON.stringify({ COMPLYKIT_KB_DIR: process.env.COMPLYKIT_KB_DIR ?? null, COMPLYKIT_STOREFRONT_PASSWORD: process.env.COMPLYKIT_STOREFRONT_PASSWORD ?? null }));
  const ws = opts.workspace ? JSON.parse(fs.readFileSync(opts.workspace, 'utf8')) : { entries: {} };
  const widget = /(^|\.)widget\./.test(host);
  const ownerDir = path.join(cwd, '.comply', 'runs', runId);
  const finished = [];
  emit({ type: 'start', runId, url: opts.url, locations: ['local'] });
  await sleep(delay);
  if (host.startsWith('fail.')) {
    process.stderr.write('Error: page.goto: net::ERR_NAME_NOT_RESOLVED\n');
    process.exit(1);
  }
  if (host.startsWith('error.')) {
    emit({ type: 'error', message: 'location verification crashed' });
    process.exit(2);
  }
  const scenarios = host.startsWith('unverified.') ? [] : ['do-nothing', 'reject', 'gpc'];
  const runs = Math.max(1, Number(opts.runs ?? 1) || 1);
  emit({ type: 'location', location: 'local', verdict: scenarios.length ? 'verified' : 'unverified', observed: 'US-FL', scenarios, runs, ...(scenarios.length ? {} : { note: 'no geolocation source answered' }) });
  if (scenarios.length) writeOwner(ownerDir, ownerReport({ stage: 'live', url: opts.url, done: finished, widget, ws }));
  for (const [i, scenario] of scenarios.entries()) {
    emit({ type: 'scenario-start', location: 'local', scenario });
    if (opts.events) writeOwner(ownerDir, ownerReport({ stage: 'live', url: opts.url, done: finished, current: scenario, widget, ws }));
    await sleep(delay);
    // Write half a line first, like a writer caught mid-append.
    const done = JSON.stringify({ at: new Date().toISOString(), type: 'scenario-done', location: 'local', scenario, status: i === 1 ? 'not-applicable' : 'tested', ...(i === 1 ? { reason: 'no banner' } : {}), requests: 10 * (i + 1), thirdPartyRequests: 3 * (i + 1), parties: 2 + i, cookies: 4 - i, durationMs: delay, ...(i === 2 ? { banner: 'onetrust' } : {}) });
    fs.appendFileSync(opts.events, done.slice(0, 20));
    await sleep(Math.min(delay, 20));
    fs.appendFileSync(opts.events, done.slice(20) + '\n');
    finished.push(scenario);
    writeOwner(ownerDir, ownerReport({ stage: 'live', url: opts.url, done: finished, widget, ws }));
    for (let run = 2; run <= runs; run++) {
      if (i === 1) {
        emit({ type: 'scenario-done', location: 'local', scenario, run, status: 'not-applicable', reason: 'repeat skipped: the first visit was not applicable', requests: 0, thirdPartyRequests: 0, parties: 0, cookies: 0, durationMs: 0 });
        continue;
      }
      emit({ type: 'scenario-start', location: 'local', scenario, run });
      await sleep(delay);
      emit({ type: 'scenario-done', location: 'local', scenario, run, status: 'tested', requests: 1, thirdPartyRequests: 1, parties: 1, cookies: 1, durationMs: delay });
    }
  }
  const runDir = path.join(cwd, '.comply', 'runs', runId);
  fs.mkdirSync(path.join(runDir, 'evidence'), { recursive: true });
  fs.writeFileSync(path.join(runDir, 'evidence', 'note.txt'), 'evidence for ' + opts.url + '\n');
  // One HAR per visit, where the real collector writes it (evidence/tracking/<location>/<scenario>/visit.har).
  fs.mkdirSync(path.join(runDir, 'evidence', 'tracking', 'local', 'do-nothing'), { recursive: true });
  fs.writeFileSync(path.join(runDir, 'evidence', 'tracking', 'local', 'do-nothing', 'visit.har'), JSON.stringify({ log: { version: '1.2', entries: [] } }));
  fs.writeFileSync(path.join(runDir, 'tracking.json'), JSON.stringify({ url: opts.url, ...(widget ? { unknownTool: 'widgets.test' } : {}) }));
  fs.writeFileSync(path.join(runDir, 'findings.jsonl'), '{"ruleId":"fake"}\n');
  fs.writeFileSync(path.join(runDir, 'consent-report.json'), JSON.stringify({ url: opts.url }));
  fs.writeFileSync(path.join(runDir, 'consent-report.html'), `<!doctype html><title>consent report</title><h1>Consent report for ${opts.url}</h1><a href="evidence/note.txt">evidence</a>\n<script type="application/json" id="workspace-config">{}</script>\n`);
  fs.writeFileSync(path.join(runDir, 'change-list.md'), `# Change list — ${opts.url}\n`);
  if (scenarios.length) writeOwner(runDir, ownerReport({ stage: 'final', url: opts.url, done: finished, widget, ws }));
  fs.mkdirSync(path.join(cwd, '.comply', 'cache'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.comply', 'cache', 'verdicts.json'), '{}');
  await sleep(delay);
  emit({ type: 'done', runId, runDir, report: path.join(runDir, 'consent-report.html'), changeList: path.join(runDir, 'change-list.md'), findings: 2, totals: { violation: 1, 'needs-review': 0, exposure: 1, practice: 0 }, parties: 4, unrecognized: 1 });
  process.stdout.write(`wrote ${runDir}\n`);
}

async function scan() {
  await sleep(delay);
  const runDir = path.join(cwd, '.comply', 'runs', runId);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({ id: runId, property: opts.url }));
  fs.writeFileSync(path.join(runDir, 'findings.jsonl'), '{"ruleId":"color-contrast"}\n');
  process.stdout.write(`scanned ${opts.url}\n`);
}

async function report() {
  if (String(opts.format ?? '').startsWith('consent-')) return consentReport();
  const runs = fs.readdirSync(path.join(cwd, '.comply', 'runs')).sort();
  const id = runs.at(-1);
  fs.writeFileSync(opts.out, `<!doctype html><title>a11y</title><h1>Accessibility ${id}</h1>\n`);
  fs.writeFileSync(opts.out.replace(/\.html?$/i, '') + '.json', JSON.stringify({ run: { id }, counts: { defects: 3 } }));
  process.stdout.write(`wrote ${opts.out}\n`);
}

// `report --run <id> --cwd <dir> --format consent-html --workspace f --out file
// [--previous dir]` (R2 re-render): writes the report, change-list.md and the
// .json beside --out. The report names the workspace's class: entries with a
// value, so a test can see the CURRENT workspace was applied; every call's argv
// is appended to <cwd>/report-calls.ndjson.
async function consentReport() {
  fs.appendFileSync(path.join(cwd, 'report-calls.ndjson'), JSON.stringify(process.argv.slice(2)) + '\n');
  const dir = path.join(cwd, '.comply', 'runs', String(opts.run ?? ''));
  if (!opts.run || !fs.existsSync(path.join(dir, 'tracking.json'))) {
    process.stderr.write(`run ${opts.run} has no consent evaluation (tracking.json).\n`);
    process.exit(2);
  }
  if (process.env.FAKE_REPORT_DELAY_MS) await sleep(Number(process.env.FAKE_REPORT_DELAY_MS));
  if (process.env.FAKE_REPORT_FAIL) {
    process.stderr.write('complykit: report crashed\n');
    process.exit(1);
  }
  const ws = opts.workspace ? JSON.parse(fs.readFileSync(opts.workspace, 'utf8')) : { entries: {} };
  const classes = Object.keys(ws.entries ?? {}).filter((k) => k.startsWith('class:') && ws.entries[k].value !== null).sort();
  // A browser test can leave a real report as <run>/rerender-template.html: its
  // ck-render block then gets the workspace's class: stamps, as the real CLI writes them.
  const template = path.join(dir, 'rerender-template.html');
  const stamps = Object.fromEntries(classes.map((k) => [k.slice('class:'.length), ws.entries[k].at ?? '']));
  const html = fs.existsSync(template)
    ? fs.readFileSync(template, 'utf8').replace(/("workspace":)false(,"classifications":)\{\}/, (_m, a, b) => `${a}true${b}${JSON.stringify(stamps).replace(/</g, '\\u003c')}`).replace('<main>', '<main><p id="rerendered">Re-rendered</p>').replace(/data-rem-config-at="[^"]*"/, () => `data-rem-config-at="${Array.isArray(ws.config?.value?.tasks) && ws.config.value.tasks.length ? ws.config.at ?? '' : ''}"`)
    : `<!doctype html><title>consent report</title><h1>Re-rendered ${opts.run}</h1><p id="classes">${classes.join(',')}</p><p id="previous">${opts.previous ?? ''}</p>\n`;
  fs.writeFileSync(opts.out, html);
  fs.writeFileSync(path.join(path.dirname(opts.out), 'change-list.md'), `# Change list — re-rendered with ${classes.length} classification(s)\n`);
  fs.writeFileSync(opts.out.replace(/\.html?$/i, '') + '.json', JSON.stringify({ runId: opts.run, classes }));
  // The owner report, final, with the workspace's classifications applied.
  const tracking = JSON.parse(fs.readFileSync(path.join(dir, 'tracking.json'), 'utf8'));
  const owner = ownerReport({ stage: 'final', url: tracking.url ?? tracking.site?.url ?? 'https://example.com/', done: SCENARIOS, widget: !!tracking.unknownTool, ws });
  // FAKE_REPORT_STALE: a re-render that resolves yet leaves the report as old as before.
  if (process.env.FAKE_REPORT_STALE) owner.generatedAt = '2000-01-01T00:00:00.000Z';
  fs.writeFileSync(path.join(path.dirname(opts.out), 'owner-report.json'), JSON.stringify(owner, null, 2));
  process.stdout.write(`wrote ${opts.out}\n`);
}

// --- kb -----------------------------------------------------------------------

function seedKb() {
  const now = new Date().toISOString();
  const item = (domain, extra = {}) => ({
    domain, kind: 'unrecognized', status: 'open', reason: 'behaves like a tracker (sets id cookie)', firstSeen: now, lastSeen: now,
    sites: ['a.example', 'b.example'], runs: 2, requests: 40, hosts: [`px.${domain}`], behavesLikeTracker: true, trackerSignals: ['sends-stored-id'],
    sends: ['browser-id'], stores: [{ name: '_x', kind: 'cookie', lifetimeDays: 365 }], sources: ['injected'], loadedBy: [], samples: [`https://px.${domain}/i?id=1`], phases: ['before-choice'],
    ...extra,
  });
  return {
    queue: [item('adnxs.com', { sites: ['a.example', 'b.example', 'c.example'] }), item('quiet.example'), item('vendor.io', { status: 'proposed', proposalId: 'p-vendor.io-1' })],
    proposals: [proposal('vendor.io', 1, 'agent:fake-model')],
    entries: [],
  };
}

function proposal(domain, n, by) {
  const now = new Date().toISOString();
  return {
    id: `p-${domain}-${n}`, domain, status: 'proposed', proposedBy: by, proposedAt: now,
    entry: { id: `${domain.split('.')[0]}.pixel`, vendor: `${domain} Pixel`, owner: `${domain} Inc.`, match: { hosts: [domain] }, categories: ['advertising'], sends: ['browser-id'], stores: [], decoder: 'none' },
    sources: [`https://${domain}/docs`], rationale: 'Its docs describe a conversion pixel.', confidence: 'medium', disagreements: ['sets _x before consent; docs say it waits'], firstParty: false,
  };
}

async function kb() {
  const [sub, ...args] = rest;
  const pos = [];
  const o = {};
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith('--')) pos.push(args[i]);
    else if (args[i + 1] === undefined || args[i + 1].startsWith('--')) o[args[i].slice(2)] = true;
    else o[args[i].slice(2)] = args[++i];
  }
  const dir = o.dir;
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, 'calls.ndjson'), JSON.stringify([sub, ...args]) + '\n');
  const file = path.join(dir, 'fake-kb.json');
  const db = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : seedKb();
  const save = () => fs.writeFileSync(file, JSON.stringify(db, null, 2));
  const out = (v) => process.stdout.write((typeof v === 'string' ? v : JSON.stringify(v, null, 2)) + '\n');
  const fail = (msg, code = 2) => {
    process.stderr.write(`${code === 2 ? '' : 'complykit: '}${msg}\n`);
    process.exit(code);
  };
  const counts = () => db.queue.reduce((c, x) => ((c[x.status] = (c[x.status] ?? 0) + 1), c), {});
  const by = o.by ?? '';

  switch (sub) {
    case 'queue':
      return out({ dir, queue: o.all ? db.queue : db.queue.filter((x) => x.status === 'open'), counts: counts() });
    case 'proposals':
      return out(db.proposals.filter((p) => (o.status ?? 'proposed') === 'all' || p.status === (o.status ?? 'proposed')));
    case 'entries':
      return out(db.entries);
    case 'packet': {
      const item = db.queue.find((x) => x.domain === pos[0]);
      if (!item) fail(`not in the queue: ${pos[0]}`);
      return out(`# Research: ${item.domain}\n\nSeen on ${item.sites.length} site(s).\n`);
    }
    case 'research': {
      await sleep(Number(process.env.FAKE_KB_RESEARCH_MS ?? 50));
      const results = [];
      for (const d of pos) {
        const item = db.queue.find((x) => x.domain === d && x.status === 'open');
        if (!item) {
          results.push({ domain: d, error: 'not in the queue' });
          continue;
        }
        const p = proposal(d, db.proposals.filter((x) => x.domain === d).length + 1, 'agent:fake-model');
        db.proposals.push(p);
        item.status = 'proposed';
        item.proposalId = p.id;
        results.push({ domain: d, proposal: p });
      }
      save();
      return out({ model: 'fake-model', results });
    }
    case 'confirm': {
      if (!by) fail('kb confirm needs --by (the person confirming) or COMPLYKIT_REVIEWER');
      const p = db.proposals.find((x) => x.id === pos[0]);
      if (!p) fail(`no proposal or entry with id ${pos[0]}`, 1);
      p.status = 'confirmed';
      p.reviewedBy = by;
      p.reviewedAt = new Date().toISOString();
      const entry = {
        ...p.entry,
        ...(o.category ? { categories: o.category.split(',') } : {}),
        ...(o.vendor ? { vendor: o.vendor } : {}),
        ...(o.owner ? { owner: o.owner } : {}),
        ...(o['consent-api'] ? { consentApi: o['consent-api'] } : {}),
        ...(o.note ? { notes: o.note } : {}),
        provenance: { proposedBy: p.proposedBy, proposedAt: p.proposedAt, confirmedBy: by, confirmedAt: p.reviewedAt, sources: p.sources },
      };
      db.entries.push(entry);
      for (const x of db.queue) if (x.domain === p.domain) x.status = 'resolved';
      save();
      return out(entry);
    }
    case 'reject': {
      if (!pos[0] || !o.reason) fail('usage: kb reject <proposal-id> --by <who> --reason <why>');
      if (!by) fail('kb reject needs --by or COMPLYKIT_REVIEWER');
      const p = db.proposals.find((x) => x.id === pos[0]);
      if (!p) fail(`no proposal ${pos[0]}`, 1);
      Object.assign(p, { status: 'rejected', reviewedBy: by, reviewedAt: new Date().toISOString(), reviewNote: o.reason });
      for (const x of db.queue) if (x.domain === p.domain) Object.assign(x, { status: 'open', proposalId: undefined });
      save();
      return out(p);
    }
    case 'dismiss': {
      const hit = db.queue.filter((x) => x.domain === pos[0]);
      if (!hit.length) fail(`${pos[0]} is not in the queue`, 1);
      for (const x of hit) Object.assign(x, { status: 'dismissed', note: o.note ?? '' });
      save();
      return out(`dismissed ${pos[0]}.`);
    }
    case 'ingest': {
      fs.appendFileSync(path.join(dir, 'ingest-calls.ndjson'), JSON.stringify({ args, files: pos.flatMap((d) => (fs.existsSync(d) ? fs.readdirSync(d) : [])) }) + '\n');
      return out('ingested.');
    }
    default:
      fail(`unknown kb subcommand: ${sub}`);
  }
}

// `consent-config <run-dir> --workspace f --out d --json`: writes the four files
// and prints the JSON the service stores. The fake config counts the workspace's
// class: entries so a test can see the CURRENT workspace was passed.
async function consentConfig() {
  const runDir = rest[0];
  if (!runDir || !fs.existsSync(path.join(runDir, 'tracking.json'))) {
    process.stderr.write(`complykit: ${runDir}: no consent evaluation (tracking.json) there.\n`);
    process.exit(2);
  }
  if (opts['privacy-policy'] && !String(opts['privacy-policy']).startsWith('https://')) {
    process.stderr.write('could not generate a config: privacyPolicyUrl: https URL\n');
    process.exit(2);
  }
  const ws = opts.workspace ? JSON.parse(fs.readFileSync(opts.workspace, 'utf8')) : { entries: {} };
  const classified = Object.keys(ws.entries ?? {}).filter((k) => k.startsWith('class:')).length;
  const config = { version: '1.0', generatedFrom: { runId: path.basename(runDir), site: ws.domain ?? 'example.com' }, classified, ...(opts['record-endpoint'] ? { record: { endpoint: opts['record-endpoint'] } } : {}), scriptSrc: opts['script-src'] ?? '/complykit/v1/complykit-consent.js' };
  // --hosted <url>: the one-line paste snippet (the real CLI's hosted mode); otherwise the inline config.
  const hosted = typeof opts.hosted === 'string' ? opts.hosted : undefined;
  const snippet = hosted ? `<script src="${hosted}" referrerpolicy="no-referrer"></script>\n` : `<script type="application/json" id="complykit-config">${JSON.stringify(config)}</script>\n`;
  const changeList = `# Change list — ${path.basename(runDir)}\n`;
  const notes = [{ code: 'regime-source', level: 'flag', message: 'meta tag needed' }];
  fs.mkdirSync(opts.out, { recursive: true });
  fs.writeFileSync(path.join(opts.out, 'complykit-config.json'), JSON.stringify(config, null, 2));
  fs.writeFileSync(path.join(opts.out, 'snippet.html'), snippet);
  fs.writeFileSync(path.join(opts.out, 'change-list.md'), changeList);
  fs.writeFileSync(path.join(opts.out, 'generator-notes.md'), '# notes\n');
  // The checklist: ids are content hashes in the real CLI, so a regeneration that changes nothing keeps them.
  const page = `https://${ws.domain ?? 'example.com'}/`;
  const task = (id, kind, order, verify) => ({ id, kind, group: kind === 'install' ? 'install' : 'markup', title: `${kind} task`, summary: 'fake', tools: [], partyIds: [], steps: ['do it'], pages: [page], verify, status: 'todo', optional: false, notes: [], order });
  const tracking = JSON.parse(fs.readFileSync(path.join(runDir, 'tracking.json'), 'utf8'));
  const decision = tracking.unknownTool ? [{ ...task('classify:aaaaaaaaaaaa', 'classify', -1, { check: 'manual', method: 'manual' }), title: `Decide: what is ${tracking.unknownTool}?`, group: 'decide', tools: [tracking.unknownTool], classKey: 'class:fake-widget' }] : [];
  const tasks = [...decision, task('install', 'install', 0, { check: 'install', method: 'static', page, configHash: 'sha256:fake', ...(hosted ? { mode: 'hosted', scriptSrc: hosted } : { scriptSrc: config.scriptSrc, elementId: 'complykit-config' }) }), task('rewrite-tag:0123456789ab', 'rewrite-tag', 1, { check: 'rewrite-tag', method: 'static', page })];
  process.stdout.write(JSON.stringify({ config, snippet, changeList, notes, tasks, ...(hosted ? { hostedScriptUrl: hosted, scriptSrc: hosted } : {}), env: process.env.COMPLYKIT_KB_DIR ?? null }) + '\n');
}

// `verify-change --task <file> --site <domain> --json` (R4): the outcome is
// chosen by the task's verify.page (or containerUrl): a path containing
// /fail → fail, /unknown → cannot-verify, /crash → exit 1, /slow → 300ms first;
// anything else passes. Prints the argv it got so a test can see --site.
async function verifyChange() {
  const task = JSON.parse(fs.readFileSync(opts.task, 'utf8'));
  const spec = task.verify ?? task;
  const where = String(spec.page ?? spec.containerUrl ?? '');
  if (where.includes('/slow')) await sleep(300);
  if (where.includes('/crash')) {
    process.stderr.write('complykit: browserType.launch: boom\n');
    process.exit(1);
  }
  const result = where.includes('/fail') ? 'fail' : where.includes('/unknown') ? 'cannot-verify' : 'pass';
  const message = { pass: 'the served HTML carries the change', fail: 'the tag still executes', 'cannot-verify': 'nothing matching on this page' }[result];
  process.stdout.write(JSON.stringify({ result, message, evidence: [`served HTML of ${where} (HTTP 200)`], at: new Date().toISOString(), check: spec.check, id: task.id, fetched: { url: where, status: 200, via: 'navigation' }, argv: rest }) + '\n');
}

const commands = { consent, scan, report, kb, 'consent-config': consentConfig, 'verify-change': verifyChange };
if (!commands[cmd]) {
  process.stderr.write(`fake-cli: unknown command ${cmd}\n`);
  process.exit(2);
}
await commands[cmd]();
