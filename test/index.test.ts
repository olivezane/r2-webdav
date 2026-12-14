import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { type Env } from '../src/index.ts';

type Obj = { body: Uint8Array; httpMetadata?: Record<string, string>; customMetadata: Record<string, string> };

function fakeBucket(seed: Record<string, Obj> = {}) {
	let store = new Map(Object.entries(seed));
	return {
		store,
		del: (k: string) => store.delete(k),
		async head(key: string) {
			let o = store.get(key);
			if (o === undefined) return null;
			return {
				key,
				size: o.body.length,
				etag: 'e',
				uploaded: new Date(0),
				customMetadata: o.customMetadata,
				httpMetadata: o.httpMetadata,
				writeHttpMetadata() {},
			};
		},
		async get(key: string, opts?: { range?: Headers }) {
			let o = store.get(key);
			if (o === undefined) return null;
			let range: any = undefined;
			let header = opts?.range?.get?.('Range');
			if (header) {
				let m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
				if (m) {
					if (m[1] === '') range = { suffix: Number(m[2]) };
					else if (m[2] === '') range = { offset: Number(m[1]) };
					else range = { offset: Number(m[1]), length: Number(m[2]) - Number(m[1]) + 1 };
				}
			}
			let slice = o.body;
			if (range) {
				if ('suffix' in range) slice = o.body.slice(Math.max(o.body.length - range.suffix, 0));
				else if (range.length === undefined) slice = o.body.slice(range.offset);
				else slice = o.body.slice(range.offset, range.offset + range.length);
			}
			return {
				key,
				size: o.body.length,
				etag: 'e',
				uploaded: new Date(0),
				customMetadata: o.customMetadata,
				httpMetadata: o.httpMetadata,
				body: slice,
				range,
				writeHttpMetadata() {},
			};
		},
		async put(this: R2Bucket, key: string, value: Uint8Array | ReadableStream, opts?: any) {
			if (opts?.onlyIf?.get('If-None-Match') === '*' && store.has(key)) return null;
			let body = value instanceof Uint8Array ? value : new Uint8Array();
			store.set(key, { body, httpMetadata: opts?.httpMetadata, customMetadata: opts?.customMetadata ?? {} });
			return this.head(key);
		},
		async delete(key: string | string[]) {
			for (const k of Array.isArray(key) ? key : [key]) store.delete(k);
		},
		list(opts: { prefix?: string; cursor?: string } = {}) {
			let objects = [...store.entries()]
				.filter(([k]) => k.startsWith(opts.prefix ?? ''))
				.map(([k, o]) => ({
					key: k,
					size: o.body.length,
					etag: 'e',
					uploaded: new Date(0),
					customMetadata: o.customMetadata,
					httpMetadata: o.httpMetadata,
				}));
			return Promise.resolve({ objects, truncated: false });
		},
	} as unknown as R2Bucket & { store: Map<string, Obj>; del: (k: string) => boolean };
}

const ENV = { USERNAME: 'u', PASSWORD: 'p' } as Env;
const AUTH = 'Basic ' + Buffer.from('u:p').toString('base64');
const BASE = 'https://webdav.ownland.top';

async function call(bucket: R2Bucket, path: string, init: RequestInit = {}) {
	let headers = new Headers(init.headers);
	headers.set('Authorization', AUTH);
	if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/xml');
	return worker.fetch(new Request(`${BASE}${path}`, { ...init, headers }), { ...ENV, bucket }, {} as any);
}

const COLLECTION = { body: new Uint8Array(), customMetadata: { resourcetype: '<collection />' } };

