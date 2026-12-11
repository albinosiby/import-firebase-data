import { Module } from '@nestjs/common';
import { ServeStaticModule } from '@nestjs/serve-static';
import { join } from 'node:path';
import { FirebaseImportController } from './firebase/firebase-import.controller';
import { FirebaseImportService } from './firebase/firebase-import.service';

@Module({
  imports: [
    ServeStaticModule.forRoot({
      rootPath: join(__dirname, '..', 'public'),
      exclude: ['/api/{*path}'],
    }),
  ],
  controllers: [FirebaseImportController],
  providers: [FirebaseImportService],
})
export class AppModule {}
