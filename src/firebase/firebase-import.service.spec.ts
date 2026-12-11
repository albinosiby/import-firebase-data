import { BadRequestException } from '@nestjs/common';
import { PassThrough } from 'node:stream';
import type { Response } from 'express';
import * as appModule from 'firebase-admin/app';
import * as authModule from 'firebase-admin/auth';
import * as dbModule from 'firebase-admin/database';
import * as firestoreModule from 'firebase-admin/firestore';
import * as storageModule from 'firebase-admin/storage';
import { FirebaseImportService } from './firebase-import.service';

const SAMPLE_SA = {
  type: 'service_account',
  project_id: 'third-party-demo',
  private_key_id: 'key-123',
  private_key: '-----BEGIN PRIVATE KEY-----\nMOCK\n-----END PRIVATE KEY-----\n',
  client_email: 'firebase-adminsdk@third-party-demo.iam.gserviceaccount.com',
  token_uri: 'https://oauth2.googleapis.com/token',
};

function createMockResponse() {
  const headers: Record<string, string> = {};
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  let sentBody: unknown;

  stream.on('data', (chunk: Buffer) => chunks.push(chunk));

  const res = Object.assign(stream, {
    setHeader: jest.fn((name: string, value: string) => {
      headers[name.toLowerCase()] = value;
    }),
    send: jest.fn((body: unknown) => {
      sentBody = body;
      stream.end();
    }),
  });

  return {
    res: res as unknown as Response,
    headers,
    getSentBody: () => sentBody,
    getBuffer: () => Buffer.concat(chunks),
  };
}

