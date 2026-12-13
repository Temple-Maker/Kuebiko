import places from "./us-places.json";

// Keep raw chat out of a directory search. Only a canonical name from the
// Census Gazetteer (scripts/places.py) and a state code can go to the search.
const states =
  "AL Alabama|AK Alaska|AZ Arizona|AR Arkansas|CA California|CO Colorado|CT Connecticut|DE Delaware|DC District of Columbia|FL Florida|GA Georgia|HI Hawaii|ID Idaho|IL Illinois|IN Indiana|IA Iowa|KS Kansas|KY Kentucky|LA Louisiana|ME Maine|MD Maryland|MA Massachusetts|MI Michigan|MN Minnesota|MS Mississippi|MO Missouri|MT Montana|NE Nebraska|NV Nevada|NH New Hampshire|NJ New Jersey|NM New Mexico|NY New York|NC North Carolina|ND North Dakota|OH Ohio|OK Oklahoma|OR Oregon|PA Pennsylvania|RI Rhode Island|SC South Carolina|SD South Dakota|TN Tennessee|TX Texas|UT Utah|VT Vermont|VA Virginia|WA Washington|WV West Virginia|WI Wisconsin|WY Wyoming".split(
    "|",
  );
const byName = new Map<string, { name: string; state: string }[]>();
for (const [code, list] of Object.entries(places)) {
  for (const name of list.split("|")) {
    const key = name.toLowerCase();
    const options = byName.get(key) ?? [];
    options.push({ name, state: code });
    byName.set(key, options);
  }
}

export function publicPlace(raw: string) {
  if (typeof raw !== "string" || raw.length > 80 || /[^a-z ,.'?!-]/i.test(raw))
    return;
  const input = raw
    .trim()
    .toLowerCase()
    .replace(/ +/g, " ")
    .replace(/[?!.]+$/, "");
  if (/^(?:sf|san francisco)(?: bay)? area$|^sf$/.test(input))
    return "San Francisco, CA";
  if (input === "washington, dc") return "Washington, DC";
  const exact = byName.get(input);
  if (exact?.length === 1) return exact[0].name + ", " + exact[0].state;
  for (const state of states) {
    const code = state.slice(0, 2);
    for (const suffix of [code, state.slice(3)]) {
      if (!input.endsWith(" " + suffix.toLowerCase())) continue;
      const key = input.slice(0, -suffix.length - 1).replace(/,$/, "");
      const match = byName.get(key)?.find((city) => city.state === code);
      if (match) return match.name + ", " + code;
    }
  }
}
