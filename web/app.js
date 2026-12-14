import {
	createElement,
	BookOpen,
	User,
	LockKeyhole,
	Eye,
	EyeOff,
	ShieldCheck,
	ArrowUpRight,
	Pause,
	Play,
	LogOut,
	FolderPlus,
	Upload,
	Search,
	RefreshCw,
	Folder,
	File,
	Pencil,
	Trash2,
	Download,
	ChevronRight,
	Scan,
	Rotate3D,
	List,
	Orbit,
	ChevronLeft,
	X,
	FolderInput,
} from 'lucide';

import { client, checkName } from './dav.js';

const $ = (selector) => document.querySelector(selector);
const icon = (shape) => createElement(shape, { width: 20, height: 20, 'stroke-width': 1.8, 'aria-hidden': true });
const icons = {
	BookOpen,
	User,
	LockKeyhole,
	Eye,
	ShieldCheck,
	ArrowUpRight,
	Pause,
	LogOut,
	FolderPlus,
	Upload,
	Search,
	RefreshCw,
	Scan,
	Rotate3D,
	ChevronRight,
	ChevronLeft,
};
for (const el of document.querySelectorAll('[data-icon]')) el.replaceWith(icon(icons[el.dataset.icon]));

const welcome = $('#welcome'),
	login = $('#login'),
	password = $('#password'),
	connect = $('#connect');
const drive = $('#drive'),
	filter = $('#filter'),
	entries = $('#entries'),
	status = $('#status');
const action = $('#action'),
	filename = $('#filename');
let dav,
	directory = '/',
	items = [],
	busy = false;

$('#guide').onclick = () => {
	$('#endpoint').value = location.origin + '/';
	$('#copy').textContent = '复制';
	$('#help').showModal();
};
$('#copy').onclick = async () => {
	try {
		await navigator.clipboard.writeText($('#endpoint').value);
		$('#copy').textContent = '已复制';
	} catch {
		$('#endpoint').select();
		$('#copy').textContent = '请手动复制';
	}
};
function reveal(show) {
	password.type = show ? 'text' : 'password';
	$('#reveal').setAttribute('aria-pressed', String(show));
	$('#reveal').replaceChildren(icon(show ? EyeOff : Eye));
}
$('#reveal').onclick = () => reveal(password.type === 'password');

const message = (error) => (error instanceof TypeError ? '无法连接服务器，请检查网络后重试。' : error.message);
connect.disabled = false;
login.onsubmit = async (event) => {
	event.preventDefault();
	if (connect.disabled) return;
	connect.disabled = true;
	connect.firstElementChild.textContent = '登录中…';
	$('#loginError').textContent = '';
	try {
		const session = client($('#username').value, password.value);
		const listing = await session.list('/');
		dav = session;
		items = listing;
		login.reset();
		reveal(false);
		welcome.hidden = true;
		drive.hidden = $('#tools').hidden = false;
		render();
		$('#filesTitle').focus();
	} catch (error) {
		$('#loginError').textContent = message(error);
	} finally {
		connect.disabled = false;
		connect.firstElementChild.textContent = '进入云盘';
	}
};
$('#logout').onclick = () => {
	dav = null;
	items = [];
	directory = '/';
	filter.value = '';
	status.textContent = '';
	entries.replaceChildren();
	$('#crumbs').replaceChildren();
	filename.value = $('#warning').textContent = '';
	drive.hidden = $('#tools').hidden = true;
	welcome.hidden = false;
	$('#art').hidden = false;
	$('#playback').hidden = $('#gestures').hidden = !available;
	$('#gestures span').textContent = '拖动旋转 · 滚轮缩放';
	$('#labels').replaceChildren();
	$('#selection').replaceChildren();
	$('#pager').hidden = true;
	$('#prev').onclick = $('#next').onclick = null;
	$('#filesTitle').textContent = '';
	orbitItems = [];
	scene?.display(null, [], []);
	action.onclose = null;
	$('#more').onclick = null;
	$('#username').focus();
};

