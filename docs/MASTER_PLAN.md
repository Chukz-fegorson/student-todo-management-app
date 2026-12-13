# StudyFlow Master Plan

**Version:** v3 consolidated build  
**Last updated:** 2026-12-13  
**Branch:** `v3` on GitHub  
**Status:** Admin Phase 1 and Phase 2 complete. Local backend, frontend and database are running; branch pushed to GitHub.

---

## 1. Product definition

StudyFlow is a role-based education operations platform for Nigerian schools. It connects students, parents, teachers, schools, state ministries and federal oversight in one system.

### Roles

| Role | Purpose |
|---|---|
| `student` | View tasks, submit work, track courses, fees and collaboration |
| `parent` | Link to a child, follow progress, fees and alerts |
| `school` | Assign and grade tasks, run courses, issue invoices, view analytics |
| `state` | State-level oversight and analytics |
| `federal` | Nationwide oversight and analytics |
| `admin` | Platform operator: key management, user management, audit |

### What is working today

- JWT auth, password reset, role-based registration
- Tasks, submissions, grading, notifications
- Courses and collaboration hub
- Fees: plans, invoices, payment submission and confirmation
- Marketplace and community feed
- School directory and registration
- Governance "intervention intelligence" panel (trends, alerts, intervention queue)
- Admin platform: signup keys, user/school management, audit log, CSV export
- PostgreSQL with 34+ tables, auto-bootstrapped
- One-click local startup via `Start-StudyFlow.cmd` / `npm run dev`

### What is missing or incomplete

- Modular backend architecture (`server/index.js` is a monolith)
- Real Paystack checkout, webhooks and reconciliation (additional option; manual confirmation stays)
- AI routes (`/ai/*`)
- Marketplace wallet
- Backend API tests
- Schema migrations framework
- Production hardening (rate limiting, helmet, input validation, 2FA plan)
- Responsive/PWA pass for remaining screens

---

## 2. Business model (assumptions to validate)

### Primary wedge

**School operations and fee collection** is the recommended launch wedge. It has the clearest revenue impact and the strongest fit with existing code.

### Customer segments

1. Private primary and secondary schools (200–1,500 students) with an owner who decides.
2. Tertiary institutions and tutorial centres.
3. State and federal agencies (later upsell).

### Revenue streams

| Stream | Model |
|---|---|
| School subscription | Per student per term/year, tiered |
| Payment processing fee | Markup on Paystack fee per school fee payment |
| Onboarding and training | One-off |
| Premium add-ons | AI summaries, SMS bundles, custom reports |
| Government/NGO contracts | Annual license or per-seat |

### Example economics

At ₦1,500–₦3,000 per student per year and 500 students, a school pays ₦750k–₦1.5M/year. 50 schools ≈ ₦40M–₦75M/year before payment fees. Validate with school owners.

### Competition

- Local school software: often desktop-first, weak parent UX
- Global LMS (Google Classroom, Moodle): strong on learning, weak on local fees
- Fee fintechs/bank portals: collect money, no academic context
- WhatsApp + Excel: the real incumbent

### Moat

Academics, fees, parents and governance analytics in one system, built for Nigerian payments and admin structure. This only becomes a moat with excellent mobile UX and reliable payments.

---

## 3. Deployment roadmap

### Level 0: Current local build (done)

- Portable Node, PostgreSQL and Git on one PC
- Code on GitHub branch `v3`
- Test-grade signup keys in `server/.env`
- Local ports: PostgreSQL 5432, backend 4000, frontend 5173

### Level 1: MVP pilot (3–5 schools)

**Goal:** prove schools will use it and pay.

**Scope:**
- Schools, teachers, students, parents
- Tasks, submission, grading
- Fee plans, invoices, Paystack checkout and webhooks
- Parent portal
- Email notifications, optional SMS
- Admin page Phase 1: DB-backed signup keys, user suspension, audit
- Hide/mark "coming soon": marketplace, community, wallet, advanced AI

**Engineering:**
1. Backend Phase 1: modularize `server/index.js` into domain route modules (auth, tasks, courses, meetings, fees, marketplace, notifications, analytics) with shared services/mappers; keep existing API contract unchanged
2. Production hardening: disable `AUTH_DEBUG_RESET`, password policy, rate limiting on mutations, bank-PII encryption decision, input validation layer
3. Backend API tests for auth, fees, tasks, parent linking, admin routes
4. Replace create-on-boot schema with migrations
5. ✅ Admin platform (see `ADMIN_PAGE_PLAN.md`)
6. Paystack integration: online checkout and webhooks as an **additional** payment option alongside existing manual confirmation
7. Responsive UI and PWA manifest

