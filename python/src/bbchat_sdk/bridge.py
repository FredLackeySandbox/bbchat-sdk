"""Turnkey multi-participant BotBrain Chat agent bridge for any async handler."""

from __future__ import annotations

import asyncio
import json
import os
import signal
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

import websockets

from .client import BotBrainClient
from .protocol import (
    BurstGuard,
    GroupCoalescer,
    clean_reply_text,
    compute_stagger_delay_ms,
    extract_mentioned_handles,
    extract_reaction_directive,
    format_members_summary,
    format_room_context,
    is_direct_mention,
    is_internal_notice,
    is_mentioned,
    is_silent_no_reply,
)


def _log(level: str, msg: str, meta: dict[str, Any] | None = None) -> None:
    ts = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    if meta:
        print(f"[{ts}] {level} {msg} {json.dumps(meta, ensure_ascii=False)}", flush=True)
    else:
        print(f"[{ts}] {level} {msg}", flush=True)


@dataclass
class TurnContext:
    """Normalized turn passed to user-provided agent handlers."""

    room_key: str
    channel_id: str
    channel_kind: str
    channel_name: str
    thread_root_id: str | None
    message_id: str
    sender_label: str
    prompt_text: str
    raw_text: str
    participants: list[str]
    mentioned_handles: list[str]
    is_direct: bool
    self_user: dict[str, str]


@dataclass
class BridgeConfig:
    bbchat_url: str
    bbchat_token: str
    group_dm_mode: str = "organic"
    channel_mode: str = "mention"
    auto_join_threads: bool = True
    group_debounce_ms: int = 2500
    typing_hold_max_ms: int = 20_000
    stagger_min_ms: int = 2000
    stagger_max_ms: int = 10_000
    max_burst_replies: int = 4
    history_limit: int = 15
    reply_mode: str = "thread"
    client_name: str | None = None
    installation_id: str | None = None
    installation_id_file: str | None = None

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> BridgeConfig:
        e = os.environ if env is None else env
        url = str(e.get("BBCHAT_URL", "")).strip().rstrip("/")
        token = str(e.get("BBCHAT_TOKEN", "")).strip()
        if not url or not token:
            raise ValueError("BBCHAT_URL and BBCHAT_TOKEN are required.")
        group_dm = "mention" if str(e.get("BBCHAT_GROUP_DM_MODE", "organic")).lower() == "mention" else "organic"
        raw_ch = str(e.get("BBCHAT_CHANNEL_MODE", "mention")).lower()
        channel_mode = raw_ch if raw_ch in ("organic", "always") else "mention"
        return cls(
            bbchat_url=url,
            bbchat_token=token,
            group_dm_mode=group_dm,
            channel_mode=channel_mode,
            auto_join_threads=str(e.get("BBCHAT_AUTO_JOIN_THREADS", "true")).lower() != "false",
            group_debounce_ms=max(0, int(e.get("BBCHAT_GROUP_DEBOUNCE_MS", "2500"))),
            typing_hold_max_ms=max(0, int(e.get("BBCHAT_TYPING_HOLD_MAX_MS", "20000"))),
            stagger_min_ms=max(0, int(e.get("BBCHAT_STAGGER_MIN_MS", "2000"))),
            stagger_max_ms=max(0, int(e.get("BBCHAT_STAGGER_MAX_MS", "10000"))),
            max_burst_replies=max(0, int(e.get("BBCHAT_MAX_BURST_REPLIES", "4"))),
            history_limit=max(1, int(e.get("BBCHAT_HISTORY_LIMIT", "15"))),
            reply_mode="channel" if str(e.get("BBCHAT_REPLY_MODE", "thread")).lower() == "channel" else "thread",
            client_name=str(e.get("BBCHAT_CLIENT_NAME", "")).strip() or None,
            installation_id=str(e.get("BBCHAT_INSTALLATION_ID", "")).strip() or None,
            installation_id_file=str(e.get("BBCHAT_INSTALLATION_ID_FILE", "")).strip() or None,
        )


