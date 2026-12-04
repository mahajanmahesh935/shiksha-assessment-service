import { Injectable, NotFoundException, BadRequestException, Optional } from '@nestjs/common';
import { DevRevSyncQueue } from '../devrev-sync/devrev-sync.queue';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, QueryRunner, IsNull, Not, In } from 'typeorm';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Inject } from '@nestjs/common';
import { Cache } from 'cache-manager';
import { Question, QuestionStatus, QuestionType } from './entities/question.entity';
import { QuestionOption } from './entities/question-option.entity';
import { OptionQuestion } from './entities/option-question.entity';
import { CreateQuestionDto } from './dto/create-question.dto';
import { UpdateQuestionDto } from './dto/update-question.dto';
import { QueryQuestionDto } from './dto/query-question.dto';
import { CreateQuestionAssociationDto } from './dto/create-question-association.dto';
import { AuthContext } from '@/common/interfaces/auth.interface';
import { TestsService } from '../tests/tests.service';
import { DataSource } from 'typeorm';
import { TestQuestion } from '../tests/entities/test-question.entity';
import {
  Test,
  allowsFileTypeQuestion,
  isFormStyleTestGrading,
} from '../tests/entities/test.entity';
import { OrderingService } from '../../common/services/ordering.service';
import { TestSection } from '../tests/entities/test-section.entity';
import { SectionStatus } from '../tests/dto/create-section.dto';
import {
  assertExtensionsSubsetOfServerAllowlist,
  normalizeFileExtension,
} from '@/common/config/file-upload.config';

@Injectable()
export class QuestionsService {
  constructor(
    @InjectRepository(Question)
    private readonly questionRepository: Repository<Question>,
    @InjectRepository(QuestionOption)
    private readonly questionOptionRepository: Repository<QuestionOption>,
    @InjectRepository(OptionQuestion)
    private readonly optionQuestionRepository: Repository<OptionQuestion>,
    @InjectRepository(TestSection)
    private readonly testSectionRepository: Repository<TestSection>,
    @InjectRepository(Test)
    private readonly testRepository: Repository<Test>,
    @InjectRepository(TestQuestion)
    private readonly testQuestionRepository: Repository<TestQuestion>,
    @Inject(CACHE_MANAGER)
    private readonly cacheManager: Cache,
    private readonly testsService: TestsService,
    private readonly dataSource: DataSource,
    private readonly orderingService: OrderingService,
    @Optional() private readonly devRevSync?: DevRevSyncQueue,
  ) {}

  /**
   * Validates conditional question parameters
   * @param optionId - The option ID to validate
   * @param parentId - The parent question ID to validate
   * @param authContext - Authentication context
   */
  private async validateConditionalQuestionParameters(
    optionId: string | undefined,
    parentId: string | undefined,
    authContext: AuthContext
  ): Promise<void> {
    if (optionId && !parentId) {
      throw new BadRequestException('parentQuestionId is required when optionId is provided');
    }
    if (parentId && optionId) {
      // Validate that the parent question exists
      const parentQuestion = await this.questionRepository.findOne({
        where: {
          questionId: parentId,
          tenantId: authContext.tenantId,
          organisationId: authContext.organisationId,
        },
      });
      if (!parentQuestion) {
        throw new NotFoundException('Parent question not found');
      }

      // Validate that the option belongs to the parent question
      const option = await this.questionOptionRepository.findOne({
        where: {
          questionOptionId: optionId,
          questionId: parentId,
          tenantId: authContext.tenantId,
          organisationId: authContext.organisationId,
        },
      });
      if (!option) {
        throw new BadRequestException('Option does not belong to the specified parent question');
      }
    }
  }

