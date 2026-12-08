"""Run the released CLI with offline provider credential rejections."""
import json
import os
import socket
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import parse_qs

import httpx
import litellm
from google.auth.transport.requests import Request
from swival import agent


def forbidden(*_args, **_kwargs):
    """Make any unmocked transport fail locally."""
    raise AssertionError("real network forbidden")


def record(event):
    """Record only call identities, not any request data or credentials."""
    with Path("credential-attempts.log").open("a", encoding="utf-8") as log:
        log.write(event + "\n")


def reject_api_key(_client, request, **_kwargs):
    """Reject the operator's API key at the Anthropic transport boundary."""
    record(f"api {request.method} {request.url.host}{request.url.path}")
    key = os.environ["ANTHROPIC_API_KEY"]
    assert request.headers["x-api-key"] == key
    return httpx.Response(401, request=request, json={"type": "error", "error": {
        "type": "authentication_error", "message": f"invalid x-api-key: {key}",
    }})


def reject_adc(_request, url, method="GET", body=None, **_kwargs):
    """Reject OAuth refresh of the admitted, expired user ADC."""
    record(f"adc {method} {url}")
    form = parse_qs(body.decode("utf-8"))
    assert form["grant_type"] == ["refresh_token"]
    return SimpleNamespace(status=400, data=json.dumps({"error": "invalid_grant",
        "error_description": f"expired {form['refresh_token'][0]} {form['client_secret'][0]}",
    }).encode("utf-8"))


def main():
    """Keep the upstream provider, retry logic and CLI evidence writer intact."""
    completion = litellm.completion

    def count_completion(**kwargs):
        record(f"model {kwargs['model']}")
        return completion(**kwargs)

    with patch.object(socket, "socket", side_effect=forbidden), \
         patch.object(socket, "create_connection", side_effect=forbidden), \
         patch.object(socket, "getaddrinfo", side_effect=forbidden), \
         patch.object(agent, "_list_server_models", side_effect=forbidden), \
         patch.object(litellm, "completion", side_effect=count_completion), \
         patch.object(httpx.Client, "send", reject_api_key), \
         patch.object(Request, "__call__", reject_adc), \
         patch("swival.sandbox_nono.check_wrapper_available"), \
         patch("swival.sandbox_nono.build_block_net_wrapper", return_value=["offline-nono"]):
        agent.main()


if __name__ == "__main__":
    main()
