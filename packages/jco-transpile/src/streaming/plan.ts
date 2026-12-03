/**
 * Run components without generating bindings, from a binding plan.
 *
 * A binding plan describes how to instantiate a component's core modules and
 * which core functions its exports lift. The streaming decoder (a small
 * component of its own) validates the component and builds its plan as the
 * bytes arrive; the executor in `@bytecodealliance/jco-cm-runtime` then
 * instantiates the plan from the core modules compiled while streaming.
 *
 * Plans describe a subset of components (version 1: no imports, no nested
 * components, and exports that are synchronous `func() -> s32`). Anything else
 * is left to generated bindings.
 */

import type { BindingPlan } from '../../vendor/binding-plan.js';

import type { StreamedModule } from './stream.js';

/** A session of the streaming decoder (`local:js-component-bindgen/binding-plan`). */
export interface BindingPlanDecoder {
    /** Validate the next chunk of the component; throws once the component is invalid. */
    push(bytes: Uint8Array): void;
    /** Signal the end of the component and take its plan. */
    finish(): Omit<BindingPlan, 'version'> & { version: number };
    [Symbol.dispose](): void;
}

/** Create a decoder session for one component. */
export type DecoderFactory = () => BindingPlanDecoder;

/** Load the streaming decoder that ships with this package. */
async function loadDecoder(): Promise<DecoderFactory> {
    const { bindingPlan } = await import('../../vendor/binding-plan-decoder.js');
    return () => new bindingPlan.Decoder() as unknown as BindingPlanDecoder;
}

let executor: Promise<typeof import('../../vendor/binding-plan.js')> | undefined;

/** Load the plan executor once; a failed load is retried by the next caller. */
function loadExecutor(): Promise<typeof import('../../vendor/binding-plan.js')> {
    executor ??= import('../../vendor/binding-plan.js').catch((error: unknown) => {
        executor = undefined;
        throw error;
    });
    return executor;
}

/**
 * Load the JavaScript plan decoder, which reads a whole component at once,
 * and the executor alongside it.
 *
 * @returns a function decoding a component's plan, or undefined if it has none
 */
export function loadPlanDecoderJs(): Promise<(bytes: Uint8Array) => BindingPlan | undefined> {
    loadExecutor().catch(() => {});
    return import('./plan-decoder.js').then(({ decodePlan }) => decodePlan);
}

/**
 * Decodes a binding plan from the chunks of a component as they arrive.
 *
 * The decoder is loaded alongside the download; chunks that arrive before it
 * is ready are queued. A component that no plan can describe (or that is
 * invalid) makes {@link PlanDecoder.finish} return `undefined` rather than
 * fail, so the caller can generate bindings instead.
 */
export class PlanDecoder {
    private decoder: BindingPlanDecoder | undefined;
    private queued: Uint8Array[] = [];
    private failed = false;
    private readonly ready: Promise<void>;

    /**
     * Start loading the decoder.
     *
     * @param load - how to get a decoder factory; defaults to the vendored decoder
     */
    constructor(load: () => Promise<DecoderFactory> = loadDecoder) {
        // The executor is needed as soon as the plan is; fetch it alongside the decoder
        loadExecutor().catch(() => {});
        this.ready = load().then(
            (create) => {
                this.decoder = create();
                const queued = this.queued;
                this.queued = [];
                for (const chunk of queued) {
                    this.feed(chunk);
                }
            },
            () => {
                this.failed = true;
            },
        );
    }

    /**
     * Pass on every chunk of `source` to the decoder, unchanged.
     *
     * @param source - the chunks of a component
     * @returns the same chunks
     */
    async *tap(source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
        for await (const chunk of source) {
            if (this.decoder) {
                this.feed(chunk);
            } else if (!this.failed) {
                this.queued.push(chunk);
            }
            yield chunk;
        }
    }

    /**
     * Signal the end of the component and take its plan.
     *
     * @returns the plan, or undefined if the component has none
     */
    async finish(): Promise<BindingPlan | undefined> {
        await this.ready;
        const decoder = this.decoder;
        if (!decoder) {
            return undefined;
        }
        try {
            if (this.failed) {
                return undefined;
            }
            const plan = decoder.finish();
            return plan.version === 1 ? { ...plan, version: 1 } : undefined;
        } catch {
            return undefined;
        } finally {
            this.decoder = undefined;
            decoder[Symbol.dispose]();
        }
    }

    /** Push a chunk, stopping at the first error: a session ends with it. */
    private feed(chunk: Uint8Array): void {
        if (this.failed) {
            return;
        }
        try {
            this.decoder!.push(chunk);
        } catch {
            this.failed = true;
        }
    }
}

/** A component's exports, created from its plan. */
export type PlanExports = Record<string, () => number>;

/**
 * Prepare a plan for instantiation from the modules compiled while streaming.
 *
 * @param plan - the component's plan
 * @param streamed - the core modules found in the component, in wire order
 * @returns a function creating an instance, or undefined if the plan does not match the modules
 */
export async function preparePlan(
    plan: BindingPlan,
    streamed: readonly StreamedModule[],
): Promise<(() => Promise<PlanExports>) | undefined> {
    // The decoder names core modules in wire order, as they were streamed
    if (plan.modules.length !== streamed.length) {
        return undefined;
    }
    const { prepareBindingPlan } = await loadExecutor();
    const create = await prepareBindingPlan(plan, (name) => streamed[plan.modules.indexOf(name)]!.module);
    return async () => {
        const exports = await create();
        return Object.fromEntries(Object.entries(exports).map(([name, value]) => [jsName(name), value]));
    };
}

/**
 * The name generated bindings give a WIT function: lower camel case.
 *
 * @param name - a WIT name, such as `get-HTTP-status`
 * @returns the JavaScript name, such as `getHttpStatus`
 */
export function jsName(name: string): string {
    return name
        .split('-')
        .map((word, index) => {
            const lower = word.toLowerCase();
            return index === 0 ? lower : lower.charAt(0).toUpperCase() + lower.slice(1);
        })
        .join('');
}
