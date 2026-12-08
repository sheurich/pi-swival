"""Bounded configuration/scope preflight and the native CLI launcher.

``--preflight`` never constructs a provider or Session: Swival owns configuration
precedence and provider/auth integration, and only frozen, nonsecret routing
metadata leaves this process. ``--launch CLI ARGS...`` runs the pinned Swival
CLI in this interpreter with the Phase 4.5 adjudication evidence hook installed.
"""
# pylint: disable=import-outside-toplevel
import argparse
import contextlib
from contextvars import ContextVar
import functools
from hashlib import sha256
import importlib.abc
import importlib.metadata
import io
import json
import math
import os
from pathlib import Path
import re
import runpy
import stat
import sys
import threading
import tomllib
from urllib.parse import urlsplit
from urllib import request as urlrequest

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
    if args.provider == "command":
        raise NativeAuditError("PROVIDER_UNSUPPORTED")
    _requirements(effective)
    return _admit_route(args, profile, routing)


def _admit_route(args, profile, routing):
    """Freeze public CLI inputs without loading credentials or resolving a provider."""
    provider = "geap" if args.provider == "vertexai" else args.provider
    model, endpoint = args.model, args.base_url
    model_name, version_sep, version = model.partition("@")
    if (not _identifier(model_name) or len(model) > 160 or
            (version_sep and (provider != "geap" or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,31}", version)))):
        raise NativeAuditError("CONFIG_INVALID")
    if provider == "huggingface":
        # LiteLLM also accepts a custom endpoint in the model field. Admit router IDs only.
        bare = model.removeprefix("huggingface/")
        if not re.fullmatch(r"(?:[A-Za-z0-9_][A-Za-z0-9_.-]*/){1,2}[A-Za-z0-9_][A-Za-z0-9_.-]*"
                            r"(?::[A-Za-z0-9_][A-Za-z0-9_.-]*)?", bare):
            raise NativeAuditError("CONFIG_INVALID")
    if args.api_key is not None or getattr(args, "decision_api_key", None) is not None:
        raise NativeAuditError("CREDENTIAL_INTERFACE_UNSUPPORTED", "api_key")
    if args.aws_profile is not None or (provider != "geap" and (args.gcp_project or args.location)):
        raise NativeAuditError("CREDENTIAL_INTERFACE_UNSUPPORTED")
    if model_name.rsplit("/", 1)[-1].split(":", 1)[0] in {"auto", "random", "free"}:
        raise NativeAuditError("ROUTE_SELECTOR_UNSUPPORTED")
    if endpoint is not None:
        if provider == "anthropic":
            from swival.model_catalog import anthropic_base
            endpoint = anthropic_base(endpoint)
        _check_provider_endpoint(provider, endpoint)
    if provider == "bedrock":
        regions = [endpoint] if endpoint is not None else [value for key in
            ("AWS_REGION_NAME", "AWS_REGION", "AWS_DEFAULT_REGION") if (value := os.environ.get(key))]
        if any(not re.fullmatch(r"[a-z]{2}(?:-[a-z]+){1,6}-[0-9]{1,3}", region)
               for region in regions):
            raise NativeAuditError("ENDPOINT_REQUIREMENT_UNSUPPORTED")
    if provider == "generic" and not endpoint:
        raise NativeAuditError("ENDPOINT_REQUIREMENT_UNSUPPORTED")
    cloud = {}
    if provider == "geap":
        project = args.gcp_project or os.environ.get("GOOGLE_CLOUD_PROJECT")
        if (not project or not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,127}", project)
                or not args.location or not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", args.location)
                or "/" in model):
            raise NativeAuditError("CONFIG_INVALID")
        cloud = {"project": project, "location": args.location}
    options = {key: getattr(args, key) for key in OPTION_KEYS}
    if any(isinstance(value, (int, float)) and not math.isfinite(value)
           for value in options.values()):
        raise NativeAuditError("CONFIG_INVALID")
    install_native_route_guards()
    # The released CLI reports args.provider, not Google's generic transport adapter.
    report_model = model.removeprefix("anthropic/") if provider == "anthropic" else model
    return {
        "version": 2, "runtime": RUNTIME_VERSIONS, "provider": provider, "model": model,
        "reasoningEffort": args.reasoning_effort, "options": options, "profile": profile,
        "endpoint": endpoint, "reportIdentity": {"provider": provider, "model": report_model},
        "selection": {"profileSource": "explicit" if "profile" in routing else
            "active" if profile else None, "explicitFields": sorted(routing)},
        **cloud,
    }


def _check_provider_endpoint(provider, endpoint):
    from swival.model_catalog import ANTHROPIC_API_BASE, OPENROUTER_API_BASE

    if provider == "bedrock":  # Validate the region alongside the environment selectors.
        return
    official = {"chatgpt": CHATGPT_ENDPOINT, "anthropic": ANTHROPIC_API_BASE,
                "openrouter": OPENROUTER_API_BASE,
                "google": "https://generativelanguage.googleapis.com/v1beta/openai"}
    if provider in official:
        if endpoint != official[provider]:
            raise NativeAuditError("ENDPOINT_REQUIREMENT_UNSUPPORTED")
        return
    if provider not in {"lmstudio", "llamacpp", "applefm", "generic"}:
        raise NativeAuditError("ENDPOINT_REQUIREMENT_UNSUPPORTED")
    if (len(endpoint) > 512 or re.search(r"[A-Za-z0-9]{40,}", endpoint)
            or not re.fullmatch(r"https?://[A-Za-z0-9.:[\]-]+(?:/[A-Za-z0-9_./-]*)?", endpoint)):
        raise NativeAuditError("ENDPOINT_REQUIREMENT_UNSUPPORTED")
    try:
        url = urlsplit(endpoint)
        if not url.hostname or url.port == 0 or (
                url.scheme == "http" and url.hostname not in {"localhost", "127.0.0.1", "::1"}):
            raise ValueError()
    except ValueError as exc:
        raise NativeAuditError("ENDPOINT_REQUIREMENT_UNSUPPORTED") from exc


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


class _NoRedirect(urlrequest.HTTPRedirectHandler):
    def redirect_request(self, _req, _fp, _code, _msg, _headers, _newurl):
        return None


def _lmstudio_loaded_context(base_url, selected):
    """Read the pinned native catalog and use only the selected model's loaded contexts."""
    limit = 1024 * 1024
    opener = urlrequest.build_opener(urlrequest.ProxyHandler({}), _NoRedirect())
    try:
        with opener.open(f"{base_url.rstrip('/')}/api/v1/models", timeout=10) as response:
            payload = response.read(limit + 1)
        if len(payload) > limit:
            return None
        data = json.loads(payload)
    except (OSError, ValueError, RecursionError):
        return None
    if not isinstance(data, dict):
        return None
    entries = data.get("data") or data.get("models")
    if not isinstance(entries, list):
        return None
    by_catalog, by_instance = [], []
    for entry in entries:
        if not isinstance(entry, dict) or entry.get("type") != "llm":
            continue
        instances = entry.get("loaded_instances")
        if selected in (entry.get("key"), entry.get("id")):
            if not isinstance(instances, list):
                return None
            by_catalog.extend(instances)
        if isinstance(instances, list):
            by_instance.extend(instance for instance in instances
                               if isinstance(instance, dict) and instance.get("id") == selected)
    contexts = []
    for instance in by_instance or by_catalog:
        config = instance.get("config") if isinstance(instance, dict) else None
        size = config.get("context_length") if isinstance(config, dict) else None
        if type(size) is not int or size < 1:
            return None
        contexts.append(size)
    return min(contexts, default=None)


def install_native_route_guards():
    """Keep native retries on the frozen model and effort in the audited runtime."""
    from swival import agent
    if not all(callable(getattr(agent, name, None)) for name in (
            "_list_server_models", "_ease_rejected_request", "configure_context", "resolve_provider", "discover_model")):
        raise NativeAuditError("MODEL_REPLACEMENT_UNCONTROLLABLE")
    agent._list_server_models = lambda *_args, **_kwargs: []  # pylint: disable=protected-access
    agent._ease_rejected_request = lambda _kwargs: ""  # pylint: disable=protected-access

    def require_loaded_context(_base_url, _model, requested_context, current_context, _verbose):
        # Native audit must not reload a model on the operator's LM Studio server.
        if current_context is None:
            raise agent.AgentError("Load the selected LM Studio model before starting a native audit.")
        if type(current_context) is not int or current_context < requested_context:
            raise agent.AgentError("Load the requested LM Studio context before starting a native audit.")

    agent.configure_context = require_loaded_context
    resolve, discover = agent.resolve_provider, agent.discover_model
    if getattr(resolve, "_pi_native_lmstudio", False) is True:
        return
    selected_model = ContextVar("native_lmstudio_model", default=None)

    @functools.wraps(discover)
    def discover_selected(base_url, verbose):
        selected = selected_model.get()
        if selected is None:
            return discover(base_url, verbose)
        context = _lmstudio_loaded_context(base_url, selected)
        return (selected, context) if context is not None else (None, None)

    @functools.wraps(resolve)
    def resolve_selected(provider, model, *args, **kwargs):
        if provider != "lmstudio":
            return resolve(provider, model, *args, **kwargs)
        token = selected_model.set(model)
        try:
            resolved = resolve(provider, model, *args, **kwargs)
            if not model or resolved[3] is None:
                raise agent.AgentError("Load the selected LM Studio model before starting a native audit.")
            return resolved
        finally:
            selected_model.reset(token)

    resolve_selected._pi_native_lmstudio = True  # pylint: disable=protected-access
    agent.discover_model = discover_selected
    agent.resolve_provider = resolve_selected


def install_native_google_adc():
    """Bind admitted ADC bytes and keep rejected refreshes terminal."""
    import google.auth
    from google.auth.exceptions import RefreshError
    from google.oauth2 import credentials as user_credentials
    from google.oauth2 import service_account
    from litellm import AuthenticationError
    from litellm.llms.vertex_ai.vertex_llm_base import VertexBase

    expected = os.environ.pop("PI_SWIVAL_ADC_SHA256", "")
    project = os.environ.get("GOOGLE_CLOUD_PROJECT")
    try:
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        with open(os.environ["GOOGLE_APPLICATION_CREDENTIALS"], "rb",  # pylint: disable=unspecified-encoding
                  opener=lambda filename, _flags: os.open(filename, flags)) as file:
            if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
                raise ValueError()
            contents = file.read(64 * 1024 + 1)
        if not project or len(contents) > 64 * 1024 or sha256(contents).hexdigest() != expected:
            raise ValueError()
        info = json.loads(contents.decode("utf-8"))
    except (OSError, KeyError, ValueError):
        raise NativeAuditError("GEAP_ADC_CHANGED") from None

    def bound_default(scopes=None, request=None, quota_project_id=None, default_scopes=None):
        del request  # Neither admitted credential type needs I/O during loading.
        try:
            if info.get("type") == "authorized_user":
                credentials = user_credentials.Credentials.from_authorized_user_info(info, scopes=scopes)
            elif info.get("type") == "service_account":
                credentials = service_account.Credentials.from_service_account_info(
                    info, scopes=scopes, default_scopes=default_scopes,
                )
            else:
                raise ValueError()
            if quota_project_id is not None:
                credentials = credentials.with_quota_project(quota_project_id)
        except (ValueError, google.auth.exceptions.GoogleAuthError):
            raise NativeAuditError("GEAP_ADC_INVALID") from None
        return credentials, project

    refresh = VertexBase.refresh_auth

    @functools.wraps(refresh)
    def refresh_adc(vertex, credentials):
        try:
            return refresh(vertex, credentials)
        except RefreshError as exc:
            if exc.retryable:
                raise
            # LiteLLM otherwise maps a rejected ADC refresh to a retryable connection error.
            raise AuthenticationError(f"Google ADC refresh rejected: {exc}",
                                      llm_provider="vertex_ai", model="") from None

    google.auth.default = bound_default
    VertexBase.refresh_auth = refresh_adc


def launch(cli, cli_args):
    """Run the pinned CLI in-process with the audit hooks installed."""
    if "PI_SWIVAL_ADC_SHA256" in os.environ:
        install_native_google_adc()
    install_native_route_guards()
    install_adjudication_hook()
    sys.argv = [cli, *cli_args]
    sys.path.insert(0, os.path.dirname(cli))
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
