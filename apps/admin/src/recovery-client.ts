import { RESERVED_SITE_ALIASES, SITE_ALIAS_PATTERN, SITE_ID_PATTERN } from '@mote/core';

// Inline only this static script under the Admin page's nonce. The origin-local
// record survives a new login and contains no URL, session data or raw target.
export const recoveryClient = String.raw`
const documentMode = document.body.dataset.documents || 'off';
const rollbackPrefix = 'mote:rollback:';
const recoveryMode = document.body.dataset.recovery;
const operationPrefix = 'mote:promote:';
async function promotionDigest(siteId, deploymentId, version, revision) {
  const data = new TextEncoder().encode(JSON.stringify([siteId, deploymentId, version, revision]));
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

// Mirror the promotion branches of the protocol before clearing a local record.
function promotionFields(value, ...allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) throw new Error();
}
function promotionAccess(access) {
  promotionFields(access, 'mode', 'expiresAt');
  const end = access.expiresAt;
  if (!['link','password','pending'].includes(access.mode) ||
      (end !== null && (typeof end !== 'string' || new Date(end).toISOString() !== end))) throw new Error();
}
function promotionUrl(url, siteId) {
  // Admin authentication requires the exact admin.<site domain> host.
  const host = window.location.hostname;
  if (!host.startsWith('admin.') || typeof url !== 'string') throw new Error();
  const domain = host.slice('admin.'.length);
  const label = siteId ?? url.slice('https://'.length).split('.')[0].toLowerCase();
  if (url !== 'https://' + label + '.' + domain || label.length + 1 + domain.length > 253) throw new Error();
  if (siteId === undefined && (!${SITE_ALIAS_PATTERN}.test(label) || ${SITE_ID_PATTERN}.test(label) ||
      ${JSON.stringify(RESERVED_SITE_ALIASES)}.includes(label))) throw new Error();
}
function promotionCurrent(current, version) {
  promotionFields(current, 'state', 'expired', 'access', 'liveVersion', 'isCurrent', 'customUrl');
  const live = current.liveVersion;
  if (('state' in current && !['active', 'disabled'].includes(current.state)) ||
      ('expired' in current && typeof current.expired !== 'boolean') ||
      ('liveVersion' in current && (!Number.isSafeInteger(live) || live < 1)) ||
      ('isCurrent' in current && (typeof current.isCurrent !== 'boolean' ||
        (live && current.isCurrent !== (live === version))))) throw new Error();
  if ('access' in current) promotionAccess(current.access);
  if ('customUrl' in current) {
    if (current.expired || current.state === 'disabled') throw new Error();
    promotionUrl(current.customUrl);
  }
}

function checkPromotion(result, input, operationId) {
  promotionFields(result, 'operationId', 'status', 'siteId', 'deploymentId', 'version', 'revision',
    'access', 'expired', 'url', 'customUrl');
  promotionAccess(result.access);
  promotionUrl(result.url, input.id);
  if ('customUrl' in result) promotionUrl(result.customUrl);
  if (result.operationId !== operationId || result.status !== 'live' ||
      result.siteId !== input.id || result.deploymentId !== input.deploymentId ||
      result.version !== input.version || result.revision !== input.revision + 1 ||
      typeof result.expired !== 'boolean' || (result.expired && !result.access.expiresAt)) throw new Error();
}
async function promoteDraft(input) {
  if (recoveryMode === 'off') {
    const result = await api('sites/drafts', input);
    try {
      checkPromotion(result, input);
      return result;
    } catch {
      throw new Error('上线结果暂时无法确认，请关闭窗口并刷新列表核对。');
    }
  }
  if (recoveryMode !== 'write') throw new Error('当前仅可查询上线结果，未提交。');
  const operationId = crypto.randomUUID();
  const key = operationPrefix + operationId;
  try {
    const digest = await promotionDigest(input.id, input.deploymentId, input.version, input.revision + 1);
    if (localStorage.getItem(key) !== null) throw new Error();
    localStorage.setItem(key, digest);
    if (localStorage.getItem(key) !== digest) throw new Error();
  } catch {
    throw new Error('无法在本机保留核对记录，未提交。请允许此后台使用浏览器存储。');
  }
  try {
    const result = await api('sites/drafts', { ...input, operationId });
    checkPromotion(result, input, operationId);
    localStorage.removeItem(key);
    return result;
  } catch (error) {
    if (error.code === 'OPERATION_ID_REUSED' || error.code === 'OPERATION_LIMITED') {
      localStorage.removeItem(key);
      throw new Error(error.code === 'OPERATION_LIMITED'
        ? '已达到操作限额，本次未提交。请稍后核对站点现状。'
        : '操作编号已被占用，本次未提交。请核对原任务。');
    }
    renderOperations();
    throw new Error('请关闭窗口，在发布库顶部核对草稿上线结果。确认前请勿再次上线。');
  }
}

function renderOperations() {
  const section = $('operations');
  section.replaceChildren();
  section.hidden = true;
  if (recoveryMode === 'off' && documentMode==='off') return;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      const rollback=key?.startsWith(rollbackPrefix);
      if (rollback ? documentMode==='off' : (recoveryMode==='off'||!key?.startsWith(operationPrefix))) continue;
      const operationId = key.slice(rollback?rollbackPrefix.length:operationPrefix.length);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(operationId)) continue;
      const digest = localStorage.getItem(key);
      const row = node('div', 'between notice');
      const message = node('span', '', (rollback?'文档回滚待核对 · ':'草稿上线待核对 · ') + operationId.slice(0, 8));
      const check = node('button', 'btn', '核对结果');
      const forget = node('button', '', '移除本机记录');
      forget.onclick = () => {
        if (window.confirm('移除后，本机将无法再按此编号核对。此操作不会撤销或重发上线请求。')) {
          localStorage.removeItem(key);
          renderOperations();
        }
      };
      check.onclick = async () => {
        check.disabled = forget.disabled = true;
        try {
          const result = rollback ? await api('documents/version-result',{operationId}) : await api('operations', { action: 'status', operationId });
          if (result.operationId !== operationId) throw new Error();
          if (result.status === 'unknown') {
            message.textContent = '暂时无法确认，请保留记录并核对版本历史。请勿重复提交。';
            return;
          }
          if (result.action !== (rollback?'rollback-document':'promote-draft')) throw new Error();
          if (result.status === 'pending') {
            message.textContent = '仍在处理，请稍后再次核对。';
            return;
          }
          if (result.status === 'failed') {
            promotionFields(result, 'operationId', 'action', 'status', 'error');
            promotionFields(result.error, 'code');
            const code = result.error.code;
            if (typeof code !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(code)) throw new Error();
            message.textContent = rollback?'未回滚，请核对文档现状。':code === 'DRAFT_STALE'
              ? '未上线。正式版已切换，请核对最新内容后另存草稿。'
              : '已确认这次未上线，请查看站点现状。';
          } else if (result.status === 'committed') {
            const r = result.receipt;
            if (result.receiptAvailable === false) {
              promotionFields(result, 'operationId', 'action', 'status', 'receiptAvailable');
              message.textContent = '已确认操作成功，原版本的回执已不可用。';
            } else if(rollback){
              if(!r||!Number.isSafeInteger(r.version)||r.version<1||!Number.isSafeInteger(r.revision)||
                digest!==await promotionDigest(r.id,'document',r.version,r.revision)||
                r.url!=='https://'+window.location.hostname.slice(6)+'/'+r.id)throw new Error();
              promotionCurrent(result.current,r.version);
              message.textContent='文档已回滚到 v'+r.version+'，当前为 v'+result.current.liveVersion+'。';
            } else {
              promotionFields(result, 'operationId', 'action', 'status', 'receipt', 'current');
              promotionFields(r, 'siteId', 'deploymentId', 'version', 'revision', 'url', 'access');
              if (!Number.isSafeInteger(r.version) || r.version < 2 ||
                  !Number.isSafeInteger(r.revision) || r.revision < 1 ||
                  digest !== await promotionDigest(r.siteId, r.deploymentId, r.version, r.revision)) throw new Error();
              if ('url' in r) promotionUrl(r.url, r.siteId);
              if ('access' in r) promotionAccess(r.access);
              if ('current' in result) promotionCurrent(result.current, r.version);
              const live = result.current?.liveVersion;
              message.textContent = '站点 ' + r.siteId + ' 本次已上线 v' + r.version + (live ? '，当前正式版为 v' + live : '') +
                '。请在站点详情中核实当前访问权限。';
            }
          } else throw new Error();
          localStorage.removeItem(key);
          const done = node('button', 'btn', '知道了');
          done.onclick = renderOperations;
          row.replaceChildren(message, done);
          load();
        } catch {
          message.textContent = '核对失败，请确认登录身份后再查询。请勿重复提交。';
        } finally {
          check.disabled = forget.disabled = false;
        }
      };
      row.append(message, check, forget);
      section.append(row);
      section.hidden = false;
    }
  } catch {
    // Browsers can disable storage. A tracked promotion will fail before submission.
  }
}
window.addEventListener('storage', event => {
  if (event.key?.startsWith(operationPrefix)) renderOperations();
});
`;
