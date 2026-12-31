import type { IncomingMessage, ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  parseDiscoveryResult,
  validateDiscoveryInput,
  type DiscoveryInput,
  type DiscoveryResult,
  type PoolCandidate,
  type ReviewDecision,
} from '../src/discovery.ts';
import {
  prepareAlternateViews,
  renderCandidateEvidence,
  type PreparedDiscovery,
} from '../server/discovery-data.ts';
import { GeocodeError, readLocalJson } from '../server/geocode.ts';
import { CoverageError, type CoverageCode } from '../src/coverage.ts';

import { reviewPoolCandidate, type VisionDecider, type VisionReview } from '../server/vision.ts';
import { selectYard } from '../server/yard.ts';
import { isCoordinate } from '../src/campaign.ts';
type CheckedPhoto = VisionReview & { views: ('wide' | 'older')[] };
type Status = 'queued' | 'preparing' | 'running' | 'succeeded' | 'failed';
type Job = {
  id: string;
  area: DiscoveryInput;
  status: Status;
  runId?: string;
  result?: DiscoveryResult;
  error?: string;
  coverageCode?: CoverageCode;
};
type CandidateEvidence = {
  candidate: PoolCandidate;
  image: Buffer;
  decision?: ReviewDecision;
  checked?: CheckedPhoto;
  pending?: Promise<CheckedPhoto>;
  unavailable?: boolean;
  extra?: Partial<Record<'wide' | 'older', Buffer>>;
};
type RunEvidence = {
  runId: string;
  imageryDigest: string;
  candidates: Map<string, CandidateEvidence>;
  alternate?: ReturnType<typeof prepareAlternateViews>;
  pricingState?: string;
};
type RunView = { status: string; outcome?: unknown };
export type JobAdapters = {
  prepare(area: DiscoveryInput, signal: AbortSignal): Promise<PreparedDiscovery>;
  submit(area: DiscoveryInput, id: string, prepared: PreparedDiscovery): Promise<string>;
  deliver(): Promise<void>;
  get(id: string): Promise<RunView>;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const terminal = new Set(['succeeded', 'failed', 'refused', 'cancelled', 'unknown']);

export class JobError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class DiscoveryJobs {
  private readonly jobs = new Map<string, Job>();
  private readonly evidence = new Map<string, RunEvidence>();
  private active: Promise<void> | undefined;
  private latestArea?: { id: string; prepared: PreparedDiscovery };
  private checking = 0;
  private readonly shutdown = new AbortController();

  constructor(
    private readonly adapters: JobAdapters,
    private readonly prepared: Map<string, PreparedDiscovery>,
    private readonly decide?: VisionDecider,
    private readonly maxJobs = 30,
    private readonly maxRunMs?: number,
  ) {}

  get busy() {
    return !!this.active;
  }

  start(input: unknown): Job {
    const value = input as { requestId?: unknown } | null;
    if (!value || typeof value.requestId !== 'string' || !uuid.test(value.requestId))
      throw new JobError(400, 'A valid search request ID is required.');
    let area: DiscoveryInput;
    try {
      area = validateDiscoveryInput(input);
    } catch (error) {
      throw new JobError(
        400,
        error instanceof Error ? error.message : 'Choose a valid search area.',
      );
    }
    const id = value.requestId;
    const existing = this.jobs.get(id);
    if (existing) {
      if (JSON.stringify(existing.area) !== JSON.stringify(area))
        throw new JobError(409, 'This search ID already belongs to a different area.');
      return existing;
    }
    if (this.shutdown.signal.aborted) throw new JobError(503, 'Pool discovery is shutting down.');
    if (this.active || this.prepared.size)
      throw new JobError(409, 'A pool search is already running. Wait for it to finish.');
    if (this.jobs.size >= this.maxJobs)
      throw new JobError(429, 'This local session has reached its search limit.');
    const job: Job = { id, area, status: 'queued' };
    this.jobs.set(id, job);
    this.active = this.run(job).finally(() => {
      this.active = undefined;
    });
    return job;
  }

  private applySnapshot(job: Job, snapshot: RunView): boolean {
    if (snapshot.status === 'succeeded') {
      const outcome = snapshot.outcome as
        { kind?: unknown; report?: { output?: unknown } } | undefined;
      const result =
        outcome?.kind === 'module-report' && parseDiscoveryResult(outcome.report?.output);
      if (!result) {
        job.status = 'failed';
        job.error = 'The agent returned an unexpected result.';
        return true;
      }
      job.result = result;
      job.status = 'succeeded';
      job.error = undefined;
      return true;
    } else if (terminal.has(snapshot.status)) {
      job.status = 'failed';
      job.error = 'The agent could not complete this search. Select a smaller area and try again.';
      return true;
    } else job.status = snapshot.status === 'queued' ? 'queued' : 'running';
    return false;
  }

  private async run(job: Job) {
    const signal = this.maxRunMs
      ? AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(this.maxRunMs)])
      : this.shutdown.signal;
    try {
      job.status = 'preparing';
      const prepared = await this.adapters.prepare(
        job.area,
        AbortSignal.any([signal, AbortSignal.timeout(65000)]),
      );
      signal.throwIfAborted();
      this.prepared.set(job.id, prepared);
      // The operator can leave the page during an uncertain admission or delivery.
      // Keep exactly one attempt in flight and reuse the same request and preparation.
      let retryMs = 1000;
      while (!signal.aborted) {
        await this.advance(job);
        if (!this.prepared.has(job.id) || signal.aborted) break;
        try {
          await delay(retryMs, undefined, { signal });
        } catch (error) {
          if (signal.aborted) break;
          throw error;
        }
        retryMs = Math.min(retryMs * 2, 15000);
      }
      if (this.prepared.has(job.id)) signal.throwIfAborted();
    } catch (error) {
      job.status = 'failed';
      job.coverageCode = error instanceof CoverageError ? error.code : 'source_unavailable';
      job.error =
        error instanceof CoverageError
          ? error.message
          : 'A geographic data source did not respond as expected. Try the search again.';
      this.prepared.delete(job.id);
    }
  }

  private async advance(job: Job) {
    const staged = this.prepared.get(job.id);
    if (!staged) return;
    try {
      // An uncertain admission is retried with the same request identity and prepared evidence.
      job.runId ??= await this.adapters.submit(job.area, job.id, staged);
      job.status = 'running';
      let snapshot = await this.adapters.get(job.runId);
      if (!terminal.has(snapshot.status)) {
        // The local profile exercises the real outbox dispatcher and report activity. Delivery is controlled.
        await this.adapters.deliver();
        snapshot = await this.adapters.get(job.runId);
      }
      if (!this.applySnapshot(job, snapshot)) return;
      if (job.result && job.result.imageryDigest === staged.imageryDigest) {
        const images = new Map<string, CandidateEvidence>();
        for (const candidate of job.result.candidates) {
          try {
            images.set(candidate.id, {
              candidate: structuredClone(candidate),
              image: renderCandidateEvidence(staged, candidate),
            });
          } catch {
            /* A missing crop remains unavailable. */
          }
        }
        this.evidence.set(job.id, {
          runId: job.runId,
          imageryDigest: staged.imageryDigest,
          candidates: images,
          alternate: this.decide ? prepareAlternateViews(staged, job.result.candidates) : undefined,
          pricingState: staged.pricingState,
        });
        this.latestArea = { id: job.id, prepared: staged };
      }
      this.prepared.delete(job.id);
    } catch {
      // A failed status or delivery query is not a terminal outcome. Retain the preparation for the host retry.
      job.status = job.runId ? 'running' : 'queued';
      job.error = 'Waiting to confirm delivery. The same search will be checked again.';
    }
  }

  async get(id: string) {
    const job = this.jobs.get(id);
    if (!job) throw new JobError(404, 'This search is not available in the current local session.');
    if (job.runId && job.status === 'succeeded')
      this.applySnapshot(job, await this.adapters.get(job.runId));
    const reviews: Record<string, ReviewDecision> = Object.fromEntries(
      (job.result?.candidates ?? []).flatMap((candidate) => {
        const decision = this.boundEvidence(job, candidate.id)?.decision;
        return decision ? [[candidate.id, decision]] : [];
      }),
    );
    const evidence = this.evidence.get(id);
    const bound =
      job.status === 'succeeded' &&
      !!evidence &&
      evidence.runId === job.runId &&
      evidence.imageryDigest === job.result?.imageryDigest;
    const vision: Record<string, CheckedPhoto> = {};
    const failedVision: string[] = [];
    for (const candidate of job.result?.candidates ?? []) {
      const entry = this.boundEvidence(job, candidate.id);
      if (entry?.checked) vision[candidate.id] = entry.checked;
      if (entry?.unavailable) failedVision.push(candidate.id);
    }
    return {
      ...job,
      reviews,
      vision,
      failedVision,
      visionEnabled: bound && !!this.decide,
      yardEnabled: bound && this.latestArea?.id === id,
      pricingState: bound ? evidence.pricingState : undefined,
    };
  }

  private boundEvidence(job: Job, candidateId: string): CandidateEvidence | undefined {
    const evidence = this.evidence.get(job.id);
    if (
      job.status !== 'succeeded' ||
      !job.result ||
      !evidence ||
      job.runId !== evidence.runId ||
      job.result.imageryDigest !== evidence.imageryDigest
    )
      return undefined;
    const candidate = job.result.candidates.find((candidate) => candidate.id === candidateId);
    const entry = evidence.candidates.get(candidateId);
    return entry && isDeepStrictEqual(candidate, entry.candidate) ? entry : undefined;
  }

  async getEvidence(id: string, candidateId: string) {
    const job = await this.get(id);
    const entry = this.boundEvidence(job, candidateId);
    if (!entry) throw new JobError(404, 'Candidate imagery is unavailable.');
    return entry.image;
  }

  async checkPhoto(id: string, candidateId: string, input: unknown) {
    const job = await this.get(id);
    const digest = (input as { imageryDigest?: unknown } | null)?.imageryDigest;
    if (!this.decide || !job.visionEnabled)
      throw new JobError(409, 'Photo review is unavailable for this search.');
    if (typeof digest !== 'string' || digest !== job.result?.imageryDigest)
      throw new JobError(409, 'Refresh the search to check its current imagery.');
    const entry = this.boundEvidence(job, candidateId);
    const alternate = this.evidence.get(id)?.alternate;
    if (!entry || !alternate) throw new JobError(404, 'Candidate imagery is unavailable.');
    if (entry.checked) return entry.checked;
    if (entry.pending) return entry.pending;
    if (entry.unavailable)
      throw new JobError(
        503,
        'The model could not complete this photo check. The original is available for manual review.',
      );
    if (this.checking >= 2)
      throw new JobError(429, 'Two photos are being checked. Wait for a check to finish.');
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(90000)]);
    this.checking++;
    entry.pending = reviewPoolCandidate({
      initial: entry.image,
      decide: this.decide,
      signal,
      readView: async (view, abort) => {
        const image = await alternate(candidateId, view, abort);
        if (image) (entry.extra ??= {})[view] = image;
        return image;
      },
    })
      .then((review) => {
        return (entry.checked = {
          ...review,
          views: Object.keys(entry.extra ?? {}) as CheckedPhoto['views'],
        });
      })
      .catch(() => {
        entry.unavailable = true;
        throw new JobError(
          503,
          'The model could not complete this photo check. The original is available for manual review.',
        );
      })
      .finally(() => {
        delete entry.pending;
        this.checking--;
      });
    return entry.pending;
  }

  async alternateImage(id: string, candidateId: string, view: 'wide' | 'older') {
    const job = await this.get(id);
    const entry = this.boundEvidence(job, candidateId);
    const image = entry?.extra?.[view];
    if (!image) throw new JobError(404, 'This photo was not used in the review.');
    return image;
  }

  async yard(id: string, input: unknown) {
    const job = await this.get(id);
    const value = input as { imageryDigest?: string; center?: unknown } | null;
    if (
      !job.yardEnabled ||
      !this.latestArea ||
      !job.result ||
      value?.imageryDigest !== job.result.imageryDigest
    )
      throw new JobError(409, 'Start or reopen the latest search to select a yard.');
    if (!isCoordinate(value.center)) throw new JobError(400, 'Choose a point in the yard.');
    const yard = selectYard(this.latestArea.prepared, value.center);
    if (!yard)
      throw new JobError(
        422,
        'Choose a point inside one addressed residential yard within the search circle.',
      );
    return yard;
  }

  async review(id: string, candidateId: string, input: unknown) {
    const value = input as { imageryDigest?: unknown; decision?: unknown } | null;
    if (
      !value ||
      typeof value !== 'object' ||
      !Object.keys(value).every((key) => key === 'imageryDigest' || key === 'decision') ||
      typeof value.imageryDigest !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.imageryDigest) ||
      (value.decision !== 'confirmed' && value.decision !== 'dismissed' && value.decision !== null)
    )
      throw new JobError(400, 'A valid imagery digest and review decision are required.');
    const job = await this.get(id);
    if (job.status !== 'succeeded' || !job.result)
      throw new JobError(409, 'Wait for a successful pool search before reviewing candidates.');
    if (job.result.imageryDigest !== value.imageryDigest)
      throw new JobError(409, 'The imagery has changed. Refresh the search before reviewing.');
    const entry = this.boundEvidence(job, candidateId);
    if (!entry) throw new JobError(404, 'Candidate imagery is unavailable.');
    if (value.decision === null) delete entry.decision;
    else entry.decision = value.decision;
    return { candidateId, imageryDigest: value.imageryDigest, decision: value.decision };
  }

  async shortlist(id: string) {
    const job = await this.get(id);
    if (job.status !== 'succeeded' || !job.result)
      throw new JobError(409, 'Wait for a successful pool search before downloading a shortlist.');
    const rows = ['address,estimated_water_surface_sq_ft,imagery_year'];
    for (const candidate of job.result.candidates) {
      if (this.boundEvidence(job, candidate.id)?.decision !== 'confirmed') continue;
      rows.push(
        [
          spreadsheetText(candidate.address),
          Math.round(candidate.areaSqM * 10.7639),
          job.result.imageryYear ?? '',
        ].join(','),
      );
    }
    return rows.join('\r\n') + '\r\n';
  }

  async close() {
    this.shutdown.abort();
    await this.active;
    for (const id of this.jobs.keys()) this.prepared.delete(id);
    await Promise.allSettled(
      [...this.evidence.values()].flatMap((run) =>
        [...run.candidates.values()].flatMap((entry) => (entry.pending ? [entry.pending] : [])),
      ),
    );
  }
}

