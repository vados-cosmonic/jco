import { suite, test, assert } from "vitest";

const symbolDispose = Symbol.dispose || Symbol.for("dispose");

/**
 * Run `body` and return the reasons of its tracked promises that were reported as unhandled.
 *
 * `unhandledRejection` is process-wide and these tests run concurrently, so only promises
 * passed to `track` count. Tracking a promise does not mark it as handled.
 */
async function collectUnhandledRejections(
    body: (track: <T extends Promise<unknown>>(promise: T) => T) => Promise<void>,
): Promise<unknown[]> {
    const tracked = new Set<Promise<unknown>>();
    const rejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown, promise: Promise<unknown>) => {
        if (tracked.has(promise)) {
            rejections.push(reason);
        }
    };
    process.on("unhandledRejection", onUnhandledRejection);
    try {
        await body((promise) => {
            tracked.add(promise);
            return promise;
        });
        // Node dispatches unhandledRejection after the current microtask queue drains.
        await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
        process.off("unhandledRejection", onUnhandledRejection);
    }
    return rejections;
}

suite("Browser I/O", () => {
    test.concurrent("pollList throws on empty list", async () => {
        const { poll } = await import("../../src/browser/io.js");
        assert.throws(() => poll.poll([]), /empty/);
    });

    test.concurrent("pollList throws on list exceeding u32 range", async () => {
        const { poll } = await import("../../src/browser/io.js");
        const fakeList = { length: 0x100000000 } as any;
        assert.throws(() => poll.poll(fakeList), /u32/);
    });

    test.concurrent("pollables can be reused across readiness generations", async () => {
        const { pollableCreate } = await import("../../src/browser/io.js");
        let ready = false;
        let waits = 0;
        let resolve!: () => void;
        const pollable = pollableCreate({
            ready: () => ready,
            wait: () => {
                waits++;
                return new Promise<void>((r) => (resolve = r));
            },
        });

        const first = pollable.block();
        const simultaneous = pollable.block();
        assert.strictEqual(waits, 1);
        ready = true;
        resolve();
        await Promise.all([first, simultaneous]);
        assert.strictEqual(pollable.ready(), true);

        ready = false;
        const second = pollable.block();
        assert.strictEqual(waits, 2);
        ready = true;
        resolve();
        await second;
    });

    test.concurrent("poll reuses pollables and returns ready indices in input order", async () => {
        const { poll, pollableCreate } = await import("../../src/browser/io.js");
        let firstReady = false;
        let secondReady = true;
        let resolveFirst!: () => void;
        let resolveSecond!: () => void;
        const first = pollableCreate({
            ready: () => firstReady,
            wait: () => new Promise<void>((resolve) => (resolveFirst = resolve)),
        });
        const second = pollableCreate({
            ready: () => secondReady,
            wait: () => new Promise<void>((resolve) => (resolveSecond = resolve)),
        });

        assert.deepStrictEqual(await poll.poll([first, second, first]), new Uint32Array([1]));
        secondReady = false;
        const next = poll.poll([first, second, first]);
        firstReady = true;
        resolveFirst();
        assert.deepStrictEqual(await next, new Uint32Array([0, 2]));

        firstReady = false;
        const final = poll.poll([first, second]);
        secondReady = true;
        resolveSecond();
        assert.deepStrictEqual(await final, new Uint32Array([1]));
    });

    test.concurrent("browser streams validate u64 lengths and write permits", async () => {
        const { inputStreamCreate, outputStreamCreate } = await import("../../src/browser/io.js");
        const input = inputStreamCreate({ blockingRead: () => new Uint8Array() });
        assert.throws(() => input.read(-1n), /valid u64/);
        assert.throws(() => input.read(BigInt(Number.MAX_SAFE_INTEGER) + 1n), /safe integer/);

        const output = outputStreamCreate({
            checkWrite: () => 2n,
            write() {},
        });
        assert.strictEqual(output.checkWrite(), 2n);
        assert.throws(() => output.write(new Uint8Array(3)), /exceeds the permit/);
        assert.throws(() => output.writeZeroes(3n), /exceeds the permit/);
        assert.throws(() => output.blockingWriteZeroesAndFlush(4097n), /at most 4096/);
    });

    test.concurrent("browser blocking stream fallbacks flush and accept external pollables", async () => {
        const { inputStreamCreate, outputStreamCreate } = await import("../../src/browser/io.js");
        const events: string[] = [];
        const output = outputStreamCreate({
            write: () => events.push("write"),
            flush: () => events.push("flush"),
        });
        output.blockingWriteAndFlush(new Uint8Array([1]));
        output.blockingFlush();
        assert.deepStrictEqual(events, ["write", "flush", "flush"]);

        const externalPollable = { ready: () => true, block() {} };
        const input = inputStreamCreate({
            blockingRead: () => new Uint8Array(),
            subscribe: () => externalPollable as any,
        });
        assert.strictEqual(input.subscribe(), externalPollable);
        (input as any)[symbolDispose]();
    });

    test.concurrent("dropping browser streams disposes handlers exactly once", async () => {
        const { outputStreamCreate } = await import("../../src/browser/io.js");
        let drops = 0;
        const output = outputStreamCreate({ write() {}, drop: () => drops++ });
        (output as any)[symbolDispose]();
        (output as any)[symbolDispose]();
        assert.strictEqual(drops, 1);
        try {
            output.checkWrite();
            assert.fail("closed output stream should reject checkWrite");
        } catch (error) {
            assert.deepStrictEqual(error, { tag: "closed" });
        }
    });

    test.concurrent("dropping resources wakes blocked child pollables", async () => {
        const { inputStreamCreate, poll, pollableCreate } = await import("../../src/browser/io.js");
        const input = inputStreamCreate({
            blockingRead: () => new Uint8Array(),
            subscribe: () =>
                // The source intentionally never becomes ready on its own.
                pollableCreate({
                    ready: () => false,
                    wait: () => new Promise<void>(() => {}),
                }),
        });
        const child = input.subscribe();
        const blocked = Promise.resolve(child.block());
        const polled = Promise.resolve(poll.poll([child]));
        (input as any)[symbolDispose]();
        await blocked;
        await polled;

        let error: Error | undefined;
        try {
            child.ready();
        } catch (err) {
            error = err as Error;
        }
        assert.match(error?.message ?? "", /parent resource has been disposed/);
    });

    test.concurrent("disposal resolves (not rejects) the in-flight wait after repeated block() cycles", async () => {
        const { pollableCreate } = await import("../../src/browser/io.js");
        let ready = false;
        let resolveWait!: () => void;
        const pollable = pollableCreate({
            ready: () => ready,
            wait: () => new Promise<void>((resolve) => (resolveWait = resolve)),
        });

        for (let i = 0; i < 3; i++) {
            ready = false;
            const wait = pollable.block();
            ready = true;
            resolveWait();
            await wait;
        }

        ready = false;
        const pending = pollable.block();
        (pollable as any)[symbolDispose]();
        await pending;

        let error: Error | undefined;
        try {
            pollable.ready();
        } catch (err) {
            error = err as Error;
        }
        assert.match(error?.message ?? "", /pollable has been disposed/);
    });

    test.concurrent("poll() does not throw when a sibling pollable is disposed before the deferred ready re-check", async () => {
        const { poll, pollableCreate } = await import("../../src/browser/io.js");
        // A ready pollable takes the setTimeout-deferred re-check path.
        const ready = pollableCreate({ ready: () => true, wait: () => Promise.resolve() });
        const sibling = pollableCreate({
            ready: () => false,
            wait: () => new Promise<void>(() => {}),
        });

        const result = Promise.resolve(poll.poll([ready, sibling]));
        (sibling as any)[symbolDispose]();
        const indices = await result;
        assert.deepStrictEqual(Array.from(indices), [0]);
    });

    test.concurrent("a sustained burst of concurrent waiters does not flood unhandled rejections on disposal", async () => {
        const { pollableCreate } = await import("../../src/browser/io.js");
        const rejections = await collectUnhandledRejections(async (track) => {
            const waiters = Array.from({ length: 20 }, () => {
                let ready = false;
                let resolveWait: (() => void) | undefined;
                const pollable = pollableCreate({
                    ready: () => ready,
                    wait: () =>
                        new Promise<void>((resolve) => {
                            resolveWait = resolve;
                        }),
                });
                return {
                    pollable,
                    getResolve: () => resolveWait,
                    setReady: (v: boolean) => (ready = v),
                };
            });

            for (let cycle = 0; cycle < 50; cycle++) {
                await Promise.all(
                    waiters.map(async (w) => {
                        w.setReady(false);
                        const wait = w.pollable.block();
                        w.setReady(true);
                        w.getResolve()?.();
                        await wait;
                    }),
                );
            }

            const pending = waiters.map((w) => {
                w.setReady(false);
                return track(w.pollable.block() as unknown as Promise<void>);
            });
            for (const w of waiters) {
                (w.pollable as any)[symbolDispose]();
            }
            await Promise.all(pending);
        });
        assert.deepStrictEqual(rejections, []);
    });

    test.concurrent("disposing a pollable whose block() promise nobody awaits reports no unhandled rejection", async () => {
        const { pollableCreate } = await import("../../src/browser/io.js");
        const rejections = await collectUnhandledRejections(async (track) => {
            const pollable = pollableCreate({
                ready: () => false,
                wait: () => new Promise<void>(() => {}),
            });
            track(pollable.block() as unknown as Promise<void>);
            (pollable as any)[symbolDispose]();
        });
        assert.deepStrictEqual(rejections, []);
    });

    test.concurrent("disposing the losing pollables of a poll() race reports no unhandled rejection", async () => {
        const { poll, pollableCreate } = await import("../../src/browser/io.js");
        const rejections = await collectUnhandledRejections(async (track) => {
            let resolveWinner!: () => void;
            let winnerReady = false;
            const winner = pollableCreate({
                ready: () => winnerReady,
                wait: () => new Promise<void>((resolve) => (resolveWinner = resolve)),
            });
            const losers = Array.from({ length: 5 }, () =>
                pollableCreate({ ready: () => false, wait: () => new Promise<void>(() => {}) }),
            );
            const result = Promise.resolve(poll.poll([winner, ...losers]));
            // block() returns the in-flight wait that poll() is racing.
            for (const loser of losers) {
                track(loser.block() as unknown as Promise<void>);
            }
            winnerReady = true;
            resolveWinner();
            assert.deepStrictEqual(Array.from(await result), [0]);
            for (const loser of losers) {
                (loser as any)[symbolDispose]();
            }
        });
        assert.deepStrictEqual(rejections, []);
    });

    test.concurrent("poll() resolves with no ready indices when every pollable is disposed mid-wait", async () => {
        const { poll, pollableCreate } = await import("../../src/browser/io.js");
        const pollables = Array.from({ length: 3 }, () =>
            pollableCreate({ ready: () => false, wait: () => new Promise<void>(() => {}) }),
        );
        const result = Promise.resolve(poll.poll(pollables));
        for (const pollable of pollables) {
            (pollable as any)[symbolDispose]();
        }
        assert.deepStrictEqual(Array.from(await result), []);
        for (const pollable of pollables) {
            assert.throws(() => pollable.block(), /pollable has been disposed/);
        }
    });

    test.concurrent("a rejection from the source wait still rejects block()", async () => {
        const { pollableCreate } = await import("../../src/browser/io.js");
        const pollable = pollableCreate({
            ready: () => false,
            wait: () => Promise.reject(new Error("source failed")),
        });
        const error = await Promise.resolve(pollable.block()).then(
            () => undefined,
            (reason) => reason,
        );
        assert.match(error?.message, /source failed/);
    });
});
