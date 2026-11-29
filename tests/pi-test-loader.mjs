const codingAgentStubUrl = new URL("./pi-coding-agent-stub.ts", import.meta.url).href;
const tuiStubUrl = new URL("./pi-tui-stub.ts", import.meta.url).href;
const keyStubUrl = new URL("./pi-key-stub.ts", import.meta.url).href;

export function resolve(specifier, context, nextResolve) {
	if (specifier === "@oh-my-pi/pi-coding-agent" || specifier === "@earendil-works/pi-coding-agent") {
		return { url: codingAgentStubUrl, shortCircuit: true };
	}
	if (specifier === "@oh-my-pi/pi-tui/text/width") {
		return { url: tuiStubUrl, shortCircuit: true };
	}
	if (specifier === "@oh-my-pi/pi-tui/driver/input/keys") {
		return { url: keyStubUrl, shortCircuit: true };
	}
	return nextResolve(specifier, context);
}
