import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ThrottlerModule } from '@nestjs/throttler';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { HealthModule } from './modules/health/health.module';
import { TestsModule } from './modules/tests/tests.module';
import { QuestionsModule } from './modules/questions/questions.module';
import { AttemptsModule } from './modules/attempts/attempts.module';
import { AuthModule } from './modules/auth/auth.module';
import { UploadModule } from './modules/upload/upload.module';
import { PluginModule } from './modules/plugins/plugin.module';
import { AiFeedbackModule } from './modules/ai-feedback/ai-feedback.module';
import { DevRevSyncModule } from './modules/devrev-sync/devrev-sync.module';
import { DatabaseConfig } from './config/database.config';
import { CloudStorageModule } from '@vinayak-patil/cloud-storage';
import { CacheModule } from './modules/cache/cache.module';
import { ConfigurationModule } from './modules/configuration/configuration.module';

@Module({
  imports: [
    // Configuration
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env.local', '.env'],
    }),
    
    // Database
    TypeOrmModule.forRootAsync({
      useClass: DatabaseConfig,
    }),
      
    // Rate limiting
    ThrottlerModule.forRoot([
      {
        ttl: 60000,
        limit: 100,
      },
    ]),
    
    // Event emitter for plugins
    EventEmitterModule.forRoot({
      global: true,
    }),

    // Enables @Cron decorators (used for DevRev token rotation)
    ScheduleModule.forRoot(),
    
    // Cloud Storage Module - conditionally imported
    ...(process.env.CLOUD_STORAGE_PROVIDER && process.env.CLOUD_STORAGE_PROVIDER.trim()
      ? [
          CloudStorageModule.register({
            provider: process.env.CLOUD_STORAGE_PROVIDER.trim() as 'aws' | 'azure' | 'gcp',
            region: process.env.CLOUD_STORAGE_REGION?.trim(),
            credentials: {
              accessKeyId: process.env.CLOUD_STORAGE_ACCESS_KEY_ID?.trim(),
              secretAccessKey: process.env.CLOUD_STORAGE_SECRET_ACCESS_KEY?.trim(),
            },
            bucket: process.env.CLOUD_STORAGE_BUCKET_NAME?.trim(),
          }),
        ]
      : []),
    CacheModule,
    ConfigurationModule,
    HealthModule,
    AuthModule,
    UploadModule,
    TestsModule,
    QuestionsModule,
    AttemptsModule,
    PluginModule,
    AiFeedbackModule,
    DevRevSyncModule,
  ],
})
export class AppModule {} 