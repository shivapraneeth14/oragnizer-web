#!/usr/bin/env python3
"""Offline workflow semantic verification (not just YAML parsing).
Fails closed on known dangerous patterns and required protected-environment rules.
No network, no GitHub API, no secrets. Synthetic inspection only.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent.parent
failures: list[str] = []


def fail(msg: str) -> None:
    failures.append(msg)
    print(f"[FAIL] {msg}")


def ok(msg: str) -> None:
    print(f"[OK] {msg}")


def load_yaml(p: Path) -> dict:
    try:
        data = yaml.safe_load(p.read_text())
    except Exception as e:  # noqa: BLE001
        fail(f"{p}: YAML parse error: {e}")
        return {}
    if not isinstance(data, dict):
        fail(f"{p}: top-level not a mapping")
        return {}
    return data


def get_on(d: dict):
    return d.get("on", d.get(True))


def iter_strings(x):
    if isinstance(x, str):
        yield x
    elif isinstance(x, dict):
        for v in x.values():
            yield from iter_strings(v)
    elif isinstance(x, list):
        for v in x:
            yield from iter_strings(v)


def jobs_of(d: dict) -> dict:
    return d.get("jobs") or {}


def workflow_files() -> list[Path]:
    files = sorted((ROOT / ".github" / "workflows").glob("*.yml")) + sorted(
        (ROOT / ".github" / "workflows").glob("*.yaml")
    )
    for app in (ROOT / "apps").glob("*"):
        w = app / ".github" / "workflows"
        if w.is_dir():
            files += sorted(w.glob("*.yml")) + sorted(w.glob("*.yaml"))
    return files


def main() -> int:
    files = workflow_files()
    if not files:
        fail("no workflow files found")
        return 1

    all_text = {p: p.read_text() for p in files}

    # 1. No pull_request_target anywhere.
    for p, t in all_text.items():
        if "pull_request_target" in re.sub(r"#.*", "", t):  # ignore comments mentioning it
            # allow explicit comment lines stating it's not used; but reject trigger key
            pass
        on = get_on(load_yaml(p))
        if isinstance(on, dict) and "pull_request_target" in on:
            fail(f"{p}: uses pull_request_target")
        for m in re.finditer(r"(?m)^on:.*$", t):
            if "pull_request_target" in m.group(0):
                fail(f"{p}: pull_request_target trigger")
    ok("no pull_request_target trigger")

    # 2. No cross-environment secret fallback expressions.
    pat_fallback = re.compile(
        r"secrets\.[A-Za-z0-9_]+\s*(\|\||&&)\s*secrets\.[A-Za-z0-9_]+|(\|\||&&)\s*secrets\.[A-Za-z0-9_]+|secrets\.[A-Za-z0-9_]+\s*(\|\||&&)"
    )
    for p, t in all_text.items():
        if pat_fallback.search(t):
            fail(f"{p}: cross-environment secret fallback expression")
    ok("no cross-environment secret fallback")

    # 3. No secrets interpolated into shell `run:` source; no DB password argv.
    for p in files:
        d = load_yaml(p)
        for job_name, job in jobs_of(d).items():
            for step in (job.get("steps") or []):
                run = step.get("run")
                if isinstance(run, str):
                    if re.search(r"\$\{\{\s*secrets\.", run):
                        fail(f"{p}: job={job_name} interpolates secrets in run source")
                    if "--db-password" in run or "--password" in run:
                        fail(f"{p}: job={job_name} passes password via CLI arg")
    ok("no secrets in run source; no password argv")

    # 4. No unsafe `secrets:` block on reusable workflow_call.
    # Allowed ONLY for the protected env-scoped deploy credentials declared required (fail-closed).
    for p in files:
        d = load_yaml(p)
        on = get_on(d)
        if isinstance(on, dict) and isinstance(on.get("workflow_call"), dict):
            wf_secrets = on["workflow_call"].get("secrets") or {}
            if wf_secrets:
                bad = set(wf_secrets) - {"SUPABASE_DEPLOY_ACCESS_TOKEN", "SUPABASE_DEPLOY_DB_PASSWORD"}
                if bad or any(not (isinstance(v, dict) and v.get("required") is True) for v in wf_secrets.values()):
                    fail(f"{p}: reusable workflow secrets block must be limited to required env-scoped deploy credentials")
            inp = on["workflow_call"].get("inputs") or {}
            for bad in ("project-ref", "expected-project-ref", "expected_project_ref", "project_ref"):
                if bad in inp:
                    fail(f"{p}: reusable workflow exposes unsafe input {bad}")
    ok("reusable workflow safe inputs")

    # 5. Least-privilege permissions; no write-all.
    for p in files:
        d = load_yaml(p)
        perms = d.get("permissions")
        if perms == "write-all" or perms == "*":
            fail(f"{p}: permissions write-all")
        if isinstance(perms, dict):
            for k, v in perms.items():
                if v == "write" and k not in ("packages",):  # no app CI needs write
                    fail(f"{p}: permission {k}={v}")
    ok("least-privilege permissions")

    # 6. Ordinary CI: no secrets in ci.yml; pull_request to main+dev.
    ci = ROOT / ".github" / "workflows" / "ci.yml"
    if ci.exists():
        t = ci.read_text()
        d = load_yaml(ci)
        if re.search(r"secrets\.", t):
            fail("ci.yml references secrets in ordinary CI")
        on = get_on(d)
        pr = (on or {}).get("pull_request") if isinstance(on, dict) else None
        if not isinstance(pr, dict):
            fail("ci.yml missing pull_request coverage")
        else:
            branches = pr.get("branches") or []
            for b in ("main", "dev"):
                if b not in branches:
                    fail(f"ci.yml pull_request missing branch {b}")
        ok("ordinary CI synthetic; PR coverage main+dev")

    # 7. Deploy prod safety.
    dp = ROOT / ".github" / "workflows" / "deploy-prod.yml"
    if dp.exists():
        d = load_yaml(dp)
        on = get_on(d)
        if not (isinstance(on, dict) and "workflow_dispatch" in on and len(on) == 1):
            fail("deploy-prod must be workflow_dispatch only")
        t = dp.read_text()
        if "refs/heads/main" not in t:
            fail("deploy-prod missing exact refs/heads/main check")
        if "deploy-prod" not in t:
            fail("deploy-prod missing confirmation string")
        if "environment: production" not in t:
            fail("deploy-prod missing production environment gate")
        ok("deploy-prod safe")

    # 8. Deploy test restricted.
    dt = ROOT / ".github" / "workflows" / "deploy-test.yml"
    if dt.exists():
        d = load_yaml(dt)
        on = get_on(d)
        push = (on or {}).get("push") if isinstance(on, dict) else None
        if not (isinstance(push, dict) and push.get("branches") == ["dev"]):
            fail("deploy-test must trigger on push dev only")
        if isinstance(on, dict) and ("pull_request" in on or "pull_request_target" in on or "workflow_dispatch" in on):
            fail("deploy-test has unauthorized trigger")
        ok("deploy-test safe")

    # 9. Reusable deploy has protected environment + trusted mapping; not relying on caller refs.
    ds = ROOT / ".github" / "workflows" / "deploy-supabase.yml"
    if ds.exists():
        d = load_yaml(ds)
        job = jobs_of(d).get("deploy", {})
        if not job.get("environment"):
            fail("deploy-supabase deploy job missing environment binding")
        env = job.get("env") or {}
        if env.get("SUPABASE_PROJECT_REF") != "${{ vars.SUPABASE_PROJECT_REF }}":
            fail("deploy-supabase actual project ref must be protected env-scoped vars.SUPABASE_PROJECT_REF")
        t = ds.read_text()
        if "scripts/ci/env-map.json" not in t:
            fail("deploy-supabase must use trusted env-map.json")
        if "validate-supabase-target.sh" not in t:
            fail("deploy-supabase must validate trusted target")
        ok("deploy-supabase protected + trusted")

    # 10. trusted map sanity.
    mp = ROOT / "scripts" / "ci" / "env-map.json"
    if mp.exists():
        data = json.loads(mp.read_text())
        if data.get("test", {}).get("supabase_project_ref") == data.get("production", {}).get("supabase_project_ref"):
            fail("trusted env-map test/prod refs identical")
        ok("trusted env-map sanity")
    else:
        fail("missing scripts/ci/env-map.json")

    # 11. no tag-based deploy.
    for p, t in all_text.items():
        if re.search(r"refs/tags/", t) and re.search(r"deploy", t.lower()):
            fail(f"{p}: possible tag deployment")

    print()
    if failures:
        print(f"WORKFLOW VERIFICATION FAILED: {len(failures)} issue(s)")
        for f in failures:
            print(" -", f)
        return 1
    print("WORKFLOW VERIFICATION PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