test('漏洞1: 死属性里的元素/CDATA 不再逃逸出属性元素', async () => {
	let forged =
		'<response><href>/FORGED</href><propstat><prop><getcontentlength>999999</getcontentlength></prop></propstat></response>';
	let bucket = fakeBucket({
		'': COLLECTION,
		'a.txt': {
			body: new TextEncoder().encode('hi'),
			customMetadata: {
				'dead_property:DAV%3A:x': JSON.stringify({
					namespaceURI: 'DAV:',
					localName: 'x',
					prefix: null,
					valueXml: forged,
				}),
				'dead_property:DAV%3A:y': JSON.stringify({
					namespaceURI: 'DAV:',
					localName: 'y',
					prefix: null,
					valueXml: '<![CDATA[' + forged + ']]>',
				}),
			},
		},
	});
	let res = await call(bucket, '/a.txt', { method: 'PROPFIND', headers: { Depth: '0' } });
	let body = await res.text();
	assert.equal(res.status, 207);
	assert.ok(!body.includes('<response><href>/FORGED'), '不得出现伪造的 response 元素');
	assert.ok(!body.includes('<![CDATA['), '不得出现 CDATA');
	assert.ok(body.includes('&lt;response&gt;'), '应转义为文本');
});

test('漏洞1b: customMetadata 里的坏 JSON 不再让 PROPFIND 500', async () => {
	let bucket = fakeBucket({
		'': COLLECTION,
		'a.txt': {
			body: new Uint8Array(),
			customMetadata: {
				'dead_property:DAV%3A:bad': '{not json',
				'dead_property:DAV%3A:missing': '{"namespaceURI":"DAV:"}',
			},
		},
	});
	let res = await call(bucket, '/a.txt', { method: 'PROPFIND', headers: { Depth: '0' } });
	assert.equal(res.status, 207);
});

test('漏洞2: 原型链属性名不再 500', async () => {
	let bucket = fakeBucket({ '': COLLECTION, 'a.txt': { body: new Uint8Array(), customMetadata: {} } });
	for (const name of ['constructor', 'toString', 'hasOwnProperty']) {
		let res = await call(bucket, '/a.txt', {
			method: 'PROPFIND',
			headers: { Depth: '0' },
			body: `<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:${name}/></D:prop></D:propfind>`,
		});
		assert.equal(res.status, 207, `${name} 应返回 207`);
	}
});

test('漏洞3: 越界 Range 不再 500,空对象返回 416', async () => {
	let bucket = fakeBucket({ '': COLLECTION, 'empty.txt': { body: new Uint8Array(), customMetadata: {} } });
	let res = await call(bucket, '/empty.txt', { headers: { Range: 'bytes=100-200' } });
	assert.equal(res.status, 416);
	assert.equal(res.headers.get('Content-Range'), 'bytes */0');

	let bucket2 = fakeBucket({
		'': COLLECTION,
		'f.txt': { body: new TextEncoder().encode('hello'), customMetadata: {} },
	});
	let ok = await call(bucket2, '/f.txt', { headers: { Range: 'bytes=0-1' } });
	assert.equal(ok.status, 206);
	assert.equal(ok.headers.get('Content-Range'), 'bytes 0-1/5');
	assert.equal(await ok.text(), 'he');
});

test('漏洞4: Timeout: Infinite 被钳到 24 小时且不再自动 depth:infinity', async () => {
	let bucket = fakeBucket({ '': COLLECTION, sub: COLLECTION, sub2: COLLECTION });
	let body =
		'<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner>me</D:owner></D:lockinfo>';
	let res = await call(bucket, '/sub/', { method: 'LOCK', headers: { Timeout: 'Infinite' }, body });
	// sub/ 已存在,不是新建,所以是 200 不是 201(RFC 4918 §7.3 只给未映射 URL 留 201)
	assert.equal(res.status, 200);
	let xml = await res.text();
	assert.ok(xml.includes('<timeout>Second-86400</timeout>'), `实际: ${xml}`);
	assert.ok(!xml.includes('Infinite'), '不得再出现 Infinite');
	assert.ok(xml.includes('<depth>infinity</depth>'), 'RFC 4918 要求 LOCK 无 Depth 头时默认 infinity,此处保持不变');

	// 带命名空间前缀的 lockinfo 现在也应被接受
	let prefixed = await call(bucket, '/sub2/', {
		method: 'LOCK',
		headers: { Timeout: 'Second-60' },
		body: body.replaceAll('D:', 'Z:').replace('xmlns:D=', 'xmlns:Z='),
	});
	assert.equal(prefixed.status, 200);
});

