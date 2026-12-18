import {
  AnswerSource,
  AssignmentSource,
  answerText,
  assignQuestionNumbers,
  assignmentName,
  buildAssignmentPayloads,
  feedbackHeadline,
  formatAnswerFeedback,
  aiScoreOf,
  withAssignmentRef,
} from './assignment-payloads';

const SUBMITTED_AT = new Date('2026-11-20T10:00:00.000Z');
const AFTER = new Date('2026-11-20T10:05:00.000Z');
const BEFORE = new Date('2026-11-19T10:00:00.000Z');

const refs = { revUserId: 'don:revu', cohortDevrevId: 'don:coh', enrollmentDevrevId: 'don:enr' };

const review = (score: number, max: number, headline: string, at = AFTER): Partial<AnswerSource> => ({
  aiScore: score,
  aiReviewStatus: 'COMPLETED',
  aiGeneratedAt: at,
  aiFeedback: {
    score,
    maxScore: max,
    headline,
    strengths: [{ title: 'Clear goal', detail: 'Specific and measurable' }],
    areasForImprovement: [{ title: 'Timeline', detail: 'Add dates', action: 'Set a deadline' }],
    nextSteps: 'Share it with your mentor',
    overallFeedback: headline,
  },
});

const answer = (questionId: string, text: string, extra: Partial<AnswerSource> = {}): AnswerSource => ({
  questionId,
  answer: JSON.stringify({ text }),
  aiScore: null,
  aiFeedback: null,
  aiReviewStatus: null,
  aiGeneratedAt: null,
  ...extra,
});

/**
 * A reflection with four questions. Q3 is excluded (question flag off).
 * The learner answered Q1, Q2 and Q3.
 */
function source(overrides: Partial<AssignmentSource> = {}): AssignmentSource {
  return {
    testId: 't1',
    testTitle: 'Assignment 2.1 – Weekly Synthesis (Copy)',
    cohortId: 'c1',
    moduleId: 'm2',
    moduleTitle: 'Week 2: Goal Setting',
    questions: [
      { questionId: 'q1', number: 1, text: 'What is your goal?', isTopLevel: true, archived: false, synced: true },
      { questionId: 'q2', number: 2, text: 'Why does it matter?', isTopLevel: true, archived: false, synced: true },
      { questionId: 'q3', number: 3, text: 'Private reflection', isTopLevel: true, archived: false, synced: false },
      { questionId: 'q4', number: 4, text: 'What will you do first?', isTopLevel: true, archived: false, synced: true },
    ],
    attempt: { attemptId: 'a1', userId: 'u1', status: 'S', submittedAt: SUBMITTED_AT },
    answers: [
      answer('q1', 'Become a team lead', review(6, 8, 'Strong, specific goal')),
      answer('q2', 'Growth', review(3, 4, 'Good motivation')),
      answer('q3', 'EXCLUDED SECRET TEXT', review(1, 10, 'EXCLUDED HEADLINE')),
    ],
    ...overrides,
  };
}

