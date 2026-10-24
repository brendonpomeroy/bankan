import { useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { api } from "../api";

/** A plugin's own page, served by the plugin through the daemon at /plugins/<name>/. */
export default function PluginPage() {
  const { name = "" } = useParams();
  const { data } = useQuery({ queryKey: ["plugins"], queryFn: api.plugins, staleTime: Infinity });
  const plugin = data?.plugins.find((p) => p.name === name);
  if (!data) return <div className="page faint">Loading…</div>;
  if (!plugin?.ui) {
    return (
      <div className="page">
        <h1>No plugin page for {name}</h1>
        <p className="muted">Plugins with a page are listed in Settings.</p>
      </div>
    );
  }
  const path = plugin.ui.path.replace(/^\//, "");
  return <iframe key={name} className="plugin-frame" title={plugin.ui.tab} src={`/plugins/${name}/${path}`} />;
}
