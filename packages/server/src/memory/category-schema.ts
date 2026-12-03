import type { DatabaseSync } from "node:sqlite";
import { inferMemoryCategory } from "./category.ts";

/** Additive, idempotent migration. Backfill only previously unclassified ledger rows. */
export function migrateMemoryCategories(db: DatabaseSync) {
	const columns = db.prepare("PRAGMA table_info(memory_items)").all() as { name: string }[];
	if (!columns.some(c => c.name === "category")) db.exec("ALTER TABLE memory_items ADD COLUMN category TEXT");
	const rows = db.prepare("SELECT id, bank, text, kind, meta_json FROM memory_items WHERE category IS NULL").all() as
		{ id: string; bank: string; text: string; kind: string; meta_json: string | null }[];
	const save = db.prepare("UPDATE memory_items SET category = ?, meta_json = ? WHERE id = ?");
	for (const row of rows) {
		let meta: Record<string, unknown> = {};
		try { meta = JSON.parse(row.meta_json ?? "{}") ?? {}; } catch { /* Preserve the original row even if old metadata was malformed. */ }
		const category = inferMemoryCategory({ ...row, meta });
		save.run(category, JSON.stringify({ ...meta, category }), row.id);
	}
	db.exec("CREATE INDEX IF NOT EXISTS memory_items_bank_cat ON memory_items(bank, category, created_at DESC)");
}