function control(label, fn, shape) {
	const button = document.createElement('button');
	button.onclick = fn;
	if (shape) {
		button.title = label;
		button.setAttribute('aria-label', label);
		button.append(icon(shape));
	} else button.textContent = label;
	return button;
}

const dates = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
function sizeText(bytes) {
	const i = Math.min(4, Math.floor(Math.log(Math.max(1, bytes)) / Math.log(1024)));
	return Number((bytes / 1024 ** i).toFixed(1)) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][i];
}

function row(item) {
	const { name, href, folder, size, date } = item;
	const line = document.createElement('li');
	const details = document.createElement('span');
	const meta = document.createElement('small');
	meta.textContent = (folder ? '文件夹' : sizeText(size)) + ' · ' + dates.format(date);
	details.append(name, meta);
	const open = control('', () => (folder ? navigate(href) : download(item)));
	open.append(icon(folder ? Folder : File), details);
	line.append(open);
	if (!folder) line.append(control('下载 ' + name, () => download(item), Download));
	if (canMove(item)) line.append(control('移动 ' + name, () => moveFile(item), FolderInput));
	line.append(
		control('重命名 ' + name, () => promptAction('重命名', item), Pencil),
		control('删除 ' + name, () => promptAction('删除', item), Trash2),
	);
	return line;
}

function render() {
	const crumbs = $('#crumbs');
	crumbs.replaceChildren(control('全部文件', () => navigate('/')));
	let prefix = '/';
	for (const part of directory.split('/').filter(Boolean)) {
		prefix += part + '/';
		const path = prefix;
		crumbs.append(
			icon(ChevronRight),
			control(decodeURIComponent(part), () => navigate(path)),
		);
	}
	crumbs.lastChild.setAttribute('aria-current', 'page');
	renderList();
}

function renderList() {
	const spatial = Boolean(scene && available && !listMode);
	$('#art').hidden = !spatial;
	$('#list').hidden = spatial;
	$('#view').hidden = !available;
	$('#view').replaceChildren(icon(spatial ? List : Orbit), spatial ? '列表' : '星轨');
	$('#playback').hidden = !spatial;
	$('#gestures').hidden = !spatial;
	$('#gestures span').textContent = directory === '/' ? '拖动旋转 · 点击行星上传' : '拖动旋转 · 点击行星返回上级';
	$('#labels').replaceChildren();
	$('#selection').hidden = true;
	$('#selection').replaceChildren();
	$('#actions').hidden = false;
	$('#pager').hidden = true;
	const query = filter.value.trim().toLowerCase();
	const visible = items.filter((item) => item.name.toLowerCase().includes(query));
	$('#filesTitle').textContent = (query ? '匹配 ' : '共 ') + visible.length + ' 项';
	$('#empty').textContent = visible.length ? '' : query ? '没有匹配的文件' : '这里还没有文件，拖入文件即可上传';
	entries.replaceChildren();
	$('#more').onclick = null;
	if (spatial) {
		drawOrbit(visible, 0);
		return;
	}
	orbitItems = [];
	scene?.display(null, [], []);
	// Bound DOM work while keeping search available across the whole directory.
	const more = $('#more');
	let shown = 0;
	function appendBatch() {
		const batch = visible.slice(shown, shown + 100);
		entries.append(...batch.map(row));
		shown += batch.length;
		more.hidden = shown >= visible.length;
		more.textContent = '显示更多（剩余 ' + (visible.length - shown) + ' 项）';
	}
	appendBatch();
	more.onclick = () => {
		const first = shown;
		appendBatch();
		entries.children[first].firstChild.focus();
	};
}
filter.oninput = renderList;

async function run(label, task) {
	if (busy) return;
	busy = true;
	$('#logout').disabled = true;
	drive.setAttribute('aria-busy', 'true');
	status.classList.remove('error');
	status.textContent = label;
	try {
		status.textContent = (await task()) ?? '';
	} catch (error) {
		status.classList.add('error');
		status.textContent = message(error);
	} finally {
		busy = false;
		$('#logout').disabled = false;
		drive.removeAttribute('aria-busy');
	}
}
async function load(path) {
	const next = await dav.list(path);
	if (path !== directory) filter.value = '';
	items = next;
	directory = path;
	render();
}
const navigate = (path) => run('正在读取目录…', () => load(path));
$('#refresh').onclick = () => navigate(directory);

