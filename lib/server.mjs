/**
 * DSH Page Bridge —— 接收端（读页面 + 下发操作指令）。
 *
 * 浏览器扩展（extension/content.js v1.3.0）做两件事：
 *  1. 每 5 秒（或页面变化时）POST /page 推一份 {ts,title,url,text,html}；
 *  2. 长轮询 GET /cmd?wait=25 领指令，执行完 POST /cmd/result 回结果。
 *
 * 这里只监听 127.0.0.1，不发任何出网请求。
 */
import http from "node:http";

const DEFAULT_PORT = 8765;
const MAX_PAGES = 20;
const MAX_TEXT = 400_000;

/** 内存里的页面存储：按 url 去重，最新的排前面。 */
export function createStore({ maxPages = MAX_PAGES } = {}) {
	const pages = new Map();

	return {
		put(payload) {
			const url = String(payload?.url ?? "").trim();
			if (!url) return null;
			const text = String(payload?.text ?? "").slice(0, MAX_TEXT);
			const prev = pages.get(url);
			const item = {
				url,
				title: String(payload?.title ?? "").slice(0, 300),
				text,
				html: String(payload?.html ?? ""),
				ts: Number(payload?.ts) || Date.now(),
				chars: text.length,
				frame: String(payload?.frame ?? "top")
			};
			// 同一网址可能有多个 iframe 各推一份（顶层只是个空壳），
			// 保留**文字最多**的那一版，短的不覆盖长的（否则永远读到壳子）。
			if (prev && prev.chars > item.chars) {
				prev.ts = item.ts;
				pages.delete(url);
				pages.set(url, prev);
				return prev;
			}
			pages.delete(url);
			pages.set(url, item);
			while (pages.size > maxPages) {
				const oldest = pages.keys().next().value;
				pages.delete(oldest);
			}
			return item;
		},
		list() {
			return [...pages.values()]
				.sort((a, b) => b.ts - a.ts)
				.map((p) => ({ url: p.url, title: p.title, ts: p.ts, chars: p.chars }));
		},
		latest() {
			const all = [...pages.values()].sort((a, b) => b.ts - a.ts);
			return all[0] ?? null;
		},
		find(match) {
			const key = String(match ?? "").trim().toLowerCase();
			if (!key) return this.latest();
			const all = [...pages.values()].sort((a, b) => b.ts - a.ts);
			return all.find((p) => p.url.toLowerCase().includes(key) || p.title.toLowerCase().includes(key)) ?? null;
		},
		size() {
			return pages.size;
		}
	};
}

/**
 * 指令队列：命令进队列 → 页面那边长轮询取走 → 执行完回结果 → 这里按 id 等结果。
 * 队列空着的时候长轮询挂 25 秒，避免页面每秒空转。
 */
export function createCommandQueue() {
	const pending = [];
	const results = new Map();
	const waiters = [];
	let seq = 0;

	const flush = () => {
		while (waiters.length > 0 && pending.length > 0) {
			const waiter = waiters.shift();
			clearTimeout(waiter.timer);
			waiter.resolve(pending.shift());
		}
	};

	return {
		push(cmd) {
			const id = `c${Date.now().toString(36)}${(seq += 1)}`;
			const item = { id, cmd, ts: Date.now() };
			if (waiters.length > 0) {
				const waiter = waiters.shift();
				clearTimeout(waiter.timer);
				waiter.resolve(item);
			} else {
				pending.push(item);
				while (pending.length > 50) pending.shift();
			}
			return id;
		},
		next(timeoutMs = 25_000) {
			if (pending.length > 0) return Promise.resolve(pending.shift());
			return new Promise((resolve) => {
				const waiter = {
					resolve,
					timer: setTimeout(() => {
						const i = waiters.indexOf(waiter);
						if (i >= 0) waiters.splice(i, 1);
						resolve(null);
					}, timeoutMs)
				};
				waiters.push(waiter);
			});
		},
		postResult(id, payload) {
			results.set(id, { ok: Boolean(payload?.ok), result: payload?.result ?? null, ts: Date.now() });
			flush();
		},
		waitResult(id, timeoutMs = 20_000) {
			return new Promise((resolve) => {
				const started = Date.now();
				const tick = () => {
					const hit = results.get(id);
					if (hit) {
						results.delete(id);
						resolve(hit);
						return;
					}
					if (Date.now() - started > timeoutMs) {
						resolve(null);
						return;
					}
					setTimeout(tick, 50);
				};
				tick();
			});
		},
		pendingCount() {
			return pending.length;
		}
	};
}

