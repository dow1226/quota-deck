const $ = (id) => document.getElementById(id);
// Populated from /api/settings (templates.providers) by loadSettings().
let ProviderTemplates = [];
let currentProviders = [];
const themeApi = window.DashboardTheme;
const themeFields = {
  accentPrimary: 'accent_primary',
  accentSecondary: 'accent_secondary',
  bgBase: 'bg_base',
  panelBase: 'panel_base'
};

function setStatus(message, ok) {
  const el = $('status');
  el.textContent = message || '';
  el.className = 'status ' + (message ? (ok ? 'ok' : 'error') : '');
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

function providerTemplateOptions(templates) {
  $('provider_template').innerHTML = (templates || ProviderTemplates).map((template, index) => {
    return '<option value="' + index + '">' + esc(template.label || template.id || 'Provider') + '</option>';
  }).join('');
}

function normalizeProvider(provider, index) {
  const source = provider && typeof provider === 'object' ? provider : {};
  return {
    id: String(source.id || source.label || ('provider-' + index)).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || ('provider-' + index),
    label: String(source.label || source.id || 'Provider'),
    api_key: String(source.api_key || ''),
    url: String(source.url || ''),
    auth_style: String(source.auth_style || 'bearer'),
    extract: String(source.extract || ''),
    unit: String(source.unit || ''),
    enabled: source.enabled !== false
  };
}

function renderProviders() {
  $('provider_list').innerHTML = currentProviders.map((provider, index) => {
    const base = 'provider_' + index + '_';
    return '<div class="provider-row" data-provider-index="' + index + '">'
      + '<div><label for="' + base + 'label">Label</label><input id="' + base + 'label" data-provider-field="label" value="' + esc(provider.label) + '"></div>'
      + '<div><label for="' + base + 'key">Key</label><input id="' + base + 'key" data-provider-field="api_key" type="password" autocomplete="new-password" placeholder="' + esc(provider.api_key ? 'Stored ' + provider.api_key : '') + '"></div>'
      + '<div><label for="' + base + 'url">URL</label><input id="' + base + 'url" data-provider-field="url" value="' + esc(provider.url) + '"></div>'
      + '<div><label for="' + base + 'extract">Extract</label><input id="' + base + 'extract" data-provider-field="extract" value="' + esc(provider.extract) + '"></div>'
      + '<div><label for="' + base + 'unit">Unit</label><input id="' + base + 'unit" data-provider-field="unit" value="' + esc(provider.unit) + '"></div>'
      + '<div><label for="' + base + 'enabled">Enabled</label><div class="checkrow"><input id="' + base + 'enabled" data-provider-field="enabled" type="checkbox"' + (provider.enabled ? ' checked' : '') + '></div></div>'
      + '<button type="button" data-provider-test="' + esc(provider.id) + '">TEST</button>'
      + '<button type="button" data-provider-delete="' + index + '">Delete</button>'
      + '</div>';
  }).join('');
}

function syncProvidersFromDom() {
  const rows = Array.from(document.querySelectorAll('.provider-row'));
  currentProviders = rows.map((row, index) => {
    const existing = currentProviders[index] || {};
    const next = { ...existing };
    for (const input of row.querySelectorAll('[data-provider-field]')) {
      const field = input.getAttribute('data-provider-field');
      if (field === 'enabled') next[field] = input.checked;
      else next[field] = input.value.trim();
    }
    next.id = String(existing.id || next.label || ('provider-' + index)).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || ('provider-' + index);
    return normalizeProvider(next, index);
  });
}

function addProviderFromTemplate() {
  const template = ProviderTemplates[Number($('provider_template').value)] || ProviderTemplates[ProviderTemplates.length - 1];
  const provider = normalizeProvider({ ...template }, currentProviders.length);
  let id = provider.id;
  let suffix = 2;
  const ids = new Set(currentProviders.map((entry) => entry.id));
  while (ids.has(id)) {
    id = provider.id + '-' + suffix;
    suffix += 1;
  }
  currentProviders.push({ ...provider, id });
  renderProviders();
}

async function loadSettings() {
  const response = await fetch('/api/settings', { cache: 'no-store' });
  const settings = await response.json();
  $('claude_path').value = settings.values.sources.claudeCredentialsPath || settings.defaults.sources.claudeCredentialsPath || '';
  $('codex_dir').value = settings.values.sources.codexSessionsDir || settings.defaults.sources.codexSessionsDir || '';
  currentProviders = (settings.values.providers || []).map(normalizeProvider);
  ProviderTemplates = (settings.templates && settings.templates.providers) || [];
  providerTemplateOptions(settings.templates && settings.templates.providers);
  renderProviders();
}

function loadThemeControls() {
  const theme = themeApi.readTheme();
  const preset = themeApi.PRESETS[theme.preset] || themeApi.PRESETS.cyberpunk;
  $('theme_preset').value = theme.preset;
  $('accent_primary').value = theme.custom.accentPrimary || preset.accentPrimary || '#57E7FF';
  $('accent_secondary').value = theme.custom.accentSecondary || preset.accentSecondary || '#FF4FD8';
  $('bg_base').value = theme.custom.bgBase || preset.bgBase || '#080B12';
  $('panel_base').value = theme.custom.panelBase || preset.panelBase || '#0D1220';
  syncColorHexLabels();
}

function syncColorHexLabels() {
  ['accent_primary', 'accent_secondary', 'bg_base', 'panel_base'].forEach((id) => {
    const input = $(id);
    const label = input && input.nextElementSibling;
    if (label && label.classList.contains('color-hex')) label.textContent = (input.value || '').toUpperCase();
  });
}
document.addEventListener('input', (event) => {
  if (event.target && event.target.matches('input[type="color"][data-hex]')) syncColorHexLabels();
});

function themeFromControls() {
  const presetName = $('theme_preset').value;
  const preset = themeApi.PRESETS[presetName] || themeApi.PRESETS.cyberpunk;
  const panelBase = $('panel_base').value || preset.panelBase;
  return themeApi.normalizeTheme({
    preset: presetName,
    custom: {
      accentPrimary: $('accent_primary').value || preset.accentPrimary,
      accentSecondary: $('accent_secondary').value || preset.accentSecondary,
      bgBase: $('bg_base').value || preset.bgBase,
      panelBase,
      panelAlt: preset.panelAlt || panelBase
    }
  });
}

function previewThemeFromControls() {
  const theme = themeFromControls();
  themeApi.applyTheme(theme);
  return theme;
}

function saveThemeFromControls() {
  return themeApi.writeTheme(themeFromControls());
}

function applyPresetToControls() {
  const presetName = $('theme_preset').value;
  const preset = themeApi.PRESETS[presetName] || themeApi.PRESETS.cyberpunk;
  $('accent_primary').value = preset.accentPrimary;
  $('accent_secondary').value = preset.accentSecondary;
  $('bg_base').value = preset.bgBase;
  $('panel_base').value = preset.panelBase;
  previewThemeFromControls();
}

async function saveSettings(event) {
  event.preventDefault();
  const payload = {
    sources: {
      claudeCredentialsPath: $('claude_path').value.trim(),
      codexSessionsDir: $('codex_dir').value.trim(),
    },
    providers: [],
  };
  syncProvidersFromDom();
  payload.providers = currentProviders;
  saveThemeFromControls();
  const response = await fetch('/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await response.json();
  setStatus(response.ok ? 'Saved' : (body.error || 'Save failed'), response.ok);
  if (response.ok) await loadSettings();
}

async function testSource(source) {
  setStatus('Testing ' + source + '...', true);
  const response = await fetch('/api/settings/test?source=' + encodeURIComponent(source), { cache: 'no-store' });
  const body = await response.json();
  setStatus(body.message || (body.ok ? 'OK' : 'Failed'), Boolean(body.ok));
}

document.getElementById('settings_form').addEventListener('submit', saveSettings);
document.addEventListener('click', (event) => {
  const button = event.target && event.target.closest ? event.target.closest('[data-test]') : null;
  if (button) testSource(button.getAttribute('data-test')).catch((error) => setStatus('Test failed', false));
  const providerTest = event.target && event.target.closest ? event.target.closest('[data-provider-test]') : null;
  if (providerTest) {
    syncProvidersFromDom();
    testSource(providerTest.getAttribute('data-provider-test')).catch((error) => setStatus('Test failed', false));
  }
  const providerDelete = event.target && event.target.closest ? event.target.closest('[data-provider-delete]') : null;
  if (providerDelete) {
    syncProvidersFromDom();
    currentProviders.splice(Number(providerDelete.getAttribute('data-provider-delete')), 1);
    renderProviders();
  }
});
document.getElementById('add_provider').addEventListener('click', addProviderFromTemplate);
document.getElementById('theme_preset').addEventListener('change', applyPresetToControls);
document.getElementById('theme_reset').addEventListener('click', () => {
  $('theme_preset').value = 'cyberpunk';
  applyPresetToControls();
});
for (const id of Object.values(themeFields)) {
  document.getElementById(id).addEventListener('input', previewThemeFromControls);
}
loadThemeControls();
loadSettings().catch(() => setStatus('Could not load settings', false));
