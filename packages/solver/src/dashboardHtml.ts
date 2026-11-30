/**
 * Live Tape Finance Command Center Dashboard
 * Covers live routing engines:
 *   1. TapeRouterUnified v2.7 Quote & Execution Flow (/v1/router/stats)
 *   2. UniswapX Dutch_V3 Filler & RFQ Quoter (/v1/uniswapx/stats)
 *
 * Served directly at GET /dashboard (and GET /) on the production solver.
 */
export function renderDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Tape Finance — TapeRouterUnified Command Center</title>
  <style>
    :root {
      --bg: #0b0e14;
      --panel: #131924;
      --panel-2: #172030;
      --border: #1f2a3c;
      --text: #e6edf3;
      --muted: #8b949e;
      --green: #22c55e;
      --green-bg: rgba(34, 197, 94, 0.14);
      --amber: #f59e0b;
      --amber-bg: rgba(245, 158, 11, 0.14);
      --blue: #38bdf8;
      --blue-bg: rgba(56, 189, 248, 0.14);
      --purple: #a78bfa;
      --purple-bg: rgba(167, 139, 250, 0.14);
      --red: #ef4444;
      --red-bg: rgba(239, 68, 68, 0.14);
      --slate-bg: rgba(148, 163, 184, 0.12);
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.45;
      padding: 20px;
    }
    .container { max-width: 1320px; margin: 0 auto; }
    header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      margin-bottom: 18px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border);
    }
    .brand { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
    .brand h1 { font-size: 20px; font-weight: 700; letter-spacing: -0.02em; }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      font-weight: 700;
      padding: 4px 10px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--panel);
      letter-spacing: 0.02em;
    }
    .pill.live { color: var(--green); border-color: rgba(34,197,94,0.4); background: var(--green-bg); }
    .pill.dry { color: var(--amber); border-color: rgba(245,158,11,0.4); background: var(--amber-bg); }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; animation: pulse 1.8s infinite; }
    @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }

    .meta-bar {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
      font-size: 12px;
      color: var(--muted);
    }
    .meta-bar code {
      color: var(--text);
      background: var(--panel);
      padding: 2px 6px;
      border-radius: 5px;
      border: 1px solid var(--border);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }

    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(205px, 1fr));
      gap: 12px;
      margin-bottom: 18px;
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 15px;
    }
    .card-label { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 6px; }
    .card-value { font-size: 24px; font-weight: 700; font-variant-numeric: tabular-nums; }
    .card-sub { font-size: 12px; color: var(--muted); margin-top: 4px; font-variant-numeric: tabular-nums; }
    .green { color: var(--green); }
    .amber { color: var(--amber); }
    .blue { color: var(--blue); }
    .purple { color: var(--purple); }

    .engine-tabs {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 14px;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--border);
    }
    .engine-tab {
      background: var(--panel);
      color: var(--muted);
      border: 1px solid var(--border);
      padding: 8px 14px;
      border-radius: 9px;
      font-size: 13px;
      font-weight: 700;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }
    .engine-tab.active {
      color: var(--text);
      border-color: var(--blue);
      background: var(--blue-bg);
    }
    .engine-count {
      font-size: 11px;
      padding: 1px 6px;
      border-radius: 999px;
      background: rgba(255,255,255,0.08);
      font-variant-numeric: tabular-nums;
    }

    .toolbar {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      margin-bottom: 12px;
    }
    .tabs { display: flex; gap: 6px; flex-wrap: wrap; }
    .tab {
      background: var(--panel);
      color: var(--muted);
      border: 1px solid var(--border);
      padding: 5px 11px;
      border-radius: 7px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .tab.active { color: var(--text); border-color: var(--blue); background: var(--blue-bg); }
    .controls { display: flex; gap: 8px; align-items: center; font-size: 12px; color: var(--muted); }
    .btn {
      background: var(--panel);
      color: var(--text);
      border: 1px solid var(--border);
      padding: 6px 10px;
      border-radius: 8px;
      font-size: 12px;
      cursor: pointer;
    }
    .btn:hover { border-color: var(--blue); }

    .panel-section { display: none; }
    .panel-section.active { display: block; }

    .table-wrap {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 12px;
      overflow-x: auto;
    }
    table { width: 100%; border-collapse: collapse; font-size: 13px; font-variant-numeric: tabular-nums; }
    th, td { text-align: left; padding: 11px 14px; border-bottom: 1px solid var(--border); white-space: nowrap; }
    th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); background: rgba(255,255,255,0.02); }
    tr:last-child td { border-bottom: none; }
    tr:hover td { background: rgba(255,255,255,0.02); }
    .badge {
      display: inline-block;
      padding: 3px 8px;
      border-radius: 6px;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.03em;
    }
    .badge.WON, .badge.SIM_OK { color: var(--green); background: var(--green-bg); }
    .badge.BROADCAST, .badge.HYBRID { color: var(--blue); background: var(--blue-bg); }
    .badge.MISSED_SIM, .badge.DRY_RUN { color: var(--amber); background: var(--amber-bg); }
    .badge.REVERTED_ONCHAIN, .badge.SIM_REVERT { color: var(--red); background: var(--red-bg); }
    .badge.UNPROFITABLE, .badge.SINGLE { color: var(--muted); background: var(--slate-bg); }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
    .reason { max-width: 280px; overflow: hidden; text-overflow: ellipsis; color: var(--muted); }
    .empty { text-align: center; padding: 40px 16px; color: var(--muted); }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div class="brand">
        <h1>Tape Finance — Command Center</h1>
        <span id="modePill" class="pill"><span class="dot"></span><span id="modeText">UniswapX: ...</span></span>
      </div>
      <div class="meta-bar">
        <span>Chain <code id="chainId">4663</code></span>
        <span>Block <code id="blockNum">-</code></span>
        <span>ETH <code id="ethPrice">$-</code></span>
        <span>Executor Gas <code id="execBal">- ETH</code></span>
        <span>Safe <code id="safeAddr">0xAe51...BE3</code></span>
      </div>
    </header>

    <section class="grid">
      <div class="card">
        <div class="card-label">Total Realized Safe Revenue</div>
        <div class="card-value green" id="totalRev">$0.00</div>
        <div class="card-sub" id="revBreakdown">UniswapX: $0.00</div>
      </div>
      <div class="card">
        <div class="card-label">UniswapX Filler</div>
        <div class="card-value" id="winsCount">0 wins</div>
        <div class="card-sub" id="winRate">Eval: 0 · Missed: 0 · Gas: $0.00</div>
      </div>
      <div class="card">
        <div class="card-label">TapeRouter &amp; RFQ Volume</div>
        <div class="card-value" id="routerQuotes">0</div>
        <div class="card-sub" id="routerSub">RFQ 200: 0 · Hybrid: 0% · 0ms</div>
      </div>
      <div class="card">
        <div class="card-label">Solver &amp; Signer Health</div>
        <div class="card-value green" id="signerStatus">OK</div>
        <div class="card-sub" id="uptimeSub">Uptime: 0s · Multicall3 ON</div>
      </div>
    </section>

    <div class="toolbar">
      <div class="engine-tabs">
        <button class="engine-tab active" data-engine="router">
          TapeRouter &amp; RFQ <span class="engine-count" id="tabRouterCount">0</span>
        </button>
        <button class="engine-tab" data-engine="uniswapx">
          UniswapX Filler <span class="engine-count" id="tabUniCount">0</span>
        </button>
      </div>
      <div class="controls">
        <span id="lastUpdated">Updating...</span>
        <button class="btn" id="toggleBtn">Pause</button>
        <button class="btn" id="refreshBtn">Refresh Now</button>
      </div>
    </div>

    <!-- SECTION 2: UNISWAPX FILLER -->
    <section id="panel-uniswapx" class="panel-section">
      <div class="toolbar">
        <div class="tabs">
          <button class="tab active" data-filter="ALL">All Bids</button>
          <button class="tab" data-filter="WON">Won</button>
          <button class="tab" data-filter="BROADCAST">Broadcast</button>
          <button class="tab" data-filter="MISSED_SIM">Missed (Pre-Sim)</button>
          <button class="tab" data-filter="UNPROFITABLE">Unprofitable</button>
        </div>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Status</th>
              <th>Pair</th>
              <th>Input Size</th>
              <th>Route</th>
              <th>Spread</th>
              <th>Net Profit</th>
              <th>Gas</th>
              <th>Order / Tx</th>
              <th>Detail</th>
            </tr>
          </thead>
          <tbody id="bidsBody">
            <tr><td colspan="10" class="empty">Loading live UniswapX Dutch_V3 bid telemetry...</td></tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- SECTION 3: TAPEROUTER & RFQ -->
    <section id="panel-router" class="panel-section active">
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Type</th>
              <th>Pair</th>
              <th>Input Size</th>
              <th>Net User Output</th>
              <th>Route Split</th>
              <th>Surplus</th>
              <th>Latency</th>
            </tr>
          </thead>
          <tbody id="routerBody">
            <tr><td colspan="8" class="empty">Waiting for live TapeRouterUnified &amp; RFQ quote traffic...</td></tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>

  <script>
    let activeEngine = 'router';
    let currentFilter = 'ALL';
    let paused = false;
    let latestBids = [];
    let latestRouterQuotes = [];

    document.querySelectorAll('.engine-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.engine-tab').forEach((b) => b.classList.remove('active'));
        document.querySelectorAll('.panel-section').forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        activeEngine = btn.dataset.engine;
        document.getElementById('panel-' + activeEngine).classList.add('active');
      });
    });

    document.querySelectorAll('#panel-uniswapx .tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#panel-uniswapx .tab').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        currentFilter = btn.dataset.filter;
        renderBidsTable();
      });
    });

    document.getElementById('toggleBtn').addEventListener('click', (e) => {
      paused = !paused;
      e.target.textContent = paused ? 'Resume' : 'Pause';
    });

    document.getElementById('refreshBtn').addEventListener('click', () => fetchAll());

    function fmtUsd(v) {
      const n = Number(v || 0);
      if (!Number.isFinite(n)) return '$0.00';
      const sign = n < 0 ? '-' : '';
      return sign + '$' + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
    }

    function shortHash(h) {
      if (!h) return '-';
      return h.slice(0, 8) + '...' + h.slice(-6);
    }

    function esc(s) {
      return String(s || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    function renderBidsTable() {
      const tbody = document.getElementById('bidsBody');
      const filtered = currentFilter === 'ALL'
        ? latestBids
        : latestBids.filter((b) => b.status === currentFilter);

      if (!filtered.length) {
        tbody.innerHTML = '<tr><td colspan="10" class="empty">No bids in this filter yet — watching UniswapX Dutch_V3 live on Robinhood Chain (4663)...</td></tr>';
        return;
      }

      tbody.innerHTML = filtered.map((b) => {
        const t = new Date(b.timestamp).toLocaleTimeString();
        const profitClass = b.netProfitUsd > 0 ? 'green' : '';
        const hashDisplay = b.txHash ? 'tx ' + shortHash(b.txHash) : shortHash(b.orderHash);
        const safeReason = esc(b.reason);
        return \`<tr>
          <td class="mono">\${t}</td>
          <td><span class="badge \${b.status}">\${b.status}</span></td>
          <td><strong>\${esc(b.pair)}</strong></td>
          <td class="mono">\${esc(b.inputAmountFormatted)}</td>
          <td>\${esc(b.routeSummary)}</td>
          <td class="mono">\${Number(b.spreadBps).toFixed(1)} bps</td>
          <td class="mono \${profitClass}">\${fmtUsd(b.netProfitUsd)}</td>
          <td class="mono">\${fmtUsd(b.l2GasCostUsd)}</td>
          <td class="mono" title="\${esc(b.txHash || b.orderHash)}">\${hashDisplay}</td>
          <td class="reason" title="\${safeReason}">\${safeReason}</td>
        </tr>\`;
      }).join('');
    }

    function renderRouterTable() {
      const tbody = document.getElementById('routerBody');
      if (!latestRouterQuotes.length) {
        tbody.innerHTML = '<tr><td colspan="8" class="empty">No router or RFQ quotes recorded since last restart.</td></tr>';
        return;
      }
      tbody.innerHTML = latestRouterQuotes.map((q) => {
        const t = new Date(q.timestamp).toLocaleTimeString();
        const badgeCls = q.routeType && q.routeType !== 'single_pool' ? 'HYBRID' : 'SINGLE';
        const badgeLabel = badgeCls === 'HYBRID' ? 'HYBRID SPLIT' : 'SINGLE POOL';
        return \`<tr>
          <td class="mono">\${t}</td>
          <td><span class="badge \${badgeCls}">\${badgeLabel}</span></td>
          <td><strong>\${esc(q.pair)}</strong></td>
          <td class="mono">\${esc(q.amountIn)}</td>
          <td class="mono green">\${esc(q.netUserOut)}</td>
          <td>\${esc(q.routeSummary)}</td>
          <td class="mono">\${Number(q.surplusBps || 0).toFixed(2)} bps</td>
          <td class="mono">\${q.latencyMs ?? 0} ms</td>
        </tr>\`;
      }).join('');
    }

    async function fetchAll() {
      try {
        const [healthRes, statsRes, routerRes] = await Promise.all([
          fetch('/v1/health'),
          fetch('/v1/uniswapx/stats'),
          fetch('/v1/router/stats'),
        ]);
        const [health, stats, router] = await Promise.all([
          healthRes.json(),
          statsRes.json(),
          routerRes.json(),
        ]);

        document.getElementById('chainId').textContent = health.chainId ?? 4663;
        document.getElementById('blockNum').textContent = health.blockNumber ?? '-';
        document.getElementById('ethPrice').textContent = health.oracleStatus?.ethPriceUsd
          ? '$' + Number(health.oracleStatus.ethPriceUsd).toFixed(2)
          : '$-';
        document.getElementById('signerStatus').textContent = health.quoteSignerVerified ? 'VERIFIED' : 'CHECK';
        document.getElementById('uptimeSub').textContent = 'Uptime: ' + (health.uptimeSeconds ?? 0) + 's · Multicall3 ON';

        // UniswapX mode pill
        const pill = document.getElementById('modePill');
        const modeText = document.getElementById('modeText');
        if (stats.mode === 'LIVE_AUTO_EXECUTE') {
          pill.className = 'pill live';
          modeText.textContent = 'UniswapX: LIVE';
        } else {
          pill.className = 'pill dry';
          modeText.textContent = 'UniswapX: ' + (stats.mode || 'DRY_RUN');
        }

        document.getElementById('execBal').textContent = (stats.executorEthBalance ?? '-') + ' ETH';
        if (stats.treasuryAddress) {
          document.getElementById('safeAddr').textContent = shortHash(stats.treasuryAddress);
        }

        const s = stats.summary || {};
        const uniRev = Number(s.realizedRevenueUsd || 0);
        document.getElementById('totalRev').textContent = fmtUsd(uniRev);
        document.getElementById('revBreakdown').textContent = 'UniswapX: ' + fmtUsd(uniRev);

        document.getElementById('winsCount').textContent = (s.totalWon ?? 0) + ' wins';
        document.getElementById('winRate').textContent =
          'Eval: ' + (s.totalEvaluated ?? 0) + ' · Missed: ' + (s.totalMissedSim ?? 0) + ' · Gas: ' + fmtUsd(s.gasSpentUsd);

        document.getElementById('routerQuotes').textContent = String(router.totalQuotes ?? 0);
        document.getElementById('routerSub').textContent =
          'RFQ 200: ' + (router.rfqQuotes200 ?? 0) + ' · Hybrid: ' + (router.hybridSplitPct ?? 0) + '% · ' + (router.avgLatencyMs ?? 0) + 'ms';

        latestBids = Array.isArray(stats.recentBids) ? stats.recentBids : [];
        latestRouterQuotes = Array.isArray(router.recentQuotes) ? router.recentQuotes : [];

        document.getElementById('tabUniCount').textContent = String(latestBids.length);
        document.getElementById('tabRouterCount').textContent = String(latestRouterQuotes.length);

        renderBidsTable();
        renderRouterTable();
        document.getElementById('lastUpdated').textContent = 'Updated ' + new Date().toLocaleTimeString();
      } catch (err) {
        document.getElementById('lastUpdated').textContent = 'Reconnecting...';
      }
    }

    fetchAll();
    setInterval(() => {
      if (!paused) fetchAll();
    }, 3000);
  </script>
</body>
</html>`;
}
