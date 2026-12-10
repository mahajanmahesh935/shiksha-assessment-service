import { AnswerSource, QuestionSource } from './assignment-payloads';
import {
  buildSurveyPayloads,
  SurveySource,
  surveyAnswerValue,
  surveyQuestionType,
  withSubmissionRef,
} from './survey-payloads';

const options = new Map([
  ['o1', 'Employed'],
  ['o2', 'Mentoring'],
  ['o3', 'Training'],
  ['r4', '4'],
  ['rx', 'Very good'],
  ['m1', 'Goal'],
]);

describe('survey answer values', () => {
  it('maps question types', () => {
    expect(['mcq', 'true_false', 'dropdown'].map(surveyQuestionType)).toEqual(Array(3).fill('Single Choice'));
    expect(['multiple_answer', 'checkbox'].map(surveyQuestionType)).toEqual(Array(2).fill('Multiple Choice'));
    expect(surveyQuestionType('rating')).toBe('Rating');
    expect(surveyQuestionType('file')).toBe('File');
    expect(['subjective', 'essay', 'fill_blank', 'match', 'new', null].map(surveyQuestionType)).toEqual(
      Array(6).fill('Written'),
    );
  });

  it('single choice: the picked option text', () => {
    expect(surveyAnswerValue('mcq', '{"selectedOptionIds":["o1"]}', options)).toEqual({
      questionType: 'Single Choice',
      selectedOptions: ['Employed'],
      text: 'Employed',
    });
  });

  it('multiple choice: every picked option, unknown IDs dropped', () => {
    expect(surveyAnswerValue('checkbox', '{"selectedOptionIds":["o2","gone","o3"]}', options)).toEqual({
      questionType: 'Multiple Choice',
      selectedOptions: ['Mentoring', 'Training'],
      text: 'Mentoring, Training',
    });
  });

  it('choice with nothing picked is unanswered', () => {
    expect(surveyAnswerValue('mcq', '{"selectedOptionIds":[]}', options).text).toBe('');
  });

  it('rating: a numeric option, the legacy rating value, or a non-numeric option as text', () => {
    expect(surveyAnswerValue('rating', '{"selectedOptionIds":["r4"]}', options)).toEqual({
      questionType: 'Rating',
      rating: 4,
      text: '4',
    });
    expect(surveyAnswerValue('rating', '{"rating":3}', options)).toMatchObject({ rating: 3, text: '3' });
    expect(surveyAnswerValue('rating', '{"selectedOptionIds":["rx"]}', options)).toEqual({
      questionType: 'Rating',
      rating: undefined,
      text: 'Very good',
    });
  });

  it('written, fill in the blank, match and file answers as text', () => {
    expect(surveyAnswerValue('subjective', '{"text":" My plan "}', options)).toEqual({ questionType: 'Written', text: 'My plan' });
    expect(surveyAnswerValue('fill_blank', '{"blanks":["a"," ","b"]}', options).text).toBe('a, b');
    expect(surveyAnswerValue('match', '{"matches":[{"optionId":"m1","matchWith":"Plan"}]}', options).text).toBe('Goal → Plan');
    expect(surveyAnswerValue('file', '{"file":"https://bucket/f.pdf"}', options)).toEqual({
      questionType: 'File',
      text: 'https://bucket/f.pdf',
    });
  });
});

describe('buildSurveyPayloads', () => {
  const q = (questionId: string, number: number, type: string, extra: Partial<QuestionSource> = {}): QuestionSource => ({
    questionId,
    number,
    text: `Question ${number}`,
    type,
    isTopLevel: true,
    archived: false,
    synced: true,
    ...extra,
  });
  const a = (questionId: string, answer: unknown): AnswerSource => ({
    questionId,
    answer: JSON.stringify(answer),
    aiScore: null,
    aiFeedback: null,
    aiReviewStatus: null,
    aiGeneratedAt: null,
  });
  const source = (overrides: Partial<SurveySource> = {}): SurveySource => ({
    testId: 't1',
    testTitle: 'ELP Survey 2026 H1 (Copy)',
    questions: [
      q('q1', 1, 'mcq'),
      q('q2', 2, 'subjective', { synced: false }),
      q('q3', 3, 'checkbox'),
      q('q4', 4, 'subjective', { isTopLevel: false }),
      q('q5', 5, 'subjective'),
    ],
    attempt: { attemptId: 'a1', userId: 'u1', status: 'I', submittedAt: null },
    answers: [
      a('q3', { selectedOptionIds: ['o2'] }),
      a('q1', { selectedOptionIds: ['o1'] }),
      a('q2', { text: 'secret' }),
      a('q4', { text: 'child answer' }),
      a('q5', { text: '' }),
    ],
    optionTexts: options,
    ...overrides,
  });

  it('a draft: counts top-level synced questions, one answer per answered synced question, in number order', () => {
    const { submission, answers } = buildSurveyPayloads(source(), 'don:revu');
    expect(submission).toMatchObject({ externalId: 'u1:t1', uniqueKey: 'ELSB:u1:t1', title: 'ELP Survey 2026 H1 · u1' });
    expect(submission.fields).toEqual({
      rev_user: 'don:revu',
      external_id: 'u1:t1',
      aspire_user_id: 'u1',
      form_id: 't1',
      form_name: 'ELP Survey 2026 H1',
      question_count: 3,
      questions_answered: 2,
      submitted: false,
      submitted_at: undefined,
    });
    expect(answers.map((d) => d.uniqueKey)).toEqual(['ELSA:u1:t1:Q1', 'ELSA:u1:t1:Q3', 'ELSA:u1:t1:Q4']);
    expect(answers[0].fields).toMatchObject({
      question_number: 1,
      question_text: 'Question 1',
      question_type: 'Single Choice',
      selected_options: ['Employed'],
      answer: 'Employed',
      form_name: 'ELP Survey 2026 H1',
    });
  });

  it('never includes excluded questions or their answers', () => {
    const { answers } = buildSurveyPayloads(source(), 'don:revu');
    expect(JSON.stringify(answers)).not.toContain('secret');
  });

  it('a submission carries submitted and submitted_at', () => {
    const { submission } = buildSurveyPayloads(
      source({ attempt: { attemptId: 'a1', userId: 'u1', status: 'S', submittedAt: new Date('2026-11-20T10:00:00Z') } }),
      'don:revu',
    );
    expect(submission.fields).toMatchObject({ submitted: true, submitted_at: '2026-11-20T10:00:00.000Z' });
  });

  it('withSubmissionRef adds the parent link', () => {
    const { answers } = buildSurveyPayloads(source(), 'don:revu');
    expect(withSubmissionRef(answers[0], 'don:sub').elp_survey_submission).toBe('don:sub');
  });
});
