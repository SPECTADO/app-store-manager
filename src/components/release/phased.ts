/** Apple's 7-day phased release schedule: percent of users with automatic updates, per day. */
export const PHASED_SCHEDULE = [1, 2, 5, 10, 20, 50, 100] as const;

export const PHASED_SCHEDULE_TEXT = PHASED_SCHEDULE.map((p) => `${p} %`).join(' → ');
