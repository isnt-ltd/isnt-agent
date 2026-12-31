#!/usr/bin/env python3
"""Refresh the bundled county-level market map from Census bulk public files."""
import argparse
import csv
import io
import json
import os
from pathlib import Path
import re
import tempfile
import time
from datetime import datetime, timezone
from urllib.error import HTTPError
from urllib.request import Request, urlopen
import zipfile

DEFAULT_OUTPUT = Path(__file__).resolve().parent.parent / "web/public/markets.json"
STATE_CODES = frozenset("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA PR RI SC SD TN TX UT VT VA WA WV WI WY".split())
COUNTY_GEOID = re.compile(r"0500000US(\d{5})$")
MAX_DOWNLOAD_BYTES = 70 * 1024 * 1024
MAX_DOWNLOAD_SECONDS = 150


def source_urls(year):
    base = f"https://www2.census.gov/programs-surveys/acs/summary_file/{year}/table-based-SF/data/5YRData"
    return {
        "housing": f"{base}/acsdt5y{year}-b25024.dat",
        "income": f"{base}/acsdt5y{year}-b19013.dat",
        "geography": f"https://www2.census.gov/geo/docs/maps-data/data/gazetteer/{year}_Gazetteer/{year}_Gaz_counties_national.zip",
    }


def download(url, limit=MAX_DOWNLOAD_BYTES):
    started = time.monotonic()
    request = Request(url, headers={"User-Agent": "Pool Shark County Market Refresh/1.0"})
    with urlopen(request, timeout=20) as response:
        if response.geturl() != url or response.status != 200:
            raise ValueError("Unexpected Census bulk response")
        size = response.headers.get("Content-Length")
        if size is not None and int(size) > limit:
            raise ValueError("Census bulk response exceeds byte limit")
        chunks = bytearray()
        while True:
            if time.monotonic() - started > MAX_DOWNLOAD_SECONDS:
                raise TimeoutError("Census bulk download timed out")
            chunk = response.read(min(64 * 1024, limit - len(chunks) + 1))
            if not chunk:
                return bytes(chunks)
            chunks.extend(chunk)
            if len(chunks) > limit:
                raise ValueError("Census bulk response exceeds byte limit")


def estimate(value):
    # ACS encodes unavailable/suppressed estimates and margins of error as negative values.
    if not value:
        return None
    number = int(value)
    return number if number >= 0 else None


def read_county_table(data, estimate_column, moe_column):
    result = {}
    with io.TextIOWrapper(io.BytesIO(data), encoding="utf-8-sig") as stream:
        rows = csv.DictReader(stream, delimiter="|")
        if not {"GEO_ID", estimate_column, moe_column}.issubset(rows.fieldnames or []):
            raise ValueError("Unexpected Census summary table headers")
        for row in rows:
            match = COUNTY_GEOID.fullmatch(row["GEO_ID"])
            if not match:
                continue
            fips = match.group(1)
            if fips in result:
                raise ValueError(f"Duplicate county estimate {fips}")
            result[fips] = (estimate(row[estimate_column]), estimate(row[moe_column]))
    return result


def read_gazetteer(data, year):
    member = f"{year}_Gaz_counties_national.txt"
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        info = archive.getinfo(member)
        if info.file_size > 2 * 1024 * 1024:
            raise ValueError("Gazetteer exceeds expanded size limit")
        with archive.open(info) as raw:
            lines = io.TextIOWrapper(raw, encoding="utf-8-sig")
            header = next(lines).strip().split("\t")
            if not {"GEOID", "USPS", "NAME", "INTPTLAT", "INTPTLONG"}.issubset(header):
                raise ValueError("Unexpected Census Gazetteer headers")
            result = {}
            for row in csv.DictReader(lines, fieldnames=header, delimiter="\t"):
                if row["GEOID"] in result:
                    raise ValueError(f"Duplicate county geography {row['GEOID']}")
                result[row["GEOID"]] = row
            return result


