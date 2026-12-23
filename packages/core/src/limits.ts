/** Upload limits for V1 (baseline §14). */
export const MAX_MARKDOWN_BYTES = 2 * 1024 * 1024;
export const MAX_ASSET_BYTES = 10 * 1024 * 1024;
export const MAX_BUNDLE_BYTES = 20 * 1024 * 1024;
export const MAX_ASSET_COUNT = 50;

/** Each deployment is counted independently, including index.html. */
export const MAX_SITE_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_SITE_BYTES = 20 * 1024 * 1024;
export const MAX_SITE_FILES = 200;
