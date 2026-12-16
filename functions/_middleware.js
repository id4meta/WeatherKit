import { checkAccess } from "../src/runtime/authMiddleware.mjs";

export async function onRequest(context) {
  const blocked = await checkAccess({
    url: new URL(context.request.url),
    method: context.request.method,
    headers: context.request.headers,
    env: context.env,
  });
  if (blocked) return blocked;
  return context.next();
}
