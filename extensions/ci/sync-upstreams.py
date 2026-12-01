#!/usr/bin/env python3
"""Prepare an upstream sync commit on a disposable branch. Keep failures in the CI report."""
import json
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path("docs/personal/upstreams.json")
REPORT = Path("upstream-sync-report.md")
UPTIME_FILES = {
    "LICENSE": "LICENSE",
    "init.sql": "init.sql",
    "types/config.ts": "types/config.ts",
    "worker/package.json": "worker/package.json",
    "worker/package-lock.json": "worker/package-lock.json",
    "worker/tsconfig.json": "worker/tsconfig.json",
    "worker/wrangler.toml": "worker/wrangler.toml",
    "worker/src/index.ts": "worker/src/index.ts",
    "worker/src/monitor.ts": "worker/src/monitor.ts",
    "worker/src/store.ts": "worker/src/store.ts",
    "worker/src/util.ts": "worker/src/util.ts",
    "public/favicon.png": "assets/favicon.png",
    "public/logo.svg": "assets/logo.svg",
}
REVIEW_DIRS = ("worker/", "types/", "pages/", "components/", "deploy/")
REVIEW_FILES = {"uptime.config.ts", "uptime.config.full.ts", "middleware.ts", "deploy.tf", "wrangler.toml"}


def git(*args, cwd=None):
    return subprocess.check_output(["git", *args], cwd=cwd)


def run(*args):
    subprocess.run(args, check=True)


def record(message):
    with REPORT.open("a") as file:
        file.write(message + "\n")


def release(repository):
    url = f"https://api.github.com/repos/{repository}/releases/latest"
    try:
        with urlopen(Request(url, headers={"Accept": "application/vnd.github+json"}), timeout=30) as response:
            data = json.load(response)
    except HTTPError as error:
        if error.code == 404:
            return None
        raise
    if data.get("draft") or data.get("prerelease"):
        raise ValueError(f"{repository} returned a non-stable release")
    tag = data["tag_name"]
    if not re.fullmatch(r"v?[0-9]+(?:\.[0-9]+){1,3}", tag):
        raise ValueError(f"{repository} returned an unsupported stable tag: {tag!r}")
    return tag


def sync_beszel(repo, state, tag):
    ref = "refs/personal-upstream/beszel"
    git("fetch", "--no-tags", repo, f"+refs/tags/{tag}:{ref}")
    commit = git("rev-parse", f"{ref}^{{commit}}").decode().strip()
    git("merge-base", "--is-ancestor", state["commit"], commit)
    record(f"### Beszel {state['version']} → {tag}")
    record("```\n" + git("diff", "--stat", state["commit"], commit).decode() + "```")
    git("merge", "--no-edit", commit)
    state.update(version=tag, commit=commit)


def sync_uptime(repo, state, tag):
    with TemporaryDirectory() as tmp:
        git("init", "-q", cwd=tmp)
        git("fetch", "--no-tags", repo, state["commit"], cwd=tmp)
        git("fetch", "--no-tags", repo, f"refs/tags/{tag}:refs/tags/{tag}", cwd=tmp)
        commit = git("rev-parse", f"{tag}^{{commit}}", cwd=tmp).decode().strip()
        git("merge-base", "--is-ancestor", state["commit"], commit, cwd=tmp)
        record(f"### UptimeFlare {state['version'] or state['commit']} → {tag}")
        record("```\n" + git("diff", "--stat", state["commit"], commit, cwd=tmp).decode() + "```")
        files = git("diff", "--name-only", state["commit"], commit, cwd=tmp).decode().splitlines()
        unknown = [name for name in files if name not in UPTIME_FILES and
                   (name.startswith(REVIEW_DIRS) or name in REVIEW_FILES)]
        if unknown:
            raise ValueError("Review unmapped UptimeFlare changes: " + ", ".join(unknown))
        for name in files:
            if name not in UPTIME_FILES:
                continue
            relative = Path("extensions/uptime") / UPTIME_FILES[name]
            previous = git("show", f"{state['commit']}:{name}", cwd=tmp)
            latest = git("show", f"{commit}:{name}", cwd=tmp)
            if relative.read_bytes() == previous:
                relative.write_bytes(latest)
                continue
            base, remote = Path(tmp) / "base", Path(tmp) / "remote"
            base.write_bytes(previous)
            remote.write_bytes(latest)
            run("git", "merge-file", "-L", "Beszel Personal", "-L", "Previous upstream",
                "-L", "New upstream", str(relative), str(base), str(remote))
        state.update(version=tag, commit=commit)


def main():
    REPORT.write_text("# Upstream compatibility report\n\n")
    baselines = json.loads(ROOT.read_text())
    changed = False
    for key, sync in (("beszel", sync_beszel), ("uptimeflare", sync_uptime)):
        state = baselines[key]
        repository = state["repository"]
        tag = release(repository)
        if not tag:
            record(f"- {repository} has no stable release. Kept {state['commit']}.")
        elif tag == state["version"]:
            record(f"- {repository} remains at {tag} ({state['commit']}).")
        else:
            sync(f"https://github.com/{repository}.git", state, tag)
            changed = True
    if changed:
        ROOT.write_text(json.dumps(baselines, indent=2) + "\n")
        git("add", str(ROOT), "extensions/uptime")
        git("commit", "-m", "sync: update verified upstream baselines")
    record("\nVerification runs in the workflow before opening a draft PR." if changed else "\nNo baseline changes.")
    if not changed:
        sys.exit(3)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        record(f"\nBlocked: {error}")
        conflicts = git("status", "--short").decode()
        record("```\n" + conflicts + "```")
        raise
