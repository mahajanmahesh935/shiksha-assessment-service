import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsOptional, IsEnum, IsBoolean, IsNumber, IsInt, IsUUID, IsArray, ValidateNested, IsObject, IsUrl, IsNotEmpty, Min, ArrayMaxSize, Matches, ArrayMinSize } from 'class-validator';
import { Type } from 'class-transformer';
import { QuestionType, QuestionLevel, QuestionStatus } from '../entities/question.entity';
import { GradingType } from '../../tests/entities/test.entity';

export class QuestionMediaDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUrl()
  image?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUrl()
  video?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUrl()
  audio?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUrl()
  document?: string;
}

export class RubricCriteriaDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  name: string;

  @ApiProperty()
  @IsNumber()
  maxScore: number;

  @ApiProperty()
  @IsString()
  description: string;
}

export class DropdownConfigDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  allowMultiple?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  placeholder?: string;
}

export class QuestionParamsDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  maxLength?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  minLength?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  allowAttachments?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  wordLimit?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  caseSensitive?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  allowPartialScoring?: boolean = false;

  @ApiPropertyOptional()
  @IsOptional()
  @ValidateNested()
  @Type(() => DropdownConfigDto)
  dropdownConfig?: DropdownConfigDto;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  rubric?: {
    criteria: RubricCriteriaDto[];
  };

  @ApiPropertyOptional({
    description:
      'For type `file` only: allowed file extensions without dot (e.g. pdf, jpg, png, mp4). Omit to allow all server-supported types.',
    example: ['pdf', 'mp4'],
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1, { message: 'allowedFileExtensions cannot be empty; omit the field to allow all supported types' })
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @Matches(/^[a-z0-9]{1,15}$/i, { each: true, message: 'Each extension must be alphanumeric (no dot), max 15 chars' })
  allowedFileExtensions?: string[];

  @ApiPropertyOptional({
    description: 'For type `file` only: maximum allowed file size in MB (minimum 1 MB, capped at server hard ceiling). Defaults to server-configured limit (ASSESSMENT_FILE_MAX_SIZE_MB) if omitted.',
    example: 50,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  maxFileSizeMb?: number;
}

export class CreateQuestionOptionDto {
  @ApiProperty({ 
    description: 'Option text content'
  })
  @IsNotEmpty()
  @IsString()
  text: string;

  @ApiPropertyOptional({ 
    description: 'Media URLs for the option',
    example: {
      image: "https://cdn.example.com/opt1.png",
      video: "https://cdn.example.com/opt2.mp4"
    }
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => QuestionMediaDto)
  media?: QuestionMediaDto;

  @ApiPropertyOptional({ 
    description: 'Text for matching (used in match questions)'
  })
  @IsOptional()
  @IsString()
  matchWith?: string;

  @ApiPropertyOptional({ 
    description: 'Media URLs for matching (used in match questions)',
    example: {
      image: "https://cdn.example.com/match1.png",
      video: "https://cdn.example.com/match2.mp4"
    }
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => QuestionMediaDto)
  matchWithMedia?: QuestionMediaDto;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  position?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isCorrect?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  marks?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  blankIndex?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  caseSensitive?: boolean;

  @ApiPropertyOptional({
    description: 'Whether this option has a child question',
    example: false
  })
  @IsOptional()
  @IsBoolean()
  hasChildQuestion?: boolean;

  @ApiPropertyOptional({
    description: 'Child question to be created when this option is selected',
    type: 'object'
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => Object)
  childQuestion?: any;
}

export class CreateQuestionDto {
  @ApiProperty({ 
    description: 'Question text content'
  })
  @IsNotEmpty()
  @IsString()
  text: string;

  @ApiPropertyOptional({ 
    description: 'Media URLs for the question',
    example: {
      image: "https://cdn.example.com/question.png",
      video: "https://cdn.example.com/question.mp4"
    }
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => QuestionMediaDto)
  media?: QuestionMediaDto;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  alias?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @ApiProperty({ enum: QuestionType })
  @IsEnum(QuestionType)
  type: QuestionType;

  @ApiPropertyOptional({ enum: QuestionLevel })
  @IsOptional()
  @IsEnum(QuestionLevel)
  level?: QuestionLevel;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  marks?: number;

  @ApiPropertyOptional({ enum: QuestionStatus })
  @IsOptional()
  @IsEnum(QuestionStatus)
  status?: QuestionStatus;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  idealTime?: number;

  @ApiPropertyOptional({ enum: GradingType })
  @IsOptional()
  @IsEnum(GradingType)
  gradingType?: GradingType;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  allowPartialScoring?: boolean = false;

  @ApiPropertyOptional()
  @IsOptional()
  @ValidateNested()
  @Type(() => QuestionParamsDto)
  params?: QuestionParamsDto;

  @ApiPropertyOptional({ 
    type: [CreateQuestionOptionDto],
    description: 'Question options. Required for MCQ, TRUE_FALSE, MULTIPLE_ANSWER, FILL_BLANK, MATCH, DROPDOWN. Optional for SUBJECTIVE and ESSAY (for reference correct answers - shown in answersheet but not used for auto-evaluation). Optional for RATING questions (recommended for labels and custom scoring per rating level).'
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateQuestionOptionDto)
  options?: CreateQuestionOptionDto[];

  @ApiPropertyOptional({
    description: 'ID of the test to add this question to (optional)',
    example: 'test-123e4567-e89b-12d3-a456-426614174000'
  })
  @IsOptional()
  @IsUUID()
  testId?: string;

  @ApiPropertyOptional({
    description: 'ID of the section within the test to add this question to (optional)',
    example: 'section-123e4567-e89b-12d3-a456-426614174000'
  })
  @IsOptional()
  @IsUUID()
  sectionId?: string;

  @ApiPropertyOptional({
    description: 'Whether this question is compulsory in the test (optional)',
    example: false,
    required: false
  })
  @IsOptional()
  @IsBoolean()
  isCompulsory?: boolean;

  @ApiPropertyOptional({
    description:
      'Sync answers to this question to DevRev (default true). Set on the test–question link, so it needs testId and ' +
      'sectionId. Only applies when the test itself has syncToDevrev = true.',
    example: true,
  })
  @IsOptional()
  @IsBoolean()
  syncToDevrev?: boolean;

  @ApiPropertyOptional({
    description: 'ID of the parent question (for conditional questions)',
    example: 'q-123e4567-e89b-12d3-a456-426614174000'
  })
  @IsOptional()
  @IsUUID()
  parentId?: string;

  @ApiPropertyOptional({
    description: 'ID of the option that triggers this conditional question',
    example: 'opt-123e4567-e89b-12d3-a456-426614174000'
  })
  @IsOptional()
  @IsUUID()
  optionId?: string;
} 