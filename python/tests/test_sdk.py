"""Unit tests for bbchat-sdk Python package."""

import asyncio
import unittest

from bbchat_sdk import (
    BotBrainClient,
    BurstGuard,
    GroupCoalescer,
    compute_stagger_delay_ms,
    extract_reaction_directive,
    format_room_context,
    is_direct_mention,
    is_internal_notice,
    is_mentioned,
    is_silent_no_reply,
    markdown_to_richtext,
)


class TestPythonSdk(unittest.TestCase):
    def test_protocol_helpers(self) -> None:
        self.assertTrue(is_silent_no_reply("NO_REPLY"))
        self.assertTrue(is_silent_no_reply("[[NO_REPLY]]"))
        self.assertFalse(is_silent_no_reply("Hello from LangGraph"))

        rx, rem = extract_reaction_directive("[[REACT:👍]]")
        self.assertEqual(rx, {"emoji": "👍", "shortcode": "thumbsup"})
        self.assertEqual(rem, "")

        self.assertTrue(is_internal_notice("Context compacted."))
        self.assertFalse(is_internal_notice("Spanning tree converged."))

        self.assertTrue(is_direct_mention("Hey @radia", "radia"))
        self.assertFalse(is_direct_mention("@here check in", "radia"))
        self.assertTrue(is_mentioned("Hey @radia", "radia"))
        self.assertTrue(is_mentioned("@here check in", "radia"))
        self.assertFalse(is_mentioned("Hey @diffie", "radia"))

        self.assertEqual(compute_stagger_delay_ms(is_direct=True, direct_mention=False), 0)
        self.assertEqual(compute_stagger_delay_ms(is_direct=False, direct_mention=True), 0)
        self.assertEqual(
            compute_stagger_delay_ms(is_direct=False, direct_mention=False, rng=lambda: 0.5),
            6000,
        )

        rt = markdown_to_richtext("*bold* and `code`")
        self.assertTrue(rt["blocks"][0]["inlines"][0]["style"]["bold"])
        self.assertTrue(rt["blocks"][0]["inlines"][2]["style"]["code"])

    def test_room_context_and_client_urls(self) -> None:
        ctx = format_room_context(
            self_name="Radia Perlman",
            self_handle="radia",
            channel_id="ch-1",
            channel_kind="group_direct",
            participants=["Alice (@alice)", "Radia Perlman (@radia)", "Whitfield Diffie (@diffie)"],
            sender_label="Alice (@alice)",
            body="Morning team!",
            room_update_lines=["- Whitfield Diffie (@diffie): On it!"],
            active_typers=["Alice (@alice)"],
            is_session_init=True,
        )
        self.assertIn("[bbchat session: you=Radia Perlman (@radia) | room=group_dm id=ch-1", ctx)
        self.assertIn("[room activity while you waited]", ctx)
        self.assertIn("[currently typing: Alice (@alice)]", ctx)

        client = BotBrainClient("http://localhost:8080/", "bbpat_test")
        self.assertEqual(client.ws_url(42), "ws://localhost:8080/ws?token=bbpat_test&after_seq=42")
        asyncio.run(client.aclose())

    def test_burst_guard_and_coalescer(self) -> None:
        g = BurstGuard(2, 60.0)
        self.assertTrue(g.allow("r1"))
        self.assertTrue(g.allow("r1"))
        self.assertFalse(g.allow("r1"))

        async def _run() -> None:
            seen: list[int] = []
            typing = True

            async def flush(_k: str, items: list[dict[str, str]]) -> None:
                seen.append(len(items))

            async def check_typing(_k: str) -> bool:
                return typing

            c = GroupCoalescer(40, flush, typing_hold_max_ms=180, typing_step_ms=30, is_peer_typing=check_typing)
            c.push("r1", {"id": "1"}, urgent=True, delay_ms=0)
            await asyncio.sleep(0.01)
            self.assertEqual(seen, [1])
            c.push("r1", {"id": "2"}, urgent=False, delay_ms=35)
            await asyncio.sleep(0.07)
            self.assertEqual(seen, [1])
            typing = False
            await asyncio.sleep(0.08)
            self.assertEqual(seen, [1, 1])
            c.clear()

        asyncio.run(_run())


if __name__ == "__main__":
    unittest.main()
