"""One-time READ-ONLY Striven export: order-level detail for Dec 25 - Jan 1 windows.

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



APPROVED_STATUS_ID = 22  # discovered in the earlier run: 22 = Approved
YEARS = (2023, 2024, 2025)


def ref_name(v):
    return (v or {}).get("Name") if isinstance(v, dict) else None


def main(out_path):
    orders = []
    for y in YEARS:
        start, end = date(y, 12, 25), date(y + 1, 1, 1)
        label = f"{y}-{str(y + 1)[2:]}"
        created, _ = search({"DateCreatedRange": rng(start, end)})
        created_ids = {r["Id"] for r in created}
        approved_on = {}
        d = start
        while d <= end:
            rows, _ = search({"StatusChangedTo": APPROVED_STATUS_ID,
                              "StatusChangedDateRange": rng(d, d)})
            for r in rows:
                approved_on.setdefault(r["Id"], d.isoformat())
            d += timedelta(days=1)
        for oid in sorted(created_ids | set(approved_on)):
            o = request("GET", f"/v1/sales-orders/{oid}")
            lines = []
            for li in o.get("LineItems") or []:
                lines.append({
                    "item": ref_name(li.get("Item")),
                    "description": (li.get("Description") or "")[:300],
                    "qty": li.get("Qty"),
                    "price": li.get("Price"),
                    "group": [{"item": ref_name(g.get("Item")), "qty": g.get("Qty")}
                              for g in (li.get("ItemGroupLineItems") or [])],
                })
            orders.append({
                "window": label,
                "id": oid,
                "number": o.get("OrderNumber"),
                "name": o.get("OrderName"),
                "customer": ref_name(o.get("Customer")),
                "type": ref_name(o.get("Type")),
                "created_by": ref_name(o.get("CreatedBy")),
                "date_created": o.get("DateCreated"),
                "order_date": o.get("OrderDate"),
                "sales_rep": ref_name(o.get("SalesRep")),
                "status_now": ref_name(o.get("Status")),
                "total": o.get("OrderTotal"),
                "is_change_order": o.get("IsChangeOrder"),
                "created_in_window": oid in created_ids,
                "approved_in_window_on": approved_on.get(oid),
                "lines": lines,
            })
    with open(out_path, "w") as f:
        json.dump({"orders": orders, "api_calls": dict(calls)}, f, indent=2)
    print(f"Export written. API calls: {dict(calls)}; orders: {len(orders)}")


if __name__ == "__main__":
    main(sys.argv[1])
