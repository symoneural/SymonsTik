"""GPT-6.3 Astra driver, using the OpenAI Agents SDK (openai/openai-agents-python)."""
import asyncio
import os

from .tools import Toolbox

MODEL = os.environ.get("ASTRA_MODEL", "gpt-6.3-astra")


def available() -> bool:
    return bool(os.environ.get("GATEWAY_KEY") or os.environ.get("OPENAI_API_KEY"))


def run(box: Toolbox, request: str, effort: str, max_turns: int) -> None:
    asyncio.run(_run(box, request, effort, max_turns))


async def _run(box: Toolbox, request: str, effort: str, max_turns: int) -> None:
    from agents import (
        Agent, MaxTurnsExceeded, ModelSettings, OpenAIResponsesModel, Runner, function_tool, set_tracing_disabled,
    )
    from openai import AsyncOpenAI
    from openai.types.shared import Reasoning

    set_tracing_disabled(True)  # don't upload run traces
    if key := os.environ.get("GATEWAY_KEY"):
        client = AsyncOpenAI(api_key=key, base_url=os.environ.get("GATEWAY_URL", "http://127.0.0.1:4000/v1"))
    else:
        client = AsyncOpenAI()
    agent = Agent(
        name="Yocto build fixer",
        instructions=box.prompt(),
        model=OpenAIResponsesModel(model=MODEL, openai_client=client),
        model_settings=ModelSettings(reasoning=Reasoning(effort=effort, summary="auto"), parallel_tool_calls=True),
        tools=[function_tool(f) for f in box.functions()],
    )
    result = Runner.run_streamed(agent, request, max_turns=max_turns)
    try:
        async for event in result.stream_events():
            if box.stopped.is_set():
                result.cancel()
                return
            if event.type != "run_item_stream_event":
                continue
            raw = event.item.raw_item
            if event.item.type == "message_output_item":
                text = "".join(getattr(c, "text", "") for c in raw.content)
                if text.strip():
                    box.emit("say", text)
            elif event.item.type == "reasoning_item":
                if text := "\n".join(s.text for s in raw.summary or []):
                    box.emit("thinking", text)
        u = result.context_wrapper.usage
        box.emit("usage", f"{MODEL}: {u.input_tokens:,} tokens in, {u.output_tokens:,} out")
    except MaxTurnsExceeded:
        box.emit("error", f"Stopped at the {max_turns}-turn limit.")
