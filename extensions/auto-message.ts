import fs from "node:fs/promises";
import path from "node:path";
import { readConfig } from "./config.ts";
import { git } from "./git.ts";
import type { Ctx, Deps } from "./types.ts";
import { dirOf } from "./util.ts";

const MAX_DIFF_CHARS = 12_000;

const SYSTEM_PROMPT = [
	"You write the Git commit message for the staged changes of a pi configuration repository.",
	"Reply with the commit message only.",
	"Do not use code fences, quotes, or commentary.",
].join("\n");

const DEFAULT_FORMAT = [
	"使用 Conventional Commits 格式：标题为 `type: 简短说明`，不超过 72 个字符。",
	"改动涉及多个配置项时，在标题后空一行写正文，逐条说明具体配置变化。",
].join("\n");

export async function resolveAutoModel(ctx: Ctx, deps?: Deps) {
	const dir = dirOf(deps);
	const config = await readConfig(deps, ctx);
	const registry = ctx.modelRegistry;

	if (config.autoSyncModel) {
		const slash = config.autoSyncModel.indexOf("/");
		if (slash < 1)
			throw new Error(
				`git-sync: autoSyncModel must be "provider/modelId", got "${config.autoSyncModel}"`,
			);
		const provider = config.autoSyncModel.slice(0, slash),
			id = config.autoSyncModel.slice(slash + 1);
		const model = registry.find(provider, id);
		if (!model)
			throw new Error(
				`git-sync: autoSyncModel "${provider}/${id}" was not found in the model catalogue`,
			);
		return model;
	}

	const settings = await readSettingsModel(dir);
	if (settings) {
		const model = registry.find(settings.provider, settings.id);
		if (!model)
			throw new Error(
				`git-sync: default model "${settings.provider}/${settings.id}" from settings.json was not found in the model catalogue`,
			);
		return model;
	}

	if (!ctx.model)
		throw new Error(
			"git-sync: no default model is configured; set defaultProvider and defaultModel in settings.json, or autoSyncModel in git-sync.jsonc",
		);
	return ctx.model;
}

async function readSettings(dir: string) {
	const file = path.join(dir, "settings.json");
	let raw: string;
	try {
		raw = await fs.readFile(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}

	return JSON.parse(raw.replace(/^\uFEFF/, "")) as {
		defaultProvider?: unknown;
		defaultModel?: unknown;
	};
}

async function readSettingsModel(dir: string) {
	const settings = await readSettings(dir);
	if (
		typeof settings.defaultProvider !== "string" ||
		typeof settings.defaultModel !== "string" ||
		settings.defaultProvider.trim() === "" ||
		settings.defaultModel.trim() === ""
	)
		return undefined;

	return {
		provider: settings.defaultProvider.trim(),
		id: settings.defaultModel.trim(),
	};
}

export function normalizeCommitMessage(value: string) {
	let text = value.trim();
	const fenced = text.match(/^```[^\n]*\n([\s\S]*?)\n?```$/);
	if (fenced) text = fenced[1]!.trim();
	if (!text) throw new Error("git-sync: the model returned an empty commit message");
	return text;
}

export async function generateCommitMessage(ctx: Ctx | undefined, deps?: Deps) {
	if (!ctx)
		throw new Error("git-sync: auto-sync needs a pi session to call the model");
	const dir = dirOf(deps);
	const files = (
		await git(["diff", "--cached", "--name-status"], dir)
	).stdout.trim();
	let patch = (await git(["diff", "--cached"], dir)).stdout;
	if (patch.length > MAX_DIFF_CHARS)
		patch = `${patch.slice(0, MAX_DIFF_CHARS)}\n[diff truncated at ${MAX_DIFF_CHARS} characters]`;

	const format = (await readConfig(deps, ctx)).prompt?.trim() || DEFAULT_FORMAT;
	const request = [
		format,
		"Staged files:",
		files,
		"Staged diff:",
		patch,
	].join("\n\n");

	const model = await resolveAutoModel(ctx, deps);
	if (!ctx.modelRegistry.hasConfiguredAuth(model))
		throw new Error(
			`git-sync: no credentials for ${model.provider}/${model.id}; configure the provider or set autoSyncModel`,
		);

	// 生成提交信息不需要思考，省略 reasoning 即 pi 的 off
	const stream = ctx.modelRegistry.streamSimple(model, {
		systemPrompt: SYSTEM_PROMPT,
		messages: [{ role: "user", content: request, timestamp: Date.now() }],
	});
	const response = await stream.result();
	if (response.stopReason === "error")
		throw new Error(
			`git-sync: commit message request failed: ${response.errorMessage ?? "unknown error"}`,
		);

	const text = response.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("");
	return normalizeCommitMessage(text);
}
