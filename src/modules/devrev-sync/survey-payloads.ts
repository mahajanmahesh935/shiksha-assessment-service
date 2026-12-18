import {
  ATTEMPT_SUBMITTED,
  AnswerSource,
  AttemptSource,
  QuestionSource,
  answerText,
  assignmentName,
  toTimestamp,
} from './assignment-payloads';
import { FieldMap } from './devrev-fields';
import { surveyAnswerKeys, surveySubmissionKeys } from './devrev-keys';

/**
 * Pure builders from assessment rows to DevRev field maps for
 * elp_survey_submission and elp_survey_answer (ELP survey forms: tests with
 * contextType PATHWAY and no contextId). No I/O here; see survey-payloads.spec.ts
 * and schema-conformance.spec.ts.
 *
 * As for assignments, questions whose sync flag is off are dropped before
 * anything is counted or formatted, so their answers never leave the service.
 */

export type SurveyQuestionType = 'Single Choice' | 'Multiple Choice' | 'Rating' | 'Written' | 'File';

export interface SurveySource {
  testId: string;
  testTitle: string;
  questions: QuestionSource[];
  attempt: AttemptSource;
  answers: AnswerSource[];
  /** questionOptions.text by questionOptionId, for the synced questions. */
  optionTexts: Map<string, string>;
}

export interface SurveyAnswerDraft {
  questionId: string;
  number: number;
  externalId: string;
  uniqueKey: string;
  title: string;
  /** Fields without elp_survey_submission, added once the parent's DevRev ID is known. */
  fields: FieldMap;
}

export interface SurveyPayloads {
  submission: { externalId: string; uniqueKey: string; title: string; fields: FieldMap };
  answers: SurveyAnswerDraft[];
}

/** DevRev's question_type for an assessment QuestionType. */
export function surveyQuestionType(type: string | null | undefined): SurveyQuestionType {
  switch (type) {
    case 'mcq':
    case 'true_false':
    case 'dropdown':
      return 'Single Choice';
    case 'multiple_answer':
    case 'checkbox':
      return 'Multiple Choice';
    case 'rating':
      return 'Rating';
    case 'file':
      return 'File';
    default:
      // subjective, essay, fill_blank, match and anything new.
      return 'Written';
  }
}

export interface SurveyAnswerValue {
  questionType: SurveyQuestionType;
  /** Choice questions: the picked options' texts. */
  selectedOptions?: string[];
  /** Rating questions: the chosen number. */
  rating?: number;
  /** Readable answer for every type; '' means unanswered. */
  text: string;
}

function parse(raw: string | null | undefined): any {
  if (raw === null || raw === undefined) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

const INTEGER = /^-?\d+$/;

/**
 * One stored answer (testUserAnswers.answer, a JSON string) in DevRev's terms.
 * Choice answers store option IDs ({selectedOptionIds}); those become the
 * options' texts. A rating is its option's text when that is a whole number,
 * or the legacy {rating} value.
 */
export function surveyAnswerValue(
  type: string | null | undefined,
  raw: string | null | undefined,
  optionTexts: Map<string, string>,
): SurveyAnswerValue {
  const questionType = surveyQuestionType(type);
  const parsed = parse(raw);
  const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  const picked: string[] = (Array.isArray(obj.selectedOptionIds) ? obj.selectedOptionIds : [])
    .map((id: unknown) => (typeof id === 'string' ? optionTexts.get(id) : undefined))
    .filter((t: string | undefined): t is string => !!t);

  if (questionType === 'Single Choice' || questionType === 'Multiple Choice') {
    const selected = questionType === 'Single Choice' ? picked.slice(0, 1) : picked;
    return { questionType, selectedOptions: selected.length ? selected : undefined, text: selected.join(', ') };
  }

  if (questionType === 'Rating') {
    let rating: number | undefined;
    if (picked.length && INTEGER.test(picked[0])) rating = Number(picked[0]);
    else if (typeof obj.rating === 'number' && Number.isFinite(obj.rating)) rating = Math.round(obj.rating);
    const text = rating !== undefined ? String(rating) : picked.join(', ');
    return { questionType, rating, text };
  }

  if (questionType === 'Written') {
    if (Array.isArray(obj.blanks)) {
      return { questionType, text: obj.blanks.filter((b: unknown) => typeof b === 'string' && b.trim()).join(', ') };
    }
    if (Array.isArray(obj.matches)) {
      const pairs = obj.matches
        .filter((m: any) => m && typeof m === 'object')
        .map((m: any) => `${optionTexts.get(m.optionId) ?? ''} → ${m.matchWith ?? ''}`.trim())
        .filter((p: string) => p !== '→');
      return { questionType, text: pairs.join('; ') };
    }
  }

  return { questionType, text: answerText(raw, optionTexts) };
}

/**
 * Both payloads for one learner's latest attempt at one survey form.
 * Only synced questions are considered; unanswered questions get no answer record.
 */
export function buildSurveyPayloads(source: SurveySource, revUserId: string): SurveyPayloads {
  const { attempt } = source;
  const userId = attempt.userId;
  const submitted = attempt.status === ATTEMPT_SUBMITTED;
  const formName = assignmentName(source.testTitle);

  // Excluded questions stop here: nothing below sees them or their answers.
  const synced = source.questions.filter((q) => q.synced);
  const syncedById = new Map(synced.map((q) => [q.questionId, q]));

  const answered = source.answers
    .map((a) => {
      const question = syncedById.get(a.questionId);
      return { question, value: question ? surveyAnswerValue(question.type, a.answer, source.optionTexts) : null };
    })
    .filter((x): x is { question: QuestionSource; value: SurveyAnswerValue } => !!x.question && !!x.value?.text)
    .sort((x, y) => x.question.number - y.question.number);

  const keys = surveySubmissionKeys(userId, source.testId);
  const submissionFields: FieldMap = {
    rev_user: revUserId,
    external_id: keys.externalId,
    aspire_user_id: userId,
    form_id: source.testId,
    form_name: formName || undefined,
    question_count: synced.filter((q) => q.isTopLevel && !q.archived).length,
    questions_answered: answered.filter((x) => x.question.isTopLevel && !x.question.archived).length,
    submitted,
    submitted_at: submitted ? toTimestamp(attempt.submittedAt) : undefined,
  };

  const answers: SurveyAnswerDraft[] = answered.map(({ question, value }) => {
    const aKeys = surveyAnswerKeys(userId, source.testId, question.number);
    return {
      questionId: question.questionId,
      number: question.number,
      externalId: aKeys.externalId,
      uniqueKey: aKeys.uniqueKey,
      title: `${formName || source.testId} · Q${question.number} · ${userId}`,
      fields: {
        rev_user: revUserId,
        external_id: aKeys.externalId,
        aspire_user_id: userId,
        form_name: formName || undefined,
        question_number: question.number,
        question_text: question.text || undefined,
        question_type: value.questionType,
        selected_options: value.selectedOptions,
        rating: value.rating,
        answer: value.text,
      },
    };
  });

  return {
    submission: {
      externalId: keys.externalId,
      uniqueKey: keys.uniqueKey,
      title: `${formName || source.testId} · ${userId}`,
      fields: submissionFields,
    },
    answers,
  };
}

/** An answer's fields once its parent elp_survey_submission has a DevRev ID. */
export function withSubmissionRef(draft: SurveyAnswerDraft, submissionDevrevId: string): FieldMap {
  return { ...draft.fields, elp_survey_submission: submissionDevrevId };
}
