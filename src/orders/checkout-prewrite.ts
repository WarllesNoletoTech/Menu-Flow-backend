// In-process evidence from the authoritative order creator. Never infer from HTTP
// status alone that an error happened before the durable order insert.
const prewriteRejections=new WeakSet<object>();
export function markCheckoutPrewriteRejection<T extends object>(error:T):T {prewriteRejections.add(error);return error;}
export function isCheckoutPrewriteRejection(error:unknown):boolean {return typeof error==='object'&&error!==null&&prewriteRejections.has(error);}