  async create(createQuestionDto: CreateQuestionDto, authContext: AuthContext): Promise<Question> {
    const { options, testId, sectionId, isCompulsory, syncToDevrev, optionId, parentId, ...questionData } = createQuestionDto;
    
    // Validate input parameters first
    if (testId && !sectionId) {
      throw new BadRequestException('sectionId is required when testId is provided');
    }
    if (!testId && sectionId) {
      throw new BadRequestException('testId is required when sectionId is provided');
    }
    // Validate test and section existence before starting transaction
    let test: Test | null = null;
    let section: TestSection | null = null;
    
    if (testId && sectionId) {
      // Validate test exists
      test = await this.testRepository.findOne({
        where: {
          testId,
          tenantId: authContext.tenantId,
          organisationId: authContext.organisationId,
        },
      });
      if (!test) {
        throw new NotFoundException('Test not found');
      }
      createQuestionDto.gradingType = test.gradingType;
      
      // Validate section exists
      section = await this.testSectionRepository.findOne({
        where: {
          sectionId,
          testId,
          tenantId: authContext.tenantId,
          organisationId: authContext.organisationId,
        },
      });
      if (!section) {
        throw new NotFoundException('Section not found');
      }
    }

    // Validate conditional question parameters
    await this.validateConditionalQuestionParameters(optionId, parentId, authContext);

    // Validate question data (includes duplicate text check)
    await this.validateQuestionData(createQuestionDto, authContext);

    this.assertFileQuestionGradingAllowed(createQuestionDto);

    this.validateFileQuestionAllowedExtensions(createQuestionDto.type, createQuestionDto.params);

    // Skip strict option validation only for feedback / reflection (not assessment — MCQ etc. still validated)
    const shouldSkipAnswerValidation = isFormStyleTestGrading(createQuestionDto.gradingType);
    
    if (!shouldSkipAnswerValidation) {
      // Validate question options
      this.validateQuestionOptions(createQuestionDto);

      // Validate question parameters
      this.validateQuestionParams(createQuestionDto.type, createQuestionDto.params, createQuestionDto.marks);
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    
   
    try {
      // Create question with parentId if provided
      const questionPayload: Record<string, unknown> = {
        ...questionData,
        parentId,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
        createdBy: authContext.userId,
      };
      if (questionData.params !== undefined) {
        questionPayload.params = this.cloneParamsWithNormalizedFileExtensions(
          questionData.params as Record<string, unknown>,
        );
      }
      const question = this.questionRepository.create(questionPayload as unknown as Question);
      const savedQuestion = await queryRunner.manager.save(Question, question);
      
      // Create options if provided
      if (options && options.length > 0) {
        const questionOptions = options.map(optionData =>
          this.questionOptionRepository.create({
            ...optionData,
            questionId: savedQuestion.questionId,
            tenantId: authContext.tenantId,
            organisationId: authContext.organisationId,
          })
        );
        await queryRunner.manager.save(QuestionOption, questionOptions);
      }
      
      // Create option-question relationship if optionId is provided
      if (optionId && savedQuestion.questionId) {
        const optionQuestion = new OptionQuestion();
        optionQuestion.optionId = optionId;
        optionQuestion.questionId = savedQuestion.questionId;
        optionQuestion.tenantId = authContext.tenantId;
        optionQuestion.organisationId = authContext.organisationId;
        optionQuestion.ordering = 0;
        optionQuestion.isActive = true;
        
        await queryRunner.manager.save(OptionQuestion, optionQuestion);
      }
      
      if (testId && sectionId) {
        const isTestObjective = await this.testsService.checkIfTestIsObjective(testId, authContext);

        let isObjective = false;
        if(isTestObjective && savedQuestion.type !== QuestionType.SUBJECTIVE && savedQuestion.type !== QuestionType.ESSAY && savedQuestion.type !== QuestionType.FILE) {
          isObjective = true;
        }

        await this.testRepository.update(testId, { isObjective });
        const testQuestionRepo = queryRunner.manager.getRepository(TestQuestion);
        // Add question to test with isConditional flag based on parentId
        const testQuestion = testQuestionRepo.create({
          testId,
          sectionId,
          questionId: savedQuestion.questionId,
          ordering: await this.orderingService.getNextQuestionOrderWithRunner(queryRunner, testId, sectionId, authContext),
          isCompulsory: isCompulsory || false,
          isConditional: !!parentId, // Set isConditional based on whether question has parentId
          syncToDevrev: syncToDevrev ?? true,
          tenantId: authContext.tenantId,
          organisationId: authContext.organisationId,
        });
        await testQuestionRepo.save(testQuestion);
      }      
      
      await queryRunner.commitTransaction();
      
      // Invalidate old question cache (don't change)
      await this.invalidateQuestionCache(authContext.tenantId);
      
      // If question was added to a test, invalidate test hierarchy cache for that specific test
      if (testId && sectionId) {
        try {
          await this.testsService.invalidateTestHierarchyCache(
            testId,
            authContext.tenantId,
            authContext.organisationId,
          );
        } catch (error) {
          // Log error but don't fail the operation
          console.warn(`Failed to invalidate test hierarchy cache for test ${testId}:`, error);
        }
      }
      
      // Return the created question (with options)
      return this.findOne(savedQuestion.questionId, authContext);
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async findAll(queryDto: QueryQuestionDto, authContext: AuthContext) {
    const cacheKey = `questions:${authContext.tenantId}:${JSON.stringify(queryDto)}`;
    const cached = await this.cacheManager.get(cacheKey);
    
    if (cached) {
      return cached;
    }

    const { 
      limit = 10, 
      offset = 0, 
      search, 
      status, 
      type, 
      level, 
      categoryId, 
      minMarks, 
      maxMarks, 
      categories,
      difficultyLevels,
      questionTypes,
      tags,
      marks,
      excludeQuestionIds,
      includeQuestionIds,
      timeRangeFrom,
      timeRangeTo,
      rulePreview,
      sortBy = 'createdAt', 
      sortOrder = 'DESC' 
    } = queryDto;

    const queryBuilder = this.questionRepository
      .createQueryBuilder('question')
      .leftJoinAndSelect('question.options', 'options')
      .where('question.tenantId = :tenantId', { tenantId: authContext.tenantId })
      .andWhere('question.organisationId = :organisationId', { organisationId: authContext.organisationId });

    // Text search
    if (search) {
      queryBuilder.andWhere(
        '(question.text ILIKE :search OR question.description ILIKE :search)',
        { search: `%${search}%` }
      );
    }

    // Basic filters
    if (status) {
      queryBuilder.andWhere('question.status = :status', { status });
    }

    if (type) {
      queryBuilder.andWhere('question.type = :type', { type });
    }

    if (level) {
      queryBuilder.andWhere('question.level = :level', { level });
    }

    if (categoryId) {
      queryBuilder.andWhere('question.categoryId = :categoryId', { categoryId });
    }

    // Rule criteria filters
    if (categories && categories.length > 0) {
      queryBuilder.andWhere('question.categoryId IN (:...categories)', { categories });
    }

    if (difficultyLevels && difficultyLevels.length > 0) {
      queryBuilder.andWhere('question.level IN (:...difficultyLevels)', { difficultyLevels });
    }

    if (questionTypes && questionTypes.length > 0) {
      queryBuilder.andWhere('question.type IN (:...questionTypes)', { questionTypes });
    }

    if (tags && tags.length > 0) {
      // Assuming tags are stored as JSONB array in the question entity
      // If tags are stored differently, adjust this query accordingly
      queryBuilder.andWhere('question.tags @> :tags', { tags: JSON.stringify(tags) });
    }

    if (marks && marks.length > 0) {
      queryBuilder.andWhere('question.marks IN (:...marks)', { marks });
    }

    // Marks range (minMarks and maxMarks take precedence over marks array if both are provided)
    if (minMarks !== undefined || maxMarks !== undefined) {
      if (minMarks !== undefined && maxMarks !== undefined) {
        queryBuilder.andWhere('question.marks BETWEEN :minMarks AND :maxMarks', { minMarks, maxMarks });
      } else if (minMarks !== undefined) {
        queryBuilder.andWhere('question.marks >= :minMarks', { minMarks });
      } else if (maxMarks !== undefined) {
        queryBuilder.andWhere('question.marks <= :maxMarks', { maxMarks });
      }
    }

    // Include/Exclude specific questions
    if (excludeQuestionIds && excludeQuestionIds.length > 0) {
      queryBuilder.andWhere('question.questionId NOT IN (:...excludeQuestionIds)', { excludeQuestionIds });
    }

    if (includeQuestionIds && includeQuestionIds.length > 0) {
      queryBuilder.andWhere('question.questionId IN (:...includeQuestionIds)', { includeQuestionIds });
    }

    // Time range filter
    if (timeRangeFrom || timeRangeTo) {
      if (timeRangeFrom && timeRangeTo) {
        queryBuilder.andWhere('question.createdAt BETWEEN :timeRangeFrom AND :timeRangeTo', {
          timeRangeFrom: new Date(timeRangeFrom),
          timeRangeTo: new Date(timeRangeTo)
        });
      } else if (timeRangeFrom) {
        queryBuilder.andWhere('question.createdAt >= :timeRangeFrom', {
          timeRangeFrom: new Date(timeRangeFrom)
        });
      } else if (timeRangeTo) {
        queryBuilder.andWhere('question.createdAt <= :timeRangeTo', {
          timeRangeTo: new Date(timeRangeTo)
        });
      }
    }

    // Rule preview mode - only show published questions
    if (rulePreview === 'true') {
      queryBuilder.andWhere('question.status = :publishedStatus', { publishedStatus: QuestionStatus.PUBLISHED });
    }

    const total = await queryBuilder.getCount();

    queryBuilder
      .orderBy(`question.${sortBy}`, sortOrder as 'ASC' | 'DESC')
      .skip(offset)
      .take(limit);

    const questions = await queryBuilder.getMany();

    const result = {
      content: questions,
      totalElements: total,
      totalPages: Math.ceil(total / limit),
      currentPage: Math.floor(offset / limit) + 1,
      size: limit,
      // Add metadata for rule preview
      ...(rulePreview === 'true' && {
        metadata: {
          totalQuestions: total,
          availableForRules: total,
          rulePreviewMode: true
        }
      })
    };

    // Cache for 1 day
    await this.cacheManager.set(cacheKey, result, 86400);

    return result;
  }

  async findOne(id: string, authContext: AuthContext): Promise<Question> {
    const question = await this.questionRepository.findOne({
      where: {
        questionId: id,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
      },
      relations: ['options'],
    });

    if (!question) {
      throw new NotFoundException('Question not found');
    }

    return question;
  }

  async update(id: string, updateQuestionDto: UpdateQuestionDto, authContext: AuthContext): Promise<Question> {
    const question = await this.findOne(id, authContext);
    const { options, optionId, parentId, isCompulsory, syncToDevrev, testId, sectionId, ...questionData } = updateQuestionDto;

    // The DevRev sync flag lives on one test–question link. A question can be in
    // several tests, so it is never changed on all of them at once.
    if (syncToDevrev !== undefined && !(testId && sectionId)) {
      throw new BadRequestException('syncToDevrev can only be set together with testId and sectionId');
    }

    // Validate conditional question parameters
    await this.validateConditionalQuestionParameters(optionId, parentId, authContext);

    // Validate test and section if provided
    if (testId && sectionId) {
      // Validate test exists
      const test = await this.testRepository.findOne({
        where: {
          testId,
          tenantId: authContext.tenantId,
          organisationId: authContext.organisationId,
        },
      });
      if (!test) {
        throw new NotFoundException('Test not found');
      }
      
      // Validate section exists
      const section = await this.testSectionRepository.findOne({
        where: {
          sectionId,
          testId,
          tenantId: authContext.tenantId,
          organisationId: authContext.organisationId,
        },
      });
      if (!section) {
        throw new NotFoundException('Section not found');
      }
    }

    // Create a merged DTO for validation
    const mergedDto = { ...updateQuestionDto, ...question };
    
    // Validate question data
    this.validateQuestionData(mergedDto, authContext);

    this.assertFileQuestionGradingAllowed({
      type: mergedDto.type,
      gradingType: mergedDto.gradingType,
    });

    const effectiveType =
      updateQuestionDto.type !== undefined ? updateQuestionDto.type : question.type;
    const effectiveParams =
      updateQuestionDto.params !== undefined ? updateQuestionDto.params : question.params;
    this.validateFileQuestionAllowedExtensions(effectiveType, effectiveParams);

    const shouldSkipAnswerValidation = isFormStyleTestGrading(mergedDto.gradingType);
    
    if (!shouldSkipAnswerValidation) {
      // If question type is being updated, validate the new type with options
      if (questionData.type && questionData.type !== question.type) {
        this.validateQuestionOptions(mergedDto);
      } else if (options !== undefined) {
        // If options are being updated but type isn't changing, validate with current type
        const currentQuestionDto = {
          ...mergedDto,
          type: question.type
        };
        this.validateQuestionOptions(currentQuestionDto);
      }

      // Validate question parameters
      this.validateQuestionParams(mergedDto.type, mergedDto.params, mergedDto.marks);
    }

    const patch: Record<string, unknown> = {
      ...questionData,
      parentId,
      updatedBy: authContext.userId,
    };
    if (questionData.params !== undefined) {
      patch.params = this.cloneParamsWithNormalizedFileExtensions(
        questionData.params as Record<string, unknown>,
      );
    }
    Object.assign(question, patch);

    const updatedQuestion = await this.questionRepository.save(question);

    // Update options if provided
    if (options) {
      // Remove existing options
      await this.questionOptionRepository.delete({ questionId: id });
      
      // Create new options
      if (options.length > 0) {
        const questionOptions = options.map(optionData => 
          this.questionOptionRepository.create({
            ...optionData,
            questionId: id,
            tenantId: authContext.tenantId,
            organisationId: authContext.organisationId,
          })
        );
        
        await this.questionOptionRepository.save(questionOptions);
      }
    }

    // Handle option-question relationship updates
    if (optionId !== undefined) {
      // Remove existing option-question relationships for this question
      await this.optionQuestionRepository.delete({ questionId: id });
      
      // Create new relationship if optionId is provided
      if (optionId) {
        const optionQuestion = new OptionQuestion();
        optionQuestion.optionId = optionId;
        optionQuestion.questionId = id;
        optionQuestion.tenantId = authContext.tenantId;
        optionQuestion.organisationId = authContext.organisationId;
        optionQuestion.ordering = 0;
        optionQuestion.isActive = true;
        
        await this.optionQuestionRepository.save(optionQuestion);
      }
    }

    // Update testQuestion isConditional flag if question is in any tests
    if (parentId !== undefined) {
      await this.updateTestQuestionConditionalFlag(id, !!parentId, authContext);
    }

    // Update the DevRev sync flag on this test–question link
    if (syncToDevrev !== undefined && testId && sectionId) {
      await this.applyLinkSyncFlag(id, testId, sectionId, syncToDevrev, authContext);
    }

    // Update isCompulsory in TestQuestion if provided
    if (isCompulsory !== undefined) {
      if (testId && sectionId) {
        // Update specific TestQuestion record
        const testQuestion = await this.testQuestionRepository.findOne({
          where: {
            questionId: id,
            testId,
            sectionId,
            tenantId: authContext.tenantId,
            organisationId: authContext.organisationId,
          },
        });

        if (testQuestion) {
          testQuestion.isCompulsory = isCompulsory;
          await this.testQuestionRepository.save(testQuestion);
        } else {
          throw new NotFoundException('Question is not associated with the specified test and section');
        }
      } else {
        // Update isCompulsory for all TestQuestion records for this question
        await this.testQuestionRepository.update(
          {
            questionId: id,
            tenantId: authContext.tenantId,
            organisationId: authContext.organisationId,
          },
          {
            isCompulsory: isCompulsory,
          }
        );
      }
    }

    // Invalidate old question cache (don't change)
    await this.invalidateQuestionCache(authContext.tenantId);
    
    // Invalidate test hierarchy cache for all tests using this question
    await this.invalidateTestHierarchyCacheForQuestion(
      id,
      authContext.tenantId,
      authContext.organisationId,
    );
    
    return this.findOne(id, authContext);
  }

  async remove(id: string, authContext: AuthContext): Promise<void> {
    const question = await this.findOne(id, authContext);
    
    // Soft delete: Update status to archived instead of hard delete
    await this.questionRepository.update(
      { 
        questionId: id,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId 
      },
      { status: QuestionStatus.ARCHIVED }
    );
    
    // Invalidate old question cache (don't change)
    await this.invalidateQuestionCache(authContext.tenantId);
    
    // Invalidate test hierarchy cache for all tests using this question
    await this.invalidateTestHierarchyCacheForQuestion(
      id,
      authContext.tenantId,
      authContext.organisationId,
    );
  }

  /**
   * Updates the isConditional flag for a question in all tests
   * @param questionId - ID of the question
   * @param isConditional - Whether the question is conditional
   * @param authContext - Authentication context
   */
  /**
   * Sets syncToDevrev on one test–question link and, if it changed, queues a
   * DevRev re-sync of every learner with an attempt on that test.
   */
  async applyLinkSyncFlag(
    questionId: string,
    testId: string,
    sectionId: string,
    syncToDevrev: boolean,
    authContext: AuthContext,
  ): Promise<void> {
    const previous = await this.updateLinkSyncFlag(questionId, testId, sectionId, syncToDevrev, authContext);
    if (previous !== null) {
      this.devRevSync?.flagChanged(testId, {
        what: `question ${questionId} syncToDevrev`,
        nowOn: syncToDevrev,
        questionId,
      });
    }
  }

  /**
   * Sets syncToDevrev on one test–question link. Returns the previous value, or
   * null when nothing changed.
   */
  private async updateLinkSyncFlag(
    questionId: string,
    testId: string,
    sectionId: string,
    syncToDevrev: boolean,
    authContext: AuthContext,
  ): Promise<boolean | null> {
    const link = await this.testQuestionRepository.findOne({
      where: {
        questionId,
        testId,
        sectionId,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
      },
    });
    if (!link) {
      throw new NotFoundException('Question is not associated with the specified test and section');
    }
    if (link.syncToDevrev === syncToDevrev) return null;
    const previous = link.syncToDevrev;
    link.syncToDevrev = syncToDevrev;
    await this.testQuestionRepository.save(link);
    return previous;
  }

  private async updateTestQuestionConditionalFlag(questionId: string, isConditional: boolean, authContext: AuthContext): Promise<void> {
    try {
      // Update all TestQuestion records for this question within the current tenant/organization
      const updateResult = await this.testQuestionRepository.update(
        {
          questionId: questionId,
          tenantId: authContext.tenantId,
          organisationId: authContext.organisationId,
        },
        {
          isConditional: isConditional,
        }
      );

      // Log the update for monitoring purposes
      console.log(`Updated isConditional flag for question ${questionId} to ${isConditional} in ${updateResult.affected} test questions`);
    } catch (error) {
      // Log the error but don't throw to avoid breaking the main operation
      console.error(`Failed to update isConditional flag for question ${questionId}:`, error);
      
      // In a production environment, you might want to:
      // 1. Send this to a monitoring service
      // 2. Queue a retry operation
      // 3. Or throw the error if this is critical for data consistency
      throw new Error(`Failed to update conditional flag for question ${questionId}: ${error.message}`);
    }
  }

  /**
   * Invalidates the question cache for a specific tenant
   * Sets a cache invalidation timestamp that can be checked by cache consumers
   * @param tenantId - The tenant ID for which to invalidate the cache
   */
  private async invalidateQuestionCache(tenantId: string): Promise<void> {
    try {
      // Set a cache invalidation timestamp that can be checked (old cache - don't change)
      await this.cacheManager.set(`question_cache_invalidated:${tenantId}`, Date.now(), 86400);
    } catch (error) {
      // Log error but don't fail the operation
      console.warn('Failed to invalidate question cache:', error);
    }
  }

  /**
   * Invalidate test hierarchy cache for all tests using a specific question
   * @param questionId - The question ID
   * @param tenantId - The tenant ID
   * @param organisationId - The organisation ID
   */
  private async invalidateTestHierarchyCacheForQuestion(
    questionId: string,
    tenantId: string,
    organisationId: string,
  ): Promise<void> {
    try {
      // Use TestsService to invalidate test hierarchy cache
      await this.testsService.invalidateTestHierarchyCacheForQuestion(
        questionId,
        tenantId,
        organisationId,
      );
    } catch (error) {
      // Log error but don't fail the operation
      console.warn(`Failed to invalidate test hierarchy cache for question ${questionId}:`, error);
    }
  }

  async getQuestionsForRulePreview(ruleCriteria: any, authContext: AuthContext) {
    const cacheKey = `rule_preview:${authContext.tenantId}:${JSON.stringify(ruleCriteria)}`;
    const cached = await this.cacheManager.get(cacheKey);
    
    if (cached) {
      return cached;
    }

    const queryBuilder = this.questionRepository
      .createQueryBuilder('question')
      .leftJoinAndSelect('question.options', 'options')
      .where('question.tenantId = :tenantId', { tenantId: authContext.tenantId })
      .andWhere('question.organisationId = :organisationId', { organisationId: authContext.organisationId })
      .andWhere('question.status = :status', { status: QuestionStatus.PUBLISHED });

    // Apply rule criteria
    if (ruleCriteria.categories && ruleCriteria.categories.length > 0) {
      queryBuilder.andWhere('question.categoryId IN (:...categories)', { categories: ruleCriteria.categories });
    }

    if (ruleCriteria.difficultyLevels && ruleCriteria.difficultyLevels.length > 0) {
      queryBuilder.andWhere('question.level IN (:...difficultyLevels)', { difficultyLevels: ruleCriteria.difficultyLevels });
    }

    if (ruleCriteria.questionTypes && ruleCriteria.questionTypes.length > 0) {
      queryBuilder.andWhere('question.type IN (:...questionTypes)', { questionTypes: ruleCriteria.questionTypes });
    }

    if (ruleCriteria.marks && ruleCriteria.marks.length > 0) {
      queryBuilder.andWhere('question.marks IN (:...marks)', { marks: ruleCriteria.marks });
    }

    if (ruleCriteria.tags && ruleCriteria.tags.length > 0) {
      queryBuilder.andWhere('question.tags @> :tags', { tags: JSON.stringify(ruleCriteria.tags) });
    }

    if (ruleCriteria.excludeQuestionIds && ruleCriteria.excludeQuestionIds.length > 0) {
      queryBuilder.andWhere('question.questionId NOT IN (:...excludeQuestionIds)', { excludeQuestionIds: ruleCriteria.excludeQuestionIds });
    }

    if (ruleCriteria.includeQuestionIds && ruleCriteria.includeQuestionIds.length > 0) {
      queryBuilder.andWhere('question.questionId IN (:...includeQuestionIds)', { includeQuestionIds: ruleCriteria.includeQuestionIds });
    }

    if (ruleCriteria.timeRange) {
      queryBuilder.andWhere('question.createdAt BETWEEN :fromDate AND :toDate', {
        fromDate: ruleCriteria.timeRange.from,
        toDate: ruleCriteria.timeRange.to,
      });
    }

    const questions = await queryBuilder.getMany();

    // Calculate metadata
    const totalQuestions = questions.length;
    const totalMarks = questions.reduce((sum, q) => sum + q.marks, 0);
    const marksDistribution = questions.reduce((acc, q) => {
      acc[q.marks] = (acc[q.marks] || 0) + 1;
      return acc;
    }, {} as Record<number, number>);

    const result = {
      questions,
      metadata: {
        totalQuestions,
        totalMarks,
        marksDistribution,
        averageMarks: totalQuestions > 0 ? (totalMarks / totalQuestions).toFixed(2) : 0,
        questionTypes: questions.reduce((acc, q) => {
          acc[q.type] = (acc[q.type] || 0) + 1;
          return acc;
        }, {} as Record<string, number>),
        difficultyLevels: questions.reduce((acc, q) => {
          acc[q.level] = (acc[q.level] || 0) + 1;
          return acc;
        }, {} as Record<string, number>),
        categories: questions.reduce((acc, q) => {
          if (q.categoryId) {
            acc[q.categoryId] = (acc[q.categoryId] || 0) + 1;
          }
          return acc;
        }, {} as Record<string, number>)
      }
    };

    // Cache for 30 minutes (shorter cache for preview)
    await this.cacheManager.set(cacheKey, result, 1800);

    return result;
  }

  /**
   * Validates question options based on the question type
   * Ensures options meet the requirements for the specific question type
   * Also validates duplicates and partial scoring
   * @param questionDto - The question DTO containing type, options, and marks
   */
  private validateQuestionOptions(questionDto: CreateQuestionDto): void {
    const { type, options, marks: questionMarks } = questionDto;

    // For all question types, if options are provided, validate them
    if (options && options.length > 0) {
      // Validate that all options have required fields
      // this.validateOptionFields(options, questionMarks);
      
      // Validate for duplicate options
      this.validateDuplicateOptionsInternal(questionDto);
      
      // Additional validation for specific question types
      switch (type) {
        case QuestionType.MCQ:
        case QuestionType.TRUE_FALSE: {
          this.validateSingleCorrectAnswer(options, type);
          break;
        }
          
        case QuestionType.MULTIPLE_ANSWER:
        case QuestionType.CHECKBOX: {
          this.validateMultipleAnswerOptions(options, questionDto);
          break;
        }
          
        case QuestionType.FILL_BLANK: {
          this.validateFillBlankOptions(options, questionDto);
          break;
        }
          
        case QuestionType.MATCH: {
          this.validateMatchOptions(options);
          break;
        }
          
        case QuestionType.DROPDOWN: {
          this.validateDropdownOptions(options, questionDto);
          break;
        }
      }
    }

    // Validate partial scoring for all question types that support it
    if (questionDto.allowPartialScoring && options) {
      this.validatePartialScoring(questionDto, options, questionMarks);
    }
  }

  /**
   * Validates question parameters for specific question types
   * Checks parameter constraints like maxLength > minLength and wordLimit > 0
   * @param type - The question type
   * @param params - Optional parameters object containing validation rules
   * @param marks - Optional question marks for validation
   */
  /**
   * Validates params.allowedFileExtensions for `file` questions (and rejects on other types).
   * Runs for all grading types so feedback/reflection file questions still get this check.
   */
  private validateFileQuestionAllowedExtensions(
    type: QuestionType,
    params?: { allowedFileExtensions?: string[]; maxFileSizeMb?: number } | null,
  ): void {
    const list = params?.allowedFileExtensions;
    if (list !== undefined && list !== null && Array.isArray(list)) {
      if (type !== QuestionType.FILE) {
        if (list.length > 0) {
          throw new BadRequestException('params.allowedFileExtensions is only valid for question type "file".');
        }
      } else {
        if (list.length === 0) {
          throw new BadRequestException(
            'params.allowedFileExtensions cannot be empty. Omit the field to allow all supported file types.',
          );
        }
        try {
          assertExtensionsSubsetOfServerAllowlist(list);
        } catch (e) {
          throw new BadRequestException(e instanceof Error ? e.message : String(e));
        }
      }
    }

    const sizeMb = params?.maxFileSizeMb;
    if (sizeMb !== undefined && sizeMb !== null) {
      if (type !== QuestionType.FILE) {
        throw new BadRequestException('params.maxFileSizeMb is only valid for question type "file".');
      }
      if (!Number.isInteger(sizeMb) || sizeMb < 1) {
        throw new BadRequestException('params.maxFileSizeMb must be a positive integer (minimum 1 MB).');
      }
    }
  }

  private cloneParamsWithNormalizedFileExtensions(
    params?: Record<string, unknown> | null,
  ): Record<string, unknown> | undefined | null {
    if (params == null) {
      return params as undefined;
    }
    const list = (params as { allowedFileExtensions?: string[] }).allowedFileExtensions;
    if (!Array.isArray(list) || list.length === 0) {
      return params as Record<string, unknown>;
    }
    return {
      ...params,
      allowedFileExtensions: list.map((x) => normalizeFileExtension(x)),
    };
  }

  private validateQuestionParams(type: QuestionType, params?: any, marks?: number): void {
    if (!params) return;

    // Validate maxLength > minLength when both are provided
    if (params.maxLength !== undefined && params.minLength !== undefined) {
      if (params.maxLength <= params.minLength) {
        throw new BadRequestException('maxLength must be greater than minLength.');
      }
    }

    // Validate wordLimit is reasonable
    if (params.wordLimit !== undefined) {
      if (params.wordLimit <= 0) {
        throw new BadRequestException('wordLimit must be greater than 0.');
      }
    }
  }

  /**
   * File-type questions are only valid for feedback, reflection.prompt, and assessment grading.
   */
  private assertFileQuestionGradingAllowed(dto: {
    type?: QuestionType;
    gradingType?: string | null;
  }): void {
    if (dto.type === QuestionType.FILE && !allowsFileTypeQuestion(dto.gradingType)) {
      throw new BadRequestException(
        'Question type "file" is only allowed when gradingType is feedback, reflection.prompt, or assessment.',
      );
    }
  }

  /**
   * Validates basic question data including marks and text
   * Performs basic validation of question properties
   * @param createQuestionDto - The question DTO to validate
   */
  private async validateQuestionData(createQuestionDto: CreateQuestionDto, authContext: AuthContext): Promise<void> {
    const { marks: questionMarks } = createQuestionDto;

    // Validate question text length
    if (createQuestionDto.text && createQuestionDto.text.trim().length === 0) {
      throw new BadRequestException('Question text cannot be empty.');
    }
    //Removed this validation  - we need this for product.
    // validate duplicate question text
    //await this.validateDuplicateQuestionText(createQuestionDto, authContext);
    
    // Validate question marks are positive if specified
    // if (questionMarks !== undefined && questionMarks <= 0) {
    //   throw new BadRequestException('Question marks must be greater than 0.');
    // }

  }

  private async validateDuplicateQuestionText(createQuestionDto: CreateQuestionDto, authContext: AuthContext): Promise<void> {
    const { text } = createQuestionDto;
    const question = await this.questionRepository.findOne({
      where: {
        text,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
      },
    });
    if (question) {
      throw new BadRequestException('A question with the same text already exists');
    }
  }

  /**
   * Internal method to validate for duplicate options in the question
   * Checks for duplicate option texts and matchWith values for matching questions
   * @param questionDto - The question DTO to validate for duplicates
   */
  private validateDuplicateOptionsInternal(questionDto: CreateQuestionDto): void {
    const { options, type } = questionDto;

    if (!options || options.length === 0) {
      return;
    }

    // Check for duplicate option texts
    this.validateDuplicateTexts(options);

    // For matching questions, check for duplicate matchWith values
    if (type === QuestionType.MATCH) {
      this.validateDuplicateMatchWith(options);
    }
  }

  // Helper methods to reduce duplication
  /**
   * Validates individual option fields for completeness and correctness
   * Ensures each option has required fields and valid values
   * @param options - Array of option objects to validate
   * @param questionMarks - Optional question marks to validate against option marks
   */
  private validateOptionFields(options: any[], questionMarks?: number): void {
    options.forEach((option, index) => {
      if (!option.text || option.text.trim().length === 0) {
        throw new BadRequestException(`Option ${index + 1} must have a non-empty text.`);
      }
      
      // Validate isCorrect is a boolean
      if (typeof option.isCorrect !== 'boolean') {
        throw new BadRequestException(`Option ${index + 1} must have a valid isCorrect boolean value.`);
      }

      // Validate marks are positive if specified
      if (option.marks !== undefined && option.marks <= 0) {
        throw new BadRequestException(`Option ${index + 1} marks must be greater than 0.`);
      }

      // Validate marks don't exceed question marks
      if (option.marks !== undefined && questionMarks !== undefined && option.marks > questionMarks) {
        throw new BadRequestException(`Option ${index + 1} marks (${option.marks}) cannot exceed question marks (${questionMarks}).`);
      }
    });
  }

  /**
   * Validates that single-answer questions have exactly one correct option
   * Applies to MCQ and TRUE_FALSE question types
   * @param options - Array of option objects to validate
   * @param type - The question type for error messaging
   */
  private validateSingleCorrectAnswer(options: any[], type: QuestionType): void {
    const correctOptions = options.filter(option => option.isCorrect);
    if (correctOptions.length !== 1) {
      throw new BadRequestException(`${type} questions must have exactly one correct answer.`);
    }
  }

  /**
   * Validates multiple answer questions have at least one correct option
   * Also validates partial scoring consistency if enabled
   * @param options - Array of option objects to validate
   * @param questionDto - The complete question DTO for validation context
   */
  private validateMultipleAnswerOptions(options: any[], questionDto: CreateQuestionDto): void {
    const correctOptions = options.filter(option => option.isCorrect);
    if (correctOptions.length === 0) {
      throw new BadRequestException('Multiple answer questions must have at least one correct answer.');
    }
  }

  /**
   * Validates partial scoring for all question types that support it
   * Ensures question marks equal sum of correct option marks when partial scoring is enabled
   * @param questionDto - The complete question DTO for validation context
   * @param options - Array of option objects to validate
   * @param questionMarks - The total question marks to validate against
   */
  private validatePartialScoring(questionDto: CreateQuestionDto, options: any[], questionMarks?: number): void {
    const { type } = questionDto;

    switch (type) {
      case QuestionType.MCQ:
      case QuestionType.TRUE_FALSE:
        throw new BadRequestException(`Partial scoring is not supported for question type: ${type}`);
        break;
        
      case QuestionType.MULTIPLE_ANSWER:
        this.validateMultipleAnswerPartialScoring(options, questionMarks);
        break;
        
      case QuestionType.FILL_BLANK:
        // For fill blank, we need to group options by blankIndex first
        const optionsWithBlankIndex = options.filter(option => option.blankIndex !== undefined);
        const optionsByBlankIndex = this.groupOptionsByBlankIndex(optionsWithBlankIndex);
        this.validateFillBlankPartialScoring(optionsByBlankIndex, questionMarks);
        break;
        
      case QuestionType.MATCH:
        this.validateMatchPartialScoring(options, questionMarks);
        break;
        
      case QuestionType.SUBJECTIVE:
      case QuestionType.ESSAY:
        // These question types don't support partial scoring with options
        // They use rubric-based scoring instead
        break;

      
      default:
        throw new BadRequestException(`Partial scoring is not supported for question type: ${type}`);
    }
  }

  /**
   * Validates partial scoring consistency for match questions
   * Ensures all correct matches have marks and sum equals question marks
   * @param options - Array of option objects to validate
   * @param questionMarks - The total question marks to validate against
   */
  private validateMatchPartialScoring(options: any[], questionMarks?: number): void {
    const correctOptions = options.filter(option => option.isCorrect);
    const optionsWithMarks = correctOptions.filter(option => option.marks !== undefined);
    
    if (optionsWithMarks.length !== correctOptions.length) {
      throw new BadRequestException('All correct matches must have marks specified when partial scoring is enabled.');
    }

    const totalOptionMarks = correctOptions.reduce((sum, option) => sum + (option.marks || 0), 0);
    if (questionMarks !== undefined && totalOptionMarks !== questionMarks) {
      throw new BadRequestException(`Sum of match marks (${totalOptionMarks}) must equal question marks (${questionMarks}) when partial scoring is enabled.`);
    }
  }

  /**
   * Validates partial scoring consistency for multiple answer questions
   * Ensures all correct options have marks and total marks equal question marks
   * @param options - Array of option objects to validate
   * @param questionMarks - The total question marks to validate against
   */
  private validateMultipleAnswerPartialScoring(options: any[], questionMarks?: number): void {
    const correctOptions = options.filter(option => option.isCorrect);
    const optionsWithMarks = correctOptions.filter(option => option.marks !== undefined);
    
    if (optionsWithMarks.length !== correctOptions.length) {
      throw new BadRequestException('All correct options must have marks specified when partial scoring is enabled.');
    }

    const totalOptionMarks = correctOptions.reduce((sum, option) => sum + (option.marks || 0), 0);
    if (questionMarks !== undefined && totalOptionMarks !== questionMarks) {
      throw new BadRequestException(`Sum of option marks (${totalOptionMarks}) must equal question marks (${questionMarks}) when partial scoring is enabled.`);
    }
  }

  /**
   * Validates fill-in-the-blank question options
   * Ensures proper blankIndex structure and correct answer distribution
   * @param options - Array of option objects to validate
   * @param questionDto - The complete question DTO for validation context
   */
  private validateFillBlankOptions(options: any[], questionDto: CreateQuestionDto): void {
    // Fill in the blank questions should have options with blankIndex
    const optionsWithBlankIndex = options.filter(option => option.blankIndex !== undefined);
    if (optionsWithBlankIndex.length === 0) {
      throw new BadRequestException('Fill in the blank questions must have options with blankIndex specified.');
    }
    
    // Validate blankIndex values are sequential and don't have gaps
    this.validateSequentialBlankIndices(optionsWithBlankIndex);

    // Validate each blank has at least one correct answer
    const optionsByBlankIndex = this.groupOptionsByBlankIndex(optionsWithBlankIndex);
    this.validateEachBlankHasCorrectAnswer(optionsByBlankIndex);
  }

  /**
   * Validates partial scoring consistency for fill-in-the-blank questions
   * Ensures each blank has consistent marks for correct answers and total equals question marks
   * @param optionsByBlankIndex - Map of blank indices to their options
   * @param questionMarks - The total question marks to validate against
   */
  private validateFillBlankPartialScoring(optionsByBlankIndex: Map<number, any[]>, questionMarks?: number): void {
    // Validate each blank has marks specified for correct answers
    for (const [blankIndex, blankOptions] of optionsByBlankIndex) {
      const correctOptions = blankOptions.filter(option => option.isCorrect);

      // Validate marks are specified for correct options
      const optionsWithMarks = correctOptions.filter(option => option.marks !== undefined);
      if (optionsWithMarks.length !== correctOptions.length) {
        throw new BadRequestException(`All correct answers for blank ${blankIndex} must have marks specified when partial scoring is enabled.`);
      }

      // Validate marks are positive
      const invalidMarks = correctOptions.filter(option => option.marks <= 0);
      if (invalidMarks.length > 0) {
        throw new BadRequestException(`All marks for blank ${blankIndex} must be greater than 0 when partial scoring is enabled.`);
      }

      // Validate that all correct options for the same blank have the same marks
      const marks = correctOptions.map(option => option.marks);
      const uniqueMarks = [...new Set(marks)];
      if (uniqueMarks.length > 1) {
        throw new BadRequestException(`All correct answers for blank ${blankIndex} must have the same marks when partial scoring is enabled.`);
      }
    }

    // Calculate total marks from all blanks and validate against question marks
    const totalBlankMarks = this.calculateTotalBlankMarks(optionsByBlankIndex);
    if (questionMarks !== undefined && totalBlankMarks !== questionMarks) {
      throw new BadRequestException(`Sum of blank marks (${totalBlankMarks}) must equal question marks (${questionMarks}) when partial scoring is enabled.`);
    }
  }

  /**
   * Validates that blank indices are sequential starting from 0
   * Ensures no gaps in the blankIndex sequence for fill-in-the-blank questions
   * @param optionsWithBlankIndex - Array of options that have blankIndex defined
   */
  private validateSequentialBlankIndices(optionsWithBlankIndex: any[]): void {
    const blankIndices = optionsWithBlankIndex.map(option => option.blankIndex).sort((a, b) => a - b);
    for (let i = 0; i < blankIndices.length; i++) {
      if (blankIndices[i] !== i) {
        throw new BadRequestException(`Fill in the blank questions must have sequential blankIndex values starting from 0. Found gap at index ${i}.`);
      }
    }
  }

  /**
   * Groups options by their blankIndex for fill-in-the-blank questions
   * Creates a map where keys are blank indices and values are arrays of options
   * @param optionsWithBlankIndex - Array of options that have blankIndex defined
   * @returns Map of blank indices to their corresponding options
   */
  private groupOptionsByBlankIndex(optionsWithBlankIndex: any[]): Map<number, any[]> {
    const optionsByBlankIndex = new Map<number, any[]>();
    optionsWithBlankIndex.forEach(option => {
      if (!optionsByBlankIndex.has(option.blankIndex)) {
        optionsByBlankIndex.set(option.blankIndex, []);
      }
      optionsByBlankIndex.get(option.blankIndex)!.push(option);
    });
    return optionsByBlankIndex;
  }

  /**
   * Validates that each blank has at least one correct answer
   * Ensures fill-in-the-blank questions have valid answer options for each blank
   * @param optionsByBlankIndex - Map of blank indices to their options
   */
  private validateEachBlankHasCorrectAnswer(optionsByBlankIndex: Map<number, any[]>): void {
    for (const [blankIndex, blankOptions] of optionsByBlankIndex) {
      const correctOptions = blankOptions.filter(option => option.isCorrect);
      if (correctOptions.length === 0) {
        throw new BadRequestException(`Blank ${blankIndex} must have at least one correct answer.`);
      }
    }
  }

  /**
   * Calculates the total marks from all blanks in a fill-in-the-blank question
   * Sums up the marks from the first correct option of each blank
   * @param optionsByBlankIndex - Map of blank indices to their options
   * @returns Total marks from all blanks
   */
  private calculateTotalBlankMarks(optionsByBlankIndex: Map<number, any[]>): number {
    let totalBlankMarks = 0;
    for (const [blankIndex, blankOptions] of optionsByBlankIndex) {
      const correctOptions = blankOptions.filter(option => option.isCorrect);
      if (correctOptions.length > 0) {
        totalBlankMarks += correctOptions[0].marks || 0;
      }
    }
    return totalBlankMarks;
  }

  /**
   * Validates matching question options
   * Ensures options have matchWith values and all matchWith options are marked correct
   * @param options - Array of option objects to validate
   */
  private validateMatchOptions(options: any[]): void {
    // Matching questions should have options with matchWith
    const optionsWithMatch = options.filter(option => 
      option.matchWith && 
      option.matchWith.trim().length > 0
    );
    if (optionsWithMatch.length === 0) {
      throw new BadRequestException('Matching questions must have options with matchWith specified.');
    }

    // Validate that all options with matchWith are correct
    const incorrectOptionsWithMatch = optionsWithMatch.filter(option => !option.isCorrect);
    if (incorrectOptionsWithMatch.length > 0) {
      throw new BadRequestException('All options with matchWith must be marked as correct in matching questions.');
    }
  }

  /**
   * Validates that option texts are unique across all options
   * Checks for duplicate option texts (case-insensitive) and throws error if found
   * @param options - Array of option objects to validate for duplicate texts
   */
  private validateDuplicateTexts(options: any[]): void {
    const optionTexts = new Set<string>();
    const duplicateTexts: string[] = [];

    for (const option of options) {
      if (option.text && option.text.trim().length > 0) {
        const normalizedText = option.text.trim().toLowerCase();
        if (optionTexts.has(normalizedText)) {
          duplicateTexts.push(option.text.trim());
        } else {
          optionTexts.add(normalizedText);
        }
      }
    }

    if (duplicateTexts.length > 0) {
      throw new BadRequestException(`Duplicate option texts found: ${duplicateTexts.join(', ')}`);
    }
  }

  /**
   * Validates that matchWith values are unique for matching questions
   * Checks for duplicate matchWith values (case-insensitive) and throws error if found
   * @param options - Array of option objects to validate for duplicate matchWith values
   */
  private validateDuplicateMatchWith(options: any[]): void {
    const matchWithValues = new Set<string>();
    const duplicateMatchWith: string[] = [];

    for (const option of options) {
      if (option.matchWith && option.matchWith.trim().length > 0) {
        const normalizedMatchWith = option.matchWith.trim().toLowerCase();
        if (matchWithValues.has(normalizedMatchWith)) {
          duplicateMatchWith.push(option.matchWith.trim());
        } else {
          matchWithValues.add(normalizedMatchWith);
        }
      }
    }

    if (duplicateMatchWith.length > 0) {
      throw new BadRequestException(`Duplicate matchWith values found: ${duplicateMatchWith.join(', ')}`);
    }
  }

  /**
   * Validates dropdown question options
   * Ensures proper option structure and correct answer distribution
   * @param options - Array of option objects to validate
   * @param questionDto - The complete question DTO for validation context
   */
  private validateDropdownOptions(options: any[], questionDto: CreateQuestionDto): void {
    // Dropdown questions must have at least 2 options
    if (options.length < 2) {
      throw new BadRequestException('Dropdown questions must have at least 2 options.');
    }

    // Validate at least one correct option
    const correctOptions = options.filter(option => option.isCorrect);
    if (correctOptions.length === 0) {
      throw new BadRequestException('Dropdown questions must have at least one correct answer.');
    }

    // For single-select dropdown, only one correct option
    const dropdownConfig = questionDto.params?.dropdownConfig;
    if (!dropdownConfig?.allowMultiple && correctOptions.length > 1) {
      throw new BadRequestException('Single-select dropdown questions must have exactly one correct answer.');
    }

    // Validate option texts are unique
    this.validateDuplicateTexts(options);
  }

  /**
   * Associates a question with an option (creates conditional question relationship)
   * @param questionId - The ID of the question to associate
   * @param optionId - The ID of the option to associate with
   * @param authContext - Authentication context
   * @returns Promise<void>
   */
  async associateQuestionWithOption(questionId: string, optionId: string, authContext: AuthContext): Promise<void> {
    // Validate that the question exists
    const question = await this.questionRepository.findOne({
      where: {
        questionId,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
      },
    });

    if (!question) {
      throw new NotFoundException('Question not found');
    }

    // Validate that the option exists
    const option = await this.questionOptionRepository.findOne({
      where: {
        questionOptionId: optionId,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
      },
    });

    if (!option) {
      throw new NotFoundException('Option not found');
    }

    // Validate that the question's parentId matches the option's questionId
    if (!question.parentId) {
      throw new BadRequestException('Question must have a parentId to be associated with an option');
    }

    if (question.parentId !== option.questionId) {
      throw new BadRequestException('Question parentId must match the option\'s questionId');
    }

    // Check if association already exists
    const existingAssociation = await this.optionQuestionRepository.findOne({
      where: {
        questionId,
        optionId,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
      },
    });

    if (existingAssociation) {
      throw new BadRequestException('Question is already associated with this option');
    }

    // Create the association
    const optionQuestion = new OptionQuestion();
    optionQuestion.questionId = questionId;
    optionQuestion.optionId = optionId;
    optionQuestion.tenantId = authContext.tenantId;
    optionQuestion.organisationId = authContext.organisationId;
    optionQuestion.ordering = 0;
    optionQuestion.isActive = true;

    await this.optionQuestionRepository.save(optionQuestion);

    // Update testQuestion isConditional flag if question is in any tests
    await this.updateTestQuestionConditionalFlag(questionId, true, authContext);

    // Invalidate old question cache (don't change)
    await this.invalidateQuestionCache(authContext.tenantId);
    
    // Invalidate test hierarchy cache for all tests using this question
    await this.invalidateTestHierarchyCacheForQuestion(
      questionId,
      authContext.tenantId,
      authContext.organisationId,
    );
  }

  /**
   * Removes association between a question and an option
   * @param questionId - The ID of the question
   * @param optionId - The ID of the option
   * @param authContext - Authentication context
   * @returns Promise<void>
   */
  async removeQuestionOptionAssociation(questionId: string, optionId: string, authContext: AuthContext): Promise<void> {
    // Find the association
    const association = await this.optionQuestionRepository.findOne({
      where: {
        questionId,
        optionId,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
      },
    });

    if (!association) {
      throw new NotFoundException('Question-option association not found');
    }

    // Remove the association
    await this.optionQuestionRepository.remove(association);

    // Check if question has any remaining associations
    const remainingAssociations = await this.optionQuestionRepository.count({
      where: {
        questionId,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
      },
    });

    // Update testQuestion isConditional flag based on remaining associations
    await this.updateTestQuestionConditionalFlag(questionId, remainingAssociations > 0, authContext);

    // Invalidate old question cache (don't change)
    await this.invalidateQuestionCache(authContext.tenantId);
    
    // Invalidate test hierarchy cache for all tests using this question
    await this.invalidateTestHierarchyCacheForQuestion(
      questionId,
      authContext.tenantId,
      authContext.organisationId,
    );
  }

  /**
   * Gets all child questions of a parent question
   * @param parentQuestionId - The ID of the parent question
   * @param authContext - Authentication context
   * @param includeOptions - Whether to include question options
   * @param includeAssociatedOptions - Whether to include associated option details
   * @returns Promise<ChildQuestionDto[]>
   */
  async getChildQuestions(
    parentQuestionId: string, 
    authContext: AuthContext,
    includeOptions: boolean = true,
    includeAssociatedOptions: boolean = true
  ): Promise<any[]> {
    // Validate that the parent question exists
    const parentQuestion = await this.questionRepository.findOne({
      where: {
        questionId: parentQuestionId,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
      },
    });

    if (!parentQuestion) {
      throw new NotFoundException('Parent question not found');
    }

    // Get all child questions (questions with parentId matching the parent question)
    const childQuestions = await this.questionRepository.find({
      where: {
        parentId: parentQuestionId,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
      },
      order: { createdAt: 'ASC' },
    });

    if (childQuestions.length === 0) {
      return [];
    }

    // Get option-question associations for all child questions
    const childQuestionIds = childQuestions.map(q => q.questionId);
    const optionAssociations = await this.optionQuestionRepository.find({
      where: {
        questionId: In(childQuestionIds),
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
      },
      relations: includeAssociatedOptions ? ['option'] : [],
    });

    // Group associations by question ID
    const associationsByQuestion = new Map<string, any[]>();
    optionAssociations.forEach(assoc => {
      if (!associationsByQuestion.has(assoc.questionId)) {
        associationsByQuestion.set(assoc.questionId, []);
      }
      associationsByQuestion.get(assoc.questionId)!.push(assoc);
    });

    // Get question options if requested
    let questionOptions: any[] = [];
    if (includeOptions) {
      questionOptions = await this.questionOptionRepository.find({
        where: {
          questionId: In(childQuestionIds),
          tenantId: authContext.tenantId,
          organisationId: authContext.organisationId,
        },
        order: { ordering: 'ASC' },
      });
    }

    // Group options by question ID
    const optionsByQuestion = new Map<string, any[]>();
    questionOptions.forEach(option => {
      if (!optionsByQuestion.has(option.questionId)) {
        optionsByQuestion.set(option.questionId, []);
      }
      optionsByQuestion.get(option.questionId)!.push(option);
    });

    // Build the response
    const result = childQuestions.map(question => {
      const associations = associationsByQuestion.get(question.questionId) || [];
      const options = optionsByQuestion.get(question.questionId) || [];
      
      const childQuestionDto: any = {
        questionId: question.questionId,
        text: question.text,
        type: question.type,
        marks: question.marks,
        parentId: question.parentId,
        status: question.status,
        createdAt: question.createdAt,
        updatedAt: question.updatedAt,
      };

      // Only include associatedOptionIds if includeAssociatedOptions is false
      if (!includeAssociatedOptions) {
        childQuestionDto.associatedOptionIds = associations.map(assoc => assoc.optionId);
      }

      if (includeOptions) {
        childQuestionDto.options = options;
      }

      if (includeAssociatedOptions) {
        childQuestionDto.associatedOptions = associations.map(assoc => ({
          optionId: assoc.optionId,
          optionText: assoc.option?.text || null,
          ordering: assoc.ordering,
          isActive: assoc.isActive,
        }));
      }

      return childQuestionDto;
    });

    return result;
  }


}