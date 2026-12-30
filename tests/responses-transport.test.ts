import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { WebSocketServer } from "ws";
import { buildModelFromDraft, createModelDraftForStoredProvider, createModelDraftFromStoredModel } from "../state-document.ts";
import { injectOpenAIServiceTier } from "../openai-service-tier.ts";
import { ResponsesSockets } from "../responses-websocket.ts";
import type { StateDocument, StoredProvider } from "../types.ts";

const provider: StoredProvider = {
	name: "Relay", api: "openai-responses", baseUrl: "https://example.invalid/v1", managed: true,
	clientHeaderProfile: "disabled", models: [],
};

test("Responses: legacy/default WS, explicit off and independent speed tiers", () => {
	const draft = createModelDraftForStoredProvider("relay", provider);
	assert.equal(draft.preferWebsockets, true);
	draft.modelId = "gpt-6-astra";
	const legacy = buildModelFromDraft(undefined, draft);
	delete legacy.preferWebsockets;
	assert.equal(createModelDraftFromStoredModel("relay", provider, legacy).preferWebsockets, true);
	const active = { provider: "relay", id: draft.modelId, api: provider.api };
	for (const tier of [undefined, "priority", "ultrafast"] as const) {
		const saved = buildModelFromDraft(legacy, { ...draft, preferWebsockets: false, openAIServiceTier: tier });
		const state: StateDocument = { version: 2, managedProviderIds: ["relay"], requestHeaderProfiles: {}, clientHeaderCaptures: {}, providers: { relay: { ...provider, models: [saved] } } };
		const reopened = createModelDraftFromStoredModel("relay", provider, saved);
		assert.equal(reopened.preferWebsockets, false);
		assert.equal(reopened.openAIServiceTier, tier);
		const payload = { model: saved.id, input: [] };
		assert.equal(injectOpenAIServiceTier(payload, active, state)?.service_tier, tier);
		assert.equal(injectOpenAIServiceTier({ ...payload, service_tier: "auto" }, active, state), undefined);
		assert.equal(injectOpenAIServiceTier(payload, { ...active, api: "openai-completions" }, state), undefined);
		assert.equal(injectOpenAIServiceTier({ ...payload, model: "another" }, active, state), undefined);
	}
});

