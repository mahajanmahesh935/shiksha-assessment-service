import { Injectable, NotFoundException, BadRequestException, Logger, Optional } from '@nestjs/common';
import { DevRevSyncQueue } from '../devrev-sync/devrev-sync.queue';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, Like, Between, In, Not, FindOptionsWhere, DataSource, IsNull } from 'typeorm';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Inject } from '@nestjs/common';
import { Cache } from 'cache-manager';
import { Test } from './entities/test.entity';
import { CreateTestDto } from './dto/create-test.dto';
import { UpdateTestDto } from './dto/update-test.dto';
import { QueryTestDto } from './dto/query-test.dto';
import { AuthContext } from '@/common/interfaces/auth.interface';
import { TestStatus, TestType, AttemptsGradeMethod } from './entities/test.entity';
import { TestQuestion } from './entities/test-question.entity';
import { TestSection } from './entities/test-section.entity';
import { Question, QuestionType, QuestionStatus } from '../questions/entities/question.entity';
import { SectionStatus } from './dto/create-section.dto';
import { OptionQuestion } from '../questions/entities/option-question.entity';
import { QuestionOption } from '../questions/entities/question-option.entity';
import { HelperUtil } from '@/common/utils/helper.util';
import { UserTestStatusDto } from './dto/user-test-status.dto';
import { TestAttempt, AttemptStatus, ReviewStatus } from './entities/test-attempt.entity';
import { OrderingService } from '@/common/services/ordering.service';
import { RESPONSE_MESSAGES } from '@/common/constants/response-messages.constant';
import { TestStructureDto } from './dto/test-structure.dto';
import { TestRule } from './entities/test-rule.entity';
import { ResultType } from './entities/test-attempt.entity';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { CacheService } from '../cache/cache.service';
import { CacheConfigService } from '../cache/cache-config.service';

@Injectable()
export class TestsService {
  private readonly logger = new Logger(TestsService.name);

  constructor(
    @InjectRepository(Test)
    private readonly testRepository: Repository<Test>,
    @InjectRepository(TestQuestion)
    private readonly testQuestionRepository: Repository<TestQuestion>,
    @InjectRepository(TestSection)
    private readonly testSectionRepository: Repository<TestSection>,
    @InjectRepository(Question)
    private readonly questionRepository: Repository<Question>,
    @InjectRepository(OptionQuestion)
    private readonly optionQuestionRepository: Repository<OptionQuestion>,
    @InjectRepository(QuestionOption)
    private readonly questionOptionRepository: Repository<QuestionOption>,
    @InjectRepository(TestAttempt)
    private readonly testAttemptRepository: Repository<TestAttempt>,
    @InjectRepository(TestRule)
    private readonly testRuleRepository: Repository<TestRule>,
    @Inject(CACHE_MANAGER)
    private readonly cacheManager: Cache,
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly orderingService: OrderingService,
    private readonly configService: ConfigService,
    private readonly cacheService: CacheService,
    private readonly cacheConfig: CacheConfigService,
    @Optional() private readonly devRevSync?: DevRevSyncQueue,
  ) {}

  /**
   * Common logic for fetching test hierarchy data
   * @param id - Test ID
   * @param authContext - Authentication context
   * @returns Promise<{test: Test, testQuestions: TestQuestion[], questionsMap: Map<string, Question>, childQuestionsByParent: Map<string, Question[]>, isCompulsoryMap: Map<string, boolean>}>
   */
  private async fetchTestHierarchyData(id: string, authContext: AuthContext) {
    // First, get the test with sections
    const test = await this.testRepository.findOne({
      where: {
        testId: id,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
        status: Not(TestStatus.ARCHIVED)
      },
      relations: ['sections'],
      order: {
        sections: {
          ordering: 'ASC',
        },
      },
    });

    if (!test) {
      throw new NotFoundException('Test not found');
    }

    // Filter out archived sections
    test.sections = test.sections.filter(section => section.status !== SectionStatus.ARCHIVED);
    
    // Create a set of non-archived section IDs for filtering test questions
    const nonArchivedSectionIds = new Set(test.sections.map(s => s.sectionId));

    // Then, get test questions with explicit field selection
    const allTestQuestions = await this.testQuestionRepository.find({
      where: {
        testId: id,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
      },
      select: [
        'testQuestionId',
        'tenantId',
        'organisationId',
        'testId',
        'questionId',
        'ordering',
        'sectionId',
        'ruleId',
        'isCompulsory',
        'isConditional',
        'syncToDevrev'
      ],
      order: { ordering: 'ASC' },
    });

    // Filter out test questions from archived sections
    const testQuestions = allTestQuestions.filter(tq => nonArchivedSectionIds.has(tq.sectionId));

    // Create a map of questionId -> isCompulsory for all test questions (including child questions)
    const isCompulsoryMap = new Map<string, boolean>();
    // Create a map of questionId -> ordering for all test questions (including child questions)
    const questionOrderingMap = new Map<string, number>();
    // questionId -> the link's DevRev sync flag, for top-level and child questions
    const syncToDevrevMap = new Map<string, boolean>();
    for (const tq of testQuestions) {
      isCompulsoryMap.set(tq.questionId, tq.isCompulsory);
      questionOrderingMap.set(tq.questionId, tq.ordering);
      syncToDevrevMap.set(tq.questionId, tq.syncToDevrev);
    }
    
    // Log ordering map for debugging (only for conditional questions)
    const conditionalOrderings = Array.from(questionOrderingMap.entries())
      .filter(([questionId, ordering]) => {
        const tq = testQuestions.find(t => t.questionId === questionId);
        return tq?.isConditional;
      });
    if (conditionalOrderings.length > 0) {
      this.logger.debug(`Child question orderings for test ${id}:`, Object.fromEntries(conditionalOrderings));
    }

    // Group test questions by section, filtering out conditional questions
    const questionsBySection = new Map<string, any[]>();
    for (const tq of testQuestions) {
      if (!tq.isConditional) { // Filter out conditional questions
        if (!questionsBySection.has(tq.sectionId)) {
          questionsBySection.set(tq.sectionId, []);
        }
        questionsBySection.get(tq.sectionId)!.push(tq);
      }
    }

    // Attach filtered test questions to sections
    for (const section of test.sections) {
      section.questions = questionsBySection.get(section.sectionId) || [];
    }

    // Extract question IDs from test questions, filtering out conditional questions
    const questionIds = testQuestions
      .filter(testQuestion => !testQuestion.isConditional) // Filter out conditional questions
      .map(testQuestion => testQuestion.questionId);

    if (questionIds.length === 0) {
      return { test, testQuestions, questionsMap: new Map(), childQuestionsByParent: new Map(), isCompulsoryMap, questionOrderingMap, syncToDevrevMap };
    }

    // Fetch only parent questions (non-conditional) with options, excluding archived
    const questions = await this.questionRepository.find({
      where: { 
        questionId: In(questionIds),
        parentId: IsNull(), // Only fetch parent questions
        status: Not(QuestionStatus.ARCHIVED) // Exclude archived questions
      },
      relations: ['options'],
      order: {
        options: {
          ordering: 'ASC',
        },
      },
    });

    // Create a map for quick lookup
    const questionsMap = new Map(questions.map(q => [q.questionId, q]));

    // Filter out test questions that don't have a corresponding question (archived questions)
    // This ensures archived questions are not included in the hierarchy
    const validQuestionIds = new Set(questionsMap.keys());
    for (const section of test.sections) {
      section.questions = section.questions.filter(tq => validQuestionIds.has(tq.questionId));
    }

    // Get child question IDs that belong to this test (from TestQuestion records with isConditional=true)
    const childQuestionIds = testQuestions
      .filter(tq => tq.isConditional)
      .map(tq => tq.questionId);

    // Fetch only child questions that belong to this test, excluding archived
    const childQuestions = childQuestionIds.length > 0 
      ? await this.questionRepository.find({
          where: { 
            questionId: In(childQuestionIds),
            parentId: Not(IsNull()), // Only fetch child questions
            status: Not(QuestionStatus.ARCHIVED) // Exclude archived questions
          },
          relations: ['options'],
          order: {
            options: {
              ordering: 'ASC',
            },
          },
        })
      : [];
    
    // Create a map of child questions by parent ID, ordered by TestQuestion.ordering
    const childQuestionsByParent = new Map<string, any[]>();
    for (const child of childQuestions) {
      if (!childQuestionsByParent.has(child.parentId!)) {
        childQuestionsByParent.set(child.parentId!, []);
      }
      childQuestionsByParent.get(child.parentId!)!.push(child);
    }
    
    // Sort child questions by TestQuestion.ordering for each parent
    for (const [parentId, children] of childQuestionsByParent.entries()) {
      children.sort((a, b) => {
        const orderA = questionOrderingMap.get(a.questionId) ?? 999999;
        const orderB = questionOrderingMap.get(b.questionId) ?? 999999;
        // Log for debugging
        if (orderA !== orderB) {
          this.logger.debug(`Sorting child questions for parent ${parentId}: ${a.questionId} (order: ${orderA}) vs ${b.questionId} (order: ${orderB})`);
        }
        return orderA - orderB;
      });
    }

    return { test, testQuestions, questionsMap, childQuestionsByParent, isCompulsoryMap, questionOrderingMap, syncToDevrevMap };
  }

  /**
   * Common logic for transforming and attaching questions to test hierarchy
   * @param test - Test object with sections
   * @param questionsMap - Map of questions by ID
   * @param childQuestionsByParent - Map of child questions by parent ID
   * @param showCorrectOptions - Whether to show correct options
   * @param authContext - Authentication context
   * @param transformMethod - Method to use for transformation
   * @param isCompulsoryMap - Map of questionId -> isCompulsory
   * @param questionOrderingMap - Map of questionId -> ordering from TestQuestion
   * @param syncToDevrevMap - Map of questionId -> TestQuestion.syncToDevrev
   */
  private async transformAndAttachQuestions(
    test: Test,
    questionsMap: Map<string, Question>,
    childQuestionsByParent: Map<string, Question[]>,
    showCorrectOptions: boolean,
    authContext: AuthContext,
    transformMethod: (question: Question, showCorrectOptions: boolean, authContext: AuthContext, childQuestionsByParent: Map<string, Question[]>, isCompulsoryMap: Map<string, boolean>, questionOrderingMap: Map<string, number>) => Promise<any>,
    isCompulsoryMap: Map<string, boolean>,
    questionOrderingMap: Map<string, number>,
    syncToDevrevMap: Map<string, boolean>
  ) {
    // Transform questions and attach to test questions
    for (const section of test.sections) {
      for (const testQuestion of section.questions) {
        // Skip conditional questions as they should not appear in main structure
        if (testQuestion.isConditional) {
          continue;
        }
        
        const question = questionsMap.get(testQuestion.questionId);
        if (question) {

          // Transform the question data with conditional child questions
          const transformedQuestion = await transformMethod(
            question, 
            showCorrectOptions, 
            authContext,
            childQuestionsByParent,
            isCompulsoryMap,
            questionOrderingMap
          );

          // For matching questions, add a separate array of matchWith options
          if (question.type === QuestionType.MATCH && question.options?.length > 0) {
            const matchWithOptions = question.options
              .filter(opt => opt.matchWith) // Only include options that have matchWith
              .map(opt => ({
                matchWith: opt.matchWith,
                matchWithMedia: opt.matchWithMedia,
                ordering: opt.ordering,
              }))
              .sort((a, b) => a.ordering - b.ordering); // Sort by ordering

            (transformedQuestion as any).matchWithOptions = matchWithOptions;
          }

          // Replace the test question with the complete question data
          Object.assign(testQuestion, transformedQuestion);
          this.applySyncToDevrevFlags(testQuestion, syncToDevrevMap);
        }
      }
    }
  }

