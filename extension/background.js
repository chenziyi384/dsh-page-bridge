// DSH Page Bridge —— 后台脚本（MV3 service worker）
//
// 两个必须放在这里的原因：
//  1. 网页上下文（含 content script）fetch 127.0.0.1 会被「本地网络访问」策略拦成
//     TypeError，扩展自身有 host_permissions 才不受限；
//  2. 指令要能发进 iframe：用 webNavigation 列出所有 frame，逐个 sendMessage，
//     谁先真执行了就采用谁的结果（校园/后台系统常把内容放在跨域 iframe 里）。

const BASE = "http://127.0.0.1:8765";
const CMD_WAIT = 25000;
const FRAME_TIMEOUT = 3000;

let polling = false;
let lastTabId = null;

async function postJson(path, body) {
	const res = await fetch(`${BASE}${path}`, {
		method: "POST",
		headers: { "Content-Type": "text/plain;charset=UTF-8" },
		body: JSON.stringify(body)
	});
	return res;
}

async function activeTabId() {
	try {
		const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
		return tab?.id ?? null;
	} catch {
		return null;
	}
}

function sendToFrame(tabId, frameId, message) {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve({ handled: false, timeout: true }), FRAME_TIMEOUT);
		try {
			chrome.tabs.sendMessage(tabId, message, { frameId }, (reply) => {
				clearTimeout(timer);
				void chrome.runtime.lastError;
				resolve(reply ?? { handled: false });
			});
		} catch {
			clearTimeout(timer);
			resolve({ handled: false });
		}
	});
}

/** 把指令发给这一页的所有 frame，取第一个真的执行了的结果。 */
async function dispatchCommand(tabId, id, cmd) {
	let frames = [{ frameId: 0 }];
	try {
		const all = await chrome.webNavigation.getAllFrames({ tabId });
		if (Array.isArray(all) && all.length > 0) frames = all;
	} catch {
		/* 没权限或页面特殊，退回只发顶层 */
	}

	for (const frame of frames) {
		const reply = await sendToFrame(tabId, frame.frameId, { type: "cmd", id, cmd });
		if (reply && reply.handled) return reply;
	}
	return { handled: false, result: "所有 frame 都没找到目标元素" };
}

async function pollLoop() {
	if (polling) return;
	polling = true;
	while (polling) {
		try {
			const res = await fetch(`${BASE}/cmd?wait=${CMD_WAIT}`, { cache: "no-store" });
			const data = await res.json();
			if (data?.id) {
				const tabId = lastTabId ?? (await activeTabId());
				let ok = false;
				let result = "没有可用的标签页";
				if (tabId) {
					const reply = await dispatchCommand(tabId, data.id, data.cmd ?? {});
					ok = Boolean(reply?.handled && reply.ok !== false);
					result = reply?.result ?? "没有响应";
				}
				await postJson("/cmd/result", { id: data.id, ok, result }).catch(() => {});
			}
		} catch {
			await new Promise((r) => setTimeout(r, 2000));
		}
	}
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	if (!message || typeof message !== "object") return false;

	if (message.type === "push") {
		if (sender.tab?.id) lastTabId = sender.tab.id;
		postJson("/page", { ...message.payload, frame: sender.frameId ? `frame${sender.frameId}` : "top" })
			.then((res) => sendResponse({ ok: res.ok, status: res.status }))
			.catch((error) => sendResponse({ ok: false, error: String(error?.message ?? error) }));
		return true;
	}

	if (message.type === "result") {
		postJson("/cmd/result", message.payload).catch(() => {});
		return false;
	}

	if (message.type === "hello") {
		if (sender.tab?.id) lastTabId = sender.tab.id;
		startPolling();
		return false;
	}

	return false;
});

function startPolling() {
	if (polling) return;
	void pollLoop();
}

chrome.runtime.onStartup?.addListener(startPolling);
chrome.runtime.onInstalled?.addListener(startPolling);
startPolling();
