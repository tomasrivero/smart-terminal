import type { BuildAction } from '../../global';
import { normalisePath } from '../extensionHost';

/**
 * Where a build an extension declared runs, worked out the way IntelliJ does.
 *
 * A module the opened folder's pom lists — even from beside it, as
 * `<module>../timelog-ms</module>` — is built from that reactor with
 * `-pl :artifactId`, so its sibling modules come from the same build and not
 * from whatever was installed in ~/.m2. Anything else is built in its own folder.
 */

/** The text of a pom without comments and without its parent's coordinates. */
function ownXml(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '').replace(/<parent>[\s\S]*?<\/parent>/, '');
}

export function artifactIdOf(pom: string): string {
  const own = ownXml(pom)
    .replace(/<dependencies>[\s\S]*?<\/dependencies>/g, '')
    .replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, '')
    .replace(/<build>[\s\S]*?<\/build>/g, '')
    .replace(/<profiles>[\s\S]*?<\/profiles>/g, '');
  return /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(own)?.[1] ?? '';
}

/** The folders a pom aggregates, made whole; a commented-out module is not one. */
export function modulesOf(pom: string, dir: string): string[] {
  const xml = ownXml(pom).replace(/<profiles>[\s\S]*?<\/profiles>/g, '');
  const block = /<modules>([\s\S]*?)<\/modules>/.exec(xml)?.[1] ?? '';
  return [...block.matchAll(/<module>\s*([^<]+?)\s*<\/module>/g)].map((m) => normalisePath(`${dir}/${m[1].replace(/\/pom\.xml$/, '')}`));
}

export interface ResolvedBuild {
  title?: string;
  tool: 'maven' | 'gradle';
  root: string;
  dir: string;
  goals: string[];
  extra: string[];
  reload: boolean;
}

export function resolveBuild(
  action: BuildAction,
  where: { dir: string; root: string | null; pom?: string; rootPom?: string },
): ResolvedBuild | { error: string } {
  const build = action.build;
  if (!build) return { error: 'That is not a build' };
  const dir = normalisePath(where.dir);
  if (build.tool === 'maven' && !where.pom) return { error: 'This folder has no pom.xml' };
  const artifact = where.pom ? artifactIdOf(where.pom) : '';
  const root = where.root ? normalisePath(where.root) : null;
  const inReactor = Boolean(
    build.fromReactor && root && root !== dir && where.rootPom && artifact && modulesOf(where.rootPom, root).includes(dir),
  );
  const select = inReactor ? ['-pl', `:${artifact}`, ...(build.alsoMake ? ['-am'] : [])] : [];
  return {
    tool: build.tool,
    root: inReactor ? root! : dir,
    dir: inReactor ? root! : dir,
    goals: build.goals,
    extra: ['-B', ...select, ...build.extra],
    reload: build.reload,
  };
}
