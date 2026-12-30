import { extractLocalImageReferences as scan } from '@mote/core';

/** Keep the published CLI declaration independent of the private workspace. */
export const extractLocalImageReferences: (markdown: string) => string[] = scan;
