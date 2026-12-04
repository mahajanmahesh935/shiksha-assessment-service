import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { ApiProperty } from '@nestjs/swagger';
import { Test } from './test.entity';
import { TestSection } from './test-section.entity';

@Entity('testQuestions')
export class TestQuestion {
  @ApiProperty()
  @PrimaryGeneratedColumn('uuid')
  testQuestionId: string;

  @ApiProperty()
  @Column({ type: 'uuid' })
  tenantId: string;

  @ApiProperty()
  @Column({ type: 'uuid' })
  organisationId: string;

  @ApiProperty()
  @Column({ type: 'uuid' })
  testId: string;

  @ApiProperty()
  @Column({ type: 'uuid' })
  questionId: string;

  @ApiProperty()
  @Column({ type: 'integer', default: 0 })
  ordering: number;

  @ApiProperty({ required: false })
  @Column({ type: 'uuid', nullable: true })
  sectionId: string;

  @ApiProperty({ required: false })
  @Column({ type: 'uuid', nullable: true })
  ruleId: string;

  @ApiProperty()
  @Column({ type: 'boolean', default: false })
  isCompulsory: boolean;

  @ApiProperty()
  @Column({ type: 'boolean', default: false })
  isConditional: boolean;

  @ApiProperty({
    description:
      'Sync answers to this question to DevRev. Only applies when the test itself has syncToDevrev = true.',
    default: true,
  })
  @Column({ type: 'boolean', default: true })
  syncToDevrev: boolean;

  /**
   * The question's original position in the test, frozen the first time the
   * test syncs to DevRev (it is part of the DevRev key Q{n}). Never changed
   * afterwards; copied when the test is cloned. Not set through the API.
   */
  @ApiProperty({ required: false, nullable: true })
  @Column({ type: 'integer', nullable: true })
  devrevQuestionNumber: number | null;

  // Relations
  @ManyToOne(() => Test, test => test.questions)
  @JoinColumn({ name: 'testId' })
  test: Test;

  @ManyToOne(() => TestSection, section => section.questions)
  @JoinColumn({ name: 'sectionId' })
  section: TestSection;

  @ManyToOne('Question')
  @JoinColumn({ name: 'questionId' })
  question: any;
} 