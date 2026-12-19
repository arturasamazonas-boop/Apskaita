// Who is acting besides the signed-in person: set by the AI connector (src/accounts/mcp.mjs) around each call into
// the company application, read where a record is written (journal entries, the audit log). Nothing in a request
// can set it – only code that runs the application in-process.
import {AsyncLocalStorage} from 'node:async_hooks';

const store = new AsyncLocalStorage();
export const VIA_AI = 'ai_connector';
export const VIA_LABELS = {[VIA_AI]: 'AI jungtis'};

/** Runs fn with every record written inside it marked as made through `via`. */
export const runVia = (via, fn) => store.run({via}, fn);
/** 'ai_connector' inside a connector call, otherwise null. */
export const currentVia = () => store.getStore()?.via || null;