function download(item) {
	run('正在下载 ' + item.name + '…', async () => {
		const blob = await dav.download(item.href);
		const link = document.createElement('a');
		link.href = URL.createObjectURL(blob);
		link.download = item.name;
		link.click();
		setTimeout(() => URL.revokeObjectURL(link.href), 60000);
	});
}

$('#cancel').onclick = () => action.close('cancel');
function promptAction(title, item) {
	if (busy) return;
	const deleting = title === '删除';
	$('#actionTitle').textContent = title;
	$('#warning').textContent = deleting
		? '确定永久删除“' + item.name + '”' + (item.folder ? '及其中的全部内容' : '') + '？此操作无法撤销。'
		: '';
	filename.parentElement.hidden = filename.disabled = deleting;
	filename.value = item?.name ?? '';
	filename.placeholder = '输入文件夹名称';
	filename.autofocus = !deleting;
	$('#cancel').autofocus = deleting;
	$('#confirm').textContent = deleting ? '永久删除' : '确定';
	$('#confirm').classList.toggle('danger', deleting);
	action.returnValue = '';
	action.showModal();
	if (!deleting) filename.select();
	action.onclose = () => {
		if (action.returnValue !== 'ok') return;
		run('正在处理…', async () => {
			if (deleting) await dav.remove(item.href);
			else {
				const target = directory + checkName(filename.value);
				if (item) await dav.move(item.href, target);
				else await dav.mkdir(target);
				filter.value = '';
			}
			await load(directory);
			return title + '成功';
		});
	};
}
$('#create').onclick = () => promptAction('新建文件夹');
$('#upload').onclick = () => {
	if (!busy) $('#picker').click();
};
function upload(files) {
	if (!files.length) return;
	run('准备上传…', async () => {
		const failures = [];
		for (const [i, file] of files.entries()) {
			status.textContent = '正在上传 ' + (i + 1) + ' / ' + files.length + ' · ' + file.name;
			try {
				await dav.upload(directory + checkName(file.name), file);
			} catch (error) {
				failures.push(file.name + ' — ' + message(error));
			}
		}
		filter.value = '';
		await load(directory);
		if (failures.length) throw new Error(failures.length + ' 个文件上传失败。' + failures[0]);
		return '已上传 ' + files.length + ' 个文件';
	});
}
$('#picker').onchange = (event) => {
	upload(Array.from(event.target.files));
	event.target.value = '';
};
document.addEventListener('dragover', (e) => {
	if (!e.dataTransfer.types.includes('Files')) return;
	e.preventDefault();
	if (!drive.hidden && !busy && !$('dialog[open]')) drive.classList.add('drop');
});
document.addEventListener('dragleave', (e) => {
	if (!e.relatedTarget) drive.classList.remove('drop');
});
document.addEventListener('drop', (e) => {
	e.preventDefault();
	drive.classList.remove('drop');
	if (!drive.hidden && !busy && !$('dialog[open]')) upload(Array.from(e.dataTransfer.files));
});

const motion = $('#motion');
let scene,
	available = false,
	listMode = false,
	orbitItems = [];