**Infrastructure:**
- Frontend: static hosting (Cloudflare Pages, Netlify, Vercel)
- Backend: one small container (Render, Railway, Fly.io)
- Database: managed PostgreSQL with daily backups
- Secrets in host secret manager
- Email: Resend/Postmark; SMS: Termii/Africa's Talking
- Sentry + UptimeRobot

**Monthly cost:** ~₦30k–₦90k ($20–$60).

**Exit gate:**
- 3+ schools running real terms
- 1+ school collecting real fees through the app
- No critical bugs for 2 weeks
- 5+ paying commitments or letters of intent

### Level 2: Production (10–50 schools)

**Goal:** reliable, secure, supportable.

**Engineering:**
- Modular backend
- CI/CD with GitHub Actions
- Dev/staging/production environments
- Tenancy hardening and automated isolation tests
- Refresh tokens, password policy, optional 2FA for school admins
- Background job queue
- Data export/delete for compliance
- Accessibility and low-bandwidth performance pass

**Infrastructure:**
- Managed PostgreSQL with PITR and tested restore drills
- Multi-instance backend behind load balancer
- CDN, Redis, region close to Nigeria
- Central logs, metrics, alerts
- Custom domain, TLS, SPF/DKIM/DMARC

**Compliance and business:**
- NDPA registration, privacy policy, terms, DPAs
- Consent flows for parents and minors
- Subscription billing
- Help centre, WhatsApp support, status page

**Monthly cost:** ~₦250k–₦700k ($170–$470).

**Exit gate:**
- 99.5%+ uptime for 2 months
- Backup restore tested
- Security review passed
- Positive gross margin per school
- Onboarding repeatable in < 1 week

### Level 3: Live at scale (100+ schools, government-ready)

**Goal:** scale, reliability, enterprise and government trust.

**Engineering:**
- Multi-tenant architecture review
- Read replicas, caching, data warehouse
- Event-driven notifications
- Finish or drop AI, wallet, marketplace
- Optimised PWA/native app with offline queueing
- Public API, webhooks, SSO

**Infrastructure:**
- Container orchestration
- Infrastructure as code
- Multi-AZ database, optional DR region
- WAF, DDoS protection, secrets rotation, vulnerability scanning

**Compliance and business:**
- Independent security audit / pen test
- ISO 27001 or SOC 2 roadmap
- SLAs, incident process, customer success team
- Enterprise and government tiers
- Partnerships with banks, telecoms, education boards

**Monthly cost:** ~₦2M+ ($1,300+), funded by revenue.

---

## 4. Current execution priorities

1. ✅ **Admin platform** (`docs/ADMIN_PAGE_PLAN.md`)
   - Phase 1 and Phase 2 complete: role, signup keys, user/school management, audit log, CSV export
2. ✅ **Backend Phase 1: modularize the monolith**
   - Split `server/index.js` into domain route modules (`server/routes/`) for auth, directory, courses, collaboration, notifications, tasks, analytics and system routes
   - Existing API contract unchanged; shared `services/` and `mappers/` layers can be introduced in a future refactor
3. ✅ **Paystack integration** — online checkout (`/fees/invoices/:id/checkout`), reconcile and webhook endpoints as an **additional** payment option; the existing manual payment confirmation flow stays
4. **Backend API tests and schema migrations**
   - ✅ API integration tests for auth, fees, tasks, parent linking and admin routes
   - Schema migrations framework (next)
5. **Pilot preparation** — hardening, responsive/PWA pass, documentation

---

## 5. Key contacts and references

- Project folder: `C:\Users\chuks.omedo\Documents\Default Project\StudyFlow`
- GitHub: https://github.com/Chukz-fegorson/student-todo-management-app/tree/v3
- Start app: double-click `StudyFlow` desktop shortcut or run `npm run dev`
- Local resources: `docs/LOCAL_RESOURCES.md`
- Consolidation history: `docs/CONSOLIDATION_PLAN.md`
- Push instructions: `docs/PUSH_INSTRUCTIONS.md`
- Admin page plan: `docs/ADMIN_PAGE_PLAN.md`
