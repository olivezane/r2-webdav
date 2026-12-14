/**
 * Welcome to Cloudflare Workers! This is your first worker.
 *
 * - Run `npm run dev` in your terminal to start a development server
 * - Open a browser tab at http://localhost:8787/ to see your worker in action
 * - Run `npm run deploy` to publish your worker
 *
 * Learn more at https://developers.cloudflare.com/workers/
 */

import { DOMParser } from '@xmldom/xmldom';

export interface Env {
	// Example binding to R2. Learn more at https://developers.cloudflare.com/workers/runtime-apis/r2/
	bucket: R2Bucket;
	ASSETS?: Fetcher;

	// Variables defined in the "Environment Variables" section of the Wrangler CLI or dashboard
	USERNAME: string;
	PASSWORD: string;
}

async function* listAll(bucket: R2Bucket, prefix: string, isRecursive: boolean = false) {
	let cursor: string | undefined = undefined;
	do {
		var r2_objects = await bucket.list({
			prefix: prefix,
			delimiter: isRecursive ? undefined : '/',
			cursor: cursor,
			// @ts-ignore https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#r2listoptions
			include: ['httpMetadata', 'customMetadata'],
		});

		for (let object of r2_objects.objects) {
			yield object;
		}

		if (r2_objects.truncated) {
			cursor = r2_objects.cursor;
		}
	} while (r2_objects.truncated);
}

type DavProperties = {
	creationdate: string | undefined;
	displayname: string | undefined;
	getcontentlanguage: string | undefined;
	getcontentlength: string | undefined;
	getcontenttype: string | undefined;
	getetag: string | undefined;
	getlastmodified: string | undefined;
	resourcetype: string;
	supportedlock: string;
	lockdiscovery: string;
};

type LockDetails = {
	token: string;
	owner: string | undefined;
	scope: 'exclusive' | 'shared';
	depth: '0' | 'infinity';
	timeout: string;
	expiresAt: number;
	root: string;
};

type DeadProperty = {
	namespaceURI: string;
	localName: string;
	prefix: string | null;
	valueXml: string;
};

type PropfindRequest =
	| {
			mode: 'allprop';
	  }
	| {
			mode: 'propname';
	  }
	| {
			mode: 'prop';
			properties: DeadProperty[];
	  };

type ProppatchOperation = {
	action: 'set' | 'remove';
	property: DeadProperty;
};

const DEFAULT_LOCK_TIMEOUT = 3600;
// shared 锁不限制操作,把它当续期通道会让单对象无限增长至 metadata 上限
const MAX_LOCK_TIMEOUT = 24 * 60 * 60;
const MAX_LOCKS_PER_RESOURCE = 20;
// 整个 customMetadata 会被 worker 序列化成 header,R2 的上限是 8KB;留出余量避免边界写入失败
const MAX_CUSTOM_METADATA_BYTES = 7000;
const VALID_LOCK_DEPTHS = ['0', 'infinity'] as const;
const LOCK_METADATA_KEYS = [
	'lock_token',
	'lock_owner',
	'lock_scope',
	'lock_depth',
	'lock_timeout',
	'lock_expires_at',
	'lock_root',
	'lock_records',
];
const INTERNAL_DELETE_FORWARD_HEADERS = ['If', 'Lock-Token'] as const;
const RAW_XML_DAV_PROPERTIES = new Set(['resourcetype', 'supportedlock', 'lockdiscovery']);
const DAV_NAMESPACE = 'DAV:';
const DEAD_PROPERTY_PREFIX = 'dead_property:';
// 单次 PROPFIND 最多展开的成员数,防止大桶把响应体撑爆
const MAX_PROPFIND_RESPONSES = 5000;
const LOCK_RECORDS_METADATA_KEY = 'lock_records';

function escapeXml(value: string): string {
	return value
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&apos;');
}

// entity-tag 必须带双引号(RFC 9110 §8.8.3),R2 给的是裸 opaque-tag
function formatEtag(etag: string): string {
	return `"${etag}"`;
}

// RFC 4918 §15.2: displayname 是资源名,不是 Content-Disposition
function getDisplayName(key: string): string | undefined {
	let name = key.split('/').pop() ?? '';
	return name === '' ? undefined : name;
}

// RFC 9110 §15.5.6: 405 必须带 Allow
function methodNotAllowed(): Response {
	return new Response('Method Not Allowed', { status: 405, headers: { Allow: SUPPORT_METHODS.join(', ') } });
}

// RFC 4918 §10.6: Overwrite 只允许 T/F,其它值按 400 拒绝
function parseOverwriteHeader(request: Request): boolean | null {
	let value = request.headers.get('Overwrite');
	if (value === null || value === 'T') {
		return true;
	}
	return value === 'F' ? false : null;
}

function getResourceHref(key: string, isCollection: boolean): string {
	const encodeHrefPath = (href: string): string => {
		if (href === '/') {
			return '/';
		}
		return href
			.split('/')
			.map((segment, index) => (index === 0 ? segment : encodeURIComponent(segment)))
			.join('/');
	};

	if (key === '') {
		return '/';
	}
	return encodeHrefPath(`/${key + (isCollection ? '/' : '')}`);
}

function decodeResourcePath(pathname: string): string {
	let resourcePath = pathname.slice(1);
	resourcePath = resourcePath.endsWith('/') ? resourcePath.slice(0, -1) : resourcePath;
	if (resourcePath === '') {
		return '';
	}
	return resourcePath
		.split('/')
		.map((segment) => {
			try {
				return decodeURIComponent(segment);
			} catch {
				return segment;
			}
		})
		.join('/');
}

function getParentPath(resourcePath: string): string {
	let normalizedPath = resourcePath.endsWith('/') ? resourcePath.slice(0, -1) : resourcePath;
	return normalizedPath.split('/').slice(0, -1).join('/');
}

async function hasCollectionResource(bucket: R2Bucket, resourcePath: string): Promise<boolean> {
	if (resourcePath === '') {
		return true;
	}

	let resource = await bucket.head(resourcePath);
	if (resource !== null) {
		return resource.customMetadata?.resourcetype === '<collection />';
	}

	let descendants = await bucket.list({
		prefix: resourcePath + '/',
		limit: 1,
	});
	return descendants.objects.length > 0;
}

function parseDestinationPath(destinationHeader: string, requestUrl: string): string | null {
	try {
		let destinationUrl = new URL(destinationHeader, requestUrl);
		if (destinationUrl.origin !== new URL(requestUrl).origin) {
			return null;
		}
		return decodeResourcePath(destinationUrl.pathname);
	} catch {
		return null;
	}
}

function isSameOrDescendantPath(resourcePath: string, destinationPath: string): boolean {
	if (destinationPath === resourcePath) {
		return true;
	}
	if (resourcePath === '') {
		return destinationPath !== '';
	}
	return destinationPath.startsWith(`${resourcePath}/`);
}

function createdResponse(
	resourcePath: string,
	isCollection: boolean,
	body: BodyInit | null = '',
	headers: HeadersInit = {},
): Response {
	let responseHeaders = new Headers(headers);
	responseHeaders.set('Location', getResourceHref(resourcePath, isCollection));
	return new Response(body, {
		status: 201,
		headers: responseHeaders,
	});
}

function renderDavProperty(propName: string, value: string): string {
	let content = RAW_XML_DAV_PROPERTIES.has(propName) ? value : escapeXml(value);
	return `<${propName}>${content}</${propName}>`;
}

function serializeNodeChildren(node: Node): string {
	let xml = '';
	for (let child = node.firstChild; child !== null; child = child.nextSibling) {
		xml += child.toString();
	}
	return xml;
}

function getDeadPropertyKey(namespaceURI: string, localName: string): string {
	return `${DEAD_PROPERTY_PREFIX}${encodeURIComponent(namespaceURI)}:${encodeURIComponent(localName)}`;
}

function getDeadProperty(
	metadata: Record<string, string> | undefined,
	namespaceURI: string,
	localName: string,
): DeadProperty | null {
	let value = metadata?.[getDeadPropertyKey(namespaceURI, localName)];
	if (value === undefined) {
		return null;
	}
	return parseDeadProperty(value);
}

function getDeadProperties(metadata: Record<string, string> | undefined): DeadProperty[] {
	if (metadata === undefined) {
		return [];
	}
	let properties: DeadProperty[] = [];
	for (const [key, value] of Object.entries(metadata)) {
		if (!key.startsWith(DEAD_PROPERTY_PREFIX)) {
			continue;
		}
		let property = parseDeadProperty(value);
		if (property !== null) {
			properties.push(property);
		}
	}
	return properties;
}

