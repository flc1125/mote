import { isSiteId } from '@mote/core';
import { DRAFT_EXCHANGE, draftRequest, ManagementError } from '@mote/protocol';
import {
  issueDraftTicket,
  lookupDraft,
  manageDraft,
  readOriginForm,
  retryDraftCleanup,
  type DraftScope,
} from '@mote/storage';
import { BASE_CSS, TOKENS_CSS } from '@mote/theme';
import type { AdminBindings, Owner } from './auth.js';
import { InvalidRequest, type Input } from './catalog.js';
import { json, privateHeaders } from './headers.js';

export function draftScope(env: AdminBindings, owner: Owner): DraftScope | null {
  const mode = env.MOTE_SITE_DRAFTS;
  if (!owner.writable || (mode !== 'read' && mode !== 'write')) return null;
  return {
    db: env.CATALOG,
    bucket: env.DOCUMENTS,
    spaceId: owner.spaceId,
    actorId: owner.actorId,
    aliases: owner.aliases,
    domain: owner.siteDomain,
    writable: mode === 'write',
  };
}

export function draftError({ code }: ManagementError) {
  const status = {
    INVALID_ARGUMENT: 400,
    UNAUTHORIZED: 403,
    FORBIDDEN: 403,
    TARGET_UNAVAILABLE: 404,
    MANAGEMENT_UNAVAILABLE: 404,
    DRAFT_STALE: 409,
    REVISION_CONFLICT: 409,
    SUBDOMAIN_UNAVAILABLE: 409,
    STATE_CONFLICT: 409,
    RESULT_UNKNOWN: 503,
  }[code];
  return json(status, { error: code });
}

export async function draftAction(scope: DraftScope, path: string, input: Input) {
  if (path === '/api/sites/preview-lookup') {
    if (!isSiteId(input.ref) || Object.keys(input).length !== 1) throw new InvalidRequest();
    const target = await lookupDraft(scope, input.ref);
    return target ? json(200, target) : json(404);
  }
  if (path === '/api/sites/retry-draft') {
    const { id, deploymentId, revision } = input;
    if (
      !isSiteId(id) ||
      !isSiteId(deploymentId) ||
      typeof revision !== 'number' ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      Object.keys(input).length !== 3
    )
      throw new InvalidRequest();
    const result = await retryDraftCleanup(scope, id, deploymentId, revision);
    return json(result.pending ? 202 : 200, result);
  }
  const parsed = draftRequest.safeParse(input);
  if (!parsed.success) throw new InvalidRequest();
  if (!scope.writable && parsed.data.action !== 'list-drafts') return json(403);
  return json(200, await manageDraft(scope, parsed.data));
}

// Origin is required on both form POSTs. no-referrer would send Origin: null.
// The library itself keeps form-action 'none' and never handles a ticket.
function formPage(body: string, nonce: string, target?: string) {
  const policy = target ? 'form-action ' + target : "connect-src 'self'; form-action 'self'";
  return new Response(
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>草稿预览 · Mote</title>${body}</html>`,
    {
      headers: {
        ...privateHeaders,
        'Content-Type': 'text/html; charset=utf-8',
        'Referrer-Policy': 'strict-origin',
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; ${policy}; base-uri 'none'; frame-ancestors 'none'`,
      },
    },
  );
}

export async function draftPreview(request: Request, owner: Owner, scope: DraftScope) {
  const nonce = crypto.randomUUID();
  if (request.method === 'GET') {
    return formPage(
      `<style nonce="${nonce}">${TOKENS_CSS}${BASE_CSS}
      main{margin:12vh auto;max-width:26rem;padding:24px}p{margin:16px 0;line-height:1.65}
      button{font:inherit;background:var(--mote-fg);color:var(--mote-bg);border:0;border-radius:8px;padding:10px 16px;cursor:pointer}
      button:disabled{opacity:.45;cursor:default}a{color:var(--mote-accent);margin-left:16px}</style>
      <main><strong>Mote</strong><h1>草稿预览</h1>
      <p id="target" role="status">正在核对草稿…</p>
      <p>仅本人可查看，15 分钟后需重新打开。预览会执行草稿中的脚本，可能访问第三方。请先确认外部依赖可信。</p>
      <form action="/draft-preview" method="post" autocomplete="off">
      <input type="hidden" name="csrf" value="${await owner.csrf()}"><input type="hidden" name="ref">
      <button disabled>打开本人预览</button><a href="/">返回发布库</a></form></main>
      <script nonce="${nonce}">
      const form = document.forms[0];
      const label = document.getElementById('target');
      async function checkDraft() {
        const ref = /^#draft=([a-z2-7]{20})$/.exec(location.hash)?.[1];
        if (!ref) throw new Error();
        const response = await fetch('/api/sites/preview-lookup', {
          method:'POST', credentials:'same-origin', cache:'no-store', redirect:'error',
          headers:{'Content-Type':'application/json','X-Mote-CSRF':form.elements.csrf.value},
          body:JSON.stringify({ref}),
        });
        if (!response.ok) throw new Error();
        const item = await response.json();
        label.textContent = '站点 ' + item.siteId + ' · 草稿 v' + item.version;
        form.elements.ref.value = ref;
        form.querySelector('button').disabled = false;
      }
      checkDraft().catch(() => label.textContent = '草稿不可用，请返回发布库，从站点详情重新打开。');
      </script>`,
      nonce,
    );
  }
  if (request.method !== 'POST') return json(404);
  const fields = await readOriginForm(request, 'https://admin.' + scope.domain);
  if (!fields || !(await owner.allowsPost(fields.get('csrf')))) return json(403);
  const ref = fields.get('ref');
  if (fields.size !== 2 || !isSiteId(ref)) throw new InvalidRequest();
  const ticket = await issueDraftTicket(scope, ref);
  if (!/^[0-9a-f]{64}$/.test(ticket)) return json(503);
  const origin = 'https://v-d-' + ref + '.' + scope.domain;
  return formPage(
    `<form method="post" action="${origin + DRAFT_EXCHANGE}" autocomplete="off">
    <input type="hidden" name="ticket" value="${ticket}"><noscript><button>继续预览</button></noscript></form>
    <script nonce="${nonce}">document.forms[0].submit()</script>`,
    nonce,
    origin,
  );
}
