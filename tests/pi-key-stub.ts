import { Key } from "./terminal-keys.ts";

const keys = new Map<string, string>(Object.entries(Key).filter((entry): entry is [string, string] => typeof entry[1] === "string").map(([id, raw]) => [raw, id]));

// Only the sequences used by these tests; actual host decoding is smoke-tested separately.
export function decodeKey(raw: string, _context: { kitty: boolean; backspaceIsCtrl: boolean }) {
	const id = keys.get(raw);
	if (id) return { id, kind: "press", raw };
	if (raw.length === 1 && raw.charCodeAt(0) >= 1 && raw.charCodeAt(0) <= 26) {
		return { id: `ctrl+${String.fromCharCode(raw.charCodeAt(0) + 96)}`, kind: "press", raw };
	}
	const kitty = /^\x1b\[(\d+);1(?::([123]))?u$/.exec(raw);
	if (kitty) {
		const text = String.fromCodePoint(Number(kitty[1]));
		return { id: text, kind: kitty[2] === "3" ? "release" : kitty[2] === "2" ? "repeat" : "press", raw, text };
	}
	if (Array.from(raw).length === 1 && raw.codePointAt(0)! >= 32 && !raw.includes("\x1b")) {
		return { id: raw.toLowerCase(), kind: "press", raw, text: raw };
	}
	return null;
}