def assemble(year, geography, housing, income, *, require_national=True):
    if require_national and (len(geography) < 3100 or {row["USPS"] for row in geography.values()} != STATE_CODES):
        raise ValueError("County gazetteer is incomplete")
    if set(housing) != set(geography) or set(income) != set(geography):
        missing = (set(geography) - set(housing)) | (set(geography) - set(income))
        extra = (set(housing) | set(income)) - set(geography)
        raise ValueError(f"County geography mismatch: missing {sorted(missing)}, extra {sorted(extra)}")
    counties = []
    for fips, geo in sorted(geography.items()):
        lat, lng = float(geo["INTPTLAT"]), float(geo["INTPTLONG"])
        if not (re.fullmatch(r"\d{5}", fips) and geo["USPS"] in STATE_CODES and -90 <= lat <= 90 and -180 <= lng <= 180):
            raise ValueError(f"Invalid county geography: {fips}")
        detached, detached_moe = housing[fips]
        median, income_moe = income[fips]
        counties.append({
            "fips": fips, "name": geo["NAME"], "state": geo["USPS"],
            "lat": round(lat, 5), "lng": round(lng, 5),
            "detachedHousingUnits": detached, "detachedHousingUnitsMoe": detached_moe,
            "medianHouseholdIncome": median, "medianHouseholdIncomeMoe": income_moe,
        })
    return {
        "year": year,
        "period": f"{year - 4}–{year}",
        "source": "U.S. Census Bureau, ACS 5-year detailed tables B25024 and B19013; national county Gazetteer",
        "sources": source_urls(year),
        "refreshedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "counties": counties,
    }


def publish(snapshot, output):
    output = Path(output)
    if output.exists():
        previous = json.loads(output.read_text(encoding="utf-8"))
        if previous["year"] > snapshot["year"]:
            raise ValueError("Refusing to replace a newer county snapshot with an earlier year")
        # Identical Census estimates don't require a new file on every watch cycle.
        if all(previous.get(key) == snapshot[key] for key in ("year", "sources", "counties")):
            return False
    output.parent.mkdir(parents=True, exist_ok=True)
    temp_name = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=output.parent, prefix=".markets-", delete=False) as out:
            temp_name = out.name
            json.dump(snapshot, out, ensure_ascii=False, indent=2)
            out.write("\n")
            out.flush()
            os.fchmod(out.fileno(), 0o644)
            os.fsync(out.fileno())
        os.replace(temp_name, output)
        return True
    finally:
        if temp_name and os.path.exists(temp_name):
            os.unlink(temp_name)


def refresh(year, output):
    urls = source_urls(year)
    housing = read_county_table(download(urls["housing"]), "B25024_E002", "B25024_M002")
    income = read_county_table(download(urls["income"]), "B19013_E001", "B19013_M001")
    geography = read_gazetteer(download(urls["geography"], 512 * 1024), year)
    snapshot = assemble(year, geography, housing, income)
    changed = publish(snapshot, output)
    print(f"{year} county markets: {len(snapshot['counties'])} records {'published' if changed else 'already current'}", flush=True)


def refresh_available(output, year=None, current_year=None):
    if year is not None:
        return refresh(year, output)
    current = current_year or datetime.now(timezone.utc).year
    for candidate in range(current - 1, max(2021, current - 4), -1):
        try:
            return refresh(candidate, output)
        except HTTPError as error:
            if error.code not in (401, 403, 404):
                raise
    raise ValueError("No recent matching public Census release is available")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--year", type=int, help="Pin a matching ACS and Gazetteer release (defaults to latest available)")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--watch", action="store_true", help="Enable periodic background refresh")
    parser.add_argument("--interval-hours", type=float, default=168, help="Watch interval, at least 24 hours")
    options = parser.parse_args()
    if (options.year is not None and not 2022 <= options.year <= datetime.now(timezone.utc).year) or not 24 <= options.interval_hours <= 8760:
        parser.error("Provide a release year from 2022 onward and an interval of 24–8760 hours")
    while True:
        try:
            refresh_available(options.output, options.year)
        except (OSError, ValueError, KeyError, StopIteration, csv.Error, zipfile.BadZipFile) as error:
            if not options.watch:
                raise
            print(f"County market refresh failed; existing snapshot retained: {error}", flush=True)
        if not options.watch:
            break
        time.sleep(options.interval_hours * 3600)


if __name__ == "__main__":
    main()