describe('alp_assignment / alp_assignment_response payloads', () => {
  it('a full submission: every field from its source', () => {
    const { assignment, responses } = buildAssignmentPayloads(source(), refs);
    expect(assignment.externalId).toBe('u1:c1:t1');
    expect(assignment.uniqueKey).toBe('ASGN:u1:c1:t1');
    expect(assignment.fields).toEqual({
      rev_user: 'don:revu',
      aspire_cohort: 'don:coh',
      alp_enrollment: 'don:enr',
      external_id: 'u1:c1:t1',
      aspire_user_id: 'u1',
      assignment_name: 'Assignment 2.1 – Weekly Synthesis',
      module_id: 'm2',
      module_title: 'Week 2: Goal Setting',
      question_count: 3,
      questions_answered: 2,
      submitted: true,
      submitted_at: '2026-11-20T10:00:00.000Z',
      ai_score: 9, // 6 + 3
      ai_feedback: 'Q1: Strong, specific goal\nQ2: Good motivation',
    });
    // Clones keep no link to their source test, so there is no code to send.
    expect(assignment.fields.assignment_code).toBeUndefined();
    expect(assignment.fields).not.toHaveProperty('learner_profile');
    expect(assignment.fields).not.toHaveProperty('cohort');
    expect(assignment.fields).not.toHaveProperty('submission_text');

    expect(responses.map((r) => r.externalId)).toEqual(['u1:c1:t1:Q1', 'u1:c1:t1:Q2']);
    const q1 = withAssignmentRef(responses[0], 'don:asgn');
    expect(responses[0].uniqueKey).toBe('ARSP:u1:c1:t1:Q1');
    expect(q1).toEqual({
      rev_user: 'don:revu',
      alp_assignment: 'don:asgn',
      external_id: 'u1:c1:t1:Q1',
      aspire_user_id: 'u1',
      assignment_name: 'Assignment 2.1 – Weekly Synthesis',
      question_number: 1,
      question_text: 'What is your goal?',
      answer: 'Become a team lead',
      ai_score: 6,
      ai_feedback:
        '**Strong, specific goal**\n\n**Strengths**\n- Clear goal: Specific and measurable\n\n' +
        '**Growth areas**\n- Timeline: Add dates (Set a deadline)\n\n**Next steps**\nShare it with your mentor',
    });
    expect(q1).not.toHaveProperty('aspire_cohort');
    expect(q1).not.toHaveProperty('learner_profile');
    expect(q1).not.toHaveProperty('cohort');
  });

  it('an excluded question: no response, not counted, not in ai_score, numbers unchanged, text never present', () => {
    const { assignment, responses } = buildAssignmentPayloads(source(), refs);
    expect(responses.find((r) => r.questionId === 'q3')).toBeUndefined();
    expect(assignment.fields.question_count).toBe(3);
    expect(assignment.fields.questions_answered).toBe(2);
    // Q3's 1 would make the total 10 if it were counted.
    expect(assignment.fields.ai_score).toBe(9);
    // Q4 keeps number 4; there is no Q3.
    const withQ4 = buildAssignmentPayloads(
      source({ answers: [...source().answers, answer('q4', 'Talk to my manager')] }),
      refs,
    );
    expect(withQ4.responses.map((r) => r.number)).toEqual([1, 2, 4]);
    expect(withQ4.responses[2].externalId).toBe('u1:c1:t1:Q4');

    const everything = JSON.stringify(buildAssignmentPayloads(source(), refs));
    expect(everything).not.toContain('EXCLUDED SECRET TEXT');
    expect(everything).not.toContain('EXCLUDED HEADLINE');
    expect(everything).not.toContain('Private reflection');
  });

  it('a draft: submitted false, no submitted_at, no AI fields', () => {
    const draft = source({
      attempt: { attemptId: 'a1', userId: 'u1', status: 'I', submittedAt: null },
      answers: [answer('q1', 'Work in progress')],
    });
    const { assignment, responses } = buildAssignmentPayloads(draft, refs);
    expect(assignment.fields).toMatchObject({ submitted: false, questions_answered: 1 });
    expect(assignment.fields.submitted_at).toBeUndefined();
    expect(assignment.fields.ai_score).toBeUndefined();
    expect(assignment.fields.ai_feedback).toBeUndefined();
    expect(responses).toHaveLength(1);
    expect(responses[0].fields.answer).toBe('Work in progress');
    expect(responses[0].fields.ai_score).toBeUndefined();
  });

  it('a partial submission: unanswered and empty answers get no response', () => {
    const partial = source({
      answers: [answer('q1', 'Become a team lead', review(6, 8, 'Strong')), answer('q2', '   ')],
    });
    const { assignment, responses } = buildAssignmentPayloads(partial, refs);
    expect(assignment.fields.question_count).toBe(3);
    expect(assignment.fields.questions_answered).toBe(1);
    expect(responses.map((r) => r.number)).toEqual([1]);
    // Every answered synced question is reviewed, so the overall score is sent.
    expect(assignment.fields.ai_score).toBe(6);
  });

  it('a partly scored submission: no overall AI fields; scored answers still carry theirs', () => {
    const partly = source({
      answers: [
        answer('q1', 'Become a team lead', review(6, 8, 'Strong')),
        answer('q2', 'Growth', { aiReviewStatus: 'PENDING' }),
      ],
    });
    const { assignment, responses } = buildAssignmentPayloads(partly, refs);
    expect(assignment.fields.ai_score).toBeUndefined();
    expect(assignment.fields.ai_feedback).toBeUndefined();
    expect(responses[0].fields.ai_score).toBe(6);
    expect(responses[0].fields.ai_feedback).toContain('Strong');
    expect(responses[1].fields.ai_score).toBeUndefined();
    expect(responses[1].fields.ai_feedback).toBeUndefined();
  });

  it('a failed AI review blocks the overall score', () => {
    const failed = source({
      answers: [
        answer('q1', 'A', review(6, 8, 'Strong')),
        answer('q2', 'B', { aiReviewStatus: 'FAILED' }),
      ],
    });
    expect(buildAssignmentPayloads(failed, refs).assignment.fields.ai_score).toBeUndefined();
  });

  it('a review older than the latest submission does not count (answer edited and resubmitted)', () => {
    const stale = source({
      answers: [
        answer('q1', 'A', review(6, 8, 'Strong')),
        answer('q2', 'B', review(3, 4, 'Old review', BEFORE)),
      ],
    });
    const { assignment, responses } = buildAssignmentPayloads(stale, refs);
    expect(assignment.fields.ai_score).toBeUndefined();
    expect(responses[1].fields.ai_score).toBeUndefined();
    expect(responses[1].fields.ai_feedback).toBeUndefined();
  });

  it('a reviewed answer with no usable score: feedback is sent, the overall score is not', () => {
    const noScore = source({
      answers: [
        answer('q1', 'A', review(6, 8, 'Strong')),
        answer('q2', 'B', { ...review(0, 0, 'Unscored'), aiScore: 0 }),
      ],
    });
    const { assignment, responses } = buildAssignmentPayloads(noScore, refs);
    expect(assignment.fields.ai_score).toBeUndefined();
    expect(assignment.fields.ai_feedback).toBe('Q1: Strong\nQ2: Unscored');
    expect(responses[1].fields.ai_score).toBeUndefined();
  });

  it('archived questions are not counted in question_count but keep their numbers', () => {
    const archived = source({
      questions: source().questions.map((q) => (q.questionId === 'q4' ? { ...q, archived: true } : q)),
    });
    expect(buildAssignmentPayloads(archived, refs).assignment.fields.question_count).toBe(2);
  });

  it('a synced child question gets its own response but is not a top-level question', () => {
    const withChild = source({
      questions: [
        ...source().questions,
        { questionId: 'q1c', number: 5, text: 'Follow-up', isTopLevel: false, archived: false, synced: true },
      ],
      answers: [...source().answers, answer('q1c', 'Child answer', review(4, 4, 'Great'))],
    });
    const { assignment, responses } = buildAssignmentPayloads(withChild, refs);
    expect(assignment.fields.question_count).toBe(3);
    expect(assignment.fields.questions_answered).toBe(2);
    expect(responses.map((r) => r.number)).toEqual([1, 2, 5]);
  });
});

