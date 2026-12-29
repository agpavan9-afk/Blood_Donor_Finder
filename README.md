# Blood Donor Finder

Blood Donor Finder is a Bengaluru-focused research and education prototype for shortlisting blood-donor records for hospital requests. A Node.js/Express service connects the C11 matching engine, a shared Neon PostgreSQL database, and a responsive HTML/CSS/JavaScript interface.

> **Safety status:** this repository uses synthetic demonstration data. It is not approved for clinical decisions, donor outreach, or storage of real donor or patient data.

## What the project demonstrates

- A C KD-tree for geographic radius search.
- A bounded binary max-heap for ranked candidates.
- Preliminary ABO/Rh red-cell compatibility and freshness filters.
- C request-priority calculation for severity, scarcity, and waiting time.
- A separate C console demonstration of a Red-Black Tree, Skip List, KD-tree, heap, hash table, and Dijkstra graph routing.
- Four portals for Donors, Hospitals, Blood Banks, and Admin, with PostgreSQL accounts, requests, stock and audit history.
- Leaflet maps for the institution directory and recommendations. Donor recommendation pins are rounded to neighborhood precision.

The C engine only creates a technical shortlist. It does not establish donation eligibility, blood-component suitability, crossmatch compatibility, or authorization to contact a donor.

## Frontend workspace

The shared vanilla HTML/CSS/JavaScript interface uses a white and crimson visual system across both login pages, donor registration, and all four portals. `service/workspace.css` contains the responsive design tokens and components; `service/presentation.js` handles accessible confirmation dialogs, mobile navigation and scrollable tables. No frontend framework or external font service is required.

On narrow screens, use **Open navigation** to access the same role-specific sections. The shared application-date picker stays at the top of every dashboard and is editable only in authorized local demo mode. Map legends distinguish Hospitals (+), Blood Banks (B) and Donors (D). Location editors identify unsaved changes; **Reset Location** restores the saved address and pin without writing to the database. Inventory cards show all eight blood groups, with the full stock ledger below. Request details separate requested, fulfilled and remaining units and contributions by source.

In local demo mode, expand **Local demonstration accounts** and select a username to fill the sign-in form. The password visibility control applies only to that form. All displayed credentials still come from the existing synthetic-account API. Destructive actions require confirmation; validation and authorization remain in C. The redesign requires no database migration, reseeding or new runtime dependency.

## Application flow

1. A Hospital or Blood Bank creates a blood request for a blood group and quantity.
2. C screens donor eligibility and compatibility. The matcher ranks candidates with coordinates. Hospitals can also invite Banks with compatible stock.
3. Donors or Banks contribute to the same request. PostgreSQL transactions update the contribution, request progress, and any related Bank stock together.
4. The Donor map shows active institutions and offers the current donor can accept. Admin can review accounts, requests, contributions, and ledgers.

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

Before running the two database commands on shared Neon, obtain the team's authorization, verify the development project, branch and database in **Connect**, and create a backup branch or take a verified backup of the target. Confirm that PowerShell does not override `.env` with a different `DATABASE_URL`.

Run these commands from the repository directory.

```powershell
npm.cmd ci
npm.cmd run build:c
$env:LOCAL_DEMO_MODE = '1'
cmd.exe /d /c 'npm.cmd run db:check && npm.cmd run db:migrate && npm.cmd run db:seed'
npm.cmd start
```

Migration 006 archives the identified legacy demo accounts and revokes their sessions while preserving requests, donations, and inventory history. Rerunning migrations and seeding is safe. An existing non-demo account that uses a requested seed username causes the seed transaction to stop, preserving that account.

