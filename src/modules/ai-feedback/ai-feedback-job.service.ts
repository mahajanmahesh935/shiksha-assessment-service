import { Injectable, Logger, OnModuleInit, Inject, Optional } from '@nestjs/common';
import { DevRevSyncQueue } from '../devrev-sync/devrev-sync.queue';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { InjectRepository } from '@nestjs/typeorm';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Repository } from 'typeorm';
import {
  TestUserAnswerAIFeedbackJob,
  AIFeedbackJobStatus,
} from './entities/test-user-answer-ai-feedback-job.entity';
import { TestUserAnswer } from '../tests/entities/test-user-answer.entity';
import { DevRevService } from './devrev.service';
import {
  CreateAiFeedbackJobsInput,
  DevRevAgentResponse,
  AiFeedbackResult,
  AiFeedbackQueueJobData,
} from './interfaces/ai-feedback.interface';
import {
  AI_FEEDBACK_QUEUE,
  AI_FEEDBACK_JOB_NAME,
  AI_FEEDBACK_RETRY_JOB_NAME,
  MAX_JOB_ATTEMPTS,
  BACKOFF_BASE_DELAY_MS,
  AUTO_RETRY_CRON,
  aiFeedbackStatusCacheKey,
} from './ai-feedback.constants';

const AI_REVIEW_STATUS_PENDING = 'PENDING';
const AI_REVIEW_STATUS_COMPLETED = 'COMPLETED';
const AI_REVIEW_STATUS_FAILED = 'FAILED';

@Injectable()
export class AiFeedbackJobService implements OnModuleInit {
  private readonly logger = new Logger(AiFeedbackJobService.name);

  constructor(
    @InjectRepository(TestUserAnswerAIFeedbackJob)
    private readonly jobRepository: Repository<TestUserAnswerAIFeedbackJob>,
    @InjectRepository(TestUserAnswer)
    private readonly answerRepository: Repository<TestUserAnswer>,
    private readonly devRevService: DevRevService,
    @InjectQueue(AI_FEEDBACK_QUEUE)
    private readonly aiFeedbackQueue: Queue<AiFeedbackQueueJobData>,
    @Inject(CACHE_MANAGER) private readonly cacheManager: Cache,
    @Optional() private readonly devRevSync?: DevRevSyncQueue,
  ) {}

  async onModuleInit(): Promise<void> {
    // BullMQ repeatable jobs use Redis to coordinate — only one instance runs at a time
    await this.aiFeedbackQueue.add(
      AI_FEEDBACK_RETRY_JOB_NAME,
      {} as AiFeedbackQueueJobData,
      { repeat: { pattern: AUTO_RETRY_CRON }, removeOnComplete: true, removeOnFail: true },
    );
    this.logger.log(`[init] Registered repeatable retry job (cron: ${AUTO_RETRY_CRON})`);
  }

  async createJobsForAttempt(input: CreateAiFeedbackJobsInput): Promise<void> {
    const { attemptId, tenantId, organisationId, rubricId, agentId, answers } = input;

    // Save DB tracking rows
    const dbJobs = answers.map((ans) =>
      this.jobRepository.create({
        tenantId,
        organisationId,
        attemptId,
        attemptAnsId: ans.attemptAnsId,
        questionId: ans.questionId,
        status: AIFeedbackJobStatus.PENDING,
        webhookReceived: false,
        retryCount: 0,
        rubricId: rubricId ?? undefined,
        // Use test-level agentId if set, otherwise fall back to env-configured agent
        agentId: agentId ?? this.devRevService.configuredAgentId,
        webhookId: this.devRevService.configuredWebhookId,
      }),
    );

    const savedJobs = await this.jobRepository.save(dbJobs);

    // Mark all answers as PENDING
    await this.answerRepository.update(
      answers.map((a) => a.attemptAnsId),
      { aiReviewStatus: AI_REVIEW_STATUS_PENDING },
    );

    // Enqueue one BullMQ job per answer — queue controls concurrency & rate limit
    const queueJobs = savedJobs.map((job) => ({
      name: AI_FEEDBACK_JOB_NAME,
      data: {
        jobId: job.id,
        attemptAnsId: job.attemptAnsId,
        attemptId: job.attemptId,
        questionId: job.questionId,
        tenantId: job.tenantId,
        organisationId: job.organisationId,
        rubricId: job.rubricId ?? undefined,
        agentId: job.agentId ?? undefined,
        learnerName: input.learnerName ?? undefined,
      } as AiFeedbackQueueJobData,
      opts: {
        attempts: MAX_JOB_ATTEMPTS,
        backoff: {
          type: 'custom', // handled in processor via error.rateLimitDelay
          delay: BACKOFF_BASE_DELAY_MS,
        },
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 200 },
      },
    }));

