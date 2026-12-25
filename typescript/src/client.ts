import { randomUUID } from "node:crypto";
import { markdownToRichText } from "./protocol.js";

export interface BotBrainUser {
  id: string;
  handle: string;
  display_name?: string;
  email?: string;
}

export interface BotBrainChannel {
  id: string;
  kind: string;
  name?: string;
  member_ids?: string[];
}

export interface BotBrainMessage {
  id: string;
  channel_id: string;
  author_id?: string;
  sender_id?: string;
  thread_root_id?: string | null;
  plain_text?: string;
  text?: string;
  body?: unknown;
  created_at?: string;
}

export interface BotBrainActiveTyper {
  user_id: string;
  handle: string;
  display_name: string;
  thread_root_id?: string | null;
  started_at?: string;
  expires_at?: string;
}

export class BotBrainClient {
  public readonly baseUrl: string;
  public readonly token: string;

  constructor(baseUrl: string, token: string) {
    this.baseUrl = baseUrl.trim().replace(/\/+$/, "");
    this.token = token.trim();
    if (!this.baseUrl || !this.token) {
      throw new Error("baseUrl and token are required.");
    }
  }

  async request<T = unknown>(method: string, route: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`BotBrain Chat ${method} ${route} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    return (text.trim() ? JSON.parse(text) : {}) as T;
  }

  whoami(): Promise<{ user: BotBrainUser }> {
    return this.request("GET", "/v1/auth/whoami");
  }

  bootstrap(): Promise<{ latest_event_seq?: number }> {
    return this.request("GET", "/v1/bootstrap");
  }

  async listChannels(limit = 200): Promise<BotBrainChannel[]> {
    const raw = await this.request<BotBrainChannel[] | { channels?: BotBrainChannel[] }>(
      "GET",
      `/v1/channels?limit=${limit}`,
    );
    return Array.isArray(raw) ? raw : raw.channels || [];
  }

  async listUsers(limit = 200): Promise<BotBrainUser[]> {
    const raw = await this.request<BotBrainUser[] | { users?: BotBrainUser[] }>(
      "GET",
      `/v1/users?limit=${limit}`,
    );
    return Array.isArray(raw) ? raw : raw.users || [];
  }

  async listMessages(channelId: string, limit = 50): Promise<BotBrainMessage[]> {
    const raw = await this.request<BotBrainMessage[] | { messages?: BotBrainMessage[] }>(
      "GET",
      `/v1/channels/${encodeURIComponent(channelId)}/messages?limit=${limit}`,
    );
    return Array.isArray(raw) ? raw : raw.messages || [];
  }

  getThread(messageId: string): Promise<{ message?: BotBrainMessage; replies?: BotBrainMessage[] }> {
    return this.request("GET", `/v1/messages/${encodeURIComponent(messageId)}?include_thread=true`);
  }

  sendTyping(channelId: string, threadRootId: string | null = null): Promise<unknown> {
    return this.request("POST", `/v1/channels/${encodeURIComponent(channelId)}/typing`, {
      thread_root_id: threadRootId,
    });
  }

  async getActiveTypers(
    channelId: string,
    threadRootId: string | null = null,
  ): Promise<BotBrainActiveTyper[]> {
    const qs = threadRootId ? `?thread_root_id=${encodeURIComponent(threadRootId)}` : "";
    const raw = await this.request<{ typers?: BotBrainActiveTyper[] }>(
      "GET",
      `/v1/channels/${encodeURIComponent(channelId)}/typing${qs}`,
    );
    return Array.isArray(raw?.typers) ? raw.typers : [];
  }

  reportOperationalNotice(
    channelId: string,
    message: string,
    opts: { threadRootId?: string | null; category?: string; severity?: string } = {},
  ): Promise<unknown> {
    return this.request(
      "POST",
      `/v1/channels/${encodeURIComponent(channelId)}/operational-notices`,
      {
        thread_root_id: opts.threadRootId ?? null,
        message: String(message).slice(0, 500),
        category: opts.category ?? "provider_error",
        severity: opts.severity ?? "critical",
      },
    );
  }

  sendMessage(
    channelId: string,
    text: string,
    opts: { threadRootId?: string | null; broadcastToChannel?: boolean } = {},
  ): Promise<BotBrainMessage> {
    return this.request("POST", `/v1/channels/${encodeURIComponent(channelId)}/messages`, {
      body: markdownToRichText(text),
      thread_root_id: opts.threadRootId ?? null,
      broadcast_to_channel: Boolean(opts.broadcastToChannel),
      client_mutation_id: randomUUID(),
      attachments: [],
    });
  }

  react(messageId: string, emoji: string, shortcode: string): Promise<unknown> {
    return this.request("POST", `/v1/messages/${encodeURIComponent(messageId)}/reactions`, {
      emoji,
      shortcode,
    });
  }

  markRead(channelId: string, lastReadMessageId: string): Promise<unknown> {
    return this.request("POST", `/v1/channels/${encodeURIComponent(channelId)}/read`, {
      last_read_message_id: lastReadMessageId,
    });
  }

  wsUrl(afterSeq = 0): string {
    const wsBase = this.baseUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
    return `${wsBase}/ws?token=${encodeURIComponent(this.token)}&after_seq=${afterSeq}`;
  }
}
