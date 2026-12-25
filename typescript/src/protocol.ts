export const MAX_INLINE_MEMBERS = 20;

export interface ReactionDirective {
  emoji: string;
  shortcode: string;
}

const NO_REPLY_RE =
  /^\s*(?:[`*_~]*)(?:\[\[\s*NO_REPLY\s*\]\]|\[\s*NO_REPLY\s*\]|NO_REPLY|<\s*no_reply\s*\/?>|\[\s*no\s+reply(?:\s+sent|\s+needed)?\s*\]|\(\s*no\s+reply(?:\s+sent|\s+needed)?\s*\)|no\s+reply\s+needed\.?)(?:[`*_~]*)\s*$/i;

const REACT_DIRECTIVE_RE = /\[\[\s*REACT\s*:\s*([^\]]+?)\s*\]\]/gi;

const EMOJI_TO_SHORTCODE: Record<string, string> = {
  "👍": "thumbsup",
  "👎": "thumbsdown",
  "✅": "white_check_mark",
  "🔥": "fire",
  "🎉": "tada",
  "❤️": "heart",
  "❤": "heart",
  "👀": "eyes",
  "🚀": "rocket",
  "🙌": "raised_hands",
  "💡": "bulb",
  "👏": "clap",
  "😄": "smile",
  "🤔": "thinking_face",
};

const SHORTCODE_TO_EMOJI: Record<string, string> = Object.fromEntries(
  Object.entries(EMOJI_TO_SHORTCODE).map(([emoji, sc]) => [sc, emoji]),
);

const INTERNAL_NOTICE_PREFIXES = [
  "⚡ interrupting current task",
  "↪ redirected current run",
  "[interrupt:",
  "stopped before this turn started.",
  "⚠️ hermes is shutting down",
  "⚠ hermes is shutting down",
  "hermes is shutting down",
  "♻️ gateway online",
  "♻ gateway online",
  "gateway online —",
  "gateway online -",
  "gateway restarting",
  "gateway shutting down",
];

const EXACT_STATUS_PHRASES = [
  "compressing context",
  "context compacted",
  "context compressed",
  "unable to compact context",
  "failed to compact context",
  "compacting context",
  "compacting conversation",
  "compacting history",
  "compacting session",
  "compacting memory",
  "conversation compacted",
  "session compacted",
  "summarizing context",
  "summarizing conversation",
];

const PROVIDER_ERROR_PREFIXES = [
  "⚠️ error:",
  "⚠ error:",
  "❌ error:",
  "the model request failed.",
  "cannot reach the model provider",
  "failed to reach model provider",
  "model provider error",
  "provider error:",
  "upstream provider error",
  "llm request failed",
  "api request failed",
];