/** 起接收服务。只绑 127.0.0.1，外部网络连不上。 */
export function startBridgeServer({ port = DEFAULT_PORT, store = createStore(), queue = createCommandQueue(), logger = console } = {}) {
	const server = http.createServer((req, res) => {
		const cors = {
			"Access-Control-Allow-Origin": "*",
			"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
			"Access-Control-Allow-Headers": "Content-Type",
			"Access-Control-Max-Age": "86400",
			// Chromium 的 Private Network Access：公网页面访问 127.0.0.1 时，
			// 预检必须显式允许，否则请求被静默拦掉（扩展那边看不到任何报错）。
			"Access-Control-Allow-Private-Network": "true"
		};

		if (req.method === "OPTIONS") {
			res.writeHead(204, cors);
			res.end();
			return;
		}

		const send = (code, body) => {
			res.writeHead(code, { ...cors, "Content-Type": "application/json; charset=utf-8" });
			res.end(JSON.stringify(body));
		};

		const url = new URL(req.url ?? "/", "http://127.0.0.1");

		if (req.method === "GET" && url.pathname === "/health") {
			send(200, { ok: true, pages: store.size(), pending: queue.pendingCount(), now: Date.now() });
			return;
		}

		if (req.method === "GET" && url.pathname === "/latest") {
			const page = store.latest();
			send(200, page ? { ok: true, page: { ...page, html: undefined } } : { ok: true, page: null });
			return;
		}

		// 页面那边来领指令（长轮询）
		if (req.method === "GET" && url.pathname === "/cmd") {
			const wait = Math.max(0, Math.min(30_000, Number(url.searchParams.get("wait")) || 0));
			if (wait === 0) {
				send(200, { ok: true, cmd: null });
				return;
			}
			queue.next(wait).then((item) => {
				if (!item) {
					send(200, { ok: true, cmd: null });
					return;
				}
				send(200, { ok: true, id: item.id, cmd: item.cmd });
			});
			return;
		}

		if (req.method !== "POST") {
			send(404, { ok: false, error: "not found" });
			return;
		}

		const chunks = [];
		let size = 0;
		req.on("data", (c) => {
			size += c.length;
			if (size > 2_000_000) {
				req.destroy();
				return;
			}
			chunks.push(c);
		});
		req.on("end", () => {
			let payload;
			try {
				payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			} catch (error) {
				send(400, { ok: false, error: String(error?.message ?? error) });
				return;
			}

			if (url.pathname === "/page") {
				const saved = store.put(payload);
				send(200, { ok: true, stored: Boolean(saved), chars: saved?.chars ?? 0 });
				return;
			}

			if (url.pathname === "/cmd/result") {
				if (!payload?.id) {
					send(400, { ok: false, error: "缺少 id" });
					return;
				}
				queue.postResult(payload.id, payload);
				send(200, { ok: true });
				return;
			}

			if (url.pathname === "/cmd") {
				const id = queue.push(payload?.cmd ?? payload);
				send(200, { ok: true, id });
				return;
			}

			send(404, { ok: false, error: "not found" });
		});
	});

	server.on("error", (error) => {
		logger?.warn?.(`[page-bridge] 服务起不来（端口 ${port} 可能被占）：${error?.message ?? error}`);
	});

	server.listen(port, "127.0.0.1", () => {
		logger?.info?.(`[page-bridge] 已监听 http://127.0.0.1:${port}`);
	});

	return {
		port,
		store,
		queue,
		stop: () => new Promise((resolve) => server.close(() => resolve(true)))
	};
}
