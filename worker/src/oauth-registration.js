export const REGISTRATION_PATH = "/oauth/register";
const MAX_REGISTRATION_BYTES = 1024 * 1024;
const TOO_LARGE = "Request payload too large, must be under 1 MiB";

function registrationError(request, status, description) {
  // Match the OAuth provider's registration errors, including browser CORS.
  const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store", Pragma: "no-cache" });
  const origin = request.headers.get("Origin");
  if (origin) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Methods", "*");
    headers.set("Access-Control-Allow-Headers", "Authorization, *");
    headers.set("Access-Control-Expose-Headers", "WWW-Authenticate, Retry-After");
    headers.set("Access-Control-Max-Age", "86400");
  }
  return new Response(JSON.stringify({ error: "invalid_request", error_description: description }), { status, headers });
}

// Provider 0.x clones and buffers registration bodies. Give it only verified bytes.
export async function boundRegistrationBody(request, ctx) {
  if (parseInt(request.headers.get("Content-Length") || "0", 10) > MAX_REGISTRATION_BYTES) {
    if (request.body) ctx.waitUntil(request.body.cancel().catch(() => {}));
    return registrationError(request, 413, TOO_LARGE);
  }
  if (!request.body) return request;

  const reader = request.body.getReader();
  let bytes = new Uint8Array(0);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const nextSize = size + value.byteLength;
      if (nextSize > MAX_REGISTRATION_BYTES) {
        ctx.waitUntil(reader.cancel().catch(() => {}));
        return registrationError(request, 413, TOO_LARGE);
      }
      if (nextSize > bytes.length) {
        // Grow with the body and avoid retaining per-chunk objects for tiny reads.
        const capacity = Math.min(MAX_REGISTRATION_BYTES, Math.max(nextSize, bytes.length * 2));
        const expanded = new Uint8Array(capacity);
        expanded.set(bytes);
        bytes = expanded;
      }
      bytes.set(value, size);
      size = nextSize;
    }
  } catch {
    return registrationError(request, 400, "Invalid JSON payload");
  } finally {
    reader.releaseLock();
  }
  return new Request(request, { body: bytes.subarray(0, size) });
}
