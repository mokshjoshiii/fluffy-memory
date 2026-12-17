<!-- v4 (SQLite build) document — for the Neon/Vercel build see DEPLOYMENT-VERCEL.md; most content still applies, storage details differ -->

# Porting to Next.js + Postgres (Neon/Supabase) + Prisma + Auth.js

The delivered build is a zero-dependency Node server because the environment
that produced it has no npm registry access, no Postgres server, and cannot
run `next build`. Every piece of security-relevant logic is real and tested —
it is just hosted in plain Node modules. This guide maps each module onto the
requested stack so a developer with a normal toolchain can port it in roughly
a day.

## Why the architecture ports cleanly

- **`server/api/*` route modules** are `(req, res, params)` handlers with
  validation → authorization → transaction → response. Each becomes one
  App Router Route Handler (`app/api/v1/.../route.ts`) with the same body.
- **`server/db.js` + `migrations/*.sql`** map 1:1 to a Prisma schema (below).
- **`server/ranking.js`** is pure business logic over SQL — port the functions
  to Prisma calls inside `prisma.$transaction`.
- **`server/rbac.js`, `validate.js`, `passwords.js`, `totp.js`, `audit.js`**
  are framework-agnostic; copy them (swap scrypt→Argon2id, validator→Zod).
- **`public/`** becomes mostly unchanged static assets + React components;
  the design system (`styles.css`) ports verbatim to Tailwind + a small
  `globals.css`, or keep it as modular CSS.

## Suggested layout

```
app/
  (public)/page.tsx, leaderboard/[gm]/page.tsx, player/[name]/page.tsx, …
  admin/(tabs)/page.tsx …      # server components + server actions
  api/v1/.../route.ts          # the public API (same contract)
  actions/*.ts                 # "use server" mutations with zod + RBAC
lib/
  db.ts                        # prisma client
  auth.ts                      # Auth.js config (credentials + TOTP callback)
  rbac.ts                      # port of server/rbac.js
  ranking.ts                   # port of server/ranking.js
  audit.ts                     # port of server/audit.js
  validate.ts                  # zod schemas
prisma/schema.prisma           # below
middleware.ts                  # Auth.js session + security headers + rate limit
```

## Prisma schema (adapted from migrations/001_init.sql)

