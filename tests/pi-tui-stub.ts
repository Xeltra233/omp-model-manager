function characterWidth(character: string): number {
	const codePoint = character.codePointAt(0) ?? 0;
	return codePoint >= 0x1100 ? 2 : 1;
}

export function visibleWidth(text: string): number {
	return Array.from(text)
		.reduce((width, character) => width + characterWidth(character), 0);
}

export function truncate(text: string, width: number, ellipsis = "…"): string {
	if (visibleWidth(text) <= width) return text;
	const ellipsisWidth = visibleWidth(ellipsis);
	let output = "";
	let used = 0;
	for (let index = 0; index < text.length;) {
		const character = String.fromCodePoint(text.codePointAt(index)!);
		const nextWidth = characterWidth(character);
		if (used + nextWidth + ellipsisWidth > width) break;
		output += character;
		used += nextWidth;
		index += character.length;
	}
	return `${output}${ellipsisWidth <= width ? ellipsis : ""}`;
}
