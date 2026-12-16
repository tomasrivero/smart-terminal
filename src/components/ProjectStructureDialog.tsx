import { useEffect, useMemo, useState } from 'react';
import type { FolderMark, ProjectModule } from '../global';
import { MARK_COLOR, MARK_LABEL, setProjectConfig, useProjectStructure } from '../lib/projectStructure';
import { FileIcon } from '../lib/fileIcons';

/*
 * Project Structure (⌘;), IntelliJ's shape: Project Settings (Project,
 * Modules) and Platform Settings (SDKs) down the left, the page on the right.
 * Every change is saved as it is made, and acts: the project's SDK is the JDK
 * runs use, a folder marked Excluded is left out of search.
 */

type Sdk = { home: string; name: string; version?: string; vendor?: string; added?: boolean };

function useSdks() {
  const [sdks, setSdks] = useState<Sdk[]>([]);
  const load = () =>
    void window.api.project.sdks().then((answer) => {
      const added = answer.added.map((one) => ({ ...one, added: true }));
      const detected = answer.detected.filter((one) => !added.some((a) => a.home === one.home));
      setSdks([...detected, ...added]);
    });
  useEffect(load, []);
  return { sdks, reload: load };
}

function sdkLabel(sdk: Sdk | undefined, home: string | null) {
  if (!home) return null;
  if (!sdk) return home.split('/').slice(-3).join('/');
  return `${sdk.name}${sdk.version ? ` (${sdk.version})` : ''}`;
}

function SdkSelect({ value, sdks, onChange, auto }: { value: string | null; sdks: Sdk[]; onChange(home: string | null): void; auto: string }) {
  return (
    <select className="ps-select" value={value ?? ''} onChange={(event) => onChange(event.target.value || null)}>
      <option value="">{auto}</option>
      {sdks.map((sdk) => (
        <option key={sdk.home} value={sdk.home}>
          {sdkLabel(sdk, sdk.home)}
          {sdk.vendor ? ` · ${sdk.vendor}` : ''}
        </option>
      ))}
      {value && !sdks.some((sdk) => sdk.home === value) && <option value={value}>{value}</option>}
    </select>
  );
}

const LEVELS = ['', '25', '24', '23', '21', '17', '11', '8'];

function ProjectPage({ root, modules, sdks }: { root: string; modules: ProjectModule[]; sdks: Sdk[] }) {
  const config = useProjectStructure((s) => s.byRoot[root]);
  const asked = [...new Set(modules.map((m) => m.javaVersion).filter(Boolean))] as string[];
  const [name, setName] = useState(config?.name ?? root.split('/').pop() ?? '');
  return (
    <div className="ps-page">
      <h3>Project</h3>
      <p className="ps-hint">Default settings for all modules. Configure them per module on the Modules page.</p>
      <div className="ps-grid">
        <label>Name</label>
        <input value={name} onChange={(event) => setName(event.target.value)} onBlur={() => void setProjectConfig(root, { name })} />
        <label>SDK</label>
        <div className="ps-row">
          <SdkSelect value={config?.sdk ?? null} sdks={sdks} auto="Chosen per service, by the Java version it asks for" onChange={(sdk) => void setProjectConfig(root, { sdk })} />
        </div>
        <span />
        <p className="ps-hint">The JDK Spring Boot runs and the debugger use, unless a module or a service names its own.</p>
        <label>Language level</label>
        <select className="ps-select" value={config?.languageLevel ?? ''} onChange={(event) => void setProjectConfig(root, { languageLevel: event.target.value || null })}>
          {LEVELS.map((level) => (
            <option key={level} value={level}>
              {level ? `${level}` : `SDK default${asked.length ? ` (the build asks for ${asked.join(', ')})` : ''}`}
            </option>
          ))}
        </select>
        <label>Root</label>
        <span className="ps-path">{root}</span>
        <label>Modules</label>
        <span>
          {modules.length} found{' '}
          {modules.length ? <span className="ps-hint">— {modules.filter((m) => m.packaging === 'pom').length} aggregators, {modules.filter((m) => m.packaging !== 'pom').length} with code</span> : null}
        </span>
      </div>
    </div>
  );
}

const ORDER: FolderMark[] = ['sources', 'tests', 'resources', 'test-resources', 'excluded'];

