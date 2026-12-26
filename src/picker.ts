import { decodeKittyPrintable, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/**
 * Order models for a search. Empty query: the current choice, then the user's own models,
 * then everything else alphabetically. With a query: every word must appear (anywhere, any
 * case); exact names first, then names where the words appear earlier, then shorter names.
 */
export function rankModels(query: string, all: string[], familiar: string[], current?: string): string[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	const mine = new Set(familiar);
	if (!words.length) {
		const first = [...(current && all.includes(current) ? [current] : []), ...familiar.filter((m) => m !== current && all.includes(m))];
		return [...first, ...all.filter((m) => !first.includes(m)).sort()];
	}
	const q = query.trim().toLowerCase();
	return all
		.filter((m) => words.every((w) => m.toLowerCase().includes(w)))
		.map((m) => {
			const l = m.toLowerCase();
			const id = l.slice(l.lastIndexOf("/") + 1);
			const score = (l === q || id === q ? 0 : 1000) + (mine.has(m) ? 0 : 100) + words.reduce((a, w) => a + l.indexOf(w), 0) / 100 + l.length / 1000;
			return { m, score };
		})
		.sort((a, b) => a.score - b.score)
		.map((x) => x.m);
}

type Paint = (color: string, text: string) => string;

export interface PickerState {
	query: string;
	selected: number;
}

const isControlChar = (ch: string): boolean => {
	const c = ch.charCodeAt(0);
	return c < 32 || c === 0x7f || (c >= 0x80 && c <= 0x9f);
};

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/**
 * Extract typed text from raw terminal input, or undefined when the input is a control/navigation key.
 * Handles Kitty CSI-u sequences and bracketed pastes (converting control/newline bytes to spaces)
 * so pasted model names and modern terminals never drop characters.
 */
export function decodeFilterText(data: string): string | undefined {
	const kitty = decodeKittyPrintable(data);
	if (kitty !== undefined) return kitty;
	if (data.startsWith(PASTE_START)) {
		const body = data.slice(PASTE_START.length).replace(PASTE_END, "");
		return [...body].map((ch) => (isControlChar(ch) ? " " : ch)).join("");
	}
	return data.length > 0 && ![...data].some(isControlChar) ? data : undefined;
}

export interface PickerKeybindings {
	matches(data: string, id: "tui.select.up" | "tui.select.down" | "tui.select.confirm" | "tui.select.cancel" | "tui.editor.deleteCharBackward"): boolean;
}

export type PickerAction =
	| { kind: "noop" }
	| { kind: "redraw"; refilter: boolean }
	| { kind: "select"; value: string }
	| { kind: "cancel" };

/**
 * Pure input transition for the interactive model picker.
 * Checks typed/pasted text BEFORE keybindings so a letter bound to confirm/navigation never
 * fires while the user is typing a model name into the filter.
 */
export function stepPickerInput(state: PickerState, data: string, matches: string[], kb: PickerKeybindings): PickerAction {
	const text = decodeFilterText(data);
	if (text !== undefined) {
		state.query += text;
		state.selected = 0;
		return { kind: "redraw", refilter: true };
	}
	if (kb.matches(data, "tui.select.confirm") || data === "\n") {
		return matches[state.selected] ? { kind: "select", value: matches[state.selected] } : { kind: "noop" };
	}
	if (kb.matches(data, "tui.select.cancel")) {
		return { kind: "cancel" };
	}
	if (kb.matches(data, "tui.select.up")) {
		if (!matches.length) return { kind: "noop" };
		state.selected = (state.selected - 1 + matches.length) % matches.length;
		return { kind: "redraw", refilter: false };
	}
	if (kb.matches(data, "tui.select.down")) {
		if (!matches.length) return { kind: "noop" };
		state.selected = (state.selected + 1) % matches.length;
		return { kind: "redraw", refilter: false };
	}
	if (matchesKey(data, "backspace") || kb.matches(data, "tui.editor.deleteCharBackward") || data === "\x7f" || data === "\b") {
		if (!state.query) return { kind: "noop" };
		state.query = [...state.query].slice(0, -1).join("");
		state.selected = 0;
		return { kind: "redraw", refilter: true };
	}
	if (data === "\x15") {
		if (!state.query) return { kind: "noop" };
		state.query = "";
		state.selected = 0;
		return { kind: "redraw", refilter: true };
	}
	return { kind: "noop" };
}

/** Render the picker for one frame (pure, for tests). */
export function renderPicker(
	title: string,
	s: PickerState,
	matches: string[],
	total: number,
	familiar: Set<string>,
	width: number,
	paint: Paint = (_c, t) => t,
	maxVisible = 10,
	hints = "↑↓ move · type to filter · enter select · esc cancel",
): string[] {
	const w = Math.max(30, width);
	const lines: string[] = [paint("accent", title)];
	const count = paint("dim", `${matches.length} of ${total}`);
	const search = `  ${paint("muted", "search:")} ${s.query}${paint("accent", "▏")}`;
	const gap = w - visibleWidth(search) - visibleWidth(count);
	lines.push(gap >= 1 ? search + " ".repeat(gap) + count : search);
	if (!matches.length) lines.push(paint("warning", "  no model matches; delete a word"));
	const start = Math.max(0, Math.min(s.selected - Math.floor(maxVisible / 2), matches.length - maxVisible));
	for (const [i, m] of matches.slice(start, start + maxVisible).entries()) {
		const on = start + i === s.selected;
		const tag = familiar.has(m) ? paint("dim", "  yours") : "";
		lines.push(`${on ? paint("accent", "→ ") : "  "}${on ? paint("accent", m) : m}${tag}`);
	}
	if (matches.length > maxVisible) lines.push(paint("dim", `  … ${matches.length - maxVisible} more, keep typing or scroll`));
	lines.push(paint("dim", `  ${hints}`));
	return lines.map((l) => truncateToWidth(l, w));
}
