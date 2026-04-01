import { useState, useRef, useEffect, useCallback } from "react";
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
} from "lucide-react";

const BASE_URL = import.meta.env.BASE_URL ?? "/";

interface Source {
  title: string;
  url: string;
  snippet?: string;
}

interface RetrievalTimings {
  embedAndKeywordMs: number;
  vectorMs: number;
  graphMs: number;
  rerankMs: number;
  totalRetrievalMs: number;
}

interface RetrievalStats {
  timings: RetrievalTimings;
  counts: { keyword: number; vector: number; graph: number; final: number };
  topScore: number;
}

interface PerfStats {
  retrieval: RetrievalStats;
  llmMs: number;
  totalMs: number;
}

interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  sources?: Source[];
  streaming?: boolean;
  retrievalDone?: boolean;
  perfStats?: PerfStats;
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

function bar(ms: number, maxMs: number) {
  const pct = Math.min(100, Math.round((ms / maxMs) * 100));
  return pct;
}

function PerfPanel({ stats }: { stats: PerfStats }) {
  const [open, setOpen] = useState(false);
  const { retrieval, llmMs, totalMs } = stats;
  const { timings, counts } = retrieval;

  const maxMs = Math.max(
    timings.embedAndKeywordMs,
    timings.vectorMs,
    timings.graphMs,
    timings.rerankMs,
    llmMs,
    1
  );

  const rows: { label: string; icon: React.ReactNode; ms: number; detail?: string }[] = [
    {
      label: "Embed + BM25",
      icon: <Search className="w-3 h-3" />,
      ms: timings.embedAndKeywordMs,
      detail: `${counts.keyword} keyword hits`,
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
      label: "LLM generation",
      icon: <Zap className="w-3 h-3" />,
      ms: llmMs,
      detail: `claude-sonnet-4-6`,
    },
  ];

  return (
    <div className="mt-1 rounded-xl border border-border bg-muted/40 overflow-hidden text-xs">
      <button
        onClick={() => setOpen((o) => !o)}
        className="w-full flex items-center justify-between px-3 py-2 hover:bg-muted/60 transition-colors text-muted-foreground"
      >
        <div className="flex items-center gap-1.5 font-medium">
          <Clock className="w-3 h-3 text-primary" />
          <span className="text-foreground">
            {totalMs < 1000 ? `${totalMs} ms` : `${(totalMs / 1000).toFixed(1)} s`} total
          </span>
          <span className="text-muted-foreground">
            · {timings.totalRetrievalMs} ms retrieval · {llmMs} ms LLM
          </span>
        </div>
        {open ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
      </button>

      {open && (
        <div className="px-3 pb-3 space-y-2 border-t border-border pt-2">
          <div className="grid grid-cols-2 gap-x-6 gap-y-1 text-muted-foreground mb-2">
            <span>Top chunk score: <span className="text-foreground font-medium">{retrieval.topScore}</span></span>
            <span>Final chunks: <span className="text-foreground font-medium">{counts.final}</span></span>
          </div>
          <div className="space-y-1.5">
            {rows.map((row) => (
              <div key={row.label} className="space-y-0.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-muted-foreground">
                    {row.icon}
                    <span>{row.label}</span>
                    {row.detail && (
                      <span className="text-muted-foreground/60">({row.detail})</span>
                    )}
                  </div>
                  <span className="font-mono text-foreground tabular-nums">
                    {row.ms} ms
                  </span>
                </div>
                <div className="h-1 rounded-full bg-border overflow-hidden">
                  <div
                    className="h-full rounded-full bg-primary/50 transition-all duration-500"
                    style={{ width: `${bar(row.ms, maxMs)}%` }}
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

function SourceCard({ source }: { source: Source }) {
  const hostname = (() => {
    try {
      return new URL(source.url).hostname.replace("www.", "");
    } catch {
      return source.url;
    }
  })();

  return (
    <a
      href={source.url}
      target="_blank"
      rel="noopener noreferrer"
      className="group flex items-start gap-2 p-2.5 rounded-lg border border-border bg-card hover:bg-accent/30 hover:border-primary/30 transition-all duration-150 text-xs"
    >
      <ExternalLink className="w-3 h-3 mt-0.5 shrink-0 text-muted-foreground group-hover:text-primary transition-colors" />
      <div className="min-w-0">
        <p className="font-medium text-foreground truncate leading-tight">{source.title || hostname}</p>
        <p className="text-muted-foreground truncate mt-0.5">{hostname}</p>
      </div>
    </a>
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
              <ReactMarkdown remarkPlugins={[remarkGfm]}>
                {message.content}
              </ReactMarkdown>
            </div>
          )}
          {message.streaming && message.content && (
            <span className="inline-block w-0.5 h-4 bg-current align-middle ml-0.5 animate-pulse" />
          )}
        </div>

        {!isUser && message.perfStats && (
          <div className="w-full">
            <PerfPanel stats={message.perfStats} />
          </div>
        )}

        {!message.streaming && message.sources && message.sources.length > 0 && (
          <div className="w-full">
            <p className="text-xs text-muted-foreground mb-1.5 flex items-center gap-1">
              <BookOpen className="w-3 h-3" />
              Sources
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
              {message.sources.map((source, i) => (
                <SourceCard key={i} source={source} />
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default function ChatPage() {
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const scrollToBottom = useCallback(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, []);

  useEffect(() => {
    scrollToBottom();
  }, [messages, scrollToBottom]);

  const apiBase = (() => {
    const base = BASE_URL.endsWith("/") ? BASE_URL.slice(0, -1) : BASE_URL;
    return `${base}/api`;
  })();

  const createConversation = useCallback(async (): Promise<string> => {
    const res = await fetch(`${apiBase}/kb/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    if (!res.ok) throw new Error("Failed to create conversation");
    const data = await res.json();
    return data.id;
  }, [apiBase]);

  const sendMessage = useCallback(
    async (text: string) => {
      if (!text.trim() || isLoading) return;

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

      try {
        let convId = conversationId;
        if (!convId) {
          convId = await createConversation();
          setConversationId(convId);
        }

        const ctrl = new AbortController();
        abortRef.current = ctrl;

        const res = await fetch(`${apiBase}/kb/conversations/${convId}/messages`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: text.trim() }),
          signal: ctrl.signal,
        });

        if (!res.ok) throw new Error(`Server error ${res.status}`);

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
            try {
              const evt = JSON.parse(line.slice(6));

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
                      ? { ...m, content: m.content + evt.text, retrievalDone: true }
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
                          sources: evt.sources ?? [],
                          perfStats: evt.perfStats ?? undefined,
                        }
                      : m
                  )
                );
              } else if (evt.type === "error") {
                throw new Error(evt.message ?? "Stream error");
              }
            } catch {
              // ignore malformed SSE lines
            }
          }
        }
      } catch (err: unknown) {
        if (err instanceof Error && err.name === "AbortError") return;
        setError("Something went wrong. Please try again.");
        setMessages((prev) => prev.filter((m) => m.id !== assistantMsgId));
      } finally {
        setIsLoading(false);
        abortRef.current = null;
      }
    },
    [isLoading, conversationId, apiBase, createConversation]
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendMessage(input);
    }
  };

  const handleReset = () => {
    if (abortRef.current) abortRef.current.abort();
    setConversationId(null);
    setMessages([]);
    setInput("");
    setError(null);
    setIsLoading(false);
  };

  const isEmpty = messages.length === 0;

  return (
    <div className="flex flex-col h-screen bg-background">
      <header className="shrink-0 border-b border-border bg-card/80 backdrop-blur-sm px-4 py-3 flex items-center justify-between shadow-sm">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-lg bg-primary flex items-center justify-center shadow-sm">
            <BookOpen className="w-4 h-4 text-primary-foreground" />
          </div>
          <div>
            <h1 className="font-semibold text-foreground text-sm leading-tight">MOM Employment Practices</h1>
            <p className="text-xs text-muted-foreground">Knowledge Base Assistant</p>
          </div>
        </div>
        <button
          onClick={handleReset}
          disabled={isEmpty && !isLoading}
          title="New conversation"
          className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground disabled:opacity-40 disabled:cursor-not-allowed transition-colors px-2.5 py-1.5 rounded-lg hover:bg-accent"
        >
          <RotateCcw className="w-3.5 h-3.5" />
          New chat
        </button>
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
                  className="text-left px-3.5 py-2.5 rounded-xl border border-border bg-card hover:bg-accent/40 hover:border-primary/30 text-sm text-foreground transition-all duration-150 shadow-sm"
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
              placeholder="Ask about Singapore employment practices..."
              rows={1}
              disabled={isLoading}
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
              disabled={!input.trim() || isLoading}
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
