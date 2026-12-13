import { describe, it, expect, vi } from 'vitest';
import * as manimWeb from 'manim-web';
import {
	attachSceneRenderHooks,
	installGeometryNaNGuard,
	syncMobjectVisibility,
} from '../src/manim/renderOptimizer';
import { coalesceWaitSlides } from '../src/manim/playerAdapter';

describe('renderOptimizer', () => {
	it('hides Three.js objects when mobject opacity is zero and restores when positive', () => {
		const childObj = { visible: true };
		const parentObj = { visible: true };
		const group = {
			_opacity: 0,
			_threeObject: parentObj,
			children: [{ _opacity: 1, _threeObject: childObj, children: [] }],
		};

		syncMobjectVisibility(group);
		expect(parentObj.visible).toBe(false);

		group._opacity = 1;
		syncMobjectVisibility(group);
		expect(parentObj.visible).toBe(true);
		expect(childObj.visible).toBe(true);
	});

	it('hides redundant micro-stroke Line2 meshes on filled glyphs while preserving Create() strokes', () => {
		const line2 = { visible: true };
		const arrayLine = { visible: true };
		const glyph = {
			_opacity: 1,
			fillOpacity: 1,
			strokeWidth: 1e-5,
			_cachedFillMesh: { visible: true },
			_cachedLine2: line2,
			_cachedLine2Array: [arrayLine],
			_threeObject: { visible: true },
			children: [],
		};

		syncMobjectVisibility(glyph);
		expect(line2.visible).toBe(false);
		expect(arrayLine.visible).toBe(false);

		// During Create() outline reveal, fillOpacity drops to 0 so stroke should be visible.
		glyph.fillOpacity = 0;
		syncMobjectVisibility(glyph);
		expect(line2.visible).toBe(true);
		expect(arrayLine.visible).toBe(true);

		// Explicit thick strokes are never hidden even when filled.
		glyph.fillOpacity = 1;
		glyph.strokeWidth = 2;
		syncMobjectVisibility(glyph);
		expect(line2.visible).toBe(true);
	});

	it('syncs 2D mobjects, 3D HUD _fixedMobjects, and ThreeRenderer.render pass', () => {
		const hiddenObj = { visible: true };
		const hudObj = { visible: true };
		const renderSpy = vi.fn();
		const mockThreeRenderer = { render: renderSpy };
		const scene = {
			_mobjects: new Set([{ _opacity: 0, _threeObject: hiddenObj, children: [] }]),
			_fixedMobjects: new Set([{ _opacity: 0, _threeObject: hudObj, children: [] }]),
			renderer: { getThreeRenderer: () => mockThreeRenderer },
			_threeScene: {},
			_camera: { getCamera: () => ({}) },
			_render() {
				mockThreeRenderer.render(this._threeScene, this._camera.getCamera());
			},
		};

		attachSceneRenderHooks(scene);
		scene._render();

		expect(hiddenObj.visible).toBe(false);
		expect(hudObj.visible).toBe(false);
		expect(renderSpy).toHaveBeenCalledTimes(1);
	});

	it('prevents THREE.LineSegmentsGeometry NaN computeBoundingSphere console errors', () => {
		installGeometryNaNGuard(manimWeb);

		const line = new manimWeb.Line({ start: [0, 0, 0], end: [1, 0, 0] });
		const obj = line.getThreeObject();
		let lineGeo: any = null;
		obj.traverse((child: any) => {
			if (!lineGeo && child?.geometry && child.geometry.isLineSegmentsGeometry) {
				lineGeo = child.geometry;
			}
		});
		expect(lineGeo).not.toBeNull();

		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			lineGeo.setPositions(new Float32Array([0, 0, 0]));
			lineGeo.computeBoundingSphere();
			expect(Number.isFinite(lineGeo.boundingSphere.radius)).toBe(true);

			lineGeo.setPositions(new Float32Array([NaN, 0, 0, 1, NaN, 0]));
			lineGeo.computeBoundingSphere();
			expect(Number.isFinite(lineGeo.boundingSphere.radius)).toBe(true);

			expect(errorSpy).not.toHaveBeenCalled();
		} finally {
			errorSpy.mockRestore();
			line.dispose();
		}
	});
});

describe('coalesceWaitSlides', () => {
	it('merges wait-only segments into the preceding animation slide when no nextSlide() is used', () => {
		const timeline = {
			_slideBoundaries: [],
			_segments: [
				{ index: 0, startTime: 0, endTime: 1, isWait: false },
				{ index: 1, startTime: 1, endTime: 2.5, isWait: true },
				{ index: 2, startTime: 2.5, endTime: 3.5, isWait: false },
				{ index: 3, startTime: 3.5, endTime: 5.5, isWait: true },
			],
			_slides: [] as any[],
		};

		coalesceWaitSlides(timeline);

		expect(timeline._slides).toHaveLength(2);
		expect(timeline._slides[0]).toMatchObject({
			index: 0,
			startSegmentIndex: 0,
			endSegmentIndex: 1,
			startTime: 0,
			endTime: 2.5,
		});
		expect(timeline._slides[1]).toMatchObject({
			index: 1,
			startSegmentIndex: 2,
			endSegmentIndex: 3,
			startTime: 2.5,
			endTime: 5.5,
		});
	});

	it('leaves slides untouched when explicit nextSlide() boundaries exist', () => {
		const sentinelSlides = [{ index: 0, startTime: 0, endTime: 4 }];
		const timeline = {
			_slideBoundaries: [{ atSegmentIndex: 0, opts: {} }],
			_segments: [{ index: 0, startTime: 0, endTime: 4, isWait: false }],
			_slides: sentinelSlides,
		};

		coalesceWaitSlides(timeline);
		expect(timeline._slides).toBe(sentinelSlides);
	});
});
