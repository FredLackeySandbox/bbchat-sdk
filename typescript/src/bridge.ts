import { BotBrainChannel, BotBrainClient, BotBrainMessage, BotBrainUser } from "./client.js";
import {
  BurstGuard,
  GroupCoalescer,
  cleanReplyText,
  extractMentionedHandles,
  extractReactionDirective,
  formatMembersSummary,
  formatRoomContext,
  isInternalNotice,
  isMentioned,
  isSilentNoReply,
} from "./protocol.js";

export interface TurnContext {
  roomKey: string;
  channelId: string;
  channelKind: string;
  channelName: string;
  threadRootId: string | null;
  messageId: string;
  senderLabel: string;
  promptText: string;
  rawText: string;
  participants: string[];
  mentionedHandles: string[];
  isDirect: boolean;
  selfUser: { id: string; handle: string; displayName: string };
}

export interface BridgeOptions {
  baseUrl: string;
  token: string;
  groupDmMode?: "organic" | "mention";
  channelMode?: "mention" | "organic" | "always";
  autoJoinThreads?: boolean;
  groupDebounceMs?: number;
  typingHoldMaxMs?: number;
  maxBurstReplies?: number;
  replyMode?: "thread" | "channel";
}

export type AgentHandler = (ctx: TurnContext) => Promise<string> | string;

interface InboundItem {
  msgId: string;
  authorId: string;
  senderLabel: string;
  channel: BotBrainChannel;
  threadRootId: string | null;
  text: string;
  mentionedHandles: string[];
  mentioned: boolean;
}

export class BotBrainAgentBridge {
  public readonly client: BotBrainClient;
  private readonly opts: Required<BridgeOptions>;

  constructor(options: BridgeOptions, private readonly handler: AgentHandler) {
    this.client = new BotBrainClient(options.baseUrl, options.token);
    this.opts = {
      baseUrl: options.baseUrl,
      token: options.token,
      groupDmMode: options.groupDmMode ?? "organic",
      channelMode: options.channelMode ?? "mention",
      autoJoinThreads: options.autoJoinThreads ?? true,
      groupDebounceMs: options.groupDebounceMs ?? 2500,
      typingHoldMaxMs: options.typingHoldMaxMs ?? 8000,
      maxBurstReplies: options.maxBurstReplies ?? 4,
      replyMode: options.replyMode ?? "thread",
    };
  }

