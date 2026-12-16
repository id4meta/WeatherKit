import { checkAccess, markAccessChecked } from "../src/runtime/authMiddleware.mjs";

export async function onRequest(context) {
  const url = new URL(context.request.url);
  if (url.pathname === "/") {
    markAccessChecked(context.request);
    return context.next();
  }
  const blocked = await checkAccess({
    url,
    method: context.request.method,
    headers: context.request.headers,
    env: context.env,
  });
  if (blocked) return blocked;
  markAccessChecked(context.request);
  return context.next();
}
