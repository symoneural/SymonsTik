"""Claude driver, using the Anthropic SDK's tool runner (anthropics/anthropic-sdk-python)."""
import os

import anthropic
from anthropic import beta_tool

from .tools import Toolbox

MODEL = os.environ.get("CLAUDE_MODEL", "claude-opus-5-6")


def available() -> bool:
    return bool(os.environ.get("ANTHROPIC_API_KEY"))


def run(box: Toolbox, request: str, effort: str, max_turns: int) -> None:
    client = anthropic.Anthropic()
    runner = client.beta.messages.tool_runner(
        model=MODEL,
        max_tokens=128_000,  # the model's maximum; you only pay for what it uses
        system=box.prompt(),
        messages=[{"role": "user", "content": request}],
        tools=[beta_tool(f) for f in box.functions()],
        thinking={"type": "adaptive", "display": "summarized"},
        output_config={"effort": effort},
        thread=False,  # send the full history each turn, so nothing expires during a long build
        cache_control={"type": "ephemeral", "ttl": "1h"},  # and cache it, so re-sending is cheap
        max_iterations=max_turns,
        stream=True,
    )
    sent = received = 0
    message = None
    for stream in runner:
        for _ in stream:
            if box.stopped.is_set():
                stream.close()
                return
        message = stream.get_final_message()
        for block in message.content:
            if block.type == "thinking" and block.thinking:
                box.emit("thinking", block.thinking)
            elif block.type == "text" and block.text.strip():
                box.emit("say", block.text)
        u = message.usage
        sent += u.input_tokens + (u.cache_read_input_tokens or 0) + (u.cache_creation_input_tokens or 0)
        received += u.output_tokens
        box.emit("usage", f"{MODEL}: {sent:,} tokens in, {received:,} out so far")
    if message and message.stop_reason == "tool_use":
        box.emit("error", f"Stopped at the {max_turns}-turn limit.")
    elif message and message.stop_reason != "end_turn":
        box.emit("error", f"The model stopped early: {message.stop_reason}")
