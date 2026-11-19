import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  useListKbJobs,
  useGetKbJob,
  useCancelKbJob,
  useResumeKbJob,
  getListKbJobsQueryKey,
  getGetKbJobQueryKey,
} from "@workspace/api-client-react";
import type { KbJob, KbJobStatus } from "@workspace/api-client-react";
import {
  Activity,
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Loader2,
  RefreshCw,
  RotateCcw,
  Square,
} from "lucide-react";
import { adminRequest, describeError } from "../../lib/admin-api";

const ACTIVE: KbJobStatus[] = ["queued", "running", "retrying", "cancelling"];
const RESUMABLE: KbJobStatus[] = ["failed", "cancelled"];
const ITEM_PAGE = 100;

export function isActiveJob(job: KbJob) {
  return ACTIVE.includes(job.status);
}

const STATUS_STYLE: Record<KbJobStatus, string> = {
  queued: "bg-muted text-muted-foreground border-border",
  running: "bg-primary/10 text-primary border-primary/30",
  retrying: "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-900/20 dark:text-amber-300 dark:border-amber-800",
  cancelling: "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-900/20 dark:text-amber-300 dark:border-amber-800",
  cancelled: "bg-muted text-muted-foreground border-border",
  failed: "bg-destructive/10 text-destructive border-destructive/30",
  completed: "bg-green-50 text-green-700 border-green-200 dark:bg-green-900/20 dark:text-green-300 dark:border-green-800",
};

function itemStatusClass(s: string) {
  if (s === "completed" || s === "done") return "text-green-700 dark:text-green-400";
  if (s === "failed") return "text-destructive";
  if (s === "running" || s === "retrying") return "text-primary";
  return "text-muted-foreground";
}

function StatusBadge({ status }: { status: KbJobStatus }) {
  return (
    <span
      data-testid="status-job"
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[11px] font-medium uppercase tracking-wide ${STATUS_STYLE[status]}`}
    >
      {ACTIVE.includes(status) && status !== "queued" && <Loader2 className="w-3 h-3 animate-spin" />}
      {status}
    </span>
  );
}

function relTime(iso: string) {
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${Math.max(s, 0)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(iso).toLocaleString();
}

function JobActions({ job }: { job: KbJob }) {
  const qc = useQueryClient();
  const [err, setErr] = useState<string | null>(null);
  const refresh = () => {
    qc.invalidateQueries({ queryKey: getListKbJobsQueryKey() });
    qc.invalidateQueries({ queryKey: getGetKbJobQueryKey(job.id) });
  };
  const cancel = useCancelKbJob({ request: adminRequest, mutation: { onSuccess: refresh, onError: (e) => setErr(describeError(e, "Cancel failed")) } });
  const resume = useResumeKbJob({ request: adminRequest, mutation: { onSuccess: refresh, onError: (e) => setErr(describeError(e, "Resume failed")) } });
  const canCancel = job.status === "queued" || job.status === "running" || job.status === "retrying";
  const canResume = RESUMABLE.includes(job.status);
  return (
    <div className="flex items-center gap-2 flex-wrap" onClick={(e) => e.stopPropagation()}>
      {canCancel && (
        <button
          data-testid={`button-cancel-job-${job.id}`}
          disabled={cancel.isPending}
          onClick={() => {
            setErr(null);
            if (!confirm(`Cancel job #${job.id}? The item currently in progress is rolled back; items already completed are kept.`)) return;
            cancel.mutate({ id: job.id });
          }}
          className="flex items-center gap-1 text-xs px-2 py-1 rounded-md border border-border hover:bg-accent disabled:opacity-50"
        >
          {cancel.isPending ? <Loader2 className="w-3 h-3 animate-spin" /> : <Square className="w-3 h-3" />} Cancel
        </button>
      )}
      {canResume && (
        <button
          data-testid={`button-resume-job-${job.id}`}
          disabled={resume.isPending}
          onClick={() => { setErr(null); resume.mutate({ id: job.id }); }}
          className="flex items-center gap-1 text-xs px-2 py-1 rounded-md border border-border hover:bg-accent disabled:opacity-50"
        >
          {resume.isPending ? <Loader2 className="w-3 h-3 animate-spin" /> : <RotateCcw className="w-3 h-3" />} Resume
        </button>
      )}
      {err && <span className="text-xs text-destructive" data-testid={`text-job-action-error-${job.id}`}>{err}</span>}
    </div>
  );
}

