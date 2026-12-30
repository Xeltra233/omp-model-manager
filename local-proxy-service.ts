// local-proxy-service.ts
//
// 插件内置的按接入点代理转发层。
// 不修改 pi 本体：开启代理的接入点在运行时注册为 127.0.0.1 本地地址，
// 本服务再通过用户配置的 HTTP/HTTPS 代理转发到真实上游。

import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { ResponsesSockets } from "./responses-websocket.ts";
import { appendUrlPath } from "./runtime-base-url.ts";
import { HttpProxyAgent } from "http-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";
import { t } from "./i18n.ts";
import { redactSensitiveText, redactUrlForDisplay } from "./sensitive-redaction.ts";
import type { StoredProvider } from "./types.ts";
import { DEFAULT_PROVIDER_HTTP_PROXY_URL } from "./types.ts";

export interface ProviderProxyRoute {
	upstreamOrigin: string;
	proxyUrl?: string;
	responses?: { endpoint: URL; sockets: ResponsesSockets };
	/** 转发时求值的请求头提供者，可缺省。 */
	requestHeaderProvider?: ProxyRequestHeaderProvider;
}

/**
 * 本地代理在转发时补的请求头。
 *
 * models.yml 的静态 headers 由 pi 在启动时一次读入、整进程复用，没法承载「每会话
 * 唯一、且与 body client_metadata 同源」的 Codex 会话标识。这里在转发前按当前
 * 会话实时补齐，保证同一次请求的头和 body 身份一致。
 */
export type ProxyRequestHeaderProvider = (hostSessionId?: string) => Record<string, string>;
export interface TemporaryLocalProxyRoute {
	url: string;
	close(): void;
}

const ROUTES = new Map<string, ProviderProxyRoute>();
const responsesRoutePrefix = randomUUID();
let server: http.Server | undefined;
let listenPromise: Promise<number> | undefined;
let listenPort: number | undefined;
let closingPromise: Promise<void> | undefined;
let temporaryRouteSequence = 0;

const HOP_BY_HOP_HEADERS = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

function trimTrailingSlashes(value: string): string {
	return value.replace(/\/+$/, "");
}

function normalizeHttpProxyUrl(proxyUrl: string | undefined): string {
	return proxyUrl?.trim() || DEFAULT_PROVIDER_HTTP_PROXY_URL;
}

function parseHttpProxyUrl(proxyUrl: string | undefined): URL {
	const normalized = normalizeHttpProxyUrl(proxyUrl);
	let parsed: URL;
	try {
		parsed = new URL(normalized);
	} catch {
		throw new Error(t("代理地址无效：{url}", { url: redactUrlForDisplay(normalized) }));
	}
	ensureSupportedProxyProtocol(parsed);
	return parsed;
}

export function isProviderHttpProxyEnabled(provider: StoredProvider): boolean {
	return provider.httpProxyEnabled === true;
}

export function getProviderHttpProxyUrl(provider: StoredProvider): string {
	return normalizeHttpProxyUrl(provider.httpProxyUrl);
}

function stripHopByHopHeaders(headers: IncomingHttpHeaders): Record<string, string | string[]> {
	const next: Record<string, string | string[]> = {};
	for (const [name, value] of Object.entries(headers)) {
		if (value === undefined || HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue;
		next[name] = value;
	}
	return next;
}

function getUrlPort(url: URL): number {
	if (url.port) return Number.parseInt(url.port, 10);
	return url.protocol === "https:" ? 443 : 80;
}

function getHostHeader(url: URL): string {
	return url.host;
}

function ensureSupportedProxyProtocol(proxy: URL): void {
	if (proxy.protocol !== "http:" && proxy.protocol !== "https:") {
		throw new Error(t("代理地址目前只支持 http:// 或 https:// 代理"));
	}
}

function pipeResponse(upstreamResponse: IncomingMessage, response: ServerResponse): void {
	const headers = stripHopByHopHeaders(upstreamResponse.headers);
	response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.statusMessage, headers);
	// 尽快把 SSE 响应头交给本地客户端，后续 body 由 Node 的 HTTP 栈处理 chunked/backpressure。
	response.flushHeaders();
	upstreamResponse.on("error", (error) => {
		if (!response.destroyed) response.destroy(error);
	});
	upstreamResponse.pipe(response);
}


