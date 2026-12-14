const errors = {
	401: '用户名或密码不正确，请重新登录。',
	403: '没有操作权限。',
	404: '找不到这个文件或文件夹，请刷新目录。',
	405: '已存在同名文件或文件夹。',
	409: '目标目录不存在，请刷新目录。',
	412: '已存在同名文件，未覆盖原文件。',
	413: '文件过大，已超出服务器的上传限制。',
	423: '文件已被锁定，请稍后重试。',
	503: '服务尚未配置，请联系管理员设置 USERNAME 和 PASSWORD。',
	507: '目录内容超出服务器限制，请用 WebDAV 客户端整理目录。',
};

export function checkName(name) {
	if (!name.trim() || name === '.' || name === '..' || /[\\/\x00-\x1f]/.test(name))
		throw new Error('名称无效，请勿使用斜杠或特殊路径。');
	return encodeURIComponent(name);
}

export function client(username, password) {
	const bytes = new TextEncoder().encode(username + ':' + password);
	const authorization = 'Basic ' + btoa(Array.from(bytes, (n) => String.fromCharCode(n)).join(''));
	async function request(method, path, headers = {}, body) {
		const res = await fetch(path, {
			method,
			credentials: 'omit',
			mode: 'same-origin',
			redirect: 'error',
			cache: 'no-store',
			headers: { Authorization: authorization, 'X-WebDAV-UI': '1', ...headers },
			body,
		});
		if (!res.ok) throw new Error(errors[res.status] ?? '请求失败（HTTP ' + res.status + '）');
		return res;
	}
	async function list(path) {
		const response = await request(
			'PROPFIND',
			path,
			{ Depth: '1', 'Content-Type': 'application/xml' },
			'<propfind xmlns="DAV:"><prop><resourcetype/><getcontentlength/><getlastmodified/></prop></propfind>',
		);
		const xml = new DOMParser().parseFromString(await response.text(), 'application/xml');
		if (xml.documentElement.localName !== 'multistatus') throw new Error('无法解析目录。');
		const entries = [];
		for (const item of xml.getElementsByTagNameNS('DAV:', 'response')) {
			const value = (key) => item.getElementsByTagNameNS('DAV:', key)[0]?.textContent;
			const href = value('href');
			if (!href?.startsWith(path) || href === path) continue;
			// Rebuild each URL from a single valid segment, never follow a foreign DAV href.
			const name = decodeURIComponent(href.slice(path.length).replace(/\/$/, ''));
			const folder = item.getElementsByTagNameNS('DAV:', 'collection').length > 0;
			if (
				!name ||
				name === '.' ||
				name === '..' ||
				name.includes('/') ||
				href !== path + encodeURIComponent(name) + (folder ? '/' : '')
			)
				continue;
			entries.push({
				name,
				href,
				folder,
				size: Number(value('getcontentlength')),
				date: new Date(value('getlastmodified')),
			});
		}
		const order = new Intl.Collator('zh-CN', { numeric: true });
		return entries.sort((a, b) => b.folder - a.folder || order.compare(a.name, b.name));
	}
	return {
		list,
		mkdir: (path) => request('MKCOL', path + '/'),
		move: (path, target) => request('MOVE', path, { Destination: location.origin + target, Overwrite: 'F' }),
		remove: (path) => request('DELETE', path),
		upload: (path, file) => request('PUT', path, { 'If-None-Match': '*' }, file),
		download: async (path) => (await request('GET', path)).blob(),
	};
}
