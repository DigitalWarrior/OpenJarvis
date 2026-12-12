"""Regression tests for the desktop's native Ollama agent streaming bridge."""

import asyncio
import json
from unittest.mock import MagicMock

import pytest

from openjarvis.agents.orchestrator import OrchestratorAgent
from openjarvis.core.types import ToolResult
from openjarvis.engine._stubs import StreamChunk
from openjarvis.server.models import ChatCompletionRequest
from openjarvis.server.routes import _handle_agent_stream, _VisibleStream
from openjarvis.tools._stubs import BaseTool, ToolSpec


class EchoTool(BaseTool):
    tool_id = "echo_test"

    def __init__(self):
        self.calls = []

    @property
    def spec(self):
        return ToolSpec(
            name=self.tool_id,
            description="Return the test text.",
            parameters={
                "type": "object",
                "properties": {"text": {"type": "string"}},
                "required": ["text"],
            },
        )

    def execute(self, **params):
        self.calls.append(params["text"])
        return ToolResult(tool_name=self.tool_id, content=params["text"], success=True)


def make_agent(stream, tool, **kwargs):
    engine = MagicMock()
    engine.engine_id = "ollama"
    engine.stream_full = stream
    agent = OrchestratorAgent(
        engine, "qwen3.5:9b", tools=[tool], temperature=0.7,
        max_tokens=128, max_turns=3, system_prompt="Test prompt.", **kwargs,
    )
    return agent, engine


def request():
    return ChatCompletionRequest(
        model="qwen3.5:9b",
        messages=[{"role": "user", "content": "Test streaming."}],
        stream=True,
    )


def delta(line):
    if not line.startswith("data: ") or "[DONE]" in line:
        return ""
    return json.loads(line[6:])["choices"][0]["delta"].get("content") or ""


@pytest.mark.asyncio
async def test_first_token_arrives_before_model_finishes():
    gate = asyncio.Event()

    async def stream(*args, **kwargs):
        assert kwargs["think"] is False
        assert kwargs["tools"]
        yield StreamChunk(content="First sentence.")
        await gate.wait()
        yield StreamChunk(content=" Second sentence.")
        yield StreamChunk(finish_reason="stop", usage={"completion_tokens": 6})

    agent, engine = make_agent(stream, EchoTool())
    response = await _handle_agent_stream(agent, "qwen3.5:9b", request())
    iterator = response.body_iterator
    try:
        await anext(iterator)  # role chunk
        first = await asyncio.wait_for(anext(iterator), timeout=5)
        assert delta(first) == "First sentence."
        gate.set()
        remaining = [delta(line) async for line in iterator]
        assert "".join(remaining) == " Second sentence."
        engine.generate.assert_not_called()
    finally:
        gate.set()
        await iterator.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("allowed", [True, False])
async def test_native_stream_preserves_tool_governance(allowed):
    turns = 0
    tool = EchoTool()

    async def stream(messages, **kwargs):
        nonlocal turns
        turns += 1
        if turns == 1:
            yield StreamChunk(tool_calls=[{
                "index": 0, "id": "call_0", "type": "function",
                "function": {"name": tool.tool_id, "arguments": '{"text":"fixture"}'},
            }])
            yield StreamChunk(finish_reason="tool_calls")
        else:
            assert messages[-1].role.value == "tool"
            if allowed:
                assert messages[-1].text == "fixture"
            else:
                assert "not approved" in messages[-1].text
            yield StreamChunk(content="Tool handling complete.")
            yield StreamChunk(finish_reason="stop")

    agent, engine = make_agent(
        stream, tool, before_tool_call=lambda name, args: allowed,
    )
    response = await _handle_agent_stream(agent, "qwen3.5:9b", request())
    lines = [line async for line in response.body_iterator]
    assert "".join(delta(line) for line in lines) == "Tool handling complete."
    assert tool.calls == (["fixture"] if allowed else [])
    assert turns == 2
    engine.generate.assert_not_called()


def test_reasoning_tags_split_across_chunks():
    visible = _VisibleStream()
    assert visible.feed("<thi") == ""
    assert visible.feed("nk>hidden. </thi") == ""
    assert visible.feed("nk>Ready, sir.") == "Ready, sir."
