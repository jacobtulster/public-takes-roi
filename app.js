(() => {
  const BUCKETS = [
    { key: 'all', label: 'All' },
    { key: 'fav', label: 'Favs' },
    { key: 'dog', label: 'Dogs' },
    { key: 'fav_favorable', label: 'Fav + favbl' },
    { key: 'dog_favorable', label: 'Dog + favbl' },
    { key: 'fav_not_favorable', label: 'Fav + not' },
    { key: 'dog_not_favorable', label: 'Dog + not' },
  ];

  let store = { updatedAt: null, picks: [], sharpPlays: [] };
  let liqStore = { updatedAt: null, games: [], error: null };
  let novigStore = { updatedAt: null, games: [], error: null };
  /** Fade-heavy disparity ledger (4C / Novig top-3 ≥ 2× → bet light). */
  let trustStore = {
    updatedAt: null,
    summary: { all: null, '4c': null, novig: null },
    signals: [],
  };
  let chart;
  let activeCard = 'all';
  let activeMarket = 'spread'; // ATS book by default; ML is a separate ledger
  /** Top-level view: takes ledgers vs today's season ATS/ML slate. */
  let activeView = 'takes'; // 'takes' | 'season'
  /** Table sort: 'start' | 'rank' | 'novigRank' | 'combinedRank'. */
  let tableSort = { key: 'start', dir: 'asc' };
  /** Which liquidity columns to show: both | 4c | novig */
  let liqVenue = 'both';
  /** '' | 'good_fav' | 'good_dog' */
  let signalFilter = '';
  let seasonGames = [];
  let seasonStatus = { loading: false, error: null, updatedAt: null };
  /** Season slate sort: start | disparity | highest | lowest */
  let seasonSort = 'start';
  /** ET calendar day (YYYY-MM-DD) of the last successfully built slate. */
  let seasonSlateDay = '';
  /** Daily top-5 strategy ledger (GitHub data/ + localStorage merge). */
  let strategyLedger = null;
  let strategyRemoteLoaded = false;
  const STRATEGY_LS_KEY = 'seasonStrategyRoi.v1';
  const STRATEGY_TOP_N = 5;
  const STRATEGY_DEFS = [
    {
      key: 'disparity',
      title: 'Biggest $ differential',
      rule: 'Top 5 Δ · take the +$ side',
      tone: 'gap',
    },
    {
      key: 'highest',
      title: 'Most profitable teams',
      rule: 'Top 5 · take the +$ side',
      tone: 'hi',
    },
    {
      key: 'lowest',
      title: 'Least profitable teams',
      rule: 'Top 5 cold · take the other team',
      tone: 'lo',
    },
  ];
  const _seasonTeamCache = Object.create(null);
  const _seasonSchedCache = Object.create(null);
  const _seasonOddsCache = Object.create(null);
  const _strategyOddsCache = Object.create(null);
  let _seasonLoadToken = 0;

  const $ = (sel) => document.querySelector(sel);

  function marketOf(pick) {
    const m = String(pick.market || '').toLowerCase();
    if (m === 'ml' || m === 'moneyline' || m === 'h2h') return 'ml';
    return 'spread';
  }

  function marketLabel(m) {
    return m === 'ml' ? 'Moneyline' : 'ATS';
  }

  function picksForMarket(market) {
    return (store.picks || []).filter((p) => marketOf(p) === market);
  }

  function bucketKeysFor(pick) {
    const role = String(pick.takeRole || '').toUpperCase();
    const oc = String(pick.ocLean || '').toLowerCase();
    const bucket = String(pick.bucket || '');
    const keys = ['all'];
    if (role === 'FAV') keys.push('fav');
    if (role === 'DOG') keys.push('dog');
    if (bucket && BUCKETS.some((b) => b.key === bucket)) keys.push(bucket);
    else {
      const fav = oc === 'favorable';
      if (role === 'FAV') keys.push(fav ? 'fav_favorable' : 'fav_not_favorable');
      if (role === 'DOG') keys.push(fav ? 'dog_favorable' : 'dog_not_favorable');
    }
    return keys;
  }

  function emptyAgg() {
    return { n: 0, graded: 0, w: 0, l: 0, p: 0, profit: 0 };
  }

  function summarize(picks) {
    const out = {};
    BUCKETS.forEach((b) => (out[b.key] = emptyAgg()));
    picks.forEach((pick) => {
      const keys = bucketKeysFor(pick);
      const result = String(pick.result || '').toUpperCase();
      const profit = Number(pick.profit);
      keys.forEach((k) => {
        const a = out[k];
        if (!a) return;
        a.n++;
        if (result === 'W') {
          a.w++;
          a.graded++;
          a.profit += Number.isFinite(profit) ? profit : 0;
        } else if (result === 'L') {
          a.l++;
          a.graded++;
          a.profit += Number.isFinite(profit) ? profit : -1;
        } else if (result === 'P') {
          a.p++;
          a.graded++;
        }
      });
    });
    return out;
  }

  /** 1 unit = $100 flat stake. */
  const UNIT_DOLLARS = 100;

  function fmtDollars(units) {
    if (!Number.isFinite(units)) return '—';
    const dollars = units * UNIT_DOLLARS;
    const sign = dollars > 0 ? '+' : dollars < 0 ? '-' : '';
    const abs = Math.abs(dollars);
    const body =
      Math.abs(abs - Math.round(abs)) < 0.005
        ? Math.round(abs).toLocaleString('en-US')
        : abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return sign + '$' + body;
  }

  /** W-P-L as wins-pushes-losses. */
  function fmtRecord(agg) {
    if (!agg || !agg.graded) return '0-0-0';
    return `${agg.w || 0}-${agg.p || 0}-${agg.l || 0}`;
  }

  function dollarClass(units) {
    if (!Number.isFinite(units) || units === 0) return '';
    return units > 0 ? 'pos' : 'neg';
  }

  /** Calendar day in America/New_York as YYYY-MM-DD. */
  function etDateKey(ms) {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(d);
      const y = parts.find((p) => p.type === 'year').value;
      const m = parts.find((p) => p.type === 'month').value;
      const day = parts.find((p) => p.type === 'day').value;
      return `${y}-${m}-${day}`;
    } catch (_) {
      return d.toISOString().slice(0, 10);
    }
  }

  function shiftEtDayKey(dayKey, deltaDays) {
    const bits = String(dayKey || '')
      .split('-')
      .map(Number);
    if (bits.length !== 3 || bits.some((n) => !Number.isFinite(n))) return '';
    const dt = new Date(Date.UTC(bits[0], bits[1] - 1, bits[2]));
    dt.setUTCDate(dt.getUTCDate() + deltaDays);
    return (
      dt.getUTCFullYear() +
      '-' +
      String(dt.getUTCMonth() + 1).padStart(2, '0') +
      '-' +
      String(dt.getUTCDate()).padStart(2, '0')
    );
  }

  function etYesterdayKey() {
    return shiftEtDayKey(etDateKey(Date.now()), -1);
  }

  /** Monday (ET) of the current week as YYYY-MM-DD. */
  function etWeekStartKey() {
    const today = etDateKey(Date.now());
    const bits = today.split('-').map(Number);
    if (bits.length !== 3 || bits.some((n) => !Number.isFinite(n))) return '';
    const dt = new Date(Date.UTC(bits[0], bits[1] - 1, bits[2], 12, 0, 0));
    // getUTCDay: 0=Sun … 1=Mon — shift back to Monday
    const dow = dt.getUTCDay();
    const back = dow === 0 ? 6 : dow - 1;
    dt.setUTCDate(dt.getUTCDate() - back);
    return (
      dt.getUTCFullYear() +
      '-' +
      String(dt.getUTCMonth() + 1).padStart(2, '0') +
      '-' +
      String(dt.getUTCDate()).padStart(2, '0')
    );
  }

  /** Slate day for a pick — start time preferred (ET game day). */
  function pickEtDayKey(pick) {
    const iso = (pick && (pick.startAt || pick.gradedAt || pick.loggedAt)) || '';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '';
    return etDateKey(ms);
  }

  function summarizeDay(picks, dayKey) {
    const a = emptyAgg();
    (picks || []).forEach((pick) => {
      if (pickEtDayKey(pick) !== dayKey) return;
      const result = String(pick.result || '').toUpperCase();
      const profit = Number(pick.profit);
      a.n++;
      if (result === 'W') {
        a.w++;
        a.graded++;
        a.profit += Number.isFinite(profit) ? profit : 0;
      } else if (result === 'L') {
        a.l++;
        a.graded++;
        a.profit += Number.isFinite(profit) ? profit : -1;
      } else if (result === 'P') {
        a.p++;
        a.graded++;
      }
    });
    return a;
  }

  function summarizeRange(picks, startKey, endKeyInclusive) {
    const a = emptyAgg();
    if (!startKey || !endKeyInclusive) return a;
    (picks || []).forEach((pick) => {
      const day = pickEtDayKey(pick);
      if (!day || day < startKey || day > endKeyInclusive) return;
      const result = String(pick.result || '').toUpperCase();
      const profit = Number(pick.profit);
      a.n++;
      if (result === 'W') {
        a.w++;
        a.graded++;
        a.profit += Number.isFinite(profit) ? profit : 0;
      } else if (result === 'L') {
        a.l++;
        a.graded++;
        a.profit += Number.isFinite(profit) ? profit : -1;
      } else if (result === 'P') {
        a.p++;
        a.graded++;
      }
    });
    return a;
  }

  /** Always-visible Today / Yesterday / Week W-P-L + $ for the active book. */
  function renderDayStats() {
    const root = $('#day-stats');
    if (!root) return;
    const picks = picksForMarket(activeMarket);
    const todayKey = etDateKey(Date.now());
    const yestKey = etYesterdayKey();
    const weekStart = etWeekStartKey();
    const today = summarizeDay(picks, todayKey);
    const yest = summarizeDay(picks, yestKey);
    const week = summarizeRange(picks, weekStart, todayKey);
    const paint = (prefix, agg) => {
      const rec = root.querySelector(`#${prefix}-record`);
      const dol = root.querySelector(`#${prefix}-dollars`);
      if (rec) rec.textContent = fmtRecord(agg);
      if (dol) {
        dol.textContent = agg.graded ? fmtDollars(agg.profit) : '$0';
        dol.className = 'day-dollars' + (dollarClass(agg.profit) ? ' ' + dollarClass(agg.profit) : '');
      }
    };
    paint('day-today', today);
    paint('day-yest', yest);
    paint('day-week', week);
    root.title =
      `${marketLabel(activeMarket)} · Today ${fmtRecord(today)} ${fmtDollars(today.profit)}` +
      ` · Yesterday ${fmtRecord(yest)} ${fmtDollars(yest.profit)}` +
      ` · Week ${fmtRecord(week)} ${fmtDollars(week.profit)} (Mon–Sun ET)`;
  }

  function trustAgg(venue) {
    const raw =
      (trustStore.summary && trustStore.summary[venue]) ||
      { w: 0, p: 0, l: 0, graded: 0, open: 0, profit: 0, record: '0-0-0' };
    return {
      w: Number(raw.w) || 0,
      p: Number(raw.p) || 0,
      l: Number(raw.l) || 0,
      graded: Number(raw.graded) || 0,
      open: Number(raw.open) || 0,
      profit: Number(raw.profit) || 0,
      record: raw.record || '0-0-0',
    };
  }

  /** 4C / NV fade-disparity W-P-L (bet light when top-3 $ ≥ 2×). */
  function renderTrustStats() {
    const root = $('#trust-stats');
    if (!root) return;
    const paint = (prefix, venue) => {
      const agg = trustAgg(venue);
      const rec = document.querySelector(`#${prefix}-record`);
      const dol = document.querySelector(`#${prefix}-dollars`);
      const openEl = document.querySelector(`#${prefix}-open`);
      if (rec) rec.textContent = agg.record || fmtRecord(agg);
      if (dol) {
        dol.textContent = agg.graded ? fmtDollars(agg.profit) : '$0';
        dol.className = 'day-dollars' + (dollarClass(agg.profit) ? ' ' + dollarClass(agg.profit) : '');
      }
      if (openEl) openEl.textContent = `${agg.open || 0} open`;
    };
    paint('trust-4c', '4c');
    paint('trust-nv', 'novig');
    const a4 = trustAgg('4c');
    const an = trustAgg('novig');
    root.title =
      `Fade big money (top-3 $ ≥2×) → bet light @ $100/u` +
      ` · 4C fade big money ${a4.record} ${fmtDollars(a4.profit)} (${a4.open} open)` +
      ` · NV fade big money ${an.record} ${fmtDollars(an.profit)} (${an.open} open)`;
  }

  /** Prefer frozen stamp; else live combined+favorable check. */
  function isGoodSignalPick(pick, kind) {
    const snap = pick && pick.liqSnap;
    if (snap && typeof snap === 'object') {
      if (kind === 'good_fav' && snap.goodFav === true) return true;
      if (kind === 'good_dog' && snap.goodDog === true) return true;
      // Older stamps: derive from agrees + bucket
      if (snap.liqAgreesTake === true) {
        if (kind === 'good_fav' && bucketKeysFor(pick).includes('fav_favorable')) return true;
        if (kind === 'good_dog' && bucketKeysFor(pick).includes('dog_favorable')) return true;
      }
      if (snap.frozen) return false;
    }
    if (kind === 'good_fav') {
      return bucketKeysFor(pick).includes('fav_favorable') && combinedHeavyOnOtherSide(pick);
    }
    if (kind === 'good_dog') {
      return bucketKeysFor(pick).includes('dog_favorable') && combinedHeavyOnOtherSide(pick);
    }
    return false;
  }

  function summarizeSignalPicks(kind) {
    const a = emptyAgg();
    picksForMarket(activeMarket).forEach((pick) => {
      if (!isGoodSignalPick(pick, kind)) return;
      const result = String(pick.result || '').toUpperCase();
      const profit = Number(pick.profit);
      a.n++;
      if (result === 'W') {
        a.w++;
        a.graded++;
        a.profit += Number.isFinite(profit) ? profit : 0;
      } else if (result === 'L') {
        a.l++;
        a.graded++;
        a.profit += Number.isFinite(profit) ? profit : -1;
      } else if (result === 'P') {
        a.p++;
        a.graded++;
      } else {
        a.open = (a.open || 0) + 1;
      }
    });
    a.open = a.open || 0;
    return a;
  }

  function renderGoodSignalStats() {
    const root = $('#good-signal-stats');
    if (!root) return;
    const paint = (prefix, kind) => {
      const agg = summarizeSignalPicks(kind);
      const rec = document.querySelector(`#${prefix}-record`);
      const dol = document.querySelector(`#${prefix}-dollars`);
      const openEl = document.querySelector(`#${prefix}-open`);
      if (rec) rec.textContent = fmtRecord(agg);
      if (dol) {
        dol.textContent = agg.graded ? fmtDollars(agg.profit) : '$0';
        dol.className = 'day-dollars' + (dollarClass(agg.profit) ? ' ' + dollarClass(agg.profit) : '');
      }
      if (openEl) openEl.textContent = `${agg.open || 0} open`;
    };
    paint('good-fav', 'good_fav');
    paint('good-dog', 'good_dog');
    const gf = summarizeSignalPicks('good_fav');
    const gd = summarizeSignalPicks('good_dog');
    root.title =
      `Good fav / dog · favorable + combined heavy on other side` +
      ` · fav ${fmtRecord(gf)} ${fmtDollars(gf.profit)} (${gf.open} open)` +
      ` · dog ${fmtRecord(gd)} ${fmtDollars(gd.profit)} (${gd.open} open)`;
  }

  /**
   * Dogs where public take + book both lean dog (liqSnap.liqAgreesTake),
   * split by median combined top-3 $ into hi vs lo liquidity.
   */
  function renderDogLiqStats() {
    const root = $('#dog-liq-stats');
    if (!root) return;
    const dogs = picksForMarket(activeMarket).filter((p) => {
      if (String(p.takeRole || '').toUpperCase() !== 'DOG') return false;
      const snap = p.liqSnap;
      return snap && typeof snap === 'object' && snap.liqAgreesTake === true;
    });
    const graded = dogs.filter((p) => {
      const r = String(p.result || '').toUpperCase();
      return r === 'W' || r === 'L' || r === 'P';
    });
    const empty = emptyAgg();
    const paint = (prefix, agg) => {
      const rec = document.querySelector(`#${prefix}-record`);
      const dol = document.querySelector(`#${prefix}-dollars`);
      const nEl = document.querySelector(`#${prefix}-n`);
      if (rec) rec.textContent = fmtRecord(agg);
      if (dol) {
        dol.textContent = agg.graded ? fmtDollars(agg.profit) : '$0';
        dol.className = 'day-dollars' + (dollarClass(agg.profit) ? ' ' + dollarClass(agg.profit) : '');
      }
      if (nEl) nEl.textContent = `n=${agg.graded || 0}`;
    };
    if (graded.length < 2) {
      paint('dog-hi-liq', empty);
      paint('dog-lo-liq', empty);
      root.title =
        `Need ≥2 graded dogs where book also leans dog (stamped liqSnap). Have ${graded.length}.`;
      return;
    }
    const sorted = graded
      .slice()
      .sort((a, b) => Number(a.liqSnap.combinedTop3 || 0) - Number(b.liqSnap.combinedTop3 || 0));
    const mid = Math.floor(sorted.length / 2);
    const lo = sorted.slice(0, mid);
    const hi = sorted.slice(mid);
    const toAgg = (list) => {
      const a = emptyAgg();
      list.forEach((p) => {
        const r = String(p.result || '').toUpperCase();
        const profit = Number(p.profit);
        a.n++;
        if (r === 'W') {
          a.w++;
          a.graded++;
          a.profit += Number.isFinite(profit) ? profit : 0;
        } else if (r === 'L') {
          a.l++;
          a.graded++;
          a.profit += Number.isFinite(profit) ? profit : -1;
        } else if (r === 'P') {
          a.p++;
          a.graded++;
        }
      });
      return a;
    };
    const hiA = toAgg(hi);
    const loA = toAgg(lo);
    paint('dog-hi-liq', hiA);
    paint('dog-lo-liq', loA);
    const med = Number(sorted[mid] && sorted[mid].liqSnap && sorted[mid].liqSnap.combinedTop3) || 0;
    root.title =
      `ATS dogs · public dog + book leans dog · split at median combined top-3 $${med.toLocaleString()}` +
      ` · hi ${fmtRecord(hiA)} ${fmtDollars(hiA.profit)}` +
      ` · lo ${fmtRecord(loA)} ${fmtDollars(loA.profit)}`;
  }

  function renderMarketTabs() {
    const root = $('#market-tabs');
    if (!root) return;
    const counts = {
      spread: picksForMarket('spread').length,
      ml: picksForMarket('ml').length,
      season: seasonGames.length || '·',
    };
    root.innerHTML = [
      { key: 'spread', label: 'ATS', view: 'takes' },
      { key: 'ml', label: 'Moneyline', view: 'takes' },
      { key: 'season', label: 'Season ATS/ML', view: 'season' },
    ]
      .map((tab) => {
        const on =
          tab.view === 'season'
            ? activeView === 'season'
              ? ' is-active'
              : ''
            : activeView === 'takes' && activeMarket === tab.key
              ? ' is-active'
              : '';
        const count =
          tab.key === 'season'
            ? seasonStatus.loading
              ? '…'
              : counts.season
            : counts[tab.key];
        return (
          `<button type="button" class="market-tab${on}" data-market="${tab.key}" data-view="${tab.view}">` +
          `${tab.label}<span class="market-count">${count}</span>` +
          `</button>`
        );
      })
      .join('');
    root.querySelectorAll('[data-market]').forEach((el) => {
      el.addEventListener('click', () => {
        const view = el.getAttribute('data-view') || 'takes';
        const market = el.getAttribute('data-market');
        if (view === 'season') {
          activeView = 'season';
          renderAll();
          loadSeasonSlate().catch(() => {});
          return;
        }
        activeView = 'takes';
        activeMarket = market === 'ml' ? 'ml' : 'spread';
        activeCard = 'all';
        const chartSel = $('#chart-bucket');
        if (chartSel) chartSel.value = 'all';
        renderAll();
      });
    });
  }

  function syncViewPanels() {
    const takes = $('#takes-view');
    const season = $('#season-view');
    if (takes) takes.hidden = activeView !== 'takes';
    if (season) season.hidden = activeView !== 'season';
  }

  function renderCards(aggs) {
    const root = $('#summary-cards');
    root.innerHTML = BUCKETS.map((b) => {
      const a = aggs[b.key];
      const cls = dollarClass(a.profit);
      return (
        `<button type="button" class="card${activeCard === b.key ? ' is-active' : ''}" data-bucket="${b.key}">` +
        `<div class="k">${b.label}</div>` +
        `<div class="v ${cls}">${a.graded ? fmtDollars(a.profit) : '—'}</div>` +
        `<div class="s">${fmtRecord(a)} W-P-L · ${a.graded}/${a.n} graded</div>` +
        `</button>`
      );
    }).join('');
    root.querySelectorAll('[data-bucket]').forEach((el) => {
      el.addEventListener('click', () => {
        activeCard = el.getAttribute('data-bucket');
        $('#chart-bucket').value = activeCard;
        renderCards(aggs);
        renderChart();
      });
    });
  }

  function gradedChrono(bucket) {
    return picksForMarket(activeMarket)
      .filter((p) => {
        const r = String(p.result || '').toUpperCase();
        if (r !== 'W' && r !== 'L' && r !== 'P') return false;
        if (!bucket || bucket === 'all') return true;
        return bucketKeysFor(p).includes(bucket);
      })
      .slice()
      .sort((a, b) => {
        const ta = new Date(a.gradedAt || a.loggedAt || 0).getTime() || 0;
        const tb = new Date(b.gradedAt || b.loggedAt || 0).getTime() || 0;
        if (ta !== tb) return ta - tb;
        return String(a.pickKey || '').localeCompare(String(b.pickKey || ''));
      });
  }

  function equitySeries(bucket) {
    const rows = gradedChrono(bucket);
    let cum = 0;
    const labels = [];
    const cumArr = [];
    const pos = [];
    const neg = [];
    const tips = [];
    rows.forEach((p, i) => {
      const profit =
        String(p.result).toUpperCase() === 'L'
          ? Number.isFinite(Number(p.profit))
            ? Number(p.profit)
            : -1
          : Number(p.profit) || 0;
      cum += profit;
      labels.push(String(i + 1));
      cumArr.push(Math.round(cum * 10000) / 10000);
      pos.push(cum > 0 ? Math.round(cum * 10000) / 10000 : 0);
      neg.push(cum < 0 ? Math.round(cum * 10000) / 10000 : 0);
      tips.push({
        matchup: `${p.away || '?'} @ ${p.home || '?'}`,
        team: p.takeTeam || p.takeSide,
        result: p.result,
        profit,
        cum,
        market: marketLabel(marketOf(p)),
      });
    });
    return { labels, cumArr, pos, neg, tips };
  }

  function isMobileChart() {
    return window.matchMedia && window.matchMedia('(max-width: 720px)').matches;
  }

  function renderChart() {
    const bucket = $('#chart-bucket').value || 'all';
    const { labels, cumArr, pos, neg, tips } = equitySeries(bucket);
    const ctx = $('#equity-chart');
    if (chart) chart.destroy();
    const mobile = isMobileChart();
    const emptyTitle = `No graded ${marketLabel(activeMarket)} picks yet`;
    if (!labels.length) {
      chart = new Chart(ctx, {
        type: 'line',
        data: { labels: ['—'], datasets: [] },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            title: { display: true, text: emptyTitle, color: '#93a0bb', font: { size: mobile ? 13 : 12 } },
          },
        },
      });
      return;
    }
    chart = new Chart(ctx, {
      type: 'line',
      data: {
        labels,
        datasets: [
          {
            label: 'Above 0',
            data: pos,
            borderColor: 'rgba(61,214,140,0.15)',
            backgroundColor: 'rgba(61, 214, 140, 0.32)',
            fill: 'origin',
            pointRadius: 0,
            tension: 0.15,
            order: 2,
          },
          {
            label: 'Below 0',
            data: neg,
            borderColor: 'rgba(255,107,107,0.15)',
            backgroundColor: 'rgba(255, 107, 107, 0.32)',
            fill: 'origin',
            pointRadius: 0,
            tension: 0.15,
            order: 2,
          },
          {
            label: 'Equity',
            data: cumArr,
            borderColor: '#5ec8ff',
            backgroundColor: 'transparent',
            fill: false,
            pointRadius: mobile ? 4 : 3,
            pointHoverRadius: mobile ? 6 : 5,
            tension: 0.15,
            borderWidth: mobile ? 2.5 : 2,
            order: 1,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        layout: mobile ? { padding: { top: 4, right: 6, bottom: 2, left: 2 } } : {},
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            titleFont: { size: mobile ? 13 : 12 },
            bodyFont: { size: mobile ? 13 : 12 },
            padding: mobile ? 10 : 8,
            callbacks: {
              title(items) {
                const i = items[0] && items[0].dataIndex;
                const t = tips[i];
                return t ? t.matchup : '';
              },
              label(item) {
                if (item.dataset.label !== 'Equity') return null;
                const t = tips[item.dataIndex];
                if (!t) return '';
                return `${t.team} · ${t.result} ${fmtDollars(t.profit)} → ${fmtDollars(t.cum)}`;
              },
            },
          },
        },
        scales: {
          x: {
            title: {
              display: !mobile,
              text: `Graded ${marketLabel(activeMarket)} #`,
              color: '#93a0bb',
            },
            ticks: {
              color: '#93a0bb',
              font: { size: mobile ? 11 : 11 },
              maxRotation: 0,
              autoSkip: true,
              maxTicksLimit: mobile ? 6 : 12,
            },
            grid: { color: 'rgba(42,54,80,0.45)' },
          },
          y: {
            title: {
              display: !mobile,
              text: 'Cumulative $ ($100 = 1u)',
              color: '#93a0bb',
            },
            ticks: {
              color: '#c5d0e6',
              font: { size: mobile ? 12 : 11 },
              maxTicksLimit: mobile ? 5 : 8,
              callback(v) {
                return fmtDollars(Number(v));
              },
            },
            grid: { color: 'rgba(42,54,80,0.45)' },
            grace: '8%',
          },
        },
      },
    });
  }

  /** Combined book heavy on the opposite side of the pick (needs both 4C+NV). */
  function combinedHeavyOnOtherSide(pick) {
    const c = combinedSideSums(pick);
    if (!c || !c.heavy) return false;
    const take = String(pick.takeSide || '').toLowerCase();
    if (take !== 'away' && take !== 'home') return false;
    return c.heavy !== take;
  }

  function matchesSignalFilter(pick) {
    if (!signalFilter) return true;
    if (signalFilter === 'good_fav' || signalFilter === 'good_dog') {
      return isGoodSignalPick(pick, signalFilter);
    }
    return true;
  }

  function matchesFilter(pick) {
    if (marketOf(pick) !== activeMarket) return false;
    const bucket = $('#filter-bucket').value;
    const result = $('#filter-result').value;
    if (bucket === 'fav' || bucket === 'dog') {
      if (!bucketKeysFor(pick).includes(bucket)) return false;
    } else if (bucket && !bucketKeysFor(pick).includes(bucket)) return false;
    const r = String(pick.result || '').toUpperCase();
    if (result === 'open' && (r === 'W' || r === 'L' || r === 'P')) return false;
    if (result && result !== 'open' && r !== result) return false;
    if (!matchesSignalFilter(pick)) return false;
    return true;
  }

  function syncSignalFilterTabs() {
    document.querySelectorAll('#signal-filter-tabs .liq-venue-tab').forEach((btn) => {
      const v = btn.getAttribute('data-signal') || '';
      btn.classList.toggle('is-active', v === signalFilter);
    });
  }

  /**
   * Absolute tip ms. Prefer startAt (UTC ISO from OddsLogic via userscript).
   * Never reinterpret kick wall-clock as UTC — kick is logger-local and would
   * double-shift when the PC is already on EST.
   */
  function parseStartMs(p) {
    const iso = String((p && p.startAt) || '').trim();
    if (iso) {
      const t = Date.parse(iso);
      if (Number.isFinite(t)) return t;
    }
    return null;
  }

  /** 0 = upcoming, 1 = live / started (ungraded), 2 = graded / ended. */
  function pickTimeBucket(p, now) {
    const r = String((p && p.result) || '').toUpperCase();
    if (r === 'W' || r === 'L' || r === 'P') return 2;
    const ms = parseStartMs(p);
    if (ms == null) return 1;
    return ms > now ? 0 : 1;
  }

  function comparePicksByStart(a, b, now) {
    const ba = pickTimeBucket(a, now);
    const bb = pickTimeBucket(b, now);
    if (ba !== bb) return ba - bb;
    const ma = parseStartMs(a);
    const mb = parseStartMs(b);
    if (ba === 0) {
      // Upcoming: closest tip first
      return (ma != null ? ma : Infinity) - (mb != null ? mb : Infinity);
    }
    if (ba === 1) {
      // Live / awaiting grade: most recently started first
      return (mb != null ? mb : -Infinity) - (ma != null ? ma : -Infinity);
    }
    // Ended: newest grade first
    return String(b.gradedAt || b.loggedAt || '').localeCompare(String(a.gradedAt || a.loggedAt || ''));
  }

  function pickLiqRank(pick, venue) {
    const hit = findLiquidityGame(pick, venue === 'novig' ? novigStore : liqStore);
    if (!hit || hit.game == null || hit.game.rank == null) return null;
    const n = Number(hit.game.rank);
    return Number.isFinite(n) ? n : null;
  }

  /** Main-line top-3 $ ratio for a venue (same math as the cell badge). */
  function pickLiqRatio(pick, venue) {
    if (venue === 'combined') {
      const c = combinedSideSums(pick);
      return c ? c.ratio : null;
    }
    const sides = venueSideSums(pick, venue === 'novig' ? novigStore : liqStore);
    if (!sides || sides.awaySum + sides.homeSum <= 0) return null;
    return sides.ratio;
  }

  function combinedSideSums(pick) {
    const a4 = venueSideSums(pick, liqStore);
    const an = venueSideSums(pick, novigStore);
    // Require both venues with real top-3 $ — one-sided is not a combined ratio.
    const has4 = a4 && a4.awaySum + a4.homeSum > 0;
    const hasN = an && an.awaySum + an.homeSum > 0;
    if (!has4 || !hasN) return null;
    const awaySum = a4.awaySum + an.awaySum;
    const homeSum = a4.homeSum + an.homeSum;
    if (awaySum + homeSum <= 0) return null;
    const { ratio, heavy } = top3Ratio(awaySum, homeSum);
    return {
      awaySum,
      homeSum,
      ratio,
      heavy,
      awayLabel: a4.awayLabel || pick.away || 'Away',
      homeLabel: a4.homeLabel || pick.home || 'Home',
      r4: a4.ratio,
      rN: an.ratio,
      heavy4: a4.heavy,
      heavyN: an.heavy,
    };
  }

  function comparePicksForTable(a, b, now) {
    if (tableSort.key === 'rank' || tableSort.key === 'novigRank' || tableSort.key === 'combinedRank') {
      const venue =
        tableSort.key === 'novigRank' ? 'novig' : tableSort.key === 'combinedRank' ? 'combined' : '4c';
      const ra = pickLiqRatio(a, venue);
      const rb = pickLiqRatio(b, venue);
      const aMiss = ra == null;
      const bMiss = rb == null;
      if (aMiss !== bMiss) return aMiss ? 1 : -1;
      if (!aMiss && ra !== rb) {
        // desc = highest ratio first (default); asc = lowest first
        return tableSort.dir === 'asc' ? ra - rb : rb - ra;
      }
      // Tie-break by OI rank (#1 first) — skip for combined
      if (venue !== 'combined') {
        const oa = pickLiqRank(a, venue);
        const ob = pickLiqRank(b, venue);
        if (oa != null && ob != null && oa !== ob) return oa - ob;
      }
    }
    return comparePicksByStart(a, b, now);
  }

  function syncSortHeaders() {
    document.querySelectorAll('th.th-sort').forEach((th) => {
      const key = th.getAttribute('data-sort');
      const on = key === tableSort.key;
      th.classList.toggle('is-sorted', on);
      th.classList.toggle('is-asc', on && tableSort.dir === 'asc');
      th.classList.toggle('is-desc', on && tableSort.dir === 'desc');
      th.setAttribute('aria-sort', on ? (tableSort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
    });
  }

  /** Game start shown in Eastern Time when startAt exists; else kick as logged. */
  function fmtGameStart(p) {
    const ms = parseStartMs(p);
    if (ms != null) {
      const d = new Date(ms);
      const timeLabel = d.toLocaleTimeString('en-US', {
        timeZone: 'America/New_York',
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'short',
      });
      const day = d.toLocaleDateString('en-US', {
        timeZone: 'America/New_York',
        weekday: 'short',
        month: 'short',
        day: 'numeric',
      });
      return { main: timeLabel, sub: day };
    }
    // Legacy rows (no startAt): show kick as captured on the logger PC — no TZ guess.
    const kick = String((p && p.kick) || '').trim();
    const league = String((p && p.league) || '');
    const dayMatch = league.match(
      /\b((Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),\s+[A-Za-z]+\s+\d{1,2}(?:st|nd|rd|th)?)/i
    );
    if (kick) {
      return {
        main: kick,
        sub: (dayMatch ? dayMatch[1] : '') + (dayMatch ? ' · as logged' : 'as logged'),
      };
    }
    if (p && p.loggedAt) {
      return { main: new Date(p.loggedAt).toLocaleString(), sub: 'logged' };
    }
    return { main: '—', sub: '' };
  }

  /** Bucket meta with glowing "favorable" (green fav / orange dog). */
  function fmtLeanMeta(p) {
    const bucket = escapeHtml(p.bucket || '');
    const oc = String(p.ocLean || '').toLowerCase();
    if (!oc || oc === 'none') return bucket;
    if (oc === 'favorable') {
      const role = String(p.takeRole || '').toUpperCase();
      const glow = role === 'DOG' ? 'lean-glow lean-glow-dog' : 'lean-glow lean-glow-fav';
      return `${bucket}${bucket ? ' · ' : ''}<span class="${glow}">favorable</span>`;
    }
    return `${bucket}${bucket ? ' · ' : ''}${escapeHtml(p.ocLean)}`;
  }

  function renderTable() {
    const body = $('#picks-body');
    const now = Date.now();
    const rows = store.picks
      .slice()
      .filter(matchesFilter)
      .sort((a, b) => comparePicksForTable(a, b, now));
    syncSortHeaders();
    syncLiqVenue();
    $('#picks-empty').hidden = rows.length > 0;
    const empty = $('#picks-empty');
    if (empty) {
      empty.textContent =
        activeMarket === 'ml'
          ? 'No moneyline takes yet — ML is tracked separately from ATS when OddsLogic logs an ML take.'
          : 'No ATS picks yet — configure the OddsLogic userscript sync, then refresh.';
    }
    body.innerHTML = rows
      .map((p) => {
        const r = String(p.result || '').toUpperCase();
        const role = String(p.takeRole || '').toUpperCase();
        const rolePill = role === 'DOG' ? 'pill-dog' : 'pill-fav';
        const resPill =
          r === 'W' ? 'pill-w' : r === 'L' ? 'pill-l' : r === 'P' ? 'pill-p' : 'pill-open';
        const mkt = marketOf(p);
        const mktPill = mkt === 'ml' ? 'pill-ml' : 'pill-ats';
        const line = fmtMarketLine(p);
        const start = fmtGameStart(p);
        const profitUnits =
          r === 'W' || r === 'L' || r === 'P'
            ? Number(p.profit) || (r === 'L' ? -1 : 0)
            : null;
        const profit =
          profitUnits == null ? '—' : `<span class="${dollarClass(profitUnits)}">${fmtDollars(profitUnits)}</span>`;
        const src =
          p.lineSource === 'espn'
            ? p.lineBook
              ? `ESPN · ${p.lineBook}`
              : 'ESPN'
            : p.lineSource || p.lineBook || '';
        const lean = fmtLeanMeta(p);
        const liq4c = renderPickLiquidityCells(p, liqStore, 'col-4c');
        const liqNv = renderPickLiquidityCells(p, novigStore, 'col-nv');
        const liqComb = renderCombinedRatioCell(p);
        const rowSkew = liq4c.rowClass || liqNv.rowClass || liqComb.rowClass || '';
        return (
          `<tr class="${rowSkew}">` +
          `<td class="col-start">${escapeHtml(start.main)}${start.sub ? `<div class="meta">${escapeHtml(start.sub)}</div>` : ''}</td>` +
          `<td class="col-matchup">${escapeHtml(p.away || '?')} @ ${escapeHtml(p.home || '?')}<div class="meta">${escapeHtml(p.league || p.sport || '')}</div></td>` +
          `<td class="col-pick"><span class="pill ${rolePill}">${escapeHtml(role || '—')}</span> ${escapeHtml(p.takeTeam || p.takeSide || '')}` +
          `<div class="meta pick-sub"><span class="pill ${mktPill}">${marketLabel(mkt)}</span> · ${lean}</div></td>` +
          `<td class="col-line">${escapeHtml(line)}${src ? `<div class="meta">${escapeHtml(src)}</div>` : ''}</td>` +
          liq4c.cells +
          liqNv.cells +
          liqComb.cells +
          `<td class="col-result"><span class="pill ${resPill}">${r || 'OPEN'}</span>` +
          `<div class="meta profit-inline">${profit}</div>` +
          `${p.gradeSource ? `<div class="meta grade-src">${escapeHtml(p.gradeSource)}</div>` : ''}</td>` +
          `</tr>`
        );
      })
      .join('');
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtSigned(n) {
    if (n == null || n === '' || Number.isNaN(Number(n))) return null;
    const v = Number(n);
    return (v > 0 ? '+' : '') + String(v);
  }

  function fmtMarketLine(p) {
    if (marketOf(p) === 'spread') {
      const line = fmtSigned(p.line);
      if (line == null) return '—';
      const juice = fmtSigned(p.price);
      return juice != null ? `${line} (${juice})` : line;
    }
    const ml = fmtSigned(p.price != null ? p.price : p.line);
    return ml != null ? ml : '—';
  }

  function fmtUsd(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return '—';
    return (
      '$' +
      Math.round(v).toLocaleString('en-US', { maximumFractionDigits: 0 })
    );
  }

  function fmtUsdCompact(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return '—';
    const abs = Math.abs(v);
    if (abs >= 1e6) return '$' + (v / 1e6).toFixed(abs >= 1e7 ? 1 : 2).replace(/\.?0+$/, '') + 'M';
    if (abs >= 1e4) return '$' + (v / 1e3).toFixed(abs >= 1e5 ? 0 : 1).replace(/\.0$/, '') + 'k';
    return fmtUsd(v);
  }

  function shortTeamLabel(name) {
    const s = String(name || '').trim();
    if (!s) return '—';
    if (s.length <= 14) return s;
    const parts = s.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) return parts[parts.length - 1];
    return s.slice(0, 12) + '…';
  }

  function fmtOddsShort(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return '—';
    return (v > 0 ? '+' : '') + String(v);
  }

  function liqCanon(s) {
    let t = String(s || '')
      .toLowerCase()
      .replace(/[\u2018\u2019']/g, '')
      .replace(/&/g, ' and ')
      .replace(/\./g, ' ')
      .replace(/[^a-z0-9]+/g, ' ')
      .replace(/\b(university|univ|the|saint|st)\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const aliases = {
      mississippi: 'ole miss',
      'ole miss': 'ole miss',
      'l a clippers': 'los angeles clippers',
      'la clippers': 'los angeles clippers',
      'l a lakers': 'los angeles lakers',
      'la lakers': 'los angeles lakers',
      'ut martin': 'tennessee martin',
    };
    if (aliases[t]) t = aliases[t];
    return t;
  }

  function liqNameHit(a, b) {
    const left = liqCanon(a);
    const right = liqCanon(b);
    if (!left || !right) return false;
    if (left === right) return true;
    if (left.indexOf(right) >= 0 || right.indexOf(left) >= 0) return true;
    const lt = left.split(' ').filter((x) => x.length > 1);
    const rt = right.split(' ').filter((x) => x.length > 1);
    if (!lt.length || !rt.length) return false;
    let hits = 0;
    for (let i = 0; i < lt.length; i++) {
      if (rt.indexOf(lt[i]) >= 0) hits++;
    }
    return hits >= Math.min(2, lt.length, rt.length);
  }

  function findLiquidityGame(pick, venueStore) {
    const games = (venueStore && venueStore.games) || [];
    if (!pick || !games.length) return null;
    const away = pick.away || '';
    const home = pick.home || '';
    for (let i = 0; i < games.length; i++) {
      const g = games[i];
      if (!g) continue;
      const fwd = liqNameHit(away, g.away) && liqNameHit(home, g.home);
      const rev = liqNameHit(away, g.home) && liqNameHit(home, g.away);
      if (fwd || rev) return { game: g, flipped: !fwd && rev };
    }
    return null;
  }

  function isNhlOrMlb(pick, game) {
    const blob = [
      pick && pick.sport,
      pick && pick.league,
      game && game.sport,
      game && game.league,
      game && game.eventName,
    ]
      .filter(Boolean)
      .join(' ')
      .toUpperCase();
    return /\bNHL\b/.test(blob) || /\bMLB\b/.test(blob) || /HOCKEY/.test(blob) || /\bBASEBALL\b/.test(blob);
  }

  /** +1.5 priced between +100 and -145 (inclusive). */
  function plus15InJuiceBand(line, top3) {
    if (Math.abs(Number(line) - 1.5) > 0.05) return false;
    const rows = Array.isArray(top3) ? top3 : [];
    for (let i = 0; i < rows.length; i++) {
      const odds = Number(rows[i] && rows[i].odds);
      if (Number.isFinite(odds) && odds >= -145 && odds <= 100) return true;
    }
    return false;
  }

  function spreadHasPlus15Band(sp) {
    if (!sp || typeof sp !== 'object') return false;
    return (
      plus15InJuiceBand(sp.awayLine, sp.awayTop3) || plus15InJuiceBand(sp.homeLine, sp.homeTop3)
    );
  }

  /**
   * Liquidity book for disparity:
   * NHL/MLB → ML, unless +1.5 is +100…-145 then use that spread.
   * Else → match the pick market (ATS prefers spread).
   */
  function bookForPick(pick, game) {
    if (!game) return null;
    const sp = game.spread;
    const ml = game.moneyline;
    if (isNhlOrMlb(pick, game)) {
      if (spreadHasPlus15Band(sp)) return sp;
      if (ml && sumTop3Sizes(ml.awayTop3) + sumTop3Sizes(ml.homeTop3) > 0) return ml;
      return ml || sp || null;
    }
    if (marketOf(pick) === 'ml') return ml || null;
    const spTot = sp ? Number(sp.awayTotal || 0) + Number(sp.homeTotal || 0) : 0;
    if (spTot > 0) return sp;
    return ml || sp || null;
  }

  function venueSideSums(pick, venueStore) {
    const hit = findLiquidityGame(pick, venueStore);
    if (!hit || !hit.game) return null;
    const book = bookForPick(pick, hit.game);
    if (!book) return null;
    let awayTop = book.awayTop3;
    let homeTop = book.homeTop3;
    let awayLine = book.awayLine;
    let homeLine = book.homeLine;
    let awayLabel = hit.game.away || 'Away';
    let homeLabel = hit.game.home || 'Home';
    if (hit.flipped) {
      const tt = awayTop;
      awayTop = homeTop;
      homeTop = tt;
      const tl = awayLabel;
      awayLabel = homeLabel;
      homeLabel = tl;
      const ln = awayLine;
      awayLine = homeLine;
      homeLine = ln;
    }
    return {
      awaySum: sumTop3Sizes(awayTop),
      homeSum: sumTop3Sizes(homeTop),
      awayLabel,
      homeLabel,
      ratio: top3Ratio(sumTop3Sizes(awayTop), sumTop3Sizes(homeTop)).ratio,
      heavy: top3Ratio(sumTop3Sizes(awayTop), sumTop3Sizes(homeTop)).heavy,
    };
  }

  function fmtSpreadLine(n) {
    if (n == null || n === '' || Number.isNaN(Number(n))) return '';
    const v = Number(n);
    if (v > 0) return '+' + v;
    return String(v);
  }

  function sumTop3Sizes(levels) {
    const rows = Array.isArray(levels) ? levels : [];
    let tot = 0;
    for (let i = 0; i < rows.length; i++) {
      const v = Number(rows[i] && rows[i].size);
      if (Number.isFinite(v) && v > 0) tot += v;
    }
    return tot;
  }

  function top3Ratio(a, b) {
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    if (hi <= 0) return { ratio: 1, heavy: null };
    if (lo <= 0) return { ratio: hi > 0 ? 99 : 1, heavy: a >= b ? 'away' : 'home' };
    return {
      ratio: hi / lo,
      heavy: a > b ? 'away' : b > a ? 'home' : null,
    };
  }

  /** Only highlight at 2×+ side disparity (no color under that). */
  function ratioTier(ratio) {
    if (ratio >= 3) return 'hot';
    if (ratio >= 2) return 'warm';
    return '';
  }

  function renderTop3Levels(levels, oppLevels) {
    const rows = Array.isArray(levels) ? levels : [];
    const opp = Array.isArray(oppLevels) ? oppLevels : [];
    if (!rows.length) return '<div class="meta">—</div>';
    return (
      `<div class="liq-top3">` +
      rows
        .map((lv, i) => {
          const size = Number(lv && lv.size) || 0;
          const oppSize = Number(opp[i] && opp[i].size) || 0;
          // Highlight this raw price row when its $ is ≥2× the matching row on the other side
          let beat = '';
          if (size > 0 && (oppSize <= 0 || size / oppSize >= 2)) {
            const rowRatio = oppSize > 0 ? size / oppSize : 99;
            const rowTier = ratioTier(rowRatio);
            if (rowTier) beat = ` is-skew-level liq-level-${rowTier}`;
          }
          return (
            `<div class="liq-level${beat}"><span class="odds">${fmtOddsShort(lv.odds)}</span>` +
            `<span class="size">${fmtUsd(lv.size)}</span></div>`
          );
        })
        .join('') +
      `</div>`
    );
  }

  function renderPickLiquidityCells(pick, venueStore, colClass) {
    const cls = colClass || 'col-4c';
    const hit = findLiquidityGame(pick, venueStore);
    if (!hit) {
      return {
        rowClass: '',
        cells: `<td class="col-liq ${cls}"><span class="meta">—</span></td>`,
      };
    }
    const g = hit.game;
    const book = bookForPick(pick, g) || {};
    let awayTop = book.awayTop3;
    let homeTop = book.homeTop3;
    let awayLine = book.awayLine;
    let homeLine = book.homeLine;
    let awayLabel = g.away || 'Away';
    let homeLabel = g.home || 'Home';
    if (hit.flipped) {
      const tt = awayTop;
      awayTop = homeTop;
      homeTop = tt;
      const tl = awayLabel;
      awayLabel = homeLabel;
      homeLabel = tl;
      const ln = awayLine;
      awayLine = homeLine;
      homeLine = ln;
    }
    const awaySum = sumTop3Sizes(awayTop);
    const homeSum = sumTop3Sizes(homeTop);
    const { ratio, heavy } = top3Ratio(awaySum, homeSum);
    const tier = ratioTier(ratio);
    const heavyName = heavy === 'away' ? shortTeamLabel(awayLabel) : heavy === 'home' ? shortTeamLabel(homeLabel) : '';
    const nhlMlb = isNhlOrMlb(pick, g);
    const bookNote = nhlMlb
      ? spreadHasPlus15Band(g.spread)
        ? ' · +1.5'
        : ' · ML'
      : '';
    const awayHead =
      escapeHtml(shortTeamLabel(awayLabel)) +
      (awayLine != null && awayLine !== '' ? ` ${fmtSpreadLine(awayLine)}` : '');
    const homeHead =
      escapeHtml(shortTeamLabel(homeLabel)) +
      (homeLine != null && homeLine !== '' ? ` ${fmtSpreadLine(homeLine)}` : '');
    const ratioHtml =
      awaySum + homeSum > 0
        ? `<div class="liq-ratio ${tier ? `liq-ratio-${tier}` : 'liq-ratio-flat'}" title="Ratio of summed top-3 $ at main line${bookNote}">${ratio.toFixed(1)}×${
            heavyName ? ' ' + escapeHtml(heavyName) : ''
          }</div>`
        : '';
    // Color # only for top-10 OI (1–3 hot, 4–10 warm) — not by book skew.
    const rankNum = g.rank != null ? Number(g.rank) : NaN;
    let rankCls = 'liq-rank';
    if (Number.isFinite(rankNum) && rankNum >= 1 && rankNum <= 10) {
      rankCls = rankNum <= 3 ? 'liq-rank liq-rank-hot' : 'liq-rank liq-rank-warm';
    }
    const awayWrap = heavy === 'away' && tier ? `liq-side-wrap is-heavy liq-sum-${tier}` : 'liq-side-wrap';
    const homeWrap = heavy === 'home' && tier ? `liq-side-wrap is-heavy liq-sum-${tier}` : 'liq-side-wrap';
    return {
      rowClass: tier ? 'liq-row-skew' : '',
      cells:
        `<td class="col-liq ${cls}">` +
        `<div class="liq-headrow"><span class="${rankCls}">#${g.rank != null ? g.rank : '—'}</span>` +
        `<span class="meta">${fmtUsdCompact(g.openInterest)}${bookNote ? `<span class="meta">${bookNote}</span>` : ''}</span></div>` +
        `<div class="liq-top-pair">` +
        `<div class="${awayWrap}"><div class="meta">${awayHead}</div>${renderTop3Levels(awayTop, homeTop)}</div>` +
        `<div class="${homeWrap}"><div class="meta">${homeHead}</div>${renderTop3Levels(homeTop, awayTop)}</div>` +
        `</div>${ratioHtml}</td>`,
    };
  }

  /** Combined 4C+NV top-3 $ ratio — only when both venues have books. */
  function renderCombinedRatioCell(pick) {
    const a4 = venueSideSums(pick, liqStore);
    const an = venueSideSums(pick, novigStore);
    const has4 = a4 && a4.awaySum + a4.homeSum > 0;
    const hasN = an && an.awaySum + an.homeSum > 0;
    const c = combinedSideSums(pick);
    if (!c) {
      let why = '—';
      if (has4 && !hasN) why = '4C only';
      else if (!has4 && hasN) why = 'NV only';
      return {
        rowClass: '',
        cells: `<td class="col-liq col-combined"><span class="meta" title="Combined ratio needs both 4C and NV">${why}</span></td>`,
      };
    }
    const tier = ratioTier(c.ratio);
    const heavyName =
      c.heavy === 'away'
        ? shortTeamLabel(c.awayLabel)
        : c.heavy === 'home'
          ? shortTeamLabel(c.homeLabel)
          : '';
    const parts = [];
    if (c.r4 != null) parts.push(`4C ${c.r4.toFixed(1)}×`);
    if (c.rN != null) parts.push(`NV ${c.rN.toFixed(1)}×`);
    return {
      rowClass: tier ? 'liq-row-skew' : '',
      cells:
        `<td class="col-liq col-combined">` +
        `<div class="liq-ratio ${tier ? `liq-ratio-${tier}` : 'liq-ratio-flat'}" title="4C+NV summed top-3 $ ratio">${c.ratio.toFixed(1)}×${
          heavyName ? ' ' + escapeHtml(heavyName) : ''
        }</div>` +
        (parts.length
          ? `<div class="liq-combined-meta meta">${parts.map(escapeHtml).join(' · ')}</div>`
          : '') +
        `<div class="meta">${fmtUsdCompact(c.awaySum)} / ${fmtUsdCompact(c.homeSum)}</div>` +
        `</td>`,
    };
  }

  function syncLiqVenue() {
    const table = document.querySelector('.picks-table');
    if (table) {
      table.classList.remove('liq-venue-both', 'liq-venue-4c', 'liq-venue-novig');
      table.classList.add('liq-venue-' + liqVenue);
    }
    document.querySelectorAll('.liq-venue-tab').forEach((btn) => {
      btn.classList.toggle('is-active', btn.getAttribute('data-venue') === liqVenue);
    });
  }

  function renderAll() {
    syncViewPanels();
    renderMarketTabs();
    if (activeView === 'season') {
      const bookHint = $('#book-hint');
      if (bookHint) bookHint.textContent = 'Season book · $100/game ATS or ML';
      let updated = seasonStatus.updatedAt
        ? 'Slate ' + new Date(seasonStatus.updatedAt).toLocaleString()
        : seasonStatus.loading
          ? 'Loading today’s slate…'
          : 'Season ATS/ML';
      if (seasonStatus.error) updated += ' · ' + seasonStatus.error;
      $('#updated-at').textContent = updated;
      renderSeasonTable();
      return;
    }
    const marketPicks = picksForMarket(activeMarket);
    const aggs = summarize(marketPicks);
    let updated = store.updatedAt
      ? 'Updated ' + new Date(store.updatedAt).toLocaleString()
      : marketPicks.length
        ? `${marketPicks.length} ${marketLabel(activeMarket)} picks`
        : 'No data yet';
    if (liqStore.updatedAt) {
      updated +=
        ' · 4C ' + new Date(liqStore.updatedAt).toLocaleString();
    }
    if (novigStore.updatedAt) {
      updated +=
        ' · NV ' + new Date(novigStore.updatedAt).toLocaleString();
    }
    $('#updated-at').textContent = updated;
    const bookHint = $('#book-hint');
    if (bookHint) {
      bookHint.textContent = activeMarket === 'ml' ? 'ML book · separate from ATS' : 'ATS book · separate from ML';
    }
    const chartTitle = $('#chart-title');
    if (chartTitle) chartTitle.textContent = `${marketLabel(activeMarket)} $ equity`;
    const picksTitle = $('#picks-title');
    if (picksTitle) picksTitle.textContent = `${marketLabel(activeMarket)} picks`;
    renderDayStats();
    renderTrustStats();
    renderGoodSignalStats();
    renderDogLiqStats();
    renderCards(aggs);
    renderChart();
    renderTable();
    renderSharpPlays();
  }

  function normalizeStore(raw) {
    if (!raw || typeof raw !== 'object') return { updatedAt: null, picks: [], sharpPlays: [] };
    if (Array.isArray(raw)) return { updatedAt: null, picks: raw, sharpPlays: [] };
    return {
      updatedAt: raw.updatedAt || null,
      picks: Array.isArray(raw.picks) ? raw.picks : [],
      sharpPlays: Array.isArray(raw.sharpPlays) ? raw.sharpPlays : [],
    };
  }

  function renderSharpPlays() {
    const list = $('#sharp-plays-list');
    const empty = $('#sharp-plays-empty');
    const meta = $('#sharp-plays-meta');
    if (!list || !empty) return;
    const plays = Array.isArray(store.sharpPlays) ? store.sharpPlays.slice() : [];
    plays.sort(
      (a, b) => (Date.parse(b.capturedAt || '') || 0) - (Date.parse(a.capturedAt || '') || 0)
    );
    if (meta) {
      meta.textContent = plays.length ? plays.length + ' alert' + (plays.length === 1 ? '' : 's') : '';
    }
    if (!plays.length) {
      list.innerHTML = '';
      empty.hidden = false;
      return;
    }
    empty.hidden = true;
    list.innerHTML = plays
      .map((p) => {
        const books = Array.isArray(p.books) ? p.books : [];
        const booksHtml = books.length
          ? `<div class="sharp-play-books-heading">${escapeHtml(
              p.booksHeading || books.length + ' sportsbooks moved'
            )}</div>` +
            `<div class="sharp-play-books">` +
            books
              .map((b) => {
                const from = b.from || '';
                const to = b.to || '';
                return (
                  `<div class="sharp-play-book">` +
                  `<span class="sharp-play-book-name">${escapeHtml(b.name || '')}</span>` +
                  `<span class="sharp-play-book-move">` +
                  (from ? `<span>${escapeHtml(from)}</span>` : '') +
                  (from && to ? `<span class="sharp-play-book-arrow">→</span>` : '') +
                  (to ? `<strong>${escapeHtml(to)}</strong>` : '') +
                  `</span></div>`
                );
              })
              .join('') +
            `</div>`
          : '';
        const metaLine = [p.sport, p.gameNum, p.market].filter(Boolean).join(' · ');
        const matchup =
          p.matchup ||
          ([p.away, p.home].filter(Boolean).join(' @ ') || '—');
        return (
          `<article class="sharp-play-card">` +
          `<div class="sharp-play-top">` +
          `<span class="sharp-play-brand">Sharp play</span>` +
          `<span class="sharp-play-time">${escapeHtml(p.alertTime || '')}</span>` +
          `</div>` +
          (metaLine ? `<div class="sharp-play-meta">${escapeHtml(metaLine)}</div>` : '') +
          (p.startText ? `<div class="sharp-play-meta">${escapeHtml(p.startText)}</div>` : '') +
          `<div class="sharp-play-matchup">${escapeHtml(matchup)}</div>` +
          `<div class="sharp-play-summary">` +
          `<div class="sharp-play-summary-item">` +
          `<span class="sharp-play-label">Sharp side</span>` +
          `<span class="sharp-play-selection">${escapeHtml(p.selection || '—')}</span>` +
          `</div>` +
          `<div class="sharp-play-summary-item">` +
          `<span class="sharp-play-label">Avg book move</span>` +
          `<span class="sharp-play-move">${escapeHtml(p.avgMove || '—')}</span>` +
          `</div>` +
          `</div>` +
          booksHtml +
          `</article>`
        );
      })
      .join('');
  }

  // ——— ESPN live grade (browser) — settle open picks as soon as ESPN marks FINAL ———
  const ESPN_SITE = 'https://site.api.espn.com/apis/site/v2/sports';
  const ESPN_SPORT = {
    NFL: { path: 'football/nfl', q: '' },
    NCAAF: { path: 'football/college-football', q: '&groups=80&limit=400' },
    CFB: { path: 'football/college-football', q: '&groups=80&limit=400' },
    NBA: { path: 'basketball/nba', q: '' },
    NCAAB: { path: 'basketball/mens-college-basketball', q: '&groups=50&limit=400' },
    CBB: { path: 'basketball/mens-college-basketball', q: '&groups=50&limit=400' },
    NHL: { path: 'hockey/nhl', q: '' },
    MLB: { path: 'baseball/mlb', q: '' },
    WNBA: { path: 'basketball/wnba', q: '' },
  };
  const ESPN_ALIASES = {
    'n y giants': 'new york giants',
    'ny giants': 'new york giants',
    'n y jets': 'new york jets',
    'l a clippers': 'los angeles clippers',
    'la clippers': 'los angeles clippers',
    'l a lakers': 'los angeles lakers',
    'la lakers': 'los angeles lakers',
    'ut martin': 'tennessee martin',
    'cs fullerton': 'cal state fullerton',
    'ul lafayette': 'louisiana',
    'miami ohio': 'miami oh',
    'illinois chicago': 'uic',
    'middle tennessee st': 'middle tennessee',
    'unc greensboro': 'north carolina greensboro',
    mississippi: 'ole miss',
    'ole miss': 'ole miss',
    olemiss: 'ole miss',
    'appalachian state': 'app state',
    'app state': 'app state',
    ipfw: 'purdue fort wayne',
    'fort wayne': 'purdue fort wayne',
    'se missouri state': 'southeast missouri',
    'se missouri': 'southeast missouri',
    'southeast missouri state': 'southeast missouri',
    umkc: 'kansas city',
    'kansas city': 'kansas city',
    'kennesaw state': 'kennesaw',
    'elon university': 'elon',
    'tarleton state': 'tarleton',
    vmi: 'vmi',
    'virginia military': 'vmi',
  };
  const ESPN_FILLER = { state: 1, university: 1, univ: 1, college: 1, tech: 1, the: 1 };
  const _espnBoardCache = Object.create(null);
  let _espnGradeInFlight = false;

  function espnCanon(s) {
    let t = String(s || '')
      .toLowerCase()
      .replace(/[\u2018\u2019']/g, '')
      .replace(/&/g, ' and ')
      .replace(/\./g, ' ')
      .replace(/[^a-z0-9]+/g, ' ')
      .replace(/\b(university|univ|the|saint|st)\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (ESPN_ALIASES[t]) t = ESPN_ALIASES[t];
    return t;
  }

  function espnCompact(s) {
    return espnCanon(s).replace(/\s+/g, '');
  }

  function espnTeamKeys(team) {
    if (!team) return [];
    return [
      team.shortDisplayName,
      team.location,
      team.displayName,
      team.name,
      team.abbreviation,
      team.nickname,
    ]
      .filter(Boolean)
      .map(espnCanon);
  }

  function espnNameHit(needles, keys) {
    let raw = espnCanon(needles);
    const need = raw.split(' ').filter((t) => t.length > 1 && t !== 'vs' && t !== 'at' && t !== 'and');
    if (!need.length) return false;
    const keyed = (keys || []).map((k) => ESPN_ALIASES[k] || k);
    const hay = keyed.join(' ');
    const hayC = espnCompact(hay);
    const needleC = espnCompact(raw);
    if (needleC && hayC.indexOf(needleC) >= 0) return true;
    if (hayC && needleC.indexOf(hayC) >= 0 && hayC.length >= 4) return true;
    let hits = 0;
    for (let i = 0; i < need.length; i++) {
      if (hay.indexOf(need[i]) >= 0 || hayC.indexOf(need[i]) >= 0) hits++;
    }
    if (hits >= Math.min(2, need.length) || (need.length === 1 && hits === 1)) return true;
    // Soft: ESPN short labels ("App State") ↔ full OL names ("Appalachian State")
    for (let k = 0; k < keyed.length; k++) {
      const ktAll = String(keyed[k] || '')
        .split(' ')
        .filter((t) => t.length > 1 && t !== 'vs' && t !== 'at' && t !== 'and');
      if (!ktAll.length) continue;
      const kt = ktAll.filter((t) => !ESPN_FILLER[t]);
      const use = kt.length ? kt : ktAll;
      let ok = true;
      for (let i = 0; i < use.length; i++) {
        const tok = use[i];
        let aligned = false;
        for (let j = 0; j < need.length; j++) {
          const nt = need[j];
          if (nt === tok || (tok.length >= 3 && (nt.indexOf(tok) === 0 || tok.indexOf(nt) === 0))) {
            aligned = true;
            break;
          }
          if (tok.length >= 3 && needleC.indexOf(tok) >= 0) {
            aligned = true;
            break;
          }
        }
        if (!aligned) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
    return false;
  }

  function sportConfOf(pick) {
    const sport = String(pick.sport || '').toUpperCase().trim();
    if (ESPN_SPORT[sport]) return ESPN_SPORT[sport];
    const league = String(pick.league || '').toUpperCase();
    const keys = Object.keys(ESPN_SPORT).sort((a, b) => b.length - a.length);
    for (let i = 0; i < keys.length; i++) {
      if (league.indexOf(keys[i]) >= 0) return ESPN_SPORT[keys[i]];
    }
    if (/COLLEGE FOOTBALL|NCAAF|^CFB/.test(league)) return ESPN_SPORT.NCAAF;
    if (/COLLEGE BASKETBALL|NCAAB|CBB/.test(league)) return ESPN_SPORT.NCAAB;
    return null;
  }

  function ymdsForPick(pick) {
    const out = [];
    const pushIso = (iso) => {
      if (!iso) return;
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return;
      const fmt = (x) =>
        '' +
        x.getUTCFullYear() +
        String(x.getUTCMonth() + 1).padStart(2, '0') +
        String(x.getUTCDate()).padStart(2, '0');
      out.push(fmt(d), fmt(new Date(d.getTime() - 86400000)), fmt(new Date(d.getTime() + 86400000)));
      try {
        const parts = new Intl.DateTimeFormat('en-US', {
          timeZone: 'America/New_York',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).formatToParts(d);
        const y = parts.find((p) => p.type === 'year').value;
        const m = parts.find((p) => p.type === 'month').value;
        const day = parts.find((p) => p.type === 'day').value;
        const et = '' + y + m + day;
        out.push(et);
        const etDate = new Date(Date.UTC(Number(y), Number(m) - 1, Number(day)));
        out.push(fmt(new Date(etDate.getTime() - 86400000)), fmt(new Date(etDate.getTime() + 86400000)));
      } catch (_) {
        /* ignore */
      }
    };
    pushIso(pick.startAt);
    pushIso(pick.loggedAt);
    pushIso(new Date().toISOString());
    const seen = Object.create(null);
    const res = [];
    for (let i = 0; i < out.length; i++) {
      if (!seen[out[i]]) {
        seen[out[i]] = 1;
        res.push(out[i]);
      }
    }
    return res;
  }

  function profitFromResult(result, american) {
    if (result === 'P') return 0;
    if (result === 'L') return -1;
    let a = Number(american);
    if (!Number.isFinite(a) || a === 0) a = -110;
    if (a > 0) return Math.round((a / 100) * 10000) / 10000;
    return Math.round((100 / Math.abs(a)) * 10000) / 10000;
  }

  function gradeTakeResult(pick, awayScore, homeScore) {
    const a = Number(awayScore);
    const h = Number(homeScore);
    if (!Number.isFinite(a) || !Number.isFinite(h)) return null;
    const pickIsAway = String(pick.takeSide || pick.side || '').toLowerCase() === 'away';
    const pickScore = pickIsAway ? a : h;
    const oppScore = pickIsAway ? h : a;
    if (marketOf(pick) === 'spread') {
      const line = Number(pick.line);
      if (!Number.isFinite(line)) return null;
      const margin = pickScore + line - oppScore;
      if (margin > 0) return 'W';
      if (margin < 0) return 'L';
      return 'P';
    }
    if (pickScore > oppScore) return 'W';
    if (pickScore < oppScore) return 'L';
    return 'P';
  }

  function parseEspnFinal(ev) {
    const comp = (ev && ev.competitions && ev.competitions[0]) || null;
    if (!comp) return null;
    const st = (comp.status && comp.status.type) || {};
    const name = String(st.name || st.description || '').toUpperCase();
    const completed =
      st.completed === true || name === 'STATUS_FINAL' || name === 'STATUS_FULL_TIME';
    if (!completed) return null;
    const teams = comp.competitors || [];
    let away = null;
    let home = null;
    for (let i = 0; i < teams.length; i++) {
      const t = teams[i];
      if (!t) continue;
      if (t.homeAway === 'away') away = t;
      if (t.homeAway === 'home') home = t;
    }
    if (!away || !home) return null;
    const as = Number(away.score);
    const hs = Number(home.score);
    if (!Number.isFinite(as) || !Number.isFinite(hs)) return null;
    return {
      away: as,
      home: hs,
      eventId: String(ev.id || ''),
      awayName: (away.team && away.team.displayName) || '',
      homeName: (home.team && home.team.displayName) || '',
      awayKeys: espnTeamKeys(away.team),
      homeKeys: espnTeamKeys(home.team),
      detail: st.detail || st.description || 'Final',
    };
  }

  async function fetchEspnBoard(conf, ymd) {
    const dateKey = ymd ? String(ymd) : 'live';
    const key = conf.path + '|' + dateKey;
    const hit = _espnBoardCache[key];
    if (hit && Date.now() - hit.at < 45000) return hit.data;
    // conf.q already starts with & when present (e.g. &groups=50&limit=400).
    let url = ESPN_SITE + '/' + conf.path + '/scoreboard';
    if (ymd) url += '?dates=' + encodeURIComponent(ymd) + (conf.q || '');
    else if (conf.q) url += '?' + String(conf.q).replace(/^&/, '');
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) {
      _espnBoardCache[key] = { at: Date.now(), data: null };
      return null;
    }
    const data = await res.json();
    _espnBoardCache[key] = { at: Date.now(), data: data };
    return data;
  }

  async function findEspnFinal(pick) {
    const conf = sportConfOf(pick);
    if (!conf) return null;
    const away = String(pick.away || '');
    const home = String(pick.home || '');
    const ymds = ymdsForPick(pick);
    for (let i = 0; i < ymds.length; i++) {
      const board = await fetchEspnBoard(conf, ymds[i]);
      const events = (board && board.events) || [];
      for (let j = 0; j < events.length; j++) {
        const parsed = parseEspnFinal(events[j]);
        if (!parsed) continue;
        const fwd = espnNameHit(away, parsed.awayKeys) && espnNameHit(home, parsed.homeKeys);
        const rev = espnNameHit(away, parsed.homeKeys) && espnNameHit(home, parsed.awayKeys);
        if (!fwd && !rev) continue;
        if (rev && !fwd) {
          return {
            away: parsed.home,
            home: parsed.away,
            eventId: parsed.eventId,
            awayName: parsed.homeName,
            homeName: parsed.awayName,
            detail: parsed.detail,
          };
        }
        return parsed;
      }
    }
    return null;
  }

  function isOpenPick(pick) {
    const r = String((pick && pick.result) || '').toUpperCase();
    return r !== 'W' && r !== 'L' && r !== 'P';
  }

  function applyEspnGrade(pick, fin) {
    if (marketOf(pick) === 'spread' && (pick.line == null || pick.line === '')) return false;
    const result = gradeTakeResult(pick, fin.away, fin.home);
    if (!result) return false;
    pick.result = result;
    pick.profit = profitFromResult(result, pick.price);
    pick.awayScore = fin.away;
    pick.homeScore = fin.home;
    pick.gradedAt = new Date().toISOString();
    pick.gradeSource = 'espn';
    pick.gradeDetail = fin.detail || 'Final';
    if (fin.eventId) pick.espnEventId = fin.eventId;
    if (fin.awayName) pick.espnAway = fin.awayName;
    if (fin.homeName) pick.espnHome = fin.homeName;
    return true;
  }

  async function gradeOpenPicksFromEspn() {
    if (_espnGradeInFlight || !store || !Array.isArray(store.picks)) return 0;
    _espnGradeInFlight = true;
    let graded = 0;
    try {
      const now = Date.now();
      const open = store.picks.filter((p) => {
        if (!p || !isOpenPick(p)) return false;
        const start = parseStartMs(p);
        if (start != null && start > now + 5 * 60 * 1000) return false;
        return !!sportConfOf(p);
      });
      for (let i = 0; i < open.length; i++) {
        const pick = open[i];
        try {
          const fin = await findEspnFinal(pick);
          if (!fin) continue;
          if (applyEspnGrade(pick, fin)) graded++;
        } catch (_) {
          /* keep going */
        }
      }
      if (graded) {
        store.updatedAt = new Date().toISOString();
        renderAll();
      }
    } finally {
      _espnGradeInFlight = false;
    }
    return graded;
  }

  function applyLiquidityPayload(raw, venue) {
    if (!raw || typeof raw !== 'object') return;
    const next = {
      updatedAt: raw.updatedAt || null,
      games: Array.isArray(raw.games) ? raw.games : [],
      error: raw.error || null,
    };
    if (venue === 'novig') novigStore = next;
    else liqStore = next;
    if (store && store.picks && store.picks.length) renderAll();
  }

  async function loadLiquidityRemote() {
    const stamp = Date.now();
    try {
      const res = await fetch('./data/liquidity.json?t=' + stamp, { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      applyLiquidityPayload(await res.json(), '4c');
    } catch (_) {
      liqStore = {
        updatedAt: null,
        games: [],
        error: 'liquidity.json not loaded yet',
      };
    }
    try {
      const res = await fetch('./data/novig_liquidity.json?t=' + stamp, { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      applyLiquidityPayload(await res.json(), 'novig');
    } catch (_) {
      novigStore = {
        updatedAt: null,
        games: [],
        error: 'novig_liquidity.json not loaded yet',
      };
    }
  }

  async function loadTrustRemote() {
    const stamp = Date.now();
    try {
      const res = await fetch('./data/liq_trust.json?t=' + stamp, { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const raw = await res.json();
      trustStore = {
        updatedAt: raw && raw.updatedAt ? raw.updatedAt : null,
        summary: (raw && raw.summary) || { all: null, '4c': null, novig: null },
        signals: Array.isArray(raw && raw.signals) ? raw.signals : [],
      };
      renderTrustStats();
    } catch (_) {
      trustStore = {
        updatedAt: null,
        summary: { all: null, '4c': null, novig: null },
        signals: [],
      };
      renderTrustStats();
    }
  }

  // ——— Today's slate · season ATS / ML ($100/game) ———
  const ESPN_CORE = 'https://sports.core.api.espn.com/v2/sports';
  /** NHL/MLB: use −1.5 when that juice is in [−150, +110]; else ML. */
  const NHL_MLB_MINUS15_LO = -150;
  const NHL_MLB_MINUS15_HI = 110;

  const SEASON_SPORTS = [
    { key: 'NHL', label: 'NHL', path: 'hockey/nhl', core: 'hockey/leagues/nhl', q: '', mode: 'ml15' },
    { key: 'MLB', label: 'MLB', path: 'baseball/mlb', core: 'baseball/leagues/mlb', q: '', mode: 'ml15' },
    { key: 'NBA', label: 'NBA', path: 'basketball/nba', core: 'basketball/leagues/nba', q: '', mode: 'ats' },
    { key: 'NFL', label: 'NFL', path: 'football/nfl', core: 'football/leagues/nfl', q: '', mode: 'ats' },
    {
      key: 'NCAAB',
      label: 'NCAAB',
      path: 'basketball/mens-college-basketball',
      core: 'basketball/leagues/mens-college-basketball',
      q: '&groups=50&limit=400',
      mode: 'ats',
    },
    {
      key: 'NCAAF',
      label: 'NCAAF',
      path: 'football/college-football',
      core: 'football/leagues/college-football',
      q: '&groups=80&limit=400',
      mode: 'ats',
    },
    { key: 'WNBA', label: 'WNBA', path: 'basketball/wnba', core: 'basketball/leagues/wnba', q: '', mode: 'ats' },
  ];

  function etYmdCompact(ms) {
    const key = etDateKey(ms || Date.now());
    return key ? key.replace(/-/g, '') : '';
  }

  function seasonYearFallback(sportKey) {
    const now = new Date();
    const y = now.getUTCFullYear();
    const m = now.getUTCMonth();
    if (sportKey === 'NBA' || sportKey === 'NHL' || sportKey === 'NCAAB' || sportKey === 'WNBA') {
      return m >= 7 ? y + 1 : y;
    }
    return y;
  }

  function fmtAbsDollars(dollars) {
    if (!Number.isFinite(dollars)) return '—';
    const sign = dollars > 0 ? '+' : dollars < 0 ? '-' : '';
    const abs = Math.abs(dollars);
    const body =
      Math.abs(abs - Math.round(abs)) < 0.05
        ? Math.round(abs).toLocaleString('en-US')
        : abs.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
    return sign + '$' + body;
  }

  async function mapPool(items, concurrency, fn) {
    const list = items || [];
    const out = new Array(list.length);
    let i = 0;
    async function worker() {
      while (i < list.length) {
        const idx = i++;
        out[idx] = await fn(list[idx], idx);
      }
    }
    const n = Math.max(1, Math.min(concurrency || 4, list.length || 1));
    await Promise.all(Array.from({ length: n }, () => worker()));
    return out;
  }

  function parseAmericanOdds(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number' && Number.isFinite(v) && v !== 0) return v;
    const s = String(v).trim();
    if (/^even$/i.test(s)) return 100;
    const n = Number(s.replace(/^\+/, ''));
    return Number.isFinite(n) && n !== 0 ? n : null;
  }

  function parseSpreadLine(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    const n = Number(String(v).trim().replace(/^\+/, ''));
    return Number.isFinite(n) ? n : null;
  }

  /** $100 flat stake at American odds. */
  function profitAt100(american, result) {
    const r = String(result || '').toUpperCase();
    if (r === 'P') return 0;
    if (r === 'L') return -100;
    if (r !== 'W') return null;
    const a = parseAmericanOdds(american);
    if (a == null) return null;
    if (a > 0) return (a / 100) * 100;
    return (100 / Math.abs(a)) * 100;
  }

  function competitorScore(c) {
    if (!c) return null;
    if (c.score && typeof c.score === 'object') {
      const n = Number(c.score.value != null ? c.score.value : c.score.displayValue);
      return Number.isFinite(n) ? n : null;
    }
    const n = Number(c.score);
    return Number.isFinite(n) ? n : null;
  }

  function pickEspnOddsItem(items) {
    const list = items || [];
    if (!list.length) return null;
    const prefer = list.find((it) => {
      const id = String((it.provider && it.provider.id) || '');
      const name = String((it.provider && it.provider.name) || '');
      return id === '100' || /draftkings/i.test(name);
    });
    return prefer || list[0];
  }

  function sideClosePrice(sideOdds, mode) {
    if (!sideOdds) return null;
    const close = sideOdds.close || {};
    if (mode === 'ml') {
      const ml =
        parseAmericanOdds(close.moneyLine && close.moneyLine.american) ||
        parseAmericanOdds(sideOdds.moneyLine) ||
        parseAmericanOdds(
          sideOdds.current && sideOdds.current.moneyLine && sideOdds.current.moneyLine.american
        );
      return ml == null ? null : { price: ml, line: null, mode: 'ml' };
    }
    const line =
      parseSpreadLine(close.pointSpread && close.pointSpread.american) ||
      parseSpreadLine(close.pointSpread && close.pointSpread.alternateDisplayValue) ||
      null;
    const juice =
      parseAmericanOdds(close.spread && close.spread.american) ||
      parseAmericanOdds(sideOdds.spreadOdds) ||
      parseAmericanOdds(sideOdds.current && sideOdds.current.spread && sideOdds.current.spread.american);
    if (line == null || juice == null) return null;
    return { price: juice, line, mode: 'ats' };
  }

  function isApproxLine(line, target) {
    return line != null && Number.isFinite(line) && Math.abs(line - target) < 0.05;
  }

  function sideOddsSpreadParts(sideOdds, preferCurrent) {
    if (!sideOdds) return null;
    const cur = sideOdds.current || {};
    const close = sideOdds.close || {};
    const open = sideOdds.open || {};
    let line = null;
    let juice = null;
    if (preferCurrent) {
      line =
        parseSpreadLine(cur.pointSpread && cur.pointSpread.american) ||
        parseSpreadLine(cur.pointSpread && cur.pointSpread.alternateDisplayValue) ||
        parseSpreadLine(close.pointSpread && close.pointSpread.american) ||
        parseSpreadLine(close.pointSpread && close.pointSpread.alternateDisplayValue) ||
        parseSpreadLine(open.pointSpread && open.pointSpread.american) ||
        parseSpreadLine(open.pointSpread && open.pointSpread.alternateDisplayValue) ||
        null;
      juice =
        parseAmericanOdds(cur.spread && cur.spread.american) ||
        parseAmericanOdds(sideOdds.spreadOdds) ||
        parseAmericanOdds(close.spread && close.spread.american) ||
        parseAmericanOdds(open.spread && open.spread.american);
    } else {
      line =
        parseSpreadLine(close.pointSpread && close.pointSpread.american) ||
        parseSpreadLine(close.pointSpread && close.pointSpread.alternateDisplayValue) ||
        parseSpreadLine(cur.pointSpread && cur.pointSpread.american) ||
        parseSpreadLine(cur.pointSpread && cur.pointSpread.alternateDisplayValue) ||
        parseSpreadLine(open.pointSpread && open.pointSpread.american) ||
        parseSpreadLine(open.pointSpread && open.pointSpread.alternateDisplayValue) ||
        null;
      juice =
        parseAmericanOdds(close.spread && close.spread.american) ||
        parseAmericanOdds(sideOdds.spreadOdds) ||
        parseAmericanOdds(cur.spread && cur.spread.american) ||
        parseAmericanOdds(open.spread && open.spread.american);
    }
    if (line == null || juice == null) return null;
    return { line, price: juice };
  }

  function sideOddsMlParts(sideOdds, preferCurrent) {
    if (!sideOdds) return null;
    const cur = sideOdds.current || {};
    const close = sideOdds.close || {};
    const open = sideOdds.open || {};
    let ml = null;
    if (preferCurrent) {
      ml =
        parseAmericanOdds(cur.moneyLine && cur.moneyLine.american) ||
        parseAmericanOdds(sideOdds.moneyLine) ||
        parseAmericanOdds(close.moneyLine && close.moneyLine.american) ||
        parseAmericanOdds(open.moneyLine && open.moneyLine.american);
    } else {
      ml =
        parseAmericanOdds(close.moneyLine && close.moneyLine.american) ||
        parseAmericanOdds(sideOdds.moneyLine) ||
        parseAmericanOdds(cur.moneyLine && cur.moneyLine.american) ||
        parseAmericanOdds(open.moneyLine && open.moneyLine.american);
    }
    return ml == null ? null : { price: ml, line: null };
  }

  /** True when the −1.5 side is priced in [−150, +110]. */
  function nhlMlbMinus15InBand(oddsItem, preferCurrent) {
    if (!oddsItem) return false;
    const sides = [oddsItem.awayTeamOdds, oddsItem.homeTeamOdds];
    for (let i = 0; i < sides.length; i++) {
      const sp = sideOddsSpreadParts(sides[i], preferCurrent);
      if (sp && isApproxLine(sp.line, -1.5) && sp.price >= NHL_MLB_MINUS15_LO && sp.price <= NHL_MLB_MINUS15_HI) {
        return true;
      }
    }
    return false;
  }

  /**
   * NHL/MLB market pick for one side:
   * use ±1.5 when −1.5 juice is −150…+110; otherwise ML.
   */
  function resolveNhlMlbSidePrice(oddsItem, isAway, preferCurrent) {
    if (!oddsItem) return null;
    const sideOdds = isAway ? oddsItem.awayTeamOdds : oddsItem.homeTeamOdds;
    if (nhlMlbMinus15InBand(oddsItem, preferCurrent)) {
      const sp = sideOddsSpreadParts(sideOdds, preferCurrent);
      if (sp && (isApproxLine(sp.line, -1.5) || isApproxLine(sp.line, 1.5))) {
        return { price: sp.price, line: sp.line, mode: 'ats' };
      }
    }
    const ml = sideOddsMlParts(sideOdds, preferCurrent);
    if (!ml) return null;
    return { price: ml.price, line: null, mode: 'ml' };
  }

  function seasonModeLabel(mode) {
    if (mode === 'ml') return 'ML';
    if (mode === 'ml15') return 'ML/−1.5';
    return 'ATS';
  }

  function resolveSeasonSidePrice(sport, oddsItem, isAway) {
    if (!sport) return null;
    if (sport.mode === 'ml15') return resolveNhlMlbSidePrice(oddsItem, isAway, false);
    const sideOdds = isAway ? oddsItem.awayTeamOdds : oddsItem.homeTeamOdds;
    return sideClosePrice(sideOdds, sport.mode);
  }

  async function fetchTeamSchedule(sport, seasonYear, teamId) {
    const key = sport.key + '|' + seasonYear + '|' + teamId;
    const hit = _seasonSchedCache[key];
    if (hit && Date.now() - hit.at < 6 * 60 * 60 * 1000) return hit.data;
    let url = ESPN_SITE + '/' + sport.path + '/teams/' + teamId + '/schedule';
    if (seasonYear) url += '?season=' + encodeURIComponent(seasonYear);
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) {
      _seasonSchedCache[key] = { at: Date.now(), data: null };
      return null;
    }
    const data = await res.json();
    _seasonSchedCache[key] = { at: Date.now(), data };
    return data;
  }

  async function fetchEventClosingOdds(sport, eventId, competitionId) {
    const eid = String(eventId || '');
    const cid = String(competitionId || eventId || '');
    if (!eid) return null;
    const key = sport.core + '|' + eid;
    const hit = _seasonOddsCache[key];
    if (hit && Date.now() - hit.at < 12 * 60 * 60 * 1000) return hit.item;
    const url = ESPN_CORE + '/' + sport.core + '/events/' + eid + '/competitions/' + cid + '/odds';
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) {
        _seasonOddsCache[key] = { at: Date.now(), item: null };
        return null;
      }
      const data = await res.json();
      const item = pickEspnOddsItem(data && data.items);
      _seasonOddsCache[key] = { at: Date.now(), item: item || null };
      return item || null;
    } catch (_) {
      _seasonOddsCache[key] = { at: Date.now(), item: null };
      return null;
    }
  }

  function gradeMlResult(teamScore, oppScore) {
    if (!Number.isFinite(teamScore) || !Number.isFinite(oppScore)) return null;
    if (teamScore > oppScore) return 'W';
    if (teamScore < oppScore) return 'L';
    return 'P';
  }

  function gradeAtsResult(teamScore, oppScore, line) {
    if (!Number.isFinite(teamScore) || !Number.isFinite(oppScore) || !Number.isFinite(line)) return null;
    const margin = teamScore + line - oppScore;
    if (margin > 0) return 'W';
    if (margin < 0) return 'L';
    return 'P';
  }

  function emptySeasonSide(mode) {
    return {
      mode,
      record: '—',
      dollars: null,
      label: seasonModeLabel(mode),
      priced: 0,
      missing: 0,
      source: '',
    };
  }

  async function loadTeamSeasonStat(sport, seasonYear, team) {
    const teamId = String(team.id || '');
    const mode = sport.mode;
    if (!teamId) return emptySeasonSide(mode);
    const cacheKey = sport.key + '|' + seasonYear + '|' + teamId + '|' + mode + '|close-v2';
    const hit = _seasonTeamCache[cacheKey];
    if (hit && Date.now() - hit.at < 6 * 60 * 60 * 1000) return hit.side;

    const sched = await fetchTeamSchedule(sport, seasonYear, teamId);
    const events = (sched && sched.events) || [];
    let w = 0;
    let l = 0;
    let p = 0;
    let dollars = 0;
    let priced = 0;
    let missing = 0;
    let book = '';
    let usedAts = 0;
    let usedMl = 0;

    const completed = [];
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      const comp = (ev && ev.competitions && ev.competitions[0]) || null;
      if (!comp) continue;
      const st = (comp.status && comp.status.type) || {};
      const done =
        st.completed === true ||
        /FINAL|FULL_TIME/i.test(String(st.name || '')) ||
        /final/i.test(String(st.description || ''));
      if (!done) continue;
      const teams = comp.competitors || [];
      let away = null;
      let homeSide = null;
      for (let j = 0; j < teams.length; j++) {
        if (teams[j].homeAway === 'away') away = teams[j];
        if (teams[j].homeAway === 'home') homeSide = teams[j];
      }
      if (!away || !homeSide) continue;
      const awayId = String((away.team && away.team.id) || away.id || '');
      const homeId = String((homeSide.team && homeSide.team.id) || homeSide.id || '');
      if (awayId !== teamId && homeId !== teamId) continue;
      completed.push({
        eventId: String(ev.id || comp.id || ''),
        competitionId: String(comp.id || ev.id || ''),
        away,
        home: homeSide,
        isAway: awayId === teamId,
      });
    }

    await mapPool(completed, 6, async (g) => {
      const oddsItem = await fetchEventClosingOdds(sport, g.eventId, g.competitionId);
      if (!oddsItem) {
        missing++;
        return;
      }
      if (!book && oddsItem.provider && oddsItem.provider.name) book = String(oddsItem.provider.name);
      const pricedSide = resolveSeasonSidePrice(sport, oddsItem, g.isAway);
      if (!pricedSide || !Number.isFinite(pricedSide.price)) {
        missing++;
        return;
      }
      const teamComp = g.isAway ? g.away : g.home;
      const oppComp = g.isAway ? g.home : g.away;
      const ts = competitorScore(teamComp);
      const os = competitorScore(oppComp);
      const useAts = pricedSide.mode === 'ats' && Number.isFinite(pricedSide.line);
      const result = useAts ? gradeAtsResult(ts, os, pricedSide.line) : gradeMlResult(ts, os);
      const profit = profitAt100(pricedSide.price, result);
      if (!result || profit == null) {
        missing++;
        return;
      }
      priced++;
      dollars += profit;
      if (useAts) usedAts++;
      else usedMl++;
      if (result === 'W') w++;
      else if (result === 'L') l++;
      else p++;
    });

    const showPush = mode === 'ats' || mode === 'ml15' || p > 0;
    const side = {
      mode,
      record: showPush ? w + '-' + l + '-' + p : w + '-' + l,
      dollars: priced ? dollars : null,
      label: seasonModeLabel(mode),
      priced,
      missing,
      usedAts,
      usedMl,
      source: book ? book + ' close' : 'ESPN close',
    };
    _seasonTeamCache[cacheKey] = { at: Date.now(), side };
    return side;
  }
  function gameBucket(startMs, statusName, now) {
    const name = String(statusName || '').toUpperCase();
    if (name.indexOf('FINAL') >= 0 || name.indexOf('FULL_TIME') >= 0) return 2;
    if (name.indexOf('IN_PROGRESS') >= 0 || name.indexOf('HALFTIME') >= 0 || name.indexOf('END_') >= 0) {
      return 1;
    }
    if (startMs != null && startMs <= now) return 1;
    return 0;
  }

  function fmtSeasonStart(startMs, statusDetail) {
    if (statusDetail && /final|in progress|half|end /i.test(String(statusDetail))) {
      return { main: String(statusDetail), sub: '' };
    }
    if (startMs == null || !Number.isFinite(startMs)) return { main: '—', sub: '' };
    try {
      const main = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York',
        hour: 'numeric',
        minute: '2-digit',
      }).format(new Date(startMs));
      return { main, sub: 'ET' };
    } catch (_) {
      return { main: new Date(startMs).toLocaleTimeString(), sub: '' };
    }
  }

  function seasonSideDollars(side) {
    return side && Number.isFinite(side.dollars) ? side.dollars : null;
  }

  function seasonSideRecord(side) {
    const rec = side && side.record != null ? String(side.record).trim() : '';
    return rec && rec !== '—' ? rec : null;
  }

  function seasonGameMoneyMetrics(g) {
    const a = seasonSideDollars(g && g.awayStat);
    const h = seasonSideDollars(g && g.homeStat);
    const vals = [];
    if (a != null) vals.push(a);
    if (h != null) vals.push(h);
    return {
      away: a,
      home: h,
      awayRecord: seasonSideRecord(g && g.awayStat),
      homeRecord: seasonSideRecord(g && g.homeStat),
      disparity: a != null && h != null ? Math.abs(a - h) : null,
      highest: vals.length ? Math.max.apply(null, vals) : null,
      lowest: vals.length ? Math.min.apply(null, vals) : null,
    };
  }

  function cmpNullableDesc(a, b) {
    const aNull = a == null || !Number.isFinite(a);
    const bNull = b == null || !Number.isFinite(b);
    if (aNull && bNull) return 0;
    if (aNull) return 1;
    if (bNull) return -1;
    return b - a;
  }

  function cmpNullableAsc(a, b) {
    const aNull = a == null || !Number.isFinite(a);
    const bNull = b == null || !Number.isFinite(b);
    if (aNull && bNull) return 0;
    if (aNull) return 1;
    if (bNull) return -1;
    return a - b;
  }

  function sortSeasonRows(rows, now) {
    const mode = seasonSort || 'start';
    return (rows || []).slice().sort((a, b) => {
      if (mode === 'disparity' || mode === 'highest' || mode === 'lowest') {
        const ma = seasonGameMoneyMetrics(a);
        const mb = seasonGameMoneyMetrics(b);
        let cmp = 0;
        if (mode === 'disparity') cmp = cmpNullableDesc(ma.disparity, mb.disparity);
        else if (mode === 'highest') cmp = cmpNullableDesc(ma.highest, mb.highest);
        else cmp = cmpNullableAsc(ma.lowest, mb.lowest);
        if (cmp) return cmp;
      }
      const ba = gameBucket(a.startMs, a.statusName, now);
      const bb = gameBucket(b.startMs, b.statusName, now);
      if (ba !== bb) return ba - bb;
      return (a.startMs != null ? a.startMs : Infinity) - (b.startMs != null ? b.startMs : Infinity);
    });
  }

  function syncSeasonSortPills() {
    document.querySelectorAll('#season-sort-tabs [data-season-sort]').forEach((btn) => {
      const on = (btn.getAttribute('data-season-sort') || 'start') === seasonSort;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  function emptyStrategyLedger() {
    return { version: 1, updatedAt: null, bets: [] };
  }

  function normalizeStrategyLedger(raw) {
    if (!raw || !Array.isArray(raw.bets)) return emptyStrategyLedger();
    return {
      version: 1,
      updatedAt: raw.updatedAt || null,
      bets: raw.bets.filter((b) => b && typeof b === 'object' && b.id),
    };
  }

  function loadStrategyLedgerLocal() {
    try {
      const raw = localStorage.getItem(STRATEGY_LS_KEY);
      if (!raw) return emptyStrategyLedger();
      return normalizeStrategyLedger(JSON.parse(raw));
    } catch (_) {
      return emptyStrategyLedger();
    }
  }

  /**
   * Merge remote (GitHub) + local. Same id: prefer graded remote, else newer graded,
   * else remote fields for price/line/mode when local is still open.
   */
  function mergeStrategyLedgers(remote, local) {
    const byId = Object.create(null);
    const put = (bet, preferRemoteGraded) => {
      if (!bet || !bet.id) return;
      const id = String(bet.id);
      const prev = byId[id];
      if (!prev) {
        byId[id] = Object.assign({}, bet);
        return;
      }
      const prevGraded = !!prev.result;
      const nextGraded = !!bet.result;
      if (preferRemoteGraded && nextGraded) {
        byId[id] = Object.assign({}, prev, bet);
        return;
      }
      if (!preferRemoteGraded && nextGraded && !prevGraded) {
        byId[id] = Object.assign({}, prev, bet);
        return;
      }
      if (prevGraded && !nextGraded) return;
      // Fill missing price/line on open bets from the other copy.
      const merged = Object.assign({}, prev);
      Object.keys(bet).forEach((k) => {
        if (merged[k] == null && bet[k] != null) merged[k] = bet[k];
      });
      if (!merged.result && bet.result) {
        merged.result = bet.result;
        merged.profit = bet.profit;
        merged.gradedAt = bet.gradedAt;
      }
      byId[id] = merged;
    };
    (remote && remote.bets ? remote.bets : []).forEach((b) => put(b, true));
    (local && local.bets ? local.bets : []).forEach((b) => put(b, false));
    const bets = Object.keys(byId)
      .map((k) => byId[k])
      .sort((a, b) => String(a.day || '').localeCompare(String(b.day || '')) || String(a.id).localeCompare(String(b.id)));
    return {
      version: 1,
      updatedAt: (remote && remote.updatedAt) || (local && local.updatedAt) || null,
      bets,
    };
  }

  function loadStrategyLedger() {
    return loadStrategyLedgerLocal();
  }

  function saveStrategyLedger(ledger) {
    strategyLedger = ledger || emptyStrategyLedger();
    try {
      localStorage.setItem(STRATEGY_LS_KEY, JSON.stringify(strategyLedger));
    } catch (_) {
      /* quota / private mode */
    }
  }

  function ensureStrategyLedger() {
    if (!strategyLedger) strategyLedger = loadStrategyLedger();
    return strategyLedger;
  }

  async function loadStrategyRemote() {
    const stamp = Date.now();
    try {
      const res = await fetch('./data/season_strategy.json?t=' + stamp, { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const remote = normalizeStrategyLedger(await res.json());
      const local = loadStrategyLedgerLocal();
      strategyLedger = mergeStrategyLedgers(remote, local);
      strategyRemoteLoaded = true;
      saveStrategyLedger(strategyLedger);
      renderStrategyRoi();
      return strategyLedger;
    } catch (_) {
      if (!strategyLedger) strategyLedger = loadStrategyLedgerLocal();
      return strategyLedger;
    }
  }

  /** Current market first, then close — for locking today's strategy bets. */
  function sideMarketPrice(sideOdds, mode) {
    if (!sideOdds) return null;
    if (mode === 'ml') {
      const ml = sideOddsMlParts(sideOdds, true);
      return ml ? { price: ml.price, line: null, mode: 'ml' } : null;
    }
    const sp = sideOddsSpreadParts(sideOdds, true);
    if (!sp) return null;
    return { price: sp.price, line: sp.line, mode: 'ats' };
  }

  async function priceStrategyBet(game, betSide) {
    const sport = SEASON_SPORTS.find((s) => s.key === game.sportKey);
    if (!sport || !game || !game.id) return null;
    const eid = String(game.id);
    const cid = String(game.competitionId || eid);
    const cacheKey = sport.core + '|' + eid + '|strat';
    const hit = _strategyOddsCache[cacheKey];
    let item = null;
    if (hit && Date.now() - hit.at < 2 * 60 * 1000) {
      item = hit.item;
    } else {
      try {
        const url = ESPN_CORE + '/' + sport.core + '/events/' + eid + '/competitions/' + cid + '/odds';
        const res = await fetch(url, { cache: 'no-store' });
        if (res.ok) {
          const data = await res.json();
          item = pickEspnOddsItem(data && data.items) || null;
        }
      } catch (_) {
        item = null;
      }
      _strategyOddsCache[cacheKey] = { at: Date.now(), item };
    }
    if (!item) return null;
    if (game.mode === 'ml15' || sport.mode === 'ml15') {
      return resolveNhlMlbSidePrice(item, betSide === 'away', true);
    }
    const sideOdds = betSide === 'away' ? item.awayTeamOdds : item.homeTeamOdds;
    return sideMarketPrice(sideOdds, game.mode);
  }

  function pickStrategySides(games, strategyKey) {
    const scored = (games || []).map((g) => ({ g, m: seasonGameMoneyMetrics(g) }));
    let ranked;
    if (strategyKey === 'disparity') {
      ranked = scored
        .filter((x) => x.m.disparity != null)
        .sort((a, b) => cmpNullableDesc(a.m.disparity, b.m.disparity));
    } else if (strategyKey === 'highest') {
      ranked = scored
        .filter((x) => x.m.highest != null)
        .sort((a, b) => cmpNullableDesc(a.m.highest, b.m.highest));
    } else {
      ranked = scored
        .filter((x) => x.m.lowest != null)
        .sort((a, b) => cmpNullableAsc(a.m.lowest, b.m.lowest));
    }
    const out = [];
    for (let i = 0; i < ranked.length && out.length < STRATEGY_TOP_N; i++) {
      const { g, m } = ranked[i];
      let betSide = null;
      let signalSide = null;
      if (strategyKey === 'disparity') {
        if (m.away == null || m.home == null) continue;
        betSide = m.away >= m.home ? 'away' : 'home';
        signalSide = betSide;
      } else if (strategyKey === 'highest') {
        if (m.away === m.highest) betSide = 'away';
        else if (m.home === m.highest) betSide = 'home';
        else continue;
        signalSide = betSide;
      } else {
        if (m.away === m.lowest) {
          signalSide = 'away';
          betSide = 'home';
        } else if (m.home === m.lowest) {
          signalSide = 'home';
          betSide = 'away';
        } else continue;
      }
      const metric =
        strategyKey === 'disparity' ? m.disparity : strategyKey === 'highest' ? m.highest : m.lowest;
      out.push({
        game: g,
        betSide,
        signalSide,
        metric,
        awayDollars: m.away,
        homeDollars: m.home,
        signalDollars: signalSide === 'away' ? m.away : m.home,
        awayRecord: m.awayRecord,
        homeRecord: m.homeRecord,
        signalRecord: signalSide === 'away' ? m.awayRecord : m.homeRecord,
        betRecord: betSide === 'away' ? m.awayRecord : m.homeRecord,
      });
    }
    return out;
  }

  function strategyMoneySnapshot(game, betSide, signalSide) {
    const m = seasonGameMoneyMetrics(game);
    const side = signalSide || betSide;
    return {
      awayDollars: m.away,
      homeDollars: m.home,
      signalDollars: side === 'away' ? m.away : side === 'home' ? m.home : null,
      awayRecord: m.awayRecord,
      homeRecord: m.homeRecord,
      signalRecord: side === 'away' ? m.awayRecord : side === 'home' ? m.homeRecord : null,
      betRecord: betSide === 'away' ? m.awayRecord : betSide === 'home' ? m.homeRecord : null,
      metric:
        m.disparity != null || m.highest != null || m.lowest != null
          ? {
              disparity: m.disparity,
              highest: m.highest,
              lowest: m.lowest,
            }
          : null,
    };
  }

  function fmtDollarsSpan(dollars) {
    if (!Number.isFinite(dollars)) return '—';
    const cls = dollarClass(dollars);
    const txt = escapeHtml(fmtAbsDollars(dollars));
    return cls ? '<span class="' + cls + '">' + txt + '</span>' : txt;
  }

  function fmtGapDollars(dollars) {
    if (!Number.isFinite(dollars)) return '—';
    const abs = Math.abs(dollars);
    const body =
      Math.abs(abs - Math.round(abs)) < 0.05
        ? Math.round(abs).toLocaleString('en-US')
        : abs.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
    return '$' + body;
  }

  function fmtRecordBit(rec) {
    if (!rec || rec === '—') return '';
    return ' <span class="strat-rec">(' + escapeHtml(rec) + ')</span>';
  }

  /** Compact season-$ + record context under each strategy pick (HTML). */
  function formatStrategySignalMeta(bet) {
    if (!bet) return '';
    const away = Number.isFinite(bet.awayDollars) ? bet.awayDollars : null;
    const home = Number.isFinite(bet.homeDollars) ? bet.homeDollars : null;
    const signal = Number.isFinite(bet.signalDollars) ? bet.signalDollars : null;
    const awayRec = bet.awayRecord || null;
    const homeRec = bet.homeRecord || null;
    const signalRec = bet.signalRecord || null;
    if (bet.strategy === 'disparity') {
      if (away == null || home == null) return '';
      const gap =
        Number.isFinite(bet.metric) ? Math.abs(bet.metric) : Math.abs(away - home);
      const helped = bet.betTeamName || (away >= home ? 'away' : 'home');
      // Lead with the side we're betting (the +$ / helped team).
      const betIsAway = bet.betSide === 'away';
      const firstDollars = betIsAway ? away : home;
      const firstRec = betIsAway ? awayRec : homeRec;
      const secondDollars = betIsAway ? home : away;
      const secondRec = betIsAway ? homeRec : awayRec;
      return (
        fmtDollarsSpan(firstDollars) +
        fmtRecordBit(firstRec) +
        ' vs ' +
        fmtDollarsSpan(secondDollars) +
        fmtRecordBit(secondRec) +
        ' · Δ ' +
        escapeHtml(fmtGapDollars(gap)) +
        ' helps ' +
        escapeHtml(helped)
      );
    }
    if (bet.strategy === 'highest') {
      const v = signal != null ? signal : Number.isFinite(bet.metric) ? bet.metric : null;
      if (v == null) return '';
      return fmtDollarsSpan(v) + fmtRecordBit(signalRec || bet.betRecord);
    }
    if (bet.strategy === 'lowest') {
      const coldName = bet.signalTeamName || 'cold';
      const v = signal != null ? signal : Number.isFinite(bet.metric) ? bet.metric : null;
      if (v == null) return '';
      return (
        'fade ' +
        escapeHtml(coldName) +
        fmtRecordBit(signalRec) +
        ' ' +
        fmtDollarsSpan(v)
      );
    }
    return Number.isFinite(bet.metric) ? fmtDollarsSpan(bet.metric) : '';
  }

  function sortStrategyTodayBets(strategyKey, bets) {
    return (bets || []).slice().sort((a, b) => {
      if (strategyKey === 'lowest') {
        const av = Number.isFinite(a.signalDollars) ? a.signalDollars : a.metric;
        const bv = Number.isFinite(b.signalDollars) ? b.signalDollars : b.metric;
        return cmpNullableAsc(av, bv);
      }
      if (strategyKey === 'disparity') {
        return cmpNullableDesc(a.metric, b.metric);
      }
      const av = Number.isFinite(a.signalDollars) ? a.signalDollars : a.metric;
      const bv = Number.isFinite(b.signalDollars) ? b.signalDollars : b.metric;
      return cmpNullableDesc(av, bv);
    });
  }

  async function ensureDayStrategyLocks(dayKey, games) {
    if (!dayKey) return;
    const ledger = ensureStrategyLedger();
    let dirty = false;
    for (let d = 0; d < STRATEGY_DEFS.length; d++) {
      const def = STRATEGY_DEFS[d];
      const existing = ledger.bets.filter((b) => b.day === dayKey && b.strategy === def.key);
      // Once any bet grades, freeze that day's top-5. While all still open,
      // re-rank from live slate so order matches current season $ (e.g. Texas St).
      const allOpen =
        existing.length > 0 && existing.every((b) => !b.result);
      if (existing.length && !allOpen) continue;
      const picks = pickStrategySides(games, def.key);
      if (!picks.length) continue;
      const nextIds = picks.map(
        (p) => dayKey + '|' + def.key + '|' + p.game.id + '|' + p.betSide
      );
      if (allOpen) {
        const prevIds = existing.map((b) => b.id);
        const sameOrder =
          nextIds.length === prevIds.length &&
          nextIds.every((id, i) => id === prevIds[i]);
        if (sameOrder) continue;
        ledger.bets = ledger.bets.filter(
          (b) => !(b.day === dayKey && b.strategy === def.key)
        );
        dirty = true;
      }
      const keptById = Object.create(null);
      if (allOpen) {
        existing.forEach((b) => {
          keptById[b.id] = b;
        });
      }
      for (let i = 0; i < picks.length; i++) {
        const p = picks[i];
        const id = nextIds[i];
        const prior = keptById[id];
        if (prior) {
          prior.metric = p.metric;
          prior.awayDollars = p.awayDollars;
          prior.homeDollars = p.homeDollars;
          prior.signalDollars = p.signalDollars;
          prior.awayRecord = p.awayRecord;
          prior.homeRecord = p.homeRecord;
          prior.signalRecord = p.signalRecord;
          prior.betRecord = p.betRecord;
          if (Number.isFinite(p.game.startMs)) prior.startMs = p.game.startMs;
          ledger.bets.push(prior);
          dirty = true;
          continue;
        }
        const priced = await priceStrategyBet(p.game, p.betSide);
        ledger.bets.push({
          id,
          day: dayKey,
          strategy: def.key,
          eventId: String(p.game.id),
          competitionId: String(p.game.competitionId || p.game.id),
          sportKey: p.game.sportKey,
          mode:
            (priced && priced.mode) ||
            (p.game.mode === 'ml15' ? 'ml' : p.game.mode),
          league: p.game.league,
          matchup: (p.game.awayName || '?') + ' @ ' + (p.game.homeName || '?'),
          betSide: p.betSide,
          betTeamId: p.betSide === 'away' ? p.game.awayId : p.game.homeId,
          betTeamName: p.betSide === 'away' ? p.game.awayName : p.game.homeName,
          oppTeamName: p.betSide === 'away' ? p.game.homeName : p.game.awayName,
          signalTeamName: p.signalSide === 'away' ? p.game.awayName : p.game.homeName,
          metric: p.metric,
          awayDollars: p.awayDollars,
          homeDollars: p.homeDollars,
          signalDollars: p.signalDollars,
          awayRecord: p.awayRecord,
          homeRecord: p.homeRecord,
          signalRecord: p.signalRecord,
          betRecord: p.betRecord,
          startMs: Number.isFinite(p.game.startMs) ? p.game.startMs : null,
          price: priced && Number.isFinite(priced.price) ? priced.price : null,
          line: priced && priced.line != null ? priced.line : null,
          result: null,
          profit: null,
          lockedAt: new Date().toISOString(),
          gradedAt: null,
        });
        dirty = true;
      }
    }
    if (dirty) saveStrategyLedger(ledger);
  }

  async function refreshStrategyBets(games) {
    const ledger = ensureStrategyLedger();
    const byId = Object.create(null);
    (games || []).forEach((g) => {
      if (g && g.id) byId[String(g.id)] = g;
    });
    let dirty = false;
    for (let i = 0; i < ledger.bets.length; i++) {
      const bet = ledger.bets[i];
      const g = byId[String(bet.eventId)];
      if (!g) continue;
      // Open NHL/MLB always re-resolve (−1.5 vs ML) so pre-rule ML locks
      // (e.g. Capitals −298) flip to −1.5 when juice is in −150…+110.
      const isMl15 =
        g.mode === 'ml15' || bet.sportKey === 'NHL' || bet.sportKey === 'MLB';
      const needsPrice =
        !bet.result &&
        (isMl15 ||
          bet.price == null ||
          (bet.mode === 'ats' && (bet.line == null || !Number.isFinite(bet.line))));
      if (needsPrice) {
        const priced = await priceStrategyBet(g, bet.betSide);
        if (priced && Number.isFinite(priced.price)) {
          if (
            bet.price !== priced.price ||
            bet.line !== (priced.line != null ? priced.line : null) ||
            (priced.mode && bet.mode !== priced.mode)
          ) {
            bet.price = priced.price;
            bet.line = priced.line != null ? priced.line : null;
            if (priced.mode) bet.mode = priced.mode;
            dirty = true;
          }
        }
      }
      // Tip time + live season-$ for UI. Open bets stay synced to slate;
      // graded bets only backfill missing fields.
      if (Number.isFinite(g.startMs) && bet.startMs !== g.startMs) {
        bet.startMs = g.startMs;
        dirty = true;
      }
      {
        let signalSide = bet.betSide;
        if (bet.strategy === 'lowest') {
          signalSide = bet.betSide === 'away' ? 'home' : 'away';
        }
        const filled = strategyMoneySnapshot(g, bet.betSide, signalSide);
        const open = !bet.result;
        if (filled.awayDollars != null && (open || bet.awayDollars == null) && bet.awayDollars !== filled.awayDollars) {
          bet.awayDollars = filled.awayDollars;
          dirty = true;
        }
        if (filled.homeDollars != null && (open || bet.homeDollars == null) && bet.homeDollars !== filled.homeDollars) {
          bet.homeDollars = filled.homeDollars;
          dirty = true;
        }
        if (
          filled.signalDollars != null &&
          (open || bet.signalDollars == null) &&
          bet.signalDollars !== filled.signalDollars
        ) {
          bet.signalDollars = filled.signalDollars;
          dirty = true;
        }
        const recFields = [
          ['awayRecord', filled.awayRecord],
          ['homeRecord', filled.homeRecord],
          ['signalRecord', filled.signalRecord],
          ['betRecord', filled.betRecord],
        ];
        for (let r = 0; r < recFields.length; r++) {
          const key = recFields[r][0];
          const val = recFields[r][1];
          if (val != null && (open || bet[key] == null) && bet[key] !== val) {
            bet[key] = val;
            dirty = true;
          }
        }
        if (filled.metric) {
          let nextMetric = null;
          if (bet.strategy === 'disparity') nextMetric = filled.metric.disparity;
          else if (bet.strategy === 'highest') nextMetric = filled.metric.highest;
          else if (bet.strategy === 'lowest') nextMetric = filled.metric.lowest;
          if (nextMetric != null && (open || bet.metric == null) && bet.metric !== nextMetric) {
            bet.metric = nextMetric;
            dirty = true;
          }
        }
      }
      if (bet.result) continue;
      const finalish =
        /FINAL|FULL_TIME/i.test(String(g.statusName || '')) ||
        /final/i.test(String(g.statusDetail || ''));
      if (!finalish) continue;
      if (!Number.isFinite(g.awayScore) || !Number.isFinite(g.homeScore)) continue;
      // No ESPN price after final → void (e.g. cupcake games with no DK market).
      if (bet.price == null || !Number.isFinite(bet.price)) {
        bet.result = 'V';
        bet.profit = 0;
        bet.gradedAt = new Date().toISOString();
        bet.gradeSource = 'void';
        bet.note = bet.note || 'Void — no ESPN market/price';
        dirty = true;
        continue;
      }
      const useAts = bet.mode === 'ats' && Number.isFinite(bet.line);
      if (bet.mode === 'ats' && !useAts) continue;
      const ts = bet.betSide === 'away' ? g.awayScore : g.homeScore;
      const os = bet.betSide === 'away' ? g.homeScore : g.awayScore;
      const result = useAts ? gradeAtsResult(ts, os, bet.line) : gradeMlResult(ts, os);
      const profit = profitAt100(bet.price, result);
      if (!result || profit == null) continue;
      bet.result = result;
      bet.profit = profit;
      bet.gradedAt = new Date().toISOString();
      dirty = true;
    }
    if (dirty) saveStrategyLedger(ledger);
  }

  function strategySummary(strategyKey, dayKey) {
    const ledger = ensureStrategyLedger();
    const all = ledger.bets.filter((b) => b.strategy === strategyKey);
    const today = sortStrategyTodayBets(
      strategyKey,
      all.filter((b) => b.day === dayKey)
    );
    let w = 0;
    let l = 0;
    let p = 0;
    let dollars = 0;
    let graded = 0;
    let open = 0;
    let staked = 0;
    all.forEach((b) => {
      const r = String(b.result || '').toUpperCase();
      if (!r) {
        open++;
        return;
      }
      if (r === 'V') return; // void — no stake / ROI
      graded++;
      staked += 100;
      dollars += Number.isFinite(b.profit) ? b.profit : 0;
      if (r === 'W') w++;
      else if (r === 'L') l++;
      else p++;
    });
    const todayGraded = today.filter((b) => {
      const r = String(b.result || '').toUpperCase();
      return r && r !== 'V';
    }).length;
    const todayOpen = today.filter((b) => !b.result).length;
    let todayDollars = 0;
    today.forEach((b) => {
      const r = String(b.result || '').toUpperCase();
      if (r && r !== 'V' && Number.isFinite(b.profit)) todayDollars += b.profit;
    });
    const roi = staked > 0 ? (dollars / staked) * 100 : null;
    return {
      all,
      today,
      w,
      l,
      p,
      dollars,
      graded,
      open,
      staked,
      roi,
      todayGraded,
      todayOpen,
      todayDollars,
    };
  }

  function renderStrategyRoi() {
    const el = $('#season-strategy-roi');
    if (!el) return;
    const dayKey = etDateKey(Date.now());
    ensureStrategyLedger();
    el.innerHTML = STRATEGY_DEFS.map((def) => {
      const s = strategySummary(def.key, dayKey);
      const rec =
        s.graded > 0
          ? s.w + '-' + s.l + (s.p ? '-' + s.p : '')
          : '—';
      const roiTxt =
        s.roi == null
          ? 'no grades yet'
          : (s.roi >= 0 ? '+' : '') + s.roi.toFixed(1) + '% ROI · ' + s.graded + ' bet' + (s.graded === 1 ? '' : 's');
      const todayBits =
        s.today.length === 0
          ? '<li><span class="strat-pick">Top 5 locks after slate stats load</span><span class="strat-res is-open">—</span></li>'
          : s.today
              .map((b) => {
                const lineBit =
                  b.mode === 'ats' && b.line != null
                    ? ' ' + (b.line > 0 ? '+' : '') + b.line
                    : '';
                const px =
                  b.price != null
                    ? ' @ ' + (b.price > 0 ? '+' : '') + b.price
                    : '';
                const tip = fmtSeasonStart(b.startMs, null).main;
                const tipBit =
                  tip && tip !== '—'
                    ? '<span class="strat-tip">' + escapeHtml(tip) + '</span>'
                    : '';
                const signalBit = formatStrategySignalMeta(b);
                const label =
                  '<span class="strat-pick-main">' +
                  escapeHtml(b.betTeamName || '?') +
                  escapeHtml(lineBit) +
                  tipBit +
                  '</span>' +
                  '<span class="meta strat-pick-sub">' +
                  escapeHtml(b.league || '') +
                  escapeHtml(px) +
                  (signalBit ? ' · ' + signalBit : '') +
                  '</span>';
                let resHtml;
                if (b.result === 'W') {
                  resHtml =
                    '<span class="strat-res pos">' +
                    escapeHtml(fmtAbsDollars(b.profit)) +
                    '</span>';
                } else if (b.result === 'L') {
                  resHtml =
                    '<span class="strat-res neg">' +
                    escapeHtml(fmtAbsDollars(b.profit)) +
                    '</span>';
                } else if (b.result === 'P') {
                  resHtml = '<span class="strat-res">Push</span>';
                } else if (String(b.result || '').toUpperCase() === 'V') {
                  resHtml = '<span class="strat-res">void</span>';
                } else {
                  resHtml = '<span class="strat-res is-open">open</span>';
                }
                return '<li><span class="strat-pick">' + label + '</span>' + resHtml + '</li>';
              })
              .join('');
      return (
        '<article class="season-strat-card is-' +
        escapeHtml(def.tone) +
        '">' +
        '<div class="season-strat-title">' +
        escapeHtml(def.title) +
        '</div>' +
        '<div class="season-strat-rule">' +
        escapeHtml(def.rule) +
        '</div>' +
        '<div class="season-strat-pl ' +
        dollarClass(s.dollars == null || !s.graded ? 0 : s.dollars / 100) +
        '">' +
        (s.graded ? escapeHtml(fmtAbsDollars(s.dollars)) : '—') +
        '</div>' +
        '<div class="season-strat-meta">' +
        escapeHtml(rec) +
        ' · ' +
        escapeHtml(roiTxt) +
        (s.today.length
          ? ' · today ' +
            s.todayGraded +
            '/' +
            s.today.length +
            (s.todayGraded ? ' · ' + fmtAbsDollars(s.todayDollars) : '')
          : '') +
        '</div>' +
        '<ul class="season-strat-today">' +
        todayBits +
        '</ul>' +
        '</article>'
      );
    }).join('');
  }

  async function syncStrategyTracking(games, dayKey) {
    if (!strategyRemoteLoaded) {
      await loadStrategyRemote().catch(() => {});
    }
    await ensureDayStrategyLocks(dayKey || etDateKey(Date.now()), games || seasonGames);
    await refreshStrategyBets(games || seasonGames);
    renderStrategyRoi();
  }

  function renderSeasonSideCell(teamName, side, highlight) {
    const pl = side && Number.isFinite(side.dollars) ? side.dollars : null;
    const pillCls =
      side && side.mode === 'ml' ? 'is-ml' : side && side.mode === 'ml15' ? 'is-ml15' : 'is-ats';
    const pill =
      side && side.label
        ? `<span class="season-mode-pill ${pillCls}">${escapeHtml(side.label)}</span>`
        : '';
    let market = seasonModeLabel(side && side.mode);
    if (side && side.mode === 'ml15' && side.priced) {
      const a = side.usedAts || 0;
      const m = side.usedMl || 0;
      if (a || m) market = `−1.5×${a}/ML×${m}`;
    }
    const src = (side && side.source) || 'close';
    const priced = side && side.priced ? side.priced : 0;
    const missing = side && side.missing ? side.missing : 0;
    const recMeta =
      priced > 0
        ? ` · $100 ${market} @ ${src}` + (missing ? ` · ${missing} no line` : '')
        : side && side.record && side.record !== '—'
          ? ` · no closing lines yet`
          : '';
    const hiCls = highlight ? ' is-season-hot' : '';
    return (
      `<div class="season-side${hiCls}">` +
      `<div class="season-side-name">${escapeHtml(teamName || '—')}${pill}</div>` +
      `<div class="season-side-rec">${escapeHtml((side && side.record) || '—')}` +
      `${escapeHtml(recMeta)}</div>` +
      `<div class="season-side-pl ${dollarClass(pl == null ? 0 : pl / 100)}">${
        pl == null ? '—' : fmtAbsDollars(pl)
      }</div>` +
      `</div>`
    );
  }

  function renderSeasonTable() {
    const body = $('#season-body');
    const empty = $('#season-empty');
    const meta = $('#season-meta');
    syncSeasonSortPills();
    if (!body || !empty) return;
    const now = Date.now();
    const rows = sortSeasonRows(seasonGames || [], now);
    if (meta) {
      if (seasonStatus.loading) meta.textContent = 'Loading ESPN slate…';
      else if (seasonStatus.error && !rows.length) meta.textContent = seasonStatus.error;
      else {
        const today = etDateKey(Date.now());
        meta.textContent =
          `${rows.length} game${rows.length === 1 ? '' : 's'} · ${today} ET` +
          (seasonStatus.updatedAt ? ` · refreshed ${new Date(seasonStatus.updatedAt).toLocaleTimeString()}` : '');
      }
    }
    if (!rows.length) {
      body.innerHTML = '';
      empty.hidden = !!seasonStatus.loading;
      return;
    }
    empty.hidden = true;
    body.innerHTML = rows
      .map((g) => {
        const bucket = gameBucket(g.startMs, g.statusName, now);
        const rowCls = bucket === 1 ? ' season-row-live' : bucket === 2 ? ' season-row-final' : '';
        const start = fmtSeasonStart(g.startMs, g.statusDetail);
        const money = seasonGameMoneyMetrics(g);
        let hotAway = false;
        let hotHome = false;
        if (seasonSort === 'highest' && money.highest != null) {
          hotAway = money.away === money.highest;
          hotHome = money.home === money.highest;
        } else if (seasonSort === 'lowest' && money.lowest != null) {
          hotAway = money.away === money.lowest;
          hotHome = money.home === money.lowest;
        } else if (seasonSort === 'disparity' && money.disparity != null) {
          // Highlight the stronger season side in a big gap.
          if (money.away != null && money.home != null) {
            if (money.away > money.home) hotAway = true;
            else if (money.home > money.away) hotHome = true;
          }
        }
        const gapMeta =
          seasonSort === 'disparity' && money.disparity != null
            ? `<div class="meta season-gap">Δ $${Math.round(Math.abs(money.disparity)).toLocaleString('en-US')}</div>`
            : '';
        return (
          `<tr class="${rowCls.trim()}">` +
          `<td class="col-start">${escapeHtml(start.main)}` +
          `${start.sub ? `<div class="meta">${escapeHtml(start.sub)}</div>` : ''}</td>` +
          `<td class="col-league">${escapeHtml(g.league)}</td>` +
          `<td class="col-matchup">${escapeHtml(g.awayName || '?')} @ ${escapeHtml(g.homeName || '?')}` +
          `${g.scoreText ? `<div class="meta">${escapeHtml(g.scoreText)}</div>` : ''}${gapMeta}</td>` +
          `<td class="col-season-side">${renderSeasonSideCell(g.awayName, g.awayStat, hotAway)}</td>` +
          `<td class="col-season-side">${renderSeasonSideCell(g.homeName, g.homeStat, hotHome)}</td>` +
          `</tr>`
        );
      })
      .join('');
    renderStrategyRoi();
  }

  function parseBoardGame(sport, ev, seasonYear) {
    const comp = (ev && ev.competitions && ev.competitions[0]) || null;
    if (!comp) return null;
    const teams = comp.competitors || [];
    let away = null;
    let home = null;
    for (let i = 0; i < teams.length; i++) {
      const t = teams[i];
      if (!t) continue;
      if (t.homeAway === 'away') away = t;
      if (t.homeAway === 'home') home = t;
    }
    if (!away || !home) return null;
    const st = (comp.status && comp.status.type) || (ev.status && ev.status.type) || {};
    const startMs = Date.parse(ev.date || comp.date || '') || null;
    const awayScore = away.score != null && away.score !== '' ? String(away.score) : '';
    const homeScore = home.score != null && home.score !== '' ? String(home.score) : '';
    const scoreText =
      awayScore !== '' && homeScore !== '' ? `${awayScore}–${homeScore}` : '';
    const awayScoreNum = Number(away.score);
    const homeScoreNum = Number(home.score);
    return {
      id: String(ev.id || comp.id || ''),
      competitionId: String(comp.id || ev.id || ''),
      league: sport.label,
      sportKey: sport.key,
      mode: sport.mode,
      seasonYear,
      startMs: Number.isFinite(startMs) ? startMs : null,
      statusName: st.name || '',
      statusDetail: st.shortDetail || st.detail || st.description || '',
      scoreText,
      awayScore: Number.isFinite(awayScoreNum) ? awayScoreNum : null,
      homeScore: Number.isFinite(homeScoreNum) ? homeScoreNum : null,
      awayId: String((away.team && away.team.id) || away.id || ''),
      homeId: String((home.team && home.team.id) || home.id || ''),
      awayName:
        (away.team && (away.team.shortDisplayName || away.team.displayName)) ||
        away.displayName ||
        'Away',
      homeName:
        (home.team && (home.team.shortDisplayName || home.team.displayName)) ||
        home.displayName ||
        'Home',
      awayStat: null,
      homeStat: null,
    };
  }

  function clearSeasonStatCaches() {
    Object.keys(_seasonTeamCache).forEach((k) => delete _seasonTeamCache[k]);
    Object.keys(_seasonSchedCache).forEach((k) => delete _seasonSchedCache[k]);
    // Keep _seasonOddsCache — closing lines for past games don't change.
  }

  async function loadSeasonSlate(force) {
    if (seasonStatus.loading && !force) return;
    const todayKey = etDateKey(Date.now());
    const dayChanged = !!(seasonSlateDay && seasonSlateDay !== todayKey);
    const token = ++_seasonLoadToken;
    if (force || dayChanged) clearSeasonStatCaches();
    seasonStatus = { loading: true, error: null, updatedAt: seasonStatus.updatedAt };
    renderMarketTabs();
    renderSeasonTable();
    const ymd = etYmdCompact(Date.now());
    const games = [];
    try {
      await mapPool(SEASON_SPORTS, 3, async (sport) => {
        if (token !== _seasonLoadToken) return;
        const conf = { path: sport.path, q: sport.q || '' };
        // Dated boards often omit season.year — also grab undated for the year.
        const [board, liveBoard] = await Promise.all([
          fetchEspnBoard(conf, ymd),
          fetchEspnBoard(conf, ''),
        ]);
        if (!board) return;
        const seasonYear =
          Number(board.season && board.season.year) ||
          Number(liveBoard && liveBoard.season && liveBoard.season.year) ||
          seasonYearFallback(sport.key);
        const events = board.events || [];
        for (let i = 0; i < events.length; i++) {
          const g = parseBoardGame(sport, events[i], seasonYear);
          if (g) games.push(g);
        }
      });
      if (token !== _seasonLoadToken) return;
      games.sort(
        (a, b) => (a.startMs != null ? a.startMs : Infinity) - (b.startMs != null ? b.startMs : Infinity)
      );
      seasonGames = games;
      renderSeasonTable();
      renderMarketTabs();

      const teamJobs = [];
      games.forEach((g) => {
        const sport = SEASON_SPORTS.find((s) => s.key === g.sportKey);
        if (!sport) return;
        teamJobs.push({ game: g, sport, side: 'away', team: { id: g.awayId } });
        teamJobs.push({ game: g, sport, side: 'home', team: { id: g.homeId } });
      });
      let filled = 0;
      await mapPool(teamJobs, 6, async (job) => {
        if (token !== _seasonLoadToken) return;
        const stat = await loadTeamSeasonStat(job.sport, job.game.seasonYear, job.team);
        if (job.side === 'away') job.game.awayStat = stat;
        else job.game.homeStat = stat;
        filled++;
        if (filled % 8 === 0 || filled === teamJobs.length) {
          if (token === _seasonLoadToken) renderSeasonTable();
        }
      });
      if (token !== _seasonLoadToken) return;
      seasonSlateDay = todayKey;
      seasonStatus = { loading: false, error: null, updatedAt: new Date().toISOString() };
      await syncStrategyTracking(seasonGames, todayKey);
    } catch (e) {
      if (token !== _seasonLoadToken) return;
      seasonGames = games;
      seasonStatus = {
        loading: false,
        error: (e && e.message) || 'Slate load failed',
        updatedAt: new Date().toISOString(),
      };
    }
    renderAll();
    renderStrategyRoi();
  }

  /** New ET day or stale season view → rebuild today's slate. */
  function maybeRefreshSeasonSlate() {
    if (activeView !== 'season') return;
    const todayKey = etDateKey(Date.now());
    const dayChanged = !!(seasonSlateDay && seasonSlateDay !== todayKey);
    const staleMs = Date.now() - (Date.parse(seasonStatus.updatedAt || '') || 0);
    if (dayChanged || !seasonStatus.updatedAt || staleMs > 10 * 60 * 1000) {
      loadSeasonSlate(dayChanged).catch(() => {});
    }
  }

  async function loadRemote() {
    const url = './data/picks.json?t=' + Date.now();
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    store = normalizeStore(await res.json());
    renderAll();
    // Grade finals immediately from ESPN (do not wait for OddsLogic / GH Action).
    gradeOpenPicksFromEspn().catch(() => {});
    loadLiquidityRemote().catch(() => {});
    loadTrustRemote().catch(() => {});
    loadStrategyRemote().catch(() => {});
  }

  function exportJson() {
    const blob = new Blob([JSON.stringify(store, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'picks.json';
    a.click();
    URL.revokeObjectURL(a.href);
  }

  function importFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        store = normalizeStore(JSON.parse(String(reader.result || '{}')));
        renderAll();
      } catch (e) {
        alert('Invalid JSON: ' + (e && e.message));
      }
    };
    reader.readAsText(file);
  }

  $('#btn-refresh').addEventListener('click', () => {
    if (activeView === 'season') {
      loadSeasonSlate(true).catch((e) => alert('Slate refresh failed: ' + (e && e.message)));
      return;
    }
    loadRemote().catch((e) => alert('Refresh failed: ' + (e && e.message)));
  });
  const btnSeasonRefresh = $('#btn-season-refresh');
  if (btnSeasonRefresh) {
    btnSeasonRefresh.addEventListener('click', () => {
      loadSeasonSlate(true).catch((e) => alert('Slate refresh failed: ' + (e && e.message)));
    });
  }
  document.querySelectorAll('#season-sort-tabs [data-season-sort]').forEach((btn) => {
    btn.addEventListener('click', () => {
      seasonSort = btn.getAttribute('data-season-sort') || 'start';
      renderSeasonTable();
    });
  });
  $('#btn-export').addEventListener('click', exportJson);
  $('#file-import').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) importFile(f);
    e.target.value = '';
  });
  $('#chart-bucket').addEventListener('change', () => {
    activeCard = $('#chart-bucket').value;
    renderAll();
  });
  ['filter-bucket', 'filter-result'].forEach((id) => {
    $('#' + id).addEventListener('input', () => {
      renderTable();
    });
    $('#' + id).addEventListener('change', () => {
      renderTable();
    });
  });

  document.querySelectorAll('#signal-filter-tabs [data-signal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const v = btn.getAttribute('data-signal') || '';
      signalFilter = v;
      syncSignalFilterTabs();
      renderTable();
    });
  });
  syncSignalFilterTabs();

  document.querySelectorAll('th.th-sort').forEach((th) => {
    th.addEventListener('click', () => {
      const key = th.getAttribute('data-sort');
      if (!key) return;
      if (tableSort.key === key) {
        tableSort.dir = tableSort.dir === 'asc' ? 'desc' : 'asc';
      } else {
        tableSort.key = key;
        // 4C/NV: highest top-3 $ ratio first. Start: upcoming-first.
        tableSort.dir = key === 'rank' || key === 'novigRank' || key === 'combinedRank' ? 'desc' : 'asc';
      }
      renderTable();
    });
  });

  document.querySelectorAll('#liq-venue-tabs .liq-venue-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const v = btn.getAttribute('data-venue');
      if (!v || v === liqVenue) return;
      liqVenue = v;
      syncLiqVenue();
    });
  });
  loadRemote().catch(() => {
    store = { updatedAt: null, picks: [] };
    renderAll();
  });

  // Persist poll + ESPN settle — every 30s so UI flips as soon as ESPN is FINAL.
  setInterval(() => {
    loadRemote().catch(() => {});
  }, 30000);
  setInterval(() => {
    gradeOpenPicksFromEspn().catch(() => {});
  }, 20000);
  setInterval(() => {
    loadLiquidityRemote().catch(() => {});
    loadTrustRemote().catch(() => {});
  }, 60000);
  // Season tab: roll to the new ET slate after midnight and refresh closes ~every 10m.
  setInterval(() => {
    maybeRefreshSeasonSlate();
  }, 60000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') maybeRefreshSeasonSlate();
  });

  let _chartMqTimer = 0;
  if (window.matchMedia) {
    const mq = window.matchMedia('(max-width: 720px)');
    const onMq = () => {
      if (_chartMqTimer) clearTimeout(_chartMqTimer);
      _chartMqTimer = setTimeout(() => {
        _chartMqTimer = 0;
        if (store && store.picks) renderChart();
      }, 120);
    };
    if (mq.addEventListener) mq.addEventListener('change', onMq);
    else if (mq.addListener) mq.addListener(onMq);
  }
})();

