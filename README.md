# Blood Donor Finder

Blood Donor Finder is a Bengaluru-focused research and education prototype for shortlisting blood-donor records for hospital requests. A Node.js/Express service connects the C11 matching engine, a shared Neon PostgreSQL database, and a responsive HTML/CSS/JavaScript interface.

> **Safety status:** this repository uses synthetic demonstration data. It is not approved for clinical decisions, donor outreach, or storage of real donor or patient data.

## What the project demonstrates

- A C KD-tree for geographic radius search.
- A bounded binary max-heap for ranked candidates.
- Preliminary ABO/Rh red-cell compatibility and freshness filters.
- C request-priority calculation for severity, scarcity, and waiting time.
- A separate C console demonstration of a Red-Black Tree, Skip List, KD-tree, heap, hash table, and Dijkstra graph routing.
- An Express API, PostgreSQL persistence, audit events, request statistics, and a staff/donor demonstration UI.
- Opaque donor references in match responses; matching coordinates and donor names are not returned together.

The C engine only creates a technical shortlist. It does not establish donation eligibility, blood-component suitability, crossmatch compatibility, or authorization to contact a donor.

## Application flow

1. A synthetic donor profile updates its availability flag.
2. Hospital staff select one of the configured Bengaluru pilot hospitals, a blood group, and the required units.
3. The server supplies trusted hospital coordinates and current synthetic donor snapshots to the C executable through a tab-separated interface.
4. The C engine filters and ranks compatible, current, available records by distance and travel-time score.
5. Staff see opaque candidate references and must still follow an approved clinical verification and outreach process.

## Requirements

- Node.js 20.17.0 or newer
- npm
- A C11 GCC-compatible compiler on `PATH`
- OpenSSL development headers and `libcrypto` on Linux or macOS. Windows uses the system CNG library.
- Access to the team's Neon development database

On Windows, verify the active compiler before building:

```powershell
Get-Command gcc
gcc --version
```

The build scripts use `gcc` from `PATH`. If an older MinGW build reports a format error on `%llu`, use a current GCC toolchain. Set `$env:CC` to your compiler path in PowerShell if it differs from the `gcc` on `PATH`.

## Create the shared development database in Neon

