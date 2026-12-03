/**
 * 薄壳入口：动态 import，带时间戳绕过宿主模块缓存。
 *
 * 三条实测结论：
 *  1. 入口不要写多文件静态 import，否则宿主判 failed to import；
 *  2. **name 和 inject 必须在这里导出**——宿主只认入口的导出，core.mjs 里再写
 *     一份也没用（踩过：ctx.tools 直接抛 "cannot get property tools without inject"）；
 *  3. 启动过程写进 %TEMP%\dsh-page-bridge-boot.log，宿主不给插件日志看板，
 *     出问题时靠它自证"到底加载了没有"。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const name = "dsh-page-bridge";

export const inject = ["tools"];

const LOG = path.join(os.tmpdir(), "dsh-page-bridge-boot.log");

function trace(line) {
	try {
		fs.appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);
	} catch {
		/* 记不下就算了 */
	}
}

export async function apply(ctx) {
	trace("apply() 被调用");
	try {
		const mod = await import(`./core.mjs?v=${Date.now()}`);
		trace("core.mjs 加载成功");
		await mod.apply(ctx);
		trace("core.apply() 执行完毕");
	} catch (error) {
		trace(`失败：${error?.stack ?? error?.message ?? error}`);
		throw error;
	}
}
