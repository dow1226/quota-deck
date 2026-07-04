(function () {
  const KEY = 'usage-dashboard-theme';
  const PRESETS = {
    cyberpunk: { name: 'Cyberpunk', accentPrimary: '#57E7FF', accentSecondary: '#FF4FD8', bgBase: '#080B12', panelBase: '#0D1220', panelAlt: '#11182A' },
    aurora: { name: 'Aurora', accentPrimary: '#7CFFCB', accentSecondary: '#D47BFF', bgBase: '#07100F', panelBase: '#10201E', panelAlt: '#172A28' },
    graphite: { name: 'Graphite', accentPrimary: '#D9E6FF', accentSecondary: '#FFB8D9', bgBase: '#08090D', panelBase: '#151821', panelAlt: '#202431' },
    volt: { name: 'Volt', accentPrimary: '#B7FF5A', accentSecondary: '#56D6FF', bgBase: '#090D11', panelBase: '#121B20', panelAlt: '#1A262C' }
  };

  function hexToRgb(hex) {
    const clean = String(hex || '').replace('#', '');
    if (!/^[0-9a-f]{6}$/i.test(clean)) return [87, 231, 255];
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16)
    ];
  }

  function rgba(hex, alpha) {
    const rgb = hexToRgb(hex);
    return 'rgba(' + rgb[0] + ', ' + rgb[1] + ', ' + rgb[2] + ', ' + alpha + ')';
  }

  function normalizeTheme(value) {
    const stored = value && typeof value === 'object' ? value : {};
    const presetName = PRESETS[stored.preset] ? stored.preset : 'cyberpunk';
    const base = PRESETS[presetName];
    const custom = stored.custom && typeof stored.custom === 'object' ? stored.custom : {};
    return {
      preset: presetName,
      custom: {
        accentPrimary: custom.accentPrimary || base.accentPrimary,
        accentSecondary: custom.accentSecondary || base.accentSecondary,
        bgBase: custom.bgBase || base.bgBase,
        panelBase: custom.panelBase || base.panelBase,
        panelAlt: custom.panelAlt || base.panelAlt
      }
    };
  }

  function readTheme() {
    try {
      return normalizeTheme(JSON.parse(localStorage.getItem(KEY) || 'null'));
    } catch (error) {
      return normalizeTheme(null);
    }
  }

  function writeTheme(theme) {
    const normalized = normalizeTheme(theme);
    localStorage.setItem(KEY, JSON.stringify(normalized));
    applyTheme(normalized);
    return normalized;
  }

  function applyTheme(theme) {
    const normalized = normalizeTheme(theme);
    const c = normalized.custom;
    const root = document.documentElement;
    root.style.setProperty('--accent-primary', c.accentPrimary);
    root.style.setProperty('--accent-secondary', c.accentSecondary);
    root.style.setProperty('--bg-base', c.bgBase);
    root.style.setProperty('--panel-base', c.panelBase);
    root.style.setProperty('--panel-alt', c.panelAlt);
    root.style.setProperty('--bg', c.bgBase);
    root.style.setProperty('--panel', c.panelBase);
    root.style.setProperty('--panel-2', c.panelAlt);
    root.style.setProperty('--cyan', c.accentPrimary);
    root.style.setProperty('--magenta', c.accentSecondary);
    root.style.setProperty('--claude', c.accentPrimary);
    root.style.setProperty('--codex', c.accentSecondary);
    root.style.setProperty('--line', rgba(c.accentPrimary, 0.28));
  }

  window.DashboardTheme = { KEY, PRESETS, readTheme, writeTheme, applyTheme, normalizeTheme };
  applyTheme(readTheme());
}());