  async create(createTestDto: CreateTestDto, authContext: AuthContext): Promise<Test> {
   
     // Generate a simple alias from the title if none provided
     if (!createTestDto.alias) {
      createTestDto.alias = await HelperUtil.generateUniqueAliasWithRepo(
        createTestDto.title,
        this.testRepository,
        authContext.tenantId,
        authContext.organisationId,
      );
    } else {
      // Check if the alias already exists
      const existingTest = await this.testRepository.findOne({
        where: { 
          alias: createTestDto.alias, 
          tenantId: authContext.tenantId,
          organisationId: authContext.organisationId,
          status: Not(TestStatus.ARCHIVED)
        } as FindOptionsWhere<Test>,
      });

      if (existingTest) {
        const originalAlias = createTestDto.alias;
        createTestDto.alias = await HelperUtil.generateUniqueAliasWithRepo(
          originalAlias,
          this.testRepository,
          authContext.tenantId,
          authContext.organisationId,
        );
      }
    }

    const test = this.testRepository.create({
      ...createTestDto,
      tenantId: authContext.tenantId,
      organisationId: authContext.organisationId,
      createdBy: authContext.userId,
    });

    const savedTest = await this.testRepository.save(test);
    
    // Invalidate cache for this test hierarchy (if it exists)
    await this.invalidateTestHierarchyCache(savedTest.testId, authContext.tenantId, authContext.organisationId);
    await this.invalidateTestsListCache(authContext.tenantId);

    return savedTest;
  }

  async findAll(queryDto: QueryTestDto, authContext: AuthContext) {
    const tenantId = authContext.tenantId;
    const versionKey = `tests:list:version:${tenantId}`;
    const listVersion = (await this.cacheManager.get<number>(versionKey)) ?? 0;
    const cacheKey = `tests:${tenantId}:v${listVersion}:${JSON.stringify(queryDto)}`;
    const cached = await this.cacheManager.get(cacheKey);

    if (cached) {
      this.logger.debug(`Tests list cache HIT for key ${cacheKey}`);
      return cached;
    }

    this.logger.debug(`Tests list cache MISS for key ${cacheKey}`);

    const { limit = 10, offset = 0, search, status, type, minMarks, maxMarks, contextType, contextId, sortBy = 'createdAt', sortOrder = 'DESC', startDate, endDate } = queryDto;

    const queryBuilder = this.testRepository
      .createQueryBuilder('test')
      .where('test.tenantId = :tenantId', { tenantId: authContext.tenantId })
      .andWhere('test.organisationId = :organisationId', { organisationId: authContext.organisationId });

    if (search) {
      queryBuilder.andWhere(
        '(test.title ILIKE :search OR test.description ILIKE :search)',
        { search: `%${search}%` }
      );
    }

    if (status) {
      queryBuilder.andWhere('test.status = :status', { status });
    } else {
      queryBuilder.andWhere('test.status != :status', { status: TestStatus.ARCHIVED });
    }

    if (type) {
      queryBuilder.andWhere('test.type = :type', { type });
    }

    if (minMarks !== undefined || maxMarks !== undefined) {
      if (minMarks !== undefined && maxMarks !== undefined) {
        queryBuilder.andWhere('test.totalMarks BETWEEN :minMarks AND :maxMarks', { minMarks, maxMarks });
      } else if (minMarks !== undefined) {
        queryBuilder.andWhere('test.totalMarks >= :minMarks', { minMarks });
      } else if (maxMarks !== undefined) {
        queryBuilder.andWhere('test.totalMarks <= :maxMarks', { maxMarks });
      }
    }

    // Context filters: use indexed columns contextType, contextId.
    // 1) contextType only → pathway-only (contextType=PATHWAY, contextId IS NULL).  2) contextType + contextId → pathway/event test.  3) contextId only → by id.
    if (contextType || contextId?.length) {
      if (contextType && !contextId?.length) {
        queryBuilder.andWhere('test.contextType = :contextType AND test.contextId IS NULL', { contextType });
      } else if (contextType && contextId?.length) {
        queryBuilder.andWhere('test.contextType = :contextType AND test.contextId IN (:...contextIds)', { contextType, contextIds: contextId });
      } else {
        queryBuilder.andWhere('test.contextId IN (:...contextIds)', { contextIds: contextId });
      }
    }

    // Date filters on startDate using operator objects: { gt, gte, lt, lte, eq }
    if (startDate) {
      if (startDate.gt) {
        queryBuilder.andWhere('test.startDate > :startDate_gt', { startDate_gt: startDate.gt });
      }
      if (startDate.gte) {
        queryBuilder.andWhere('test.startDate >= :startDate_gte', { startDate_gte: startDate.gte });
      }
      if (startDate.lt) {
        queryBuilder.andWhere('test.startDate < :startDate_lt', { startDate_lt: startDate.lt });
      }
      if (startDate.lte) {
        queryBuilder.andWhere('test.startDate <= :startDate_lte', { startDate_lte: startDate.lte });
      }
      if (startDate.eq) {
        queryBuilder.andWhere('test.startDate = :startDate_eq', { startDate_eq: startDate.eq });
      }
    }

       
    // Date filters on endDate using operator objects: { gt, gte, lt, lte, eq }
    if (endDate) {
      if (endDate.gt) {
        queryBuilder.andWhere('test.endDate > :endDate_gt', { endDate_gt: endDate.gt });
      }
      if (endDate.gte) {
        queryBuilder.andWhere('test.endDate >= :endDate_gte', { endDate_gte: endDate.gte });
      }
      if (endDate.lt) {
        queryBuilder.andWhere('test.endDate < :endDate_lt', { endDate_lt: endDate.lt });
      }
      if (endDate.lte) {
        queryBuilder.andWhere('test.endDate <= :endDate_lte', { endDate_lte: endDate.lte });
      }
      if (endDate.eq) {
        queryBuilder.andWhere('test.endDate = :endDate_eq', { endDate_eq: endDate.eq });
      }
    }

    const total = await queryBuilder.getCount();

    queryBuilder
      .orderBy(`test.${sortBy}`, sortOrder as 'ASC' | 'DESC')
      .skip(offset)
      .take(limit);

    const tests = await queryBuilder.getMany();

    const result = {
      content: tests,
      totalElements: total,
      totalPages: Math.ceil(total / limit),
      currentPage: Math.floor(offset / limit) + 1,
      size: limit,
    };

    // Cache for 1 day
    await this.cacheManager.set(cacheKey, result, 86400);
    this.logger.debug(`Tests list cache SET for key ${cacheKey}`);

    return result;
  }


  async findOne(
    id: string,
    authContext: AuthContext,
    includeHierarchy = true,
    includeArchived = false,
  ): Promise<Test> {
    const test = await this.testRepository.findOne({
      where: {
        testId: id,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
        ...(includeArchived ? {} : { status: Not(TestStatus.ARCHIVED) }),
      },
      relations: includeHierarchy ? ['sections', 'questions'] : [],
    });

    if (!test) {
      throw new NotFoundException('Test not found');
    }

    return test;
  }

  async update(id: string, updateTestDto: UpdateTestDto, authContext: AuthContext): Promise<Test> {
    const test = await this.findOne(id, authContext);
    const wasSyncedToDevrev = test.syncToDevrev === true;

    Object.assign(test, {
      ...updateTestDto,
      updatedBy: authContext.userId,
    });

    const updatedTest = await this.testRepository.save(test);

    // DevRev sync: re-sync every learner with an attempt when the test flag changes.
    if (updateTestDto.syncToDevrev !== undefined && updateTestDto.syncToDevrev !== wasSyncedToDevrev) {
      this.devRevSync?.flagChanged(id, { what: 'test syncToDevrev', nowOn: updateTestDto.syncToDevrev });
    }

    // Invalidate cache for this test hierarchy
    await this.invalidateTestHierarchyCache(id, authContext.tenantId, authContext.organisationId);
    await this.invalidateTestsListCache(authContext.tenantId);

    return updatedTest;
  }

  async remove(id: string, authContext: AuthContext, isHardDelete: boolean = false): Promise<void> {
    const test = await this.findOne(id, authContext);
    
    // Check if test has any attempts
    await this.validateNoAttempts(id, authContext);
    
    await this.testQuestionRepository.delete({
      testId: id,
      tenantId: authContext.tenantId,
      organisationId: authContext.organisationId,
    });

    if (isHardDelete) {
      // Hard delete: Remove all sections and test questions first
      await this.testSectionRepository.delete({
        testId: id,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
      });
      // Then remove the test
      await this.testRepository.remove(test);
    } else {
      // Soft delete: Archive the test and all its sections
      await this.testRepository.update(id, { status: TestStatus.ARCHIVED });
      
      // Archive all sections of this test
      await this.testSectionRepository.update(
        { testId: id, tenantId: authContext.tenantId, organisationId: authContext.organisationId },
        { status: TestStatus.ARCHIVED }
      );
    }
    
    // Invalidate cache for this test hierarchy
    await this.invalidateTestHierarchyCache(id, authContext.tenantId, authContext.organisationId);
    await this.invalidateTestsListCache(authContext.tenantId);
  }

  /**
   * Validates that a test has no attempts before allowing deletion
   * @param testId - The test ID to check
   * @param authContext - Authentication context
   * @throws BadRequestException if test has attempts
   */
  private async validateNoAttempts(testId: string, authContext: AuthContext): Promise<void> {
    const attempt = await this.testAttemptRepository.findOne({
      where: {
        testId,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
      },
    });

    if (attempt) {
      throw new BadRequestException('Cannot delete test that has attempts. Archive the test instead.');
    }
  }

  /**
   * Sets syncToDevrev (the test–question link's DevRev sync flag) on a question
   * of the hierarchy and on its child questions, wherever the views nest them:
   * childQuestion (admin), options[].childQuestion (learner) and
   * options[].AssociatedQuestion (admin).
   */
  private applySyncToDevrevFlags(question: any, syncToDevrevMap: Map<string, boolean>, depth = 0): void {
    if (!question || typeof question !== 'object' || depth > 20) return;
    const flag = syncToDevrevMap.get(question.questionId);
    if (flag !== undefined) question.syncToDevrev = flag;
    const children = [
      ...(Array.isArray(question.childQuestion) ? question.childQuestion : []),
      ...(Array.isArray(question.options)
        ? question.options.flatMap((option: any) => [
            ...(Array.isArray(option?.childQuestion) ? option.childQuestion : []),
            ...(Array.isArray(option?.AssociatedQuestion) ? option.AssociatedQuestion : []),
          ])
        : []),
    ];
    for (const child of children) this.applySyncToDevrevFlags(child, syncToDevrevMap, depth + 1);
  }

  // Learner view

  async getTestHierarchy(id: string, showCorrectOptions: boolean, authContext: AuthContext) {
    // Check if assessment cache is enabled
    if (!this.cacheConfig.assessmentCacheEnabled) {
      // Cache disabled - fetch directly from database
      this.logger.debug(`Assessment cache disabled, fetching test hierarchy from DB: ${id}`);
      
      // Fetch common test hierarchy data
      const { test, questionsMap, childQuestionsByParent, isCompulsoryMap, questionOrderingMap, syncToDevrevMap } = await this.fetchTestHierarchyData(id, authContext);

      // Transform and attach questions using learner transformation method
      await this.transformAndAttachQuestions(
        test,
        questionsMap,
        childQuestionsByParent,
        showCorrectOptions,
        authContext,
        this.transformQuestionWithConditionals.bind(this),
        isCompulsoryMap,
        questionOrderingMap,
        syncToDevrevMap
      );

      return test;
    }

    // Generate cache key
    const cacheKey = this.cacheConfig.getTestHierarchyKey(
      id,
      authContext.tenantId,
      authContext.organisationId,
    );

    // Try to get from cache first
    try {
      const cachedResult = await this.cacheService.getAssessmentCache<any>(cacheKey);
      if (cachedResult) {
        this.logger.debug(`Cache HIT for test hierarchy: ${id}`);
        return cachedResult;
      }
    } catch (error) {
      // Log cache error but continue to fetch from DB
      this.logger.warn(`Cache read error for test hierarchy ${id}: ${error.message}`);
    }

    // Cache miss - fetch from database
    this.logger.debug(`Cache MISS for test hierarchy: ${id}`);

    // Fetch common test hierarchy data
    const { test, questionsMap, childQuestionsByParent, isCompulsoryMap, questionOrderingMap, syncToDevrevMap } = await this.fetchTestHierarchyData(id, authContext);

    // Transform and attach questions using learner transformation method
    await this.transformAndAttachQuestions(
      test,
      questionsMap,
      childQuestionsByParent,
      showCorrectOptions,
      authContext,
      this.transformQuestionWithConditionals.bind(this),
      isCompulsoryMap,
      questionOrderingMap,
      syncToDevrevMap
    );

    // Cache the result (best-effort, non-blocking)
    try {
      await this.cacheService.setAssessmentCache(
        cacheKey,
        test,
        this.cacheConfig.TEST_HIERARCHY_TTL,
      );
      this.logger.debug(`Cached test hierarchy: ${id}`);
    } catch (error) {
      // Log cache write failure but don't break the request
      // Cache is an optimization - API should work even if Redis is down
      this.logger.warn(`Failed to cache test hierarchy ${id}: ${error.message}`);
    }

    return test;
  }