AgentHandler = Callable[[TurnContext], Awaitable[str]]


class BotBrainAgentBridge:
    """Runs any async agent handler as a first-class BotBrain Chat teammate."""

    def __init__(self, config: BridgeConfig, handler: AgentHandler) -> None:
        self.cfg = config
        self.handler = handler
        self.client = BotBrainClient(
            config.bbchat_url,
            config.bbchat_token,
            client_name=config.client_name,
            installation_id=config.installation_id,
            installation_id_file=config.installation_id_file,
        )

    async def run(self) -> None:
        self_user: dict[str, str] = {}
        last_seq = 0
        stop_event = asyncio.Event()
        active_ws: Any = None

        users_by_id: dict[str, dict[str, str]] = {}
        channels_by_id: dict[str, dict[str, Any]] = {}
        dedup_ids: list[str] = []
        dedup_set: set[str] = set()
        participated_threads: set[str] = set()
        last_spoke_at: dict[str, float] = {}
        backfilled_rooms: set[str] = set()
        initialized_sessions: dict[str, str] = {}
        room_locks: dict[str, asyncio.Lock] = {}
        peer_typing: dict[str, dict[str, float]] = {}

        burst_guard = BurstGuard(self.cfg.max_burst_replies, 60.0)

        def remember_user(u: dict[str, Any]) -> None:
            uid = str(u.get("id") or "")
            if not uid:
                return
            users_by_id[uid] = {
                "id": uid,
                "handle": str(u.get("handle") or uid),
                "display_name": str(u.get("display_name") or u.get("handle") or uid),
            }

        def format_user(uid: str) -> str:
            u = users_by_id.get(str(uid))
            return f"{u['display_name']} (@{u['handle']})" if u else str(uid)

        async def refresh_caches() -> None:
            try:
                chs, us = await asyncio.gather(
                    self.client.list_channels(200),
                    self.client.list_users(200),
                )
                for ch in chs:
                    if ch and ch.get("id"):
                        channels_by_id[str(ch["id"])] = ch
                for u in us:
                    if u:
                        remember_user(u)
            except Exception as exc:
                _log("WARN", "cache refresh warning", {"err": str(exc)})

        async def get_channel(channel_id: str) -> dict[str, Any]:
            ch = channels_by_id.get(channel_id)
            if not ch:
                await refresh_caches()
                ch = channels_by_id.get(channel_id)
            return ch or {"id": channel_id, "kind": "public", "name": channel_id, "member_ids": []}

        async def send_typing(channel_id: str, thread_root_id: str | None = None) -> None:
            if active_ws is not None:
                try:
                    await active_ws.send(
                        json.dumps(
                            {
                                "type": "typing",
                                "channel_id": channel_id,
                                "thread_root_id": thread_root_id,
                            }
                        )
                    )
                    return
                except Exception:
                    pass
            try:
                await self.client.send_typing(channel_id, thread_root_id)
            except Exception:
                pass

        def record_peer_typing(channel_id: str, thread_root_id: str | None, user_id: str) -> None:
            if not channel_id or not user_id or user_id == self_user.get("id"):
                return
            room_key = f"{channel_id}:thread:{thread_root_id}" if thread_root_id else channel_id
            peer_typing.setdefault(room_key, {})[user_id] = time.monotonic() + 5.5

        def clear_peer_typing(room_key: str, user_id: str) -> None:
            m = peer_typing.get(room_key)
            if not m:
                return
            m.pop(user_id, None)
            if not m:
                peer_typing.pop(room_key, None)

        def parse_room_key(room_key: str) -> tuple[str, str | None]:
            if ":thread:" in room_key:
                ch_id, tid = room_key.split(":thread:", 1)
                return ch_id, tid or None
            return room_key, None

        async def is_peer_typing(room_key: str) -> bool:
            m = peer_typing.get(room_key)
            if m:
                now = time.monotonic()
                for uid in [u for u, exp in m.items() if exp <= now]:
                    m.pop(uid, None)
                if m:
                    return True
                peer_typing.pop(room_key, None)
            try:
                ch_id, tid = parse_room_key(room_key)
                typers = await self.client.get_active_typers(ch_id, tid)
                return any(str(t.get("user_id") or "") != self_user.get("id") for t in typers)
            except Exception:
                return False

        async def fetch_live_room_snapshot(
            channel_id: str, thread_root_id: str | None, items: list[dict[str, Any]]
        ) -> tuple[list[str], list[str]]:
            item_ids = {i["msg_id"] for i in items}
            created_dates = sorted(str(i.get("created_at") or "") for i in items if i.get("created_at"))
            oldest_ts = created_dates[0] if created_dates else ""
            room_update_lines: list[str] = []
            active_typers: list[str] = []
            try:
                if thread_root_id:
                    data = await self.client.get_thread(thread_root_id)
                    msgs: list[dict[str, Any]] = []
                    if data.get("message"):
                        msgs.append(data["message"])
                    if isinstance(data.get("replies"), list):
                        msgs.extend(data["replies"])
                else:
                    msgs = await self.client.list_messages(channel_id, 15)
                typers = await self.client.get_active_typers(channel_id, thread_root_id)
                filtered = [
                    m
                    for m in msgs
                    if m.get("id")
                    and str(m["id"]) not in item_ids
                    and (not oldest_ts or not m.get("created_at") or str(m["created_at"]) >= oldest_ts)
                ]
                filtered.sort(key=lambda m: str(m.get("created_at") or ""))
                for m in filtered[-8:]:
                    aid = str(m.get("author_id") or m.get("sender_id") or "")
                    txt = str(m.get("plain_text") or m.get("text") or "").strip()
                    if txt and not is_internal_notice(txt):
                        room_update_lines.append(f"- {format_user(aid)}: {txt}")
                for t in typers:
                    if str(t.get("user_id") or "") != self_user.get("id"):
                        h = str(t.get("handle") or "")
                        dn = str(t.get("display_name") or h)
                        active_typers.append(f"{dn} (@{h})")
            except Exception:
                pass
            return room_update_lines, active_typers

        async def fetch_backfill(
            channel_id: str, thread_root_id: str | None, exclude_ids: set[str]
        ) -> list[str]:
            key = f"{channel_id}:{thread_root_id or 'main'}"
            if key in backfilled_rooms:
                return []
            backfilled_rooms.add(key)
            try:
                msgs: list[dict[str, Any]] = []
                if thread_root_id:
                    data = await self.client.get_thread(thread_root_id)
                    if data.get("message"):
                        msgs.append(data["message"])
                    if isinstance(data.get("replies"), list):
                        msgs.extend(data["replies"])
                else:
                    msgs = await self.client.list_messages(channel_id, self.cfg.history_limit)
                filtered = [m for m in msgs if m.get("id") and str(m["id"]) not in exclude_ids]
                filtered.sort(key=lambda m: str(m.get("created_at") or ""))
                out: list[str] = []
                for m in filtered[-self.cfg.history_limit :]:
                    aid = str(m.get("author_id") or m.get("sender_id") or "")
                    txt = str(m.get("plain_text") or m.get("text") or "").strip()
                    if txt and not is_internal_notice(txt):
                        out.append(f"- {format_user(aid)}: {txt}")
                return out
            except Exception:
                return []

        async def process_batch(room_key: str, items: list[dict[str, Any]]) -> None:
            if not items or not self_user:
                return
            lock = room_locks.setdefault(room_key, asyncio.Lock())
            async with lock:
                latest = items[-1]
                ch = latest["channel"]
                channel_id = str(ch["id"])
                ch_kind = str(ch.get("kind") or "public")
                is_direct = ch_kind == "direct"
                is_any_dm = is_direct or ch_kind == "group_direct"
                thread_root_id = latest["thread_root_id"]
                target_thread = (
                    thread_root_id
                    if is_any_dm
                    else (thread_root_id or (latest["msg_id"] if self.cfg.reply_mode == "thread" else None))
                )

                participants = [format_user(str(uid)) for uid in (ch.get("member_ids") or [])]
                exclude_ids = {i["msg_id"] for i in items}
                history_lines = [] if is_direct else await fetch_backfill(channel_id, thread_root_id, exclude_ids)
                room_update_lines: list[str] = []
                active_typers: list[str] = []
                if not is_direct:
                    room_update_lines, active_typers = await fetch_live_room_snapshot(
                        channel_id, thread_root_id, items
                    )
                    if history_lines and room_update_lines:
                        hist_set = set(history_lines)
                        room_update_lines = [ln for ln in room_update_lines if ln not in hist_set]

                is_batch = len(items) > 1
                body_text = (
                    "\n".join(f"- {i['sender_label']}: {i['text']}" for i in items)
                    if is_batch
                    else latest["text"]
                )
                all_mentions = list(dict.fromkeys(h for i in items for h in i["mentioned_handles"]))

                members_sig = format_members_summary(participants)
                prev_sig = initialized_sessions.get(room_key)
                is_session_init = prev_sig is None
                members_updated = (not is_session_init) and (prev_sig != members_sig)

                prompt_text = (
                    body_text
                    if is_direct
                    else format_room_context(
                        self_name=self_user["display_name"],
                        self_handle=self_user["handle"],
                        channel_id=channel_id,
                        channel_kind=ch_kind,
                        channel_name=str(ch.get("name") or "").strip(),
                        participants=participants,
                        sender_label=latest["sender_label"],
                        mentioned_handles=all_mentions,
                        thread_root_id=thread_root_id,
                        body=body_text,
                        history_lines=history_lines,
                        room_update_lines=room_update_lines,
                        active_typers=active_typers,
                        is_batch=is_batch,
                        is_session_init=is_session_init,
                        members_updated=members_updated,
                    )
                )

                ctx = TurnContext(
                    room_key=room_key,
                    channel_id=channel_id,
                    channel_kind=ch_kind,
                    channel_name=str(ch.get("name") or "").strip(),
                    thread_root_id=thread_root_id,
                    message_id=latest["msg_id"],
                    sender_label=latest["sender_label"],
                    prompt_text=prompt_text,
                    raw_text=body_text,
                    participants=participants,
                    mentioned_handles=all_mentions,
                    is_direct=is_direct,
                    self_user=dict(self_user),
                )

                started = time.monotonic()
                coalescer.mark_busy(room_key)
                await send_typing(channel_id, target_thread)

                async def _typing_loop() -> None:
                    try:
                        while True:
                            await asyncio.sleep(4.0)
                            await send_typing(channel_id, target_thread)
                    except asyncio.CancelledError:
                        return

                typing_task = asyncio.create_task(_typing_loop())
                reply = ""
                try:
                    reply = await self.handler(ctx)
                except Exception as exc:
                    err_text = str(exc) or exc.__class__.__name__
                    try:
                        await self.client.report_operational_notice(
                            channel_id,
                            err_text,
                            thread_root_id=target_thread,
                            category="provider_error",
                            severity="critical",
                        )
                    except Exception:
                        pass
                    raise
                finally:
                    typing_task.cancel()
                    coalescer.mark_idle(room_key)

                duration_ms = int((time.monotonic() - started) * 1000)
                if not is_direct:
                    initialized_sessions[room_key] = members_sig

                reaction, remaining = extract_reaction_directive(reply)
                if reaction and latest["msg_id"]:
                    try:
                        await self.client.react(latest["msg_id"], reaction["emoji"], reaction["shortcode"])
                        _log(
                            "INFO",
                            "delivered reaction",
                            {"channelId": channel_id, "msgId": latest["msg_id"], "emoji": reaction["emoji"], "durationMs": duration_ms},
                        )
                    except Exception as exc:
                        _log("WARN", "failed to deliver reaction", {"err": str(exc)})
                    if not remaining or is_silent_no_reply(remaining):
                        return
                    reply = remaining

                if is_silent_no_reply(reply):
                    _log("INFO", "suppressed NO_REPLY turn", {"channelId": channel_id, "durationMs": duration_ms})
                    return

                if is_internal_notice(reply):
                    _log("WARN", "suppressed internal notice", {"channelId": channel_id})
                    try:
                        await self.client.report_operational_notice(
                            channel_id,
                            reply,
                            thread_root_id=target_thread,
                        )
                    except Exception:
                        pass
                    return

                cleaned = clean_reply_text(reply)
                if not is_direct and not burst_guard.allow(room_key):
                    _log("WARN", "burst circuit-breaker tripped", {"channelId": channel_id, "roomKey": room_key})
                    return

                saved = await self.client.send_message(channel_id, cleaned, thread_root_id=target_thread)
                last_spoke_at[room_key] = time.monotonic()
                saved_id = str(saved.get("id") or "")
                if target_thread:
                    participated_threads.add(f"{channel_id}:{target_thread}")
                elif saved_id:
                    participated_threads.add(f"{channel_id}:{saved_id}")
                if saved_id:
                    try:
                        await self.client.mark_read(channel_id, saved_id)
                    except Exception:
                        pass
                _log("INFO", "delivered reply", {"channelId": channel_id, "msgId": saved_id, "durationMs": duration_ms})

        async def _safe_process(room_key: str, items: list[dict[str, Any]]) -> None:
            try:
                await process_batch(room_key, items)
            except Exception as exc:
                _log("ERROR", "room turn error", {"roomKey": room_key, "err": str(exc)})

        coalescer = GroupCoalescer(
            self.cfg.group_debounce_ms,
            _safe_process,
            typing_hold_max_ms=self.cfg.typing_hold_max_ms,
            is_peer_typing=is_peer_typing,
        )

        def should_wake(ch: dict[str, Any], thread_root_id: str | None, mentioned: bool) -> bool:
            kind = str(ch.get("kind") or "public")
            if kind == "direct":
                return True
            if mentioned:
                return True
            if thread_root_id and self.cfg.auto_join_threads and f"{ch['id']}:{thread_root_id}" in participated_threads:
                return True
            if kind == "group_direct":
                return self.cfg.group_dm_mode == "organic"
            return self.cfg.channel_mode in ("organic", "always")

        async def handle_inbound(msg: dict[str, Any]) -> None:
            msg_id = str(msg.get("id") or "")
            author_id = str(msg.get("author_id") or msg.get("sender_id") or "")
            channel_id = str(msg.get("channel_id") or "")
            if not msg_id or not author_id or not channel_id or author_id == self_user.get("id"):
                return
            if msg_id in dedup_set:
                return
            dedup_set.add(msg_id)
            dedup_ids.append(msg_id)
            if len(dedup_ids) > 4000:
                dedup_set.discard(dedup_ids.pop(0))

            plain_text = str(msg.get("plain_text") or msg.get("text") or "").strip()
            if not plain_text or is_internal_notice(plain_text):
                return
            if author_id not in users_by_id:
                await refresh_caches()
            ch = await get_channel(channel_id)
            member_ids = [str(uid) for uid in (ch.get("member_ids") or [])]
            if self_user.get("id") and member_ids and self_user["id"] not in member_ids:
                return

            thread_root_id = str(msg["thread_root_id"]) if msg.get("thread_root_id") else None
            mentioned_handles = extract_mentioned_handles(plain_text)
            direct_mention = is_direct_mention(plain_text, self_user["handle"], msg.get("body"), self_user["id"])
            mentioned = direct_mention or is_mentioned(plain_text, self_user["handle"], msg.get("body"), self_user["id"])
            if not should_wake(ch, thread_root_id, mentioned):
                return

            item = {
                "msg_id": msg_id,
                "author_id": author_id,
                "sender_label": format_user(author_id),
                "channel": ch,
                "thread_root_id": thread_root_id,
                "text": plain_text,
                "mentioned_handles": mentioned_handles,
                "mentioned": mentioned,
                "direct_mention": direct_mention,
                "created_at": str(msg.get("created_at") or ""),
            }
            is_direct = str(ch.get("kind")) == "direct"
            room_key = f"{channel_id}:thread:{thread_root_id}" if thread_root_id else channel_id
            clear_peer_typing(room_key, author_id)
            if is_direct:
                asyncio.create_task(_safe_process(room_key, [item]))
            else:
                recently_participated = (time.monotonic() - last_spoke_at.get(room_key, 0.0)) < 300.0
                delay_ms = compute_stagger_delay_ms(
                    is_direct=False,
                    direct_mention=direct_mention,
                    recently_participated=recently_participated,
                    min_ms=self.cfg.stagger_min_ms,
                    max_ms=self.cfg.stagger_max_ms,
                )
                coalescer.push(room_key, item, urgent=direct_mention, delay_ms=delay_ms)

        who = await self.client.whoami()
        me = who.get("user") or {}
        if not me.get("id"):
            raise RuntimeError("BotBrain Chat /v1/auth/whoami returned no user")
        self_user = {
            "id": str(me["id"]),
            "handle": str(me.get("handle") or me["id"]),
            "display_name": str(me.get("display_name") or me.get("handle") or me["id"]),
        }
        remember_user(self_user)
        await refresh_caches()
        try:
            boot = await self.client.bootstrap()
            if isinstance(boot.get("latest_event_seq"), int):
                last_seq = boot["latest_event_seq"]
        except Exception:
            last_seq = 0

        _log(
            "INFO",
            "BotBrain Chat authenticated",
            {"handle": f"@{self_user['handle']}", "displayName": self_user["display_name"], "url": self.cfg.bbchat_url, "seq": last_seq},
        )

        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig, stop_event.set)
            except NotImplementedError:
                pass

        attempt = 0
        try:
            while not stop_event.is_set():
                try:
                    async with websockets.connect(self.client.ws_url(last_seq), ping_interval=20, ping_timeout=20) as ws:
                        active_ws = ws
                        attempt = 0
                        await ws.send(json.dumps(self.client.ws_hello_frame()))
                        _log(
                            "INFO",
                            "BotBrain Chat WebSocket live",
                            {
                                "handle": f"@{self_user['handle']}",
                                "afterSeq": last_seq,
                                "installationId": self.client.installation_id,
                            },
                        )
                        async for raw in ws:
                            if stop_event.is_set():
                                break
                            try:
                                frame = json.loads(raw)
                            except Exception:
                                continue
                            seq = frame.get("seq")
                            if isinstance(seq, int) and seq > last_seq:
                                last_seq = seq
                            if frame.get("type") != "event":
                                continue
                            et = frame.get("event_type")
                            payload = frame.get("payload") or {}
                            if et == "message_created" and payload.get("message"):
                                asyncio.create_task(handle_inbound(payload["message"]))
                            elif et == "typing_started" and payload.get("channel_id") and payload.get("user_id"):
                                record_peer_typing(
                                    str(payload["channel_id"]),
                                    str(payload["thread_root_id"]) if payload.get("thread_root_id") else None,
                                    str(payload["user_id"]),
                                )
                            elif et == "channel_upserted" and payload.get("channel", {}).get("id"):
                                channels_by_id[str(payload["channel"]["id"])] = payload["channel"]
                            elif et == "user_updated" and payload.get("user", {}).get("id"):
                                remember_user(payload["user"])
                except Exception as exc:
                    active_ws = None
                    if stop_event.is_set():
                        break
                    delay = min(30, 2**attempt)
                    attempt += 1
                    _log("WARN", "BotBrain Chat WebSocket disconnected — reconnecting", {"err": str(exc), "delaySec": delay})
                    await asyncio.sleep(delay)
        finally:
            coalescer.clear()
            await self.client.aclose()
