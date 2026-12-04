"""Bounded configuration/scope preflight and the native CLI launcher.

``--preflight`` never constructs a provider or Session: Swival owns configuration
precedence and provider/auth integration, and only frozen, nonsecret routing
metadata leaves this process. ``--launch CLI ARGS...`` runs the pinned Swival
CLI in this interpreter with the Phase 4.5 adjudication evidence hook installed.
"""
# pylint: disable=import-outside-toplevel
import argparse
import contextlib
import functools
import importlib.abc
import importlib.metadata
import io
import json
import math
import os
from pathlib import Path
import re
import runpy
import sys
import threading
import tomllib

os.environ["LITELLM_MODE"] = "PRODUCTION"  # Public upstream dotenv opt-out, before imports.


class NativeAuditError(Exception):
    """A value-free, structured native availability diagnostic."""

    def __init__(self, reason, field=None):
        super().__init__(reason)
        self.reason = reason
        self.field = field

    def response(self):
        """Never expose upstream exceptions or configuration values."""
        result = {"ok": False, "reason": self.reason}
        if self.field is not None:
            result["field"] = self.field
        return result


RUNTIME_VERSIONS = {"swival": "1.9.8", "litellm": "1.111.1"}
CHATGPT_ENDPOINT = "https://chatgpt.com/backend-api/codex"
ADJUDICATION_ERROR_SENTINEL = "PI_SWIVAL_ADJUDICATION_ERROR"
ADJUDICATION_ERROR_METRIC = "pi_swival_adjudication_errors"
OVERRIDE_KEYS = {
    "provider": "provider", "model": "model",
    "reasoningEffort": "reasoning_effort", "temperature": "temperature",
    "topP": "top_p", "seed": "seed", "maxOutputTokens": "max_output_tokens",
    "maxTurns": "max_turns", "providerTimeout": "provider_timeout",
    "encryptSecrets": "encrypt_secrets",
}
ROUTING_KEYS = {
    *{v for v in OVERRIDE_KEYS.values() if v != "encrypt_secrets"},
    "base_url", "api_key", "user_agent", "extra_body", "aws_profile",
    "project", "location", "max_context_tokens", "retries", "prompt_cache",
    "sanitize_thinking", "show_thinking", "decision_model", "decision_base_url",
    "decision_api_key", "model_routing", "routing_profiles",
}
OPTION_KEYS = ("max_output_tokens", "max_turns", "provider_timeout", "retries",
               "temperature", "top_p", "seed", "max_context_tokens")
AMBIENT_ENDPOINTS = {
    "CHATGPT_API_BASE", "OPENAI_CHATGPT_API_BASE", "OPENAI_API_BASE",
    "OPENAI_BASE_URL", "LITELLM_API_BASE",
}


def _unpropagated_policy(key, value):
    if key.startswith("encrypt_secrets") and value is not False:
        return "encrypt_secrets"
    if (key == "web_search" and value is not False) or (key == "web_search_providers" and value):
        return "web_search"
    if key in {"llm_filter", "secret_shield", "extra_body", "user_agent"}:
        return key if value not in (None, False, "", {}) else None
    if (key == "prompt_cache" and value is False) or (key == "retries" and value != 5):
        return key
    if key in {"sanitize_thinking", "show_thinking", "sandbox_strict_read", "sandbox_session",
               "lifecycle_fail_closed", "reasoning_effort_all_phases", "retries_all_phases"}:
        return key if value else None
    return None


def _requirements(raw):
    """Reject concrete requirements omitted by native or auxiliary phases."""
    for key, value in raw.items():
        field = _unpropagated_policy(key, value)
        if field:
            raise NativeAuditError("POLICY_NOT_PROPAGATED", field)
        if key == "decision_api_key" and value is not None:
            raise NativeAuditError("CREDENTIAL_INTERFACE_UNSUPPORTED", "api_key")
        if key in {"model_routing", "routing_profiles", "decision_model", "decision_base_url"} and value:
            raise NativeAuditError("ROUTE_SELECTOR_UNSUPPORTED")
        if (key in {"nono_profile", "nono_rollback", "nono_block_net", "nono_allow_domain",
                    "nono_network_profile", "nono_credential", "nono_audit_integrity"}
                and value) or (
                (key, value) in [("network", "none"), ("files", "none"), ("sandbox", "nono")]):
            raise NativeAuditError("POLICY_NOT_PROPAGATED", key)
        if isinstance(value, dict):
            _requirements(value)


