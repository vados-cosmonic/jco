/**
 * Compare building a binding plan with the decoder component and in JavaScript, in Node.js.
 *
 * Run from the repository root after building jco-transpile (`pnpm --filter @bytecodealliance/jco-transpile build`):
 *
 *     node packages/jco-transpile/bench/plan-decoder.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const transpile = join(root, 'packages/jco-transpile');
const rounds = Number(process.env.ROUNDS ?? 50);

/** The counter example, and the same with 32768 extra functions in its first module. */
async function fixtures(directory) {
    const counter = await readFile(join(root, 'examples/components/binding-plan/counter.wat'), 'utf8');
    let random = 0x12345678;
    const functions = Array.from({ length: 32768 }, () => {
        random = (Math.imul(1664525, random) + 1013904223) | 0;
        return '(func (result i32) i32.const ' + random + ')';
    }).join('\n');
    const sources = {
        counter,
        code: counter.replace('(core module $state', '(core module $state\n' + functions),
    };
    const bytes = {};
    for (const [name, source] of Object.entries(sources)) {
        const wat = join(directory, name + '.wat');
        const wasm = join(directory, name + '.wasm');
        await writeFile(wat, source);
        execFileSync('wasm-tools', ['parse', wat, '-o', wasm]);
        bytes[name] = new Uint8Array(await readFile(wasm));
    }
    return bytes;
}

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

function time(run) {
    const samples = [];
    for (let round = 0; round < rounds; round++) {
        const start = performance.now();
        run();
        samples.push(performance.now() - start);
    }
    return median(samples);
}

const directory = await mkdtemp(join(tmpdir(), 'jco-plan-decoder-bench-'));
try {
    const components = await fixtures(directory);

    const importStart = performance.now();
    const { decodePlan } = await import(pathToFileURL(join(transpile, 'dist/streaming/plan-decoder.js')).href);
    const jsImport = performance.now() - importStart;

    // The release decoder, as shipped; it imports the shared runtime by package name
    execFileSync('cargo', ['xtask', 'build', 'binding-plan-decoder', directory], { cwd: root, stdio: 'ignore' });
    await writeFile(join(directory, 'package.json'), '{"type":"module"}');
    const scope = join(directory, 'node_modules/@bytecodealliance');
    await mkdir(scope, { recursive: true });
    await symlink(join(root, 'packages/jco-cm-runtime'), join(scope, 'jco-cm-runtime'), 'junction');
    const componentStart = performance.now();
    const { bindingPlan } = await import(pathToFileURL(join(directory, 'binding-plan-decoder.js')).href);
    const componentImport = performance.now() - componentStart;

    /** Decode with the decoder component, pushing `chunk` bytes at a time. */
    const viaComponent = (bytes, chunk = bytes.length) => {
        const decoder = new bindingPlan.Decoder();
        try {
            for (let offset = 0; offset < bytes.length; offset += chunk) {
                decoder.push(bytes.subarray(offset, offset + chunk));
            }
            return decoder.finish();
        } finally {
            decoder[Symbol.dispose]();
        }
    };

    const results = {
        node: process.version,
        rounds,
        import: { js: jsImport, component: componentImport },
        decode: {},
    };
    for (const [name, bytes] of Object.entries(components)) {
        assert.deepEqual(decodePlan(bytes), viaComponent(bytes));
        results.decode[name] = {
            bytes: bytes.length,
            js: time(() => decodePlan(bytes)),
            component: time(() => viaComponent(bytes)),
            componentChunked: time(() => viaComponent(bytes, 65536)),
        };
    }
    console.log(JSON.stringify(results, null, 2));
} finally {
    await rm(directory, { recursive: true, force: true });
}
