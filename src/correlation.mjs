// One correlation id per request: accepted from x-correlation-id when well formed (so a caller can tie its
// own logs to ours), otherwise generated. It goes on every audit entry, the response, and every downstream call.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
export const correlationStore = new AsyncLocalStorage();
const VALID = /^[A-Za-z0-9._-]{8,64}$/;   // no spaces or control characters: an id can't forge a log line
export const correlationId = (header) => (typeof header === "string" && VALID.test(header) ? header : randomUUID());
export const currentCorrelationId = () => correlationStore.getStore()?.id;
export const correlationHeaders = () => { const id = currentCorrelationId(); return id ? { "x-correlation-id": id } : {}; };
