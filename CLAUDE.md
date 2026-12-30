# ApexWMS – notes for Claude

## What this is
ApexWMS is a warehouse management system (React + Vite front end, Node/Express `server.ts`, SQL Server database).
It runs together with the company's MES (separate repo: https://github.com/mawtini/mes), which sends finished-goods
lots to ApexWMS after QC Pass.

The person working on this is new to this kind of setup: explain changes step by step, one part at a time,
and say which file to change and why.

## Machines
- **Dev PC:** the old laptop. Code in `C:\Dev\apexwms`. Test SQL Server on the laptop (default instance, port 1433).
  `.env` points at the laptop's own database. Never point it at the server.
- **Server:** Lenovo SR250, Windows Server 2025, `192.168.0.46`. ApexWMS on port 3000, MES on port 3100.
  ApexWMS runs from the compiled copy in `C:\ApexWMS\service` (`server.cjs` + `dist`), with its own `.env`.
- Both machines use **Node 24 LTS**. Don't use other major versions (Node 26 broke `npm ci` on the MES).

## Commands (PowerShell, in C:\Dev\apexwms)
- `npm ci` – install exact packages from the lock file
- `npm run dev` – run from source at http://localhost:3000
- `npm test` – 78 tests, all must pass before committing
- `npm run build` – front end + `dist/server.cjs`
- `npm run build:service` – service build to `dist-service/server.cjs`
- `npm run desktop:dist` – workstation installer (.exe)
- `npm run reset-password -- <e-mail or badge> <temporary password>` – reset a forgotten password while `npm run dev` runs

## Forgotten passwords
- An Admin resets other people's passwords in RBAC > User Directory (edit user). Any password an Admin sets for
  someone else (and a new user's starting password) is temporary: they must choose their own at the next sign-in.
- Nobody can sign in as Admin: on the server, in PowerShell as Administrator:
  `cd C:\ApexWMS\service` then `node reset-password.cjs <e-mail> <temporary password>` (ApexWMS must be running).
  It goes through the running ApexWMS (never straight into SQL Server) and needs the `reset-password.key` file that
  ApexWMS writes in its folder at each start. Keep at least two Admin accounts.

## Rules
- **Keep the MES sync.** `POST /api/integration/mes/finished-goods` in `server.ts`, the `keepAuditUser` check in the
  audit middleware, the Batch MES fields in `src/types/wms.ts` (`source`, `mesLotNumber`, `mesBatchNumber`,
  `mesReceivedQty`, `mesHold`) and `tests/mes-integration.test.mjs`. The route answers 503 while SQL Server is
  not connected, so the MES keeps its lots.
- The MES sends a lot again when its cost is corrected (late invoice price). The route then updates that lot's
  `unitCost` only; 0 means "no cost yet" and is ignored. SKU prices (Unit Pricing) are separate and never change.
  Deploy ApexWMS before the MES when both change.
- In production ApexWMS waits for SQL Server at start-up (retries every 5 s, every 120 s after a refused login) and
  never falls back to temporary memory. Don't remove this.
- ApexWMS keeps data in memory and saves only the rows it changed. Nothing else writes to its SQL tables directly.
- **Order import** (Sales Orders > New Sales Order > Import Order (CSV), `src/utils/orderImport.ts`): orders are in cartons;
  bottles and packets are converted with the SKU's `unitsPerCarton` (filled by Inventory > Import Pack Sizes). Never round or
  guess: unclear products and part cartons are left to the user. Customers write the old code (`ML251101`) for the new recipe
  (`ML251101-1`), so always ask when both exist. Not built: remembered customer names, PDF orders (Swire), past 2026 orders.
- Never commit `.env`, backups (`*.bak`, `*.dump`) or passwords. They are in `.gitignore`.
- Don't run `npm audit fix --force`.
- One commit per change, with a clear message. Say when a change needs a database change on the server.

## Workflow
change → test at localhost:3000 → `npm test` → commit → push → deploy to the server
(back up the ApexWMS SQL Server database (SSMS) and the MES PostgreSQL database (`pg_dump`, on the PostgreSQL port
from the MES `.env`, not the MES web port 3100) into `C:\ApexWMS\backups`, copy `C:\ApexWMS\service` to a backup folder,
`git pull` on main, `npm ci`, `npm test`, `npm run build`, `npm run build:service`, stop the scheduled task "ApexWMS Service"
on the server, copy `dist-service\server.cjs` (not `dist\server.cjs`) and the `dist` folder into `C:\ApexWMS\service`,
start the task, check `service.log`, check from another PC) → tag the version (`wms-main-u`, ...).
Everyone uses ApexWMS in the browser; the desktop app (own copy of the screens) is not used, so no reinstall is needed.
Current deployed version: tag `wms-main-t` (deployed 2026-12-30). The version before it is kept on the
server in `C:\ApexWMS\service-backup-wms-main-s`. The source code is not on the server: build on the laptop and copy
`server.cjs` (and `dist`, if the screens changed) over.

## History and decisions
See the claude.ai Project "Warehouse Management System", doc `claude/MES-ApexWMS-integration.md`.
