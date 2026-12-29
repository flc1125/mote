import type { AliasPolicy } from '@mote/core';
import { ICON_SVG, TOKENS_CSS, BASE_CSS } from '@mote/theme';
import { styles } from './style.js';
import { client } from './client.js';

export function page(
  nonce: string,
  csrf: string,
  writable: boolean,
  aliases: AliasPolicy,
  accessWritable = false,
  draftMode: 'off' | 'read' | 'write' = 'off',
  recoveryMode: 'off' | 'read' | 'write' = 'off',
  documentMode: 'off' | 'read' | 'write' = 'off',
  shareLinks = false,
) {
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="csrf" content="${csrf}">
<title>发布库 · Mote</title>
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(ICON_SVG)}">
<style nonce="${nonce}">${TOKENS_CSS}${BASE_CSS}${styles}</style></head>
<body data-writable="${writable}" data-aliases="${aliases.writable && writable}" data-drafts="${draftMode}" data-recovery="${recoveryMode}" data-documents="${documentMode}">
<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0" aria-hidden="true"><defs>
  <g id="i-lock"><rect x="5" y="10" width="14" height="11" rx="3"/><path d="M8 10V7a4 4 0 1 1 8 0v3M12 15v2"/></g>
  <g id="i-doc"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6ZM14 3v6h6M8 12h8M8 16h5"/></g>
  <g id="i-search"><circle cx="10.5" cy="10.5" r="7"/><path d="m16 16 5 5"/></g>
  <g id="i-star"><path d="m12 3 2.9 5.9 6.5 1-4.7 4.6 1.1 6.5-5.8-3.1L6.2 21l1.1-6.5-4.7-4.6 6.5-1z"/></g>
  <g id="i-copy"><rect x="8" y="8" width="13" height="13" rx="3"/><path d="M16 5a2 2 0 0 0-2-2H6a3 3 0 0 0-3 3v8a2 2 0 0 0 2 2"/></g>
  <g id="i-more" fill="currentColor"><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></g>
  <g id="i-down"><path d="m6 9 6 6 6-6"/></g>
  <g id="i-close"><path d="m6 6 12 12M18 6 6 18"/></g>
</defs></svg>
<header><div class="wrap bar"><div class="brand">${ICON_SVG}Mote<span>发布管理</span></div><div class="status">${icon('lock', 15)}仅本人可见</div></div></header>
<main class="wrap">
  <div class="heading"><h1>发布库</h1>
    <label class="search">${icon('search', 18)}<input id="query" type="search" autocomplete="off" maxlength="2048" aria-label="搜索发布内容" placeholder="搜索名称、标题、文件名、ID 或链接"><kbd>/</kbd></label>
  </div>
  ${writable ? '' : '<p class="notice">迁移期间仅可查看和复制链接。</p>'}
  <section id="operations" hidden aria-label="草稿上线核对" aria-live="polite"></section>
  <div class="toolbar">
    <nav class="tabs" aria-label="发布范围"><button data-tab="all" aria-pressed="true">全部</button><button data-tab="favorite" aria-pressed="false">已收藏</button><button data-tab="archived" aria-pressed="false">已归档</button></nav>
    <div class="inline"><label class="filter"><select id="kind" aria-label="内容类型"><option value="all">全部类型</option><option value="document">Markdown</option><option value="site">Site</option></select>${icon('down', 15)}</label>
    <label class="filter"><select id="state" aria-label="访问状态"><option value="all">全部状态</option><option value="active">可访问</option><option value="link">凭链接</option><option value="password">密码保护</option><option value="pending">待设密</option><option value="expired">已到期</option><option value="disabled">已停用</option><option value="deleting">清理中</option></select>${icon('down', 15)}</label></div>
  </div>
  <section class="list" aria-label="发布列表">
    <div class="thead" aria-hidden="true"><span>名称与链接</span><span>更新时间</span><span class="bytes">大小</span><span>访问状态</span><span class="end">操作</span></div>
    <div id="rows" aria-live="polite"><p class="empty">正在读取发布记录…</p></div>
  </section>
  <footer><span id="count"></span><div class="inline"><button class="btn" id="prev" disabled>上一页</button><button class="btn" id="next" disabled>下一页</button></div></footer>
