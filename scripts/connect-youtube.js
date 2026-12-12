'use strict';

// Signs one extra channel workspace in to YouTube:
//   npm run connect:youtube -- <workspace-id>
// It reuses the Google OAuth client from the main setup, and each workspace keeps its own tokens.

const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { google } = require('googleapis');
const { CredentialManager, YOUTUBE_SCOPES } = require('../utils/credential-manager');

const CONFIG = path.join(__dirname, '..', 'config');
const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;

async function readJSON(file) {
  return fs.readFile(file, 'utf8').then(JSON.parse).catch(() => ({}));
}

function workspaceFiles(id) {
  const directory = path.join(CONFIG, 'workspaces', id);
  return {
    credentialsPath: path.join(directory, 'credentials.json'),
    tokensPath: path.join(directory, 'tokens.json')
  };
}

function openBrowser(url) {
  const [command, ...args] = process.platform === 'win32' ? ['rundll32', 'url.dll,FileProtocolHandler']
    : process.platform === 'darwin' ? ['open'] : ['xdg-open'];
  // The URL is printed too, so a failure to open it is not a problem.
  spawn(command, [...args, url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

// Waits on this computer only for Google to send the browser back with a code.
async function signIn(client) {
  const state = crypto.randomBytes(16).toString('hex');
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const redirectUri = `http://127.0.0.1:${server.address().port}`;
  const oauth = new google.auth.OAuth2(client.client_id, client.client_secret, redirectUri);
  const url = oauth.generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: YOUTUBE_SCOPES, state });

  let timer;
  const code = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('No sign-in within 5 minutes')), SIGN_IN_TIMEOUT_MS);
    server.on('request', (request, response) => {
      const query = new URL(request.url, redirectUri).searchParams;
      if (query.get('state') !== state) {
        response.writeHead(400).end('Not the sign-in that was started here.');
        return;
      }
      response.end('Done. You can close this tab and go back to the terminal.');
      if (query.get('code')) resolve(query.get('code'));
      else reject(new Error(`Google refused the sign-in: ${query.get('error')}`));
    });
  });

  console.log(`\nSign in here, and pick the YouTube channel for this workspace:\n\n${url}\n`);
  openBrowser(url);
  try {
    const { tokens } = await oauth.getToken(await code);
    oauth.setCredentials(tokens);
    return { oauth, tokens };
  } finally {
    clearTimeout(timer);
    server.closeAllConnections();
    server.close();
  }
}

async function channelOf(oauth) {
  const result = await google.youtube({ version: 'v3', auth: oauth }).channels.list({ part: ['snippet'], mine: true });
  const channel = result.data.items?.[0];
  if (!channel) throw new Error('That Google account has no YouTube channel. Sign in again and pick one.');
  return { id: channel.id, title: channel.snippet.title };
}

// Stops two workspaces from publishing to the same channel by mistake.
async function otherWorkspaceUsing(channelId, id, client) {
  const others = await fs.readdir(path.join(CONFIG, 'workspaces')).catch(() => []);
  for (const other of ['default', ...others]) {
    if (other === id) continue;
    const file = other === 'default' ? path.join(CONFIG, 'tokens.json') : workspaceFiles(other).tokensPath;
    const tokens = (await readJSON(file)).youtube;
    if (!tokens) continue;
    const oauth = new google.auth.OAuth2(client.client_id, client.client_secret);
    oauth.setCredentials(tokens);
    // An expired sign-in elsewhere cannot publish, so it cannot clash.
    const channel = await channelOf(oauth).catch(() => null);
    if (channel?.id === channelId) return other;
  }
  return null;
}

async function main() {
  const id = process.argv[2];
  if (!id || !/^[a-z0-9][a-z0-9_-]*$/i.test(id) || id === 'default') {
    throw new Error('Usage: npm run connect:youtube -- <workspace-id>   (the main channel uses npm run walkthrough)');
  }
  const files = workspaceFiles(id);
  await fs.access(path.dirname(files.credentialsPath)).catch(() => {
    throw new Error(`There is no channel workspace "${id}". Create it on the Channels page first.`);
  });

  const client = (await readJSON(path.join(CONFIG, 'credentials.json'))).youtube;
  if (!client) throw new Error('Run npm run walkthrough first to add the Google client ID and secret.');

  const { oauth, tokens } = await signIn(client);
  const channel = await channelOf(oauth);
  const clash = await otherWorkspaceUsing(channel.id, id, client);
  if (clash) {
    throw new Error(`"${channel.title}" is already connected to the "${clash}" workspace. Nothing was saved. Run this again and pick the other channel.`);
  }

  const manager = new CredentialManager({ workspaceId: id, ...files });
  await manager.loadCredentials();
  await manager.loadTokens();
  manager.credentials.youtube = client;
  manager.tokens.youtube = tokens;
  await manager.saveCredentials();
  await manager.saveTokens();
  console.log(`\nConnected "${channel.title}" to the "${id}" workspace. Restart the app to use it.`);
}

main().catch(error => {
  console.error(`\n${error.message}`);
  process.exitCode = 1;
});
