// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// `modules/Catalog/Calendar.php` (89 lines): "today" and its neighbours in the app's own time zone
// (plan §5 S2.2b). The six methods the list needs — `today()` `:42-45`, `soonUntil()` `:48-51`,
// `expiryState()` `:54-62`, `days()` `:65-68`, `isOverdue()` `:71-74` and `boundaryUtc()` `:77-81`.
// `zone()`'s fallback is kept: a `timezone` setting this runtime cannot parse is not a refusal, it is
// UTC (a fresh install's zone), never an exception on a page render.
//
// The clock is passed in — `Clock::now()` is `APOTHEKE_CLOCK` read as UTC, or the wall clock — and
// every method formats in `timezone`, which is why the capture runs with `APOTHEKE_CLOCK` pinned:
// "today", the week boundary and the expiry window are all that instant's, and v4 renders under the
// same instant (`RouterConfig.appClock`) rather than under whatever day the test happens to run.
//
// Date arithmetic is on calendar days, not on seconds: `modify('+1 day')` and `->diff()` in PHP both
// step the calendar, so a DST night is one day and not 23 hours. The instants this module hands back
// to SQL (`boundaryUtc()`) are the local midnight converted to UTC.

/** `Intl` in the app's zone, or UTC when the runtime does not know the zone (`zone()` `:29-36`). */
const zoneOf = (timezone: string): string => {
	try {
		new Intl.DateTimeFormat("en-CA", { timeZone: timezone });
		return timezone;
	} catch {
		return "UTC";
	}
};

interface LocalParts {
	readonly year: number;
	readonly month: number;
	readonly day: number;
	readonly hour: number;
	readonly minute: number;
	readonly second: number;
}

const partsIn = (timezone: string, instant: Date): LocalParts => {
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: timezone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hourCycle: "h23",
	}).formatToParts(instant);
	const at = (kind: string): number => Number(parts.find((part) => part.type === kind)?.value ?? "0");
	return {
		year: at("year"),
		month: at("month"),
		day: at("day"),
		hour: at("hour") % 24,
		minute: at("minute"),
		second: at("second"),
	};
};

/** The zone's offset from UTC at one instant, in milliseconds. */
const offsetMs = (timezone: string, instant: Date): number => {
	const p = partsIn(timezone, instant);
	const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
	// The formatter has second resolution; compare at that resolution so the sub-second part of
	// `instant` cannot make a whole-second offset look wrong.
	return asUtc - (instant.getTime() - (instant.getTime() % 1000));
};

/** The UTC instant of a local wall time — two passes, because the offset itself depends on it. */
const utcOf = (timezone: string, year: number, month: number, day: number): Date => {
	const guess = new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
	const first = offsetMs(timezone, guess);
	const at = new Date(guess.getTime() - first);
	const second = offsetMs(timezone, at);
	return new Date(guess.getTime() - second);
};

const pad = (n: number): string => String(n).padStart(2, "0");

/** `Y-m-d` of a calendar day. */
const ymd = (year: number, month: number, day: number): string => `${year}-${pad(month)}-${pad(day)}`;

/** Days in a month, `Date.UTC`'s own rule (month is 1-based here). */
const daysInMonth = (year: number, month: number): number => new Date(Date.UTC(year, month, 0)).getUTCDate();

/** Add calendar days to a `Y-m-d` date string. */
const addDays = (date: string, days: number): string => {
	const [y, m, d] = date.split("-").map(Number) as [number, number, number];
	const at = new Date(Date.UTC(y, m - 1, d + days));
	return ymd(at.getUTCFullYear(), at.getUTCMonth() + 1, at.getUTCDate());
};

/** Add calendar months to a `Y-m-d` and take the first of the resulting month. */
const firstOfMonth = (date: string, months: number): string => {
	const [y, m] = date.split("-").map(Number) as [number, number];
	const total = y * 12 + (m - 1) + months;
	const year = Math.floor(total / 12);
	const month = (total % 12) + 1;
	return ymd(year, month, 1);
};

/** `modules/Catalog/Calendar.php`, over one clock instant and the `timezone` setting. */
export class Calendar {
	private readonly zone: string;
	private readonly parts: LocalParts;

	/** @param soonDays the `expiry_soon_days` setting */
	constructor(
		instant: Date,
		timezone: string,
		private readonly soonDays: number,
	) {
		this.zone = zoneOf(timezone);
		this.parts = partsIn(this.zone, instant);
	}

