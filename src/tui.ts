/**
 * Zero-dependency terminal width, ANSI-safe truncation, and Kitty CSI-u key helpers.
 * Keeps widget/picker rendering compatible with both upstream Pi and Oh My Pi (`omp`),
 * which rejects `@earendil-works/pi-tui` imports.
 */

const ANSI_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~])/g;
const ANSI_TOKEN_RE = /(\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~]))/g;

function isCombining(cp: number): boolean {
	return (
		(cp >= 0x0300 && cp <= 0x036f) ||
		(cp >= 0x1ab0 && cp <= 0x1aff) ||
		(cp >= 0x1dc0 && cp <= 0x1dff) ||
		(cp >= 0x20d0 && cp <= 0x20ff) ||
		(cp >= 0xfe00 && cp <= 0xfe0f) ||
		(cp >= 0xfe20 && cp <= 0xfe2f) ||
		cp === 0x200d
	);
}

function isWide(cp: number): boolean {
	return (
		cp >= 0x1100 &&
		(cp <= 0x115f ||
			cp === 0x2329 ||
			cp === 0x232a ||
			(cp >= 0x2e80 && cp <= 0x3247 && cp !== 0x303f) ||
			(cp >= 0x3250 && cp <= 0x4dbf) ||
			(cp >= 0x4e00 && cp <= 0xa4c6) ||
			(cp >= 0xa960 && cp <= 0xa97c) ||
			(cp >= 0xac00 && cp <= 0xd7a3) ||
			(cp >= 0xf900 && cp <= 0xfaff) ||
			(cp >= 0xfe10 && cp <= 0xfe19) ||
			(cp >= 0xfe30 && cp <= 0xfe6b) ||
			(cp >= 0xff01 && cp <= 0xff60) ||
			(cp >= 0xffe0 && cp <= 0xffe6) ||
			(cp >= 0x1f300 && cp <= 0x1faff) ||
			(cp >= 0x20000 && cp <= 0x3fffd))
	);
}

function charWidth(ch: string): number {
	const cp = ch.codePointAt(0);
	if (cp === undefined || cp < 32 || (cp >= 0x7f && cp < 0xa0) || isCombining(cp)) return 0;
	return isWide(cp) ? 2 : 1;
}

/** Terminal cell width of a string, ignoring ANSI escape sequences. */
export function visibleWidth(str: string): number {
	const plain = str.replace(ANSI_RE, "");
	let w = 0;
	for (const ch of plain) w += charWidth(ch);
	return w;
}

/** Truncate a string to fit within `maxWidth` terminal cells, preserving ANSI codes safely. */
export function truncateToWidth(str: string, maxWidth: number, ellipsis = "…"): string {
	if (maxWidth <= 0) return "";
	if (visibleWidth(str) <= maxWidth) return str;
	const ellW = visibleWidth(ellipsis);
	const budget = Math.max(0, maxWidth - ellW);
	let out = "";
	let width = 0;
	let sawAnsi = false;
	for (const tok of str.split(ANSI_TOKEN_RE)) {
		if (!tok) continue;
		if (tok.startsWith("\x1b")) {
			out += tok;
			sawAnsi = true;
			continue;
		}
		for (const ch of tok) {
			const cw = charWidth(ch);
			if (width + cw > budget) {
				return `${out}${ellipsis}${sawAnsi ? "\x1b[0m" : ""}`;
			}
			out += ch;
			width += cw;
		}
	}
	return out;
}

/** Decode Kitty CSI-u printable key sequences (e.g. `\x1b[97u`, `\x1b[65;2u`), ignoring ctrl/alt/super combos. */
export function decodeKittyPrintable(data: string): string | undefined {
	const m = /^\x1b\[(\d+)(?::\d+)*(?:;(\d+)(?::\d+)*)?u$/.exec(data);
	if (!m) return undefined;
	const cp = Number.parseInt(m[1], 10);
	const mod = m[2] ? Number.parseInt(m[2], 10) - 1 : 0;
	// Reject ctrl (4), alt (2), super (8), hyper (16), meta (32); allow bare or shift (1) / caps (64).
	if ((mod & ~(1 | 64 | 128)) !== 0) return undefined;
	if (!Number.isFinite(cp) || cp < 32 || cp === 127 || cp > 0x10ffff) return undefined;
	try {
		return String.fromCodePoint(cp);
	} catch {
		return undefined;
	}
}

/** Minimal key matcher for picker navigation keys used outside host keybindings. */
export function matchesKey(data: string, key: "backspace"): boolean {
	if (key === "backspace") {
		return data === "\x7f" || data === "\b" || /^\x1b\[127(?:;1)?u$/.test(data);
	}
	return false;
}
