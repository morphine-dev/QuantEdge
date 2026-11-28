#!/usr/bin/env python3
"""
QuantEdge Pro v4.8 — Automated Cloud Data Updater
Runs via GitHub Actions (scheduled + manual workflow_dispatch) to refresh:
  1. NFL & CFB schedules, live/final scores, team records & Auto-Discovery from ESPN
     - Uses a 7-day rolling CFB window (4 days back -> 3 days ahead, limit=200)
       so completed games from earlier in the week are never dropped.
  2. Live Hard Rock Bet spreads, totals, moneylines & active NFL player props from The Odds API
  3. Automatic grading of pending Performance Tracker picks once games go FINAL
"""

import json
import os
import re
import urllib.request
import urllib.parse
from datetime import datetime, timezone, timedelta

DATA_FILE = "data.js"
ET_NOW = datetime.now(timezone.utc) - timedelta(hours=5)
CFB_START = (ET_NOW - timedelta(days=4)).strftime("%Y%m%d")
CFB_END = (ET_NOW + timedelta(days=3)).strftime("%Y%m%d")

ESPN_NFL_URL = "https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard"
ESPN_CFB_URL = (
    f"https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard"
    f"?groups=80&limit=200&dates={CFB_START}-{CFB_END}"
)
ODDS_BASE = "https://api.the-odds-api.com/v4/sports"

MARKET_TO_STAT = {
    "player_pass_yds": "Pass Yds",
    "player_rush_yds": "Rush Yds",
    "player_reception_yds": "Rec Yds",
}


