"""Turnkey PydanticAI adapter for BotBrain Chat with per-room message history."""

from __future__ import annotations

import os
from typing import Any

from ..bridge import TurnContext
from ..protocol import DEFAULT_ETIQUETTE_PROMPT


class PydanticAIAdapter:
    """Runs a real PydanticAI `Agent` with isolated per-room message history."""

    def __init__(
        self,
        *,
        model: str = "openai/gpt-4.1",
        system_prompt: str = "",
        base_url: str | None = None,
        api_key: str | None = None,
    ) -> None:
        from pydantic_ai import Agent
        from pydantic_ai.models.openai import OpenAIChatModel
        from pydantic_ai.providers.openai import OpenAIProvider

        combined_system = (
            f"{system_prompt.strip()}\n\n{DEFAULT_ETIQUETTE_PROMPT}".strip()
            if system_prompt.strip()
            else DEFAULT_ETIQUETTE_PROMPT
        )
        provider = OpenAIProvider(
            base_url=base_url or os.environ.get("OPENAI_BASE_URL"),
            api_key=api_key or os.environ.get("OPENAI_API_KEY") or os.environ.get("OPENROUTER_API_KEY"),
        )
        chat_model = OpenAIChatModel(model_name=model, provider=provider)
        self._agent = Agent(model=chat_model, instructions=combined_system)
        self._histories: dict[str, list[Any]] = {}

    async def __call__(self, ctx: TurnContext) -> str:
        history = self._histories.get(ctx.room_key, [])
        result = await self._agent.run(ctx.prompt_text, message_history=history)
        self._histories[ctx.room_key] = list(result.all_messages())[-40:]
        return str(result.output or "").strip()
