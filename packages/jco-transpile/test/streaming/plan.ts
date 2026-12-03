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

/** The plan the decoder component builds, or undefined where it rejects the component. */
async function componentPlan(bytes: Uint8Array) {
    const { bindingPlan } = await import('../../vendor/binding-plan-decoder.js');
    const decoder = new bindingPlan.Decoder();
    try {
        decoder.push(bytes);
        return decoder.finish();
    } catch {
        return undefined;
    } finally {
        decoder[Symbol.dispose]();
    }
}

const PLANNED = {
    counter: COUNTER,
    // A synthetic core instance renames an export between modules
    synthetic: `(component
        (core module $provider (func (export "value") (result i32) i32.const 42))
        (core instance $instance (instantiate $provider))
        (alias core export $instance "value" (core func $value))
        (core instance $namespace (export "renamed" (func $value)))
        (core module $consumer (import "host" "renamed" (func (result i32))))
        (core instance (instantiate $consumer (with "host" (instance $namespace))))
        (type $read (func (result s32)))
        (func (export "read") (type $read) (canon lift (core func $value)))
        (export "again" (func 0)))`,
    // Memories, tables and globals are linked between modules too
    shared: `(component
        (core module $a (memory (export "m") 1 2) (table (export "t") 1 funcref) (global (export "g") i32 (i32.const 7))
            (func (export "f") (result i32) i32.const 1))
        (core instance $a (instantiate $a))
        (core module $b (import "a" "m" (memory 1)) (import "a" "t" (table 1 funcref)) (import "a" "g" (global i32))
            (func (export "get") (result i32) global.get 0))
        (core instance $b (instantiate $b (with "a" (instance $a))))
        (func (export "get") (result s32) (canon lift (core func $b "get"))))`,
};

const UNPLANNED = {
    import: WITH_IMPORT,
    nested: `(component (component (core module)))`,
    string: `(component
        (core module $m (memory (export "memory") 1)
            (func (export "f") (result i32) i32.const 0)
            (func (export "realloc") (param i32 i32 i32 i32) (result i32) i32.const 0))
        (core instance $i (instantiate $m))
        (alias core export $i "memory" (core memory $memory))
        (func (export "f") (result string) (canon lift (core func $i "f") (memory $memory))))`,
    params: `(component
        (core module $m (func (export "f") (param i32) (result i32) local.get 0))
        (core instance $i (instantiate $m))
        (func (export "f") (param "x" s32) (result s32) (canon lift (core func $i "f"))))`,
    unsigned: `(component
        (core module $m (func (export "f") (result i32) i32.const 0))
        (core instance $i (instantiate $m))
        (func (export "f") (result u32) (canon lift (core func $i "f"))))`,
};

// Only function and primitive types are read: other type definitions have no plan
// in JavaScript, although the decoder component plans around them
const UNREAD_TYPE = `(component
    (type (record (field "a" s32)))
    (core module $m (func (export "f") (result i32) i32.const 0))
    (core instance $i (instantiate $m))
    (func (export "f") (result s32) (canon lift (core func $i "f"))))`;

describe('streaming: JavaScript plan decoder', () => {
    test.each(Object.keys(PLANNED))('builds the plan the decoder component builds (%s)', async (name) => {
        const { decodePlan } = await import('../../src/streaming/plan-decoder.js');
        const bytes = await parse(PLANNED[name as keyof typeof PLANNED]);
        const plan = decodePlan(bytes);
        expect(plan).toBeDefined();
        expect(plan).toEqual(await componentPlan(bytes));
    });

    test.each(Object.keys(UNPLANNED))('has no plan where the decoder component has none (%s)', async (name) => {
        const { decodePlan } = await import('../../src/streaming/plan-decoder.js');
        const bytes = await parse(UNPLANNED[name as keyof typeof UNPLANNED]);
        expect(await componentPlan(bytes)).toBeUndefined();
        expect(decodePlan(bytes)).toBeUndefined();
    });

    test('declines type definitions it does not read', async () => {
        const { decodePlan } = await import('../../src/streaming/plan-decoder.js');
        const bytes = await parse(UNREAD_TYPE);
        expect(await componentPlan(bytes)).toBeDefined();
        expect(decodePlan(bytes)).toBeUndefined();
    });

    test('loadComponent runs a component from the plan it builds', async () => {
        const bytes = await parse(COUNTER);
        const component = await loadComponent(chunked(bytes, 7), {
            runtime: RUNTIME,
            bindingPlan: { decoder: 'js' },
            cache: untouchedCache,
        });
        expect(component.bindingPlan).toBe(true);
        await checkCounter(component);

        const fallback = await loadComponent(await parse(WITH_IMPORT), {
            runtime: RUNTIME,
            bindingPlan: { decoder: 'js' },
        });
        expect(fallback.bindingPlan).toBe(false);
    });
});
