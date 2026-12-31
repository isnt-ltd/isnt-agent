export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export interface Provenance {
  source: 'synthetic' | 'configured'; sourceId: string; version: string;
  capturedAt: string; digest: string;
}
export interface LookupRecord {
  id: string; label: string; description: string; serviceId: string; entityType: string;
  provenance: Provenance;
}
export type FieldValue =
  | { kind: 'text'; value: string }
  | { kind: 'number'; value: number; unit?: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'date'; value: string }
  | { kind: 'enum'; value: string }
  | { kind: 'lookup'; value: LookupRecord | null }
  | { kind: 'custom'; schemaId: string; value: JsonValue };
export interface ReviewField {
  id: string; label: string; kind: FieldValue['kind']; current: FieldValue; suggested: FieldValue;
  rationale: string; required?: boolean; min?: number; max?: number; step?: number;
  choices?: { value: string; label: string }[]; lookupServiceId?: string;
  evidence: EvidenceReference[]; evidenceRequired?: boolean;
}
export interface EvidenceReference { artifactId: string; regionId?: string; quote?: string }
export interface ArtifactRegion { id: string; label: string; x: number; y: number; width: number; height: number }
export interface VisualArtifact {
  id: string; kind: 'image' | 'document' | 'webpage'; title: string; revision: string;
  available: boolean; src: string; alt: string; width: number; height: number; transcript: string;
  provenance: Provenance; regions: ArtifactRegion[]; pageNumber?: number; pageCount?: number;
  pageUrl?: string; // Display metadata; never navigate or fetch this URL automatically.
}
export interface ReviewComparison { id: string; title: string; alignment?: 'aligned' | 'unverified'; before: VisualArtifact; suggested: VisualArtifact }
export interface ReviewCase {
  id: string; revision: number; title: string; summary: string;
  status: 'pending' | 'escalated' | 'completed'; createdAt: string; workflow: string;
  proposal: { sessionId: string; turnId: string; toolCallId?: string; modelVersion: string; inputDigest: string };
  fields: ReviewField[]; comparisons: ReviewComparison[];
}
export type FieldAction = 'accept' | 'correct' | 'reject' | 'defer';
export interface FieldDecisionInput {
  fieldId: string; action: FieldAction; correctedValue?: FieldValue;
  reason?: string; evidenceIds: string[];
}
export interface SubmitReviewDecision {
  requestId: string; reviewId: string; expectedRevision: number;
  disposition: 'resolve' | 'escalate'; fields: FieldDecisionInput[]; reason?: string;
}
export interface FeedbackField {
  fieldId: string; label: string; kind: FieldValue['kind']; action: FieldAction;
  before: { current: FieldValue; suggested: FieldValue }; after: FieldValue;
  reason?: string; evidence: { artifactId: string; provenance: Provenance }[];
}
export interface ReviewFeedback {
  id: string; requestId: string; reviewId: string; reviewRevision: number; reviewTitle: string;
  outcome: 'accepted' | 'corrected' | 'rejected' | 'mixed' | 'escalated'; fields: FeedbackField[];
  reason?: string; actor: { id: string; displayName: string; source: 'synthetic' | 'configured' };
  recordedAt: string; proposal: ReviewCase['proposal']; scope: 'single-review';
  ruleStatus: 'observation-only';
}
export interface ReviewerAuthorization {
  actorId: string; displayName: string; source: 'synthetic' | 'configured';
  canReview: boolean; scope: string; reason: string;
}
export interface ToolService {
  id: string; name: string; description: string; kind: 'lookup' | 'comparison' | 'ocr';
  mode: 'synthetic' | 'configured' | 'unavailable'; availableToTools: boolean;
  reviewPolicy: string; dataScope: string; lookup?: { entityType: string; searchableFields: string[]; version: string };
}
export interface LookupSearchRequest { serviceId: string; query: string; limit: number; cursor?: string }
export interface LookupSearchResult { records: LookupRecord[]; queryId: string; nextCursor?: string }
export interface EvaluationAssertion {
  id: string; label: string; status: 'pass' | 'fail' | 'skipped'; expected: string; observed: string;
  reason?: string; provenance: Provenance;
}
export interface EvaluationRun {
  id: string; label: string; mode: 'illustrative' | 'executed'; recordedAt: string;
  datasetVersion: string; modelVersion: string; rubric: string; assertions: EvaluationAssertion[];
}
export interface OperatorSnapshot {
  reviews: ReviewCase[]; feedback: ReviewFeedback[]; services: ToolService[];
  evaluations: EvaluationRun[]; authorization: ReviewerAuthorization;
}
/** A host must authorize writes independently of its tool/service inventory. */
export interface OperatorClient {
  getSnapshot(signal?: AbortSignal): Promise<OperatorSnapshot>;
  searchLookup(request: LookupSearchRequest, signal?: AbortSignal): Promise<LookupSearchResult>;
  recordDecision(request: SubmitReviewDecision, signal?: AbortSignal): Promise<{ review: ReviewCase; feedback: ReviewFeedback }>;
}
export interface FeedbackMetrics {
  queueSize: number; escalated: number; completedReviews: number;
  correctedFields: number; acceptedFields: number; rejectedFields: number; adjudicatedFields: number;
  agreement: number | null; evaluationPassed: number; evaluationEligible: number; evaluationSkipped: number;
  evaluationAccuracy: number | null;
}

export type ValueValidatorRegistry = Record<string, (value: JsonValue) => string | undefined>;