describe('value helpers', () => {
  it('assignmentName strips trailing " (Copy)" once or repeatedly', () => {
    expect(assignmentName('Reflection 1 (Copy)')).toBe('Reflection 1');
    expect(assignmentName('Reflection 1 (Copy) (copy)')).toBe('Reflection 1');
    expect(assignmentName('Copy (Copy) of plan')).toBe('Copy (Copy) of plan');
  });

  it('answerText: .text, a file path, a plain string, or the raw value', () => {
    expect(answerText(JSON.stringify({ text: ' hello ' }))).toBe('hello');
    expect(answerText(JSON.stringify({ file: 'https://bucket.s3.amazonaws.com/assessments/a.pdf' }))).toBe(
      'https://bucket.s3.amazonaws.com/assessments/a.pdf',
    );
    expect(answerText(JSON.stringify('plain'))).toBe('plain');
    expect(answerText('not json')).toBe('not json');
    const options = new Map([['o1', 'Yes'], ['o2', 'Sometimes']]);
    expect(answerText(JSON.stringify({ selectedOptionIds: ['o1'] }), options)).toBe('Yes');
    expect(answerText(JSON.stringify({ selectedOptionIds: ['o1', 'o2'] }), options)).toBe('Yes, Sometimes');
    // An option that no longer exists falls back to its ID.
    expect(answerText(JSON.stringify({ selectedOptionIds: ['o1', 'gone'] }), options)).toBe('Yes, gone');
    expect(answerText(JSON.stringify({ selectedOptionIds: [] }), options)).toBe('');
    expect(answerText(JSON.stringify({ text: '' }))).toBe('');
    expect(answerText(null)).toBe('');
  });

  it('aiScoreOf returns the stored score as is and treats a missing scale as no score', () => {
    const a = (aiScore: any, maxScore: any) => ({ aiScore, aiFeedback: { maxScore } }) as unknown as AnswerSource;
    expect(aiScoreOf(a(6, 8))).toBe(6);
    expect(aiScoreOf(a('14.00', 15))).toBe(14);
    expect(aiScoreOf(a(12, 10))).toBe(12);
    expect(aiScoreOf(a(0, 8))).toBe(0);
    expect(aiScoreOf(a(0, 0))).toBeUndefined();
    expect(aiScoreOf(a(5, undefined))).toBeUndefined();
    expect(aiScoreOf(a(null, 10))).toBeUndefined();
  });

  it('feedbackHeadline falls back to the first line of an unstructured reply', () => {
    expect(feedbackHeadline({ overallFeedback: '## Overall\nGood work' })).toBe('Overall');
    expect(feedbackHeadline({ overallFeedback: 'x'.repeat(300) })!.length).toBe(200);
    expect(feedbackHeadline(null)).toBeUndefined();
  });

  it('formatAnswerFeedback falls back to the whole reply when it is not structured', () => {
    expect(formatAnswerFeedback({ strengths: [], areasForImprovement: [], overallFeedback: 'Raw markdown' })).toBe(
      'Raw markdown',
    );
    expect(formatAnswerFeedback(null)).toBeUndefined();
  });
});

describe('assignQuestionNumbers', () => {
  const link = (id: string, sectionOrdering: number, ordering: number, extra: any = {}) => ({
    testQuestionId: `tq-${id}`,
    questionId: id,
    sectionOrdering,
    ordering,
    parentQuestionId: null,
    devrevQuestionNumber: null,
    ...extra,
  });

  it('numbers section by section, each question followed by its children', () => {
    const numbers = assignQuestionNumbers([
      link('b', 1, 2),
      link('a', 1, 1),
      link('a-child', 1, 3, { parentQuestionId: 'a' }),
      link('c', 2, 1),
    ]);
    expect(Object.fromEntries(numbers)).toEqual({ 'tq-a': 1, 'tq-a-child': 2, 'tq-b': 3, 'tq-c': 4 });
  });

  it('never changes existing numbers, even after a reorder; new links continue after the highest', () => {
    const numbers = assignQuestionNumbers([
      link('a', 1, 2, { devrevQuestionNumber: 1 }),
      link('b', 1, 1, { devrevQuestionNumber: 2 }),
      link('new', 1, 0),
    ]);
    expect(Object.fromEntries(numbers)).toEqual({ 'tq-new': 3 });
  });
});
