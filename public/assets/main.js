const COLORS = {
  claude: '#57E7FF',
  codex: '#FF4FD8',
  alert: '#FF5B78',
  faint: '#4D6076',
};
// Boot state is injected by the server into index.html (BOOT_STATE marker).
const BOOT = window.__BOOT__ || {};
const ALERT_PERCENT = typeof BOOT.alertPercent === 'number' ? BOOT.alertPercent : 85;
const DISPLAY_MODE = BOOT.displayMode === 'used' ? 'used' : 'remaining';
const $ = (id) => document.getElementById(id);

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

function resetText(timestamp) {
  if (!timestamp) return '';
  const seconds = Math.floor((timestamp - Date.now()) / 1000);
  if (seconds <= 0) return 'Reset';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return 'Reset in ' + days + 'd ' + hours + 'h';
  if (hours > 0) return 'Reset in ' + hours + 'h ' + minutes + 'm';
  return 'Reset in ' + Math.max(0, minutes) + 'm';
}

function ageText(timestamp) {
  if (!timestamp) return 'No data';
  const seconds = Math.floor((Date.now() - timestamp) / 1000);
  if (seconds < 60) return 'Updated now';
  if (seconds < 3600) return 'Updated ' + Math.floor(seconds / 60) + 'm ago';
  if (seconds < 86400) return 'Updated ' + Math.floor(seconds / 3600) + 'h ago';
  return 'Updated ' + Math.floor(seconds / 86400) + 'd ago';
}

function sourceText(usage) {
  const source = usage && usage.source ? String(usage.source) : 'unknown source';
  if (usage && usage.stale) return 'STALE · ' + source;
  return 'LIVE · ' + source;
}

function providerSummaryText(data) {
  if (data && data.summary) return data.summary;
  const rows = data && data.providers;
  if (!rows || rows.length === 0) return 'Provider balances unavailable';
  return rows.map((row) => (row.name || row.id || 'Provider') + ' ' + (row.primary || '--')).join(' · ');
}

function providerCardsHtml(data) {
  const rows = data && data.providers;
  if (!rows || rows.length === 0) {
    return '<section class="provider-card missing"><div class="provider-name">Providers</div><div class="provider-primary">Unavailable</div><div class="provider-secondary">No provider balance rows returned.</div></section>';
  }
  return rows.map((row) => {
    const status = String(row.status || 'missing').toLowerCase().replace(/[^a-z0-9_-]/g, '');
    return '<section class="provider-card ' + esc(status) + '">'
      + '<div class="provider-name">' + esc(row.name || row.id || 'Provider') + ' · ' + esc(row.status || 'missing') + '</div>'
      + '<div class="provider-primary">' + esc(row.primary || '--') + '</div>'
      + '<div class="provider-secondary">' + esc(row.secondary || ageText(row.updatedAt)) + '</div>'
      + '</section>';
  }).join('');
}

function setFreshness(provider, usage) {
  const card = document.querySelector('[aria-label="' + (provider === 'claude' ? 'Claude usage' : 'Codex usage') + '"]');
  const fresh = $('fresh_' + provider);
  const age = $('age_' + provider);
  const source = $('source_' + provider);
  const updatedAt = usage && (usage.updatedAt || usage.fetchedAt);
  const stale = Boolean(usage && usage.stale);
  if (card) card.classList.toggle('stale', stale);
  if (fresh) fresh.classList.toggle('stale', stale);
  age.textContent = (stale ? 'STALE · ' : '') + ageText(updatedAt);
  source.textContent = stale && usage && usage.staleReason
    ? sourceText(usage) + ' · ' + usage.staleReason
    : sourceText(usage);
}

function setMetric(prefix, data, baseColor) {
  const number = $('num_' + prefix);
  const percent = $('pct_' + prefix);
  const bar = $('bar_' + prefix);
  const reset = $('reset_' + prefix);

  if (!data || typeof data.used !== 'number') {
    number.textContent = '--';
    number.style.color = COLORS.faint;
    percent.textContent = '';
    bar.style.width = '0';
    reset.textContent = '';
    return;
  }

  const displayValue = DISPLAY_MODE === 'remaining'
    ? Math.max(0, 100 - data.used)
    : data.used;
  const color = data.used >= ALERT_PERCENT ? COLORS.alert : baseColor;
  number.textContent = String(Math.round(displayValue));
  number.style.color = color;
  percent.textContent = '%';
  percent.style.color = color;
  bar.style.width = Math.max(2, Math.min(100, displayValue)) + '%';
  bar.style.background = color;
  reset.textContent = resetText(data.resetAt);
}

const INITIAL_USAGE = BOOT.initialUsage || null;

function applyUsage(usage) {
  const claude = usage.claude || {};
  const codex = usage.codex || {};
  setMetric('claude_five', claude.five, COLORS.claude);
  setMetric('claude_seven', claude.seven, COLORS.claude);
  setMetric('codex_five', codex.five, COLORS.codex);
  setMetric('codex_seven', codex.seven, COLORS.codex);
  setFreshness('claude', claude);
  setFreshness('codex', codex);
}

async function refreshUsage() {
  try {
    const response = await fetch('/api/usage', { cache: 'no-store' });
    const usage = await response.json();
    applyUsage(usage);
  } catch (error) {
    $('age_claude').textContent = 'Offline';
    $('age_codex').textContent = 'Offline';
    $('source_claude').textContent = 'Network unavailable';
    $('source_codex').textContent = 'Network unavailable';
  }
}

async function refreshProviders() {
  try {
    const response = await fetch('/api/providers', { cache: 'no-store' });
    const data = await response.json();
    $('provider_summary').textContent = providerSummaryText(data);
    $('provider_cards').innerHTML = providerCardsHtml(data);
  } catch (error) {
    $('provider_summary').textContent = 'Provider balances offline';
    $('provider_cards').innerHTML = '<section class="provider-card error"><div class="provider-name">Providers</div><div class="provider-primary">Offline</div><div class="provider-secondary">Could not load /api/providers.</div></section>';
  }
}

let wakeLock = null;
async function requestWakeLock() {
  try {
    if (navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen');
  } catch (error) {}
}

if (INITIAL_USAGE) { applyUsage(INITIAL_USAGE); } else { refreshUsage(); }
refreshProviders();
setInterval(refreshUsage, 2000);
setInterval(refreshProviders, 60000);
requestWakeLock();

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    refreshUsage();
    refreshProviders();
    requestWakeLock();
  }
});

document.body.addEventListener('click', () => {
  document.querySelectorAll('.mode').forEach((el) => {
    el.textContent = DISPLAY_MODE === 'remaining' ? 'Remaining' : 'Used';
  });
  refreshUsage();
  refreshProviders();
  requestWakeLock();
  const page = document.documentElement;
  if (page.requestFullscreen && !document.fullscreenElement) {
    try {
      page.requestFullscreen();
    } catch (error) {}
  }
});
