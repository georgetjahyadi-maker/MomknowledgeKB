import { useState, useEffect, useCallback, useRef } from "react";
import { useLocation } from "wouter";
import {
  ArrowLeft,
  Plus,
  Trash2,
  RefreshCw,
  FileText,
  Globe,
  CheckSquare,
  Square,
  Loader2,
  Search,
  ChevronLeft,
  ChevronRight,
  AlertTriangle,
  CheckCircle,
  XCircle,
  Download,
  Filter,
  UploadCloud,
  X,
} from "lucide-react";

const BASE_URL = import.meta.env.BASE_URL ?? "/";
const apiBase = (() => {
  const base = BASE_URL.endsWith("/") ? BASE_URL.slice(0, -1) : BASE_URL;
  return `${base}/api`;
})();

function api(path: string) {
  return `${apiBase}${path}`;
}

const ADMIN_API_KEY = import.meta.env.VITE_ADMIN_API_KEY ?? "";
const STREAM_INTERRUPTED = "Connection ended before completion was confirmed. The server may still be processing. Refresh status and pending documents before retrying.";

function apiFetch(url: string, options?: RequestInit): Promise<Response> {
  return fetch(url, {
    ...options,
    headers: {
      ...(options?.headers as Record<string, string> | undefined),
      ...(ADMIN_API_KEY ? { Authorization: `Bearer ${ADMIN_API_KEY}` } : {}),
    },
  });
}

interface KbStatus {
  websiteCrawler?: "html" | "javascript";
  documentCount: number;
  chunkCount: number;
  graphNodeCount: number;
  graphEdgeCount: number;
  lastIngestedAt: string | null;
  status: string;
}

interface KbSource {
  id: number;
  name: string;
  url: string;
  defaultDepth: number;
  lastScannedAt: string | null;
}

interface DiscoveredResource {
  url: string;
  type: "page" | "pdf" | "docx";
  title?: string;
  contentLength?: number;
  alreadyIngested: boolean;
}

interface KbDocument {
  id: number;
  url: string;
  title: string | null;
  type: string;
  lastCrawledAt: string | null;
  createdAt: string;
  chunkCount: number;
}

interface KbSourceStats {
  docCount: number;
  pageCount: number;
  pdfCount: number;
  lastIngestedAt: string | null;
}

interface PendingScanResults {
  scannedAt: string | null;
  total: number;
  pendingCount: number;
  resources: DiscoveredResource[];
}

type Tab = "sources" | "ingest" | "upload" | "library";

type DocPhase =
  | "queued"
  | "downloading"
  | "extracting"
  | "chunking"
  | "embedding"
  | "graphing"
  | "done"
  | "failed";

interface DocStatus {
  phase: DocPhase;
  chunkCount?: number;
  message?: string;
}