```prisma
generator client { provider = "prisma-client-js" }
datasource db { provider = "postgresql"; url = env("DATABASE_URL") }

model Role {
  id        String   @id
  name      String
  level     Int
  color     String
  isSystem  Boolean  @default(true)
  perms     RolePermission[]
  users     UserRole[]
}
model Permission {
  id       String  @id
  label    String
  category String
  roles    RolePermission[]
  overrides UserPermissionOverride[]
}
model RolePermission {
  roleId String
  permId String
  role   Role       @relation(fields: [roleId], references: [id])
  perm   Permission @relation(fields: [permId], references: [id])
  @@id([roleId, permId])
}
model UserRole {
  userId String
  roleId String
  user   User @relation(fields: [userId], references: [id])
  role   Role @relation(fields: [roleId], references: [id])
  @@id([userId, roleId])
}
model User {
  id             String    @id
  username       String    @unique
  display        String
  passwordHash   String
  status         String    @default("active")
  suspendReason  String?
  totpSecret     String?
  totpEnabled    Boolean   @default(false)
  discordTag     String?
  email          String?
  linkedPlayerId String?   @unique
  mustChangePassword Boolean @default(false)
  prefs          Json      @default("{}")
  createdAt      DateTime  @default(now())
  lastLoginAt    DateTime?
  roles          UserRole[]
  overrides      UserPermissionOverride[]
  sessions       Session[]
  assignment     TesterAssignment?
}
model UserPermissionOverride {
  userId String
  permId String
  mode   String
  grantedBy String
  createdAt DateTime @default(now())
  user User       @relation(fields: [userId], references: [id])
  perm Permission @relation(fields: [permId], references: [id])
  @@id([userId, permId])
}
model Region { id String @id; name String; players Player[] }
model Tier {
  id String @id; label String; points Int; color String
  lvl Int; low Boolean @default(false); sortOrder Int
}
model Gamemode {
  id String @id; name String @unique; icon String; short String
  description String; rules Json; method String
  enabled Boolean @default(true); hidden Boolean @default(false)
  sortOrder Int; retestCooldownDays Int?
  criteria GamemodeCriterion[]
  tiers PlayerTier[]
}
model GamemodeCriterion {
  gamemodeId String; criterionId String; label String; weight Float @default(1)
  gamemode Gamemode @relation(fields: [gamemodeId], references: [id])
  @@id([gamemodeId, criterionId])
}
model Season { id String @id; name String; startAt DateTime; endAt DateTime; isCurrent Boolean @default(false) }
model Player {
  id String @id; name String @unique; regionId String; verified Boolean @default(false)
  verifiedAt DateTime?; discordTag String?; suspendedTesting Boolean @default(false)
  createdBy String?; createdAt DateTime @default(now())
  firstTestAt DateTime?; lastTestAt DateTime?
  region Region @relation(fields: [regionId], references: [id])
  tiers PlayerTier[]; history TierHistory[]; results TestResult[]
  requests TestRequest[]; achievements Achievement[]
}
model PlayerTier {
  id String @id
  playerId String; gamemodeId String; tierId String; peakTierId String; prevTierId String
  retired Boolean @default(false); retiredAt DateTime?
  testerUsername String?; seasonId String?; source String @default("test"); updatedAt DateTime
  player Player @relation(fields: [playerId], references: [id])
  @@unique([playerId, gamemodeId])
  @@index([gamemodeId, retired, tierId])
}
model TierHistory {
  id String @id; playerId String; gamemodeId String; fromTier String; toTier String
  changedAt DateTime; type String; seasonId String?; actorUsername String
  testResultId String?; pointsAfter Int @default(0)
  player Player @relation(fields: [playerId], references: [id])
  @@index([playerId, changedAt(sort: Desc)])
}
model TestRequest {
  id String @id; playerId String; playerName String; gamemodeId String; regionId String
  status String; requestedAt DateTime; claimedById String?; claimedAt DateTime?
  acceptedAt DateTime?; scheduledAt DateTime?; testingAt DateTime?; completedAt DateTime?
  cancelledAt DateTime?; cancelReason String?
  player Player @relation(fields: [playerId], references: [id])
  @@index([gamemodeId, status, requestedAt])
}
model TestResult {
  id String @id; playerId String; gamemodeId String; testerId String
  prevTierId String; recTierId String; finalTierId String?; overrideTierId String?
  suggestionTier String?; suggestionAvg Float?; deviationNote String?
  roundsPlayed Int @default(0); roundsWon Int @default(0); roundsLost Int @default(0)
  evidence String?; publicFeedback String @default(""); staffNotes String @default("")
  status String; rejectionReason String?; changeNote String?
  submittedAt DateTime?; reviewedById String?; reviewedAt DateTime?; publishedAt DateTime?
  requestId String?; createdAt DateTime @default(now())
  player Player @relation(fields: [playerId], references: [id])
  scores ResultScore[]
  @@index([status, submittedAt(sort: Desc)])
}
model ResultScore {
  resultId String; criterionId String; score Int
  result TestResult @relation(fields: [resultId], references: [id])
  @@id([resultId, criterionId])
}
model Announcement {
  id String @id; title String; body String; audience String; pinned Boolean @default(false)
  authorId String; createdAt DateTime @default(now()); updatedAt DateTime?
}
model Notification {
  id String @id; userId String; type String; title String; body String
  link String?; read Boolean @default(false); createdAt DateTime @default(now())
  @@index([userId, createdAt(sort: Desc)])
}
model AuditLog {
  id String @id; at DateTime; actorId String?; actorName String
  action String; target String; targetType String @default("record")
  beforeValue String?; afterValue String?; reason String?
  outcome String @default("success"); requestId String; ip String?
  @@index([at(sort: Desc)])
}
// Postgres-level append-only protection: revoke UPDATE/DELETE from the app role
// (see DATABASE.md note below).
model Session {
  id String @id            // sha256 of the cookie token
  userId String; createdAt DateTime; lastSeenAt DateTime; expiresAt DateTime
  revokedAt DateTime?; revokedReason String?; device String?; ip String?
  user User @relation(fields: [userId], references: [id])
  @@index([userId, expiresAt])
}
model ApiKey {
  id String @id; name String; tokenHash String @unique; prefix String
  scopes Json; status String @default("active"); createdById String
  createdAt DateTime @default(now()); lastUsedAt DateTime?; rotatedAt DateTime?; note String?
}
model RateLimit {
  key String; windowStart DateTime; count Int @default(0)
  @@id([key, windowStart])
}
model LoginThrottle {
  identity String @id; failCount Int @default(0); lockedUntil DateTime?; lastFailAt DateTime?
}
model Setting { key String @id; value Json }
model Achievement {
  playerId String; achievementId String; earnedAt DateTime?
  player Player @relation(fields: [playerId], references: [id])
  @@id([playerId, achievementId])
}
model TesterAssignment {
  id String @id; userId String @unique; maxTierId String
  requiresApproval Boolean @default(true); canEditPublished Boolean @default(false)
  canCreatePlayers Boolean @default(true); canViewNotes Boolean @default(false)
  maxAssigned Int @default(5)
  user User @relation(fields: [userId], references: [id])
}
model PasswordReset {
  tokenHash String @id; userId String; createdById String
  createdAt DateTime @default(now()); expiresAt DateTime; usedAt DateTime?
}
```

Append-only audit in Postgres: `REVOKE UPDATE, DELETE ON "AuditLog" FROM app_role;`
or a trigger equivalent to the SQLite one.

## Auth.js configuration

- **Credentials provider** with the login function ported from
  `server/auth.js` (scrypt→Argon2id verify, lockout, 2FA branch). Store
  `userId` in the JWT/session; sessions table optional if you keep database
  sessions.
- **TOTP:** Auth.js has no built-in TOTP for credentials login — port
  `server/totp.js` (RFC 6238, works as-is) into the credentials `authorize`
  callback and a `/api/auth/2fa` route for enrollment.
- **Cookies:** Auth.js defaults already set HttpOnly/SameSite; add
  `secure: true` in production.
- **CSRF:** Auth.js handles it for its own routes; for custom server actions,
  Next.js server actions include origin checks — keep the explicit
  `X-CSRF-Token` check for API route handlers.

## Vercel deployment steps (after the port)

1. `npx prisma migrate deploy` against Neon (`DATABASE_URL`).
2. Seed static domain data (tiers, regions, gamemodes, permissions) via a one
   time script — mark it idempotent.
3. Create the owner with a ported `create-owner` CLI run locally against Neon.
4. `vercel --prod`; set env: `DATABASE_URL`, `AUTH_SECRET`, `PUBLIC_BASE_URL`,
   `COOKIE_SECURE=1`.
5. Move avatar caching to Vercel Blob or a CDN route (the filesystem cache in
   `server/api/public.js` is the one part that must change on serverless).

## What NOT to change

- The **ranking semantics** (points table, tie-breaks, suggestion thresholds,
  movement, retirement, retest cooldowns) — they are the platform's contract,
  preserved here and covered by tests. Port them function-for-function.
- The **API response contract** (`{ ok, data, meta }`) — existing integrations
  (the API docs page, openapi.json) depend on it.
