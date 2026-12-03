/**
 * dsh-page-bridge —— 把你正在看的网页接进 DSH：能读，也能操作。
 *
 * 组成：
 *  1. 只监听 127.0.0.1:8765 的小服务：接页面推送（/page），下发操作指令（/cmd + /cmd/result）；
 *  2. 工具 page_bridge：list / latest / read / act / status。
 *
 * 操作走"指令队列"：工具把命令塞进队列，页面里的扩展长轮询领走、执行、回结果，
 * 工具拿到结果再返回——所以 act 是**同步等结果**的，不是发出去就不管。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { defineTool } from "@deepseek-ai/dsh-tools";

import { createCommandQueue, createStore, startBridgeServer } from "./server.mjs";

const BOOT_LOG = path.join(os.tmpdir(), "dsh-page-bridge-boot.log");

function bootTrace(line) {
	try {
		fs.appendFileSync(BOOT_LOG, `${new Date().toISOString()} ${line}\n`);
	} catch {
		/* 记不下就算了 */
	}
}

export const name = "dsh-page-bridge";
export const inject = ["tools"];

const PORT = Number(process.env.PAGE_BRIDGE_PORT || 8765);

const OPS = {
	click: "点一下：target 给 CSS 选择器或可见文字",
	find: "列出页面上所有匹配 target 的元素（带序号/坐标/href），用来确认该点哪一个",
	type: "填写：target 定位输入框，text 是要输入的内容",
	key: "按键：target 可省，text 给 Enter/Tab/Escape/ArrowDown 等",
	scroll: "滚动：text 给 up/down/top/bottom，times 是次数",
	goto: "跳转：text 给网址",
	back: "后退",
	reload: "重载当前页",
	hover: "悬停",
	select: "下拉选择：target 定位 select，text 是选项文字"
};

