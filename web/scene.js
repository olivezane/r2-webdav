import * as THREE from 'three';
import { World } from './world.js';

const TAU = 2 * Math.PI;
const welcomeMoons = [
	{ phase: 2.57, size: 0.162 },
	{ phase: -0.57, size: 0.22 },
	{ phase: 0.92, size: 0.066 },
];

export function start(canvas, { select, open, center, ready, moveFile }) {
	const art = canvas.parentElement;
	const labelLayer = art.querySelector('#labels');
	let overLabel = false;
	labelLayer.onpointermove = (event) => {
		overLabel = event.pointerType !== 'touch';
	};
	labelLayer.onpointerleave = () => {
		overLabel = false;
	};
	const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'low-power' });
	const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 8000);
	camera.position.z = 4000;
	const scene = new THREE.Scene();
	let rootColor = 0;
	const globe = new World(new THREE.SphereGeometry(1, 128, 96));
	globe.configure('/', true, rootColor);
	scene.add(globe);

	// Only the visible page needs meshes. Reuse them when moving through a directory.
	const geometry = new THREE.SphereGeometry(1, 48, 32);
	const moons = Array.from({ length: 8 }, (_, i) => {
		const m = new World(geometry);
		m.configure('', false, i + 1);
		scene.add(m);
		return m;
	});
	const track = new THREE.LineLoop(
		new THREE.BufferGeometry().setFromPoints(new THREE.EllipseCurve(0, 0, 1, 1).getPoints(192)),
		new THREE.LineBasicMaterial({ color: 0xe1cbad, transparent: true, opacity: 0.33 }),
	);
	scene.add(track);
	const dustGeometry = new THREE.BufferGeometry();
	const positions = [];
	for (let i = 0; i < 1800; i++) {
		const a = Math.random() * 2 * Math.PI,
			r = 1.3 + 1.2 * Math.random();
		positions.push(Math.cos(a) * r, (Math.random() - 0.5) * 0.08, Math.sin(a) * r);
	}
	dustGeometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
	const dust = new THREE.Points(
		dustGeometry,
		new THREE.PointsMaterial({ size: 1.35, transparent: true, opacity: 0.68, color: 0xffddbc }),
	);
	globe.axis.add(dust);
	const sparkGeometry = new THREE.BufferGeometry();
	sparkGeometry.setAttribute(
		'position',
		new THREE.Float32BufferAttribute(
			Array.from({ length: 720 }, () => Math.random() - 0.5),
			3,
		),
	);
	const sparks = new THREE.Points(
		sparkGeometry,
		new THREE.PointsMaterial({ size: 1.9, opacity: 0.64, transparent: true }),
	);
	sparks.position.z = -1200;
	scene.add(sparks);

	const motion = matchMedia('(prefers-reduced-motion: reduce)');
	let paused = motion.matches,
		active = true,
		width = 0,
		height = 0,
		frame,
		time = 0,
		orbit = 0,
		last = 0;
	let spin = 0,
		tilt = 0,
		zoom = 1,
		selected = -1,
		hover = -1,
		drag;
	let files = [],
		labels = [],
		path = null,
		transition = 0;
	const ray = new THREE.Raycaster();
	const clamp = THREE.MathUtils.clamp;
	function render() {
		if (!active || !width || !height || document.hidden) return;
		const browsing = path !== null;
		const satellites = browsing && files.length > 0;
		const small = width <= 760;
		const radius = satellites
			? Math.min(height * 0.186, width * 0.124)
			: Math.min(height * 0.395, width * (small ? 0.206 : 0.159));
		const size = radius * zoom * (1 + transition * 0.33);
		globe.scale.setScalar(size);
		globe.rotateWorld(time, spin, tilt);
		dust.rotation.y = time * 0.042 + spin;
		sparks.scale.set(width * 1.3, height * 1.4, 350);
		sparks.rotation.z = 0.04 * Math.sin(spin + time * 0.04);
		const rx = Math.min(width * (small ? 0.326 : 0.358), height * 1.05);
		const ry = Math.min(height * (small ? 0.31 : 0.341), height * 0.42 - 46);
		track.visible = satellites;
		track.scale.set(rx, ry, 1);
		track.position.z = -320;
		moons.forEach((mesh, i) => {
			mesh.visible = browsing ? i < files.length : i < welcomeMoons.length;
			if (!mesh.visible) return;
			if (!browsing) {
				const moon = welcomeMoons[i];
				const angle = orbit + spin + moon.phase;
				const depth = -Math.sin(angle);
				const scale = moon.size * radius * (1 + depth * 0.12);
				const major = Math.min(2 * radius, width * 0.44);
				const minor = Math.min(1.18 * radius, height / 2 - radius * 0.25);
				mesh.position.set(major * Math.cos(angle), -minor * depth, Math.sqrt(major ** 2 - minor ** 2) * depth);
				mesh.scale.setScalar(scale);
			} else {
				const angle = orbit + spin + Math.PI * 0.5 + (i * TAU) / files.length;
				const x = rx * Math.cos(angle),
					y = ry * Math.sin(angle);
				const z = -Math.sin(angle);
				mesh.position.set(x, y, 320 + z * 120);
				mesh.scale.setScalar(
					Math.max(15, Math.min(44, rx * 0.12, height * 0.062)) *
						(1 + 0.13 * z) *
						(selected === i ? 1.28 : hover === i ? 1.14 : 1),
				);
				const label = labels[i];
				if (drag?.moving === i) {
					mesh.position.set(drag.worldX, drag.worldY, 720);
					mesh.scale.multiplyScalar(0.8);
				}
				label.classList.toggle('target', drag?.target === i);
				const offset = mesh.scale.x + 6;
				const transform = 'translate(-50%,0) translate(' + x + 'px,' + Math.min(-y + offset, height * 0.5 - 40) + 'px)';
				if (label.style.transform !== transform) label.style.transform = transform;
			}
			mesh.rotateWorld(time, spin, tilt);
		});
		renderer.render(scene, camera);
		art.classList.add('live');
	}
	function tick(now) {
		if (now - last >= 1000 / 30) {
			const dt = Math.min(0.25, (now - last) / 1000);
			time += dt;
			// Keep targets still during interaction without stopping the planets' own rotation.
			if (!drag && hover < 0 && !overLabel && !labelLayer.querySelector(':focus-visible')) {
				const period = path === null ? 48 : 72;
				orbit = (orbit + (TAU * dt) / period) % TAU;
			}
			last = now;
			transition = Math.max(0, transition - dt * 2.7);
			render();
		}
		frame = requestAnimationFrame(tick);
	}
	function update() {
		cancelAnimationFrame(frame);
		render();
		if (active && !paused && !document.hidden && width && height) {
			last = performance.now();
			frame = requestAnimationFrame(tick);
		}
	}
	function resize() {
		width = art.clientWidth;
		height = art.clientHeight;
		if (width && height) {
			renderer.setPixelRatio(Math.min(devicePixelRatio, 2, 2200 / width));
			renderer.setSize(width, height, false);
			Object.assign(camera, { left: -width / 2, right: width / 2, top: height / 2, bottom: -height / 2 });
			camera.updateProjectionMatrix();
		}
		update();
	}
	new ResizeObserver(resize).observe(art);
	document.addEventListener('visibilitychange', update);
	motion.onchange = () => {
		paused = motion.matches;
		ready(paused);
		update();
	};
	canvas.addEventListener('webglcontextlost', (e) => {
		e.preventDefault();
		active = false;
		art.classList.remove('live');
		update();
		ready(null);
	});
	canvas.addEventListener('webglcontextrestored', () => {
		active = true;
		ready(paused);
		resize();
	});
	function reset() {
		spin = tilt = orbit = 0;
		zoom = 1;
		render();
	}
	function rotate(dx, dy) {
		spin += dx;
		tilt = clamp(tilt + dy, -0.55, 0.44);
		render();
	}
	function scale(factor) {
		zoom = clamp(zoom * factor, 0.65, files.length ? 1.2 : 1.75);
		render();
	}
	function pick(e) {
		const rect = canvas.getBoundingClientRect();
		ray.setFromCamera(
			{ x: (2 * (e.clientX - rect.left)) / width - 1, y: 1 - (2 * (e.clientY - rect.top)) / height },
			camera,
		);
		const targets = moons.filter((m, i) => m.visible && i !== drag?.moving).map((m) => m.surface);
		const hit = ray.intersectObjects([...targets, globe.surface], false)[0]?.object;
		return hit === globe.surface ? -2 : moons.findIndex((m) => m.surface === hit);
	}
	canvas.onpointerdown = (e) => {
		if (e.button !== 0 || !e.isPrimary) return;
		canvas.setPointerCapture(e.pointerId);
		const i = pick(e);
		drag = {
			x: e.clientX,
			y: e.clientY,
			moved: false,
			source: files[i] && !files[i].folder && files.some((f) => f.folder) ? i : null,
		};
	};
	canvas.onlostpointercapture = (event) => {
		drag = null;
		hover = event.pointerType === 'mouse' ? pick(event) : -1;
		render();
	};
	canvas.onpointerleave = () => {
		hover = -1;
		canvas.classList.remove('point');
	};
	canvas.onpointermove = (e) => {
		if (!e.isPrimary) return;
		if (drag) {
			const dx = e.clientX - drag.x,
				dy = e.clientY - drag.y;
			if (!drag.moved && Math.hypot(dx, dy) < 5) return;
			if (drag.source != null) {
				drag.moved = true;
				drag.moving = drag.source;
				const rect = canvas.getBoundingClientRect();
				drag.worldX = e.clientX - rect.left - width / 2;
				drag.worldY = height / 2 - e.clientY + rect.top;
				const labelIndex = labels.indexOf(document.elementFromPoint(e.clientX, e.clientY)?.closest('button'));
				const hit = labelIndex === -1 ? pick(e) : labelIndex;
				drag.target = files[hit]?.folder ? hit : -1;
				hover = drag.target;
				render();
				return;
			}
			drag = { x: e.clientX, y: e.clientY, moved: true };
			rotate(dx * 0.008, dy * 0.005);
		} else {
			const index = pick(e);
			canvas.classList.toggle('point', index !== -1);
			if (index !== hover) {
				hover = index;
				render();
			}
		}
	};
	canvas.onpointerup = (e) => {
		if (!e.isPrimary || !drag) return;
		if (drag.moved) {
			if (drag.target >= 0) moveFile(files[drag.source], files[drag.target]);
			return;
		}
		const i = pick(e);
		if (path === null) {
			if (i !== -1) {
				rootColor = i === -2 ? 0 : i + 1;
				globe.configure('/', true, rootColor);
				render();
			}
		} else if (i === -2) center();
		else select(i);
	};
	canvas.ondblclick = (e) => {
		const i = pick(e);
		if (i >= 0 && path !== null) open(i);
	};
	canvas.addEventListener(
		'wheel',
		(e) => {
			if (e.ctrlKey || e.metaKey) return;
			e.preventDefault();
			scale(Math.exp(-e.deltaY * 0.001));
		},
		{ passive: false },
	);
	canvas.onkeydown = (e) => {
		const keys = {
			ArrowRight: () => rotate(0.22, 0),
			ArrowLeft: () => rotate(-0.22, 0),
			ArrowDown: () => rotate(0, 0.08),
			ArrowUp: () => rotate(0, -0.08),
			Home: reset,
			'+': () => scale(1.1),
			'=': () => scale(1.1),
			'-': () => scale(0.9),
		};
		if (Object.hasOwn(keys, e.key)) {
			e.preventDefault();
			keys[e.key]();
		}
	};
	resize();
	ready(paused);
	return {
		reset,
		pause() {
			paused = !paused;
			transition = 0;
			ready(paused);
			update();
		},
		highlight(i) {
			selected = i;
			render();
		},
		display(directory, batch, nodes) {
			drag = null;
			overLabel = false;
			if ((directory === null) !== (path === null)) orbit = 0;
			zoom = Math.min(zoom, batch.length ? 1.2 : 1.75);
			if (directory !== path) {
				transition = paused ? 0 : 1;
				zoom = 1;
				globe.configure(directory ?? '/', true, rootColor);
			}
			selected = hover = -1;
			files = batch;
			labels = nodes;
			path = directory;
			moons.forEach((mesh, i) => {
				const item = files[i];
				mesh.configure(item?.href ?? '', item?.folder ?? false, i + 1);
			});
			resize();
		},
	};
}
