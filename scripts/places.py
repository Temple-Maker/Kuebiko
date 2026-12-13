"""Build the offline public place-name list from US Census Bureau data.

Usage: python3 scripts/places.py /path/to/2025_Gaz_place_national.zip
Source: https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2025_Gazetteer/2025_Gaz_place_national.zip
"""
import csv
import hashlib
import io
import json
import pathlib
import re
import sys
import zipfile

path = pathlib.Path(sys.argv[1])
if hashlib.sha256(path.read_bytes()).hexdigest() != "49644173a453469d9bd77fb7a493b027f87567e209edaf2078aac7543ac2ee29":
    raise SystemExit("Expected the 2025 national place file")
places = {}
with zipfile.ZipFile(path) as archive:
    with archive.open("2025_Gaz_place_national.txt") as source:
        for row in csv.DictReader(io.TextIOWrapper(source, encoding="latin1"), delimiter="|"):
            # Incorporated places only. No coordinates or address data.
            name = re.fullmatch(r"([A-Za-z][A-Za-z .'-]{1,49}) (city|town|borough|village|municipality)", row["NAME"])
            if name and row["FUNCSTAT"] == "A":
                places.setdefault(row["USPS"], set()).add(name[1])
output = pathlib.Path(__file__).resolve().parents[1] / "lib/personal/us-places.json"
data = {state: "|".join(sorted(names)) for state, names in sorted(places.items())}
output.write_text(json.dumps(data, indent=2) + "\n")