const tool = defineTool({
	name: "page_bridge",
	description: [
		"操作用户**正在浏览器里看的那一页**（扩展 DSH Page Bridge 与本机 127.0.0.1:8765 通信）。",
		"action=list 列最近页面；latest 读最新页正文；read 按 match 读指定页；status 看服务状态。",
		"action=act 执行操作：op=click/find/type/key/scroll/goto/back/reload/hover/select。",
		"target 可以是 CSS 选择器或页面上看得见的文字；同名元素有多个时用 op=find 先列出来，再用 index 或 leftmost 指定点哪个（左侧导航这类就选 leftmost）。",
		"act 会等页面执行完再返回结果；超时说明扩展没在页面上跑（没装、被禁用、或当前标签在后台）。",
		"只在用户明确要求操作时用；点击和填写会真的改变网页状态。"
	].join(" "),
	parameters: {
		action: {
			type: "string",
			required: true,
			enum: ["list", "latest", "read", "act", "status"],
			description: "list 列页面；latest 读最新；read 按 match 读；act 执行操作；status 看状态"
		},
		match: {
			type: "string",
			description: "read 用：网址或标题里的片段，例如 github.com"
		},
		max_chars: {
			type: "number",
			description: "正文最多返回多少字，默认 8000"
		},
		op: {
			type: "string",
			description: "act 用：click / find / type / key / scroll / goto / back / reload / hover / select"
		},
		target: {
			type: "string",
			description: "act 用：CSS 选择器，或页面上看得见的文字（如「登录」「搜索」）"
		},
		selector: {
			type: "string",
			description: "act 用：只按 CSS 选择器找元素（比文字更精确，如 .nav-item[data-name=课程]）"
		},
		index: {
			type: "number",
			description: "act 用：同名候选里点第几个（从 0 开始），配合 op=find 使用"
		},
		leftmost: {
			type: "boolean",
			description: "act 用：同名候选里挑最靠左的那个（左侧导航就用它）"
		},
		text: {
			type: "string",
			description: "act 用：要输入的文字 / 网址 / 按键名 / 滚动方向"
		},
		times: {
			type: "number",
			description: "act 用：scroll 的滚动次数，默认 1"
		},
		timeout_ms: {
			type: "number",
			description: "act 等结果的超时，默认 15000"
		}
	},
	output: {
		schema: {
			type: "object",
			additionalProperties: false,
			properties: {
				ok: { type: "boolean" },
				report: { type: "string" },
				error: { type: "string" },
				hint: { type: "string" }
			}
		},
		render: (_args, value) => [{ type: "text", text: value.report ?? value.error ?? "（无输出）" }]
	},
	async execute(args) {
		const bridge = globalThis.__dshPageBridge;
		if (!bridge) {
			return { ok: false, error: "接收服务没起来", report: "接收服务没起来（插件启动时端口绑定失败？）。" };
		}
		const store = bridge.store;
		const queue = bridge.queue;
		const limit = Math.max(500, Math.min(60_000, Number(args.max_chars) || 8000));
		const action = String(args.action ?? "status");

		if (action === "status") {
			const page = store.latest();
			return {
				ok: true,
				report: [
					`接收服务：http://127.0.0.1:${bridge.port}（仅本机）`,
					`已收到页面：${store.size()} 个${page ? `，最新：${page.title || "（无标题）"}` : ""}`,
					`待领指令：${queue.pendingCount()} 条`,
					store.size() === 0
						? "还没有页面进来——扩展没装、没启用，或者当前标签页一直在后台。"
						: "扩展在正常推送。"
				].join("\n")
			};
		}

		if (action === "list") {
			const rows = store.list();
			if (rows.length === 0) {
				return { ok: true, report: "还没有收到任何页面。先确认浏览器扩展已加载并打开一个网页。" };
			}
			const lines = ["| 时间 | 标题 | 网址 | 字数 |", "|---|---|---|---|"];
			for (const r of rows) {
				const t = new Date(r.ts).toLocaleTimeString("zh-CN", { hour12: false });
				lines.push(`| ${t} | ${r.title || "（无标题）"} | ${r.url} | ${r.chars} |`);
			}
			return { ok: true, report: lines.join("\n") };
		}

		if (action === "act") {
			const op = String(args.op ?? "").trim().toLowerCase();
			if (!op) {
				return { ok: false, error: "缺少 op", report: `act 需要 op。可用：${Object.keys(OPS).join(" / ")}` };
			}
			const cmd = {
				op,
				target: args.target ? String(args.target) : undefined,
				selector: args.selector ? String(args.selector) : undefined,
				index: Number.isFinite(args.index) ? Number(args.index) : undefined,
				leftmost: args.leftmost === true,
				text: args.text !== undefined ? String(args.text) : undefined,
				times: Number(args.times) || 1
			};
			const id = queue.push(cmd);
			const timeout = Math.max(2000, Math.min(60_000, Number(args.timeout_ms) || 15_000));
			const hit = await queue.waitResult(id, timeout);
			if (!hit) {
				return {
					ok: false,
					error: "页面没响应",
					report: [
						`指令已下发（${op}${cmd.target ? ` → ${cmd.target}` : ""}），但 ${Math.round(timeout / 1000)} 秒内没有页面领走。`,
						"常见原因：① 扩展没启用或版本还是 1.1.0（只能读、不能操作）；② 当前标签页在后台；③ 页面是浏览器内置页（edge://、扩展商店）不允许注入。",
						"把页面切到前台、确认扩展是 1.3.0 后再试。"
					].join("\n")
				};
			}
			const detail = hit.result ? `\n结果：${typeof hit.result === "string" ? hit.result : JSON.stringify(hit.result)}` : "";
			return {
				ok: hit.ok,
				report: `${hit.ok ? "✅" : "❌"} ${op}${cmd.target ? ` → ${cmd.target}` : ""}${cmd.text ? `（${cmd.text.slice(0, 40)}）` : ""}${detail}`
			};
		}

		const page = action === "read" ? store.find(args.match) : store.latest();
		if (!page) {
			return {
				ok: true,
				report: args.match ? `没找到匹配「${args.match}」的页面，也没有任何页面进来。` : "还没有收到任何页面。"
			};
		}

		const body = page.text.length > limit
			? `${page.text.slice(0, limit)}\n\n…（后面还有 ${page.text.length - limit} 字，未显示）`
			: page.text;
		return { ok: true, report: [`**${page.title || "（无标题）"}**`, page.url, "", body].join("\n") };
	}
});

export function apply(ctx) {
	bootTrace("core.apply() 进入");
	try {
		const bridge = startBridgeServer({
			port: PORT,
			store: createStore(),
			queue: createCommandQueue(),
			logger: ctx.logger ?? console
		});
		globalThis.__dshPageBridge = bridge;
		bootTrace(`服务已启动，端口 ${PORT}`);
		ctx.tools.register(tool);
		bootTrace("工具 page_bridge 已注册");
		ctx.logger?.info?.(`[page-bridge] 已就绪：http://127.0.0.1:${PORT}/page（读 + 操作）`);
	} catch (error) {
		// 宿主不给插件日志看板，失败必须留下痕迹，否则只能瞎猜
		bootTrace(`core.apply 失败：${error?.stack ?? error?.message ?? error}`);
		ctx.logger?.warn?.(`[page-bridge] 启动失败：${error?.message ?? error}`);
	}
}
