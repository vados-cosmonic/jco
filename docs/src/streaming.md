# Streaming components at runtime

> [!WARNING]
> `@bytecodealliance/jco-transpile/streaming` is experimental, and its API may change.

`jco transpile` generates bindings ahead of time, as a build step. The `/streaming` export of
`@bytecodealliance/jco-transpile` generates them at runtime instead, while a component is
loaded, so a page or a program can run a component it fetches without a build step:

```js
import { loadComponent } from '@bytecodealliance/jco-transpile/streaming';

const component = await loadComponent(fetch('/plugin.wasm'));
const instance = await component.instantiate({
    'example:plugin/host': { log: (message) => console.log(message) },
});
instance.run();
```

`loadComponent` accepts a `Response` (or a promise of one), a `ReadableStream`, an async iterable
of chunks, or the component's bytes. `instantiate` takes imports keyed by WIT name, as the
`instantiate` function of `--instantiation` does, and can be called any number of times.

The shared runtime installs as an optional dependency. If your installation omits optional
dependencies, install `@bytecodealliance/jco-cm-runtime` to use the default runtime.

## When to use streaming

Stream a component when it is not known when the application is built:

- **Plugins and extensions** that users install, or that a server selects per user or tenant.
- **Components fetched from a registry** or a CDN, updated without redeploying the application.
- **Tools and playgrounds** that run components users upload or build in the page.

Transpile ahead of time with [`jco transpile`](./transpiling.md) when the component ships with
the application: nothing is generated at runtime, bundlers see the generated code, and the
bindgen is never downloaded.

## Inspecting and instantiating a component

A loaded component lists the WIT names of its imports and exports before it is instantiated, so
an application can check that it provides what the component needs:

```js
const component = await loadComponent(fetch('/plugin.wasm'), { name: 'plugin' });

component.imports; // ['example:plugin/host']
component.exports; // [['run', 'function']]

// Each call creates a separate instance, with its own state
const first = await component.instantiate(imports);
const second = await component.instantiate(imports);
```

## How a component is loaded

1. **The component is read as it downloads.** Its sections are walked as their bytes arrive, and
   each core module it embeds is passed to `WebAssembly.compileStreaming` as soon as its section
   starts, so compiling one module overlaps with downloading the rest of the component.
2. **Bindings are generated** by the same bindgen as `jco transpile`, imported on first use. A
   loaded component behaves as one transpiled with `--instantiation async`.
3. **Bindings import the shared runtime** (`@bytecodealliance/jco-cm-runtime`) instead of
   embedding it, and load the modules compiled during the download rather than compiling them
   again.

The `/streaming` entry point itself is small: the bindgen is only imported when bindings are generated.

## Options

| option             | description                                                                                                 |
|--------------------|-------------------------------------------------------------------------------------------------------------|
| `name`             | The name used in diagnostics and in the names of core module files.                                         |
| `bindings`         | Binding options, as for `transpile`: `asyncMode`, `perfSyncFastPath` (on by default), `flagsAsBigInt`, etc. |
| `runtime`          | Base URL of the Component Model runtime. Defaults to the `@bytecodealliance/jco-cm-runtime` it resolves to. |
| `cache`            | A `BindingsCache` (`get` and `set`) to keep generated bindings between loads.                               |
| `compileStreaming` | How to compile a module from a `Response`. Defaults to `WebAssembly.compileStreaming`.                      |
| `importBindings`   | How to import the source of generated bindings. Defaults to a blob URL, or a data URL in Node.js.           |
| `bindingPlan`      | Run components that a binding plan can describe without generated bindings (experimental).                  |
| `signal`           | An `AbortSignal` that cancels the download. Loading rejects with the signal's reason.                       |

## Binding plans

With `bindingPlan: true`, a component that a binding plan can describe runs without generated
bindings:

```js
const component = await loadComponent(fetch('/counter.wasm'), { bindingPlan: true });
component.bindingPlan; // true when the component runs from its plan
```

A streaming decoder (a small component shipped with `jco-transpile`, loaded on first use) reads the
same chunks as the download. It validates the component and builds its plan, a description of how
to instantiate the core modules and which core functions the exports lift. Jco ships the binding-plan executor from
`@bytecodealliance/jco-cm-runtime` alongside the decoder. It instantiates the plan from the modules
compiled during the download, so the bindgen is never imported.

With `bindingPlan: { decoder: 'js' }`, the plan is built in JavaScript once the component has
arrived, instead of by the decoder component (about 2 KB gzipped, against 220 KB). It reads only the
sections a plan describes, and leaves validating core modules to the engine as it compiles them. It
declines a few components the decoder component plans, such as those defining types other than
functions and primitives; those get generated bindings.

```js
const component = await loadComponent(fetch('/counter.wasm'), { bindingPlan: { decoder: 'js' } });
```

> [!WARNING]
> Plans are experimental and describe few components so far: those without imports or nested
> components, whose exports are synchronous `func() -> s32`. Any other component (or an invalid one)
> falls back to generated bindings, as without the option.

Plans can also be produced ahead of time. See
[`examples/components/binding-plan`](https://github.com/bytecodealliance/jco/tree/main/examples/components/binding-plan).

## Caching bindings

With a `cache`, bindings are keyed by the component's SHA-256 digest and every option. A
component loaded again skips the bindgen, and the bindgen is never imported:

```js
const cache = new Map();
const component = await loadComponent(fetch('/plugin.wasm'), {
    cache: { get: (key) => cache.get(key), set: (key, bindings) => cache.set(key, bindings) },
});
component.cached; // true when the bindings came from the cache
```

Cached bindings are plain data (`StreamingBindings`): the bindings source, and for each core module
either its place in the component or the bytes of a module the bindgen generated. They can be
kept in IndexedDB or on disk. Keys do not include the version of `jco-transpile`, so clear a
cache that outlives an upgrade.

## Streaming only

`streamComponent` is the first step on its own: it reads a component and compiles its core
modules as they arrive, without generating bindings.

```js
import { streamComponent } from '@bytecodealliance/jco-transpile/streaming';

const { bytes, modules } = streamComponent(fetch('/plugin.wasm'));
await bytes; // every byte of the component
modules; // [{ offset, length, module: Promise<WebAssembly.Module> }, ...]
```