export function cleanReplyText(raw: string | null | undefined): string {
  if (!raw) return "";
  let text = String(raw).replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  if (/^`+\s*(\[\[)?NO_REPLY(\]\])?\s*`+$/i.test(text)) {
    text = text.replace(/`/g, "").trim();
  }
  return text;
}

export function extractReactionDirective(raw: string | null | undefined): {
  reaction: ReactionDirective | null;
  remainingText: string;
} {
  const cleaned = cleanReplyText(raw);
  if (!cleaned) return { reaction: null, remainingText: "" };
  let reaction: ReactionDirective | null = null;
  const stripped = cleaned
    .replace(REACT_DIRECTIVE_RE, (_m, token: string) => {
      if (!reaction) {
        const val = String(token || "").trim().replace(/^:|:$/g, "");
        if (val) {
          if (EMOJI_TO_SHORTCODE[val]) {
            reaction = { emoji: val, shortcode: EMOJI_TO_SHORTCODE[val] };
          } else {
            const sc = val.toLowerCase().replace(/\s+/g, "_");
            reaction = { emoji: SHORTCODE_TO_EMOJI[sc] || "👍", shortcode: sc };
          }
        }
      }
      return "";
    })
    .replace(/^`+\s*`+$/g, "")
    .trim();
  return { reaction, remainingText: stripped };
}

export function isSilentNoReply(raw: string | null | undefined): boolean {
  const cleaned = cleanReplyText(raw);
  if (!cleaned) return true;
  if (NO_REPLY_RE.test(cleaned)) return true;
  if (/^(\[\[)?NO_REPLY(\]\])?[\s.!?:—-]*$/i.test(cleaned)) return true;
  return false;
}

export function isInternalNotice(raw: string | null | undefined): boolean {
  const lines = String(raw || "")
    .split(/\r?\n/)
    .map((l) => l.trim().toLowerCase())
    .filter(Boolean);
  if (lines.length === 0) return false;
  if (PROVIDER_ERROR_PREFIXES.some((p) => lines[0].startsWith(p))) return true;
  return lines.every(
    (ln) =>
      INTERNAL_NOTICE_PREFIXES.some((p) => ln.startsWith(p)) ||
      PROVIDER_ERROR_PREFIXES.some((p) => ln.startsWith(p)) ||
      EXACT_STATUS_PHRASES.some(
        (phrase) =>
          ln === phrase ||
          (ln.startsWith(phrase) && ".!:([—-".includes(ln[phrase.length] || "")),
      ),
  );
}

export function markdownToRichText(text: string): { blocks: unknown[] } {
  const makeText = (
    val: string,
    style: { bold?: boolean; italic?: boolean; strike?: boolean; code?: boolean } = {},
  ) => ({
    type: "text",
    text: val,
    style: {
      bold: Boolean(style.bold),
      italic: Boolean(style.italic),
      strike: Boolean(style.strike),
      code: Boolean(style.code),
    },
  });

  const parseInlines = (line: string): unknown[] => {
    const re =
      /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*)|(~~[^~\n]+~~)|(~[^~\n]+~)|((?<!\w)_[^_\n]+_(?!\w))|(\[([^\]]+)\]\((https?:\/\/[^)\s]+)\))/g;
    const nodes: unknown[] = [];
    let pos = 0;
    for (const m of line.matchAll(re)) {
      const idx = m.index ?? 0;
      if (idx > pos) nodes.push(makeText(line.slice(pos, idx)));
      if (m[1]) nodes.push(makeText(m[1].slice(1, -1), { code: true }));
      else if (m[2]) nodes.push(makeText(m[2].slice(2, -2), { bold: true }));
      else if (m[3]) nodes.push(makeText(m[3].slice(1, -1), { bold: true }));
      else if (m[4]) nodes.push(makeText(m[4].slice(2, -2), { strike: true }));
      else if (m[5]) nodes.push(makeText(m[5].slice(1, -1), { strike: true }));
      else if (m[6]) nodes.push(makeText(m[6].slice(1, -1), { italic: true }));
      else if (m[7]) nodes.push({ type: "link", url: m[9], label: m[8] });
      pos = idx + m[0].length;
    }
    if (pos < line.length) nodes.push(makeText(line.slice(pos)));
    if (nodes.length === 0) nodes.push(makeText(""));
    return nodes;
  };

  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  const blocks: unknown[] = [];
  let i = 0;
  while (i < lines.length) {
    const stripped = lines[i].trim();
    if (!stripped) {
      i += 1;
      continue;
    }
    if (stripped.startsWith("```")) {
      const lang = stripped.slice(3).trim() || null;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: "code_block", language: lang, code: codeLines.join("\n") });
      continue;
    }
    if (/^[-*•]\s+/.test(stripped)) {
      const items: unknown[][] = [];
      while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
        items.push(parseInlines(lines[i].trim().replace(/^[-*•]\s+/, "")));
        i += 1;
      }
      blocks.push({ type: "bullet_list", items });
      continue;
    }
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      const cs = cur.trim();
      if (!cs || cs.startsWith("```") || /^[-*•]\s+/.test(cs)) break;
      paraLines.push(cur);
      i += 1;
    }
    const inlines: unknown[] = [];
    paraLines.forEach((pl, idx) => {
      if (idx > 0) inlines.push({ type: "line_break" });
      inlines.push(...parseInlines(pl));
    });
    blocks.push({ type: "paragraph", inlines });
  }
  if (blocks.length === 0) blocks.push({ type: "paragraph", inlines: [makeText("")] });
  return { blocks };
}

