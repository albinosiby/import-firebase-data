import { BadRequestException, Injectable } from '@nestjs/common';
import archiver from 'archiver';
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import {
  App,
  Credential,
  ServiceAccount,
  cert,
  deleteApp,
  initializeApp,
} from 'firebase-admin/app';
import { UserRecord, getAuth } from 'firebase-admin/auth';
import { getDatabaseWithUrl } from 'firebase-admin/database';
import {
  CollectionReference,
  Firestore,
  getFirestore,
} from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';

export type FirebaseServiceChoice = 'firestore' | 'rtdb' | 'storage' | 'auth';
export type FirebaseServiceInput = FirebaseServiceChoice | 'all';

const VALID_SERVICES: readonly FirebaseServiceChoice[] = [
  'firestore',
  'rtdb',
  'storage',
  'auth',
];

export interface ParsedServiceAccount {
  raw: Record<string, unknown>;
  projectId: string;
  clientEmail: string;
}

export interface ImportRequestOptions {
  serviceAccount: unknown;
  services: string | string[];
  databaseUrl?: string | string[];
  storageBucket?: string | string[];
  firestoreDatabaseId?: string;
  alwaysZip?: boolean;
}

interface FirestoreExportPayload {
  databaseId: string;
  projectId: string;
  exportedAt: string;
  collectionCount: number;
  documentCount: number;
  collections: Record<string, unknown>;
}

interface RtdbExportEntry {
  databaseUrl: string;
  archivePath: string;
  data: unknown;
  isEmpty: boolean;
  topLevelKeys: number | null;
}

interface StorageBucketExport {
  bucket: string;
  files: any[];
  manifestEntries: Record<string, unknown>[];
  fileCount: number;
  totalBytes: number;
}

@Injectable()
export class FirebaseImportService {
  parseAndValidateServiceAccount(input: unknown): ParsedServiceAccount {
    let obj: unknown = input;
    if (typeof input === 'string') {
      const trimmed = input.trim();
      if (!trimmed) {
        throw new BadRequestException('Service account JSON is empty.');
      }
      try {
        obj = JSON.parse(trimmed);
      } catch (err) {
        throw new BadRequestException(
          `Invalid JSON in service account: ${(err as Error).message}`,
        );
      }
    }

    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new BadRequestException(
        'Service account must be a JSON object.',
      );
    }

    const record = obj as Record<string, unknown>;
    if (record.type !== 'service_account') {
      throw new BadRequestException(
        'Invalid service account: "type" field must be "service_account".',
      );
    }

    const required = ['project_id', 'private_key', 'client_email'] as const;
    const missing = required.filter(
      (key) => typeof record[key] !== 'string' || !(record[key] as string).trim(),
    );
    if (missing.length > 0) {
      throw new BadRequestException(
        `Invalid service account: missing required field(s): ${missing.join(', ')}.`,
      );
    }

