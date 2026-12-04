import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import {
  DevRevExecuteAsyncPayload,
  QuestionContext,
} from './interfaces/ai-feedback.interface';
import { TestUserAnswerAIFeedbackJob } from './entities/test-user-answer-ai-feedback-job.entity';
import { DevRevTokenService } from './devrev-token.service';

const PROMPT_VERSION = 'v1';

@Injectable()
export class DevRevService {
  private readonly logger = new Logger(DevRevService.name);
  private readonly baseUrl: string;
  private readonly agentId: string;
  private readonly webhookId: string;

  constructor(
    private readonly configService: ConfigService,
    private readonly tokenService: DevRevTokenService,
  ) {
    this.baseUrl = this.configService.get<string>(
      'DEVREV_BASE_URL',
      'https://api.devrev.ai/internal',
    );
    this.agentId = this.configService.get<string>('DEVREV_AGENT_ID', '');
    this.webhookId = this.configService.get<string>('DEVREV_WEBHOOK_ID', '');

    if (!this.agentId || !this.webhookId) {
      this.logger.warn(
        'DEVREV_AGENT_ID or DEVREV_WEBHOOK_ID not set — AI feedback will not work',
      );
    } else {
      this.logger.log(`DevRev service ready. Agent: ${this.agentId}, Webhook: ${this.webhookId}`);
    }
  }

  buildPrompt(ctx: QuestionContext): string {
    const name = ctx.learnerName || 'Learner';
    return `Please evaluate the following submission from learner: ${name}.\nrubric_id: ${ctx.rubricId ?? 'N/A'}\nAnswer: ${ctx.answer}`;
  }

  async executeAssessmentFeedbackAgent(
    job: TestUserAnswerAIFeedbackJob,
    questionContext: QuestionContext,
  ): Promise<{ requestPayload: DevRevExecuteAsyncPayload; agentRequestId?: string }> {
    if (!this.webhookId) {
      throw new Error(
        'DevRev webhook is not active. Ensure ngrok is running before starting the service, ' +
        'or set DEVREV_WEBHOOK_ID in .env.',
      );
    }

    // Unique per request — appending jobId ensures retries get a distinct session
    const sessionObject = `${job.attemptId}_${job.questionId}_${job.id}`;
    const message = this.buildPrompt(questionContext);

    // Use test-level agentId stored on the job; fall back to env-configured agent
    const resolvedAgentId = job.agentId || this.agentId;

    const payload: DevRevExecuteAsyncPayload = {
      agent: resolvedAgentId,
      event: {
        input_message: { message },
      },
      session_object: sessionObject,
      webhook_target: { webhook: this.webhookId },
      client_metadata: {
        attemptAnsId: job.attemptAnsId,
        attemptId: job.attemptId,
        questionId: job.questionId,
        session_id: job.id,
        rubric_id: job.rubricId,
      },
    };

    this.logger.log(
      `Executing DevRev async agent for job ${job.id}, session ${sessionObject}`,
    );
    // The payload holds the learner's answer and name: never log it.

    try {
      const response = await axios.post(
        `${this.baseUrl}/ai-agents.events.execute-async`,
        payload,
        {
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.tokenService.getToken()}`,
          },
          timeout: 30_000,
        },
      );

      this.logger.log(
        `DevRev accepted job ${job.id} [${response.status}], request ${response.data?.request_id || response.data?.id || '?'}`,
      );

      return {
        requestPayload: { ...payload, promptVersion: PROMPT_VERSION } as any,
        agentRequestId: response.data?.request_id || response.data?.id,
      };
    } catch (error) {
      if (axios.isAxiosError(error)) {
        // DevRev's error message can echo the request (answers), so log only its type.
        this.logger.error(
          `DevRev API error for job ${job.id} [${error.response?.status ?? error.code ?? 'no response'}]: ${
            (error.response?.data as any)?.type ?? 'unknown'
          }`,
        );
      }
      throw error;
    }
  }

  get promptVersion(): string {
    return PROMPT_VERSION;
  }

  get configuredAgentId(): string {
    return this.agentId;
  }

  get configuredWebhookId(): string {
    return this.webhookId;
  }
}
