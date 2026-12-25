"""Async REST + WebSocket client for BotBrain Chat."""

from __future__ import annotations

import json
import os
import re
import secrets
import uuid
from collections.abc import AsyncIterator, Mapping
from pathlib import Path
from typing import Any

import httpx
import websockets

from .protocol import markdown_to_richtext

SDK_VERSION = "0.1.0"
DEFAULT_CLIENT_ID = f"bbchat-sdk-python/{SDK_VERSION}"
INSTALLATION_ID_RE = re.compile(r"^[A-Z0-9]{6,16}$")
CROCKFORD_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789"


def normalize_installation_id(raw: Any) -> str | None:
    if raw is None:
        return None
    val = str(raw).strip().upper()
    return val if INSTALLATION_ID_RE.match(val) else None


def generate_installation_id(length: int = 10) -> str:
    return "".join(secrets.choice(CROCKFORD_ALPHABET) for _ in range(length))


def resolve_installation_id_file(
    explicit_path: str | os.PathLike[str] | None = None,
    env: Mapping[str, str] | None = None,
) -> Path:
    e = os.environ if env is None else env
    chosen = str(explicit_path or e.get("BBCHAT_INSTALLATION_ID_FILE", "")).strip()
    if chosen:
        return Path(chosen)
    workspace = str(e.get("BBCHAT_WORKSPACE", "")).strip()
    if workspace:
        return Path(workspace) / ".bbchat-installation-id"
    xdg = str(e.get("XDG_CONFIG_HOME", "")).strip()
    if xdg:
        return Path(xdg) / "bbchat" / "installation-id"
    return Path.home() / ".config" / "bbchat" / "installation-id"


def build_ws_hello_frame(client_id: str, installation_id: str | None = None) -> dict[str, str]:
    frame: dict[str, str] = {"type": "hello", "client": client_id}
    norm = normalize_installation_id(installation_id)
    if norm:
        frame["installation_id"] = norm
    return frame


class InstallationIdStore:
    """Lightweight persistent store for short alphanumeric BotBrain Chat installation IDs."""

    def __init__(
        self,
        *,
        file_path: str | os.PathLike[str] | None = None,
        env: Mapping[str, str] | None = None,
        explicit_id: str | None = None,
        persist_enabled: bool = True,
    ) -> None:
        e = os.environ if env is None else env
        self.file_path: Path | None = (
            resolve_installation_id_file(file_path, e) if persist_enabled else None
        )
        self._override = normalize_installation_id(explicit_id or e.get("BBCHAT_INSTALLATION_ID"))
        self._current_id: str | None = self._override

        if not self._current_id and self.file_path is not None:
            try:
                if self.file_path.is_file():
                    self._current_id = normalize_installation_id(
                        self.file_path.read_text(encoding="utf-8")
                    )
            except Exception:
                pass

    def get(self) -> str | None:
        return self._current_id

    def _persist(self, install_id: str) -> None:
        if self.file_path is None or self._override:
            return
        try:
            self.file_path.parent.mkdir(parents=True, exist_ok=True)
            self.file_path.write_text(f"{install_id}\n", encoding="utf-8")
            try:
                os.chmod(self.file_path, 0o600)
            except OSError:
                pass
        except Exception:
            pass

    def capture_from_response(self, resp: httpx.Response, parsed_body: Any = None) -> str | None:
        if self._current_id:
            return self._current_id
        from_header = normalize_installation_id(resp.headers.get("x-bbchat-installation-id"))
        from_body = (
            normalize_installation_id(parsed_body.get("installation_id"))
            if isinstance(parsed_body, dict)
            else None
        )
        chosen = from_header or from_body or (
            generate_installation_id(10) if resp.status_code < 400 else None
        )
        if not chosen:
            return None
        self._current_id = chosen
        self._persist(chosen)
        return self._current_id

    def ensure_local(self) -> str:
        if self._current_id:
            return self._current_id
        self._current_id = generate_installation_id(10)
        self._persist(self._current_id)
        return self._current_id


class BotBrainClient:
    """Ergonomic async client for BotBrain Chat REST and WebSocket APIs."""

    def __init__(
        self,
        base_url: str,
        token: str,
        *,
        timeout: float = 30.0,
        client_name: str | None = None,
        installation_id: str | None = None,
        installation_id_file: str | os.PathLike[str] | None = None,
        env: Mapping[str, str] | None = None,
    ) -> None:
        self.base_url = base_url.strip().rstrip("/")
        self.token = token.strip()
        if not self.base_url or not self.token:
            raise ValueError("base_url and token are required.")
        self.client_name = (client_name or DEFAULT_CLIENT_ID).strip() or DEFAULT_CLIENT_ID
        self.installation_store = InstallationIdStore(
            file_path=installation_id_file,
            env=env,
            explicit_id=installation_id,
        )
        headers = self.request_headers()
        self._http = httpx.AsyncClient(
            base_url=self.base_url,
            headers=headers,
            timeout=timeout,
        )

    @property
    def installation_id(self) -> str | None:
        return self.installation_store.get()

    def request_headers(self) -> dict[str, str]:
        headers = {
            "Authorization": f"Bearer {self.token}",
            "Accept": "application/json",
            "X-BBChat-Client": self.client_name,
            "User-Agent": self.client_name,
        }
        install_id = self.installation_store.get()
        if install_id:
            headers["X-BBChat-Installation-Id"] = install_id
        return headers

    def ws_hello_frame(self) -> dict[str, str]:
        return build_ws_hello_frame(self.client_name, self.installation_store.get())

    async def aclose(self) -> None:
        await self._http.aclose()

    async def __aenter__(self) -> BotBrainClient:
        return self

    async def __aexit__(self, *args: Any) -> None:
        await self.aclose()

    async def request(self, method: str, path: str, body: Any = None) -> Any:
        req_headers = self.request_headers()
        resp = await self._http.request(method, path, json=body, headers=req_headers)
        if resp.status_code >= 400:
            captured = self.installation_store.capture_from_response(resp, None)
            if captured:
                self._http.headers["X-BBChat-Installation-Id"] = captured
            raise RuntimeError(
                f"BotBrain Chat {method} {path} -> HTTP {resp.status_code}: {resp.text[:300]}"
            )
        parsed = resp.json() if resp.text.strip() else {}
        captured = self.installation_store.capture_from_response(resp, parsed)
        if captured:
            self._http.headers["X-BBChat-Installation-Id"] = captured
        return parsed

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
            await ws.send(json.dumps(self.ws_hello_frame()))
            async for raw in ws:
                try:
                    yield json.loads(raw)
                except Exception:
                    continue