function spreadsheetText(value: string): string {
  // A leading formula character or control/whitespace can be interpreted by spreadsheet readers.
  const safe = /^[\s\p{C}=+@－＋＝＠-]/u.test(value) ? "'" + value : value;
  return '"' + safe.replaceAll('"', '""') + '"';
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(status === 413 || status === 408 ? { Connection: 'close' } : {}),
  });
  res.end(JSON.stringify(body));
}

export function discoveryMiddleware(jobs: DiscoveryJobs, options?: { origin: string }) {
  return async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const path = req.url?.split('?')[0];
    if (path !== '/api/discovery' && !path?.startsWith('/api/discovery/')) return next();
    if (
      req.headers['sec-fetch-site'] === 'cross-site' ||
      (req.headers.origin &&
        req.headers.origin !== (options?.origin ?? `http://${req.headers.host}`))
    )
      return json(res, 403, { error: 'Pool discovery must originate from the local application.' });
    try {
      if (path === '/api/discovery' && req.method === 'POST') {
        const input = await readLocalJson(req);
        return json(res, 202, jobs.start(input));
      }
      if (path?.startsWith('/api/discovery/')) {
        const [id, action, encodedCandidate, ...extra] = path
          .slice('/api/discovery/'.length)
          .split('/');
        if (!uuid.test(id)) throw new JobError(404, 'Search not found.');
        let candidateId: string | undefined;
        if (encodedCandidate) {
          try {
            candidateId = decodeURIComponent(encodedCandidate);
          } catch {
            throw new JobError(400, 'Invalid candidate identifier.');
          }
          if (candidateId.length > 80) throw new JobError(404, 'Candidate not found.');
        }
        if (
          action === 'shortlist.csv' &&
          req.method === 'GET' &&
          !encodedCandidate &&
          !extra.length
        ) {
          const csv = await jobs.shortlist(id);
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="pool-shark-shortlist.csv"',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          return res.end(csv);
        }
        if (req.method === 'POST' && (action === 'vision' || action === 'yard')) {
          if (
            (!options && !/^127\.0\.0\.1(?::\d+)?$/.test(req.headers.host ?? '')) ||
            !req.headers['content-type']?.startsWith('application/json')
          )
            throw new JobError(403, 'Use the local Pool Shark application.');
          if (action === 'vision' && candidateId && !extra.length)
            return json(res, 200, await jobs.checkPhoto(id, candidateId, await readLocalJson(req)));
          if (action === 'yard' && !candidateId && !extra.length)
            return json(res, 200, await jobs.yard(id, await readLocalJson(req)));
        }
        if (action === 'reviews' && req.method === 'PUT' && candidateId && !extra.length)
          return json(res, 200, await jobs.review(id, candidateId, await readLocalJson(req)));
        if (
          action === 'evidence' &&
          req.method === 'GET' &&
          candidateId &&
          (!extra.length || (extra.length === 1 && (extra[0] === 'wide' || extra[0] === 'older')))
        ) {
          const image = extra.length
            ? await jobs.alternateImage(id, candidateId, extra[0] as 'wide' | 'older')
            : await jobs.getEvidence(id, candidateId);
          res.writeHead(200, {
            'Content-Type': 'image/png',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          return res.end(image);
        }
        if (action || encodedCandidate || extra.length)
          throw new JobError(404, 'Search not found.');
        if (req.method === 'GET') return json(res, 200, await jobs.get(id));
      }
      return json(res, 405, {
        error: 'Use the pool search controls to start or inspect a search.',
      });
    } catch (error) {
      if (error instanceof JobError) return json(res, error.status, { error: error.message });
      if (error instanceof GeocodeError)
        return json(res, error.status, { error: 'Invalid pool search request.' });
      return json(res, 503, { error: 'The local pool discovery service is unavailable.' });
    }
  };
}