    await this.aiFeedbackQueue.addBulk(queueJobs);

    this.logger.log(
      `Enqueued ${savedJobs.length} AI feedback jobs for attempt ${attemptId}`,
    );
  }

  async retryFailedJob(jobId: string): Promise<void> {
    const job = await this.jobRepository.findOne({ where: { id: jobId } });
    if (!job || job.status !== AIFeedbackJobStatus.FAILED) return;

    await this.jobRepository.update(jobId, {
      status: AIFeedbackJobStatus.PENDING,
      retryCount: job.retryCount + 1,
      failureReason: null,
    } as any);

    await this.aiFeedbackQueue.add(
      AI_FEEDBACK_JOB_NAME,
      {
        jobId: job.id,
        attemptAnsId: job.attemptAnsId,
        attemptId: job.attemptId,
        questionId: job.questionId,
        tenantId: job.tenantId,
        organisationId: job.organisationId,
        rubricId: job.rubricId ?? undefined,
        agentId: job.agentId ?? undefined,
      },
      {
        attempts: MAX_JOB_ATTEMPTS,
        backoff: { type: 'exponential', delay: BACKOFF_BASE_DELAY_MS },
      },
    );

    this.logger.log(`Re-enqueued failed job ${jobId}`);
  }

  async handleProgressEvent(agentResponse: DevRevAgentResponse): Promise<void> {
    const jobId = agentResponse.client_metadata?.session_id;
    if (!jobId) return;

    const job = await this.jobRepository.findOne({ where: { id: jobId } });
    if (!job || job.status === AIFeedbackJobStatus.COMPLETED) return;

    const progressState = agentResponse.progress?.progress_state;
    const skillName =
      agentResponse.progress?.skill_triggered?.skill_name ||
      agentResponse.progress?.skill_executed?.skill_name;

    await this.jobRepository.update(jobId, {
      eventType: 'progress',
      ...(progressState ? { lastProgressState: progressState } : {}),
      responsePayload: agentResponse as any,
    } as any);

    this.logger.log(
      `Progress event for job ${jobId}: state=${progressState}, skill=${skillName}`,
    );
  }

  async handleMessageEvent(agentResponse: DevRevAgentResponse): Promise<void> {
    const jobId = agentResponse.client_metadata?.session_id;

    this.logger.log(`[handleMessageEvent] jobId=${jobId}, attemptAnsId=${agentResponse.client_metadata?.attemptAnsId}`);

    if (!jobId) {
      this.logger.warn('[handleMessageEvent] No jobId in client_metadata — cannot process');
      return;
    }

    let job: TestUserAnswerAIFeedbackJob | null;
    try {
      job = await this.jobRepository.findOne({ where: { id: jobId } });
    } catch (err) {
      this.logger.error(`[handleMessageEvent] DB error fetching job ${jobId}: ${err?.message}`);
      throw err;
    }

    if (!job) {
      this.logger.warn(`[handleMessageEvent] Job ${jobId} not found in DB`);
      return;
    }

    // Idempotency: skip already-completed jobs
    if (job.status === AIFeedbackJobStatus.COMPLETED) {
      this.logger.warn(`[handleMessageEvent] Job ${jobId} already COMPLETED — skipping duplicate webhook`);
      return;
    }

    const rawMessage = agentResponse.message ?? '';
    this.logger.log(`[handleMessageEvent] Raw message length=${rawMessage.length}`);

    const feedbackResult = this.parseFeedbackResult(rawMessage, jobId);
    const devrevSessionId = agentResponse.session;

    // Step 1: update job status
    try {
      await this.jobRepository.update(jobId, {
        status: AIFeedbackJobStatus.COMPLETED,
        completedAt: new Date(),
        webhookReceived: true,
        eventType: 'message',
        responsePayload: agentResponse as any,
        ...(devrevSessionId ? { devrevSessionId } : {}),
      } as any);
      this.logger.log(`[handleMessageEvent] Job ${jobId} marked COMPLETED`);
    } catch (err) {
      this.logger.error(`[handleMessageEvent] Failed to update job ${jobId}: ${err?.message}`);
      throw err;
    }

    // Step 2: update answer with AI feedback
    try {
      await this.answerRepository.update(job.attemptAnsId, {
        aiScore: feedbackResult?.score ?? undefined,
        aiFeedback: (feedbackResult ?? undefined) as any,
        aiRawFeedback: rawMessage,
        aiGeneratedAt: new Date(),
        aiReviewStatus: AI_REVIEW_STATUS_COMPLETED,
        aiModel: this.devRevService.configuredAgentId,
        aiPromptVersion: this.devRevService.promptVersion,
        // New feedback replaces the old one, so any thumbs up/down given on it no longer applies
        feedbackRating: null,
      });

      this.logger.log(
        `[handleMessageEvent] Answer updated for attemptAnsId=${job.attemptAnsId}, score=${feedbackResult?.score}`,
      );
    } catch (err) {
      this.logger.error(`[handleMessageEvent] Failed to update answer ${job.attemptAnsId}: ${err?.message}`);
      throw err;
    }

    // Invalidate status cache so the next poll fetches fresh data from DB
    try {
      await this.cacheManager.del(
        aiFeedbackStatusCacheKey(job.tenantId, job.organisationId, job.attemptId),
      );
      this.logger.log(`[handleMessageEvent] Cache invalidated for attemptId=${job.attemptId}`);
    } catch (cacheErr) {
      this.logger.warn(`[handleMessageEvent] Cache invalidation failed (non-fatal): ${cacheErr?.message}`);
    }

    // DevRev sync (flagged tests only): queued with a short delay, never throws.
    this.devRevSync?.aiReviewFinished(job.attemptId, 'received');
  }

  async handleErrorEvent(agentResponse: DevRevAgentResponse): Promise<void> {
    const jobId = agentResponse.client_metadata?.session_id;
    if (!jobId) return;

    const job = await this.jobRepository.findOne({ where: { id: jobId } });
    if (!job || job.status === AIFeedbackJobStatus.COMPLETED) return;

    const failureReason =
      agentResponse.error?.message ?? 'DevRev agent error event';

    await this.jobRepository.update(jobId, {
      status: AIFeedbackJobStatus.FAILED,
      failureReason,
      webhookReceived: true,
      eventType: 'error',
      responsePayload: agentResponse as any,
    } as any);

    await this.answerRepository.update(job.attemptAnsId, { aiReviewStatus: AI_REVIEW_STATUS_FAILED });

    this.logger.error(`[handleErrorEvent] Job ${jobId} marked FAILED: ${failureReason}`);

    // Invalidate status cache so the next poll sees the failure
    try {
      await this.cacheManager.del(
        aiFeedbackStatusCacheKey(job.tenantId, job.organisationId, job.attemptId),
      );
    } catch (cacheErr) {
      this.logger.warn(`[handleErrorEvent] Cache invalidation failed (non-fatal): ${cacheErr?.message}`);
    }

    // DevRev sync (flagged tests only): queued with a short delay, never throws.
    this.devRevSync?.aiReviewFinished(job.attemptId, 'failed');
  }

  private parseFeedbackResult(
    raw: string,
    jobId: string,
  ): AiFeedbackResult | null {
    if (!raw) return null;

    // Try strict JSON first
    try {
      const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
      // The raw string itself may be a JSON-escaped string — unwrap it
      const unwrapped = cleaned.startsWith('"') ? JSON.parse(cleaned) : cleaned;
      const parsed = JSON.parse(unwrapped);

      // New structured format: { feedback: { summary, strengths, growth_areas, ... }, metadata }
      if (parsed?.feedback?.summary) {
        const { summary, strengths, growth_areas, criteria_breakdown, next_steps, resubmission_encouraged } = parsed.feedback;
        const [scoreNum, maxScoreNum] = (summary.score ?? '0/0').split('/').map(Number);
        const result: AiFeedbackResult = {
          score: scoreNum ?? 0,
          maxScore: maxScoreNum ?? 0,
          scorePercentage: summary.score_percentage,
          band: summary.band,
          headline: summary.headline,
          strengths: Array.isArray(strengths) ? strengths : [],
          areasForImprovement: Array.isArray(growth_areas) ? growth_areas : [],
          criteriaBreakdown: Array.isArray(criteria_breakdown) ? criteria_breakdown : [],
          nextSteps: next_steps,
          resubmissionEncouraged: resubmission_encouraged,
          overallFeedback: summary.headline ?? '',
          metadata: parsed.metadata,
        };
        this.logger.log(`Job ${jobId}: structured JSON feedback parsed, score=${result.score}/${result.maxScore}, band=${result.band}`);
        return result;
      }

      // Legacy flat format: { score, maxScore, strengths, areasForImprovement, overallFeedback }
      if (
        typeof parsed.score === 'number' &&
        typeof parsed.maxScore === 'number' &&
        Array.isArray(parsed.strengths) &&
        Array.isArray(parsed.areasForImprovement) &&
        typeof parsed.overallFeedback === 'string'
      ) {
        this.logger.log(`Job ${jobId}: legacy JSON feedback parsed, score=${parsed.score}/${parsed.maxScore}`);
        return parsed as AiFeedbackResult;
      }
    } catch {
      // Agent returned markdown — extract structured fields below
    }

    // Matches "6/8", "14 / 15", "**6/8**" but not dates like 10/12/2024
    const scoreMatch = /(?<!\d\/\d+)\*{0,2}(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\*{0,2}(?!\/\d)/.exec(raw);
    const score = scoreMatch ? Number.parseFloat(scoreMatch[1]) : 0;
    const maxScore = scoreMatch ? Number.parseFloat(scoreMatch[2]) : 0;

    // Extract strengths: numbered/bulleted items under a Strengths section
    const strengths = this.extractSection(raw, ['strengths', 'strength']);

    // Extract areas for improvement: under Gaps/Improvements/Areas section
    const areasForImprovement = this.extractSection(raw, [
      'gaps to address',
      'areas for improvement',
      'improvement',
      'suggestions to improve',
      'suggestions',
    ]);

    this.logger.log(`Job ${jobId}: markdown feedback parsed, score=${score}/${maxScore}, strengths=${strengths.length}, improvements=${areasForImprovement.length}`);

    return {
      score,
      maxScore,
      strengths: strengths.map((detail) => ({ title: '', detail })),
      areasForImprovement: areasForImprovement.map((detail) => ({ title: '', detail })),
      overallFeedback: raw,
    };
  }

  private extractSection(markdown: string, headingKeywords: string[]): string[] {
    const lines = markdown.split('\n');
    const items: string[] = [];
    let inSection = false;

    for (const line of lines) {
      const heading = line.replace(/[#*_]/g, '').toLowerCase().trim();

      // Detect section start
      if (headingKeywords.some((kw) => heading.includes(kw))) {
        inSection = true;
        continue;
      }

      // Stop at next heading
      if (inSection && /^#{1,4}\s/.test(line) && line.trim().length > 1) {
        break;
      }

      if (!inSection) continue;

      // Extract numbered or bulleted items: "1. text", "- text", "* text", "**Title:** text"
      const itemMatch = /^\s*(?:\d+\.|[-*•])\s+(?:\*{1,2}[^*]+\*{1,2}[:\s—–-]*)?\s*(.+)/.exec(line);
      if (itemMatch) {
        const text = itemMatch[1].replace(/\*{1,2}/g, '').trim();
        if (text.length > 3) items.push(text);
      }
    }

    return items;
  }
}
