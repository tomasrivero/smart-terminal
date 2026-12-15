import type { WorkbenchContributions } from '../../global';

/**
 * A language extension's settings, as its provider receives them: the
 * defaults its manifest declares, with whatever the person changed on top.
 * Keys are the manifest's own (`format.indentSize`), without the extension's id.
 */
export function settingsFor(
  extensionId: string,
  workbench: WorkbenchContributions | undefined,
  saved: Record<string, Record<string, unknown>> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const section = workbench?.configuration.find((entry) => entry.extension === extensionId);
  for (const [key, property] of Object.entries(section?.properties ?? {})) out[key] = property.default;
  return { ...out, ...(saved?.[extensionId] ?? {}) };
}
