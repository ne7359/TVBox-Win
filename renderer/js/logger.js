const LEVELS = new Set(['error', 'warn', 'info', 'debug']);

export function logEvent(level, component, message) {
  const normalized = LEVELS.has(level) ? level : 'info';
  const text = String(message == null ? '' : message).trim().slice(0, 600);
  if (!text) return;
  try {
    window.tvboxNative?.logEvent?.({
      level: normalized,
      component: String(component || 'Renderer').slice(0, 32),
      message: text
    });
  } catch {}
}

export const logInfo = (component, message) => logEvent('info', component, message);
export const logWarn = (component, message) => logEvent('warn', component, message);
export const logError = (component, message) => logEvent('error', component, message);