// R2 里的 customMetadata 是外部可控数据(且是历史写入的),解析失败必须降级为跳过,而不是让整个 PROPFIND 500。
function parseDeadProperty(value: string): DeadProperty | null {
	try {
		let parsed = JSON.parse(value) as unknown;
		if (parsed === null || typeof parsed !== 'object') {
			return null;
		}
		let property = parsed as Partial<DeadProperty>;
		if (
			typeof property.namespaceURI !== 'string' ||
			typeof property.localName !== 'string' ||
			typeof property.valueXml !== 'string' ||
			// != null 同时接受 null 与缺失(null 表示无前缀),兼容历史写入的数据
			(property.prefix != null && typeof property.prefix !== 'string')
		) {
			return null;
		}
		if (!isValidXmlTagName(property.localName)) {
			return null;
		}
		if (property.prefix != null && !isValidXmlTagName(property.prefix)) {
			return null;
		}
		return {
			namespaceURI: property.namespaceURI,
			localName: property.localName,
			prefix: property.prefix ?? null,
			valueXml: property.valueXml,
		};
	} catch {
		return null;
	}
}

// 死属性只允许承载文本。元素、注释、PI、CDATA 都放行的话,攻击者就能闭合当前标签、伪造同级的 <response> 块。
function sanitizeValueXml(valueXml: string): string {
	if (valueXml === '') {
		return '';
	}
	let document = parseXmlDocument(`<wrapper>${valueXml}</wrapper>`);
	if (document === null) {
		// 解析不了的内容一律当纯文本输出,不回退到原始字节
		return escapeXml(valueXml);
	}
	let text = '';
	for (let child = document.documentElement.firstChild; child !== null; child = child.nextSibling) {
		if (child.nodeType === 3 || child.nodeType === 4) {
			text += child.nodeValue ?? '';
		}
	}
	return escapeXml(text);
}

function renderPropertyElement(property: DeadProperty): string {
	let qualifiedName = property.prefix ? `${property.prefix}:${property.localName}` : property.localName;
	let namespaceDeclaration =
		property.namespaceURI === ''
			? ' xmlns=""'
			: property.prefix
				? ` xmlns:${property.prefix}="${escapeXml(property.namespaceURI)}"`
				: ` xmlns="${escapeXml(property.namespaceURI)}"`;
	return `<${qualifiedName}${namespaceDeclaration}>${sanitizeValueXml(property.valueXml)}</${qualifiedName}>`;
}

function renderEmptyPropertyElement(property: DeadProperty): string {
	let qualifiedName = property.prefix ? `${property.prefix}:${property.localName}` : property.localName;
	let namespaceDeclaration =
		property.namespaceURI === ''
			? ' xmlns=""'
			: property.prefix
				? ` xmlns:${property.prefix}="${escapeXml(property.namespaceURI)}"`
				: ` xmlns="${escapeXml(property.namespaceURI)}"`;
	return `<${qualifiedName}${namespaceDeclaration} />`;
}

function getElementProperty(element: Element): DeadProperty | null {
	if (element.prefix && (element.namespaceURI === null || element.namespaceURI === '')) {
		return null;
	}
	return {
		namespaceURI: element.namespaceURI ?? '',
		localName: element.localName,
		prefix: element.prefix,
		valueXml: sanitizeValueXml(serializeNodeChildren(element)),
	};
}

function parseXmlDocument(body: string): Document | null {
	let errors: string[] = [];
	let document = new DOMParser({
		errorHandler: {
			warning: () => {},
			error: (message) => errors.push(message),
			fatalError: (message) => errors.push(message),
		},
	}).parseFromString(body, 'application/xml');
	if (errors.length > 0) {
		return null;
	}
	return document;
}

function getChildElements(element: Element): Element[] {
	let children: Element[] = [];
	for (let child = element.firstChild; child !== null; child = child.nextSibling) {
		if (child.nodeType === child.ELEMENT_NODE) {
			children.push(child as Element);
		}
	}
	return children;
}

function parsePropfindRequest(body: string): PropfindRequest | null {
	if (body.trim() === '') {
		return { mode: 'allprop' };
	}
	let document = parseXmlDocument(body);
	if (
		document === null ||
		document.documentElement.localName.toLowerCase() !== 'propfind' ||
		document.documentElement.namespaceURI !== DAV_NAMESPACE
	) {
		return null;
	}
	// 结构元素必须在 DAV: 命名空间;prop 里的属性元素本身可以是任意命名空间
	let propfindChildren = getChildElements(document.documentElement).filter(
		(child) => child.namespaceURI === DAV_NAMESPACE,
	);
	if (propfindChildren.some((child) => child.localName.toLowerCase() === 'propname')) {
		return { mode: 'propname' };
	}
	let propElement = propfindChildren.find((child) => child.localName.toLowerCase() === 'prop');
	if (propElement !== undefined) {
		let properties = getChildElements(propElement).map(getElementProperty);
		if (properties.some((property) => property === null)) {
			return null;
		}
		return {
			mode: 'prop',
			properties: properties as DeadProperty[],
		};
	}
	if (propfindChildren.some((child) => child.localName.toLowerCase() === 'allprop')) {
		return { mode: 'allprop' };
	}
	return null;
}

function parseProppatchRequest(body: string): { operations: ProppatchOperation[] } | null {
	let document = parseXmlDocument(body);
	if (
		document === null ||
		document.documentElement.localName.toLowerCase() !== 'propertyupdate' ||
		document.documentElement.namespaceURI !== DAV_NAMESPACE
	) {
		return null;
	}
	let operations: ProppatchOperation[] = [];
	for (const actionElement of getChildElements(document.documentElement).filter(
		(child) => child.namespaceURI === DAV_NAMESPACE,
	)) {
		let action = actionElement.localName.toLowerCase();
		if (action !== 'set' && action !== 'remove') {
			continue;
		}
		let propElement = getChildElements(actionElement).find(
			(child) => child.localName.toLowerCase() === 'prop' && child.namespaceURI === DAV_NAMESPACE,
		);
		if (propElement === undefined) {
			continue;
		}
		for (const propertyElement of getChildElements(propElement)) {
			let property = getElementProperty(propertyElement);
			if (property === null) {
				return null;
			}
			operations.push({ action, property });
		}
	}
	return { operations };
}

function getSupportedLock(): string {
	return [
		'<lockentry><lockscope><exclusive /></lockscope><locktype><write /></locktype></lockentry>',
		'<lockentry><lockscope><shared /></lockscope><locktype><write /></locktype></lockentry>',
	].join('');
}

function determineLockDepth(
	resourceType: string | undefined,
	depthHeader: (typeof VALID_LOCK_DEPTHS)[number] | null,
): '0' | 'infinity' {
	if (resourceType === '<collection />') {
		return depthHeader ?? 'infinity';
	}
	return depthHeader === 'infinity' ? 'infinity' : '0';
}

function normalizeLockToken(lockToken: string): string {
	return lockToken
		.trim()
		.replace(/^<|>$/g, '')
		.replace(/^(?:urn:uuid:|opaquelocktoken:)/, '');
}

function normalizeLockDetails(lockDetails: Partial<LockDetails> & Pick<LockDetails, 'token'>): LockDetails | null {
	let expiresAt = Number(lockDetails.expiresAt ?? 0);
	if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
		expiresAt = Date.now() + DEFAULT_LOCK_TIMEOUT * 1000;
	}
	if (expiresAt <= Date.now()) {
		return null;
	}

	return {
		token: lockDetails.token,
		owner: lockDetails.owner,
		scope: lockDetails.scope === 'shared' ? 'shared' : 'exclusive',
		depth: lockDetails.depth === 'infinity' ? 'infinity' : '0',
		timeout: lockDetails.timeout ?? `Second-${DEFAULT_LOCK_TIMEOUT}`,
		expiresAt,
		root: lockDetails.root ?? '/',
	};
}

function getLockDetails(customMetadata: Record<string, string> | undefined): LockDetails[] {
	let records = customMetadata?.[LOCK_RECORDS_METADATA_KEY];
	if (records !== undefined) {
		try {
			let parsed = JSON.parse(records);
			if (Array.isArray(parsed)) {
				return parsed.flatMap((lockDetails) => {
					if (lockDetails && typeof lockDetails === 'object' && typeof lockDetails.token === 'string') {
						let normalized = normalizeLockDetails(lockDetails as Partial<LockDetails> & Pick<LockDetails, 'token'>);
						return normalized === null ? [] : [normalized];
					}
					return [];
				});
			}
		} catch {}
	}

	let token = customMetadata?.lock_token;
	if (token === undefined) {
		return [];
	}

	let normalized = normalizeLockDetails({
		token,
		owner: customMetadata?.lock_owner,
		scope: customMetadata?.lock_scope === 'shared' ? 'shared' : 'exclusive',
		depth: customMetadata?.lock_depth === 'infinity' ? 'infinity' : '0',
		timeout: customMetadata?.lock_timeout ?? `Second-${DEFAULT_LOCK_TIMEOUT}`,
		expiresAt: Number(customMetadata?.lock_expires_at ?? 0),
		root: customMetadata?.lock_root ?? '/',
	});
	return normalized === null ? [] : [normalized];
}