def _scan_config(filename, *, project=False, allow_encrypt_secrets_override=False):
    """Bounded metadata/TOML scan before released loading; no auth-store reads."""
    from swival import config as config_module
    if not filename.exists():
        return {}
    if filename.is_symlink() or not filename.is_file() or filename.stat().st_size > 128 * 1024:
        raise NativeAuditError("CONFIG_INVALID")
    try:
        raw = tomllib.loads(filename.read_text(encoding="utf-8"))
    except Exception as exc:
        raise NativeAuditError("CONFIG_INVALID") from exc
    # Upstream still validates every profile's schema; selected policy is checked later.
    _requirements({key: value for key, value in raw.items()
                   if key != "profiles" and not (
                       not project and allow_encrypt_secrets_override
                       and key == "encrypt_secrets" and value is True)})
    known = set(config_module.CONFIG_KEYS) | {
        "profiles", "active_profile", "audit", "mcp_servers", "a2a_servers", "serve_skills",
    }
    if set(raw) - known:
        raise NativeAuditError("CONFIG_INVALID")
    if project and set(raw) & (ROUTING_KEYS | {"profiles", "active_profile"}):
        raise NativeAuditError("PROJECT_ROUTING_UNSUPPORTED")
    return raw


def _identifier(value, limit=160):
    return (isinstance(value, str) and 0 < len(value) <= limit
            and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_./:-]*", value)
            and not re.search(r"[A-Za-z0-9]{40,}|(?:^|/)\.\.?(?:/|$)", value))


def _parse_route(parser, values):
    """Use released CLI choices for both explicit and configuration-fed fields."""
    argv = []
    for key, value in values.items():
        if value is not None:
            if key == "encrypt_secrets":
                if not isinstance(value, bool):
                    raise NativeAuditError("CONFIG_INVALID")
                argv.append("--encrypt-secrets" if value else "--no-encrypt-secrets")
                continue
            if not isinstance(value, (str, int, float)) or isinstance(value, bool):
                raise NativeAuditError("CONFIG_INVALID")
            argv.append("--" + key.replace("_", "-") + "=" + str(value))
    try:
        return parser.parse_args(argv)
    except SystemExit as exc:
        raise NativeAuditError("CONFIG_INVALID") from exc


def resolve_native_config(request):
    """Select through released precedence, then admit concrete native capabilities."""
    routing = request.get("routing", {})
    if not isinstance(routing, dict) or set(routing) - (set(OVERRIDE_KEYS) | {"profile"}):
        raise NativeAuditError("CONFIG_INVALID")
    if (sys.version_info < (3, 13) or any(importlib.metadata.version(name) != version
                                       for name, version in RUNTIME_VERSIONS.items())):
        raise NativeAuditError("RUNTIME_UNSUPPORTED")
    if ("USE_LITELLM_PROXY" in os.environ or any(name.lower() in {
            "http_proxy", "https_proxy", "all_proxy"} for name in os.environ)):
        raise NativeAuditError("TRANSPORT_REQUIREMENT_UNSUPPORTED")
    for name, field in {"SWIVAL_ENCRYPT_KEY": "encrypt_secrets", "SWIVAL_LLM_FILTER": "llm_filter",
                        "SWIVAL_SECRET_SHIELD": "secret_shield"}.items():
        if name in os.environ:
            raise NativeAuditError("POLICY_NOT_PROPAGATED", field)
    if AMBIENT_ENDPOINTS & os.environ.keys():
        raise NativeAuditError("ENDPOINT_REQUIREMENT_UNSUPPORTED")
    from swival import config as config_module
    from swival.agent import build_parser
    raw = _scan_config(
        config_module.global_config_dir() / "config.toml",
        allow_encrypt_secrets_override=routing.get("encryptSecrets") is False,
    )
    source = Path(request["source"]).resolve()
    _scan_config(source / "swival.toml", project=True)
    profile = routing.get("profile", raw.get("active_profile"))
    if profile is not None or "profile" in routing:
        if not _identifier(profile, 80):
            raise NativeAuditError("PROFILE_UNAVAILABLE")
        profiles = raw.get("profiles", {})
        if (not isinstance(profiles, dict) or not isinstance(profiles.get(profile), dict)
                or not profiles[profile].get("provider")):
            raise NativeAuditError("PROFILE_UNAVAILABLE")
    try:
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            parser = build_parser()
            args = _parse_route(parser, {
                OVERRIDE_KEYS.get(key, key): value for key, value in routing.items()})
            config = config_module.load_config(source)
            profile = config_module.resolve_profile_config(args, config)
            effective = {**config, **{OVERRIDE_KEYS[key]: value for key, value in routing.items()
                                      if key in OVERRIDE_KEYS}}
            if not effective.get("provider") or not effective.get("model"):
                raise NativeAuditError("ROUTE_INCOMPLETE")
            config_module.apply_config_to_args(args, config)
            _parse_route(parser, {
                key: getattr(args, key)
                for key in (*OPTION_KEYS, "provider", "model", "base_url", "reasoning_effort")
            })
    except NativeAuditError:
        raise
    except Exception as exc:
        raise NativeAuditError("CONFIG_INVALID") from exc
    if args.provider != "chatgpt":
        raise NativeAuditError("PROVIDER_UNSUPPORTED")
    _requirements(effective)
    return _admit_chatgpt_route(args, profile, routing)


