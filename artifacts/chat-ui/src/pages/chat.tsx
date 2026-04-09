import { useState, useRef, useEffect, useCallback } from "react";
import { Link } from "wouter";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  Send,
  RotateCcw,
  ExternalLink,
  BookOpen,
  Loader2,
  ChevronDown,
  ChevronUp,
  Zap,
  Search,
  Database,
  Network,
  Cpu,
  Clock,
  Settings,
  Share2,
  ArrowRight,
} from "lucide-react";

const BASE_URL = import.meta.env.BASE_URL ?? "/";

type Model = "claude-sonnet-4-6" | "claude-haiku-4-5";

const MODELS: { id: Model; label: string; description: string }[] = [
  { id: "claude-sonnet-4-6", label: "Sonnet", description: "Accurate · Slower" },
  { id: "claude-haiku-4-5", label: "Haiku", description: "Fast · Lighter" },
];

interface Source {
  title?: string;
  url: string;
  excerpt?: string;
  sectionHeading?: string | null;
  score?: number;
}

interface RetrievalTimings {
  preprocessMs?: number;
  embedAndKeywordMs: number;
  vectorMs: number;
  graphMs: number;
  rerankMs: number;
  totalRetrievalMs: number;
}

interface RetrievalStats {
  timings: RetrievalTimings;
  counts: { keyword: number; vector: number; graph: number; final: number; expandedQueryCount?: number };
  topScore: number;
  graphTrace?: GraphTrace;
}

interface PerfStats {
  retrieval: RetrievalStats;
  llmMs: number;
  totalMs: number;
  model?: string;
}

interface GraphTraceNode {
  id: number;
  name: string;
  type: string;
}

interface GraphTraceEdge {
  from: string;
  relationship: string;
  to: string;
  weight: number;
}

interface GraphTrace {
  seedNodes: GraphTraceNode[];
  neighborNodes: GraphTraceNode[];
  edges: GraphTraceEdge[];
  expandedChunkCount: number;
}

interface Passage {
  url: string;
  sectionHeading?: string | null;
}

interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  sources?: Source[];
  passages?: Passage[];
  streaming?: boolean;
  retrievalDone?: boolean;
  perfStats?: PerfStats;
}

function injectCitations(text: string, passages: Passage[]): string {
  return text.replace(/\[(\d+)\](?!\()/g, (match, numStr) => {
    const n = parseInt(numStr, 10);
    const passage = passages[n - 1];
    if (!passage) return match;
    // Use the real passage URL as href (passes react-markdown URL sanitisation).
    // Encode "cite:N" as the link text — the custom `a` component detects this pattern
    // and renders a superscript citation instead of a regular link.
    return `[cite:${n}](${passage.url})`;
  });
}

const SUGGESTED_QUESTIONS = [
  "What are the annual leave entitlements in Singapore?",
  "How much sick leave am I entitled to?",
  "What are the CPF contribution rates for employees?",
  "What maternity leave benefits does Singapore law provide?",
  "What are the rules around overtime pay?",
  "How does retrenchment benefit work?",
];

function TypingIndicator() {
  return (
    <div className="flex gap-1 items-center px-1 py-0.5">
      <span className="w-2 h-2 rounded-full bg-primary/60 animate-bounce [animation-delay:0ms]" />
      <span className="w-2 h-2 rounded-full bg-primary/60 animate-bounce [animation-delay:150ms]" />
      <span className="w-2 h-2 rounded-full bg-primary/60 animate-bounce [animation-delay:300ms]" />
    </div>
  );
}

function RetrievingIndicator() {
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground px-1 py-0.5">
      <Search className="w-3 h-3 animate-pulse text-primary" />
      <span>Searching knowledge base…</span>
    </div>
  );
}

function barPct(ms: number, maxMs: number) {
  return Math.min(100, Math.round((ms / Math.max(maxMs, 1)) * 100));
}

function modelLabel(modelId?: string) {
  return MODELS.find((m) => m.id === modelId)?.label ?? modelId ?? "Unknown";
}