function getLockDiscovery(lockDetails: LockDetails | LockDetails[]): string {
	let lockDetailList = Array.isArray(lockDetails) ? lockDetails : [lockDetails];
	return lockDetailList
		.map(
			(lockDetail) =>
				`<activelock><locktype><write /></locktype><lockscope><${lockDetail.scope} /></lockscope><depth>${lockDetail.depth}</depth>${lockDetail.owner ? `<owner>${escapeXml(lockDetail.owner)}</owner>` : ''}<timeout>${escapeXml(lockDetail.timeout)}</timeout><locktoken><href>urn:uuid:${escapeXml(lockDetail.token)}</href></locktoken><lockroot><href>${escapeXml(lockDetail.root)}</href></lockroot></activelock>`,
		)
		.join('');
}

function stripLockMetadata(customMetadata: Record<string, string> | undefined): Record<string, string> {
	let metadata = customMetadata ? { ...customMetadata } : {};
	for (const key of LOCK_METADATA_KEYS) {
		delete metadata[key];
	}
	return metadata;
}

function withLockMetadata(
	customMetadata: Record<string, string> | undefined,
	lockDetails: LockDetails | LockDetails[],
): Record<string, string> {
	let lockDetailList = Array.isArray(lockDetails) ? lockDetails : [lockDetails];
	if (lockDetailList.length === 0) {
		return stripLockMetadata(customMetadata);
	}
	// 锁记录是按对象存储的,超过 R2 metadata 上限后写入会整对象失败 → 只保留最新的一批
	let cappedLockDetails = lockDetailList.slice(-MAX_LOCKS_PER_RESOURCE);
	return {
		...stripLockMetadata(customMetadata),
		[LOCK_RECORDS_METADATA_KEY]: JSON.stringify(cappedLockDetails),
	};
}

function getPreservedCustomMetadata(customMetadata: Record<string, string> | undefined): Record<string, string> {
	let lockDetails = getLockDetails(customMetadata);
	if (lockDetails.length === 0) {
		return stripLockMetadata(customMetadata);
	}
	return withLockMetadata(customMetadata, lockDetails);
}

// 超限时写入会让整个对象更新失败(不仅是元数据),所以写入前先按字节预判。
// shortcut: 按 JSON+header 粗估,不精确对齐 R2 的内部计算方式。
function estimateCustomMetadataBytes(customMetadata: Record<string, string>): number {
	let encoder = new TextEncoder();
	return (
		encoder.encode(JSON.stringify(customMetadata)).length +
		Object.entries(customMetadata).reduce((total, [key, value]) => total + key.length + value.length, 0)
	);
}

function fitsCustomMetadata(customMetadata: Record<string, string>): boolean {
	return estimateCustomMetadataBytes(customMetadata) <= MAX_CUSTOM_METADATA_BYTES;
}

function shrinkCustomMetadataToFit(customMetadata: Record<string, string>): Record<string, string> {
	if (fitsCustomMetadata(customMetadata)) {
		return customMetadata;
	}
	let deadPropertyKeys = Object.keys(customMetadata).filter((key) => key.startsWith(DEAD_PROPERTY_PREFIX));
	let result = { ...customMetadata };
	while (deadPropertyKeys.length > 0 && !fitsCustomMetadata(result)) {
		delete result[deadPropertyKeys.shift() as string];
	}
	return result;
}

function isProtectedProperty(propName: string | DeadProperty): boolean {
	let localPropName = typeof propName === 'string' ? (propName.split(':').pop() ?? propName) : propName.localName;
	return (
		LOCK_METADATA_KEYS.includes(localPropName) ||
		localPropName === 'supportedlock' ||
		localPropName === 'lockdiscovery' ||
		localPropName === 'resourcetype'
	);
}

function isValidXmlTagName(propName: string): boolean {
	return /^[A-Za-z_][A-Za-z0-9._-]*$/.test(propName);
}

function parseTimeout(timeoutHeader: string | null): { timeout: string; expiresAt: number } {
	if (timeoutHeader === null) {
		return {
			timeout: `Second-${DEFAULT_LOCK_TIMEOUT}`,
			expiresAt: Date.now() + DEFAULT_LOCK_TIMEOUT * 1000,
		};
	}

	for (const item of timeoutHeader.split(',').map((value) => value.trim())) {
		if (item.toLowerCase() === 'infinite') {
			// 原本返回字面量 "Infinite" 且真的锁 365 天;改为报出实际授予的时长,与 expiresAt 保持一致
			return {
				timeout: `Second-${MAX_LOCK_TIMEOUT}`,
				expiresAt: Date.now() + MAX_LOCK_TIMEOUT * 1000,
			};
		}

		let seconds = Number(item.match(/^Second-(\d+)$/i)?.[1] ?? NaN);
		if (Number.isFinite(seconds) && seconds > 0) {
			seconds = Math.min(seconds, MAX_LOCK_TIMEOUT);
			return {
				timeout: `Second-${seconds}`,
				expiresAt: Date.now() + seconds * 1000,
			};
		}
	}

	return {
		timeout: `Second-${DEFAULT_LOCK_TIMEOUT}`,
		expiresAt: Date.now() + DEFAULT_LOCK_TIMEOUT * 1000,
	};
}

type IfList = { tag: string | null; conditions: { not: boolean; etag: string | null }[] };

// RFC 4918 §10.4.2 的状态列表。解析失败返回 null,由调用方当作“没有 ETag 条件”处理。
function parseIfHeader(header: string): IfList[] | null {
	let lists: IfList[] = [];
	let tag: string | null = null;
	let index = 0;
	let skipWhitespace = () => {
		while (index < header.length && /\s/.test(header[index])) {
			index++;
		}
	};

	while (index < header.length) {
		skipWhitespace();
		if (index >= header.length) {
			break;
		}
		if (header[index] === '<') {
			let end = header.indexOf('>', index);
			if (end < 0) {
				return null;
			}
			tag = header.slice(index + 1, end).trim();
			index = end + 1;
			continue;
		}
		if (header[index] !== '(') {
			return null;
		}
		index++;
		let conditions: { not: boolean; etag: string | null }[] = [];
		for (;;) {
			skipWhitespace();
			if (index >= header.length) {
				return null;
			}
			if (header[index] === ')') {
				index++;
				break;
			}
			let not = false;
			if (/^Not\s/i.test(header.slice(index, index + 4))) {
				not = true;
				index += 3;
				skipWhitespace();
			}
			if (header[index] === '[') {
				let end = header.indexOf(']', index);
				if (end < 0) {
					return null;
				}
				conditions.push({ not, etag: header.slice(index + 1, end).trim() });
				index = end + 1;
			} else if (header[index] === '<') {
				let end = header.indexOf('>', index);
				if (end < 0) {
					return null;
				}
				// 状态令牌(锁令牌)的成立与否由锁检查处理
				conditions.push({ not, etag: null });
				index = end + 1;
			} else {
				return null;
			}
		}
		lists.push({ tag, conditions });
	}

	return lists.length === 0 ? null : lists;
}