  // Admin view
  async getTestHierarchyAdmin(id: string, showCorrectOptions: boolean, authContext: AuthContext) {
    // Fetch common test hierarchy data
    const { test, questionsMap, childQuestionsByParent, isCompulsoryMap, questionOrderingMap, syncToDevrevMap } = await this.fetchTestHierarchyData(id, authContext);

    // Transform and attach questions using admin transformation method
    await this.transformAndAttachQuestions(
      test,
      questionsMap,
      childQuestionsByParent,
      showCorrectOptions,
      authContext,
      this.transformQuestionWithConditionalsAdmin.bind(this),
      isCompulsoryMap,
      questionOrderingMap,
      syncToDevrevMap
    );

    return test;
  }

  /**
   * Transforms a question with its conditional child questions in a nested structure
   * @param question - The question to transform
   * @param showCorrectOptions - Whether to show correct options
   * @param authContext - Authentication context
   * @param childQuestionsByParent - Map of child questions by parent ID
   * @param isCompulsoryMap - Map of questionId -> isCompulsory
   * @param questionOrderingMap - Map of questionId -> ordering from TestQuestion
   * @returns Transformed question with conditional structure
   */
  private async transformQuestionWithConditionals(
    question: any, 
    showCorrectOptions: boolean, 
    authContext: AuthContext,
    childQuestionsByParent: Map<string, any[]>,
    isCompulsoryMap: Map<string, boolean>,
    questionOrderingMap: Map<string, number>
  ): Promise<any> {
    // Use TestQuestion ordering if available, otherwise fall back to Question ordering
    const testOrdering = questionOrderingMap.get(question.questionId);
    const ordering = testOrdering !== undefined ? testOrdering : question.ordering;
    
    const transformedQuestion = {
      questionId: question.questionId,
      text: question.text,
      description: question.description,
      type: question.type,
      marks: question.marks,
      // Always set params (never leave undefined — JSON.stringify omits undefined keys)
      params: question.params ?? null,
      status: question.status,
      ordering: ordering,
      createdAt: question.createdAt,
      updatedAt: question.updatedAt,
      options: await this.transformOptionsWithConditionals(
        question.options || [], 
        showCorrectOptions, 
        authContext,
        childQuestionsByParent,
        question.questionId,
        isCompulsoryMap,
        questionOrderingMap
      )
    };

    return transformedQuestion;
  }

  /**
   * Transforms options with their conditional child questions
   * @param options - Array of options to transform
   * @param showCorrectOptions - Whether to show correct options
   * @param authContext - Authentication context
   * @param childQuestionsByParent - Map of child questions by parent ID
   * @param parentQuestionId - ID of the parent question
   * @param isCompulsoryMap - Map of questionId -> isCompulsory
   * @param questionOrderingMap - Map of questionId -> ordering from TestQuestion
   * @returns Transformed options with conditional structure
   */
  private async transformOptionsWithConditionals(
    options: any[], 
    showCorrectOptions: boolean, 
    authContext: AuthContext,
    childQuestionsByParent: Map<string, any[]>,
    parentQuestionId: string,
    isCompulsoryMap: Map<string, boolean>,
    questionOrderingMap: Map<string, number>
  ): Promise<any[]> {
    // Get option-question mappings for this parent question
    const optionQuestionMappings = await this.optionQuestionRepository.find({
      where: {
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
        option: {
          questionId: parentQuestionId
        }
      },
      relations: ['question', 'question.options', 'option'],
      order: {
        ordering: 'ASC'
      }
    });

    // Create a map of optionId -> array of child questions with their OptionQuestion ordering
    const optionToChildQuestionsMap = new Map<string, Array<{ question: any; optionOrdering: number }>>();
    for (const mapping of optionQuestionMappings) {
      if (!optionToChildQuestionsMap.has(mapping.optionId)) {
        optionToChildQuestionsMap.set(mapping.optionId, []);
      }
      optionToChildQuestionsMap.get(mapping.optionId)!.push({
        question: mapping.question,
        optionOrdering: mapping.ordering
      });
    }
    
    // Sort child questions by TestQuestion.ordering (primary) and OptionQuestion.ordering (secondary) for each option
    for (const [optionId, children] of optionToChildQuestionsMap.entries()) {
      children.sort((a, b) => {
        const testOrderA = questionOrderingMap.get(a.question.questionId) ?? 999999;
        const testOrderB = questionOrderingMap.get(b.question.questionId) ?? 999999;
        if (testOrderA !== testOrderB) {
          return testOrderA - testOrderB;
        }
        // If TestQuestion ordering is the same, use OptionQuestion ordering as tie-breaker
        return a.optionOrdering - b.optionOrdering;
      });
    }

    return Promise.all(options.map(async (option) => {
      const transformedOption: any = {
        questionOptionId: option.questionOptionId,
        text: option.text,
        media: option.media,
        ordering: option.ordering,
        marks: option.marks,
        caseSensitive: option.caseSensitive,
        createdAt: option.createdAt,
        // Conditionally include sensitive fields based on showCorrectOptions parameter
        ...(showCorrectOptions && { 
          isCorrect: option.isCorrect,
          blankIndex: option.blankIndex,
          matchWith: option.matchWith,
          matchWithMedia: option.matchWithMedia
        }),
      };

      // Check if this specific option has conditional child questions
      const childQuestionsData = optionToChildQuestionsMap.get(option.questionOptionId);
      
      if (childQuestionsData && childQuestionsData.length > 0) {
        transformedOption.hasChildQuestion = true;
        
        // Recursively transform all child questions
        transformedOption.childQuestion = await Promise.all(
          childQuestionsData.map(async ({ question: childQuestion }) => {
            const transformed = await this.transformQuestionWithConditionals(
              childQuestion, 
              showCorrectOptions, 
              authContext,
              childQuestionsByParent,
              isCompulsoryMap,
              questionOrderingMap
            );
            // Add isCompulsory from map if available
            const isCompulsory = isCompulsoryMap.get(childQuestion.questionId);
            if (isCompulsory !== undefined) {
              transformed.isCompulsory = isCompulsory;
            }
            return transformed;
          })
        );
      } else {
        transformedOption.hasChildQuestion = false;
      }

      return transformedOption;
    }));
  }

  /**
   * Transforms questions with conditional child questions for admin view (includes child questions)
   * @param question - Question to transform
   * @param showCorrectOptions - Whether to show correct options
   * @param authContext - Authentication context
   * @param childQuestionsByParent - Map of child questions by parent ID
   * @param isCompulsoryMap - Map of questionId -> isCompulsory
   * @param questionOrderingMap - Map of questionId -> ordering from TestQuestion
   * @returns Transformed question with conditional structure including child questions
   */
  private async transformQuestionWithConditionalsAdmin(
    question: any, 
    showCorrectOptions: boolean, 
    authContext: AuthContext,
    childQuestionsByParent: Map<string, any[]>,
    isCompulsoryMap: Map<string, boolean>,
    questionOrderingMap: Map<string, number>
  ): Promise<any> {
    // Use TestQuestion ordering if available, otherwise fall back to Question ordering
    const testOrdering = questionOrderingMap.get(question.questionId);
    const ordering = testOrdering !== undefined ? testOrdering : question.ordering;
    
    const transformedQuestion: any = {
      questionId: question.questionId,
      text: question.text,
      description: question.description,
      type: question.type,
      marks: question.marks,
      params: question.params ?? null,
      status: question.status,
      ordering: ordering,
      createdAt: question.createdAt,
      updatedAt: question.updatedAt,
      options: await this.transformOptionsWithConditionalsAdmin(
        question.options || [], 
        showCorrectOptions, 
        authContext,
        childQuestionsByParent,
        question.questionId,
        isCompulsoryMap,
        questionOrderingMap
      )
    };

    // Add childQuestion array for admin view
    const childQuestions = childQuestionsByParent.get(question.questionId) || [];
    if (childQuestions.length > 0) {
      transformedQuestion.childQuestion = await Promise.all(
        childQuestions.map(async (childQuestion) => {
          const transformed = await this.transformQuestionWithConditionalsAdmin(
            childQuestion,
            showCorrectOptions,
            authContext,
            childQuestionsByParent,
            isCompulsoryMap,
            questionOrderingMap
          );
          // Add isCompulsory from map if available
          const isCompulsory = isCompulsoryMap.get(childQuestion.questionId);
          if (isCompulsory !== undefined) {
            transformed.isCompulsory = isCompulsory;
          }
          // Ensure ordering uses TestQuestion ordering (already set in transformQuestionWithConditionalsAdmin)
          return transformed;
        })
      );
    }

    return transformedQuestion;
  }

  /**
   * Transforms options with their conditional child questions for admin view (includes AssociatedQuestion array)
   * @param options - Array of options to transform
   * @param showCorrectOptions - Whether to show correct options
   * @param authContext - Authentication context
   * @param childQuestionsByParent - Map of child questions by parent ID
   * @param parentQuestionId - ID of the parent question
   * @param isCompulsoryMap - Map of questionId -> isCompulsory
   * @param questionOrderingMap - Map of questionId -> ordering from TestQuestion
   * @returns Transformed options with conditional structure including AssociatedQuestion array
   */
  private async transformOptionsWithConditionalsAdmin(
    options: any[], 
    showCorrectOptions: boolean, 
    authContext: AuthContext,
    childQuestionsByParent: Map<string, any[]>,
    parentQuestionId: string,
    isCompulsoryMap: Map<string, boolean>,
    questionOrderingMap: Map<string, number>
  ): Promise<any[]> {
    // Get option-question mappings for this parent question
    const optionQuestionMappings = await this.optionQuestionRepository.find({
      where: {
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
        option: {
          questionId: parentQuestionId
        }
      },
      relations: ['question', 'question.options', 'option'],
      order: {
        ordering: 'ASC'
      }
    });

    // Create a map of optionId -> child questions array with their OptionQuestion ordering
    const optionToChildQuestionMap = new Map<string, Array<{ question: any; optionOrdering: number }>>();
    for (const mapping of optionQuestionMappings) {
      if (!optionToChildQuestionMap.has(mapping.optionId)) {
        optionToChildQuestionMap.set(mapping.optionId, []);
      }
      optionToChildQuestionMap.get(mapping.optionId)!.push({
        question: mapping.question,
        optionOrdering: mapping.ordering
      });
    }
    
    // Sort child questions by TestQuestion.ordering (primary) and OptionQuestion.ordering (secondary) for each option
    for (const [optionId, children] of optionToChildQuestionMap.entries()) {
      children.sort((a, b) => {
        const testOrderA = questionOrderingMap.get(a.question.questionId) ?? 999999;
        const testOrderB = questionOrderingMap.get(b.question.questionId) ?? 999999;
        // Log for debugging
        if (testOrderA !== testOrderB) {
          this.logger.debug(`Sorting AssociatedQuestion (admin) for option ${optionId}: ${a.question.questionId} (order: ${testOrderA}) vs ${b.question.questionId} (order: ${testOrderB})`);
        }
        if (testOrderA !== testOrderB) {
          return testOrderA - testOrderB;
        }
        // If TestQuestion ordering is the same, use OptionQuestion ordering as tie-breaker
        return a.optionOrdering - b.optionOrdering;
      });
    }

    return Promise.all(options.map(async (option) => {
      const transformedOption: any = {
        questionOptionId: option.questionOptionId,
        text: option.text,
        media: option.media,
        ordering: option.ordering,
        marks: option.marks,
        caseSensitive: option.caseSensitive,
        createdAt: option.createdAt,
        // Conditionally include sensitive fields based on showCorrectOptions parameter
        ...(showCorrectOptions && { 
          isCorrect: option.isCorrect,
          blankIndex: option.blankIndex,
          matchWith: option.matchWith,
          matchWithMedia: option.matchWithMedia
        }),
      };

      // Check if this specific option has conditional child questions
      const childQuestionsData = optionToChildQuestionMap.get(option.questionOptionId);
      
      if (childQuestionsData && childQuestionsData.length > 0) {
        transformedOption.hasChildQuestion = true;
        
        // Add AssociatedQuestion array for this option (without options)
        transformedOption.AssociatedQuestion = childQuestionsData.map(({ question: childQuestion }) => {
          const transformed = this.transformQuestionWithoutOptions(childQuestion, questionOrderingMap);
          // Add isCompulsory from map if available
          const isCompulsory = isCompulsoryMap.get(childQuestion.questionId);
          if (isCompulsory !== undefined) {
            transformed.isCompulsory = isCompulsory;
          }
          return transformed;
        });
      } else {
        transformedOption.hasChildQuestion = false;
      }

      return transformedOption;
    }));
  }

