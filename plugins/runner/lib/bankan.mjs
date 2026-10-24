// A small client for the BanKan daemon's REST API and change feed.
// With BANKAN_PLUGIN_TOKEN set, every write is attributed to the Runner.

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function client(url, token) {
  const headers = token ? { authorization: `Bearer ${token}` } : {};

  async function call(method, path, body) {
    let res;
    try {
      res = await fetch(`${url}/api${path}`, {
        method,
        headers: body === undefined ? headers : { ...headers, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      throw new ApiError(`BanKan isn't reachable at ${url} (${e.cause?.code ?? e.message})`, 0);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(data.error ?? `HTTP ${res.status}`, res.status);
    return data;
  }

  return {
    url,
    call,
    project: (key) => call("GET", `/projects/${key}`),
    updateProject: (key, patch) => call("PATCH", `/projects/${key}`, patch),
    tickets: (key) => call("GET", `/projects/${key}/tickets`),
    ticket: (id) => call("GET", `/tickets/${id}`),
    update: (id, patch) => call("PATCH", `/tickets/${id}`, patch),
    comment: (id, body) => call("POST", `/tickets/${id}/comments`, { body }),
    claim: (id, leaseSeconds) => call("POST", `/tickets/${id}/claim`, { lease_seconds: leaseSeconds }),
    heartbeat: (id, leaseSeconds) => call("POST", `/tickets/${id}/heartbeat`, { lease_seconds: leaseSeconds }),
    release: (id, status) => call("POST", `/tickets/${id}/release`, status ? { status } : {}),

    /** Calls `onEvent` for each change-feed event until `signal` aborts, reconnecting as needed. */
    async follow(kinds, onEvent, signal) {
      while (!signal.aborted) {
        try {
          const res = await fetch(`${url}/api/events?kinds=${kinds.join(",")}`, { headers, signal });
          if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
          // A reconnect may have missed events, so let the caller resync.
          onEvent({ kind: "resync", action: "connected" });
          const decoder = new TextDecoder();
          let buf = "";
          for await (const chunk of res.body) {
            buf += decoder.decode(chunk, { stream: true });
            let i;
            while ((i = buf.indexOf("\n\n")) >= 0) {
              const block = buf.slice(0, i);
              buf = buf.slice(i + 2);
              const data = block
                .split("\n")
                .filter((l) => l.startsWith("data:"))
                .map((l) => l.slice(5).trim())
                .join("\n");
              if (data) {
                try {
                  onEvent(JSON.parse(data));
                } catch {}
              }
            }
          }
        } catch (e) {
          if (signal.aborted) return;
        }
        await new Promise((r) => setTimeout(r, 3000));
      }
    },
  };
}
