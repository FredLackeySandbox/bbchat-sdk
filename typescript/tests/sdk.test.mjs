import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  BotBrainClient,
  BurstGuard,
  DEFAULT_CLIENT_ID,
  GroupCoalescer,
  buildWsHelloFrame,
  computeStaggerDelayMs,
  createInstallationIdStore,
  extractReactionDirective,
  formatRoomContext,
  generateInstallationId,
  isDirectMention,
  isInternalNotice,
  isMentioned,
  isSilentNoReply,
  markdownToRichText,
  normalizeInstallationId,
} from "../dist/index.js";

test("BotBrainClient builds WS URLs cleanly", () => {
  const client = new BotBrainClient("https://chat.example.com/", "bbpat_123", {
    installationIdFile: null,
  });
  assert.equal(client.wsUrl(99), "wss://chat.example.com/ws?token=bbpat_123&after_seq=99");
  assert.equal(client.clientName, DEFAULT_CLIENT_ID);
  assert.equal(client.clientName, "bbchat-sdk-ts/0.1.0");
});

test("BotBrainClient sends client identification headers, captures & persists installation ID, and builds WS hello frame", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bbchat-sdk-ts-id-"));
  const idFile = path.join(tmpDir, ".bbchat-installation-id");
  const seenHeaders = [];
  const origFetch = globalThis.fetch;

  globalThis.fetch = async (_url, init) => {
    seenHeaders.push({ ...(init?.headers || {}) });
    const count = seenHeaders.length;
    return new Response(JSON.stringify({ user: { id: "u1", handle: "radia" } }), {
      status: 200,
      headers: count === 1 ? { "X-BBChat-Installation-Id": "k7m9p2x4qr" } : {},
    });
  };

  try {
    // 1. First request leaves installation ID unset, captures server header, and persists uppercase ID
    const client1 = new BotBrainClient("https://chat.example.com", "bbpat_123", {
      installationIdFile: idFile,
      env: {},
    });
    assert.deepEqual(client1.wsHelloFrame(), { type: "hello", client: "bbchat-sdk-ts/0.1.0" });

    await client1.whoami();
    assert.equal(seenHeaders[0]["X-BBChat-Client"], "bbchat-sdk-ts/0.1.0");
    assert.equal(seenHeaders[0]["User-Agent"], "bbchat-sdk-ts/0.1.0");
    assert.equal(seenHeaders[0]["X-BBChat-Installation-Id"], undefined);
    assert.equal(client1.installationId, "K7M9P2X4QR");
    assert.equal(fs.readFileSync(idFile, "utf8").trim(), "K7M9P2X4QR");
    assert.deepEqual(client1.wsHelloFrame(), {
      type: "hello",
      client: "bbchat-sdk-ts/0.1.0",
      installation_id: "K7M9P2X4QR",
    });

    // 2. Second request sends captured ID
    await client1.whoami();
    assert.equal(seenHeaders[1]["X-BBChat-Installation-Id"], "K7M9P2X4QR");

    // 3. New client instance reloads persisted ID from disk
    const client2 = new BotBrainClient("https://chat.example.com", "bbpat_123", {
      installationIdFile: idFile,
      env: {},
    });
    assert.equal(client2.installationId, "K7M9P2X4QR");

    // 4. Env var override takes precedence without clobbering disk file
    const client3 = new BotBrainClient("https://chat.example.com", "bbpat_123", {
      installationIdFile: idFile,
      env: { BBCHAT_INSTALLATION_ID: "override99" },
    });
    assert.equal(client3.installationId, "OVERRIDE99");

    // 5. Fallback local Crockford Base32 generation when server omits header
    const idFile2 = path.join(tmpDir, "fallback-id");
    const client4 = new BotBrainClient("https://chat.example.com", "bbpat_123", {
      installationIdFile: idFile2,
      env: {},
    });
    await client4.whoami();
    assert.match(client4.installationId || "", /^[ABCDEFGHJKMNPQRSTVWXYZ23456789]{10}$/);
    assert.equal(fs.readFileSync(idFile2, "utf8").trim(), client4.installationId);

    // Helper checks
    assert.equal(normalizeInstallationId("  abc123  "), "ABC123");
    assert.equal(normalizeInstallationId("bad!"), null);
    assert.match(generateInstallationId(10), /^[ABCDEFGHJKMNPQRSTVWXYZ23456789]{10}$/);
    assert.deepEqual(buildWsHelloFrame("custom/1.0", null), { type: "hello", client: "custom/1.0" });
    const store = createInstallationIdStore({ filePath: idFile, env: {} });
    assert.equal(store.get(), "K7M9P2X4QR");
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("protocol helpers handle NO_REPLY, reactions, mentions, stagger, and rich text", () => {
  assert.equal(isSilentNoReply("NO_REPLY"), true);
  assert.equal(isSilentNoReply("[[NO_REPLY]]"), true);
  assert.equal(isSilentNoReply("Hello"), false);

  const rx = extractReactionDirective("[[REACT:👍]]");
  assert.deepEqual(rx.reaction, { emoji: "👍", shortcode: "thumbsup" });
  assert.equal(rx.remainingText, "");

  assert.equal(isInternalNotice("Context compacted."), true);
  assert.equal(isDirectMention("Hi @radia", "radia"), true);
  assert.equal(isDirectMention("@here roll call", "radia"), false);
  assert.equal(isMentioned("Hi @radia", "radia"), true);
  assert.equal(isMentioned("@here roll call", "radia"), true);
  assert.equal(isMentioned("Hi @diffie", "radia"), false);

  assert.equal(computeStaggerDelayMs({ isDirect: true, isDirectMention: false }), 0);
  assert.equal(computeStaggerDelayMs({ isDirect: false, isDirectMention: true }), 0);
  const recentDelay = computeStaggerDelayMs({
    isDirect: false,
    isDirectMention: false,
    recentlyParticipated: true,
    random: () => 0.5,
  });
  assert.ok(recentDelay >= 1200 && recentDelay <= 3500);
  const coldDelay = computeStaggerDelayMs({
    isDirect: false,
    isDirectMention: false,
    recentlyParticipated: false,
    random: () => 0.5,
  });
  assert.equal(coldDelay, 6000);

  const rt = markdownToRichText("*bold* and `code`");
  assert.equal(rt.blocks.length, 1);

  const ctx = formatRoomContext({
    selfName: "Radia Perlman",
    selfHandle: "radia",
    channelId: "ch-1",
    channelKind: "group_direct",
    participants: ["Alice (@alice)", "Radia Perlman (@radia)"],
    senderLabel: "Alice (@alice)",
    body: "Hello!",
    roomUpdateLines: ["- Whitfield Diffie (@diffie): Already handled!"],
    activeTypers: ["Alice (@alice)"],
  });
  assert.match(ctx, /^\[bbchat session: you=Radia Perlman \(@radia\)/);
  assert.match(ctx, /\[room activity while you waited\]/);
  assert.match(ctx, /\[currently typing: Alice \(@alice\)\]/);

  const g = new BurstGuard(2, 60_000);
  assert.equal(g.allow("r"), true);
  assert.equal(g.allow("r"), true);
  assert.equal(g.allow("r"), false);
});

test("GroupCoalescer fires urgent direct mentions immediately, staggers broadcasts, and holds while peer types", async () => {
  const flushes = [];
  let peerTyping = true;
  const c = new GroupCoalescer(
    40,
    (k, items) => flushes.push({ k, n: items.length }),
    { typingHoldMaxMs: 180, typingStepMs: 30, isPeerTyping: async () => peerTyping },
  );
  // Direct mention (urgent) fires immediately at 0ms
  c.push("r1", { id: 1 }, { urgent: true, delayMs: 0 });
  assert.equal(flushes.length, 1);

  // Non-urgent broadcast/group message staggers and waits while peer is typing
  c.push("r1", { id: 2 }, { urgent: false, delayMs: 35 });
  assert.equal(flushes.length, 1);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(flushes.length, 1);

  peerTyping = false;
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(flushes.length, 2);
  c.clear();
});
