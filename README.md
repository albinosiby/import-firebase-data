# Firebase Data Importer

A NestJS web application serving a static webpage to inspect, extract, and download full data from any third-party Firebase project using its **service account JSON object** — directly into your browser's **Downloads** folder without persisting credentials or exported data on the server.

## Supported Services

| Service | Key | What Is Exported |
| --- | --- | --- |
| **Cloud Firestore** | `firestore` | All root collections, documents, nested subcollections (including phantom parent docs), and serialized `Timestamp`, `GeoPoint`, `DocumentReference`, and binary values. |
| **Realtime Database** | `rtdb` | Full JSON database tree. Auto-detects instances via the Firebase Management API or standard `.firebaseio.com` / regional `.firebasedatabase.app` URLs. |
| **Firebase Storage** | `storage` | All bucket objects (preserving folder structure) plus a `<bucket>_manifest.json` containing file metadata (`contentType`, `md5Hash`, `crc32c`, `size`, custom `metadata`, timestamps). |
| **Firebase Authentication** | `auth` | All users (paginated), including `uid`, email/phone, verification & disabled status, `providerData`, `customClaims`, `passwordHash`, `passwordSalt`, and `multiFactor` info. |
| **All** | `all` | Exports all four services into a single ZIP archive with an `export_manifest.json` summary. |

## Getting Started

### Prerequisites
- Node.js 20+ (tested on Node.js 24) and npm

### Install & Run

```bash
npm install
npm run start
```

Open **http://localhost:3000** in your browser.

#### Changing the Port
If port `3000` is already in use, pass `PORT`:

```bash
PORT=4000 npm run start
```

You can also change the default fallback port in `src/main.ts`.

### NPM Scripts

- `npm run start` — Start the NestJS server
- `npm run start:dev` — Start in watch mode (auto-reloads on source changes)
- `npm run build` — Compile TypeScript to `dist/`
- `npm run start:prod` — Run the compiled production build (`node dist/main`)
- `npm test` — Run Jest unit tests
- `npm run test:watch` — Run Jest in watch mode

## Using the Web UI

1. **Provide the Service Account JSON**: Drop or browse for a `serviceAccount.json` file, or paste the JSON object directly into the editor. The UI validates required fields (`type: "service_account"`, `project_id`, `private_key`, `client_email`) and displays the detected project ID.
2. **Choose Data to Import**: Select any combination of **Cloud Firestore**, **Realtime Database**, **Firebase Storage**, and **Authentication** (or click **Select All**).
3. **Optional Overrides** (shown dynamically for the selected services):
   - **Firestore Database ID**: Leave blank (or enter `default`) for `(default)`, or specify a named Firestore database ID.
   - **Realtime Database URL**: Leave blank to auto-detect, or paste your RTDB URL (supports multiple comma-separated URLs).
   - **Storage Bucket Link or Name**: Leave blank to auto-detect, or paste a bucket name, `gs://<bucket>`, `storage.googleapis.com/<bucket>`, `firebasestorage.googleapis.com/v0/b/<bucket>/...`, or Firebase Console storage URL.
   - **Always bundle output as a ZIP archive**: Check to force a `.zip` download even for single-JSON exports.
4. Click **Import & Download** to download the exported `.json` or `.zip` file to your **Downloads** folder.

## Download Output Format

- **Single JSON downloads** (when **Always bundle as a ZIP** is unchecked):
  - **Cloud Firestore** only → `firebase-<project_id>-firestore.json`
  - **Realtime Database** only (single instance) → `firebase-<project_id>-rtdb.json`
  - **Authentication** only → `firebase-<project_id>-auth-users.json`
- **ZIP archive downloads** (`firebase-<project_id>-export.zip` — used for **Firebase Storage**, multiple selected services, multiple RTDB instances, or when ZIP bundling is checked):

```text
firebase-<project_id>-export.zip
├── export_manifest.json
├── firestore/
│   └── database.json
├── rtdb/
│   └── database.json            # or <host>.json when multiple RTDB instances exist
├── auth/
│   └── users.json
└── storage/
    ├── <bucket>/
    │   └── ...                  # all bucket files preserving folder paths
    └── <bucket>_manifest.json
```

## API Endpoints

The NestJS backend exposes JSON & streaming endpoints under `/api` (up to 5 MB JSON request bodies):

- **`GET /api/health`** — Health check (`{"status": "ok"}`).
- **`POST /api/inspect`** — Validates `{ "serviceAccount": ... }` and returns `{ "valid": true, "projectId": "...", "clientEmail": "..." }` without returning `private_key`.
- **`POST /api/import`** — Streams the `.json` or `.zip` export attachment directly in the HTTP response.

  **Request body (`application/json`):**
  ```json
  {
    "serviceAccount": { "type": "service_account", "project_id": "...", "private_key": "...", "client_email": "..." },
    "services": ["firestore", "rtdb", "storage", "auth"],
    "firestoreDatabaseId": "(default)",
    "databaseUrl": "https://my-project-default-rtdb.firebaseio.com",
    "storageBucket": "gs://my-project.firebasestorage.app",
    "alwaysZip": false
  }
  ```
  - `serviceAccount` accepts either a JSON object or a JSON string.
  - `services` accepts an array, a single service name, `"all"`, or a comma-separated string (e.g. `"firestore,auth"`).

  **Example `curl` usage:**
  ```bash
  curl -X POST http://localhost:3000/api/import \
    -H "Content-Type: application/json" \
    -d "{\"serviceAccount\": $(cat path/to/serviceAccount.json), \"services\": [\"all\"]}" \
    -o firebase-export.zip
  ```

## Security & Privacy

- Third-party service account credentials are held **only in memory** for the duration of the request.
- Each request initializes an isolated named `firebase-admin` app instance and deletes it in a `finally` block (`deleteApp`), even on failure.
- No service account keys or exported project files are written to server disk, and `private_key` is never included in manifests or API responses.
- Storage object paths are sanitized to block `..` path traversal.

## Project Structure

```text
├── public/
│   └── index.html                         # Static web UI served at /
├── src/
│   ├── main.ts                            # NestJS bootstrap (port & 5 MB JSON body limit)
│   ├── app.module.ts                      # ServeStaticModule + FirebaseImportController/Service wiring
│   └── firebase/
│       ├── firebase-import.controller.ts  # /api/health, /api/inspect, /api/import routes
│       ├── firebase-import.service.ts     # Validation, auto-discovery, export & ZIP streaming
│       └── firebase-import.service.spec.ts# Unit tests
├── nest-cli.json
├── package.json
├── tsconfig.json
└── tsconfig.build.json
```