    return {
      raw: record,
      projectId: (record.project_id as string).trim(),
      clientEmail: (record.client_email as string).trim(),
    };
  }

  normalizeServices(services: string | string[]): FirebaseServiceChoice[] {
    const rawList = Array.isArray(services) ? services : [services];
    const tokens = rawList
      .flatMap((entry) => String(entry).split(','))
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean);

    if (tokens.length === 0) {
      throw new BadRequestException(
        'Select at least one service: firestore, rtdb, storage, auth, or all.',
      );
    }

    const ordered: FirebaseServiceChoice[] = [];
    for (const token of tokens) {
      if (token === 'all') {
        for (const svc of VALID_SERVICES) {
          if (!ordered.includes(svc)) ordered.push(svc);
        }
      } else if (VALID_SERVICES.includes(token as FirebaseServiceChoice)) {
        const svc = token as FirebaseServiceChoice;
        if (!ordered.includes(svc)) ordered.push(svc);
      } else {
        throw new BadRequestException(
          `Unknown service "${token}". Valid options: firestore, rtdb, storage, auth, all.`,
        );
      }
    }
    return ordered;
  }

  parseDatabaseUrlInput(raw: string): string {
    let cleaned = raw.trim();
    if (!cleaned) {
      throw new BadRequestException('Realtime Database URL cannot be empty.');
    }
    if (!/^https?:\/\//i.test(cleaned)) {
      cleaned = `https://${cleaned}`;
    }
    let parsed: URL;
    try {
      parsed = new URL(cleaned);
    } catch {
      throw new BadRequestException(`Invalid Realtime Database URL: "${raw}".`);
    }
    return `${parsed.protocol}//${parsed.host}`;
  }

  parseStorageBucketInput(raw: string): string {
    const cleaned = raw.trim();
    if (!cleaned) {
      throw new BadRequestException('Storage bucket link cannot be empty.');
    }

    if (cleaned.startsWith('gs://')) {
      const withoutScheme = cleaned.slice('gs://'.length).replace(/^\/+/, '');
      const bucket = withoutScheme.split('/')[0]?.trim();
      if (!bucket) {
        throw new BadRequestException(`Invalid gs:// Storage bucket link: "${raw}".`);
      }
      return bucket;
    }

    if (/^https?:\/\//i.test(cleaned)) {
      let parsed: URL;
      try {
        parsed = new URL(cleaned);
      } catch {
        throw new BadRequestException(`Invalid Storage bucket URL: "${raw}".`);
      }
      const parts = parsed.pathname.split('/').filter(Boolean);

      // https://firebasestorage.googleapis.com/v0/b/<bucket>/o...
      if (parsed.hostname === 'firebasestorage.googleapis.com') {
        const bIdx = parts.indexOf('b');
        if (bIdx !== -1 && parts[bIdx + 1]) {
          return parts[bIdx + 1];
        }
      }

      // https://console.firebase.google.com/project/<proj>/storage/<bucket>/files
      if (parsed.hostname === 'console.firebase.google.com') {
        const storageIdx = parts.indexOf('storage');
        if (storageIdx !== -1 && parts[storageIdx + 1]) {
          return parts[storageIdx + 1];
        }
      }

      // https://storage.googleapis.com/<bucket>/... or storage.cloud.google.com/<bucket>/...
      if (
        (parsed.hostname === 'storage.googleapis.com' ||
          parsed.hostname === 'storage.cloud.google.com') &&
        parts[0]
      ) {
        return parts[0];
      }

      // https://<bucket>.storage.googleapis.com
      if (parsed.hostname.endsWith('.storage.googleapis.com')) {
        return parsed.hostname.slice(0, -'.storage.googleapis.com'.length);
      }

      if (parts[0]) {
        return parts[0];
      }
      throw new BadRequestException(`Could not extract bucket name from URL: "${raw}".`);
    }

    return cleaned.replace(/^\/+|\/+$/g, '').split('/')[0];
  }

  async resolveRtdbUrls(
    credential: Credential,
    projectId: string,
    databaseUrl?: string | string[],
  ): Promise<string[]> {
    const explicit = this.normalizeStringList(databaseUrl).map((u) =>
      this.parseDatabaseUrlInput(u),
    );
    if (explicit.length > 0) {
      return explicit;
    }

    const tokenObj = await credential.getAccessToken();
    const accessToken = tokenObj.access_token;
    const headers = { Authorization: `Bearer ${accessToken}` };

    // 1. Try Firebase Management API (discovers regional & multi-instance RTDB URLs).
    try {
      const mgmtResp = await fetch(
        `https://firebase.googleapis.com/v1beta1/projects/${encodeURIComponent(projectId)}/realtimeDatabases`,
        { headers, signal: AbortSignal.timeout(10_000) },
      );
      if (mgmtResp.ok) {
        const body = (await mgmtResp.json()) as {
          instances?: Array<{ databaseUrl?: string }>;
        };
        const discovered = (body.instances ?? [])
          .map((inst) => inst.databaseUrl?.replace(/\/+$/, ''))
          .filter((u): u is string => Boolean(u));
        if (discovered.length > 0) {
          return discovered;
        }
      }
    } catch {
      // Fall through to standard endpoint probing.
    }

    // 2. Fallback: probe standard US and regional RTDB URLs.
    const candidates = [
      `https://${projectId}-default-rtdb.firebaseio.com`,
      `https://${projectId}.firebaseio.com`,
      `https://${projectId}-default-rtdb.europe-west1.firebasedatabase.app`,
      `https://${projectId}-default-rtdb.asia-southeast1.firebasedatabase.app`,
    ];
    for (const candidate of candidates) {
      try {
        const probeResp = await fetch(`${candidate}/.json?shallow=true`, {
          headers,
          signal: AbortSignal.timeout(10_000),
        });
        if (probeResp.ok) {
          return [candidate];
        }
      } catch {
        continue;
      }
    }

    throw new BadRequestException(
      `Could not auto-detect a Realtime Database URL for project "${projectId}". ` +
        `Please paste your Realtime Database URL (e.g. https://${projectId}-default-rtdb.firebaseio.com).`,
    );
  }

  async resolveStorageBuckets(
    app: App,
    projectId: string,
    storageBucket?: string | string[],
  ): Promise<string[]> {
    const explicit = this.normalizeStringList(storageBucket).map((b) =>
      this.parseStorageBucketInput(b),
    );
    if (explicit.length > 0) {
      return explicit;
    }

    const storageClient = getStorage(app).bucket(`${projectId}.appspot.com`).storage;

    // 1. Try listing all project buckets.
    try {
      const [buckets] = await storageClient.getBuckets();
      const names = buckets.map((b) => b.name).filter(Boolean);
      if (names.length > 0) {
        return names;
      }
    } catch {
      // Fall through to default bucket name probing.
    }

    // 2. Fallback: probe standard Firebase Storage bucket names.
    const candidates = [
      `${projectId}.firebasestorage.app`,
      `${projectId}.appspot.com`,
    ];
    const found: string[] = [];
    for (const candidate of candidates) {
      try {
        const bucket = getStorage(app).bucket(candidate);
        await bucket.getFiles({ maxResults: 1 });
        found.push(candidate);
      } catch {
        continue;
      }
    }

    if (found.length > 0) {
      return found;
    }

    throw new BadRequestException(
      `Could not auto-detect a Storage bucket for project "${projectId}". ` +
        'Provide a Storage Bucket name explicitly.',
    );
  }

  sanitizeBlobPath(blobName: string): string {
    const trimmed = blobName.replace(/^\/+/, '');
    if (!trimmed) {
      throw new BadRequestException('Encountered empty Storage object path.');
    }
    const parts = trimmed.split('/').filter((part) => part !== '' && part !== '.');
    if (parts.length === 0 || parts.some((part) => part === '..')) {
      throw new BadRequestException(`Unsafe Storage object path: "${blobName}".`);
    }
    return parts.join('/');
  }

  serializeUserRecord(user: UserRecord): Record<string, unknown> {
    return {
      uid: user.uid,
      email: user.email ?? null,
      emailVerified: Boolean(user.emailVerified),
      phoneNumber: user.phoneNumber ?? null,
      displayName: user.displayName ?? null,
      photoURL: user.photoURL ?? null,
      disabled: Boolean(user.disabled),
      tenantId: user.tenantId ?? null,
      customClaims: user.customClaims ?? null,
      tokensValidAfterTime: user.tokensValidAfterTime ?? null,
      passwordHash: user.passwordHash ?? null,
      passwordSalt: user.passwordSalt ?? null,
      metadata: user.metadata
        ? {
            creationTime: user.metadata.creationTime ?? null,
            lastSignInTime: user.metadata.lastSignInTime ?? null,
            lastRefreshTime: user.metadata.lastRefreshTime ?? null,
          }
        : null,
      providerData: (user.providerData ?? []).map((p) => ({
        uid: p.uid,
        displayName: p.displayName ?? null,
        email: p.email ?? null,
        phoneNumber: p.phoneNumber ?? null,
        photoURL: p.photoURL ?? null,
        providerId: p.providerId,
      })),
      multiFactor: user.multiFactor ? user.multiFactor.toJSON() : null,
    };
  }

  async streamExportToResponse(
    options: ImportRequestOptions,
    res: Response,
  ): Promise<void> {
    const parsedSa = this.parseAndValidateServiceAccount(options.serviceAccount);
    const services = this.normalizeServices(options.services);
    const safeProjectId = this.sanitizeFilenameSegment(parsedSa.projectId);

    const credential = cert(parsedSa.raw as ServiceAccount);
    const appName = `firebase-importer-${randomUUID()}`;
    const app = initializeApp({ credential }, appName);

    let firestoreExport: FirestoreExportPayload | null = null;
    let rtdbEntries: RtdbExportEntry[] = [];
    let authUsers: Record<string, unknown>[] | null = null;
    let storageBuckets: StorageBucketExport[] = [];

    try {
      if (services.includes('firestore')) {
        firestoreExport = await this.collectFirestore(
          app,
          parsedSa.projectId,
          options.firestoreDatabaseId,
        );
      }

      if (services.includes('rtdb')) {
        rtdbEntries = await this.collectRtdb(
          app,
          credential,
          parsedSa.projectId,
          options.databaseUrl,
        );
      }

      if (services.includes('auth')) {
        authUsers = await this.collectAuthUsers(app);
      }

      if (services.includes('storage')) {
        storageBuckets = await this.collectStorageBuckets(
          app,
          parsedSa.projectId,
          options.storageBucket,
        );
      }

      const alwaysZip = Boolean(options.alwaysZip);

      // Single JSON download when only Firestore, Auth, or single-instance RTDB is requested.
      if (
        !alwaysZip &&
        services.length === 1 &&
        services[0] === 'firestore' &&
        firestoreExport
      ) {
        const filename = `firebase-${safeProjectId}-firestore.json`;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(JSON.stringify(firestoreExport, null, 2) + '\n');
        return;
      }

      if (!alwaysZip && services.length === 1 && services[0] === 'auth' && authUsers) {
        const filename = `firebase-${safeProjectId}-auth-users.json`;
        const payload = {
          projectId: parsedSa.projectId,
          exportedAt: new Date().toISOString(),
          userCount: authUsers.length,
          users: authUsers,
        };
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(JSON.stringify(payload, null, 2) + '\n');
        return;
      }

      if (
        !alwaysZip &&
        services.length === 1 &&
        services[0] === 'rtdb' &&
        rtdbEntries.length === 1
      ) {
        const filename = `firebase-${safeProjectId}-rtdb.json`;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(JSON.stringify(rtdbEntries[0].data ?? null, null, 2) + '\n');
        return;
      }

      // Otherwise stream a ZIP archive directly to the browser Downloads folder.
      const zipFilename = `firebase-${safeProjectId}-export.zip`;
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${zipFilename}"`);

      await this.pipeZipExport(res, {
        projectId: parsedSa.projectId,
        clientEmail: parsedSa.clientEmail,
        services,
        firestoreExport,
        rtdbEntries,
        authUsers,
        storageBuckets,
      });
    } finally {
      await deleteApp(app).catch(() => undefined);
    }
  }

  serializeFirestoreValue(value: unknown): unknown {
    if (value === null || value === undefined) {
      return value;
    }
    if (value instanceof Date) {
      return value.toISOString();
    }
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
      return Buffer.from(value).toString('base64');
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.serializeFirestoreValue(item));
    }
    if (typeof value === 'object') {
      const obj = value as Record<string, unknown>;
      // Firestore Timestamp
      if (typeof obj.toDate === 'function' && typeof obj.seconds === 'number') {
        return (obj as { toDate: () => Date }).toDate().toISOString();
      }
      // Firestore DocumentReference
      if (
        typeof obj.path === 'string' &&
        typeof obj.id === 'string' &&
        typeof obj.firestore === 'object' &&
        obj.firestore !== null
      ) {
        return obj.path;
      }
      // Firestore GeoPoint
      if (
        typeof obj.latitude === 'number' &&
        typeof obj.longitude === 'number' &&
        obj.constructor?.name === 'GeoPoint'
      ) {
        return { latitude: obj.latitude, longitude: obj.longitude };
      }

      const serialized: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(obj)) {
        serialized[key] = this.serializeFirestoreValue(val);
      }
      return serialized;
    }
    return value;
  }

  private async collectFirestore(
    app: App,
    projectId: string,
    firestoreDatabaseId?: string,
  ): Promise<FirestoreExportPayload> {
    const rawDbId = firestoreDatabaseId?.trim() ?? '';
    const dbId = !rawDbId || rawDbId === 'default' ? '(default)' : rawDbId;
    const firestore =
      dbId === '(default)' ? getFirestore(app) : getFirestore(app, dbId);

    try {
      const rootCollections = await firestore.listCollections();
      const stats = { documentCount: 0 };
      const collections: Record<string, unknown> = {};

      for (const collectionRef of rootCollections) {
        collections[collectionRef.id] = await this.exportFirestoreCollection(
          firestore,
          collectionRef,
          stats,
        );
      }

      return {
        databaseId: dbId,
        projectId,
        exportedAt: new Date().toISOString(),
        collectionCount: rootCollections.length,
        documentCount: stats.documentCount,
        collections,
      };
    } catch (err) {
      const msg = (err as Error).message || String(err);
      throw new BadRequestException(
        `Firestore export failed for database "${dbId}" in project "${projectId}": ${msg}`,
      );
    }
  }

  private async exportFirestoreCollection(
    firestore: Firestore,
    collectionRef: CollectionReference,
    stats: { documentCount: number },
  ): Promise<Record<string, unknown>> {
    const docRefs = await collectionRef.listDocuments();
    const docsMap: Record<string, unknown> = {};

    const chunkSize = 300;
    for (let i = 0; i < docRefs.length; i += chunkSize) {
      const chunk = docRefs.slice(i, i + chunkSize);
      const snapshots = await firestore.getAll(...chunk);

      for (let j = 0; j < chunk.length; j += 1) {
        const docRef = chunk[j];
        const snap = snapshots[j];
        const subcollections = await docRef.listCollections();
        const subcollectionsMap: Record<string, unknown> = {};

        for (const subCol of subcollections) {
          subcollectionsMap[subCol.id] = await this.exportFirestoreCollection(
            firestore,
            subCol,
            stats,
          );
        }

        if (snap.exists) {
          stats.documentCount += 1;
        }

        const entry: Record<string, unknown> = {
          __exists: snap.exists,
          data: snap.exists ? this.serializeFirestoreValue(snap.data()) : null,
        };
        if (Object.keys(subcollectionsMap).length > 0) {
          entry.subcollections = subcollectionsMap;
        }
        docsMap[docRef.id] = entry;
      }
    }

    return docsMap;
  }

  private async collectRtdb(
    app: App,
    credential: Credential,
    projectId: string,
    databaseUrl?: string | string[],
  ): Promise<RtdbExportEntry[]> {
    const urls = await this.resolveRtdbUrls(credential, projectId, databaseUrl);
    const single = urls.length === 1;
    const entries: RtdbExportEntry[] = [];

    for (const url of urls) {
      const snapshot = await getDatabaseWithUrl(url, app).ref('/').once('value');
      const data: unknown = snapshot.val();
      const filename = single
        ? 'database.json'
        : `${this.sanitizeFilenameSegment(new URL(url).host)}.json`;
      const topLevelKeys =
        data && typeof data === 'object' && !Array.isArray(data)
          ? Object.keys(data as Record<string, unknown>).length
          : null;

      entries.push({
        databaseUrl: url,
        archivePath: `rtdb/${filename}`,
        data,
        isEmpty: data === null || data === undefined,
        topLevelKeys,
      });
    }
    return entries;
  }

  private async collectAuthUsers(app: App): Promise<Record<string, unknown>[]> {
    const auth = getAuth(app);
    const users: Record<string, unknown>[] = [];
    let nextPageToken: string | undefined;

    do {
      const result = await auth.listUsers(1000, nextPageToken);
      for (const user of result.users) {
        users.push(this.serializeUserRecord(user));
      }
      nextPageToken = result.pageToken;
    } while (nextPageToken);

    return users;
  }

  private async collectStorageBuckets(
    app: App,
    projectId: string,
    storageBucket?: string | string[],
  ): Promise<StorageBucketExport[]> {
    const bucketNames = await this.resolveStorageBuckets(app, projectId, storageBucket);
    const storage = getStorage(app);
    const exportsList: StorageBucketExport[] = [];

    for (const bucketName of bucketNames) {
      const bucket = storage.bucket(bucketName);
      const files: any[] = [];
      const manifestEntries: Record<string, unknown>[] = [];
      let totalBytes = 0;
      let pageToken: string | undefined;

      do {
        const [pageFiles, nextQuery] = await bucket.getFiles({
          autoPaginate: false,
          maxResults: 1000,
          pageToken,
        });
        for (const file of pageFiles) {
          const meta = file.metadata ?? {};
          const sizeNum = Number(meta.size ?? 0) || 0;
          manifestEntries.push({
            name: file.name,
            size: sizeNum,
            contentType: meta.contentType ?? null,
            md5Hash: meta.md5Hash ?? null,
            crc32c: meta.crc32c ?? null,
            etag: meta.etag ?? null,
            generation: meta.generation ?? null,
            timeCreated: meta.timeCreated ?? null,
            updated: meta.updated ?? null,
            metadata: meta.metadata ?? null,
          });

          if (file.name.endsWith('/') && sizeNum === 0) {
            continue;
          }
          files.push(file);
          totalBytes += sizeNum;
        }
        pageToken = (nextQuery as { pageToken?: string } | undefined)?.pageToken;
      } while (pageToken);

      exportsList.push({
        bucket: bucketName,
        files,
        manifestEntries,
        fileCount: files.length,
        totalBytes,
      });
    }

    return exportsList;
  }

  private async pipeZipExport(
    res: Response,
    payload: {
      projectId: string;
      clientEmail: string;
      services: FirebaseServiceChoice[];
      firestoreExport: FirestoreExportPayload | null;
      rtdbEntries: RtdbExportEntry[];
      authUsers: Record<string, unknown>[] | null;
      storageBuckets: StorageBucketExport[];
    },
  ): Promise<void> {
    const archive = archiver('zip', { zlib: { level: 6 } });

    const completion = new Promise<void>((resolve, reject) => {
      res.on('finish', () => resolve());
      res.on('close', () => {
        if (!res.writableEnded) {
          archive.abort();
        }
        resolve();
      });
      res.on('error', reject);
      archive.on('error', reject);
      archive.on('warning', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          reject(err);
        }
      });
    });

    archive.pipe(res);

    const resultsSummary: Record<string, unknown> = {};

    if (payload.services.includes('firestore') && payload.firestoreExport) {
      resultsSummary.firestore = {
        databaseId: payload.firestoreExport.databaseId,
        file: 'firestore/database.json',
        collectionCount: payload.firestoreExport.collectionCount,
        documentCount: payload.firestoreExport.documentCount,
      };
      archive.append(
        JSON.stringify(payload.firestoreExport, null, 2) + '\n',
        { name: 'firestore/database.json' },
      );
    }

    if (payload.services.includes('rtdb')) {
      resultsSummary.rtdb = {
        instances: payload.rtdbEntries.map((entry) => ({
          databaseUrl: entry.databaseUrl,
          file: entry.archivePath,
          isEmpty: entry.isEmpty,
          topLevelKeys: entry.topLevelKeys,
        })),
      };
      for (const entry of payload.rtdbEntries) {
        archive.append(JSON.stringify(entry.data ?? null, null, 2) + '\n', {
          name: entry.archivePath,
        });
      }
    }

    if (payload.services.includes('auth') && payload.authUsers) {
      resultsSummary.auth = {
        file: 'auth/users.json',
        userCount: payload.authUsers.length,
      };
      archive.append(
        JSON.stringify(
          {
            projectId: payload.projectId,
            userCount: payload.authUsers.length,
            users: payload.authUsers,
          },
          null,
          2,
        ) + '\n',
        { name: 'auth/users.json' },
      );
    }

    if (payload.services.includes('storage')) {
      const bucketSummaries: Record<string, unknown>[] = [];
      for (const bucketExport of payload.storageBuckets) {
        const safeBucket = this.sanitizeFilenameSegment(bucketExport.bucket);
        const manifestName = `storage/${safeBucket}_manifest.json`;

        archive.append(
          JSON.stringify(
            {
              bucket: bucketExport.bucket,
              fileCount: bucketExport.fileCount,
              totalBytes: bucketExport.totalBytes,
              blobs: bucketExport.manifestEntries,
            },
            null,
            2,
          ) + '\n',
          { name: manifestName },
        );

        for (const file of bucketExport.files) {
          const safeRelative = this.sanitizeBlobPath(file.name);
          archive.append(file.createReadStream(), {
            name: `storage/${safeBucket}/${safeRelative}`,
          });
        }

        bucketSummaries.push({
          bucket: bucketExport.bucket,
          directory: `storage/${safeBucket}/`,
          manifestFile: manifestName,
          fileCount: bucketExport.fileCount,
          totalBytes: bucketExport.totalBytes,
        });
      }
      resultsSummary.storage = { buckets: bucketSummaries };
    }

    const manifest = {
      projectId: payload.projectId,
      clientEmail: payload.clientEmail,
      exportedAt: new Date().toISOString(),
      services: payload.services,
      results: resultsSummary,
    };
    archive.append(JSON.stringify(manifest, null, 2) + '\n', {
      name: 'export_manifest.json',
    });

    await archive.finalize();
    await completion;
  }

  private normalizeStringList(value?: string | string[]): string[] {
    if (!value) return [];
    const list = Array.isArray(value) ? value : [value];
    return list
      .flatMap((item) => String(item).split(','))
      .map((item) => item.trim())
      .filter(Boolean);
  }

  private sanitizeFilenameSegment(value: string): string {
    return value.replace(/[^a-zA-Z0-9._-]/g, '_');
  }
}