Open [http://127.0.0.1:3000](http://127.0.0.1:3000) in your browser.

If a database command reports `ENOTFOUND`, Windows could not resolve the configured hostname. In Neon Console, choose the intended project, branch, database and role in **Connect**, then replace `DATABASE_URL` in the ignored `.env` with the current connection string. If PowerShell has an older process-level value, clear it with `Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue` so the script reads `.env`. Verify connectivity with the read-only `npm.cmd run db:check` before migrating. [Neon connection guide](https://neon.com/docs/connect/connect-from-any-app)

## Run the checks

```powershell
npm run check
npm test
```

Use a separate TLS-capable PostgreSQL database for integration checks. Set its direct connection string as `TEST_DATABASE_URL` and run `npm.cmd test`. For a private CA, set `NODE_EXTRA_CA_CERTS` to its certificate file before launching Node. The suite creates and removes test schemas and covers upgrades, all four roles, stock and request concurrency, and app restart persistence. With `TEST_DATABASE_URL` empty, the suite runs the C and browser syntax checks.

## Login accounts

Use `/login/donor` to sign in or register as a donor. New donor accounts start unverified. Use `/login/organization` for Hospital and Blood Bank accounts. Hospitals keep their existing workspaces and request isolation. Blood Bank and Admin have separate sign-in-protected dashboards. Admin can use either login page.

Set `LOCAL_DEMO_MODE=1` and use a loopback host to enable the demo accounts and credential tables. Each seeded account uses `Bengaluru-<username>-26!` as its initial demo password. The demo Admin uses `admin` / `admin` through either sign-in page.

| Role | Demo usernames |
| --- | --- |
| Hospital (3) | `stjohns`, `manipal`, `baptist` |
| Blood Bank (3) | `rotaryttk`, `redcross`, `sankalp` |
| Donor (15) | `aditya`, `ananya`, `rahul`, `sneha`, `karthik`, `nisha`, `arjun`, `meghana`, `vikram`, `priya`, `akash`, `kavya`, `rohan`, `divya`, `nikhil` |
| Admin (1) | `admin` |

The credential tables verify the known synthetic password against the stored hash and hide it after a password change. Reseeding skips existing stable demo identities, including renamed or deactivated accounts. The scoped seed uses validated donation and inventory operations to create simulated histories and opening stock. In-app notifications stay inside the application.

The C helper validates roles and uses salted PBKDF2-HMAC-SHA-256 with 600,000 iterations. PostgreSQL stores account records and hashed session tokens. HttpOnly SameSite cookies expire after eight hours, and sign-out revokes the session. [Password hashing guidance](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)

## Donor management

The donor dashboard shows profile details, donation history, interval eligibility and medical restrictions. Donors manage their own availability, contact information, password, and donation history. Hospitals and Blood Banks share the donor registry, where they can create or deactivate accounts, manage verification and restrictions, correct donation records, and propose profile edits. Donors can review and decide on those proposals. Each institution can edit its own profile.

Donors edit contact details, password, address, and pin in **Account Details**. **Donation History** counts the saved records. The Institution Map shows the donor pin for reference. In the registry, staff can propose a new address and pin through the same donor approval workflow. **Reset Location** reloads the last saved address and pin in the editor. Changes take effect only after saving or proposal approval.

The prototype uses Bengaluru calendar dates and the requested whole-blood donation intervals of 90 days for males and 120 days for females. Missing eligibility data is shown as undetermined. Verification and availability are separate from the interval and restriction checks. [National Standards for Blood Centres](https://clinicalestablishments.mohfw.gov.in/sites/default/files/2023-03/1491.pdf#page=97)

Migration `003` carries the legacy last-donation dates into the donation history. It preserves existing accounts and records. Existing donors with missing birth dates or gender can complete those fields through a profile proposal.

## Application date

Every dashboard displays the shared application date. In local demo mode, any signed-in account can choose a date or use **Reset to Today**. The setting persists in PostgreSQL. C resolves today's date in Asia/Kolkata and uses the effective date for age, eligibility, donations, requests, contributions, and inventory. Session expiry and audit timestamps use real time.

Donors keep a saved availability preference. Ineligible donors and donors with undetermined eligibility show as unavailable until they become eligible. Selecting an earlier date keeps newer records in history and blocks donations, request actions and stock movements that would conflict with them.

## Blood requests

Hospitals and Blood Banks can open **Requests** to choose a purpose and track collected units. Emergency and normal requests use a specific blood group and a finite quantity, and can invite individual donors. Only Hospitals with an emergency request can invite Blood Banks. Blood Donation Camps are general requests. They can collect a specific group or all groups, and can have a finite quantity or **No Limit**. A finite camp is fulfilled when it reaches its quantity. An unlimited camp stays active until closed or withdrawn. Donors use **Request notifications** to review invitations, compatible offers, and past responses.

Accepting records one completed donation in this academic demo. The server rechecks request capacity, compatibility and the donor's current eligibility before recording it. A request-linked donation date is protected from standalone corrections. Distance is shown when routing coordinates are available. The matcher applies preliminary red-cell ABO/Rh compatibility. [Blood safety and matching](https://www.hematology.org/Resources/Patients/Blood-Basics/Blood-Banking-and-Donation/Blood-Safety-and-Matching)

Migration `004` preserves legacy requests and their original shortlist status. A legacy shortlist contributes zero units. Legacy cancellations appear in Withdrawn requests.

Migration `007` adds the calendar, request purposes, and effective dates while keeping existing requests and contributions. It maps legacy urgent or emergency requests and requests with Bank invitations to Emergency Requirement. Other legacy requests map to Normal Requirement. No reseed is required for this migration.

Hospitals can browse all active Blood Banks and their eight-group stock as of the application date. Blood Banks can browse active Hospitals. Requests use the saved institution pin for recommendations. The Bank invitation inbox displays both the overall request progress and the Bank's own invitation progress.

## Blood Bank inventory and Hospital transfers

Blood Bank accounts have an **Inventory** workspace with eight blood groups, manual adjustments, and stock transaction history. **Hospital invitations** shows compatible stock and lets Banks contribute some or all of the invited units. Invitations reserve no stock. The transfer rechecks the current balance and the remaining invitation and request quantities.

Hospitals can invite Blood Banks and individual donors from the same pending request. The history identifies the source, actual blood group, quantity, and contribution date. Banks can set their location from **Institution profile**. A donor's accepted donation to a Bank credits one unit of the donor's actual group. A Bank transfer consumes stock and creates a request contribution.

Migration `005` starts inventory with zero stock and preserves earlier requests and contributions. Earlier donations are retained without adding historical stock credits.

## Maps and administration

Donors can open **Institution map** from their dashboard, filter Hospitals and Blood Banks or view active compatible offers, and save an address and pin together. Institutions use the same editor. A standalone address edit clears an outdated pin. Maps retain location details and editable coordinate fields during a tile outage. Published site pins and approximate locations are identified in the popups. Basic basemaps use [Leaflet](https://leafletjs.com/examples/quick-start/) and [OpenStreetMap](https://www.openstreetmap.org/copyright) under its [tile usage policy](https://operations.osmfoundation.org/policies/tiles/).

Institution profiles use public contact information. These accounts are academic simulations. The profile and map references are [St. John's](https://www.stjohns.in/brigade-meadows/our-story), [Manipal](https://www.manipalhospitals.com/oldairportroad/contact-us/), [Bangalore Baptist](https://bbh.org.in/contact/), [Rotary Bangalore-TTK](https://www.bmstindia.org/rotary-ttk-blood-bank), [Karnataka Red Cross](https://redcrosskarnataka.org/karnataka-red-cross-blood-centre/), and [Sankalp](https://www.sankalpindia.net/node/5802). Manipal, Rotary, and Red Cross use approximate pins. The [Sankalp map feature](https://mapcarta.com/W1255318797) is based on OpenStreetMap. Donor pins are fictional neighborhood points.

Admin can create, search, correct, deactivate and restore accounts, reset passwords, manage donor verification and restrictions, and correct standalone donation records. The Requests workspace supports review, edits and withdrawal of pending requests, and audited notes on posted contributions. Bank inventory adjustments append ledger entries. Posted transfers and linked donation records retain their original quantities and dates.

Migration `008` supports confirmed Admin deletion and adds pin changes to donor profile revision checks. Deleting a request removes its invitations, responses and contributions while retaining posted donations and stock movements. Deleting a linked donation can reopen a fulfilled request and posts a compensating Bank ledger entry when the donation added stock. Deletion is rejected when reconciliation would overdraw inventory or conflict with subsequent dated activity. Both operations save audit snapshots.

## Architecture and complexity

Express handles HTTP, PostgreSQL queries and C subprocess I/O. The C helper checks authorization, validates input, hashes credentials, calculates eligibility and request states, and checks inventory invariants. PostgreSQL stores persistent records and enforces transactional and referential consistency.

| C structure or algorithm | Use and complexity |
| --- | --- |
| KD-tree and bounded binary max-heap | Spatial donor shortlist. Radius search visits up to O(n) nodes. The heap holds O(k) matches and updates in O(log k). The tree uses O(n) space. |
| Fixed eight-slot inventory array | Group lookup and update in O(1). Compatibility scans eight slots. |
| Growable Bank candidate array | Compare coverage, group and distance. O(b) space and typical O(b log b) ranking for b Banks. |
| Haversine distance | O(1) per pair and O(m) for m institution map entries. |
| Donor eligibility and request screening | O(r) for r donor/request pairs. Checking sorted donation history is O(h) for h dates. The separate console demo also exercises a red-black tree, skip list, hash table, and a Dijkstra routing graph. |

## Commands

| Command | Purpose |
| --- | --- |
| `npm run build:c` | Strictly compile the console demo, C matcher, and C authentication helper |
| `npm run check` | Check the Node.js source files for syntax errors |
| `npm run db:check` | Run a read-only PostgreSQL connection check without displaying credentials |
| `npm run db:migrate` | Apply PostgreSQL migrations to `DATABASE_URL` |
| `npm run db:seed` | Insert missing synthetic fixtures and, in local demo mode, demo accounts |
| `npm test` | Rebuild and test C behavior and UI syntax, plus API integration when `TEST_DATABASE_URL` is set |
| `npm start` | Start the local service on `127.0.0.1:3000` |

Optional environment variables include `HOST`, `PORT`, `MATCHER_BINARY`, `CC`, and `LOCAL_DEMO_MODE`. Keep `HOST=127.0.0.1` for the local demonstration.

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
