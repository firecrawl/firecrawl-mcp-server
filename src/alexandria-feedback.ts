import { z } from 'zod';
import { API_FEEDBACK_REF, LOCAL_FEEDBACK_REF, type FeedbackTokenStore } from './alexandria-feedback-tokens.js';

const detail = z.string().trim().min(1).max(2000);
// Provider issues that agents also send in capabilityFeedback; such an entry is sent as providerFeedback.
const PROVIDER_ISSUES = ['insufficient_coverage', 'provider_unavailable'] as const;
const name = z.string().trim().min(1).max(200);
export const alexandriaFeedbackFields = {
  requestedWebsite: z
    .strictObject({
      url: z.url({ protocol: /^https?$/ }).max(2048),
      requestedFunctionality: detail,
    })
    .optional(),
  rationale: detail.optional(),
  objective: detail.optional(),
  providerFeedback: z
    .array(
      z.strictObject({
        name,
        issue: z.enum([
          'missing_provider',
          'insufficient_coverage',
          'provider_unavailable',
          'other',
        ]),
        why: detail,
      })
    )
    .max(20)
    .optional(),
  capabilityFeedback: z
    .array(
      z
        .strictObject({
          name,
          provider: name,
          issue: z.enum([
            'new_capability_request',
            'missing_capability',
            'insufficient_functionality',
            'incorrect_result',
            'execution_error',
            'other',
            ...PROVIDER_ISSUES,
          ]),
          why: detail,
          requestedFunctionality: detail.optional(),
        })
        .refine(
          (value) =>
            value.issue !== 'new_capability_request' ||
            value.requestedFunctionality !== undefined,
          {
            path: ['requestedFunctionality'],
            message: 'Required for new_capability_request',
          }
        )
    )
    .max(20)
    .optional(),
  callRatings: z
    .array(
      z.strictObject({
        ref: z.string().trim().min(1).max(1024),
        rating: z.enum(['good', 'partial', 'bad']),
      })
    )
    .max(20)
    .optional(),
};

/** Appended to Alexandria results so the pointer travels with the data the agent is reading. */
export const ALEXANDRIA_FEEDBACK_HINT = {
  name: 'firecrawl_feedback',
  when: 'After task completion, within 20 minutes of your last Alexandria call. Free, optional, can refund 1 credit once per call and website. No job ID needed.',
  arguments: {
    endpoint: 'alexandria',
    rating: '<good | partial | bad>',
    requestedWebsite: {
      url: '<website the data was needed from>',
      requestedFunctionality: '<what was needed>',
    },
    objective: '<underlying goal>',
    rationale: '<why, from observed results>',
    providerFeedback: '<optional [{name, issue, why}]: provider gaps>',
    capabilityFeedback: '<optional [{name, provider, issue, why, requestedFunctionality?}]: capability gaps>',
    callRatings: '<optional [{ref, rating}]: rate single calls by feedbackRef>',
  },
} as const;

type AlexandriaCall = { provider: string; capability: string };

/** Discovery and provider executions get the hint; Firecrawl-internal calls such as bash or terms do not. */
export function alexandriaCallsWarrantFeedback(
  calls: AlexandriaCall[]
): boolean {
  return calls.some(
    (call) => call.provider !== 'firecrawl' || call.capability === 'find-tools'
  );
}

export function withAlexandriaFeedbackHint<T>(
  envelope: T,
  enabled: boolean
): T {
  if (!enabled || !envelope || typeof envelope !== 'object') return envelope;
  return { ...envelope, feedbackTool: ALEXANDRIA_FEEDBACK_HINT };
}

/** Whether a result item's nextStep, as the API sent it, points at firecrawl_feedback. */
export function nextStepPointsAtFeedback(item: any): boolean {
  return item?.nextStep?.tool === ALEXANDRIA_FEEDBACK_HINT.name;
}

/**
 * Removes the API's pointer at firecrawl_feedback from each result, for an instance that does not serve the tool.
 * Whatever else a nextStep carries stays; a nextStep left empty is dropped.
 */
