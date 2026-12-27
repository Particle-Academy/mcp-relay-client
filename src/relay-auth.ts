/** A run starts with headers. Only an explicit legacy option can change that. */
export function relayAuthFetch(
  authorization: string,
  allowQueryFallback: boolean,
  warn: (message: string) => void,
  fetchImpl: typeof fetch = fetch,
): typeof fetch {
  const headerOrigins = new Set<string>();
  const legacyOrigins = new Set<string>();
  const token = authorization.slice("Bearer ".length);
  let warned = false;
  return async (input, init) => {
    const address = new URL(String(input));
    const origin = address.origin;
    const header = !legacyOrigins.has(origin) || headerOrigins.has(origin);
    const request = async (useHeader: boolean): Promise<Response> => {
      const target = new URL(address);
      const headers = new Headers(init?.headers);
      if (useHeader) headers.set("authorization", authorization);
      else { headers.delete("authorization"); target.searchParams.set("token", token); }
      return fetchImpl(target, { ...init, headers, redirect: "manual" });
    };
    const response = await request(header);
    if (header && response.ok) headerOrigins.add(origin);
    if (response.status === 401 && /(?:^|,)\s*Bearer(?:\s|,|$)/i.test(response.headers.get("www-authenticate") ?? "")) {
      headerOrigins.add(origin);
      return response;
    }
    if (!header || response.status !== 401 || !allowQueryFallback || headerOrigins.has(origin) || init?.signal?.aborted) return response;
    await response.body?.cancel().catch(() => {});
    if (init?.signal?.aborted || headerOrigins.has(origin)) return response;
    legacyOrigins.add(origin);
    if (!warned) {
      warned = true;
      warn("warning: the session token is now sent in the request address, where servers and proxies may log it.");
    }
    return request(false);
  };
}
