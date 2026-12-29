// Only static IDs from the HealthSeer New Dev Flutter controls can be sent.
// Never infer an ID from labels, routes with arguments or widget text.
const controls = new Map<string, string[]>([
  ['/', [
    'home_talk_cta', 'home_summary', 'home_missions', 'home_diary', 'home_book',
    'home_settings', 'home_capture', 'home_scan', 'home_meds_scan', 'home_meal_snap',
  ]],
  ['/settings', [
    'settings_language_en', 'settings_language_zh_tw', 'settings_language_zh_cn',
    'settings_profile', 'settings_documents',
  ]],
  ['/diary', ['diary_calendar', 'diary_previous_day', 'diary_next_day', 'diary_save_note']],
  ['/summary', ['summary_score_info', 'summary_open_profile']],
  ['/scan', ['scan_retry', 'scan_open_diary', 'scan_done']],
  ['/documents', ['documents_upload']],
  ['/meds', ['meds_scan_label']],
  ['/meal/analysis', ['meal_ask_twin']],
  ['/book', ['book_discover']],
  ['/missions', ['missions_generate']],
  ['/talk', ['talk_send', 'talk_quick_reply']],
]);

export function validControl(path: string, id: unknown): id is string {
  return typeof id === 'string' && controls.get(path)?.includes(id) === true;
}

interface ControlConfig {
  clicks: boolean;
  views: boolean;
  pages: string[];
  sampleRate: number;
}

const disabled: ControlConfig = { clicks: false, views: false, pages: [], sampleRate: 0 };

export function controlConfig(raw?: string): ControlConfig {
  if (!raw) return disabled;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Object.keys(value).length !== 4) return disabled;
    const { clicks, views, pages, sampleRate } = value;
    if (typeof clicks !== 'boolean' || typeof views !== 'boolean' ||
        !Array.isArray(pages) || !pages.every(path => controls.has(path)) ||
        !Number.isInteger(sampleRate) || sampleRate < 0 || sampleRate > 100) return disabled;
    return { clicks, views, pages, sampleRate };
  } catch {
    return disabled;
  }
}

export function enabledControl(config: ControlConfig, name: string, path: string): boolean {
  // The SDK handles sampling for rates above zero. Never resample retries.
  return config.sampleRate > 0 && config.pages.includes(path) &&
    ((name === 'element_clicked' && config.clicks) || (name === 'element_viewed' && config.views));
}