def _admit_chatgpt_route(args, profile, routing):
    """Freeze the ChatGPT route without opening its auth store or constructing a provider."""
    provider, model, endpoint = args.provider, args.model, args.base_url
    if not _identifier(model):
        raise NativeAuditError("CONFIG_INVALID")
    if args.api_key is not None or getattr(args, "decision_api_key", None) is not None:
        raise NativeAuditError("CREDENTIAL_INTERFACE_UNSUPPORTED", "api_key")
    if any(getattr(args, key, None) for key in ("aws_profile", "gcp_project", "location")):
        raise NativeAuditError("CREDENTIAL_INTERFACE_UNSUPPORTED")
    if model.rsplit("/", 1)[-1].split(":", 1)[0] in {"auto", "random", "free"}:
        raise NativeAuditError("ROUTE_SELECTOR_UNSUPPORTED")
    if endpoint not in (None, CHATGPT_ENDPOINT):
        raise NativeAuditError("ENDPOINT_REQUIREMENT_UNSUPPORTED")
    options = {key: getattr(args, key) for key in OPTION_KEYS}
    if any(isinstance(value, (int, float)) and not math.isfinite(value)
           for value in options.values()):
        raise NativeAuditError("CONFIG_INVALID")
    import litellm
    install_native_route_guards()
    if len(set(litellm.models_by_provider.get(provider, []))) == 1:
        raise NativeAuditError("MODEL_REPLACEMENT_UNCONTROLLABLE")
    return {
        "version": 2, "runtime": RUNTIME_VERSIONS, "provider": provider, "model": model,
        "reasoningEffort": args.reasoning_effort, "options": options, "profile": profile,
        "endpoint": endpoint, "reportIdentity": {"provider": provider, "model": model},
        "selection": {"profileSource": "explicit" if "profile" in routing else
            "active" if profile else None, "explicitFields": sorted(routing)},
    }


_ADJUDICATION_LOCK = threading.Lock()


def _emit_adjudication_sentinel():
    try:
        sys.stderr.write(f"\n{ADJUDICATION_ERROR_SENTINEL}\n")
        sys.stderr.flush()
    except Exception:  # pylint: disable=broad-exception-caught
        pass


def _record_adjudication_error(state):
    """Persist one Phase 4.5 evidence failure in state metrics and on stderr, value-free."""
    metrics = getattr(state, "metrics", None)
    with _ADJUDICATION_LOCK:
        if isinstance(metrics, dict):
            metrics[ADJUDICATION_ERROR_METRIC] = metrics.get(ADJUDICATION_ERROR_METRIC, 0) + 1
    _emit_adjudication_sentinel()


def _hook_adjudicate_one(module):
    """Wrap swival.audit._adjudicate_one so silent error outcomes become evidence.

    Released Phase 4.5 keeps a finding when evidence gathering fails
    (``decision == "error"``) or when a batch worker raises, without any
    terminal marker. Both are recorded; the missing private target itself is
    reported as an error so inspection fails closed.
    """
    original = getattr(module, "_adjudicate_one", None)
    if getattr(original, "_pi_swival_adjudication_hook", False):
        return
    if not callable(original):
        _emit_adjudication_sentinel()
        return

    @functools.wraps(original)
    def hooked(item, state, *args, **kwargs):
        try:
            result = original(item, state, *args, **kwargs)
        except Exception:
            _record_adjudication_error(state)
            raise
        if result is None or getattr(result, "decision", None) == "error":
            _record_adjudication_error(state)
        return result

    hooked._pi_swival_adjudication_hook = True  # pylint: disable=protected-access
    module._adjudicate_one = hooked  # pylint: disable=protected-access


