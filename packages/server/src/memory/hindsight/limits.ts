/** Hindsight 官方的重排候选与反思轮次上限（分级：注入用 low，主动召回用 mid）。 */
export const LOCAL_RERANK_ENV = {
	HINDSIGHT_API_RERANKER_MAX_CANDIDATES_LOW: "15",
	HINDSIGHT_API_RERANKER_MAX_CANDIDATES_MID: "30",
	// 本地交叉编码器约 0.1 秒/条：默认最多精排 30 条，避免大库一次召回十几秒
	HINDSIGHT_API_RERANKER_MAX_CANDIDATES: "30",
} as const;
/** 上游默认 10 轮反思极易撞 120 秒超时 */
export const REFLECT_ENV = { HINDSIGHT_API_REFLECT_MAX_ITERATIONS: "5" } as const;
export const LOCAL_RERANK_MAX_CANDIDATES = 30;
