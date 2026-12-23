// Static nonce-authorized code only. Treat all catalog strings as plain text.
export const client = String.raw`
'use strict';
const $ = (id) => document.getElementById(id);
const writable = document.body.dataset.writable === 'true';
const csrf = document.querySelector('meta[name=csrf]').content;
const dialog = $('details');
const tabs = document.querySelectorAll('[data-tab]');
let active = 'all',
  cursor = null,
  next = null,
  historyStack = [];
let editing,
  confirmAction,
  busy = false,
  generation = 0,
  debounce,
  toast;

function node(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}

function icon(name, size = 18) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  for (const [attr, val] of Object.entries({
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.7',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  }))
    svg.setAttribute(attr, val);
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}
function feedback(message) {
  clearTimeout(toast);
  $('feedback').textContent = message;
  toast = setTimeout(() => ($('feedback').textContent = ''), 3200);
}
function action(symbol, label, handler) {
  const button = node('button', 'action');
  button.title = label;
  button.setAttribute('aria-label', label);
  button.append(icon(symbol));
  button.onclick = handler;
  return button;
}
async function api(path, input) {
  const response = await fetch('/api/documents/' + path, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', 'X-Mote-CSRF': csrf },
    body: JSON.stringify(input),
  });
  if (!response.ok)
    throw new Error(
      {
        400: '输入无效，请检查后重试。',
        403: '会话已失效，请刷新页面并重新登录。',
        409: '文档已发生变化，请刷新列表后重试。',
      }[response.status] || '操作结果暂时无法确认，请先刷新列表。',
    );
  return response.json();
}
const size = (n) =>
  n < 1024
    ? n + ' B'
    : n < 1048576
      ? (n / 1024).toFixed(1) + ' KB'
      : (n / 1048576).toFixed(1) + ' MB';
const pad = (n) => String(n).padStart(2, '0');
function row(item) {
  const el = node('article', 'row');
  const title = node('div', 'title');
  const doc = node('span', 'docicon');
  doc.append(icon('doc', 22));
  const info = node('div', 'info');
  const label = item.displayName || item.title || item.filename;
  const link = node(item.state === 'active' ? 'a' : 'strong', '', label);
  link.title = label;
  if (item.state === 'active') {
    link.href = item.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  }
  info.append(link, node('p', 'address truncate', item.url.slice(8)));
  title.append(doc, info);
  const d = new Date(item.createdAt);
  const date = node(
    'time',
    'date',
    d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()),
  );
  date.dateTime = item.createdAt;
  date.append(node('small', '', pad(d.getHours()) + ':' + pad(d.getMinutes())));
  const state = node(
    'span',
    'state ' + item.state,
    {
      active: '可访问',
      disabled: '已停用',
      deleting: item.jobState === 'failed' ? '清理失败' : '清理中',
    }[item.state],
  );
  const tools = node('div', 'tools');
  if (item.state !== 'deleting') {
    if (writable) {
      const star = action('star', item.favorite ? '取消收藏' : '收藏', () =>
        change(
          item,
          'favorite',
          { value: !item.favorite },
          item.favorite ? '已取消收藏' : '已收藏',
        ),
      );
      star.classList.toggle('marked', item.favorite);
      star.setAttribute('aria-pressed', String(item.favorite));
      tools.append(star);
    }
    tools.append(
      action('copy', '复制链接', async () => {
        try {
          await navigator.clipboard.writeText(item.url);
          feedback('链接已复制');
        } catch {
          window.prompt('请手动复制链接', item.url);
        }
      }),
    );
  }
  tools.append(action('more', '管理文档', () => openDetails(item)));
  el.append(title, date, node('span', 'bytes', size(item.bytes)), state, tools);
  return el;
}

function empty(title, hint, button, handler) {
  const box = node('div', 'empty');
  box.append(icon('doc', 32), node('h3', '', title), node('p', 'muted', hint));
  if (button) {
    const btn = node('button', 'btn', button);
    btn.onclick = handler;
    box.append(btn);
  }
  $('rows').replaceChildren(box);
}
async function load() {
  const token = ++generation;
  $('rows').setAttribute('aria-busy', 'true');
  $('prev').disabled = $('next').disabled = true;
  const state = $('state').value,
    q = $('query').value.trim();
  try {
    const data = await api('search', {
      q,
      state,
      cursor,
      archived: active === 'archived',
      favorite: active === 'favorite',
    });
    if (token !== generation) return;
    if (!data.items.length && historyStack.length) {
      cursor = historyStack.pop();
      return load();
    }
    next = data.next;
    $('rows').replaceChildren(...data.items.map(row));
    if (!data.items.length) {
      if (q || active !== 'all' || state !== 'all')
        empty('没有匹配的文档', '试试其他关键词或访问状态。', '重置筛选', () => {
          $('query').value = '';
          $('state').value = 'all';
          select('all');
        });
      else empty('还没有文档', '通过 CLI 或 MCP 发布 Markdown 后，链接会显示在这里。');
    }
    $('count').textContent =
      '第 ' + (historyStack.length + 1) + ' 页 · ' + data.items.length + ' 篇文档';
    $('prev').disabled = !historyStack.length;
    $('next').disabled = !next;
  } catch (e) {
    if (token !== generation) return;
    $('count').textContent = '';
    empty('无法读取文档', e.message, '重新载入', () => location.reload());
  } finally {
    if (token === generation) $('rows').removeAttribute('aria-busy');
  }
}
function reset() {
  clearTimeout(debounce);
  cursor = null;
  historyStack = [];
  load();
}
function select(value) {
  active = value;
  for (const tab of tabs) tab.setAttribute('aria-pressed', String(tab.dataset.tab === active));
  reset();
}
for (const tab of tabs) tab.onclick = () => select(tab.dataset.tab);
$('query').oninput = () => {
  clearTimeout(debounce);
  debounce = setTimeout(reset, 240);
};
$('query').onkeydown = (e) => {
  if (e.key === 'Enter') reset();
};
$('state').onchange = () => {
  if ($('state').value === 'deleting') select('all');
  else reset();
};
$('prev').onclick = () => {
  cursor = historyStack.pop();
  load();
};
$('next').onclick = () => {
  historyStack.push(cursor);
  cursor = next;
  load();
};
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && !dialog.open && document.activeElement !== $('query')) {
    e.preventDefault();
    $('query').focus();
  }
});

function canDiscardDraft() {
  if (!dialog.open || editing.state === 'deleting') return true;
  if ($('name').value === (editing.displayName || '') && $('note').value === (editing.note || ''))
    return true;
  return window.confirm('管理名称或备注有未保存的修改。要放弃修改并继续吗？');
}

function openDetails(item) {
  if (busy) return;
  editing = item;
  $('issue').textContent = '';
  $('heading').textContent = item.state === 'deleting' ? '清理进度' : '管理文档';
  $('original').textContent = item.title;
  $('address').textContent = item.url;
  $('file').textContent =
    item.filename + ' · ' + size(item.bytes) + ' · ' + new Date(item.createdAt).toLocaleString();
  $('editor').hidden = item.state === 'deleting';
  $('confirmation').hidden = true;
  $('cleanup').hidden = item.state !== 'deleting';
  $('progress').textContent =
    (item.jobState === 'failed' ? '清理中断' : '清理尚未完成') +
    '，链接已失效。已尝试 ' +
    (item.attempts || 0) +
    ' 次。';
  $('name').value = item.displayName || '';
  $('note').value = item.note || '';
  $('name').readOnly = $('note').readOnly = !writable;
  $('saveBar').hidden = $('actions').hidden = $('retry').hidden = !writable;
  $('archive').textContent = item.archived ? '取消归档' : '归档';
  $('access').textContent = item.state === 'active' ? '停用链接' : '恢复链接';
  if (!dialog.open) dialog.showModal();
  if (item.state !== 'deleting') {
    api('details', { id: item.id, revision: item.revision })
      .then((data) => {
        if (editing === item)
          $('file').textContent +=
            ' · 正文 ' +
            size(data.markdownBytes) +
            ' · ' +
            data.assetCount +
            ' 个资源 ' +
            size(data.assetBytes);
      })
      .catch(() => {
        if (editing === item) $('file').textContent += ' · 暂时无法获取大小明细';
      });
  }
}
function confirmChange(kind) {
  confirmAction = kind;
  $('issue').textContent = '';
  $('editor').hidden = true;
  $('confirmation').hidden = false;
  $('confirmId').value = '';
  $('confirmLabel').hidden = kind !== 'delete';
  $('heading').textContent = kind === 'delete' ? '永久删除文档' : '停用链接';
  $('impact').textContent =
    kind === 'delete'
      ? '原链接将立即失效。正文、全部图片和管理信息将被永久清除，无法撤销。'
      : '新请求将无法查看正文和图片。你可以随时恢复原链接。';
  $('confirm').textContent = kind === 'delete' ? '永久删除' : '确认停用';
  $('confirm').disabled = kind === 'delete';
  if (kind === 'delete') $('confirmId').focus();
  else $('cancel').focus();
}
async function change(item, action, fields, message) {
  if (busy || (action !== 'edit' && !canDiscardDraft())) return;
  busy = true;
  $('issue').textContent = '';
  dialog.setAttribute('aria-busy', 'true');
  dialog.inert = true;
  try {
    const result = await api('update', { id: item.id, revision: item.revision, action, ...fields });
    if (dialog.open) dialog.close();
    feedback(result.pending ? '链接已撤回，请在清理中查看进度。' : message);
    await load();
  } catch (e) {
    if (dialog.open) {
      $('issue').textContent = e.message;
      load();
    } else {
      feedback(e.message);
      load();
    }
  } finally {
    busy = false;
    dialog.inert = false;
    dialog.removeAttribute('aria-busy');
  }
}
$('confirmId').oninput = () => {
  $('confirm').disabled = $('confirmId').value !== editing.id;
};
dialog.oncancel = (e) => {
  if (busy || !canDiscardDraft()) e.preventDefault();
};
$('close').onclick = () => {
  if (!busy && canDiscardDraft()) dialog.close();
};
$('cancel').onclick = () => {
  $('issue').textContent = '';
  $('editor').hidden = false;
  $('confirmation').hidden = true;
  $('heading').textContent = '管理文档';
  $(confirmAction === 'delete' ? 'remove' : 'access').focus();
};
$('save').onclick = () =>
  change(editing, 'edit', { displayName: $('name').value, note: $('note').value }, '修改已保存');
$('archive').onclick = () =>
  change(
    editing,
    'archive',
    { value: !editing.archived },
    editing.archived ? '已取消归档' : '已归档，原链接仍保持当前访问状态',
  );
$('access').onclick = () =>
  editing.state === 'active'
    ? confirmChange('disable')
    : change(editing, 'restore', {}, '原链接已恢复');
$('remove').onclick = () => confirmChange('delete');
$('confirm').onclick = () =>
  change(
    editing,
    confirmAction,
    { confirmId: $('confirmId').value },
    confirmAction === 'delete' ? '文档已删除' : '链接已停用',
  );
$('retry').onclick = () => change(editing, 'retry', { jobId: editing.jobId }, '文档已删除');
load();
`;
