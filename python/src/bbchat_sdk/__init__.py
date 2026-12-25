"""Official Python SDK for BotBrain Chat."""

from .bridge import BotBrainAgentBridge, BridgeConfig, TurnContext
from .client import BotBrainClient
from .protocol import (
    DEFAULT_ETIQUETTE_PROMPT,
    BurstGuard,
    GroupCoalescer,
    clean_reply_text,
    compute_stagger_delay_ms,
    extract_mentioned_handles,
    extract_reaction_directive,
    format_members_summary,
    format_room_context,
    format_room_id_label,
    is_direct_mention,
    is_internal_notice,
    is_mentioned,
    is_silent_no_reply,
    load_canonical_etiquette_prompt,
    markdown_to_richtext,
)

__all__ = [
    "BotBrainAgentBridge",
    "BotBrainClient",
    "BridgeConfig",
    "BurstGuard",
    "DEFAULT_ETIQUETTE_PROMPT",
    "GroupCoalescer",
    "TurnContext",
    "clean_reply_text",
    "compute_stagger_delay_ms",
    "extract_mentioned_handles",
    "extract_reaction_directive",
    "format_members_summary",
    "format_room_context",
    "format_room_id_label",
    "is_direct_mention",
    "is_internal_notice",
    "is_mentioned",
    "is_silent_no_reply",
    "load_canonical_etiquette_prompt",
    "markdown_to_richtext",
]
__version__ = "0.1.0"