function drawOrbit(matches, page) {
	const count = compact.matches ? 4 : 8;
	const pages = Math.ceil(matches.length / count);
	orbitItems = matches.slice(page * count, (page + 1) * count);
	const nodes = orbitItems.map((item, i) => {
		const node = control('', () => select(i));
		node.title = item.name;
		node.setAttribute('aria-pressed', 'false');
		const text = document.createElement('span');
		text.textContent = item.name;
		node.append(icon(item.folder ? Folder : File), text);
		node.ondblclick = () => openItem(i);
		return node;
	});
	$('#labels').replaceChildren(...nodes);
	$('#pager').hidden = pages < 2;
	$('#page').textContent = page + 1 + ' / ' + pages;
	$('#prev').onclick = () => drawOrbit(matches, (page + pages - 1) % pages);
	$('#next').onclick = () => drawOrbit(matches, (page + 1) % pages);
	scene.display(directory, orbitItems, nodes);
	select(-1);
}
function openItem(i) {
	const item = orbitItems[i];
	if (item) item.folder ? navigate(item.href) : download(item);
}
function parentPath() {
	return directory.split('/').slice(0, -2).join('/') + '/';
}
function canMove(item) {
	// Directory listings are sorted with folders first.
	return !item.folder && (directory !== '/' || items[0]?.folder);
}
function moveFile(item, target) {
	if (busy) return;
	const dialog = $('#move'),
		folder = $('#destination');
	folder.replaceChildren();
	if (directory !== '/') folder.add(new Option('上一级目录', parentPath()));
	for (const entry of items) if (entry.folder) folder.add(new Option(entry.name, entry.href));
	if (target) folder.value = target.href;
	$('#source').textContent = item.name;
	dialog.returnValue = '';
	dialog.onclose = () => {
		const path = folder.value;
		folder.replaceChildren();
		$('#source').textContent = '';
		dialog.onclose = null;
		if (dialog.returnValue === 'move' && path)
			run('正在移动…', async () => {
				await dav.move(item.href, path + encodeURIComponent(item.name));
				await load(directory);
				return '已移至 ' + decodeURIComponent(path);
			});
	};
	dialog.showModal();
}
function select(i) {
	const item = orbitItems[i];
	const selection = $('#selection');
	scene.highlight(i);
	Array.from($('#labels').children).forEach((el, j) => el.setAttribute('aria-pressed', String(i === j)));
	selection.hidden = !item;
	$('#actions').hidden = !!item;
	selection.replaceChildren();
	if (!item) return;
	const details = document.createElement('span');
	details.textContent = item.name;
	const meta = document.createElement('small');
	meta.textContent = (item.folder ? '文件夹' : sizeText(item.size)) + ' · ' + dates.format(item.date);
	details.append(meta);
	const enter = control(item.folder ? '进入' : '下载', () => openItem(i));
	enter.prepend(icon(item.folder ? Folder : Download));
	enter.className = 'primary';
	selection.append(details, enter);
	if (canMove(item)) selection.append(control('移动 ' + item.name, () => moveFile(item), FolderInput));
	selection.append(
		control('重命名 ' + item.name, () => promptAction('重命名', item), Pencil),
		control('删除 ' + item.name, () => promptAction('删除', item), Trash2),
		control('取消选择', () => select(-1), X),
	);
}
function center() {
	if (busy) return;
	if (directory === '/') $('#picker').click();
	else navigate(parentPath());
}
const compact = matchMedia('(max-width: 760px)');
compact.onchange = () => {
	if (!drive.hidden) renderList();
};
$('#view').onclick = () => {
	listMode = !listMode;
	renderList();
};
$('#reset').onclick = () => scene.reset();
motion.onclick = () => scene.pause();
document.addEventListener('keydown', (e) => {
	if (e.key === 'Escape' && !drive.hidden && !$('#selection').hidden && !$('dialog[open]')) select(-1);
});
function ready(paused) {
	const changed = available !== (paused !== null);
	available = paused !== null;
	$('#playback').hidden = $('#gestures').hidden = !available || $('#art').hidden;
	motion.title = paused ? '播放动画' : '暂停动画';
	motion.setAttribute('aria-label', motion.title);
	motion.replaceChildren(icon(paused ? Play : Pause));
	if (changed && scene && !drive.hidden) renderList();
}
const canvas = $('canvas');
canvas.tabIndex = -1;
if (canvas.getContext('webgl2', { alpha: true, antialias: true, powerPreference: 'low-power' })) {
	import('/?ui=scene.js')
		.then(({ start }) => {
			scene = start(canvas, { select, open: openItem, center, ready, moveFile });
			canvas.tabIndex = 0;
			if (!drive.hidden) renderList();
		})
		.catch((error) => console.warn('3D scene unavailable', error));
}
