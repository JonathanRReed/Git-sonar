export const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const dayMs = 86_400_000;
const MONTH_ENDS_COMMON = [31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334, 365];
const MONTH_ENDS_LEAP = [31, 60, 91, 121, 152, 182, 213, 244, 274, 305, 335, 366];

function dayToMonth(day: number, monthEnds: number[]): number {
    let m = (day * 12) >> 9; // fast lower-bound estimate
    if (m < 0) m = 0;
    while (m < 11 && day >= monthEnds[m]) m++;
    return m;
}

/** Count UTC calendar days. Gaps break a streak even if the input is unordered. */
export function summarizeYear(year: number, dates: Iterable<number>) {
    const start = Date.UTC(year, 0);
    const totalDays = (Date.UTC(year + 1, 0) - start) / dayMs;
    const days = new Array<number>(totalDays).fill(0);
    const monthly = new Array<number>(12).fill(0);
    const monthEnds = totalDays === 366 ? MONTH_ENDS_LEAP : MONTH_ENDS_COMMON;
    let count = 0;
    for (const timestamp of dates) {
        const day = Math.floor((timestamp - start) / dayMs);
        if (!Number.isFinite(day) || day < 0 || day >= totalDays) continue;
        days[day]++;
        monthly[dayToMonth(day, monthEnds)]++;
        count++;
    }
    let active = 0;
    let streak = 0;
    let run = 0;
    let end = 0;
    let peak = 0;
    let peakVal = days[0] ?? 0;
    let tiedPeak = false;
    for (let i = 0; i < totalDays; i++) {
        const n = days[i];
        if (n) {
            active++;
            run++;
            if (run > streak) {
                streak = run;
                end = i;
            }
        } else {
            run = 0;
        }
        if (n > peakVal) {
            peakVal = n;
            peak = i;
            tiedPeak = false;
        } else if (i > 0 && n === peakVal) {
            tiedPeak = true;
        }
    }
    let peakMonth = 0;
    let peakMonthVal = monthly[0];
    for (let m = 1; m < 12; m++) {
        if (monthly[m] > peakMonthVal) {
            peakMonthVal = monthly[m];
            peakMonth = m;
        }
    }
    const label = (day: number) => {
        const m = dayToMonth(day, monthEnds);
        const dayOfMonth = day - (m === 0 ? 0 : monthEnds[m - 1]) + 1;
        return `${months[m].slice(0, 3)} ${dayOfMonth}`;
    };
    return {
        year, count, days, monthly, active, streak,
        streakRange: streak ? `${label(end - streak + 1)} to ${label(end)}` : '',
        peakDay: label(peak),
        tiedPeak,
        peakCount: peakVal,
        peakMonth,
    };
}

export type YearSummary = ReturnType<typeof summarizeYear>;
