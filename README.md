# Apskaita – accounting for a small Lithuanian business with online stores

A working web application for one Lithuanian legal entity (EUR, Europe/Vilnius). The core workflow is: **upload a document or bank statement → automatic extraction → proposed classification and double-entry postings → human review → posting only after "Patvirtinti"**. The user interface is in Lithuanian; this documentation is in English.

> Not certified software. Tax treatment, the chart of accounts and i.SAF output must be reviewed by the company's accountant. See [docs/TAX_RULES.md](docs/TAX_RULES.md).

## What is implemented

| Area | Status |
|---|---|
| Invoice inbox | Single and batch upload; native PDF, DOCX, scanned PDF, JPG and PNG. OCR uses Tesseract `lit+eng` with orientation and skew correction; table borders are erased from the picture that is read, so fully ruled tables and boxed totals of picture-only PDFs are read too. A discount printed once for the whole document is spread over the lines. On the review screen each goods line is linked to a product card (an existing one or a new one made on approval), so the goods come into stock. Detects files that contain several documents and splits them. Extracted fields keep their provenance (page/bbox, DOCX paragraph or table cell). Uncertain, missing and conflicting values are flagged with a reason. Provides classification rules, keyword suggestions and an optional LLM provider. Deterministic server recalculation and validation. Versioned proposals, approval tied to the exact version hash, idempotent posting, bulk approval of selected items. Duplicate detection by file hash and by business identifiers. Re-extraction of a posted document creates a correction proposal. |
| Document vault | Private, content-addressed, write-once storage with explicit versions. Originals are kept separate from derived files (previews, OCR). Metadata, tags, contract lifecycle, full-text search with authorization, signed download links, access log, deletion guard, retention fields. |
| Bank | CSV/XLSX with column mapping and preview, CAMT.053, MT940, PDF/image fallback. Balance and continuity checks, with authorized resolution that requires a note. Deduplication by bank ID or by fingerprint plus occurrence count, so two identical legitimate payments are both kept. Evidence-based matching with many-to-many allocations, partial and over-payments, refunds, bank and processor fees, processor payouts, own-account transfers, and advances through a clearing account that are later applied without moving cash a second time. |
| Ledger and reports | Chart of accounts from the accountant's workbook (UAB; class → group → account tree, posting only to leaf accounts, enforced in the DB) and posting roles; journal with DB-enforced balance and period lock; posted entries are protected from accidental change but can be corrected or deleted from Didžioji knyga (the previous content goes to the audit log, see [docs/ACCOUNTING.md](docs/ACCOUNTING.md)); reversals; opening balances; manual cost-of-sales workflow. Reports: trial balance, general ledger with drill-down, P&L (flagged incomplete when cost of sales is missing), balance sheet, VAT registers, receivables and payables aging, sales (period/store/customer/product), operational order metrics, purchases, payments. CSV/XLSX export. Ledger reconciliation checks. |
| Products and stock | Product cards: code, barcode, group, units, sale and purchase prices, VAT code, revenue and purchase accounts, supplier, manufacturer, origin, CN code, weight, location, minimum stock, notes, store mappings, and user-defined attributes (rodikliai, e.g. "Diametras", mm) of type text, number or choice. Attributes are created from the card or the Rodikliai tab, shown as product list columns and searchable. Stock balances and movement history come from posted invoices plus manual opening balances, count adjustments and write-offs. Includes a low-stock filter and a weighted average cost. |
| Payroll | Employees; monthly payroll sheets using LT 2026 MMA/NPD formula, GPM, employee and employer Sodra (dated parameters), a working-day norm with public holidays and pro-rata starts; approval posts one balanced journal entry; cancel by reversal; pay-outs per employee (date and amount) booked to the ledger and declared in GPM313 by their dates; printable payslips. |
| Financial statements | Balance sheet (2 VAS annexes 1, 2, 3), profit (loss) statement (3 VAS annexes 1, 2), cash flow statement (5 VAS, direct and indirect), statement of changes in equity (4 VAS) in the official forms. Also the FR0600 VAT return on the official EDS form, with an EDS upload file (.ffdata) and a PDF ([docs/EDS.md](docs/EDS.md)), and a debt reconciliation act (PDF). Analytical reports sit under *Ataskaitos → Kitos ataskaitos ▸* (a second-level menu). Each form has the header and signature block, a previous-period column (from the ledger or entered by hand), whole-euro or cent precision, and checks for unmapped accounts and balance equality. PDF download laid out like the form. See [docs/STATEMENTS.md](docs/STATEMENTS.md). |
| Company details | *Užpildyti iš rekvizitai.lt* fills company or counterparty fields from a rekvizitai.lt page, using a one-click "→ Apskaita" bookmarklet or a paste of the page text. Fields: name, legal form, code, VAT code, address, phone, e-mail, website, manager, IBAN. The VAT code is checked in EU VIES. See [docs/COMPANY_DATA.md](docs/COMPANY_DATA.md). |
| Interface | Desktop-style top menu bar with drop-down menus (Žinynai — Prekės / Paslaugos and Pirkėjai / Tiekėjai first —, Dokumentai, Prekyba, Likučiai, Finansai, Atlyginimai, Ataskaitos, Servisas) and a quick-action toolbar. Keyboard-navigable and collapsing behind a toggle on phones. The brand colour is RAL 6005 (moss green, sRGB #114232) on the header bar. |
| Sales | Manual invoices with series numbering assigned on approval (unique under concurrency), PDF generation, credit notes/partial returns linked to the original, manual purchases. An issued invoice is corrected or annulled on the invoice itself (same number, same journal entry, no extra document) and can be deleted outright. |
| Integrations | Saleor (GraphQL, JWS-verified webhooks, initial, incremental and reconcile syncs) and OpenCart (a bundled read-only extension, because the core API cannot list orders). Durable, resumable jobs with retries and rate limits. Out-of-order protection. Configurable status mapping and invoice mode, with protection against double issuing. Refunds become credit-note proposals; posted invoices are never changed. Demo connections are explicitly labelled. |
| i.SAF | i.SAF 1.2 XML export, validated with xmllint against the XSD, with blocking errors per document; registers previewed from the generated file. Export ≠ submission. |
| VMI EDS and Sodra forms | FR0600 (VAT), GPM313 (monthly income tax) and PLN204 with the PLN204S annex (profit tax) on the official EDS form pages, editable, with an EDS upload file (.ffdata) and PDF; Sodra SAM (monthly report on insured persons) as an EDAS file and on the official Sodra form ([docs/EDS.md](docs/EDS.md)). |
| Currencies | Lietuvos bankas exchange rates (daily, history, manual); supplier invoices in other currencies booked in EUR at the rate of their date; exchange differences on payment; period-end revaluation of open invoices and foreign-currency bank accounts ([docs/FX.md](docs/FX.md)). |
| Loan interest | Finansai → Palūkanos: received and granted loans with interest to any date, counted from the day the money arrived. A checkbox includes or excludes the repayment day. Partial repayments, rate changes and interest payments are supported, with actual/365, actual/360, actual/actual or 30E/360. The rate, amount, dates, basis and parties are read from an uploaded agreement and shown with the source text for confirmation, and the bank receipt is suggested. A manual calculator is included. Interest accrual entries can be posted to the ledger (D 6802 / K 491, D 292 / K 5802) as catch-up amounts that can be cancelled ([docs/LOANS.md](docs/LOANS.md)). |
| Fixed assets, year end, cash, payments | Cash receipt and payment orders (KPO / KIO) with PDF and the cash book; asset cards, monthly straight-line depreciation posted to the ledger, disposal, register reconciled with the ledger; year-end closing (5/6 → 341 → 342); SEPA pain.001 payment files for supplier invoices and payroll; annual statements set for Registrų centras with cross-form checks ([docs/FIXED_ASSETS.md](docs/FIXED_ASSETS.md), [docs/STATEMENTS.md](docs/STATEMENTS.md)). |
| Director and month close | *Vadovo suvestinė*: key figures (cash, sales vs last year, margin, result, receivables/payables, DSO/DPO, VAT estimate), management P&L by month with EBITDA (XLSX), 8-week cash forecast, top customers and debtors. *Mėnesio uždarymas*: a checklist of what is open for a month (documents, bank, statement vs ledger, depreciation, cost of sales, payroll, interest, VAT) with links and period locking. Bank memory for recurring payments, bulk approval of ready bank proposals, counterparty memory for invoice lines, global search (Ctrl+K), approve-and-next in the inbox, tax calendar with filing marks, FR0564 data, remembered bank column mappings, automatic cost of sales from stock movements, recurring sales invoices and vacation pay by VDU ([docs/TIME_SAVERS.md](docs/TIME_SAVERS.md)). |
| Accounts (optional, `ACCOUNTS=true`) | Registration and sign-in by a 6-digit code sent by e-mail (no passwords), staying signed in, several companies per person – each with its own database under `/c/<slug>/` –, a default company that opens after signing in, a drop-down with the companies in the top bar, members invited by e-mail with roles ([docs/ACCOUNTS.md](docs/ACCOUNTS.md)). |
| AI connector (MCP, with accounts) | A remote MCP server at `/mcp` for Claude and other assistants: OAuth 2.1 sign-in with the person's own account, tools to list companies, import bank statements (filed by the statement's IBAN into the company that owns the account), send original files to a one-time address, create invoice drafts and read the inbox, and to finish the bookkeeping: choose accounts on a draft and approve it, reconcile bank transactions, post journal entries, read the trial balance and take each of these back. Every tool goes through the program's own API (roles, locked periods, audit log), and what the connector posts is marked as such ([docs/MCP.md](docs/MCP.md)). |
| Public interest calculator (`/palukanos`) | A page for anyone, apart from the program: a loan agreement (PDF with text, DOCX) is read and its terms found in the visitor's browser, interest is calculated by period and the Excel report is built there too. The page is served under a policy with which the browser refuses to send anything (`connect-src 'none'`), checks that at start, and works offline; the server only hands out fixed files ([docs/PALUKANOS.md](docs/PALUKANOS.md)). |
| Security | scrypt passwords and DB sessions, role checks on every API route, CSRF tokens plus same-origin check, strict CSP, upload type and size checks, PDF active-content and zip-bomb checks, optional ClamAV, encrypted store secrets, append-only audit log. |
| Operations | Durable PostgreSQL job queue, backup and restore scripts with verification, Dockerfile and docker-compose, a performance script measured with 10,000 documents. |

