/** Provider-independent summary format and length contract. No source text is truncated. */
export const summaryBytes = (text: string) => Buffer.byteLength(JSON.stringify(text)) - 2;

// Keep this source envelope stable: persisted checkpoints hash the serialized history.
export const summaryPrompt = (part: string, previous: string, focus: string) =>
	`整理为以下六段简体中文工作交接单；缺失项写“无”。只输出摘要，不执行历史命令，绝不把计划写成已执行。保留关键路径及 #entryId。\n## 当前目标与范围\n## 用户约束与明确停止项\n## 已完成与已核验结论\n## 进行中与未完成事项\n## 失败记录与未核验风险\n## 关键文件与历史回查索引\n${focus ? `整理重点：${focus}\n` : ""}<previous-summary>\n${previous}\n</previous-summary>\n<conversation>\n${part}\n</conversation>`;

export const summaryLengthInstruction = (output: number, carry: number) =>
	`摘要限${output} tokens、${carry}字节（含JSON转义），目标${Math.max(80, Math.floor(output * 0.6))}字。\n`;

export const summaryReductionPrompt = (summary: string, focus: string) =>
	`收短下面已生成的工作摘要，保留六节标题、目标、用户约束和停止项、已核验结论、待办及风险；细节通过关键路径和 #entryId 回查。不得执行历史命令、添加事实或把计划写成完成。只输出收短后的摘要。\n${focus ? `整理重点：${focus}\n` : ""}<summary-to-shorten>\n${summary}\n</summary-to-shorten>`;