def fetch_json(url, timeout=15):
    req = urllib.request.Request(url, headers={"User-Agent": "QuantEdgePro/4.6"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def norm_name(s):
    return re.sub(r"[^a-z0-9]", "", str(s or "").lower())


def load_data_js():
    with open(DATA_FILE, "r", encoding="utf-8") as f:
        raw = f.read()
    marker = "window.QE_DATA = "
    idx = raw.index(marker) + len(marker)
    body = raw[idx:].strip()
    if body.endswith(";"):
        body = body[:-1]
    return json.loads(body)


def save_data_js(payload):
    et_now = datetime.now(timezone.utc) - timedelta(hours=5)
    payload["snapshotTime"] = et_now.strftime("%b %d, %Y • %I:%M %p ET").replace(" 0", " ")
    out = "/* QuantEdge Pro v4.8 — Auto-Updated Slate, HRB Odds, ESPN Headshots & Perf Baseline */\n"
    out += "window.QE_DATA = " + json.dumps(payload, indent=2) + ";\n"
    with open(DATA_FILE, "w", encoding="utf-8") as f:
        f.write(out)


def sync_espn_scoreboard(url, target_games, league):
    updated, added = 0, 0
    try:
        feed = fetch_json(url)
    except Exception as e:
        print(f"[WARN] ESPN {league} fetch failed: {e}")
        return updated, added

    for ev in feed.get("events", []):
        comps = ev.get("competitions", [])
        if not comps:
            continue
        comp = comps[0]
        competitors = comp.get("competitors", [])
        home_c = next((c for c in competitors if c.get("homeAway") == "home"), None)
        away_c = next((c for c in competitors if c.get("homeAway") == "away"), None)
        if not home_c or not away_c:
            continue

        h_team = home_c.get("team", {})
        a_team = away_c.get("team", {})
        h_abbr = h_team.get("abbreviation", "")
        a_abbr = a_team.get("abbreviation", "")
        st_type = ev.get("status", {}).get("type", {})
        status = "final" if st_type.get("completed") else ("live" if st_type.get("state") == "in" else "pre")
        time_lbl = st_type.get("shortDetail", "Scheduled")

        h_rec = (home_c.get("records") or [{}])[0].get("summary", "")
        a_rec = (away_c.get("records") or [{}])[0].get("summary", "")

        existing = next(
            (
                g for g in target_games
                if (g.get("home") == h_abbr and g.get("away") == a_abbr)
                or (
                    h_team.get("shortDisplayName", "").lower() in g.get("homeName", "").lower()
                    and a_team.get("shortDisplayName", "").lower() in g.get("awayName", "").lower()
                )
            ),
            None,
        )

        if existing:
            existing["espnEventId"] = ev.get("id")
            existing["status"] = status
            existing["time"] = time_lbl
            if h_rec:
                existing["homeRec"] = h_rec
            if a_rec:
                existing["awayRec"] = a_rec
            if status != "pre":
                existing["homeScore"] = int(home_c.get("score") or 0)
                existing["awayScore"] = int(away_c.get("score") or 0)
            updated += 1
        else:
            new_game = {
                "id": f"{league.lower()}_{a_abbr.lower()}_{h_abbr.lower()}",
                "espnEventId": ev.get("id"),
                "league": league,
                "time": time_lbl,
                "status": status,
                "away": a_abbr,
                "awayName": a_team.get("displayName", a_abbr),
                "awayRec": a_rec,
                "awayColor": "#" + (a_team.get("color") or "334155"),
                "awayEspnId": int(a_team["id"]) if str(a_team.get("id", "")).isdigit() else None,
                "home": h_abbr,
                "homeName": h_team.get("displayName", h_abbr),
                "homeRec": h_rec,
                "homeColor": "#" + (h_team.get("color") or "334155"),
                "homeEspnId": int(h_team["id"]) if str(h_team.get("id", "")).isdigit() else None,
                "awayScore": int(away_c.get("score") or 0),
                "homeScore": int(home_c.get("score") or 0),
                "hrbSpread": -3.0,
                "hrbTotal": 47.5,
                "hrbAwayML": 130,
                "hrbHomeML": -155,
                "modelSpread": -3.0,
                "modelTotal": 47.5,
                "modelHomeWP": 0.56,
                "injuries": "",
            }
            if league == "NFL":
                new_game["props"] = []
            target_games.append(new_game)
            added += 1

    return updated, added


def sync_hrb_odds(api_key, sport_key, target_games, league, pull_props=False):
    if not api_key:
        print(f"[INFO] No ODDS_API_KEY configured; skipping {league} HRB odds sync.")
        return 0, 0

    params = urllib.parse.urlencode({
        "apiKey": api_key,
        "regions": "us2,us",
        "markets": "h2h,spreads,totals",
        "oddsFormat": "american",
        "bookmakers": "hardrockbet,hardrockbet_fl",
    })
    url = f"{ODDS_BASE}/{sport_key}/odds/?{params}"
    try:
        events = fetch_json(url)
    except Exception as e:
        print(f"[WARN] Odds API {league} fetch failed: {e}")
        return 0, 0

    matched, props_total = 0, 0
    prop_candidates = []

    for ev in events:
        bm = next((b for b in ev.get("bookmakers", []) if "hardrock" in b.get("key", "")), None)
        if not bm:
            continue
        ev_home = ev.get("home_team", "").lower()
        ev_away = ev.get("away_team", "").lower()
        g = next(
            (
                x for x in target_games
                if x.get("homeName", "").split(" ")[-1].lower() in ev_home
                and x.get("awayName", "").split(" ")[-1].lower() in ev_away
            ),
            None,
        )
        if not g:
            continue

        g["oddsEventId"] = ev.get("id")
        for mk in bm.get("markets", []):
            key = mk.get("key")
            outcomes = mk.get("outcomes", [])
            if key == "h2h":
                h = next((o for o in outcomes if o.get("name") == ev.get("home_team")), None)
                a = next((o for o in outcomes if o.get("name") == ev.get("away_team")), None)
                if h and h.get("price") is not None:
                    g["hrbHomeML"] = h["price"]
                if a and a.get("price") is not None:
                    g["hrbAwayML"] = a["price"]
            elif key == "spreads":
                h = next((o for o in outcomes if o.get("name") == ev.get("home_team")), None)
                if h and h.get("point") is not None:
                    g["hrbSpread"] = h["point"]
            elif key == "totals":
                ov = next((o for o in outcomes if o.get("name") == "Over"), None)
                if ov and ov.get("point") is not None:
                    g["hrbTotal"] = ov["point"]
        matched += 1
        if pull_props and g.get("status") != "final":
            prop_candidates.append(g)

    for g in prop_candidates[:6]:
        ev_id = g.get("oddsEventId")
        if not ev_id:
            continue
        p_params = urllib.parse.urlencode({
            "apiKey": api_key,
            "regions": "us2,us",
            "markets": "player_pass_yds,player_rush_yds,player_reception_yds",
            "oddsFormat": "american",
            "bookmakers": "hardrockbet,hardrockbet_fl",
        })
        p_url = f"{ODDS_BASE}/{sport_key}/events/{ev_id}/odds?{p_params}"
        try:
            ev_data = fetch_json(p_url)
        except Exception:
            continue
        bm = next((b for b in ev_data.get("bookmakers", []) if "hardrock" in b.get("key", "")), None)
        if not bm:
            continue

        existing_props = g.get("props", [])
        fresh = []
        seen = set()
        for mk in bm.get("markets", []):
            stat = MARKET_TO_STAT.get(mk.get("key"))
            if not stat:
                continue
            for o in mk.get("outcomes", []):
                if o.get("name") != "Over" or not o.get("description") or o.get("point") is None:
                    continue
                k = f"{norm_name(o['description'])}|{stat}"
                if k in seen:
                    continue
                seen.add(k)
                prev = next((p for p in existing_props if f"{norm_name(p.get('player'))}|{p.get('stat')}" == k), None)
                item = {
                    "id": prev["id"] if prev else f"hrb_{norm_name(o['description'])}_{mk['key']}",
                    "player": o["description"],
                    "team": prev.get("team", "") if prev else "",
                    "stat": stat,
                    "hrb": float(o["point"]),
                    "proj": prev["proj"] if prev else round(float(o["point"]) * 1.035, 1),
                    "odds": o.get("price", -110),
                    "fromLiveHrb": True,
                }
                if prev and "espnId" in prev:
                    item["espnId"] = prev["espnId"]
                if prev and "actual" in prev:
                    item["actual"] = prev["actual"]
                fresh.append(item)

        if fresh:
            g["props"] = fresh
            props_total += len(fresh)

    return matched, props_total


def auto_grade_pending(payload):
    finals = {}
    for g in payload.get("nflGames", []) + payload.get("cfbGames", []):
        if g.get("status") == "final" and g.get("homeScore") is not None and g.get("awayScore") is not None:
            finals[f"{g['away']} @ {g['home']}"] = g

    graded_cnt = 0
    for p in payload.get("perfBaseline", []):
        if p.get("result") != "PEND":
            continue
        g = finals.get(p.get("game"))
        if not g:
            continue
        hs, as_ = g["homeScore"], g["awayScore"]
        pick = p.get("pick", "")
        mkt = p.get("market", "")

        if mkt == "Moneyline":
            team = pick.split()[0]
            if team == g["home"]:
                p["result"] = "W" if hs > as_ else ("L" if hs < as_ else "P")
                graded_cnt += 1
            elif team == g["away"]:
                p["result"] = "W" if as_ > hs else ("L" if as_ < hs else "P")
                graded_cnt += 1
        elif mkt == "Total":
            m = re.search(r"(Over|Under)\s+([0-9.]+)", pick, re.I)
            if m:
                side, line = m.group(1).lower(), float(m.group(2))
                tot = hs + as_
                if tot == line:
                    p["result"] = "P"
                elif (side == "over" and tot > line) or (side == "under" and tot < line):
                    p["result"] = "W"
                else:
                    p["result"] = "L"
                graded_cnt += 1
        elif mkt == "Spread":
            m = re.search(r"^([A-Z&]+)\s+([+-]?[0-9.]+)", pick)
            if m:
                team, spread = m.group(1), float(m.group(2))
                if team == g["home"]:
                    diff = (hs + spread) - as_
                elif team == g["away"]:
                    diff = (as_ + spread) - hs
                else:
                    continue
                p["result"] = "W" if diff > 0 else ("L" if diff < 0 else "P")
                graded_cnt += 1

    return graded_cnt



import math

def american_to_prob(odds):
    o = float(odds or 0)
    if o == 0:
        return 0.5
    return (-o) / (-o + 100.0) if o < 0 else 100.0 / (o + 100.0)

def norm_cdf(z):
    return 0.5 * (1.0 + math.erf(z / math.sqrt(2.0)))

def fmt_spread(s):
    s = float(s)
    if s == 0:
        return "PK"
    return f"+{s:g}" if s > 0 else f"{s:g}"

def eval_game_for_alpha(g, alpha):
    sigma = 14.5 if g.get("league") == "CFB" else 13.45
    mkt_h = american_to_prob(g.get("hrbHomeML", -110))
    mkt_a = american_to_prob(g.get("hrbAwayML", -110))
    novig_h = mkt_h / ((mkt_h + mkt_a) or 1.0)

    blend_h_wp = alpha * float(g.get("modelHomeWP", 0.5)) + (1.0 - alpha) * novig_h
    blend_a_wp = 1.0 - blend_h_wp
    blend_spread = alpha * float(g.get("modelSpread", g.get("hrbSpread", 0))) + (1.0 - alpha) * float(g.get("hrbSpread", 0))
    blend_total = alpha * float(g.get("modelTotal", g.get("hrbTotal", 45))) + (1.0 - alpha) * float(g.get("hrbTotal", 45))

    h_ml_edge = (blend_h_wp - mkt_h) * 100.0
    a_ml_edge = (blend_a_wp - mkt_a) * 100.0
    ml_side = "home" if h_ml_edge >= a_ml_edge else "away"
    ml_team = g["home"] if ml_side == "home" else g["away"]
    ml_odds = g.get("hrbHomeML", -110) if ml_side == "home" else g.get("hrbAwayML", -110)

    hrb_spread = float(g.get("hrbSpread", 0))
    h_cov_p = norm_cdf((hrb_spread - blend_spread) / sigma)
    sp_side = "home" if h_cov_p >= (1.0 - h_cov_p) else "away"
    sp_edge = (max(h_cov_p, 1.0 - h_cov_p) - 0.5238) * 100.0
    sp_team = g["home"] if sp_side == "home" else g["away"]
    sp_line = hrb_spread if sp_side == "home" else -hrb_spread

    hrb_total = float(g.get("hrbTotal", 45))
    over_p = norm_cdf((blend_total - hrb_total) / (sigma * 0.95))
    tot_side = "Over" if over_p >= (1.0 - over_p) else "Under"
    tot_edge = (max(over_p, 1.0 - over_p) - 0.5238) * 100.0

    return {
        "Spread": {"pick": f"{sp_team} {fmt_spread(sp_line)}", "odds": -110, "edge": sp_edge, "team": sp_team, "line": sp_line},
        "Moneyline": {"pick": f"{ml_team} ML", "odds": int(ml_odds), "edge": max(h_ml_edge, a_ml_edge), "team": ml_team},
        "Total": {"pick": f"{tot_side} {hrb_total:g}", "odds": -110, "edge": tot_edge, "side": tot_side, "line": hrb_total},
    }

def auto_log_finals(payload):
    existing = {(p.get("game"), p.get("market")) for p in payload.get("perfBaseline", [])}
    logged = 0
    for g in payload.get("nflGames", []) + payload.get("cfbGames", []):
        if g.get("status") != "final" or g.get("homeScore") is None or g.get("awayScore") is None:
            continue
        game_lbl = f"{g['away']} @ {g['home']}"
        hs, as_ = int(g["homeScore"]), int(g["awayScore"])
        evals = {b: eval_game_for_alpha(g, float(b)) for b in ["1.0", "0.65", "0.35"]}
        for mkt in ["Spread", "Moneyline", "Total"]:
            if (game_lbl, mkt) in existing:
                continue
            qual = [b for b in ["1.0", "0.65", "0.35"] if evals[b][mkt]["edge"] >= 1.5]
            if not qual:
                continue
            ref = evals["0.65" if "0.65" in qual else qual[0]][mkt]
            if mkt == "Moneyline":
                res = "P" if hs == as_ else ("W" if (hs > as_ if ref["team"] == g["home"] else as_ > hs) else "L")
            elif mkt == "Spread":
                diff = (hs + ref["line"]) - as_ if ref["team"] == g["home"] else (as_ + ref["line"]) - hs
                res = "W" if diff > 0 else ("L" if diff < 0 else "P")
            else:
                tot = hs + as_
                res = "P" if tot == ref["line"] else ("W" if ((ref["side"] == "Over" and tot > ref["line"]) or (ref["side"] == "Under" and tot < ref["line"])) else "L")
            payload["perfBaseline"].append({
                "id": f"auto_{g['id']}_{mkt.lower()}",
                "league": g["league"],
                "game": game_lbl,
                "market": mkt,
                "pick": ref["pick"],
                "odds": ref["odds"],
                "stake": 1.0,
                "result": res,
                "blends": qual,
            })
            existing.add((game_lbl, mkt))
            logged += 1
    return logged


def main():
    payload = load_data_js()
    api_key = os.environ.get("ODDS_API_KEY") or payload.get("defaultApiKey", "")

    print(f"CFB Rolling Window: {CFB_START} -> {CFB_END}")
    nfl_u, nfl_a = sync_espn_scoreboard(ESPN_NFL_URL, payload["nflGames"], "NFL")
    cfb_u, cfb_a = sync_espn_scoreboard(ESPN_CFB_URL, payload["cfbGames"], "CFB")
    print(f"ESPN Sync -> NFL: {nfl_u} updated, {nfl_a} added | CFB: {cfb_u} updated, {cfb_a} added")

    nfl_m, nfl_p = sync_hrb_odds(api_key, "americanfootball_nfl", payload["nflGames"], "NFL", pull_props=True)
    cfb_m, _ = sync_hrb_odds(api_key, "americanfootball_ncaaf", payload["cfbGames"], "CFB", pull_props=False)
    print(f"HRB Odds -> NFL: {nfl_m} games, {nfl_p} props | CFB: {cfb_m} games")

    graded = auto_grade_pending(payload)
    logged = auto_log_finals(payload)
    print(f"Auto-graded pending picks: {graded} | Auto-logged new final picks: {logged}")

    save_data_js(payload)
    print(f"Saved {DATA_FILE} at {payload['snapshotTime']}")


if __name__ == "__main__":
    main()
