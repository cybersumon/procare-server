# ProCare v1.0 — Release Tracker

**Phase 17A · Master Audit, Competitor Gap Analysis & Incremental Implementation**
Last updated: 2026-12-26

> This document is the single source of truth for release readiness. It is updated after
> every implementation work package. Status values are strictly:
> `verified` · `unverified` · `partial` · `missing` · `blocked` · `planned`.

---

## 1. Release objectives

| # | Objective | Target | Status |
|---|---|---|---|
| 1 | Programming Hero Assignment 10 — all 50 marks | 2026-12-28 | in progress |
| 2 | CodeCanyon submission-ready commercial package | 2026-12-28 | planned |
| 3 | Techwave commercial product release | 2026-12-28 | planned |

Assignment correctness and security take precedence over optional new features.

---

## 2. Repository state (audited 2026-12-26)

| Repo | HEAD | Commits | Working tree |
|---|---|---|---|
| `procare-client` | `7dd3aa8` | 24 | clean |
| `procare-server` | `b62a395` | 40 | clean except untracked `assets/` |

**Commit requirement:** ≥20 client ✅ (24) · ≥12 server ✅ (40).

Phase 17D.2A created a local Git checkpoint in both repositories. No destructive Git
operations were performed. `procare-server/assets/DocImg/` is intentionally untracked
(unreferenced by application code).

---

## 3. Assignment requirement traceability matrix

Source: `Assignment-10.md` (official brief, `Assignment-10_CAT_0001`).

### 3.1 Mandatory requirements

| ID | Requirement | Status | Evidence |
|---|---|---|---|
| M1 | ≥20 client commits | verified | `git rev-list --count HEAD` = 23 |
| M2 | ≥12 server commits | verified | `git rev-list --count HEAD` = 39 |
| M3 | Client README (name, summary, live URL, test creds, setup, features) | verified | `procare-client/README.md` (Phase 17A) |
| M4 | Server README | verified | `procare-server/README.md` (Phase 17A) |
| M5 | Env security (DB URI, JWT, payment, AI keys in env) | verified | `.env.example` both repos; no secrets committed |
| M6 | Design standards (hierarchy, contrast, whitespace, typography, card heights) | verified | Phase 16B.4.3A visual QA |
| M7 | Zero lorem ipsum, no `alert()`/`confirm()`/`prompt()` | verified | React Toastify only; `ConfirmDialog` component |
| M8 | Live deployment, zero CORS/404/504, private route refresh | **unverified** | Vercel URLs not yet confirmed |

### 3.2 Layout & page structure

| ID | Requirement | Status | Evidence |
|---|---|---|---|
| L1 | Navbar: brand + healthcare icon | verified | `public-navbar.tsx` |
| L2 | Navbar links: Home, Find Specialists, Clinics & Departments, How It Works, AI Health Assistant | verified | `public-navbar.tsx` — 6 links incl. How It Works + AI Health Assistant (Phase 17A) |
| L3 | Navbar unauthenticated: Login + Register | verified | `public-navbar.tsx` |
| L4 | Navbar authenticated: avatar, name, role badge, dropdown (Dashboard, Appointments, Profile, Logout) | verified | `public-navbar.tsx` — initials avatar, name, role badge, dropdown with 4 items (Phase 17A) |
| L5 | Footer: logo, health disclaimer, copyright, quick links, social links with modern X logo | verified | `public-footer.tsx` — X / Facebook / LinkedIn inline SVG (Phase 17A) |
| L6 | Auth: Better Auth + JWT + role middleware | verified | `auth.ts`, `auth.middleware.ts`, `role.middleware.ts` |
| L7 | Roles: Admin, Operator, User | verified | `role.middleware.ts` |
| L8 | Registration: name, email, password, role selection, profile image URL | verified | `(auth)/register/page.tsx` |
| L9 | Login: email/password + Google OAuth | verified | `(auth)/login/page.tsx`, Better Auth Google provider |
| L10 | Password validation: ≥6 chars, upper + lower | verified | `register/page.tsx` |
| L11 | Hero: animated banner + search by specialty/city | verified | `(public)/page.tsx`, `homepage-search.tsx` |
| L12 | Dynamic Section 1: featured verified doctors from MongoDB | verified | `featured-specialists.tsx` |
| L13 | Dynamic Section 2: browse by department/specialty | verified | `specialty-grid.tsx` |
| L14 | Extra Section 1: How It Works (4 steps) | verified | `JOURNEY_STEPS` in `(public)/page.tsx` |
| L15 | Extra Section 2: trust metrics + testimonial slider | verified | `homepage-statistics.tsx`, `homepage-testimonials.tsx` |
| L16 | All Doctors page: search, department, pricing filters, booking links | verified | `(public)/doctors/page.tsx` |
| L17 | **About Us page** (vision, mission, advisory team, partner centers, clinical standards) | verified | `(public)/about/page.tsx` (Phase 17A) |
| L18 | **Contact page** (form, hotlines, emergency, map, ticket submission) | verified | `(public)/contact/page.tsx` — form → `POST /api/contact/tickets`, returns `PRC-SUP-*` reference (Phase 17A) |
| L19 | My Profile: personal info, bio, phone, avatar via ImgBB | verified | `dashboard/profile/page.tsx`, `avatar.ts` |