test("WS reuses completed turns only, never replays on disconnect and aborts the socket", { timeout: 5000 }, async () => {
	const server = createServer();
	const ws = new WebSocketServer({ server });
	let connections = 0;
	const frames: unknown[] = [];
	const cancelled = Promise.withResolvers<void>();
	const pending = Promise.withResolvers<void>();
	ws.on("connection", (client) => {
		connections++;
		client.on("message", (raw) => {
			const payload = JSON.parse(String(raw));
			frames.push(payload);
			if (payload.input === "break") return client.terminate();
			if (payload.input === "cancel") {
				client.once("close", () => cancelled.resolve());
				pending.resolve();
				return;
			}
			client.send(JSON.stringify({ type: "response.output_text.delta", delta: "ok" }));
			client.send(JSON.stringify({ type: "response.completed" }));
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const sockets = new ResponsesSockets();
	const controller = new AbortController();
	const send = (input: string, session = "one") => sockets.request(new URL(`http://127.0.0.1:${address.port}/v1/responses`), new Headers(), {
		model: "gpt-6-astra", stream: true, stream_options: {}, service_tier: "ultrafast", input,
	}, controller.signal, undefined, session);
	try {
		for (const session of ["one", "one", "two"]) {
			const result = await send("hi", session);
			assert.ok(result);
			assert.match(await result.text(), /output_text.delta.*ok.*response.completed/s);
		}
		assert.equal(connections, 2);
		assert.deepEqual(frames[0], { type: "response.create", input: "hi", model: "gpt-6-astra", service_tier: "ultrafast" });
		const broken = await send("break");
		assert.ok(broken);
		await assert.rejects(broken.text(), /terminal response/);
		const waiting = send("cancel");
		await pending.promise;
		controller.abort();
		const current = await waiting;
		assert.ok(current);
		await assert.rejects(current.text(), { name: "AbortError" });
		await cancelled.promise;
		assert.equal(frames.length, 5);
	} finally {
		sockets.close();
		ws.close();
		server.close();
		await once(server, "close");
	}
});

import { closeLocalProxyServer, getResponsesBaseUrl } from "../local-proxy-service.ts";
import { syncProviderToModelsConfigDoc } from "../models-config-sync.ts";
import { parseStateFile, serializeMetadataState } from "../state-metadata-store.ts";

test("OMP persists WS off in native models and Ultra Fast in metadata", () => {
	const draft = createModelDraftForStoredProvider("relay", provider);
	const model = buildModelFromDraft(undefined, { ...draft, modelId: "custom", preferWebsockets: false, openAIServiceTier: "ultrafast" });
	const relay = { ...provider, models: [model] };
	const native = syncProviderToModelsConfigDoc({ providers: {} }, "relay", relay, {}, {});
	assert.equal(native.providers.relay!.models![0]!.preferWebsockets, false);
	const state: StateDocument = { version: 2, providers: { relay }, managedProviderIds: ["relay"], requestHeaderProfiles: {}, clientHeaderCaptures: {} };
	const saved = parseStateFile(serializeMetadataState(state));
	assert.equal(saved.metadata.models["relay/custom"]?.openAIServiceTier, "ultrafast");
});

test("OMP: rejected upgrade falls back to one POST with original bytes and upstream path", { timeout: 5000 }, async () => {
	const received: string[] = [];
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		received.push(`${req.method} ${req.url} ${body}`);
		res.end("ok");
	});
	let rejection = "426 Upgrade Required";
	server.on("upgrade", (req, socket) => {
		received.push(`WS ${req.url}`);
		socket.end(`HTTP/1.1 ${rejection}\r\nConnection: close\r\n\r\n`);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	try {
		const url = await getResponsesBaseUrl("test", "custom", `http://127.0.0.1:${address.port}/relay?region=a`);
		const body = JSON.stringify({ stream: true, model: "custom", input: "你好", service_tier: "ultrafast" });
		for (rejection of ["426 Upgrade Required", "503 Service Unavailable"]) {
			const result = await fetch(`${url}/responses`, { method: "POST", body });
			assert.equal(await result.text(), "ok");
			assert.deepEqual(received.splice(0), ["WS /relay/responses?region=a", `POST /relay/responses?region=a ${body}`]);
		}
	} finally {
		await closeLocalProxyServer();
		server.close();
		await once(server, "close");
	}
});

test("OMP: only initial WS rejection falls back, once, without committing an error stream", { timeout: 5000 }, async () => {
	const unavailable = { type: "error", status: 503, error: { message: "WebSocket not supported for this model" } };
	const cases = [
		{ model: "no-ws", events: [unavailable], http: 200 },
		{ model: "working", events: [{ type: "response.completed" }] },
		{ model: "nested", events: [{ type: "response.failed", response: { error: { status_code: "503" } } }], http: 200 },
		{ model: "down", events: [{ type: "error", error: { code: 503 } }], http: 503 },
		{ model: "explicit", events: [{ type: "error", code: "websocket_not_supported" }], http: 200 },
		{ model: "message", events: [{ type: "error", error: { message: "HTTP 503 Service Unavailable" } }], http: 200 },
		{ model: "envelope", events: [{ error: { message: "upstream status code: 503" } }], http: 200 },
		{ model: "auth", events: [{ type: "error", status: 401, error: { message: "HTTP 503" } }] },
		{ model: "billed", events: [{ type: "response.failed", response: { usage: { total_tokens: 4 }, error: { code: 503 } } }] },
		{ model: "limited", events: [{ type: "error", status: 429, message: "retry after 503 seconds" }] },
		{ model: "invalid", events: [{ type: "error", message: "invalid input at offset 503" }] },
		{ model: "started", events: [{ type: "response.created" }, unavailable] },
		{ model: "partial", events: [{ type: "response.output_text.delta", delta: "ok" }, unavailable] },
		{ model: "generated", events: [{ type: "response.failed", response: { output: [{ type: "message" }], error: { code: 503 } } }] },
	];
	const calls: string[] = [];
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		calls.push(`${req.method} ${req.url} ${req.headers["x-test"]} ${body}`);
		if (JSON.parse(body).model === "down") return res.writeHead(503).end("still down");
		res.writeHead(200, { "content-type": "text/event-stream" }).end('data: {"type":"response.completed"}\n\n');
	});
	const ws = new WebSocketServer({ server });
	ws.on("connection", (client) => client.on("message", (raw) => {
		const { model } = JSON.parse(String(raw));
		calls.push(`WS ${model}`);
		for (const event of cases.find((item) => item.model === model)!.events) client.send(JSON.stringify(event));
	}));
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	try {
		for (const { model, events, http } of cases) {
			const url = await getResponsesBaseUrl("relay", model, `http://127.0.0.1:${address.port}/v1?region=a`);
			const body = JSON.stringify({ stream: true, model, input: "你好", stream_options: {}, service_tier: "priority" }, null, 2);
			const result = await fetch(`${url}/responses`, { method: "POST", body, headers: { "x-test": "original" } });
			const text = await result.text();
			assert.equal(result.status, http ?? 200, model);
			const expected = [`WS ${model}`];
			if (http) expected.push(`POST /v1/responses?region=a original ${body}`);
			assert.deepEqual(calls.splice(0), expected, model);
			if (http) {
				assert.equal(text, http === 503 ? "still down" : 'data: {"type":"response.completed"}\n\n', model);
			} else {
				assert.equal(text, events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), model);
			}
		}
	} finally {
		await closeLocalProxyServer();
		ws.close();
		server.close();
		await once(server, "close");
	}
});