class _HookedLoader(importlib.abc.Loader):
    """Execute the released module through its own loader, then install the hook."""

    def __init__(self, loader):
        self._loader = loader

    def create_module(self, spec):
        return self._loader.create_module(spec)

    def exec_module(self, module):
        self._loader.exec_module(module)
        _hook_adjudicate_one(module)

    def __getattr__(self, name):
        return getattr(self._loader, name)


class _AdjudicationHookFinder(importlib.abc.MetaPathFinder):
    """Lazy post-import hook: nothing from Swival is imported until the CLI does."""

    def find_spec(self, fullname, path, target=None):
        if fullname != "swival.audit":
            return None
        for finder in sys.meta_path:
            if finder is self or not hasattr(finder, "find_spec"):
                continue
            spec = finder.find_spec(fullname, path, target)
            if spec is not None and spec.loader is not None:
                spec.loader = _HookedLoader(spec.loader)
                return spec
        return None


def install_adjudication_hook():
    """Idempotently hook swival.audit, whether it is already imported or loads later."""
    loaded = sys.modules.get("swival.audit")
    if loaded is not None:
        _hook_adjudicate_one(loaded)
    if not any(isinstance(finder, _AdjudicationHookFinder) for finder in sys.meta_path):
        sys.meta_path.insert(0, _AdjudicationHookFinder())


def install_native_route_guards():
    """Keep native retries on the frozen model and effort in the audited runtime."""
    from swival import agent
    if not all(callable(getattr(agent, name, None)) for name in (
            "_list_server_models", "_ease_rejected_request")):
        raise NativeAuditError("MODEL_REPLACEMENT_UNCONTROLLABLE")
    agent._list_server_models = lambda *_args, **_kwargs: []  # pylint: disable=protected-access
    agent._ease_rejected_request = lambda _kwargs: ""  # pylint: disable=protected-access


def launch(cli, cli_args):
    """Run the pinned CLI in-process exactly as direct execution would, hook installed."""
    install_native_route_guards()
    install_adjudication_hook()
    sys.argv = [cli, *cli_args]
    sys.path[0] = os.path.dirname(cli)
    runpy.run_path(cli, run_name="__main__")
    return 0


def native_scope(request):
    """Use released scope matching only on the owned inert committed snapshot."""
    from swival.audit import _resolve_scope  # pylint: disable=protected-access
    paths = request.get("audit", {}).get("paths", [])
    if not isinstance(paths, list) or len(paths) > 64:
        raise NativeAuditError("CONFIG_INVALID")
    for token in paths:
        if (not isinstance(token, str) or not re.fullmatch(r"[\w.*?\[\]/-]+", token)
                or token.startswith(("/", "-")) or any(p in (".", "..") for p in token.split("/"))):
            raise NativeAuditError("CONFIG_INVALID")
    return _resolve_scope(request["snapshot"], paths).to_dict()


def main():
    """Launch the pinned CLI, or read a capped adapter request and print only nonsecret metadata."""
    if sys.argv[1:2] == ["--launch"] and len(sys.argv) >= 3:
        return launch(sys.argv[2], sys.argv[3:])
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--preflight", action="store_true", required=True)
    parser.parse_args()
    try:
        raw = sys.stdin.buffer.read(64 * 1024 + 1)
        if len(raw) > 64 * 1024:
            raise NativeAuditError("CONFIG_INVALID")
        request = json.loads(raw)
        result = resolve_native_config(request)
        if request.get("snapshot"):
            result["scope"] = native_scope(request)
        output = json.dumps(result)
        if len(output.encode()) > 64 * 1024:
            raise NativeAuditError("CONFIG_INVALID")
        print(output)
    except NativeAuditError as exc:
        print(json.dumps(exc.response()))
        return 1
    except Exception:  # pylint: disable=broad-exception-caught
        # Third-party errors must not disclose configuration or credential values.
        print(json.dumps({"ok": False, "reason": "CONFIG_INVALID"}))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