function normalizeEtagValue(etag: string): string {
	return etag.trim().replace(/^W\//i, '').replace(/^"|"$/g, '');
}

// RFC 4918 §10.4.4: If 里的 ETag 条件也必须求值。返回 null 表示头里没有 ETag 条件。
function evaluateIfHeader(request: Request, resourcePath: string, etag: string | undefined): boolean | null {
	let header = request.headers.get('If');
	if (header === null || !header.includes('[')) {
		return null;
	}
	let lists = parseIfHeader(header);
	if (lists === null) {
		return null;
	}
	let requestPath = make_resource_path(request);
	let applicable = lists.filter((list) => {
		if (list.tag === null) {
			// 无标签列表只作用于 Request-URI,不作用于 COPY/MOVE 的 Destination
			return resourcePath === requestPath;
		}
		try {
			return decodeResourcePath(new URL(list.tag, request.url).pathname) === resourcePath;
		} catch {
			return false;
		}
	});
	if (applicable.length === 0) {
		return true;
	}
	let current = etag === undefined ? undefined : normalizeEtagValue(etag);
	return applicable.some((list) =>
		list.conditions.every((condition) => {
			if (condition.etag === null) {
				return true;
			}
			let matches = current !== undefined && normalizeEtagValue(condition.etag) === current;
			return condition.not ? !matches : matches;
		}),
	);
}

function getRequestLockTokens(request: Request): string[] {
	let lockTokens: string[] = [];
	let directLockToken = request.headers.get('Lock-Token');
	if (directLockToken) {
		lockTokens.push(normalizeLockToken(directLockToken));
	}

	let ifHeader = request.headers.get('If');
	if (ifHeader) {
		for (const match of ifHeader.matchAll(/<([^>]+)>/g)) {
			let token = normalizeLockToken(match[1]);
			if (token !== '') {
				lockTokens.push(token);
			}
		}
	}

	return [...new Set(lockTokens)];
}

function hasAlwaysFalseIfCondition(request: Request): boolean {
	let ifHeader = request.headers.get('If') ?? '';
	return ifHeader.includes('<DAV:no-lock>') && !ifHeader.includes('Not <DAV:no-lock>');
}

function timingSafeEqual(left: Uint8Array, right: Uint8Array): boolean {
	// 不因长度不同提前返回,避免泄露期望口令的长度
	let length = Math.max(left.byteLength, right.byteLength);
	let mismatch = left.byteLength ^ right.byteLength;
	for (let index = 0; index < length; index++) {
		mismatch |= (left[index] ?? 0) ^ (right[index] ?? 0);
	}
	return mismatch === 0;
}

function findChildElement(element: Element, localName: string): Element | null {
	let lowerCaseLocalName = localName.toLowerCase();
	for (const child of getChildElements(element)) {
		if (child.localName.toLowerCase() === lowerCaseLocalName) {
			return child;
		}
	}
	return null;
}

function findDescendantElement(element: Element, localName: string): Element | null {
	let lowerCaseLocalName = localName.toLowerCase();
	// Iterative traversal: the body is client-controlled, and deeply nested XML
	// would overflow the call stack with a recursive implementation.
	let stack: Element[] = [element];
	while (stack.length > 0) {
		let current = stack.pop() as Element;
		for (const child of getChildElements(current)) {
			if (child.localName.toLowerCase() === lowerCaseLocalName) {
				return child;
			}
			stack.push(child);
		}
	}
	return null;
}

function parseLockRequestBody(body: string): { scope: 'exclusive' | 'shared'; owner: string | undefined } | null {
	let document: Document | null;
	try {
		document = parseXmlDocument(body);
		// Match on local names so namespace-prefixed elements (e.g. macOS webdavfs's
		// <D:locktype><D:write/></D:locktype>) are recognized as well as unprefixed ones.
		if (document === null || document.documentElement === null) {
			return null;
		}
		if (findDescendantElement(document.documentElement, 'write') === null) {
			return null;
		}
		let lockscopeElement = findDescendantElement(document.documentElement, 'lockscope');
		let scope: 'exclusive' | 'shared' = 'exclusive';
		if (lockscopeElement !== null && findChildElement(lockscopeElement, 'shared') !== null) {
			scope = 'shared';
		}
		let ownerElement = findDescendantElement(document.documentElement, 'owner');
		let owner = ownerElement === null ? undefined : serializeNodeChildren(ownerElement).trim();
		return {
			scope,
			owner: owner === '' ? undefined : owner,
		};
	} catch {
		// Hostile bodies can make the XML parser itself throw (e.g. its internal
		// tree normalization on extreme nesting); degrade to a 400, not a 500.
		return null;
	}
}

function fromR2Object(object: R2Object | null | undefined): DavProperties {
	if (object === null || object === undefined) {
		return {
			creationdate: new Date().toISOString(),
			displayname: undefined,
			getcontentlanguage: undefined,
			getcontentlength: '0',
			getcontenttype: undefined,
			getetag: undefined,
			getlastmodified: new Date().toUTCString(),
			resourcetype: '<collection />',
			supportedlock: getSupportedLock(),
			lockdiscovery: '',
		};
	}

	let isCollection = object.customMetadata?.resourcetype === '<collection />';
	let lockDetails = getLockDetails(object.customMetadata);
	return {
		creationdate: object.uploaded.toISOString(),
		displayname: getDisplayName(object.key),
		getcontentlanguage: object.httpMetadata?.contentLanguage,
		getcontentlength: object.size.toString(),
		getcontenttype: object.httpMetadata?.contentType,
		getetag: formatEtag(object.etag),
		getlastmodified: object.uploaded.toUTCString(),
		resourcetype: object.customMetadata?.resourcetype === '<collection />' ? '<collection />' : '',
		supportedlock: getSupportedLock(),
		lockdiscovery:
			lockDetails.length === 0
				? ''
				: getLockDiscovery(
						lockDetails.map((lockDetail) => ({
							...lockDetail,
							root: getResourceHref(object.key, isCollection),
						})),
					),
	};
}

function getLivePropertyValue(object: R2Object | null, property: DeadProperty): string | undefined {
	if (property.namespaceURI !== DAV_NAMESPACE) {
		return undefined;
	}
	// 属性名来自客户端,直接下标会命中原型链(如 constructor)而拿到函数对象,后续拼串即 500
	if (!Object.prototype.hasOwnProperty.call(fromR2Object(object), property.localName)) {
		return undefined;
	}
	return fromR2Object(object)[property.localName as keyof DavProperties];
}

function renderPropstat(status: string, properties: string[]): string {
	if (properties.length === 0) {
		return '';
	}
	return `
		<propstat>
			<prop>
			${properties.join('\n				')}
			</prop>
			<status>${status}</status>
		</propstat>`;
}

function make_resource_path(request: Request): string {
	return decodeResourcePath(new URL(request.url).pathname);
}

async function assertLockPermission(
	request: Request,
	bucket: R2Bucket,
	resourcePath: string,
	options: { ignoreSharedLocksOnTarget?: boolean } = {},
): Promise<Response | null> {
	if (hasAlwaysFalseIfCondition(request)) {
		return new Response('Precondition Failed', { status: 412 });
	}
	if (request.headers.get('If')?.includes('[')) {
		let current = await bucket.head(resourcePath);
		if (evaluateIfHeader(request, resourcePath, current?.etag) === false) {
			return new Response('Precondition Failed', { status: 412 });
		}
	}
	let lockTokens = getRequestLockTokens(request);
	let candidates: string[] = [];

	for (let current = resourcePath; current !== ''; current = current.split('/').slice(0, -1).join('/')) {
		candidates.push(current);
	}

	for (const candidate of candidates) {
		let object = await bucket.head(candidate);
		let lockDetails = getLockDetails(object?.customMetadata).filter(
			(lockDetail) =>
				(candidate === resourcePath || lockDetail.depth === 'infinity') &&
				!(options.ignoreSharedLocksOnTarget && candidate === resourcePath && lockDetail.scope === 'shared'),
		);
		if (lockDetails.length === 0) {
			continue;
		}

		if (!lockDetails.some((lockDetail) => lockTokens.includes(lockDetail.token))) {
			return new Response('Locked', { status: 423 });
		}
	}

	return null;
}

async function assertRecursiveDeletePermission(
	request: Request,
	bucket: R2Bucket,
	resourcePath: string,
): Promise<Response | null> {
	let lockResponse = await assertLockPermission(request, bucket, resourcePath);
	if (lockResponse !== null) {
		return lockResponse;
	}

	let lockTokens = getRequestLockTokens(request);
	let prefix = resourcePath === '' ? '' : resourcePath + '/';
	for await (let descendant of listAll(bucket, prefix, true)) {
		let lockDetails = getLockDetails(descendant.customMetadata);
		if (lockDetails.length > 0 && !lockDetails.some((lockDetail) => lockTokens.includes(lockDetail.token))) {
			return new Response('Locked', { status: 423 });
		}
	}

	return null;
}

async function findMatchingLock(
	request: Request,
	bucket: R2Bucket,
	resourcePath: string,
): Promise<{ resource: R2Object; lockDetails: LockDetails } | null> {
	let lockTokens = getRequestLockTokens(request);
	for (let current = resourcePath; ; current = current.split('/').slice(0, -1).join('/')) {
		let resource = await bucket.head(current);
		let lockDetails = getLockDetails(resource?.customMetadata).find(
			(lockDetail) =>
				lockTokens.includes(lockDetail.token) && (current === resourcePath || lockDetail.depth === 'infinity'),
		);
		if (resource !== null && lockDetails !== undefined) {
			return { resource, lockDetails };
		}
		if (current === '') {
			break;
		}
	}
	return null;
}

async function handle_head(request: Request, bucket: R2Bucket): Promise<Response> {
	let response = await handle_get(request, bucket);
	return new Response(null, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

async function handle_get(request: Request, bucket: R2Bucket): Promise<Response> {
	let resource_path = make_resource_path(request);

	if (request.url.endsWith('/')) {
		if (resource_path !== '') {
			let resource = await bucket.head(resource_path);
			if (resource === null || resource.customMetadata?.resourcetype !== '<collection />') {
				return new Response('Not Found', { status: 404 });
			}
		}

		let page = '',
			prefix = resource_path;
		if (resource_path !== '') {
			page += `<a href="../">..</a><br>`;
			prefix = `${resource_path}/`;
		}

		for await (const object of listAll(bucket, prefix)) {
			if (object.key === resource_path) {
				continue;
			}
			let href = getResourceHref(object.key, object.customMetadata?.resourcetype === '<collection />');
			page += `<a href="${escapeXml(href)}">${escapeXml(
				object.httpMetadata?.contentDisposition ?? object.key.slice(prefix.length),
			)}</a><br>`;
		}
		// 定义模板
		var pageSource = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>R2Storage</title><style>*{box-sizing:border-box;}body{padding:10px;font-family:'Segoe UI','Circular','Roboto','Lato','Helvetica Neue','Arial Rounded MT Bold','sans-serif';}a{display:inline-block;width:100%;color:#000;text-decoration:none;padding:5px 10px;cursor:pointer;border-radius:5px;}a:hover{background-color:#60C590;color:white;}a[href="../"]{background-color:#cbd5e1;}</style></head><body><h1>R2 Storage</h1><div>${page}</div></body></html>`;

		return new Response(pageSource, {
			status: 200,
			headers: { 'Content-Type': 'text/html; charset=utf-8' },
		});
	} else {
		let object = await bucket.get(resource_path, {
			onlyIf: request.headers,
			range: request.headers,
		});

		let isR2ObjectBody = (object: R2Object | R2ObjectBody): object is R2ObjectBody => {
			return 'body' in object;
		};

		if (object === null) {
			return new Response('Not Found', { status: 404 });
		}
		let validators = {
			ETag: formatEtag(object.etag),
			'Last-Modified': object.uploaded.toUTCString(),
		};
		if (evaluateIfHeader(request, resource_path, object.etag) === false) {
			return new Response(null, { status: 412, headers: validators });
		}
		if (!isR2ObjectBody(object)) {
			// A satisfied If-None-Match means "not modified"; every other failed precondition is 412.
			// RFC 9110 §15.4.5: 304 必须回报 ETag/Date 等验证器。
			return new Response(null, {
				status: request.headers.has('If-None-Match') ? 304 : 412,
				headers: validators,
			});
		} else {
			const { rangeOffset, rangeEnd } = calcContentRange(object);
			const contentLength = rangeEnd - rangeOffset + 1;
			const rangeRequested = request.headers.has('Range') && object.range !== undefined;
			if (rangeRequested && rangeEnd < rangeOffset) {
				// 完全落在对象之外的 Range 不能返回负的长度(旧版就是负 Content-Length 导致 500)
				return new Response(null, {
					status: 416,
					headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes */${object.size}` },
				});
			}
			return new Response(object.body, {
				status: rangeRequested ? 206 : 200,
				headers: {
					...validators,
					'Accept-Ranges': 'bytes',
					'Content-Type': object.httpMetadata?.contentType ?? 'application/octet-stream',
					'Content-Length': contentLength.toString(),
					...(rangeRequested ? { 'Content-Range': `bytes ${rangeOffset}-${rangeEnd}/${object.size}` } : {}),
					...(object.httpMetadata?.contentDisposition
						? {
								'Content-Disposition': object.httpMetadata.contentDisposition,
							}
						: {}),
					...(object.httpMetadata?.contentEncoding
						? {
								'Content-Encoding': object.httpMetadata.contentEncoding,
							}
						: {}),
					...(object.httpMetadata?.contentLanguage
						? {
								'Content-Language': object.httpMetadata.contentLanguage,
							}
						: {}),
					...(object.httpMetadata?.cacheControl
						? {
								'Cache-Control': object.httpMetadata.cacheControl,
							}
						: {}),
					...(object.httpMetadata?.cacheExpiry
						? {
								'Cache-Expiry': object.httpMetadata.cacheExpiry.toISOString(),
							}
						: {}),
				},
			});
		}
	}
}

function calcContentRange(object: R2ObjectBody) {
	let rangeOffset = 0;
	let rangeEnd = object.size - 1;
	if (object.range) {
		if ('suffix' in object.range) {
			// Case 3: {suffix: number}
			rangeOffset = Math.max(object.size - object.range.suffix, 0);
		} else {
			// Case 1: {offset: number, length?: number}
			// Case 2: {offset?: number, length: number}
			// 空对象的 offset/length 可以落在对象之外,不钳位会得到负数 Content-Length 而 500
			rangeOffset = Math.min(Math.max(object.range.offset ?? 0, 0), object.size);
			let length = object.range.length ?? object.size - rangeOffset;
			rangeEnd = Math.min(Math.max(rangeOffset + length - 1, rangeOffset - 1), object.size - 1);
		}
	}
	return { rangeOffset, rangeEnd };
}

async function handle_put(request: Request, bucket: R2Bucket): Promise<Response> {
	if (request.url.endsWith('/')) {
		return methodNotAllowed();
	}

	let resource_path = make_resource_path(request);
	let lockResponse = await assertLockPermission(request, bucket, resource_path);
	if (lockResponse !== null) {
		return lockResponse;
	}
	let existing = await bucket.head(resource_path);
	// RFC 4918 §9.7.2: 对已存在的 collection 做 PUT 是错误,否则目录会被同名的文件覆盖、子对象变成孤儿
	if (existing?.customMetadata?.resourcetype === '<collection />') {
		return methodNotAllowed();
	}

	// Check if the parent directory exists
	let dirpath = getParentPath(resource_path);
	if (!(await hasCollectionResource(bucket, dirpath))) {
		return new Response('Conflict', { status: 409 });
	}

	// Stream known-length uploads directly into R2. Chunked requests need a known size.
	let body = request.headers.has('Content-Length') ? request.body : await request.arrayBuffer();
	let stored = await bucket.put(resource_path, body, {
		onlyIf: request.headers,
		httpMetadata: request.headers,
		customMetadata: getPreservedCustomMetadata(existing?.customMetadata),
	});
	if (stored === null) return new Response('Precondition Failed', { status: 412 });
	return existing === null ? new Response('', { status: 201 }) : new Response(null, { status: 204 });
}

async function handle_delete(request: Request, bucket: R2Bucket): Promise<Response> {
	let resource_path = make_resource_path(request);
	// 根目录删除会清空整个桶,WebDAV 侧不再暴露;需要清空请用 R2 控制台
	if (resource_path === '') {
		return new Response('Forbidden: deleting the bucket root over WebDAV is disabled', { status: 403 });
	}
	let lockResponse = await assertRecursiveDeletePermission(request, bucket, resource_path);
	if (lockResponse !== null) {
		return lockResponse;
	}

	let resource = await bucket.head(resource_path);
	if (resource === null) {
		return new Response('Not Found', { status: 404 });
	}
	if (resource.customMetadata?.resourcetype !== '<collection />') {
		await bucket.delete(resource_path);
		return new Response(null, { status: 204 });
	}

	let r2_objects,
		cursor: string | undefined = undefined;
	do {
		r2_objects = await bucket.list({
			prefix: resource_path + '/',
			cursor: cursor,
		});
		let keys = r2_objects.objects.map((object) => object.key);
		if (keys.length > 0) {
			await bucket.delete(keys);
		}

		if (r2_objects.truncated) {
			cursor = r2_objects.cursor;
		}
	} while (r2_objects.truncated);

	await bucket.delete(resource_path);
	return new Response(null, { status: 204 });
}

async function handle_mkcol(request: Request, bucket: R2Bucket): Promise<Response> {
	if ((await request.clone().arrayBuffer()).byteLength > 0) {
		return new Response('Unsupported Media Type', { status: 415 });
	}

	let resource_path = make_resource_path(request);
	let lockResponse = await assertLockPermission(request, bucket, resource_path);
	if (lockResponse !== null) {
		return lockResponse;
	}

	// Check if the resource already exists
	let resource = await bucket.head(resource_path);
	if (resource !== null) {
		return methodNotAllowed();
	}

	// Check if the parent directory exists
	let parent_dir = getParentPath(resource_path);
	if (!(await hasCollectionResource(bucket, parent_dir))) {
		return new Response('Conflict', { status: 409 });
	}

	await bucket.put(resource_path, new Uint8Array(), {
		httpMetadata: request.headers,
		customMetadata: { resourcetype: '<collection />' },
	});
	return new Response('', { status: 201 });
}

function generate_propfind_response(object: R2Object | null, propfindRequest: PropfindRequest): string {
	let href =
		object === null ? '/' : getResourceHref(object.key, object.customMetadata?.resourcetype === '<collection />');
	let deadProperties = getDeadProperties(object?.customMetadata);
	let liveProperties = Object.entries(fromR2Object(object)).flatMap(([key, value]) =>
		value === undefined ? [] : [renderDavProperty(key, value)],
	);

	let okProperties: string[] = [];
	let missingProperties: string[] = [];

	switch (propfindRequest.mode) {
		case 'allprop': {
			okProperties = [...liveProperties, ...deadProperties.map(renderPropertyElement)];
			break;
		}
		case 'propname': {
			okProperties = [
				...Object.entries(fromR2Object(object)).flatMap(([key, value]) =>
					value === undefined ? [] : [renderDavProperty(key, '')],
				),
				...deadProperties.map((property) => renderEmptyPropertyElement({ ...property, valueXml: '' })),
			];
			break;
		}
		case 'prop': {
			for (const property of propfindRequest.properties) {
				let liveValue = getLivePropertyValue(object, property);
				if (liveValue !== undefined) {
					okProperties.push(renderDavProperty(property.localName, liveValue));
					continue;
				}
				let deadProperty = getDeadProperty(object?.customMetadata, property.namespaceURI, property.localName);
				if (deadProperty !== null) {
					okProperties.push(renderPropertyElement(deadProperty));
				} else {
					missingProperties.push(renderEmptyPropertyElement({ ...property, valueXml: '' }));
				}
			}
			break;
		}
	}

	return `
	<response>
		<href>${escapeXml(href)}</href>${renderPropstat('HTTP/1.1 200 OK', okProperties)}${renderPropstat('HTTP/1.1 404 Not Found', missingProperties)}
	</response>`;
}

async function handle_propfind(request: Request, bucket: R2Bucket): Promise<Response> {
	let resource_path = make_resource_path(request);
	let propfindRequest = parsePropfindRequest(await request.text());
	if (propfindRequest === null) {
		return new Response('Bad Request', { status: 400 });
	}

	let is_collection: boolean;
	let page = `<?xml version="1.0" encoding="utf-8"?>
<multistatus xmlns="DAV:">`;

	if (resource_path === '') {
		page += generate_propfind_response(null, propfindRequest);
		is_collection = true;
	} else {
		let object = await bucket.head(resource_path);
		if (object === null) {
			return new Response('Not Found', { status: 404 });
		}
		is_collection = object.customMetadata?.resourcetype === '<collection />';
		page += generate_propfind_response(object, propfindRequest);
	}

	if (is_collection) {
		let depth = request.headers.get('Depth') ?? 'infinity';
		let count = 0;
		switch (depth) {
			case '0':
				break;
			case '1':
				{
					let prefix = resource_path === '' ? resource_path : resource_path + '/';
					for await (let object of listAll(bucket, prefix)) {
						if (++count > MAX_PROPFIND_RESPONSES) {
							return new Response('Insufficient Storage', { status: 507 });
						}
						page += generate_propfind_response(object, propfindRequest);
					}
				}
				break;
			case 'infinity':
				{
					let prefix = resource_path === '' ? resource_path : resource_path + '/';
					for await (let object of listAll(bucket, prefix, true)) {
						if (++count > MAX_PROPFIND_RESPONSES) {
							return new Response('Insufficient Storage', { status: 507 });
						}
						page += generate_propfind_response(object, propfindRequest);
					}
				}
				break;
			default: {
				return new Response('Bad Request', { status: 400 });
			}
		}
	}

	page += '\n</multistatus>\n';
	return new Response(page, {
		status: 207,
		headers: {
			'Content-Type': 'application/xml; charset=utf-8',
		},
	});
}

async function handle_proppatch(request: Request, bucket: R2Bucket): Promise<Response> {
	const resource_path = make_resource_path(request);
	let lockResponse = await assertLockPermission(request, bucket, resource_path);
	if (lockResponse !== null) {
		return lockResponse;
	}

	// 检查资源是否存在
	let object = await bucket.head(resource_path);
	if (object === null) {
		return new Response('Not Found', { status: 404 });
	}

	const body = await request.text();
	let parsedRequest = parseProppatchRequest(body);
	if (parsedRequest === null) {
		return new Response('Bad Request', { status: 400 });
	}
	const { operations } = parsedRequest;

	// 复制原有的自定义元数据
	const customMetadata = getPreservedCustomMetadata(object.customMetadata);
	const successfulSetProperties: DeadProperty[] = [];
	const failedSetProperties: DeadProperty[] = [];
	const successfulRemoveProperties: DeadProperty[] = [];
	const failedRemoveProperties: DeadProperty[] = [];

	// 更新元数据
	for (const operation of operations) {
		if (isProtectedProperty(operation.property)) {
			if (operation.action === 'set') {
				failedSetProperties.push(operation.property);
			} else {
				failedRemoveProperties.push(operation.property);
			}
			continue;
		}
		if (operation.action === 'set') {
			customMetadata[getDeadPropertyKey(operation.property.namespaceURI, operation.property.localName)] =
				JSON.stringify(operation.property);
			successfulSetProperties.push(operation.property);
		} else {
			delete customMetadata[getDeadPropertyKey(operation.property.namespaceURI, operation.property.localName)];
			successfulRemoveProperties.push(operation.property);
		}
	}

	const hasFailures = failedSetProperties.length > 0 || failedRemoveProperties.length > 0;
	if (!hasFailures) {
		// 元数据超限时拒绝写入并明确告知客户端,而不是静默丢掉刚设的属性
		const customMetadataToWrite = shrinkCustomMetadataToFit(customMetadata);
		if (Object.keys(customMetadataToWrite).length !== Object.keys(customMetadata).length) {
			return new Response('Insufficient Storage', { status: 507 });
		}

		// 更新对象的元数据
		const src = await bucket.get(object.key);
		if (src === null) {
			return new Response('Not Found', { status: 404 });
		}

		await bucket.put(object.key, src.body, {
			httpMetadata: object.httpMetadata,
			customMetadata: customMetadataToWrite,
		});
	}

	// 构造响应
	let propstats = new Map<string, string[]>();
	const appendPropstat = (property: DeadProperty, status: string) => {
		let props = propstats.get(status) ?? [];
		props.push(renderEmptyPropertyElement({ ...property, valueXml: '' }));
		propstats.set(status, props);
	};
	const successStatus = hasFailures ? 'HTTP/1.1 424 Failed Dependency' : 'HTTP/1.1 200 OK';

	for (const property of successfulSetProperties) {
		appendPropstat(property, successStatus);
	}

	for (const property of successfulRemoveProperties) {
		appendPropstat(property, successStatus);
	}

	for (const property of failedSetProperties) {
		appendPropstat(property, 'HTTP/1.1 403 Forbidden');
	}

	for (const property of failedRemoveProperties) {
		appendPropstat(property, 'HTTP/1.1 403 Forbidden');
	}

	let responseXML = `<?xml version="1.0" encoding="utf-8"?>\n<multistatus xmlns="DAV:">\n\t<response>\n\t\t<href>${escapeXml(getResourceHref(object.key, object.customMetadata?.resourcetype === '<collection />'))}</href>`;
	for (const [status, propNames] of propstats) {
		responseXML += `\n\t\t<propstat>\n\t\t\t<prop>\n${propNames.map((propName) => `\t\t\t\t${propName}`).join('\n')}\n\t\t\t</prop>\n\t\t\t<status>${status}</status>\n\t\t</propstat>`;
	}
	responseXML += '\n\t</response>\n</multistatus>';

	return new Response(responseXML, {
		status: 207,
		headers: {
			'Content-Type': 'application/xml; charset=utf-8',
		},
	});
}

// COPY/MOVE 覆盖目标时先整树删除它(RFC 4918 §9.8.4: 覆盖后成员必须与源一致,不能合并)
async function deleteDestinationResource(
	request: Request,
	bucket: R2Bucket,
	destinationHeader: string,
): Promise<Response | null> {
	let headers = new Headers();
	for (const headerName of INTERNAL_DELETE_FORWARD_HEADERS) {
		let headerValue = request.headers.get(headerName);
		if (headerValue !== null) {
			headers.set(headerName, headerValue);
		}
	}
	let response = await handle_delete(new Request(new URL(destinationHeader), { method: 'DELETE', headers }), bucket);
	return response.ok ? null : response;
}

async function handle_copy(request: Request, bucket: R2Bucket): Promise<Response> {
	let resource_path = make_resource_path(request);
	let overwrite = parseOverwriteHeader(request);
	if (overwrite === null) {
		return new Response('Bad Request', { status: 400 });
	}
	let dont_overwrite = !overwrite;
	let destination_header = request.headers.get('Destination');
	if (destination_header === null) {
		return new Response('Bad Request', { status: 400 });
	}
	let destination = parseDestinationPath(destination_header, request.url);
	if (destination === null) {
		return new Response('Bad Request', { status: 400 });
	}
	if (isSameOrDescendantPath(resource_path, destination)) {
		return new Response('Bad Request', { status: 400 });
	}
	// 目标是源的祖先时,先删目标会连源一起删掉
	if (isSameOrDescendantPath(destination, resource_path)) {
		return new Response('Conflict', { status: 409 });
	}
	let lockResponse = await assertLockPermission(request, bucket, destination);
	if (lockResponse !== null) {
		return lockResponse;
	}

	// Check if the parent directory exists
	let destination_parent = getParentPath(destination);
	if (!(await hasCollectionResource(bucket, destination_parent))) {
		return new Response('Conflict', { status: 409 });
	}

	// Check if the destination already exists
	let destination_exists = await bucket.head(destination);
	if (dont_overwrite && destination_exists) {
		return new Response('Precondition Failed', { status: 412 });
	}

	let resource = await bucket.head(resource_path);
	if (resource === null) {
		return new Response('Not Found', { status: 404 });
	}

	if (destination_exists) {
		let deleteResponse = await deleteDestinationResource(request, bucket, destination_header);
		if (deleteResponse !== null) {
			return deleteResponse;
		}
	}

	let is_dir = resource?.customMetadata?.resourcetype === '<collection />';

	if (is_dir) {
		let depth = request.headers.get('Depth') ?? 'infinity';
		switch (depth) {
			case 'infinity': {
				let prefix = resource_path + '/';
				const copy = async (object: R2Object) => {
					let target = destination + '/' + object.key.slice(prefix.length);
					target = target.endsWith('/') ? target.slice(0, -1) : target;
					let src = await bucket.get(object.key);
					if (src !== null) {
						await bucket.put(target, src.body, {
							httpMetadata: object.httpMetadata,
							customMetadata: stripLockMetadata(object.customMetadata),
						});
					}
				};
				let promise_array = [copy(resource)];
				for await (let object of listAll(bucket, prefix, true)) {
					promise_array.push(copy(object));
				}
				await Promise.all(promise_array);
				if (destination_exists) {
					return new Response(null, { status: 204 });
				} else {
					return createdResponse(destination, true);
				}
			}
			case '0': {
				let object = await bucket.get(resource.key);
				if (object === null) {
					return new Response('Not Found', { status: 404 });
				}
				await bucket.put(destination, object.body, {
					httpMetadata: object.httpMetadata,
					customMetadata: stripLockMetadata(object.customMetadata),
				});
				if (destination_exists) {
					return new Response(null, { status: 204 });
				} else {
					return createdResponse(destination, true);
				}
			}
			default: {
				return new Response('Bad Request', { status: 400 });
			}
		}
	} else {
		let src = await bucket.get(resource.key);
		if (src === null) {
			return new Response('Not Found', { status: 404 });
		}
		await bucket.put(destination, src.body, {
			httpMetadata: src.httpMetadata,
			customMetadata: stripLockMetadata(src.customMetadata),
		});
		if (destination_exists) {
			return new Response(null, { status: 204 });
		} else {
			return createdResponse(destination, false);
		}
	}
}

async function handle_move(request: Request, bucket: R2Bucket): Promise<Response> {
	let resource_path = make_resource_path(request);
	let overwrite = parseOverwriteHeader(request);
	if (overwrite === null) {
		return new Response('Bad Request', { status: 400 });
	}
	let destination_header = request.headers.get('Destination');
	if (destination_header === null) {
		return new Response('Bad Request', { status: 400 });
	}
	let destination = parseDestinationPath(destination_header, request.url);
	if (destination === null) {
		return new Response('Bad Request', { status: 400 });
	}
	if (isSameOrDescendantPath(resource_path, destination)) {
		return new Response('Bad Request', { status: 400 });
	}
	// 目标是源的祖先时,先删目标会连源一起删掉
	if (isSameOrDescendantPath(destination, resource_path)) {
		return new Response('Conflict', { status: 409 });
	}
	let sourceLockResponse = await assertLockPermission(request, bucket, resource_path);
	if (sourceLockResponse !== null) {
		return sourceLockResponse;
	}
	let destinationLockResponse = await assertLockPermission(request, bucket, destination);
	if (destinationLockResponse !== null) {
		return destinationLockResponse;
	}

	// Check if the parent directory exists
	let destination_parent = getParentPath(destination);
	if (!(await hasCollectionResource(bucket, destination_parent))) {
		return new Response('Conflict', { status: 409 });
	}

	// Check if the destination already exists
	let destination_exists = await bucket.head(destination);
	if (!overwrite && destination_exists) {
		return new Response('Precondition Failed', { status: 412 });
	}

	let resource = await bucket.head(resource_path);
	if (resource === null) {
		return new Response('Not Found', { status: 404 });
	}
	if (resource.key === destination) {
		return new Response('Bad Request', { status: 400 });
	}

	if (destination_exists) {
		// Delete the destination first
		let deleteResponse = await deleteDestinationResource(request, bucket, destination_header);
		if (deleteResponse !== null) {
			return deleteResponse;
		}
	}

	let is_dir = resource?.customMetadata?.resourcetype === '<collection />';

	if (is_dir) {
		let depth = request.headers.get('Depth') ?? 'infinity';
		switch (depth) {
			case 'infinity': {
				let prefix = resource_path + '/';
				const move = async (object: R2Object) => {
					let target = destination + '/' + object.key.slice(prefix.length);
					target = target.endsWith('/') ? target.slice(0, -1) : target;
					let src = await bucket.get(object.key);
					if (src !== null) {
						await bucket.put(target, src.body, {
							httpMetadata: object.httpMetadata,
							customMetadata: getPreservedCustomMetadata(object.customMetadata),
						});
						await bucket.delete(object.key);
					}
				};
				let promise_array = [move(resource)];
				for await (let object of listAll(bucket, prefix, true)) {
					promise_array.push(move(object));
				}
				await Promise.all(promise_array);
				if (destination_exists) {
					return new Response(null, { status: 204 });
				} else {
					return createdResponse(destination, true);
				}
			}
			default: {
				return new Response('Bad Request', { status: 400 });
			}
		}
	} else {
		let src = await bucket.get(resource.key);
		if (src === null) {
			return new Response('Not Found', { status: 404 });
		}
		await bucket.put(destination, src.body, {
			httpMetadata: src.httpMetadata,
			customMetadata: getPreservedCustomMetadata(src.customMetadata),
		});
		await bucket.delete(resource.key);
		if (destination_exists) {
			return new Response(null, { status: 204 });
		} else {
			return createdResponse(destination, false);
		}
	}
}

async function handle_lock(request: Request, bucket: R2Bucket): Promise<Response> {
	let resource_path = make_resource_path(request);
	let depthHeader = request.headers.get('Depth');
	if (depthHeader !== null && !VALID_LOCK_DEPTHS.includes(depthHeader as (typeof VALID_LOCK_DEPTHS)[number])) {
		return new Response('Bad Request', { status: 400 });
	}
	let { timeout, expiresAt } = parseTimeout(request.headers.get('Timeout'));
	let body = await request.text();
	// Per WebDAV, an empty LOCK request body indicates a lock refresh operation.
	// 客户端多送带命名空间前缀的 XML(<D:write/>),交给解析器按 localName 判断
	let lockInfo = body === '' ? null : parseLockRequestBody(body);
	if (body !== '' && lockInfo === null) {
		return new Response('Bad Request', { status: 400 });
	}
	let requestedScope: LockDetails['scope'] = lockInfo?.scope ?? 'exclusive';
	let requestLockTokens = getRequestLockTokens(request);
	let owner = lockInfo?.owner;
	let lockResponse = await assertLockPermission(request, bucket, resource_path, {
		ignoreSharedLocksOnTarget: body !== '' && requestedScope === 'shared',
	});
	if (lockResponse !== null) {
		return lockResponse;
	}

	let refreshTarget = body === '' ? await findMatchingLock(request, bucket, resource_path) : null;
	let resource = refreshTarget?.resource ?? (await bucket.head(resource_path));
	let currentLocks = getLockDetails(resource?.customMetadata);
	let existingLock = refreshTarget?.lockDetails;
	let createdResource = false;
	if (
		refreshTarget === null &&
		body === '' &&
		resource !== null &&
		currentLocks.length > 0 &&
		!currentLocks.some((currentLock) => requestLockTokens.includes(currentLock.token))
	) {
		return new Response('Locked', { status: 423 });
	}
	if (resource === null) {
		if (body === '') {
			return new Response('Bad Request', { status: 400 });
		}
		if (!(await hasCollectionResource(bucket, getParentPath(resource_path)))) {
			return new Response('Conflict', { status: 409 });
		}
		if (request.url.endsWith('/')) {
			return new Response('Conflict', { status: 409 });
		}

		await bucket.put(resource_path, new Uint8Array(), {
			customMetadata: {},
		});
		resource = await bucket.head(resource_path);
		currentLocks = [];
		createdResource = true;
	}

	if (resource === null) {
		return new Response('Not Found', { status: 404 });
	}
	if (existingLock === undefined) {
		if (requestedScope === 'exclusive' && currentLocks.length > 0) {
			return new Response('Locked', { status: 423 });
		}
		if (requestedScope === 'shared' && currentLocks.some((lockDetail) => lockDetail.scope === 'exclusive')) {
			return new Response('Locked', { status: 423 });
		}
	}
	let depth: (typeof VALID_LOCK_DEPTHS)[number];
	if (existingLock !== undefined && depthHeader === null && body === '') {
		// Refreshing an existing lock without an explicit Depth header:
		// preserve the original lock depth instead of broadening it.
		depth = existingLock.depth;
	} else {
		depth = determineLockDepth(
			resource.customMetadata?.resourcetype,
			depthHeader as (typeof VALID_LOCK_DEPTHS)[number] | null,
		);
	}

	let lockDetails: LockDetails = {
		token: existingLock?.token ?? crypto.randomUUID(),
		owner: owner ?? existingLock?.owner,
		scope: existingLock?.scope ?? requestedScope,
		depth,
		timeout,
		expiresAt,
		root: getResourceHref(resource.key, resource.customMetadata?.resourcetype === '<collection />'),
	};
	let updatedLocks =
		existingLock === undefined
			? [...currentLocks, lockDetails]
			: currentLocks.map((currentLock) => (currentLock.token === existingLock.token ? lockDetails : currentLock));

	let source = await bucket.get(resource.key);
	if (source === null) {
		return new Response('Not Found', { status: 404 });
	}

	let lockMetadata = withLockMetadata(resource.customMetadata, updatedLocks);
	if (!fitsCustomMetadata(lockMetadata)) {
		// 拒绝加锁而不是写入一个会永久损坏的对象(损坏后连 UNLOCK 都写不成功)
		return new Response('Insufficient Storage', { status: 507 });
	}

	await bucket.put(resource.key, source.body, {
		httpMetadata: source.httpMetadata,
		customMetadata: lockMetadata,
	});

	return new Response(
		`<?xml version="1.0" encoding="utf-8"?>\n<prop xmlns="DAV:"><lockdiscovery>${getLockDiscovery(updatedLocks)}</lockdiscovery></prop>`,
		{
			// RFC 4918 §7.3/§9.10.6: 201 only when the LOCK created a new resource;
			// a new lock on an existing resource and a refresh are both 200.
			status: createdResource ? 201 : 200,
			headers: {
				'Content-Type': 'application/xml; charset=utf-8',
				Timeout: lockDetails.timeout,
				// RFC 4918 §9.10.2: 刷新锁的响应不回 Lock-Token
				...(existingLock
					? {}
					: {
							'Lock-Token': `<urn:uuid:${lockDetails.token}>`,
							Location: getResourceHref(resource.key, resource.customMetadata?.resourcetype === '<collection />'),
						}),
			},
		},
	);
}

async function handle_unlock(request: Request, bucket: R2Bucket): Promise<Response> {
	let resource_path = make_resource_path(request);
	let resource = await bucket.head(resource_path);
	if (resource === null) {
		return new Response('Not Found', { status: 404 });
	}

	let lockToken = request.headers.get('Lock-Token');
	if (lockToken === null) {
		return new Response('Bad Request', { status: 400 });
	}
	let lockResponse = await assertLockPermission(request, bucket, resource_path);
	if (lockResponse !== null) {
		return lockResponse;
	}

	let lockDetails = getLockDetails(resource.customMetadata);
	let normalizedToken = normalizeLockToken(lockToken);
	if (!lockDetails.some((lockDetail) => lockDetail.token === normalizedToken)) {
		return new Response('Conflict', { status: 409 });
	}

	let source = await bucket.get(resource.key);
	if (source === null) {
		return new Response('Not Found', { status: 404 });
	}

	await bucket.put(resource.key, source.body, {
		httpMetadata: source.httpMetadata,
		customMetadata: withLockMetadata(
			resource.customMetadata,
			lockDetails.filter((lockDetail) => lockDetail.token !== normalizedToken),
		),
	});

	return new Response(null, { status: 204 });
}

const DAV_CLASS = '1, 2';
const SUPPORT_METHODS = [
	'OPTIONS',
	'PROPFIND',
	'PROPPATCH',
	'MKCOL',
	'GET',
	'HEAD',
	'PUT',
	'DELETE',
	'COPY',
	'MOVE',
	'LOCK',
	'UNLOCK',
];

async function dispatch_handler(request: Request, bucket: R2Bucket): Promise<Response> {
	switch (request.method) {
		case 'OPTIONS': {
			return new Response(null, {
				status: 200,
				headers: {
					Allow: SUPPORT_METHODS.join(', '),
					DAV: DAV_CLASS,
				},
			});
		}
		case 'HEAD': {
			return await handle_head(request, bucket);
		}
		case 'GET': {
			return await handle_get(request, bucket);
		}
		case 'PUT': {
			return await handle_put(request, bucket);
		}
		case 'DELETE': {
			return await handle_delete(request, bucket);
		}
		case 'MKCOL': {
			return await handle_mkcol(request, bucket);
		}
		case 'PROPFIND': {
			return await handle_propfind(request, bucket);
		}
		case 'PROPPATCH': {
			return await handle_proppatch(request, bucket);
		}
		case 'COPY': {
			return await handle_copy(request, bucket);
		}
		case 'MOVE': {
			return await handle_move(request, bucket);
		}
		case 'LOCK': {
			return await handle_lock(request, bucket);
		}
		case 'UNLOCK': {
			return await handle_unlock(request, bucket);
		}
		default: {
			return new Response('Method Not Allowed', {
				status: 405,
				headers: {
					Allow: SUPPORT_METHODS.join(', '),
					DAV: DAV_CLASS,
				},
			});
		}
	}
}

function is_authorized(authorization_header: string, username: string, password: string): boolean {
	const encoder = new TextEncoder();

	// btoa 只接受 Latin-1;先按 UTF-8 取字节,非 Latin-1 口令才不会每次请求都抛错
	let binary = '';
	for (let byte of encoder.encode(`${username}:${password}`)) {
		binary += String.fromCharCode(byte);
	}
	const header = encoder.encode(authorization_header);
	const expected = encoder.encode(`Basic ${btoa(binary)}`);

	return timingSafeEqual(header, expected);
}

// Only the root has a UI representation. No object key is reserved for static assets.
const uiFiles = new Set(['app.js', 'scene.js', 'style.css', 'night.webp', 'planet.webp', 'logo.svg']);

async function serveUI(request: Request, assets: Fetcher): Promise<Response | null> {
	const url = new URL(request.url);
	if (request.method !== 'GET' || url.pathname !== '/') return null;
	const file = url.searchParams.get('ui');
	if (file === null ? !request.headers.get('Accept')?.includes('text/html') : !uiFiles.has(file)) return null;

	const asset = await assets.fetch(new URL('/' + (file ?? 'index.html'), url));
	const response = new Response(asset.body, asset);
	response.headers.set('X-Content-Type-Options', 'nosniff');
	response.headers.set('Referrer-Policy', 'no-referrer');
	response.headers.set('Cache-Control', 'no-cache');
	response.headers.set('Vary', 'Accept');
	response.headers.set(
		'Content-Security-Policy',
		"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
	);
	return response;
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const { bucket } = env;
		if (env.ASSETS) {
			const ui = await serveUI(request, env.ASSETS);
			if (ui) return ui;
		}

		// 未配置口令时固定口令 undefined:undefined 会变成有效凭据,必须先拒绝
		if (!env.USERNAME || !env.PASSWORD) {
			return new Response('Server misconfigured: USERNAME and PASSWORD secrets are required', { status: 503 });
		}

		if (
			request.method !== 'OPTIONS' &&
			!is_authorized(request.headers.get('Authorization') ?? '', env.USERNAME, env.PASSWORD)
		) {
			return new Response('Unauthorized', {
				status: 401,
				// Avoid a second, browser-native sign-in prompt for the web form.
				headers: request.headers.has('X-WebDAV-UI')
					? {}
					: {
							'WWW-Authenticate': 'Basic realm="webdav"',
						},
			});
		}

		let response: Response;
		try {
			response = await dispatch_handler(request, bucket);
		} catch (error) {
			// 未捕获异常会直接暴露为 Worker 错误页,统一兜成 500
			console.error('Unhandled exception while dispatching request', error);
			response = new Response('Internal Server Error', { status: 500 });
		}

		// Set CORS headers
		// 反射任意 Origin 只是丑陋实践,但一旦有人把 Allow-Credentials 改成 true 就是完整的 CSRF;只回显自身 origin,其余用通配。
		let origin = request.headers.get('Origin');
		let selfOrigin = new URL(request.url).origin;
		response.headers.set('Access-Control-Allow-Origin', origin !== null && origin === selfOrigin ? origin : '*');
		response.headers.set('Access-Control-Allow-Methods', SUPPORT_METHODS.join(', '));
		response.headers.set(
			'Access-Control-Allow-Headers',
			[
				'authorization',
				'content-type',
				'depth',
				'overwrite',
				'destination',
				'range',
				'if',
				'lock-token',
				'timeout',
			].join(', '),
		);
		response.headers.set(
			'Access-Control-Expose-Headers',
			[
				'content-type',
				'content-length',
				'dav',
				'etag',
				'last-modified',
				'location',
				'date',
				'content-range',
				'lock-token',
			].join(', '),
		);
		response.headers.set('Access-Control-Allow-Credentials', 'false');
		response.headers.set('Access-Control-Max-Age', '86400');
		// 同源存回的 HTML 不应能在本域执行脚本
		response.headers.set('X-Content-Type-Options', 'nosniff');
		response.headers.set('Content-Security-Policy', "sandbox; default-src 'none'");

		return response;
	},
};
