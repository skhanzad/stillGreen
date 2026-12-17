"""Generate schema/compare-summary.schema.json (run: python3 scripts/gen-compare-schema.py schema/compare-summary.schema.json)."""
import json, sys

def obj(props, required=None, extra=False):
    return {"type": "object", "additionalProperties": extra, "required": list(props.keys()) if required is None else required, "properties": props}

S = {"type": "string"}
SN = {"type": ["string", "null"]}
I = {"type": "integer", "minimum": 0}
IN = {"type": ["integer", "null"], "minimum": 0}
B = {"type": "boolean"}
def arr(items, **kw): return {"type": "array", "items": items, **kw}
def ref(name): return {"$ref": f"#/$defs/{name}"}
def enum(*values): return {"enum": list(values)}
def nullable(name): return {"oneOf": [ref(name), {"type": "null"}]}

SHA = {"type": "string", "pattern": "^[0-9a-f]{40}([0-9a-f]{24})?$"}
SHAN = {"oneOf": [SHA, {"type": "null"}]}
DIGEST16 = {"type": "string", "pattern": "^[0-9a-f]{16}$"}
RULES = ["assertion-removed","assertion-relaxed","bound-relaxed","expected-value-changed","assertion-changed","assertion-not-awaited",
 "assertion-made-conditional","assertion-replaced","test-removed","test-file-removed","test-skipped","test-fixme","conditional-skip",
 "expected-failure","focused-only","unreachable-assertions","suppressed-failure","possibly-suppressed-failure","helper-changed",
 "hook-changed","snapshot-changed","config-changed","retries-increased","mock-added","mock-changed","mock-unsupported"]
VERDICTS = ["regression-hidden","persistent-failure","original-check-now-passes","original-check-still-passes","head-test-fails",
 "removed-and-original-fails","removed-original-still-passes","new-test-passes","other-stable","inconclusive"]
ATTEMPT = ["passed","failed","timedOut","skipped","interrupted","run_timeout","infra_error","unmatched"]

