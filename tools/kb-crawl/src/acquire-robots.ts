const BOT = "KnowledgeBaseBot";

interface Rule {
  segments: string[];
  anchored: boolean;
  length: number;
  allow: boolean;
}

interface Group {
  agents: string[];
  rules: Rule[];
  delay: number;
  hasDirectives: boolean;
}

function robotPath(value: string): string {
  return value
    .replace(/[^\x00-\x7f]/gu, char => encodeURIComponent(char))
    .replace(/%[0-9a-f]{2}/gi, sequence => {
      const char = String.fromCharCode(Number.parseInt(sequence.slice(1), 16));
      return /^[a-z0-9_~.-]$/i.test(char) ? char : sequence.toUpperCase();
    });
}

export interface RobotsRules {
  allows(url: URL): boolean;
  delayMs: number;
}

function matches(rule: Rule, path: string): boolean {
  const [first, ...rest] = rule.segments;
  if (!path.startsWith(first)) return false;
  if (!rest.length) return !rule.anchored || path.length === first.length;
  let offset = first.length;
  for (let index = 0; index < rest.length; index++) {
    const segment = rest[index];
    if (rule.anchored && index === rest.length - 1) {
      return path.endsWith(segment) && path.length - segment.length >= offset;
    }
    const start = path.indexOf(segment, offset);
    if (start === -1) return false;
    offset = start + segment.length;
  }
  return true;
}

export function parseRobots(text: string): RobotsRules {
  const groups: Group[] = [];
  let group: Group | undefined;
  for (const line of text.split(/\r?\n/)) {
    const field = /^\s*([a-z-]+)\s*:\s*(.*?)\s*$/i.exec(line.split("#", 1)[0]);
    if (!field) continue;
    const [, rawName, value] = field;
    const name = rawName.toLowerCase();
    if (name === "user-agent" && value) {
      if (!group || group.hasDirectives) {
        group = { agents: [], rules: [], delay: 0, hasDirectives: false };
        groups.push(group);
      }
      group.agents.push(value.toLowerCase());
    } else if (group && ["allow", "disallow", "crawl-delay"].includes(name)) {
      group.hasDirectives = true;
      if (name === "crawl-delay" && /^\d+(?:\.\d+)?$/.test(value)) {
        group.delay = Math.max(group.delay, Number(value) * 1000);
      } else if (value.startsWith("/")) {
        const path = robotPath(value);
        const anchored = path.endsWith("$");
        const segments = (anchored ? path.slice(0, -1) : path).split("*");
        const length = segments.reduce((total, segment) => total + segment.length, 0);
        group.rules.push({ segments, anchored, length, allow: name === "allow" });
      }
    }
  }
  const specific = groups.filter(candidate => candidate.agents.includes(BOT.toLowerCase()));
  const matching = specific.length ? specific : groups.filter(candidate => candidate.agents.includes("*"));
  const rules = matching.flatMap(candidate => candidate.rules)
    .sort((a, b) => b.length - a.length || Number(b.allow) - Number(a.allow));
  return {
    allows: url => {
      const path = robotPath(url.pathname + url.search);
      return rules.find(rule => matches(rule, path))?.allow ?? true;
    },
    delayMs: Math.max(0, ...matching.map(candidate => candidate.delay)),
  };
}

export const userAgent = `${BOT}/1.0`;