	/** `today()` `:42-45`: `Y-m-d` in the app's zone. */
	today(): string {
		return ymd(this.parts.year, this.parts.month, this.parts.day);
	}

	/** `soonUntil()` `:48-51`: the last day of the "Expiring soon" window. */
	soonUntil(): string {
		return addDays(this.today(), this.soonDays);
	}

	/** `expiryState()` `:54-62`: `'expired'`, `'soon'` or `''`. */
	expiryState(expiresOn: string | null): string {
		if (expiresOn === null || expiresOn === "") {
			return "";
		}
		if (expiresOn < this.today()) {
			return "expired";
		}
		return expiresOn <= this.soonUntil() ? "soon" : "";
	}

	/** `days()` `:65-68`: calendar days from today until `date` (negative = past). */
	days(date: string): number {
		const [y, m, d] = this.today().split("-").map(Number) as [number, number, number];
		const [y2, m2, d2] = date.split("-").map(Number) as [number, number, number];
		const from = Date.UTC(y, m - 1, d);
		const to = Date.UTC(y2, m2 - 1, d2);
		return Math.round((to - from) / 86_400_000);
	}

	/** `isOverdue()` `:71-74`: lent out with a due date before today. */
	isOverdue(lentTo: string | null, lentDue: string | null): boolean {
		return lentTo !== null && lentDue !== null && lentDue < this.today();
	}

	/**
	 * `boundaryUtc()` `:77-81`: the UTC `Y-m-d H:i:s` of the local midnight the expression names —
	 * `monday this week` and `first day of this month`, the only two the overview asks for.
	 */
	boundaryUtc(expr: "monday this week" | "first day of this month"): string {
		const today = this.today();
		let day: string;
		if (expr === "monday this week") {
			const [y, m, d] = today.split("-").map(Number) as [number, number, number];
			// `getUTCDay()` is 0 for Sunday; a week starts on Monday, so Sunday is six days in.
			const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
			day = addDays(today, -((weekday + 6) % 7));
		} else {
			day = `${today.slice(0, 7)}-01`;
		}
		const [y, m, d] = day.split("-").map(Number) as [number, number, number];
		const at = utcOf(this.zone, y, m, d);
		return `${at.toISOString().slice(0, 10)} ${at.toISOString().slice(11, 19)}`;
	}

	/** The zone's current UTC offset in seconds — what the added-series SQL shifts by. */
	offsetSeconds(instant: Date): number {
		return Math.round(offsetMs(this.zone, instant) / 1000);
	}

	/** `now()->setTime(0,0)`: today's local midnight, as `Y-m-d H:i:s` in UTC. */
	midnightUtc(day: string): string {
		const [y, m, d] = day.split("-").map(Number) as [number, number, number];
		const at = utcOf(this.zone, y, m, d);
		return `${at.toISOString().slice(0, 10)} ${at.toISOString().slice(11, 19)}`;
	}

	/** `$this->date($ymd)` advanced by calendar days, formatted `Y-m-d`: `addedRange()`'s step. */
	stepDays(day: string, days: number): string {
		return addDays(day, days);
	}

	/** The `first day of this month` before `day`, shifted by whole months: the month series' step. */
	stepMonths(day: string, months: number): string {
		return firstOfMonth(day, months);
	}

	/** The first day of `day`'s month. */
	monthStart(day: string): string {
		return firstOfMonth(day, 0);
	}

	/** `strftime('%Y-%m', …)`'s key from a `Y-m-d`. */
	static monthKey(day: string): string {
		return day.slice(0, 7);
	}

	/** `date('j M')`: `15 Jun`. */
	static dayLabel(day: string): string {
		const [, m, d] = day.split("-").map(Number) as [number, number, number];
		return `${d} ${MONTHS[m - 1]}`;
	}

	/** `date('M y')`: `Jun 26`. */
	static monthLabel(day: string): string {
		const [y, m] = day.split("-").map(Number) as [number, number];
		return `${MONTHS[m - 1]} ${String(y).slice(2)}`;
	}

	/** The last day of a month, for stepping the day series month to month. */
	static lastDayOfMonth(day: string): number {
		const [y, m] = day.split("-").map(Number) as [number, number];
		return daysInMonth(y, m);
	}
}

/** `DateTimeInterface::format('M')`: the three-letter month, English (the app's only locale). */
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