1. Sign in to the Neon Console. Open your team's development project, or click **New Project**, enter a project name, choose a region, and click **Create project**. [Neon Console](https://console.neon.tech/)
2. Select the team's development branch from the project/branch menu at the top of the sidebar. Under **Postgres database**, open **Databases** and click **Add database**. Enter `blood_donor_finder_dev`, select the database owner role, and click **Create**. [Neon database setup](https://neon.com/docs/manage/databases)
3. Click **Connect** in the Console navigation. In **Connect to your branch**, select the same branch, its read-write compute, `blood_donor_finder_dev`, and the owner role. Keep **Connection pooling** enabled and copy the PostgreSQL connection string. Its hostname contains `-pooler`. [Neon connection details](https://neon.com/docs/connect/connect-from-any-app)
4. Share the connection string with teammates through your team's password manager or secret store. Each teammate uses the same branch and database in their local server configuration.

## Run locally in Windows PowerShell

From the repository directory, create your local environment file and open it in an editor.

```powershell
Copy-Item .env.example .env
notepad .env
```

Replace the placeholder value for `DATABASE_URL` with the full connection string from Neon inside the existing quotes, then save `.env`. The app and database commands load `.env` server-side and give PowerShell environment variables precedence. Git ignores `.env`, and the server verifies the PostgreSQL certificate and hostname even when the Console URL contains `sslmode=require`.

Run these commands from the repository directory.

```powershell
npm ci
npm run db:migrate
npm run build:c
npm run db:seed
npm start
```

The migration adds account and session tables alongside the existing donor and request data. The seed adds the repo's 20 synthetic donors by reference. Both commands can be rerun safely, and seeding preserves existing donor and account updates. Once one teammate has initialized the shared database, others can install dependencies, build C, and start their own local server.

Open [http://127.0.0.1:3000](http://127.0.0.1:3000) in your browser.

## Run the checks

```powershell
npm run check
npm test
```

For API integration checks, create a separate `blood_donor_finder_test` database using the same Neon Console database steps. Select the test database and its owner role in **Connect**, turn **Connection pooling** off, and copy the direct connection string into `TEST_DATABASE_URL` in your local `.env`. Run `npm test` again. The test runner creates and removes its own schema in that database and uses it to verify two server instances, concurrent matches, and persistence across an app restart. With `TEST_DATABASE_URL` empty, `npm test` runs the C and browser syntax checks.

## Login accounts

Use `/login/donor` to sign in or register as a donor. New donor accounts start unverified. Use `/login/organization` for Hospital and Blood Bank accounts. Hospitals keep their existing workspaces and request isolation. Blood Bank and Admin have separate sign-in-protected dashboards. Admin can use either login page.

To enable the synthetic accounts and credential tables, set `LOCAL_DEMO_MODE=1` in your ignored `.env`, build C, and run `npm run db:seed`. Start the app with a loopback host such as `127.0.0.1`. The seed preserves the `donor1`, `donor2`, `central.staff`, `south.staff`, and `east.staff` sign-ins and adds `bloodbank.demo` and `admin`. The default synthetic password is `BloodLinkDemo!2026`, and the local demo admin uses `admin`.

Set `DEMO_LOGIN_PASSWORD` before the initial demo seed if your existing demo uses an override. The credential tables show only known synthetic passwords that still match the saved hashes. An override never appears in the tables. Reseeding preserves existing passwords and restores missing seed accounts.

The C helper validates roles and uses salted PBKDF2-HMAC-SHA-256 with 600,000 iterations. PostgreSQL stores account records and hashed session tokens. HttpOnly SameSite cookies expire after eight hours, and sign-out revokes the session. [Password hashing guidance](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)

## Donor management

The donor dashboard shows profile details, donation history, interval eligibility and medical restrictions. Donors manage their own availability, contact information, password, and donation history. Hospitals and Blood Banks share the donor registry, where they can create or deactivate accounts, manage verification and restrictions, correct donation records, and propose profile edits. Donors can review and decide on those proposals. Each institution can edit its own profile.

The prototype uses Bengaluru calendar dates and the requested whole-blood donation intervals of 90 days for males and 120 days for females. Missing eligibility data is shown as undetermined. Verification and availability are separate from the interval and restriction checks. [National Standards for Blood Centres](https://clinicalestablishments.mohfw.gov.in/sites/default/files/2023-03/1491.pdf#page=97)

Migration `003` carries the legacy last-donation dates into the donation history. It preserves existing accounts and records. Existing donors with missing birth dates or gender can complete those fields through a profile proposal.

## Blood requests

Hospitals and Blood Banks can open **Requests** to create a general or targeted request, review recommendations, invite donors, and track contributed units. Institutions own the requests they create. Donors use **Request notifications** to review invitations, compatible general requests, and past responses.

Accepting records one completed donation in this academic demo. The server rechecks request capacity, compatibility and the donor's current eligibility before recording it. A request-linked donation date is protected from standalone corrections. Distance is shown when routing coordinates are available. The matcher applies preliminary red-cell ABO/Rh compatibility. [Blood safety and matching](https://www.hematology.org/Resources/Patients/Blood-Basics/Blood-Banking-and-Donation/Blood-Safety-and-Matching)

Migration `004` preserves legacy requests and their original shortlist status. A legacy shortlist contributes zero units. Legacy cancellations appear in Withdrawn requests.

## Blood Bank inventory and Hospital transfers

Blood Bank accounts have an **Inventory** workspace with eight blood groups, manual adjustments, and stock transaction history. **Hospital invitations** shows compatible stock and lets Banks contribute some or all of the invited units. Invitations reserve no stock. The transfer rechecks the current balance and the remaining invitation and request quantities.

Hospitals can invite Blood Banks and individual donors from the same pending request. The history identifies the source, actual blood group, quantity, and contribution date. Banks can add optional coordinates from Inventory for distance ranking. A donor's accepted donation to a Bank credits one unit of the donor's actual group. A Bank transfer consumes stock and creates a request contribution.

Migration `005` starts inventory with zero stock and preserves earlier requests and contributions. Earlier donations are retained without adding historical stock credits.


## Commands

| Command | Purpose |
| --- | --- |
| `npm run build:c` | Strictly compile the console demo, C matcher, and C authentication helper |
| `npm run check` | Check the Node.js source files for syntax errors |
| `npm run db:migrate` | Apply PostgreSQL migrations to `DATABASE_URL` |
| `npm run db:seed` | Insert missing synthetic fixtures and, in local demo mode, demo accounts |
| `npm test` | Rebuild and test C behavior and UI syntax, plus API integration when `TEST_DATABASE_URL` is set |
| `npm start` | Start the local service on `127.0.0.1:3000` |

Optional environment variables include `HOST`, `PORT`, `MATCHER_BINARY`, `CC`, `LOCAL_DEMO_MODE`, and `DEMO_LOGIN_PASSWORD`. Keep `HOST=127.0.0.1` for the local demonstration.

## Main API routes

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Service status |
| `GET` | `/api/hospitals` | Configured synthetic hospital locations |
| `GET` | `/api/donors` | Public synthetic donor directory fields |
| `PUT` | `/api/donors/:ref/availability` | Set synthetic availability to `0` or `1` |
| `POST` | `/api/requests` | Create an institution's general or targeted request |
| `GET` | `/api/requests` | List the institution's requests with fulfilment progress |
| `GET` | `/api/request-notifications` | Read the signed-in donor's requests and responses |
| `GET` | `/api/bank/inventory` | Read the signed-in Blood Bank's stock and transactions |
| `GET` | `/api/bank/notifications` | Read the signed-in Blood Bank's Hospital invitations |
| `GET` | `/api/match/:requestId` | Run the compiled C matcher |
| `GET` | `/api/stats` | Read the signed-in hospital's daily request and match counts |

## Production gap

Before any real pilot, the local adapter must be replaced or extended with hospital SSO/MFA, role and tenant authorization, an approved consent and donor-identity workflow, clinical eligibility checks, verified blood-centre data, a real routing provider, encrypted production storage, secrets management, notification controls, immutable audit retention, monitoring, backup and recovery, incident response, security testing, and hospital/legal approval under applicable Indian requirements. The static ETA fixtures and score weights in this repository are demonstration values only.

The root README is the single source of setup, workflow, safety, and deployment-gap guidance for this prototype.
