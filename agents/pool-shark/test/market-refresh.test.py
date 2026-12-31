"""Offline tests for Census market refresh validation and publication."""
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
import zipfile

spec = importlib.util.spec_from_file_location(
    "market_refresh", Path(__file__).resolve().parent.parent / "server/market-refresh.py"
)
market = importlib.util.module_from_spec(spec)
spec.loader.exec_module(market)


class MarketRefreshTests(unittest.TestCase):
    def test_county_table_only_and_missing_estimate(self):
        table = b"GEO_ID|B19013_E001|B19013_M001\n0100000US|80000|100\n0500000US01001|50000|120\n0500000US01003|-666666666|-222222222\n"
        self.assertEqual(
            market.read_county_table(table, "B19013_E001", "B19013_M001"),
            {"01001": (50000, 120), "01003": (None, None)},
        )

    def test_latest_release_falls_back_only_for_unavailable_public_release(self):
        missing = HTTPError("https://example.invalid", 404, "missing", {}, None)
        with patch.object(market, "refresh", side_effect=[missing, None]) as fetch:
            market.refresh_available("out", current_year=2026)
            self.assertEqual([call.args for call in fetch.call_args_list], [(2025,"out"),(2024,"out")])
        with patch.object(market, "refresh", side_effect=ValueError("invalid join")) as fetch:
            with self.assertRaises(ValueError):
                market.refresh_available("out", current_year=2026)
            self.assertEqual(fetch.call_count, 1)

    def test_matching_gazetteer_and_atomic_publication(self):
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as archive:
            archive.writestr(
                "2024_Gaz_counties_national.txt",
                "USPS\tGEOID\tNAME\tINTPTLAT\tINTPTLONG \nAL\t01001\tFixture County\t32.5\t-86.6 \n",
            )
        geography = market.read_gazetteer(data.getvalue(), 2024)
        housing = {"01001": (10000, 200)}
        income = {"01001": (50000, 1000)}
        with self.assertRaises(ValueError):
            market.assemble(2024, geography, housing, {})
        with self.assertRaises(ValueError):
            market.assemble(2024, geography, housing, income)
        snapshot = market.assemble(2024, geography, housing, income, require_national=False)
        self.assertEqual(snapshot["counties"][0]["detachedHousingUnits"], 10000)
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "markets.json"
            self.assertTrue(market.publish(snapshot, output))
            original = output.read_bytes()
            self.assertFalse(market.publish(snapshot, output))
            older = {**snapshot, "year": 2023}
            with self.assertRaises(ValueError):
                market.publish(older, output)
            self.assertEqual(output.read_bytes(), original)
            self.assertEqual(json.loads(original), snapshot)
            self.assertEqual(list(Path(directory).iterdir()), [output])


if __name__ == "__main__":
    unittest.main()
