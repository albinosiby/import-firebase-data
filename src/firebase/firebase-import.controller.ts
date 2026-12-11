import { Body, Controller, Get, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import {
  FirebaseImportService,
  ImportRequestOptions,
} from './firebase-import.service';

@Controller('api')
export class FirebaseImportController {
  constructor(private readonly firebaseImportService: FirebaseImportService) {}

  @Get('health')
  health() {
    return { status: 'ok' };
  }

  @Post('inspect')
  inspectServiceAccount(@Body() body: { serviceAccount?: unknown }) {
    const parsed = this.firebaseImportService.parseAndValidateServiceAccount(
      body?.serviceAccount,
    );
    return {
      valid: true,
      projectId: parsed.projectId,
      clientEmail: parsed.clientEmail,
    };
  }

  @Post('import')
  async importAndDownload(
    @Body() body: ImportRequestOptions,
    @Res() res: Response,
  ): Promise<void> {
    await this.firebaseImportService.streamExportToResponse(body, res);
  }
}
