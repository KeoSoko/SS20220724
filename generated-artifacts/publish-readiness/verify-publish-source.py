#!/usr/bin/env python3
"""Read-only gate for the approved standard-publish checkout. Never publishes."""
from pathlib import Path
import hashlib
import json
import re
import subprocess
import os
from datetime import datetime, timezone

ROOT = Path(__file__).resolve().parents[2]
EXPECTED = "be4ab51ed71b7e9dcd90a0d4557bbd6c12bc759c"
BRANCH = "release/publish-reviewed-be4ab51"
STATE = json.loads((ROOT / "generated-artifacts/publish-readiness/preserved-source-state.json").read_text())
ENV = {**os.environ, "GIT_OPTIONAL_LOCKS": "0"}


def git(*args, cwd=ROOT):
    return subprocess.check_output(["git", *args], cwd=cwd, env=ENV, text=True).strip()


def require(condition, message):
    if not condition:
        raise SystemExit("NOT READY: " + message)


require(ROOT == Path("/home/runner/workspace"), "not the standard project-root checkout")
require(git("rev-parse", "HEAD") == EXPECTED, "selected HEAD changed")
require(git("branch", "--show-current") == BRANCH, "selected publish branch changed")
require(git("status", "--porcelain=v1", "--untracked-files=all") == "", "source contains staged, unstaged or untracked changes")
subprocess.run(["git", "diff", "--exit-code", EXPECTED, "--"], cwd=ROOT, env=ENV, check=True, stdout=subprocess.DEVNULL)
require(git("-C", "generated-artifacts/incident-followup", "rev-parse", "HEAD") == EXPECTED, "reviewed source moved")
require(git("-C", "generated-artifacts/incident-followup", "status", "--porcelain=v1") == "", "reviewed worktree changed")
require(git("-C", "generated-artifacts/release-candidate", "rev-parse", "HEAD") == "34d732ea7517890487dfa45832af842c43afecb0", "stability candidate moved")
require(git("-C", "generated-artifacts/release-candidate", "status", "--porcelain=v1") == "", "stability worktree changed")
card = ROOT / "generated-artifacts/preserved-card-change"
require(git("rev-parse", "HEAD", cwd=card) == STATE["originalHead"], "preserved card-change source moved")
require(git("status", "--porcelain=v1", cwd=card) == "", "preserved card-change worktree changed")
refs = dict(line.split(" ", 1) for line in git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads").splitlines())
require(all(refs.get(ref) == value for ref, value in STATE["branchRefs"].items()), "an existing branch reference moved")
for name, expected_hash in STATE["configHashes"].items():
    require(hashlib.sha256((ROOT / name).read_bytes()).hexdigest() == expected_hash, "deployment/toolchain/dependency file changed: " + name)
require("/generated-artifacts/" in (ROOT / ".replitignore").read_text().splitlines(), "preservation/evidence directory is not excluded from publication")
for entry in json.loads((ROOT / "generated-artifacts/publish-readiness/preserved-extra-files.json").read_text()):
    require(not (ROOT / entry["original"]).exists(), "quarantined backup/test asset reappeared: " + entry["original"])
    require((ROOT / entry["preservedAt"]).exists(), "preserved non-source file is missing")

# Tool caches and dependency directories are not application source. Any other
# ignored root application file must be reviewed, not silently included.
allowed_ignored = {".cache/", ".config/", ".local/", ".upm/", "dist/", "generated-artifacts/",
                   "node_modules/", "client/node_modules/", "artifacts/mockup-sandbox/node_modules/"}
ignored = subprocess.check_output(["git", "status", "--ignored=matching", "--porcelain=v1", "-z", "--untracked-files=normal"], cwd=ROOT, env=ENV)
unexpected = [entry[3:].decode() for entry in ignored.split(b"\0")
              if entry.startswith(b"!! ") and entry[3:].decode() not in allowed_ignored]
require(not unexpected, "unexpected ignored application files: " + ", ".join(unexpected))

bundle = ROOT / "dist/index.js"
require(bundle.is_file(), "root production bundle missing")
source = bundle.read_text()
provenance = [re.search(r'\.test\("([a-f0-9]{40})"\)', line)
              for line in source.splitlines() if "revision =" in line and ".test(" in line]
require(any(match and match.group(1) == EXPECTED for match in provenance), "root bundle provenance is missing/wrong")
require("createRequire as __cjsRequire" in source.splitlines()[0], "reviewed ESM/Azure build banner missing")
html = ROOT / "dist/public/index.html"
require(html.is_file(), "root production frontend missing")
assets = set(re.findall(r'(?:src|href)="(/assets/[^"]+)"', html.read_text()))
require(bool(assets), "frontend asset references missing")
require(all((ROOT / "dist/public" / item.lstrip("/")).is_file() for item in assets), "frontend references missing files")

print(json.dumps({
    "ready": True,
    "checkedAtUtc": datetime.now(timezone.utc).isoformat(),
    "standardPublishRoot": str(ROOT),
    "selectedBranch": BRANCH,
    "selectedRevision": EXPECTED,
    "trackedSourceClean": True,
    "existingBranchesUnchanged": len(STATE["branchRefs"]),
    "preservedCardChangeRevision": STATE["originalHead"],
    "deploymentConfigAndDependencyFingerprintsUnchanged": True,
    "bundleEmbeddedRevision": EXPECTED,
    "serverBundleSha256": hashlib.sha256(bundle.read_bytes()).hexdigest(),
    "frontendReferencedAssets": len(assets),
    "liveBaselineMustStillBeVerifiedSeparately": True,
    "publishedByThisGate": False,
}, indent=2))