defs = {
 "relativePath": {"type": "string", "description": "POSIX path relative to the project directory (or to runDir for evidence)."},
 "span": obj({"file": ref("relativePath"), "line": {"type": "integer", "minimum": 1}, "endLine": {"type": "integer", "minimum": 1}, "snippet": S}),
 "testIdentity": obj({"file": ref("relativePath"), "titlePath": arr(S, minItems=1), "line": {"type": "integer", "minimum": 1}, "project": SN}),
 "revision": obj({"ref": SN, "kind": enum("commit", "worktree"), "commit": SHAN, "tree": SHAN}),
 "check": obj({"state": enum("ran", "disabled", "incomplete", "refused", "not-applicable"), "reason": S}),
 "approvalState": obj({"status": enum("unapproved", "approved", "not-applicable"), "reason": SN, "change": DIGEST16}),
 "approval": obj({"rule": S, "project": SN, "file": S, "test": S, "change": DIGEST16, "reason": {"type": "string", "minLength": 10}}),
 "testSide": obj({"identity": ref("testIdentity"), "endLine": {"type": "integer", "minimum": 1}, "dynamicTitle": B, "modifiers": arr(S), "assertionCount": I}),
 "testPair": obj({"id": {"type": "string", "pattern": "^t-[0-9a-f]{12}$"}, "status": enum("unchanged", "edited", "renamed", "added", "removed"),
   "base": nullable("testSide"), "head": nullable("testSide"),
   "match": {"oneOf": [obj({"method": enum("path-and-title", "renamed-file-and-title", "structure", "similar-structure", "moved"), "confidence": enum("high", "medium", "low")}), {"type": "null"}]},
   "changes": arr(S)}),
 "fileChange": obj({"status": enum("added", "removed", "renamed", "modified", "unchanged"), "base": SN, "head": SN,
   "role": enum("spec", "test-support", "snapshot", "config", "lockfile", "app"), "similarity": {"type": ["integer", "null"], "minimum": 0, "maximum": 100}, "inScope": B}),
 "identityIssue": obj({"kind": enum("dynamic-title", "duplicate-identity", "ambiguous-move", "opaque-import", "parse-error", "unrecognized-test"),
   "side": enum("base", "head"), "file": S, "line": {"type": "integer", "minimum": 1}, "reason": S, "blocksReplay": B}),
 "finding": obj({"id": {"type": "string", "pattern": "^f-[0-9a-f]{12}(-[0-9]+)?$"}, "rule": enum(*RULES),
   "category": enum("assertion", "bypass", "helper", "mock", "config"), "priority": enum("high", "review", "info"), "confidence": enum("high", "medium", "low"),
   "tests": arr(ref("testIdentity")), "affectedTests": I, "before": nullable("span"), "after": nullable("span"),
   "explanation": S, "nextAction": S, "evidence": arr(S), "approval": ref("approvalState"), "excludedTests": arr(ref("testIdentity"))}),
 "failure": obj({"message": S, "line": IN, "column": IN, "inTestFile": B}),
 "timelineEvent": obj({"title": S, "category": S, "line": IN, "atMs": {"type": "number", "minimum": 0}, "durationMs": {"type": "number", "minimum": 0}, "failed": B}),
 "evidence": obj({"dir": S, "log": S, "video": SN, "trace": SN, "screenshot": SN}),
 "variantRun": obj({"variant": enum("A", "B", "C"), "attempt": {"type": "integer", "minimum": 1}, "status": enum(*ATTEMPT), "durationMs": I,
   "failure": nullable("failure"), "infraError": SN, "evidence": ref("evidence"), "timeline": arr(ref("timelineEvent")), "reusedFrom": {"enum": ["A", "B", "C", None]}}),
 "variantResult": obj({"variant": enum("A", "B", "C"), "state": enum("pass", "fail", "removed", "skipped", "expected-failure", "missing", "inconclusive", "not-run"),
   "runs": arr(ref("variantRun"), maxItems=2), "failureKey": SN, "failure": SN, "failureLine": {"type": ["integer", "null"], "minimum": 1}, "reason": S}),
 "outcome": obj({"id": {"type": "string", "pattern": "^o-[0-9a-f]{12}$"}, "pairId": S, "project": S, "base": nullable("testIdentity"), "head": nullable("testIdentity"),
   "A": ref("variantResult"), "B": ref("variantResult"), "C": ref("variantResult"), "verdict": enum(*VERDICTS), "blocking": B,
   "explanation": S, "nextAction": S, "approval": ref("approvalState")}),
 "mock": obj({"id": {"type": "string", "pattern": "^m-[0-9a-f]{10}$"}, "test": ref("testIdentity"), "span": ref("span"), "receiver": S,
   "method": enum("route", "routeFromHAR", "routeWebSocket"), "url": S, "origin": SN, "change": enum("added", "changed", "unchanged"),
   "eligibility": enum("supported", "unsupported"), "reason": S}),
 "observedRequest": obj({"method": S, "path": S, "origin": S, "status": {"type": ["integer", "null"]}, "provenance": enum("local-service", "blocked", "failed"), "contentType": SN, "note": SN}),
 "mockExperiment": obj({"id": S, "mock": ref("mock"), "verdict": enum("confirmed_dependency", "no_dependency_observed", "unused", "inconclusive", "refused", "omitted"),
   "baseline": arr(ref("variantRun")), "instrumented": nullable("variantRun"), "replay": arr(ref("variantRun")),
   "fulfilled": arr(obj({"method": S, "path": S})), "observed": arr(arr(ref("observedRequest"))), "failure": SN,
   "failureLine": {"type": ["integer", "null"], "minimum": 1}, "explanation": S, "edit": S, "containment": SN, "approval": ref("approvalState")}),
 "variantManifest": obj({"variant": enum("A", "B", "C"), "digest": {"type": "string", "pattern": "^[0-9a-f]{64}$"}, "files": I, "fromBase": I, "fromHead": I,
   "manifest": S, "conflicts": arr(obj({"path": S, "reason": S})), "incompatible": SN, "reusedFrom": {"enum": ["A", "B", "C", None]}}),
}

