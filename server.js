import http from 'node:http';
import { spawn } from 'node:child_process';
import { closeSync, createReadStream, existsSync, openSync, readFileSync, readSync, writeFileSync, mkdirSync, statSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as pty from 'node-pty';
import { WebSocket, WebSocketServer } from 'ws';

const root = dirname(fileURLToPath(import.meta.url));
const publicDir = join(root, 'public');
const dataDir = join(root, '.data');
const configPath = join(dataDir, 'repos.json');
const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || '127.0.0.1';
const terminalSessions = new Map();
const terminalBufferLimit = 2 * 1024 * 1024;
const remoteFetchIntervalMs = Math.max(10000, Number(process.env.GIT_FETCH_INTERVAL_MS) || 60000);
const remoteFetches = new Map();
const remoteFetchTimes = new Map();
mkdirSync(dataDir, { recursive: true });

const json = (res, status, value) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
};

const readBody = async (req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
};

const loadRepos = () => {
  try { return JSON.parse(readFileSync(configPath, 'utf8')); }
  catch { return []; }
};

const saveRepos = (repos) => writeFileSync(configPath, JSON.stringify(repos, null, 2));

const imageMimeTypes = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.bmp', 'image/bmp'],
  ['.ico', 'image/x-icon'],
  ['.svg', 'image/svg+xml']
]);

const discoverRepos = (base = '/repos', maxDepth = 4) => {
  const found = [];
  const ignored = new Set(['node_modules', '.cache', '.venv', 'venv', 'dist', 'build', 'Library', '.Trash']);
  const walk = (dir, depth) => {
    if (depth > maxDepth || found.length >= 200) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (entries.some((entry) => entry.name === '.git')) {
      found.push(dir);
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || ignored.has(entry.name) || entry.name.startsWith('.')) continue;
      walk(join(dir, entry.name), depth + 1);
    }
  };
  walk(base, 0);
  return found.sort().map((path) => ({ name: path.split('/').pop(), path }));
};

const runGit = (cwd, args, timeout = 15000, allowedCodes = [0], preserveLeadingWhitespace = false, extraEnv = {}) => new Promise((resolvePromise, reject) => {
  const child = spawn('git', args, { cwd, shell: false, env: { ...process.env, ...extraEnv, LC_ALL: 'C' } });
  let stdout = '';
  let stderr = '';
  const timer = setTimeout(() => {
    child.kill('SIGTERM');
    reject(new Error(`Git command timed out: git ${args[0]}`));
  }, timeout);
  child.stdout.on('data', (value) => { stdout += value; });
  child.stderr.on('data', (value) => { stderr += value; });
  child.on('error', reject);
  child.on('close', (code) => {
    clearTimeout(timer);
    if (allowedCodes.includes(code)) resolvePromise(preserveLeadingWhitespace ? stdout.trimEnd() : stdout.trim());
    else reject(new Error((stderr || stdout || `git exited with ${code}`).trim()));
  });
});

const refreshRemoteRefs = async (repo, force = false) => {
  const active = remoteFetches.get(repo.id);
  if (active) return active;
  const lastFetch = remoteFetchTimes.get(repo.id) || 0;
  if (!force && Date.now() - lastFetch < remoteFetchIntervalMs) return;
  const fetch = runGit(repo.path, ['fetch', '--prune', '--quiet'], 60000, [0], false, { GIT_TERMINAL_PROMPT:'0' })
    .finally(() => {
      remoteFetchTimes.set(repo.id, Date.now());
      remoteFetches.delete(repo.id);
    });
  remoteFetches.set(repo.id, fetch);
  return fetch;
};

const getLocalBranchSyncTarget = async (repo, ref) => {
  if (typeof ref !== 'string' || !ref.startsWith('refs/heads/')) throw new Error('Only local branches can be synchronized');
  await runGit(repo.path, ['show-ref', '--verify', ref]);
  const localName = ref.slice('refs/heads/'.length);
  const format = '%(upstream)%1f%(upstream:remotename)%1f%(upstream:remoteref)';
  const raw = await runGit(repo.path, ['for-each-ref', `--format=${format}`, ref]);
  const [upstreamRef, remoteName, remoteRef] = raw.split('\x1f');
  if (!upstreamRef || !remoteName || !remoteRef) throw new Error(`Branch '${localName}' has no upstream`);
  return { localName, upstreamRef, remoteName, remoteRef };
};

