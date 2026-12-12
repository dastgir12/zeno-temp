import { describe, expect, it } from 'vitest';
import {
  defaultTimeZoneForCountry,
  isInsideWindow,
  isValidTimeZone,
  localDay,
  localMinutesOfDay,
  nextLocalMidnight,
  nextUtcMidnight,
  nextWindowOpen,
  resolveSchedule,
} from './window.js';

const w = { startMin: 8 * 60, endMin: 22 * 60 }; // 08:00 to 22:00
const at = (h: number, m = 0) => Date.UTC(2026, 8, 9, h, m);

describe('send window in UTC', () => {
  it('detects inside and outside for a normal window', () => {
    expect(isInsideWindow(at(8), w)).toBe(true);
    expect(isInsideWindow(at(21, 59), w)).toBe(true);
    expect(isInsideWindow(at(22), w)).toBe(false);
    expect(isInsideWindow(at(3), w)).toBe(false);
  });

  it('handles a window that wraps past midnight', () => {
    const night = { startMin: 22 * 60, endMin: 6 * 60 };
    expect(isInsideWindow(at(23), night)).toBe(true);
    expect(isInsideWindow(at(2), night)).toBe(true);
    expect(isInsideWindow(at(12), night)).toBe(false);
  });

  it('treats an empty window as always open', () => {
    expect(isInsideWindow(at(12), { startMin: 0, endMin: 0 })).toBe(true);
  });

  it('computes the next opening time', () => {
    expect(nextWindowOpen(at(12), w)).toBe(at(12));
    expect(nextWindowOpen(at(3), w)).toBe(at(8));
    expect(nextWindowOpen(at(23), w)).toBe(Date.UTC(2026, 8, 10, 8));
    // Not minute-aligned input still opens on the minute.
    expect(nextWindowOpen(at(3) + 12_345, w)).toBe(at(8));
  });

  it('computes the next UTC midnight', () => {
    expect(nextUtcMidnight(at(23, 59))).toBe(Date.UTC(2026, 8, 10));
    expect(nextUtcMidnight(Date.UTC(2026, 8, 10))).toBe(Date.UTC(2026, 8, 11));
  });
});

describe('send window in the account time zone', () => {
  it('reads the local wall clock', () => {
    // 2026-09-09 03:00 UTC is 13:00 in Sydney (AEST, +10) and 23:00 the day before in New York (EDT, -4).
    expect(localMinutesOfDay(at(3), 'Australia/Sydney')).toBe(13 * 60);
    expect(localMinutesOfDay(at(3), 'America/New_York')).toBe(23 * 60);
    expect(localMinutesOfDay(at(3), 'UTC')).toBe(3 * 60);
  });

  it('judges the window by local time, so 03:00 UTC is business hours in Sydney and night in New York', () => {
    expect(isInsideWindow(at(3), w, 'Australia/Sydney')).toBe(true);
    expect(isInsideWindow(at(3), w, 'America/New_York')).toBe(false);
  });

  it('opens at 08:00 local, which is 22:00 UTC the previous day for Sydney and 12:00 UTC for New York', () => {
    // Sydney: 23:00 UTC on the 9th is 09:00 on the 10th, inside. 13:00 UTC is 23:00, outside; next 08:00 AEST is 22:00 UTC.
    expect(nextWindowOpen(at(13), w, 'Australia/Sydney')).toBe(at(22));
    expect(nextWindowOpen(at(3), w, 'America/New_York')).toBe(at(12));
  });

  it('lands on the right instant across a daylight-saving change', () => {
    // Sydney moves AEST -> AEDT at 02:00 on 2026-10-04. Ask on the 3rd at 20:00 UTC (07:00 AEDT? no: 06:00 AEST still).
    const before = Date.UTC(2026, 9, 3, 15, 0); // 01:00 AEST on the 4th, before the switch
    const opened = nextWindowOpen(before, w, 'Australia/Sydney');
    expect(localMinutesOfDay(opened, 'Australia/Sydney')).toBe(8 * 60);
    expect(localMinutesOfDay(opened - 60_000, 'Australia/Sydney')).toBe(7 * 60 + 59);
    // 08:00 AEDT (+11) on the 4th is 21:00 UTC on the 3rd.
    expect(opened).toBe(Date.UTC(2026, 9, 3, 21, 0));
  });

  it('keys the usage day and the quota reset to local midnight', () => {
    // 2026-09-09 13:59 UTC is 23:59 on the 9th in Sydney; a minute later it is the 10th there but still the 9th in UTC.
    expect(localDay(at(13, 59), 'Australia/Sydney')).toBe('20260909');
    expect(localDay(at(14), 'Australia/Sydney')).toBe('20260910');
    expect(localDay(at(14), 'UTC')).toBe('20260909');
    expect(localDay(at(3), 'America/New_York')).toBe('20260908');

    expect(nextLocalMidnight(at(13, 59), 'Australia/Sydney')).toBe(at(14));
    expect(nextLocalMidnight(at(14), 'Australia/Sydney')).toBe(Date.UTC(2026, 8, 10, 14));
    expect(nextLocalMidnight(at(3), 'America/New_York')).toBe(at(4));
    expect(nextLocalMidnight(at(3), 'UTC')).toBe(Date.UTC(2026, 8, 10));

    // Across Sydney's spring-forward (02:00 -> 03:00 on 2026-10-04) the reset still lands on 00:00 local.
    const reset = nextLocalMidnight(Date.UTC(2026, 9, 3, 15, 0), 'Australia/Sydney'); // 01:00 AEST on the 4th
    expect(localMinutesOfDay(reset, 'Australia/Sydney')).toBe(0);
    expect(localDay(reset, 'Australia/Sydney')).toBe('20261005');
  });

  it('validates zone names and maps countries to a default zone', () => {
    expect(isValidTimeZone('Australia/Sydney')).toBe(true);
    expect(isValidTimeZone('Europe/Kyiv')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
    expect(defaultTimeZoneForCountry('au')).toBe('Australia/Sydney');
    expect(defaultTimeZoneForCountry('US')).toBe('America/New_York');
    expect(defaultTimeZoneForCountry('XX')).toBeNull();
    expect(defaultTimeZoneForCountry(null)).toBeNull();
  });

  it('resolves an account schedule: explicit zone, then country, then UTC; explicit window, then default', () => {
    const defaults = { start: '08:00', end: '22:00' };
    expect(resolveSchedule({ country: 'AU', timezone: null, sendWindow: null }, defaults)).toMatchObject({
      timeZone: 'Australia/Sydney',
      timeZoneSource: 'country',
      sendWindow: defaults,
      window: w,
    });
    expect(resolveSchedule({ country: 'AU', timezone: 'Australia/Perth', sendWindow: { start: '09:00', end: '17:30' } }, defaults)).toMatchObject({
      timeZone: 'Australia/Perth',
      timeZoneSource: 'account',
      window: { startMin: 9 * 60, endMin: 17 * 60 + 30 },
    });
    expect(resolveSchedule({ country: null, timezone: 'Not/AZone', sendWindow: null }, defaults)).toMatchObject({
      timeZone: 'UTC',
      timeZoneSource: 'default',
    });
  });
});
