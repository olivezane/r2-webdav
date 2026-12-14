import * as THREE from 'three';
import { worldMaterial, rings, halo } from './materials.js';

const palettes = [
	[1, 0.46, 0.21, 0.32, 0.17, 0.28],
	[0.18, 0.86, 1, 0.07, 0.18, 0.48],
	[0.73, 0.47, 1, 0.22, 0.1, 0.41],
	[0.29, 0.98, 0.73, 0.04, 0.31, 0.34],
	[1, 0.44, 0.61, 0.46, 0.12, 0.26],
];
function hash(name) {
	let n = 0;
	for (const c of name) n = (n * 31 + c.codePointAt(0)) >>> 0;
	return n;
}

const ringGeometry = new THREE.RingGeometry(1.11, 2.51, 320);

// Both the focused directory and its previews use the same model and animation.
// The encoded DAV href is the identity, independent of page, sort or selection.
export class World extends THREE.Group {
	constructor(geometry) {
		super();
		this.axis = new THREE.Group();
		this.surface = new THREE.Mesh(geometry, worldMaterial());
		this.disc = new THREE.Mesh(ringGeometry, rings(this.surface.material.uniforms.warm));
		this.disc.rotation.x = -Math.PI / 2;
		this.glow = halo();
		this.glow.position.z = -1;
		this.axis.add(this.surface, this.disc);
		this.add(this.axis, this.glow);
	}

	configure(href, folder, rootColor = 0) {
		const key = hash(href);
		this.phase = href === '/' ? 0 : ((key % 360) * Math.PI) / 180;
		const index = (!href || href === '/' ? rootColor : key) % palettes.length;
		const uniforms = this.surface.material.uniforms;
		uniforms.warm.value.fromArray(palettes[index]);
		uniforms.cold.value.fromArray(palettes[index], 3);
		uniforms.moon.value = folder ? 0 : 1;
		this.disc.visible = this.glow.visible = folder;
	}

	rotateWorld(time, spin, tilt) {
		this.axis.rotation.set(0.27 + tilt + 0.026 * Math.sin(time * 0.21), 0, 0.31 + 0.12 * Math.sin(spin), 'ZXY');
		this.surface.rotation.y = this.phase + time * 0.037 + spin;
	}
}
