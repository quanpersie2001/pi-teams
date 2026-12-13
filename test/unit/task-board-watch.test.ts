import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TaskBoardService } from "../../extension-src/pi-teams/app/task-board-service.js";

const watched = vi.hoisted(() => ({
	event: undefined as ((eventType: string, filename: string | Buffer | null) => void) | undefined,
	close: vi.fn(),
	useActualWatcher: false,
}));
vi.mock("node:fs", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:fs")>();
	return {
		...original,
		watch: vi.fn((path, callback) => {
			watched.event = callback as unknown as typeof watched.event;
			if (watched.useActualWatcher) return original.watch(path, callback);
			return { close: watched.close } as unknown as ReturnType<typeof original.watch>;
		}),
	};
});

let root: string | undefined;
let service: TaskBoardService | undefined;
afterEach(() => {
	service?.dispose();
	service = undefined;
	if (root) rmSync(root, { recursive: true, force: true });
	root = undefined;
	watched.close.mockClear();
	watched.event = undefined;
	watched.useActualWatcher = false;
	vi.useRealTimers();
});

function createBoard(): TaskBoardService {
	root = mkdtempSync(join(tmpdir(), "task-board-watch-"));
	service = new TaskBoardService({ teamDir: root, self: "lead" });
	return service;
}

async function awaitNativeChange(file: string, callbackCount: () => number): Promise<void> {
	const validTask = readFileSync(file, "utf8");
	for (let attempt = 0; attempt < 3; attempt++) {
		const before = callbackCount();
		writeFileSync(file, validTask);
		try {
			await vi.waitFor(() => expect(callbackCount()).toBeGreaterThan(before), { timeout: 250, interval: 10 });
			return;
		} catch (error) {
			if (attempt === 2) throw error;
		}
	}
	throw new Error("Native task-board watcher did not deliver a file change");
}

describe("TaskBoardService filesystem watcher", () => {
	it("keeps authoritative local board events synchronous", () => {
		const board = createBoard();
		const listener = vi.fn();
		board.subscribe(listener);
		board.create({ title: "First local change" });
		board.create({ title: "Second local change" });
		expect(listener).toHaveBeenCalledTimes(2);
	});

	it("filters lock/temp noise, coalesces task JSON changes, and refreshes when filename is absent", async () => {
		vi.useFakeTimers();
		const board = createBoard();
		const first = vi.fn();
		const second = vi.fn();
		const unwatchFirst = board.watch(first);
		const unwatchSecond = board.watch(second);
		const event = watched.event;
		if (!event) throw new Error("Task board watcher did not start");

		event("rename", "board.lock");
		event("rename", "board.lock.mutation");
		event("rename", ".task.tmp");
		event("rename", "board.json");
		await vi.advanceTimersByTimeAsync(25);
		expect(first).not.toHaveBeenCalled();

		event("rename", "task-one.json");
		event("change", "task-two.json");
		event("rename", null);
		await vi.advanceTimersByTimeAsync(9);
		expect(first).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(first).toHaveBeenCalledTimes(1);
		expect(second).toHaveBeenCalledTimes(1);

		unwatchFirst();
		event("rename", null);
		await vi.advanceTimersByTimeAsync(20);
		expect(first).toHaveBeenCalledTimes(1);
		expect(second).toHaveBeenCalledTimes(2);
		unwatchSecond();
		expect(watched.close).toHaveBeenCalledTimes(1);
	});

	it("delivers a later task event separately after the coalescing window", async () => {
		vi.useFakeTimers();
		const board = createBoard();
		const listener = vi.fn();
		board.watch(listener);
		const event = watched.event;
		if (!event) throw new Error("Task board watcher did not start");
		event("change", "same-task.json");
		await vi.advanceTimersByTimeAsync(10);
		expect(listener).toHaveBeenCalledTimes(1);
		event("change", "same-task.json");
		await vi.advanceTimersByTimeAsync(10);
		expect(listener).toHaveBeenCalledTimes(2);
	});

	it.each(["unsubscribe", "dispose"] as const)("cancels pending delivery on final %s", async (action) => {
		vi.useFakeTimers();
		const board = createBoard();
		const listener = vi.fn();
		const unwatch = board.watch(listener);
		const event = watched.event;
		if (!event) throw new Error("Task board watcher did not start");

		event("rename", "queued-task.json");
		if (action === "unsubscribe") unwatch();
		else board.dispose();
		await vi.advanceTimersByTimeAsync(20);
		expect(listener).not.toHaveBeenCalled();
		expect(watched.close).toHaveBeenCalledTimes(1);
	});

	it("observes task JSON changes from a real filesystem watcher", async () => {
		watched.useActualWatcher = true;
		const board = createBoard();
		const task = board.create({ title: "Watched task" });
		const file = join(board.taskDir, `${task.id}.json`);
		const listener = vi.fn();
		board.watch(listener);

		await awaitNativeChange(file, () => listener.mock.calls.length);
		// Native fs.watch may deliver multiple events outside the 10ms coalescing window.
		// The deterministic watcher test above verifies exact within-window coalescing.
		expect(listener).toHaveBeenCalled();
	});
});
