#!/usr/bin/env python3
"""Fake OMP ACP server validating model/thinking config before prompting."""

import json
import os
import sys
from pathlib import Path


def send(value):
    print(json.dumps(value), flush=True)


EXPECTED_MODEL = os.environ.get("FAKE_OMP_EXPECT_MODEL", "sparky/qwen")
EXPECTED_THINKING = os.environ.get("FAKE_OMP_EXPECT_THINKING", "off")
EXPECTED_THINKINGS = os.environ.get(
    "FAKE_OMP_EXPECT_THINKING_SEQUENCE", EXPECTED_THINKING
).split(",")
EXPECTED_AGENT_NAME = os.environ.get("FAKE_OMP_EXPECT_AGENT_NAME")
EXPECTED_AGENT_INSTRUCTIONS = os.environ.get("FAKE_OMP_EXPECT_AGENT_INSTRUCTIONS")
EXPECTED_AUTO_APPROVE = os.environ.get("FAKE_OMP_EXPECT_AUTO_APPROVE") == "1"
EXPECTED_IMPORTED_COMMAND = os.environ.get("FAKE_OMP_EXPECT_IMPORTED_COMMAND")


def config_options(model, thinking):
    return [
        {
            "id": "model",
            "category": "model",
            "type": "select",
            "currentValue": model,
            "options": [
                {"value": "default/model", "name": "Default Model"},
                {"value": "sparky/qwen", "name": "Sparky Qwen"},
                {"value": "sparky/deepseek", "name": "Sparky DeepSeek"},
            ],
        },
        {
            "id": "thinking",
            "category": "thought_level",
            "type": "select",
            "currentValue": thinking,
            "options": [
                {"value": "off", "name": "Off"},
                {"value": "low", "name": "Low"},
                {"value": "high", "name": "High"},
            ],
        },
    ]


arguments = sys.argv[1:]
if not arguments or arguments.pop() != "acp":
    raise SystemExit(f"unexpected OMP arguments: {sys.argv[1:]}")
system_prompt = None
auto_approve = False
while arguments:
    option = arguments.pop(0)
    if option == "--append-system-prompt" and arguments:
        system_prompt = arguments.pop(0)
    elif option == "--auto-approve":
        auto_approve = True
    else:
        raise SystemExit(f"unexpected OMP argument: {option}")
if auto_approve != EXPECTED_AUTO_APPROVE:
    raise SystemExit(
        f"expected auto-approve={EXPECTED_AUTO_APPROVE}, received auto-approve={auto_approve}"
    )
if EXPECTED_AGENT_NAME and (system_prompt is None or EXPECTED_AGENT_NAME not in system_prompt):
    raise SystemExit("expected Agent name was missing from the privileged system prompt")
if EXPECTED_AGENT_INSTRUCTIONS and (
    system_prompt is None or EXPECTED_AGENT_INSTRUCTIONS not in system_prompt
):
    raise SystemExit("expected Agent instructions were missing from the privileged system prompt")

model = "default/model"
thinking = "low"
prompt_index = 0
for line in sys.stdin:
    message = json.loads(line)
    method = message.get("method")
    request_id = message.get("id")
    params = message.get("params", {})

    if method == "initialize":
        send(
            {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": {
                    "protocolVersion": 1,
                    "agentCapabilities": {
                        "loadSession": True,
                        "mcpCapabilities": {"http": True},
                    },
                },
            }
        )
    elif method == "session/new":
        if any(server.get("name") == "maxx_agents" for server in params.get("mcpServers", [])):
            send(
                {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "error": {"code": -32602, "message": "delegated Agent received maxx_agents"},
                }
            )
            continue
        send(
            {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": {
                    "sessionId": "fake-omp-session-1",
                    "configOptions": config_options(model, thinking),
                },
            }
        )
    elif method == "session/load":
        session_path = params.get("sessionId", "")
        if EXPECTED_IMPORTED_COMMAND:
            if not os.path.isfile(session_path):
                matches = list(Path(os.environ["HOME"]).rglob(f"*{session_path}.jsonl"))
                if len(matches) != 1:
                    raise SystemExit("could not resolve native imported session ID")
                session_path = str(matches[0])
            with open(session_path, "r", encoding="utf-8") as imported:
                records = [json.loads(line) for line in imported if line.strip()]
            encoded = json.dumps(records)
            if EXPECTED_IMPORTED_COMMAND not in encoded:
                raise SystemExit("native imported session omitted the completed command")
            if '"role": "toolResult"' not in encoded:
                raise SystemExit("native imported session omitted the tool result")
            if "LIVE PROMPT" in encoded:
                raise SystemExit("live prompt was incorrectly written into imported history")
        send(
            {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": {
                    "sessionId": session_path,
                    "configOptions": config_options(model, thinking),
                },
            }
        )
    elif method == "session/set_config_option":
        config_id = params.get("configId")
        value = params.get("value")
        if config_id == "model" and value == EXPECTED_MODEL:
            model = value
        elif (
            config_id == "thinking"
            and value == EXPECTED_THINKINGS[min(prompt_index, len(EXPECTED_THINKINGS) - 1)]
            and model == EXPECTED_MODEL
        ):
            thinking = value
        else:
            send(
                {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "error": {"code": -32602, "message": "unexpected OMP config update"},
                }
            )
            continue
        send(
            {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": {"configOptions": config_options(model, thinking)},
            }
        )
    elif method == "session/prompt":
        expected_thinking = EXPECTED_THINKINGS[min(prompt_index, len(EXPECTED_THINKINGS) - 1)]
        if model != EXPECTED_MODEL or thinking != expected_thinking:
            send(
                {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "error": {"code": -32602, "message": "prompt arrived before OMP config"},
                }
            )
            continue
        prompt_index += 1
        send(
            {
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "fake-omp-session-1",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": "OMP configured"},
                    },
                },
            }
        )
        send(
            {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": {"stopReason": "end_turn"},
            }
        )
    elif method == "session/cancel":
        continue
    else:
        send(
            {
                "jsonrpc": "2.0",
                "id": request_id,
                "error": {"code": -32601, "message": f"unsupported method {method}"},
            }
        )
