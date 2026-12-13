const OPTIMIZED_SCENE_SYMBOL = Symbol('manimPluginSceneOptimized');
const OPTIMIZED_RENDERER_SYMBOL = Symbol('manimPluginThreeRendererOptimized');
const GUARDED_GEOMETRY_SYMBOL = Symbol('manimPluginGeometryNaNGuarded');
const MICRO_STROKE_THRESHOLD = 1e-4;

function readOpacity(mobject: any): number {
	if (typeof mobject?._opacity === 'number') return mobject._opacity;
	if (typeof mobject?.opacity === 'number') return mobject.opacity;
	return 1;
}

function shouldHideMicroStroke(mobject: any): boolean {
	const hasFillMesh = Boolean(mobject?._cachedFillMesh);
	if (!hasFillMesh) return false;
	const fillOpacity = typeof mobject.fillOpacity === 'number' ? mobject.fillOpacity : 0;
	const strokeWidth = typeof mobject.strokeWidth === 'number' ? mobject.strokeWidth : 0;
	// MathTex glyphs default to strokeWidth = 1e-5 + fillOpacity = 1, spawning invisible Line2 meshes.
	// Only hide them once fill is opaque so Create() outline reveals (fillOpacity = 0) keep their strokes.
	return fillOpacity >= 0.99 && strokeWidth > 0 && strokeWidth <= MICRO_STROKE_THRESHOLD;
}

function syncMicroStrokes(mobject: any): void {
	const strokeVisible = !shouldHideMicroStroke(mobject);
	if (mobject._cachedLine2) {
		mobject._cachedLine2.visible = strokeVisible;
	}
	if (Array.isArray(mobject._cachedLine2Array)) {
		for (const line of mobject._cachedLine2Array) {
			if (line) line.visible = strokeVisible;
		}
	}
}

/**
 * Syncs Three.js `Object3D.visible` with mobject opacity across the subtree so faded-out
 * or not-yet-started objects are skipped during WebGL draw traversal and 3D depth-sorting.
 */
export function syncMobjectVisibility(mobject: any): void {
	if (!mobject) return;
	const isVisible = readOpacity(mobject) > 0;
	if (mobject._threeObject) {
		mobject._threeObject.visible = isVisible;
	}
	if (!isVisible) return;

	syncMicroStrokes(mobject);
	if (Array.isArray(mobject.children)) {
		for (const child of mobject.children) {
			syncMobjectVisibility(child);
		}
	}
}

/** Syncs visibility across all tracked 2D, 3D, and fixed HUD mobjects on a Scene. */
export function syncSceneVisibility(scene: any): void {
	if (!scene) return;
	const collections = [scene._mobjects ?? scene.mobjects, scene._fixedMobjects];
	for (const group of collections) {
		if (!group) continue;
		for (const mobject of group) {
			syncMobjectVisibility(mobject);
		}
	}
}

function wrapThreeRenderer(threeRenderer: any, scene: any): void {
	if (!threeRenderer || typeof threeRenderer.render !== 'function') return;
	if (threeRenderer[OPTIMIZED_RENDERER_SYMBOL]) return;
	threeRenderer[OPTIMIZED_RENDERER_SYMBOL] = true;

	const originalThreeRender = threeRenderer.render.bind(threeRenderer);
	threeRenderer.render = function (threeScene: any, camera: any, ...rest: any[]) {
		syncSceneVisibility(scene);
		return originalThreeRender(threeScene, camera, ...rest);
	};
}

/**
 * Attaches visibility-culling hooks to a Scene or ThreeDScene instance so off-timeline
 * and faded-out mobjects never consume WebGL draw calls or 3D transparent depth-sorts.
 */
export function attachSceneRenderHooks(scene: any): void {
	if (!scene || scene[OPTIMIZED_SCENE_SYMBOL]) return;
	scene[OPTIMIZED_SCENE_SYMBOL] = true;

	const threeRenderer = scene.renderer?.getThreeRenderer?.();
	if (threeRenderer) {
		wrapThreeRenderer(threeRenderer, scene);
	}

	if (typeof scene._render === 'function') {
		const originalInternalRender = scene._render.bind(scene);
		scene._render = function (...args: any[]) {
			// Ensure visibility stays synced even for headless scenes or NullRenderer tests.
			syncSceneVisibility(scene);
			return originalInternalRender(...args);
		};
	}
}