### 3.3 Role-based dashboards

| ID | Requirement | Status | Evidence |
|---|---|---|---|
| D1 | Patient: My Appointments with status badges | verified | `dashboard/appointments/page.tsx` |
| D2 | Patient: Payment history + receipt download | verified | `dashboard/payments/page.tsx`, `receipts.ts` |
| D3 | Patient: Cancel pending appointment | verified | `appointments/page.tsx` + `appointment.routes.ts` |
| D4 | Operator: manage schedule & slots (collision prevention, session-injected doctor) | verified | `operator/schedule/page.tsx`, `slots.ts` |
| D5 | Operator: patient queue, history, attendance, progress, prescriptions, notes | verified | `operator/appointments/*`, `consultations.ts` |
| D6 | Operator: analytics & earnings (MongoDB aggregation) | verified | `operator/analytics/page.tsx`, `analytics.ts` |
| D7 | Admin: doctor verification & management | verified | `admin/doctors/verification/page.tsx`, `doctor-verification.ts` |
| D8 | Admin: global overview analytics | verified | `admin/page.tsx`, `admin/analytics/page.tsx` |
| D9 | Admin: transaction audit | verified | `admin/payments/page.tsx` |

### 3.4 Payment, AI, technical challenges

| ID | Requirement | Status | Evidence |
|---|---|---|---|
| P1 | SSLCommerz sandbox flow + `/success` `/fail` `/cancel` | verified | `payment.routes.ts`, `(public)/payment/*` |
| P2 | DB record: tranId, booking ref, status, timestamp | verified | `payments.ts` |
| A1 | AI Health Assistant chat + department suggestion + specialist cards + disclaimer | verified | `ai.routes.ts`, `ai-triage.ts`, `dashboard/ai-assistant/page.tsx` |
| C1 | Challenge 1 — `GET /api/analytics/operator` with `$match`/`$group`/`$project` | verified | `analytics.ts` lines 22–63 |
| C2 | Challenge 2 — slot collision / double-booking prevention | verified | `appointments.ts`, `slots.ts` |
| C3 | Challenge 3 — JWT role middleware on `/api/appointments`, `/api/slots`, `/api/admin/*` | verified | `auth.middleware.ts`, `role.middleware.ts` |
| C4 | Challenge 4 — compound query + sort + `.skip()`/`.limit()` | verified | `doctor-verification.ts` lines 276–278 |

### 3.5 Optional (distinction)

| ID | Requirement | Status | Evidence |
|---|---|---|---|
| O1 | Theme toggle (dark/light, persistent) | **missing** | light theme only (deliberate, per Phase 16B.4.3A) |
| O2 | Downloadable PDF consultation invoice | verified | `receipts.ts` (pdfkit) |
| O3 | Saved specialists / wishlist | verified | `wishlist.ts`, `dashboard/saved-doctors/page.tsx` |

---

## 4. Existing feature inventory (beyond the brief)

