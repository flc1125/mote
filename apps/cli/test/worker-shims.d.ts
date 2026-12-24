/**
 * Minimal Worker type shims for compiling API, Viewer and Site sources
 * inside the CLI's Node test program (the E2E test invokes all three Workers
 * directly against a Miniflare R2 bucket). Only the surface our workers
 * actually use is declared.
 */
declare type R2Bucket = {
  list(options: { prefix: string; limit: number; cursor?: string }): Promise<{
    objects: { key: string }[];
    truncated: boolean;
    cursor?: string;
  }>;
  delete(keys: string[]): Promise<void>;
  get(key: string): Promise<{
    size: number;
    text(): Promise<string>;
    arrayBuffer(): Promise<ArrayBuffer>;
    body: ReadableStream;
    httpMetadata?: { contentType?: string | undefined } | undefined;
  } | null>;
  head(key: string): Promise<{ key: string; size: number } | null>;
  put(key: string, value: unknown, options?: unknown): Promise<unknown>;
};

declare type ExportedHandler<Env = unknown> = {
  scheduled?: (event: unknown, env: Env) => Promise<void>;
  fetch: (request: Request, env: Env) => Promise<Response> | Response;
};
