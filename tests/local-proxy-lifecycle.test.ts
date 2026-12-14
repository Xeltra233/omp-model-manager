import assert from "node:assert/strict";
import http, { type IncomingHttpHeaders } from "node:http";
import test from "node:test";
import { getCodexRequestHeaders } from "../codex-compat.ts";
import {
	closeLocalProxyServer,
	getLocalProxyBaseUrl,
	openTemporaryLocalProxyRoute,
	removeProviderLocalProxyRoutes,
} from "../local-proxy-service.ts";

test("本地代理可幂等关闭并在关闭完成后重新启动", async () => {
	const first = await openTemporaryLocalProxyRoute(
		"test-provider",
		"https://upstream.example/v1/models?tenant=a",
		"http://127.0.0.1:7890",
	);
	assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+\//);
	await Promise.all([closeLocalProxyServer(), closeLocalProxyServer()]);

	const second = await openTemporaryLocalProxyRoute(
		"test-provider",
		"https://upstream.example/v1/models?tenant=a",
		"http://127.0.0.1:7890",
	);
	assert.match(second.url, /^http:\/\/127\.0\.0\.1:\d+\//);
	second.close();
	await closeLocalProxyServer();
});

test("无效代理 URL 的错误不暴露 userinfo", async () => {
	await assert.rejects(
		openTemporaryLocalProxyRoute("test-provider", "https://upstream.example", "http://alice:password@"),
		(error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			assert.doesNotMatch(message, /alice|password/);
			return true;
		},
	);
});

test("本地代理按入站宿主 session-id 生成 Codex 动态头", async () => {
	let forwardedHeaders: IncomingHttpHeaders | undefined;
	let localStatus: number | undefined;
	const upstreamProxy = http.createServer((request, response) => {
		forwardedHeaders = { ...request.headers };
		response.writeHead(204);
		response.end();
	});
	const listening = Promise.withResolvers<void>();
	upstreamProxy.once("error", listening.reject);
	upstreamProxy.listen(0, "127.0.0.1", () => listening.resolve());
	await listening.promise;
	const address = upstreamProxy.address();
	assert.ok(address && typeof address !== "string");
	const providerId = "codex-session-header-test";
	const hostSessionId = "01a24f44-7c76-7052-b3eb-93f694e96b05";

	try {
		const baseUrl = await getLocalProxyBaseUrl(
			providerId,
			"http://upstream.example/v1",
			`http://127.0.0.1:${address.port}`,
			getCodexRequestHeaders,
		);
		const localUrl = new URL(`${baseUrl}/responses`);
		const responseEnded = Promise.withResolvers<void>();
		const request = http.request({
			hostname: localUrl.hostname,
			port: Number(localUrl.port),
			path: localUrl.pathname,
			method: "POST",
			headers: { "session-id": hostSessionId },
		}, (response) => {
			localStatus = response.statusCode;
			response.resume();
			response.once("end", () => responseEnded.resolve());
		});
		request.once("error", responseEnded.reject);
		request.end("{}");
		await responseEnded.promise;

		assert.equal(localStatus, 204);
		assert.equal(forwardedHeaders?.["session-id"], hostSessionId);
		assert.equal(forwardedHeaders?.["thread-id"], hostSessionId);
		assert.equal(forwardedHeaders?.["x-client-request-id"], hostSessionId);
		assert.equal(forwardedHeaders?.["x-codex-window-id"], `${hostSessionId}:0`);
	} finally {
		removeProviderLocalProxyRoutes(providerId);
		await closeLocalProxyServer();
		if (upstreamProxy.listening) {
			const closed = Promise.withResolvers<void>();
			upstreamProxy.close((error) => error ? closed.reject(error) : closed.resolve());
			await closed.promise;
		}
	}
});
