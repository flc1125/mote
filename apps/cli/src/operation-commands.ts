import { operationIdSchema, operationSummary } from '@mote/protocol';
import { defaultCredentialStore, prepareAuth } from './auth/manager.js';
import { defaultConfigPath, resolveConfig } from './config.js';
import { OperationError, queryOperation } from './operation-client.js';
import { forgetOperation, pendingOperations, pendingRecord } from './operation-store.js';
import type { CliIO, RunDeps } from './run.js';

export const OPERATION_HELP = `Publication recovery:
  mote operation pending [--project <root>] [--api <origin>] [--json]
  mote operation status <uuid> [--api <origin>] [--json]
  mote operation forget <uuid> --yes [--api <origin>] [--json]

Mote tracks publications, draft saves and promotions when supported.
Use a fresh private --operation-id <uuid-v4> to require tracking.
Pending records are local. A project filter only matches records tagged
with that root. Omit --project to include untagged records.
Query status with the original account. Do not repeat an uncertain write.
Forget only removes the selected local record. It never cancels a publication.`;

interface Options {
  project?: string;
  api?: string;
  token?: string;
  'auth-mode'?: string;
  'operation-id'?: string;
  json?: boolean;
  yes?: boolean;
}
export function recoveryOptions(values: Options, io: CliIO, deps: RunDeps) {
  return {
    configPath: deps.configPath ?? defaultConfigPath(deps.env ?? process.env),
    projectRoot: values.project ?? process.cwd(),
    operationId: values['operation-id'],
    warn: (message: string) => {
      if (!values.json) io.stderr('Warning: ' + message);
    },
  };
}

export function isOperationCommand(parts: string[]) {
  return parts[0] === 'operation' && ['status', 'pending', 'forget'].includes(parts[1] ?? '');
}

export function operationFailure(io: CliIO, json: boolean, error?: unknown) {
  const { code, message } =
    error instanceof OperationError
      ? error
      : {
          code: 'OPERATION_ERROR',
          message:
            'Check the operation command, instance, local records and login. Use mote operation --help.',
        };
  io.stderr(json ? JSON.stringify({ error: { code, message } }) : 'error: ' + message);
  return 2;
}

export async function runOperation(
  parts: string[],
  values: Options,
  flags: string[],
  io: CliIO,
  deps: RunDeps,
) {
  const [, action, id] = parts;
  const allowed = ['api', 'json'];
  if (action === 'pending') allowed.push('project');
  if (action === 'forget') allowed.push('yes');
  if (action === 'status') allowed.push('auth-mode', 'token');
  if (
    flags.some((flag) => !allowed.includes(flag)) ||
    flags.length !== new Set(flags).size ||
    (action === 'pending'
      ? parts.length !== 2
      : parts.length !== 3 || !operationIdSchema.safeParse(id).success) ||
    (action === 'forget' && !values.yes)
  )
    return operationFailure(io, !!values.json);
  try {
    const store = deps.store ?? defaultCredentialStore(deps.env, deps.configPath);
    const configPath = deps.configPath ?? defaultConfigPath(deps.env ?? process.env);
    const config = await resolveConfig({
      api: values.api,
      token: values.token,
      authMode: values['auth-mode'],
      store,
      env: deps.env,
      configPath,
    });
    const local = { apiUrl: config.apiUrl, configPath };
    if (action === 'pending') {
      const result = await pendingOperations(local, values.project);
      io.stdout(
        values.json
          ? JSON.stringify(result)
          : result.operations
              .map((o) =>
                [
                  o.operationId,
                  o.action,
                  o.createdAt,
                  o.mayHaveExpired ? '(may be outside the query window)' : '',
                ]
                  .join(' ')
                  .trim(),
              )
              .join('\n') || 'No local pending publications.',
      );
      return 0;
    }
    if (action === 'forget') {
      const record = await pendingRecord(local, id!);
      if (record) await forgetOperation(local, record);
      io.stdout(
        values.json
          ? JSON.stringify({ removed: Boolean(record) })
          : record
            ? 'Local record removed.'
            : 'No local record.',
      );
      return 0;
    }
    const auth = await prepareAuth(config, store, deps.fetchImpl);
    const result = await queryOperation(
      {
        apiUrl: config.apiUrl,
        authMode: auth.mode,
        headers: auth.headers,
        fetchImpl: deps.fetchImpl,
        recovery: { configPath },
      },
      id!,
    );
    if (values.json) io.stdout(JSON.stringify(result));
    else {
      const lines = [operationSummary(result)];
      if (result.status === 'committed' && result.receipt) {
        const { receipt, current } = result;
        lines.push('ID: ' + (receipt.id ?? receipt.siteId));
        if (receipt.deploymentId) lines.push('Deployment: ' + receipt.deploymentId);
        if (receipt.url) lines.push('Original URL: ' + receipt.url);
        if (current?.customUrl) lines.push('Current URL: ' + current.customUrl);
        if (current?.previewUrl) lines.push('Owner preview: ' + current.previewUrl);
      }
      io.stdout(lines.join('\n'));
    }
    return result.status === 'committed' ? 0 : result.status === 'failed' ? 1 : 3;
  } catch (error) {
    return operationFailure(io, !!values.json, error);
  }
}