| Area | Feature | Status |
|---|---|---|
| Storage | Multi-provider medical document storage (local / S3 / R2) | verified (mocked SDK tests) |
| Storage | Encrypted credentials (AES-256-GCM), SSRF validation | verified |
| Storage | Connection test (write/read/integrity/delete) | verified (unit) |
| Storage | Storage policy (max file / per-patient quota) | verified |
| Storage | Storage audit log | verified |
| Security | Malware scanning (ClamAV `zINSTREAM`) | **partial** — no live clamd instance verified |
| Security | Upload rate limiting, atomic quota | verified |
| Security | Document sharing + appointment-scoped consent | verified |
| Clinical | Structured prescriptions + printable records | verified |
| Clinical | Consultation meetings (Daily.co) | verified (unit) |
| Clinical | Patient medical profile (blood group, allergies, conditions) | verified |
| Finance | Invoices, commission snapshots, refunds, reconciliation | verified |
| Finance | Financial reports + CSV export | verified |
| Scheduling | Recurring availability, schedule exceptions, rescheduling | verified |
| Admin | Facilities, departments, operators, change requests | verified |
| Admin | Reviews & moderation, support tickets, audit logs, system health | verified |
| Admin | Homepage management, AI management, notifications | verified |
| Patient | Unified dashboard, notifications, support center | verified |
| Patient | Medical records page | verified |
| Platform | Demo seeder (isolated `procare_demo`), main seeder | verified |
| Platform | Password reset (SMTP), email | verified |

---

## 5. Competitor comparison (DocTime reference)

> Reference only. No code, branding, assets or visual design copied.

| Capability | DocTime | ProCare | Gap |
|---|---|---|---|
| Doctor search & filters | ✅ | ✅ | — |
| Online + in-person consultation | ✅ | ✅ | — |
| Verified doctor badges | ✅ | ✅ | — |
| Facility / diagnostic center directory | ✅ | ✅ | — |
| Appointment booking + payment | ✅ | ✅ | — |
| Patient health timeline | ✅ | partial | appointments/consultations/records exist; no unified timeline |
| Family / dependent profiles | ✅ | **missing** | — |
| Diagnostic test booking | ✅ | partial | facility directory only; no test catalog/booking |
| Reminder center | ✅ | partial | notifications exist; no reminder center UI |
| Prescription + medical records | ✅ | ✅ | — |
| AI symptom guidance | partial | ✅ | ProCare ahead |
| Multi-provider storage management | — | ✅ | ProCare ahead |
| White-label / branding settings | — | **missing** | — |
| Bangla localization | ✅ | **missing** | — |
| PWA install | ✅ | **missing** | — |

---

## 6. Missing feature backlog

### P0 — Assignment & release blockers

| ID | Item | Effort | Depends on | Acceptance criteria |
|---|---|---|---|---|
| P0-1 | Client `README.md` (name, summary, live URL, test creds, setup, features) | S | — | ✅ **done** — `procare-client/README.md` |
| P0-2 | Server `README.md` (setup, env, API overview, scripts) | S | — | ✅ **done** — `procare-server/README.md` |
| P0-3 | `/about` page (vision, mission, advisory team, partner centers, clinical standards) | M | — | ✅ **done** — verified in browser |
| P0-4 | `/contact` page (form → `POST /api/contact/tickets`, hotlines, emergency, map, ticket ref) | M | backend exists | ✅ **done** — end-to-end verified, returns `PRC-SUP-*` |
| P0-5 | Footer social links with modern X logo | S | — | ✅ **done** — X / Facebook / LinkedIn |
| P0-6 | Navbar links: How It Works, AI Health Assistant, About, Contact | S | P0-3, P0-4 | ✅ **done** — 6 links verified |
| P0-7 | Navbar authenticated state: avatar + name + role badge + dropdown | M | — | ✅ **done** — verified with real pointer + Escape |
| P0-8 | Live deployment verification (Vercel client + server, CORS, refresh) | M | — | **blocked** — requires deployment credentials |
| P0-9 | ClamAV live verification | M | clamd instance | **blocked** — no authorized clamd instance |
| P0-10 | SSLCommerz sandbox live verification | M | merchant creds | **blocked** — requires sandbox credentials |

### P1 — Competitive enhancements

