'use strict';

const { execFile } = require('child_process');

/*
 * Docker, through its own CLI, for the Services window.
 *
 * What a developer running services locally does with Docker, most of the time:
 * see which compose stacks are up (the database, the broker, the cache the
 * services need), bring one up or down, restart a container that went wrong,
 * read its log, open a shell in it, and now and then clean up images, volumes
 * and networks nothing uses. Each verb here is one of those, run with
 * `execFile` — never a shell — and every id or name checked before it is
 * handed to docker, so nothing that came from a panel can become an option.
 */

const TIMEOUT = 20000;
const LONG = 180000;

function run(args, { timeout = TIMEOUT, cwd } = {}) {
  return new Promise((resolve) => {
    execFile('docker', args, { timeout, cwd, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, DOCKER_CLI_HINTS: 'false' } }, (error, stdout, stderr) => {
      if (error) {
        const text = String(stderr || error.message || '').trim();
        const down = /Cannot connect to the Docker daemon|Is the docker daemon running|error during connect|ENOENT/.test(text + (error.code === 'ENOENT' ? ' ENOENT' : ''));
        resolve({ ok: false, error: down ? (error.code === 'ENOENT' ? 'Docker is not installed: the docker command was not found.' : 'Docker is not running. Start Docker Desktop (or the daemon) and refresh.') : text.split('\n').slice(-4).join('\n') || 'docker failed', down });
        return;
      }
      resolve({ ok: true, stdout: String(stdout) });
    });
  });
}

