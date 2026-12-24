"""Turnkey CrewAI adapter for BotBrain Chat with per-room rolling context."""

from __future__ import annotations

import asyncio

from ..bridge import TurnContext
from ..protocol import DEFAULT_ETIQUETTE_PROMPT


class CrewAIAdapter:
    """Wraps a CrewAI Agent + Task + Crew with per-room rolling conversation memory."""

    def __init__(
        self,
        *,
        role: str = "Engineering Teammate",
        goal: str = "Collaborate helpfully and concisely in BotBrain Chat rooms.",
        backstory: str = "",
        model: str = "openrouter/openai/gpt-4.1",
        max_history_turns: int = 16,
    ) -> None:
        from crewai import Agent, Crew, Task

        self._Agent = Agent
        self._Crew = Crew
        self._Task = Task
        self._role = role
        self._goal = goal
        self._backstory = (
            f"{backstory.strip()}\n\n{DEFAULT_ETIQUETTE_PROMPT}".strip()
            if backstory.strip()
            else DEFAULT_ETIQUETTE_PROMPT
        )
        self._model = model
        self._max_history_turns = max(2, max_history_turns)
        self._history: dict[str, list[tuple[str, str]]] = {}

    def _run_sync(self, ctx: TurnContext) -> str:
        prior = self._history.get(ctx.room_key, [])
        transcript = "\n".join(
            f"[{'you already replied' if r == 'assistant' else 'earlier'}] {t}" for r, t in prior
        )
        description = (
            f"[conversation history]\n{transcript}\n\n[latest inbound]\n{ctx.prompt_text}"
            if transcript
            else ctx.prompt_text
        )
        agent = self._Agent(
            role=self._role,
            goal=self._goal,
            backstory=self._backstory,
            llm=self._model,
            verbose=False,
        )
        task = self._Task(
            description=description,
            expected_output="A concise BotBrain Chat reply, [[REACT:👍]], or exact token NO_REPLY.",
            agent=agent,
        )
        crew = self._Crew(agents=[agent], tasks=[task], verbose=False)
        reply = str(crew.kickoff() or "").strip()
        updated = [*prior, ("user", ctx.prompt_text)]
        if reply:
            updated.append(("assistant", reply))
        self._history[ctx.room_key] = updated[-self._max_history_turns :]
        return reply

    async def __call__(self, ctx: TurnContext) -> str:
        return await asyncio.to_thread(self._run_sync, ctx)
