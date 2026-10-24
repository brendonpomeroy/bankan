// Reuse the full Bankan ticket editor inside Runner's independently updated pane.
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MutationCache, QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api } from "./api";
import TicketPanel from "./components/TicketPanel";
import { toast } from "./ui";
import "./styles.css";
import "./runner-ticket.css";

const id = new URLSearchParams(location.search).get("ticket") ?? "";
const projectKey = (ticket: string) => ticket.slice(0, ticket.lastIndexOf("-")).toUpperCase();
const close = () => window.parent.postMessage({ type: "bankan:close-ticket" }, location.origin);
const client = new QueryClient({ mutationCache: new MutationCache({ onError: (e, _v, _c, m) => !m.meta?.quiet && toast(e.message) }), defaultOptions: { queries: { staleTime: 5000, refetchOnWindowFocus: true, retry: 1 } } });

function Pane() {
  const { key = "" } = useParams();
  const [params] = useSearchParams();
  const ticket = params.get("ticket") ?? "";
  const navigate = useNavigate();
  const project = useQuery({queryKey:["project",key], queryFn:()=>api.project(key)});
  const open = (next: string) => navigate(`/p/${projectKey(next)}?ticket=${encodeURIComponent(next)}`);
  useEffect(() => {
    const theme = () => { const t = window.parent.document.documentElement.getAttribute("data-theme"); if(t) document.documentElement.setAttribute("data-theme",t); else document.documentElement.removeAttribute("data-theme"); };
    theme(); const observer = new MutationObserver(theme); observer.observe(window.parent.document.documentElement,{attributes:true,attributeFilter:["data-theme"]});
    const events = new EventSource("/api/events"); events.onmessage = () => client.invalidateQueries();
    return () => { observer.disconnect(); events.close(); };
  },[]);
  return <div onClickCapture={e=>{
    const a=(e.target as HTMLElement).closest("a");
    if(!a || e.button!==0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const url=new URL(a.href,location.href);
    if(url.origin!==location.origin) return;
    const target=url.pathname.match(/^\/t\/([^/]+)$/)?.[1];
    if(target) {e.preventDefault();e.stopPropagation();open(decodeURIComponent(target));}
    else if(url.pathname.startsWith("/p/")) {e.preventDefault();e.stopPropagation();window.top!.location.href=url.href;}
  }}>
    {project.data ? <TicketPanel key={ticket} id={ticket} project={project.data} onClose={close} onOpen={open}/> : <div className="page"><button onClick={close}>Close ticket</button><p>{project.error ? project.error.message : "Loading ticket…"}</p></div>}
  </div>;
}
createRoot(document.getElementById("root")!).render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[`/p/${projectKey(id)}?ticket=${encodeURIComponent(id)}`]}><Routes><Route path="/p/:key" element={<Pane/>}/></Routes></MemoryRouter></QueryClientProvider>);