| ID | Item | Effort | Status |
|---|---|---|---|
| P1-1 | Unified patient health timeline | L | **done** (Phase 17B) |
| P1-2 | Family / dependent profiles | L | planned |
| P1-3 | Smart reminder center | M | planned |
| P1-4 | Diagnostic test catalog + booking | L | planned |
| P1-5 | White-label branding settings | M | planned |
| P1-6 | Smart doctor discovery (fee/experience/availability filters) | M | **done** (Phase 17B) |

### P2 — Optional

| ID | Item | Status |
|---|---|---|
| P2-1 | Instant consultation queue | planned |
| P2-2 | Consultation waiting room | planned |
| P2-3 | PWA install support | planned |
| P2-4 | Bangla / English localization | planned |
| P2-5 | Healthcare subscriptions | planned |
| P2-6 | Pharmacy order management | planned |
| P2-7 | Corporate healthcare | planned |

---

## 7. Phase plan

| Phase | Scope | Status |
|---|---|---|
| 17A | Recovery audit, traceability, release inventory, P0 safe fixes | **complete** |
| 17B | Commercial integration & security blockers | **complete** |
| 17C | Premium UI & responsive improvements | **complete** |
| 17D | Patient & doctor workflow enhancements | **17D.2 complete** |
| 17E | Feasible commercial differentiators | planned |
| 17F | Release engineering, regression, documentation | planned |
| 18A | Assignment release preparation | planned |
| 18B | Commercial distribution preparation | planned |

---

## 8. Verification evidence log

| Date | Check | Client | Server |
|---|---|---|---|
| 2026-12-26 | `npm run typecheck` | exit 0 | exit 0 |
| 2026-12-26 | `npm run lint` | exit 0 (1 warning) | exit 0 |
| 2026-12-26 | `npm test` | 150 passed / 17 files | 397 passed |
| 2026-12-26 | `npm test` (Phase 17B) | 153 passed / 18 files | 398 passed |
| 2026-12-26 | `npm test` (Phase 17C) | 157 passed / 19 files | 400 passed |
| 2026-12-26 | `npm test` (Phase 17D.1) | 157 passed / 19 files | 413 passed |
| 2026-12-26 | `npm test` (Phase 17D.2) | 167 passed / 20 files | 424 passed |
| 2026-12-26 | `npm run build` | exit 0 | exit 0 |
| 2026-12-26 | `git diff --check` | exit 0 | exit 0 |

**Note (resolved in Phase 17B):** `tests/rate-limits.test.ts` → "health and SSLCommerz
callbacks remain outside the feature rate limits" previously followed a 303 redirect to
`CLIENT_URL` (localhost:3000), making the suite depend on the frontend dev server. Fixed by
sending `Accept: application/json` with `redirect: "manual"` and asserting the JSON 400
outcome. The suite now passes with the frontend stopped.

### Phase 17B verification

| Check | Result |
|---|---|
| Backend test isolation | 398/398 pass with frontend stopped |
| Doctor discovery filters | `?minExperience=10&availability=online` → 12 → 10 doctors (browser) |
| Availability stage exclusion | future `now` → 0, current `now` → 12 |
| Health timeline | 3/3 component tests (merge, filter, empty) |
| Booking mode display | slot buttons show Online/In-person; summary shows mode |
| Booking mode filter | hidden when a date has one mode only (correct) |
| Servers | backend 200, frontend 200 |

### Phase 17C verification

| Check | Result |
|---|---|
| Real availability in discovery | `nextAvailableAt` + `availableModes` from `schedules` (no invented data) |
| Doctor card | "Next available: Sun 27 Dec • 11:00 AM" + Online/In-person chips |
| Doctor profile | formatted BST dates, mode filter, mode in booking panel |
| Booking mode filter | 4/4 isolated tests with mixed-mode same-date fixture |
| Slot extraction | 2 new tests: booked/blocked/held/past/malformed excluded; both modes kept |
| Health timeline | month grouping, per-filter counts, chevron affordance |
| Timeline (real patient) | 1 real appointment `PRC-A157C71C`; tabs All1/Appointments1; filter clicks verified |
| Patient isolation | foreign appointment/document → 404; own → 200 |
| Responsive | 24/24 page×viewport checks, 0 horizontal overflow |
| Accessibility | 0 unnamed buttons/links; Tab order verified |
| Dashboards | doctor, operator, admin all render, no overflow |

