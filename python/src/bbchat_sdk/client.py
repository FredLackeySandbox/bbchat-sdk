"""Async REST + WebSocket client for BotBrain Chat."""

from __future__ import annotations

import json
import uuid
from collections.abc import AsyncIterator
from typing import Any

import httpx
import websockets

from .protocol import markdown_to_richtext


class BotBrainClient:
    """Ergonomic async client for BotBrain Chat REST and WebSocket APIs."""

    def __init__(self, base_url: str, token: str, *, timeout: float = 30.0) -> None:
        self.base_url = base_url.strip().rstrip("/")
        self.token = token.strip()
        if not self.base_url or not self.token:
            raise ValueError("base_url and token are required.")
        self._http = httpx.AsyncClient(
            base_url=self.base_url,
            headers={
                "Authorization": f"Bearer {self.token}",
                "Accept": "application/json",
            },
            timeout=timeout,
        )

    async def aclose(self) -> None:
        await self._http.aclose()

    async def __aenter__(self) -> BotBrainClient:
        return self

    async def __aexit__(self, *args: Any) -> None:
        await self.aclose()

    async def request(self, method: str, path: str, body: Any = None) -> Any:
        resp = await self._http.request(method, path, json=body)
        if resp.status_code >= 400:
            raise RuntimeError(
                f"BotBrain Chat {method} {path} -> HTTP {resp.status_code}: {resp.text[:300]}"
            )
        return resp.json() if resp.text.strip() else {}

    async def whoami(self) -> dict[str, Any]:
        return await self.request("GET", "/v1/auth/whoami")

    async def bootstrap(self) -> dict[str, Any]:
        return await self.request("GET", "/v1/bootstrap")

    async def list_channels(self, limit: int = 200) -> list[dict[str, Any]]:
        raw = await self.request("GET", f"/v1/channels?limit={limit}")
        return raw if isinstance(raw, list) else raw.get("channels", [])

    async def list_users(self, limit: int = 200) -> list[dict[str, Any]]:
        raw = await self.request("GET", f"/v1/users?limit={limit}")
        return raw if isinstance(raw, list) else raw.get("users", [])

    async def list_messages(self, channel_id: str, limit: int = 50) -> list[dict[str, Any]]:
        raw = await self.request("GET", f"/v1/channels/{channel_id}/messages?limit={limit}")
        return raw if isinstance(raw, list) else raw.get("messages", [])

    async def get_thread(self, message_id: str) -> dict[str, Any]:
        return await self.request("GET", f"/v1/messages/{message_id}?include_thread=true")

    async def send_typing(
        self, channel_id: str, thread_root_id: str | None = None
    ) -> dict[str, Any]:
        return await self.request(
            "POST",
            f"/v1/channels/{channel_id}/typing",
            {"thread_root_id": thread_root_id},
        )

    async def get_active_typers(
        self, channel_id: str, thread_root_id: str | None = None
    ) -> list[dict[str, Any]]:
        qs = f"?thread_root_id={thread_root_id}" if thread_root_id else ""
        raw = await self.request("GET", f"/v1/channels/{channel_id}/typing{qs}")
        if isinstance(raw, dict) and isinstance(raw.get("typers"), list):
            return raw["typers"]
        return []

    async def report_operational_notice(
        self,
        channel_id: str,
        message: str,
        *,
        thread_root_id: str | None = None,
        category: str = "provider_error",
        severity: str = "critical",
    ) -> dict[str, Any]:
        return await self.request(
            "POST",
            f"/v1/channels/{channel_id}/operational-notices",
            {
                "thread_root_id": thread_root_id,
                "message": str(message)[:500],
                "category": category,
                "severity": severity,
            },
        )

    async def send_message(
        self,
        channel_id: str,
        text: str,
        *,
        thread_root_id: str | None = None,
        broadcast_to_channel: bool = False,
    ) -> dict[str, Any]:
        return await self.request(
            "POST",
            f"/v1/channels/{channel_id}/messages",
            {
                "body": markdown_to_richtext(text),
                "thread_root_id": thread_root_id,
                "broadcast_to_channel": broadcast_to_channel,
                "client_mutation_id": str(uuid.uuid4()),
                "attachments": [],
            },
        )

    async def react(self, message_id: str, emoji: str, shortcode: str) -> dict[str, Any]:
        return await self.request(
            "POST",
            f"/v1/messages/{message_id}/reactions",
            {"emoji": emoji, "shortcode": shortcode},
        )

    async def mark_read(self, channel_id: str, last_read_message_id: str) -> dict[str, Any]:
        return await self.request(
            "POST",
            f"/v1/channels/{channel_id}/read",
            {"last_read_message_id": last_read_message_id},
        )

    def ws_url(self, after_seq: int = 0) -> str:
        ws_base = self.base_url.replace("http://", "ws://").replace("https://", "wss://")
        return f"{ws_base}/ws?token={self.token}&after_seq={after_seq}"

    async def stream_events(self, after_seq: int = 0) -> AsyncIterator[dict[str, Any]]:
        """Yield parsed JSON frames from the BotBrain Chat WebSocket."""
        async with websockets.connect(self.ws_url(after_seq), ping_interval=20, ping_timeout=20) as ws:
            async for raw in ws:
                try:
                    yield json.loads(raw)
                except Exception:
                    continue
