import { expect, it } from 'vitest';
import {
  operationCapabilitiesSchema,
  operationMode,
  operationIdSchema,
  operationRequestSchema,
  operationStatusSchema,
  operationPath,
  operationSummary,
  trackedDescriptor,
  trackedTool,
  getPublicationOperationDescriptor,
  newPublicationOperationIdTool,
} from './operations.js';
import { saveHtmlDraftTool } from './drafts.js';
import { PUBLISH_MARKDOWN_TOOL_DESCRIPTOR, misplacedSiteArgument } from './mcpTools.js';

const operationId = 'e22a7830-463b-4907-84a3-688966042044';
const siteId = 'a'.repeat(20);
const deploymentId = 'b'.repeat(20);
const receipt = { siteId, deploymentId, version: 5, url: 'https://' + siteId + '.mote.example' };
const committed = {
  operationId,
  status: 'committed',
  action: 'deploy-site',
  receipt,
  current: { liveVersion: 6, isCurrent: false },
};

it('uses distinct routes, canonical v4 IDs and explicit writable actions', () => {
  expect(operationPath('create-document')).toBe('/api/v1/operations/publish');
  expect(operationPath('create-site')).toBe('/api/v1/operations/sites');
  expect(operationPath('deploy-site', siteId)).toBe(
    '/api/v1/operations/sites/' + siteId + '/deployments',
  );
  expect(operationPath('save-draft', siteId)).toBe(
    '/api/v1/operations/sites/' + siteId + '/drafts',
  );
  expect(operationPath('promote-draft')).toBe('/api/v1/operations/promote');
  expect(() => operationPath('save-draft', '../sites')).toThrow();
  for (const id of [
    operationId.toUpperCase(),
    operationId.replace('-4907', '-5907'),
    operationId.replace('-8', '-7'),
    operationId + ' ',
    siteId,
    42,
  ]) {
    expect(operationIdSchema.safeParse(id).success).toBe(false);
  }
  expect(operationRequestSchema.parse({ action: 'status', operationId })).toEqual({
    action: 'status',
    operationId,
  });
  for (const value of [
    { action: 'status' },
    { action: 'capabilities', operationId },
    { action: 'status', operationId, id: siteId },
  ])
    expect(operationRequestSchema.safeParse(value).success).toBe(false);
  expect(operationMode('enabled')).toBe('off');
  expect(
    operationCapabilitiesSchema.safeParse({
      mode: 'read',
      actions: ['deploy-site'],
      retentionDays: 30,
    }).success,
  ).toBe(false);
});

it('keeps the historical version separate and rejects secrets or impossible results', () => {
  const result = operationStatusSchema.parse(committed);
  expect(operationSummary(result)).toMatch(/v5.*v6/);
  expect(operationStatusSchema.safeParse({ operationId, status: 'unknown' }).success).toBe(true);
  expect(
    operationStatusSchema.safeParse({
      ...committed,
      receipt: undefined,
      current: undefined,
      receiptAvailable: false,
    }).success,
  ).toBe(true);
  for (const change of [
    { status: 'unknown' },
    { status: 'pending' },
    { receiptAvailable: false },
    { receipt: undefined },
    { receipt: { ...receipt, generatedPassword: 'fake' } },
    { receipt: { ...receipt, version: 0 } },
    { current: { ...committed.current, previewUrl: 'https://admin.mote.example/' } },
    { action: 'save-draft' },
    { action: 'create-document' },
    { action: 'create-site' },
    { receipt: { ...receipt, deploymentId: undefined } },
    { current: { liveVersion: 6, isCurrent: true } },
  ])
    expect(operationStatusSchema.safeParse({ ...committed, ...change }).success).toBe(false);
  const creation = operationStatusSchema.parse({
    operationId,
    status: 'committed',
    action: 'create-document',
    receipt: {
      id: 'a'.repeat(16),
      url: 'https://mote.example/' + 'a'.repeat(16),
      access: { mode: 'password', expiresAt: null },
      generatedPasswordLost: true,
    },
  });
  expect(operationSummary(creation)).toMatch(/password.*reset/i);
  expect(
    operationStatusSchema.safeParse({ ...creation, receipt: { id: 'a'.repeat(16) } }).success,
  ).toBe(false);
});

it('exposes tracking on opted-in tools only and keeps both transport schemas strict', () => {
  const { inputSchema } = trackedTool(saveHtmlDraftTool);
  const args = { siteId, html: 'ok', operationId };
  expect(inputSchema.parse(args)).toEqual(args);
  expect(saveHtmlDraftTool.inputSchema.safeParse(args).success).toBe(false);
  expect(inputSchema.safeParse({ ...args, password: 'no' }).success).toBe(false);
  expect(misplacedSiteArgument({ operationId })).toBeTruthy();
  expect(misplacedSiteArgument({ _meta: { task: [{ operationId }] } })).toBeTruthy();
  expect(
    misplacedSiteArgument({ arguments: { operationId }, _meta: { progressToken: operationId } }),
  ).toBeUndefined();
  expect(newPublicationOperationIdTool.inputSchema.safeParse({ operationId }).success).toBe(false);
  expect(getPublicationOperationDescriptor.outputSchema).toMatchObject({
    type: 'object',
    additionalProperties: false,
  });
  expect(trackedDescriptor(PUBLISH_MARKDOWN_TOOL_DESCRIPTOR)).toMatchObject({
    inputSchema: {
      properties: { operationId: { type: 'string' }, markdown: { type: 'string' } },
      required: ['markdown'],
    },
    outputSchema: { properties: { operationId: { type: 'string' } }, required: ['id', 'url'] },
  });
});

it('checks the action-specific receipt and distinguishes private review from reader access', () => {
  const saved = { siteId, deploymentId, version: 3, revision: 4, baseVersion: 2, liveVersion: 2 };
  const current = {
    draft: 'saved',
    state: 'active',
    expired: true,
    liveVersion: 2,
    isCurrent: false,
    previewUrl: 'https://admin.mote.example/#draft=' + 'c'.repeat(20),
  };
  const draft = { ...committed, action: 'save-draft', receipt: saved, current };
  expect(operationStatusSchema.parse(draft)).toEqual(draft);
  for (const invalid of [
    { ...draft, receipt: { ...saved, version: 1 } },
    { ...draft, receipt: { siteId, deploymentId, version: 3, revision: 4 } },
    { ...draft, receipt: { ...saved, liveVersion: 1 } },
    { ...draft, current: { ...current, isCurrent: true, liveVersion: 3 } },
    { ...draft, current: { ...current, expired: false, customUrl: 'https://wrong.example' } },
    { ...committed, receipt: { ...receipt, revision: 6 } },
    { ...committed, receipt: { ...receipt, access: { mode: 'link', expiresAt: null } } },
    { ...committed, action: 'promote-draft', receipt: { ...receipt, version: 1, revision: 2 } },
  ])
    expect(operationStatusSchema.safeParse(invalid).success).toBe(false);
  expect(operationSummary(operationStatusSchema.parse(committed))).toMatch(
    /verify current access/i,
  );
});
