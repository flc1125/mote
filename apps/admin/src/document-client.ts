// Document markup is rendered by the Worker and displayed only in an opaque,
// scriptless frame. Each embedded bitmap needs a separate authorized POST.
export const documentClient = String.raw`
const previewNonce = document.currentScript?.nonce;
async function showDocumentPreview(box, input, token) {
  const panel = node('div', 'document-preview', '正在读取预览…');
  box.append(panel);
  try {
    const data = await api('documents/preview', input);
    let html = data.fragment;
    for (const image of data.images) {
      if (!panel.isConnected || detailToken !== token) return;
      const bitmap = await api('documents/preview-image', { ...input, assetId: image.assetId });
      const src = await new Promise((ok, fail) => {
        const reader = new FileReader();
        reader.onload = () => ok(reader.result);
        reader.onerror = fail;
        reader.readAsDataURL(bitmap);
      });
      if (!/^data:image\/(png|jpeg|gif|webp|avif);base64,[A-Za-z0-9+/=]+$/.test(src))
        throw new Error();
      const slot = 'data-mote-image="' + image.token + '"';
      const parts = html.split(slot);
      if (html.length + (parts.length - 1) * src.length > 64 * 1024 * 1024) throw new Error();
      html = parts.join('src="' + src + '"');
    }
    if (detailToken !== token) return;
    const frame = node('iframe', 'snapshot-frame');
    frame.title = '文档预览 v' + input.version;
    frame.setAttribute('sandbox', '');
    frame.referrerPolicy = 'no-referrer';
    frame.srcdoc =
      '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'nonce-' +
      previewNonce +
      '\'"><style nonce="' +
      previewNonce +
      '">body{font:16px/1.7 system-ui;padding:12px;overflow-wrap:anywhere;color:#202324;background:white}img{max-width:100%}pre{overflow:auto}</style>' +
      html;
    panel.replaceChildren(node('p', 'muted', '仅本人可见，外部图片和链接已停用。'), frame);
  } catch {
    panel.textContent = '暂时无法预览，请刷新并核对文档和版本状态。';
  }
}
function documentRow(item, version, token) {
  const box = node('div', 'version');
  const header = node('div', 'between');
  const buttons = node('div', 'inline');
  const input = { id: item.id, revision: item.revision, version: version.version };
  const current = version.version === item.version;
  header.append(
    node(
      'strong',
      '',
      'v' +
        version.version +
        (current ? ' · 当前' : '') +
        ' · ' +
        (version.title || version.filename || '未命名'),
    ),
    buttons,
  );
  box.append(
    header,
    node(
      'p',
      'muted',
      [
        version.filename,
        version.source,
        new Date(version.committedAt).toLocaleString(),
        size(version.bytes),
        version.assetCount + ' 张图片',
      ]
        .filter(Boolean)
        .join(' · '),
    ),
  );
  function button(label, handler, cls = '') {
    const b = node('button', cls, label);
    b.onclick = handler;
    buttons.append(b);
  }
  const edit = documentMode === 'write';
  if (version.state === 'deleting') {
    box.append(node('p', 'muted', '已撤回，文件清理未完成'));
    if (edit)
      button('继续清理', () =>
        change(
          item,
          'retry-version',
          { version: version.version, confirmVersion: version.version },
          '版本已清理',
        ),
      );
    return box;
  }
  if (item.state === 'active') {
    button('本人预览', (e) => {
      const panel = box.querySelector('.document-preview');
      if (panel) panel.remove();
      else showDocumentPreview(box, input, token);
      e.currentTarget.textContent = panel ? '本人预览' : '收起预览';
    });
    if (edit && !current) button('回滚', () => confirmChange('rollback', version));
  }
  if (edit && !current)
    button('删除版本', () => confirmChange('delete-version', version), 'danger');
  return box;
}
async function rollbackDocument(input, previousVersion) {
  const operationId = crypto.randomUUID();
  const key = rollbackPrefix + operationId;
  const digest = await promotionDigest(input.id, 'document', input.version, input.revision + 1);
  try {
    if (localStorage.getItem(key) !== null) throw new Error();
    localStorage.setItem(key, digest);
    if (localStorage.getItem(key) !== digest) throw new Error();
  } catch {
    throw new Error('无法在本机保留核对记录，未提交。');
  }
  try {
    const result = await api('documents/rollback', { ...input, operationId });
    if (
      result.operationId !== operationId ||
      result.id !== input.id ||
      result.previousVersion !== previousVersion ||
      result.version !== input.version ||
      result.revision !== input.revision + 1 ||
      result.url !== 'https://' + window.location.hostname.slice(6) + '/' + input.id
    )
      throw new Error();
    localStorage.removeItem(key);
    return result;
  } catch {
    renderOperations();
    throw new Error('请关闭窗口，在发布库顶部核对回滚结果。确认前请勿再次提交。');
  }
}
`;
