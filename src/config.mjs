// Server configuration. Secrets come only from the environment; see .env.example.
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function loadConfig(env = process.env) {
  const production = env.NODE_ENV === 'production';
  const cfg = {
    production,
    port: Number(env.PORT || 3100),
    host: env.HOST || '127.0.0.1',
    databaseUrl: env.DATABASE_URL || 'postgres://apskaita:apskaita@127.0.0.1:5432/apskaita_dev',
    storageBackend: env.STORAGE_BACKEND === 'postgres' ? 'postgres' : 'disk',
    storageDir: path.resolve(env.STORAGE_DIR || path.join(ROOT, 'var', 'storage')),
    secretKey: env.APP_SECRET_KEY || (production ? '' : 'dev-only-secret-key-change-me-0123456789abcdef'),
    secureCookies: env.SECURE_COOKIES ? env.SECURE_COOKIES === 'true' : production,
    tlsCert: env.TLS_CERT || '',
    tlsKey: env.TLS_KEY || '',
    maxUploadBytes: Number(env.MAX_UPLOAD_MB || 25) * 1024 * 1024,
    sessionHours: Number(env.SESSION_HOURS || 12),
    // Test deployments only: anyone opening the site is signed in as the built-in admin, no password.
    openAccess: env.OPEN_ACCESS === 'true',
    // Accounts above the companies (ACCOUNTS=true): sign-in by a 6-digit code sent by e-mail, a person may create and
    // open several companies, each with its own database. See docs/ACCOUNTS.md.
    accounts: env.ACCOUNTS === 'true',
    accountsDatabaseUrl: env.ACCOUNTS_DATABASE_URL || '',
    accountSessionDays: Math.min(Math.max(Number(env.ACCOUNT_SESSION_DAYS || 365), 1), 365),
    accountMaxCompanies: Math.max(Number(env.ACCOUNT_MAX_COMPANIES || 20), 1),             // created by one person
    accountMaxCompaniesTotal: Math.max(Number(env.ACCOUNT_MAX_COMPANIES_TOTAL || 30), 1),   // in this installation
    // Environments that existed before accounts and who gets them: "main=jonas@x.lt|ona@y.lt,ieva=ieva@z.lt".
    // The demo company: an earlier environment open to everyone, signed in or not, as one shared user ("" – none).
    // The site's public address, used where an absolute link is needed (the MCP connector's sign-in). Without it the
    // address is taken from the request.
    publicUrl: /^https?:\/\/[^\s/]+/.test(String(env.PUBLIC_URL || '')) ? String(env.PUBLIC_URL).trim().replace(/\/+$/, '') : '',
    accountDemo: String(env.ACCOUNT_DEMO ?? 'test').trim().toLowerCase(),
    accountEnvironments: String(env.ACCOUNT_ENVIRONMENTS || '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => { const [name, emails = ''] = x.split('='); return {name: name.trim().toLowerCase(), emails: emails.split('|').map((e) => e.trim().toLowerCase()).filter((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e))}; }).filter((x) => /^[a-z][a-z0-9-]{1,30}$/.test(x.name) && x.emails.length),
    jobStaleMinutes: Math.max(5, Number(env.JOB_STALE_MINUTES || 15)),
    jobConcurrency: Math.max(1, Number(env.JOB_CONCURRENCY || 2)),
    runWorkerInProcess: env.WORKER_IN_PROCESS !== 'false',
    ocrLanguages: env.OCR_LANGUAGES || 'lit+eng',
    clamscanPath: env.CLAMSCAN_PATH || '',
    llmProvider: env.LLM_PROVIDER || 'none',
    anthropicApiKey: env.ANTHROPIC_API_KEY || '',
    anthropicModel: env.ANTHROPIC_MODEL || '',
    publicBaseUrl: env.PUBLIC_BASE_URL || '',
    // Lietuvos bankas FxRates web service; empty = rates only from the database (entered by hand).
    fxUrl: (env.FX_URL ?? 'https://www.lb.lt/webservices/FxRates/FxRates.asmx').replace(/\/$/, ''),
    // Sending invoices by e-mail through an HTTPS e-mail API (works where outgoing SMTP is blocked):
    // EMAIL_PROVIDER=resend|brevo, EMAIL_API_KEY, EMAIL_FROM ("Įmonė <saskaitos@imone.lt>", a verified sender).
    emailProvider: ['resend', 'brevo'].includes(env.EMAIL_PROVIDER) ? env.EMAIL_PROVIDER : '',
    emailApiKey: env.EMAIL_API_KEY || '',
    emailFrom: env.EMAIL_FROM || '',
    emailApiUrl: (env.EMAIL_API_URL || '').replace(/\/$/, ''),
    viesUrl: (env.VIES_URL || 'https://ec.europa.eu/taxation_customs/vies/rest-api').replace(/\/$/, ''),
    // Separate test environments served by the same process under /<name>/, each with its own database
    // (DATABASE_URL_<NAME>, or the main database name + "_<name>"). Production default: /ieva, /sonata and /test.
    tenants: String(env.TENANTS ?? (production ? 'ieva,sonata,test' : '')).split(',').map((t) => t.trim().toLowerCase()).filter((t) => /^[a-z][a-z0-9-]{1,30}$/.test(t)),
    // Set per environment by src/tenants.mjs; empty for the main one.
    // One-time copies of the main environment's data into a test environment: "ieva:<tag>" copies once per tag
    // (the tag is remembered in that environment's database). Production default: the copy requested on 2026-10-13.
    copyMainTo: String(env.COPY_MAIN_TO ?? (production ? 'ieva:2026-10-13' : '')).split(',').map((x) => x.trim()).filter((x) => /^[a-z][a-z0-9-]{1,30}:[\w.-]{1,40}$/.test(x))
      .map((x) => ({tenant: x.split(':')[0], tag: x.split(':')[1]})),
    // Fictional demo data generated once into a test environment: "test:<tag>" (SEED_DEMO). Production default: /test.
    seedDemo: String(env.SEED_DEMO ?? (production ? 'test:gamyba-v1' : '')).split(',').map((x) => x.trim()).filter((x) => /^[a-z][a-z0-9-]{1,30}:[\w.-]{1,40}$/.test(x))
      .map((x) => ({tenant: x.split(':')[0], tag: x.split(':')[1]})),
    // "/" serves this test environment's database and "/<name>/" the main one (SWAP_MAIN_WITH). Production default:
    // test – the address without a suffix shows the demo company, the data entered so far is at /test.
    swapMainWith: String(env.SWAP_MAIN_WITH ?? (production ? 'test' : '')).trim().toLowerCase(),
    basePath: '',
    envLabel: '',
    cookieName: 'sid',
    dbPoolMax: Number(env.DB_POOL_MAX || 10),
  };
  if (production && cfg.secretKey.length < 32) throw new Error('APP_SECRET_KEY must be set (>= 32 chars) in production');
  return cfg;
}
