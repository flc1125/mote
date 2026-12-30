// The Admin shell only includes the controls when the server enables this feature.
export const shareLinkClient = String.raw`
const shareLinks = $('shareLinks');
let shareStatus;
const localTime = value => new Date(value).toLocaleString(undefined, {dateStyle:'medium', timeStyle:'long'});
const shareValidity = end => end
  ? '一键链接截止 ' + localTime(end) + '。'
  : '一键链接长期有效，直到撤销或保护策略失效。';

function clearShareLink() {
  if (!shareLinks) return;
  shareStatus = null;
  $('copyShare').onclick = null;
  $('shareReceipt').hidden = true;
  $('shareIssue').textContent = '';
  $('shareUntil').value = '';
  $('shareDuration').value = 'default';
  $('shareActions').hidden = $('shareExpiry').hidden = $('shareUntil').hidden = true;
}

async function loadShareLink(item, token) {
  if (!shareLinks) return;
  clearShareLink();
  $('shareStatus').textContent = '正在核对一键链接…';
  $('shareHint').textContent = '';
  try {
    const result = await api('publications/share-link', {
      action:'share-link-status', kind:item.kind, id:item.id,
    });
    if (!dialog.open || token !== detailToken) return;
    const state = {none:'未生成', active:'有效', expired:'已到期', revoked:'已撤销'}[result.status];
    if (!state || result.kind !== item.kind || result.id !== item.id ||
        result.revision !== item.revision || 'shareUrl' in result || !Array.isArray(result.actions))
      throw new Error();
    const active = result.status === 'active';
    const issue = result.actions.includes(active ? 'rotate-share-link' : 'create-share-link');
    const revoke = active && result.actions.includes('revoke-share-link');
    $('shareStatus').textContent = state + (result.issuedAt
      ? ' · ' + (result.followsPublication ? '跟随作品期限' : '独立期限') +
        (result.expiresAt ? ' · 截止 ' + localTime(result.expiresAt) : ' · 无截止时间') +
        ' · 最近生成于 ' + localTime(result.issuedAt)
      : '');
    $('shareHint').textContent = active
      ? '持有完整链接即可免密访问。若链接泄露，请撤销一键链接。'
      : issue ? '仅可在生成时复制。持有完整链接的人无需密码即可访问当前正式内容。'
      : item.accessMode !== 'password' || item.expired || item.state !== 'active'
      ? '仅能为有效且已设密码的作品生成一键链接。' : '当前暂不允许生成一键链接。';
    $('shareDefault').textContent = active ? '保留原链接期限' : '跟随作品期限';
    $('issueShare').textContent = active ? '重新生成' : '生成一键链接';
    $('shareActions').hidden = !issue && !revoke;
    $('shareExpiry').hidden = $('issueShare').hidden = !issue;
    $('revokeShare').hidden = !revoke;
    shareStatus = result;
  } catch {
    if (dialog.open && token === detailToken)
      $('shareStatus').textContent = '无法确认一键链接状态，请关闭窗口，刷新列表后核对。';
  }
}

function shareExpiryImpact(end) {
  if (!shareLinks || editing.accessMode !== 'password') return '';
  if (!shareStatus) return ' 尚未确认一键链接状态，修改作品期限可能延长或缩短一键访问。';
  if (shareStatus.status === 'none') return '';
  if (shareStatus.status !== 'active') return ' 已失效的一键链接不会恢复。';
  const old = shareStatus.expiresAt ? Date.parse(shareStatus.expiresAt) : Infinity;
  if (old <= Date.now()) return ' 已到期的一键链接不会恢复。';
  const independent = shareStatus.independentExpiresAt;
  const next = Math.min(end ?? Infinity, independent ? Date.parse(independent) : Infinity);
  if (!shareStatus.followsPublication && !independent && next > old)
    return ' 一键链接可能随作品延长，最晚到原独立截止时间。';
  if (next === old) return ' 一键链接截止时间不变。';
  if (next === Infinity) return ' 一键链接将延长至长期有效，直到撤销或保护策略失效。';
  return ' 一键链接将' + (next > old ? '延长' : '缩短') + '至 ' + localTime(next) + '。';
}

function issueShare() {
  if (busy || !shareStatus) return;
  const rotate = shareStatus.status === 'active';
  const action = rotate ? 'rotate-share-link' : 'create-share-link';
  if (!shareStatus.actions.includes(action)) return;
  const duration = $('shareDuration').value;
  const fields = { action };
  $('shareIssue').textContent = '';
  let end = rotate ? shareStatus.expiresAt : editing.expiresAt;
  if (duration !== 'default') {
    end = duration === 'custom' ? Date.parse($('shareUntil').value)
      : Date.now() + ({'1h':1, '24h':24, '7d':168})[duration] * 3600000;
    if (!(end > Date.now()) || (editing.expiresAt && end > editing.expiresAt))
      return $('shareIssue').textContent = '请选择将来的时间，且不能晚于作品截止时间。';
    if (duration === 'custom') fields.expiresAt = new Date(end).toISOString();
    else fields.expiresIn = duration;
  }
  const impact = rotate ? '重新生成后，旧链接及其授予的会话立即失效。' : '';
  if (window.confirm(impact + shareValidity(end) + '持有完整链接即可免密访问，仅本次可复制。确认生成？'))
    return change(editing, 'share-link', fields);
}

function showShareReceipt(item, result) {
  const host = window.location.hostname;
  const prefix = 'https://' + host.slice('admin.'.length) + '/s#';
  const url = result.shareUrl;
  if (!host.startsWith('admin.') || typeof url !== 'string' || !url.startsWith(prefix) ||
      !/^[a-f0-9]{64}$/.test(url.slice(prefix.length)) || result.status !== 'active' ||
      !result.changed || result.kind !== item.kind || result.id !== item.id ||
      result.revision !== item.revision + 1 || !result.issuedAt ||
      (result.expiresAt !== null && !Number.isFinite(Date.parse(result.expiresAt)))) throw new Error();
  $('editor').hidden = true;
  $('heading').textContent = '已生成一键链接';
  $('shareReceipt').hidden = false;
  $('shareValidity').textContent = shareValidity(result.expiresAt);
  $('shareCopied').textContent = '';
  const copy = $('copyShare');
  copy.disabled = false;
  // Keep the credential only in this short-lived handler, never in the DOM or the catalog.
  copy.onclick = async () => {
    const token = detailToken;
    copy.disabled = true;
    copy.onclick = null;
    try {
      await navigator.clipboard.writeText(url);
      if (dialog.open && detailToken === token) $('shareCopied').textContent = '已复制一键链接。';
    } catch {
      if (dialog.open && detailToken === token) window.prompt('请手动复制一键链接，仅显示这一次。', url);
    }
  };
}

if (shareLinks) {
  $('shareDuration').onchange = () => {
    $('shareIssue').textContent = '';
    $('shareUntil').hidden = $('shareDuration').value !== 'custom';
  };
  $('issueShare').onclick = issueShare;
  $('revokeShare').onclick = () => {
    if (!busy && shareStatus?.actions.includes('revoke-share-link') &&
        window.confirm('撤销一键链接及其授予的会话？原密码和密码会话不受影响。已下载的内容无法收回。'))
      return change(editing, 'share-link', {action:'revoke-share-link'}, '已撤销一键链接');
  };
  $('doneShare').onclick = () => dialog.close();
  window.addEventListener('pagehide', () => {
    if (!$('shareReceipt').hidden || (dialog.open && busy)) {
      ++detailToken;
      dialog.close();
      clearShareLink();
    }
  });
}
`;