export function extractMentionedHandles(text: string | null | undefined): string[] {
  const seen = new Set<string>();
  for (const m of String(text || "").matchAll(/(^|[\s([{"'.,;!?])@([a-zA-Z0-9._-]+)/g)) {
    if (m[2]) seen.add(m[2].toLowerCase());
  }
  return [...seen];
}

export function isDirectMention(
  text: string | null | undefined,
  selfHandle: string,
  bodyJson: unknown = null,
  selfUserId = "",
): boolean {
  const handles = extractMentionedHandles(text);
  const self = String(selfHandle || "").toLowerCase();
  if (self && handles.includes(self)) return true;
  if (selfUserId && bodyJson) {
    try {
      if (JSON.stringify(bodyJson).includes(`"user_id":"${selfUserId}"`)) return true;
    } catch {}
  }
  return false;
}

export function isMentioned(
  text: string | null | undefined,
  selfHandle: string,
  bodyJson: unknown = null,
  selfUserId = "",
): boolean {
  if (isDirectMention(text, selfHandle, bodyJson, selfUserId)) return true;
  const handles = extractMentionedHandles(text);
  return handles.includes("channel") || handles.includes("here") || handles.includes("everyone");
}

export function computeStaggerDelayMs(params: {
  isDirect: boolean;
  isDirectMention: boolean;
  recentlyParticipated?: boolean;
  minMs?: number;
  maxMs?: number;
  recentMinMs?: number;
  recentMaxMs?: number;
  random?: () => number;
}): number {
  if (params.isDirect || params.isDirectMention) return 0;
  const rnd = params.random ?? Math.random;
  if (params.recentlyParticipated) {
    const lo = Math.max(0, params.recentMinMs ?? 1200);
    const hi = Math.max(lo, params.recentMaxMs ?? 3500);
    return Math.round(lo + rnd() * (hi - lo));
  }
  const lo = Math.max(0, params.minMs ?? 2000);
  const hi = Math.max(lo, params.maxMs ?? 10_000);
  return Math.round(lo + rnd() * (hi - lo));
}

export function formatRoomIdLabel(channelKind: string, channelId: string, channelName = ""): string {
  const kind = String(channelKind || "public");
  const idPart = channelId ? ` id=${channelId}` : "";
  if (kind === "direct") return `dm${idPart}`;
  if (kind === "group_direct") return `group_dm${idPart}`;
  const slug = String(channelName || "").replace(/^#/, "").trim();
  if (kind === "private") return `${slug ? `private:#${slug}` : "private"}${idPart}`;
  return `${slug ? `#${slug}` : kind}${idPart}`;
}

export function formatMembersSummary(participants: string[] = [], maxInline = MAX_INLINE_MEMBERS): string {
  const unique = [...new Set(participants.map((p) => String(p || "").trim()).filter(Boolean))].sort();
  if (unique.length === 0) return "";
  if (unique.length > maxInline) return `${unique.length} members`;
  return unique.join(", ");
}

export function formatRoomContext(params: {
  selfName: string;
  selfHandle: string;
  channelId?: string;
  channelKind: string;
  channelName?: string;
  participants?: string[];
  senderLabel?: string;
  mentionedHandles?: string[];
  threadRootId?: string | null;
  body: string;
  historyLines?: string[];
  roomUpdateLines?: string[];
  activeTypers?: string[];
  isBatch?: boolean;
  isSessionInit?: boolean;
  membersUpdated?: boolean;
}): string {
  const lines: string[] = [];
  const membersSummary = formatMembersSummary(params.participants || []);

  if (params.isSessionInit ?? true) {
    const parts = [
      `you=${params.selfName} (@${params.selfHandle})`,
      `room=${formatRoomIdLabel(params.channelKind, params.channelId || "", params.channelName || "")}`,
    ];
    if (membersSummary) parts.push(`members=${membersSummary}`);
    if (params.threadRootId) parts.push(`thread=${params.threadRootId}`);
    lines.push(`[bbchat session: ${parts.join(" | ")}]`);
  } else if (params.membersUpdated && membersSummary) {
    lines.push(`[bbchat members: ${membersSummary}]`);
  }

  if (params.historyLines?.length) {
    lines.push("[recent room messages]");
    lines.push(...params.historyLines);
    lines.push("[new message(s)]");
  }
  if (params.mentionedHandles?.length) {
    lines.push(`[mentions: ${params.mentionedHandles.map((h) => `@${h}`).join(", ")}]`);
  }
  if (params.isBatch) {
    lines.push(params.body);
  } else {
    lines.push(params.senderLabel ? `${params.senderLabel}: ${params.body}` : params.body);
  }
  if (params.roomUpdateLines?.length) {
    lines.push("[room activity while you waited]");
    lines.push(...params.roomUpdateLines);
    lines.push(
      "[etiquette check: if a teammate already covered this, react with [[REACT:👍]] or output NO_REPLY instead of repeating them.]",
    );
  }
  if (params.activeTypers?.length) {
    lines.push(`[currently typing: ${params.activeTypers.join(", ")}]`);
  }
  return lines.join("\n");
}

export class BurstGuard {
  private readonly timestamps = new Map<string, number[]>();

  constructor(
    private readonly maxReplies = 4,
    private readonly windowMs = 60_000,
  ) {}

  allow(roomKey: string, now = Date.now()): boolean {
    if (this.maxReplies <= 0) return true;
    const cutoff = now - this.windowMs;
    const list = (this.timestamps.get(roomKey) ?? []).filter((ts) => ts > cutoff);
    if (list.length >= this.maxReplies) {
      this.timestamps.set(roomKey, list);
      return false;
    }
    list.push(now);
    this.timestamps.set(roomKey, list);
    return true;
  }
}

export class GroupCoalescer<T> {
  private readonly lastFlushAt = new Map<string, number>();
  private readonly buffers = new Map<string, T[]>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly firstBufferedAt = new Map<string, number>();
  private readonly busy = new Set<string>();
  private readonly typingHoldMaxMs: number;
  private readonly typingStepMs: number;
  private readonly isPeerTyping: ((key: string) => boolean | Promise<boolean>) | null;

  constructor(
    private readonly debounceMs: number,
    private readonly onFlush: (key: string, items: T[]) => void | Promise<void>,
    opts: {
      typingHoldMaxMs?: number;
      typingStepMs?: number;
      isPeerTyping?: ((key: string) => boolean | Promise<boolean>) | null;
    } = {},
  ) {
    this.typingHoldMaxMs = Math.max(this.debounceMs, opts.typingHoldMaxMs ?? 20_000);
    this.typingStepMs = Math.max(25, opts.typingStepMs ?? 4000);
    this.isPeerTyping = opts.isPeerTyping ?? null;
  }

  markBusy(key: string): void {
    this.busy.add(key);
  }

  markIdle(key: string): void {
    this.busy.delete(key);
    this.lastFlushAt.set(key, Date.now());
    const buf = this.buffers.get(key);
    if (buf && buf.length > 0 && !this.timers.has(key)) {
      this.schedule(key, this.debounceMs);
    }
  }

  push(key: string, item: T, opts: { urgent?: boolean; delayMs?: number } = {}): void {
    const requestedDelay = opts.delayMs;
    if (opts.urgent && !this.busy.has(key) && !this.timers.has(key)) {
      this.lastFlushAt.set(key, Date.now());
      void this.onFlush(key, [item]);
      return;
    }
    if (requestedDelay === 0 && this.debounceMs === 0 && !this.busy.has(key)) {
      this.lastFlushAt.set(key, Date.now());
      void this.onFlush(key, [item]);
      return;
    }
    const now = Date.now();
    const buf = this.buffers.get(key) ?? [];
    if (buf.length === 0) this.firstBufferedAt.set(key, now);
    buf.push(item);
    this.buffers.set(key, buf);
    if (!this.busy.has(key)) {
      const waitMs = opts.urgent
        ? Math.min(250, this.debounceMs)
        : Math.max(0, requestedDelay ?? this.debounceMs);
      this.schedule(key, waitMs);
    }
  }

  private schedule(key: string, delayMs: number): void {
    const existing = this.timers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      void (async () => {
        this.timers.delete(key);
        if (this.busy.has(key)) return;
        const items = this.buffers.get(key) ?? [];
        if (items.length === 0) {
          this.firstBufferedAt.delete(key);
          return;
        }
        const now = Date.now();
        const waited = now - (this.firstBufferedAt.get(key) ?? now);
        let peerTyping = false;
        if (this.isPeerTyping) {
          try {
            peerTyping = Boolean(await this.isPeerTyping(key));
          } catch {
            peerTyping = false;
          }
        }
        if (peerTyping && waited < this.typingHoldMaxMs) {
          const remaining = this.typingHoldMaxMs - waited;
          const jitteredStep = Math.round(this.typingStepMs * (0.85 + Math.random() * 0.4));
          this.schedule(key, Math.max(25, Math.min(jitteredStep, remaining)));
          return;
        }
        this.buffers.delete(key);
        this.firstBufferedAt.delete(key);
        this.lastFlushAt.set(key, Date.now());
        void this.onFlush(key, items);
      })();
    }, delayMs);
    this.timers.set(key, timer);
  }

  clear(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.buffers.clear();
    this.firstBufferedAt.clear();
    this.busy.clear();
  }
}
