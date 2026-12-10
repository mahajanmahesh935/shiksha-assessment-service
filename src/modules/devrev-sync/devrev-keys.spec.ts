import {
  assignmentKeys,
  cohortKeys,
  enrollmentKeys,
  responseKeys,
  revUserKeys,
  surveyAnswerKeys,
  surveySubmissionKeys,
} from './devrev-keys';

/**
 * Pins every key. COHT/ALPE and the Rev User key must stay identical to the
 * user service and LMS (user-microservice/src/devrev-sync/devrev-keys.ts);
 * ASGN/ARSP are part of records already in DevRev once synced.
 */
describe('devrev keys', () => {
  const user = 'u-1';
  const cohort = 'c-1';
  const test = 't-1';

  it('parents match the user service', () => {
    expect(revUserKeys(user)).toEqual({ externalId: 'u-1', uniqueKey: null });
    expect(cohortKeys(cohort)).toEqual({ externalId: 'c-1', uniqueKey: 'COHT:c-1' });
    expect(enrollmentKeys(user, cohort)).toEqual({ externalId: 'u-1:c-1', uniqueKey: 'ALPE:u-1:c-1' });
  });

  it('alp_assignment: ASGN:{userId}:{cohortId}:{testId}', () => {
    expect(assignmentKeys(user, cohort, test)).toEqual({
      externalId: 'u-1:c-1:t-1',
      uniqueKey: 'ASGN:u-1:c-1:t-1',
    });
  });

  it('alp_assignment_response: ARSP:{userId}:{cohortId}:{testId}:Q{n}', () => {
    expect(responseKeys(user, cohort, test, 4)).toEqual({
      externalId: 'u-1:c-1:t-1:Q4',
      uniqueKey: 'ARSP:u-1:c-1:t-1:Q4',
    });
  });

  it('elp_survey_submission: ELSB:{userId}:{testId}; elp_survey_answer: ELSA:{userId}:{testId}:Q{n}', () => {
    expect(surveySubmissionKeys(user, test)).toEqual({ externalId: 'u-1:t-1', uniqueKey: 'ELSB:u-1:t-1' });
    expect(surveyAnswerKeys(user, test, 3)).toEqual({ externalId: 'u-1:t-1:Q3', uniqueKey: 'ELSA:u-1:t-1:Q3' });
  });
});