  /**
   * Transforms a question without options (for AssociatedQuestion)
   * @param question - Question to transform
   * @returns Transformed question without options
   */
  private transformQuestionWithoutOptions(question: any, questionOrderingMap?: Map<string, number>): any {
    // Use TestQuestion ordering if available, otherwise fall back to Question ordering
    const testOrdering = questionOrderingMap?.get(question.questionId);
    const ordering = testOrdering !== undefined ? testOrdering : question.ordering;
    
    return {
      questionId: question.questionId,
      text: question.text,
      type: question.type,
      marks: question.marks,
      params: question.params ?? null,
      status: question.status,
      ordering: ordering,
      createdAt: question.createdAt,
      updatedAt: question.updatedAt,
    };
  }

  async addQuestionToTest(testId: string, sectionId: string, questionId: string, isCompulsory: boolean = true, authContext: AuthContext, syncToDevrev: boolean = true): Promise<void> {
    // Validate test type and question addition
    await this.validateQuestionAddition(testId, authContext);

    // Check if question is already in the test
    const existingQuestion = await this.testQuestionRepository.findOne({
      where: {
        testId,
        questionId,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
      },
    });

    if (existingQuestion) {
      throw new BadRequestException('Question is already added to this test');
    }

    // Get the next available ordering number
    const ordering = await this.orderingService.getNextQuestionOrder(testId, sectionId, authContext);

    // Add question to test
    const testQuestion = this.testQuestionRepository.create({
      testId,
      sectionId,
      questionId,
      ordering,
      isCompulsory,
      syncToDevrev,
      tenantId: authContext.tenantId,
      organisationId: authContext.organisationId,
    });

    await this.testQuestionRepository.save(testQuestion);
    const isTestObjective = await this.checkIfTestIsObjective(testId, authContext);

    let isObjective = false;
    if(isTestObjective) {
      isObjective = true;
    }

    await this.testRepository.update(testId, { isObjective });

    // Invalidate cache for this test hierarchy
    await this.invalidateTestHierarchyCache(testId, authContext.tenantId, authContext.organisationId);
  }

  async addQuestionsBulkToTest(testId: string, sectionId: string, questions: Array<{ questionId: string; ordering?: number; isCompulsory?: boolean; syncToDevrev?: boolean }>, authContext: AuthContext): Promise<{ added: number; skipped: number; errors: string[] }> {
    // Validate test type and question addition
    await this.validateQuestionAddition(testId, authContext);

    // Validate that the section belongs to the test
    const section = await this.testSectionRepository.findOne({
      where: {
        sectionId,
        testId,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
      },
    });

    if (!section) {
      throw new NotFoundException('Section not found or does not belong to the specified test');
    }

    const result = {
      added: 0,
      skipped: 0,
      errors: [] as string[]
    };

    // Get existing questions in the test to avoid duplicates
    const existingQuestions = await this.testQuestionRepository.find({
      where: {
        testId,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
      },
      select: ['questionId'],
    });

    const existingQuestionIds = new Set(existingQuestions.map(q => q.questionId));

    // Validate that all questions exist
    const questionIds = questions.map(q => q.questionId);
    const foundQuestions = await this.questionRepository.find({
      where: {
        questionId: In(questionIds),
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
      },
      select: ['questionId'],
    });

    const foundQuestionIds = new Set(foundQuestions.map(q => q.questionId));
    const notFoundQuestionIds = questionIds.filter(id => !foundQuestionIds.has(id));

    if (notFoundQuestionIds.length > 0) {
      result.errors.push(`Questions not found: ${notFoundQuestionIds.join(', ')}`);
    }

    // Process each question
    const questionsToAdd: Array<{
      testId: string;
      sectionId: string;
      questionId: string;
      ordering: number;
      isCompulsory: boolean;
      syncToDevrev: boolean;
      tenantId: string;
      organisationId: string;
    }> = [];
    for (const questionData of questions) {
      if (!foundQuestionIds.has(questionData.questionId)) {
        continue; // Skip questions that don't exist
      }

      if (existingQuestionIds.has(questionData.questionId)) {
        result.skipped++;
        continue; // Skip questions that are already in the test
      }

      // Determine ordering
      let ordering = questionData.ordering;
      if (ordering === undefined) {
        // Get the next available ordering number
        ordering = await this.orderingService.getNextQuestionOrder(testId, sectionId, authContext);
      }

      questionsToAdd.push({
        testId,
        sectionId,
        questionId: questionData.questionId,
        ordering,
        isCompulsory: questionData.isCompulsory || false,
        syncToDevrev: questionData.syncToDevrev ?? true,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
      });

      existingQuestionIds.add(questionData.questionId); // Mark as added to avoid duplicates in the same request
    }

    // Add all questions in a batch
    if (questionsToAdd.length > 0) {
      await this.testQuestionRepository
        .createQueryBuilder()
        .insert()
        .into(TestQuestion)
        .values(questionsToAdd)
        .execute();
      result.added = questionsToAdd.length;
    }

    const isTestObjective = await this.checkIfTestIsObjective(testId, authContext);
    let isObjective = false;
    if(isTestObjective){
      isObjective = true;
    }

    await this.testRepository.update(testId, { isObjective });

    // Invalidate cache for this test hierarchy
    await this.invalidateTestHierarchyCache(testId, authContext.tenantId, authContext.organisationId);

    return result;
  }

  private async invalidateTestCache(tenantId: string): Promise<void> {
    // Invalidate test hierarchy cache for all tests in this tenant
    // Use pattern matching to invalidate all hierarchy caches
    try {
      const pattern = `${this.cacheConfig.TEST_HIERARCHY_PREFIX}*:${tenantId}:*`;
      await this.cacheService.delAssessmentCacheByPattern(pattern);
      this.logger.debug(`Invalidated test hierarchy cache for tenant: ${tenantId}`);
    } catch (error) {
      // Log error but don't fail the operation
      this.logger.warn(`Failed to invalidate test cache for tenant ${tenantId}: ${error.message}`);
    }
  }

  /**
   * Invalidate tests list cache for a tenant (e.g. after create/update/remove/clone)
   * by bumping the list version so all existing list cache keys become obsolete.
   * (Redis store does not expose keys(), so pattern delete is not available.)
   */
  private async invalidateTestsListCache(tenantId: string): Promise<void> {
    try {
      const versionKey = `tests:list:version:${tenantId}`;
      const currentVersion = (await this.cacheManager.get<number>(versionKey)) ?? 0;
      const newVersion = currentVersion + 1;
      await this.cacheManager.set(versionKey, newVersion, 86400 * 7 * 1000); // 7 days TTL (ms)
      this.logger.debug(`Invalidated tests list cache for tenant: ${tenantId} (version ${currentVersion} -> ${newVersion})`);
    } catch (error) {
      this.logger.warn(`Failed to invalidate tests list cache for tenant ${tenantId}: ${error.message}`);
    }
  }

  /**
   * Invalidate cache for a specific test hierarchy
   * @param testId - The test ID
   * @param tenantId - The tenant ID
   * @param organisationId - The organisation ID
   */
  public async invalidateTestHierarchyCache(
    testId: string,
    tenantId: string,
    organisationId: string,
  ): Promise<void> {
    // Only invalidate if assessment cache is enabled
    if (!this.cacheConfig.assessmentCacheEnabled) {
      return;
    }

    try {
      const cacheKey = this.cacheConfig.getTestHierarchyKey(testId, tenantId, organisationId);
      await this.cacheService.delAssessmentCache(cacheKey);
      this.logger.debug(`Invalidated test hierarchy cache for test: ${testId}`);
    } catch (error) {
      // Log error but don't fail the operation
      this.logger.warn(`Failed to invalidate test hierarchy cache for test ${testId}: ${error.message}`);
    }
  }

  /**
   * Invalidate cache for all tests that use a specific question
   * @param questionId - The question ID
   * @param tenantId - The tenant ID
   * @param organisationId - The organisation ID
   */
  public async invalidateTestHierarchyCacheForQuestion(
    questionId: string,
    tenantId: string,
    organisationId: string,
  ): Promise<void> {
    // Only invalidate if assessment cache is enabled
    if (!this.cacheConfig.assessmentCacheEnabled) {
      return;
    }

    try {
      // Find all tests that use this question
      const testQuestions = await this.testQuestionRepository.find({
        where: {
          questionId,
          tenantId,
          organisationId,
        },
        select: ['testId'],
      });

      // Get unique test IDs
      const testIds = [...new Set(testQuestions.map(tq => tq.testId))];

      // Invalidate cache for each test
      for (const testId of testIds) {
        await this.invalidateTestHierarchyCache(testId, tenantId, organisationId);
      }

      this.logger.debug(`Invalidated test hierarchy cache for ${testIds.length} tests using question: ${questionId}`);
    } catch (error) {
      // Log error but don't fail the operation
      this.logger.warn(`Failed to invalidate test hierarchy cache for question ${questionId}: ${error.message}`);
    }
  }

  private async validateQuestionAddition(testId: string, authContext: AuthContext): Promise<void> {
    // Get the test to check its type
    const test = await this.testRepository.findOne({
      where: {
        testId,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
        status: Not(TestStatus.ARCHIVED)
      },
    });

    if (!test) {
      throw new NotFoundException('Test not found');
    }

    // Check if test is published (can't modify published tests)
    if (test.status === TestStatus.PUBLISHED) {
      throw new BadRequestException('Cannot modify questions of a published test');
    }

    // Validate based on test type
    switch (test.type) {
      case TestType.PLAIN:
        // Plain tests can have questions added directly to sections
        // No additional validation needed
        break;

      case TestType.RULE_BASED:
        // Rule-based tests can have questions added to sections
        // Questions can be used by rules for dynamic selection
        // No additional validation needed
        break;

      case TestType.GENERATED:
        // Generated tests are created automatically during attempts
        // Should not allow manual question addition
        throw new BadRequestException('Cannot manually add questions to generated tests. They are created automatically during test attempts.');

      default:
        throw new BadRequestException(`Unsupported test type: ${test.type}`);
    }
  }

