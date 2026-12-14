import { build } from 'esbuild';
import { mkdir, copyFile, readFile } from 'node:fs/promises';

await mkdir('dist', { recursive: true });
for (const name of ['index.html', 'logo.svg', 'night.webp', 'planet.webp']) {
	await copyFile('web/' + name, 'dist/' + name);
}
const licenses = await Promise.all(
	['three', 'lucide'].map((name) => readFile('node_modules/' + name + '/LICENSE', 'utf8')),
);
await build({
	banner: { js: '/*!\n' + licenses.join('\n') + '\n*/' },
	entryPoints: ['web/app.js', 'web/scene.js', 'web/style.css'],
	outdir: 'dist',
	format: 'esm',
	target: 'es2022',
	bundle: true,
	minify: true,
	external: ['/?ui=*'],
});