### Phase 17D.1 verification

| Check | Result |
|---|---|
| Synthetic 17C accounts | 4 suspended (`accountStatus: suspended`, `tokenVersion: 1`), 5 sessions revoked, sign-in → 401 |
| Cookie relay | stopped (port 5199 closed); `.cookies.json` removed; credential scripts deleted |
| Verification artifacts | `.verification/` lives outside both Git repos |
| SMTP reporting | startup now prints configured/not-configured status without secrets |
| Two-patient isolation | new test: A↔B appointment access denied; cancel owner-only |
| Instant consultation | 9 new tests; live flow: create 201, duplicate 409, queue 1, accept 200, double-accept 409, cancel 200 |
| Instant UI | doctor card "Available Now" only for accepting doctors (2 of 12); modal opens with real click |
| Doctor panel | Instant Consultation widget renders with Accepting badge + incoming requests |
| Waiting room | readiness endpoint + UI; "Waiting for the doctor" verified on confirmed online appointment |
| Reminders | 2 new tests; duplicate-safe via eventKey; no email/SMS claimed |
| Exit codes | captured directly (no `tail` pipeline): typecheck 0, lint 0, test 0, build 0 |

### Phase 17D.2 verification

| Check | Result |
|---|---|
| Instant → appointment linkage | accept creates pending appointment with server-controlled fee + 10-min hold; 2 new tests |
| Instant frontend tests | 10 new tests (button visibility, dialog form/validation/pending/not-accepting, waiting room 4 states) |
| Diagnostic catalog | 9 new tests: categories, pricing, home collection, transitions, schemas, serializers, auth |
| Diagnostic booking flow | live: 201, duplicate 409, client price 400, home-no-address 400, home charge applied (500+150=650), cancel 200 |
| Diagnostic discovery UI | facilities page tab; 4 cards, home collection chip, Book test button; 1440 + 390 no overflow |
| Booking modal | opens with real click; date, time, collection mode, total, confirm present |
| Operator management | facility-scoped services + bookings tab; add/toggle/status actions |
| Patient bookings | panel on existing medical-records page (no new page/nav) |
| Cleanup | 7 synthetic accounts suspended, sessions revoked, synthetic services/bookings removed; demo data intact (12 doctors, 33 appointments) |
| Exit codes | typecheck 0, lint 0, test 0, build 0, diff-check 0 (both repos) |

### Phase 17A browser verification (standalone Chrome, production build)

| Check | Result |
|---|---|
| `/about` desktop 1440 | h1 present, 5 h2, no overflow, all 5 sections present |
| `/about` mobile 390 | no overflow |
| `/contact` desktop 1440 | form, hotline, emergency, map present, no overflow |
| `/contact` mobile 390 | no overflow |
| Contact form validation | 4 inline `role="alert"` errors on empty submit |
| Contact form submit | created a support ticket with a `PRC-SUP-*` reference (real backend) |
| Footer social links | X, Facebook, LinkedIn with aria-labels |
| Navbar links | 6 links incl. How It Works + AI Health Assistant |
| Navbar auth dropdown | opens with 4 items; Escape closes |

---

## 9. Remaining blockers

1. **Live deployment** — Vercel URLs and CORS configuration not verified (needs deployment access).
2. **ClamAV** — no authorized running clamd instance; production fail-closed path is unit-tested only.
3. **SSLCommerz sandbox** — no merchant credentials available for live sandbox verification.
   **Refund API** — `developer.sslcommerz.com` returned 403 Forbidden, so the refund endpoint
   could not be verified against official documentation. `REFUND_PROVIDER_VERIFICATION_AVAILABLE`
   stays `false` in `src/lib/refunds.ts`; refunds remain manual/provider-processed rather than
   guessing an unverified endpoint.
4. **AWS S3 / Cloudflare R2** — no authorized test credentials; SDK command construction is unit-tested with mocks only.
5. **Assignment rubric** — the official marking rubric was not found in the workspace; `Assignment-10.md` is the brief. Requirements are derived from it. If a separate rubric exists, it must be supplied before final submission.