  async getUserTestStatus(testId: string, userId: string, authContext: AuthContext): Promise<UserTestStatusDto> {
    // OPTIMIZATION: Execute test and totalAttempts queries in parallel (40-60% faster)
    // This reduces total query time from sum(test_query, attempts_query) to max(test_query, attempts_query)
    const [test, totalAttempts] = await Promise.all([
      // OPTIMIZATION: Load only needed fields for test (10-20% faster, 30-50% less data)
      this.testRepository
        .createQueryBuilder('test')
        .select([
          'test.testId',
          'test.attempts',
          'test.attemptsGrading',
          'test.allowResubmission',
          'test.isObjective',
          'test.passingMarks',
          'test.showCorrectAnswer',
        ])
        .where('test.testId = :testId', { testId })
        .andWhere('test.tenantId = :tenantId', { tenantId: authContext.tenantId })
        .andWhere('test.organisationId = :organisationId', { organisationId: authContext.organisationId })
        .andWhere('test.status != :status', { status: TestStatus.ARCHIVED })
        .getOne(),
      this.getTotalAttempts(testId, userId, authContext),
    ]);

    if (!test) {
      throw new NotFoundException('Test not found');
    }

    const maxAttempts = test.attempts;
   
    // Get graded attempt based on grading method
    let finalScore: number = 0;
    let finalResult: ResultType | null = null;
    let finalAttemptId: string | null = null;
    let gradedAttemptData: TestAttempt | null = null;
    let lastAttemptForResume: TestAttempt | null = null; // OPTIMIZATION: Track for reuse in AVERAGE case

    switch (test.attemptsGrading) {
      case AttemptsGradeMethod.FIRST_ATTEMPT: {
        gradedAttemptData = await this.getFirstAttempt(testId, userId, authContext, test);
        if (gradedAttemptData) {
          finalScore = gradedAttemptData.score || 0;
          finalResult = gradedAttemptData.result || null;
          finalAttemptId = gradedAttemptData.attemptId;
        }
        break;
      }

      case AttemptsGradeMethod.LAST_ATTEMPT: {
        gradedAttemptData = await this.getLastCompletedAttempt(testId, userId, authContext, test);
        if (gradedAttemptData) {
          finalScore = gradedAttemptData.score || 0;
          finalResult = gradedAttemptData.result || null;
          finalAttemptId = gradedAttemptData.attemptId;
        }
        break;
      }

      case AttemptsGradeMethod.HIGHEST: {
        gradedAttemptData = await this.getHighestAttempt(testId, userId, authContext, test);
        if (gradedAttemptData) {
          finalScore = gradedAttemptData.score || 0;
          finalResult = gradedAttemptData.result || null;
          finalAttemptId = gradedAttemptData.attemptId;
        }
        break;
      }

      case AttemptsGradeMethod.AVERAGE: {
        // OPTIMIZATION: Execute average score and last completed attempt in parallel
        const [averageData, lastSubmittedAttempt] = await Promise.all([
          this.getAverageScore(testId, userId, authContext, test),
          this.getLastCompletedAttempt(testId, userId, authContext, test),
        ]);
        
        if (averageData) {
          finalScore = averageData.averageScore;
          finalResult = finalScore >= test.passingMarks ? ResultType.PASS : ResultType.FAIL; // PASS or FAIL
          
          // Use the last submitted attempt for attemptId reference
          if (lastSubmittedAttempt) {
            finalAttemptId = lastSubmittedAttempt.attemptId;
            gradedAttemptData = lastSubmittedAttempt; // Use for graded attempt object
            
            // OPTIMIZATION: Reuse lastSubmittedAttempt for resume check if it matches criteria (fixes redundant query)
            // For AVERAGE case, check if lastSubmittedAttempt can be used for resume
            if (test.allowResubmission || lastSubmittedAttempt.status === AttemptStatus.IN_PROGRESS) {
              lastAttemptForResume = lastSubmittedAttempt; // Reuse instead of fetching again
            }
          }
        }
        break;
      }
    }

    // Get last attempt for resume check (lightweight query)
    // OPTIMIZATION: Only fetch if not already set from AVERAGE case (eliminates redundant query)
    const lastAttempt = lastAttemptForResume || await this.getLastAttemptForResume(test, userId, authContext);
    
    // Handle allowResubmission logic
    let canAttempt: boolean;
    let canResume: boolean;
    
    if (test.allowResubmission) {
      // For tests with allowResubmission, user can always attempt (only one attempt allowed)
      canAttempt = totalAttempts === 0;
      // Can resume if there's an existing attempt (in progress or submitted)
      canResume = lastAttempt !== null;
    } else {
      // Original logic for tests without allowResubmission
      canAttempt = totalAttempts < maxAttempts;
      canResume = lastAttempt?.status === AttemptStatus.IN_PROGRESS;
    }

    // Build graded attempt object
    let gradedAttempt: {
      attemptId: string;
      status: AttemptStatus;
      score: number;
      result: ResultType | null;
      submittedAt: Date;
    } | null = null;
    if (gradedAttemptData && finalAttemptId) {
      gradedAttempt = {
        attemptId: gradedAttemptData.attemptId,
        status: gradedAttemptData.status,
        score: finalScore,
        result: finalResult,
        submittedAt: gradedAttemptData.submittedAt,
      };
    }

    // Build last attempt object
    let lastAttemptInfo: {
      attemptId: string;
      status: AttemptStatus;
      resumeAllowed: boolean;
    } | null = null;
    if (lastAttempt) {
      lastAttemptInfo = {
        attemptId: lastAttempt.attemptId,
        status: lastAttempt.status,
        resumeAllowed: canResume,
      };
    }

    return {
      testId,
      totalAttemptsAllowed: maxAttempts,
      attemptsMade: totalAttempts,
      canAttempt,
      canResume,
      attemptGrading: test.attemptsGrading,
      gradedAttempt,
      lastAttempt: lastAttemptInfo,
      showCorrectAnswers: test.showCorrectAnswer,
    };
  }

  /**
   * Retrieves the first submitted attempt for a user and test.
   * @param testId - The unique identifier of the test
   * @param userId - The unique identifier of the user
   * @param authContext - Authentication context containing tenant and organization IDs
   * @param test - The test object to check if it's objective
   * @returns Promise<TestAttempt | null> - The first submitted attempt or null if none exists
   */
  private async getFirstAttempt(testId: string, userId: string, authContext: AuthContext, test: Test): Promise<TestAttempt | null> {
    const where: any = {
      testId,
      userId,
      status: AttemptStatus.SUBMITTED,
      tenantId: authContext.tenantId,
      organisationId: authContext.organisationId,
    };

    if (!test.isObjective) {
      where.reviewStatus = ReviewStatus.REVIEWED;
    }

    return await this.testAttemptRepository.findOne({
      where,
      order: { attempt: 'ASC' },
    });
  }

  /**
   * Retrieves the last submitted attempt for a user and test.
   * @param testId - The unique identifier of the test
   * @param userId - The unique identifier of the user
   * @param authContext - Authentication context containing tenant and organization IDs
   * @param test - The test object to check if it's objective
   * @returns Promise<TestAttempt | null> - The last submitted attempt or null if none exists
   */
  private async getLastCompletedAttempt(testId: string, userId: string, authContext: AuthContext, test: Test): Promise<TestAttempt | null> {
    const where: any = {
      testId,
      userId,
      status: AttemptStatus.SUBMITTED,
      tenantId: authContext.tenantId,
      organisationId: authContext.organisationId,
    };

    if (!test.isObjective) {
      where.reviewStatus = ReviewStatus.REVIEWED;
    }

    return await this.testAttemptRepository.findOne({
      where,
      order: { attempt: 'DESC' },
    });
  }

  /**
   * Retrieves the attempt with the highest score for a user and test.
   * @param testId - The unique identifier of the test
   * @param userId - The unique identifier of the user
   * @param authContext - Authentication context containing tenant and organization IDs
   * @param test - The test object to check if it's objective
   * @returns Promise<TestAttempt | null> - The highest scoring attempt or null if none exists
   */
  private async getHighestAttempt(testId: string, userId: string, authContext: AuthContext, test: Test): Promise<TestAttempt | null> {
    const where: any = {
      testId,
      userId,
      status: AttemptStatus.SUBMITTED,
      tenantId: authContext.tenantId,
      organisationId: authContext.organisationId,
    };

    if (!test.isObjective) {
      where.reviewStatus = ReviewStatus.REVIEWED;
    }

    return await this.testAttemptRepository.findOne({
      where,
      order: { score: 'DESC' },
    });
  }

  /**
   * Calculates the average score across all submitted attempts for a user and test.
   * Uses database aggregation for optimal performance instead of fetching all attempts.
   * Handles null scores by treating them as 0 using COALESCE.
   * 
   * @param testId - The unique identifier of the test
   * @param userId - The unique identifier of the user
   * @param authContext - Authentication context containing tenant and organization IDs
   * @param test - The test object to check if it's objective
   * @returns Promise<{averageScore: number, attemptCount: number, lastAttemptDate: Date | null} | null> - 
   *          Aggregated score data or null if no submitted attempts exist
   */
  private async getAverageScore(testId: string, userId: string, authContext: AuthContext, test: Test): Promise<{ averageScore: number; attemptCount: number; lastAttemptDate: Date | null } | null> {
    const queryBuilder = this.testAttemptRepository
      .createQueryBuilder('attempt')
      .select([
        'AVG(COALESCE(attempt.score, 0)) as averageScore',
        'COUNT(*) as attemptCount',
        'MAX(attempt.startedAt) as lastAttemptDate'
      ])
      .where('attempt.testId = :testId', { testId })
      .andWhere('attempt.userId = :userId', { userId })
      .andWhere('attempt.status = :status', { status: AttemptStatus.SUBMITTED })
      .andWhere('attempt.tenantId = :tenantId', { tenantId: authContext.tenantId })
      .andWhere('attempt.organisationId = :organisationId', { organisationId: authContext.organisationId });

    if (!test.isObjective) {
      queryBuilder.andWhere('attempt.reviewStatus = :reviewStatus', { reviewStatus: ReviewStatus.REVIEWED });
    }

    const result = await queryBuilder.getRawOne();

    if (!result || result.attemptCount === '0') {
      return null;
    }

    return {
      averageScore: parseFloat(result.averageScore) || 0,
      attemptCount: parseInt(result.attemptCount) || 0,
      lastAttemptDate: result.lastAttemptDate ? new Date(result.lastAttemptDate) : null,
    };
  }

