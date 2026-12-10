import { readFileSync } from 'fs';
import { join } from 'path';
import {
  AnswerSource,
  AssignmentSource,
  buildAssignmentPayloads,
  withAssignmentRef,
} from './assignment-payloads';
import { FieldMap } from './devrev-fields';
import { cohortKeys, enrollmentKeys } from './devrev-keys';
import { buildSurveyPayloads, SurveySource, withSubmissionRef } from './survey-payloads';

/**
 * Every field each builder can send, checked against the final DevRev schemas
 * in docs/devrev/schemas: the name exists and isn't in deleted_fields, and
 * the value has the schema's type. A failure here would be a
 * field_not_in_schema or type error in DevRev.
 */

const SCHEMA_DIR = join(__dirname, '../../../docs/devrev/schemas');

interface SchemaField {
  name: string;
  field_type: string;
  base_type?: string;
  allowed_values?: string[];
  id_type?: string[];
}
interface Schema {
  leaf_type: string;
  fields: SchemaField[];
  deleted_fields?: string[];
}

const schema = (name: string): Schema =>
  JSON.parse(readFileSync(join(SCHEMA_DIR, `${name}.schema.json`), 'utf8'));

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

function violations(payload: FieldMap, target: Schema): string[] {
  const fields = new Map(target.fields.map((f) => [f.name, f]));
  const problems: string[] = [];
  for (const [name, value] of Object.entries(payload)) {
    if (value === undefined || value === null || value === '') continue;
    if (target.deleted_fields?.includes(name)) {
      problems.push(`${name} is a deleted field`);
      continue;
    }
    const field = fields.get(name);
    if (!field) {
      problems.push(`${name} is not in the ${target.leaf_type} schema`);
      continue;
    }
    const problem = typeProblem(field, value);
    if (problem) problems.push(`${name}: ${problem}`);
  }
  return problems;
}

function typeProblem(field: SchemaField, value: unknown): string | null {
  const type = field.field_type === 'array' ? field.base_type : field.field_type;
  const values = field.field_type === 'array' ? value : [value];
  if (!Array.isArray(values)) return `expected an array, got ${typeof value}`;
  for (const v of values) {
    switch (type) {
      case 'tokens':
      case 'text':
      case 'rich_text':
        if (typeof v !== 'string') return `expected a string, got ${typeof v}`;
        break;
      case 'bool':
        if (typeof v !== 'boolean') return `expected a boolean, got ${typeof v}`;
        break;
      case 'int':
        if (!Number.isInteger(v)) return `expected an int, got ${v}`;
        break;
      case 'double':
        if (typeof v !== 'number' || !Number.isFinite(v)) return `expected a number, got ${v}`;
        break;
      case 'timestamp':
        if (typeof v !== 'string' || !TIMESTAMP.test(v)) return `expected an ISO timestamp, got ${v}`;
        break;
      case 'id':
        if (typeof v !== 'string' || !v.startsWith('don:')) return `expected a DevRev id, got ${v}`;
        break;
      case 'enum':
        if (!field.allowed_values?.includes(v as string)) return `${v} is not an allowed value`;
        break;
      default:
        return `unhandled field type ${type}`;
    }
  }
  return null;
}

const refs = {
  revUserId: 'don:identity:dvrv-us-1:devu/1',
  cohortDevrevId: 'don:core:dvrv-us-1:devo/1:custom_object/aspire_cohort/1',
  enrollmentDevrevId: 'don:core:dvrv-us-1:devo/1:custom_object/alp_enrollment/1',
};
const ASSIGNMENT_ID = 'don:core:dvrv-us-1:devo/1:custom_object/alp_assignment/1';