function formatProxyError(error: unknown): string {
	let message: string;
	if (error instanceof Error) {
		message = error.message.trim();
		if (!message) {
			const code = (error as Error & { code?: string }).code;
			message = code
				? t("代理请求失败：{code}", { code })
				: error.stack?.trim().split("\n", 1)[0] ?? `${error.name || "Error"} (${t("无错误消息")})`;
		}
	} else {
		message = String(error).trim() || t("未知代理错误");
	}
	return redactSensitiveText(message);
}

function writeProxyError(response: ServerResponse, error: unknown): void {
	if (response.headersSent) {
		response.destroy(error instanceof Error ? error : undefined);
		return;
	}
	response.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
	response.end(`[pi-model-manager proxy] ${formatProxyError(error)}`);
}

function buildForwardRequestHeaders(
	target: URL,
	request: IncomingMessage,
	extraHeaders?: Record<string, string>,
): Record<string, string | string[]> {
	const headers = stripHopByHopHeaders(request.headers);
	headers.host = getHostHeader(target);
	if (extraHeaders) {
		// 同名头以这里为准：既要覆盖 pi 侧可能残留的旧值，也要避免大小写不同的重复键。
		for (const [name, value] of Object.entries(extraHeaders)) {
			const lower = name.toLowerCase();
			for (const existing of Object.keys(headers)) {
				if (existing.toLowerCase() === lower) delete headers[existing];
			}
			headers[lower] = value;
		}
	}
	return headers;
}

function bindClientAbort(request: IncomingMessage, response: ServerResponse, upstreamRequest: http.ClientRequest): void {
	const destroyUpstream = () => {
		if (!upstreamRequest.destroyed) upstreamRequest.destroy();
	};
	const destroyUpstreamWithError = (error: Error) => {
		if (!upstreamRequest.destroyed) upstreamRequest.destroy(error);
	};
	const onResponseClose = () => {
		if (!response.writableEnded) destroyUpstream();
	};
	const cleanup = () => {
		request.off("aborted", destroyUpstream);
		request.off("error", destroyUpstreamWithError);
		response.off("close", onResponseClose);
	};
	request.once("aborted", destroyUpstream);
	request.once("error", destroyUpstreamWithError);
	response.once("close", onResponseClose);
	upstreamRequest.once("close", cleanup);
}

function writeUpstreamRequestError(response: ServerResponse, error: Error): void {
	if (response.destroyed || response.writableEnded) return;
	writeProxyError(response, error);
}

function forwardPlainHttp(
	target: URL,
	proxy: URL | undefined,
	request: IncomingMessage,
	response: ServerResponse,
	extraHeaders?: Record<string, string>,
	body?: Buffer,
): void {
	if (proxy) ensureSupportedProxyProtocol(proxy);
	const headers = buildForwardRequestHeaders(target, request, extraHeaders);
	const agent = proxy ? new HttpProxyAgent(proxy) : undefined;
	const upstreamRequest = http.request({
		hostname: target.hostname,
		port: getUrlPort(target),
		method: request.method,
		path: `${target.pathname}${target.search}`,
		headers,
		agent,
	}, (upstreamResponse) => pipeResponse(upstreamResponse, response));
	if (agent) upstreamRequest.once("close", () => agent.destroy());
	bindClientAbort(request, response, upstreamRequest);
	upstreamRequest.on("error", (error) => writeUpstreamRequestError(response, error));
	// Responses fallback uses the original buffered POST; ordinary proxy requests stream through.
	if (body) upstreamRequest.end(body);
	else request.pipe(upstreamRequest);
}

function forwardHttps(
	target: URL,
	proxy: URL | undefined,
	request: IncomingMessage,
	response: ServerResponse,
	extraHeaders?: Record<string, string>,
	body?: Buffer,
): void {
	if (proxy) ensureSupportedProxyProtocol(proxy);
	const headers = buildForwardRequestHeaders(target, request, extraHeaders);
	const agent = proxy ? new HttpsProxyAgent(proxy) : undefined;
	const upstreamRequest = https.request({
		hostname: target.hostname,
		port: getUrlPort(target),
		method: request.method,
		path: `${target.pathname}${target.search}`,
		headers,
		agent,
	}, (upstreamResponse) => pipeResponse(upstreamResponse, response));
	if (agent) upstreamRequest.once("close", () => agent.destroy());
	bindClientAbort(request, response, upstreamRequest);
	upstreamRequest.on("error", (error) => writeUpstreamRequestError(response, error));
	if (body) upstreamRequest.end(body);
	else request.pipe(upstreamRequest);
}

