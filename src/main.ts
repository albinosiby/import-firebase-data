import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { json } from 'express';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.use(json({ limit: '5mb' }));

  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
  console.log(`Firebase Data Importer running at http://localhost:${port}`);
}

void bootstrap();