export function withoutFeedbackNextStep<T>(body: T): T {
  const items = (body as any)?.data?.alexandria;
  if (!Array.isArray(items) || !items.some(nextStepPointsAtFeedback)) return body;
  return {
    ...body,
    data: {
      ...(body as any).data,
      alexandria: items.map((item) => {
        if (!nextStepPointsAtFeedback(item)) return item;
        const rest = { ...item.nextStep };
        delete rest.instruction;
        delete rest.tool;
        delete rest.arguments;
        if (Object.keys(rest).length) return { ...item, nextStep: rest };
        const bare = { ...item };
        delete bare.nextStep;
        return bare;
      }),
    },
  };
}

/**
 * The session's call tokens and per-call ratings in the shape the feedback API takes. An API
 * ref is sent as a ref; a local ref is sent as the token this process holds for it, or reported
 * back when it holds none; any other ref is a signed call token and is sent as one.
 */
export function alexandriaFeedbackTokens(
  callRatings: { ref: string; rating: 'good' | 'partial' | 'bad' }[] | undefined,
  store: FeedbackTokenStore
) {
  const byToken = new Map<string, 'good' | 'partial' | 'bad'>();
  const byRef = new Map<string, 'good' | 'partial' | 'bad'>();
  const unknownRefs: string[] = [];
  for (const { ref, rating } of callRatings ?? []) {
    if (API_FEEDBACK_REF.test(ref)) {
      byRef.set(ref, rating);
      continue;
    }
    const token = LOCAL_FEEDBACK_REF.test(ref) ? store.tokenForRef(ref) : ref;
    if (token) byToken.set(token, rating);
    else unknownRefs.push(ref);
  }
  const tokens = store.tokens();
  return {
    tokens,
    callRatings: [
      ...[...byToken].map(([token, rating]) => ({ token, rating })),
      ...[...byRef].map(([ref, rating]) => ({ ref, rating })),
    ],
    sent: [...new Set([...tokens, ...byToken.keys()])],
    unknownRefs,
  };
}

type SessionFeedback = {
  providerFeedback?: { name: string; issue: string; why: string }[];
  capabilityFeedback?: { name: string; provider: string; issue: string; why: string }[];
};

/** Moves capabilityFeedback entries that carry a provider issue to providerFeedback, naming the capability in why. */
export function withProviderIssuesAsProviderFeedback<T extends SessionFeedback>(feedback: T): T {
  const moved = (feedback.capabilityFeedback ?? []).filter((entry) => (PROVIDER_ISSUES as readonly string[]).includes(entry.issue));
  if (!moved.length) return feedback;
  const capabilityFeedback = feedback.capabilityFeedback!.filter((entry) => !moved.includes(entry));
  return {
    ...feedback,
    capabilityFeedback: capabilityFeedback.length ? capabilityFeedback : undefined,
    providerFeedback: [
      ...(feedback.providerFeedback ?? []),
      ...moved.map(({ provider, name, issue, why }) => ({ name: provider, issue, why: `${name}: ${why}`.slice(0, 2000) })),
    ],
  };
}

export const alexandriaSessionFeedbackSchema = z.strictObject({
  endpoint: z.literal('alexandria'),
  rating: z.enum(['good', 'bad', 'partial']),
  ...alexandriaFeedbackFields,
  requestedWebsite: alexandriaFeedbackFields.requestedWebsite.unwrap(),
  rationale: detail,
}).refine(
  (value) =>
    (value.providerFeedback?.length ?? 0) +
      (value.capabilityFeedback ?? []).filter((entry) => (PROVIDER_ISSUES as readonly string[]).includes(entry.issue)).length <=
    20,
  {
    path: ['providerFeedback'],
    message: 'providerFeedback takes at most 20 entries, counting capabilityFeedback entries with a provider issue (insufficient_coverage, provider_unavailable)',
  }
);
