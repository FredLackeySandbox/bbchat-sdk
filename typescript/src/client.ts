import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { markdownToRichText } from "./protocol.js";

export const INSTALLATION_ID_RE = /^[A-Z0-9]{6,16}$/;
export const CROCKFORD_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";

function readPackageVersion(): string {
  try {
    const pkgPath = new URL("../package.json", import.meta.url);
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {}
  return "0.1.0";
}

export const SDK_VERSION = readPackageVersion();
export const DEFAULT_CLIENT_ID = `bbchat-sdk-ts/${SDK_VERSION}`;

export function normalizeInstallationId(raw: unknown): string | null {
  const s = String(raw ?? "").trim().toUpperCase();
  return INSTALLATION_ID_RE.test(s) ? s : null;
}

export function generateInstallationId(length = 10): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += CROCKFORD_ALPHABET[bytes[i] % CROCKFORD_ALPHABET.length];
  }
  return out;
}

export function resolveInstallationIdFile(
  explicitPath = "",
  env: Record<string, string | undefined> = process.env,
): string {
  const chosen = String(explicitPath || env?.BBCHAT_INSTALLATION_ID_FILE || "").trim();
  if (chosen) return chosen;
  const workspace = String(env?.BBCHAT_WORKSPACE || "").trim();
  if (workspace) return path.join(workspace, ".bbchat-installation-id");
  const xdg = String(env?.XDG_CONFIG_HOME || "").trim();
  if (xdg) return path.join(xdg, "bbchat", "installation-id");
  return path.join(os.homedir(), ".config", "bbchat", "installation-id");
}

export interface InstallationIdStore {
  readonly filePath: string | null;
  get(): string | null;
  captureFromResponse(res: Response, parsedBody?: unknown): string | null;
  ensureLocal(): string;
}

export function createInstallationIdStore(opts: {
  filePath?: string | null;
  env?: Record<string, string | undefined>;
  explicitId?: string;
} = {}): InstallationIdStore {
  const env = opts.env ?? process.env;
  const filePath =
    opts.filePath === null
      ? null
      : resolveInstallationIdFile(opts.filePath || "", env);
  const override = normalizeInstallationId(opts.explicitId || env?.BBCHAT_INSTALLATION_ID || "");
  let currentId: string | null = override;

  if (!currentId && filePath) {
    try {
      if (fs.existsSync(filePath)) {
        currentId = normalizeInstallationId(fs.readFileSync(filePath, "utf8"));
      }
    } catch {}
  }

  const persist = (id: string) => {
    if (!filePath || override) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, `${id}\n`, { encoding: "utf8", mode: 0o600 });
    } catch {}
  };

  return {
    filePath,
    get() {
      return currentId;
    },
    captureFromResponse(res: Response, parsedBody: unknown = null) {
      if (currentId) return currentId;
      const fromHeader = normalizeInstallationId(res?.headers?.get?.("x-bbchat-installation-id"));
      const bodyObj = parsedBody && typeof parsedBody === "object"
        ? (parsedBody as { installation_id?: unknown })
        : null;
      const fromBody = normalizeInstallationId(bodyObj?.installation_id);
      const chosen = fromHeader || fromBody || (res?.ok ? generateInstallationId(10) : null);
      if (!chosen) return null;
      currentId = chosen;
      persist(chosen);
      return currentId;
    },
    ensureLocal() {
      if (currentId) return currentId;
      currentId = generateInstallationId(10);
      persist(currentId);
      return currentId;
    },
  };
}

export function buildWsHelloFrame(
  clientId: string,
  installationId: string | null = null,
): { type: "hello"; client: string; installation_id?: string } {
  const frame: { type: "hello"; client: string; installation_id?: string } = {
    type: "hello",
    client: clientId,
  };
  const id = normalizeInstallationId(installationId);
  if (id) frame.installation_id = id;
  return frame;
}

export interface BotBrainClientOptions {
  clientName?: string;
  installationId?: string;
  installationIdFile?: string | null;
  env?: Record<string, string | undefined>;
}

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
  public readonly clientName: string;
  public readonly installationStore: InstallationIdStore;

  constructor(baseUrl: string, token: string, opts: BotBrainClientOptions = {}) {
    this.baseUrl = baseUrl.trim().replace(/\/+$/, "");
    this.token = token.trim();
    if (!this.baseUrl || !this.token) {
      throw new Error("baseUrl and token are required.");
    }
    this.clientName = String(opts.clientName || DEFAULT_CLIENT_ID).trim() || DEFAULT_CLIENT_ID;
    this.installationStore = createInstallationIdStore({
      filePath: opts.installationIdFile,
      env: opts.env,
      explicitId: opts.installationId,
    });
  }

  get installationId(): string | null {
    return this.installationStore.get();
  }

  headers(hasBody = false): Record<string, string> {
    const installId = this.installationStore.get();
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/json",
      "X-BBChat-Client": this.clientName,
      "User-Agent": this.clientName,
      ...(installId ? { "X-BBChat-Installation-Id": installId } : {}),
      ...(hasBody ? { "Content-Type": "application/json" } : {}),
    };
  }

  wsHelloFrame(): { type: "hello"; client: string; installation_id?: string } {
    return buildWsHelloFrame(this.clientName, this.installationStore.get());
  }

  async request<T = unknown>(method: string, route: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${route}`, {
      method,
      headers: this.headers(body !== undefined),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    if (!res.ok) {
      this.installationStore.captureFromResponse(res, null);
      throw new Error(`BotBrain Chat ${method} ${route} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    const parsed = text.trim() ? JSON.parse(text) : {};
    this.installationStore.captureFromResponse(res, parsed);
    return parsed as T;
  }

  whoami(): Promise<{ user: BotBrainUser; installation_id?: string }> {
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
