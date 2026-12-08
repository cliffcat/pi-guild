/**
 * 刀 2：parallel 默认后台的判据。
 *
 * 独立成纯函数是为了让「治得彻底（>1）」这个决定有测试钉住，
 * 且 `pi -p` / 桥（无 UI、无回推通道）不会被误后台化。
 */
export interface ModeParams {
	tasks?: readonly unknown[];
	chain?: readonly unknown[];
	agent?: string;
	task?: string;
	taskFile?: string;
	background?: boolean;
}

export function effectiveBackground(params: ModeParams, hasUI: boolean): boolean {
	// 显式值优先（true / false 都尊重）
	if (params.background !== undefined) return params.background;
	// chain 不支持后台
	if (params.chain && params.chain.length > 0) return false;
	// 无 UI（pi -p、桥）：execute 返回后运行时即销毁 / 没有回推通道，必须同步。
	if (!hasUI) return false;
	// 档 A：所有多成员 parallel 都后台（治得彻底）。单成员保持前台，抢占仍可用。
	return (params.tasks?.length ?? 0) > 1;
}