const runRipgrep = (cwd, args, timeout = 30000) => new Promise((resolvePromise, reject) => {
  const child = spawn('rg', args, { cwd, shell:false, env:{ ...process.env, LC_ALL:'C.UTF-8' } });
  let stdout = '';
  let stderr = '';
  const timer = setTimeout(() => {
    child.kill('SIGTERM');
    reject(new Error('Project search timed out'));
  }, timeout);
  child.stdout.on('data', (value) => {
    stdout += value;
    if (stdout.length > 4000000) child.kill('SIGTERM');
  });
  child.stderr.on('data', (value) => { stderr += value; });
  child.on('error', reject);
  child.on('close', (code) => {
    clearTimeout(timer);
    if ([0, 1].includes(code)) resolvePromise(stdout.trimEnd());
    else reject(new Error((stderr || `rg exited with ${code}`).trim()));
  });
});

const validateRelativeGitPath = (path) => {
  if (!path || typeof path !== 'string' || path.includes('\0') || isAbsolute(path) || normalize(path).startsWith('..')) throw new Error('Invalid file path');
  return path;
};

const limitPatch = (patch) => {
  const max = 400000;
  return { patch:patch.slice(0, max), truncated:patch.length > max };
};

const validateRepoPath = async (input) => {
  if (!input || typeof input !== 'string') throw new Error('Repository path is required');
  const path = normalize(resolve(input));
  if (!isAbsolute(path) || !existsSync(path) || !statSync(path).isDirectory()) throw new Error('Directory does not exist');
  const inside = await runGit(path, ['rev-parse', '--is-inside-work-tree']);
  if (inside !== 'true') throw new Error('Directory is not a Git repository');
  return path;
};

