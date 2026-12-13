import * as manimWeb from 'manim-web';
import { prepareCode, transpileToJavaScript } from './codePrep';
import { attachScenePauseController } from './sceneController';
import { createPlayerProxy, attachPlayerInteractions, createPlayerSceneAdapter, resolveActivePlayer } from './playerAdapter';
import { attachSceneRenderHooks, installGeometryNaNGuard } from './renderOptimizer';
import { safely } from './runtimeUtils';

export interface SceneStateChange {
	isRunning: boolean;
	isPaused: boolean;
	isFinished?: boolean;
}

export interface ConstructableScene {
	construct?: () => Promise<void> | void;
	play?: (...args: any[]) => Promise<void>;
	playAll?: (...args: any[]) => Promise<void>;
	wait?: (duration?: number) => Promise<void>;
	pause?: () => void;
	resume?: () => void;
	stop?: () => void;
	seek?: (time: number) => void;
	getCurrentTime?: () => number;
	getDuration?: () => number;
	dispose?: () => void;
	isPlaying?: boolean;
	isPaused?: boolean;
	onStateChange?: (listener: (state: SceneStateChange) => void) => () => void;
}

/** Create a Document proxy that maps container lookups to our mount element. */
function createDocumentProxy(container: HTMLElement): Document {
	const getElementById = (id: string) =>
		id === 'container' || id === 'presentation-container'
			? container
			: (document.getElementById(id) ?? container);

	const querySelector = (selector: string) =>
		selector === '#container' || selector === '#presentation-container'
			? container
			: (document.querySelector(selector) ?? container);

	return new Proxy(document, {
		get(target, prop) {
			if (prop === 'getElementById') return getElementById;
			if (prop === 'querySelector') return querySelector;
			const value = Reflect.get(target, prop, target);
			return typeof value === 'function' ? value.bind(target) : value;
		},
		set(target, prop, value) {
			return Reflect.set(target, prop, value, target);
		},
	}) as Document;
}

const SCENE_CLASS_EXPORTS = new Set(['Scene', 'ThreeDScene', 'SpecialThreeDScene', 'MovingCameraScene']);

function createSceneClassProxy<T extends Function>(SceneClass: T): T {
	return new Proxy(SceneClass, {
		construct(target, args, newTarget) {
			const instance = Reflect.construct(target, args, newTarget);
			attachSceneRenderHooks(instance);
			return instance;
		},
	});
}

export async function runManimSource(
	source: string,
	outputEl: HTMLElement,
	onSceneReady?: (scene: ConstructableScene) => void,
): Promise<ConstructableScene | null> {
	installGeometryNaNGuard(manimWeb);
	outputEl.empty();

	const viewport = outputEl.createDiv({ cls: 'manim-canvas-viewport' });
	const mount = viewport.createDiv({ cls: 'manim-canvas-mount' });

	const code = transpileToJavaScript(prepareCode(source));
	const documentProxy = createDocumentProxy(mount);

	let capturedPlayer: any = null;
	const playerProxy = createPlayerProxy(manimWeb.Player, mount, (instance) => {
		capturedPlayer = instance;
	});
	const proxiedScenesByName = new Map<string, any>();

	const manimWebProxy = new Proxy(manimWeb, {
		get(target, prop, receiver) {
			if (prop === 'Player') return playerProxy;
			if (typeof prop === 'string' && SCENE_CLASS_EXPORTS.has(prop)) {
				let cached = proxiedScenesByName.get(prop);
				if (!cached) {
					const orig = Reflect.get(target, prop, receiver);
					if (typeof orig === 'function') {
						cached = createSceneClassProxy(orig);
						proxiedScenesByName.set(prop, cached);
					}
				}
				if (cached) return cached;
			}
			return Reflect.get(target, prop, receiver);
		},
	});

	const exports: { default?: unknown } = {};
	const executor = new Function(
		'container', '__MANIM_CONTAINER__', '__MANIM_INTERNAL__',
		'document', 'window', 'self', 'exports',
		`return (async () => {\n${code}\n})();`,
	);

	try {
		await executor(mount, mount, manimWebProxy, documentProxy, window, window, exports);
	} catch (error) {
		safely(() => capturedPlayer?.dispose?.());
		throw error;
	}

	const activePlayer = resolveActivePlayer(capturedPlayer, exports);
	if (activePlayer) {
		const cleanupListeners = attachPlayerInteractions(activePlayer, viewport, mount);
		const playerAdapter = createPlayerSceneAdapter(activePlayer, cleanupListeners);
		onSceneReady?.(playerAdapter);
		return playerAdapter;
	}

	const candidate = (typeof exports.default === 'function')
		? exports.default
		: Object.values(exports).find((val): val is Function => typeof val === 'function');

	if (typeof candidate === 'function') {
		const isSceneClass = Boolean(
			(candidate.prototype && typeof candidate.prototype.construct === 'function') ||
			/^class\s/.test(Function.prototype.toString.call(candidate)),
		);

		if (isSceneClass) {
			const SceneClass = candidate as new (container: HTMLElement) => ConstructableScene;
			const scene = new SceneClass(mount);
			attachSceneRenderHooks(scene);
			attachScenePauseController(scene, mount);
			onSceneReady?.(scene);
			if (typeof scene.construct === 'function') await scene.construct();
			return scene;
		} else {
			const scene = new (manimWeb.Scene as any)(mount) as ConstructableScene;
			attachSceneRenderHooks(scene);
			attachScenePauseController(scene, mount);
			onSceneReady?.(scene);
			await (candidate as (scene: ConstructableScene) => Promise<void> | void)(scene);
			return scene;
		}
	}
	return null;
}


