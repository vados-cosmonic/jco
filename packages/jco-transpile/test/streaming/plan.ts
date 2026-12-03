import { describe, expect, test } from 'vitest';

import { loadComponent, type StreamingComponent } from '../../src/streaming/index.js';
import { jsName } from '../../src/streaming/plan.js';
import { parse } from '../../src/wasm-tools.js';

const RUNTIME = new URL('../../../jco-cm-runtime/dist/', import.meta.url).href;

// Two linked core modules, a start function and a trapping export: within plan version 1
const COUNTER = `(component
    (core module $state
        (global $count (mut i32) (i32.const 0))
        (func (export "increment") (result i32)
            (global.set $count (i32.add (global.get $count) (i32.const 1)))
            (global.get $count)))
    (core instance $state (instantiate $state))
    (core module $client
        (import "state" "increment" (func $increment (result i32)))
        (func $start (drop (call $increment)))
        (start $start)
        (func (export "read") (result i32) (call $increment))
        (func (export "fail") (result i32) unreachable))
    (core instance $client (instantiate $client (with "state" (instance $state))))
    (func (export "next-value") (result s32) (canon lift (core func $client "read")))
    (func (export "fail") (result s32) (canon lift (core func $client "fail"))))`;

// A host import puts this outside plan version 1
const WITH_IMPORT = `(component
    (import "host" (func $host (result s32)))
    (core func $lower (canon lower (func $host)))
    (core module $m
        (import "" "host" (func $host (result i32)))
        (func (export "run") (result i32) (i32.add (call $host) (i32.const 1))))
    (core instance $i (instantiate $m (with "" (instance (export "host" (func $lower))))))
    (func (export "run") (result s32) (canon lift (core func $i "run"))))`;

/** Yield `bytes` in chunks of `size` bytes, each on a later tick. */
async function* chunked(bytes: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
    for (let offset = 0; offset < bytes.length; offset += size) {
        await Promise.resolve();
        yield bytes.slice(offset, offset + size);
    }
}

/** A cache that fails the test if bindings are generated or looked up. */
const untouchedCache = {
    get: () => expect.unreachable('a binding plan does not look up bindings'),
    set: () => expect.unreachable('a binding plan does not generate bindings'),
};

/** Exercise the counter as generated bindings would behave. */
async function checkCounter(component: StreamingComponent) {
    const [first, second] = await Promise.all([component.instantiate(), component.instantiate()]);
    const firstNext = first.nextValue as () => number;
    const secondNext = second.nextValue as () => number;
    // The start function has already counted once
    expect(firstNext()).toBe(2);
    expect(firstNext()).toBe(3);
    expect(secondNext()).toBe(2);
    // A trap ends that instance only
    expect(first.fail as () => number).toThrow(WebAssembly.RuntimeError);
    expect(firstNext).toThrow(WebAssembly.RuntimeError);
    expect(secondNext()).toBe(3);
}

describe('streaming: binding plans', () => {
    test('a component within plan version 1 runs from its plan, as with generated bindings', async () => {
        const bytes = await parse(COUNTER);

        const planned = await loadComponent(new Response(bytes), {
            runtime: RUNTIME,
            bindingPlan: true,
            cache: untouchedCache,
        });
        expect(planned.bindingPlan).toBe(true);
        expect(planned.imports).toEqual([]);
        expect(planned.exports).toEqual([
            ['next-value', 'function'],
            ['fail', 'function'],
        ]);
        await checkCounter(planned);

        const generated = await loadComponent(bytes, { runtime: RUNTIME });
        expect(generated.bindingPlan).toBe(false);
        await checkCounter(generated);
    });

    test('the plan is decoded from chunks of any size', async () => {
        const bytes = await parse(COUNTER);
        const component = await loadComponent(chunked(bytes, 1), {
            runtime: RUNTIME,
            bindingPlan: true,
            cache: untouchedCache,
        });
        expect(component.bindingPlan).toBe(true);
        expect(((await component.instantiate()).nextValue as () => number)()).toBe(2);
    });

    test('a component outside plan version 1 gets generated bindings', async () => {
        const component = await loadComponent(await parse(WITH_IMPORT), { runtime: RUNTIME, bindingPlan: true });
        expect(component.bindingPlan).toBe(false);
        const instance = await component.instantiate({ host: { default: () => 41 } });
        expect((instance.run as () => number)()).toBe(42);
    });

    test('a truncated component is rejected', async () => {
        const bytes = await parse(COUNTER);
        await expect(
            loadComponent(chunked(bytes.subarray(0, bytes.length - 3), 16), { runtime: RUNTIME, bindingPlan: true }),
        ).rejects.toThrow(/ends unexpectedly/);
    });

    test('export names follow generated bindings', () => {
        expect(jsName('next')).toBe('next');
        expect(jsName('next-value')).toBe('nextValue');
        expect(jsName('get-HTTP-status')).toBe('getHttpStatus');
        expect(jsName('v2-api')).toBe('v2Api');
    });
});
