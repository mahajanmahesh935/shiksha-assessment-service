import { DevRevLeafType } from './entities/devrev-sync.entity';

/**
 * DevRev keys. Parts are IDs, never names (cohortId, not the cohort name).
 * Keys can't change once records exist.
 *
 * The parent keys (COHT, ALPE, Rev User external_ref) MUST match
 * user-microservice/src/devrev-sync/devrev-keys.ts and the LMS copy: this
 * service only looks those records up. ASGN, ARSP, ELSB and ELSA are this
 * service's own.
 */
export interface DevRevKeys {
  /** Our key, stored in DevRevSync.externalId and sent as tnt__external_id. */
  externalId: string;
  /** DevRev unique_key; null for the Rev User, which is found by external_ref. */
  uniqueKey: string | null;
}

export interface CustomObjectKeys {
  externalId: string;
  uniqueKey: string;
}

const UNIQUE_KEY_PREFIX: Record<DevRevLeafType, string | null> = {
  [DevRevLeafType.REV_USER]: null,
  [DevRevLeafType.ASPIRE_COHORT]: 'COHT',
  [DevRevLeafType.ALP_ENROLLMENT]: 'ALPE',
  [DevRevLeafType.ALP_ASSIGNMENT]: 'ASGN',
  [DevRevLeafType.ALP_ASSIGNMENT_RESPONSE]: 'ARSP',
  [DevRevLeafType.ELP_SURVEY_SUBMISSION]: 'ELSB',
  [DevRevLeafType.ELP_SURVEY_ANSWER]: 'ELSA',
};

export function devrevKeys(leafType: DevRevLeafType, ...parts: string[]): DevRevKeys {
  const externalId = parts.join(':');
  const prefix = UNIQUE_KEY_PREFIX[leafType];
  return { externalId, uniqueKey: prefix ? `${prefix}:${externalId}` : null };
}

const customObjectKeys = (leafType: DevRevLeafType, ...parts: string[]): CustomObjectKeys =>
  devrevKeys(leafType, ...parts) as CustomObjectKeys;

/** Rev User: external_ref = userId. */
export const revUserKeys = (userId: string) => devrevKeys(DevRevLeafType.REV_USER, userId);

/** COHT:{cohortId}; external_id = cohortId. */
export const cohortKeys = (cohortId: string) =>
  customObjectKeys(DevRevLeafType.ASPIRE_COHORT, cohortId);

/** ALPE:{userId}:{cohortId} */
export const enrollmentKeys = (userId: string, cohortId: string) =>
  customObjectKeys(DevRevLeafType.ALP_ENROLLMENT, userId, cohortId);

/** ASGN:{userId}:{cohortId}:{testId} */
export const assignmentKeys = (userId: string, cohortId: string, testId: string) =>
  customObjectKeys(DevRevLeafType.ALP_ASSIGNMENT, userId, cohortId, testId);

/**
 * ARSP:{userId}:{cohortId}:{testId}:Q{n}. n is the question's frozen original
 * position (testQuestions.devrevQuestionNumber), never its current position.
 */
export const responseKeys = (
  userId: string,
  cohortId: string,
  testId: string,
  questionNumber: number,
) =>
  customObjectKeys(
    DevRevLeafType.ALP_ASSIGNMENT_RESPONSE,
    userId,
    cohortId,
    testId,
    `Q${questionNumber}`,
  );

/** ELSB:{userId}:{testId}. Survey forms have no cohort; each round is its own test. */
export const surveySubmissionKeys = (userId: string, testId: string) =>
  customObjectKeys(DevRevLeafType.ELP_SURVEY_SUBMISSION, userId, testId);

/** ELSA:{userId}:{testId}:Q{n}, n being the frozen question number as for ARSP. */
export const surveyAnswerKeys = (userId: string, testId: string, questionNumber: number) =>
  customObjectKeys(DevRevLeafType.ELP_SURVEY_ANSWER, userId, testId, `Q${questionNumber}`);