async function forwardRequest(route: ProviderProxyRoute, request: IncomingMessage, response: ServerResponse, routePath: string): Promise<void> {
	const target = route.responses?.endpoint ?? new URL(routePath, route.upstreamOrigin);
	const proxy = route.proxyUrl ? new URL(route.proxyUrl) : undefined;
	const sessionIdHeader = request.headers["session-id"];
	const hostSessionId = typeof sessionIdHeader === "string" && sessionIdHeader.length > 0
		? sessionIdHeader
		: undefined;
	const extraHeaders = route.requestHeaderProvider?.(hostSessionId);
	let body: Buffer | undefined;
	if (route.responses) {
		if (request.method !== "POST" || routePath !== "/responses" || request.headers.origin) {
			response.writeHead(404).end();
			return;
		}
		if (!request.headers["content-encoding"]) {
			const controller = new AbortController();
			response.once("close", () => controller.abort());
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(chunk);
			body = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
			const headers = new Headers();
			for (const [name, value] of Object.entries(buildForwardRequestHeaders(target, request, extraHeaders))) {
				headers.set(name, Array.isArray(value) ? value.join(", ") : value);
			}
			const result = await route.responses.sockets.request(target, headers, JSON.parse(body.toString()), controller.signal, route.proxyUrl, hostSessionId);
			if (controller.signal.aborted || response.destroyed) return;
			if (result?.body) {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.flushHeaders();
				const events = Readable.from(result.body);
				events.once("error", (error) => response.destroy(error));
				events.pipe(response);
				return;
			}
		}
	}
	if (target.protocol === "http:") {
		forwardPlainHttp(target, proxy, request, response, extraHeaders, body);
		return;
	}
	if (target.protocol === "https:") {
		forwardHttps(target, proxy, request, response, extraHeaders, body);
		return;
	}
	throw new Error(t("不支持的上游协议：{protocol}", { protocol: target.protocol }));
}

function handleRequest(request: IncomingMessage, response: ServerResponse): void {
	void (async () => {
		try {
			const localUrl = new URL(request.url ?? "/", "http://127.0.0.1");
			const [, encodedProviderId, ...rest] = localUrl.pathname.split("/");
			if (!encodedProviderId) {
				response.writeHead(404);
				response.end("missing provider id");
				return;
			}
			const providerId = decodeURIComponent(encodedProviderId);
			const route = ROUTES.get(providerId);
			if (!route) {
				response.writeHead(404);
				response.end(`unknown provider: ${providerId}`);
				return;
			}
			const path = `/${rest.join("/")}${localUrl.search}`;
			await forwardRequest(route, request, response, path);
		} catch (error) {
			if (!response.destroyed) writeProxyError(response, error);
		}
	})();
}

function clearServerState(expected: http.Server): void {
	if (server !== expected) return;
	server = undefined;
	listenPromise = undefined;
	listenPort = undefined;
}

async function ensureServer(): Promise<number> {
	if (closingPromise) throw new Error(t("本地代理服务正在关闭，请稍后重试"));
	if (listenPort !== undefined) return listenPort;
	if (listenPromise) return listenPromise;

	const nextServer = http.createServer(handleRequest);
	const pendingListen = new Promise<number>((resolve, reject) => {
		const rejectListen = (error: Error) => reject(error);
		nextServer.once("error", rejectListen);
		nextServer.listen(0, "127.0.0.1", () => {
			const address = nextServer.address();
			if (!address || typeof address === "string") {
				nextServer.off("error", rejectListen);
				reject(new Error(t("本地代理转发服务监听地址异常")));
				return;
			}
			nextServer.off("error", rejectListen);
			nextServer.unref();
			resolve(address.port);
		});
	});
	server = nextServer;
	listenPromise = pendingListen;
	try {
		const port = await pendingListen;
		if (server === nextServer) listenPort = port;
		return port;
	} catch (error) {
		clearServerState(nextServer);
		if (nextServer.listening) nextServer.close();
		throw error;
	}
}

async function ensureServerForRoute(): Promise<number> {
	const port = await ensureServer();
	if (closingPromise) throw new Error(t("本地代理服务正在关闭，请稍后重试"));
	return port;
}

