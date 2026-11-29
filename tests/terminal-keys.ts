// Raw terminal input used by component tests, not host-module exports.
export const Key = {
	escape: "\x1b",
	backspace: "\x7f",
	delete: "\x1b[3~",
	left: "\x1b[D",
	right: "\x1b[C",
	up: "\x1b[A",
	down: "\x1b[B",
	pageUp: "\x1b[5~",
	pageDown: "\x1b[6~",
	home: "\x1b[H",
	end: "\x1b[F",
	enter: "\r",
	tab: "\t",
	ctrl: (key: string) => String.fromCharCode(key.charCodeAt(0) - 96),
} as const;
