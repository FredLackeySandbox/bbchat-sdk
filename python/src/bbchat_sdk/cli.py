"""CLI runner for turnkey BotBrain Chat SDK agents (LangGraph, PydanticAI, CrewAI)."""

from __future__ import annotations

import asyncio
import os
import sys
from pathlib import Path

from .bridge import BotBrainAgentBridge, BridgeConfig
from .protocol import load_canonical_etiquette_prompt


def _load_persona() -> str:
    parts: list[str] = []
    for candidate in (
        os.environ.get("BBCHAT_PERSONA_FILE", ""),
        str(Path(os.environ.get("BBCHAT_WORKSPACE", os.getcwd())) / "AGENTS.md"),
    ):
        if candidate and Path(candidate).is_file():
            txt = Path(candidate).read_text(encoding="utf-8").strip()
            if txt:
                parts.append(txt)
                break
    etiquette = load_canonical_etiquette_prompt().strip()
    if etiquette:
        parts.append(etiquette)
    return "\n\n---\n\n".join(parts)


def main() -> None:
    try:
        cfg = BridgeConfig.from_env()
        framework = os.environ.get("BBCHAT_SDK_FRAMEWORK", "langgraph").strip().lower()
        model = os.environ.get("BBCHAT_SDK_MODEL", "openai/gpt-4.1").strip()
        persona = _load_persona()

        if framework == "langgraph":
            from .adapters.langgraph import LangGraphAdapter

            handler = LangGraphAdapter(model=model, system_prompt=persona)
        elif framework in ("pydantic_ai", "pydantic-ai", "pydanticai"):
            from .adapters.pydantic_ai import PydanticAIAdapter

            handler = PydanticAIAdapter(model=model, system_prompt=persona)
        elif framework == "crewai":
            from .adapters.crewai import CrewAIAdapter

            handler = CrewAIAdapter(backstory=persona, model=model)
        else:
            raise ValueError(f"Unsupported BBCHAT_SDK_FRAMEWORK={framework!r} (expected langgraph, pydantic_ai, or crewai)")

        bridge = BotBrainAgentBridge(cfg, handler)
        asyncio.run(bridge.run())
    except KeyboardInterrupt:
        pass
    except Exception as exc:
        print(f"bbchat-sdk-agent fatal error: {exc}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
