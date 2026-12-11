"""One-time READ-ONLY Striven report: quotes created / approved between Dec 25 and Jan 1.

Uses only POST /v1/sales-orders/search and GET /v1/sales-orders/{id}. Never writes to Striven.
Prints no business figures (this repository is public); the aggregated result is written to
the path given as argv[1] and encrypted by the workflow before it leaves the runner.
"""

import base64
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from datetime import date, timedelta

BASE = os.environ.get("STRIVEN_BASE_URL", "https://api.striven.com").rstrip("/")
CLIENT_ID = os.environ["STRIVEN_CLIENT_ID"]
SECRET = os.environ["STRIVEN_CLIENT_SECRET"]
LAST_WINDOW_START_YEAR = 2025  # Dec 25 2025 - Jan 1 2026 is the latest completed window
STATUS_PROBE_MAX_ID = 60
UA = "Mozilla/5.0 StrivenOperationsOS/0.1"

_token = {"value": None}
calls = Counter()


def token():
    if _token["value"]:
        return _token["value"]
    body = urllib.parse.urlencode({"grant_type": "client_credentials", "ClientId": CLIENT_ID})
    basic = base64.b64encode(f"{CLIENT_ID}:{SECRET}".encode()).decode()
    req = urllib.request.Request(
        f"{BASE}/accesstoken",
        data=body.encode(),
        method="POST",
        headers={
            "Accept": "application/json",
            "User-Agent": UA,
            "Content-Type": "application/x-www-form-urlencoded",
            "Authorization": f"Basic {basic}",
        },
    )
    with urllib.request.urlopen(req, timeout=60) as r:
        _token["value"] = json.load(r)["access_token"]
    return _token["value"]