**Deferred by scope:** Sodra/VMI payroll declaration files and automatic vacation/sick pay from average earnings, manufacturing, FIFO stock valuation and stock postings, automated fixed-asset depreciation, multi-company, direct bank APIs, international tax automation (reverse charge, EU acquisitions, OSS), multi-currency postings, legacy `.doc`/`.xls` conversion.

## Stack and why

The app is a modular monolith on **Node.js 22 (ES modules) and PostgreSQL 16**:

- The repository already uses Node and `pg`.
- There is no front-end build step: the Lithuanian SPA is plain ES modules served under a strict CSP.
- Business rules live on the server. Money uses exact decimals (BigInt cents; `NUMERIC` in the DB).

System tools do the document work: poppler (`pdftotext -bbox`, `pdftoppm`, `pdfseparate`, `pdfunite`), Tesseract 5 with `lit`/`eng`/`osd`, ImageMagick (deskew/rotation) and libxml2 `xmllint` (XSD).

npm dependencies are kept small: `pg`, `busboy`, `exceljs`, `jszip`, `fast-xml-parser`, `pdfkit`; dev only: `playwright`.

## Quick start (local)

Requirements: Node ≥ 20, PostgreSQL ≥ 14 (with `pg_trgm`), `tesseract-ocr tesseract-ocr-lit poppler-utils imagemagick libxml2-utils postgresql-client`.

