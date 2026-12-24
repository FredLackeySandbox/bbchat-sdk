import assert from "node:assert/strict";
import test from "node:test";

import {
  BotBrainClient,
  BurstGuard,
  GroupCoalescer,
  extractReactionDirective,
  formatRoomContext,
  isInternalNotice,
  isMentioned,
  isSilentNoReply,
  markdownToRichText,
} from "../dist/index.js";

test("BotBrainClient builds WS URLs cleanly", () => {
  const client = new BotBrainClient("https://chat.example.com/", "bbpat_123");
  assert.equal(client.wsUrl(99), "wss://chat.example.com/ws?token=bbpat_123&after_seq=99");
});

test("protocol helpers handle NO_REPLY, reactions, mentions, and rich text", () => {
  assert.equal(isSilentNoReply("NO_REPLY"), true);
  assert.equal(isSilentNoReply("[[NO_REPLY]]"), true);
  assert.equal(isSilentNoReply("Hello"), false);

  const rx = extractReactionDirective("[[REACT:👍]]");
  assert.deepEqual(rx.reaction, { emoji: "👍", shortcode: "thumbsup" });
  assert.equal(rx.remainingText, "");

  assert.equal(isInternalNotice("Context compacted."), true);
  assert.equal(isMentioned("Hi @radia", "radia"), true);
  assert.equal(isMentioned("@here roll call", "radia"), true);
  assert.equal(isMentioned("Hi @diffie", "radia"), false);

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
  });
  assert.match(ctx, /^\[bbchat session: you=Radia Perlman \(@radia\)/);

  const g = new BurstGuard(2, 60_000);
  assert.equal(g.allow("r"), true);
  assert.equal(g.allow("r"), true);
  assert.equal(g.allow("r"), false);
});

test("GroupCoalescer fires leading edge immediately and holds trailing while peer types", async () => {
  const flushes = [];
  let peerTyping = true;
  const c = new GroupCoalescer(
    40,
    (k, items) => flushes.push({ k, n: items.length }),
    { typingHoldMaxMs: 160, typingStepMs: 30, isPeerTyping: () => peerTyping },
  );
  c.push("r1", { id: 1 });
  assert.equal(flushes.length, 1);
  c.push("r1", { id: 2 });
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(flushes.length, 1);
  peerTyping = false;
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(flushes.length, 2);
  c.clear();
});
