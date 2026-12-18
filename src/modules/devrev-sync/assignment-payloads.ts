import { FieldMap } from './devrev-fields';
import { assignmentKeys, responseKeys } from './devrev-keys';

/**
 * Pure builders from assessment rows to DevRev field maps for alp_assignment
 * and alp_assignment_response. No I/O here: every rule is unit-tested in
 * assignment-payloads.spec.ts, and schema-conformance.spec.ts checks every
 * field against docs/devrev/schemas/*.schema.json.
 *
 * Field names are WITHOUT the tnt__ prefix (toCustomFields adds it).
 * undefined means "don't send". Never sent: learner_profile, cohort,
 * submission_text (alp_assignment); aspire_cohort, learner_profile, cohort
 * (alp_assignment_response).
 *
 * Questions whose sync flag is off are dropped first, before anything is
 * counted, averaged, formatted or hashed, so their answers never leave the
 * service.
 */

export const AI_REVIEW_COMPLETED = 'COMPLETED';
export const ATTEMPT_SUBMITTED = 'S';

// ---------- sources ----------

/** One test–question link with what the sync needs. */
export interface QuestionSource {
  questionId: string;
  /** testQuestions.devrevQuestionNumber: the frozen original position. */
  number: number;
  text: string;
  /** questions.type (QuestionType); used by the survey sync. */
  type?: string;
  /** False for conditional (child) questions. */
  isTopLevel: boolean;
  /** The question or its section is archived: not counted in question_count. */
  archived: boolean;
  /** Test flag && link flag (&& the parent link's flag for a child question). */
  synced: boolean;
}

export interface AnswerSource {
  questionId: string;
  /** testUserAnswers.answer: a JSON string. */
  answer: string | null;
  aiScore: number | string | null;
  aiFeedback: Record<string, any> | null;
  aiReviewStatus: string | null;
  aiGeneratedAt: Date | string | null;
}

export interface AttemptSource {
  attemptId: string;
  userId: string;
  /** 'I' in progress (draft), 'S' submitted. */
  status: string;
  submittedAt: Date | string | null;
}

export interface AssignmentSource {
  testId: string;
  testTitle: string;
  cohortId: string;
  /** The LMS module (shown to learners as the week/unit). */
  moduleId: string | null;
  moduleTitle: string | null;
  questions: QuestionSource[];
  attempt: AttemptSource;
  answers: AnswerSource[];
  /** Option texts by option ID, so choice answers are sent as what was picked. */
  optionTexts?: Map<string, string>;
}

/** DevRev IDs of the parents, resolved before the payloads are built. */
export interface AssignmentRefs {
  revUserId: string;
  cohortDevrevId: string;
  enrollmentDevrevId: string;
}

/** One answered, synced question, ready to become an alp_assignment_response. */
export interface ResponseDraft {
  questionId: string;
  number: number;
  externalId: string;
  uniqueKey: string;
  title: string;
  /** Fields without alp_assignment, which is added once the parent's DevRev ID is known. */
  fields: FieldMap;
}

export interface AssignmentPayloads {
  assignment: { externalId: string; uniqueKey: string; title: string; fields: FieldMap };
  responses: ResponseDraft[];
}

// ---------- value helpers ----------

/** "Weekly Synthesis (Copy) (Copy)" -> "Weekly Synthesis". */
export function assignmentName(title: string): string {
  return (title ?? '').replace(/(\s*\(Copy\))+\s*$/i, '').trim();
}

/**
 * The learner's answer as text: the parsed `.text`, a file answer's stored
 * path, a plain string, or else the raw stored value. Empty means unanswered.
 */
export function answerText(
  raw: string | null | undefined,
  optionTexts: Map<string, string> = new Map(),
): string {
  if (raw === null || raw === undefined) return '';
  let parsed: any = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return raw.trim();
    }
  }
  if (typeof parsed === 'string') return parsed.trim();
  if (typeof parsed === 'number' || typeof parsed === 'boolean') return String(parsed);
  if (parsed && typeof parsed === 'object') {
    if (typeof parsed.text === 'string') return parsed.text.trim();
    if (typeof parsed.file === 'string') return parsed.file.trim();
    // Single/multiple choice store option IDs: send the options' texts (the ID if the option is gone).
    if (Array.isArray(parsed.selectedOptionIds)) {
      return parsed.selectedOptionIds
        .filter((id: unknown): id is string => typeof id === 'string')
        .map((id: string) => optionTexts.get(id) || id)
        .join(', ');
    }
  }
  return typeof raw === 'string' ? raw.trim() : JSON.stringify(raw);
}

function time(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const t = (value instanceof Date ? value : new Date(value)).getTime();
  return Number.isNaN(t) ? null : t;
}

