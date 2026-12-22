# DevRev sync (assessment service)

> **Deploy order: run [`docs/devrev/devrev-sync.sql`](../../../docs/devrev/devrev-sync.sql) on the
> assessment database BEFORE deploying this code.** `synchronize` is off and the `Test` and
> `TestQuestion` entities now select `syncToDevrev` and `devrevQuestionNumber`. Without the DDL
> every test query fails, whether the sync is enabled or not. The script is safe to run twice.

Syncs learners' work on flagged tests to DevRev. It writes four custom objects:

- ALP assignments (tests with no `contextType`): `alp_assignment` (one per learner per test)
  and `alp_assignment_response` (one per answered question);
- ELP survey forms (`contextType = 'PATHWAY'`, no `contextId`): `elp_survey_submission` (one
  per learner per form) and `elp_survey_answer` (one per answered question). See
  [ELP survey forms](#elp-survey-forms).

The schemas in
[`docs/devrev/schemas`](../../../docs/devrev/schemas) are the source of truth. `deleted_fields`
are never sent.

It is off by default. Turned on, it starts in dry-run mode, so nothing is written
until `DEVREV_SYNC_DRY_RUN=false`.

## What syncs

- **Test flag `tests.syncToDevrev`** (default `false`). Only flagged tests sync.
  It is set through `CreateTestDto` / `UpdateTestDto`.
- **Question flag `testQuestions.syncToDevrev`** (default `true`). This flag is on the
  test–question link, so the same question can sync in one test and not in another.
  It is set through:
  - add-question (single and bulk);
  - question create (with `testId`);
  - question update, which needs `testId` and `sectionId` and changes that one link only.

  A conditional (child) question syncs only if its parent's link is also on.
- **Clone** copies both flags and the frozen question numbers.
- **Excluded questions** get no response. Their answers never leave the service, and they
  count toward neither `question_count` nor `ai_score`.
- **Turning a flag off** leaves the records already in DevRev where they are (deletions are
  not synced) and logs how many remain.
- **Any flag change** re-queues every learner with an attempt on the test.
- **Skipped:** non-`PLAIN` tests, `EVENT` tests, `PATHWAY` tests with a `contextId` (forms for
  one pathway), assignments with no LMS context, and final assessments.

## Triggers

All triggers feed one BullMQ job per learner per test (deduplication id
`asmt:{userId}:{testId}`, `replace` + `keepLastIfActive`). The job reads the database
fresh when it runs, so a change made while a job runs gets exactly one follow-up job and
is never lost.

| Event | Delay |
|---|---|
| Draft answer saved | 60 s debounce (re-armed by each save) |
| Attempt submitted | now |
| AI score received / AI scoring failed | 30 s |
| Reviewer scores | now |
| Test or question flag changed | now, every learner with an attempt |

Hooks only queue work. They are never awaited and never throw into the learner's request.

## One job

1. Check `DEVREV_SYNC_ENABLED` and the test flag. Load the test, its questions, the latest attempt
   and its answers.
2. Get the LMS context: `GET {LMS_SERVICE_URL}/lessons/test/:testId/context` →
   `{cohortId, moduleId, moduleTitle, isFinalAssessment, …}`. Cached 1 h; a 404 is cached 5 min.
   The call is internal (service to service), so it sends only the `tenantid` and
   `organisationid` headers.
3. Resolve the parents:
   - Rev User by `external_ref = userId`;
   - `aspire_cohort` by `tnt__external_id = cohortId`;
   - `alp_enrollment` by `{userId}:{cohortId}`.

   The user service syncs these first. If one is missing, the test is skipped: no row, no
   failed job, no retry. The job ends as `skipped` with the reason (`waiting for …`). After
   the user service's backfill, run this service's backfill (or the learner's next change
   syncs it). With `DEVREV_SYNC_CREATE_PARENTS=true` it creates missing parents with key
   fields only.
4. Upsert the assignment, then one response per answered, synced question. A payload whose
   hash hasn't changed is skipped.

**Keys:**
- Assignment: `ASGN:{userId}:{cohortId}:{testId}`, external id `{userId}:{cohortId}:{testId}`.
- Response: `ARSP:…:Q{n}`.

**Question numbers.** `n` is frozen in `testQuestions.devrevQuestionNumber` the first time a
test syncs: section by section, each question followed by its children. It never changes,
so reordering a test doesn't create duplicate responses. Numbers can have gaps once
questions are excluded.

**Field rules:**
- `assignment_name` is the title without trailing ` (Copy)`.
- `module_id` / `module_title` are the LMS module (shown to learners as the week/unit).
  `week` is a deleted field and is never sent.
- `assignment_code` is left out, because clones keep no link to their source test.
- `question_count` and `questions_answered` count top-level, non-archived, synced questions.
- `submitted_at` is left out for drafts.
- A response's `ai_score` is the stored `aiScore`, unchanged. The assignment's `ai_score` is
  the sum of those scores, to 1 decimal.
- A response's `answer` is the parsed `.text`, falling back to the raw value. File answers
  send the stored file path. Single and multiple choice answers send the picked options'
  texts, comma-separated (an option's ID if the option no longer exists).
- Never sent: `learner_profile`, `cohort`, `submission_text`, and `aspire_cohort` on responses.

## ELP survey forms

A test with `contextType = 'PATHWAY'` and no `contextId` is an ELP survey form: the same for
every learner, whatever their pathway. Each 6-monthly round is a separate test.

- **Same flags, triggers, queue, question numbers and admin endpoints** as assignments.
- **No lookups:** no LMS call and no cohort or enrollment. The only parent is the Rev User.
- **Keys:** submission `ELSB:{userId}:{testId}`, external id `{userId}:{testId}`; answer
  `ELSA:{userId}:{testId}:Q{n}`.
- **Submission fields:** `form_id` (the testId), `form_name` (title without ` (Copy)`),
  `question_count`, `questions_answered`, `submitted`, `submitted_at`, as for assignments.
- **Answer fields by question type:**

  | Question type | `question_type` | Also sent |
  |---|---|---|
  | `mcq`, `true_false`, `dropdown` | Single Choice | `selected_options`: the option's text |
  | `multiple_answer`, `checkbox` | Multiple Choice | `selected_options`: each option's text |
  | `rating` | Rating | `rating`: the option's text if a whole number, else the legacy `rating` value |
  | `file` | File | — |
  | `subjective`, `essay`, `fill_blank`, `match`, others | Written | — |

  `answer` is always the readable answer (options joined by commas, the rating, the text, or the
  file link). An answer with nothing readable counts as unanswered and gets no record.
- **No AI fields.** Survey answers carry no AI score or feedback.

## Defaults chosen for the open decisions

These were not answered explicitly. The recommended defaults were applied; revisit them if needed.

| # | Decision | Default applied |
|---|---|---|
| 5 | Stable question numbers | Stored in `testQuestions.devrevQuestionNumber`, set on first sync, copied on clone. |
| 6 | Edits after submitting | An AI review counts only if `aiGeneratedAt >= attempt.submittedAt`. Assignment `ai_score` / `ai_feedback` need every answered synced question to have a current `COMPLETED` review; a response gets its own score as soon as its review is current. Turn off the flag for questions that are never AI-reviewed (e.g. file uploads), or the assignment never gets an `ai_score`. |
| 8 | LMS endpoint | Expects `isFinalAssessment`. Final assessments are skipped. |

Child (conditional) questions get their own response with their own number.

## Environment

| Variable | Default | |
|---|---|---|
| `DEVREV_SYNC_ENABLED` | `false` | Master switch. Nothing connects to Redis while off. |
| `DEVREV_SYNC_DRY_RUN` | `true` | Logs redacted payloads; writes nothing to DevRev or `DevRevSync`. |
| `DEVREV_BASE_URL` | `https://api.devrev.ai` | Shared with the AI agent. A trailing `/internal` is dropped, so the sync uses the public API. |
| `DEVREV_API_TOKEN` (or `DEVREV_TOKEN`) | — | Shared with the AI agent (its bootstrap token). Needed unless dry-run. |
| `DEVREV_SYNC_CREATE_PARENTS` | `false` | Create missing Rev User / cohort / enrollment stubs. |
| `DEVREV_SYNC_CONCURRENCY` / `_RATE_PER_SEC` / `_MAX_ATTEMPTS` / `_TIMEOUT_MS` | 2 / 5 / 5 / 15000 | |
| `DEVREV_SYNC_DEBOUNCE_MS` / `DEVREV_SYNC_AI_REVIEW_DELAY_MS` | 60000 / 30000 | Draft-save debounce / wait after an AI review. |
| `LMS_SERVICE_URL` | — | Existing variable, e.g. `http://localhost:4002/lms-service/v1`. For the context endpoint. Unset → nothing syncs (no cohort context). |
| `DEVREV_SYNC_TEST_CONTEXT_CACHE_SECONDS` | 3600 | |

Redis comes from the existing `REDIS_HOST` / `REDIS_PORT` / `REDIS_PASSWORD` / `REDIS_DB`.
The queue is named `devrev-sync-assessment-service`.

## Admin endpoints

Authentication and authorisation are done by the middleware in front of this
service, as for every other route; these endpoints have no guard of their own.
Every endpoint except `status` answers 409 while the sync isn't running.

| Endpoint | |
|---|---|
| `POST /devrev-sync/resync` `{testId, userId?}` | Clear stored hashes and re-send one learner or all learners of the test. |
| `POST /devrev-sync/backfill` `{testId, dryRun?}` | Queue every learner with an attempt. Unchanged payloads are skipped. |
| `GET /devrev-sync/status?testId=` | Counts by record type and status, queue counts, and the latest 50 failed or rejected records (no payloads). |
| `POST /devrev-sync/cron/retry-failed` | Re-queue learners with `FAILED` records. Call from a scheduler, e.g. every 15 min. `REJECTED` (schema/4xx) needs a fix and a resync. |

## Errors and retries

| Error | Handling |
|---|---|
| 429 | Waits for `Retry-After` (or 30 s) without using up an attempt. |
| 5xx and network errors | Two in-place retries, then job backoff 5 s · 2ⁿ, up to `MAX_ATTEMPTS`. |
| Schema errors (`field_not_in_schema`, `invalid_enum_value`, …) and other 4xx | Fail at once and mark the record `REJECTED`. |
| Missing parent | Skipped (`waiting for …`), not retried. Run a backfill once the user service has synced. |
| LMS unavailable | Retried with backoff. |

## Privacy

- Never logged: the token, answer text, feedback text, names, emails.
- Dry-run output redacts `answer` and `ai_feedback` (`<redacted N chars>`).
- DevRev error messages are not stored or logged, because they can echo field values; only
  the endpoint, status, error type and field name are.
- This branch also removed the existing AI-feedback logs of request payloads, responses,
  webhook bodies, tokens and learner names.

## Rollout

1. Run the DDL.
2. Deploy the LMS with `GET /lessons/test/:testId/context`, then this service with
   `DEVREV_SYNC_ENABLED=true` and `DEVREV_SYNC_DRY_RUN=true`.
3. Flag one test (`syncToDevrev`) in one cohort; exclude one question. Submit as a learner and
   check the dry-run log. Only flagged tests sync, so the test flag controls the rollout.
4. Run the user service's sync for that cohort so the parents exist, then set
   `DEVREV_SYNC_DRY_RUN=false`. Check `GET /devrev-sync/status` and the records in DevRev.
5. Flag more tests.

## Pending

- **`elp_survey_submission` and `elp_survey_answer` must be created in DevRev** (from
  `docs/devrev/schemas`) before a survey form is flagged; otherwise the writes are REJECTED.
  The copies in the LMS and User Service `docs/devrev/schemas` need the same files.
- **`elp_survey_response`** (the typed longitudinal survey schema in the LMS docs) covers the
  same survey. Nothing syncs to it; decide whether to keep it.

- **The LMS endpoint `GET /lessons/test/:testId/context` must be deployed first.** Without
  it every job is skipped with "no cohort context".
- **`alp_assignment` schema:** `week` moved to `deleted_fields`; `module_id` and `module_title`
  were added. The copies in the LMS and User Service `docs/devrev/schemas` need the same file.
- **The loader's SQL has no unit tests.** It is exercised by the dry run against a real database.

## Tests

```
npx jest --runInBand src/modules/devrev-sync src/modules/tests/devrev-sync-flags.spec.ts
```

`--runInBand` is needed: parallel jest workers segfault on this Node version.