function PerfPanel({ stats }: { stats: PerfStats }) {
  const [open, setOpen] = useState(false);
  const { retrieval, llmMs, totalMs, model } = stats;
  const { timings, counts } = retrieval;

  const expanded = (counts.expandedQueryCount ?? 0) > 0;

  const maxMs = Math.max(
    timings.preprocessMs ?? 0,
    timings.embedAndKeywordMs,
    timings.vectorMs,
    timings.graphMs,
    timings.rerankMs,
    llmMs,
    1
  );

  const rows: { label: string; icon: React.ReactNode; ms: number; detail?: string; parallel?: boolean }[] = [
    ...(timings.preprocessMs != null
      ? [
          {
            label: "Query expansion",
            icon: <Zap className="w-3 h-3" />,
            ms: timings.preprocessMs,
            detail: expanded
              ? `${counts.expandedQueryCount} queries generated · on BM25 miss`
              : "skipped (BM25 found results)",
            parallel: true,
          },
        ]
      : []),
    {
      label: "Embed + BM25",
      icon: <Search className="w-3 h-3" />,
      ms: timings.embedAndKeywordMs,
      detail: `${counts.keyword} keyword hits${expanded ? " (incl. expanded)" : ""}`,
    },
    {
      label: "Vector search",
      icon: <Database className="w-3 h-3" />,
      ms: timings.vectorMs,
      detail: `${counts.vector} vector hits`,
    },
    {
      label: "Graph expansion",
      icon: <Network className="w-3 h-3" />,
      ms: timings.graphMs,
      detail: `+${counts.graph} graph chunks`,
    },
    {
      label: "Rerank & merge",
      icon: <Cpu className="w-3 h-3" />,
      ms: timings.rerankMs,
      detail: `${counts.final} final chunks`,
    },
    {
      label: `LLM (${modelLabel(model)})`,
      icon: <Zap className="w-3 h-3" />,
      ms: llmMs,
      detail: model,
    },
  ];

  return (
    <div className="mt-1 rounded-xl border border-border bg-muted/40 overflow-hidden text-xs">
      <button
        onClick={() => setOpen((o) => !o)}
        className="w-full flex items-center justify-between px-3 py-2 hover:bg-muted/60 transition-colors"
      >
        <div className="flex items-center gap-1.5 flex-wrap">
          <Clock className="w-3 h-3 text-primary" />
          <span className="text-foreground font-medium">
            {totalMs < 1000 ? `${totalMs} ms` : `${(totalMs / 1000).toFixed(1)} s`} total
          </span>
          <span className="text-muted-foreground">
            · {timings.totalRetrievalMs} ms retrieval · {llmMs} ms LLM ({modelLabel(model)})
          </span>
          {expanded && (
            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-primary/10 text-primary font-medium text-[10px]">
              <Zap className="w-2.5 h-2.5" />
              Expanded
            </span>
          )}
        </div>
        {open ? <ChevronUp className="w-3 h-3 shrink-0 text-muted-foreground" /> : <ChevronDown className="w-3 h-3 shrink-0 text-muted-foreground" />}
      </button>

      {open && (
        <div className="px-3 pb-3 space-y-2 border-t border-border pt-2">
          <div className="grid grid-cols-2 gap-x-6 gap-y-1 text-muted-foreground mb-2">
            <span>
              Top chunk score:{" "}
              <span className="text-foreground font-medium">{retrieval.topScore}</span>
            </span>
            <span>
              Final chunks:{" "}
              <span className="text-foreground font-medium">{counts.final}</span>
            </span>
          </div>
          <div className="space-y-1.5">
            {rows.map((row) => (
              <div key={row.label} className="space-y-0.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-muted-foreground">
                    {row.icon}
                    <span>{row.label}</span>
                    {row.detail && row.detail !== row.label && (
                      <span className="text-muted-foreground/60">({row.detail})</span>
                    )}
                  </div>
                  <span className="font-mono text-foreground tabular-nums">{row.ms} ms</span>
                </div>
                <div className="h-1 rounded-full bg-border overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-500 ${row.parallel ? "bg-primary/30 [background:repeating-linear-gradient(90deg,hsl(var(--primary)/0.4)_0px,hsl(var(--primary)/0.4)_4px,transparent_4px,transparent_8px)]" : "bg-primary/50"}`}
                    style={{ width: `${barPct(row.ms, maxMs)}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

const REL_COLORS: Record<string, string> = {
  RELATED_TO: "bg-blue-500/15 text-blue-600 dark:text-blue-400",
  PART_OF: "bg-violet-500/15 text-violet-600 dark:text-violet-400",
  REQUIRES: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  APPLIES_TO: "bg-green-500/15 text-green-700 dark:text-green-400",
  LINKED_TO: "bg-sky-500/15 text-sky-700 dark:text-sky-400",
  EXEMPTS: "bg-rose-500/15 text-rose-700 dark:text-rose-400",
  SUPERSEDES: "bg-orange-500/15 text-orange-700 dark:text-orange-400",
  INCLUDES: "bg-teal-500/15 text-teal-700 dark:text-teal-400",
};

function relColor(rel: string) {
  return REL_COLORS[rel] ?? "bg-muted text-muted-foreground";
}

function NodeChip({ name, type }: { name: string; type: string }) {
  return (
    <span
      title={type}
      className="inline-flex items-center px-2 py-0.5 rounded-full border border-border bg-card text-[10px] text-foreground truncate max-w-[180px]"
    >
      {name}
    </span>
  );
}

function GraphPanel({ trace }: { trace: GraphTrace }) {
  const [open, setOpen] = useState(false);
  const { seedNodes, neighborNodes, edges, expandedChunkCount } = trace;

  const hasData = seedNodes.length > 0 || edges.length > 0;
  if (!hasData) return null;

  return (
    <div className="mt-1 rounded-xl border border-border bg-muted/40 overflow-hidden text-xs">
      <button
        onClick={() => setOpen((o) => !o)}
        className="w-full flex items-center justify-between px-3 py-2 hover:bg-muted/60 transition-colors"
      >
        <div className="flex items-center gap-1.5 flex-wrap">
          <Share2 className="w-3 h-3 text-primary" />
          <span className="text-foreground font-medium">Graph trace</span>
          <span className="text-muted-foreground">
            · {seedNodes.length} seed entit{seedNodes.length === 1 ? "y" : "ies"}
            {edges.length > 0 && ` · ${edges.length} edge${edges.length === 1 ? "" : "s"} traversed`}
            {expandedChunkCount > 0 && ` · +${expandedChunkCount} chunk${expandedChunkCount === 1 ? "" : "s"} from graph`}
          </span>
          {expandedChunkCount === 0 && edges.length > 0 && (
            <span className="inline-flex items-center px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground text-[10px]">
              no new chunks
            </span>
          )}
        </div>
        {open ? <ChevronUp className="w-3 h-3 shrink-0 text-muted-foreground" /> : <ChevronDown className="w-3 h-3 shrink-0 text-muted-foreground" />}
      </button>

      {open && (
        <div className="px-3 pb-3 border-t border-border pt-2 space-y-3">
          {seedNodes.length > 0 && (
            <div>
              <p className="text-muted-foreground mb-1.5 font-medium flex items-center gap-1">
                <Database className="w-3 h-3" />
                Seed entities ({seedNodes.length})
              </p>
              <div className="flex flex-wrap gap-1">
                {seedNodes.map((n) => (
                  <NodeChip key={n.id} name={n.name} type={n.type} />
                ))}
              </div>
            </div>
          )}

          {edges.length > 0 && (
            <div>
              <p className="text-muted-foreground mb-1.5 font-medium flex items-center gap-1">
                <Network className="w-3 h-3" />
                Relationships traversed ({edges.length})
              </p>
              <div className="space-y-1">
                {edges.map((e, i) => (
                  <div key={i} className="flex items-center gap-1 flex-wrap">
                    <span className="inline-flex items-center px-1.5 py-0.5 rounded-md bg-primary/8 text-foreground text-[10px] truncate max-w-[150px]">
                      {e.from}
                    </span>
                    <ArrowRight className="w-3 h-3 shrink-0 text-muted-foreground/60" />
                    <span className={`inline-flex items-center px-1.5 py-0.5 rounded-md text-[10px] font-medium ${relColor(e.relationship)}`}>
                      {e.relationship}
                    </span>
                    <ArrowRight className="w-3 h-3 shrink-0 text-muted-foreground/60" />
                    <span className="inline-flex items-center px-1.5 py-0.5 rounded-md bg-accent text-foreground text-[10px] truncate max-w-[150px]">
                      {e.to}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {neighborNodes.length > 0 && (
            <div>
              <p className="text-muted-foreground mb-1.5 font-medium flex items-center gap-1">
                <Share2 className="w-3 h-3" />
                Graph neighbors ({neighborNodes.length})
              </p>
              <div className="flex flex-wrap gap-1">
                {neighborNodes.map((n) => (
                  <NodeChip key={n.id} name={n.name} type={n.type} />
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function CitationCard({ source, index }: { source: Source; index: number }) {
  const [expanded, setExpanded] = useState(false);
  const hostname = (() => {
    try {
      return new URL(source.url).hostname.replace("www.", "");
    } catch {
      return source.url;
    }
  })();

  return (
    <div className="rounded-lg border border-border bg-card text-xs overflow-hidden">
      <div className="flex items-start gap-2 p-2.5">
        <span className="shrink-0 w-5 h-5 rounded-full bg-primary/10 text-primary flex items-center justify-center font-semibold text-[10px]">
          {index + 1}
        </span>
        <div className="min-w-0 flex-1">
          <a
            href={source.url}
            target="_blank"
            rel="noopener noreferrer"
            className="group flex items-center gap-1 font-medium text-foreground hover:text-primary transition-colors"
          >
            <span className="truncate">
              {source.sectionHeading || source.title || hostname}
            </span>
            <ExternalLink className="w-2.5 h-2.5 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity" />
          </a>
          <p className="text-muted-foreground truncate">{hostname}</p>
        </div>
        {source.excerpt && (
          <button
            onClick={() => setExpanded((e) => !e)}
            className="shrink-0 text-muted-foreground hover:text-foreground transition-colors"
            aria-label={expanded ? "Collapse excerpt" : "Expand excerpt"}
          >
            {expanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
          </button>
        )}
      </div>
      {expanded && source.excerpt && (
        <div className="px-3 pb-2.5 border-t border-border pt-2 text-muted-foreground leading-relaxed">
          {source.excerpt}
        </div>
      )}
    </div>
  );
}

function MessageBubble({ message }: { message: Message }) {
  const isUser = message.role === "user";
  const isEmpty = !message.content && message.streaming;
  const isRetrieving = isEmpty && !message.retrievalDone;

  return (
    <div className={`flex gap-3 ${isUser ? "flex-row-reverse" : "flex-row"}`}>
      <div
        className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 text-sm font-medium shadow-sm ${
          isUser
            ? "bg-primary text-primary-foreground"
            : "bg-secondary text-secondary-foreground border border-border"
        }`}
      >
        {isUser ? "You" : "KB"}
      </div>

      <div className={`flex flex-col gap-2 max-w-[85%] ${isUser ? "items-end" : "items-start"}`}>
        <div
          className={`px-4 py-3 rounded-2xl text-sm leading-relaxed shadow-sm ${
            isUser
              ? "bg-primary text-primary-foreground rounded-tr-sm"
              : "bg-card border border-border text-foreground rounded-tl-sm"
          }`}
        >
          {isEmpty ? (
            isRetrieving ? <RetrievingIndicator /> : <TypingIndicator />
          ) : isUser ? (
            <p className="whitespace-pre-wrap">{message.content}</p>
          ) : (
            <div className="prose prose-sm max-w-none dark:prose-invert prose-p:my-1.5 prose-headings:my-2 prose-li:my-0.5 prose-ul:my-1.5 prose-ol:my-1.5 prose-pre:my-2 prose-blockquote:my-2">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                  a: ({ href, children, ...props }) => {
                    // Detect citation links by their text content ("cite:N")
                    // The href is the real passage URL (passes react-markdown sanitisation)
                    const childText = Array.isArray(children)
                      ? children.join("")
                      : typeof children === "string"
                      ? children
                      : "";
                    const citeMatch = childText.match(/^cite:(\d+)$/);
                    if (citeMatch) {
                      const n = parseInt(citeMatch[1], 10);
                      const passage = message.passages?.[n - 1];
                      const url = href ?? passage?.url;
                      if (url) {
                        return (
                          <sup>
                            <a
                              href={url}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={passage?.sectionHeading ?? url}
                              className="text-primary font-semibold no-underline hover:underline text-[10px] align-super"
                            >
                              [{n}]
                            </a>
                          </sup>
                        );
                      }
                    }
                    return (
                      <a href={href} target="_blank" rel="noopener noreferrer" {...props}>
                        {children}
                      </a>
                    );
                  },
                }}
              >
                {message.passages?.length
                  ? injectCitations(message.content, message.passages)
                  : message.content}
              </ReactMarkdown>
            </div>
          )}
          {message.streaming && message.content && (
            <span className="inline-block w-0.5 h-4 bg-current align-middle ml-0.5 animate-pulse" />
          )}
        </div>

        {!isUser && message.perfStats && (
          <div className="w-full space-y-1">
            <PerfPanel stats={message.perfStats} />
            {message.perfStats.retrieval.graphTrace && (
              <GraphPanel trace={message.perfStats.retrieval.graphTrace} />
            )}
          </div>
        )}

        {!message.streaming && message.sources && message.sources.length > 0 && (() => {
          // Deduplicate by page URL stripping only the fragment/hash (query params kept)
          const seen = new Set<string>();
          const uniqueSources = message.sources!.filter((s) => {
            try {
              const u = new URL(s.url);
              const key = u.origin + u.pathname + u.search;
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            } catch {
              if (seen.has(s.url)) return false;
              seen.add(s.url);
              return true;
            }
          });

          const getLabel = (s: Source) => {
            if (s.sectionHeading) return s.sectionHeading;
            try {
              const u = new URL(s.url);
              const host = u.hostname.replace("www.", "");
              const path = decodeURIComponent(u.pathname.replace(/\/$/, "")).replace(/[-_]/g, " ");
              return path && path !== "/" ? `${host}${path}` : host;
            } catch {
              return s.url;
            }
          };

          return (
            <div className="w-full space-y-1.5">
              <div className="px-3 py-2.5 rounded-xl border border-border bg-card text-xs space-y-1.5">
                <p className="flex items-center gap-1 text-muted-foreground font-medium">
                  <BookOpen className="w-3 h-3" />
                  Sources
                </p>
                <ol className="space-y-1">
                  {uniqueSources.map((s, i) => (
                    <li key={i} className="flex items-start gap-1.5">
                      <span className="shrink-0 text-muted-foreground tabular-nums">{i + 1}.</span>
                      <a
                        href={s.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="group flex items-center gap-1 text-primary hover:underline underline-offset-2 leading-snug"
                      >
                        <span className="line-clamp-1">{getLabel(s)}</span>
                        <ExternalLink className="w-2.5 h-2.5 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity" />
                      </a>
                    </li>
                  ))}
                </ol>
              </div>

              <div>
                <p className="text-xs text-muted-foreground mb-1.5 flex items-center gap-1">
                  <BookOpen className="w-3 h-3" />
                  Excerpts
                </p>
                <div className="flex flex-col gap-1.5">
                  {message.sources!.map((source, i) => (
                    <CitationCard key={i} source={source} index={i} />
                  ))}
                </div>
              </div>
            </div>
          );
        })()}
      </div>
    </div>
  );
}

export default function ChatPage() {
  const [model, setModel] = useState<Model>("claude-sonnet-4-6");
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const apiBase = (() => {
    const base = BASE_URL.endsWith("/") ? BASE_URL.slice(0, -1) : BASE_URL;
    return `${base}/api`;
  })();

  const scrollToBottom = useCallback(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, []);

  useEffect(() => {
    scrollToBottom();
  }, [messages, scrollToBottom]);

  useEffect(() => {
    fetch(`${apiBase}/kb/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    })
      .then((r) => r.json())
      .then((d) => setConversationId(d.id))
      .catch(() => {});
  }, [apiBase]);

  const handleReset = useCallback(() => {
    if (abortRef.current) abortRef.current.abort();
    setMessages([]);
    setInput("");
    setError(null);
    setIsLoading(false);
    fetch(`${apiBase}/kb/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    })
      .then((r) => r.json())
      .then((d) => setConversationId(d.id))
      .catch(() => {});
  }, [apiBase]);

  const sendMessage = useCallback(
    async (text: string) => {
      if (!text.trim() || isLoading || !conversationId) return;

      setError(null);
      setInput("");
      setIsLoading(true);

      const userMsgId = crypto.randomUUID();
      const assistantMsgId = crypto.randomUUID();

      setMessages((prev) => [
        ...prev,
        { id: userMsgId, role: "user", content: text.trim() },
        { id: assistantMsgId, role: "assistant", content: "", streaming: true, retrievalDone: false },
      ]);

      const ctrl = new AbortController();
      abortRef.current = ctrl;

      try {
        const res = await fetch(`${apiBase}/kb/conversations/${conversationId}/messages`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: text.trim(), model }),
          signal: ctrl.signal,
        });

        if (!res.ok) throw new Error(`Server error ${res.status}`);

        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let streamError: string | null = null;

        outer: while (true) {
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

            if (evt.type === "retrieval_done") {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantMsgId ? { ...m, retrievalDone: true } : m
                )
              );
            } else if (evt.type === "delta") {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantMsgId
                    ? { ...m, content: m.content + (evt.text as string), retrievalDone: true }
                    : m
                )
              );
            } else if (evt.type === "done") {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantMsgId
                    ? {
                        ...m,
                        streaming: false,
                        sources: (evt.sources as Source[]) ?? [],
                        passages: (evt.passages as Passage[]) ?? [],
                        perfStats: (evt.perfStats as PerfStats) ?? undefined,
                      }
                    : m
                )
              );
            } else if (evt.type === "error") {
              streamError = (evt.message as string) ?? "Failed to generate response";
              break outer;
            }
          }
        }

        if (streamError) {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantMsgId
                ? { ...m, streaming: false, content: streamError! }
                : m
            )
          );
          setError(streamError);
        } else {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantMsgId && m.streaming ? { ...m, streaming: false } : m
            )
          );
        }
      } catch (err: unknown) {
        if (err instanceof Error && err.name === "AbortError") return;
        const msg = err instanceof Error ? err.message : "Something went wrong. Please try again.";
        setError(msg);
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantMsgId ? { ...m, streaming: false, content: "" } : m
          )
        );
      } finally {
        setIsLoading(false);
        abortRef.current = null;
      }
    },
    [isLoading, conversationId, apiBase, model]
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendMessage(input);
    }
  };

  const isEmpty = messages.length === 0;
  const notReady = !conversationId;

  return (
    <div className="flex flex-col h-screen bg-background">
      <header className="shrink-0 border-b border-border bg-card/80 backdrop-blur-sm px-4 py-3 flex items-center gap-3 shadow-sm">
        <div className="flex items-center gap-3 flex-1 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-primary flex items-center justify-center shadow-sm shrink-0">
            <BookOpen className="w-4 h-4 text-primary-foreground" />
          </div>
          <div className="min-w-0">
            <h1 className="font-semibold text-foreground text-sm leading-tight truncate">
              MOM Employment Practices
            </h1>
            <p className="text-xs text-muted-foreground">Knowledge Base Assistant</p>
          </div>
        </div>

        <div className="flex items-center gap-1 bg-muted rounded-lg p-0.5 shrink-0">
          {MODELS.map((m) => (
            <button
              key={m.id}
              onClick={() => setModel(m.id)}
              title={m.description}
              className={`relative px-3 py-1.5 rounded-md text-xs font-medium transition-all duration-150 ${
                model === m.id
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {m.label}
              {model === m.id && m.id === "claude-haiku-4-5" && (
                <span className="absolute -top-1.5 -right-1 text-[9px] bg-green-500 text-white rounded-full px-1 leading-tight font-semibold">
                  Fast
                </span>
              )}
            </button>
          ))}
        </div>

        <button
          onClick={handleReset}
          disabled={isEmpty && !isLoading}
          title="New conversation"
          className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground disabled:opacity-40 disabled:cursor-not-allowed transition-colors px-2.5 py-1.5 rounded-lg hover:bg-accent shrink-0"
        >
          <RotateCcw className="w-3.5 h-3.5" />
          New chat
        </button>
        <Link
          href="/admin"
          title="Knowledge Base Admin"
          className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors px-2.5 py-1.5 rounded-lg hover:bg-accent shrink-0"
        >
          <Settings className="w-3.5 h-3.5" />
          KB Admin
        </Link>
      </header>

      <div className="flex-1 overflow-y-auto">
        {isEmpty ? (
          <div className="flex flex-col items-center justify-center h-full px-4 py-12 text-center">
            <div className="w-16 h-16 rounded-2xl bg-primary/10 flex items-center justify-center mb-5 shadow-md">
              <BookOpen className="w-8 h-8 text-primary" />
            </div>
            <h2 className="text-xl font-semibold text-foreground mb-2">
              Singapore Employment Practices
            </h2>
            <p className="text-sm text-muted-foreground max-w-sm mb-8 leading-relaxed">
              Ask anything about Singapore's employment laws — leave entitlements, CPF, overtime, retrenchment, and more.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 w-full max-w-lg">
              {SUGGESTED_QUESTIONS.map((q) => (
                <button
                  key={q}
                  onClick={() => sendMessage(q)}
                  disabled={notReady}
                  className="text-left px-3.5 py-2.5 rounded-xl border border-border bg-card hover:bg-accent/40 hover:border-primary/30 text-sm text-foreground transition-all duration-150 shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {q}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="max-w-3xl mx-auto px-4 py-6 flex flex-col gap-6">
            {messages.map((message) => (
              <MessageBubble key={message.id} message={message} />
            ))}
            {error && (
              <div className="flex items-center gap-2 px-4 py-3 rounded-xl bg-destructive/10 border border-destructive/20 text-destructive text-sm">
                <span>{error}</span>
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>
        )}
      </div>

      <div className="shrink-0 border-t border-border bg-card/80 backdrop-blur-sm px-4 py-3">
        <div className="max-w-3xl mx-auto">
          <div className="flex items-end gap-2 bg-background rounded-2xl border border-border shadow-sm px-3 py-2 focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-primary/10 transition-all">
            <textarea
              ref={textareaRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={notReady ? "Connecting…" : "Ask about Singapore employment practices..."}
              rows={1}
              disabled={isLoading || notReady}
              className="flex-1 resize-none bg-transparent text-sm text-foreground placeholder:text-muted-foreground outline-none py-1 max-h-32 disabled:opacity-60"
              style={{ minHeight: "24px" }}
              onInput={(e) => {
                const el = e.currentTarget;
                el.style.height = "auto";
                el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
              }}
            />
            <button
              onClick={() => sendMessage(input)}
              disabled={!input.trim() || isLoading || notReady}
              className="flex items-center justify-center w-8 h-8 rounded-xl bg-primary text-primary-foreground disabled:opacity-40 disabled:cursor-not-allowed hover:opacity-90 active:scale-95 transition-all shadow-sm shrink-0"
            >
              {isLoading ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Send className="w-4 h-4" />
              )}
            </button>
          </div>
          <p className="text-center text-xs text-muted-foreground mt-2">
            Answers are based on MOM's employment practices guidelines. Always verify with official sources.
          </p>
        </div>
      </div>
    </div>
  );
}