/** One JSON object per line, as `--format '{{json .}}'` writes them. */
function lines(stdout) {
  return String(stdout ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/** `a=b,c=d` into an object; a value may itself hold `=`. */
function labels(text) {
  const out = {};
  for (const part of String(text ?? '').split(',')) {
    const at = part.indexOf('=');
    if (at > 0) out[part.slice(0, at)] = part.slice(at + 1);
  }
  return out;
}

/** `0.0.0.0:52109->27017/tcp, :::52109->27017/tcp` → the published ones, each once: `{ host, container, proto }`. */
function ports(text) {
  const seen = new Set();
  const out = [];
  for (const one of String(text ?? '').split(',').map((part) => part.trim())) {
    const match = /:(\d+)->(\d+)\/(\w+)/.exec(one);
    if (!match) continue;
    const key = `${match[1]}/${match[2]}/${match[3]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ host: Number(match[1]), container: Number(match[2]), proto: match[3] });
  }
  return out;
}

/** `Up 3 hours (healthy)` → healthy | unhealthy | starting | null. */
function health(status) {
  const match = /\((healthy|unhealthy|health: starting)\)/.exec(String(status ?? ''));
  return match ? (match[1] === 'health: starting' ? 'starting' : match[1]) : null;
}

function container(raw) {
  const tags = labels(raw.Labels);
  return {
    id: raw.ID,
    name: String(raw.Names ?? '').split(',')[0],
    image: raw.Image,
    state: raw.State,
    status: raw.Status,
    health: health(raw.Status),
    ports: ports(raw.Ports),
    created: raw.CreatedAt,
    project: tags['com.docker.compose.project'] ?? null,
    service: tags['com.docker.compose.service'] ?? null,
    workingDir: tags['com.docker.compose.project.working_dir'] ?? null,
    devcontainer: tags['devcontainer.local_folder'] ?? null,
    testcontainers: tags['org.testcontainers'] === 'true',
  };
}

const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.\-:/@]{0,254}$/;
const checked = (value, what) => {
  const text = String(value ?? '');
  if (!ID.test(text)) throw new Error(`Not a ${what} docker would know: ${text.slice(0, 40)}`);
  return text;
};

/**
 * Everything the Services tree shows, in one answer: compose projects with
 * their containers, dev containers, every container, and how many images,
 * networks and volumes there are.
 */
async function overview() {
  const [ps, compose] = await Promise.all([run(['ps', '-a', '--no-trunc', '--format', '{{json .}}']), run(['compose', 'ls', '-a', '--format', 'json'])]);
  if (!ps.ok) return ps;
  const containers = lines(ps.stdout).map(container);
  let projects = [];
  if (compose.ok) {
    try {
      projects = JSON.parse(compose.stdout || '[]').map((one) => ({ name: one.Name, status: one.Status, configFiles: String(one.ConfigFiles ?? '').split(',').filter(Boolean) }));
    } catch {
      projects = [];
    }
  }
  // A project compose no longer lists but whose containers are still there.
  for (const one of containers) {
    if (one.project && !projects.some((p) => p.name === one.project)) projects.push({ name: one.project, status: one.state, configFiles: [] });
  }
  projects = projects.map((project) => {
    const mine = containers.filter((one) => one.project === project.name);
    const running = mine.filter((one) => one.state === 'running').length;
    const unhealthy = mine.some((one) => one.health === 'unhealthy');
    const starting = mine.some((one) => one.health === 'starting');
    const healthy = mine.length > 0 && mine.every((one) => one.state === 'running' && (one.health === 'healthy' || one.health === null)) && mine.some((one) => one.health === 'healthy');
    return { ...project, containers: mine.map((one) => one.id), running, total: mine.length, health: unhealthy ? 'unhealthy' : starting ? 'starting' : healthy ? 'healthy' : null };
  });
  projects.sort((a, b) => a.name.localeCompare(b.name));
  return { ok: true, containers, projects, counts: await counts() };
}

/*
 * How many images, networks and volumes there are: asked at most once a
 * minute. The containers are what changes while somebody watches; these three
 * lists were three more docker processes on every refresh, every five seconds,
 * for a number in grey beside a heading. Anything that changes them from here
 * forgets the count, so it is never stale after an action.
 */
const COUNTS_FOR_MS = 60000;
let countsKept = null;
async function counts() {
  if (countsKept && Date.now() - countsKept.at < COUNTS_FOR_MS) return countsKept.value;
  const [images, networks, volumes] = await Promise.all([
    run(['images', '-q']),
    run(['network', 'ls', '-q']),
    run(['volume', 'ls', '-q']),
  ]);
  const count = (answer) => (answer.ok ? String(answer.stdout).split('\n').filter((line) => line.trim()).length : null);
  const value = { images: count(images), networks: count(networks), volumes: count(volumes) };
  countsKept = { at: Date.now(), value };
  return value;
}
function forgetCounts() {
  countsKept = null;
}

async function images() {
  const [list, used] = await Promise.all([run(['images', '--format', '{{json .}}']), run(['ps', '-a', '--format', '{{.Image}}'])]);
  if (!list.ok) return list;
  const inUse = new Set(String(used.stdout ?? '').split('\n').map((s) => s.trim()).filter(Boolean));
  return {
    ok: true,
    images: lines(list.stdout).map((one) => {
      const ref = one.Tag && one.Tag !== '<none>' ? `${one.Repository}:${one.Tag}` : one.ID;
      return { id: one.ID, repository: one.Repository, tag: one.Tag, size: one.Size, created: one.CreatedSince, dangling: one.Repository === '<none>', used: inUse.has(ref) || inUse.has(one.Repository) || inUse.has(one.ID) };
    }),
  };
}

async function networks() {
  const list = await run(['network', 'ls', '--format', '{{json .}}']);
  if (!list.ok) return list;
  const builtIn = new Set(['bridge', 'host', 'none']);
  return { ok: true, networks: lines(list.stdout).map((one) => ({ id: one.ID, name: one.Name, driver: one.Driver, scope: one.Scope, project: labels(one.Labels)['com.docker.compose.project'] ?? null, builtIn: builtIn.has(one.Name) })) };
}

async function volumes() {
  const [list, used] = await Promise.all([run(['volume', 'ls', '--format', '{{json .}}']), run(['ps', '-a', '--format', '{{.Mounts}}', '--no-trunc'])]);
  if (!list.ok) return list;
  const mounted = new Set(String(used.stdout ?? '').split(/[\n,]/).map((s) => s.trim()).filter(Boolean));
  return {
    ok: true,
    volumes: lines(list.stdout).map((one) => {
      const tags = labels(one.Labels);
      return { name: one.Name, driver: one.Driver, project: tags['com.docker.compose.project'] ?? null, anonymous: 'com.docker.volume.anonymous' in tags, used: mounted.has(one.Name) };
    }),
  };
}

/** What a container is, for its page: image, command, ports, environment, mounts, networks, restarts. */
async function inspect({ id }) {
  const answer = await run(['inspect', checked(id, 'container')]);
  if (!answer.ok) return answer;
  let raw;
  try {
    raw = JSON.parse(answer.stdout)[0];
  } catch {
    return { ok: false, error: 'docker inspect answered something unreadable.' };
  }
  if (!raw) return { ok: false, error: 'No such container.' };
  const bindings = raw.NetworkSettings?.Ports ?? {};
  return {
    ok: true,
    container: {
      id: raw.Id,
      name: String(raw.Name ?? '').replace(/^\//, ''),
      image: raw.Config?.Image,
      command: [...(raw.Config?.Entrypoint ?? []), ...(raw.Config?.Cmd ?? [])].join(' '),
      created: raw.Created,
      started: raw.State?.StartedAt,
      state: raw.State?.Status,
      exitCode: raw.State?.ExitCode,
      health: raw.State?.Health?.Status ?? null,
      restarts: raw.RestartCount ?? 0,
      restartPolicy: raw.HostConfig?.RestartPolicy?.Name ?? null,
      env: (raw.Config?.Env ?? []).map((line) => {
        const at = line.indexOf('=');
        const key = at > 0 ? line.slice(0, at) : line;
        // A value whose name says secret is not handed to the panel: the name is enough to know it is set.
        const secret = /pass|secret|token|key|credential/i.test(key);
        return { key, value: secret ? null : at > 0 ? line.slice(at + 1) : '', secret };
      }),
      ports: Object.entries(bindings).flatMap(([inside, outside]) => (outside ?? []).map((one) => ({ container: inside, host: `${one.HostIp === '0.0.0.0' || one.HostIp === '::' ? 'localhost' : one.HostIp}:${one.HostPort}` }))).filter((one, i, all) => all.findIndex((other) => other.container === one.container && other.host === one.host) === i),
      mounts: (raw.Mounts ?? []).map((one) => ({ type: one.Type, source: one.Name ?? one.Source, target: one.Destination, rw: one.RW })),
      networks: Object.keys(raw.NetworkSettings?.Networks ?? {}),
      labels: raw.Config?.Labels ?? {},
    },
  };
}

/** The last lines of a container's log, with their times, and the time to ask from next. */
async function logs({ id, tail = 400, since = null }) {
  const args = ['logs', '--timestamps', '--tail', String(Math.max(1, Math.min(5000, Number(tail) || 400)))];
  if (since && /^\d{4}-\d\d-\d\dT[\d:.]+Z?$/.test(String(since))) args.push('--since', String(since));
  args.push(checked(id, 'container'));
  return new Promise((resolve) => {
    execFile('docker', args, { timeout: TIMEOUT, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error && !stdout && !stderr) {
        resolve({ ok: false, error: String(error.message || 'docker logs failed') });
        return;
      }
      // A container's stderr comes out on docker's stderr: both are its log.
      const all = `${stdout ?? ''}${stderr ?? ''}`.split('\n').filter(Boolean);
      all.sort((a, b) => a.slice(0, 30).localeCompare(b.slice(0, 30)));
      resolve({ ok: true, lines: all.map((line) => {
        const at = line.indexOf(' ');
        return { at: line.slice(0, at), text: line.slice(at + 1) };
      }) });
    });
  });
}

const CONTAINER_ACTIONS = { start: ['start'], stop: ['stop'], restart: ['restart'], pause: ['pause'], unpause: ['unpause'], remove: ['rm', '-f'] };

async function containerAction({ id, action }) {
  const verb = CONTAINER_ACTIONS[action];
  if (!verb) return { ok: false, error: `Not something a container does: ${String(action).slice(0, 20)}` };
  return run([...verb, checked(id, 'container')], { timeout: LONG });
}

/** A compose project, as a whole: up, stop, start, restart, down. Run where its files are, with them named. */
const COMPOSE_ACTIONS = { up: ['up', '-d'], stop: ['stop'], start: ['start'], restart: ['restart'], down: ['down'], pull: ['pull'] };

async function composeAction({ project, action, configFiles = [] }) {
  const verb = COMPOSE_ACTIONS[action];
  if (!verb) return { ok: false, error: `Not something compose does: ${String(action).slice(0, 20)}` };
  const name = checked(project, 'compose project');
  const files = (Array.isArray(configFiles) ? configFiles : []).map(String).filter((file) => file.startsWith('/'));
  // Up needs the files; the others work by project name alone when the files are gone.
  if (action === 'up' && !files.length) return { ok: false, error: `Where ${name}'s compose file is is not known, so it cannot be brought up from here.` };
  forgetCounts();
  const args = ['compose', '-p', name, ...files.flatMap((file) => ['-f', file]), ...verb];
  return run(args, { timeout: LONG, cwd: files[0] ? require('path').dirname(files[0]) : undefined });
}

async function removeImage({ id, force = false }) {
  forgetCounts();
  return run(['rmi', ...(force ? ['-f'] : []), checked(id, 'image')], { timeout: LONG });
}
async function removeVolume({ name }) {
  forgetCounts();
  return run(['volume', 'rm', checked(name, 'volume')], { timeout: LONG });
}
async function removeNetwork({ id }) {
  forgetCounts();
  return run(['network', 'rm', checked(id, 'network')], { timeout: LONG });
}

/** What nothing uses, gone: dangling images, unused volumes or networks, stopped containers. Says how much came back. */
async function prune({ what }) {
  const args = { images: ['image', 'prune', '-f'], volumes: ['volume', 'prune', '-f'], networks: ['network', 'prune', '-f'], containers: ['container', 'prune', '-f'] }[what];
  if (!args) return { ok: false, error: 'Not something to prune.' };
  forgetCounts();
  const answer = await run(args, { timeout: LONG });
  if (!answer.ok) return answer;
  const reclaimed = /Total reclaimed space:\s*(.+)/.exec(answer.stdout)?.[1]?.trim() ?? null;
  return { ok: true, reclaimed };
}

/** For a shell in a container: the command a terminal runs, never run here. */
function shellCommand({ id }) {
  const name = checked(id, 'container');
  return { ok: true, command: `docker exec -it ${name} sh -c 'command -v bash >/dev/null && exec bash || exec sh'` };
}

module.exports = {
  run,
  lines,
  labels,
  ports,
  health,
  container,
  overview,
  counts,
  forgetCounts,
  images,
  networks,
  volumes,
  inspect,
  logs,
  containerAction,
  composeAction,
  removeImage,
  removeVolume,
  removeNetwork,
  prune,
  shellCommand,
};
