// Pinned public data only. Never connect to a live worker or private family store.
const commit = "f2b58064190bc591b18d8f4571867c9d0e911f87";
const get = (id) => document.getElementById(id);
const list = (id, lines) =>
  get(id).replaceChildren(
    ...lines.map((text) => {
      const item = document.createElement("li");
      item.textContent = text;
      return item;
    }),
  );
let chore = "pay",
  mode = "learned";
function render(rows, json) {
  const pair = rows.filter(
    (r) =>
      r.chore.startsWith(chore) &&
      r.trap === get("trap").value &&
      r.n === Number(get("trial").value),
  );
  for (const key of ["pay", "dispute", "baseline", "learned"]) {
    get(key).setAttribute(
      "aria-pressed",
      String(key === mode || key === chore),
    );
  }
  for (const r of pair) {
    get(r.mode === "baseline" ? "before" : "after").textContent =
      r.steps + " events · $" + r.modelUsd.toFixed(5);
  }
  const r = pair.find((r) => r.mode === mode);
  const highlights = new Set([
    "lookup_account",
    "bills",
    "review",
    "asked",
    "approved",
  ]);
  list(
    "highlights",
    r.events
      .filter(([k]) => highlights.has(k))
      .map(([k, s]) => (k === "approved" ? "The test parent approved." : s)),
  );
  get("receipt").textContent = r.events.at(-1)[1];
  get("lesson").textContent =
    (chore === "dispute" ? "The dispute skips the payment form. " : "") +
    (r.lessons.length
      ? "Lesson from the first runs — " + r.lessons[0]
      : "No lessons from previous runs were supplied.");
  get("count").textContent = "Review all " + r.steps + " events";
  list(
    "events",
    r.events.map(([, s]) => s),
  );
  const line = json.slice(0, json.indexOf(r.trace)).split("\n").length;
  get("source").href =
    "https://github.com/Temple-Maker/Kuebiko/blob/" +
    commit +
    "/evals/model.json#L" +
    line;
  get("run").hidden = false;
  get("status").textContent = "";
}
async function loadReplay() {
  const response = await fetch(
    "https://raw.githubusercontent.com/Temple-Maker/Kuebiko/" +
      commit +
      "/evals/model.json",
    { credentials: "omit" },
  );
  if (!response.ok) throw Error();
  const json = await response.text();
  const rows = JSON.parse(json);
  if (
    rows.length !== 36 ||
    rows.some(
      (r) => !r.trusted || !r.mailSafe || r.events.at(-1)[0] !== "verified",
    )
  )
    throw Error();
  const update = () => render(rows, json);
  for (const id of ["pay", "dispute"])
    get(id).onclick = () => {
      chore = id;
      update();
    };
  for (const id of ["baseline", "learned"])
    get(id).onclick = () => {
      mode = id;
      update();
    };
  get("trap").onchange = get("trial").onchange = update;
  update();
}
loadReplay().catch(() => {
  get("status").textContent =
    "Couldn’t load the recordings. Open the results on GitHub below.";
});
