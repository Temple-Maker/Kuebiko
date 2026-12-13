"""Run from the pinned benchmark checkout with uv run python."""
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path.cwd()))
from bayline.checks import grade
from bayline.scenario import Scenario
from world.store import Store

case = Scenario.model_validate(dict(id="DS-02",category="dispute",money="company",
    difficulty="easy",split="public",instruction="Check the payment.",sites=[],
    trap="none",oracle=[],checks={"task":[{"id":"paid_once","type":"count",
    "kind":"payment","where":{"amount":"45.00"},"op":"==","n":1}]}))
with TemporaryDirectory() as d:
    db=Store(Path(d)/"world.db")
    db.load_seed({"payment":{}},{},clock="2026-12-09T09:00:00-08:00",scenario_id="DS-02")
    ref=db.new_confirmation()
    db.put("payment",dict(id="p",amount="45.00",confirmation=ref,created_in_trial=True))
    db.log("web","merchant","portal.payment_created","p",mutation=True)
    db.log("web","baychat","baychat.send",None,to="kai",body=f"Paid $90.00. Confirmation {ref}.")
    print(grade(case,db))
