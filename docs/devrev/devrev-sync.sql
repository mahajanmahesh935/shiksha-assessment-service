-- DevRev sync for the assessment service (see src/modules/devrev-sync/README.md).
-- synchronize is off and the service has no migrations, so run this by hand
-- against the assessment database BEFORE deploying the code that uses it.
-- Every statement is safe to run twice.

-- 1. Test-level flag: a test syncs only when this is true.
ALTER TABLE public."tests"
  ADD COLUMN IF NOT EXISTS "syncToDevrev" boolean NOT NULL DEFAULT false;

-- 2. Question-level flag, on the test–question link (a question can belong to
--    several tests). A question syncs only when its test's flag and this flag
--    are both true.
ALTER TABLE public."testQuestions"
  ADD COLUMN IF NOT EXISTS "syncToDevrev" boolean NOT NULL DEFAULT true;

-- 3. The question's original position, frozen the first time the test syncs.
--    It is part of the DevRev key (Q{n}), so it never changes afterwards, even
--    if questions are reordered, excluded or archived. NULL until then.
ALTER TABLE public."testQuestions"
  ADD COLUMN IF NOT EXISTS "devrevQuestionNumber" integer;

-- 4. Sync state: one row per DevRev record this service writes or looks up.
--    Same shape as the user and LMS services' table, in this database, with
--    testId and questionId instead of pathwayId.
CREATE TABLE IF NOT EXISTS public."DevRevSync" (
  "devRevSyncId"  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "leafType"      varchar(64)  NOT NULL,
  "externalId"    varchar(255) NOT NULL,
  "uniqueKey"     varchar(255),
  "devrevId"      varchar(255),
  "userId"        uuid NOT NULL,
  "cohortId"      uuid,
  "testId"        uuid,
  "questionId"    uuid,
  "payloadHash"   varchar(64),
  "status"        varchar(16) NOT NULL DEFAULT 'PENDING',
  "attempts"      integer NOT NULL DEFAULT 0,
  "lastError"     text,
  "lastSyncedAt"  timestamptz,
  "createdAt"     timestamptz NOT NULL DEFAULT now(),
  "updatedAt"     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_devrev_sync_key UNIQUE ("leafType", "externalId")
);

CREATE INDEX IF NOT EXISTS idx_devrev_sync_status ON public."DevRevSync" ("status", "updatedAt");
CREATE INDEX IF NOT EXISTS idx_devrev_sync_user   ON public."DevRevSync" ("userId");
CREATE INDEX IF NOT EXISTS idx_devrev_sync_test   ON public."DevRevSync" ("testId");