</main>
<dialog id="details" aria-labelledby="heading">
  <div class="between"><h2 id="heading">管理文档</h2><button id="close" class="action" aria-label="关闭">${icon('close', 18)}</button></div>
  <p id="original"></p><p class="muted" id="file"></p><p class="address" id="address"></p>
  <section id="editor">
    <details id="protection">
      <summary>访问权限 · <span id="policyLabel"></span></summary>
      <p id="deadline" class="muted"></p>
      ${
        shareLinks
          ? `<section id="shareLinks" aria-labelledby="shareHeading">
        <h3 id="shareHeading">一键访问链接</h3>
        <p id="shareStatus" role="status"></p>
        <p id="shareHint" class="muted"></p>
        <label id="shareExpiry" hidden>一键链接有效期
          <select id="shareDuration">
            <option id="shareDefault" value="default">跟随作品期限</option>
            <option value="1h">1 小时</option><option value="24h">24 小时</option>
            <option value="7d">7 天</option><option value="custom">指定时间</option>
          </select>
        </label>
        <input type="datetime-local" id="shareUntil" aria-label="一键链接本地截止时间" hidden>
        <div id="shareActions" class="controls inline" hidden>
          <button class="btn primary" id="issueShare" hidden>生成一键链接</button>
          <button class="danger" id="revokeShare" hidden>撤销一键链接</button>
        </div>
        <p id="shareIssue" class="danger" role="alert"></p>
      </section>`
          : ''
      }
      <section id="policyControls" ${accessWritable ? '' : 'hidden'}>
        <label>新访问密码<input type="password" id="newPassword" autocomplete="new-password" maxlength="256"></label>
        <label>再次输入<input type="password" id="repeatPassword" autocomplete="new-password" maxlength="256"></label>
        <div class="controls inline"><button class="btn primary" id="setPassword">保存密码</button><button class="btn" id="generate">生成随机密码</button></div>
        <div class="controls inline"><button class="btn" id="revoke">撤销全部读者会话</button><button class="danger" id="unprotect">改为凭链接访问</button></div>
        <label>作品有效期 <select id="duration"><option value="1h">1 小时</option><option value="24h">24 小时</option><option value="7d" selected>7 天</option><option value="custom">指定时间</option></select></label>
        <input type="datetime-local" id="until" aria-label="本地截止时间" hidden>
        <div class="controls inline"><button class="btn" id="setExpiry">设置有效期</button><button class="danger" id="clearExpiry">取消期限</button></div>
      </section>
    </details>
    <details id="domains" hidden>
      <summary>站点地址</summary>
      <div id="siteLinks"></div>
      ${aliases.readable ? '' : '<p class="muted">自定义地址未启用，请分享原始地址。</p>'}
      <section id="aliasEditor">
        <label for="alias">自定义子域名</label>
        <div class="inline"><input id="alias" placeholder="weekly" spellcheck="false" autocomplete="off" autocapitalize="none"><span id="suffix"></span></div>
        <p class="muted" id="availability" role="status"></p>
        <div class="between">
          <button class="btn" id="checkAlias">检查名称</button>
          <button class="danger" id="unbind">解绑</button>
          <button class="btn primary" id="bind" disabled>绑定</button>
        </div>
      </section>
    </details>
    <section id="drafts" hidden><h3>未上线草稿</h3><div id="draftRows" aria-live="polite"></div><button id="moreDrafts" class="btn" hidden>加载更早草稿</button></section>
    <section id="history" hidden><h3>历史版本</h3><div id="versions"></div><button id="moreVersions" class="btn" hidden>加载更早版本</button></section>
    <label>管理名称<input id="name" maxlength="160" placeholder="留空使用公开标题" autocomplete="off"></label>
    <label>备注<textarea id="note" rows="3" maxlength="4000" placeholder="仅自己可见"></textarea></label>
    <div class="between controls" id="saveBar"><button id="archive" class="btn">归档</button><button id="save" class="btn primary">保存修改</button></div>
    <div class="between controls" id="actions"><button id="access"></button><button class="danger" id="remove">永久删除</button></div>
  </section>
  ${
    shareLinks
      ? `<section id="shareReceipt" hidden>
    <p id="shareValidity"></p>
    <p>持有完整链接的人无需密码即可访问当前正式内容。仅本次可复制，关闭后无法找回。</p>
    <div class="controls inline"><button id="copyShare" class="btn primary">复制一键链接</button><button id="doneShare" class="btn">完成</button></div>
    <p id="shareCopied" role="status"></p>
  </section>`
      : ''
  }
  <section id="confirmation" hidden>
    <p id="impact"></p>
    <p id="draftWarning" class="danger" hidden>上线后读者仍无法访问。</p>
    <label id="confirmLabel"><span id="prompt">输入文档 ID 确认删除</span><input id="confirmId" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false"></label>
    <div class="between controls"><button class="btn" id="cancel">取消</button><button class="btn" id="confirm">确认</button></div>
  </section>
  <section id="cleanup" hidden><p id="progress"></p><div class="controls"><button class="btn primary" id="retry">继续清理</button></div></section>
  <p id="issue" role="alert" class="danger"></p>
</dialog>
<div id="feedback" role="status"></div>
<script nonce="${nonce}">${client}</script>
</body></html>`;
}

function icon(name: string, size: number) {
  return `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><use href="#i-${name}"/></svg>`;
}