function ModulesPage({ root, modules, sdks }: { root: string; modules: ProjectModule[]; sdks: Sdk[] }) {
  const config = useProjectStructure((s) => s.byRoot[root]);
  const [picked, setPicked] = useState<string | null>(null);
  const [tab, setTab] = useState<'sources' | 'dependencies'>('sources');
  const [filter, setFilter] = useState('');
  const module = modules.find((m) => m.relative === picked) ?? modules.find((m) => m.packaging !== 'pom') ?? modules[0];
  const shown = modules.filter((m) => !filter || m.name.toLowerCase().includes(filter.toLowerCase()));
  if (!module) return <div className="ps-page ps-hint">No pom.xml in this folder or the folders under it.</div>;

  // A module's folders: what the build lays out, with what was marked by hand on top.
  const prefix = module.relative === '.' ? '' : `${module.relative}/`;
  const marked: Array<{ relative: string; mark: FolderMark; own: boolean }> = [];
  for (const [rel, mark] of Object.entries(module.roots)) marked.push({ relative: rel, mark, own: false });
  for (const [rel, mark] of Object.entries(config?.marks ?? {})) {
    if (!rel.startsWith(prefix) || (prefix === '' && modules.some((m) => m.relative !== '.' && rel.startsWith(`${m.relative}/`)))) continue;
    const inside = rel.slice(prefix.length);
    const existing = marked.find((one) => one.relative === inside);
    if (existing) {
      existing.mark = mark;
      existing.own = true;
    } else marked.push({ relative: inside, mark, own: true });
  }
  const setMark = (relative: string, mark: FolderMark | null) => void setProjectConfig(root, { marks: { [`${prefix}${relative}`]: mark } as unknown as Record<string, FolderMark> });

  return (
    <div className="ps-split">
      <div className="ps-list">
        <input className="ps-filter" placeholder="Filter modules" value={filter} onChange={(event) => setFilter(event.target.value)} />
        {shown.map((m) => (
          <button key={m.relative} className={`ps-item${m.relative === module.relative ? ' is-on' : ''}`} onClick={() => setPicked(m.relative)} title={m.dir}>
            <FileIcon name={m.name} isDirectory style="colour" />
            <span>{m.name}</span>
            {m.packaging === 'pom' && <small>pom</small>}
          </button>
        ))}
      </div>
      <div className="ps-page">
        <h3>
          {module.name} <span className="ps-hint">{module.relative === '.' ? root.split('/').pop() : module.relative}</span>
        </h3>
        <div className="ps-grid">
          <label>Coordinates</label>
          <span className="ps-path">
            {module.groupId}:{module.artifactId}:{module.version ?? '—'}
          </span>
          {module.parent && (
            <>
              <label>Parent</label>
              <span className="ps-path">{module.parent}</span>
            </>
          )}
          <label>Module SDK</label>
          <SdkSelect
            value={config?.moduleSdk?.[module.relative] ?? null}
            sdks={sdks}
            auto={config?.sdk ? 'Project SDK' : `Chosen by the Java version it asks for${module.javaVersion ? ` (${module.javaVersion})` : ''}`}
            onChange={(home) => void setProjectConfig(root, { moduleSdk: { [module.relative]: home } as unknown as Record<string, string> })}
          />
        </div>
        <div className="ps-tabs">
          <button className={tab === 'sources' ? 'is-on' : ''} onClick={() => setTab('sources')}>
            Sources
          </button>
          <button className={tab === 'dependencies' ? 'is-on' : ''} onClick={() => setTab('dependencies')}>
            Dependencies <small>{module.dependencies.length}</small>
          </button>
        </div>
        {tab === 'sources' ? (
          <div className="ps-roots">
            <div className="ps-legend">
              {ORDER.map((mark) => (
                <span key={mark}>
                  <i style={{ background: MARK_COLOR[mark] }} /> {MARK_LABEL[mark]}
                </span>
              ))}
            </div>
            {marked
              .sort((a, b) => ORDER.indexOf(a.mark) - ORDER.indexOf(b.mark) || a.relative.localeCompare(b.relative))
              .map((one) => (
                <div key={one.relative} className="ps-root">
                  <i style={{ background: MARK_COLOR[one.mark] }} />
                  <span className="ps-path">{one.relative}</span>
                  <select className="ps-select is-small" value={one.mark} onChange={(event) => setMark(one.relative, event.target.value as FolderMark)}>
                    {ORDER.map((mark) => (
                      <option key={mark} value={mark}>
                        {MARK_LABEL[mark]}
                      </option>
                    ))}
                  </select>
                  {one.own ? (
                    <button className="ghost-btn tiny" title="Back to what the build says" onClick={() => setMark(one.relative, null)}>
                      Unmark
                    </button>
                  ) : (
                    <span className="ps-hint">from the build</span>
                  )}
                </div>
              ))}
            <p className="ps-hint">Mark any other folder from the tree: right-click it → Mark Directory as.</p>
          </div>
        ) : (
          <div className="ps-deps">
            <div className="ps-dep is-head">
              <span>Dependency</span>
              <span>Version</span>
              <span>Scope</span>
            </div>
            {module.dependencies.map((dep) => (
              <div key={`${dep.groupId}:${dep.artifactId}`} className="ps-dep">
                <span>
                  <b>{dep.artifactId}</b> <span className="ps-hint">{dep.groupId}</span>
                </span>
                <span className="ps-path">{dep.version ?? 'managed'}</span>
                <span className={`ps-scope is-${dep.scope}`}>{dep.scope}</span>
              </div>
            ))}
            {!module.dependencies.length && <p className="ps-hint">No dependencies declared in this pom.xml.</p>}
          </div>
        )}
      </div>
    </div>
  );
}