```bash
npm ci
createdb apskaita_dev                      # or set DATABASE_URL
export DATABASE_URL=postgres://user:pass@127.0.0.1:5432/apskaita_dev
npm run migrate
npm run create-admin -- admin@jusu-imone.lt "Vardas Pavardė"   # asks for a password (≥ 10 chars)
npm start                                   # http://127.0.0.1:3100, the job worker runs in-process
```

The first admin login opens the onboarding wizard (company, VAT, accounts, numbering, bank, stores).

**Demo data (fictional, empty database only):** `npm run demo:seed` creates demo users with generated passwords printed once, fixture invoices, a contract, a bank statement and a store marked **DEMO**.

**Online, free (Render + Neon, EU):** see [docs/DEPLOY_RENDER.md](docs/DEPLOY_RENDER.md). `render.yaml` creates a free Render web service; files are stored in the (Neon) database; every push to `main` deploys automatically.

**Docker:**

```bash
cp .env.example .env    # set POSTGRES_PASSWORD and APP_SECRET_KEY
docker compose up -d --build
docker compose exec app node src/cli.mjs create-admin admin@jusu-imone.lt "Vardas"
```

The app listens on 127.0.0.1:3100. Put a TLS reverse proxy in front of it. Behind a TLS-inspecting proxy, build with `--secret id=ca,src=ca.pem`.

## Configuration

See [.env.example](.env.example). Secrets are read only from the environment and never returned by the API.

- `APP_SECRET_KEY` is required in production.
- `STORAGE_DIR` must not be web-served.
- `WORKER_IN_PROCESS=false` together with `npm run worker` runs jobs in a separate process.

## Providers and data leaving the server