function JobDetail({ job }: { job: KbJob }) {
  const [offset, setOffset] = useState(0);
  const params = { offset };
  const active = isActiveJob(job);
  const q = useGetKbJob(job.id, params, {
    request: adminRequest,
    query: { queryKey: getGetKbJobQueryKey(job.id, params), refetchInterval: active ? 3000 : 8000 },
  });

  return (
    <div className="border-t border-border bg-muted/20 px-3 py-3 space-y-2">
      {job.kind === "ingestion" && (
        <p className="text-xs text-muted-foreground">
          Cancelling rolls back only the item in progress; completed items stay in the knowledge base. Resume retries
          remaining and failed items without repeating completed ones. Resume is never started automatically.
        </p>
      )}
      {job.error && (
        <div className="flex items-start gap-2 text-xs text-destructive bg-destructive/10 border border-destructive/20 rounded-md px-2 py-1.5">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span className="break-all">{job.error}</span>
        </div>
      )}
      {q.isLoading ? (
        <div className="space-y-1">
          {[0, 1, 2].map((i) => <div key={i} className="h-5 rounded bg-muted animate-pulse" />)}
        </div>
      ) : q.isError ? (
        <div className="flex items-center gap-2 text-xs text-destructive">
          <AlertTriangle className="w-3.5 h-3.5" />
          {describeError(q.error, "Could not load job items")}
          <button onClick={() => q.refetch()} className="underline">Retry</button>
        </div>
      ) : !q.data || q.data.items.length === 0 ? (
        <p className="text-xs text-muted-foreground">No items recorded for this job{offset > 0 ? " at this offset" : ""}.</p>
      ) : (
        <>
          <div className="border border-border rounded-md overflow-hidden max-h-72 overflow-y-auto bg-card">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-muted">
                <tr className="text-left text-muted-foreground">
                  <th className="px-2 py-1 font-medium">{job.kind === "graph" ? "Node / key" : "URL"}</th>
                  <th className="px-2 py-1 font-medium">Status</th>
                  <th className="px-2 py-1 font-medium">Phase</th>
                  <th className="px-2 py-1 font-medium text-right">Tries</th>
                </tr>
              </thead>
              <tbody>
                {q.data.items.map((it) => (
                  <tr key={it.id} className="border-t border-border align-top" data-testid={`row-job-item-${it.id}`}>
                    <td className="px-2 py-1 max-w-0 w-full">
                      <div className="truncate font-mono text-[11px]" title={it.key}>{it.key}</div>
                      {it.error && <div className="text-destructive break-all">{it.error}</div>}
                    </td>
                    <td className={`px-2 py-1 whitespace-nowrap ${itemStatusClass(it.status)}`}>{it.status}</td>
                    <td className="px-2 py-1 whitespace-nowrap text-muted-foreground">{it.phase}</td>
                    <td className="px-2 py-1 text-right tabular-nums text-muted-foreground">{it.attempts}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex items-center justify-between text-xs">
            <button
              data-testid="button-job-items-prev"
              disabled={offset === 0}
              onClick={() => setOffset((o) => Math.max(0, o - ITEM_PAGE))}
              className="flex items-center gap-1 px-2 py-1 rounded-md border border-border hover:bg-accent disabled:opacity-50"
            >
              <ChevronLeft className="w-3 h-3" /> Previous
            </button>
            <span className="text-muted-foreground tabular-nums">
              Items {offset + 1}–{offset + q.data.items.length} of {job.total}
            </span>
            <button
              data-testid="button-job-items-next"
              disabled={!q.data.hasMore}
              onClick={() => setOffset((o) => o + ITEM_PAGE)}
              className="flex items-center gap-1 px-2 py-1 rounded-md border border-border hover:bg-accent disabled:opacity-50"
            >
              Next <ChevronRight className="w-3 h-3" />
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function JobRow({ job, expanded, onToggle }: { job: KbJob; expanded: boolean; onToggle: () => void }) {
  const done = job.completed + job.failed;
  const pct = job.total > 0 ? Math.min(100, Math.round((done / job.total) * 100)) : 0;
  const okPct = job.total > 0 ? (job.completed / job.total) * 100 : 0;
  const failPct = job.total > 0 ? (job.failed / job.total) * 100 : 0;
  return (
    <div className="border-b border-border last:border-0" data-testid={`row-job-${job.id}`}>
      <div onClick={onToggle} className="grid grid-cols-[auto_1fr] md:grid-cols-[auto_9rem_1fr_auto] items-center gap-x-3 gap-y-1 px-3 py-2 cursor-pointer hover:bg-muted/20">
        <ChevronRight className={`w-3.5 h-3.5 text-muted-foreground transition-transform ${expanded ? "rotate-90" : ""}`} />
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-mono text-xs text-foreground">#{job.id}</span>
          <span className="text-xs text-muted-foreground capitalize">{job.kind}</span>
          {job.parentJobId != null && (
            <span className="text-[11px] text-muted-foreground font-mono" title="Graph job created by this ingestion job">
              from #{job.parentJobId}
            </span>
          )}
        </div>
        <div className="col-start-2 md:col-start-auto flex items-center gap-2 min-w-0">
          <StatusBadge status={job.status} />
          <span className="text-[11px] text-muted-foreground whitespace-nowrap">{job.phase}</span>
          <div className="flex-1 h-1.5 rounded-full bg-muted overflow-hidden flex min-w-[3rem]">
            <div className="h-full bg-primary transition-all duration-500" style={{ width: `${okPct}%` }} />
            <div className="h-full bg-destructive transition-all duration-500" style={{ width: `${failPct}%` }} />
          </div>
          <span className="text-[11px] tabular-nums text-muted-foreground whitespace-nowrap" data-testid={`text-job-progress-${job.id}`}>
            {job.completed}/{job.total}
            {job.failed > 0 && <span className="text-destructive"> · {job.failed} failed</span>} · {pct}%
          </span>
        </div>
        <div className="col-start-2 md:col-start-auto flex items-center gap-3 justify-between md:justify-end">
          <span className="text-[11px] text-muted-foreground whitespace-nowrap" title={new Date(job.updatedAt).toLocaleString()}>
            {relTime(job.updatedAt)}
          </span>
          <JobActions job={job} />
        </div>
      </div>
      {job.error && !expanded && (
        <div className="px-3 pb-2 pl-9 text-[11px] text-destructive truncate" title={job.error}>{job.error}</div>
      )}
      {expanded && <JobDetail job={job} />}
    </div>
  );
}

export function JobMonitor({ onJobsSettled }: { onJobsSettled: () => void }) {
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [showAll, setShowAll] = useState(false);
  const list = useListKbJobs({
    request: adminRequest,
    query: {
      queryKey: getListKbJobsQueryKey(),
      refetchInterval: (query) => {
        const data = query.state.data as KbJob[] | undefined;
        return data?.some(isActiveJob) ? 3000 : 8000;
      },
    },
  });

  const jobs = list.data ?? [];
  const settledRef = useRef(onJobsSettled);
  settledRef.current = onJobsSettled;
  const prevStatus = useRef<Map<number, KbJobStatus> | null>(null);

  useEffect(() => {
    if (!list.data) return;
    const next = new Map(list.data.map((j) => [j.id, j.status] as const));
    const prev = prevStatus.current;
    if (prev) {
      const finished = list.data.some((j) => {
        const p = prev.get(j.id);
        return p != null && ACTIVE.includes(p) && !isActiveJob(j);
      });
      if (finished) settledRef.current();
    }
    prevStatus.current = next;
  }, [list.data]);

  const activeCount = jobs.filter(isActiveJob).length;
  const visible = showAll ? jobs : jobs.filter((j, i) => isActiveJob(j) || i < 5);

  return (
    <section className="border border-border rounded-xl bg-card overflow-hidden" data-testid="panel-job-monitor">
      <div className="flex flex-wrap items-center gap-3 px-3 py-2 border-b border-border bg-muted/40">
        <Activity className="w-4 h-4 text-primary" />
        <h2 className="text-sm font-semibold text-foreground">Background jobs</h2>
        <span className="text-xs text-muted-foreground" data-testid="text-active-jobs">
          {activeCount > 0 ? `${activeCount} active · polling every 3s` : "Idle · polling every 8s"}
        </span>
        <span className="text-xs text-muted-foreground hidden md:inline">
          URL ingestion and graph jobs are saved on the server and survive page refresh. File uploads are not covered.
        </span>
        <button
          data-testid="button-refresh-jobs"
          onClick={() => list.refetch()}
          className="ml-auto text-muted-foreground hover:text-foreground"
          title="Refresh jobs"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${list.isFetching ? "animate-spin" : ""}`} />
        </button>
      </div>

      {list.isError && (
        <div className="flex items-center gap-2 px-3 py-2 text-xs text-destructive bg-destructive/10 border-b border-destructive/20" data-testid="text-jobs-error">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span className="flex-1">{describeError(list.error, "Could not load jobs")}{list.data ? " — showing last known state." : ""}</span>
          <button onClick={() => list.refetch()} className="underline">Retry</button>
        </div>
      )}

      {list.isLoading ? (
        <div className="p-3 space-y-2">
          {[0, 1].map((i) => <div key={i} className="h-6 rounded bg-muted animate-pulse" />)}
        </div>
      ) : jobs.length === 0 ? (
        !list.isError && (
          <p className="px-3 py-3 text-xs text-muted-foreground">
            No saved jobs yet. Ingesting selected URLs or running Re-graph creates a job you can follow here.
          </p>
        )
      ) : (
        <>
          {visible.map((job) => (
            <JobRow
              key={job.id}
              job={job}
              expanded={expandedId === job.id}
              onToggle={() => setExpandedId(expandedId === job.id ? null : job.id)}
            />
          ))}
          {jobs.length > visible.length || showAll ? (
            <button
              data-testid="button-toggle-all-jobs"
              onClick={() => setShowAll((s) => !s)}
              className="w-full text-xs text-muted-foreground hover:text-foreground py-1.5 border-t border-border"
            >
              {showAll ? "Show recent only" : `Show all ${jobs.length} recent jobs`}
            </button>
          ) : null}
        </>
      )}
    </section>
  );
}
