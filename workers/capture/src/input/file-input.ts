// Feeds a sample through the page's <input type="file">. Everything goes over the DevTools
// protocol, which runs in the browser and not in the page: the query is Chromium's own selector engine, so a piece
// that rewrites `querySelector` or the input's prototype cannot steer it, nothing is injected into the page, and
// `DOM.setFileInputFiles` fires the input's `input` and `change` events as a person's pick would. The page gets the
// file's bytes and its name, never the path.
import type { CDPSession } from 'playwright-core';
import { clip } from '../checks/evidence.ts';
import { samplePath, type SampleKind } from './samples.ts';

export interface FileInput {
  nodeId: number;
  /** The `accept` attribute as the page wrote it, clipped; null without one. */
  accept: string | null;
}

/** Every `<input type="file">` in the main frame's document, in document order (not inside shadow roots). */
export async function findFileInputs(cdp: CDPSession): Promise<FileInput[]> {
  const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
  const { nodeIds } = await cdp.send('DOM.querySelectorAll', {
    nodeId: root.nodeId,
    selector: 'input[type="file" i]',
  });
  const inputs: FileInput[] = [];
  // A piece could add thousands; the first few are enough to pick one.
  for (const nodeId of nodeIds.slice(0, 20)) {
    const { attributes } = await cdp.send('DOM.getAttributes', { nodeId });
    let accept: string | null = null;
    for (let i = 0; i + 1 < attributes.length; i += 2) {
      if (attributes[i]!.toLowerCase() === 'accept') accept = clip(attributes[i + 1]!, 200);
    }
    inputs.push({ nodeId, accept });
  }
  return inputs;
}

/** Sets the sample as the input's file; the input's own events tell the piece. */
export async function feedSample(
  cdp: CDPSession,
  input: FileInput,
  kind: SampleKind,
): Promise<void> {
  await cdp.send('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [samplePath(kind)] });
}
