// The agent never touches the database. It calls this server's own admin API with the signed-in
// admin's session, so every role check, validation rule, rate limit and audit entry still applies
// and it can never do more than the person using it.

const FORWARDED = ["authorization", "cookie", "x-csrf-token", "x-auth-mode", "origin"];

const pickAuth = (headers = {}) => {
  const out = {};
  for (const name of FORWARDED) if (headers[name]) out[name] = String(headers[name]);
  return out;
};

const createApi = ({ headers = {}, baseUrl, fetchImpl = fetch } = {}) => {
  const auth = pickAuth(headers);
  const base = (baseUrl || `http://127.0.0.1:${Number(process.env.PORT) || 5000}`).replace(/\/+$/, "");

  const request = async (method, path, body, { anonymous = false } = {}) => {
    const form = body instanceof FormData; // photos: fetch writes the content type itself
    const response = await fetchImpl(`${base}${path}`, {
      method,
      headers: {
        ...(anonymous ? {} : auth),
        ...(body === undefined || form ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined || form ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(form ? 180_000 : 60_000),
    });
    const data = await response.json().catch(() => ({}));
    return { ok: response.ok, status: response.status, data };
  };

  const call = async (method, path, body) => {
    const result = await request(method, path, body);
    if (!result.ok || result.data?.success === false) {
      const error = new Error(result.data?.message || `Request failed (${result.status}).`);
      error.statusCode = result.status;
      throw error;
    }
    return result.data;
  };

  return {
    request,
    get: (path) => call("GET", path),
    post: (path, body = {}) => call("POST", path, body),
    put: (path, body = {}) => call("PUT", path, body),
    patch: (path, body = {}) => call("PATCH", path, body),
    del: (path) => call("DELETE", path),
  };
};

module.exports = { createApi, pickAuth };
