"""Unit tests for bbchat-sdk Python package."""

import asyncio
import os
import tempfile
import unittest
from pathlib import Path

import httpx

from bbchat_sdk import (
    DEFAULT_CLIENT_ID,
    BotBrainClient,
    BurstGuard,
    GroupCoalescer,
    build_ws_hello_frame,
    compute_stagger_delay_ms,
    extract_reaction_directive,
    format_room_context,
    generate_installation_id,
    is_direct_mention,
    is_internal_notice,
    is_mentioned,
    is_silent_no_reply,
    markdown_to_richtext,
    normalize_installation_id,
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

        with tempfile.TemporaryDirectory() as td:
            client = BotBrainClient(
                "http://localhost:8080/",
                "bbpat_test",
                installation_id_file=Path(td) / ".bbchat-installation-id",
                env={},
            )
            self.assertEqual(client.ws_url(42), "ws://localhost:8080/ws?token=bbpat_test&after_seq=42")
            self.assertEqual(client.client_name, DEFAULT_CLIENT_ID)
            self.assertEqual(client.client_name, "bbchat-sdk-python/0.1.0")
            asyncio.run(client.aclose())

    def test_client_identification_and_installation_id_persistence(self) -> None:
        self.assertEqual(normalize_installation_id(" k7m9p2x4qr "), "K7M9P2X4QR")
        self.assertIsNone(normalize_installation_id("short"))
        self.assertRegex(generate_installation_id(10), r"^[ABCDEFGHJKMNPQRSTVWXYZ23456789]{10}$")
        self.assertEqual(
            build_ws_hello_frame("bbchat-sdk-python/0.1.0", None),
            {"type": "hello", "client": "bbchat-sdk-python/0.1.0"},
        )

        async def _run() -> None:
            with tempfile.TemporaryDirectory() as td:
                id_file = Path(td) / ".bbchat-installation-id"
                seen_headers: list[dict[str, str]] = []

                def handler(request: httpx.Request) -> httpx.Response:
                    seen_headers.append(dict(request.headers))
                    if len(seen_headers) == 1:
                        return httpx.Response(
                            200,
                            json={"user": {"id": "u1", "handle": "radia"}},
                            headers={"X-BBChat-Installation-Id": "k7m9p2x4qr"},
                        )
                    return httpx.Response(200, json={"user": {"id": "u1", "handle": "radia"}})

                client = BotBrainClient(
                    "http://localhost:8080",
                    "bbpat_test",
                    installation_id_file=id_file,
                    env={},
                )
                await client.aclose()
                client._http = httpx.AsyncClient(
                    base_url=client.base_url,
                    headers=client.request_headers(),
                    transport=httpx.MockTransport(handler),
                )
                self.assertEqual(
                    client.ws_hello_frame(),
                    {"type": "hello", "client": "bbchat-sdk-python/0.1.0"},
                )

                # First call sends client headers without installation ID, captures server header & saves to disk
                await client.whoami()
                self.assertEqual(seen_headers[0].get("x-bbchat-client"), "bbchat-sdk-python/0.1.0")
                self.assertEqual(seen_headers[0].get("user-agent"), "bbchat-sdk-python/0.1.0")
                self.assertNotIn("x-bbchat-installation-id", seen_headers[0])
                self.assertEqual(client.installation_id, "K7M9P2X4QR")
                self.assertEqual(id_file.read_text(encoding="utf-8").strip(), "K7M9P2X4QR")
                self.assertEqual(
                    client.ws_hello_frame(),
                    {
                        "type": "hello",
                        "client": "bbchat-sdk-python/0.1.0",
                        "installation_id": "K7M9P2X4QR",
                    },
                )

                # Second call includes persisted installation ID
                await client.whoami()
                self.assertEqual(seen_headers[1].get("x-bbchat-installation-id"), "K7M9P2X4QR")
                await client.aclose()

                # New client instance reloads from disk
                client2 = BotBrainClient(
                    "http://localhost:8080",
                    "bbpat_test",
                    installation_id_file=id_file,
                    env={},
                )
                self.assertEqual(client2.installation_id, "K7M9P2X4QR")
                await client2.aclose()

                # Env override works without clobbering disk file
                client3 = BotBrainClient(
                    "http://localhost:8080",
                    "bbpat_test",
                    installation_id_file=id_file,
                    env={"BBCHAT_INSTALLATION_ID": "envid12345"},
                )
                self.assertEqual(client3.installation_id, "ENVID12345")
                await client3.aclose()

                # Local fallback generation when server omits header
                fallback_file = Path(td) / "fallback-id"
                client4 = BotBrainClient(
                    "http://localhost:8080",
                    "bbpat_test",
                    installation_id_file=fallback_file,
                    env={},
                )
                await client4.aclose()
                client4._http = httpx.AsyncClient(
                    base_url=client4.base_url,
                    headers=client4.request_headers(),
                    transport=httpx.MockTransport(
                        lambda _req: httpx.Response(200, json={"user": {"id": "u1"}})
                    ),
                )
                await client4.whoami()
                self.assertIsNotNone(client4.installation_id)
                self.assertRegex(
                    client4.installation_id or "", r"^[ABCDEFGHJKMNPQRSTVWXYZ23456789]{10}$"
                )
                self.assertEqual(
                    fallback_file.read_text(encoding="utf-8").strip(), client4.installation_id
                )
                await client4.aclose()

        asyncio.run(_run())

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