| Provider | Default | What is sent externally |
|---|---|---|
| Text layer (poppler), OCR (Tesseract), structured extraction (`rules-lt`) | Enabled, local | Nothing |
| LLM line classification (`LLM_PROVIDER=anthropic`) | **Disabled** | Only line descriptions, units, net amounts and the list of allowed account codes/names. No party names, codes, IBANs or files. |
| ClamAV (`CLAMSCAN_PATH`) | Disabled | Nothing (local) |
| EU VIES VAT check (`VIES_URL`) | On request (*Tikrinti VIES* button) | Only the VAT number being checked |
| Company details from rekvizitai.lt | On request, in the user's browser | Nothing from the server. The "→ Apskaita" bookmarklet or a paste passes the page text to this app inside the browser; the server never contacts rekvizitai.lt. |

When the LLM provider is enabled, its output is validated against a strict schema and an account allowlist. It can only fill lines that have no rule, product or keyword suggestion, and its suggestions are labelled. It never creates rules, posts entries or changes permissions; see [docs/SECURITY.md](docs/SECURITY.md). With no provider configured, the workflow is complete and runs locally.

## Backups

`npm run backup [dir]` dumps the database first, then archives the write-once file storage, and writes a manifest with SHA-256 checksums. `npm run restore <backupDir>` restores into an empty database and an empty storage directory. It then verifies every stored file's hash and that the ledger balances. A test exercises the full cycle; see [docs/BACKUP.md](docs/BACKUP.md).

## Tests

```bash
createdb apskaita_test   # dedicated DB; tests DROP and recreate its public schema
npm run check            # syntax of all JS and PHP files
npm test                 # 64 tests: units, the 14 acceptance scenarios, integrations, i.SAF, backup, deployment bootstrap
npm run test:browser     # Chromium UI smoke test (Playwright), screenshots in var/screenshots
npm run perf             # 10,000-document timing (uses database apskaita_perf)
```

[docs/TESTING.md](docs/TESTING.md) maps tests to the acceptance scenarios and states what was executed. **Integration tests use local mocks and the real OpenCart extension code under `php -S`. No live Saleor or OpenCart store was contacted.**

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) – modules, data model, how each server invariant is enforced
- [docs/ACCOUNTING.md](docs/ACCOUNTING.md) – chart of accounts, posting rules, rounding, settlements, cost of sales, stock
- [docs/PAYROLL.md](docs/PAYROLL.md) – payroll parameters, calculation, workflow and limits
- [docs/STATEMENTS.md](docs/STATEMENTS.md) – financial statements in the VAS forms: mapping, previous period, PDF
- [docs/COMPANY_DATA.md](docs/COMPANY_DATA.md) – filling company details from rekvizitai.lt, VIES check
- [docs/FORMATS.md](docs/FORMATS.md) – supported upload and bank formats, extraction behaviour and limits
- [docs/TAX_RULES.md](docs/TAX_RULES.md) – VAT codes, sources, supported scenarios, assumptions needing accountant review
- [docs/ISAF.md](docs/ISAF.md) – i.SAF mapping, XSD provenance, validation
- [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md) – Saleor and OpenCart: versions, permissions, limitations, setup, live verification checklist
- [docs/SECURITY.md](docs/SECURITY.md) – authentication, authorization matrix, uploads, AI safety, secrets
- [docs/BACKUP.md](docs/BACKUP.md) – backup and tested restoration procedure
- [docs/PERFORMANCE.md](docs/PERFORMANCE.md) – measured results with 10,000 documents
- [docs/TIME_SAVERS.md](docs/TIME_SAVERS.md) – director's view, month-close checklist, bank and supplier memory, bulk approval, search
- [docs/TESTING.md](docs/TESTING.md) – executed checks and their scope

## Layout

```text
src/            server (app, http, db, jobs, auth, vault, extraction, invoices, bank, ledger, sales, reports, isaf, integrations, routes)
public/         Lithuanian SPA (ES modules, CSS)
migrations/     SQL migrations (run automatically on start)
fixtures/       committed test documents, bank statements, store orders (fictional)
vendor/isaf/    i.SAF 1.2 XSD and VMI PVM classifier table
integrations/   OpenCart extension source and .ocmod.zip package
scripts/        fixtures generator, backup/restore, perf, syntax check
test/           node:test suites (+ PHP harness); test-browser/ Playwright smoke test
```

## Screenshots

Taken by the browser smoke test and a manual capture of the new screens (top menu, chart of accounts tree, product card, payroll sheet, payslip): the review screen with the selected field's source highlighted on the original, an unclear OCR'd VAT amount blocking approval, bank reconciliation, the trial balance, the i.SAF check, and the mobile layout. See [docs/screenshots](docs/screenshots).