test('漏洞6: 元数据超限返回 507 且不写坏对象', async () => {
	let bucket = fakeBucket({ '': COLLECTION, 'a.txt': { body: new TextEncoder().encode('x'), customMetadata: {} } });
	let props = '';
	for (let i = 0; i < 200; i++) props += `<Z:p${i}>${'A'.repeat(200)}</Z:p${i}>`;
	let res = await call(bucket, '/a.txt', {
		method: 'PROPPATCH',
		body: `<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:" xmlns:Z="urn:z"><D:set><D:prop>${props}</D:prop></D:set></D:propertyupdate>`,
	});
	assert.equal(res.status, 507);
	let stored = (bucket as any).store.get('a.txt');
	assert.equal(Object.keys(stored.customMetadata).length, 0, '超限时不应写入任何属性');

	// 正常量级仍然成功
	let small = await call(bucket, '/a.txt', {
		method: 'PROPPATCH',
		body: `<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:" xmlns:Z="urn:z"><D:set><D:prop><Z:ok>yes</Z:ok></D:prop></D:set></D:propertyupdate>`,
	});
	assert.equal(small.status, 207);
	assert.ok((bucket as any).store.get('a.txt').customMetadata['dead_property:urn%3Az:ok']);
});

test('漏洞4b: 锁数量上限 20', async () => {
	let bucket = fakeBucket({ '': COLLECTION, 'a.txt': { body: new Uint8Array(), customMetadata: {} } });
	let body =
		'<?xml version="1.0"?><lockinfo xmlns="DAV:"><lockscope><shared/></lockscope><locktype><write/></locktype></lockinfo>';
	for (let i = 0; i < 25; i++) {
		let res = await call(bucket, '/a.txt', { method: 'LOCK', headers: { Timeout: 'Second-60' }, body });
		assert.equal(res.status, 200, `第 ${i} 次 LOCK 返回 ${res.status}`);
	}
	let records = JSON.parse((bucket as any).store.get('a.txt').customMetadata['lock_records']);
	assert.ok(records.length <= 20, `锁记录应被裁剪,实际 ${records.length}`);
});

test('漏洞5: CORS 不再反射任意 Origin', async () => {
	let bucket = fakeBucket({ '': COLLECTION });
	let evil = await call(bucket, '/', { headers: { Origin: 'https://evil.example' } });
	assert.equal(evil.headers.get('Access-Control-Allow-Origin'), '*');
	assert.equal(evil.headers.get('Access-Control-Allow-Credentials'), 'false');
	let self = await call(bucket, '/', { headers: { Origin: BASE } });
	assert.equal(self.headers.get('Access-Control-Allow-Origin'), BASE);
});

test('顶层兜底: 未捕获异常返回 500 而不是抛出去', async () => {
	let bucket = fakeBucket();
	(bucket as any).head = async () => {
		throw new Error('boom');
	};
	let res = await call(bucket, '/a.txt', { method: 'PROPFIND', headers: { Depth: '0' } });
	assert.equal(res.status, 500);
});

test('RFC 4918 §15.1/§15.6: getetag 带引号、creationdate 为 RFC 3339、displayname 是资源名', async () => {
	let bucket = fakeBucket({ '': COLLECTION, 'a.txt': { body: new Uint8Array(), customMetadata: {} } });
	let res = await call(bucket, '/a.txt', { method: 'PROPFIND', headers: { Depth: '0' } });
	let body = await res.text();
	// 值会过 escapeXml,引号可被转义;XML 解析后仍是 "e"
	assert.match(body, /<getetag>(?:"|&quot;)e(?:"|&quot;)<\/getetag>/);
	assert.match(body, /<creationdate>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z<\/creationdate>/);
	assert.ok(body.includes('<displayname>a.txt</displayname>'), body);
});

