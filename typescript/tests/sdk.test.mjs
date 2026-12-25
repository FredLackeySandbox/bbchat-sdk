import assert from "node:assert/strict";
import test from "node:test";

import {
  BotBrainClient,
  BurstGuard,
  GroupCoalescer,
  computeStaggerDelayMs,
  extractReactionDirective,
  formatRoomContext,
  isDirectMention,
  isInternalNotice,
  isMentioned,
  isSilentNoReply,
  markdownToRichText,
} from "../dist/index.js";

test("BotBrainClient builds WS URLs cleanly", () => {
  const client = new BotBrainClient("https://chat.example.com/", "bbpat_123");
  assert.equal(client.wsUrl(99), "wss://chat.example.com/ws?token=bbpat_123&after_seq=99");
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