const resolveRepoEntry = (repo, inputPath = '') => {
  if (typeof inputPath !== 'string' || inputPath.includes('\0') || isAbsolute(inputPath)) throw new Error('Invalid project path');
  if (inputPath.replaceAll('\\', '/').split('/').includes('.git')) throw new Error('Git metadata is not available in the project browser');
  const rootPath = realpathSync(repo.path);
  const requestedPath = resolve(repo.path, inputPath || '.');
  if (!existsSync(requestedPath)) throw new Error('Project entry does not exist');
  const realPath = realpathSync(requestedPath);
  if (realPath !== rootPath && !realPath.startsWith(`${rootPath}${sep}`)) throw new Error('Project entry is outside the repository');
  const normalizedPath = normalize(inputPath || '.').replaceAll('\\', '/');
  const relativePath = normalizedPath === '.' ? '' : normalizedPath.replace(/^\.\//, '');
  return { realPath, relativePath };
};

const listProjectDirectory = (repo, inputPath) => {
  const { realPath, relativePath } = resolveRepoEntry(repo, inputPath);
  if (!statSync(realPath).isDirectory()) throw new Error('Project path is not a directory');
  const entries = readdirSync(realPath, { withFileTypes:true })
    .filter((entry) => entry.name !== '.git')
    .map((entry) => ({
      name:entry.name,
      path:relativePath ? `${relativePath}/${entry.name}` : entry.name,
      type:entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'symlink'
    }))
    .sort((a, b) => (a.type === 'directory' ? 0 : 1) - (b.type === 'directory' ? 0 : 1) || a.name.localeCompare(b.name));
  return { path:relativePath, entries };
};

const readProjectFile = (repo, inputPath) => {
  if (!inputPath) throw new Error('Project file path is required');
  const { realPath, relativePath } = resolveRepoEntry(repo, inputPath);
  const stat = statSync(realPath);
  if (!stat.isFile()) throw new Error('Project path is not a file');
  const imageMime = imageMimeTypes.get(extname(realPath).toLowerCase());
  if (imageMime) return { path:relativePath, size:stat.size, image:true, mime:imageMime, binary:true, truncated:false, content:'' };
  const maxBytes = 500000;
  const previewBytes = Math.min(stat.size, maxBytes + 1);
  const buffer = Buffer.alloc(previewBytes);
  const descriptor = openSync(realPath, 'r');
  let bytesRead;
  try { bytesRead = readSync(descriptor, buffer, 0, previewBytes, 0); }
  finally { closeSync(descriptor); }
  const preview = buffer.subarray(0, bytesRead);
  if (preview.subarray(0, Math.min(preview.length, 8192)).includes(0)) {
    return { path:relativePath, size:stat.size, binary:true, truncated:false, content:'' };
  }
  return {
    path:relativePath,
    size:stat.size,
    binary:false,
    truncated:stat.size > maxBytes,
    content:preview.subarray(0, maxBytes).toString('utf8')
  };
};

const serveProjectImage = (res, repo, inputPath) => {
  if (!inputPath) throw new Error('Project image path is required');
  const { realPath } = resolveRepoEntry(repo, inputPath);
  const stat = statSync(realPath);
  if (!stat.isFile()) throw new Error('Project path is not a file');
  const imageMime = imageMimeTypes.get(extname(realPath).toLowerCase());
  if (!imageMime) throw new Error('Project file is not a supported image');
  res.writeHead(200, {
    'content-type': imageMime,
    'content-length': stat.size,
    'cache-control': 'no-cache',
    'content-security-policy': "default-src 'none'; sandbox",
    'x-content-type-options': 'nosniff'
  });
  createReadStream(realPath).pipe(res);
  return true;
};

const searchProjectFiles = async (repo, inputQuery, inputMode) => {
  const query = inputQuery?.trim();
  if (!query || query.length < 2 || query.length > 100) throw new Error('Search query must contain 2–100 characters');
  const mode = ['all', 'filename', 'content'].includes(inputMode) ? inputMode : 'all';
  const searchFilenames = async () => {
    const raw = await runRipgrep(repo.path, ['--files', '--hidden', '--glob', '!.git/**']);
    const lowered = query.toLocaleLowerCase();
    return raw.split('\n').filter(Boolean)
      .filter((path) => path.toLocaleLowerCase().includes(lowered))
      .slice(0, 120)
      .map((path) => ({ type:'filename', path }));
  };
  const searchContent = async () => {
    const raw = await runRipgrep(repo.path, ['--json', '--hidden', '--glob', '!.git/**', '--fixed-strings', '--max-count', '20', '--max-filesize', '2M', '--', query, '.']);
    const results = [];
    for (const line of raw.split('\n')) {
      if (!line) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.type !== 'match') continue;
      const path = event.data.path?.text?.replace(/^\.\//, '');
      const preview = event.data.lines?.text?.replace(/[\r\n]+$/, '') || '';
      if (!path) continue;
      results.push({
        type:'content',
        path,
        line:event.data.line_number,
        column:(event.data.submatches?.[0]?.start || 0) + 1,
        preview:preview.slice(0, 500)
      });
      if (results.length >= 180) break;
    }
    return results;
  };
  const [filenameResults, contentResults] = await Promise.all([
    mode === 'content' ? Promise.resolve([]) : searchFilenames(),
    mode === 'filename' ? Promise.resolve([]) : searchContent()
  ]);
  return [...filenameResults, ...contentResults].slice(0, 200);
};

const parseStatus = (raw) => raw.split('\n').filter(Boolean).map((line) => ({
  index: line[0],
  worktree: line[1],
  path: line.slice(3).replace(/^.* -> /, '')
}));

const logFormat = '%H%x1f%h%x1f%P%x1f%an%x1f%ad%x1f%s%x1f%D';
const parseCommitLog = (raw) => raw.split('\n').filter(Boolean).map((line) => {
  const [fullHash, hash, parents, author, date, subject, decorations = ''] = line.split('\x1f');
  const refs = decorations.split(', ').filter(Boolean).map((value) => {
    const ref = value.replace(/^HEAD -> /, '');
    if (ref === 'HEAD') return { type:'head', name:'HEAD' };
    if (ref.startsWith('refs/heads/')) return { type:'local', name:ref.slice('refs/heads/'.length) };
    if (ref.startsWith('refs/remotes/')) return { type:'remote', name:ref.slice('refs/remotes/'.length) };
    if (ref.startsWith('tag: refs/tags/')) return { type:'tag', name:ref.slice('tag: refs/tags/'.length) };
    return { type:'other', name:ref.replace(/^refs\//, '') };
  });
  return { fullHash, hash, parents:parents ? parents.split(' ') : [], author, date, subject, refs };
});

const getRepo = async (repo, commitLimit = 80) => {
  const [branch, statusRaw, logRaw, remote] = await Promise.all([
    runGit(repo.path, ['branch', '--show-current']),
    runGit(repo.path, ['status', '--porcelain=v1', '-uall'], 15000, [0], true),
    runGit(repo.path, ['log', '--all', '--topo-order', `-${commitLimit}`, '--decorate=full', '--date=iso-strict', `--pretty=format:${logFormat}`]),
    runGit(repo.path, ['remote', 'get-url', 'origin']).catch(() => '')
  ]);
  let ahead = 0;
  let behind = 0;
  try {
    const counts = await runGit(repo.path, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']);
    [ahead, behind] = counts.split(/\s+/).map(Number);
  } catch {}
  const allChanges = parseStatus(statusRaw);
  return {
    ...repo,
    branch: branch || '(detached)',
    remote,
    ahead,
    behind,
    changeCount: allChanges.length,
    changesTruncated: allChanges.length > 200,
    changes: allChanges.slice(0, 200),
    commits: parseCommitLog(logRaw)
  };
};

const searchCommits = async (repo, inputQuery, inputMode) => {
  const query = inputQuery?.trim();
  const mode = ['all', 'message', 'code', 'hash'].includes(inputMode) ? inputMode : 'all';
  if (!query || query.length < 2) throw new Error('Search query must contain at least 2 characters');
  if (query.length > 200 || query.includes('\0') || query.includes('\n')) throw new Error('Invalid search query');
  const hashLike = /^[0-9a-f]{4,40}$/i.test(query);
  if (mode === 'hash' && !hashLike) throw new Error('Git Hash must contain 4–40 hexadecimal characters');
  const base = ['log', '--all', '--topo-order', '-100', '--decorate=full', '--date=iso-strict', `--pretty=format:${logFormat}`];
  const searchMessage = async () => parseCommitLog(await runGit(repo.path, [...base, '--regexp-ignore-case', '--fixed-strings', `--grep=${query}`], 30000));
  const searchCode = async () => parseCommitLog(await runGit(repo.path, [...base, `-S${query}`], 30000));
  const searchHash = async () => {
    if (!hashLike) return [];
    const fullHash = await runGit(repo.path, ['rev-parse', '--verify', `${query}^{commit}`]).catch(() => '');
    if (!fullHash) return [];
    const raw = await runGit(repo.path, ['show', '-s', '--decorate=full', '--date=iso-strict', `--pretty=format:${logFormat}`, fullHash]);
    return parseCommitLog(raw);
  };
  const [messageResults, codeResults, hashResults] = await Promise.all([
    ['code', 'hash'].includes(mode) ? Promise.resolve([]) : searchMessage(),
    ['message', 'hash'].includes(mode) || (mode === 'all' && hashLike) ? Promise.resolve([]) : searchCode(),
    ['message', 'code'].includes(mode) ? Promise.resolve([]) : searchHash()
  ]);
  const found = new Map();
  for (const [type, results] of [['hash', hashResults], ['message', messageResults], ['code', codeResults]]) {
    for (const commit of results) {
      const existing = found.get(commit.fullHash);
      if (existing) existing.matches.push(type);
      else found.set(commit.fullHash, { ...commit, matches:[type] });
    }
  }
  return [...found.values()].sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
};

const getBranches = async (repo) => {
  const format = '%(refname)%1f%(refname:short)%1f%(upstream:short)%1f%(objectname:short)%1f%(committerdate:iso-strict)%1f%(subject)';
  const [current, raw] = await Promise.all([
    runGit(repo.path, ['branch', '--show-current']),
    runGit(repo.path, ['for-each-ref', '--sort=-committerdate', `--format=${format}`, 'refs/heads', 'refs/remotes'])
  ]);
  const branches = raw.split('\n').filter(Boolean).map((line) => {
    const [ref, name, upstream, hash, date, subject] = line.split('\x1f');
    const type = ref.startsWith('refs/remotes/') ? 'remote' : 'local';
    const remoteName = type === 'remote' ? ref.slice('refs/remotes/'.length).split('/')[0] : '';
    return { ref, name, upstream, hash, date, subject, type, remoteName, current: type === 'local' && name === current };
  }).filter((branch) => !(branch.type === 'remote' && branch.ref.endsWith('/HEAD')));
  await Promise.all(branches.map(async (branch) => {
    branch.ahead = 0;
    branch.behind = 0;
    if (branch.type !== 'local' || !branch.upstream) return;
    try {
      const counts = await runGit(repo.path, ['rev-list', '--left-right', '--count', `${branch.name}...${branch.upstream}`]);
      [branch.ahead, branch.behind] = counts.split(/\s+/).map(Number);
    } catch {}
  }));
  return {
    current: current || '(detached)',
    local: branches.filter((branch) => branch.type === 'local'),
    remote: branches.filter((branch) => branch.type === 'remote')
  };
};

const getCommitDetails = async (repo, hash) => {
  if (!/^[0-9a-f]{4,40}$/i.test(hash)) throw new Error('Invalid commit hash');
  await runGit(repo.path, ['cat-file', '-e', `${hash}^{commit}`]);
  const metaRaw = await runGit(repo.path, ['show', '-s', '--date=iso-strict', '--format=%H%x1f%P%x1f%an%x1f%ad%x1f%s', hash]);
  const [fullHash, parents, author, date, subject] = metaRaw.split('\x1f');
  const parentList = parents ? parents.split(' ') : [];
  const diffArgs = parentList.length
    ? ['diff', '--name-status', '-M', parentList[0], fullHash]
    : ['diff-tree', '--root', '--no-commit-id', '--name-status', '-r', '-M', fullHash];
  const statArgs = parentList.length
    ? ['diff', '--shortstat', parentList[0], fullHash]
    : ['show', '--format=', '--shortstat', fullHash];
  const branchFormat = '%(refname)%1f%(refname:short)';
  const [filesRaw, stat, branchRaw, currentBranch] = await Promise.all([
    runGit(repo.path, diffArgs),
    runGit(repo.path, statArgs),
    runGit(repo.path, ['for-each-ref', '--contains', fullHash, '--sort=refname', `--format=${branchFormat}`, 'refs/heads', 'refs/remotes']),
    runGit(repo.path, ['branch', '--show-current'])
  ]);
  const files = filesRaw.split('\n').filter(Boolean).map((line) => {
    const [rawStatus, firstPath, secondPath] = line.split('\t');
    const status = rawStatus[0];
    return {
      status,
      score: rawStatus.slice(1),
      path: secondPath || firstPath,
      previousPath: secondPath ? firstPath : ''
    };
  });
  const containingBranches = branchRaw.split('\n').filter(Boolean).map((line) => {
    const [ref, name] = line.split('\x1f');
    const type = ref.startsWith('refs/remotes/') ? 'remote' : 'local';
    return { ref, name, type, current:type === 'local' && name === currentBranch };
  }).filter((branch) => !(branch.type === 'remote' && branch.ref.endsWith('/HEAD')));
  return { hash:fullHash, shortHash:fullHash.slice(0, 7), parents:parentList, author, date, subject, stat, files, containingBranches };
};

const getWorktreeDiff = async (repo, inputPath) => {
  const path = validateRelativeGitPath(inputPath);
  const statusRaw = await runGit(repo.path, ['status', '--porcelain=v1', '-uall'], 15000, [0], true);
  const change = parseStatus(statusRaw).find((item) => item.path === path);
  if (!change) throw new Error('File is not changed in the working tree');
  let patch;
  if (change.index === '?' && change.worktree === '?') {
    patch = await runGit(repo.path, ['diff', '--no-index', '--', '/dev/null', path], 30000, [0, 1]);
  } else {
    patch = await runGit(repo.path, ['diff', '--no-ext-diff', '--unified=3', 'HEAD', '--', path], 30000).catch(async () => {
      const [staged, unstaged] = await Promise.all([
        runGit(repo.path, ['diff', '--cached', '--no-ext-diff', '--unified=3', '--', path]),
        runGit(repo.path, ['diff', '--no-ext-diff', '--unified=3', '--', path])
      ]);
      return [staged, unstaged].filter(Boolean).join('\n');
    });
  }
  return { path, ...limitPatch(patch) };
};

const getCommitFileDiff = async (repo, hash, inputPath) => {
  const path = validateRelativeGitPath(inputPath);
  const details = await getCommitDetails(repo, hash);
  if (!details.files.some((file) => file.path === path)) throw new Error('File is not part of this commit');
  const args = details.parents.length
    ? ['diff', '--no-ext-diff', '--unified=3', details.parents[0], details.hash, '--', path]
    : ['show', '--format=', '--no-ext-diff', '--unified=3', details.hash, '--', path];
  const patch = await runGit(repo.path, args, 30000);
  return { path, ...limitPatch(patch) };
};

const findRepo = (id) => {
  const repo = loadRepos().find((item) => item.id === id);
  if (!repo) throw new Error('Repository not found');
  return repo;
};

const sendTerminalMessage = (socket, message) => {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
};

const appendTerminalOutput = (session, data) => {
  const text = String(data);
  session.output.push(text);
  session.outputBytes += Buffer.byteLength(text);
  while (session.outputBytes > terminalBufferLimit && session.output.length > 1) {
    session.outputBytes -= Buffer.byteLength(session.output.shift());
  }
};

const closeTerminalSession = (repoId) => {
  const session = terminalSessions.get(repoId);
  if (!session) return;
  terminalSessions.delete(repoId);
  for (const socket of session.clients) {
    sendTerminalMessage(socket, { type:'exit', exitCode:null, signal:'SIGTERM' });
    socket.close(1001, 'Terminal session closed');
  }
  try { session.process.kill(); } catch {}
};

const createTerminalSession = (repo) => {
  const shell = existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
  const shellArgs = shell.endsWith('/bash') ? ['--noprofile', '--norc'] : [];
  const env = Object.fromEntries(Object.entries(process.env).filter(([, value]) => typeof value === 'string'));
  Object.assign(env, {
    TERM:'xterm-256color',
    COLORTERM:'truecolor',
    LANG:env.LANG || 'C.UTF-8',
    LC_ALL:env.LC_ALL || 'C.UTF-8',
    PS1:'\\u@\\h:\\w\\$ '
  });
  const terminalProcess = pty.spawn(shell, shellArgs, {
    name:'xterm-256color',
    cols:120,
    rows:30,
    cwd:repo.path,
    env
  });
  const session = {
    repoId:repo.id,
    process:terminalProcess,
    clients:new Set(),
    output:[],
    outputBytes:0,
    cols:120,
    rows:30,
    lastActive:Date.now()
  };
  terminalSessions.set(repo.id, session);
  terminalProcess.onData((data) => {
    session.lastActive = Date.now();
    appendTerminalOutput(session, data);
    for (const socket of session.clients) sendTerminalMessage(socket, { type:'data', data });
  });
  terminalProcess.onExit(({ exitCode, signal }) => {
    if (terminalSessions.get(repo.id) === session) terminalSessions.delete(repo.id);
    for (const socket of session.clients) sendTerminalMessage(socket, { type:'exit', exitCode, signal });
  });
  return session;
};

const attachTerminalSocket = (socket, repo) => {
  const session = terminalSessions.get(repo.id) || createTerminalSession(repo);
  session.clients.add(socket);
  session.lastActive = Date.now();
  sendTerminalMessage(socket, {
    type:'snapshot',
    data:session.output.join(''),
    cols:session.cols,
    rows:session.rows,
    pid:session.process.pid
  });
  socket.on('message', (raw) => {
    session.lastActive = Date.now();
    let message;
    try { message = JSON.parse(raw.toString()); } catch { return; }
    if (message.type === 'input' && typeof message.data === 'string' && message.data.length <= 65536) {
      session.process.write(message.data);
    } else if (message.type === 'resize') {
      const cols = Math.min(400, Math.max(20, Number(message.cols) || 120));
      const rows = Math.min(200, Math.max(5, Number(message.rows) || 30));
      session.cols = cols;
      session.rows = rows;
      try { session.process.resize(cols, rows); } catch {}
    }
  });
  socket.on('close', () => {
    session.clients.delete(socket);
    session.lastActive = Date.now();
  });
};

setInterval(() => {
  const expiresBefore = Date.now() - 4 * 60 * 60 * 1000;
  for (const [repoId, session] of terminalSessions) {
    if (!session.clients.size && session.lastActive < expiresBefore) closeTerminalSession(repoId);
  }
}, 60000).unref();

const handleApi = async (req, res, url) => {
  if (req.method === 'GET' && url.pathname === '/api/health') {
    return json(res, 200, { ok: true });
  }

  if (req.method === 'GET' && url.pathname === '/api/discover') {
    const monitored = new Set(loadRepos().map((repo) => repo.path));
    return json(res, 200, discoverRepos().map((repo) => ({ ...repo, monitored: monitored.has(repo.path) })));
  }

  if (req.method === 'GET' && url.pathname === '/api/repos') {
    const requestedLimit = Number(url.searchParams.get('commitLimit') || 80);
    const commitLimit = Number.isInteger(requestedLimit) ? Math.min(500, Math.max(10, requestedLimit)) : 80;
    const fetchMode = url.searchParams.get('fetch');
    const repos = loadRepos();
    const values = await Promise.all(repos.map(async (repo) => {
      try {
        if (fetchMode === 'force' || fetchMode === 'auto') {
          await refreshRemoteRefs(repo, fetchMode === 'force').catch(() => {});
        }
        return await getRepo(repo, commitLimit);
      }
      catch (error) { return { ...repo, error: error.message }; }
    }));
    return json(res, 200, values);
  }

  if (req.method === 'POST' && url.pathname === '/api/repos') {
    const body = await readBody(req);
    const path = await validateRepoPath(body.path);
    const repos = loadRepos();
    if (repos.some((repo) => repo.path === path)) throw new Error('Repository is already monitored');
    const repo = { id: crypto.randomUUID(), name: body.name?.trim() || path.split('/').pop(), path };
    repos.push(repo);
    saveRepos(repos);
    return json(res, 201, await getRepo(repo));
  }

  const projectFilesMatch = url.pathname.match(/^\/api\/repos\/([^/]+)\/files$/);
  if (req.method === 'GET' && projectFilesMatch) {
    return json(res, 200, listProjectDirectory(findRepo(projectFilesMatch[1]), url.searchParams.get('path') || ''));
  }

  const projectSearchMatch = url.pathname.match(/^\/api\/repos\/([^/]+)\/files\/search$/);
  if (req.method === 'GET' && projectSearchMatch) {
    return json(res, 200, await searchProjectFiles(findRepo(projectSearchMatch[1]), url.searchParams.get('q'), url.searchParams.get('mode')));
  }

  const projectImageMatch = url.pathname.match(/^\/api\/repos\/([^/]+)\/file\/raw$/);
  if (req.method === 'GET' && projectImageMatch) {
    return serveProjectImage(res, findRepo(projectImageMatch[1]), url.searchParams.get('path'));
  }

  const projectFileMatch = url.pathname.match(/^\/api\/repos\/([^/]+)\/file$/);
  if (req.method === 'GET' && projectFileMatch) {
    return json(res, 200, readProjectFile(findRepo(projectFileMatch[1]), url.searchParams.get('path')));
  }

  const commitDiffMatch = url.pathname.match(/^\/api\/repos\/([^/]+)\/commits\/([0-9a-f]+)\/diff$/i);
  if (req.method === 'GET' && commitDiffMatch) {
    return json(res, 200, await getCommitFileDiff(findRepo(commitDiffMatch[1]), commitDiffMatch[2], url.searchParams.get('path')));
  }

  const worktreeDiffMatch = url.pathname.match(/^\/api\/repos\/([^/]+)\/diff\/worktree$/);
  if (req.method === 'GET' && worktreeDiffMatch) {
    return json(res, 200, await getWorktreeDiff(findRepo(worktreeDiffMatch[1]), url.searchParams.get('path')));
  }

  const commitSearchMatch = url.pathname.match(/^\/api\/repos\/([^/]+)\/commits\/search$/);
  if (req.method === 'GET' && commitSearchMatch) {
    return json(res, 200, await searchCommits(findRepo(commitSearchMatch[1]), url.searchParams.get('q'), url.searchParams.get('mode')));
  }

  const commitMatch = url.pathname.match(/^\/api\/repos\/([^/]+)\/commits\/([0-9a-f]+)$/i);
  if (req.method === 'GET' && commitMatch) {
    return json(res, 200, await getCommitDetails(findRepo(commitMatch[1]), commitMatch[2]));
  }

  const match = url.pathname.match(/^\/api\/repos\/([^/]+)(?:\/(.+))?$/);
  if (!match) return false;
  const [, id, action] = match;

  if (req.method === 'GET' && action === 'branches') {
    return json(res, 200, await getBranches(findRepo(id)));
  }

  if (req.method === 'DELETE' && !action) {
    closeTerminalSession(id);
    remoteFetches.delete(id);
    remoteFetchTimes.delete(id);
    const repos = loadRepos();
    saveRepos(repos.filter((repo) => repo.id !== id));
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && action) {
    const repo = findRepo(id);
    const body = await readBody(req);
    if (action === 'fetch') await refreshRemoteRefs(repo, true);
    else if (action === 'pull') {
      const target = await getLocalBranchSyncTarget(repo, body.ref);
      await refreshRemoteRefs(repo, true);
      const current = await runGit(repo.path, ['branch', '--show-current']);
      if (current === target.localName) {
        await runGit(repo.path, ['merge', '--ff-only', target.upstreamRef], 60000);
      } else {
        const canFastForward = await runGit(repo.path, ['merge-base', '--is-ancestor', body.ref, target.upstreamRef]).then(() => true).catch(() => false);
        if (!canFastForward) throw new Error(`Branch '${target.localName}' cannot be fast-forwarded to '${target.upstreamRef}'`);
        await runGit(repo.path, ['branch', '-f', '--', target.localName, target.upstreamRef], 60000);
      }
    }
    else if (action === 'push') {
      const target = await getLocalBranchSyncTarget(repo, body.ref);
      await runGit(repo.path, ['push', target.remoteName, `${body.ref}:${target.remoteRef}`], 60000, [0], false, { GIT_TERMINAL_PROMPT:'0' });
      await refreshRemoteRefs(repo, true).catch(() => {});
    }
    else if (action === 'stage-all') await runGit(repo.path, ['add', '--all']);
    else if (action === 'unstage-all') await runGit(repo.path, ['reset']);
    else if (action === 'switch-branch') {
      const ref = body.ref;
      if (typeof ref !== 'string' || !ref.startsWith('refs/')) throw new Error('Invalid branch reference');
      await runGit(repo.path, ['show-ref', '--verify', ref]);
      if (ref.startsWith('refs/heads/')) {
        const localName = ref.slice('refs/heads/'.length);
        await runGit(repo.path, ['switch', '--', localName], 60000);
      } else if (ref.startsWith('refs/remotes/')) {
        const remoteBranch = ref.slice('refs/remotes/'.length);
        const localName = remoteBranch.split('/').slice(1).join('/');
        if (!localName || localName === 'HEAD') throw new Error('Invalid remote branch');
        const localExists = await runGit(repo.path, ['show-ref', '--verify', `refs/heads/${localName}`]).then(() => true).catch(() => false);
        if (localExists) await runGit(repo.path, ['switch', '--', localName], 60000);
        else await runGit(repo.path, ['switch', '--track', '-c', localName, remoteBranch], 60000);
      } else throw new Error('Only local and remote branches can be switched');
    }
    else if (action === 'delete-branch') {
      const ref = body.ref;
      if (typeof ref !== 'string' || !ref.startsWith('refs/')) throw new Error('Invalid branch reference');
      await runGit(repo.path, ['show-ref', '--verify', ref]);
      if (ref.startsWith('refs/heads/')) {
        const localName = ref.slice('refs/heads/'.length);
        const current = await runGit(repo.path, ['branch', '--show-current']);
        if (localName === current) throw new Error('Cannot delete the current branch');
        await runGit(repo.path, ['branch', body.force === true ? '-D' : '-d', '--', localName], 60000);
      } else if (ref.startsWith('refs/remotes/')) {
        const remoteBranch = ref.slice('refs/remotes/'.length);
        const [remoteName, ...branchParts] = remoteBranch.split('/');
        const branchName = branchParts.join('/');
        if (!remoteName || !branchName || branchName === 'HEAD') throw new Error('Invalid remote branch');
        await runGit(repo.path, ['push', remoteName, '--delete', branchName], 60000);
      } else throw new Error('Only local and remote branches can be deleted');
    }
    else if (action === 'commit') {
      const message = body.message?.trim();
      if (!message) throw new Error('Commit message is required');
      await runGit(repo.path, ['commit', '-m', message], 60000);
    } else return false;
    return json(res, 200, await getRepo(repo));
  }
  return false;
};

const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml' };
const vendorFiles = new Map([
  ['/vendor/xterm.mjs', join(root, 'node_modules/@xterm/xterm/lib/xterm.mjs')],
  ['/vendor/addon-fit.mjs', join(root, 'node_modules/@xterm/addon-fit/lib/addon-fit.mjs')],
  ['/vendor/xterm.css', join(root, 'node_modules/@xterm/xterm/css/xterm.css')]
]);
const serveStatic = (res, pathname) => {
  const vendorFile = vendorFiles.get(pathname);
  if (vendorFile) {
    res.writeHead(200, {
      'content-type': mime[extname(vendorFile)] || 'application/octet-stream',
      'cache-control': 'public, max-age=86400',
      'x-content-type-options': 'nosniff'
    });
    res.end(readFileSync(vendorFile));
    return true;
  }
  const requested = pathname === '/' ? '/index.html' : pathname;
  const file = resolve(publicDir, `.${requested}`);
  if (!file.startsWith(publicDir) || !existsSync(file) || !statSync(file).isFile()) return false;
  res.writeHead(200, {
    'content-type': mime[extname(file)] || 'application/octet-stream',
    'cache-control': 'no-cache'
  });
  res.end(readFileSync(file));
  return true;
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname.startsWith('/api/')) {
      const handled = await handleApi(req, res, url);
      if (handled === false) json(res, 404, { error: 'Not found' });
    } else if (!serveStatic(res, url.pathname)) {
      res.writeHead(404); res.end('Not found');
    }
  } catch (error) {
    json(res, 400, { error: error.message });
  }
});

const terminalWebSockets = new WebSocketServer({ noServer:true, maxPayload:65536 });
server.on('upgrade', (req, socket, head) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname !== '/ws/terminal') throw new Error('Not found');
    if (req.headers.origin) {
      const origin = new URL(req.headers.origin);
      if (!['http:', 'https:'].includes(origin.protocol) || origin.host !== req.headers.host) {
        const error = new Error('Invalid WebSocket origin');
        error.status = 403;
        throw error;
      }
    }
    const repo = findRepo(url.searchParams.get('repoId'));
    terminalWebSockets.handleUpgrade(req, socket, head, (webSocket) => attachTerminalSocket(webSocket, repo));
  } catch (error) {
    const status = error.status || (error.message === 'Not found' ? 404 : 400);
    socket.write(`HTTP/1.1 ${status} ${status === 403 ? 'Forbidden' : 'Bad Request'}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  }
});

server.listen(port, host, () => {
  console.log(`Git Watchboard running at http://${host}:${port}`);
});