function formatDate(iso: string | null): string {
  if (!iso) return "Never";
  return new Date(iso).toLocaleString();
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function StatsBar({ status, onRefresh }: { status: KbStatus | null; onRefresh: () => void }) {
  if (!status) {
    return (
      <div className="flex items-center gap-2 px-4 py-3 bg-muted/40 rounded-xl border border-border text-sm text-muted-foreground">
        <Loader2 className="w-4 h-4 animate-spin" /> Loading stats…
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-4 px-4 py-3 bg-muted/40 rounded-xl border border-border text-sm">
      <StatPill label="Documents" value={status.documentCount} />
      <StatPill label="Chunks" value={status.chunkCount} />
      <StatPill label="Graph Nodes" value={status.graphNodeCount} />
      <StatPill label="Graph Edges" value={status.graphEdgeCount} />
      <div className="text-muted-foreground ml-auto flex items-center gap-2">
        <span>Last Ingested: {formatDate(status.lastIngestedAt)}</span>
        <button
          onClick={onRefresh}
          className="text-muted-foreground hover:text-foreground transition-colors"
          title="Refresh stats"
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}

function StatPill({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="text-muted-foreground">{label}:</span>
      <span className="font-semibold text-foreground">{value.toLocaleString()}</span>
    </div>
  );
}

function SourceDetailPanel({
  source,
  onScanSource,
  onIngestPending,
  onIngestComplete,
}: {
  source: KbSource;
  onScanSource: (url: string, depth: number, sourceId: number) => void;
  onIngestPending: (resources: DiscoveredResource[], sourceId: number) => void;
  onIngestComplete: () => void;
}) {
  const [stats, setStats] = useState<KbSourceStats | null>(null);
  const [pending, setPending] = useState<PendingScanResults | null>(null);
  const [docs, setDocs] = useState<KbDocument[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [reingesting, setReingesting] = useState(false);
  const [reingestProgress, setReingestProgress] = useState(0);
  const [reingestDocStatuses, setReingestDocStatuses] = useState<Map<string, DocStatus>>(new Map());
  const [reingestSummary, setReingestSummary] = useState<{ total: number; succeeded: number; failed: number } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const LIMIT = 10;

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [statsRes, docsRes, pendingRes] = await Promise.all([
        apiFetch(api(`/kb/sources/${source.id}`)),
        apiFetch(api(`/kb/sources/${source.id}/documents?page=${page}&limit=${LIMIT}`)),
        apiFetch(api(`/kb/sources/${source.id}/pending`)),
      ]);
      if (statsRes.ok) {
        const d = await statsRes.json();
        setStats({
          docCount: d.docCount ?? 0,
          pageCount: d.pageCount ?? 0,
          pdfCount: d.pdfCount ?? 0,
          lastIngestedAt: d.lastIngestedAt ?? null,
        });
      }
      if (docsRes.ok) {
        const d = await docsRes.json();
        setDocs(d.data ?? []);
        setTotal(d.pagination?.total ?? 0);
        setTotalPages(d.pagination?.totalPages ?? 1);
      }
      if (pendingRes.ok) {
        const d = await pendingRes.json();
        setPending(d);
      }
    } finally {
      setLoading(false);
    }
  }, [source.id, page]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    return () => { if (abortRef.current) abortRef.current.abort(); };
  }, []);

  async function handleReingest() {
    if (reingesting) return;
    if (!confirm(`Re-ingest all ${total} documents from this source? Each document will be re-fetched and re-processed. This may take several minutes.`)) return;

    setReingesting(true);
    setReingestSummary(null);
    setReingestProgress(0);
    setReingestDocStatuses(new Map());

    const ctrl = new AbortController();
    abortRef.current = ctrl;

    let succeededCount = 0;
    let failedCount = 0;
    let totalCount = total;
    let completed = false;

    try {
      const res = await apiFetch(api(`/kb/sources/${source.id}/reingest`), {
        method: "POST",
        signal: ctrl.signal,
      });

      if (!res.ok) {
        const data = await res.json();
        alert(data.error ?? "Re-ingest failed");
        setReingesting(false);
        return;
      }

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          let evt: Record<string, unknown>;
          try { evt = JSON.parse(line.slice(6)); } catch { continue; }

          const evtType = evt.type as string;
          const evtUrl = evt.url as string;

          if (evt.totalUrls != null) totalCount = evt.totalUrls as number;

          if (evtUrl && ["downloading", "extracting", "chunking", "embedding", "graphing"].includes(evtType)) {
            setReingestDocStatuses((prev) => {
              const next = new Map(prev);
              next.set(evtUrl, { phase: evtType as DocPhase });
              return next;
            });
          } else if (evtType === "done") {
            succeededCount++;
            setReingestDocStatuses((prev) => {
              const next = new Map(prev);
              next.set(evtUrl, { phase: "done", chunkCount: evt.chunkCount as number });
              return next;
            });
            setReingestProgress((succeededCount + failedCount) / Math.max(totalCount, 1));
          } else if (evtType === "failed") {
            failedCount++;
            setReingestDocStatuses((prev) => {
              const next = new Map(prev);
              next.set(evtUrl, { phase: "failed", message: evt.message as string });
              return next;
            });
            setReingestProgress((succeededCount + failedCount) / Math.max(totalCount, 1));
          } else if (evtType === "complete") {
            completed = true;
            setReingestSummary({ total: totalCount, succeeded: succeededCount, failed: failedCount });
            setReingestProgress(1);
            onIngestComplete();
            loadData();
          } else if (evtType === "error") {
            throw new Error(String(evt.message ?? "Re-ingestion failed"));
          }
        }
      }
      if (!completed) throw new Error(STREAM_INTERRUPTED);
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return;
      alert(err instanceof Error ? err.message : STREAM_INTERRUPTED);
      onIngestComplete();
      loadData();
    } finally {
      setReingesting(false);
      abortRef.current = null;
    }
  }

  function reingestPhaseLabel(status: DocStatus): string {
    switch (status.phase) {
      case "queued": return "Queued";
      case "downloading": return "Downloading…";
      case "extracting": return "Extracting…";
      case "chunking": return "Chunking…";
      case "embedding": return "Embedding…";
      case "graphing": return "Building graph…";
      case "done": return `Done${status.chunkCount != null ? ` (${status.chunkCount} chunks)` : ""}`;
      case "failed": return `Failed${status.message ? `: ${status.message}` : ""}`;
    }
  }

  return (
    <div className="border-t border-border bg-muted/20 px-4 py-4 space-y-4">
      {stats && (
        <div className="flex flex-wrap gap-4 text-sm">
          <span className="text-muted-foreground">
            <span className="font-medium text-foreground">{stats.docCount}</span> documents
            ({stats.pageCount} pages, {stats.pdfCount} PDFs)
          </span>
          <span className="text-muted-foreground">Last ingested: {formatDate(stats.lastIngestedAt)}</span>
        </div>
      )}

      {pending && pending.scannedAt && (
        <div className="flex items-center justify-between gap-3 px-3 py-2.5 rounded-lg bg-muted/40 border border-border text-sm">
          <span className="text-muted-foreground">
            Last scan: <span className="text-foreground">{formatDate(pending.scannedAt)}</span>
            {" · "}
            <span className="text-foreground">{pending.total}</span> found
            {pending.pendingCount > 0 && (
              <> · <span className="text-amber-600 dark:text-amber-400 font-medium">{pending.pendingCount} pending</span></>
            )}
            {pending.pendingCount === 0 && (
              <> · <span className="text-green-600 dark:text-green-400">all ingested</span></>
            )}
          </span>
          {pending.pendingCount > 0 && (
            <button
              onClick={() => onIngestPending(pending.resources, source.id)}
              disabled={reingesting}
              className="shrink-0 flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg bg-primary text-primary-foreground hover:opacity-90 disabled:opacity-50 transition-opacity"
            >
              <Download className="w-3 h-3" />
              Ingest Pending ({pending.pendingCount})
            </button>
          )}
        </div>
      )}

      <div className="flex items-center gap-2">
        <button
          onClick={() => onScanSource(source.url, source.defaultDepth, source.id)}
          disabled={reingesting}
          className="flex items-center gap-1.5 text-sm px-3 py-1.5 rounded-lg border border-border hover:bg-accent disabled:opacity-50 transition-colors"
        >
          <Search className="w-3.5 h-3.5" />
          Rescan for New Content
        </button>
        <button
          onClick={handleReingest}
          disabled={reingesting || total === 0}
          className="flex items-center gap-1.5 text-sm px-3 py-1.5 rounded-lg border border-border hover:bg-accent disabled:opacity-50 transition-colors"
        >
          {reingesting ? (
            <><Loader2 className="w-3.5 h-3.5 animate-spin" /> Re-ingesting…</>
          ) : (
            <><RefreshCw className="w-3.5 h-3.5" /> Re-ingest All</>
          )}
        </button>
      </div>

      {reingesting && (
        <div className="space-y-2">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Re-ingesting…</span>
            <span>{Math.round(reingestProgress * 100)}%</span>
          </div>
          <div className="h-2 rounded-full bg-muted overflow-hidden">
            <div
              className="h-full rounded-full bg-primary transition-all duration-500"
              style={{ width: `${Math.round(reingestProgress * 100)}%` }}
            />
          </div>
          <div className="max-h-32 overflow-y-auto space-y-1">
            {Array.from(reingestDocStatuses.entries()).map(([url, status]) => (
              <div key={url} className="flex items-center gap-2 text-xs">
                <span className="truncate flex-1 text-muted-foreground">{url.split("/").pop() || url}</span>
                <span className={
                  status.phase === "done" ? "text-green-600" :
                  status.phase === "failed" ? "text-destructive" :
                  "text-muted-foreground"
                }>
                  {reingestPhaseLabel(status)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {reingestSummary && !reingesting && (
        <div className={`flex items-center gap-3 px-3 py-2 rounded-lg border text-sm ${
          reingestSummary.failed > 0
            ? "bg-yellow-50 dark:bg-yellow-900/20 border-yellow-200 dark:border-yellow-800"
            : "bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800"
        }`}>
          <CheckCircle className={`w-4 h-4 shrink-0 ${reingestSummary.failed > 0 ? "text-yellow-600" : "text-green-600"}`} />
          <span className={reingestSummary.failed > 0 ? "text-yellow-800 dark:text-yellow-300" : "text-green-800 dark:text-green-300"}>
            Re-ingestion complete: {reingestSummary.succeeded} succeeded
            {reingestSummary.failed > 0 ? `, ${reingestSummary.failed} failed` : ""} of {reingestSummary.total} documents.
          </span>
        </div>
      )}

      {loading ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground py-4 justify-center">
          <Loader2 className="w-4 h-4 animate-spin" /> Loading documents…
        </div>
      ) : docs.length === 0 ? (
        <p className="text-sm text-muted-foreground">No documents found for this source.</p>
      ) : (
        <>
          <div className="border border-border rounded-lg overflow-hidden">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/40">
                  <th className="text-left px-3 py-2 font-medium text-muted-foreground">Title / URL</th>
                  <th className="text-left px-3 py-2 font-medium text-muted-foreground">Type</th>
                  <th className="text-left px-3 py-2 font-medium text-muted-foreground">Chunks</th>
                  <th className="text-left px-3 py-2 font-medium text-muted-foreground">Date</th>
                </tr>
              </thead>
              <tbody>
                {docs.map((doc) => (
                  <tr key={doc.id} className="border-b border-border last:border-0 hover:bg-muted/10">
                    <td className="px-3 py-2 max-w-xs">
                      <a
                        href={doc.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-medium text-foreground hover:text-primary transition-colors line-clamp-1 text-sm"
                      >
                        {doc.title || doc.url.split("/").pop() || doc.url}
                      </a>
                      <p className="text-xs text-muted-foreground truncate">{doc.url}</p>
                    </td>
                    <td className="px-3 py-2">
                      <span className="flex items-center gap-1">
                        {doc.type === "pdf" ? (
                          <FileText className="w-3 h-3 text-red-500" />
                        ) : (
                          <Globe className="w-3 h-3 text-blue-500" />
                        )}
                        <span className="text-xs text-muted-foreground uppercase">{doc.type}</span>
                      </span>
                    </td>
                    <td className="px-3 py-2 text-muted-foreground text-sm">{doc.chunkCount}</td>
                    <td className="px-3 py-2 text-muted-foreground text-xs">{formatDate(doc.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {totalPages > 1 && (
            <div className="flex items-center justify-between">
              <button
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page === 1}
                className="flex items-center gap-1 text-xs px-2.5 py-1.5 rounded-lg border border-border hover:bg-accent disabled:opacity-50 transition-colors"
              >
                <ChevronLeft className="w-3.5 h-3.5" /> Prev
              </button>
              <span className="text-xs text-muted-foreground">
                Page {page} of {totalPages} ({total} docs total)
              </span>
              <button
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                disabled={page === totalPages}
                className="flex items-center gap-1 text-xs px-2.5 py-1.5 rounded-lg border border-border hover:bg-accent disabled:opacity-50 transition-colors"
              >
                Next <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function SourcesTab({
  onScanSource,
  onIngestPending,
  refreshSignal,
  onIngestComplete,
}: {
  onScanSource: (url: string, depth: number, sourceId: number) => void;
  onIngestPending: (resources: DiscoveredResource[], sourceId: number) => void;
  refreshSignal: number;
  onIngestComplete: () => void;
}) {
  const [sources, setSources] = useState<KbSource[]>([]);
  const [loading, setLoading] = useState(true);
  const [showAdd, setShowAdd] = useState(false);
  const [addName, setAddName] = useState("");
  const [addUrl, setAddUrl] = useState("");
  const [addDepth, setAddDepth] = useState(2);
  const [addError, setAddError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [expandedId, setExpandedId] = useState<number | null>(null);

  const loadSources = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch(api("/kb/sources"));
      if (res.ok) setSources(await res.json());
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSources();
  }, [loadSources, refreshSignal]);

  async function handleAdd(e: React.FormEvent) {
    e.preventDefault();
    setAddError(null);
    setAdding(true);
    try {
      const res = await apiFetch(api("/kb/sources"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: addName, url: addUrl, defaultDepth: addDepth }),
      });
      if (!res.ok) {
        const data = await res.json();
        setAddError(data.error ?? "Failed to add source");
        return;
      }
      setAddName("");
      setAddUrl("");
      setAddDepth(2);
      setShowAdd(false);
      loadSources();
    } finally {
      setAdding(false);
    }
  }

  async function handleDelete(id: number) {
    if (!confirm("Remove this source entry? This does not delete ingested documents.")) return;
    setDeletingId(id);
    try {
      await apiFetch(api(`/kb/sources/${id}`), { method: "DELETE" });
      setSources((s) => s.filter((src) => src.id !== id));
      if (expandedId === id) setExpandedId(null);
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold text-foreground">Source Websites</h2>
        <button
          onClick={() => setShowAdd((s) => !s)}
          className="flex items-center gap-1.5 text-sm px-3 py-1.5 rounded-lg bg-primary text-primary-foreground hover:opacity-90 transition-opacity"
        >
          <Plus className="w-4 h-4" />
          Add Source
        </button>
      </div>

      {showAdd && (
        <form
          onSubmit={handleAdd}
          className="border border-border rounded-xl p-4 bg-card space-y-3"
        >
          <h3 className="text-sm font-medium text-foreground">New Source</h3>
          {addError && (
            <p className="text-xs text-destructive bg-destructive/10 px-3 py-2 rounded-lg">
              {addError}
            </p>
          )}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-muted-foreground mb-1 block">Name</label>
              <input
                value={addName}
                onChange={(e) => setAddName(e.target.value)}
                required
                placeholder="MOM Employment Practices"
                className="w-full text-sm px-3 py-1.5 rounded-lg border border-border bg-background focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary/50"
              />
            </div>
            <div>
              <label className="text-xs text-muted-foreground mb-1 block">Base URL</label>
              <input
                value={addUrl}
                onChange={(e) => setAddUrl(e.target.value)}
                required
                type="url"
                placeholder="https://www.mom.gov.sg/employment-practices"
                className="w-full text-sm px-3 py-1.5 rounded-lg border border-border bg-background focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary/50"
              />
            </div>
          </div>
          <div>
            <label className="text-xs text-muted-foreground mb-1 block">Scan Depth</label>
            <select
              value={addDepth}
              onChange={(e) => setAddDepth(parseInt(e.target.value, 10))}
              className="text-sm px-3 py-1.5 rounded-lg border border-border bg-background focus:outline-none focus:ring-2 focus:ring-primary/20"
            >
              <option value={1}>1 — Base page only</option>
              <option value={2}>2 — One level deep</option>
              <option value={3}>3 — Two levels deep</option>
            </select>
          </div>
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={adding}
              className="flex items-center gap-1.5 text-sm px-3 py-1.5 rounded-lg bg-primary text-primary-foreground hover:opacity-90 disabled:opacity-60 transition-opacity"
            >
              {adding ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
              Save
            </button>
            <button
              type="button"
              onClick={() => setShowAdd(false)}
              className="text-sm px-3 py-1.5 rounded-lg border border-border hover:bg-accent transition-colors"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground py-8 justify-center">
          <Loader2 className="w-4 h-4 animate-spin" /> Loading sources…
        </div>
      ) : sources.length === 0 ? (
        <div className="text-center text-sm text-muted-foreground py-12 border border-dashed border-border rounded-xl">
          No sources added yet. Click "Add Source" to get started.
        </div>
      ) : (
        <div className="border border-border rounded-xl overflow-hidden">
          {sources.map((src) => (
            <div key={src.id} className="border-b border-border last:border-0">
              <div
                className="flex items-center gap-3 px-4 py-3 hover:bg-muted/20 cursor-pointer select-none"
                onClick={() => setExpandedId(expandedId === src.id ? null : src.id)}
              >
                <ChevronRight
                  className={`w-4 h-4 text-muted-foreground transition-transform shrink-0 ${
                    expandedId === src.id ? "rotate-90" : ""
                  }`}
                />
                <div className="flex-1 min-w-0">
                  <div className="font-medium text-foreground text-sm">{src.name}</div>
                  <a
                    href={src.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(e) => e.stopPropagation()}
                    className="text-xs text-primary hover:underline truncate block max-w-sm"
                  >
                    {src.url}
                  </a>
                </div>
                <div className="text-xs text-muted-foreground shrink-0">Depth: {src.defaultDepth}</div>
                <div className="text-xs text-muted-foreground shrink-0 hidden md:block">
                  {formatDate(src.lastScannedAt)}
                </div>
                <div
                  className="flex items-center gap-2 shrink-0"
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    onClick={() => handleDelete(src.id)}
                    disabled={deletingId === src.id}
                    className="text-destructive hover:text-destructive/80 disabled:opacity-50 transition-colors"
                    title="Remove source"
                  >
                    {deletingId === src.id ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Trash2 className="w-4 h-4" />
                    )}
                  </button>
                </div>
              </div>
              {expandedId === src.id && (
                <SourceDetailPanel
                  source={src}
                  onScanSource={onScanSource}
                  onIngestPending={onIngestPending}
                  onIngestComplete={onIngestComplete}
                />
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function IngestTab({
  prefillUrl,
  prefillDepth,
  prefillSourceId,
  prefillResources,
  onClearPrefill,
  onIngestComplete,
}: {
  prefillUrl: string;
  prefillDepth: number;
  prefillSourceId?: number;
  prefillResources?: DiscoveredResource[] | null;
  onClearPrefill: () => void;
  onIngestComplete: () => void;
}) {
  const [url, setUrl] = useState(prefillUrl);
  const [depth, setDepth] = useState(prefillDepth);
  const [activeSourceId, setActiveSourceId] = useState<number | null>(prefillSourceId ?? null);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanInfo, setScanInfo] = useState<string | null>(null);
  const [scanLiveResources, setScanLiveResources] = useState<DiscoveredResource[]>([]);
  const [resources, setResources] = useState<DiscoveredResource[]>([]);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [ingesting, setIngesting] = useState(false);
  const [docStatuses, setDocStatuses] = useState<Map<string, DocStatus>>(new Map());
  const [overallProgress, setOverallProgress] = useState(0);
  const [ingestSummary, setIngestSummary] = useState<{
    total: number;
    succeeded: number;
  } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const autoScannedRef = useRef(false);
  const [regraphing, setRegraphing] = useState(false);
  const [regraphLines, setRegraphLines] = useState<string[]>([]);
  const [regraphProgress, setRegraphProgress] = useState<{ processed: number; total: number } | null>(null);
  const [regraphDone, setRegraphDone] = useState(false);
  const regraphAbortRef = useRef<AbortController | null>(null);

  // Handle prefill from scan results (bypass auto-scan)
  useEffect(() => {
    if (prefillResources && prefillResources.length > 0) {
      setResources(prefillResources);
      setScanLiveResources([]);
      setScanError(null);
      setIngestSummary(null);
      setDocStatuses(new Map());
      const newSelected = new Set<number>();
      prefillResources.forEach((item, idx) => {
        if (!item.alreadyIngested && item.type !== "docx") newSelected.add(idx);
      });
      setSelected(newSelected);
      autoScannedRef.current = true;
      onClearPrefill();
    }
  }, [prefillResources]);

  useEffect(() => {
    if (prefillUrl && prefillUrl !== url) {
      setUrl(prefillUrl);
      setDepth(prefillDepth);
      setActiveSourceId(prefillSourceId ?? null);
      autoScannedRef.current = false;
    }
  }, [prefillUrl, prefillDepth, prefillSourceId]);

  useEffect(() => {
    if (prefillUrl && !autoScannedRef.current && url === prefillUrl) {
      autoScannedRef.current = true;
      doScan(prefillUrl, prefillDepth);
    }
  }, [url]);

  useEffect(() => {
    return () => {
      if (abortRef.current) abortRef.current.abort();
    };
  }, []);

  async function doScan(scanUrl: string, scanDepth: number) {
    setScanError(null);
    setScanInfo(null);
    setResources([]);
    setScanLiveResources([]);
    setSelected(new Set());
    setDocStatuses(new Map());
    setIngestSummary(null);
    setScanning(true);
    onClearPrefill();
    let completed = false;

    try {
      const res = await apiFetch(api("/kb/scan-url"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: scanUrl, depth: scanDepth }),
      });

      if (!res.ok || !res.body) {
        let errMsg = "Scan failed";
        try { const d = await res.json(); errMsg = d.error ?? errMsg; } catch {}
        setScanError(errMsg);
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          let evt: Record<string, unknown>;
          try { evt = JSON.parse(line.slice(6)); } catch { continue; }

          if (evt.type === "info") {
            setScanInfo(String(evt.message ?? ""));
          } else if (evt.type === "found") {
            const resource = evt.resource as DiscoveredResource;
            setScanLiveResources((prev) => [...prev, resource]);
          } else if (evt.type === "complete") {
            completed = true;
            const found = (evt.resources ?? []) as DiscoveredResource[];
            setResources(found);
            setScanLiveResources([]);
            const newSelected = new Set<number>();
            found.forEach((item, idx) => {
              if (!item.alreadyIngested && item.type !== "docx") newSelected.add(idx);
            });
            setSelected(newSelected);
          } else if (evt.type === "error") {
            throw new Error(String(evt.message ?? "Scan failed"));
          }
        }
      }
      if (!completed) throw new Error(STREAM_INTERRUPTED);
    } catch (error) {
      setScanError(error instanceof Error ? error.message : STREAM_INTERRUPTED);
    } finally {
      setScanning(false);
      setScanLiveResources([]);
    }
  }

  async function handleRegraph() {
    if (regraphing) return;
    if (!confirm("This will rebuild all entity relationships from every stored document. It may take several minutes. Continue?")) return;

    setRegraphing(true);
    setRegraphLines([]);
    setRegraphProgress(null);
    setRegraphDone(false);

    const ctrl = new AbortController();
    regraphAbortRef.current = ctrl;
    let completed = false;

    try {
      const res = await apiFetch(api("/kb/regraph"), {
        method: "POST",
        signal: ctrl.signal,
      });

      if (!res.ok) {
        const data = await res.json();
        setRegraphLines([`Error: ${data.error ?? "Re-graph failed"}`]);
        setRegraphing(false);
        return;
      }

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          let evt: Record<string, unknown>;
          try {
            evt = JSON.parse(line.slice(6));
          } catch {
            continue;
          }

          const evtType = evt.type as string;
          const msg = (evt.message as string) ?? evtType;

          if (evt.total != null) {
            setRegraphProgress({ processed: (evt.processed as number) ?? 0, total: evt.total as number });
          }

          setRegraphLines((prev) => [...prev.slice(-49), msg]);

          if (evtType === "complete") {
            completed = true;
            setRegraphDone(true);
            onIngestComplete();
          } else if (evtType === "failed" || evtType === "error") {
            throw new Error(msg);
          }
        }
      }
      if (!completed) throw new Error(STREAM_INTERRUPTED);
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return;
      setRegraphLines((prev) => [...prev, err instanceof Error ? err.message : STREAM_INTERRUPTED]);
      onIngestComplete();
    } finally {
      setRegraphing(false);
      regraphAbortRef.current = null;
    }
  }

  async function handleScan(e?: React.FormEvent) {
    e?.preventDefault();
    if (!url) return;
    await doScan(url, depth);
  }

  function toggleItem(idx: number) {
    if (resources[idx].type === "docx") return;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  }

  function selectAll() {
    setSelected(new Set(resources.map((r, i) => (r.type !== "docx" ? i : -1)).filter((i) => i >= 0)));
  }

  function selectNone() {
    setSelected(new Set());
  }

  async function handleIngest() {
    if (selected.size === 0) return;
    setIngesting(true);
    setIngestSummary(null);
    setOverallProgress(0);

    const toIngest = Array.from(selected).map((idx) => resources[idx].url);
    const total = toIngest.length;

    const initStatuses = new Map<string, DocStatus>();
    toIngest.forEach((u) => initStatuses.set(u, { phase: "queued" }));
    setDocStatuses(new Map(initStatuses));

    const ctrl = new AbortController();
    abortRef.current = ctrl;

    let doneCount = 0;
    let succeededCount = 0;
    let completed = false;

    try {
      const res = await apiFetch(api("/kb/ingest"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ urls: toIngest, ...(activeSourceId != null ? { sourceId: activeSourceId } : {}) }),
        signal: ctrl.signal,
      });

      if (!res.ok) {
        const data = await res.json();
        setScanError(data.error ?? "Ingest failed");
        setIngesting(false);
        return;
      }

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          let evt: Record<string, unknown>;
          try {
            evt = JSON.parse(line.slice(6));
          } catch {
            continue;
          }

          const evtType = evt.type as string;
          const evtUrl = evt.url as string;

          if (evtUrl && ["downloading", "extracting", "chunking", "embedding", "graphing"].includes(evtType)) {
            setDocStatuses((prev) => {
              const next = new Map(prev);
              next.set(evtUrl, { phase: evtType as DocPhase });
              return next;
            });
          } else if (evtType === "done") {
            doneCount++;
            succeededCount++;
            setDocStatuses((prev) => {
              const next = new Map(prev);
              next.set(evtUrl, { phase: "done", chunkCount: evt.chunkCount as number });
              return next;
            });
            setOverallProgress(doneCount / total);
          } else if (evtType === "failed") {
            doneCount++;
            setDocStatuses((prev) => {
              const next = new Map(prev);
              next.set(evtUrl, { phase: "failed", message: evt.message as string });
              return next;
            });
            setOverallProgress(doneCount / total);
          } else if (evtType === "complete") {
            completed = true;
            setIngestSummary({
              total,
              succeeded: succeededCount,
            });
            setOverallProgress(1);
            onIngestComplete();
          } else if (evtType === "error") {
            throw new Error(String(evt.message ?? "Ingestion failed"));
          }
        }
      }
      if (!completed) throw new Error(STREAM_INTERRUPTED);
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return;
      setScanError(err instanceof Error ? err.message : STREAM_INTERRUPTED);
      onIngestComplete();
    } finally {
      setIngesting(false);
      abortRef.current = null;
    }
  }

  function phaseLabel(status: DocStatus): string {
    switch (status.phase) {
      case "queued": return "Queued";
      case "downloading": return "Downloading…";
      case "extracting": return "Extracting…";
      case "chunking": return "Chunking…";
      case "embedding": return "Embedding…";
      case "graphing": return "Building graph…";
      case "done": return `Done${status.chunkCount != null ? ` (${status.chunkCount} chunks)` : ""}`;
      case "failed": return `Failed${status.message ? `: ${status.message}` : ""}`;
    }
  }

  function phaseColor(status: DocStatus): string {
    switch (status.phase) {
      case "done": return "text-green-600";
      case "failed": return "text-destructive";
      default: return "text-muted-foreground";
    }
  }

  return (
    <div className="space-y-6">
      <div className="border border-border rounded-xl p-4 bg-card space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-foreground">Re-graph Knowledge Base</h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Rebuild all entity relationships from stored documents using per-chunk extraction.
            </p>
          </div>
          <button
            onClick={handleRegraph}
            disabled={regraphing || ingesting}
            className="flex items-center gap-1.5 text-sm px-3 py-1.5 rounded-lg border border-border hover:bg-accent disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {regraphing ? (
              <><Loader2 className="w-3.5 h-3.5 animate-spin" /> Re-graphing…</>
            ) : (
              <><RefreshCw className="w-3.5 h-3.5" /> Re-graph All</>
            )}
          </button>
        </div>

        {(regraphing || regraphLines.length > 0) && (
          <div className="space-y-2">
            {regraphProgress && (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>Documents processed</span>
                  <span>{regraphProgress.processed} / {regraphProgress.total}</span>
                </div>
                <div className="h-1.5 rounded-full bg-muted overflow-hidden">
                  <div
                    className="h-full rounded-full bg-primary transition-all duration-500"
                    style={{ width: `${Math.round((regraphProgress.processed / regraphProgress.total) * 100)}%` }}
                  />
                </div>
              </div>
            )}
            <div className="bg-muted/40 rounded-lg p-3 max-h-40 overflow-y-auto space-y-0.5 font-mono text-xs text-muted-foreground">
              {regraphLines.map((line, i) => (
                <div key={i} className="truncate">{line}</div>
              ))}
              {regraphing && <div className="animate-pulse">▌</div>}
            </div>
            {regraphDone && (
              <div className="flex items-center gap-2 text-xs text-green-700 dark:text-green-400">
                <CheckCircle className="w-3.5 h-3.5" />
                Re-graph complete — graph stats updated above.
              </div>
            )}
          </div>
        )}
      </div>

      <div className="border-t border-border" />

      <form onSubmit={handleScan} className="flex items-end gap-3">
        <div className="flex-1">
          <label className="text-xs text-muted-foreground mb-1 block">URL to scan</label>
          <input
            value={url}
            onChange={(e) => { setUrl(e.target.value); setActiveSourceId(null); }}
            required
            type="url"
            placeholder="https://www.mom.gov.sg/employment-practices"
            className="w-full text-sm px-3 py-2 rounded-lg border border-border bg-background focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary/50"
          />
        </div>
        <div>
          <label className="text-xs text-muted-foreground mb-1 block">Depth</label>
          <select
            value={depth}
            onChange={(e) => setDepth(parseInt(e.target.value, 10))}
            className="text-sm px-3 py-2 rounded-lg border border-border bg-background focus:outline-none"
          >
            <option value={1}>1</option>
            <option value={2}>2</option>
            <option value={3}>3</option>
          </select>
        </div>
        <button
          type="submit"
          disabled={scanning || ingesting}
          className="flex items-center gap-1.5 text-sm px-4 py-2 rounded-lg bg-primary text-primary-foreground hover:opacity-90 disabled:opacity-60 transition-opacity"
        >
          {scanning ? (
            <><Loader2 className="w-4 h-4 animate-spin" /> Scanning…</>
          ) : (
            <><Search className="w-4 h-4" /> Scan</>
          )}
        </button>
      </form>

      {scanInfo && (
        <div role="status" className="px-4 py-3 rounded-xl bg-muted/40 border border-border text-sm text-muted-foreground">
          {scanInfo}
        </div>
      )}

      {scanError && (
        <div className="flex items-center gap-2 px-4 py-3 rounded-xl bg-destructive/10 border border-destructive/20 text-destructive text-sm">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          {scanError}
        </div>
      )}

      {scanning && (
        <div className="border border-border rounded-xl overflow-hidden">
          <div className="flex items-center gap-2.5 px-4 py-2.5 border-b border-border bg-muted/30">
            <span className="relative flex h-2 w-2 shrink-0">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-primary opacity-75" />
              <span className="relative inline-flex rounded-full h-2 w-2 bg-primary" />
            </span>
            <span className="text-sm text-muted-foreground">
              Scanning…
              <span className="ml-1 font-medium text-foreground">
                {scanLiveResources.length} URL{scanLiveResources.length !== 1 ? "s" : ""} found
              </span>
            </span>
          </div>
          {scanLiveResources.length > 0 && (
            <div className="max-h-52 overflow-y-auto divide-y divide-border">
              {[...scanLiveResources].reverse().map((item, idx) => (
                <div key={idx} className="flex items-center gap-2.5 px-4 py-2 text-xs">
                  {item.type === "pdf" ? (
                    <FileText className="w-3.5 h-3.5 text-red-500 shrink-0" />
                  ) : item.type === "docx" ? (
                    <FileText className="w-3.5 h-3.5 text-blue-700 shrink-0" />
                  ) : (
                    <Globe className="w-3.5 h-3.5 text-blue-500 shrink-0" />
                  )}
                  <span className="flex-1 truncate text-muted-foreground">
                    {item.title || item.url}
                  </span>
                  <span className="uppercase text-muted-foreground/60 font-mono shrink-0">{item.type}</span>
                  {item.alreadyIngested && (
                    <span className="text-green-600 shrink-0">In KB</span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {resources.length > 0 && (
        <>
          <div className="flex items-center justify-between">
            <span className="text-sm text-muted-foreground">
              {resources.length} item{resources.length !== 1 ? "s" : ""} found · {selected.size} selected
            </span>
            <div className="flex gap-2">
              <button
                onClick={selectAll}
                className="text-xs px-2.5 py-1 rounded-lg border border-border hover:bg-accent transition-colors"
              >
                Select All
              </button>
              <button
                onClick={selectNone}
                className="text-xs px-2.5 py-1 rounded-lg border border-border hover:bg-accent transition-colors"
              >
                None
              </button>
            </div>
          </div>

          <div className="border border-border rounded-xl overflow-hidden">
            <div className="max-h-80 overflow-y-auto">
              {resources.map((item, idx) => {
                const status = docStatuses.get(item.url);
                const isChecked = selected.has(idx);
                const isDocx = item.type === "docx";
                return (
                  <div
                    key={idx}
                    onClick={() => !ingesting && toggleItem(idx)}
                    className={`flex items-start gap-3 px-4 py-3 border-b border-border last:border-0 transition-colors ${isDocx ? "opacity-50 cursor-not-allowed" : "cursor-pointer hover:bg-muted/20"} ${ingesting ? "cursor-default" : ""}`}
                  >
                    <div className="mt-0.5 text-primary shrink-0">
                      {isDocx ? (
                        <Square className="w-4 h-4 text-muted-foreground/40" />
                      ) : isChecked ? (
                        <CheckSquare className="w-4 h-4" />
                      ) : (
                        <Square className="w-4 h-4 text-muted-foreground" />
                      )}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        {item.type === "pdf" ? (
                          <FileText className="w-3.5 h-3.5 text-red-500 shrink-0" />
                        ) : item.type === "docx" ? (
                          <FileText className="w-3.5 h-3.5 text-blue-700 shrink-0" />
                        ) : (
                          <Globe className="w-3.5 h-3.5 text-blue-500 shrink-0" />
                        )}
                        <span className="text-sm font-medium text-foreground truncate">
                          {item.title || item.url}
                        </span>
                        {item.alreadyIngested && (
                          <span className="text-xs bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-400 px-1.5 py-0.5 rounded-full shrink-0">
                            In KB
                          </span>
                        )}
                        {isDocx && (
                          <span className="text-xs bg-muted text-muted-foreground px-1.5 py-0.5 rounded-full shrink-0">
                            Unsupported
                          </span>
                        )}
                        <span className="text-xs text-muted-foreground bg-muted px-1.5 py-0.5 rounded-full uppercase shrink-0">
                          {item.type}
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground truncate mt-0.5">{item.url}</p>
                      {item.contentLength != null && (
                        <p className="text-xs text-muted-foreground">{formatBytes(item.contentLength)}</p>
                      )}
                    </div>
                    {status && (
                      <div className={`text-xs shrink-0 ${phaseColor(status)}`}>
                        {status.phase === "done" ? (
                          <CheckCircle className="w-4 h-4 text-green-600" />
                        ) : status.phase === "failed" ? (
                          <XCircle className="w-4 h-4 text-destructive" />
                        ) : status.phase !== "queued" ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : null}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {ingesting && (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Ingesting…</span>
                <span>{Math.round(overallProgress * 100)}%</span>
              </div>
              <div className="h-2 rounded-full bg-muted overflow-hidden">
                <div
                  className="h-full rounded-full bg-primary transition-all duration-500"
                  style={{ width: `${Math.round(overallProgress * 100)}%` }}
                />
              </div>
              <div className="max-h-40 overflow-y-auto space-y-1">
                {Array.from(selected).map((idx) => {
                  const resUrl = resources[idx].url;
                  const status = docStatuses.get(resUrl);
                  if (!status) return null;
                  return (
                    <div key={idx} className="flex items-center gap-2 text-xs">
                      <span className="truncate flex-1 text-muted-foreground">
                        {resources[idx].title || resUrl}
                      </span>
                      <span className={phaseColor(status)}>{phaseLabel(status)}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {ingestSummary && !ingesting && (
            <div className="flex items-center gap-3 px-4 py-3 rounded-xl bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-800 text-sm">
              <CheckCircle className="w-5 h-5 text-green-600 shrink-0" />
              <span className="text-green-800 dark:text-green-300">
                Ingestion complete: {ingestSummary.succeeded} of {ingestSummary.total} documents ingested.
              </span>
            </div>
          )}

          {!ingesting && (
            <button
              onClick={handleIngest}
              disabled={selected.size === 0}
              className="flex items-center gap-1.5 text-sm px-4 py-2 rounded-lg bg-primary text-primary-foreground hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity"
            >
              <Download className="w-4 h-4" />
              Ingest Selected ({selected.size})
            </button>
          )}
        </>
      )}

      {!scanning && resources.length === 0 && !scanError && (
        <div className="text-center text-sm text-muted-foreground py-12 border border-dashed border-border rounded-xl">
          Enter a URL and click Scan to discover pages and PDFs.
        </div>
      )}
    </div>
  );
}

type UploadPhase = "pending" | "extracting" | "chunking" | "embedding" | "graphing" | "done" | "failed";

interface UploadFileStatus {
  name: string;
  phase: UploadPhase;
  chunkCount?: number;
  message?: string;
}

function UploadTab({ onIngestComplete }: { onIngestComplete: () => void }) {
  const [dragging, setDragging] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [uploading, setUploading] = useState(false);
  const [fileStatuses, setFileStatuses] = useState<Map<string, UploadFileStatus>>(new Map());
  const [summary, setSummary] = useState<{ total: number; succeeded: number; failed: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => { if (abortRef.current) abortRef.current.abort(); };
  }, []);

  function addFiles(incoming: FileList | File[]) {
    const arr = Array.from(incoming);
    const oversized = arr.filter((f) => f.size > 20 * 1024 * 1024);
    const allowed = arr.filter((f) => {
      if (f.size > 20 * 1024 * 1024) return false;
      const ext = f.name.toLowerCase().match(/\.[^.]+$/)?.[0] ?? "";
      return [".pdf", ".docx", ".txt"].includes(ext);
    });

    const messages: string[] = [];
    if (oversized.length > 0) {
      messages.push(`${oversized.length} file${oversized.length > 1 ? "s" : ""} skipped — max 20 MB per file.`);
    }
    if (allowed.length < arr.length - oversized.length) {
      messages.push("Some files were skipped — only PDF, DOCX, and TXT are supported.");
    }
    if (messages.length > 0) setError(messages.join(" "));

    setFiles((prev) => {
      const names = new Set(prev.map((f) => f.name));
      const merged = [...prev, ...allowed.filter((f) => !names.has(f.name))];
      if (merged.length > 10) {
        setError((e) => (e ? e + " Maximum 10 files per upload — extras were removed." : "Maximum 10 files per upload — extras were removed."));
        return merged.slice(0, 10);
      }
      return merged;
    });
  }

  function removeFile(name: string) {
    setFiles((prev) => prev.filter((f) => f.name !== name));
  }

  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    setDragging(false);
    addFiles(e.dataTransfer.files);
  }

  function handleDragOver(e: React.DragEvent) {
    e.preventDefault();
    setDragging(true);
  }

  function handleDragLeave() {
    setDragging(false);
  }

  function phaseLabel(status: UploadFileStatus): string {
    switch (status.phase) {
      case "pending": return "Pending";
      case "extracting": return "Extracting text…";
      case "chunking": return "Chunking…";
      case "embedding": return "Embedding…";
      case "graphing": return "Building graph…";
      case "done": return `Done${status.chunkCount != null ? ` (${status.chunkCount} chunks)` : ""}`;
      case "failed": return `Failed${status.message ? `: ${status.message}` : ""}`;
    }
  }

  function phaseColor(phase: UploadPhase): string {
    if (phase === "done") return "text-green-600 dark:text-green-400";
    if (phase === "failed") return "text-destructive";
    if (phase === "pending") return "text-muted-foreground";
    return "text-primary";
  }

  async function handleUpload() {
    if (files.length === 0 || uploading) return;
    setUploading(true);
    setSummary(null);
    setError(null);

    const initialStatuses = new Map<string, UploadFileStatus>(
      files.map((f) => [f.name, { name: f.name, phase: "pending" as UploadPhase }])
    );
    setFileStatuses(initialStatuses);

    const ctrl = new AbortController();
    abortRef.current = ctrl;

    const formData = new FormData();
    for (const f of files) formData.append("files", f, f.name);

    let succeeded = 0;
    let failed = 0;
    let completed = false;

    try {
      const res = await apiFetch(api("/kb/uploads"), {
        method: "POST",
        body: formData,
        signal: ctrl.signal,
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data.error ?? "Upload failed");
        setUploading(false);
        return;
      }

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          let evt: Record<string, unknown>;
          try { evt = JSON.parse(line.slice(6)); } catch { continue; }

          const evtType = evt.type as string;
          const evtUrl = evt.url as string | undefined;

          if (evtType === "complete") {
            completed = true;
            setSummary({ total: files.length, succeeded, failed });
            onIngestComplete();
            continue;
          }
          if (evtType === "error") throw new Error(String(evt.message ?? "Upload failed"));

          if (!evtUrl) continue;

          const filename = evtUrl.split("/").pop() ?? evtUrl;
          const matchedFile = files.find((f) => {
            const sanitized = f.name.replace(/[^a-zA-Z0-9._-]/g, "_");
            return sanitized === filename || f.name === filename;
          });
          const key = matchedFile?.name ?? filename;

          const phaseMap: Record<string, UploadPhase> = {
            extracting: "extracting",
            chunking: "chunking",
            embedding: "embedding",
            graphing: "graphing",
            done: "done",
            failed: "failed",
          };

          if (evtType in phaseMap) {
            const phase = phaseMap[evtType];
            if (phase === "done") succeeded++;
            if (phase === "failed") failed++;
            setFileStatuses((prev) => {
              const next = new Map(prev);
              next.set(key, {
                name: key,
                phase,
                chunkCount: evt.chunkCount as number | undefined,
                message: evt.message as string | undefined,
              });
              return next;
            });
          }
        }
      }
      if (!completed) throw new Error(STREAM_INTERRUPTED);
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return;
      setError(err instanceof Error ? err.message : "Upload failed");
      onIngestComplete();
    } finally {
      setUploading(false);
      abortRef.current = null;
    }
  }

  function handleReset() {
    setFiles([]);
    setFileStatuses(new Map());
    setSummary(null);
    setError(null);
  }

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold text-foreground">Upload Files</h2>
        <p className="text-xs text-muted-foreground">PDF, DOCX, TXT · max 20 MB · up to 10 files</p>
      </div>

      {error && (
        <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-destructive/10 border border-destructive/20 text-sm text-destructive">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span className="flex-1">{error}</span>
          <button onClick={() => setError(null)} className="hover:opacity-70">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {!uploading && !summary && (
        <>
          <div
            onDrop={handleDrop}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onClick={() => inputRef.current?.click()}
            className={`relative flex flex-col items-center justify-center gap-3 px-6 py-10 rounded-xl border-2 border-dashed cursor-pointer transition-colors ${
              dragging
                ? "border-primary bg-primary/5"
                : "border-border hover:border-primary/50 hover:bg-muted/30"
            }`}
          >
            <UploadCloud className={`w-8 h-8 ${dragging ? "text-primary" : "text-muted-foreground"}`} />
            <div className="text-center">
              <p className="text-sm font-medium text-foreground">
                Drop files here or <span className="text-primary">browse</span>
              </p>
              <p className="text-xs text-muted-foreground mt-1">PDF, DOCX, TXT up to 20 MB each</p>
            </div>
            <input
              ref={inputRef}
              type="file"
              multiple
              accept=".pdf,.docx,.txt"
              className="sr-only"
              onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ""; }}
            />
          </div>

          {files.length > 0 && (
            <div className="border border-border rounded-xl overflow-hidden">
              {files.map((f) => (
                <div key={f.name} className="flex items-center gap-3 px-4 py-2.5 border-b border-border last:border-0 hover:bg-muted/10">
                  <FileText className="w-4 h-4 shrink-0 text-muted-foreground" />
                  <span className="flex-1 text-sm text-foreground truncate">{f.name}</span>
                  <span className="text-xs text-muted-foreground shrink-0">
                    {f.size < 1024 * 1024
                      ? `${(f.size / 1024).toFixed(1)} KB`
                      : `${(f.size / (1024 * 1024)).toFixed(1)} MB`}
                  </span>
                  <button
                    onClick={() => removeFile(f.name)}
                    className="text-muted-foreground hover:text-destructive transition-colors"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <button
            onClick={handleUpload}
            disabled={files.length === 0}
            className="flex items-center gap-2 text-sm px-4 py-2 rounded-lg bg-primary text-primary-foreground hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity"
          >
            <UploadCloud className="w-4 h-4" />
            Upload & Ingest ({files.length} file{files.length !== 1 ? "s" : ""})
          </button>
        </>
      )}

      {uploading && (
        <div className="space-y-3">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="w-4 h-4 animate-spin" />
            Processing files…
          </div>
          <div className="border border-border rounded-xl overflow-hidden">
            {Array.from(fileStatuses.values()).map((status) => (
              <div key={status.name} className="flex items-center gap-3 px-4 py-2.5 border-b border-border last:border-0">
                {status.phase === "done" ? (
                  <CheckCircle className="w-4 h-4 shrink-0 text-green-600" />
                ) : status.phase === "failed" ? (
                  <XCircle className="w-4 h-4 shrink-0 text-destructive" />
                ) : status.phase === "pending" ? (
                  <div className="w-4 h-4 shrink-0 rounded-full border-2 border-border" />
                ) : (
                  <Loader2 className="w-4 h-4 shrink-0 animate-spin text-primary" />
                )}
                <span className="flex-1 text-sm text-foreground truncate">{status.name}</span>
                <span className={`text-xs shrink-0 ${phaseColor(status.phase)}`}>
                  {phaseLabel(status)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {summary && !uploading && (
        <div className="space-y-4">
          <div className={`flex items-center gap-3 px-4 py-3 rounded-lg border text-sm ${
            summary.failed > 0
              ? "bg-yellow-50 dark:bg-yellow-900/20 border-yellow-200 dark:border-yellow-800"
              : "bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800"
          }`}>
            <CheckCircle className={`w-4 h-4 shrink-0 ${summary.failed > 0 ? "text-yellow-600" : "text-green-600"}`} />
            <span className={summary.failed > 0 ? "text-yellow-800 dark:text-yellow-300" : "text-green-800 dark:text-green-300"}>
              Upload complete: {summary.succeeded} succeeded
              {summary.failed > 0 ? `, ${summary.failed} failed` : ""} of {summary.total} file{summary.total !== 1 ? "s" : ""}.
            </span>
          </div>

          <div className="border border-border rounded-xl overflow-hidden">
            {Array.from(fileStatuses.values()).map((status) => (
              <div key={status.name} className="flex items-center gap-3 px-4 py-2.5 border-b border-border last:border-0">
                {status.phase === "done" ? (
                  <CheckCircle className="w-4 h-4 shrink-0 text-green-600" />
                ) : (
                  <XCircle className="w-4 h-4 shrink-0 text-destructive" />
                )}
                <span className="flex-1 text-sm text-foreground truncate">{status.name}</span>
                <span className={`text-xs shrink-0 ${phaseColor(status.phase)}`}>
                  {phaseLabel(status)}
                </span>
              </div>
            ))}
          </div>

          <button
            onClick={handleReset}
            className="flex items-center gap-2 text-sm px-4 py-2 rounded-lg border border-border hover:bg-accent transition-colors"
          >
            <UploadCloud className="w-4 h-4" />
            Upload More Files
          </button>
        </div>
      )}
    </div>
  );
}

function LibraryTab({ refreshSignal }: { refreshSignal: number }) {
  const [docs, setDocs] = useState<KbDocument[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState<"all" | "page" | "pdf">("all");
  const [loading, setLoading] = useState(true);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const limit = 20;

  const loadDocs = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        page: page.toString(),
        limit: limit.toString(),
      });
      if (search) params.set("q", search);
      if (typeFilter !== "all") params.set("type", typeFilter);
      const res = await apiFetch(api(`/kb/documents?${params}`));
      if (res.ok) {
        const data = await res.json();
        const docsData = data.data ?? data.docs ?? [];
        const pagination = data.pagination ?? {};
        setDocs(docsData);
        setTotal(pagination.total ?? data.total ?? 0);
        setTotalPages(pagination.totalPages ?? data.totalPages ?? 1);
      }
    } finally {
      setLoading(false);
    }
  }, [page, search, typeFilter]);

  useEffect(() => {
    setPage(1);
  }, [search, typeFilter]);

  useEffect(() => {
    loadDocs();
  }, [loadDocs, refreshSignal]);

  async function handleDelete(id: number) {
    if (
      !confirm(
        "Delete this document and all its chunks and graph data? This cannot be undone."
      )
    )
      return;
    setDeletingId(id);
    try {
      await apiFetch(api(`/kb/documents/${id}`), { method: "DELETE" });
      loadDocs();
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search documents…"
            className="w-full pl-9 pr-3 py-2 text-sm rounded-lg border border-border bg-background focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary/50"
          />
        </div>
        <div className="flex items-center gap-1.5">
          <Filter className="w-4 h-4 text-muted-foreground" />
          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value as "all" | "page" | "pdf")}
            className="text-sm px-3 py-2 rounded-lg border border-border bg-background focus:outline-none"
          >
            <option value="all">All</option>
            <option value="page">Pages</option>
            <option value="pdf">PDFs</option>
          </select>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground py-8 justify-center">
          <Loader2 className="w-4 h-4 animate-spin" /> Loading documents…
        </div>
      ) : docs.length === 0 ? (
        <div className="text-center text-sm text-muted-foreground py-12 border border-dashed border-border rounded-xl">
          {search || typeFilter !== "all"
            ? "No documents match your search."
            : "No documents in the knowledge base yet."}
        </div>
      ) : (
        <>
          <div className="text-xs text-muted-foreground">
            {total} document{total !== 1 ? "s" : ""}
          </div>
          <div className="border border-border rounded-xl overflow-hidden">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/40">
                  <th className="text-left px-4 py-2.5 font-medium text-muted-foreground">Title</th>
                  <th className="text-left px-4 py-2.5 font-medium text-muted-foreground">Type</th>
                  <th className="text-left px-4 py-2.5 font-medium text-muted-foreground">Chunks</th>
                  <th className="text-left px-4 py-2.5 font-medium text-muted-foreground">Date</th>
                  <th className="px-4 py-2.5" />
                </tr>
              </thead>
              <tbody>
                {docs.map((doc) => (
                  <tr key={doc.id} className="border-b border-border last:border-0 hover:bg-muted/20">
                    <td className="px-4 py-3">
                      <a
                        href={doc.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-medium text-foreground hover:text-primary transition-colors"
                      >
                        {doc.title || doc.url}
                      </a>
                      <p className="text-xs text-muted-foreground truncate max-w-xs">{doc.url}</p>
                    </td>
                    <td className="px-4 py-3">
                      <span className="flex items-center gap-1.5">
                        {doc.type === "pdf" ? (
                          <FileText className="w-3.5 h-3.5 text-red-500" />
                        ) : (
                          <Globe className="w-3.5 h-3.5 text-blue-500" />
                        )}
                        <span className="text-xs text-muted-foreground uppercase">{doc.type}</span>
                      </span>
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">{doc.chunkCount}</td>
                    <td className="px-4 py-3 text-muted-foreground text-xs">
                      {formatDate(doc.createdAt)}
                    </td>
                    <td className="px-4 py-3">
                      <button
                        onClick={() => handleDelete(doc.id)}
                        disabled={deletingId === doc.id}
                        className="text-destructive hover:text-destructive/80 disabled:opacity-50 transition-colors"
                        title="Delete document"
                      >
                        {deletingId === doc.id ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <Trash2 className="w-4 h-4" />
                        )}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {totalPages > 1 && (
            <div className="flex items-center justify-between">
              <button
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page === 1}
                className="flex items-center gap-1 text-sm px-3 py-1.5 rounded-lg border border-border hover:bg-accent disabled:opacity-50 transition-colors"
              >
                <ChevronLeft className="w-4 h-4" />
                Prev
              </button>
              <span className="text-sm text-muted-foreground">
                Page {page} of {totalPages}
              </span>
              <button
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                disabled={page === totalPages}
                className="flex items-center gap-1 text-sm px-3 py-1.5 rounded-lg border border-border hover:bg-accent disabled:opacity-50 transition-colors"
              >
                Next
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default function AdminPage() {
  const [, navigate] = useLocation();
  const [tab, setTab] = useState<Tab>("library");
  const [status, setStatus] = useState<KbStatus | null>(null);
  const [statsRefresh, setStatsRefresh] = useState(0);
  const [sourcesRefresh, setSourcesRefresh] = useState(0);
  const [libraryRefresh, setLibraryRefresh] = useState(0);

  const [ingestUrl, setIngestUrl] = useState("");
  const [ingestDepth, setIngestDepth] = useState(2);
  const [ingestSourceId, setIngestSourceId] = useState<number | null>(null);
  const [ingestPrefillResources, setIngestPrefillResources] = useState<DiscoveredResource[] | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const res = await apiFetch(api("/kb/status"));
      if (res.ok) setStatus(await res.json());
    } catch {}
  }, []);

  useEffect(() => {
    loadStatus();
  }, [loadStatus, statsRefresh]);

  useEffect(() => {
    const id = setInterval(loadStatus, 30000);
    return () => clearInterval(id);
  }, [loadStatus]);

  function handleScanSource(url: string, depth: number, sourceId: number) {
    setIngestUrl(url);
    setIngestDepth(depth);
    setIngestSourceId(sourceId);
    setIngestPrefillResources(null);
    setTab("ingest");
  }

  function handleIngestPending(resources: DiscoveredResource[], sourceId: number) {
    setIngestPrefillResources(resources);
    setIngestSourceId(sourceId);
    setIngestUrl("");
    setTab("ingest");
  }

  function handleIngestComplete() {
    setStatsRefresh((n) => n + 1);
    setSourcesRefresh((n) => n + 1);
    setLibraryRefresh((n) => n + 1);
  }

  const TABS: { id: Tab; label: string }[] = [
    { id: "sources", label: "Sources" },
    { id: "ingest", label: "Ingest" },
    { id: "upload", label: "Upload Files" },
    { id: "library", label: "Library" },
  ];

  return (
    <div className="flex flex-col h-screen bg-background">
      <header className="shrink-0 border-b border-border bg-card/80 backdrop-blur-sm px-4 py-3 flex items-center gap-3 shadow-sm">
        <button
          onClick={() => navigate("/")}
          className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors"
        >
          <ArrowLeft className="w-4 h-4" />
          Back to Chat
        </button>
        <div className="w-px h-5 bg-border" />
        <h1 className="font-semibold text-foreground text-sm">KB Admin</h1>
      </header>

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-5xl mx-auto px-4 py-6 space-y-6">
          <StatsBar status={status} onRefresh={() => setStatsRefresh((n) => n + 1)} />

          <div className="flex items-center gap-1 border-b border-border">
            {TABS.map((t) => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors ${
                  tab === t.id
                    ? "border-primary text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          <div>
            {tab === "sources" && (
              <SourcesTab
                onScanSource={handleScanSource}
                onIngestPending={handleIngestPending}
                refreshSignal={sourcesRefresh}
                onIngestComplete={handleIngestComplete}
              />
            )}
            {tab === "ingest" && (
              <IngestTab
                prefillUrl={ingestUrl}
                prefillDepth={ingestDepth}
                prefillSourceId={ingestSourceId ?? undefined}
                prefillResources={ingestPrefillResources}
                onClearPrefill={() => { setIngestUrl(""); setIngestSourceId(null); setIngestPrefillResources(null); }}
                onIngestComplete={handleIngestComplete}
              />
            )}
            {tab === "upload" && (
              <UploadTab onIngestComplete={handleIngestComplete} />
            )}
            {tab === "library" && (
              <LibraryTab refreshSignal={libraryRefresh} />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