test('RFC 9110 §15.4.5: GET 返回 ETag 与 Last-Modified', async () => {
	let bucket = fakeBucket({
		'': COLLECTION,
		'a.txt': { body: new TextEncoder().encode('hi'), customMetadata: {} },
	});
	let res = await call(bucket, '/a.txt');
	assert.equal(res.status, 200);
	assert.equal(res.headers.get('ETag'), '"e"');
	assert.equal(res.headers.get('Last-Modified'), new Date(0).toUTCString());
});

test('RFC 4918 §9.7.2: PUT 到已存在的 collection 返回 405 且不破坏目录', async () => {
	let bucket = fakeBucket({
		'': COLLECTION,
		dir: COLLECTION,
		'dir/x.txt': { body: new TextEncoder().encode('x'), customMetadata: {} },
	});
	let res = await call(bucket, '/dir', { method: 'PUT', body: 'boom' });
	assert.equal(res.status, 405);
	assert.ok(res.headers.get('Allow')?.includes('PUT'));
	assert.equal((bucket as any).store.get('dir').customMetadata.resourcetype, '<collection />');
	assert.ok((bucket as any).store.has('dir/x.txt'));
});

test('RFC 9110 §15.5.6: 405 带 Allow', async () => {
	let bucket = fakeBucket({ '': COLLECTION, dir: COLLECTION });
	let res = await call(bucket, '/dir/', { method: 'MKCOL' });
	assert.equal(res.status, 405);
	assert.ok(res.headers.get('Allow')?.includes('MKCOL'));
});

test('RFC 4918 §9.1/§9.2: 非 DAV: 命名空间的请求体返回 400', async () => {
	let bucket = fakeBucket({ '': COLLECTION, 'a.txt': { body: new Uint8Array(), customMetadata: {} } });
	let propfind = await call(bucket, '/', {
		method: 'PROPFIND',
		headers: { Depth: '0' },
		body: '<propfind xmlns="urn:evil"><allprop/></propfind>',
	});
	assert.equal(propfind.status, 400);
	let proppatch = await call(bucket, '/a.txt', {
		method: 'PROPPATCH',
		body: '<propertyupdate xmlns="urn:evil"><set><prop><x>1</x></prop></set></propertyupdate>',
	});
	assert.equal(proppatch.status, 400);
});

test('RFC 4918 §10.4: If 头里的 ETag 条件生效', async () => {
	let bucket = fakeBucket({
		'': COLLECTION,
		'a.txt': { body: new TextEncoder().encode('x'), customMetadata: {} },
	});
	let stale = await call(bucket, '/a.txt', { method: 'PUT', body: 'y', headers: { If: '(["nope"])' } });
	assert.equal(stale.status, 412);
	let fresh = await call(bucket, '/a.txt', { method: 'PUT', body: 'y', headers: { If: '(["e"])' } });
	assert.equal(fresh.status, 204);
	let negated = await call(bucket, '/a.txt', { method: 'PUT', body: 'z', headers: { If: '(Not ["e"])' } });
	assert.equal(negated.status, 412);
});

test('RFC 4918 §9.8.4: COPY 覆盖 collection 时目标成员被清空而不是合并', async () => {
	let bucket = fakeBucket({
		'': COLLECTION,
		src: COLLECTION,
		'src/a.txt': { body: new TextEncoder().encode('a'), customMetadata: {} },
		dst: COLLECTION,
		'dst/stale.txt': { body: new TextEncoder().encode('s'), customMetadata: {} },
	});
	let res = await call(bucket, '/src', {
		method: 'COPY',
		headers: { Destination: `${BASE}/dst`, Depth: 'infinity' },
	});
	assert.equal(res.status, 204);
	assert.ok((bucket as any).store.has('dst/a.txt'));
	assert.ok(!(bucket as any).store.has('dst/stale.txt'));
});

