# CrowdCivic AI — Civic Issue Verification & Resolution

CrowdCivic AI is a prototype for reporting civic infrastructure problems, matching potentially duplicate complaints, routing issues to the responsible department, and evaluating evidence of a repair before closing a case.

## What the application implements

- **Citizen portal:** submit reports with images and location, view complaint progress, and contribute to existing reports.
- **Department and authority workflow:** assign complaints, acknowledge them, record progress, and submit repair evidence.
- **AI-assisted issue analysis:** Roboflow RF-DETR detection and Gemini-assisted interpretation, with department routing.
- **Four-dimensional duplicate detection:** geospatial distance, recency, image perceptual hashes, and text similarity.
- **Resolution verification engine (RVE):** geofence and timestamp checks gate AI evaluation of video evidence. Uncertain or rejected evidence can require manual review.
- **Administrative workflow:** authority account management, manual review, complaint status transitions, and audit records.

These are capabilities represented in the source, not claims of production readiness or measured model accuracy.

## Architecture

| Area | Implementation |
| --- | --- |
| UI | Next.js App Router, React, TypeScript, Tailwind CSS |
| APIs | Next.js route handlers in [app/api](app/api) |
| Identity and data | Firebase Auth, Firestore, Firebase Storage, Firebase Admin SDK |
| Issue analysis | Gemini, Roboflow RF-DETR, [image and text matching](lib/duplicates/index.ts) |
| Workflow | [Lifecycle guards and routing](lib/lifecycle/index.ts) |
| Resolution verification | [Geofence, timestamp and AI evidence gates](lib/rve/index.ts) |
| Access rules | [Firestore rules](firestore.rules), [Storage rules](storage.rules) |

Citizen, authority and admin interfaces are under [app](app). The dedicated modules in [lib](lib) keep matching and lifecycle logic separate from route handlers.

## Run locally

Use a supported Node.js LTS release (Node 22 or newer recommended), npm, and an **isolated test Firebase project**. Install FFmpeg on your PATH if you exercise video keyframe extraction.

```bash
git clone https://github.com/khushiDhariwal-CS/-CrowdCivic-AI-Verification-and-Resolution-System.git
cd ./-CrowdCivic-AI-Verification-and-Resolution-System
```

**Dependency note:** the checked-in `package-lock.json` is currently out of sync with `package.json` (including Firebase Admin, sharp and Vitest). A clean `npm ci` should not be assumed to work until the lockfile is reconciled. Review any dependency changes before committing them.

For an isolated development checkout, reconcile the lockfile and install:

```bash
npm install --package-lock-only --ignore-scripts
npm ci
```

Create a local `.env.local` using the variable names in [the environment template](.env.example) and your own test project settings. Supply your Firebase web configuration explicitly, including project and database IDs, so local testing does not accidentally use another project's defaults.

| Configuration | Purpose |
| --- | --- |
| `NEXT_PUBLIC_FIREBASE_*` | Firebase web app configuration for your test project; see template |
| `FIREBASE_SERVICE_ACCOUNT` | Server-side service account JSON when required by the Admin SDK |
| `GEMINI_API_KEY` | Server-side Gemini access |
| `ROBOFLOW_API_KEY`, `ROBOFLOW_MODEL_ID` | Server-side object detection configuration |
| `NEXT_PUBLIC_ENABLE_FIREBASE_STORAGE` | Storage feature configuration used by the app |
| `RVE_GEOFENCE_MAX_METERS`, `RVE_TIMESTAMP_TOLERANCE_SECONDS` | Evidence validation thresholds |
| `DUPLICATE_RADIUS_METERS`, `DUPLICATE_THRESHOLD`, `DUPLICATE_RECENCY_HOURS` | Duplicate matching thresholds |

Never commit service account JSON, API secrets, or real citizen evidence. For local-only access, start the Next.js server on loopback:

```bash
npm exec -- next dev -H 127.0.0.1 -p 3000
```

Open http://localhost:3000. The repository also provides `npm run dev`, which binds to all interfaces, plus `npm run lint`, `npm run build` and `npm run start`.

## Tests

[tests/research-paper.test.ts](tests/research-paper.test.ts) contains 15 scenarios covering geofence enforcement, timestamp replay checks, model output validation, duplicate detection, lifecycle authorization and upload failure handling. The suite supplies simulated model outputs and mocked storage for applicable tests.

Once dependencies and isolated configuration are ready:

```bash
npm exec --offline -- vitest run tests/research-paper.test.ts
npm run lint
npm run build
```

The suite and commands are documented from the repository source; a clean install and test run have not yet been independently verified.

## Deployment and responsibility

Before a real deployment, reconcile the lockfile, run the test and build steps, review role enforcement and all API routes, verify Firebase rules against the intended project in an isolated environment, and check server-side credentials and AI-service quotas. Use synthetic records during testing. Civic AI predictions are decision support, not proof that a complaint is valid or a repair has been completed.
