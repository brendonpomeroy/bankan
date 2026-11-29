// The little of BanKan's REST API this plugin needs.

export function client(url, token) {
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  async function get(path) {
    let res;
    try {
      res = await fetch(`${url}/api${path}`, { headers, signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      throw Object.assign(new Error(`BanKan isn't reachable at ${url} (${e.cause?.code ?? e.message})`), { status: 0 });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error ?? `HTTP ${res.status}`), { status: res.status });
    return data;
  }
  return { ticket: (id) => get(`/tickets/${encodeURIComponent(id)}`) };
}