function sanitizeLinePositions(positions: ArrayLike<number>): Float32Array {
	const clean = new Float32Array(positions.length);
	for (let i = 0; i < positions.length; i++) {
		const v = positions[i] ?? 0;
		clean[i] = Number.isFinite(v) ? v : 0;
	}
	return clean;
}

function patchLineGeometryPrototype(lineGeoProto: any, sphereCtor: any): void {
	if (!lineGeoProto || lineGeoProto[GUARDED_GEOMETRY_SYMBOL]) return;
	lineGeoProto[GUARDED_GEOMETRY_SYMBOL] = true;

	const segmentsGeoProto = Object.getPrototypeOf(lineGeoProto);
	const origSegmentsSetPositions = segmentsGeoProto?.setPositions;

	if (typeof lineGeoProto.setPositions === 'function') {
		const origLineSetPositions = lineGeoProto.setPositions;
		lineGeoProto.setPositions = function (array: ArrayLike<number>) {
			if (!array || array.length < 6) {
				if (typeof origSegmentsSetPositions === 'function') {
					return origSegmentsSetPositions.call(this, new Float32Array(0));
				}
				return this;
			}
			return origLineSetPositions.call(this, sanitizeLinePositions(array));
		};
	}

	if (segmentsGeoProto && !segmentsGeoProto[GUARDED_GEOMETRY_SYMBOL]) {
		segmentsGeoProto[GUARDED_GEOMETRY_SYMBOL] = true;

		if (typeof origSegmentsSetPositions === 'function') {
			segmentsGeoProto.setPositions = function (array: ArrayLike<number>) {
				if (!array || array.length === 0) {
					return origSegmentsSetPositions.call(this, new Float32Array(0));
				}
				const clean = array instanceof Float32Array ? sanitizeLinePositions(array) : sanitizeLinePositions(array);
				return origSegmentsSetPositions.call(this, clean);
			};
		}

		if (typeof segmentsGeoProto.computeBoundingSphere === 'function') {
			const origComputeSphere = segmentsGeoProto.computeBoundingSphere;
			segmentsGeoProto.computeBoundingSphere = function () {
				const startAttr = this.attributes?.instanceStart;
				const endAttr = this.attributes?.instanceEnd;
				if (!startAttr || !endAttr || startAttr.count === 0) {
					if (!this.boundingSphere && typeof sphereCtor === 'function') {
						this.boundingSphere = new sphereCtor();
					}
					if (this.boundingSphere) {
						this.boundingSphere.center?.set?.(0, 0, 0);
						this.boundingSphere.radius = 0;
					}
					return;
				}
				origComputeSphere.call(this);
				if (this.boundingSphere && !Number.isFinite(this.boundingSphere.radius)) {
					this.boundingSphere.center?.set?.(0, 0, 0);
					this.boundingSphere.radius = 0;
				}
			};
		}
	}
}

/**
 * Installs a NaN/empty-buffer guard on manim-web's internal LineGeometry / LineSegmentsGeometry
 * prototypes so degenerate SVG/MathTex subpaths never log computeBoundingSphere NaN errors.
 */
export function installGeometryNaNGuard(manimModule: any): void {
	if (!manimModule || typeof manimModule.Line !== 'function') return;
	try {
		const probe = new manimModule.Line({ start: [0, 0, 0], end: [1, 0, 0] });
		const threeObj = probe.getThreeObject?.();
		let lineGeometry: any = null;
		threeObj?.traverse?.((child: any) => {
			if (!lineGeometry && child?.geometry && child.geometry.isLineSegmentsGeometry) {
				lineGeometry = child.geometry;
			}
		});
		if (lineGeometry) {
			patchLineGeometryPrototype(
				Object.getPrototypeOf(lineGeometry),
				lineGeometry.boundingSphere?.constructor,
			);
		}
		probe.dispose?.();
	} catch {
		// Best-effort guard; skip silently if environment lacks geometry primitives.
	}
}
