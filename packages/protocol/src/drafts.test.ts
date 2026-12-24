import { expect, it } from 'vitest';
import {
  draftCall,
  draftDescriptor,
  draftRequest,
  draftSavedSchema,
  draftSiteId,
  draftTools,
  saveHtmlDraftTool,
  siteDraftPath,
} from './drafts.js';
import { deploymentSiteId } from './site.js';
const siteId = 'a'.repeat(20),
  deploymentId = 'b'.repeat(20);
const fields = { siteId, deploymentId, version: 5, revision: 13 };
it('has distinct draft and live paths, arguments and receipts', () => {
  const path = siteDraftPath(siteId);
  expect(draftSiteId(path)).toBe(siteId);
  expect(deploymentSiteId(path)).toBeUndefined();
  for (const suffix of ['/', '?id=5', '/deployments'])
    expect(draftSiteId(path + suffix)).toBeUndefined();
  expect(saveHtmlDraftTool.inputSchema.safeParse({ siteId, html: '<b>ok</b>' }).success).toBe(true);
  for (const extra of [{ path: 'file' }, { access: {} }, { subdomain: 'weekly' }, { draft: true }])
    expect(saveHtmlDraftTool.inputSchema.safeParse({ siteId, html: 'hi', ...extra }).success).toBe(
      false,
    );
  const saved = {
    ...fields,
    status: 'draft',
    baseVersion: 4,
    liveVersion: 4,
    previewUrl: 'https://admin.mote.example/#draft=' + 'c'.repeat(20),
  };
  expect(draftSavedSchema.parse(saved)).toEqual(saved);
  expect(draftSavedSchema.safeParse({ ...saved, url: 'https://public.example' }).success).toBe(
    false,
  );
});
it('strictly translates only the dedicated draft actions and checks deletion confirmation', () => {
  const find = (action: string) => draftTools.find((t) => t.action === action)!;
  const list = find('list-drafts'),
    promote = find('promote-draft'),
    discard = find('discard-draft');
  expect(draftDescriptor(list).annotations.readOnlyHint).toBe(true);
  expect(draftCall(list, { siteId, before: 6 })).toEqual({
    kind: 'site',
    action: 'list-drafts',
    id: siteId,
    before: 6,
  });
  expect(draftCall(list, { siteId, revision: 1 })).toBeNull();
  expect(draftCall(promote, fields)).toEqual({
    kind: 'site',
    id: siteId,
    action: 'promote-draft',
    deploymentId,
    revision: 13,
    version: 5,
  });
  for (const extra of [
    { revision: undefined },
    { version: 0 },
    { version: 1.1 },
    { password: 'test' },
    { siteId: 'weekly' },
  ])
    expect(draftCall(promote, { ...fields, ...extra })).toBeNull();
  expect(draftCall(discard, { ...fields, confirmDeploymentId: siteId })).toBeNull();
  expect(draftCall(discard, { ...fields, confirmDeploymentId: deploymentId })).toMatchObject({
    action: 'discard-draft',
  });
  expect(
    draftRequest.safeParse({
      kind: 'site',
      id: siteId,
      action: 'discard-draft',
      revision: 13,
      version: 5,
      deploymentId,
      confirmDeploymentId: siteId,
    }).success,
  ).toBe(false);
});
