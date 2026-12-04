# DevRev sync (assessment service)

> **Deploy order: run [`docs/devrev/devrev-sync.sql`](../../../docs/devrev/devrev-sync.sql) on the
> assessment database BEFORE deploying this code.** `synchronize` is off and the `Test` and
> `TestQuestion` entities now select `syncToDevrev` and `devrevQuestionNumber`. Without the DDL
> every test query fails, whether the sync is enabled or not. The script is safe to run twice.

Syncs learners' work on flagged tests to DevRev. It writes only two custom
objects, `alp_assignment` (one per learner per test) and
`alp_assignment_response` (one per answered question). The schemas in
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
- **Skipped:** non-`PLAIN` tests, tests with no LMS context, final assessments, and
  cohorts outside `DEVREV_SYNC_COHORT_ALLOWLIST`.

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

1. Check the switches and the test flag. Load the test, its questions, the latest attempt
   and its answers.
2. Get the LMS context: `GET {LMS_SERVICE_URL}/internal/tests/:testId/context` →
   `{cohortId, week, moduleTitle, isFinalAssessment}`. Cached 1 h; a 404 is cached 5 min.
3. Resolve the parents:
   - Rev User by `external_ref = userId`;
   - `aspire_cohort` by `tnt__external_id = cohortId`;
   - `alp_enrollment` by `{userId}:{cohortId}`.

   The user service syncs these first. If one is missing, the job retries with backoff. With
   `DEVREV_SYNC_CREATE_PARENTS=true` it creates missing parents with key fields only.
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
- `assignment_code` is left out, because clones keep no link to their source test.
- `question_count` and `questions_answered` count top-level, non-archived, synced questions.
- `submitted_at` is left out for drafts.
- `ai_score` = the mean of `aiScore / maxScore × 10`, to 1 decimal.
- A response's `answer` is the parsed `.text`, falling back to the raw value. File answers
  send the stored file path.
- Never sent: `learner_profile`, `cohort`, `submission_text`, and `aspire_cohort` on responses.

## Defaults chosen for the open decisions

These were not answered explicitly. The recommended defaults were applied; revisit them if needed.

| # | Decision | Default applied |
|---|---|---|
| 5 | Stable question numbers | Stored in `testQuestions.devrevQuestionNumber`, set on first sync, copied on clone. |
| 6 | Edits after submitting | An AI review counts only if `aiGeneratedAt >= attempt.submittedAt`. Assignment `ai_score` / `ai_feedback` need every answered synced question to have a current `COMPLETED` review; a response gets its own score as soon as its review is current. Turn off the flag for questions that are never AI-reviewed (e.g. file uploads), or the assignment never gets an `ai_score`. |
| 7 | Admin auth | `x-devrev-sync-key` header checked against `DEVREV_SYNC_ADMIN_KEY` (constant-time). Endpoints answer 403 while it is unset. |
| 8 | LMS endpoint | Sends `x-internal-token: LMS_INTERNAL_TOKEN` plus `tenantid` / `organisationid`, and expects `isFinalAssessment`. Final assessments are skipped. |

Child (conditional) questions get their own response with their own number.

## Environment

| Variable | Default | |
|---|---|---|
| `DEVREV_SYNC_ENABLED` | `false` | Master switch. Nothing connects to Redis while off. |
| `DEVREV_SYNC_ASSIGNMENT` | `true` | Switch for this sync. |
| `DEVREV_SYNC_DRY_RUN` | `true` | Logs redacted payloads; writes nothing to DevRev or `DevRevSync`. |
| `DEVREV_SYNC_COHORT_ALLOWLIST` | empty (all) | Comma-separated cohort IDs. Start with one test cohort. |
| `DEVREV_SYNC_BASE_URL` | `https://api.devrev.ai` | Public API. A URL ending in `/internal` is refused. |
| `DEVREV_SYNC_API_TOKEN` | — | Separate from `DEVREV_API_TOKEN` (the AI agent's bootstrap token). Needed unless dry-run. |
| `DEVREV_SYNC_CREATE_PARENTS` | `false` | Create missing Rev User / cohort / enrollment stubs. |
| `DEVREV_SYNC_ADMIN_KEY` | empty (endpoints off) | Shared key for the admin endpoints. |
| `DEVREV_SYNC_CONCURRENCY` / `_RATE_PER_SEC` / `_MAX_ATTEMPTS` / `_TIMEOUT_MS` | 2 / 5 / 5 / 15000 | |
| `DEVREV_SYNC_DRAFT_DEBOUNCE_MS` / `_AI_REVIEW_DELAY_MS` | 60000 / 30000 | |
| `LMS_SERVICE_URL`, `LMS_INTERNAL_TOKEN` | — | For the context endpoint. |
| `DEVREV_SYNC_TEST_CONTEXT_CACHE_SECONDS` | 3600 | |
| `DEVREV_SYNC_TEST_CONTEXT_MAP` | — | JSON `{"<testId>": {"cohortId", "week", "moduleTitle", "isFinalAssessment"}}`, checked before the LMS. For dry runs, or until the LMS endpoint exists. |

Redis comes from the existing `REDIS_HOST` / `REDIS_PORT` / `REDIS_PASSWORD` / `REDIS_DB`.
The queue is named `devrev-sync-assessment-service`.

## Admin endpoints

All need the header `x-devrev-sync-key: $DEVREV_SYNC_ADMIN_KEY`. Every endpoint except
`status` answers 409 while the sync isn't running.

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
| Missing parent, LMS unavailable | Retried with backoff. |

## Privacy

- Never logged: the token, answer text, feedback text, names, emails.
- Dry-run output redacts `answer` and `ai_feedback` (`<redacted N chars>`).
- DevRev error messages are not stored or logged, because they can echo field values; only
  the endpoint, status, error type and field name are.
- This branch also removed the existing AI-feedback logs of request payloads, responses,
  webhook bodies, tokens and learner names.

## Rollout

1. Run the DDL.
2. Deploy with `DEVREV_SYNC_ENABLED=true`, `DEVREV_SYNC_DRY_RUN=true`, and the allowlist set to
   one test cohort. Set `DEVREV_SYNC_TEST_CONTEXT_MAP` if the LMS endpoint isn't live.
3. Flag one test; exclude one question. Submit as a learner and check the dry-run log.
4. Run the user service's sync for that cohort so the parents exist, then set
   `DEVREV_SYNC_DRY_RUN=false`. Check `GET /devrev-sync/status` and the records in DevRev.
5. Widen the allowlist.

## Pending

- **The LMS endpoint `GET /internal/tests/:testId/context` doesn't exist yet.** It is out of
  scope here (no LMS changes). Until it exists, use `DEVREV_SYNC_TEST_CONTEXT_MAP`.
- **The loader's SQL has no unit tests.** It is exercised by the dry run against a real database.

## Tests

```
npx jest --runInBand src/modules/devrev-sync src/modules/tests/devrev-sync-flags.spec.ts
```

`--runInBand` is needed: parallel jest workers segfault on this Node version.
