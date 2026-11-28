(function () {
  "use strict";

  const DATA = window.QE_DATA;
  const STORE_KEYS = {
    API_KEY: "qe_odds_api_key",
    PROP_EDITS: "qe_hrb_prop_edits_v5",
    PERF: "qe_perf_v52",
    CLV: "qe_clv_v42",
    SLIP: "qe_slip_v42",
    BANKROLL: "qe_bankroll_v42"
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
    perfLeague: "ALL",
    perfGame: "ALL",
    clvLeague: "ALL",
    bankroll: safeStore.get(STORE_KEYS.BANKROLL, 1000),
    kellyFrac: 0.25,
    apiKey: safeStore.get(STORE_KEYS.API_KEY, DATA.defaultApiKey),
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

    // Spread cover probability
    const spreadDiff = (g.hrbSpread - blendSpread); // positive favors home covering hrbSpread
    const homeCoverP = normCdf(spreadDiff / sigma);
    const awayCoverP = 1 - homeCoverP;
    const bestSpreadSide = homeCoverP >= awayCoverP ? "home" : "away";
    const bestSpreadP = Math.max(homeCoverP, awayCoverP);
    const bestSpreadEdge = (bestSpreadP - 0.5238) * 100;
    const bestSpreadTeam = bestSpreadSide === "home" ? g.home : g.away;
    const bestSpreadLine = bestSpreadSide === "home" ? g.hrbSpread : -g.hrbSpread;

    // Total over/under probability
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
    strip.innerHTML = top6.map(o => `
      <div class="spot-card">
        <div class="spot-top"><span>${o.matchup}</span><span>${o.market}</span></div>
        <div class="spot-pick">${o.pick} <span class="muted">(${fmtOdds(o.odds)})</span></div>
        <div class="spot-bottom">
          ${edgeBadge(o.edge, "EV")}
          <button class="mini-btn" data-act="add-slip" data-league="${o.league}" data-game="${o.matchup}" data-market="${o.market}" data-pick="${o.pick}" data-odds="${o.odds}" data-prob="${o.prob.toFixed(4)}">+ Slip</button>
        </div>
      </div>
    `).join("");
  }

  // ---------- Render: Games Board ----------
  function renderGames() {
    renderSpotlight();
    const games = getGames(state.league);
    const q = state.search.trim().toLowerCase();

    const filtered = games.filter(g => {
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
      const statusTxt = isLive ? `🔴 ${g.time}` : g.time;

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
          <div class="ml-strip">
            <div class="ml-odds">
              <span class="ml-tag ${m.bestMLSide === "away" && m.bestMLEdge >= 1.5 ? "best" : ""}">${g.away} ${fmtOdds(g.hrbAwayML)}</span>
              <span class="ml-tag ${m.bestMLSide === "home" && m.bestMLEdge >= 1.5 ? "best" : ""}">${g.home} ${fmtOdds(g.hrbHomeML)}</span>
              <span class="muted">Win ${(m.bestMLWP * 100).toFixed(0)}% (Fair ${fmtOdds(probToAmerican(m.bestMLWP))})</span>
            </div>
            <div class="ml-actions">
              ${edgeBadge(m.bestMLEdge, "ML")}
              <button class="mini-btn" data-act="add-ml" data-gid="${g.id}">+ ML</button>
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

          <div class="team-row">
            <div class="team-left">
              ${renderLogoImg(logoUrl(g, "away"), g.away, g.awayColor)}
              <span class="team-name">${g.awayName}</span>
              <span class="team-rec">${g.awayRec || ""}</span>
            </div>
            <div class="team-right">
              <span class="line-chip">${awaySpread}</span>
              ${(isLive || isFinal) ? `<span class="score-val">${g.awayScore}</span>` : ""}
            </div>
          </div>

          <div class="team-row">
            <div class="team-left">
              ${renderLogoImg(logoUrl(g, "home"), g.home, g.homeColor)}
              <span class="team-name">${g.homeName}</span>
              <span class="team-rec">${g.homeRec || ""}</span>
            </div>
            <div class="team-right">
              <span class="line-chip">${homeSpread}</span>
              ${(isLive || isFinal) ? `<span class="score-val">${g.homeScore}</span>` : ""}
            </div>
          </div>

          ${yardHtml}
          ${mlStripHtml}
          ${injHtml}

          <div class="card-foot">
            <span>Model: ${g.home} ${fmtSpread(m.blendSpread.toFixed(1))}</span>
            <span>${edgeBadge(m.bestSpreadEdge, m.bestSpreadTeam)}</span>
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
  }

  function renderModal() {
    const g = findGameById(state.activeModalGameId);
    if (!g) return;
    const m = computeGameMetrics(g);

    document.getElementById("modalTitleWrap").innerHTML = `
      <h3>${g.awayName} @ ${g.homeName}</h3>
      <div class="muted small">${g.league} • ${g.time} • Hard Rock Bet Exclusive</div>
    `;

    const tabsEl = document.getElementById("modalTabs");
    if (g.league === "NFL") {
      tabsEl.innerHTML = `
        <button class="nav-tab ${state.activeModalTab === "props" ? "active" : ""}" data-act="modal-tab" data-mtab="props">🎯 Player Props (${(g.props || []).length})</button>
        <button class="nav-tab ${state.activeModalTab === "model" ? "active" : ""}" data-act="modal-tab" data-mtab="model">📊 Model &amp; Line Moves</button>
      `;
    } else {
      tabsEl.innerHTML = `
        <button class="nav-tab active" data-act="modal-tab" data-mtab="model">📊 Model &amp; Line Moves</button>
      `;
    }

    const body = document.getElementById("modalBody");
    if (state.activeModalTab === "props" && g.league === "NFL") {
      if (!g.props || !g.props.length) {
        body.innerHTML = `<p class="muted">No player props loaded for this matchup. Click <strong>⚡ Sync HRB</strong> to pull live Hard Rock Bet props.</p>`;
        return;
      }
      body.innerHTML = `
        <p class="muted small" style="margin-top:0;">Tap any <strong>HRB Line</strong> box to override with your live Hard Rock Bet number—Edge % and Kelly sizing recalculate and persist automatically.</p>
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
                <div class="yard-labels"><span>Actual: <strong>${p.actual}</strong> ${p.stat}</span><span>Line: ${hrbLine}</span></div>
                <div class="prog-track"><div class="prog-fill" style="width:${Math.min(100, Math.round((p.actual / Math.max(1, hrbLine)) * 100))}%"></div></div>
              </div>` : "";
            return `
              <div class="prop-card">
                <div class="prop-top">
                  <div class="prop-player">
                    <span class="monogram" style="background:${p.team === g.home ? g.homeColor : g.awayColor}">${p.team}</span>
                    <div>
                      <div style="font-weight:800;font-size:13px;">${p.player}</div>
                      <div class="muted" style="font-size:11px;">${p.team} • ${p.stat}</div>
                    </div>
                  </div>
                  ${edgeBadge(edge, lean)}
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
                  <button class="mini-btn" data-act="add-slip" data-league="NFL" data-game="${g.away} @ ${g.home}" data-market="Player Prop" data-pick="${p.player} ${lean} ${hrbLine} ${p.stat}" data-odds="-110" data-prob="${winP.toFixed(4)}">+ Slip</button>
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

    // Mean home/away scores from blended spread & total
    const meanMargin = -m.blendSpread; // home - away
    const meanHome = (m.blendTotal + meanMargin) / 2;
    const meanAway = (m.blendTotal - meanMargin) / 2;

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
    // Sync active league pill styling
    document.querySelectorAll('[data-act="perf-league"]').forEach(b => {
      b.classList.toggle("active", b.dataset.league === state.perfLeague);
    });

    const leagueFiltered = state.perf.filter(p => state.perfLeague === "ALL" || p.league === state.perfLeague);

    // Populate game dropdown based on selected league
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

    // Separate NFL vs CFB quick summary
    const nflGraded = state.perf.filter(p => p.league === "NFL" && (p.result === "W" || p.result === "L"));
    const nflW = nflGraded.filter(p => p.result === "W").length;
    const nflU = nflGraded.reduce((s, p) => s + unitProfit(p.odds, p.stake, p.result), 0);

    const cfbGraded = state.perf.filter(p => p.league === "CFB" && (p.result === "W" || p.result === "L"));
    const cfbW = cfbGraded.filter(p => p.result === "W").length;
    const cfbU = cfbGraded.reduce((s, p) => s + unitProfit(p.odds, p.stake, p.result), 0);

    document.getElementById("perfKpis").innerHTML = `
      <div class="kpi-card">
        <div class="kpi-lbl">Record (${state.perfLeague})</div>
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

    // Sub-market table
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

    // Pick Log table
    document.getElementById("perfLogCount").textContent = `Showing ${list.length} picks`;
    document.getElementById("perfLogTable").innerHTML = `
      <thead><tr><th>League</th><th>Game</th><th>Market</th><th>Pick</th><th>Odds</th><th>Units</th><th>Grade</th><th></th></tr></thead>
      <tbody>
        ${[...list].reverse().map(p => {
          const pr = unitProfit(p.odds, p.stake, p.result);
          return `<tr>
            <td><span class="line-chip">${p.league}</span></td>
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

    // Zero line
    const yZero = H - pad - ((0 - minV) / range) * (H - pad * 2);
    ctx.strokeStyle = "rgba(148,163,184,0.28)";
    ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(pad, yZero); ctx.lineTo(W - pad, yZero); ctx.stroke();
    ctx.setLineDash([]);

    // Curve
    ctx.strokeStyle = "#10b981";
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    points.forEach((v, i) => {
      const x = pad + i * xStep;
      const y = H - pad - ((v - minV) / range) * (H - pad * 2);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // End label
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

  // ---------- Live Sync: ESPN Scoreboard + Auto-Discovery ----------
  async function syncLiveScores() {
    const btn = document.getElementById("btnSyncLive");
    btn.textContent = "⏳ Syncing...";
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    let updated = 0, added = 0;

    try {
      const [nflRes, cfbRes] = await Promise.allSettled([
        fetch("https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard", { signal: ctrl.signal }).then(r => r.json()),
        fetch("https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard?groups=80&limit=100", { signal: ctrl.signal }).then(r => r.json())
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

          let existing = targetArr.find(g => (g.home === hAbbr && g.away === aAbbr) || g.homeName.includes(homeC.team.shortDisplayName));
          if (existing) {
            existing.status = status;
            existing.time = timeLbl;
            if (status !== "pre") {
              existing.homeScore = Number(homeC.score || 0);
              existing.awayScore = Number(awayC.score || 0);
            }
            updated++;
          } else {
            // Auto-Discovery: append any missing game
            targetArr.push({
              id: `${league.toLowerCase()}_${aAbbr.toLowerCase()}_${hAbbr.toLowerCase()}`,
              league, time: timeLbl, status,
              away: aAbbr, awayName: awayC.team.displayName, awayRec: "", awayColor: "#" + (awayC.team.color || "334155"), awayEspnId: awayC.team.id,
              home: hAbbr, homeName: homeC.team.displayName, homeRec: "", homeColor: "#" + (homeC.team.color || "334155"), homeEspnId: homeC.team.id,
              awayScore: Number(awayC.score || 0), homeScore: Number(homeC.score || 0),
              hrbSpread: -3.0, hrbTotal: 47.5, hrbAwayML: 130, hrbHomeML: -155,
              modelSpread: -3.0, modelTotal: 47.5, modelHomeWP: 0.56, injuries: "", props: []
            });
            added++;
          }
        });
      };

      processFeed(nflRes, state.nflGames, "NFL");
      processFeed(cfbRes, state.cfbGames, "CFB");

      document.getElementById("syncStatus").textContent = `Live Synced • ${new Date().toLocaleTimeString()}`;
      showToast(`ESPN Sync: ${updated} updated, ${added} auto-discovered`);
      renderGames();
    } catch (_) {
      showToast("Live ESPN sync timed out — using verified snapshot");
    } finally {
      clearTimeout(timer);
      btn.textContent = "🔄 Sync Live";
    }
  }

  // ---------- Live Sync: Hard Rock Bet via The Odds API ----------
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
    const timer = setTimeout(() => ctrl.abort(), 7500);

    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const events = await res.json();
      const target = getGames(state.league);
      let matched = 0;

      events.forEach(ev => {
        const bm = (ev.bookmakers || []).find(b => b.key.includes("hardrock"));
        if (!bm) return;
        const g = target.find(x =>
          ev.home_team.toLowerCase().includes(x.homeName.split(" ").pop().toLowerCase()) &&
          ev.away_team.toLowerCase().includes(x.awayName.split(" ").pop().toLowerCase())
        );
        if (!g) return;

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
      });

      document.getElementById("syncStatus").textContent = `HRB Odds Synced (${matched} ${state.league} games)`;
      showToast(`Hard Rock Bet synced: ${matched} ${state.league} games updated`);
      renderGames();
    } catch (err) {
      showToast(`HRB API sync failed (${err.message}) — keeping baseline lines`);
    } finally {
      clearTimeout(timer);
      btn.textContent = "⚡ Sync HRB";
    }
  }

  // ---------- Document-Level Event Delegation ----------
  document.addEventListener("click", e => {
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
        id: "u_" + Date.now(), league: fd.get("league"), game: fd.get("game").trim(),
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
          id: "sl_" + Date.now() + "_" + i, league: s.league, game: s.game,
          market: s.market, pick: s.pick, odds: s.odds, stake: 1.0, result: "PEND"
        });
      });
      safeStore.set(STORE_KEYS.PERF, state.perf);
      state.slip = [];
      safeStore.set(STORE_KEYS.SLIP, state.slip);
      renderSlip();
      showToast("Slip picks logged to Performance Tracker as Pending");
    } else if (act === "sync-live") {
      syncLiveScores();
    } else if (act === "sync-hrb") {
      document.getElementById("apiModal").classList.add("hidden");
      syncHardRockOdds();
    } else if (act === "open-api") {
      document.getElementById("apiKeyInput").value = state.apiKey;
      document.getElementById("apiModal").classList.remove("hidden");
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

  // Capturing error handler for ESPN logo monogram fallbacks
  document.addEventListener("error", e => {
    const img = e.target;
    if (img.tagName === "IMG" && img.dataset.fallbackAbbr) {
      const span = document.createElement("span");
      span.className = "monogram";
      span.style.background = img.dataset.fallbackColor || "#334155";
      span.textContent = img.dataset.fallbackAbbr;
      img.replaceWith(span);
    }
  }, true);

  // ---------- Init ----------
  renderGames();
  renderSlip();
  populateMcSelect();
})();