def pascal(obj):
    """Striven responds in camelCase; normalise keys to the PascalCase used in its spec."""
    if isinstance(obj, dict):
        return {(k[:1].upper() + k[1:]): pascal(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [pascal(v) for v in obj]
    return obj


def request(method, path, body=None):
    assert method == "GET" or (method == "POST" and path.endswith("/search")), "read-only"
    for attempt in range(6):
        req = urllib.request.Request(
            f"{BASE}{path}",
            data=None if body is None else json.dumps(body).encode(),
            method=method,
            headers={
                "Accept": "application/json",
                "User-Agent": UA,
                "Authorization": f"Bearer {token()}",
                **({"Content-Type": "application/json"} if body is not None else {}),
            },
        )
        try:
            calls[method] += 1
            with urllib.request.urlopen(req, timeout=120) as r:
                return pascal(json.load(r))
        except urllib.error.HTTPError as e:
            if e.code == 401:
                _token["value"] = None
            elif e.code not in (429, 500, 502, 503, 504):
                msg = e.read()[:300].decode("utf-8", "replace")
                print(f"HTTP {e.code} on {method} {path} body={json.dumps(body)[:200]} -> {msg}",
                      file=sys.stderr)
                raise
            time.sleep(min(60, 2 ** attempt * 2))
        except urllib.error.URLError:
            time.sleep(min(60, 2 ** attempt * 2))
    raise RuntimeError(f"giving up on {method} {path}")


def search(params, page_size=1000, max_pages=50):
    rows, total = [], None
    for page in range(max_pages):
        res = request("POST", "/v1/sales-orders/search",
                      {**params, "PageIndex": page, "PageSize": page_size})
        total = res.get("TotalCount", total)
        data = res.get("Data") or []
        rows.extend(data)
        if len(data) < page_size or (total is not None and len(rows) >= total):
            break
    return rows, total


def count(params):
    _, total = search(params, page_size=1, max_pages=1)
    return total or 0


def rng(d_from, d_to):
    return {"DateFrom": f"{d_from.isoformat()}T00:00:00", "DateTo": f"{d_to.isoformat()}T23:59:59"}


_detail_cache = {}


def detail(order_id):
    if order_id not in _detail_cache:
        d = request("GET", f"/v1/sales-orders/{order_id}")
        _detail_cache[order_id] = {
            "total": float(d.get("OrderTotal") or 0),
            "type": (d.get("Type") or {}).get("Name"),
            "status": (d.get("Status") or {}).get("Name"),
            "is_change_order": bool(d.get("IsChangeOrder")),
            "order_date": d.get("OrderDate"),
        }
    return _detail_cache[order_id]


def money(rows):
    return round(sum(detail(r["Id"])["total"] for r in rows), 2)


def main(out_path):
    # 1. Earliest record in the tenant.
    all_time = {"DateCreatedRange": rng(date(1995, 1, 1), date(2026, 12, 31))}
    attempts = [
        {**all_time, "SortExpression": "DateCreated", "SortOrder": 1},
        {"SortExpression": "DateCreated", "SortOrder": 1},
        all_time,
        {},
    ]
    first, total_all, base = [], None, {}
    for i, params in enumerate(attempts):
        res = request("POST", "/v1/sales-orders/search", {**params, "PageIndex": 0, "PageSize": 1})
        data = res.get("Data") if isinstance(res, dict) else None
        # Shape-only diagnostics: no business values are printed.
        print(f"probe {i}: type={type(res).__name__} "
              f"keys={sorted(res)[:10] if isinstance(res, dict) else None} "
              f"rows={len(data) if isinstance(data, list) else None}")
        if data:
            first, total_all, base = data, res.get("TotalCount"), params
            break
    if not first:
        raise SystemExit("No sales orders returned by any probe")
    if "SortExpression" not in base:
        # Sorting unsupported: find earliest by scanning year by year.
        for y in range(1995, 2027):
            rows, _ = search({"DateCreatedRange": rng(date(y, 1, 1), date(y, 12, 31))}, 1000, 50)
            if rows:
                first = [min(rows, key=lambda r: r["DateCreated"])]
                break
    earliest = first[0]["DateCreated"][:10]
    earliest_year = int(earliest[:4])

    # 2. Status id -> name map: names from the most recent orders, ids validated via probing.
    status_names = {}
    for sort_order in (2, 1):
        recent, _ = search({**all_time, "SortExpression": "DateCreated",
                            "SortOrder": sort_order}, 1000, 5)
        for r in recent:
            s = r.get("Status") or {}
            if s.get("Id") is not None:
                status_names[s["Id"]] = s.get("Name")
    status_ids = set(status_names)
    print(f"statuses seen on orders: {sorted(status_names.items())}")
    for sid in range(1, STATUS_PROBE_MAX_ID + 1):
        if sid in status_ids:
            continue
        try:
            if count({"StatusChangedTo": sid,
                      "StatusChangedDateRange": all_time["DateCreatedRange"]}) > 0:
                status_ids.add(sid)
        except urllib.error.HTTPError as e:
            if e.code != 400:
                raise
    print(f"status ids in use: {sorted(status_ids)}")
    status_ids = sorted(status_ids)
    approved_ids = [s for s in status_ids if "approv" in (status_names.get(s) or "").lower()]

    windows = []
    for y in range(earliest_year - 1, LAST_WINDOW_START_YEAR + 1):
        start, end = date(y, 12, 25), date(y + 1, 1, 1)
        if end.isoformat() < earliest:
            continue
        w = {"window": f"{start.isoformat()} to {end.isoformat()}"}

        created, _ = search({"DateCreatedRange": rng(start, end)})
        w["created_count"] = len(created)
        w["created_value"] = money(created)
        w["created_by_current_status"] = dict(Counter((r.get("Status") or {}).get("Name") for r in created))
        w["created_by_type"] = dict(Counter(detail(r["Id"])["type"] for r in created))
        w["created_change_orders"] = sum(detail(r["Id"])["is_change_order"] for r in created)
        by_day = defaultdict(lambda: {"count": 0, "value": 0.0})
        for r in created:
            day = r["DateCreated"][:10]
            by_day[day]["count"] += 1
            by_day[day]["value"] = round(by_day[day]["value"] + detail(r["Id"])["total"], 2)
        w["created_by_day"] = dict(sorted(by_day.items()))

        # Every status change that happened inside the window (counts only).
        w["status_changes_in_window"] = {}
        for sid in status_ids:
            n = count({"StatusChangedTo": sid, "StatusChangedDateRange": rng(start, end)})
            if n:
                w["status_changes_in_window"][f"{sid}:{status_names.get(sid)}"] = n

        # Approvals in the window: count, value, per day.
        approved_rows = {}
        approved_by_day = {}
        for sid in approved_ids:
            rows, _ = search({"StatusChangedTo": sid, "StatusChangedDateRange": rng(start, end)})
            for r in rows:
                approved_rows[r["Id"]] = r
            d = start
            while d <= end:
                n = count({"StatusChangedTo": sid, "StatusChangedDateRange": rng(d, d)})
                approved_by_day[d.isoformat()] = approved_by_day.get(d.isoformat(), 0) + n
                d += timedelta(days=1)
        w["approved_count"] = len(approved_rows)
        w["approved_value"] = money(approved_rows.values())
        w["approved_by_day"] = approved_by_day
        created_ids = {r["Id"] for r in created}
        w["approved_that_were_also_created_in_window"] = len(created_ids & set(approved_rows))

        # Baseline: Nov 1 - Dec 24 of the same year, scaled to an 8-day window (counts only).
        b_start, b_end = date(y, 11, 1), date(y, 12, 24)
        days = (b_end - b_start).days + 1
        if b_end.isoformat() >= earliest:
            bc = count({"DateCreatedRange": rng(b_start, b_end)})
            ba = sum(count({"StatusChangedTo": s, "StatusChangedDateRange": rng(b_start, b_end)})
                     for s in approved_ids)
            w["baseline_nov1_dec24"] = {
                "days": days, "created": bc, "approved": ba,
                "created_per_8_days": round(bc * 8 / days, 1),
                "approved_per_8_days": round(ba * 8 / days, 1),
            }
        windows.append(w)

    result = {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "total_sales_orders_in_tenant": total_all,
        "earliest_order_created": earliest,
        "status_names": {str(k): status_names.get(k) for k in status_ids},
        "approved_status_ids": approved_ids,
        "windows": windows,
        "api_calls": dict(calls),
    }
    with open(out_path, "w") as f:
        json.dump(result, f, indent=2)
    print(f"Report written. API calls: {dict(calls)}; windows: {len(windows)}")


if __name__ == "__main__":
    main(sys.argv[1])
