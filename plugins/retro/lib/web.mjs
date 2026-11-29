// The plugin's page, its JSON API and its MCP endpoints, served on
// BANKAN_PLUGIN_PORT. BanKan proxies it at /plugins/retro/.

import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Invalid, readAll, summarize } from "./retros.mjs";
import { CATEGORIES, EFFORTS } from "./taxonomy.mjs";
import { TOOLS, callTool, submit } from "./tools.mjs";

const PAGE = fileURLToPath(new URL("../page.html", import.meta.url));

export function serve({ api, dataDir, port, claudeDir }) {
  const ctx = { api, dataDir, claudeDir };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const json = (code, body) => {
      res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    const body = async () => {
      let text = "";
      for await (const chunk of req) {
        text += chunk;
        if (text.length > 1 << 20) throw new Invalid("Request is too large");
      }
      try {
        return text ? JSON.parse(text) : {};
      } catch {
        throw new Invalid("Body must be JSON");
      }
    };
    try {
      const route = `${req.method} ${url.pathname}`;
      if (route === "GET /") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
        return res.end(readFileSync(PAGE));
      }
      if (route === "GET /mcp/tools") return json(200, { tools: TOOLS });
      if (route === "POST /mcp/call") return json(200, { text: await callTool(ctx, await body()) });
      if (route === "GET /api/summary") {
        const days = Number(url.searchParams.get("days")) || null;
        const summary = summarize(readAll(dataDir), { project: url.searchParams.get("project") || null, days });
        return json(200, { ...summary, efforts: EFFORTS, taxonomy: CATEGORIES });
      }
      // For agents without MCP: the same fields as submit_retro, plus an optional `agent`
      // and `session` (a Claude Code session id, to attach its usage).
      if (route === "POST /api/retros") {
        const { agent, session, ...args } = await body();
        return json(201, await submit({ ...ctx, args, session, agent: typeof agent === "string" ? agent.slice(0, 40) : undefined }));
      }
      return json(404, { error: "not found" });
    } catch (e) {
      if (e instanceof Invalid) return json(400, { error: e.message });
      console.error(e);
      return json(e.status === 0 ? 502 : 500, { error: e.message });
    }
  });
  server.listen(port, "127.0.0.1");
  return server;
}
