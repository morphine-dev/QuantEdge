(function () {
  "use strict";

  const DATA = window.QE_DATA;
  const STORE_KEYS = {
    API_KEY: "qe_odds_api_key",
    PROP_EDITS: "qe_hrb_prop_edits_v5",
    PERF: "qe_perf_v54",
    HEADSHOTS: "qe_espn_headshots_v1",
    CLV: "qe_clv_v42",
    SLIP: "qe_slip_v42",
    BANKROLL: "qe_bankroll_v42",
    GH_CFG: "qe_gh_cfg_v1"
  };

  const safeStore = {
    get(key, fallback) {
      try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch (_) { return fallback; }
    },
    set(key, val) {
      try { localStorage.setItem(key, JSON.stringify(val)); } catch (_) {}
    }
  };

  const state = {
    league: "NFL",
    tab: "games",
    alpha: 0.65,
    filter: "all",
    search: "",
    autoLive: true,
    pollTimer: null,
    perfLeague: "ALL",
    perfBlend: "0.65",
    perfGame: "ALL",
    headshots: safeStore.get("qe_espn_headshots_v1", {}),
    rostersFetched: {},
    clvLeague: "ALL",
    bankroll: safeStore.get(STORE_KEYS.BANKROLL, 1000),
    kellyFrac: 0.25,
    apiKey: safeStore.get(STORE_KEYS.API_KEY, DATA.defaultApiKey),
    ghCfg: safeStore.get("qe_gh_cfg_v1", { repo: "", token: "", branch: "main" }),
    propEdits: safeStore.get(STORE_KEYS.PROP_EDITS, {}),
    perf: safeStore.get(STORE_KEYS.PERF, null) || JSON.parse(JSON.stringify(DATA.perfBaseline)),
    clv: safeStore.get(STORE_KEYS.CLV, null) || JSON.parse(JSON.stringify(DATA.clvBaseline)),
    slip: safeStore.get(STORE_KEYS.SLIP, []),
    nflGames: JSON.parse(JSON.stringify(DATA.nflGames)),
    cfbGames: JSON.parse(JSON.stringify(DATA.cfbGames)),
    activeModalGameId: null,
    activeModalTab: "props"
  };

  // ---------- Math Helpers ----------
  function americanToProb(odds) {
    const o = Number(odds);
    if (!o) return 0.5;
    return o < 0 ? (-o) / (-o + 100) : 100 / (o + 100);
  }
  function probToAmerican(p) {
    const clamped = Math.min(0.985, Math.max(0.015, p));
    if (clamped >= 0.5) return Math.round(-(clamped / (1 - clamped)) * 100);
    return Math.round(((1 - clamped) / clamped) * 100);
  }
  function fmtOdds(o) {
    const n = Math.round(Number(o));
    return n > 0 ? `+${n}` : `${n}`;
  }
  function fmtSpread(s) {
    const n = Number(s);
    if (n === 0) return "PK";
    return n > 0 ? `+${n}` : `${n}`;
  }
  function erf(x) {
    const sign = x >= 0 ? 1 : -1;
    x = Math.abs(x);
    const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741, a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
    const t = 1 / (1 + p * x);
    const y = 1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
    return sign * y;
  }
  function normCdf(z) { return 0.5 * (1 + erf(z / Math.SQRT2)); }
  function boxMuller() {
    let u = 0, v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
  }
  function kellyPct(winProb, odds, frac) {
    const o = Number(odds);
    const b = o > 0 ? o / 100 : 100 / (-o);
    const q = 1 - winProb;
    const f = (b * winProb - q) / b;
    return Math.max(0, f * frac);
  }
  function unitProfit(odds, stake, result) {
    if (result === "P" || result === "PEND") return 0;
    if (result === "L") return -Number(stake);
    const o = Number(odds);
    return o > 0 ? Number(stake) * (o / 100) : Number(stake) * (100 / (-o));
  }
  function normName(str) {
    return String(str || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  }
  const ESPN_TEAM_SLUG = { WAS: "wsh" };
  function getHeadshotUrl(p) {
    const k = normName(p.player);
    if (state.headshots[k]) return state.headshots[k];
    if (p.espnId) return `https://a.espncdn.com/i/headshots/nfl/players/full/${p.espnId}.png`;
    return "";
  }
  function renderPlayerPhoto(p, g) {
    const url = getHeadshotUrl(p);
    const bg = p.team === g.home ? g.homeColor : (p.team === g.away ? g.awayColor : "#334155");
    const initials = (p.player || "?").split(" ").map(w => w[0]).slice(0, 2).join("").toUpperCase();
    if (!url) return `<span class="prop-monogram" style="background:${bg}">${initials}</span>`;
    return `<img class="player-headshot" src="${url}" alt="${p.player}" style="border-color:${bg}" data-fallback-abbr="${initials}" data-fallback-color="${bg}" data-fallback-cls="prop-monogram" />`;
  }
  async function ensureGameHeadshots(g) {
    if (!g || g.league !== "NFL") return;
    const teams = [g.away, g.home].filter(Boolean);
    const needed = teams.filter(t => !state.rostersFetched[t]);
    if (!needed.length) return;
    let changed = false;
    await Promise.allSettled(needed.map(async t => {
      state.rostersFetched[t] = true;
      const slug = (ESPN_TEAM_SLUG[t] || t).toLowerCase();
      try {
        const res = await fetch(`https://site.api.espn.com/apis/site/v2/sports/football/nfl/teams/${slug}/roster`);
        if (!res.ok) return;
        const data = await res.json();
        (data.athletes || []).forEach(group => {
          (group.items || []).forEach(ath => {
            const nm = ath.fullName || ath.displayName;
            const href = ath.headshot && ath.headshot.href;
            if (nm && href) {
              state.headshots[normName(nm)] = href;
              changed = true;
            }
          });
        });
      } catch (_) {}
    }));
    if (changed) {
      safeStore.set(STORE_KEYS.HEADSHOTS, state.headshots);
      if (state.activeModalGameId === g.id && !document.getElementById("matchupModal").classList.contains("hidden")) {
        renderModal();
      }
    }
  }


  // ---------- Game Analytics ----------
  function getSigma(league) { return league === "CFB" ? 14.5 : 13.45; }
  function getGames(league) { return league === "CFB" ? state.cfbGames : state.nflGames; }

  function computeGameMetrics(g) {
    const sigma = getSigma(g.league);
    const mktHomeP = americanToProb(g.hrbHomeML);
    const mktAwayP = americanToProb(g.hrbAwayML);
    const vigSum = mktHomeP + mktAwayP;
    const noVigHomeP = mktHomeP / vigSum;

    const blendHomeWP = state.alpha * g.modelHomeWP + (1 - state.alpha) * noVigHomeP;
    const blendAwayWP = 1 - blendHomeWP;
    const blendSpread = state.alpha * g.modelSpread + (1 - state.alpha) * g.hrbSpread;
    const blendTotal = state.alpha * g.modelTotal + (1 - state.alpha) * g.hrbTotal;

    const homeMLEdge = (blendHomeWP - mktHomeP) * 100;
    const awayMLEdge = (blendAwayWP - mktAwayP) * 100;
    const bestMLSide = homeMLEdge >= awayMLEdge ? "home" : "away";
    const bestMLEdge = Math.max(homeMLEdge, awayMLEdge);
    const bestMLTeam = bestMLSide === "home" ? g.home : g.away;
    const bestMLOdds = bestMLSide === "home" ? g.hrbHomeML : g.hrbAwayML;
    const bestMLWP = bestMLSide === "home" ? blendHomeWP : blendAwayWP;

    const spreadDiff = (g.hrbSpread - blendSpread);
    const homeCoverP = normCdf(spreadDiff / sigma);
    const awayCoverP = 1 - homeCoverP;
    const bestSpreadSide = homeCoverP >= awayCoverP ? "home" : "away";
    const bestSpreadP = Math.max(homeCoverP, awayCoverP);
    const bestSpreadEdge = (bestSpreadP - 0.5238) * 100;
    const bestSpreadTeam = bestSpreadSide === "home" ? g.home : g.away;
    const bestSpreadLine = bestSpreadSide === "home" ? g.hrbSpread : -g.hrbSpread;

    const totDiff = blendTotal - g.hrbTotal;
    const overP = normCdf(totDiff / (sigma * 0.95));
    const underP = 1 - overP;
    const bestTotSide = overP >= underP ? "Over" : "Under";
    const bestTotP = Math.max(overP, underP);
    const bestTotEdge = (bestTotP - 0.5238) * 100;

    return {
      blendHomeWP, blendAwayWP, blendSpread, blendTotal,
      homeMLEdge, awayMLEdge, bestMLSide, bestMLEdge, bestMLTeam, bestMLOdds, bestMLWP,
      bestSpreadTeam, bestSpreadLine, bestSpreadP, bestSpreadEdge,
      bestTotSide, bestTotP, bestTotEdge
    };
  }

  function logoUrl(g, side) {
    const abbr = side === "home" ? g.home : g.away;
    if (g.league === "NFL") {
      return `https://a.espncdn.com/i/teamlogos/nfl/500/${abbr.toLowerCase()}.png`;
    }
    const id = side === "home" ? g.homeEspnId : g.awayEspnId;
    return id ? `https://a.espncdn.com/i/teamlogos/ncaa/500/${id}.png` : "";
  }

  function renderLogoImg(url, abbr, color) {
    if (!url) return `<span class="monogram" style="background:${color || "#334155"}">${abbr}</span>`;
    return `<img class="team-logo" src="${url}" alt="${abbr}" data-fallback-abbr="${abbr}" data-fallback-color="${color || "#334155"}" />`;
  }

  function edgeBadge(edge, label) {
    if (edge >= 4.0) return `<span class="edge-badge edge-hot">🔥 +${edge.toFixed(1)}% ${label}</span>`;
    if (edge >= 1.5) return `<span class="edge-badge edge-warm">⚡ +${edge.toFixed(1)}% ${label}</span>`;
    return `<span class="edge-badge edge-pass">⚖️ ${label} PASS</span>`;
  }

  function showToast(msg) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add("hidden"), 2800);
  }

  // ---------- Render: Top 6 Spotlight ----------
  function renderSpotlight() {
    const games = getGames(state.league).filter(g => g.status !== "final");
    const opps = [];
    games.forEach(g => {
      const m = computeGameMetrics(g);
      opps.push({
        gameId: g.id, league: g.league, matchup: `${g.away} @ ${g.home}`,
        market: "Spread", pick: `${m.bestSpreadTeam} ${fmtSpread(m.bestSpreadLine)}`,
        odds: -110, prob: m.bestSpreadP, edge: m.bestSpreadEdge
      });
      opps.push({
        gameId: g.id, league: g.league, matchup: `${g.away} @ ${g.home}`,
        market: "Moneyline", pick: `${m.bestMLTeam} ML`,
        odds: m.bestMLOdds, prob: m.bestMLWP, edge: m.bestMLEdge
      });
      opps.push({
        gameId: g.id, league: g.league, matchup: `${g.away} @ ${g.home}`,
        market: "Total", pick: `${m.bestTotSide} ${g.hrbTotal}`,
        odds: -110, prob: m.bestTotP, edge: m.bestTotEdge
      });
    });
    opps.sort((a, b) => b.edge - a.edge);
    const top6 = opps.slice(0, 6);

    document.getElementById("spotLeagueTag").textContent = `(${state.league} • Active Games)`;
    const strip = document.getElementById("spotlightStrip");
    strip.innerHTML = top6.map(o => {
      const mktCls = "mkt-" + o.market.toLowerCase();
      return `
      <div class="spot-card ${mktCls}">
        <div class="spot-top"><span>${o.matchup}</span><span class="spot-mkt-tag">${o.market}</span></div>
        <div class="spot-pick">${o.pick} <span class="muted">(${fmtOdds(o.odds)})</span></div>
        <div class="spot-bottom">
          ${edgeBadge(o.edge, "EV")}
          <button class="mini-btn" data-act="add-slip" data-league="${o.league}" data-game="${o.matchup}" data-market="${o.market}" data-pick="${o.pick}" data-odds="${o.odds}" data-prob="${o.prob.toFixed(4)}">+ Slip</button>
        </div>
      </div>
    `;
    }).join("");
  }

  // ---------- Render: Games Board ----------
  function renderGames() {
    renderSpotlight();
    const games = getGames(state.league);
    const q = state.search.trim().toLowerCase();

    // Sort: LIVE first, then PRE, then FINAL
    const rank = { live: 0, pre: 1, final: 2 };
    const sorted = [...games].sort((a, b) => (rank[a.status] ?? 1) - (rank[b.status] ?? 1));

    const filtered = sorted.filter(g => {
      const m = computeGameMetrics(g);
      if (state.filter === "evml" && (g.status === "final" || m.bestMLEdge < 1.5)) return false;
      if (state.filter === "active" && g.status === "final") return false;
      if (q) {
        const hay = `${g.away} ${g.awayName} ${g.home} ${g.homeName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const grid = document.getElementById("gamesGrid");
    if (!filtered.length) {
      grid.innerHTML = `<div class="panel-card muted">No games match the current filter.</div>`;
      return;
    }

    grid.innerHTML = filtered.map(g => {
      const m = computeGameMetrics(g);
      const isLive = g.status === "live";
      const isFinal = g.status === "final";
      const statusCls = isLive ? "status-live" : (isFinal ? "status-final" : "status-pre");
      const statusTxt = isLive ? `🔴 LIVE • ${g.time}` : g.time;

      const awaySpread = fmtSpread(-g.hrbSpread);
      const homeSpread = fmtSpread(g.hrbSpread);

      let yardHtml = "";
      if ((isLive || isFinal) && (g.awayYds || g.homeYds)) {
        const totY = (g.awayYds || 0) + (g.homeYds || 0) || 1;
        const aPct = Math.round(((g.awayYds || 0) / totY) * 100);
        yardHtml = `
          <div class="yard-bar-wrap">
            <div class="yard-labels"><span>${g.away} ${g.awayYds} yds</span><span>${g.home} ${g.homeYds} yds</span></div>
            <div class="yard-track"><div class="yard-away" style="width:${aPct}%"></div><div class="yard-home" style="width:${100 - aPct}%"></div></div>
          </div>`;
      }

      const hasAtsPlay = !isFinal && m.bestSpreadEdge >= 1.5;
      const hasTotPlay = !isFinal && m.bestTotEdge >= 1.5;
      const hasMlPlay = !isFinal && m.bestMLEdge >= 1.5;
      const awayIsPick = hasAtsPlay && m.bestSpreadTeam === g.away;
      const homeIsPick = hasAtsPlay && m.bestSpreadTeam === g.home;

      const atsPickStr = `${m.bestSpreadTeam} ${fmtSpread(m.bestSpreadLine)}`;
      const totPickStr = `${m.bestTotSide.toUpperCase()} ${g.hrbTotal}`;

      let picksPanelHtml = "";
      if (!isFinal) {
        picksPanelHtml = `
          <div class="picks-panel">
            <div class="pick-box pick-ats ${hasAtsPlay ? "is-play" : "is-pass"}">
              <div class="pick-box-top">
                <span>${hasAtsPlay ? "🎯 SPREAD PICK" : "SPREAD"}</span>
                <span>${hasAtsPlay ? `+${m.bestSpreadEdge.toFixed(1)}%` : "PASS"}</span>
              </div>
              <div class="pick-box-main">
                <span class="pick-label">${hasAtsPlay ? atsPickStr : `Lean ${atsPickStr}`}</span>
                ${hasAtsPlay ? `<button class="pick-add-btn" data-act="add-slip" data-league="${g.league}" data-game="${g.away} @ ${g.home}" data-market="Spread" data-pick="${atsPickStr}" data-odds="-110" data-prob="${m.bestSpreadP.toFixed(4)}">+ Slip</button>` : ""}
              </div>
            </div>
            <div class="pick-box pick-ou ${hasTotPlay ? "is-play" : "is-pass"}">
              <div class="pick-box-top">
                <span>${hasTotPlay ? "🎯 TOTAL PICK" : "TOTAL"}</span>
                <span>${hasTotPlay ? `+${m.bestTotEdge.toFixed(1)}%` : "PASS"}</span>
              </div>
              <div class="pick-box-main">
                <span class="pick-label">${hasTotPlay ? totPickStr : `Lean ${totPickStr}`}</span>
                ${hasTotPlay ? `<button class="pick-add-btn" data-act="add-slip" data-league="${g.league}" data-game="${g.away} @ ${g.home}" data-market="Total" data-pick="${m.bestTotSide} ${g.hrbTotal}" data-odds="-110" data-prob="${m.bestTotP.toFixed(4)}">+ Slip</button>` : ""}
              </div>
            </div>
          </div>`;
      }

      let mlStripHtml = "";
      if (isFinal) {
        const winner = (g.homeScore > g.awayScore) ? g.home : g.away;
        mlStripHtml = `
          <div class="ml-strip">
            <div class="ml-odds">
              <span class="ml-tag">${g.away} ${fmtOdds(g.hrbAwayML)}</span>
              <span class="ml-tag">${g.home} ${fmtOdds(g.hrbHomeML)}</span>
            </div>
            <span class="edge-badge edge-hot">✅ ${winner} ML WON</span>
          </div>`;
      } else {
        mlStripHtml = `
          <div class="ml-strip ${hasMlPlay ? "has-ev" : ""}">
            <div class="ml-odds">
              ${hasMlPlay
                ? `<span class="ml-pick-pill">ML PICK: ${m.bestMLTeam} ${fmtOdds(m.bestMLOdds)}</span><span class="muted">Win ${(m.bestMLWP * 100).toFixed(0)}% • +${m.bestMLEdge.toFixed(1)}%</span>`
                : `<span class="ml-tag">${g.away} ${fmtOdds(g.hrbAwayML)}</span><span class="ml-tag">${g.home} ${fmtOdds(g.hrbHomeML)}</span><span class="muted">Fair ${fmtOdds(probToAmerican(m.bestMLWP))}</span>`
              }
            </div>
            <div class="ml-actions">
              ${hasMlPlay ? `<button class="pick-add-btn" data-act="add-ml" data-gid="${g.id}">+ ML</button>` : `<span class="edge-badge edge-pass">ML PASS</span>`}
            </div>
          </div>`;
      }

      const injHtml = g.injuries ? `<div class="injury-strip">⚠️ ${g.injuries}</div>` : "";
      const propNote = g.league === "NFL" && g.props && g.props.length ? `🎯 ${g.props.length} Props` : "📊 Model Breakdown";

      return `
        <article class="game-card ${isLive ? "is-live" : ""} ${isFinal ? "is-final" : ""}" data-act="open-game" data-gid="${g.id}">
          <div class="card-meta">
            <span class="status-pill ${statusCls}">${statusTxt}</span>
            <span class="muted">HRB O/U ${g.hrbTotal} • Model ${m.blendTotal.toFixed(1)}</span>
          </div>

          <div class="team-row ${awayIsPick ? "is-pick-side" : ""}">
            <div class="team-left">
              ${renderLogoImg(logoUrl(g, "away"), g.away, g.awayColor)}
              <span class="team-name">${g.awayName}</span>
              <span class="team-rec">${g.awayRec || ""}</span>
              ${awayIsPick ? `<span class="pick-star">★ PICK</span>` : ""}
            </div>
            <div class="team-right">
              <span class="line-chip">${awaySpread}</span>
              ${(isLive || isFinal) ? `<span class="score-val">${g.awayScore}</span>` : ""}
            </div>
          </div>

          <div class="team-row ${homeIsPick ? "is-pick-side" : ""}">
            <div class="team-left">
              ${renderLogoImg(logoUrl(g, "home"), g.home, g.homeColor)}
              <span class="team-name">${g.homeName}</span>
              <span class="team-rec">${g.homeRec || ""}</span>
              ${homeIsPick ? `<span class="pick-star">★ PICK</span>` : ""}
            </div>
            <div class="team-right">
              <span class="line-chip">${homeSpread}</span>
              ${(isLive || isFinal) ? `<span class="score-val">${g.homeScore}</span>` : ""}
            </div>
          </div>

          ${yardHtml}
          ${picksPanelHtml}
          ${mlStripHtml}
          ${injHtml}

          <div class="card-foot">
            <span>Model: ${g.home} ${fmtSpread(m.blendSpread.toFixed(1))}</span>
            <span>${propNote}</span>
          </div>
        </article>
      `;
    }).join("");
  }

  // ---------- Render: Matchup Modal ----------
  function findGameById(gid) {
    return state.nflGames.find(g => g.id === gid) || state.cfbGames.find(g => g.id === gid);
  }

  function openGameModal(gid) {
    const g = findGameById(gid);
    if (!g) return;
    state.activeModalGameId = gid;
    state.activeModalTab = (g.league === "NFL" && g.props && g.props.length) ? "props" : "model";
    renderModal();
    document.getElementById("matchupModal").classList.remove("hidden");
    ensureGameHeadshots(g);
  }

  function renderModal() {
    const g = findGameById(state.activeModalGameId);
    if (!g) return;
    const m = computeGameMetrics(g);

    document.getElementById("modalTitleWrap").innerHTML = `
      <h3>${g.awayName} @ ${g.homeName} ${(g.status === "live" || g.status === "final") ? `(${g.awayScore}–${g.homeScore})` : ""}</h3>
      <div class="muted small">${g.league} • ${g.status === "live" ? "🔴 LIVE " : ""}${g.time} • Hard Rock Bet Exclusive</div>
    `;

    const tabsEl = document.getElementById("modalTabs");
    if (g.league === "NFL") {
      tabsEl.innerHTML = `
        <button class="nav-tab ${state.activeModalTab === "props" ? "active" : ""}" data-act="modal-tab" data-mtab="props">🎯 Player Props (${(g.props || []).length})</button>
        <button class="nav-tab ${state.activeModalTab === "model" ? "active" : ""}" data-act="modal-tab" data-mtab="model">📊 Model &amp; Line Moves</button>
      `;
    } else {
      tabsEl.innerHTML = `<button class="nav-tab active" data-act="modal-tab" data-mtab="model">📊 Model &amp; Line Moves</button>`;
    }

    const body = document.getElementById("modalBody");
    if (state.activeModalTab === "props" && g.league === "NFL") {
      const syncBar = `
        <div class="modal-sync-bar">
          <span class="muted">Pull live active players &amp; exact yardage lines directly from Hard Rock Bet + live ESPN boxscore stats.</span>
          <div style="display:flex;gap:6px;">
            <button class="mini-btn hrb-btn" data-act="pull-game-props" data-gid="${g.id}">⚡ Pull Live HRB Props</button>
            ${g.espnEventId ? `<button class="mini-btn" data-act="pull-game-box" data-gid="${g.id}">🔄 Live Boxscore</button>` : ""}
          </div>
        </div>
      `;
      if (!g.props || !g.props.length) {
        body.innerHTML = syncBar + `<p class="muted">No player props loaded yet. Tap <strong>⚡ Pull Live HRB Props</strong> above to fetch Hard Rock Bet's active board for this game.</p>`;
        return;
      }
      body.innerHTML = syncBar + `
        <div class="props-grid">
          ${g.props.map(p => {
            const hrbLine = state.propEdits[p.id] !== undefined ? Number(state.propEdits[p.id]) : p.hrb;
            const diff = p.proj - hrbLine;
            const lean = diff >= 0 ? "OVER" : "UNDER";
            const sd = Math.max(12, hrbLine * 0.28);
            const winP = normCdf(Math.abs(diff) / sd);
            const edge = (winP - 0.5238) * 100;
            const actualHtml = p.actual !== undefined ? `
              <div style="margin-top:4px;">
                <div class="yard-labels"><span>Live/Final: <strong>${p.actual}</strong> ${p.stat}</span><span>Line: ${hrbLine}</span></div>
                <div class="prog-track"><div class="prog-fill" style="width:${Math.min(100, Math.round((p.actual / Math.max(1, hrbLine)) * 100))}%"></div></div>
              </div>` : "";
            const isPropPlay = edge >= 1.5;
            const bannerCls = isPropPlay ? (lean === "OVER" ? "lean-over" : "lean-under") : "lean-pass";
            return `
              <div class="prop-card ${p.fromLiveHrb ? "live-hrb" : ""}">
                <div class="prop-top">
                  <div class="prop-player">
                    ${renderPlayerPhoto(p, g)}
                    <div>
                      <div style="font-weight:800;font-size:13px;">${p.player}${p.fromLiveHrb ? `<span class="hrb-live-tag">HRB LIVE</span>` : ""}</div>
                      <div class="muted" style="font-size:11px;">${p.team || "Active"} • ${p.stat}</div>
                    </div>
                  </div>
                  ${edgeBadge(edge, lean)}
                </div>
                <div class="prop-pick-banner ${bannerCls}">
                  <span>${isPropPlay ? `🎯 PICK: ${lean} ${hrbLine} ${p.stat}` : `⚖️ PASS (${lean} ${hrbLine})`}</span>
                  <span>${isPropPlay ? `+${edge.toFixed(1)}% EV` : ""}</span>
                </div>
                <div class="prop-nums">
                  <div class="prop-box">
                    <div class="muted">HRB Line</div>
                    <input type="number" step="0.5" value="${hrbLine}" data-act="edit-prop" data-pid="${p.id}" />
                  </div>
                  <div class="prop-box">
                    <div class="muted">Model Proj</div>
                    <div style="font-weight:800;font-size:13px;">${p.proj.toFixed(1)}</div>
                  </div>
                  <div class="prop-box">
                    <div class="muted">Win Prob</div>
                    <div style="font-weight:800;font-size:13px;">${(winP * 100).toFixed(1)}%</div>
                  </div>
                </div>
                ${actualHtml}
                <div style="display:flex;justify-content:flex-end;gap:6px;">
                  <button class="mini-btn" data-act="add-slip" data-league="NFL" data-game="${g.away} @ ${g.home}" data-market="Player Prop" data-pick="${p.player} ${lean} ${hrbLine} ${p.stat}" data-odds="${p.odds || -110}" data-prob="${winP.toFixed(4)}">+ Slip</button>
                </div>
              </div>
            `;
          }).join("")}
        </div>
      `;
    } else {
      body.innerHTML = `
        <div class="table-scroll">
          <table class="data-table">
            <thead>
              <tr><th>Market</th><th>HRB Line</th><th>Model Fair</th><th>Win %</th><th>Edge</th><th>Action</th></tr>
            </thead>
            <tbody>
              <tr>
                <td><strong>Spread</strong></td>
                <td>${m.bestSpreadTeam} ${fmtSpread(m.bestSpreadLine)} (-110)</td>
                <td>${g.home} ${fmtSpread(m.blendSpread.toFixed(1))}</td>
                <td>${(m.bestSpreadP * 100).toFixed(1)}%</td>
                <td>${edgeBadge(m.bestSpreadEdge, "ATS")}</td>
                <td>
                  <button class="mini-btn" data-act="add-slip" data-league="${g.league}" data-game="${g.away} @ ${g.home}" data-market="Spread" data-pick="${m.bestSpreadTeam} ${fmtSpread(m.bestSpreadLine)}" data-odds="-110" data-prob="${m.bestSpreadP.toFixed(4)}">+ Slip</button>
                  <button class="mini-btn" data-act="track-clv" data-league="${g.league}" data-game="${g.away} @ ${g.home}" data-pick="${m.bestSpreadTeam} ${fmtSpread(m.bestSpreadLine)}" data-odds="-110">📊 CLV</button>
                </td>
              </tr>
              <tr>
                <td><strong>Moneyline</strong></td>
                <td>${m.bestMLTeam} ${fmtOdds(m.bestMLOdds)}</td>
                <td>Fair ${fmtOdds(probToAmerican(m.bestMLWP))}</td>
                <td>${(m.bestMLWP * 100).toFixed(1)}%</td>
                <td>${edgeBadge(m.bestMLEdge, "ML")}</td>
                <td>
                  <button class="mini-btn" data-act="add-slip" data-league="${g.league}" data-game="${g.away} @ ${g.home}" data-market="Moneyline" data-pick="${m.bestMLTeam} ML" data-odds="${m.bestMLOdds}" data-prob="${m.bestMLWP.toFixed(4)}">+ Slip</button>
                  <button class="mini-btn" data-act="track-clv" data-league="${g.league}" data-game="${g.away} @ ${g.home}" data-pick="${m.bestMLTeam} ML" data-odds="${m.bestMLOdds}">📊 CLV</button>
                </td>
              </tr>
              <tr>
                <td><strong>Total</strong></td>
                <td>${m.bestTotSide} ${g.hrbTotal} (-110)</td>
                <td>Proj ${m.blendTotal.toFixed(1)}</td>
                <td>${(m.bestTotP * 100).toFixed(1)}%</td>
                <td>${edgeBadge(m.bestTotEdge, "O/U")}</td>
                <td>
                  <button class="mini-btn" data-act="add-slip" data-league="${g.league}" data-game="${g.away} @ ${g.home}" data-market="Total" data-pick="${m.bestTotSide} ${g.hrbTotal}" data-odds="-110" data-prob="${m.bestTotP.toFixed(4)}">+ Slip</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="sub-card">
          <h3>Quick Monte Carlo Jump</h3>
          <p class="muted small">Run 10,000 Box-Muller score simulations for ${g.away} @ ${g.home} (σ = ${getSigma(g.league)}) including key-number 3 &amp; 7 cover probabilities.</p>
          <button class="action-btn hrb-btn" data-act="jump-mc" data-gid="${g.id}">🎲 Simulate This Matchup</button>
        </div>
      `;
    }
  }

  // ---------- Render: Monte Carlo ----------
  function populateMcSelect(forceGid) {
    const games = getGames(state.league);
    const sel = document.getElementById("mcGameSelect");
    const prev = forceGid || sel.value;
    sel.innerHTML = games.map(g => `<option value="${g.id}">${g.away} @ ${g.home} (${g.time})</option>`).join("");
    if (games.some(g => g.id === prev)) sel.value = prev;
    document.getElementById("mcSigmaBadge").textContent = `${state.league} Calibration: σ = ${getSigma(state.league)}`;
    const g = findGameById(sel.value) || games[0];
    if (g) {
      document.getElementById("mcAltSpread").value = g.hrbSpread;
      document.getElementById("mcAltTotal").value = g.hrbTotal;
    }
  }

  function runMonteCarlo() {
    const gid = document.getElementById("mcGameSelect").value;
    const g = findGameById(gid);
    if (!g) return;
    const m = computeGameMetrics(g);
    const altSpread = Number(document.getElementById("mcAltSpread").value);
    const altTotal = Number(document.getElementById("mcAltTotal").value);
    const sigma = getSigma(g.league);
    const N = 10000;
    const meanMargin = -m.blendSpread;

    let homeWin = 0, homeCov = 0, overHit = 0, cov3 = 0, cov7 = 0, sumH = 0, sumA = 0;
    for (let i = 0; i < N; i++) {
      const margin = meanMargin + boxMuller() * sigma;
      const tot = Math.max(6, m.blendTotal + boxMuller() * (sigma * 0.92));
      const hPts = Math.max(0, (tot + margin) / 2);
      const aPts = Math.max(0, (tot - margin) / 2);
      sumH += hPts; sumA += aPts;
      if (hPts > aPts) homeWin++;
      if (hPts + altSpread > aPts) homeCov++;
      if (hPts + aPts > altTotal) overHit++;
      if (hPts - aPts > 3) cov3++;
      if (hPts - aPts > 7) cov7++;
    }

    const rows = [
      { lbl: `${g.home} Moneyline Win`, pct: (homeWin / N) * 100 },
      { lbl: `${g.home} ${fmtSpread(altSpread)} Cover`, pct: (homeCov / N) * 100 },
      { lbl: `Over ${altTotal} Total`, pct: (overHit / N) * 100 },
      { lbl: `${g.home} Win by 4+ (Key 3)`, pct: (cov3 / N) * 100 },
      { lbl: `${g.home} Win by 8+ (Key 7)`, pct: (cov7 / N) * 100 }
    ];

    document.getElementById("mcResults").innerHTML = `
      <div class="kpi-grid">
        <div class="kpi-card"><div class="kpi-lbl">Sim Avg Score</div><div class="kpi-val">${g.away} ${(sumA/N).toFixed(1)} – ${g.home} ${(sumH/N).toFixed(1)}</div></div>
        <div class="kpi-card"><div class="kpi-lbl">${g.home} Win Prob</div><div class="kpi-val pos">${((homeWin/N)*100).toFixed(1)}%</div><div class="kpi-sub">Fair ML: ${fmtOdds(probToAmerican(homeWin/N))}</div></div>
        <div class="kpi-card"><div class="kpi-lbl">${g.home} ${fmtSpread(altSpread)}</div><div class="kpi-val">${((homeCov/N)*100).toFixed(1)}%</div></div>
        <div class="kpi-card"><div class="kpi-lbl">Over ${altTotal}</div><div class="kpi-val">${((overHit/N)*100).toFixed(1)}%</div></div>
      </div>
      <div class="mc-bars">
        ${rows.map(r => `
          <div class="mc-bar-row">
            <span>${r.lbl}</span>
            <div class="mc-track"><div class="mc-fill" style="width:${r.pct.toFixed(1)}%"></div></div>
            <strong>${r.pct.toFixed(1)}%</strong>
          </div>
        `).join("")}
      </div>
    `;
  }

  // ---------- Render: Performance Tracker (Separate NFL & CFB) ----------
  function renderPerf() {
    document.querySelectorAll('[data-act="perf-league"]').forEach(b => {
      b.classList.toggle("active", b.dataset.league === state.perfLeague);
    });

    const blendSel = document.getElementById("perfBlendFilter");
    if (blendSel) blendSel.value = state.perfBlend;

    const matchesBlend = (p) => {
      if (state.perfBlend === "ALL") return true;
      const bs = p.blends || (p.blend ? [String(p.blend)] : ["0.65"]);
      return bs.includes(state.perfBlend);
    };

    const blendFiltered = state.perf.filter(matchesBlend);
    const leagueFiltered = blendFiltered.filter(p => state.perfLeague === "ALL" || p.league === state.perfLeague);
    const gameSel = document.getElementById("perfGameFilter");
    const games = [...new Set(leagueFiltered.map(p => p.game))];
    if (state.perfGame !== "ALL" && !games.includes(state.perfGame)) state.perfGame = "ALL";
    gameSel.innerHTML = `<option value="ALL">All Games (${games.length})</option>` +
      games.map(gm => `<option value="${gm}" ${gm === state.perfGame ? "selected" : ""}>${gm}</option>`).join("");

    const list = leagueFiltered.filter(p => state.perfGame === "ALL" || p.game === state.perfGame);
    let wins = 0, losses = 0, pushes = 0, pend = 0, netUnits = 0, risked = 0;
    const curve = [0];
    const byMarket = {};

    list.forEach(p => {
      const m = p.market || "Other";
      if (!byMarket[m]) byMarket[m] = { w: 0, l: 0, p: 0, units: 0 };
      if (p.result === "W") {
        wins++; byMarket[m].w++;
        const pr = unitProfit(p.odds, p.stake, "W");
        netUnits += pr; byMarket[m].units += pr; risked += Number(p.stake);
        curve.push(netUnits);
      } else if (p.result === "L") {
        losses++; byMarket[m].l++;
        const pr = unitProfit(p.odds, p.stake, "L");
        netUnits += pr; byMarket[m].units += pr; risked += Number(p.stake);
        curve.push(netUnits);
      } else if (p.result === "P") {
        pushes++; byMarket[m].p++;
      } else {
        pend++;
      }
    });

    const graded = wins + losses;
    const hitRate = graded ? (wins / graded) * 100 : 0;
    const roi = risked ? (netUnits / risked) * 100 : 0;

    const nflGraded = blendFiltered.filter(p => p.league === "NFL" && (p.result === "W" || p.result === "L"));
    const nflW = nflGraded.filter(p => p.result === "W").length;
    const nflU = nflGraded.reduce((s, p) => s + unitProfit(p.odds, p.stake, p.result), 0);

    const cfbGraded = blendFiltered.filter(p => p.league === "CFB" && (p.result === "W" || p.result === "L"));
    const cfbW = cfbGraded.filter(p => p.result === "W").length;
    const cfbU = cfbGraded.reduce((s, p) => s + unitProfit(p.odds, p.stake, p.result), 0);

    document.getElementById("perfKpis").innerHTML = `
      <div class="kpi-card">
        <div class="kpi-lbl">Record (${state.perfLeague} • ${state.perfBlend === "ALL" ? "All α" : "α=" + state.perfBlend})</div>
        <div class="kpi-val">${wins}-${losses}${pushes ? `-${pushes}` : ""}</div>
        <div class="kpi-sub">${pend} Pending</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">Hit Rate</div>
        <div class="kpi-val ${hitRate >= 55 ? "pos" : ""}">${hitRate.toFixed(1)}%</div>
        <div class="kpi-sub">${graded} Graded Picks</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">Net Profit</div>
        <div class="kpi-val ${netUnits >= 0 ? "pos" : "neg"}">${netUnits >= 0 ? "+" : ""}${netUnits.toFixed(2)}u</div>
        <div class="kpi-sub">ROI: ${roi >= 0 ? "+" : ""}${roi.toFixed(1)}%</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">🏈 NFL Split</div>
        <div class="kpi-val ${nflU >= 0 ? "pos" : "neg"}">${nflW}-${nflGraded.length - nflW}</div>
        <div class="kpi-sub">${nflU >= 0 ? "+" : ""}${nflU.toFixed(2)}u</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">🎓 CFB Split</div>
        <div class="kpi-val ${cfbU >= 0 ? "pos" : "neg"}">${cfbW}-${cfbGraded.length - cfbW}</div>
        <div class="kpi-sub">${cfbU >= 0 ? "+" : ""}${cfbU.toFixed(2)}u</div>
      </div>
    `;

    const mRows = Object.entries(byMarket).map(([k, v]) => {
      const g = v.w + v.l;
      const pct = g ? ((v.w / g) * 100).toFixed(1) : "0.0";
      return `<tr>
        <td><strong>${k}</strong></td>
        <td>${v.w}-${v.l}${v.p ? `-${v.p}` : ""}</td>
        <td>${pct}%</td>
        <td class="${v.units >= 0 ? "pos" : "neg"}">${v.units >= 0 ? "+" : ""}${v.units.toFixed(2)}u</td>
      </tr>`;
    }).join("");
    document.getElementById("perfMarketTable").innerHTML = `
      <thead><tr><th>Market</th><th>W-L</th><th>Hit %</th><th>Units</th></tr></thead>
      <tbody>${mRows || `<tr><td colspan="4" class="muted">No picks in this filter</td></tr>`}</tbody>
    `;

    document.getElementById("perfLogCount").textContent = `Showing ${list.length} picks`;
    document.getElementById("perfLogTable").innerHTML = `
      <thead><tr><th>League</th><th>α Blend</th><th>Game</th><th>Market</th><th>Pick</th><th>Odds</th><th>Units</th><th>Grade</th><th></th></tr></thead>
      <tbody>
        ${[...list].reverse().map(p => {
          const pr = unitProfit(p.odds, p.stake, p.result);
          return `<tr>
            <td><span class="line-chip">${p.league}</span></td>
            <td class="muted">${(p.blends || [p.blend || "0.65"]).join(", ")}</td>
            <td>${p.game}</td>
            <td>${p.market}</td>
            <td><strong>${p.pick}</strong></td>
            <td>${fmtOdds(p.odds)}</td>
            <td class="${pr > 0 ? "pos" : (pr < 0 ? "neg" : "muted")}">${p.result === "PEND" ? `${p.stake}u` : `${pr >= 0 ? "+" : ""}${pr.toFixed(2)}u`}</td>
            <td>
              <div class="grade-btns">
                ${["W", "L", "P", "PEND"].map(g => `<button class="g-btn ${p.result === g ? "active-" + g : ""}" data-act="perf-grade" data-pid="${p.id}" data-res="${g}">${g === "PEND" ? "Pend" : g}</button>`).join("")}
              </div>
            </td>
            <td><button class="g-btn" data-act="perf-del" data-pid="${p.id}" title="Delete">✕</button></td>
          </tr>`;
        }).join("")}
      </tbody>
    `;
    drawPerfChart(curve);
  }

  function drawPerfChart(points) {
    const canvas = document.getElementById("perfChart");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);

    const pad = 28;
    const minV = Math.min(0, ...points);
    const maxV = Math.max(1, ...points);
    const range = maxV - minV || 1;
    const xStep = (W - pad * 2) / Math.max(1, points.length - 1);

    const yZero = H - pad - ((0 - minV) / range) * (H - pad * 2);
    ctx.strokeStyle = "rgba(148,163,184,0.28)";
    ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(pad, yZero); ctx.lineTo(W - pad, yZero); ctx.stroke();
    ctx.setLineDash([]);

    ctx.strokeStyle = "#10b981";
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    points.forEach((v, i) => {
      const x = pad + i * xStep;
      const y = H - pad - ((v - minV) / range) * (H - pad * 2);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();

    const last = points[points.length - 1] || 0;
    ctx.fillStyle = last >= 0 ? "#34d399" : "#f87171";
    ctx.font = "bold 12px sans-serif";
    ctx.fillText(`${last >= 0 ? "+" : ""}${last.toFixed(2)}u`, W - pad - 52, 18);
  }

  // ---------- Render: CLV Tracker ----------
  function renderClv() {
    document.querySelectorAll('[data-act="clv-league"]').forEach(b => {
      b.classList.toggle("active", b.dataset.league === state.clvLeague);
    });
    const list = state.clv.filter(c => state.clvLeague === "ALL" || c.league === state.clvLeague);
    const clvs = list.map(c => (americanToProb(c.closeOdds) - americanToProb(c.entryOdds)) * 100);
    const avg = clvs.length ? clvs.reduce((a, b) => a + b, 0) / clvs.length : 0;
    const beat = clvs.filter(v => v > 0).length;

    document.getElementById("clvKpis").innerHTML = `
      <div class="kpi-card"><div class="kpi-lbl">Tracked Bets</div><div class="kpi-val">${list.length}</div></div>
      <div class="kpi-card"><div class="kpi-lbl">Avg CLV Edge</div><div class="kpi-val ${avg >= 0 ? "pos" : "neg"}">${avg >= 0 ? "+" : ""}${avg.toFixed(2)}%</div></div>
      <div class="kpi-card"><div class="kpi-lbl">Beat Close %</div><div class="kpi-val pos">${list.length ? ((beat / list.length) * 100).toFixed(0) : 0}%</div></div>
    `;

    document.getElementById("clvTable").innerHTML = `
      <thead><tr><th>League</th><th>Game</th><th>Pick</th><th>Entry HRB</th><th>Close Line</th><th>CLV %</th><th></th></tr></thead>
      <tbody>
        ${list.map((c, idx) => {
          const clv = clvs[idx];
          return `<tr>
            <td><span class="line-chip">${c.league}</span></td>
            <td>${c.game}</td>
            <td><strong>${c.pick}</strong></td>
            <td>${fmtOdds(c.entryOdds)}</td>
            <td><input type="number" style="width:70px;background:#0b0f17;color:#fff;border:1px solid #26324a;border-radius:4px;padding:2px 4px;" value="${c.closeOdds}" data-act="clv-close" data-cid="${c.id}" /></td>
            <td class="${clv >= 0 ? "pos" : "neg"}">${clv >= 0 ? "+" : ""}${clv.toFixed(2)}%</td>
            <td><button class="g-btn" data-act="clv-del" data-cid="${c.id}">✕</button></td>
          </tr>`;
        }).join("")}
      </tbody>
    `;
  }

  // ---------- Render: Bet Slip ----------
  function renderSlip() {
    document.getElementById("slipCount").textContent = state.slip.length;
    document.getElementById("bankrollInput").value = state.bankroll;
    const itemsEl = document.getElementById("slipItems");
    const footEl = document.getElementById("slipFooter");

    if (!state.slip.length) {
      itemsEl.innerHTML = `<p class="muted small">Your bet slip is empty. Tap <strong>+ ML</strong> or <strong>+ Slip</strong> on any card to calculate Fractional Kelly stakes.</p>`;
      footEl.innerHTML = "";
      return;
    }

    let totalStake = 0, totalEv = 0;
    itemsEl.innerHTML = state.slip.map((s, i) => {
      const kPct = kellyPct(s.prob, s.odds, state.kellyFrac);
      const stake = Math.round(state.bankroll * kPct);
      const o = Number(s.odds);
      const dec = o > 0 ? 1 + o / 100 : 1 + 100 / (-o);
      const ev = stake * (s.prob * dec - 1);
      totalStake += stake; totalEv += ev;
      return `
        <div class="slip-card">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong>${s.pick} (${fmtOdds(s.odds)})</strong>
            <button class="g-btn" data-act="rm-slip" data-idx="${i}">✕</button>
          </div>
          <div class="muted small">${s.league} • ${s.game} • ${s.market}</div>
          <div style="display:flex;justify-content:space-between;margin-top:6px;">
            <span>Kelly: <strong>$${stake}</strong> (${(kPct * 100).toFixed(1)}%)</span>
            <span class="${ev >= 0 ? "pos" : "neg"}">EV: ${ev >= 0 ? "+" : ""}$${ev.toFixed(2)}</span>
          </div>
        </div>
      `;
    }).join("");

    footEl.innerHTML = `
      <div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:8px;">
        <span>Total Risk: <strong>$${totalStake}</strong></span>
        <span class="pos">Exp. Value: <strong>+$${totalEv.toFixed(2)}</strong></span>
      </div>
      <div style="display:flex;gap:8px;">
        <button class="action-btn hrb-btn" style="flex:1;" data-act="log-slip-perf">📈 Log All to Tracker</button>
        <button class="action-btn" data-act="clear-slip">Clear</button>
      </div>
    `;
  }


  // ---------- AUTO-LOG & AUTO-GRADE COMPLETED GAMES ----------
  function computeMetricsForAlpha(g, alphaVal) {
    const prevAlpha = state.alpha;
    state.alpha = alphaVal;
    const m = computeGameMetrics(g);
    state.alpha = prevAlpha;
    return m;
  }

  function autoLogAndGradeFinals() {
    let changed = false;
    const allGames = [...state.nflGames, ...state.cfbGames];
    const finalsMap = {};
    allGames.forEach(g => {
      if (g.status === "final" && g.homeScore !== undefined && g.awayScore !== undefined) {
        finalsMap[`${g.away} @ ${g.home}`] = g;
      }
    });

    // 1. Grade any existing PEND picks whose game is now FINAL
    state.perf.forEach(p => {
      if (p.result !== "PEND") return;
      const g = finalsMap[p.game];
      if (!g) return;
      const hs = Number(g.homeScore), as = Number(g.awayScore);
      if (p.market === "Moneyline") {
        const tm = (p.pick || "").split(" ")[0];
        if (tm === g.home) { p.result = hs > as ? "W" : (hs < as ? "L" : "P"); changed = true; }
        else if (tm === g.away) { p.result = as > hs ? "W" : (as < hs ? "L" : "P"); changed = true; }
      } else if (p.market === "Total") {
        const m = (p.pick || "").match(/(Over|Under)\s+([0-9.]+)/i);
        if (m) {
          const side = m[1].toLowerCase(), line = Number(m[2]), tot = hs + as;
          p.result = tot === line ? "P" : ((side === "over" && tot > line) || (side === "under" && tot < line) ? "W" : "L");
          changed = true;
        }
      } else if (p.market === "Spread") {
        const m = (p.pick || "").match(/^([A-Z&]+)\s+([+-]?[0-9.]+)/);
        if (m) {
          const tm = m[1], sp = Number(m[2]);
          const diff = tm === g.home ? (hs + sp) - as : (tm === g.away ? (as + sp) - hs : null);
          if (diff !== null) { p.result = diff > 0 ? "W" : (diff < 0 ? "L" : "P"); changed = true; }
        }
      }
    });

    // 2. Auto-log qualifying +EV model picks (Spread, Moneyline, Total) for any FINAL game not yet logged
    const existingKeys = new Set(state.perf.map(p => `${p.game}|${p.market}`));
    Object.entries(finalsMap).forEach(([gameLbl, g]) => {
      const m10 = computeMetricsForAlpha(g, 1.0);
      const m65 = computeMetricsForAlpha(g, 0.65);
      const m35 = computeMetricsForAlpha(g, 0.35);
      const hs = Number(g.homeScore), as = Number(g.awayScore);

      const candidates = [
        {
          mkt: "Spread",
          blends: [
            ...(m10.bestSpreadEdge >= 1.5 ? ["1.0"] : []),
            ...(m65.bestSpreadEdge >= 1.5 ? ["0.65"] : []),
            ...(m35.bestSpreadEdge >= 1.5 ? ["0.35"] : [])
          ],
          ref: m65.bestSpreadEdge >= 1.5 ? m65 : m10,
          build: (m) => {
            const diff = m.bestSpreadTeam === g.home ? (hs + m.bestSpreadLine) - as : (as + m.bestSpreadLine) - hs;
            return {
              pick: `${m.bestSpreadTeam} ${fmtSpread(m.bestSpreadLine)}`,
              odds: -110,
              result: diff > 0 ? "W" : (diff < 0 ? "L" : "P")
            };
          }
        },
        {
          mkt: "Moneyline",
          blends: [
            ...(m10.bestMLEdge >= 1.5 ? ["1.0"] : []),
            ...(m65.bestMLEdge >= 1.5 ? ["0.65"] : []),
            ...(m35.bestMLEdge >= 1.5 ? ["0.35"] : [])
          ],
          ref: m65.bestMLEdge >= 1.5 ? m65 : m10,
          build: (m) => {
            const won = m.bestMLTeam === g.home ? hs > as : as > hs;
            return {
              pick: `${m.bestMLTeam} ML`,
              odds: m.bestMLOdds,
              result: hs === as ? "P" : (won ? "W" : "L")
            };
          }
        },
        {
          mkt: "Total",
          blends: [
            ...(m10.bestTotEdge >= 1.5 ? ["1.0"] : []),
            ...(m65.bestTotEdge >= 1.5 ? ["0.65"] : []),
            ...(m35.bestTotEdge >= 1.5 ? ["0.35"] : [])
          ],
          ref: m65.bestTotEdge >= 1.5 ? m65 : m10,
          build: (m) => {
            const tot = hs + as;
            const hit = (m.bestTotSide === "Over" && tot > g.hrbTotal) || (m.bestTotSide === "Under" && tot < g.hrbTotal);
            return {
              pick: `${m.bestTotSide} ${g.hrbTotal}`,
              odds: -110,
              result: tot === g.hrbTotal ? "P" : (hit ? "W" : "L")
            };
          }
        }
      ];

      candidates.forEach(c => {
        if (!c.blends.length || existingKeys.has(`${gameLbl}|${c.mkt}`)) return;
        const built = c.build(c.ref);
        state.perf.push({
          id: `auto_${g.id}_${c.mkt.toLowerCase()}`,
          league: g.league,
          game: gameLbl,
          market: c.mkt,
          pick: built.pick,
          odds: built.odds,
          stake: 1.0,
          result: built.result,
          blends: c.blends
        });
        existingKeys.add(`${gameLbl}|${c.mkt}`);
        changed = true;
      });
    });

    if (changed) {
      safeStore.set(STORE_KEYS.PERF, state.perf);
      if (state.tab === "perf") renderPerf();
    }
  }

  // ---------- REAL-TIME ESPN BOXSCORE & PLAYER STAT SYNC ----------
  async function syncGameBoxscore(g) {
    if (!g || !g.espnEventId) return;
    const sportPath = g.league === "CFB" ? "college-football" : "nfl";
    try {
      const res = await fetch(`https://site.api.espn.com/apis/site/v2/sports/football/${sportPath}/summary?event=${g.espnEventId}`);
      if (!res.ok) return;
      const sum = await res.json();

      // Update live team total yards
      if (sum.boxscore && sum.boxscore.teams) {
        sum.boxscore.teams.forEach(t => {
          const abbr = t.team && t.team.abbreviation;
          const ydsStat = (t.statistics || []).find(s => s.name === "totalYards");
          if (ydsStat && ydsStat.displayValue) {
            const val = parseInt(ydsStat.displayValue, 10);
            if (!Number.isNaN(val)) {
              if (abbr === g.home) g.homeYds = val;
              else if (abbr === g.away) g.awayYds = val;
            }
          }
        });
      }

      // Update live NFL player prop actual yards from ESPN boxscore
      if (g.league === "NFL" && g.props && g.props.length && sum.boxscore && sum.boxscore.players) {
        const liveMap = {}; // key: normName + "|" + statType
        sum.boxscore.players.forEach(teamBlock => {
          (teamBlock.statistics || []).forEach(cat => {
            const catName = (cat.name || "").toLowerCase();
            const statLabel = catName === "passing" ? "Pass Yds" : (catName === "rushing" ? "Rush Yds" : (catName === "receiving" ? "Rec Yds" : null));
            if (!statLabel) return;
            const ydsIdx = (cat.labels || []).findIndex(l => l.toUpperCase() === "YDS");
            if (ydsIdx === -1) return;
            (cat.athletes || []).forEach(a => {
              const pname = a.athlete && a.athlete.displayName;
              const val = parseInt((a.stats || [])[ydsIdx], 10);
              if (pname && !Number.isNaN(val)) {
                liveMap[`${normName(pname)}|${statLabel}`] = val;
              }
            });
          });
        });

        g.props.forEach(p => {
          const k = `${normName(p.player)}|${p.stat}`;
          if (liveMap[k] !== undefined) p.actual = liveMap[k];
        });
      }
    } catch (_) {}
  }

  // ---------- REAL-TIME ESPN SCOREBOARD + AUTO-DISCOVERY ----------
  function fmtEspnDate(d) {
    return d.getFullYear().toString() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
  }
  function getFastCfbUrls() {
    const now = new Date();
    const yest = new Date(now.getTime() - 86400000);
    return [
      "https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard?groups=80&limit=100",
      `https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard?groups=80&limit=100&dates=${fmtEspnDate(yest)}`
    ];
  }
  function getRollingCfbUrl() {
    const now = new Date();
    const start = new Date(now.getTime() - 4 * 86400000);
    const end = new Date(now.getTime() + 3 * 86400000);
    return `https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard?groups=80&limit=200&dates=${fmtEspnDate(start)}-${fmtEspnDate(end)}`;
  }
  async function fetchJsonWithTimeout(url, ms) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), ms);
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(t);
    }
  }

  async function syncLiveScores(silent) {
    const btn = document.getElementById("btnSyncLive");
    if (!silent && btn) btn.textContent = "⏳ Syncing...";
    let updated = 0, added = 0;
    const liveToBoxSync = [];

    try {
      const [cfbTodayUrl, cfbYestUrl] = getFastCfbUrls();
      const [nflRes, cfbTodayRes, cfbYestRes, cfbRollRes] = await Promise.allSettled([
        fetchJsonWithTimeout("https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard", 15000),
        fetchJsonWithTimeout(cfbTodayUrl, 15000),
        fetchJsonWithTimeout(cfbYestUrl, 15000),
        fetchJsonWithTimeout(getRollingCfbUrl(), 15000)
      ]);

      const processFeed = (res, targetArr, league) => {
        if (res.status !== "fulfilled" || !res.value || !res.value.events) return;
        res.value.events.forEach(ev => {
          const comp = ev.competitions && ev.competitions[0];
          if (!comp) return;
          const homeC = comp.competitors.find(c => c.homeAway === "home");
          const awayC = comp.competitors.find(c => c.homeAway === "away");
          if (!homeC || !awayC) return;

          const hAbbr = homeC.team.abbreviation;
          const aAbbr = awayC.team.abbreviation;
          const stType = ev.status && ev.status.type ? ev.status.type : {};
          const status = stType.completed ? "final" : (stType.state === "in" ? "live" : "pre");
          const timeLbl = stType.shortDetail || "Scheduled";
          const hRec = homeC.records && homeC.records[0] ? homeC.records[0].summary : "";
          const aRec = awayC.records && awayC.records[0] ? awayC.records[0].summary : "";

          const hId = homeC.team.id ? String(homeC.team.id) : "";
          const aId = awayC.team.id ? String(awayC.team.id) : "";
          let existing = targetArr.find(g =>
            (hId && aId && String(g.homeEspnId || "") === hId && String(g.awayEspnId || "") === aId) ||
            (g.home === hAbbr && g.away === aAbbr) ||
            (g.homeName.toLowerCase().includes((homeC.team.shortDisplayName || "").toLowerCase()) &&
             g.awayName.toLowerCase().includes((awayC.team.shortDisplayName || "").toLowerCase()))
          );

          if (existing) {
            existing.espnEventId = ev.id;
            existing.status = status;
            existing.time = timeLbl;
            if (hRec) existing.homeRec = hRec;
            if (aRec) existing.awayRec = aRec;
            if (status !== "pre") {
              existing.homeScore = Number(homeC.score || 0);
              existing.awayScore = Number(awayC.score || 0);
            }
            if (status === "live") liveToBoxSync.push(existing);
            updated++;
          } else {
            const newG = {
              id: `${league.toLowerCase()}_${aAbbr.toLowerCase()}_${hAbbr.toLowerCase()}`,
              espnEventId: ev.id, league, time: timeLbl, status,
              away: aAbbr, awayName: awayC.team.displayName, awayRec: aRec, awayColor: "#" + (awayC.team.color || "334155"), awayEspnId: awayC.team.id,
              home: hAbbr, homeName: homeC.team.displayName, homeRec: hRec, homeColor: "#" + (homeC.team.color || "334155"), homeEspnId: homeC.team.id,
              awayScore: Number(awayC.score || 0), homeScore: Number(homeC.score || 0),
              hrbSpread: -3.0, hrbTotal: 47.5, hrbAwayML: 130, hrbHomeML: -155,
              modelSpread: -3.0, modelTotal: 47.5, modelHomeWP: 0.56, injuries: "", props: []
            };
            targetArr.push(newG);
            if (status === "live") liveToBoxSync.push(newG);
            added++;
          }
        });
      };

      processFeed(nflRes, state.nflGames, "NFL");
      processFeed(cfbRollRes, state.cfbGames, "CFB");
      processFeed(cfbYestRes, state.cfbGames, "CFB");
      processFeed(cfbTodayRes, state.cfbGames, "CFB");

      // Fetch real-time boxscore yards & live player stats for active live games (up to 6 at once)
      if (liveToBoxSync.length) {
        await Promise.allSettled(liveToBoxSync.slice(0, 6).map(g => syncGameBoxscore(g)));
      }

      autoLogAndGradeFinals();
      document.getElementById("syncStatus").textContent = `🟢 Live • ${new Date().toLocaleTimeString()}`;
      if (!silent) showToast(`Live Sync: ${updated} updated, ${added} discovered`);
      renderGames();
      if (!document.getElementById("matchupModal").classList.contains("hidden")) renderModal();
    } catch (_) {
      document.getElementById("syncStatus").textContent = `Snapshot • ${DATA.snapshotTime}`;
      if (!silent) showToast("Live ESPN sync timed out — using verified snapshot");
    } finally {
      if (!silent && btn) btn.textContent = "🔄 Sync Now";
    }
  }

  // ---------- REAL-TIME HARD ROCK BET GAME LINES + PLAYER PROPS ----------
  const MARKET_TO_STAT = {
    player_pass_yds: "Pass Yds",
    player_rush_yds: "Rush Yds",
    player_reception_yds: "Rec Yds"
  };

  async function pullSingleGameHrbProps(g) {
    if (!state.apiKey || !g || g.league !== "NFL") return 0;
    try {
      // Ensure we have the Odds API eventId for this game
      if (!g.oddsEventId) {
        const listRes = await fetch(`https://api.the-odds-api.com/v4/sports/americanfootball_nfl/events?apiKey=${encodeURIComponent(state.apiKey)}`);
        if (listRes.ok) {
          const evs = await listRes.json();
          const match = evs.find(ev =>
            ev.home_team.toLowerCase().includes(g.homeName.split(" ").pop().toLowerCase()) &&
            ev.away_team.toLowerCase().includes(g.awayName.split(" ").pop().toLowerCase())
          );
          if (match) g.oddsEventId = match.id;
        }
      }
      if (!g.oddsEventId) return 0;

      const url = `https://api.the-odds-api.com/v4/sports/americanfootball_nfl/events/${g.oddsEventId}/odds?apiKey=${encodeURIComponent(state.apiKey)}&regions=us2,us&markets=player_pass_yds,player_rush_yds,player_reception_yds&oddsFormat=american&bookmakers=hardrockbet,hardrockbet_fl`;
      const res = await fetch(url);
      if (!res.ok) return 0;
      const evData = await res.json();
      const bm = (evData.bookmakers || []).find(b => b.key.includes("hardrock"));
      if (!bm || !bm.markets) return 0;

      const existingProps = g.props || [];
      const freshProps = [];
      const seen = new Set();

      bm.markets.forEach(mk => {
        const stat = MARKET_TO_STAT[mk.key];
        if (!stat) return;
        (mk.outcomes || []).forEach(o => {
          if (o.name !== "Over" || !o.description || o.point === undefined) return;
          const key = `${normName(o.description)}|${stat}`;
          if (seen.has(key)) return;
          seen.add(key);

          const prev = existingProps.find(p => `${normName(p.player)}|${p.stat}` === key);
          freshProps.push({
            id: prev ? prev.id : `hrb_${normName(o.description)}_${mk.key}`,
            player: o.description,
            team: prev ? prev.team : "",
            stat,
            hrb: Number(o.point),
            proj: prev ? prev.proj : Number((Number(o.point) * 1.035).toFixed(1)),
            odds: o.price || -110,
            actual: prev ? prev.actual : undefined,
            fromLiveHrb: true
          });
        });
      });

      if (freshProps.length) {
        g.props = freshProps; // Replace with active, live HRB roster props so injured/wrong-team players vanish
        return freshProps.length;
      }
      return 0;
    } catch (_) {
      return 0;
    }
  }

  async function syncHardRockOdds() {
    if (!state.apiKey) {
      document.getElementById("apiModal").classList.remove("hidden");
      return;
    }
    const btn = document.getElementById("btnSyncHrb");
    btn.textContent = "⚡ Pulling HRB...";
    const sportKey = state.league === "CFB" ? "americanfootball_ncaaf" : "americanfootball_nfl";
    const url = `https://api.the-odds-api.com/v4/sports/${sportKey}/odds/?apiKey=${encodeURIComponent(state.apiKey)}&regions=us2,us&markets=h2h,spreads,totals&oddsFormat=american&bookmakers=hardrockbet,hardrockbet_fl`;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);

    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const events = await res.json();
      const target = getGames(state.league);
      let matched = 0;
      const propTargets = [];

      events.forEach(ev => {
        const bm = (ev.bookmakers || []).find(b => b.key.includes("hardrock"));
        if (!bm) return;
        const g = target.find(x =>
          ev.home_team.toLowerCase().includes(x.homeName.split(" ").pop().toLowerCase()) &&
          ev.away_team.toLowerCase().includes(x.awayName.split(" ").pop().toLowerCase())
        );
        if (!g) return;
        g.oddsEventId = ev.id;

        bm.markets.forEach(mk => {
          if (mk.key === "h2h") {
            const h = mk.outcomes.find(o => o.name === ev.home_team);
            const a = mk.outcomes.find(o => o.name === ev.away_team);
            if (h) g.hrbHomeML = h.price;
            if (a) g.hrbAwayML = a.price;
          } else if (mk.key === "spreads") {
            const h = mk.outcomes.find(o => o.name === ev.home_team);
            if (h && h.point !== undefined) g.hrbSpread = h.point;
          } else if (mk.key === "totals") {
            const ov = mk.outcomes.find(o => o.name === "Over");
            if (ov && ov.point !== undefined) g.hrbTotal = ov.point;
          }
        });
        matched++;
        if (g.league === "NFL" && g.status !== "final") propTargets.push(g);
      });

      // Pull live HRB player props for up to 6 upcoming NFL games
      let propsSynced = 0;
      if (state.league === "NFL" && propTargets.length) {
        const counts = await Promise.all(propTargets.slice(0, 6).map(g => pullSingleGameHrbProps(g)));
        propsSynced = counts.reduce((a, b) => a + b, 0);
      }

      const msg = state.league === "NFL"
        ? `HRB Synced: ${matched} games & ${propsSynced} live player props`
        : `HRB Synced: ${matched} CFB games`;
      document.getElementById("syncStatus").textContent = msg;
      showToast(msg);
      renderGames();
      if (!document.getElementById("matchupModal").classList.contains("hidden")) renderModal();
    } catch (err) {
      showToast(`HRB API sync failed (${err.message}) — keeping verified lines`);
    } finally {
      clearTimeout(timer);
      btn.textContent = "⚡ Sync HRB";
    }
  }


  // ---------- GITHUB ACTIONS CLOUD REBUILD (workflow_dispatch) ----------
  function detectGitHubRepo() {
    if (state.ghCfg && state.ghCfg.repo) return state.ghCfg.repo;
    const host = window.location.hostname || "";
    if (host.endsWith(".github.io")) {
      const owner = host.replace(".github.io", "");
      const seg = (window.location.pathname || "/").split("/").filter(Boolean)[0] || "";
      if (owner && seg) return `${owner}/${seg}`;
    }
    return "";
  }

  async function triggerGitHubRebuild() {
    const repo = (state.ghCfg && state.ghCfg.repo ? state.ghCfg.repo : detectGitHubRepo()).trim();
    const token = (state.ghCfg && state.ghCfg.token ? state.ghCfg.token : "").trim();
    if (!repo || !token) {
      document.getElementById("apiKeyInput").value = state.apiKey;
      document.getElementById("ghRepoInput").value = repo;
      document.getElementById("ghTokenInput").value = token;
      document.getElementById("apiModal").classList.remove("hidden");
      showToast("Enter your GitHub repo & Fine-Grained PAT to enable 1-tap rebuild");
      return;
    }

    const btn = document.getElementById("btnRebuildGh");
    if (btn) btn.textContent = "🚀 Dispatching...";
    try {
      const url = `https://api.github.com/repos/${repo}/actions/workflows/update.yml/dispatches`;
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Accept": "application/vnd.github+json",
          "Authorization": `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ ref: state.ghCfg.branch || "main" })
      });
      if (res.status === 204 || res.ok) {
        document.getElementById("syncStatus").textContent = "🚀 Cloud Rebuild Triggered (~45s)";
        showToast("GitHub Actions rebuild started! Refresh in ~45–60s for fresh data.js.");
      } else {
        const errTxt = await res.text();
        showToast(`GitHub Error (${res.status}): check repo name & Actions Write PAT`);
        console.warn("GitHub dispatch failed:", res.status, errTxt);
      }
    } catch (err) {
      showToast(`GitHub request failed: ${err.message}`);
    } finally {
      if (btn) btn.textContent = "🚀 Rebuild Data";
    }
  }

  function startAutoLive() {
    clearInterval(state.pollTimer);
    if (!state.autoLive) return;
    state.pollTimer = setInterval(() => {
      if (!document.hidden) syncLiveScores(true);
    }, 30000);
  }

  // ---------- Document-Level Event Delegation ----------
  document.addEventListener("click", async e => {
    const el = e.target.closest("[data-act]");
    if (!el) return;
    const act = el.dataset.act;

    if (act === "set-league") {
      state.league = el.dataset.league;
      document.querySelectorAll('[data-act="set-league"]').forEach(b => b.classList.toggle("active", b.dataset.league === state.league));
      renderGames();
      populateMcSelect();
    } else if (act === "set-tab") {
      state.tab = el.dataset.tab;
      document.querySelectorAll(".nav-tab[data-tab]").forEach(b => b.classList.toggle("active", b.dataset.tab === state.tab));
      document.querySelectorAll(".tab-panel").forEach(p => p.classList.toggle("active", p.id === `tab-${state.tab}`));
      if (state.tab === "mc") { populateMcSelect(); runMonteCarlo(); }
      if (state.tab === "perf") renderPerf();
      if (state.tab === "clv") renderClv();
    } else if (act === "set-filter") {
      state.filter = el.dataset.filter;
      document.querySelectorAll('[data-act="set-filter"]').forEach(b => b.classList.toggle("active", b.dataset.filter === state.filter));
      renderGames();
    } else if (act === "toggle-autolive") {
      state.autoLive = !state.autoLive;
      el.classList.toggle("on", state.autoLive);
      el.textContent = state.autoLive ? "🟢 Live: 30s" : "⏸ Live: Off";
      if (state.autoLive) { syncLiveScores(true); startAutoLive(); } else clearInterval(state.pollTimer);
    } else if (act === "add-ml") {
      e.stopPropagation();
      const g = findGameById(el.dataset.gid);
      if (!g) return;
      const m = computeGameMetrics(g);
      state.slip.push({ league: g.league, game: `${g.away} @ ${g.home}`, market: "Moneyline", pick: `${m.bestMLTeam} ML`, odds: m.bestMLOdds, prob: m.bestMLWP });
      safeStore.set(STORE_KEYS.SLIP, state.slip);
      renderSlip();
      showToast(`Added ${m.bestMLTeam} ML to Kelly Slip`);
    } else if (act === "add-slip") {
      e.stopPropagation();
      state.slip.push({
        league: el.dataset.league, game: el.dataset.game, market: el.dataset.market,
        pick: el.dataset.pick, odds: Number(el.dataset.odds), prob: Number(el.dataset.prob)
      });
      safeStore.set(STORE_KEYS.SLIP, state.slip);
      renderSlip();
      showToast(`Added ${el.dataset.pick} to Kelly Slip`);
    } else if (act === "open-game") {
      openGameModal(el.dataset.gid);
    } else if (act === "pull-game-props") {
      const g = findGameById(el.dataset.gid);
      if (!g) return;
      el.textContent = "⏳ Pulling...";
      const cnt = await pullSingleGameHrbProps(g);
      renderModal();
      showToast(cnt ? `Loaded ${cnt} live Hard Rock Bet props for ${g.away} @ ${g.home}` : "No live HRB props posted yet for this game");
    } else if (act === "pull-game-box") {
      const g = findGameById(el.dataset.gid);
      if (!g) return;
      el.textContent = "⏳ Updating...";
      await syncGameBoxscore(g);
      renderModal();
      showToast(`Updated live ESPN boxscore for ${g.away} @ ${g.home}`);
    } else if (act === "close-modal" || (act === "close-modal-bg" && e.target.id === "matchupModal")) {
      document.getElementById("matchupModal").classList.add("hidden");
    } else if (act === "modal-tab") {
      state.activeModalTab = el.dataset.mtab;
      renderModal();
    } else if (act === "jump-mc") {
      document.getElementById("matchupModal").classList.add("hidden");
      state.tab = "mc";
      document.querySelectorAll(".nav-tab[data-tab]").forEach(b => b.classList.toggle("active", b.dataset.tab === "mc"));
      document.querySelectorAll(".tab-panel").forEach(p => p.classList.toggle("active", p.id === "tab-mc"));
      populateMcSelect(el.dataset.gid);
      runMonteCarlo();
    } else if (act === "run-mc") {
      runMonteCarlo();
    } else if (act === "perf-league") {
      state.perfLeague = el.dataset.league;
      state.perfGame = "ALL";
      renderPerf();
    } else if (act === "perf-grade") {
      const item = state.perf.find(p => p.id === el.dataset.pid);
      if (item) {
        item.result = el.dataset.res;
        safeStore.set(STORE_KEYS.PERF, state.perf);
        renderPerf();
      }
    } else if (act === "perf-del") {
      state.perf = state.perf.filter(p => p.id !== el.dataset.pid);
      safeStore.set(STORE_KEYS.PERF, state.perf);
      renderPerf();
    } else if (act === "perf-add-pick") {
      const f = document.getElementById("perfAddForm");
      const fd = new FormData(f);
      if (!fd.get("game") || !fd.get("pick")) { showToast("Enter Game and Pick first"); return; }
      state.perf.push({
        id: "u_" + Date.now(), league: fd.get("league"), blends: [fd.get("blend") || String(state.alpha)], game: fd.get("game").trim(),
        market: fd.get("market"), pick: fd.get("pick").trim(),
        odds: Number(fd.get("odds") || -110), stake: Number(fd.get("stake") || 1), result: fd.get("result")
      });
      safeStore.set(STORE_KEYS.PERF, state.perf);
      f.reset();
      renderPerf();
      showToast("Pick logged to Performance Tracker");
    } else if (act === "perf-reset") {
      state.perf = JSON.parse(JSON.stringify(DATA.perfBaseline));
      safeStore.set(STORE_KEYS.PERF, state.perf);
      renderPerf();
      showToast("Performance baseline restored");
    } else if (act === "track-clv") {
      state.clv.push({
        id: "clv_" + Date.now(), league: el.dataset.league, game: el.dataset.game,
        pick: el.dataset.pick, entryOdds: Number(el.dataset.odds), closeOdds: Number(el.dataset.odds)
      });
      safeStore.set(STORE_KEYS.CLV, state.clv);
      showToast(`Added ${el.dataset.pick} to CLV Tracker`);
    } else if (act === "clv-league") {
      state.clvLeague = el.dataset.league;
      renderClv();
    } else if (act === "clv-del") {
      state.clv = state.clv.filter(c => c.id !== el.dataset.cid);
      safeStore.set(STORE_KEYS.CLV, state.clv);
      renderClv();
    } else if (act === "toggle-slip") {
      document.getElementById("slipDrawer").classList.toggle("hidden");
    } else if (act === "rm-slip") {
      state.slip.splice(Number(el.dataset.idx), 1);
      safeStore.set(STORE_KEYS.SLIP, state.slip);
      renderSlip();
    } else if (act === "clear-slip") {
      state.slip = [];
      safeStore.set(STORE_KEYS.SLIP, state.slip);
      renderSlip();
    } else if (act === "log-slip-perf") {
      state.slip.forEach((s, i) => {
        state.perf.push({
          id: "sl_" + Date.now() + "_" + i, league: s.league, blends: [String(state.alpha)], game: s.game,
          market: s.market, pick: s.pick, odds: s.odds, stake: 1.0, result: "PEND"
        });
      });
      safeStore.set(STORE_KEYS.PERF, state.perf);
      state.slip = [];
      safeStore.set(STORE_KEYS.SLIP, state.slip);
      renderSlip();
      showToast("Slip picks logged to Performance Tracker as Pending");
    } else if (act === "sync-live") {
      syncLiveScores(false);
    } else if (act === "sync-hrb") {
      document.getElementById("apiModal").classList.add("hidden");
      syncHardRockOdds();
    } else if (act === "open-api") {
      document.getElementById("apiKeyInput").value = state.apiKey;
      document.getElementById("ghRepoInput").value = detectGitHubRepo();
      document.getElementById("ghTokenInput").value = (state.ghCfg && state.ghCfg.token) || "";
      document.getElementById("apiModal").classList.remove("hidden");
    } else if (act === "save-gh") {
      state.ghCfg = {
        repo: document.getElementById("ghRepoInput").value.trim().replace(/^https?:\/\/github\.com\//, "").replace(/\/$/, ""),
        token: document.getElementById("ghTokenInput").value.trim(),
        branch: "main"
      };
      safeStore.set(STORE_KEYS.GH_CFG, state.ghCfg);
      showToast("GitHub Cloud Rebuild settings saved");
    } else if (act === "rebuild-gh") {
      if (!document.getElementById("apiModal").classList.contains("hidden")) {
        const rVal = document.getElementById("ghRepoInput").value.trim().replace(/^https?:\/\/github\.com\//, "").replace(/\/$/, "");
        const tVal = document.getElementById("ghTokenInput").value.trim();
        if (rVal || tVal) {
          state.ghCfg = { repo: rVal, token: tVal, branch: "main" };
          safeStore.set(STORE_KEYS.GH_CFG, state.ghCfg);
        }
        document.getElementById("apiModal").classList.add("hidden");
      }
      triggerGitHubRebuild();
    } else if (act === "close-api" || (act === "close-api-bg" && e.target.id === "apiModal")) {
      document.getElementById("apiModal").classList.add("hidden");
    } else if (act === "save-api") {
      state.apiKey = document.getElementById("apiKeyInput").value.trim();
      safeStore.set(STORE_KEYS.API_KEY, state.apiKey);
      document.getElementById("apiModal").classList.add("hidden");
      showToast("The Odds API key saved");
    } else if (act === "reset-prop-edits") {
      state.propEdits = {};
      safeStore.set(STORE_KEYS.PROP_EDITS, state.propEdits);
      if (!document.getElementById("matchupModal").classList.contains("hidden")) renderModal();
      showToast("Manual HRB prop edits reset");
    }
  });

  document.addEventListener("change", e => {
    const el = e.target.closest("[data-act]");
    if (!el) return;
    const act = el.dataset.act;
    if (act === "set-alpha") {
      state.alpha = Number(el.value);
      renderGames();
      if (!document.getElementById("matchupModal").classList.contains("hidden")) renderModal();
    } else if (act === "mc-select-game") {
      const g = findGameById(el.value);
      if (g) {
        document.getElementById("mcAltSpread").value = g.hrbSpread;
        document.getElementById("mcAltTotal").value = g.hrbTotal;
      }
      runMonteCarlo();
    } else if (act === "perf-blend-filter") {
      state.perfBlend = el.value;
      state.perfGame = "ALL";
      renderPerf();
    } else if (act === "perf-game-filter") {
      state.perfGame = el.value;
      renderPerf();
    } else if (act === "set-kelly") {
      state.kellyFrac = Number(el.value);
      renderSlip();
    } else if (act === "clv-close") {
      const item = state.clv.find(c => c.id === el.dataset.cid);
      if (item) {
        item.closeOdds = Number(el.value);
        safeStore.set(STORE_KEYS.CLV, state.clv);
        renderClv();
      }
    }
  });

  document.addEventListener("input", e => {
    const el = e.target.closest("[data-act]");
    if (!el) return;
    const act = el.dataset.act;
    if (act === "search-team") {
      state.search = el.value;
      renderGames();
    } else if (act === "set-bankroll") {
      state.bankroll = Math.max(50, Number(el.value) || 1000);
      safeStore.set(STORE_KEYS.BANKROLL, state.bankroll);
      renderSlip();
    } else if (act === "edit-prop") {
      const pid = el.dataset.pid;
      const val = Number(el.value);
      if (!Number.isNaN(val) && val > 0) {
        state.propEdits[pid] = val;
        safeStore.set(STORE_KEYS.PROP_EDITS, state.propEdits);
        renderModal();
      }
    }
  });

  document.addEventListener("error", e => {
    const img = e.target;
    if (img.tagName === "IMG" && img.dataset.fallbackAbbr) {
      const span = document.createElement("span");
      span.className = img.dataset.fallbackCls || "monogram";
      span.style.background = img.dataset.fallbackColor || "#334155";
      span.textContent = img.dataset.fallbackAbbr;
      img.replaceWith(span);
    }
  }, true);

  // ---------- Init & Immediate Real-Time Sync ----------
  renderGames();
  renderSlip();
  populateMcSelect();
  syncLiveScores(true);
  startAutoLive();
})();
