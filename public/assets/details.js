// Server default mirrored here; refreshed from /api/details (alertPercent).
let ALERT_PERCENT = 85;
const nf = new Intl.NumberFormat('en-US');
const cf = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const $ = (id) => document.getElementById(id);

function fmtTokens(value) {
  value = Number(value || 0);
  if (value >= 1000000) return (value / 1000000).toFixed(value >= 10000000 ? 1 : 2) + 'M';
  if (value >= 1000) return (value / 1000).toFixed(value >= 100000 ? 0 : 1) + 'K';
  return nf.format(value);
}

function fmtFull(value) {
  return nf.format(Math.round(Number(value || 0)));
}

function fmtCost(value) {
  return cf.format(Number(value || 0));
}

function age(ts) {
  if (!ts) return 'no data';
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return 'updated now';
  if (sec < 3600) return 'updated ' + Math.floor(sec / 60) + 'm ago';
  return 'updated ' + Math.floor(sec / 3600) + 'h ago';
}

function resetText(ts) {
  if (!ts) return 'no reset';
  const sec = Math.floor((ts - Date.now()) / 1000);
  if (sec <= 0) return 'reset now';
  const hours = Math.floor(sec / 3600);
  const min = Math.floor((sec % 3600) / 60);
  return hours > 0 ? 'resets in ' + hours + 'h ' + min + 'm' : 'resets in ' + min + 'm';
}

function limitWindowName(win, fallback) {
  const minutes = win && win.window_minutes;
  if (typeof minutes !== 'number') return fallback;
  if (minutes === 300) return '5h';
  if (minutes === 10080) return 'weekly';
  if (minutes < 60) return minutes + 'min';
  if (minutes < 1440) return Math.round(minutes / 60) + 'h';
  return Math.round(minutes / 1440) + 'd';
}

function td(text, cls) {
  return '<td' + (cls ? ' class="' + cls + '"' : '') + '>' + text + '</td>';
}

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

function tdSafe(text, cls) {
  return td(esc(text), cls);
}

function emptyRow(cols) {
  return '<tr><td class="empty" colspan="' + cols + '">No data in this lookback window.</td></tr>';
}

function sourceLabel(source) {
  const text = String(source || '');
  if (!text) return '--';
  if (text.endsWith('/.hermes/.env')) return '~/.hermes/.env';
  if (text.endsWith('/.hermes/config.yaml')) return '~/.hermes/config.yaml';
  return text;
}

function sourceCell(source) {
  const label = sourceLabel(source);
  if (label === '--') return tdSafe('--', 'path');
  return td(
    '<button type="button" class="source-action" data-copy="' + esc(label) + '" title="Copy credential source path">' + esc(label) + '</button>',
    'path'
  );
}

function statusTag(status) {
  const clean = String(status || 'missing').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return '<span class="tag ' + clean + '">' + esc(status || 'missing') + '</span>';
}

function renderProviders(providerData) {
  const rows = providerData && providerData.providers ? providerData.providers : providerData;
  if (!rows || rows.length === 0) return emptyRow(6);
  return rows.map((row) => '<tr>'
    + tdSafe(row.name || row.id || 'provider')
    + td(statusTag(row.status))
    + tdSafe(row.primary || '--', row.status === 'ok' ? 'money' : row.status === 'warning' ? 'warn' : '')
    + tdSafe(row.secondary || '--')
    + sourceCell(row.source)
    + tdSafe(age(row.updatedAt))
    + '</tr>').join('');
}

function renderClaudeModels(rows) {
  if (!rows || rows.length === 0) return emptyRow(7);
  return rows.map((row) => {
    const u = row.usage || {};
    return '<tr>'
      + td(row.model || 'unknown')
      + td(fmtFull(u.requests))
      + td(fmtFull(u.inputTokens))
      + td(fmtFull(u.cacheCreationInputTokens))
      + td(fmtFull(u.cacheReadInputTokens))
      + td(fmtFull(u.outputTokens))
      + td(fmtCost(u.estimatedCostUsd), 'money')
      + '</tr>';
  }).join('');
}

function renderCodexModels(rows) {
  if (!rows || rows.length === 0) return emptyRow(7);
  return rows.map((row) => {
    const u = row.usage || {};
    return '<tr>'
      + td(row.model || 'unknown')
      + td(fmtFull(u.requests))
      + td(fmtFull(u.inputTokens))
      + td(fmtFull(u.cachedInputTokens))
      + td(fmtFull(u.outputTokens))
      + td(fmtFull(u.reasoningOutputTokens))
      + td(fmtCost(u.estimatedCostUsd), 'money')
      + '</tr>';
  }).join('');
}