describe('FirebaseImportService', () => {
  let service: FirebaseImportService;

  beforeEach(() => {
    service = new FirebaseImportService();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('parseAndValidateServiceAccount', () => {
    it('accepts a valid object and JSON string', () => {
      const fromObj = service.parseAndValidateServiceAccount(SAMPLE_SA);
      expect(fromObj.projectId).toBe('third-party-demo');
      expect(fromObj.clientEmail).toBe(SAMPLE_SA.client_email);

      const fromStr = service.parseAndValidateServiceAccount(JSON.stringify(SAMPLE_SA));
      expect(fromStr.projectId).toBe('third-party-demo');
    });

    it('rejects invalid type or missing fields', () => {
      expect(() =>
        service.parseAndValidateServiceAccount({ ...SAMPLE_SA, type: 'user' }),
      ).toThrow(BadRequestException);

      const { private_key: _omitted, ...missingKey } = SAMPLE_SA;
      expect(() => service.parseAndValidateServiceAccount(missingKey)).toThrow(
        BadRequestException,
      );
    });
  });

  describe('normalizeServices', () => {
    it('normalizes single, comma-separated, array, and all', () => {
      expect(service.normalizeServices('firestore')).toEqual(['firestore']);
      expect(service.normalizeServices('rtdb')).toEqual(['rtdb']);
      expect(service.normalizeServices('auth, storage, auth')).toEqual(['auth', 'storage']);
      expect(service.normalizeServices('all')).toEqual(['firestore', 'rtdb', 'storage', 'auth']);
    });

    it('throws on unknown service', () => {
      expect(() => service.normalizeServices('unknown-svc')).toThrow(BadRequestException);
    });
  });

  describe('sanitizeBlobPath', () => {
    it('allows nested relative paths and blocks traversal', () => {
      expect(service.sanitizeBlobPath('/avatars/2026/a.png')).toBe('avatars/2026/a.png');
      expect(() => service.sanitizeBlobPath('../../etc/passwd')).toThrow(BadRequestException);
    });
  });

  describe('parseDatabaseUrlInput and parseStorageBucketInput', () => {
    it('normalizes RTDB URLs with or without scheme and path', () => {
      expect(
        service.parseDatabaseUrlInput('https://campus-meet-17d22-default-rtdb.firebaseio.com/.json'),
      ).toBe('https://campus-meet-17d22-default-rtdb.firebaseio.com');
      expect(
        service.parseDatabaseUrlInput('campus-meet-17d22-default-rtdb.asia-southeast1.firebasedatabase.app/'),
      ).toBe('https://campus-meet-17d22-default-rtdb.asia-southeast1.firebasedatabase.app');
    });

    it('extracts bucket name from plain, gs://, GCS, Firebase Storage, and Console URLs', () => {
      expect(service.parseStorageBucketInput('campus-meet-17d22.firebasestorage.app')).toBe(
        'campus-meet-17d22.firebasestorage.app',
      );
      expect(service.parseStorageBucketInput('gs://campus-meet-17d22.appspot.com/folder')).toBe(
        'campus-meet-17d22.appspot.com',
      );
      expect(
        service.parseStorageBucketInput(
          'https://firebasestorage.googleapis.com/v0/b/campus-meet-17d22.firebasestorage.app/o',
        ),
      ).toBe('campus-meet-17d22.firebasestorage.app');
      expect(
        service.parseStorageBucketInput(
          'https://console.firebase.google.com/project/campus-meet-17d22/storage/campus-meet-17d22.appspot.com/files',
        ),
      ).toBe('campus-meet-17d22.appspot.com');
      expect(
        service.parseStorageBucketInput('https://storage.googleapis.com/campus-meet-17d22.appspot.com/path'),
      ).toBe('campus-meet-17d22.appspot.com');
    });
  });

  describe('streamExportToResponse', () => {
    it('downloads JSON directly for single auth service', async () => {
      const fakeApp = { name: 'mock-app' } as unknown as appModule.App;
      jest.spyOn(appModule, 'cert').mockReturnValue({} as appModule.Credential);
      jest.spyOn(appModule, 'initializeApp').mockReturnValue(fakeApp);
      const deleteSpy = jest.spyOn(appModule, 'deleteApp').mockResolvedValue(undefined);

      jest.spyOn(authModule, 'getAuth').mockReturnValue({
        listUsers: jest.fn().mockResolvedValue({
          users: [
            {
              uid: 'u1',
              email: 'alice@example.com',
              emailVerified: true,
              disabled: false,
              providerData: [{ uid: 'alice@example.com', providerId: 'password' }],
              metadata: { creationTime: '2026-01-01T00:00:00Z' },
              passwordHash: 'hash1',
              passwordSalt: 'salt1',
            },
          ],
          pageToken: undefined,
        }),
      } as unknown as authModule.Auth);

      const mockRes = createMockResponse();
      await service.streamExportToResponse(
        { serviceAccount: SAMPLE_SA, services: ['auth'] },
        mockRes.res,
      );

      expect(deleteSpy).toHaveBeenCalledWith(fakeApp);
      expect(mockRes.headers['content-type']).toContain('application/json');
      expect(mockRes.headers['content-disposition']).toContain(
        'firebase-third-party-demo-auth-users.json',
      );
      const parsed = JSON.parse(String(mockRes.getSentBody()));
      expect(parsed.userCount).toBe(1);
      expect(parsed.users[0].uid).toBe('u1');
      expect(parsed.users[0].passwordHash).toBe('hash1');
    });

    it('streams a ZIP archive for all services and cleans up app', async () => {
      const fakeApp = { name: 'mock-app' } as unknown as appModule.App;
      jest.spyOn(appModule, 'cert').mockReturnValue({} as appModule.Credential);
      jest.spyOn(appModule, 'initializeApp').mockReturnValue(fakeApp);
      const deleteSpy = jest.spyOn(appModule, 'deleteApp').mockResolvedValue(undefined);

      jest.spyOn(dbModule, 'getDatabaseWithUrl').mockReturnValue({
        ref: jest.fn().mockReturnValue({
          once: jest.fn().mockResolvedValue({
            val: () => ({ users: { u1: { name: 'Alice' } } }),
          }),
        }),
      } as unknown as dbModule.Database);

      const mockOrderRef = { id: 'o1', listCollections: jest.fn().mockResolvedValue([]) };
      const mockOrdersCol = {
        id: 'orders',
        listDocuments: jest.fn().mockResolvedValue([mockOrderRef]),
      };
      const mockUserRef = {
        id: 'u1',
        listCollections: jest.fn().mockResolvedValue([mockOrdersCol]),
      };
      const mockUsersCol = {
        id: 'users',
        listDocuments: jest.fn().mockResolvedValue([mockUserRef]),
      };

      jest.spyOn(firestoreModule, 'getFirestore').mockReturnValue({
        listCollections: jest.fn().mockResolvedValue([mockUsersCol]),
        getAll: jest.fn().mockImplementation(async (...refs: Array<{ id: string }>) =>
          refs.map((r) =>
            r.id === 'u1'
              ? {
                  exists: true,
                  data: () => ({
                    name: 'Alice',
                    createdAt: { seconds: 1700000000, toDate: () => new Date('2026-01-01T00:00:00.000Z') },
                  }),
                }
              : {
                  exists: true,
                  data: () => ({ total: 42 }),
                },
          ),
        ),
      } as unknown as firestoreModule.Firestore);

      jest.spyOn(authModule, 'getAuth').mockReturnValue({
        listUsers: jest.fn().mockResolvedValue({
          users: [{ uid: 'u1', email: 'alice@example.com', emailVerified: true, disabled: false, providerData: [] }],
          pageToken: undefined,
        }),
      } as unknown as authModule.Auth);

      const fileStream = new PassThrough();
      fileStream.end(Buffer.from('hello storage'));

      const mockBucket = {
        getFiles: jest.fn().mockResolvedValue([
          [
            {
              name: 'docs/',
              metadata: { size: '0' },
            },
            {
              name: 'docs/hello.txt',
              metadata: { size: '13', contentType: 'text/plain' },
              createReadStream: () => fileStream,
            },
          ],
          undefined,
        ]),
      };

      jest.spyOn(storageModule, 'getStorage').mockReturnValue({
        bucket: jest.fn().mockReturnValue(mockBucket),
      } as unknown as storageModule.Storage);

      const mockRes = createMockResponse();
      await service.streamExportToResponse(
        {
          serviceAccount: SAMPLE_SA,
          services: 'all',
          databaseUrl: 'https://third-party-demo-default-rtdb.firebaseio.com',
          storageBucket: 'third-party-demo.firebasestorage.app',
        },
        mockRes.res,
      );

      expect(deleteSpy).toHaveBeenCalledWith(fakeApp);
      expect(mockRes.headers['content-type']).toBe('application/zip');
      expect(mockRes.headers['content-disposition']).toContain(
        'firebase-third-party-demo-export.zip',
      );
      const zipBuf = mockRes.getBuffer();
      // ZIP local file header magic bytes: PK\x03\x04
      expect(zipBuf.subarray(0, 2).toString()).toBe('PK');
      expect(zipBuf.includes(Buffer.from('export_manifest.json'))).toBe(true);
      expect(zipBuf.includes(Buffer.from('firestore/database.json'))).toBe(true);
      expect(zipBuf.includes(Buffer.from('rtdb/database.json'))).toBe(true);
      expect(zipBuf.includes(Buffer.from('auth/users.json'))).toBe(true);
      expect(zipBuf.includes(Buffer.from('storage/third-party-demo.firebasestorage.app/docs/hello.txt'))).toBe(true);
    });

    it('downloads JSON directly for single firestore service with nested subcollections', async () => {
      const fakeApp = { name: 'mock-app' } as unknown as appModule.App;
      jest.spyOn(appModule, 'cert').mockReturnValue({} as appModule.Credential);
      jest.spyOn(appModule, 'initializeApp').mockReturnValue(fakeApp);
      const deleteSpy = jest.spyOn(appModule, 'deleteApp').mockResolvedValue(undefined);

      const mockSubRef = { id: 'msg1', listCollections: jest.fn().mockResolvedValue([]) };
      const mockSubCol = { id: 'messages', listDocuments: jest.fn().mockResolvedValue([mockSubRef]) };
      const mockRoomRef = { id: 'room1', listCollections: jest.fn().mockResolvedValue([mockSubCol]) };
      const mockRoomsCol = { id: 'rooms', listDocuments: jest.fn().mockResolvedValue([mockRoomRef]) };

      jest.spyOn(firestoreModule, 'getFirestore').mockReturnValue({
        listCollections: jest.fn().mockResolvedValue([mockRoomsCol]),
        getAll: jest.fn().mockImplementation(async (...refs: Array<{ id: string }>) =>
          refs.map((r) =>
            r.id === 'room1'
              ? { exists: false, data: () => undefined }
              : { exists: true, data: () => ({ text: 'hi' }) },
          ),
        ),
      } as unknown as firestoreModule.Firestore);

      const mockRes = createMockResponse();
      await service.streamExportToResponse(
        { serviceAccount: SAMPLE_SA, services: ['firestore'], firestoreDatabaseId: 'default' },
        mockRes.res,
      );

      expect(firestoreModule.getFirestore).toHaveBeenCalledWith(fakeApp);
      expect(deleteSpy).toHaveBeenCalledWith(fakeApp);
      expect(mockRes.headers['content-type']).toContain('application/json');
      expect(mockRes.headers['content-disposition']).toContain(
        'firebase-third-party-demo-firestore.json',
      );
      const parsed = JSON.parse(String(mockRes.getSentBody()));
      expect(parsed.databaseId).toBe('(default)');
      expect(parsed.collectionCount).toBe(1);
      expect(parsed.documentCount).toBe(1);
      expect(parsed.collections.rooms.room1.__exists).toBe(false);
      expect(parsed.collections.rooms.room1.subcollections.messages.msg1.data).toEqual({
        text: 'hi',
      });
    });
  });
});
