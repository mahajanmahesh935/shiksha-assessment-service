import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { BadRequestException } from '@nestjs/common';
import { CreateTestDto } from './dto/create-test.dto';
import { UpdateTestDto } from './dto/update-test.dto';
import { AddQuestionToTestDto } from './dto/add-question-to-test.dto';
import { AddQuestionsBulkDto } from './dto/add-questions-bulk.dto';
import { CreateQuestionDto } from '../questions/dto/create-question.dto';
import { UpdateQuestionDto } from '../questions/dto/update-question.dto';
import { TestsService } from './tests.service';
import { Test } from './entities/test.entity';
import { TestSection } from './entities/test-section.entity';
import { TestQuestion } from './entities/test-question.entity';
import { Question } from '../questions/entities/question.entity';
import { QuestionsService } from '../questions/questions.service';
import { HelperUtil } from '../../common/utils/helper.util';

/**
 * The two DevRev sync flags (tests.syncToDevrev, testQuestions.syncToDevrev):
 * admins can set them, they are copied when a test is cloned for a new
 * cohort, and the question flag is only ever changed on one link.
 */

const errorsFor = async (cls: any, plain: object, property: string) => {
  const errors = await validate(plainToInstance(cls, plain) as object, {
    skipMissingProperties: false,
  });
  const flatten = (list: any[]): any[] =>
    list.flatMap((e) => [e, ...flatten(e.children ?? [])]);
  return flatten(errors).find((e) => e.property === property);
};

describe('DevRev sync flags: DTOs', () => {
  const uuid = '0b0e5c1a-1111-4a2b-9c3d-0123456789ab';

  it.each([
    ['CreateTestDto', CreateTestDto],
    ['UpdateTestDto', UpdateTestDto],
  ])('%s accepts a boolean syncToDevrev and rejects anything else', async (_n, cls) => {
    expect(await errorsFor(cls, { syncToDevrev: true }, 'syncToDevrev')).toBeUndefined();
    expect(await errorsFor(cls, { syncToDevrev: 'yes' }, 'syncToDevrev')).toBeDefined();
  });

  it.each([
    ['AddQuestionToTestDto', AddQuestionToTestDto, { sectionId: uuid, questionId: uuid }],
    ['CreateQuestionDto', CreateQuestionDto, {}],
    ['UpdateQuestionDto', UpdateQuestionDto, {}],
  ])('%s accepts the question-level flag', async (_n, cls, base) => {
    expect(await errorsFor(cls, { ...base, syncToDevrev: false }, 'syncToDevrev')).toBeUndefined();
    expect(await errorsFor(cls, { ...base, syncToDevrev: 1 }, 'syncToDevrev')).toBeDefined();
  });

  it('AddQuestionsBulkDto accepts the flag per question', async () => {
    const ok = { sectionId: uuid, questions: [{ questionId: uuid, syncToDevrev: false }] };
    const bad = { sectionId: uuid, questions: [{ questionId: uuid, syncToDevrev: 'no' }] };
    expect(await errorsFor(AddQuestionsBulkDto, ok, 'syncToDevrev')).toBeUndefined();
    expect(await errorsFor(AddQuestionsBulkDto, bad, 'syncToDevrev')).toBeDefined();
  });
});

