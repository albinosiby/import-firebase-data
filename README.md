# Firebase Full Data Importer

A NestJS web application serving a static webpage to import and download full data from a third-party Firebase project using its **service account JSON object**, letting you choose between:

- **Cloud Firestore (`firestore`)** — collections, documents & nested subcollections
- **Firebase Realtime Database (`rtdb`)**
- **Firebase Storage (`storage`)**
- **Firebase Authentication (`auth`)**
- **All (`all`)**

## Install & Run

```bash
npm install
npm run start
```

Open **http://localhost:3000** in your browser:
1. Drop/upload a `serviceAccount.json` file or paste the JSON object directly.
2. Choose **Realtime Database**, **Firebase Storage**, **Authentication**, or **Select All**.
3. Click **Import & Download** — the exported `.json` or `.zip` downloads directly into your browser's **Downloads** folder without saving credentials or exported data on the server.

### Other Scripts

- `npm run start:dev` — Run NestJS in watch mode
- `npm run build` — Build production bundle to `dist/`
- `npm run start:prod` — Run production build (`node dist/main`)
- `npm test` — Run Jest unit tests