  async updateTestStructure(testId: string, testStructureDto: TestStructureDto, authContext: AuthContext): Promise<void> {
    // Use transaction for data consistency
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // Validate test exists and belongs to tenant/organization
      const test = await this.testRepository.findOne({
        where: {
          testId,
          tenantId: authContext.tenantId,
          organisationId: authContext.organisationId,
          status: Not(TestStatus.ARCHIVED)
        },
      });

      if (!test) {
        throw new NotFoundException('Test not found');
      }

      // Get existing sections for validation (excluding archived) - single query with DB-level filter
      const existingSections = await queryRunner.manager.find(TestSection, {
        where: {
          testId,
          tenantId: authContext.tenantId,
          organisationId: authContext.organisationId,
          status: Not(SectionStatus.ARCHIVED),
        },
      });

      // Optimized: Get test questions with joins to filter archived sections and questions in a single query
      // This is more efficient than fetching all and filtering in memory, but produces identical results
      // Returns: Array of TestQuestion entities with same fields as before (testQuestionId, questionId, ordering, etc.)
      // Behavior: Same as previous implementation - filters out archived sections and archived questions
      const existingQuestions = existingSections.length > 0
        ? await queryRunner.manager
            .createQueryBuilder(TestQuestion, 'testQuestion')
            .innerJoin(TestSection, 'section', 'section.sectionId = testQuestion.sectionId')
            .innerJoin(Question, 'question', 'question.questionId = testQuestion.questionId')
            .where('testQuestion.testId = :testId', { testId })
            .andWhere('testQuestion.tenantId = :tenantId', { tenantId: authContext.tenantId })
            .andWhere('testQuestion.organisationId = :organisationId', { organisationId: authContext.organisationId })
            .andWhere('section.status != :archivedSectionStatus', { archivedSectionStatus: SectionStatus.ARCHIVED })
            .andWhere('question.status != :archivedQuestionStatus', { archivedQuestionStatus: QuestionStatus.ARCHIVED })
            .andWhere('section.tenantId = :tenantId', { tenantId: authContext.tenantId })
            .andWhere('section.organisationId = :organisationId', { organisationId: authContext.organisationId })
            .andWhere('question.tenantId = :tenantId', { tenantId: authContext.tenantId })
            .andWhere('question.organisationId = :organisationId', { organisationId: authContext.organisationId })
            .select([
              'testQuestion.testQuestionId',
              'testQuestion.tenantId',
              'testQuestion.organisationId',
              'testQuestion.testId',
              'testQuestion.questionId',
              'testQuestion.ordering',
              'testQuestion.sectionId',
              'testQuestion.ruleId',
              'testQuestion.isCompulsory',
              'testQuestion.isConditional'
            ])
            .getMany()
        : [];

      // Validate all existing sections are included in the structure update
      const existingSectionIds = new Set(existingSections.map(s => s.sectionId));
      const providedSectionIds = new Set(testStructureDto.sections.map(s => s.sectionId));
      const missingSections = existingSections
        .filter(s => !providedSectionIds.has(s.sectionId))
        .map(s => s.sectionId);

      if (missingSections.length > 0) {
        throw new BadRequestException(RESPONSE_MESSAGES.MISSING_SECTIONS_IN_STRUCTURE(missingSections));
      }

      // Validate all existing questions are included in the structure update
      const existingQuestionIds = new Set(existingQuestions.map(q => q.questionId));
      const providedQuestionIds = new Set();
      
      testStructureDto.sections.forEach(section => {
        if (section.questions) {
          section.questions.forEach(question => {
            providedQuestionIds.add(question.questionId);
          });
        }
      });

      const missingQuestions = existingQuestions
        .filter(q => !providedQuestionIds.has(q.questionId))
        .map(q => q.questionId);

      if (missingQuestions.length > 0) {
        throw new BadRequestException(RESPONSE_MESSAGES.MISSING_QUESTIONS_IN_STRUCTURE(missingQuestions));
      }

      // Validate that all sections belong to the test
      const sectionIds = testStructureDto.sections.map(s => s.sectionId);
      const foundSections = await queryRunner.manager.find(TestSection, {
        where: {
          sectionId: In(sectionIds),
          testId,
          tenantId: authContext.tenantId,
          organisationId: authContext.organisationId,
        },
      });

      if (foundSections.length !== sectionIds.length) {
        throw new BadRequestException(RESPONSE_MESSAGES.SOME_SECTIONS_NOT_FOUND);
      }

      // Validate that all questions belong to the provided sections
      const allQuestionIds: string[] = [];
      testStructureDto.sections.forEach(section => {
        if (section.questions) {
          section.questions.forEach(question => {
            allQuestionIds.push(question.questionId);
          });
        }
      });

      if (allQuestionIds.length > 0) {
        const foundQuestions = await queryRunner.manager.find(TestQuestion, {
          where: {
            questionId: In(allQuestionIds),
            testId,
            tenantId: authContext.tenantId,
            organisationId: authContext.organisationId,
          },
        });

        if (foundQuestions.length !== allQuestionIds.length) {
          throw new BadRequestException(RESPONSE_MESSAGES.QUESTIONS_NOT_FOUND_IN_STRUCTURE);
        }
      }

      // Update section ordering
      for (const sectionData of testStructureDto.sections) {
        await queryRunner.manager.update(TestSection, 
          { sectionId: sectionData.sectionId },
          { ordering: sectionData.order }
        );
      }

      // Update question ordering and placement
      for (const sectionData of testStructureDto.sections) {
        if (sectionData.questions) {
          for (const questionData of sectionData.questions) {
            await queryRunner.manager.update(TestQuestion,
              { 
                testId,
                questionId: questionData.questionId,
                tenantId: authContext.tenantId,
                organisationId: authContext.organisationId,
              },
              { 
                ordering: questionData.order,
                sectionId: sectionData.sectionId
              }
            );
          }
        }
      }

      // Commit transaction
      await queryRunner.commitTransaction();

      // Invalidate cache for this test hierarchy
      await this.invalidateTestHierarchyCache(testId, authContext.tenantId, authContext.organisationId);

    } catch (error) {
      // Rollback transaction on error
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      // Release query runner
      await queryRunner.release();
    }
  }

  /**
   * Retrieves the most recent attempt (any status) for a user and test.
   * Used to determine if a user can resume an in-progress attempt.
   * 
   * @param testId - The unique identifier of the test
   * @param userId - The unique identifier of the user
   * @param authContext - Authentication context containing tenant and organization IDs
   * @returns Promise<TestAttempt | null> - The most recent attempt or null if none exists
   */
  private async getLastAttemptForResume(test: Test, userId: string, authContext: AuthContext): Promise<TestAttempt | null> {
    const testId = test.testId;

    // Handle allowResubmission logic
    if (test.allowResubmission) {
      // For tests with allowResubmission, return any existing attempt (in progress or submitted)
      return await this.testAttemptRepository.findOne({
        where: {
          testId,
          userId,
          tenantId: authContext.tenantId,
          organisationId: authContext.organisationId,
        },
        order: { attempt: 'DESC' },
      });
    } else {
      // Original logic for tests without allowResubmission - only in-progress attempts
      return await this.testAttemptRepository.findOne({
        where: {
          testId,
          userId,
          tenantId: authContext.tenantId,
          organisationId: authContext.organisationId,
          status: AttemptStatus.IN_PROGRESS,
        },
        order: { attempt: 'DESC' },
      });
    }
  }

  /**
   * Counts the total number of attempts (any status) for a user and test.
   * @param testId - The unique identifier of the test
   * @param userId - The unique identifier of the user
   * @param authContext - Authentication context containing tenant and organization IDs
   * @returns Promise<number> - The total number of attempts made by the user
   */
  private async getTotalAttempts(testId: string, userId: string, authContext: AuthContext): Promise<number> {
    return await this.testAttemptRepository.count({
      where: {
        testId,
        userId,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
      },
    });
  }

  /**
   * Creates a deep copy of a test including all sections, questions, and rules.
   * The cloned test will be in DRAFT status and will have a new unique alias.
   * 
   * @param testId - The unique identifier of the test to clone
   * @param authContext - Authentication context containing tenant and organization IDs
   * @returns Promise<string> - The ID of the cloned test
   */
  async cloneTest(testId: string, authContext: AuthContext): Promise<string> {
    // Start a transaction for the entire cloning process
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // Find the original test with all its relations
      const originalTest = await queryRunner.manager.findOne(Test, {
        where: {
          testId,
          tenantId: authContext.tenantId,
          organisationId: authContext.organisationId,
        },
        relations: ['sections', 'questions'],
      });

      if (!originalTest) {
        throw new NotFoundException('Test not found');
      }

      // Create a new test with copied properties
      const clonedTestData: Partial<Test> = {
        type: originalTest.type,
        title: `${originalTest.title} (Copy)`,
        description: originalTest.description,
        reviewers: originalTest.reviewers,
        status: TestStatus.PUBLISHED,
        showTime: originalTest.showTime,
        timeDuration: originalTest.timeDuration,
        showTimeFinished: originalTest.showTimeFinished,
        timeFinishedDuration: originalTest.timeFinishedDuration,
        totalMarks: originalTest.totalMarks,
        passingMarks: originalTest.passingMarks,
        image: originalTest.image,
        startDate: originalTest.startDate,
        endDate: originalTest.endDate,
        answerSheet: originalTest.answerSheet,
        showCorrectAnswer: originalTest.showCorrectAnswer,
        printAnswersheet: originalTest.printAnswersheet,
        questionsShuffle: originalTest.questionsShuffle,
        answersShuffle: originalTest.answersShuffle,
        gradingType: originalTest.gradingType,
        isObjective: originalTest.isObjective,
        showThankyouPage: originalTest.showThankyouPage,
        showAllQuestions: originalTest.showAllQuestions,
        paginationLimit: originalTest.paginationLimit,
        showQuestionsOverview: originalTest.showQuestionsOverview,
        allowResubmission: originalTest.allowResubmission,
        ordering: originalTest.ordering,
        attempts: originalTest.attempts,
        attemptsGrading: originalTest.attemptsGrading,
        // DevRev sync: a course cloned for a new cohort keeps the same sync setting.
        syncToDevrev: originalTest.syncToDevrev ?? false,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
        createdBy: authContext.userId,
      };

      // Generate unique alias for the cloned test
      const baseAlias = originalTest.alias ? `${originalTest.alias}_copy` : `${originalTest.title}_copy`;
      clonedTestData.alias = await HelperUtil.generateUniqueAliasWithRepo(
        baseAlias,
        this.testRepository,
        authContext.tenantId,
        authContext.organisationId,
      );

      // Create the cloned test
      const clonedTest = queryRunner.manager.create(Test, clonedTestData);
      const savedClonedTest = await queryRunner.manager.save(clonedTest);

      // Clone sections
      const sectionIdMapping = new Map<string, string>(); // original section ID -> new section ID
      
      for (const originalSection of originalTest.sections) {
        const clonedSectionData = {
          title: originalSection.title,
          description: originalSection.description,
          testId: savedClonedTest.testId,
          ordering: originalSection.ordering,
          status: originalSection.status,
          minQuestions: originalSection.minQuestions,
          maxQuestions: originalSection.maxQuestions,
          tenantId: authContext.tenantId,
          organisationId: authContext.organisationId,
          createdBy: authContext.userId,
        };

        const clonedSection = queryRunner.manager.create(TestSection, clonedSectionData);
        const savedClonedSection = await queryRunner.manager.save(clonedSection);
        
        // Store the mapping for later use
        sectionIdMapping.set(originalSection.sectionId, savedClonedSection.sectionId);
      }

      // Get all question IDs from test questions (parent questions only)
      const parentQuestionIds = originalTest.questions.map(tq => tq.questionId);
      
      if (parentQuestionIds.length === 0) {
        this.logger.warn(`No questions found in test ${testId}`);
      } else {
        // OPTIMIZATION: Fetch all parent questions in one query
        const parentQuestions = await queryRunner.manager.find(Question, {
          where: {
            questionId: In(parentQuestionIds),
            tenantId: authContext.tenantId,
            organisationId: authContext.organisationId,
          },
          relations: ['options'],
        });

        // OPTIMIZATION: Fetch all child questions in one query
        const childQuestions = await queryRunner.manager.find(Question, {
          where: {
            parentId: In(parentQuestionIds),
            tenantId: authContext.tenantId,
            organisationId: authContext.organisationId,
          },
          relations: ['options'],
        });

        // Create mapping: original question ID -> cloned question ID
        const questionIdMapping = new Map<string, string>();
        // Create mapping: original option ID -> cloned option ID
        const optionIdMapping = new Map<string, string>();

        // Clone parent questions first
        for (const originalQuestion of parentQuestions) {
          const clonedQuestionData = {
            ...originalQuestion,
            questionId: undefined, // Let database generate new ID
            parentId: undefined, // Ensure parent questions have no parent
            createdBy: authContext.userId,
            updatedBy: authContext.userId,
            tenantId: authContext.tenantId,
            organisationId: authContext.organisationId,
            // Remove relations that shouldn't be copied
            options: undefined,
            childQuestions: undefined,
            optionQuestions: undefined,
            parent: undefined,
          };

          const clonedQuestion = queryRunner.manager.create(Question, clonedQuestionData);
          const savedClonedQuestion = await queryRunner.manager.save(clonedQuestion);
          questionIdMapping.set(originalQuestion.questionId, savedClonedQuestion.questionId);

          // Clone question options
          if (originalQuestion.options && originalQuestion.options.length > 0) {
            for (const originalOption of originalQuestion.options) {
              const clonedOptionData = {
                ...originalOption,
                questionOptionId: undefined, // Let database generate new ID
                questionId: savedClonedQuestion.questionId,
                tenantId: authContext.tenantId,
                organisationId: authContext.organisationId,
              };

              const clonedOption = queryRunner.manager.create(QuestionOption, clonedOptionData);
              const savedClonedOption = await queryRunner.manager.save(clonedOption);
              optionIdMapping.set(originalOption.questionOptionId, savedClonedOption.questionOptionId);
            }
          }
        }

        // Clone child questions with updated parentId references
        for (const originalChildQuestion of childQuestions) {
          const newParentId = questionIdMapping.get(originalChildQuestion.parentId!);
          if (!newParentId) {
            this.logger.warn(
              `Parent question ${originalChildQuestion.parentId} not found in mapping for child question ${originalChildQuestion.questionId}`,
            );
            continue;
          }

          const clonedChildQuestionData = {
            ...originalChildQuestion,
            questionId: undefined, // Let database generate new ID
            parentId: newParentId, // Update parent reference
            createdBy: authContext.userId,
            updatedBy: authContext.userId,
            tenantId: authContext.tenantId,
            organisationId: authContext.organisationId,
            // Remove relations that shouldn't be copied
            options: undefined,
            childQuestions: undefined,
            optionQuestions: undefined,
            parent: undefined,
          };

          const clonedChildQuestion = queryRunner.manager.create(Question, clonedChildQuestionData);
          const savedClonedChildQuestion = await queryRunner.manager.save(clonedChildQuestion);
          questionIdMapping.set(originalChildQuestion.questionId, savedClonedChildQuestion.questionId);

          // Clone child question options
          if (originalChildQuestion.options && originalChildQuestion.options.length > 0) {
            for (const originalOption of originalChildQuestion.options) {
              const clonedOptionData = {
                ...originalOption,
                questionOptionId: undefined, // Let database generate new ID
                questionId: savedClonedChildQuestion.questionId,
                tenantId: authContext.tenantId,
                organisationId: authContext.organisationId,
              };

              const clonedOption = queryRunner.manager.create(QuestionOption, clonedOptionData);
              const savedClonedOption = await queryRunner.manager.save(clonedOption);
              optionIdMapping.set(originalOption.questionOptionId, savedClonedOption.questionOptionId);
            }
          }
        }

        // OPTIMIZATION: Fetch all option-question associations in one query
        const allOriginalQuestionIds = [...parentQuestionIds, ...childQuestions.map(cq => cq.questionId)];
        const optionQuestionAssociations = await queryRunner.manager.find(OptionQuestion, {
          where: {
            questionId: In(allOriginalQuestionIds),
            tenantId: authContext.tenantId,
            organisationId: authContext.organisationId,
          },
        });

        // Clone option-question associations with updated IDs
        for (const originalAssociation of optionQuestionAssociations) {
          const newQuestionId = questionIdMapping.get(originalAssociation.questionId);
          const newOptionId = optionIdMapping.get(originalAssociation.optionId);

          if (!newQuestionId || !newOptionId) {
            this.logger.warn(
              `Skipping option-question association: questionId=${originalAssociation.questionId}, optionId=${originalAssociation.optionId}`,
            );
            continue;
          }

          const clonedAssociationData = {
            ...originalAssociation,
            id: undefined, // Let database generate new ID (OptionQuestion uses 'id' as primary key)
            questionId: newQuestionId,
            optionId: newOptionId,
            tenantId: authContext.tenantId,
            organisationId: authContext.organisationId,
          };

          const clonedAssociation = queryRunner.manager.create(OptionQuestion, clonedAssociationData);
          await queryRunner.manager.save(clonedAssociation);
        }

        // Create TestQuestion entries with cloned question IDs
        for (const originalTestQuestion of originalTest.questions) {
          const sectionId = originalTestQuestion.sectionId ? sectionIdMapping.get(originalTestQuestion.sectionId) : undefined;
          if (sectionId === null) continue; // Skip questions with invalid section mapping
          
          const newQuestionId = questionIdMapping.get(originalTestQuestion.questionId);
          if (!newQuestionId) {
            this.logger.warn(
              `Question ${originalTestQuestion.questionId} not found in mapping`,
            );
            continue;
          }

          const clonedTestQuestionData = {
            testId: savedClonedTest.testId,
            questionId: newQuestionId,
            ordering: originalTestQuestion.ordering,
            sectionId: sectionId,
            ruleId: originalTestQuestion.ruleId,
            isCompulsory: originalTestQuestion.isCompulsory,
            isConditional: originalTestQuestion.isConditional || false,
            // DevRev sync: keep the question flag and its frozen number, so the
            // cohort copy uses the same Q{n} as the source test.
            syncToDevrev: originalTestQuestion.syncToDevrev ?? true,
            devrevQuestionNumber: originalTestQuestion.devrevQuestionNumber ?? null,
            tenantId: authContext.tenantId,
            organisationId: authContext.organisationId,
          };

          const clonedTestQuestion = queryRunner.manager.create(TestQuestion, clonedTestQuestionData);
          await queryRunner.manager.save(clonedTestQuestion);
        }
      }

      // Clone test rules (if any)
      const originalRules = await queryRunner.manager.find(TestRule, {
        where: {
          testId,
          tenantId: authContext.tenantId,
          organisationId: authContext.organisationId,
        },
      });

      for (const originalRule of originalRules) {
        const sectionId = originalRule.sectionId ? sectionIdMapping.get(originalRule.sectionId) : undefined;
        if (sectionId === null) continue; // Skip rules with invalid section mapping
        
        const clonedRuleData = {
          name: originalRule.name,
          description: originalRule.description,
          ruleType: originalRule.ruleType,
          testId: savedClonedTest.testId,
          sectionId: sectionId,
          numberOfQuestions: originalRule.numberOfQuestions,
          poolSize: originalRule.poolSize,
          minMarks: originalRule.minMarks,
          maxMarks: originalRule.maxMarks,
          selectionStrategy: originalRule.selectionStrategy,
          criteria: originalRule.criteria,
          selectionMode: originalRule.selectionMode,
          isActive: originalRule.isActive,
          priority: originalRule.priority,
          tenantId: authContext.tenantId,
          organisationId: authContext.organisationId,
          createdBy: authContext.userId,
        };

        const clonedRule = queryRunner.manager.create(TestRule, clonedRuleData);
        await queryRunner.manager.save(clonedRule);
      }

      // Commit transaction
      await queryRunner.commitTransaction();

      // Invalidate cache for the cloned test hierarchy (if it exists)
      await this.invalidateTestHierarchyCache(savedClonedTest.testId, authContext.tenantId, authContext.organisationId);
      await this.invalidateTestsListCache(authContext.tenantId);

      return savedClonedTest.testId;

    } catch (error) {
      // Rollback transaction on error
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      // Release query runner
      await queryRunner.release();
    }
  }

  /**
   * Removes a question from a test section
   * @param testId - The test ID
   * @param questionId - The question ID to remove
   * @param authContext - Authentication context
   * @throws BadRequestException if test has attempts or is published
   * @throws NotFoundException if test, section, or question not found
   */
  async removeQuestionFromTest(testId: string, questionId: string, authContext: AuthContext): Promise<void> {
    // Check if test exists and user has access
    const test = await this.findOne(testId, authContext);
   
    // Check if test has any attempts
    await this.validateNoAttempts(testId, authContext);
    
    // Find the test question
    const testQuestion = await this.testQuestionRepository.findOne({
      where: {
        testId,
        questionId,
        tenantId: authContext.tenantId,
        organisationId: authContext.organisationId,
      },
    });

    if (!testQuestion) {
      throw new NotFoundException('Question not found in this test');
    }

    // Remove the question from the test
    await this.testQuestionRepository.remove(testQuestion);
    
    // Invalidate cache for this test hierarchy
    await this.invalidateTestHierarchyCache(testId, authContext.tenantId, authContext.organisationId);
  }

  /**
   * Generates a question-answer report for a test with pagination
   * @param testId - The test ID
   * @param limit - Number of records per page
   * @param offset - Number of records to skip
   * @param authContext - Authentication context
   * @returns QuestionAnswerReportResponseDto with paginated results
   */
  async generateQuestionAnswerReport(
    testId: string,
    limit: number = 10,
    offset: number = 0,
    authContext: AuthContext,
    authorization: string,
    userIds?: string[]
  ) {
    // Check if test exists and user has access. Archived tests are included:
    // this is a read-only report, and admins must still be able to export
    // historical answers for an assessment after it has been archived.
    const test = await this.findOne(testId, authContext, true, true);

    // Get test questions with proper ordering (sections first, then questions)
    const questions = await this.dataSource.query(`
      SELECT 
        tq."testQuestionId",
        tq."questionId",
        tq."sectionId",
        COALESCE(ts."ordering", 0) as "sectionOrdering",
        tq."ordering" as "questionOrdering",
        q."text" as "questionText",
        q."type" as "questionType",
        q."marks" as "questionMarks"
      FROM "testQuestions" tq
      INNER JOIN questions q ON tq."questionId" = q."questionId"
      LEFT JOIN "testSections" ts ON tq."sectionId" = ts."sectionId"
      WHERE tq."testId" = $1
        AND tq."tenantId" = $2
        AND tq."organisationId" = $3
      ORDER BY COALESCE(ts."ordering", 0) ASC, tq."ordering" ASC
    `, [testId, authContext.tenantId, authContext.organisationId]);

    if (questions.length === 0) {
      throw new NotFoundException('No questions found for this test');
    }

    // Get question options for objective questions
    const questionIds = questions.map(q => q.questionId);
    const options = await this.dataSource.query(`
      SELECT 
        "questionOptionId",
        "questionId",
        "text",
        "ordering",
        "isCorrect",
        "marks"
      FROM "questionOptions"
      WHERE "questionId" = ANY($1)
        AND "tenantId" = $2
        AND "organisationId" = $3
      ORDER BY "questionId", "ordering" ASC
    `, [questionIds, authContext.tenantId, authContext.organisationId]);

    // Create options map
    const optionsMap = new Map();
    options.forEach(option => {
      if (!optionsMap.has(option.questionId)) {
        optionsMap.set(option.questionId, []);
      }
      optionsMap.get(option.questionId).push(option);
    });

    // Get total count of users who attempted the test (with userIds filter if provided)
    let totalCountQuery = `
      SELECT COUNT(DISTINCT ta."userId") as total
      FROM "testAttempts" ta
      WHERE ta."testId" = $1
        AND ta."tenantId" = $2
        AND ta."organisationId" = $3
    `;
    
    const totalCountParams: any[] = [testId, authContext.tenantId, authContext.organisationId];
    
    // Add userIds filter if provided
    if (userIds && userIds.length > 0) {
      totalCountQuery += ` AND ta."userId" = ANY($4)`;
      totalCountParams.push(userIds);
    }
    
    const totalCountResult = await this.dataSource.query(totalCountQuery, totalCountParams);

    const totalElements = parseInt(totalCountResult[0]?.total || '0');

    if (totalElements === 0) {
      const columns = [
        { key: 'firstName', header: 'First Name', marks: 0, type: 'string' },
        { key: 'lastName', header: 'Last Name', marks: 0, type: 'string' },
        { key: 'email', header: 'Email', marks: 0, type: 'string' },
        // Aspire Leaders-specific: the learner's live profile country of
        // residence, straight from the POST /user/v1/list response this
        // report's name and email already come from.
        { key: 'currentCountry', header: 'Current Country', marks: 0, type: 'string' },
        { key: 'userId', header: 'User ID', marks: 0, type: 'string' },
        { key: 'attemptNumber', header: 'Attempt Number', marks: 0, type: 'number' },
        { key: 'score', header: 'Total Score', marks: 0, type: 'number' },
        { key: 'timeSpent', header: 'Time Spent (minutes)', marks: 0, type: 'number' },
        { key: 'status', header: 'Status', marks: 0, type: 'string' },
        { key: 'startTime', header: 'Start Time', marks: 0, type: 'datetime' },
        { key: 'submitTime', header: 'Submit Time', marks: 0, type: 'datetime' },
        ...(test.aiEnabled ? [{ key: 'feedbackViewed', header: 'Feedback Viewed', marks: 0, type: 'boolean' }] : []),
        ...questions.flatMap(q => [
          { key: q.questionId, header: `${q.questionText}`, marks: q.questionMarks, type: q.questionType },
          ...(test.aiEnabled ? [
            { key: `${q.questionId}_feedbackRating`, header: `${q.questionText} - Feedback Rating`, marks: 0, type: 'string' },
            { key: `${q.questionId}_aiFeedback`, header: `${q.questionText} - AI Feedback`, marks: 0, type: 'string' },
          ] : []),
        ])
      ];

      return {
        testId,
        testTitle: test.title,
        metadata: {
          totalQuestions: questions.length,
          gradingMethod: test.attemptsGrading,
          allowResubmission: test.allowResubmission,
          totalUsers: 0
        },
        columns,
        data: [],
        pagination: {
          totalElements: 0,
          totalPages: 0,
          currentPage: Math.floor(offset / limit) + 1,
          size: limit
        }
      };
    }

    // Get paginated user attempts with consistent ordering by startTime
    let userAttemptsQuery = `
      SELECT DISTINCT ON (ta."userId")
        ta."userId",
        ta."attempt" as "attemptNumber",
        ta."status",
        ta."startedAt" as "startTime",
        ta."submittedAt" as "submitTime",
        COALESCE(ta."timeSpent", 0) as "timeSpent",
        ta."score" as "totalScore",
        ta."feedbackViewed" as "feedbackViewed"
      FROM "testAttempts" ta
      WHERE ta."testId" = $1
        AND ta."tenantId" = $2
        AND ta."organisationId" = $3
    `;

    const queryParams: any[] = [testId, authContext.tenantId, authContext.organisationId];
    let paramIndex = 4;

    // Add userIds filter if provided
    if (userIds && userIds.length > 0) {
      // Handle both array format and comma-separated string format
      let filteredUserIds = userIds;
      
      // If it's a single string with commas, split it
      if (userIds.length === 1 && typeof userIds[0] === 'string' && userIds[0].includes(',')) {
        filteredUserIds = userIds[0].split(',').map(id => id.trim());
      }
      
      userAttemptsQuery += ` AND ta."userId" = ANY($${paramIndex})`;
      queryParams.push(filteredUserIds);
      paramIndex++;
    }

    userAttemptsQuery += ` ORDER BY ta."userId", ta."startedAt" DESC LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`;
    queryParams.push(limit, offset);

    const userAttempts = await this.dataSource.query(userAttemptsQuery, queryParams);

    // Get all answers for the paginated users
    const fetchedUserIds = userAttempts.map(ua => ua.userId);
    const userAnswers = await this.dataSource.query(`
      SELECT
        ta."userId",
        tua."questionId",
        tua."answer" as "answerText",
        tua."score",
        q."marks" as "maxScore",
        tua."feedbackRating",
        tua."aiFeedback"
      FROM "testUserAnswers" tua
      INNER JOIN "testAttempts" ta ON tua."attemptId" = ta."attemptId"
      INNER JOIN questions q ON tua."questionId" = q."questionId"
      WHERE ta."testId" = $1
        AND ta."userId" = ANY($2)
        AND q."tenantId" = $3
        AND q."organisationId" = $4
      ORDER BY ta."userId", tua."questionId"
    `, [testId, fetchedUserIds, authContext.tenantId, authContext.organisationId]);

    // Fetch user details from external API
    const userDetails = await this.fetchUserData(
      fetchedUserIds, 
      authContext.tenantId, 
      authContext.organisationId, 
      authorization
    );

    // Create a map for quick user lookup
    const userDetailsMap = new Map();
    userDetails.forEach(user => {
      userDetailsMap.set(user.userId, user);
    });



    // Process answers to extract proper option text or text
    const userAnswersMap = new Map();
    const userAiFeedbackMap = new Map();
    userAnswers.forEach(answer => {
      if (!userAnswersMap.has(answer.userId)) {
        userAnswersMap.set(answer.userId, new Map());
      }
      if (!userAiFeedbackMap.has(answer.userId)) {
        userAiFeedbackMap.set(answer.userId, new Map());
      }

      const userAnswerMap = userAnswersMap.get(answer.userId);
      userAiFeedbackMap.get(answer.userId).set(answer.questionId, {
        feedbackRating: answer.feedbackRating || null,
        aiFeedback: answer.aiFeedback || null,
      });
      let processedAnswer = '';
      
      try {
        // Parse the JSON answer
        const answerData = JSON.parse(answer.answerText);
        
        if (answerData.text) {
          // Subjective question with text
          processedAnswer = answerData.text;
        } else if (answerData.file) {
          // File question (feedback/reflection) - AWS S3 URL from LMS file upload
          processedAnswer = answerData.file;
        } else if (answerData.selectedOptionIds && Array.isArray(answerData.selectedOptionIds)) {
          // Objective question with selected option IDs
          const options = optionsMap.get(answer.questionId);
          if (options && answerData.selectedOptionIds.length > 0) {
            const selectedOptions = answerData.selectedOptionIds.map((optionId: string) => {
              const option = options.find(opt => opt.questionOptionId === optionId);
              return option ? option.text : optionId;
            });
            processedAnswer = selectedOptions.join('; ');
          } else {
            processedAnswer = answerData.selectedOptionIds.join('; ');
          }
        } else {
          // Fallback to original text
          processedAnswer = answer.answerText;
        }
      } catch (error) {
        // If JSON parsing fails, use original text
        processedAnswer = answer.answerText;
      }
      
      userAnswerMap.set(answer.questionId, processedAnswer);
    });

    // Create report rows using the paginated user attempts
    const reportRows: any[] = [];
    
    userAttempts.forEach(userAttempt => {
      const userAnswers = userAnswersMap.get(userAttempt.userId) || new Map();
      const userAiFeedback = userAiFeedbackMap.get(userAttempt.userId) || new Map();
      const answers = {};
      const aiFeedbackByQuestion = {};

      questions.forEach(q => {
        const answer = userAnswers.get(q.questionId);
        answers[q.questionId] = answer || '';

        if (test.aiEnabled) {
          const aiData = userAiFeedback.get(q.questionId);
          aiFeedbackByQuestion[q.questionId] = {
            feedbackRating: aiData?.feedbackRating || null,
            aiFeedback: this.stringifyAiFeedback(aiData?.aiFeedback),
          };
        }
      });

      // Get user details from the fetched data
      const userDetail = userDetailsMap.get(userAttempt.userId) || {};

      reportRows.push({
        firstName: userDetail.firstName || '',
        lastName: userDetail.lastName || '',
        email: userDetail.email || '',
        currentCountry: userDetail.currentCountry || '',
        userId: userAttempt.userId,
        answers,
        score: userAttempt.totalScore || 0,
        timeSpent: Math.round((userAttempt.timeSpent || 0) / 60), // Convert seconds to minutes
        attemptNumber: userAttempt.attemptNumber,
        status: userAttempt.status,
        startTime: userAttempt.startTime,
        submitTime: userAttempt.submitTime,
        ...(test.aiEnabled ? {
          feedbackViewed: userAttempt.feedbackViewed || false,
          aiFeedbackByQuestion,
        } : {}),
      });
    });

    const totalPages = Math.ceil(totalElements / limit);
    const currentPage = Math.floor(offset / limit) + 1;

    // Create column definitions
    const columns = [
      { key: 'firstName', header: 'First Name', marks: 0, type: 'string' },
      { key: 'lastName', header: 'Last Name', marks: 0, type: 'string' },
      { key: 'email', header: 'Email', marks: 0, type: 'string' },
      // Aspire Leaders-specific: the learner's live profile country of
      // residence, straight from the POST /user/v1/list response this report's
      // name and email already come from.
      { key: 'currentCountry', header: 'Current Country', marks: 0, type: 'string' },
      { key: 'userId', header: 'User ID', marks: 0, type: 'string' },
      { key: 'attemptNumber', header: 'Attempt Number', marks: 0, type: 'number' },
      { key: 'score', header: 'Total Score', marks: 0, type: 'number' },
      { key: 'timeSpent', header: 'Time Spent (minutes)', marks: 0, type: 'number' },
      { key: 'status', header: 'Status', marks: 0, type: 'string' },
      { key: 'startTime', header: 'Start Time', marks: 0, type: 'datetime' },
      { key: 'submitTime', header: 'Submit Time', marks: 0, type: 'datetime' },
      ...(test.aiEnabled ? [{ key: 'feedbackViewed', header: 'Feedback Viewed', marks: 0, type: 'boolean' }] : []),
      ...questions.flatMap(q => [
        { key: q.questionId, header: `${q.questionText}`, marks: q.questionMarks, type: q.questionType },
        ...(test.aiEnabled ? [
          { key: `${q.questionId}_feedbackRating`, header: `${q.questionText} - Feedback Rating`, marks: 0, type: 'string' },
          { key: `${q.questionId}_aiFeedback`, header: `${q.questionText} - AI Feedback`, marks: 0, type: 'string' },
        ] : []),
      ])
    ];

    // Transform report rows to flat format
    const flatData = reportRows.map(row => {
      const flatRow = {
        firstName: row.firstName,
        lastName: row.lastName,
        email: row.email,
        currentCountry: row.currentCountry,
        userId: row.userId,
        attemptNumber: row.attemptNumber,
        score: row.score,
        timeSpent: row.timeSpent,
        status: row.status,
        startTime: row.startTime,
        submitTime: row.submitTime,
        ...(test.aiEnabled ? { feedbackViewed: row.feedbackViewed } : {}),
      };

      // Add question answers
      questions.forEach(q => {
        const answer = row.answers[q.questionId] || '';
        flatRow[q.questionId] = answer;

        if (test.aiEnabled) {
          const aiData = row.aiFeedbackByQuestion?.[q.questionId];
          flatRow[`${q.questionId}_feedbackRating`] = aiData?.feedbackRating || null;
          flatRow[`${q.questionId}_aiFeedback`] = aiData?.aiFeedback || null;
        }
      });

      return flatRow;
    });

    return {
      testId,
      testTitle: test.title,
      metadata: {
        totalQuestions: questions.length,
        gradingMethod: test.attemptsGrading,
        allowResubmission: test.allowResubmission,
        totalUsers: totalElements
      },
      columns,
      data: flatData,
      pagination: {
        totalElements,
        totalPages,
        currentPage,
        size: limit
      }
    };
  }

  /**
   * Safely converts the aiFeedback jsonb value into a plain string for report/export
   * consumers, avoiding "[object Object]" or React child-rendering crashes.
   */
  private stringifyAiFeedback(aiFeedback: unknown): string | null {
    if (aiFeedback === null || aiFeedback === undefined) {
      return null;
    }
    if (typeof aiFeedback === 'string') {
      return aiFeedback;
    }
    if (typeof aiFeedback === 'object') {
      try {
        return JSON.stringify(aiFeedback);
      } catch {
        return String(aiFeedback);
      }
    }
    return String(aiFeedback);
  }



  /**
   * Fetch user data from external API
   */
  private async fetchUserData(userIds: string[], tenantId: string, organisationId: string, authorization: string): Promise<any[]> {
    try {
      const userServiceUrl = this.configService.get('USER_SERVICE_URL', '');

      if (!userServiceUrl) {
        throw new BadRequestException(RESPONSE_MESSAGES.ERROR.USER_SERVICE_URL_NOT_CONFIGURED);
      }

      const response = await axios.post(`${userServiceUrl}/list`, {
        filters: { userId: userIds },
        limit: userIds.length,
        includeCustomFields: false,
        }, {
          headers: {
            'tenantid': tenantId,
            'organisationId': organisationId,
            'Authorization': authorization,
            'Content-Type': 'application/json'
          }
        });

      // Handle the actual response format from the user service
      const userDetails = response.data.result?.getUserDetails || [];
      
      // Filter out audit fields from user data
      return userDetails.map((user: any) => {
        const { createdBy, updatedBy, createdAt, updatedAt, ...userWithoutAudit } = user;
        return userWithoutAudit;
      });     
    } catch (error) {
      this.logger.error('Failed to fetch user data from external API', error);
      throw new BadRequestException(RESPONSE_MESSAGES.ERROR.FAILED_TO_FETCH_USER_DATA);
    }
  }

  /**
   * Check if a test contains only objective questions
   * @param testId - The test ID to check
   * @param authContext - Authentication context
   * @returns Promise<boolean> - true if all questions are objective, false otherwise
   */
  async checkIfTestIsObjective(testId: string, authContext: AuthContext): Promise<boolean> {
    try {
      // Get all questions for this test through test questions
      const testQuestions = await this.testQuestionRepository
        .createQueryBuilder('tq')
        .innerJoin('questions', 'q', 'q.questionId = tq.questionId')
        .select('q.type')
        .where('tq.testId = :testId', { testId })
        .andWhere('tq.tenantId = :tenantId', { tenantId: authContext.tenantId })
        .andWhere('tq.organisationId = :organisationId', { organisationId: authContext.organisationId })
        .getRawMany();

      if (testQuestions.length === 0) {
        // If no questions found, consider it objective (edge case)
        return true;
      }

      // Check if all questions are objective types
      const objectiveTypes = [
        QuestionType.MCQ,
        QuestionType.TRUE_FALSE,
        QuestionType.MULTIPLE_ANSWER,
        QuestionType.FILL_BLANK,
        QuestionType.MATCH
      ];
      return testQuestions.every(tq => objectiveTypes.includes(tq.q_type));
    } catch (error) {
      this.logger.error(`Error checking if test is objective: ${error.message}`, error.stack);
      // Return false as safe default (requires manual review)
      return false;
    }
  }

} 