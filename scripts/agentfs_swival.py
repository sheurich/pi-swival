"""Start pinned Swival only inside an externally launched AgentFS session."""

import functools
import importlib.metadata
import os
import sys


def install_config_guard(config):
    """Translate legacy user config only after AgentFS starts."""
    validate = config._validate_config  # pylint: disable=protected-access
    apply = config.apply_config_to_args
    global_config = str(config.global_config_dir() / "config.toml")

    @functools.wraps(validate)
    def validate_config(values, source):
        if source != global_config:
            raise config.ConfigError("AgentFS delegation does not accept project configuration.")
        if values.get("sandbox_strict_read", False) is not False:
            raise config.ConfigError("AgentFS does not provide strict read isolation here.")
        if "sandbox_session" in values or "sandbox_auto_session" in values:
            raise config.ConfigError("Set AgentFS session options in the Pi agent, not Swival configuration.")
        if values.get("sandbox") == "agentfs":
            values["sandbox"] = "builtin"
        return validate(values, source)

    @functools.wraps(apply)
    def apply_config(args, values):
        apply(args, values)
        if args.sandbox != "builtin" or args.network == "none":
            raise SystemExit("AgentFS requires the inner builtin sandbox and does not support network none.")

    config._validate_config = validate_config  # pylint: disable=protected-access
    config.apply_config_to_args = apply_config


def main():
    """Require AgentFS bootstrap and record it in each CLI report."""
    agentfs_version, expected_swival, *argv = sys.argv[1:]
    if os.environ.get("AGENTFS") != "1":
        raise SystemExit("AgentFS bootstrap missing; Swival was not started.")
    if importlib.metadata.version("swival") != expected_swival:
        raise SystemExit("Unsupported Swival runtime; Swival was not started.")

    # Import after the guard. Keep the report's terminal result and attest the
    # actual outer boundary, which the builtin Swival sandbox cannot observe.
    from swival import agent, config  # pylint: disable=import-outside-toplevel
    from swival.report import ReportCollector  # pylint: disable=import-outside-toplevel

    install_config_guard(config)
    original = ReportCollector.build_report

    @functools.wraps(original)
    def build_report(collector, **kwargs):
        report = original(collector, **kwargs)
        if report.get("sandbox", {}).get("mode") != "builtin":
            raise ValueError("Unexpected Swival sandbox inside AgentFS")
        report["sandbox"] = {"mode": "agentfs", "agentfs_version": agentfs_version}
        return report

    ReportCollector.build_report = build_report
    sys.argv = argv
    raise SystemExit(agent.main())


if __name__ == "__main__":
    main()
