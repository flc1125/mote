import { documentClient } from './document-client.js';
import { recoveryClient } from './recovery-client.js';
import { shareLinkClient } from './share-link-client.js';

// Static nonce-authorized code only. Treat all catalog strings as plain text.
export const client = String.raw`
'use strict';
const $ = (id) => document.getElementById(id);
const writable = document.body.dataset.writable === 'true';
const draftMode = document.body.dataset.drafts;
const csrf = document.querySelector('meta[name=csrf]').content;
const dialog = $('details');
const tabs = document.querySelectorAll('[data-tab]');
let active = 'all',
  cursor = null,
  next = null,
  historyStack = [];
let editing,
  confirmAction,
  selectedVersion,
  returnFocus,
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
  const response = await fetch('/api/' + path, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', 'X-Mote-CSRF': csrf },
    body: JSON.stringify(input),
  });
  if (path === 'sites/subdomain' && response.status === 409) {
    const result = await response.json();
    if (result.error === 'SUBDOMAIN_UNAVAILABLE') throw new Error('该名称已不可用，请换一个。');
  }
  if (path === 'sites/drafts' && (response.status === 409 || response.status === 429)) {
    const result = await response.json();
    if (input.operationId && Object.keys(result).length === 1 &&
        ((response.status === 409 && result.error === 'OPERATION_ID_REUSED') ||
        (response.status === 429 && result.error === 'OPERATION_LIMITED')))
      throw Object.assign(new Error(), { code: result.error });
    if (result.error === 'DRAFT_STALE')
      throw new Error('正式版已切换，无法上线这份草稿。请核对最新内容后另存草稿。');
    if (result.error === 'STATE_CONFLICT')
      throw new Error('当前无法执行该操作，请重新核对站点和草稿。');
  }
  if (!response.ok && path === 'publications/share-link')
    throw Object.assign(new Error(), { status: response.status });
  if (!response.ok)
    throw new Error(
      {
        400: path.startsWith('sites/subdomain') ? '名称格式无效或已保留，请仅输入 3–63 位可用前缀。' : '输入无效，请检查后重试。',
        403: '会话已失效，请刷新页面并重新登录。',
        404: '记录不可用，请关闭窗口并刷新列表。',
        409: '内容已发生变化，请关闭窗口，刷新列表后重试。',
      }[response.status] || '操作结果暂时无法确认，请先刷新列表。',
    );
  if(path==='documents/preview-image')return response.blob();
  return response.json();
}
${recoveryClient}
${documentClient}
${shareLinkClient}
const size = (n) =>
  n < 1024
    ? n + ' B'
    : n < 1048576
      ? (n / 1024).toFixed(1) + ' KB'
      : (n / 1048576).toFixed(1) + ' MB';
const pad = (n) => String(n).padStart(2, '0');
function accessLabel(item) {
  return ({link:'凭链接',pending:'待设密',password:'密码保护'})[item.accessMode] || '凭链接';
}
function row(item) {
  const el = node('article', 'row');
  const title = node('div', 'title');
  const doc = node('span', 'docicon');
  doc.append(icon('doc', 22));
  const info = node('div', 'info');
  const site = item.kind === 'site';
  const share = item.customUrl || item.url;
  const label = item.displayName || item.title || item.filename || item.id;
  const readable = item.state === 'active' && !item.expired && item.accessMode !== 'pending';
  const link = node(readable ? 'a' : 'strong', '', label);
  link.title = label;
  if (readable) {
    link.href = share;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  }
  info.append(
    link,
    node(
      'p',
      'address truncate',
      (site ? 'Site' + (item.version ? ' v' + item.version : '') : 'Markdown') +
        ' · ' +
        share.slice(8),
    ),
  );
  if (item.expiresAt) info.append(node('small', 'muted', (item.expired?'已到期 · ':'截止 ') + new Date(item.expiresAt).toLocaleString() + ' · ' + accessLabel(item)));
  title.append(doc, info);
  const d = new Date(item.updatedAt);
  const date = node(
    'time',
    'date',
    d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()),
  );
  date.dateTime = item.updatedAt;
  date.append(node('small', '', pad(d.getHours()) + ':' + pad(d.getMinutes())));
  const state = node(
    'span',
    'state ' + item.state,
    {
      active: item.expired ? '已到期' : item.accessMode && item.accessMode !== 'link' ? accessLabel(item) : '可访问',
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
      action('copy', item.customUrl ? '复制自定义地址' : site ? '复制固定链接' : '复制链接', () => copyValue(share)),
    );
  }
  tools.append(action('more', site ? '管理站点' : '管理文档', () => openDetails(item)));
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
    const data = await api('publications/search', {
      kind: $('kind').value,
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
      if (q || active !== 'all' || state !== 'all' || $('kind').value !== 'all')
        empty('没有匹配的发布记录', '试试其他关键词或访问状态。', '重置筛选', () => {
          $('query').value = '';
          $('state').value = $('kind').value = 'all';
          select('all');
        });
      else empty('还没有发布记录', '通过 CLI 或 MCP 发布后，链接会显示在这里。');
    }
    $('count').textContent =
      '第 ' + (historyStack.length + 1) + ' 页 · ' + data.items.length + ' 条记录';
    $('prev').disabled = !historyStack.length;
    $('next').disabled = !next;
  } catch (e) {
    if (token !== generation) return;
    $('count').textContent = '';
    empty('无法读取发布记录', e.message, '重新载入', () => location.reload());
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
$('kind').onchange = reset;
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

function versionRow(item, version, draft) {
  const box = node('div', 'version');
  const header = node('div', 'between');
  const buttons = node('div', 'inline');
  const label = 'v' + version.version;
  const button = (text, cls, handler) => {
    const b = node('button', cls, text);
    b.onclick = handler;
    buttons.append(b);
  };
  header.append(node('strong', '', label + (draft ? ' · 基于 v' + version.baseVersion : version.current ? ' · 当前' : '')), buttons);
  box.append(
    header,
    node(
      'p',
      'muted',
      version.fileCount +
        ' 个文件 · ' +
        size(version.bytes) +
        ' · ' +
        (draft ? '保存于 ' : '上线于 ') + new Date(draft ? version.savedAt : version.committedAt).toLocaleString(),
    ),
  );
  if (draft && version.cleanupPending) {
    box.append(node('p', 'muted', '已丢弃，预览已撤回。文件尚未清理完成。'));
    button('继续清理', '', () => change(item, 'retry-draft', { deploymentId: version.deploymentId }, label + ' 草稿已清理'));
    return box;
  }
  if (version.state === 'deleting') {
    box.append(
      node(
        'p',
        'muted',
        (version.jobState === 'failed' ? '清理中断' : '清理中') +
          '，预览已失效。已尝试 ' +
          version.attempts +
          ' 次。',
      ),
    );
    if (writable)
      button('继续清理', '', () =>
        change(
          item,
          'retry-version',
          { deploymentId: version.deploymentId, jobId: version.jobId },
          label + ' 已删除',
        ),
      );
    return box;
  }
  if (version.previewUrl) {
    const link = node('a', '', draft ? '本人预览' : '预览');
    link.href = version.previewUrl;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    buttons.append(link);
  }
  if (draft) {
    if (version.stale)
      box.append(node('p', 'danger', '已过时。保存后正式版曾经切换，请核对最新内容后另存草稿。'));
    if (version.actions.includes('promote') && recoveryMode === 'read')
      box.append(node('p', 'muted', '目前仅可核对上线结果，暂不能上线。'));
    if (version.actions.includes('promote') && recoveryMode !== 'read')
      button('上线', '', () => confirmChange('promote-draft', { ...version, access: draft.access, expired: draft.expired }));
    if (version.actions.includes('discard'))
      button('丢弃', 'danger', () => confirmChange('discard-draft', version));
    return box;
  }
  if (writable && !version.current) {
    if (item.state === 'active') button('回滚', '', () => confirmChange('rollback', version));
    button('删除版本', 'danger', () => confirmChange('delete-version', version));
  }
  return box;
}
let detailToken = 0;
async function loadDrafts(item, token, before) {
  const more = $('moreDrafts');
  const rows = $('draftRows');
  more.hidden = true;
  if (!before) rows.textContent = '正在读取草稿…';
  try {
    const data = await api('sites/drafts', { kind: 'site', id: item.id, action: 'list-drafts', before });
    if (detailToken !== token) return;
    if (data.siteId !== item.id || data.revision !== item.revision || data.liveVersion !== item.version)
      throw new Error('站点已变更，请关闭窗口，刷新列表后重新核对。');
    if (!before) rows.replaceChildren();
    rows.append(...data.items.map((v) => versionRow(item, v, data)));
    if (!rows.childElementCount) rows.append(node('p', 'muted', '暂无草稿'));
    more.hidden = !data.nextBefore;
    more.onclick = () => loadDrafts(item, token, data.nextBefore);
  } catch (e) {
    if (detailToken !== token) return;
    rows.replaceChildren(node('p', 'danger', e.message));
    load();
  }
}
async function loadVersions(item, token, before = null) {
  const more = $('moreVersions');
  more.hidden = true;
  try {
    if (item.kind === 'document') {
      const data = await api('documents/versions', { id: item.id, revision: item.revision, before });
      if (detailToken !== token) return;
      if (data.id !== item.id || data.revision !== item.revision)
        throw new Error('请刷新并核对版本。');
      item.version = data.currentVersion;
      if (!before) {
        $('versions').replaceChildren();
        $('file').textContent = '当前 v' + data.currentVersion + ' · ' + $('file').textContent;
      }
      $('versions').append(...data.items.map(v => documentRow(item, v, token)));
      more.hidden = !data.nextBefore;
      more.onclick = () => loadVersions(item, token, data.nextBefore);
      return;
    }
    const data = await api('sites/details', { id: item.id, revision: item.revision, before });
    if (detailToken !== token) return;
    if (!before) $('versions').replaceChildren();
    $('versions').append(...data.versions.map((v) => versionRow(item, v)));
    more.hidden = !data.next;
    more.onclick = () => loadVersions(item, token, data.next);
  } catch (e) {
    if (detailToken !== token) return;
    if (!before) $('versions').replaceChildren();
    $('issue').textContent = e.message;
    load();
  }
}

async function copyValue(value) {
  try {
    await navigator.clipboard.writeText(value);
    feedback('已复制');
  } catch {
    window.prompt('请手动复制', value);
  }
}

let checkedAlias;
function clearAliasCheck() {
  checkedAlias = null;
  $('availability').textContent = '3–63 位字母、数字或连字符，首尾不能是连字符。';
  $('bind').disabled = true;
}

function showDomains(item) {
  $('domains').hidden = item.kind !== 'site';
  $('domains').open = false;
  $('siteLinks').replaceChildren();
  if (item.kind !== 'site') return;
  for (const [label, value] of [['自定义地址', item.customUrl], ['原始地址', item.url], ['站点 ID', item.id]]) {
    if (!value) continue;
    const line = node('div', 'between');
    line.append(node('span', 'muted', label), node('span', 'address', value),
      action('copy', '复制' + label, () => copyValue(value)));
    $('siteLinks').append(line);
  }
  $('aliasEditor').hidden = document.body.dataset.aliases !== 'true' || item.state !== 'active';
  $('suffix').textContent = new URL(item.url).hostname.slice(item.id.length);
  $('alias').value = item.subdomain || '';
  $('unbind').hidden = !item.customUrl;
  $('bind').textContent = item.customUrl ? '更换' : '绑定';
  clearAliasCheck();
}

$('alias').oninput = clearAliasCheck;
$('checkAlias').onclick = async () => {
  const token = detailToken;
  const subdomain = $('alias').value;
  clearAliasCheck();
  const current = () => dialog.open && detailToken === token && $('alias').value === subdomain;
  $('availability').textContent = '正在检查…';
  try {
    const data = await api('sites/subdomain/check', {id: editing.id, subdomain});
    if (!current()) return;
    if (data.available && !data.current) {
      checkedAlias = data.subdomain;
      $('bind').disabled = false;
    }
    $('availability').textContent = data.current ? '本站已使用此名称。' :
      data.available ? data.subdomain + $('suffix').textContent + ' 可用。' : '该名称不可用，请换一个。';
  } catch (e) {
    if (current()) $('availability').textContent = e.message;
  }
};
$('bind').onclick = () => {
  if (checkedAlias) confirmChange('bind');
};
$('unbind').onclick = () => confirmChange('unbind');

function openDetails(item) {
  if (busy) return;
  editing = item;
  const token = ++detailToken;
  const site = item.kind === 'site';
  $('issue').textContent = '';
  $('heading').textContent =
    item.state === 'deleting' ? '清理进度' : site ? '管理站点' : '管理文档';
  $('original').textContent = site ? item.displayName || item.id : item.title;
  $('address').textContent = item.customUrl || item.url;
  showDomains(item);
  $('protection').open = false;
  $('policyLabel').textContent = accessLabel(item) + (item.expired ? ' · 已到期' : '') + (item.state === 'disabled' ? ' · 已停用' : '');
  $('deadline').textContent = (item.expiresAt ? '作品截止 ' + localTime(item.expiresAt) : '作品长期有效') + '。验证后最多记住 24 小时，作品提前到期时同时失效。';
  $('setExpiry').textContent = item.expired ? '续期' : '设置有效期';
  $('clearExpiry').hidden = !item.expiresAt;
  $('revoke').hidden = item.accessMode !== 'password';
  $('unprotect').hidden = item.accessMode === 'link';
  $('until').value = $('newPassword').value = $('repeatPassword').value = '';
  $('duration').value = '7d';
  $('until').hidden = true;
  $('file').textContent =
    item.state === 'deleting'
      ? ''
      : (site ? '当前正式版 v' + item.version + ' · ' + item.fileCount + ' 个文件' : item.filename) +
        ' · ' +
        size(item.bytes) +
        (!site && item.createdAt ? ' · 首次发布于 ' + new Date(item.createdAt).toLocaleString() : '') +
        ' · 更新于 ' +
        new Date(item.updatedAt).toLocaleString();
  $('name').placeholder = site ? '留空使用站点 ID' : '留空使用公开标题';
  $('remove').textContent = site ? '永久删除整站' : '永久删除';
  $('history').hidden = !site && documentMode === 'off';
  $('drafts').hidden = !site || draftMode === 'off';
  $('versions').textContent = '正在读取版本…';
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
    loadShareLink(item, token);
    if (site) {
      if (draftMode !== 'off') loadDrafts(item, token);
      return loadVersions(item, token);
    }
    if (documentMode !== 'off') loadVersions(item, token);
    api('documents/details', { id: item.id, revision: item.revision })
      .then((data) => {
        if (token === detailToken)
          $('file').textContent +=
            ' · 正文 ' +
            size(data.markdownBytes) +
            ' · ' +
            data.assetCount +
            ' 个资源 ' +
            size(data.assetBytes);
      })
      .catch(() => {
        if (token === detailToken) $('file').textContent += ' · 暂时无法获取大小明细';
      });
  }
}
function confirmChange(kind, version) {
  confirmAction = kind;
  selectedVersion = version;
  returnFocus = document.activeElement;
  const site = editing.kind === 'site';
  const remove = kind === 'delete';
  const addresses = editing.customUrl ? '原始地址和自定义地址' : '固定链接';
  const current = 'v' + editing.version;
  const label = version ? 'v' + version.version : '';
  const promotion = kind === 'promote-draft';
  const expiry = version?.access?.expiresAt;
  const warning = promotion && (version.access.mode === 'pending' || version.expired || (expiry && Date.parse(expiry) <= Date.now()));
  $('draftWarning').hidden = !warning;
  const [heading, impact, submit] = {
    'promote-draft': [
      '确认上线草稿 ' + label,
      '将用草稿 ' + label + ' 替换当前正式版 ' + current + ' 的全部文件。' +
        addresses + '不变，沿用' + accessLabel({accessMode: version?.access?.mode}) +
        '设置，' + (expiry ? '截止 ' + new Date(expiry).toLocaleString() : '未设置截止时间') + '。',
      '确认上线',
    ],
    'discard-draft': [
      '丢弃草稿 ' + label,
      '草稿 ' + label + '（' + size(version?.bytes || 0) + '）的预览将立即撤回，文件将永久清除。当前正式版 ' +
        current + ' 和其他草稿不受影响。',
      '确认丢弃',
    ],
    bind: [
      '确认自定义地址',
      '任何人都能通过 ' + checkedAlias + $('suffix').textContent + ' 访问站点。' +
        (editing.customUrl ? '旧地址 ' + editing.customUrl + ' 将失效。' : '') +
        '原始地址仍然有效。不同地址的浏览器本地数据独立。',
      '确认绑定',
    ],
    unbind: [
      '确认解绑',
      '解绑后 ' + editing.customUrl + ' 将无法访问。原始地址仍然有效，只有本站可重新绑定该名称。',
      '确认解绑',
    ],
    rollback: [
      '确认回滚',
      '将当前 ' + current + ' 切换到 ' + label + '。' +
        (site ? '' : '正文与上传图片一同切换，保留当前访问设置（' + $('policyLabel').textContent + '）。') +
        addresses + '不变，所有版本都会保留。',
      '确认回滚',
    ],
    'delete-version': [
      '永久删除 ' + label,
      (site ? '' : '文档 ' + editing.id + '。') + '仅删除 ' +
        label +
        '（' +
        size(version?.bytes || 0) +
        '）的文件和预览，无法再回滚到该版本。当前 ' +
        current +
        '、' + addresses + '和其他版本不受影响。',
      '永久删除版本',
    ],
    delete: site
      ? [
          '永久删除整站',
          addresses + '及全部预览将立即失效。当前 ' +
            current +
            '、所有草稿、历史版本、资源和管理信息将永久清除，无法撤销。',
          '永久删除整站',
        ]
      : [
          '永久删除文档',
          '原链接将立即失效。全部版本的正文、图片和管理信息将被永久清除，无法撤销。',
          '永久删除',
        ],
    disable: [
      '停用链接',
      site
        ? addresses + '、所有版本预览和资源都将停止访问。恢复后原链接和版本保持不变。'
        : '新请求将无法查看正文和图片。你可以随时恢复原链接。',
      '确认停用',
    ],
  }[kind];
  $('issue').textContent = '';
  $('editor').hidden = true;
  $('confirmation').hidden = false;
  $('confirmId').value = '';
  $('confirmLabel').hidden = !remove;
  $('prompt').textContent = site
    ? '输入站点 ID 确认删除整站 · ' + editing.id
    : '输入文档 ID 确认删除';
  $('heading').textContent = heading;
  $('impact').textContent = impact + (shareLinks && (kind === 'disable' || remove)
    ? ' 一键链接和全部读者会话将失效。' + (remove ? '' : '恢复原地址后也不会恢复这些授权。') : '');
  $('confirm').textContent = submit;
  $('confirm').classList.toggle('danger', remove || kind === 'delete-version' || kind === 'discard-draft');
  $('confirm').disabled = remove;
  if (remove) $('confirmId').focus();
  else $('cancel').focus();
}
async function change(item, action, fields, message) {
  if (busy || (action !== 'edit' && !canDiscardDraft())) return;
  busy = true;
  $('issue').textContent = '';
  dialog.setAttribute('aria-busy', 'true');
  dialog.inert = true;
  const token = detailToken;
  const draftAction = ['retry-draft', 'promote-draft', 'discard-draft'].includes(action);
  try {
    const versionAction = ['rollback', 'delete-version', 'retry-version'].includes(action);
    const result = versionAction && item.kind === 'document'
      ? action === 'rollback'
        ? await rollbackDocument({ id: item.id, revision: item.revision, version: fields.version }, item.version)
        : await api('documents/' + action, { id: item.id, revision: item.revision, ...fields })
      : action === 'retry-draft'
      ? await api('sites/retry-draft', { id: item.id, revision: item.revision, ...fields })
      : action === 'promote-draft'
      ? await promoteDraft({ kind: 'site', id: item.id, revision: item.revision, action, ...fields })
      : draftAction
      ? await api('sites/drafts', { kind: 'site', id: item.id, revision: item.revision, action, ...fields })
      : action === 'share-link'
      ? await api('publications/share-link', {kind:item.kind,id:item.id,revision:item.revision,...fields})
      : action === 'policy'
      ? await api('publications/access', {kind:item.kind,id:item.id,revision:item.revision,...fields})
      : action === 'subdomain'
      ? await api('sites/subdomain', {id: item.id, revision: item.revision, ...fields})
      : versionAction
      ? await api('sites/' + action, { siteId: item.id, revision: item.revision, ...fields })
      : await api((item.kind === 'site' ? 'sites' : 'documents') + '/update', {
          id: item.id,
          revision: item.revision,
          action,
          ...fields,
        });
    if (action === 'share-link' && fields.action !== 'revoke-share-link') {
      if (dialog.open && detailToken === token) showShareReceipt(item, result);
      load();
      return;
    }
    if (action === 'policy' && result.generatedPassword) window.prompt('密码已保存，仅显示这一次。请单独复制并妥善保管。', result.generatedPassword);
    if (dialog.open) dialog.close();
    feedback(
      action === 'promote-draft' && result.expired
        ? message + '，分享已到期，读者仍无法访问。'
        : action === 'promote-draft' && result.access?.mode === 'pending'
        ? message + '，设密后读者才能访问。'
        : draftAction && (result.cleanupPending || result.pending)
        ? '草稿预览已撤回，请在未上线草稿中继续清理。'
        : result.pending
        ? versionAction
          ? '该版本预览已撤回，请在历史版本中继续清理。'
          : '链接已撤回，请在清理中查看进度。'
        : message,
    );
    await load();
  } catch (e) {
    if (action === 'share-link') {
      clearShareLink();
      $('shareIssue').textContent = e.status === 409
        ? '作品或链接状态已变更，请关闭窗口并刷新列表核对。'
        : '一键链接操作结果暂时无法确认，请关闭窗口并刷新列表核对。请勿重复提交。';
      load();
      return;
    }
    if (dialog.open) {
      if (draftAction || (item.kind === 'document' && action === 'rollback'))
        $('confirm').disabled = true;
      $('issue').textContent = draftAction && e instanceof TypeError
        ? '操作结果暂时无法确认，请关闭窗口并刷新列表核对。' : e.message;
      load();
    } else {
      feedback(e.message);
      load();
    }
  } finally {
    busy = false;
    dialog.inert = false;
    dialog.removeAttribute('aria-busy');
    if (shareLinks && !$('shareReceipt').hidden) $('copyShare').focus();
  }
}
dialog.addEventListener('close', () => {
  clearShareLink();
  $('versions').replaceChildren();
  $('newPassword').value = $('repeatPassword').value = '';
});
function policy(action, message, fields = {}) {
  if (shareLinks && editing.accessMode === 'password') {
    if (['password','generate','remove-password'].includes(action))
      message += ' 原有一键链接和全部读者会话会立即失效。';
    if (action === 'revoke' && (!shareStatus || shareStatus.status === 'active'))
      message += ' 一键链接仍会有效。若链接泄露，请单独撤销一键链接。';
  }
  if (busy || !window.confirm(message + (editing.state === 'disabled' ? ' 当前链接仍会保持停用。' : ''))) return;
  return change(editing, 'policy', {action, ...fields}, '访问权限已更新');
}
$('setPassword').onclick = () => {
  const password = $('newPassword').value;
  if (!password.trim() || password !== $('repeatPassword').value || new TextEncoder().encode(password).length > 256)
    return $('issue').textContent = '请确认两次密码相同，非空且不超过 256 字节。';
  policy('password', '保存密码并撤销已有会话？', {password});
};
$('generate').onclick = () => policy('generate','生成新密码并撤销已有会话？新密码仅显示一次。');
$('revoke').onclick = () => policy('revoke','撤销全部读者会话？读者可以使用当前密码重新验证。');
$('unprotect').onclick = () => policy('remove-password','移除密码后，在有效期内任何持有链接的人都可以访问。确认继续？');
$('duration').onchange = () => { $('until').hidden = $('duration').value !== 'custom'; };
$('setExpiry').onclick = () => {
  const duration = $('duration').value;
  const date = new Date(duration === 'custom' ? $('until').value : Date.now() + ({'1h':1,'24h':24,'7d':168})[duration]*3600000);
  if (!(date.getTime() > Date.now())) return $('issue').textContent = '请选择将来的时间。';
  policy('expiry','作品将在 ' + localTime(date) + ' 到期。缩短期限会同时缩短现有会话，延长期限不会为已有会话续时。' + shareExpiryImpact(date.getTime()) + ' 确认保存？',
    duration === 'custom' ? {expiresAt:date.toISOString()} : {expiresIn:duration});
};
$('clearExpiry').onclick = () => policy('clear-expiry','取消期限后，作品将按现有权限长期开放，已有会话不会续时。' + shareExpiryImpact(null) + ' 确认取消？');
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
  $('heading').textContent = editing.kind === 'site' ? '管理站点' : '管理文档';
  returnFocus?.focus();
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
    : change(editing, 'restore', {}, editing.expired ? '已恢复，分享已到期，请续期' : editing.accessMode === 'pending' ? '已恢复，请先设置密码' : '原链接已恢复');
$('remove').onclick = () => confirmChange('delete');
const removed = () => (editing.kind === 'site' ? '站点已删除' : '文档已删除');
$('confirm').onclick = () => {
  if (confirmAction === 'bind' && checkedAlias)
    return change(editing, 'subdomain', {subdomain: checkedAlias}, '自定义地址已保存');
  if (confirmAction === 'unbind')
    return change(editing, 'subdomain', {subdomain: null}, '已恢复原始地址');
  if (selectedVersion) {
    const { deploymentId, version } = selectedVersion;
    if (editing.kind === 'document') {
      if (confirmAction === 'rollback')
        return change(editing, 'rollback', { version }, '已回滚到 v' + version);
      if (confirmAction === 'delete-version')
        return change(editing, 'delete-version', { version, confirmVersion: version }, '已删除 v' + version);
      return;
    }
    if (confirmAction === 'promote-draft') {
      const deadline = selectedVersion.access.expiresAt;
      if ($('draftWarning').hidden && deadline && Date.parse(deadline) <= Date.now()) {
        $('draftWarning').hidden = false;
        $('issue').textContent = '确认期间分享已到期。请再次确认是否上线。';
        return;
      }
      return change(editing, confirmAction, { deploymentId, version }, '草稿 v' + version + ' 已上线');
    }
    if (confirmAction === 'discard-draft')
      return change(editing, confirmAction, { deploymentId, version, confirmDeploymentId: deploymentId }, '草稿 v' + version + ' 已丢弃并清理');
    if (confirmAction === 'rollback')
      return change(editing, 'rollback', { deploymentId }, '已回滚到 v' + version);
    return change(
      editing,
      'delete-version',
      { deploymentId, confirmId: deploymentId, confirmSiteId: editing.id },
      'v' + version + ' 已删除',
    );
  }
  if (confirmAction === 'delete')
    return change(
      editing,
      'delete',
      { confirmId: $('confirmId').value, scope: editing.kind },
      removed(),
    );
  return change(editing, 'disable', {}, '链接已停用');
};
$('retry').onclick = () => change(editing, 'retry', { jobId: editing.jobId }, removed());
function previewLink() {
  if (draftMode === 'off' || !location.hash.startsWith('#draft=')) return false;
  location.replace('/draft-preview' + location.hash);
  return true;
}
window.addEventListener('hashchange', previewLink);
if (!previewLink()) { renderOperations(); load(); }
`;
