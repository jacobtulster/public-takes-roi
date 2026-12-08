#!/usr/bin/env python3
"""Grade open season top-5 strategy bets from ESPN finals → data/season_strategy.json.

Profit is stored in dollars at a $100 flat stake (matches the Season UI).
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
LEDGER_PATH = ROOT / "data" / "season_strategy.json"

ESPN_PATH = {
    "NBA": "basketball/nba",
    "NHL": "hockey/nhl",
    "NFL": "football/nfl",
    "NCAAF": "football/college-football",
    "CFB": "football/college-football",
    "NCAAB": "basketball/mens-college-basketball",
    "CBB": "basketball/mens-college-basketball",
    "MLB": "baseball/mlb",
    "WNBA": "basketball/wnba",
}

UA = {"User-Agent": "public-takes-roi-season-strategy/1.0 (+espn)"}


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _get_json(url: str) -> dict[str, Any] | None:
    req = urllib.request.Request(url, headers=UA)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, json.JSONDecodeError) as exc:
        print(f"  fetch fail {url}: {exc}")
        return None


def profit_at_100(result: str, price: float | None) -> float | None:
    r = str(result or "").upper()
    if r == "P":
        return 0.0
    if r == "L":
        return -100.0
    if r != "W":
        return None
    try:
        p = float(price) if price is not None else -110.0
    except (TypeError, ValueError):
        p = -110.0
    if p == 0:
        p = -110.0
    if p > 0:
        return round((p / 100.0) * 100.0, 2)
    return round((100.0 / abs(p)) * 100.0, 2)


def grade_ats(team_score: float, opp_score: float, line: float) -> str:
    margin = team_score + line - opp_score
    if abs(margin) < 1e-9:
        return "P"
    return "W" if margin > 0 else "L"


def grade_ml(team_score: float, opp_score: float) -> str:
    if team_score > opp_score:
        return "W"
    if team_score < opp_score:
        return "L"
    return "P"


def empty_ledger() -> dict[str, Any]:
    return {"version": 1, "updatedAt": None, "bets": []}


def load_ledger() -> dict[str, Any]:
    if not LEDGER_PATH.exists():
        return empty_ledger()
    try:
        raw = json.loads(LEDGER_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return empty_ledger()
    if not isinstance(raw, dict):
        return empty_ledger()
    bets = raw.get("bets")
    if not isinstance(bets, list):
        bets = []
    return {"version": 1, "updatedAt": raw.get("updatedAt"), "bets": bets}


def save_ledger(ledger: dict[str, Any]) -> None:
    LEDGER_PATH.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "version": 1,
        "updatedAt": _now_iso(),
        "bets": ledger.get("bets") or [],
    }
    LEDGER_PATH.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def sport_path(bet: dict[str, Any]) -> str | None:
    key = str(bet.get("sportKey") or bet.get("league") or "").upper().strip()
    if key in ESPN_PATH:
        return ESPN_PATH[key]
    league = str(bet.get("league") or "").upper()
    for k, path in ESPN_PATH.items():
        if k in league:
            return path
    return None


def fetch_final_scores(bet: dict[str, Any], cache: dict[str, Any]) -> dict[str, float] | None:
    path = sport_path(bet)
    event_id = str(bet.get("eventId") or "").strip()
    if not path or not event_id:
        return None
    key = f"sum|{path}|{event_id}"
    if key in cache:
        return cache[key]
    url = (
        "https://site.api.espn.com/apis/site/v2/sports/"
        f"{path}/summary?event={urllib.parse.quote(event_id)}"
    )
    payload = _get_json(url)
    time.sleep(0.12)
    if not payload:
        cache[key] = None
        return None
    header = payload.get("header") or {}
    comps = header.get("competitions") or payload.get("competitions") or []
    if not comps:
        cache[key] = None
        return None
    comp = comps[0]
    status = ((comp.get("status") or {}).get("type") or {})
    name = str(status.get("name") or status.get("description") or "").upper()
    completed = bool(status.get("completed")) or name in {
        "STATUS_FINAL",
        "STATUS_FULL_TIME",
    }
    if not completed:
        cache[key] = None
        return None
    competitors = comp.get("competitors") or []
    away = next((c for c in competitors if c.get("homeAway") == "away"), None)
    home = next((c for c in competitors if c.get("homeAway") == "home"), None)
    if not away or not home:
        cache[key] = None
        return None
    try:
        out = {
            "awayScore": float(away.get("score")),
            "homeScore": float(home.get("score")),
            "detail": status.get("detail") or status.get("description") or "Final",
        }
    except (TypeError, ValueError):
        cache[key] = None
        return None
    cache[key] = out
    return out


def grade_bet(bet: dict[str, Any], score: dict[str, Any]) -> bool:
    if str(bet.get("result") or "").upper() in {"W", "L", "P", "V"}:
        return False
    price = bet.get("price")
    try:
        price_f = float(price) if price is not None else None
    except (TypeError, ValueError):
        price_f = None
    if price_f is None:
        # Final game but never got an ESPN market → void (no stake).
        bet["result"] = "V"
        bet["profit"] = 0.0
        bet["awayScore"] = score["awayScore"]
        bet["homeScore"] = score["homeScore"]
        bet["gradedAt"] = _now_iso()
        bet["gradeSource"] = "void"
        bet["gradeDetail"] = score.get("detail")
        if not bet.get("note"):
            bet["note"] = "Void — no ESPN market/price"
        return True
    side = str(bet.get("betSide") or "").lower()
    if side not in {"away", "home"}:
        return False
    ts = score["awayScore"] if side == "away" else score["homeScore"]
    os_ = score["homeScore"] if side == "away" else score["awayScore"]
    mode = str(bet.get("mode") or "").lower()
    if mode == "ats":
        try:
            line = float(bet.get("line"))
        except (TypeError, ValueError):
            return False
        result = grade_ats(ts, os_, line)
    else:
        result = grade_ml(ts, os_)
    profit = profit_at_100(result, price_f)
    if profit is None:
        return False
    bet["result"] = result
    bet["profit"] = profit
    bet["awayScore"] = score["awayScore"]
    bet["homeScore"] = score["homeScore"]
    bet["gradedAt"] = _now_iso()
    bet["gradeSource"] = "espn"
    bet["gradeDetail"] = score.get("detail")
    return True


def main() -> int:
    ledger = load_ledger()
    bets = [b for b in ledger.get("bets") or [] if isinstance(b, dict)]
    cache: dict[str, Any] = {}
    graded = 0
    open_n = 0
    for bet in bets:
        if str(bet.get("result") or "").upper() in {"W", "L", "P", "V"}:
            continue
        open_n += 1
        score = fetch_final_scores(bet, cache)
        if not score:
            continue
        if grade_bet(bet, score):
            graded += 1
            print(
                f"  graded {bet.get('strategy')} {bet.get('betTeamName')} "
                f"→ {bet.get('result')} ${bet.get('profit')} "
                f"({bet.get('awayScore')}-{bet.get('homeScore')})"
            )
    ledger["bets"] = bets
    print(f"Graded {graded}/{open_n} open strategy bets → {LEDGER_PATH}")
    if graded <= 0:
        return 0
    save_ledger(ledger)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