/** Every field populated: submitted, fully reviewed, all questions answered. */
function fullSource(): AssignmentSource {
  const reviewed = (questionId: string, text: string): AnswerSource => ({
    questionId,
    answer: JSON.stringify({ text }),
    aiScore: 6,
    aiFeedback: {
      maxScore: 8,
      headline: 'Clear and specific',
      strengths: [{ title: 'Focus', detail: 'One goal' }],
      areasForImprovement: [{ title: 'Dates', detail: 'Add a deadline' }],
      nextSteps: 'Share it',
    },
    aiReviewStatus: 'COMPLETED',
    aiGeneratedAt: new Date('2026-11-20T11:00:00Z'),
  });
  return {
    testId: 't1',
    testTitle: 'Assignment 1.1 (Copy)',
    cohortId: 'c1',
    moduleId: 'm1',
    moduleTitle: 'Week 1',
    questions: [
      { questionId: 'q1', number: 1, text: 'Q one', isTopLevel: true, archived: false, synced: true },
      { questionId: 'q2', number: 2, text: 'Q two', isTopLevel: true, archived: false, synced: false },
      { questionId: 'q3', number: 3, text: 'Q three', isTopLevel: true, archived: false, synced: true },
    ],
    attempt: { attemptId: 'a1', userId: 'u1', status: 'S', submittedAt: new Date('2026-11-20T10:00:00Z') },
    answers: [reviewed('q1', 'one'), reviewed('q2', 'two'), reviewed('q3', 'three')],
  };
}