test('RFC 4918 §10.6: 非法 Overwrite 值返回 400', async () => {
	let bucket = fakeBucket({ '': COLLECTION, 'a.txt': { body: new Uint8Array(), customMetadata: {} } });
	let res = await call(bucket, '/a.txt', {
		method: 'COPY',
		headers: { Destination: `${BASE}/b.txt`, Overwrite: 'yes' },
	});
	assert.equal(res.status, 400);
});

test('RFC 4918 §9.10.2: 刷新锁不回 Lock-Token,并回报 Timeout', async () => {
	let bucket = fakeBucket({ '': COLLECTION, 'a.txt': { body: new Uint8Array(), customMetadata: {} } });
	let body =
		'<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockinfo>';
	// a.txt 已存在,加锁成功是 200;201 留给 LOCK 顺手建出来的资源
	let locked = await call(bucket, '/a.txt', { method: 'LOCK', body });
	assert.equal(locked.status, 200);
	let token = locked.headers.get('Lock-Token');
	assert.equal(locked.headers.get('Timeout'), 'Second-3600');
	assert.ok(token);

	let refreshed = await call(bucket, '/a.txt', { method: 'LOCK', headers: { If: `(${token})` } });
	assert.equal(refreshed.status, 200);
	assert.equal(refreshed.headers.get('Lock-Token'), null);
	assert.ok((await refreshed.text()).includes('<lockdiscovery>'));
});

test('RFC 4918 §7.3: LOCK 未映射的 URL 会建出空资源,回 201', async () => {
	let bucket = fakeBucket({ '': COLLECTION });
	let body =
		'<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockinfo>';
	let res = await call(bucket, '/fresh.txt', { method: 'LOCK', body });
	assert.equal(res.status, 201);
	assert.ok((bucket as any).store.has('fresh.txt'), '未映射的 URL 应被建成空资源');
	assert.ok(res.headers.get('Lock-Token'));
});

test('漏洞7: 未设置 USERNAME/PASSWORD 时返回 503,不再接受固定口令', async () => {
	let bucket = fakeBucket({
		'': COLLECTION,
		'secret.txt': { body: new TextEncoder().encode('s'), customMetadata: {} },
	});
	let fixed = 'Basic ' + Buffer.from('undefined:undefined').toString('base64');
	let res = await worker.fetch(
		new Request(`${BASE}/secret.txt`, { headers: { Authorization: fixed } }),
		{ bucket } as unknown as Env,
		{} as any,
	);
	assert.equal(res.status, 503);
	let anon = await worker.fetch(new Request(`${BASE}/secret.txt`), { bucket } as unknown as Env, {} as any);
	assert.equal(anon.status, 503);
});

test('漏洞8: 桶元数据里的 resourcetype/死属性名不再注入 PROPFIND', async () => {
	let forged =
		'</resourcetype></prop></propstat></response><response><href>/forged</href><propstat><prop><getcontentlength>1</getcontentlength></prop></propstat></response><response><propstat><prop><resourcetype>';
	let bucket = fakeBucket({
		'': COLLECTION,
		'x.txt': { body: new Uint8Array([1]), customMetadata: { resourcetype: forged } },
		'y.txt': {
			body: new Uint8Array([1]),
			customMetadata: {
				'dead_property:d': JSON.stringify({ namespaceURI: '', localName: forged, prefix: 'p', valueXml: '' }),
			},
		},
	});
	for (let path of ['/x.txt', '/y.txt']) {
		let res = await call(bucket, path, { method: 'PROPFIND', headers: { Depth: '0' } });
		let body = await res.text();
		assert.equal(res.status, 207);
		assert.equal((body.match(/<response>/g) ?? []).length, 1);
		assert.ok(!body.includes('/forged'));
	}
});

