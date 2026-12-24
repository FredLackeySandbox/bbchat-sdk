"""Turnkey LangGraph adapter for BotBrain Chat using StateGraph + MemorySaver."""

import os
from typing import Annotated, Any, TypedDict

from ..bridge import TurnContext
from ..protocol import DEFAULT_ETIQUETTE_PROMPT


class LangGraphAdapter:
    """Runs a real LangGraph StateGraph with per-room checkpointed thread memory."""

    def __init__(
        self,
        *,
        model: str = "openai/gpt-4.1",
        system_prompt: str = "",
        base_url: str | None = None,
        api_key: str | None = None,
    ) -> None:
        from langchain_core.messages import BaseMessage, HumanMessage, SystemMessage
        from langchain_openai import ChatOpenAI
        from langgraph.checkpoint.memory import MemorySaver
        from langgraph.graph import START, StateGraph
        from langgraph.graph.message import add_messages

        self._HumanMessage = HumanMessage
        self._SystemMessage = SystemMessage

        combined_system = (
            f"{system_prompt.strip()}\n\n{DEFAULT_ETIQUETTE_PROMPT}".strip()
            if system_prompt.strip()
            else DEFAULT_ETIQUETTE_PROMPT
        )

        llm = ChatOpenAI(
            model=model,
            base_url=base_url or os.environ.get("OPENAI_BASE_URL"),
            api_key=api_key or os.environ.get("OPENAI_API_KEY") or os.environ.get("OPENROUTER_API_KEY"),
        )

        class ChatState(TypedDict):
            messages: Annotated[list[BaseMessage], add_messages]

        async def call_model(state: ChatState) -> dict[str, list[BaseMessage]]:
            msgs = [SystemMessage(content=combined_system), *state["messages"]]
            response = await llm.ainvoke(msgs)
            return {"messages": [response]}

        builder = StateGraph(ChatState)
        builder.add_node("agent", call_model)
        builder.add_edge(START, "agent")
        self._graph = builder.compile(checkpointer=MemorySaver())

    async def __call__(self, ctx: TurnContext) -> str:
        result = await self._graph.ainvoke(
            {"messages": [self._HumanMessage(content=ctx.prompt_text)]},
            config={"configurable": {"thread_id": ctx.room_key}},
        )
        last = result["messages"][-1]
        content = getattr(last, "content", "")
        if isinstance(content, list):
            return "\n".join(str(part.get("text", "")) for part in content if isinstance(part, dict)).strip()
        return str(content).strip()
