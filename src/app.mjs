// Application assembly: services, routes, request pipeline and job handlers.
import path from 'node:path';
import {ROOT} from './config.mjs';
import {createPool, migrate, AppError, translateDbError} from './db.mjs';
import {createStorage} from './vault/storage.mjs';
import crypto from 'node:crypto';
import {createAuth, publicUser, hashPassword} from './auth/auth.mjs';
import {createRouter, parseCookies, send, serveStatic, sameOrigin} from './http.mjs';
import {createWorker} from './jobs.mjs';
import {processInvoiceDocument, extractText} from './invoices/service.mjs';
import {indexVaultDocument} from './vault/upload.mjs';
import {createLlmProvider} from './extraction/llm.mjs';
import * as coreRoutes from './routes/core.mjs';
import * as docRoutes from './routes/documents.mjs';
import * as bankRoutes from './routes/bank.mjs';
import * as reportRoutes from './routes/reports.mjs';
import * as salesRoutes from './routes/sales.mjs';
import * as integrationRoutes from './routes/integrations.mjs';
import * as productRoutes from './routes/products.mjs';
import * as payrollRoutes from './routes/payroll.mjs';
import * as assetRoutes from './routes/assets.mjs';
import * as yearEndRoutes from './routes/yearend.mjs';
import * as paymentRoutes from './routes/payments.mjs';
import * as cashRoutes from './routes/cash.mjs';
import * as fxRoutes from './routes/fx.mjs';
import * as loanRoutes from './routes/loans.mjs';
import {configureFx} from './fx/rates.mjs';
import {renderAndStorePdf} from './sales/service.mjs';
import {integrationJobHandlers} from './integrations/sync.mjs';

export async function createApp(config, {pool: givenPool, log = console} = {}) {
  configureFx(config.fxUrl);
  const pool = givenPool || createPool(config.databaseUrl, {max: config.dbPoolMax || 10});
  await migrate(pool, (m) => log.info?.(`[db] ${m}`));
  const storage = createStorage(config.storageDir, {backend: config.storageBackend, pool});
  const auth = createAuth({pool, sessionHours: config.sessionHours});
  const llm = createLlmProvider(config, pool);
  const deps = {pool, storage, config, auth, llm, log};
  const router = createRouter();
  for (const m of [coreRoutes, docRoutes, bankRoutes, reportRoutes, salesRoutes, integrationRoutes, productRoutes, payrollRoutes, assetRoutes, yearEndRoutes, paymentRoutes, cashRoutes, fxRoutes, loanRoutes]) m.register(router, deps);

  const handlers = {
    extract_invoice: (p) => processInvoiceDocument(deps, p.documentId, {force: !!p.force}),
    index_document: (p) => indexVaultDocument(deps, p, extractText),
    render_invoice_pdf: (p) => renderAndStorePdf(deps, p.invoiceId, {correctionId: p.correctionId || null, revision: p.revision || null}),
    ...integrationJobHandlers(deps),
  };
  const onDead = {
    extract_invoice: async (p, e) => {
      await pool.query(`UPDATE documents SET processing_status='failed', processing_error=$2, updated_at=now() WHERE id=$1 AND processing_status IN ('uploaded','processing')`, [p.documentId, `Atpažinimas nepavyko: ${String(e.message).slice(0, 300)}. Galite bandyti iš naujo arba įvesti duomenis rankiniu būdu.`]);
    },
  };
  const worker = createWorker({pool, handlers, onDead, log, concurrency: config.jobConcurrency || 2, staleMinutes: config.jobStaleMinutes || 15});
  deps.worker = worker;

  // With accounts (ACCOUNTS=true) the account layer says who the user is and what role they have in this company
  // (req.accountUser – a property set by src/accounts/accounts.mjs, never taken from the request itself). The user is
  // mirrored into this company's own users table, because every record here points to a local user.
  const EXTERNAL_OFF = [['POST', /^\/api\/login\/?$/], ['POST', /^\/api\/open-login\/?$/], ['POST', /^\/api\/users\/?$/], ['PUT', /^\/api\/users\/[^/]+\/?$/]];
  async function externalSession(req) {
    const a = req.accountUser;
    if (!a?.email || !['admin', 'accountant', 'readonly'].includes(a.role)) return null;
    const cache = req.accountUsers, hit = cache?.get(a.email);
    if (hit && hit.role === a.role && hit.name === a.name && Date.now() - hit.at < 60000) return {user: hit.user, csrf: a.csrf};
    const row = (await pool.query(`INSERT INTO users(email, name, role, password_hash) VALUES ($1,$2,$3,$4)
      ON CONFLICT (email) DO UPDATE SET role=EXCLUDED.role, active=true, name=CASE WHEN EXCLUDED.name <> '' THEN EXCLUDED.name ELSE users.name END RETURNING *`,
    [a.email, a.name || '', a.role, hashPassword(crypto.randomBytes(24).toString('hex'))])).rows[0];
    const user = publicUser(row);
    cache?.set(a.email, {at: Date.now(), role: a.role, name: a.name, user});
    return {user, csrf: a.csrf};
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    if (!url.pathname.startsWith('/api/')) return serveStatic(res, path.join(ROOT, 'public'), url.pathname, {basePath: config.basePath || '', envLabel: config.envLabel || '', accounts: !!config.accounts});
    const started = Date.now();
    try {
      const m = router.match(req.method, url.pathname);
      if (!m) throw new AppError(404, 'not_found', 'Maršrutas nerastas.');
      const cookies = parseCookies(req.headers.cookie);
      const token = config.externalAuth ? '' : cookies[config.cookieName || 'sid'] || '';
      if (config.externalAuth && EXTERNAL_OFF.some(([method, re]) => method === req.method && re.test(url.pathname))) throw new AppError(409, 'accounts', 'Prisijungimą ir naudotojus valdo paskyros: žr. „Visos įmonės“ → „Nariai“.');
      const session = config.externalAuth ? await externalSession(req) : await auth.session(token);
      const ctx = {req, res, url, params: m.params, query: Object.fromEntries(url.searchParams), user: session?.user || null, session, token, deps};
      if (!m.route.opts.public && !ctx.user) throw new AppError(401, 'unauthenticated', 'Prisijunkite.');
      if (req.method !== 'GET' && !m.route.opts.public) {
        if (!sameOrigin(req)) throw new AppError(403, 'csrf', 'Užklausa iš kitos svetainės atmesta.');
        if (req.headers['x-csrf-token'] !== session.csrf) throw new AppError(403, 'csrf', 'Saugumo žetonas netinkamas. Atnaujinkite puslapį.');
      }
      const result = await m.route.handler(ctx);
      if (res.writableEnded) return;
      send(res, 200, result ?? {ok: true});
    } catch (e0) {
      const e = translateDbError(e0);
      if (e instanceof AppError) {
        send(res, e.status, {error: e.message, code: e.code, ...(e.details?.issues ? {issues: e.details.issues} : {})});
      } else if (e.code === '23505') {
        send(res, 409, {error: 'Toks įrašas jau yra (unikalumo apribojimas).', code: 'conflict'});
      } else {
        log.error?.(`[http] ${req.method} ${url.pathname} failed:`, e.stack || e.message);
        send(res, 500, {error: 'Serverio klaida. Bandykite dar kartą.', code: 'internal'});
      }
    } finally {
      if (Date.now() - started > 3000) log.warn?.(`[http] slow ${req.method} ${url.pathname} ${Date.now() - started}ms`);
    }
  }

  return {handle, pool, storage, worker, deps, config, async close() { await worker.stop(); await pool.end(); }};
}
