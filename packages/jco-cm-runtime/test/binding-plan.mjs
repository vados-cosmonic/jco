import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { prepareBindingPlan } from '@bytecodealliance/jco-cm-runtime/experimental/binding-plan';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../../../', import.meta.url));
const runtime = new URL('../dist/', import.meta.url).href;
const fixture = join(root, 'examples/components/binding-plan/counter.wat');

/** Run a native bindgen example against the same checkout as the runtime package. */
const runExample = (example, ...args) =>
    exec(
        'cargo',
        [
            'run',
            '--quiet',
            '--locked',
            '-p',
            'js-component-bindgen',
            '--features',
            'external-runtime',
            '--example',
            example,
            '--',
            ...args,
        ],
        { cwd: root },
    );

test('a validated binding plan agrees with generated bindings on calls, start order and trap isolation', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'jco-binding-plan-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const component = join(dir, 'counter.wasm');
    await exec('wasm-tools', ['parse', fixture, '-o', component]);
    await runExample('binding_plan', component, dir);
    const plan = JSON.parse(await readFile(join(dir, 'plan.json'), 'utf8'));

    await writeFile(join(dir, 'package.json'), '{"type":"module"}');
    await runExample('transpile', component, dir, '--instantiation', '--no-nodejs-compat', '--runtime=' + runtime);
    const generated = await import(pathToFileURL(join(dir, 'counter.js')).href);
    const load = async (name) => WebAssembly.compile(await readFile(join(dir, name)));

    const requested = [];
    const instantiate = await prepareBindingPlan(plan, (name) => {
        requested.push(name);
        return load(name);
    });
    for (const create of [instantiate, () => generated.instantiate(load, {})]) {
        const [first, second] = await Promise.all([create(), create()]);
        assert.equal(first.next(), 2);
        assert.equal(first.next(), 3);
        assert.equal(second.next(), 2);
        assert.throws(first.fail, WebAssembly.RuntimeError);
        assert.throws(first.next, WebAssembly.RuntimeError);
        assert.equal(second.next(), 3);
    }
    assert.deepEqual(requested, plan.modules);

    const invalid = structuredClone(plan);
    invalid.instances[1].args[0].instance = 1;
    await assert.rejects(prepareBindingPlan(invalid, load), /prior core instance/);
    await assert.rejects(prepareBindingPlan({ ...plan, version: 2 }, load), /version 2/);
    await assert.rejects(
        prepareBindingPlan(plan, () => Promise.reject(new Error('compile failed'))),
        /compile failed/,
    );

    const unsupported = join(dir, 'unsupported.wat');
    await writeFile(unsupported, '(component (import "host" (func)))');
    await assert.rejects(runExample('binding_plan', unsupported, dir), /component imports are unsupported/);
});

test('the streaming decoder builds the reference plan from any chunking, and rejects invalid input', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'jco-streaming-plan-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'package.json'), '{"type":"module"}');
    await exec('cargo', ['xtask', 'build', 'binding-plan-decoder', dir], { cwd: root });
    // The decoder imports the shared runtime by package name
    const scope = join(dir, 'node_modules/@bytecodealliance');
    await mkdir(scope, { recursive: true });
    await symlink(join(root, 'packages/jco-cm-runtime'), join(scope, 'jco-cm-runtime'), 'junction');
    const { bindingPlan } = await import(pathToFileURL(join(dir, 'binding-plan-decoder.js')));
    const createDecoder = () => new bindingPlan.Decoder();
    const component = join(dir, 'counter.wasm');
    await exec('wasm-tools', ['parse', fixture, '-o', component]);
    await runExample('binding_plan', component, dir);
    const bytes = await readFile(component);
    const reference = JSON.parse(await readFile(join(dir, 'plan.json')));

    const session = createDecoder();
    for (const byte of bytes) {
        session.push(Uint8Array.of(byte));
    }
    const plan = session.finish();
    assert.deepEqual(plan, reference);
    assert.throws(() => session.finish());
    session[Symbol.dispose]();

    // The decoded plan runs with the modules the reference producer wrote
    const instantiate = await prepareBindingPlan(plan, async (name) =>
        WebAssembly.compile(await readFile(join(dir, name))),
    );
    assert.equal((await instantiate()).next(), 2);

    const decode = (input) => {
        const decoder = createDecoder();
        try {
            decoder.push(input);
            return decoder.finish();
        } finally {
            decoder[Symbol.dispose]();
        }
    };
    assert.throws(() => decode(Buffer.concat([bytes, Buffer.of(255)])));
    assert.throws(() => decode(bytes.subarray(0, bytes.length - 1)));
    const badCode = Buffer.from(bytes);
    const opcode = badCode.indexOf(Buffer.of(0x23, 0, 0x41, 1, 0x6a));
    assert.ok(opcode >= 0);
    badCode[opcode + 4] = 0x7c; // i64.add with i32 operands
    assert.throws(() => decode(badCode));
});
