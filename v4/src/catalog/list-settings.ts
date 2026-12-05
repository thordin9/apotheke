// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The six settings `ListView`'s bytes are a function of — `CatalogController::view()` `:76-88`
// (`default_sort`, `list_view`, `currency`, `currency_position`, `money_format`, `app_name`). One
// definition, because two pages now build a `ListView`: the list (`catalog/list-page.ts`, S2.2b) and
// the item page, whose star button and price line are the same view's (`catalog/item-page.ts`, S2.2e-1).

import type { SettingValue } from "../db/settings-schema";
import type { ListSettings } from "./list-view";

/** `CatalogController::view()`'s `$values` array, as `ListSettings`. */
export const listSettings = (values: Readonly<Record<string, SettingValue>>): ListSettings => {
	const text = (key: string): string => {
		const value = values[key];
		return value === null || value === undefined ? "" : String(value);
	};
	return {
		defaultSort: text("default_sort"),
		listView: text("list_view"),
		currency: text("currency"),
		currencyPosition: text("currency_position"),
		moneyFormat: text("money_format"),
		appName: text("app_name"),
	};
};
