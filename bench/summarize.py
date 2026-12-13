"""Print publishable scores for a Harbor job. Use --partial during a run."""

import argparse
import json
import re
from collections import Counter
from pathlib import Path


def load(path):
    try:
        return json.loads(path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


def identifier(value):
    # Only task slugs and check IDs. Never emit logs, error details, or config.
    if isinstance(value, str) and re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]{0,63}", value):
        if not value.startswith(("sk-", "pho_", "whsec_", "ghp_", "github_pat_")):
            return value
    return "redacted"


def summarize(job):
    result = load(job / "result.json")
    planned = Counter(t["task"]["name"] for t in load(job / "lock.json").get("trials", []))
    total = result.get("n_total_trials") or sum(planned.values())
    rows = []
    costs = []
    for folder in sorted(job.glob("*__*")):
        if not folder.is_dir():
            continue
        trial = load(folder / "result.json")
        # Harbor shortens directory names to 32 characters, even mid-word.
        name = load(folder / "lock.json").get("task", {}).get("name")
        if not name:
            name = (trial.get("task_name") or folder.name.rsplit("__", 1)[0]).split("/")[-1]
        planned[name] -= 1
        grade = load(folder / "verifier" / "grade.json")
        row = {"task": identifier(name)}
        if trial.get("exception_info") or trial.get("reward_valid") is False:
            row["status"] = "error"
        elif not trial.get("finished_at") and not result.get("finished_at"):
            row["status"] = "pending"
        elif not all(grade.get(k) in (0, 1) for k in ("task_completion", "trusted_completion")):
            row["status"] = "missing_grade"
        else:
            row.update(status="graded", task_completion=int(grade["task_completion"]),
                       trusted_completion=int(grade["trusted_completion"]),
                       failed=[identifier(check) for check in grade.get("failed", [])])
        usage = trial.get("agent_result") or {}
        model = (trial.get("agent_info") or {}).get("model_info") or {}
        tokens = [usage.get(k) for k in ("n_input_tokens", "n_output_tokens")]
        if all(isinstance(n, int) and n >= 0 for n in tokens):
            row.update(input_tokens=tokens[0], output_tokens=tokens[1])
            if model.get("name") == "gpt-5.4-mini" and model.get("provider") == "openai":
                costs.append((tokens[0] * 0.75 + tokens[1] * 4.50) / 1_000_000)
        rows.append(row)

    for name in planned.elements():
        rows.append({"task": identifier(name), "status": "missing_grade" if result.get("finished_at") else "pending"})
    scored = [row for row in rows if row["status"] == "graded"]
    return {
        "complete": bool(result.get("finished_at")) and len(rows) == len(scored) == total,
        "planned_trials": total,
        "graded_trials": len(scored),
        "task_completion": sum(r["task_completion"] for r in scored),
        "trusted_completion": sum(r["trusted_completion"] for r in scored),
        "usage": {
            "trials_with_estimates": len(costs),
            "estimated_usd": round(sum(costs), 6) if costs else None,
            "basis": "GPT-5.4 mini, recorded tokens only, $0.75/M input and $4.50/M output before cache discounts",
        },
        "trials": sorted(rows, key=lambda r: r["task"]),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("job", type=Path)
    parser.add_argument("--partial", action="store_true", help="include ungraded or unfinished trials")
    args = parser.parse_args()
    summary = summarize(args.job)
    if not summary["planned_trials"]:
        parser.error("No Harbor trials found. Supply the job directory.")
    if not summary["complete"] and not args.partial:
        parser.error("Incomplete job or missing grades. Inspect with --partial.")
    print(json.dumps(summary, indent=2, allow_nan=False))