function SdksPage({ sdks, reload }: { sdks: Sdk[]; reload(): void }) {
  const [home, setHome] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <div className="ps-page">
      <h3>SDKs</h3>
      <p className="ps-hint">The JDKs on this machine, found by themselves (java_home, SDKMAN, mise, JAVA_HOME), and the ones added here.</p>
      <div className="ps-deps">
        <div className="ps-dep is-head">
          <span>Name</span>
          <span>Version</span>
          <span>Home</span>
        </div>
        {sdks.map((sdk) => (
          <div key={sdk.home} className="ps-dep">
            <span>
              <b>{sdk.name}</b> {sdk.vendor && <span className="ps-hint">{sdk.vendor}</span>}
            </span>
            <span>{sdk.version ?? ''}</span>
            <span className="ps-path">
              {sdk.home}
              {sdk.added && (
                <button className="ghost-btn tiny" onClick={() => void window.api.project.removeSdk(sdk.home).then(reload)}>
                  Remove
                </button>
              )}
            </span>
          </div>
        ))}
      </div>
      <div className="ps-row" style={{ marginTop: 12 }}>
        <input placeholder="Add a JDK: its home folder, e.g. /Library/Java/JavaVirtualMachines/x/Contents/Home" value={home} onChange={(event) => setHome(event.target.value)} />
        <button
          className="primary-btn"
          disabled={!home.trim()}
          onClick={() =>
            void window.api.project.addSdk(home.trim()).then((answer) => {
              if (!answer.ok) setProblem(answer.error ?? 'Not a JDK.');
              else {
                setProblem(null);
                setHome('');
                reload();
              }
            })
          }
        >
          Add JDK
        </button>
      </div>
      {problem && <p className="ps-problem">{problem}</p>}
    </div>
  );
}

export function ProjectStructureDialog() {
  const open = useProjectStructure((s) => s.open);
  // null while the build is being read: "no pom.xml" is said only once it is known.
  const [modules, setModules] = useState<ProjectModule[] | null>(null);
  const { sdks, reload } = useSdks();
  const section = open?.section ?? 'project';
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setModules(null);
    void window.api.project.modules(open.root).then((answer) => alive && setModules(answer.modules ?? []));
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // A field being typed in keeps what was typed: blurred first, so it saves, then the window goes.
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      useProjectStructure.setState({ open: null });
    };
    window.addEventListener('keydown', onKey);
    return () => {
      alive = false;
      window.removeEventListener('keydown', onKey);
    };
  }, [open?.root]);
  const go = (next: 'project' | 'modules' | 'sdks') => useProjectStructure.setState({ open: open ? { ...open, section: next } : null });
  const ordered = useMemo(() => [...(modules ?? [])].sort((a, b) => a.relative.localeCompare(b.relative)), [modules]);
  if (!open) return null;
  const close = () => useProjectStructure.setState({ open: null });
  return (
    <div className="modal-backdrop" onMouseDown={close}>
      <div className="modal ps-modal" onMouseDown={(event) => event.stopPropagation()}>
        <header className="modal-header">
          <h2>Project Structure</h2>
          <span className="ps-hint">{open.root.split('/').pop()}</span>
          <button className="ghost-btn tiny modal-close" onClick={close} aria-label="Close">
            &times;
          </button>
        </header>
        <div className="ps-body">
          <nav className="ps-nav">
            <div className="ps-nav-title">Project Settings</div>
            <button className={section === 'project' ? 'is-on' : ''} onClick={() => go('project')}>
              Project
            </button>
            <button className={section === 'modules' ? 'is-on' : ''} onClick={() => go('modules')}>
              Modules
            </button>
            <div className="ps-nav-title">Platform Settings</div>
            <button className={section === 'sdks' ? 'is-on' : ''} onClick={() => go('sdks')}>
              SDKs
            </button>
          </nav>
          <div className="ps-content">
            {section === 'project' && <ProjectPage root={open.root} modules={ordered} sdks={sdks} />}
            {section === 'modules' && (modules === null ? <div className="ps-page ps-hint">Reading the build…</div> : <ModulesPage root={open.root} modules={ordered} sdks={sdks} />)}
            {section === 'sdks' && <SdksPage sdks={sdks} reload={reload} />}
          </div>
        </div>
        <footer className="ps-foot">
          <span className="ps-hint">Saved as you change it, on this machine.</span>
          <button className="primary-btn" onClick={close}>
            Done
          </button>
        </footer>
      </div>
    </div>
  );
}
