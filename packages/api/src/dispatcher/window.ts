/**
 * The daily DM send window, evaluated in the account's own time zone.
 *
 * A window is a pair of minutes-since-midnight in local wall-clock time and
 * may wrap past midnight (22:00 to 06:00). Equal start and end means always
 * open. Every account has an effective time zone: an explicit one, else the
 * default for its country, else UTC.
 */
export interface SendWindow {
  startMin: number;
  endMin: number;
}

export interface ScheduleSource {
  country: string | null;
  timezone: string | null;
  sendWindow: { start: string; end: string } | null;
}

export interface Schedule {
  timeZone: string;
  window: SendWindow;
  sendWindow: { start: string; end: string };
  /** Where the time zone came from, for operators reading an account view. */
  timeZoneSource: 'account' | 'country' | 'default';
}

const MINUTES_PER_DAY = 24 * 60;

/** Minutes since midnight for an HH:MM string. */
export function parseHHMM(value: string): number {
  const [h, m] = value.split(':').map((s) => Number.parseInt(s, 10));
  return (h ?? 0) * 60 + (m ?? 0);
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
    formatters.set(timeZone, f);
  }
  return f;
}

/** True for any zone name the runtime's Intl data knows (IANA names such as Australia/Sydney). */
export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone || timeZone.length > 64) return false;
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock minutes since local midnight at `at` in `timeZone`. */
export function localMinutesOfDay(at: number, timeZone: string): number {
  const parts = formatterFor(timeZone).formatToParts(new Date(at));
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0') % 24;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  return hour * 60 + minute;
}

export function isInsideWindow(at: number, w: SendWindow, timeZone = 'UTC'): boolean {
  if (w.startMin === w.endMin) return true;
  const m = localMinutesOfDay(at, timeZone);
  return w.startMin < w.endMin ? m >= w.startMin && m < w.endMin : m >= w.startMin || m < w.endMin;
}

/**
 * Epoch ms of the next moment the window opens in `timeZone`, or `at` itself
 * when already inside. Daylight-saving shifts between now and the opening
 * are corrected by checking the candidate against the wall clock.
 */
export function nextWindowOpen(at: number, w: SendWindow, timeZone = 'UTC'): number {
  if (isInsideWindow(at, w, timeZone)) return at;
  const nowMin = localMinutesOfDay(at, timeZone);
  let delta = (w.startMin - nowMin + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  if (delta === 0) delta = MINUTES_PER_DAY;
  const candidate = at - (at % 60_000) + delta * 60_000;
  for (const adjustMin of [0, 60, -60, 30, -30]) {
    const c = candidate + adjustMin * 60_000;
    if (c > at && isInsideWindow(c, w, timeZone) && !isInsideWindow(c - 60_000, w, timeZone)) return c;
  }
  return candidate;
}

const dayFormatters = new Map<string, Intl.DateTimeFormat>();

function dayFormatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = dayFormatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    dayFormatters.set(timeZone, f);
  }
  return f;
}

/** The local calendar date at `at` in `timeZone`, as YYYYMMDD. Daily quotas are keyed by this. */
export function localDay(at: number, timeZone = 'UTC'): string {
  // en-CA formats as YYYY-MM-DD regardless of zone.
  return dayFormatterFor(timeZone).format(new Date(at)).replace(/-/g, '');
}

/**
 * Epoch ms of the next local midnight after `at` in `timeZone`, when the
 * account's daily quotas reset. Daylight-saving changes are corrected by
 * checking the candidate against the wall clock.
 */
export function nextLocalMidnight(at: number, timeZone = 'UTC'): number {
  const nowMin = localMinutesOfDay(at, timeZone);
  const candidate = at - (at % 60_000) + (MINUTES_PER_DAY - nowMin) * 60_000;
  for (const adjustMin of [0, 60, -60, 30, -30]) {
    const c = candidate + adjustMin * 60_000;
    if (c > at && localMinutesOfDay(c, timeZone) === 0 && localDay(c, timeZone) !== localDay(at, timeZone)) return c;
  }
  return candidate;
}

/** Epoch ms of the next UTC midnight after `at`. */
export function nextUtcMidnight(at: number): number {
  return nextLocalMidnight(at, 'UTC');
}

/**
 * The most populous zone per country, used when an account has a country
 * but no explicit time zone. Countries spanning several zones get their
 * commercial centre; set `timezone` on the account for anything else.
 */
const COUNTRY_TIME_ZONES: Record<string, string> = {
  AU: 'Australia/Sydney', NZ: 'Pacific/Auckland',
  US: 'America/New_York', CA: 'America/Toronto', MX: 'America/Mexico_City',
  BR: 'America/Sao_Paulo', AR: 'America/Argentina/Buenos_Aires', CL: 'America/Santiago', CO: 'America/Bogota', PE: 'America/Lima',
  GB: 'Europe/London', IE: 'Europe/Dublin', PT: 'Europe/Lisbon',
  DE: 'Europe/Berlin', FR: 'Europe/Paris', ES: 'Europe/Madrid', IT: 'Europe/Rome', NL: 'Europe/Amsterdam', BE: 'Europe/Brussels',
  CH: 'Europe/Zurich', AT: 'Europe/Vienna', SE: 'Europe/Stockholm', NO: 'Europe/Oslo', DK: 'Europe/Copenhagen', FI: 'Europe/Helsinki',
  PL: 'Europe/Warsaw', CZ: 'Europe/Prague', HU: 'Europe/Budapest', RO: 'Europe/Bucharest', GR: 'Europe/Athens', UA: 'Europe/Kyiv',
  RU: 'Europe/Moscow', TR: 'Europe/Istanbul', IL: 'Asia/Jerusalem', AE: 'Asia/Dubai', SA: 'Asia/Riyadh',
  IN: 'Asia/Kolkata', PK: 'Asia/Karachi', BD: 'Asia/Dhaka', SG: 'Asia/Singapore', MY: 'Asia/Kuala_Lumpur', ID: 'Asia/Jakarta',
  PH: 'Asia/Manila', TH: 'Asia/Bangkok', VN: 'Asia/Ho_Chi_Minh', HK: 'Asia/Hong_Kong', TW: 'Asia/Taipei', CN: 'Asia/Shanghai',
  JP: 'Asia/Tokyo', KR: 'Asia/Seoul',
  ZA: 'Africa/Johannesburg', NG: 'Africa/Lagos', KE: 'Africa/Nairobi', EG: 'Africa/Cairo', MA: 'Africa/Casablanca',
};

export function defaultTimeZoneForCountry(country: string | null | undefined): string | null {
  if (!country) return null;
  return COUNTRY_TIME_ZONES[country.toUpperCase()] ?? null;
}

/** The account's effective time zone and window, given the service defaults. */
export function resolveSchedule(account: ScheduleSource, defaults: { start: string; end: string }): Schedule {
  let timeZone = 'UTC';
  let timeZoneSource: Schedule['timeZoneSource'] = 'default';
  if (account.timezone && isValidTimeZone(account.timezone)) {
    timeZone = account.timezone;
    timeZoneSource = 'account';
  } else {
    const byCountry = defaultTimeZoneForCountry(account.country);
    if (byCountry) {
      timeZone = byCountry;
      timeZoneSource = 'country';
    }
  }
  const sendWindow = account.sendWindow ?? defaults;
  return {
    timeZone,
    timeZoneSource,
    sendWindow,
    window: { startMin: parseHHMM(sendWindow.start), endMin: parseHHMM(sendWindow.end) },
  };
}
