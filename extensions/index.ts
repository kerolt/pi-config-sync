import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { generateCommitMessage } from "./auto-message.ts";
import { runInit, runLink, showStatus } from "./commands.ts";
import { commitLocalChanges, prepareCommit } from "./commit.ts";
import { bestEffortPush } from "./push.ts";
import {
	shouldAutoSync,
	shouldSyncOnShutdown,
	withLock,
	writeState,
} from "./state.ts";
import { runSync } from "./sync.ts";
import { message, notify } from "./util.ts";

export * from "./auto-message.ts";
export * from "./commands.ts";
export * from "./commit.ts";
export * from "./config.ts";
export * from "./constants.ts";
export * from "./deny.ts";
export * from "./filter.ts";
export * from "./git.ts";
export * from "./ignore.ts";
export * from "./protect.ts";
export * from "./push.ts";
export * from "./repo.ts";
export * from "./state.ts";
export * from "./sync.ts";
export * from "./types.ts";
export * from "./util.ts";

function parseCommitMessage(arg: string) {
	const value = arg.trim();
	if (value.length < 2 || !value.startsWith('"') || !value.endsWith('"'))
		throw new Error(
			'commit message must be wrapped in double quotes, for example "this is a test message"',
		);
	return value.slice(1, -1).trim();
}

export default function gitSync(pi: ExtensionAPI) {
	pi.registerCommand("gitsync", {
		description:
			"Securely sync pi config (init, link, status, sync, auto-sync, push, pull)",
		getArgumentCompletions: (prefix) => {
			const entries = [
				"init",
				"link",
				"status",
				"sync",
				"auto-sync",
				"push",
				"pull",
			]
				.map((value) => ({ value, label: value }))
				.filter((x) => x.value.startsWith(prefix.trim()));
			return entries.length ? entries : null;
		},
		handler: async (args, ctx) => {
			const [command = "status", ...rest] = args.trim().split(/\s+/);
			const arg = rest.join(" ");
			try {
				await withLock(ctx, async () => {
					if (command === "init") return runInit(arg, ctx);
					if (command === "link") return runLink(arg, ctx);
					if (command === "status") return showStatus(ctx);
					if (command === "auto-sync") {
						if (rest.length)
							throw new Error("/gitsync auto-sync takes no arguments");
						return runSync(ctx, {
							auto: false,
							push: true,
							message: () => generateCommitMessage(ctx),
						});
					}
					if (command === "sync" || command === "push") {
						if (!rest.length)
							throw new Error(
								`/gitsync ${command} requires a commit message wrapped in double quotes; pass "" to use the automatic subject.`,
							);
						return runSync(ctx, {
							auto: false,
							push: true,
							skipPull: command === "push",
							message: parseCommitMessage(arg),
						});
					}
					if (command === "pull")
						return runSync(ctx, {
							auto: false,
							push: false,
							skipCommit: true,
							message: "",
						});
					throw new Error(
						"Unknown command. Usage: /gitsync [init|link|status|sync|auto-sync|push|pull] <double-quoted message for sync and push>",
					);
				});
			} catch (error) {
				notify(ctx, `git-sync: ${message(error)}`, "error");
			}
		},
	});
	pi.on("session_start", async (_event, ctx) => {
		if (await shouldAutoSync())
			try {
				await withLock(ctx, async () => {
					await writeState({ lastAutoSyncAt: new Date().toISOString() });
					await runSync(ctx, { auto: true, push: true, message: "" });
				});
			} catch (error) {
				notify(ctx, `git-sync skipped: ${message(error)}`, "warning");
			}
	});
	pi.on("session_shutdown", async (event, ctx) => {
		const reason =
			typeof event === "object" && event
				? (event as { reason?: string }).reason
				: undefined;
		if (reason === "reload" || !(await shouldSyncOnShutdown())) return;
		try {
			await withLock(ctx, async () => {
				await prepareCommit(undefined, ctx);
				await commitLocalChanges(undefined, "", ctx);
				await bestEffortPush();
			});
		} catch { }
	});
}