function renderCodexSessions(rows) {
  if (!rows || rows.length === 0) return emptyRow(8);
  return rows.slice(0, 30).map((row) => {
    const u = row.usage || {};
    const tag = row.hermesLikely ? '<span class="tag hermes">Hermes-likely</span> ' : '';
    return '<tr>'
      + td(tag + (row.name || row.id || 'session'))
      + td(row.model || 'unknown')
      + td(row.cwd || '', 'path')
      + td(fmtFull(u.requests))
      + td(fmtFull(u.inputTokens))
      + td(fmtFull(u.cachedInputTokens))
      + td(fmtFull(u.outputTokens))
      + td(fmtCost(u.estimatedCostUsd), 'money')
      + '</tr>';
  }).join('');
}

async function refreshDetails() {
  const response = await fetch('/api/details', { cache: 'no-store' });
  const data = await response.json();
  if (typeof data.alertPercent === 'number') ALERT_PERCENT = data.alertPercent;
  const claude = data.claude || {};
  const codex = data.codex || {};
  const providers = data.providers || {};
  const ct = claude.totals || {};
  const xt = codex.totals || {};
  const ht = codex.hermesTotals || {};
  const limit = codex.latestRateLimits && codex.latestRateLimits.rateLimits;

  $('stamp').textContent = 'Last ' + data.lookbackHours + 'h · ' + new Date(data.generatedAt).toLocaleString();
  $('claude_tokens').textContent = fmtTokens(ct.totalTokens);
  $('claude_sub').innerHTML = fmtFull(ct.requests) + ' requests · ' + '<span class="money">' + fmtCost(ct.estimatedCostUsd) + '</span> est. API cost';
  $('codex_tokens').textContent = fmtTokens(xt.inputTokens + xt.outputTokens);
  $('codex_sub').innerHTML = fmtFull(xt.requests) + ' turns · ' + '<span class="money">' + fmtCost(xt.estimatedCostUsd) + '</span> est. API cost';
  $('hermes_tokens').textContent = fmtTokens(ht.inputTokens + ht.outputTokens);
  $('hermes_sub').innerHTML = fmtFull(ht.requests) + ' turns · ' + '<span class="money">' + fmtCost(ht.estimatedCostUsd) + '</span> est. API cost';

  // Windows are classified by advertised duration (Codex went weekly-only in
  // 2026-07); payloads without durations keep the old positional meaning
  // (primary=5h, secondary=weekly). A window whose slot is already taken
  // spills into the free one instead of being dropped.
  const limitSlots = { short: null, long: null };
  if (limit) {
    [[limit.primary, 'short'], [limit.secondary, 'long']].forEach(([win, positional]) => {
      if (!win || typeof win.used_percent !== 'number') return;
      const preferred = typeof win.window_minutes === 'number'
        ? (win.window_minutes >= 1440 ? 'long' : 'short')
        : positional;
      const slot = limitSlots[preferred] ? (preferred === 'short' ? 'long' : 'short') : preferred;
      if (!limitSlots[slot]) limitSlots[slot] = win;
    });
  }
  const weeklyWin = limitSlots.long;
  const shortWin = limitSlots.short;
  if (weeklyWin || shortWin) {
    const weeklyUsed = Math.round((weeklyWin && weeklyWin.used_percent) || 0);
    const weeklyRemaining = Math.max(0, 100 - weeklyUsed);
    const headline = weeklyWin || shortWin;
    $('limit_value').textContent = Math.max(0, 100 - Math.round(headline.used_percent || 0)) + '% left';
    $('limit_value').className = (headline.used_percent || 0) >= ALERT_PERCENT ? 'metric-value warn' : 'metric-value';
    const parts = [];
    if (shortWin) parts.push(limitWindowName(shortWin, '5h') + ' used ' + Math.round(shortWin.used_percent || 0) + '%');
    if (weeklyWin) parts.push(limitWindowName(weeklyWin, 'weekly') + ' left ' + weeklyRemaining + '% (used ' + weeklyUsed + '%)');
    parts.push(resetText((headline.resets_at || 0) * 1000));
    parts.push(age(codex.latestRateLimits.timestamp));
    $('limit_sub').textContent = parts.join(' · ');
  } else {
    $('limit_value').textContent = '--';
    $('limit_sub').textContent = 'No Codex rate snapshot found';
  }

  $('providers').innerHTML = renderProviders(providers);
  $('claude_models').innerHTML = renderClaudeModels(claude.byModel);
  $('codex_models').innerHTML = renderCodexModels(codex.byModel);
  $('codex_sessions').innerHTML = renderCodexSessions(codex.sessions);
}

refreshDetails().catch((error) => {
  $('stamp').textContent = 'Failed to load details';
});
setInterval(() => refreshDetails().catch(() => {}), 10000);

document.addEventListener('click', async (event) => {
  const button = event.target && event.target.closest ? event.target.closest('.source-action') : null;
  if (!button) return;
  const text = button.getAttribute('data-copy') || '';
  try {
    await navigator.clipboard.writeText(text);
    const previous = button.textContent;
    button.textContent = 'Copied';
    setTimeout(() => { button.textContent = previous; }, 900);
  } catch (error) {
    button.textContent = text;
  }
});
