# ProCare — Backend API (Server)

Express + TypeScript + MongoDB REST API for the ProCare healthcare and telemedicine platform.
Handles authentication, role-based authorization, doctor verification, scheduling, appointments,
consultations, prescriptions, payments, refunds, medical documents, AI triage, and analytics.

> **Assignment:** Programming Hero · Assignment-10_CAT_0001
> **Client repository:** `procare-client` *(link to be added before submission)*

---

## Tech stack

| Layer | Technology |
|---|---|
| Runtime | Node.js 20+ (developed on Node 24) |
| Framework | Express 5 |
| Language | TypeScript (strict, ESM) |
| Database | MongoDB Atlas (driver 7) |
| Auth | Better Auth (MongoDB adapter) + JWT plugin (JWKS-verified) |
| Validation | Zod |
| Payments | SSLCommerz Sandbox |
| AI | Gemini (server-side only) |
| Storage | Local filesystem / Amazon S3 / Cloudflare R2 (`@aws-sdk/client-s3`) |
| PDF | pdfkit |
| Email | Nodemailer |
| Tests | Node test runner (`tsx --test`) |

---

## Local setup

### 1. Install dependencies
```bash
npm install
```

### 2. Configure environment
Copy `.env.example` to `.env` and fill in the required values. Never commit `.env`.

**Required for a working local server:**
| Variable | Purpose |
|---|---|
| `PORT` | API port (default `5000`) |
| `MONGODB_URI` | MongoDB Atlas connection string |
| `MONGODB_DB_NAME` | Database name (e.g. `procare_db`) |
| `BETTER_AUTH_SECRET` | Better Auth signing secret |
| `BETTER_AUTH_URL` | Public API origin (e.g. `http://localhost:5000`) |
| `CLIENT_URL` | Frontend origin — CORS is locked to this value |

**Optional integrations** (features degrade safely when unset):
`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` (Google OAuth), `SSLCOMMERZ_*` (payments),
`GEMINI_API_KEY` (AI triage), `IMGBB_API_KEY` (avatars), `DAILY_API_KEY` (video meetings),
`SMTP_*` (password reset), `MEDICAL_STORAGE_*` / `MEDICAL_CONFIG_ENCRYPTION_KEY` (document
storage), `CLAMAV_*` (malware scanning).

### 3. Seed an admin account
```bash
npm run seed:admin
```
Requires `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NAME` in `.env`.

### 4. Run the development server
```bash
npm run dev
```
Health check: `GET http://localhost:5000/api/health`

### 5. Available scripts
| Script | Purpose |
|---|---|
| `npm run dev` | Start with hot reload (`tsx watch`) |
| `npm run build` | Compile TypeScript to `dist/` |
| `npm run start` | Run the compiled server |
| `npm run typecheck` | TypeScript check |
| `npm run lint` | ESLint |
| `npm test` | Full test suite |
| `npm run seed:admin` | Create the first admin account |
| `npm run seed:demo` | Preview the isolated demo seed |
| `npm run seed:main` | Preview the main database seed |

---

## API overview

All routes are prefixed with `/api`. Protected routes require a Better Auth JWT in the
`Authorization: Bearer <token>` header. Invalid or missing credentials return `401`;
insufficient permission returns `403`.

| Area | Base path | Notes |
|---|---|---|
| Auth | `/api/auth/*` | Better Auth (email/password, Google OAuth, session) |
| Health | `/api/health` | Liveness check |
| Doctors | `/api/doctors` | Public directory, search, filters, pagination |
| Facilities | `/api/facilities` | Public facility directory |
| Slots | `/api/slots` | Availability slots (JWT protected) |
| Appointments | `/api/appointments` | Booking, cancel, reschedule (JWT protected) |
| Consultations | `/api/consultations` | Clinical records, prescriptions, meetings |
| Payments | `/api/payments` | SSLCommerz initiation, callbacks, IPN |
| Financial | `/api/financial` | Invoices, refunds, commission, reports |
| Medical documents | `/api/medical-documents` | Private storage, sharing, admin storage config |
| AI triage | `/api/ai` | Department suggestion + verified specialist cards |
| Analytics | `/api/analytics` | Operator aggregation (`$match`/`$group`/`$project`) |
| Admin | `/api/admin/*` | Verification, users, facilities, moderation (admin only) |
| Operator | `/api/operator` | Facility-scoped operator workflows |
| Notifications | `/api/notifications` | In-app notifications |
| Wishlist | `/api/wishlist` | Saved specialists |
| Contact | `/api/contact` | Support tickets |
| Homepage | `/api/homepage` | Public homepage content |

---

## Security model

- **Authentication:** Better Auth owns email/password, Google OAuth, sessions, and identity.
- **Authorization:** JWT verified against trusted JWKS (issuer, audience, expiration, identity),
  then live role, account state, and resource ownership are checked per request.
- **Role middleware:** `requireAuth` → `requireRole(...)` on every protected route.
- **Payments:** SSLCommerz callbacks and IPN are validated server-side and made idempotent.
- **Medical documents:** Private storage, AES-256-GCM encrypted provider credentials,
  SSRF-validated endpoints, atomic quota enforcement, malware scanning, and audit logging.
- **Rate limiting:** MongoDB-backed distributed limits on auth, uploads, and contact forms.
- **CORS:** Origin-locked to `CLIENT_URL`.

---

## Testing

```bash
npm test
```
The suite uses the Node test runner with isolated in-memory MongoDB fixtures. It covers
authentication, authorization, booking collisions, payments, refunds, medical documents,
storage configuration, AI triage, analytics, and admin workflows.

---

## Deployment

Deploy to Vercel (or Render). Set all required environment variables, ensure `CLIENT_URL`
matches the deployed frontend origin, and set `API_PUBLIC_URL` to the deployed API origin so
payment callbacks resolve correctly.

---

## Demo data

See `DEMO_SEEDING.md` for the isolated demo database seeding procedure. All demo records are
synthetic and must remain inside the isolated demo database.