// Only the registered endpoint can be reached, never a host/path from the caller.
export async function getResponsesBaseUrl(providerId: string, modelId: string, baseUrl: string, proxyUrl?: string, requestHeaderProvider?: ProxyRequestHeaderProvider): Promise<string> {
	const endpoint = new URL(appendUrlPath(baseUrl, "responses"));
	const routeId = `${providerId}/${responsesRoutePrefix}/${modelId}`;
	const proxy = proxyUrl ? parseHttpProxyUrl(proxyUrl).href : undefined;
	const port = await ensureServerForRoute();
	ROUTES.set(routeId, {
		upstreamOrigin: endpoint.origin, proxyUrl: proxy, requestHeaderProvider,
		responses: { endpoint, sockets: new ResponsesSockets() },
	});
	return `http://127.0.0.1:${port}/${encodeURIComponent(routeId)}`;
}

export async function getLocalProxyBaseUrl(
	routeId: string,
	upstreamRuntimeBaseUrl: string,
	proxyUrl: string,
	requestHeaderProvider?: ProxyRequestHeaderProvider,
): Promise<string> {
	const upstream = new URL(upstreamRuntimeBaseUrl);
	const proxy = parseHttpProxyUrl(proxyUrl);
	const port = await ensureServerForRoute();
	ROUTES.set(routeId, {
		upstreamOrigin: upstream.origin,
		proxyUrl: proxy.toString(),
		requestHeaderProvider,
	});
	const basePath = trimTrailingSlashes(upstream.pathname || "");
	return `http://127.0.0.1:${port}/${encodeURIComponent(routeId)}${basePath}${upstream.search}`;
}

export async function openTemporaryLocalProxyRoute(
	providerId: string,
	upstreamUrl: string,
	proxyUrl: string,
): Promise<TemporaryLocalProxyRoute> {
	const upstream = new URL(upstreamUrl);
	const proxy = parseHttpProxyUrl(proxyUrl);
	const port = await ensureServerForRoute();
	const routeId = `${providerId}/model-list/${++temporaryRouteSequence}`;
	const route = { upstreamOrigin: upstream.origin, proxyUrl: proxy.toString() };
	ROUTES.set(routeId, route);
	return {
		url: `http://127.0.0.1:${port}/${encodeURIComponent(routeId)}${upstream.pathname}${upstream.search}`,
		close(): void {
			if (ROUTES.get(routeId) === route) ROUTES.delete(routeId);
		},
	};
}

function isProviderRouteId(routeId: string, providerId: string): boolean {
	return routeId === providerId || routeId.startsWith(`${providerId}/`);
}

export function snapshotProviderLocalProxyRoutes(providerId: string): Map<string, ProviderProxyRoute> {
	return new Map(
		[...ROUTES.entries()]
			.filter(([routeId]) => isProviderRouteId(routeId, providerId))
			.map(([routeId, route]): [string, ProviderProxyRoute] => [routeId, { ...route }]),
	);
}

export function restoreProviderLocalProxyRoutes(
	providerId: string,
	snapshot: ReadonlyMap<string, ProviderProxyRoute>,
): void {
	removeProviderLocalProxyRoutes(providerId);
	for (const [routeId, route] of snapshot) {
		const responses = route.responses && { endpoint: route.responses.endpoint, sockets: new ResponsesSockets() };
		ROUTES.set(routeId, { ...route, responses });
	}
}

export function removeProviderLocalProxyRoutes(providerId: string): void {
	for (const [routeId, route] of ROUTES) {
		if (!isProviderRouteId(routeId, providerId)) continue;
		route.responses?.sockets.close();
		ROUTES.delete(routeId);
	}
}

async function closeServerLifecycle(): Promise<void> {
	for (const route of ROUTES.values()) route.responses?.sockets.close();
	ROUTES.clear();
	const pendingListen = listenPromise;
	if (pendingListen) {
		try {
			await pendingListen;
		} catch {
			// 启动失败路径已经清理对应 server 状态。
		}
	}
	const current = server;
	if (!current) return;
	try {
		if (current.listening) {
			await new Promise<void>((resolve, reject) => {
				current.close((error) => error ? reject(error) : resolve());
			});
		}
	} finally {
		clearServerState(current);
	}
}

export async function closeLocalProxyServer(): Promise<void> {
	if (closingPromise) return closingPromise;
	const operation = closeServerLifecycle();
	closingPromise = operation;
	try {
		await operation;
	} finally {
		if (closingPromise === operation) closingPromise = undefined;
	}
}
