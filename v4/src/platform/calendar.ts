// `modules/Catalog/Calendar.php`'s date arithmetic, the two methods the CSV import needs (read at
// `5d65939e^`): `today()` `:42-45` and the `modify('+86400 seconds')` that `run()` and `preview()` do
// before reading a purchase date. The rest of `Calendar` (the expiry window, boundaries) belongs to
// P2's item pages and is not ported here.
//
// v3 passes the `timezone` setting into `Calendar` and formats in it. Two numbers matter and both are
// v3's: "today" is the clock instant *in the app's zone*, and "tomorrow" is the instant **plus 86400
// real seconds** (`modify('+86400 seconds')`, not "+1 day"), then formatted — so a DST night moves the
// date by one day even though 86,400 seconds is 23 or 25 hours of wall time.
//
// A zone the runtime does not know is not a refusal: `Calendar::zone()` catches and keeps the default,
// so the fallback is UTC, the zone a fresh install seeds.

/** `Calendar::today()`: `Y-m-d` at `instant` in `zone`. */
export const todayIn = (zone: string, instant: Date): string => {
	try {
		const parts = new Intl.DateTimeFormat("en-CA", {
			timeZone: zone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
		}).formatToParts(instant);
		const at = (kind: string): string => parts.find((part) => part.type === kind)?.value ?? "";
		return `${at("year")}-${at("month")}-${at("day")}`;
	} catch {
		return instant.toISOString().slice(0, 10);
	}
};

/** `$calendar->now()->modify('+86400 seconds')->format('Y-m-d')`: tomorrow's date in `zone`. */
export const tomorrowIn = (zone: string, instant: Date): string =>
	todayIn(zone, new Date(instant.getTime() + 86_400_000));
