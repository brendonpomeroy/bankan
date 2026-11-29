// The Runner's page and its small JSON API, served on BANKAN_PLUGIN_PORT.
// BanKan proxies it at /plugins/runner/ and shows it as a tab.

import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { artifactDirectory, readChunk, detail, liveChanges } from './artifacts.mjs';
import { pluginDir } from "./config.mjs";

export function serveWeb(runner, port, { listen = true } = {}) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const json = (code, body) => {
      res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    const body = async () => {
      let text = "";
      for await (const chunk of req) text += chunk;
      return text ? JSON.parse(text) : {};
    };
    try {
      const artifactMatch = /^\/api\/runs\/([a-zA-Z0-9-]{1,80})(?:\/(changes|files)(?:\/([a-zA-Z0-9_.-]+))?)?$/.exec(url.pathname);
      if (req.method === 'GET' && artifactMatch) {
        const [, id, action, name] = artifactMatch;
        try {
          if (!action) { const result = await detail(runner, id); return json(result ? 200 : 404, result ?? { error: 'run not found' }); }
          if (action === 'changes') { const result = await liveChanges(runner, id); return json(result ? 200 : 404, result ?? { error: 'run not found' }); }
          const dir = artifactDirectory(runner.dataDir, id);
          if (!dir || !name) return json(404, { error: 'artifact not found' });
          return json(200, readChunk(dir, name, Number(url.searchParams.get('offset') ?? 0)));
        } catch (e) { return json(e.code === 'ENOENT' ? 404 : 400, { error: e.message }); }
      }
      if (req.method === 'POST' && url.pathname === '/api/update') {
        try { return json(202, runner.requestUpdate((await body()).release)); }
        catch (e) { return json(400, { error: e.message }); }
      }
      const cm = /^\/api\/config\/projects\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
      if (cm && (req.method === "PUT" || req.method === "DELETE")) {
        try {
          if (req.method === "PUT") await runner.saveProject(cm[1], await body());
          else runner.removeProject(cm[1]);
        } catch (e) {
          return json(400, { error: e.message });
        }
        return json(200, { ok: true });
      }
      if (req.method === "PUT" && url.pathname === "/api/config/settings") {
        try {
          runner.saveSettings(await body());
        } catch (e) {
          return json(400, { error: e.message });
        }
        return json(200, { ok: true });
      }
      if (req.method === 'GET' && /^\/ticket-ui\/(?:runner-ticket\.html|assets\/[A-Za-z0-9_-]+\.(?:js|css))$/.test(url.pathname)) {
        const file = join(pluginDir(), url.pathname.slice(1));
        if (!existsSync(file)) return json(404, {error:'Ticket editor assets are not built'});
        const type = file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html';
        res.writeHead(200, {'content-type':type+'; charset=utf-8','cache-control':'no-cache','x-content-type-options':'nosniff'});
        return res.end(readFileSync(file));
      }
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
        return res.end(readFileSync(join(pluginDir(), "page.html")));
      }
      if (req.method === "GET" && url.pathname === "/api/state") return json(200, runner.snapshot());
      if (req.method === "POST" && url.pathname === "/api/pause") {
        runner.pause(url.searchParams.get("reason"));
        return json(200, { ok: true });
      }
      if (req.method === "POST" && url.pathname === "/api/resume") {
        runner.resume();
        return json(200, { ok: true });
      }
      const tm = /^\/api\/projects\/([A-Za-z0-9_-]+)\/trust$/.exec(url.pathname);
      if (req.method === "POST" && tm) {
        try { return json(200, { ok: true, trusted: runner.trustProject(tm[1]) }); }
        catch (e) { return json(400, { error: e.message }); }
      }
      const m = /^\/api\/projects\/([A-Za-z0-9_-]+)\/(play|stop)$/.exec(url.pathname);
      if (req.method === "POST" && m) {
        try {
          runner.setPlaying(m[1], m[2] === "play");
        } catch (e) {
          return json(400, { error: e.message });
        }
        return json(200, { ok: true });
      }
      if (req.method === "GET" && url.pathname === "/api/worktrees") {
        if (url.searchParams.get('refresh') === '1' || !runner.lastWorktrees) runner.startWorktreeScan();
        return json(200, runner.worktreeSnapshot());
      }
      if (req.method === "POST" && url.pathname === "/api/worktrees/clean") {
        const input = await body();
        if (input.paths != null && (!Array.isArray(input.paths) || input.paths.some((p) => typeof p !== "string"))) return json(400, { error: "paths must be a list of folders" });
        return json(200, await runner.cleanWorktrees({ paths: input.paths ?? null }));
      }
      if (req.method === "POST" && url.pathname === "/api/tick") {
        await runner.tick();
        return json(200, { ok: true });
      }
      json(404, { error: "not found" });
    } catch (e) {
      json(500, { error: e.message });
    }
  });
  if (listen) server.listen(port, "127.0.0.1");
  return server;
}
