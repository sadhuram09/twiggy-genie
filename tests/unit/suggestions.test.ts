import { describe, expect, it } from 'vitest';

import { localTime, mealSlot, openByListedHours } from '../../src/server/commerce/suggestions.js';

describe('time-of-day boundaries (M7A, deterministic clock)', () => {
  it('maps local hours to meal slots at every boundary', () => {
    const at = (h: number) => mealSlot(h);
    expect([5, 6, 10, 11, 15, 16, 18, 19, 22, 23, 0].map(at)).toEqual([
      'late_night',
      'breakfast',
      'breakfast',
      'lunch',
      'lunch',
      'snacks',
      'snacks',
      'dinner',
      'dinner',
      'late_night',
      'late_night',
    ]);
  });
  it('reads local time in IST from UTC instants (no daylight saving)', () => {
    expect(localTime(new Date('2026-12-25T00:29:00Z'), 'Asia/Kolkata')).toEqual({
      hour: 5,
      minute: 59,
    });
    expect(localTime(new Date('2026-12-25T00:30:00Z'), 'Asia/Kolkata')).toEqual({
      hour: 6,
      minute: 0,
    });
    expect(localTime(new Date('2026-06-25T18:30:00Z'), 'Asia/Kolkata')).toEqual({
      hour: 0,
      minute: 0,
    });
  });
  it('honours listed hours, including ones past midnight', () => {
    expect(openByListedHours('10:00-23:00', 9, 59)).toBe(false);
    expect(openByListedHours('10:00-23:00', 10, 0)).toBe(true);
    expect(openByListedHours('10:00-23:00', 23, 0)).toBe(false);
    expect(openByListedHours('18:00-02:00', 1, 59)).toBe(true);
    expect(openByListedHours('18:00-02:00', 2, 0)).toBe(false);
    expect(openByListedHours('18:00-02:00', 17, 59)).toBe(false);
    expect(openByListedHours('whenever', 12, 0)).toBeNull();
  });
});