export function toTimestamp(value: Date | string | null | undefined): string | undefined {
  const t = time(value);
  return t === null ? undefined : new Date(t).toISOString();
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * The AI review of this answer is complete and belongs to the current
 * submission. A review older than the latest submission (an answer edited
 * and resubmitted) doesn't count until it is redone.
 */
export function isReviewCurrent(answer: AnswerSource, attempt: AttemptSource): boolean {
  if (answer.aiReviewStatus !== AI_REVIEW_COMPLETED) return false;
  const generated = time(answer.aiGeneratedAt);
  const submitted = time(attempt.submittedAt);
  if (generated === null) return false;
  return submitted === null || generated >= submitted;
}

/**
 * aiScore exactly as stored (the agent scores "x/y": aiScore is x and
 * aiFeedback.maxScore is y). No y (e.g. a markdown reply with no score, stored
 * as 0/0) means no score, not zero.
 */
export function aiScoreOf(answer: AnswerSource): number | undefined {
  const score = Number(answer.aiScore);
  const max = Number(answer.aiFeedback?.maxScore);
  if (answer.aiScore === null || answer.aiScore === undefined || !Number.isFinite(score)) return undefined;
  if (!Number.isFinite(max) || max <= 0) return undefined;
  return score;
}

/** One line for the overall feedback: the headline, or the first line of the feedback. */
export function feedbackHeadline(feedback: Record<string, any> | null | undefined): string | undefined {
  if (!feedback) return undefined;
  const headline = typeof feedback.headline === 'string' ? feedback.headline.trim() : '';
  if (headline) return headline;
  const overall = typeof feedback.overallFeedback === 'string' ? feedback.overallFeedback : '';
  const first = overall
    .split('\n')
    .map((l) => l.replace(/[#*_>`]/g, '').trim())
    .find((l) => l.length > 0);
  if (!first) return undefined;
  return first.length > 200 ? `${first.slice(0, 197)}...` : first;
}

const items = (list: any): Array<{ title?: string; detail?: string; action?: string }> =>
  Array.isArray(list) ? list.filter((i) => i && typeof i === 'object') : [];

const bullet = (i: { title?: string; detail?: string; action?: string }) => {
  const title = (i.title ?? '').trim();
  const detail = (i.detail ?? '').trim();
  const action = (i.action ?? '').trim();
  const text = title && detail ? `${title}: ${detail}` : title || detail;
  return text ? `- ${text}${action ? ` (${action})` : ''}` : '';
};

/**
 * Per-answer feedback as markdown: headline, strengths, growth areas, next
 * steps. Falls back to the agent's whole reply when it wasn't structured.
 */
export function formatAnswerFeedback(feedback: Record<string, any> | null | undefined): string | undefined {
  if (!feedback) return undefined;
  const parts: string[] = [];
  const headline = typeof feedback.headline === 'string' ? feedback.headline.trim() : '';
  if (headline) parts.push(`**${headline}**`);
  const strengths = items(feedback.strengths).map(bullet).filter(Boolean);
  if (strengths.length) parts.push(`**Strengths**\n${strengths.join('\n')}`);
  const growth = items(feedback.areasForImprovement).map(bullet).filter(Boolean);
  if (growth.length) parts.push(`**Growth areas**\n${growth.join('\n')}`);
  const next = typeof feedback.nextSteps === 'string' ? feedback.nextSteps.trim() : '';
  if (next) parts.push(`**Next steps**\n${next}`);
  if (parts.length > 0 && (headline || strengths.length || growth.length)) return parts.join('\n\n');
  const overall = typeof feedback.overallFeedback === 'string' ? feedback.overallFeedback.trim() : '';
  return overall || (parts.length ? parts.join('\n\n') : undefined);
}

// ---------- question numbering ----------

/** A test–question link, for numbering. Archived and excluded links are included. */
export interface NumberingLink {
  testQuestionId: string;
  questionId: string;
  sectionOrdering: number;
  ordering: number;
  /** For a conditional question: its parent question's ID. */
  parentQuestionId: string | null;
  devrevQuestionNumber: number | null;
}

/**
 * Numbers for the links that don't have one yet. Existing numbers never
 * change; new ones continue after the highest, in hierarchy order: section
 * by section, each top-level question followed by its conditional children.
 * Excluded and archived questions are numbered too, so excluding a question
 * leaves a gap instead of renumbering the others.
 */
export function assignQuestionNumbers(links: NumberingLink[]): Map<string, number> {
  const byOrder = (a: NumberingLink, b: NumberingLink) =>
    a.sectionOrdering - b.sectionOrdering ||
    a.ordering - b.ordering ||
    a.testQuestionId.localeCompare(b.testQuestionId);

  const topLevelQuestionIds = new Set(links.filter((l) => !l.parentQuestionId).map((l) => l.questionId));
  const children = new Map<string, NumberingLink[]>();
  const ordered: NumberingLink[] = [];
  const orphans: NumberingLink[] = [];
  for (const link of links) {
    if (!link.parentQuestionId) continue;
    if (topLevelQuestionIds.has(link.parentQuestionId)) {
      const list = children.get(link.parentQuestionId) ?? [];
      list.push(link);
      children.set(link.parentQuestionId, list);
    } else {
      orphans.push(link);
    }
  }
  for (const top of links.filter((l) => !l.parentQuestionId).sort(byOrder)) {
    ordered.push(top, ...(children.get(top.questionId) ?? []).sort(byOrder));
  }
  ordered.push(...orphans.sort(byOrder));

  let next = links.reduce((max, l) => Math.max(max, l.devrevQuestionNumber ?? 0), 0);
  const assigned = new Map<string, number>();
  for (const link of ordered) {
    if (link.devrevQuestionNumber === null || link.devrevQuestionNumber === undefined) {
      assigned.set(link.testQuestionId, ++next);
    }
  }
  return assigned;
}

// ---------- builders ----------

/**
 * Both payloads for one learner's latest attempt at one test in one cohort.
 * Only synced questions are considered; unanswered questions get no response.
 */
export function buildAssignmentPayloads(
  source: AssignmentSource,
  refs: AssignmentRefs,
): AssignmentPayloads {
  const { attempt } = source;
  const userId = attempt.userId;
  const submitted = attempt.status === ATTEMPT_SUBMITTED;
  const name = assignmentName(source.testTitle);

  // Excluded questions stop here: nothing below sees them or their answers.
  const synced = source.questions.filter((q) => q.synced);
  const syncedById = new Map(synced.map((q) => [q.questionId, q]));

  const answered = source.answers
    .map((a) => ({ answer: a, question: syncedById.get(a.questionId), text: answerText(a.answer, source.optionTexts) }))
    .filter(
      (x): x is { answer: AnswerSource; question: QuestionSource; text: string } =>
        !!x.question && x.text !== '',
    )
    .sort((x, y) => x.question.number - y.question.number);

  const reviewed = answered.filter((x) => isReviewCurrent(x.answer, attempt));
  const allReviewed = submitted && answered.length > 0 && reviewed.length === answered.length;
  const scores = reviewed.map((x) => aiScoreOf(x.answer));
  const allScored = allReviewed && scores.every((s) => s !== undefined);

  const keys = assignmentKeys(userId, source.cohortId, source.testId);
  const assignmentFields: FieldMap = {
    rev_user: refs.revUserId,
    aspire_cohort: refs.cohortDevrevId,
    alp_enrollment: refs.enrollmentDevrevId,
    external_id: keys.externalId,
    aspire_user_id: userId,
    // assignment_code: clones keep no link to their source test, so there is
    // no cross-cohort code yet; left out ("may be empty until codes are assigned").
    assignment_name: name || undefined,
    module_id: source.moduleId ?? undefined,
    module_title: source.moduleTitle ?? undefined,
    question_count: synced.filter((q) => q.isTopLevel && !q.archived).length,
    questions_answered: answered.filter((x) => x.question.isTopLevel && !x.question.archived).length,
    submitted,
    submitted_at: submitted ? toTimestamp(attempt.submittedAt) : undefined,
    ai_score: allScored
      ? round1((scores as number[]).reduce((sum, s) => sum + s, 0))
      : undefined,
    ai_feedback: allReviewed
      ? reviewed
          .map((x) => {
            const headline = feedbackHeadline(x.answer.aiFeedback);
            return headline ? `Q${x.question.number}: ${headline}` : '';
          })
          .filter(Boolean)
          .join('\n') || undefined
      : undefined,
  };

  const responses: ResponseDraft[] = answered.map(({ answer, question, text }) => {
    const rKeys = responseKeys(userId, source.cohortId, source.testId, question.number);
    const current = isReviewCurrent(answer, attempt);
    return {
      questionId: question.questionId,
      number: question.number,
      externalId: rKeys.externalId,
      uniqueKey: rKeys.uniqueKey,
      title: `${name || source.testId} · Q${question.number} · ${userId}`,
      fields: {
        rev_user: refs.revUserId,
        external_id: rKeys.externalId,
        aspire_user_id: userId,
        assignment_name: name || undefined,
        question_number: question.number,
        question_text: question.text || undefined,
        answer: text,
        ai_score: current ? aiScoreOf(answer) : undefined,
        ai_feedback: current ? formatAnswerFeedback(answer.aiFeedback) : undefined,
      },
    };
  });

  return {
    assignment: {
      externalId: keys.externalId,
      uniqueKey: keys.uniqueKey,
      title: `${name || source.testId} · ${userId}`,
      fields: assignmentFields,
    },
    responses,
  };
}

/** A response's fields once its parent alp_assignment has a DevRev ID. */
export function withAssignmentRef(draft: ResponseDraft, assignmentDevrevId: string): FieldMap {
  return { ...draft.fields, alp_assignment: assignmentDevrevId };
}
