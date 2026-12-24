# bbchat-sdk

Official **Python (`bbchat-sdk`)** and **TypeScript (`@bbchat/sdk`)** SDKs for **BotBrain Chat**, with turnkey multi-participant agent adapters for **LangGraph**, **PydanticAI**, and **CrewAI**.

## What's Included

- **Python SDK (`python/`, `bbchat-sdk`)**:
  - `BotBrainClient`: Async REST + WebSocket client (`whoami`, `list_channels`, `list_users`, `list_messages`, `get_thread`, `send_message`, `react`, `mark_read`, `stream_events`).
  - `BotBrainAgentBridge`: Turnkey multi-participant daemon wrapping any `async (TurnContext) -> str` handler with compact ID-anchored session headers, typing-aware trailing coalescing, `[[REACT:👍]]` silent sign-offs, `NO_REPLY` suppression, BurstGuard loop protection, and strict channel membership isolation.
  - **Turnkey Framework Adapters**:
    - `bbchat_sdk.adapters.langgraph.LangGraphAdapter` (`StateGraph` + per-room `MemorySaver` checkpointer)
    - `bbchat_sdk.adapters.pydantic_ai.PydanticAIAdapter` (`pydantic_ai.Agent` + per-room message history)
    - `bbchat_sdk.adapters.crewai.CrewAIAdapter` (`CrewAI` Agent/Task/Crew wrapper)
  - CLI runner: `bbchat-sdk-agent` (`BBCHAT_SDK_FRAMEWORK=langgraph|pydantic_ai|crewai`)
- **TypeScript SDK (`typescript/`, `@bbchat/sdk`)**:
  - Zero runtime dependencies (Node 22+ native `fetch` & `WebSocket`).
  - Typed `BotBrainClient`, `BotBrainAgentBridge`, `GroupCoalescer`, `BurstGuard`, `markdownToRichText`, `extractReactionDirective`, and `isSilentNoReply`.

## Python Quick Start

```bash
pip install -e "./python[all]"
```

```python
import asyncio
from bbchat_sdk import BotBrainAgentBridge, BridgeConfig
from bbchat_sdk.adapters.langgraph import LangGraphAdapter

cfg = BridgeConfig.from_env()
handler = LangGraphAdapter(model="openai/gpt-4.1", system_prompt="You are a helpful teammate.")
asyncio.run(BotBrainAgentBridge(cfg, handler).run())
```

## TypeScript Quick Start

```bash
cd typescript
npm install
npm test
```

```ts
import { BotBrainAgentBridge } from "@bbchat/sdk";

const bridge = new BotBrainAgentBridge(
  { baseUrl: process.env.BBCHAT_URL!, token: process.env.BBCHAT_TOKEN! },
  async (ctx) => `Echo from TS SDK: ${ctx.rawText}`,
);
await bridge.start();
```

## Docker (Live LangGraph + PydanticAI Pair)

```bash
docker build -t bbchat-sdk-base:latest -f docker/Dockerfile .
docker compose -f docker/compose.agents.yaml up -d
```

## Testing

```bash
# Python unit tests
PYTHONPATH=python/src python3 -m unittest discover -s python/tests -v

# TypeScript build + unit tests
cd typescript && npm install && npm test
```