coverage_keys = ["filesChanged","specFilesInScope","testsInScope","testsAdded","testsRemoved","testsEdited","testsRenamed","testsUnchanged",
 "staticFindings","highPriority","testsVerified","testsOmitted","outcomesInconclusive","mocksFound","mocksSupported","mockExperiments",
 "predictedRuns","runsExecuted","runsReused"]

props = {
 "schemaVersion": {"const": 1},
 "tool": obj({"name": S, "version": S}),
 "command": {"const": "compare"},
 "runId": {"type": "string", "pattern": "^[0-9TZ]+-compare-[0-9a-f]{6}$"},
 "mode": enum("static", "full"),
 "staticOnly": B,
 "strict": B,
 "complete": B,
 "exitCode": enum(0, 1, 2, 3),
 "status": enum("clean", "blocking", "incomplete", "error"),
 "headline": {"type": "string", "maxLength": 600},
 "startedAt": {"type": "string", "format": "date-time"},
 "finishedAt": {"type": "string", "format": "date-time"},
 "elapsedMs": I,
 "runDir": S,
 "report": SN,
 "versions": obj({"pwAudit": S, "node": S, "git": SN, "playwright": SN, "typescript": S, "os": S}),
 "inputs": obj({"projectDir": S, "base": ref("revision"), "head": ref("revision"), "effectiveBase": obj({"commit": SHAN, "mergeBase": B}),
   "worktreeDigest": SHAN, "scope": arr(S), "project": SN, "grep": SN, "config": SN, "testRoots": arr(S)}),
 "checks": obj({"static": ref("check"), "original": ref("check"), "mocks": ref("check")}),
 "limits": obj({"runTimeoutMs": I, "budgetMs": I, "maxTests": I, "maxCandidates": I, "attemptsPerVariant": {"const": 2}, "workers": {"const": 1}, "retries": {"const": 0}}),
 "coverage": obj({k: I for k in coverage_keys}),
 "files": arr(ref("fileChange")),
 "exclusions": arr(obj({"path": S, "reason": S})),
 "tests": arr(ref("testPair")),
 "identityIssues": arr(ref("identityIssue")),
 "findings": arr(ref("finding")),
 "outcomes": arr(ref("outcome")),
 "mocks": arr(ref("mock")),
 "mockExperiments": arr(ref("mockExperiment")),
 "variants": arr(ref("variantManifest")),
 "omitted": arr(obj({"kind": enum("test", "mock"), "id": S, "reason": S})),
 "approvals": obj({"source": enum("base", "head", "none"), "applied": arr(ref("approval")), "new": arr(ref("approval")), "invalidated": arr(ref("approval")), "stale": arr(ref("approval"))}),
 "errors": arr(obj({"code": S, "message": S})),
 "notices": arr(S),
}

schema = {
 "$schema": "https://json-schema.org/draft/2020-12/schema",
 "$id": "https://github.com/stillgreen/stillgreen/schema/compare-summary.schema.json",
 "title": "pw-audit compare summary",
 "description": "One versioned document per `pw-audit compare --json` run. Static findings, runtime outcomes (A = base app + base tests, B = head app + head tests, C = head app + base tests) and mock experiments are kept separate. Evidence paths are relative to `runDir`; `runDir` is relative to the project directory; source paths are relative to the project directory. This schema versions independently of the audit summary.",
 **obj(props),
 "$defs": defs,
}
json.dump(schema, open(sys.argv[1], "w"), indent=2)
open(sys.argv[1], "a").write("\n")