  async start(): Promise<{ stop: () => void }> {
    const who = await this.client.whoami();
    const selfUser = {
      id: String(who.user.id),
      handle: String(who.user.handle || who.user.id),
      displayName: String(who.user.display_name || who.user.handle || who.user.id),
    };

    const usersById = new Map<string, BotBrainUser>();
    const channelsById = new Map<string, BotBrainChannel>();
    const dedupIds = new Set<string>();
    const participatedThreads = new Set<string>();
    const initializedSessions = new Map<string, string>();
    const roomQueues = new Map<string, Promise<void>>();
    const peerTyping = new Map<string, Map<string, number>>();
    const burstGuard = new BurstGuard(this.opts.maxBurstReplies, 60_000);

    let lastSeq = 0;
    let stopped = false;
    let ws: WebSocket | null = null;
    let reconnectAttempt = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const refreshCaches = async () => {
      const [chs, us] = await Promise.all([this.client.listChannels(200), this.client.listUsers(200)]);
      for (const ch of chs) if (ch?.id) channelsById.set(String(ch.id), ch);
      for (const u of us) if (u?.id) usersById.set(String(u.id), u);
    };

    const formatUser = (uid: string) => {
      const u = usersById.get(uid);
      return u ? `${u.display_name || u.handle} (@${u.handle})` : uid;
    };

    const sendTyping = (channelId: string, threadRootId: string | null) => {
      try {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "typing", channel_id: channelId, thread_root_id: threadRootId }));
        }
      } catch {}
    };

    const isPeerTyping = (roomKey: string) => {
      const m = peerTyping.get(roomKey);
      if (!m) return false;
      const now = Date.now();
      for (const [uid, exp] of m.entries()) if (exp <= now) m.delete(uid);
      if (m.size === 0) {
        peerTyping.delete(roomKey);
        return false;
      }
      return true;
    };

    const processBatch = async (roomKey: string, items: InboundItem[]) => {
      if (!items.length) return;
      const latest = items[items.length - 1];
      const ch = latest.channel;
      const channelId = String(ch.id);
      const isDirect = ch.kind === "direct";
      const isAnyDm = isDirect || ch.kind === "group_direct";
      const targetThread = isAnyDm
        ? latest.threadRootId
        : latest.threadRootId || (this.opts.replyMode === "thread" ? latest.msgId : null);

      const participants = (ch.member_ids || []).map((id) => formatUser(String(id)));
      const isBatch = items.length > 1;
      const bodyText = isBatch ? items.map((i) => `- ${i.senderLabel}: ${i.text}`).join("\n") : latest.text;
      const allMentions = [...new Set(items.flatMap((i) => i.mentionedHandles))];
      const membersSig = formatMembersSummary(participants);
      const prevSig = initializedSessions.get(roomKey);
      const isSessionInit = prevSig === undefined;

      const promptText = isDirect
        ? bodyText
        : formatRoomContext({
            selfName: selfUser.displayName,
            selfHandle: selfUser.handle,
            channelId,
            channelKind: ch.kind,
            channelName: ch.name || "",
            participants,
            senderLabel: latest.senderLabel,
            mentionedHandles: allMentions,
            threadRootId: latest.threadRootId,
            body: bodyText,
            isBatch,
            isSessionInit,
            membersUpdated: !isSessionInit && prevSig !== membersSig,
          });

      coalescer.markBusy(roomKey);
      sendTyping(channelId, targetThread);
      const typingInterval = setInterval(() => sendTyping(channelId, targetThread), 4000);
      let reply = "";
      try {
        reply = await this.handler({
          roomKey,
          channelId,
          channelKind: ch.kind,
          channelName: ch.name || "",
          threadRootId: latest.threadRootId,
          messageId: latest.msgId,
          senderLabel: latest.senderLabel,
          promptText,
          rawText: bodyText,
          participants,
          mentionedHandles: allMentions,
          isDirect,
          selfUser,
        });
      } finally {
        clearInterval(typingInterval);
        coalescer.markIdle(roomKey);
      }

      if (!isDirect) initializedSessions.set(roomKey, membersSig);

      const { reaction, remainingText } = extractReactionDirective(reply);
      if (reaction && latest.msgId) {
        await this.client.react(latest.msgId, reaction.emoji, reaction.shortcode).catch(() => {});
        if (!remainingText || isSilentNoReply(remainingText)) return;
        reply = remainingText;
      }
      if (isSilentNoReply(reply) || isInternalNotice(reply)) return;
      if (!isDirect && !burstGuard.allow(roomKey)) return;

      const saved = await this.client.sendMessage(channelId, cleanReplyText(reply), {
        threadRootId: targetThread,
      });
      if (targetThread) participatedThreads.add(`${channelId}:${targetThread}`);
      else if (saved?.id) participatedThreads.add(`${channelId}:${saved.id}`);
      if (saved?.id) void this.client.markRead(channelId, saved.id).catch(() => {});
    };

    const enqueueRoom = (roomKey: string, fn: () => Promise<void>) => {
      const prev = roomQueues.get(roomKey) || Promise.resolve();
      const next = prev.catch(() => {}).then(fn).catch(() => {});
      roomQueues.set(roomKey, next);
      return next;
    };

    const coalescer = new GroupCoalescer<InboundItem>(
      this.opts.groupDebounceMs,
      (roomKey, items) => {
        void enqueueRoom(roomKey, () => processBatch(roomKey, items));
      },
      { typingHoldMaxMs: this.opts.typingHoldMaxMs, isPeerTyping },
    );

    await refreshCaches();
    try {
      const boot = await this.client.bootstrap();
      if (typeof boot?.latest_event_seq === "number") lastSeq = boot.latest_event_seq;
    } catch {}

    const handleInbound = async (msg: BotBrainMessage) => {
      const msgId = String(msg.id || "");
      const authorId = String(msg.author_id || msg.sender_id || "");
      const channelId = String(msg.channel_id || "");
      if (!msgId || !authorId || !channelId || authorId === selfUser.id || dedupIds.has(msgId)) return;
      dedupIds.add(msgId);
      const text = String(msg.plain_text || msg.text || "").trim();
      if (!text || isInternalNotice(text)) return;
      if (!usersById.has(authorId) || !channelsById.has(channelId)) await refreshCaches();
      const ch = channelsById.get(channelId) || { id: channelId, kind: "public", member_ids: [] };
      const memberIds = (ch.member_ids || []).map(String);
      if (memberIds.length > 0 && !memberIds.includes(selfUser.id)) return;
      const threadRootId = msg.thread_root_id ? String(msg.thread_root_id) : null;
      const mentionedHandles = extractMentionedHandles(text);
      const mentioned = isMentioned(text, selfUser.handle, msg.body, selfUser.id);
      const wake =
        ch.kind === "direct" ||
        mentioned ||
        (threadRootId && this.opts.autoJoinThreads && participatedThreads.has(`${channelId}:${threadRootId}`)) ||
        (ch.kind === "group_direct" ? this.opts.groupDmMode === "organic" : this.opts.channelMode !== "mention");
      if (!wake) return;

      const roomKey = threadRootId ? `${channelId}:thread:${threadRootId}` : channelId;
      peerTyping.get(roomKey)?.delete(authorId);
      const item: InboundItem = {
        msgId,
        authorId,
        senderLabel: formatUser(authorId),
        channel: ch,
        threadRootId,
        text,
        mentionedHandles,
        mentioned,
      };
      if (ch.kind === "direct") void enqueueRoom(roomKey, () => processBatch(roomKey, [item]));
      else coalescer.push(roomKey, item, { urgent: mentioned });
    };

    const connect = () => {
      if (stopped) return;
      const socket = new WebSocket(this.client.wsUrl(lastSeq));
      ws = socket;
      socket.addEventListener("open", () => {
        reconnectAttempt = 0;
      });
      socket.addEventListener("message", (ev) => {
        try {
          const frame = JSON.parse(String(ev.data));
          if (typeof frame.seq === "number" && frame.seq > lastSeq) lastSeq = frame.seq;
          if (frame.type !== "event") return;
          const p = frame.payload || {};
          if (frame.event_type === "message_created" && p.message) void handleInbound(p.message);
          else if (frame.event_type === "typing_started" && p.channel_id && p.user_id && p.user_id !== selfUser.id) {
            const rk = p.thread_root_id ? `${p.channel_id}:thread:${p.thread_root_id}` : String(p.channel_id);
            const m = peerTyping.get(rk) || new Map<string, number>();
            m.set(String(p.user_id), Date.now() + 5500);
            peerTyping.set(rk, m);
          } else if (frame.event_type === "channel_upserted" && p.channel?.id) {
            channelsById.set(String(p.channel.id), p.channel);
          }
        } catch {}
      });
      socket.addEventListener("close", () => {
        if (ws === socket) ws = null;
        if (!stopped) {
          const delay = Math.min(30_000, 1000 * Math.pow(2, reconnectAttempt++));
          reconnectTimer = setTimeout(connect, delay);
        }
      });
    };

    connect();

    return {
      stop: () => {
        stopped = true;
        coalescer.clear();
        if (reconnectTimer) clearTimeout(reconnectTimer);
        try {
          ws?.close();
        } catch {}
      },
    };
  }
}