describe('DevRev schema conformance', () => {
  const assignmentSchema = schema('alp_assignment');
  const responseSchema = schema('alp_assignment_response');
  const { assignment, responses } = buildAssignmentPayloads(fullSource(), refs);
  const responseFields = responses.map((r) => withAssignmentRef(r, ASSIGNMENT_ID));

  it('alp_assignment: every field fits the schema', () => {
    expect(violations(assignment.fields, assignmentSchema)).toEqual([]);
  });

  it('alp_assignment_response: every field fits the schema', () => {
    expect(responseFields.length).toBe(2);
    for (const fields of responseFields) expect(violations(fields, responseSchema)).toEqual([]);
  });

  it('alp_assignment: sends every schema field except the ones left out on purpose', () => {
    const sent = Object.keys(assignment.fields).filter((k) => assignment.fields[k] !== undefined);
    const notSent = assignmentSchema.fields.map((f) => f.name).filter((n) => !sent.includes(n));
    // assignment_code: no source yet. submission_text: legacy, never used.
    expect(notSent.sort()).toEqual(['assignment_code', 'submission_text']);
  });

  it('alp_assignment_response: sends every schema field except assignment_code', () => {
    const fields = responseFields[0];
    const sent = Object.keys(fields).filter((k) => fields[k] !== undefined);
    const notSent = responseSchema.fields.map((f) => f.name).filter((n) => !sent.includes(n));
    expect(notSent).toEqual(['assignment_code']);
  });

  it('never sends deleted fields or the cohort name', () => {
    for (const name of [...(assignmentSchema.deleted_fields ?? []), 'cohort', 'submission_text']) {
      expect(assignment.fields).not.toHaveProperty(name);
    }
    for (const fields of responseFields) {
      for (const name of [...(responseSchema.deleted_fields ?? []), 'cohort']) {
        expect(fields).not.toHaveProperty(name);
      }
    }
    expect(responseSchema.deleted_fields).toEqual(expect.arrayContaining(['aspire_cohort', 'learner_profile']));
  });

  it('references point at the right record types', () => {
    const idTypes = (s: Schema, name: string) => s.fields.find((f) => f.name === name)?.id_type;
    expect(idTypes(assignmentSchema, 'rev_user')).toEqual(['revu']);
    expect(idTypes(assignmentSchema, 'aspire_cohort')).toEqual(['custom_object.aspire_cohort']);
    expect(idTypes(assignmentSchema, 'alp_enrollment')).toEqual(['custom_object.alp_enrollment']);
    expect(idTypes(responseSchema, 'alp_assignment')).toEqual(['custom_object.alp_assignment']);
  });

  it('parent stubs (DEVREV_SYNC_CREATE_PARENTS) fit their schemas', () => {
    const cohort = { external_id: cohortKeys('c1').externalId, cohort_id: 'c1' };
    expect(violations(cohort, schema('aspire_cohort'))).toEqual([]);
    const enrollment = {
      external_id: enrollmentKeys('u1', 'c1').externalId,
      aspire_user_id: 'u1',
      rev_user: refs.revUserId,
      aspire_cohort: refs.cohortDevrevId,
    };
    expect(violations(enrollment, schema('alp_enrollment'))).toEqual([]);
  });

  it('the checker itself catches unknown, deleted and mistyped fields', () => {
    expect(
      violations(
        { nope: 'x', learner_profile: 'don:x', question_count: 1.5, submitted: 'yes', submitted_at: '2026-01-01' },
        assignmentSchema,
      ),
    ).toEqual([
      'nope is not in the alp_assignment schema',
      'learner_profile is a deleted field',
      'question_count: expected an int, got 1.5',
      'submitted: expected a boolean, got string',
      'submitted_at: expected an ISO timestamp, got 2026-01-01',
    ]);
  });

  describe('ELP survey', () => {
    const submissionSchema = schema('elp_survey_submission');
    const answerSchema = schema('elp_survey_answer');
    const SUBMISSION_ID = 'don:core:dvrv-us-1:devo/1:custom_object/elp_survey_submission/1';
    const q = (questionId: string, number: number, type: string) => ({
      questionId, number, text: `Q ${number}`, type, isTopLevel: true, archived: false, synced: true,
    });
    const a = (questionId: string, answer: unknown): AnswerSource => ({
      questionId, answer: JSON.stringify(answer), aiScore: null, aiFeedback: null, aiReviewStatus: null, aiGeneratedAt: null,
    });
    const source: SurveySource = {
      testId: 't1',
      testTitle: 'ELP Survey 2026 H1',
      questions: [q('q1', 1, 'mcq'), q('q2', 2, 'checkbox'), q('q3', 3, 'rating'), q('q4', 4, 'subjective'), q('q5', 5, 'file')],
      attempt: { attemptId: 'a1', userId: 'u1', status: 'S', submittedAt: new Date('2026-11-20T10:00:00Z') },
      answers: [
        a('q1', { selectedOptionIds: ['o1'] }),
        a('q2', { selectedOptionIds: ['o2', 'o3'] }),
        a('q3', { selectedOptionIds: ['o4'] }),
        a('q4', { text: 'Started a business' }),
        a('q5', { file: 'https://bucket/f.pdf' }),
      ],
      optionTexts: new Map([['o1', 'Employed'], ['o2', 'Mentoring'], ['o3', 'Training'], ['o4', '4']]),
    };
    const { submission, answers } = buildSurveyPayloads(source, refs.revUserId);
    const answerFields = answers.map((d) => withSubmissionRef(d, SUBMISSION_ID));

    it('elp_survey_submission: every field fits the schema, and every field is sent', () => {
      expect(violations(submission.fields, submissionSchema)).toEqual([]);
      const sent = Object.keys(submission.fields).filter((k) => submission.fields[k] !== undefined);
      expect(submissionSchema.fields.map((f) => f.name).filter((n) => !sent.includes(n))).toEqual([]);
    });

    it('elp_survey_answer: every field fits the schema; each schema field is sent for some question type', () => {
      expect(answerFields.length).toBe(5);
      for (const fields of answerFields) expect(violations(fields, answerSchema)).toEqual([]);
      const sent = new Set(answerFields.flatMap((f) => Object.keys(f).filter((k) => f[k] !== undefined)));
      expect(answerSchema.fields.map((f) => f.name).filter((n) => !sent.has(n))).toEqual([]);
    });

    it('references point at the right record types', () => {
      const idTypes = (s: Schema, name: string) => s.fields.find((f) => f.name === name)?.id_type;
      expect(idTypes(submissionSchema, 'rev_user')).toEqual(['revu']);
      expect(idTypes(answerSchema, 'elp_survey_submission')).toEqual(['custom_object.elp_survey_submission']);
    });
  });
});
