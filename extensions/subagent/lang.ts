/**
 * 界面语言。**不做 i18n**：不引库、不做资源文件、不做 locale 探测、不做复数/日期规则。
 *
 * 取值只认三种字面量：`zh`（默认）/ `zh-Hant` / `en`。其余任何值（含 `zh-CN` / `zh_TW` /
 * `en-US` / 大小写变体）一律落回 `zh` —— 猜别名属于 locale 探测，口径里已排除。
 * 要加取值就在这里加一行，别在调用点判断。
 *
 * **读在调用点，不在模块级捕获**：模块级 `const LANG = …` 在 import 时冻结，改 env 要重启
 * 进程才生效，而现有 11 个 `PI_SUBAGENT_*` 里只有 `MAX_DEPTH` / `MAX_CHILDREN` 那批
 * 「进程级不变量」才这么读。显示语言是偏好，不是不变量 —— 同 `overflow.ts` 的
 * `overflowLimit()`（那条注释写着「按调用点读，不在模块级捕获」）。
 *
 * 子进程**不额外声明**：`agents.ts` 的 `childEnv` 是 `...base` 全量展开，这个变量本来就会随
 * 子进程继承下去；不写一行进去只是不声称「子进程行为依赖它」—— 它只在父进程的 TUI 里渲染。
 */
export type Lang = "zh" | "zh-Hant" | "en";

export function lang(): Lang {
	const v = (process.env.PI_SUBAGENT_LANG ?? "").trim();
	if (v === "en") return "en";
	if (v === "zh-Hant") return "zh-Hant";
	return "zh";
}

/** `t(简体, 繁體, english)`。顺序固定；简繁同形的词第二参照样写一遍，别留空。 */
export function t(zh: string, zhHant: string, en: string): string {
	const l = lang();
	return l === "en" ? en : l === "zh-Hant" ? zhHant : zh;
}
