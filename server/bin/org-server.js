#!/usr/bin/env node
'use strict';

/**
 *   org-server serve                      start the server
 *   org-server create-admin <email> [name] make the first administrator; prints a password once
 *   org-server reset-password <email>      print a new password for an account
 *   org-server backup [file]               a consistent copy of the database, while it runs
 *
 * Settings from the environment:
 *   DATABASE_URL    a postgres:// connection string: the database to use. Unset: the SQLite file below
 *   ORG_DB          where the SQLite database lives, without DATABASE_URL   (./org.db)
 *   ORG_PORT        the port to listen on               (8787)
 *   ORG_HOST        the address to listen on            (127.0.0.1)
 *   ORG_PUBLIC_URL  how people reach it, for sign-in redirects (http://localhost:8787)
 *   ORG_TRUST_PROXY "1" behind a reverse proxy that sets X-Forwarded-Proto/For
 *   ORG_INSECURE_HTTP "1" to serve plain http on an address other than this machine's,
 *                   for a test on a private network; never for real use
 *   ORG_SECRET_KEY  32 characters or more: seals the Timelogbook sign-ins the server keeps, so the app
 *                   can reach Timelogbook's MCP. Unset: none are kept
 *   ORG_SHELL_COMMAND what a shell on the server runs, {user} being the person's id
 *                   (unset: no shells). A container per person, not a bare shell — see the README.
 *   ORG_SHELL_HOME  the folder a shell starts in                         ($HOME)
 */
const { createServer } = require('../src/app');
const { hashPassword, makePassword } = require('../src/auth');

const db = process.env.ORG_DB || 'org.db';
const databaseUrl = process.env.DATABASE_URL || '';
const port = Number(process.env.ORG_PORT || 8787);
const host = process.env.ORG_HOST || '127.0.0.1';
const publicUrl = process.env.ORG_PUBLIC_URL || `http://localhost:${port}`;

async function main() {
  const [command = 'serve', ...args] = process.argv.slice(2);
  if (command === 'serve') {
    // Passwords and session cookies travel on this connection: off this machine, only behind https.
    const loopback = ['127.0.0.1', '::1', 'localhost'].includes(host);
    if (!loopback && !/^https:\/\//.test(publicUrl) && process.env.ORG_INSECURE_HTTP !== '1') {
      throw new Error(`Listening on ${host} with ORG_PUBLIC_URL=${publicUrl}: people would sign in over plain http. `
        + 'Put the server behind https (a reverse proxy, with ORG_TRUST_PROXY=1) and set ORG_PUBLIC_URL to its https address, '
        + 'or set ORG_INSECURE_HTTP=1 for a test on a private network.');
    }
    const shellCommand = process.env.ORG_SHELL_COMMAND || '';
    let spawnPty = null;
    if (shellCommand) {
      // Only needed for shells on the server, so it is optional: everything else runs without it.
      try { spawnPty = require('node-pty').spawn; } catch { console.warn('ORG_SHELL_COMMAND is set but node-pty is not installed; shells stay off.'); }
    }
    const { server, ready } = createServer({ dbFile: db, databaseUrl, publicUrl, trustProxy: process.env.ORG_TRUST_PROXY === '1', shellCommand, spawnPty, secretKey: process.env.ORG_SECRET_KEY || '' });
    await ready;
    server.listen(port, host, () => console.log(`Smart Terminal organization server on ${publicUrl} (listening on ${host}:${port}, data in ${databaseUrl ? 'PostgreSQL' : db})`));
    return;
  }
  const { server, store, ready } = createServer({ dbFile: db, databaseUrl, publicUrl });
  await ready;
  if (command === 'create-admin') {
    const [email, ...name] = args;
    if (!email) throw new Error('usage: org-server create-admin <email> [name]');
    if (await store.userByEmail(email)) throw new Error(`${email} already has an account; use reset-password.`);
    const password = makePassword();
    await store.createUser({ email, name: name.join(' '), role: 'admin', passHash: await hashPassword(password) });
    console.log(`Administrator ${email} created.\nPassword (shown once): ${password}\nSign in at ${publicUrl}`);
  } else if (command === 'backup') {
    const file = args[0] || `org-backup-${new Date().toISOString().slice(0, 10)}.db`;
    await store.backupTo(file);
    console.log(`Backed up to ${file}. Copy it somewhere else; restoring is pointing ORG_DB at it.`);
  } else if (command === 'reset-password') {
    const user = await store.userByEmail(args[0] ?? '');
    if (!user) throw new Error('No account with that e-mail.');
    const password = makePassword();
    await store.setPassword(user.id, await hashPassword(password));
    console.log(`New password for ${user.email} (shown once): ${password}`);
  } else {
    throw new Error(`unknown command: ${command}`);
  }
  server.close();
  await store.close();
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