describe('DevRev sync flags: QuestionsService.update', () => {
  const auth = { userId: 'u', tenantId: 't', organisationId: 'o' } as any;

  function service(link: Partial<TestQuestion> | null) {
    const svc = Object.create(QuestionsService.prototype) as any;
    svc.findOne = jest.fn().mockResolvedValue({ questionId: 'q1' });
    svc.validateConditionalQuestionParameters = jest.fn();
    svc.testQuestionRepository = {
      findOne: jest.fn().mockResolvedValue(link),
      save: jest.fn(async (l) => l),
      update: jest.fn(),
    };
    return svc;
  }

  it('refuses syncToDevrev without testId and sectionId, before writing anything', async () => {
    const svc = service({ syncToDevrev: true });
    await expect(
      svc.update('q1', { syncToDevrev: false } as UpdateQuestionDto, auth),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(svc.findOne).toHaveBeenCalled();
    expect(svc.validateConditionalQuestionParameters).not.toHaveBeenCalled();
    expect(svc.testQuestionRepository.save).not.toHaveBeenCalled();
    expect(svc.testQuestionRepository.update).not.toHaveBeenCalled();
  });

  it('sets the flag on exactly one link', async () => {
    const link = { questionId: 'q1', testId: 't1', sectionId: 's1', syncToDevrev: true };
    const svc = service(link);
    const previous = await svc.updateLinkSyncFlag('q1', 't1', 's1', false, auth);
    expect(previous).toBe(true);
    expect(svc.testQuestionRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({ testId: 't1', sectionId: 's1', syncToDevrev: false }),
    );
    expect(svc.testQuestionRepository.update).not.toHaveBeenCalled();
  });

  it('reports no change when the flag already has that value', async () => {
    const svc = service({ syncToDevrev: false });
    expect(await svc.updateLinkSyncFlag('q1', 't1', 's1', false, auth)).toBeNull();
    expect(svc.testQuestionRepository.save).not.toHaveBeenCalled();
  });
});

describe('DevRev sync flags: cloneTest', () => {
  const auth = { userId: 'admin', tenantId: 't', organisationId: 'o' } as any;

  it('copies the test flag, the question flags and the frozen question numbers', async () => {
    const saved: Array<{ entity: any; data: any }> = [];
    let ids = 0;
    const manager = {
      findOne: jest.fn(async (entity: any) =>
        entity === Test
          ? {
              testId: 'src',
              title: 'Weekly Synthesis',
              syncToDevrev: true,
              sections: [{ sectionId: 'sec', ordering: 1, title: 'S' }],
              questions: [
                { questionId: 'qa', sectionId: 'sec', ordering: 1, syncToDevrev: true, devrevQuestionNumber: 1 },
                { questionId: 'qb', sectionId: 'sec', ordering: 2, syncToDevrev: false, devrevQuestionNumber: 2 },
              ],
            }
          : null,
      ),
      find: jest.fn(async (entity: any, opts: any) => {
        if (entity === Question && opts.where.questionId)
          return [
            { questionId: 'qa', options: [] },
            { questionId: 'qb', options: [] },
          ];
        return [];
      }),
      create: jest.fn((entity: any, data: any) => ({ __entity: entity, ...data })),
      save: jest.fn(async (obj: any) => {
        const entity = obj.__entity;
        const id = `new-${++ids}`;
        const withId = {
          ...obj,
          ...(entity === Test ? { testId: id } : {}),
          ...(entity === TestSection ? { sectionId: id } : {}),
          ...(entity === Question ? { questionId: id } : {}),
        };
        saved.push({ entity, data: withId });
        return withId;
      }),
    };
    const svc = Object.create(TestsService.prototype) as any;
    svc.logger = { warn: jest.fn(), log: jest.fn(), debug: jest.fn() };
    svc.dataSource = {
      createQueryRunner: () => ({
        connect: jest.fn(),
        startTransaction: jest.fn(),
        commitTransaction: jest.fn(),
        rollbackTransaction: jest.fn(),
        release: jest.fn(),
        manager,
      }),
    };
    svc.invalidateTestHierarchyCache = jest.fn();
    svc.invalidateTestsListCache = jest.fn();
    jest.spyOn(HelperUtil, 'generateUniqueAliasWithRepo').mockResolvedValue('alias_copy');

    await svc.cloneTest('src', auth);

    const test = saved.find((s) => s.entity === Test)!.data;
    expect(test.syncToDevrev).toBe(true);
    const links = saved.filter((s) => s.entity === TestQuestion).map((s) => s.data);
    expect(links).toHaveLength(2);
    expect(links.map((l) => [l.syncToDevrev, l.devrevQuestionNumber])).toEqual([
      [true, 1],
      [false, 2],
    ]);
  });
});

describe('DevRev sync flags: re-sync on change', () => {
  const auth = { userId: 'admin', tenantId: 't', organisationId: 'o' } as any;

  function testsService(current: boolean) {
    const svc = Object.create(TestsService.prototype) as any;
    svc.findOne = jest.fn().mockResolvedValue({ testId: 't1', syncToDevrev: current });
    svc.testRepository = { save: jest.fn(async (t) => t) };
    svc.invalidateTestHierarchyCache = jest.fn();
    svc.invalidateTestsListCache = jest.fn();
    svc.devRevSync = { flagChanged: jest.fn() };
    return svc;
  }

  it('turning the test flag on or off queues a re-sync of the test', async () => {
    const on = testsService(false);
    await on.update('t1', { syncToDevrev: true }, auth);
    expect(on.devRevSync.flagChanged).toHaveBeenCalledWith('t1', { what: 'test syncToDevrev', nowOn: true });

    const off = testsService(true);
    await off.update('t1', { syncToDevrev: false }, auth);
    expect(off.devRevSync.flagChanged).toHaveBeenCalledWith('t1', { what: 'test syncToDevrev', nowOn: false });
  });

  it('an update that leaves the flag alone queues nothing', async () => {
    const same = testsService(true);
    await same.update('t1', { syncToDevrev: true }, auth);
    await same.update('t1', { title: 'New title' }, auth);
    expect(same.devRevSync.flagChanged).not.toHaveBeenCalled();
  });

  it('changing a question flag queues a re-sync of its test; setting the same value does not', async () => {
    const svc = Object.create(QuestionsService.prototype) as any;
    svc.devRevSync = { flagChanged: jest.fn() };
    svc.testQuestionRepository = {
      findOne: jest.fn().mockResolvedValue({ questionId: 'q1', testId: 't1', sectionId: 's1', syncToDevrev: true }),
      save: jest.fn(async (l) => l),
    };
    await svc.applyLinkSyncFlag('q1', 't1', 's1', false, auth);
    expect(svc.devRevSync.flagChanged).toHaveBeenCalledWith('t1', {
      what: 'question q1 syncToDevrev',
      nowOn: false,
      questionId: 'q1',
    });

    svc.devRevSync.flagChanged.mockClear();
    svc.testQuestionRepository.findOne.mockResolvedValue({ syncToDevrev: false });
    await svc.applyLinkSyncFlag('q1', 't1', 's1', false, auth);
    expect(svc.devRevSync.flagChanged).not.toHaveBeenCalled();
  });
});

describe('DevRev sync flags: test hierarchy', () => {
  const auth = { userId: 'admin', tenantId: 't', organisationId: 'o' } as any;

  it('reads syncToDevrev from each test–question link', async () => {
    const svc = Object.create(TestsService.prototype) as any;
    svc.logger = { debug: jest.fn() };
    svc.testRepository = {
      findOne: jest.fn().mockResolvedValue({ testId: 't1', sections: [{ sectionId: 's1', status: 'published' }] }),
    };
    svc.testQuestionRepository = {
      find: jest.fn().mockResolvedValue([
        { questionId: 'q1', sectionId: 's1', ordering: 1, isConditional: false, isCompulsory: true, syncToDevrev: true },
        { questionId: 'q2', sectionId: 's1', ordering: 2, isConditional: true, isCompulsory: false, syncToDevrev: false },
      ]),
    };
    svc.questionRepository = { find: jest.fn().mockResolvedValue([]) };

    const { syncToDevrevMap } = await svc.fetchTestHierarchyData('t1', auth);

    expect(svc.testQuestionRepository.find.mock.calls[0][0].select).toContain('syncToDevrev');
    expect([...syncToDevrevMap]).toEqual([
      ['q1', true],
      ['q2', false],
    ]);
  });

  it('sets the flag on top-level questions and on children however a view nests them', () => {
    const svc = Object.create(TestsService.prototype) as any;
    const map = new Map([
      ['top', true],
      ['adminChild', false],
      ['learnerChild', false],
      ['associated', true],
      ['grandchild', false],
    ]);
    const question: any = {
      questionId: 'top',
      childQuestion: [{ questionId: 'adminChild' }],
      options: [
        {
          questionOptionId: 'o1',
          childQuestion: [{ questionId: 'learnerChild', options: [{ childQuestion: [{ questionId: 'grandchild' }] }] }],
          AssociatedQuestion: [{ questionId: 'associated' }],
        },
      ],
    };

    svc.applySyncToDevrevFlags(question, map);

    expect(question.syncToDevrev).toBe(true);
    expect(question.childQuestion[0].syncToDevrev).toBe(false);
    expect(question.options[0].childQuestion[0].syncToDevrev).toBe(false);
    expect(question.options[0].childQuestion[0].options[0].childQuestion[0].syncToDevrev).toBe(false);
    expect(question.options[0].AssociatedQuestion[0].syncToDevrev).toBe(true);
    // Options themselves are not questions.
    expect(question.options[0].syncToDevrev).toBeUndefined();
  });
});
