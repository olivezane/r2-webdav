import test from 'node:test';
import assert from 'node:assert/strict';
import { SphereGeometry } from 'three';
import { World } from '../web/world.js';

function appearance(world) {
	world.rotateWorld(12, 0.6, -0.05);
	const { warm, cold, moon } = world.surface.material.uniforms;
	return {
		colors: [warm.value.toArray(), cold.value.toArray()],
		rings: world.disc.visible,
		halo: world.glow.visible,
		ringColor: world.disc.material.uniforms.warm.value.toArray(),
		rocky: moon.value,
		orientation: [world.axis.rotation.toArray(), world.surface.rotation.toArray()],
	};
}

test('同一路径的文件夹在卫星、主星以及复用后的模型上保持一致', () => {
	const preview = new World(new SphereGeometry(1, 48, 32));
	for (let slot = 0; slot < 8; slot++) preview.configure('', false, slot + 1);
	const focused = new World(new SphereGeometry(1, 128, 96));
	const href = '/albums/%E6%98%9F%E7%A9%BA/';
	preview.configure(href, true, 3);
	focused.configure(href, true);
	const expected = appearance(focused);
	assert.equal(expected.rings, true);
	assert.equal(expected.rocky, 0);
	assert.deepEqual(appearance(preview), expected);
	preview.configure('/photo.jpg', false);
	assert.equal(appearance(preview).rings, false);
	assert.equal(appearance(preview).rocky, 1);
	preview.configure(href, true, 1);
	assert.deepEqual(appearance(preview), expected);
});

test('登录页选择的主星颜色在返回根目录后保留', () => {
	const planet = new World(new SphereGeometry());
	planet.configure('/', true);
	const initial = appearance(planet);
	planet.configure('/', true, 2);
	const selected = appearance(planet);
	assert.notDeepEqual(selected.colors, initial.colors);
	planet.configure('/sub/', true);
	planet.configure('/', true, 2);
	assert.deepEqual(appearance(planet), selected);
});