test('漏洞9: MOVE 到源的祖先返回 409 且不删除源树', async () => {
	let bucket = fakeBucket({
		'': COLLECTION,
		a: COLLECTION,
		'a/b.txt': { body: new TextEncoder().encode('x'), customMetadata: {} },
	});
	let res = await call(bucket, '/a/b.txt', {
		method: 'MOVE',
		headers: { Destination: `${BASE}/a`, Overwrite: 'T' },
	});
	assert.equal(res.status, 409);
	assert.deepEqual([...bucket.store.keys()].sort(), ['', 'a', 'a/b.txt']);
});

test('漏洞10: 非 Latin-1 口令不再让请求 500', async () => {
	let bucket = fakeBucket({ '': COLLECTION });
	let auth = 'Basic ' + Buffer.from('u:密码').toString('base64');
	let res = await worker.fetch(
		new Request(`${BASE}/`, { method: 'PROPFIND', headers: { Authorization: auth, Depth: '0' } }),
		{ USERNAME: 'u', PASSWORD: '密码', bucket } as unknown as Env,
		{} as any,
	);
	assert.equal(res.status, 207);
});

test('漏洞11: DELETE 根目录不再清空整个桶', async () => {
	let bucket = fakeBucket({
		'': COLLECTION,
		'a.txt': { body: new TextEncoder().encode('a'), customMetadata: {} },
	});
	let res = await call(bucket, '/', { method: 'DELETE' });
	assert.equal(res.status, 403);
	assert.deepEqual([...bucket.store.keys()].sort(), ['', 'a.txt']);
});

test('漏洞12: Depth: infinity 超限返回 507 而不是无限展开', async () => {
	let seed: Record<string, { body: Uint8Array; customMetadata: Record<string, string> }> = { '': COLLECTION };
	for (let i = 0; i < 5001; i++) seed[`f${i}`] = { body: new Uint8Array(), customMetadata: {} };
	let bucket = fakeBucket(seed);
	let res = await call(bucket, '/', { method: 'PROPFIND', headers: { Depth: 'infinity' } });
	assert.equal(res.status, 507);
});

test('网页只占用根路径的 HTML 请求和明确指定的静态资源', async () => {
	const bucket = fakeBucket({ 'app.js': { body: new TextEncoder().encode('private'), customMetadata: {} } });
	const env = { ...ENV, bucket, ASSETS: { fetch: async (url: URL) => new Response(url.pathname) } } as unknown as Env;
	const get = (path: string, headers: Record<string, string> = {}) =>
		worker.fetch(new Request(BASE + path, { headers }), env, {} as any);
	const page = await get('/', { Accept: 'text/html' });
	assert.equal(await page.text(), '/index.html');
	assert.match(page.headers.get('Content-Security-Policy')!, /frame-ancestors 'none'/);
	assert.equal(await (await get('/?ui=app.js')).text(), '/app.js');
	for (const path of ['/', '/?ui=secret', '/app.js', '/file?ui=app.js']) {
		const result = await get(path);
		assert.equal(result.status, 401);
		assert.match(result.headers.get('WWW-Authenticate')!, /Basic/);
	}
	assert.equal((await get('/', { 'X-WebDAV-UI': '1' })).headers.get('WWW-Authenticate'), null);
	const file = await get('/app.js', { Authorization: AUTH, Accept: 'text/html' });
	assert.equal(await file.text(), 'private');
	assert.match(file.headers.get('Content-Security-Policy')!, /sandbox/);
	const listing = await worker.fetch(
		new Request(BASE + '/', { method: 'PROPFIND', headers: { Authorization: AUTH, Depth: '1', Accept: 'text/html' } }),
		env,
		{} as any,
	);
	assert.equal(listing.status, 207);
	assert.match(await listing.text(), /<href>\/app.js<\/href>/);
});

test('条件上传失败返回 412，不能误报为写入成功', async () => {
	const bucket = fakeBucket({ file: { body: new Uint8Array([7]), customMetadata: {} } });
	const res = await call(bucket, '/file', { method: 'PUT', headers: { 'If-None-Match': '*' }, body: 'test' });
	assert.equal(res.status, 412);
	assert.deepEqual(bucket.store.get('file')?.body, new Uint8Array([7]));
});
