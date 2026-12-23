import { Terminal } from '/vendor/xterm.mjs';
import { FitAddon } from '/vendor/addon-fit.mjs';

const workspaceEl = document.querySelector('#workspace');
const repoListEl = document.querySelector('#repo-list');
const detailEl = document.querySelector('#repo-detail');
const emptyEl = document.querySelector('#empty');
const summaryEl = document.querySelector('#summary');
const refreshState = document.querySelector('#refresh-state');
const addDialog = document.querySelector('#add-dialog');
const commitDialog = document.querySelector('#commit-dialog');
const switchDialog = document.querySelector('#switch-dialog');
const deleteBranchDialog = document.querySelector('#delete-branch-dialog');
const syncBranchDialog = document.querySelector('#sync-branch-dialog');
const discoveredEl = document.querySelector('#discovered-repos');
let repos = [];
let loading = false;
let refreshQueued = false;
let selectedId = localStorage.getItem('selectedRepoId');
const branchCache = new Map();
const branchLoading = new Set();
const selectedBranchRefs = new Map();
const selectedCommitHashes = new Map();
const commitDetailsCache = new Map();
const commitDetailsLoading = new Set();
const fileDiffCache = new Map();
const fileDiffLoading = new Set();
const expandedFileDiffs = new Set();
const commitSearches = new Map();
const projectDirectoryCache = new Map();
const projectDirectoryLoading = new Set();
const expandedProjectDirectories = new Set();
const selectedProjectFiles = new Map();
const projectFileCache = new Map();
const projectFileLoading = new Set();
const projectSearches = new Map();
const selectedProjectLines = new Map();
let branchesCollapsed = localStorage.getItem('branchesCollapsed') === 'true';
let reposCollapsed = localStorage.getItem('reposCollapsed') === 'true';
let projectPanelCollapsed = localStorage.getItem('projectPanelCollapsed') === 'true';
let projectPanelHeight = Number(localStorage.getItem('projectPanelHeight')) || 340;
if (!Number.isFinite(projectPanelHeight) || projectPanelHeight < 180) projectPanelHeight = 340;
let terminalOpen = localStorage.getItem('terminalOpen') === 'true';
let terminalClient = null;
let fileViewMode = localStorage.getItem('fileViewMode') || 'list';
const commitLimitOptions = [30, 80, 150, 300, 500];
let commitLimit = Number(localStorage.getItem('commitLimit')) || 80;
if (!commitLimitOptions.includes(commitLimit)) commitLimit = 80;
localStorage.removeItem('terminalStates');

const captureViewState = () => ({
  repoListScroll: repoListEl.scrollTop,
  branchScroll: detailEl.querySelector('.branch-tree')?.scrollTop || 0,
  projectTreeScroll: detailEl.querySelector('.project-tree-wrap')?.scrollTop || 0,
  projectFileScroll: detailEl.querySelector('.project-file-content')?.scrollTop || 0,
  terminalHeight: detailEl.querySelector('.terminal-panel')?.getBoundingClientRect().height || 0,
  listScrolls: [...detailEl.querySelectorAll('.scroll-list')].map((element) => element.scrollTop),
  openDetails: [...detailEl.querySelectorAll('.branch-tree details')].map((element) => element.open),
  openFileFolders: [...detailEl.querySelectorAll('.file-tree details')].map((element) => element.open)
});

const restoreViewState = (state) => {
  if (!state) return;
  repoListEl.scrollTop = state.repoListScroll;
  const branchTree = detailEl.querySelector('.branch-tree');
  if (branchTree) branchTree.scrollTop = state.branchScroll;
  const projectTree = detailEl.querySelector('.project-tree-wrap');
  if (projectTree) projectTree.scrollTop = state.projectTreeScroll;
  const projectFile = detailEl.querySelector('.project-file-content');
  if (projectFile) projectFile.scrollTop = state.projectFileScroll;
  const terminalPanel = detailEl.querySelector('.terminal-panel');
  if (terminalPanel && state.terminalHeight) terminalPanel.style.height = `${state.terminalHeight}px`;
  detailEl.querySelectorAll('.scroll-list').forEach((element, index) => { element.scrollTop = state.listScrolls[index] || 0; });
  detailEl.querySelectorAll('.branch-tree details').forEach((element, index) => {
    if (state.openDetails[index] !== undefined) element.open = state.openDetails[index];
  });
  detailEl.querySelectorAll('.file-tree details').forEach((element, index) => {
    if (state.openFileFolders[index] !== undefined) element.open = state.openFileFolders[index];
  });
};

const escapeHtml = (value = '') => String(value).replace(/[&<>'"]/g, (char) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', "'":'&#39;', '"':'&quot;' }[char]));
const toast = (message) => {
  const el = document.querySelector('#toast'); el.textContent = message; el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 2600);
};
const api = async (url, options) => {
  const response = await fetch(url, { headers:{ 'content-type':'application/json' }, ...options });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Request failed');
  return result;
};
const statusCode = (change) => `${change.index === ' ' ? '' : change.index}${change.worktree === ' ' ? '' : change.worktree}` || '?';
const commitFileStatus = { A:'新增', M:'修改', D:'删除', R:'重命名', C:'复制', T:'类型', U:'冲突' };
const WORKTREE_VIEW = '__worktree__';

const diffKey = (repoId, source, hash, path) => `${repoId}:${source}:${hash || '-'}:${path}`;
const renderDiff = (key) => {
  if (fileDiffLoading.has(key)) return '<div class="diff-loading">正在加载 Diff…</div>';
  const value = fileDiffCache.get(key);
  if (!value) return '<div class="diff-loading">Diff 加载失败</div>';
  if (!value.patch) return '<div class="diff-loading">没有可显示的文本差异，文件可能是二进制文件。</div>';
  const lines = value.patch.split('\n').map((line) => {
    let type = 'context';
    if (line.startsWith('@@')) type = 'hunk';
    else if (line.startsWith('+') && !line.startsWith('+++')) type = 'add';
    else if (line.startsWith('-') && !line.startsWith('---')) type = 'remove';
    else if (/^(diff --git|index |--- |\+\+\+ )/.test(line)) type = 'header';
    return `<span class="diff-line diff-${type}">${escapeHtml(line) || ' '}</span>`;
  }).join('');
  return `<div class="diff-view"><pre><code>${lines}</code></pre>${value.truncated ? '<div class="diff-truncated">Diff 过大，仅显示前 400 KB</div>' : ''}</div>`;
};

const fileViewButton = () => `<button class="secondary file-view-toggle" data-action="toggle-file-view" title="切换为${fileViewMode === 'list' ? '目录' : '列表'}展示">${fileViewMode === 'list' ? '目录' : '列表'}</button>`;

const buildFileTree = (items, pathForItem) => {
  const root = new Map();
  for (const item of items) {
    const segments = pathForItem(item).split('/').filter(Boolean);
    let level = root;
    segments.forEach((segment, index) => {
      if (!level.has(segment)) level.set(segment, { children:new Map(), item:null });
      const node = level.get(segment);
      if (index === segments.length - 1) node.item = item;
      level = node.children;
    });
  }
  return root;
};

const fileNodeCount = (node) => (node.item ? 1 : 0) + [...node.children.values()].reduce((count, child) => count + fileNodeCount(child), 0);
const renderFileTree = (nodes, renderLeaf) => [...nodes.entries()].sort(([a],[b]) => a.localeCompare(b)).map(([name, node]) => {
  if (!node.children.size) return node.item ? renderLeaf(node.item, name) : '';
  return `<li class="file-folder"><details open><summary><span>▸</span>${escapeHtml(name)} <em>${fileNodeCount(node)}</em></summary><ul>${node.item ? renderLeaf(node.item, name) : ''}${renderFileTree(node.children, renderLeaf)}</ul></details></li>`;
}).join('');

const branchRow = (branch, label) => `<li class="branch-row${branch.current ? ' current' : ''}${selectedBranchRefs.get(selectedId) === branch.ref ? ' selected' : ''}">
  <button data-action="select-branch" data-ref="${escapeHtml(branch.ref)}" title="查看分支：${escapeHtml(branch.name)}">
    <span class="branch-row-name"><i>${branch.current ? '✓' : branch.type === 'remote' ? '↳' : '⑂'}</i><strong>${escapeHtml(label)}</strong></span>
    ${branch.upstream ? `<small class="branch-tracking" title="Tracking ${escapeHtml(branch.upstream)}">→ ${escapeHtml(branch.upstream)} <b class="ahead">↑${branch.ahead || 0}</b> <b class="behind">↓${branch.behind || 0}</b></small>` : ''}
    <span class="branch-commit"><code>${escapeHtml(branch.hash)}</code><span title="${escapeHtml(branch.subject)}">${escapeHtml(branch.subject)}</span></span>
  </button>
</li>`;

const buildCommitGraph = (commits) => {
  let lanes = [];
  return commits.map((commit) => {
    let lane = lanes.indexOf(commit.fullHash);
    const introduced = lane === -1;
    if (introduced) {
      lane = lanes.length;
      lanes.push(commit.fullHash);
    }
    const before = [...lanes];
    const after = [...lanes];
    after.splice(lane, 1, ...commit.parents);
    const seen = new Set();
    lanes = after.filter((hash) => hash && !seen.has(hash) && seen.add(hash));
    return { commit, lane, before, after:[...lanes], introduced };
  });
};

const selectedBranchCommitPath = (commits, selectedRef, currentBranch) => {
  const commitsByHash = new Map(commits.map((commit) => [commit.fullHash, commit]));
  const selected = selectedRef?.startsWith('refs/heads/')
    ? { type:'local', name:selectedRef.slice('refs/heads/'.length) }
    : selectedRef?.startsWith('refs/remotes/')
      ? { type:'remote', name:selectedRef.slice('refs/remotes/'.length) }
      : { type:'local', name:currentBranch };
  let commit = commits.find((item) => item.refs.some((ref) => ref.type === selected.type && ref.name === selected.name))
    || commits.find((item) => item.refs.some((ref) => ref.type === 'local' && ref.name === currentBranch))
    || commits.find((item) => item.refs.some((ref) => ref.type === 'head'));
  const path = new Set();
  while (commit && !path.has(commit.fullHash)) {
    path.add(commit.fullHash);
    commit = commitsByHash.get(commit.parents[0]);
  }
  return path;
};

const graphX = (lane) => 10 + lane * 14;
const renderCommitGraph = (row, selectedBranchPath) => {
  const laneCount = Math.max(row.before.length, row.after.length, 1);
  const width = graphX(laneCount - 1) + 10;
  const paths = [];
  row.before.forEach((hash, index) => {
    if (index === row.lane) return;
    const next = row.after.indexOf(hash);
    const selected = selectedBranchPath.has(hash) ? ' selected-branch-track' : '';
    if (next >= 0) paths.push(`<path d="M${graphX(index)} 0 L${graphX(next)} 42" class="lane-${index % 8}${selected}"/>`);
  });
  const selectedNode = selectedBranchPath.has(row.commit.fullHash);
  if (!row.introduced) paths.push(`<path d="M${graphX(row.lane)} 0 L${graphX(row.lane)} 15" class="lane-${row.lane % 8}${selectedNode ? ' selected-branch-track' : ''}"/>`);
  row.commit.parents.forEach((parent, parentIndex) => {
    const next = row.after.indexOf(parent);
    const selected = selectedNode && selectedBranchPath.has(parent) ? ' selected-branch-track' : '';
    if (next >= 0) paths.push(`<path d="M${graphX(row.lane)} 15 C${graphX(row.lane)} 25 ${graphX(next)} 27 ${graphX(next)} 42" class="lane-${(row.lane + parentIndex) % 8}${selected}"/>`);
  });
  const merge = row.commit.parents.length > 1 ? ' merge-node' : '';
  return `<svg class="commit-graph" width="${width}" height="42" viewBox="0 0 ${width} 42" aria-label="提交拓扑图">${paths.join('')}<circle cx="${graphX(row.lane)}" cy="15" r="4" class="graph-node lane-${row.lane % 8}${merge}${selectedNode ? ' selected-branch-track' : ''}"/></svg>`;
};

const renderCommitRefs = (refs = []) => refs.map((ref) => `<span class="commit-ref ref-${ref.type}" title="${escapeHtml(ref.name)}">${ref.type === 'tag' ? '◆ ' : ref.type === 'remote' ? '↳ ' : ''}${escapeHtml(ref.name)}</span>`).join('');

const renderCommitSearch = (repo) => {
  const search = commitSearches.get(repo.id) || { query:'', mode:'all', results:[], active:false, loading:false, error:'' };
  return `<form class="commit-search" data-repo-id="${repo.id}">
    <div class="commit-search-row"><input class="commit-search-input" name="query" value="${escapeHtml(search.query)}" placeholder="搜索提交信息、代码或 Hash" autocomplete="off"><select class="commit-search-mode" name="mode"><option value="all"${search.mode === 'all' ? ' selected' : ''}>全部</option><option value="message"${search.mode === 'message' ? ' selected' : ''}>提交信息</option><option value="code"${search.mode === 'code' ? ' selected' : ''}>改动代码</option><option value="hash"${search.mode === 'hash' ? ' selected' : ''}>Hash</option></select><button type="submit" ${search.loading ? 'disabled' : ''}>${search.loading ? '搜索中…' : '搜索'}</button>${search.active ? '<button type="button" class="secondary" data-action="search-clear">清除</button>' : ''}</div>
    ${search.error ? `<p class="commit-search-error">${escapeHtml(search.error)}</p>` : '<p class="commit-search-hint">支持 4–40 位 Git Hash；“改动代码”搜索历史 Diff 中新增或删除的精确文本。</p>'}
  </form>`;
};

const renderSearchResult = (item, selectedCommit) => `<li class="commit search-result${selectedCommit === item.hash ? ' selected' : ''}"><button data-action="select-commit" data-hash="${escapeHtml(item.hash)}"><span class="search-result-icon">⌕</span><span class="commit-content"><span class="commit-title"><span class="subject" title="${escapeHtml(item.subject)}">${escapeHtml(item.subject)}</span>${renderCommitRefs(item.refs)}</span><span class="meta"><code>${escapeHtml(item.hash)}</code> · ${escapeHtml(item.author)} · ${new Date(item.date).toLocaleString()}</span><span class="search-match-types">${item.matches.includes('hash') ? '<i>Hash 命中</i>' : ''}${item.matches.includes('message') ? '<i>提交信息命中</i>' : ''}${item.matches.includes('code') ? '<i>改动代码命中</i>' : ''}</span></span></button></li>`;

const renderCommitLimit = () => `<label class="commit-limit">加载 <select data-action="commit-limit" aria-label="提交加载数量">${commitLimitOptions.map((value) => `<option value="${value}"${commitLimit === value ? ' selected' : ''}>${value} 条</option>`).join('')}</select></label>`;

const buildBranchTree = (branches, pathForBranch) => {
  const root = new Map();
  for (const branch of branches) {
    const segments = pathForBranch(branch).split('/').filter(Boolean);
    let level = root;
    segments.forEach((segment, index) => {
      if (!level.has(segment)) level.set(segment, { children:new Map(), branch:null });
      const node = level.get(segment);
      if (index === segments.length - 1) node.branch = branch;
      level = node.children;
    });
  }
  return root;
};

const branchNodeCount = (node) => (node.branch ? 1 : 0) + [...node.children.values()].reduce((count, child) => count + branchNodeCount(child), 0);
const renderBranchTree = (nodes) => [...nodes.entries()].sort(([a],[b]) => a.localeCompare(b)).map(([name, node]) => {
  if (!node.children.size) return node.branch ? branchRow(node.branch, name) : '';
  return `<li class="branch-folder-node"><details class="branch-folder" open><summary><span class="folder-icon">▸</span>${escapeHtml(name)} <em>${branchNodeCount(node)}</em></summary><ul>${node.branch ? branchRow(node.branch, name) : ''}${renderBranchTree(node.children)}</ul></details></li>`;
}).join('');

const branchPanel = (repo) => {
  const data = branchCache.get(repo.id);
  if (!data) return `<aside class="branch-panel"><div class="branch-panel-head"><div class="branch-panel-title"><button class="branch-collapse-button" data-action="toggle-branches" title="${branchesCollapsed ? '展开分支面板' : '折叠分支面板'}">${branchesCollapsed ? '›' : '‹'}</button><strong>Branches</strong></div></div><p class="branch-loading">${branchLoading.has(repo.id) ? '正在加载分支…' : '等待加载…'}</p></aside>`;
  const allBranches = [...data.local, ...data.remote];
  let selected = allBranches.find((branch) => branch.ref === selectedBranchRefs.get(repo.id));
  if (!selected) {
    selected = data.local.find((branch) => branch.current) || data.local[0] || data.remote[0];
    if (selected) selectedBranchRefs.set(repo.id, selected.ref);
  }
  const remotes = data.remote.reduce((groups, branch) => {
    (groups[branch.remoteName] ||= []).push(branch);
    return groups;
  }, {});
  const canSync = selected?.type === 'local' && Boolean(selected.upstream);
  const syncTitle = canSync ? `${selected.name} ↔ ${selected.upstream}` : '请选择配置了 upstream 的本地分支';
  return `<aside class="branch-panel">
    <div class="branch-panel-head"><div class="branch-panel-title"><button class="branch-collapse-button" data-action="toggle-branches" title="${branchesCollapsed ? '展开分支面板' : '折叠分支面板'}">${branchesCollapsed ? '›' : '‹'}</button><strong>Branches</strong><span>${data.local.length + data.remote.length}</span></div><div class="branch-actions"><button class="branch-switch-button" data-action="switch-open" data-ref="${selected ? escapeHtml(selected.ref) : ''}" data-name="${selected ? escapeHtml(selected.name) : ''}" data-kind="${selected?.type || ''}" ${!selected || selected.current ? 'disabled' : ''}>切换</button><button class="branch-pull-button secondary" data-action="sync-branch-open" data-sync-action="pull" data-ref="${selected ? escapeHtml(selected.ref) : ''}" data-name="${selected ? escapeHtml(selected.name) : ''}" data-upstream="${selected ? escapeHtml(selected.upstream) : ''}" title="${escapeHtml(syncTitle)}" ${canSync ? '' : 'disabled'}>Pull</button><button class="branch-push-button secondary" data-action="sync-branch-open" data-sync-action="push" data-ref="${selected ? escapeHtml(selected.ref) : ''}" data-name="${selected ? escapeHtml(selected.name) : ''}" data-upstream="${selected ? escapeHtml(selected.upstream) : ''}" title="${escapeHtml(syncTitle)}" ${canSync ? '' : 'disabled'}>Push</button><button class="branch-delete-button" data-action="delete-branch-open" data-ref="${selected ? escapeHtml(selected.ref) : ''}" data-name="${selected ? escapeHtml(selected.name) : ''}" data-kind="${selected?.type || ''}" ${!selected || selected.current ? 'disabled' : ''}>删除</button></div></div>
    <div class="branch-tree">
      <details open><summary>Local <span>${data.local.length}</span></summary><ul>${renderBranchTree(buildBranchTree(data.local, (branch) => branch.name)) || '<li class="branch-empty">无本地分支</li>'}</ul></details>
      <details open><summary>Remote <span>${data.remote.length}</span></summary>
        ${Object.entries(remotes).map(([remote, branches]) => `<details class="remote-group" open><summary>${escapeHtml(remote)} <span>${branches.length}</span></summary><ul>${renderBranchTree(buildBranchTree(branches, (branch) => branch.name.split('/').slice(1).join('/')))}</ul></details>`).join('') || '<p class="branch-empty">无远程分支</p>'}
      </details>
    </div>
    ${selected ? `<div class="branch-selection"><div><span>${selected.type === 'remote' ? '远程分支' : selected.current ? '当前分支' : '本地分支'}</span><strong title="${escapeHtml(selected.name)}">${escapeHtml(selected.name)}</strong><small><code>${escapeHtml(selected.hash)}</code> ${escapeHtml(selected.subject)}</small>${selected.upstream ? `<small>Tracking: ${escapeHtml(selected.upstream)}</small>` : ''}</div></div>` : ''}
  </aside>`;
};

const repoListItem = (repo) => {
  const selected = repo.id === selectedId ? ' selected' : '';
  if (repo.error) return `<button class="repo-list-item has-error${selected}" data-repo-id="${repo.id}"><span class="repo-list-top"><strong>${escapeHtml(repo.name)}</strong><em>异常</em></span><small title="${escapeHtml(repo.path)}">${escapeHtml(repo.path)}</small><span class="repo-list-meta"><span>无法读取仓库</span></span></button>`;
  return `<button class="repo-list-item${selected}" data-repo-id="${repo.id}">
    <span class="repo-list-top"><strong>${escapeHtml(repo.name)}</strong><em class="change-badge${repo.changeCount ? ' dirty' : ''}">${repo.changeCount}</em></span>
    <small title="${escapeHtml(repo.path)}">${escapeHtml(repo.path)}</small>
    <span class="repo-list-meta"><span class="branch-name">⑂ ${escapeHtml(repo.branch)}</span><span>↑${repo.ahead} ↓${repo.behind}</span></span>
  </button>`;
};

const renderWorkspaceFile = (repo, item, label = item.path) => {
      const key = diffKey(repo.id, 'worktree', '', item.path);
      return `<li class="expandable-file${expandedFileDiffs.has(key) ? ' expanded' : ''}"><button data-action="toggle-file-diff" data-source="worktree" data-path="${escapeHtml(item.path)}" title="${escapeHtml(item.path)}"><span class="file-status">${escapeHtml(statusCode(item))}</span><span class="file-path">${escapeHtml(label)}</span><span class="expand-icon">›</span></button>${expandedFileDiffs.has(key) ? renderDiff(key) : ''}</li>`;
};

const renderWorkspaceChanges = (repo, changes) => {
  if (!changes.length) return '<li class="clean">✓ 没有此类改动</li>';
  if (fileViewMode === 'tree') return renderFileTree(buildFileTree(changes, (item) => item.path), (item, label) => renderWorkspaceFile(repo, item, label));
  return changes.map((item) => renderWorkspaceFile(repo, item)).join('');
};

const renderCommitFile = (repo, hash, file, label = file.path.split('/').pop()) => {
  const key = diffKey(repo.id, 'commit', hash, file.path);
  return `<li class="commit-file expandable-file${expandedFileDiffs.has(key) ? ' expanded' : ''}"><button data-action="toggle-file-diff" data-source="commit" data-hash="${escapeHtml(hash)}" data-path="${escapeHtml(file.path)}" title="${escapeHtml(file.path)}"><span class="commit-file-status status-${file.status}">${commitFileStatus[file.status] || file.status}</span><span class="commit-file-main"><strong>${escapeHtml(label)}</strong>${fileViewMode === 'list' ? `<small>${escapeHtml(file.path)}</small>` : ''}${file.previousPath ? `<small>原路径：${escapeHtml(file.previousPath)}</small>` : ''}</span><span class="expand-icon">›</span></button>${expandedFileDiffs.has(key) ? renderDiff(key) : ''}</li>`;
};

const renderContainingBranches = (branches = []) => {
  if (!branches.length) return '<div class="commit-contained-empty">当前本地引用中没有分支包含此提交</div>';
  return `<details class="commit-contained-branches" open><summary>包含于 ${branches.length} 个分支</summary><div>${branches.map((branch) => `<span class="contained-branch ${branch.type}${branch.current ? ' current' : ''}" title="${escapeHtml(branch.ref)}">${branch.current ? '✓ ' : branch.type === 'remote' ? '↳ ' : '⑂ '}${escapeHtml(branch.name)}</span>`).join('')}</div></details>`;
};

const changePane = (repo) => {
  const view = selectedCommitHashes.get(repo.id) || WORKTREE_VIEW;
  if (view === WORKTREE_VIEW) {
    return `<div class="pane change-pane"><div class="pane-title"><h3>未提交改动 · ${repo.changeCount}</h3>${fileViewButton()}</div><ul class="list scroll-list${fileViewMode === 'tree' ? ' file-tree' : ''}">${renderWorkspaceChanges(repo, repo.changes)}</ul></div>`;
  }
  const hash = view;
  const key = `${repo.id}:${hash}`;
  const details = commitDetailsCache.get(key);
  if (!details) return `<div class="pane change-pane"><h3>提交改动</h3><div class="commit-detail-loading">${commitDetailsLoading.has(key) ? '正在加载提交改动…' : '提交详情加载失败'}</div></div>`;
  const files = !details.files.length ? '<li class="clean">此提交没有文件改动</li>' : fileViewMode === 'tree'
    ? renderFileTree(buildFileTree(details.files, (file) => file.path), (file, label) => renderCommitFile(repo, hash, file, label))
    : details.files.map((file) => renderCommitFile(repo, hash, file)).join('');
  return `<div class="pane change-pane"><div class="pane-title"><h3>提交改动 · ${details.files.length}</h3>${fileViewButton()}</div><div class="selected-commit"><div><code>${escapeHtml(details.shortHash)}</code><strong>${escapeHtml(details.subject)}</strong></div><small>${escapeHtml(details.author)} · ${new Date(details.date).toLocaleString()}</small><small>${escapeHtml(details.stat || '')}</small><div class="commit-full-hash"><span>完整 Hash</span><code title="可直接用于 Git 命令">${escapeHtml(details.hash)}</code></div>${renderContainingBranches(details.containingBranches)}</div><ul class="list scroll-list commit-files${fileViewMode === 'tree' ? ' file-tree' : ''}">${files}</ul></div>`;
};

const projectDirectoryKey = (repoId, path = '') => `${repoId}:${path}`;
const formatFileSize = (size) => size < 1024 ? `${size} B` : size < 1048576 ? `${(size / 1024).toFixed(1)} KB` : `${(size / 1048576).toFixed(1)} MB`;

const renderProjectEntries = (repo, path = '', depth = 0) => {
  const key = projectDirectoryKey(repo.id, path);
  const directory = projectDirectoryCache.get(key);
  if (!directory) return `<li class="project-tree-state">${projectDirectoryLoading.has(key) ? '正在加载…' : '目录尚未加载'}</li>`;
  if (directory.error) return `<li class="project-tree-state error-message">${escapeHtml(directory.error)}</li>`;
  if (!directory.entries.length) return '<li class="project-tree-state">空目录</li>';
  return directory.entries.map((entry) => {
    const entryKey = projectDirectoryKey(repo.id, entry.path);
    if (entry.type === 'directory') {
      const expanded = expandedProjectDirectories.has(entryKey);
      return `<li class="project-directory" style="--tree-depth:${depth}"><button data-action="toggle-project-directory" data-path="${escapeHtml(entry.path)}" title="${escapeHtml(entry.path)}"><span class="project-disclosure">${expanded ? '▾' : '▸'}</span><span class="project-entry-icon">${expanded ? '📂' : '📁'}</span><span>${escapeHtml(entry.name)}</span></button>${expanded ? `<ul>${renderProjectEntries(repo, entry.path, depth + 1)}</ul>` : ''}</li>`;
    }
    if (entry.type === 'symlink') return `<li class="project-entry symlink" style="--tree-depth:${depth}" title="符号链接不在浏览器中打开"><span class="project-entry-icon">↗</span><span>${escapeHtml(entry.name)}</span></li>`;
    const selected = selectedProjectFiles.get(repo.id) === entry.path ? ' selected' : '';
    return `<li class="project-file${selected}" style="--tree-depth:${depth}"><button data-action="select-project-file" data-path="${escapeHtml(entry.path)}" title="${escapeHtml(entry.path)}"><span class="project-entry-icon">▧</span><span>${escapeHtml(entry.name)}</span></button></li>`;
  }).join('');
};

const renderProjectSearchResults = (repo) => {
  const search = projectSearches.get(repo.id);
  if (!search?.active) return `<ul class="project-tree">${renderProjectEntries(repo)}</ul>`;
  if (search.loading) return '<div class="project-search-state">正在搜索整个工程…</div>';
  if (search.error) return `<div class="project-search-state error-message">${escapeHtml(search.error)}</div>`;
  if (!search.results.length) return `<div class="project-search-state">没有找到“${escapeHtml(search.query)}”</div>`;
  return `<ul class="project-search-results">${search.results.map((result) => `<li><button data-action="select-project-search-result" data-path="${escapeHtml(result.path)}"${result.line ? ` data-line="${result.line}"` : ''} title="${escapeHtml(result.path)}"><span class="project-search-result-head"><strong>${escapeHtml(result.path.split('/').pop())}</strong><em>${result.type === 'filename' ? '文件名' : `第 ${result.line} 行`}</em></span><small>${escapeHtml(result.path)}</small>${result.preview ? `<code>${escapeHtml(result.preview)}</code>` : ''}</button></li>`).join('')}</ul>`;
};

const renderProjectSearch = (repo) => {
  const search = projectSearches.get(repo.id) || { query:'', mode:'all', results:[], active:false, loading:false, error:'' };
  return `<form class="project-search" data-repo-id="${repo.id}"><input class="project-search-input" value="${escapeHtml(search.query)}" placeholder="搜索项目文件名或内容" aria-label="搜索项目文件名或内容"><select class="project-search-mode" aria-label="工程搜索范围"><option value="all"${search.mode === 'all' ? ' selected' : ''}>全部</option><option value="filename"${search.mode === 'filename' ? ' selected' : ''}>文件名</option><option value="content"${search.mode === 'content' ? ' selected' : ''}>文件内容</option></select><button type="submit">搜索</button>${search.active ? '<button type="button" class="secondary" data-action="clear-project-search">清除</button>' : ''}</form>`;
};

const renderProjectFile = (repo) => {
  const path = selectedProjectFiles.get(repo.id);
  if (!path) return '<div class="project-file-placeholder"><div>▧</div><strong>选择文件进行预览</strong><span>从左侧工程目录中选择文本文件或图片。</span></div>';
  const key = projectDirectoryKey(repo.id, path);
  if (projectFileLoading.has(key)) return `<div class="project-file-placeholder"><strong>正在加载</strong><span>${escapeHtml(path)}</span></div>`;
  const file = projectFileCache.get(key);
  if (!file) return `<div class="project-file-placeholder"><strong>文件加载失败</strong><span>${escapeHtml(path)}</span></div>`;
  if (file.error) return `<div class="project-file-placeholder error-message"><strong>无法读取文件</strong><span>${escapeHtml(file.error)}</span></div>`;
  if (file.image) {
    const source = `/api/repos/${repo.id}/file/raw?path=${encodeURIComponent(path)}`;
    return `<div class="project-file-view project-image-view"><div class="project-file-head"><strong title="${escapeHtml(path)}">${escapeHtml(path)}</strong><span>${escapeHtml(file.mime)} · ${formatFileSize(file.size)}</span></div><div class="project-image-content"><img src="${escapeHtml(source)}" alt="${escapeHtml(path)}"></div></div>`;
  }
  if (file.binary) return `<div class="project-file-placeholder"><div>◈</div><strong>二进制文件</strong><span>${escapeHtml(path)} · ${formatFileSize(file.size)}</span></div>`;
  const selectedLine = selectedProjectLines.get(repo.id);
  const lines = file.content.split('\n').map((line, index) => `<span class="project-code-line${selectedLine === index + 1 ? ' search-hit' : ''}"><i>${index + 1}</i><code>${escapeHtml(line) || ' '}</code></span>`).join('');
  return `<div class="project-file-view"><div class="project-file-head"><strong title="${escapeHtml(path)}">${escapeHtml(path)}</strong><span>${formatFileSize(file.size)}${file.truncated ? ' · 仅预览前 500 KB' : ''}</span></div><pre class="project-file-content"><code>${lines}</code></pre></div>`;
};

const projectBrowser = (repo) => `<section class="project-browser${projectPanelCollapsed ? ' collapsed' : ''}"${projectPanelCollapsed ? '' : ` style="height:${Math.round(projectPanelHeight)}px"`}>
  <div class="project-browser-head"><div><button class="project-collapse-button" data-action="toggle-project-panel" title="${projectPanelCollapsed ? '展开工程文件' : '折叠工程文件'}">${projectPanelCollapsed ? '▸' : '▾'}</button><strong>Project</strong><span>${escapeHtml(repo.name)}</span></div><button class="secondary project-refresh-button" data-action="refresh-project-files" title="重新加载工程目录">刷新</button></div>
  ${projectPanelCollapsed ? '' : `${renderProjectSearch(repo)}<div class="project-browser-body"><div class="project-tree-wrap">${renderProjectSearchResults(repo)}</div><div class="project-file-pane">${renderProjectFile(repo)}</div></div>`}
</section>`;

const renderTerminal = (repo) => {
  if (!terminalOpen) return '';
  return `<section class="terminal-panel"><div class="terminal-head"><div><strong>Terminal</strong><span title="${escapeHtml(repo.path)}">${escapeHtml(repo.name)}</span><i class="terminal-status" data-state="connecting">连接中…</i></div><div><button class="secondary" data-action="clear-terminal">清屏</button><button class="secondary" data-action="close-terminal">关闭</button></div></div><div class="terminal-xterm" data-repo-id="${repo.id}"></div></section>`;
};

const detailView = (repo) => {
  if (!repo) return '<div class="detail-placeholder"><div>⌘</div><h2>选择一个仓库</h2><p>从左侧列表查看 Git 详细状态。</p></div>';
  if (repo.error) return `<div class="detail-error"><h2>${escapeHtml(repo.name)}</h2><p>${escapeHtml(repo.path)}</p><div class="error-message">${escapeHtml(repo.error)}</div><button class="secondary" data-action="remove" data-id="${repo.id}">从列表移除</button></div>`;
  const selectedCommit = selectedCommitHashes.get(repo.id) || WORKTREE_VIEW;
  const search = commitSearches.get(repo.id);
  const graphRows = buildCommitGraph(repo.commits);
  const selectedBranchPath = selectedBranchCommitPath(repo.commits, selectedBranchRefs.get(repo.id), repo.branch);
  const workingEntries = `<li class="commit virtual-commit${selectedCommit === WORKTREE_VIEW ? ' selected' : ''}"><button data-action="select-worktree" data-view="${WORKTREE_VIEW}"><span class="worktree-node">●</span><span class="commit-content"><span class="subject">未提交改动</span><span class="meta">${repo.changeCount} 个文件</span></span></button></li>`;
  const commits = workingEntries + (graphRows.length
    ? graphRows.map((row) => { const item = row.commit; return `<li class="commit${selectedCommit === item.hash ? ' selected' : ''}"><button data-action="select-commit" data-hash="${escapeHtml(item.hash)}">${renderCommitGraph(row, selectedBranchPath)}<span class="commit-content"><span class="commit-title"><span class="subject" title="${escapeHtml(item.subject)}">${escapeHtml(item.subject)}</span>${renderCommitRefs(item.refs)}</span><span class="meta"><code>${escapeHtml(item.hash)}</code> · ${escapeHtml(item.author)} · ${new Date(item.date).toLocaleString()}${item.parents.length > 1 ? ` · 合并 ${item.parents.length} 条线` : ''}</span></span></button></li>`; }).join('')
    : '<li class="clean">暂无提交</li>');
  const commitList = search?.active
    ? search.loading ? '<li class="clean">正在搜索完整提交历史…</li>'
      : search.results.length ? search.results.map((item) => renderSearchResult(item, selectedCommit)).join('')
        : `<li class="clean">没有找到“${escapeHtml(search.query)}”相关提交</li>`
    : commits;
  const commitHeading = search?.active ? `搜索结果 · ${search.results.length}` : `提交拓扑 · ${repo.commits.length}`;
  const repoOverview = `<section class="repo repo-overview">
    <div class="repo-head"><div class="repo-title"><div class="detail-title-row"><h2>${escapeHtml(repo.name)}</h2><span class="branch">⑂ ${escapeHtml(repo.branch)}</span></div><div class="repo-path" title="${escapeHtml(repo.path)}">${escapeHtml(repo.path)}</div><div class="sync"><span>↑ ${repo.ahead} 待推送</span><span>↓ ${repo.behind} 待拉取</span><span>${repo.changeCount} 项改动</span></div></div>
    <div class="repo-actions"><button class="secondary${terminalOpen ? ' active' : ''}" data-action="toggle-terminal">终端</button><button class="secondary danger" data-action="remove" data-id="${repo.id}" title="只从看板移除，不删除文件">移除</button></div></div>
  </section>`;
  const gitPanel = `<article class="repo">
    <div class="detail-content${branchesCollapsed ? ' branches-collapsed' : ''}">${branchPanel(repo)}<div class="repo-body"><div class="pane commit-pane"><div class="commit-pane-title"><h3>${commitHeading}</h3>${renderCommitLimit()}</div>${renderCommitSearch(repo)}<ul class="list scroll-list commit-list">${commitList}</ul></div>${changePane(repo)}</div></div>
  </article>`;
  return `<div class="repo-detail-stack">${repoOverview}${projectBrowser(repo)}${gitPanel}${renderTerminal(repo)}</div>`;
};

const loadCommitDetails = async (repoId, hash) => {
  const key = `${repoId}:${hash}`;
  if (commitDetailsCache.has(key) || commitDetailsLoading.has(key)) return;
  commitDetailsLoading.add(key);
  render();
  try { commitDetailsCache.set(key, await api(`/api/repos/${repoId}/commits/${hash}`)); }
  catch (error) { toast(`提交详情加载失败：${error.message}`); }
  finally { commitDetailsLoading.delete(key); if (repoId === selectedId && selectedCommitHashes.get(repoId) === hash) render(); }
};

const searchRepositoryCommits = async (repoId) => {
  const current = commitSearches.get(repoId) || { query:'', mode:'all', results:[] };
  const query = current.query.trim();
  if (query.length < 2) {
    commitSearches.set(repoId, { ...current, error:'请输入至少 2 个字符。', active:false, loading:false });
    render();
    return;
  }
  commitSearches.set(repoId, { ...current, query, active:true, loading:true, error:'' });
  render();
  try {
    const results = await api(`/api/repos/${repoId}/commits/search?q=${encodeURIComponent(query)}&mode=${encodeURIComponent(current.mode)}`);
    commitSearches.set(repoId, { ...current, query, results, active:true, loading:false, error:'' });
  } catch (error) {
    commitSearches.set(repoId, { ...current, query, results:[], active:true, loading:false, error:error.message });
  }
  if (repoId === selectedId) render(false);
};

const loadFileDiff = async (repoId, source, hash, path) => {
  const key = diffKey(repoId, source, hash, path);
  if (fileDiffCache.has(key) || fileDiffLoading.has(key)) return;
  fileDiffLoading.add(key);
  render();
  try {
    const base = source === 'commit' ? `/api/repos/${repoId}/commits/${hash}/diff` : `/api/repos/${repoId}/diff/worktree`;
    fileDiffCache.set(key, await api(`${base}?path=${encodeURIComponent(path)}`));
  } catch (error) { toast(`Diff 加载失败：${error.message}`); }
  finally { fileDiffLoading.delete(key); if (repoId === selectedId && expandedFileDiffs.has(key)) render(); }
};

const loadBranches = async (id, force = false) => {
  if (!id || branchLoading.has(id) || (!force && branchCache.has(id))) return;
  branchLoading.add(id);
  if (id === selectedId && !branchCache.has(id)) render();
  try {
    const next = await api(`/api/repos/${id}/branches`);
    const previous = branchCache.get(id);
    branchCache.set(id, next);
    if (id === selectedId && JSON.stringify(previous) !== JSON.stringify(next)) render();
  }
  catch (error) { toast(`分支加载失败：${error.message}`); }
  finally { branchLoading.delete(id); if (id === selectedId && !branchCache.has(id)) render(); }
};

const loadProjectDirectory = async (repoId, path = '', force = false) => {
  const key = projectDirectoryKey(repoId, path);
  if (!repoId || projectDirectoryLoading.has(key) || (!force && projectDirectoryCache.has(key))) return;
  projectDirectoryLoading.add(key);
  if (repoId === selectedId) render();
  try {
    const directory = await api(`/api/repos/${repoId}/files?path=${encodeURIComponent(path)}`);
    projectDirectoryCache.set(key, directory);
  } catch (error) {
    projectDirectoryCache.set(key, { path, entries:[], error:error.message });
    toast(`工程目录加载失败：${error.message}`);
  } finally {
    projectDirectoryLoading.delete(key);
    if (repoId === selectedId) render();
  }
};

const loadProjectFile = async (repoId, path, force = false) => {
  const key = projectDirectoryKey(repoId, path);
  if (!repoId || !path || projectFileLoading.has(key) || (!force && projectFileCache.has(key))) return;
  projectFileLoading.add(key);
  if (repoId === selectedId && selectedProjectFiles.get(repoId) === path) render();
  try {
    projectFileCache.set(key, await api(`/api/repos/${repoId}/file?path=${encodeURIComponent(path)}`));
  } catch (error) {
    projectFileCache.set(key, { path, error:error.message });
  } finally {
    projectFileLoading.delete(key);
    if (repoId === selectedId && selectedProjectFiles.get(repoId) === path) {
      render();
      requestAnimationFrame(() => detailEl.querySelector('.project-code-line.search-hit')?.scrollIntoView({ block:'center' }));
    }
  }
};

const searchProjectFiles = async (repoId) => {
  const current = projectSearches.get(repoId) || { query:'', mode:'all', results:[] };
  const query = current.query.trim();
  if (query.length < 2) {
    projectSearches.set(repoId, { ...current, error:'请输入至少 2 个字符。', active:true, loading:false });
    render();
    return;
  }
  projectSearches.set(repoId, { ...current, query, active:true, loading:true, error:'' });
  render();
  try {
    const results = await api(`/api/repos/${repoId}/files/search?q=${encodeURIComponent(query)}&mode=${encodeURIComponent(current.mode)}`);
    projectSearches.set(repoId, { ...current, query, results, active:true, loading:false, error:'' });
  } catch (error) {
    projectSearches.set(repoId, { ...current, query, results:[], active:true, loading:false, error:error.message });
  }
  if (repoId === selectedId) render(false);
};

const syncTerminalPosition = () => {
  const panel = detailEl.querySelector('.terminal-panel');
  if (!panel) return;
  const bounds = detailEl.getBoundingClientRect();
  const left = Math.max(8, bounds.left);
  panel.style.left = `${left}px`;
  panel.style.width = `${Math.max(280, Math.min(bounds.width, window.innerWidth - left - 8))}px`;
};

const setTerminalStatus = (client, state, label) => {
  if (terminalClient !== client) return;
  const status = detailEl.querySelector('.terminal-status');
  if (!status) return;
  status.dataset.state = state;
  status.textContent = label;
};

const sendTerminalResize = (client) => {
  if (client.socket?.readyState !== WebSocket.OPEN) return;
  client.socket.send(JSON.stringify({ type:'resize', cols:client.terminal.cols, rows:client.terminal.rows }));
};

const connectTerminalSocket = (client) => {
  if (client.disposed || terminalClient !== client) return;
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(`${protocol}//${location.host}/ws/terminal?repoId=${encodeURIComponent(client.repoId)}`);
  client.socket = socket;
  setTerminalStatus(client, client.reconnects ? 'reconnecting' : 'connecting', client.reconnects ? '重连中…' : '连接中…');
  socket.addEventListener('open', () => {
    if (client.socket !== socket) return;
    client.reconnects = 0;
    setTerminalStatus(client, 'connected', '已连接');
    client.fitAddon.fit();
    sendTerminalResize(client);
  });
  socket.addEventListener('message', (event) => {
    if (client.socket !== socket) return;
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.type === 'snapshot') {
      client.terminal.reset();
      client.terminal.write(message.data || '', () => {
        client.terminal.scrollToBottom();
        client.terminal.focus();
      });
    } else if (message.type === 'data') {
      client.terminal.write(message.data || '');
    } else if (message.type === 'exit') {
      setTerminalStatus(client, 'exited', `已退出 ${message.exitCode ?? ''}`.trim());
    }
  });
  socket.addEventListener('close', () => {
    if (client.disposed || client.socket !== socket || terminalClient !== client) return;
    client.reconnects += 1;
    setTerminalStatus(client, 'reconnecting', '连接断开，正在重连…');
    const delay = Math.min(5000, 500 * (2 ** Math.min(client.reconnects, 4)));
    client.reconnectTimer = setTimeout(() => connectTerminalSocket(client), delay);
  });
  socket.addEventListener('error', () => setTerminalStatus(client, 'error', '连接异常'));
};

const disposeTerminalClient = () => {
  const client = terminalClient;
  terminalClient = null;
  if (!client) return;
  client.disposed = true;
  clearTimeout(client.reconnectTimer);
  client.resizeObserver?.disconnect();
  client.inputDisposable?.dispose();
  client.socket?.close();
  client.terminal.dispose();
};

const initializeTerminal = (repoId) => {
  const host = detailEl.querySelector(`.terminal-xterm[data-repo-id="${CSS.escape(repoId)}"]`);
  if (!host || !terminalOpen || selectedId !== repoId) return;
  const terminal = new Terminal({
    cursorBlink:true,
    cursorStyle:'bar',
    scrollback:5000,
    fontSize:12,
    lineHeight:1.15,
    fontFamily:'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    theme:{ background:'#0b0f14', foreground:'#c9d1d9', cursor:'#79c0ff', selectionBackground:'#264f78' }
  });
  const fitAddon = new FitAddon();
  terminal.loadAddon(fitAddon);
  terminal.open(host);
  const client = { repoId, terminal, fitAddon, socket:null, reconnects:0, reconnectTimer:null, resizeObserver:null, inputDisposable:null, disposed:false };
  terminalClient = client;
  client.inputDisposable = terminal.onData((data) => {
    if (client.socket?.readyState === WebSocket.OPEN) client.socket.send(JSON.stringify({ type:'input', data }));
  });
  client.resizeObserver = new ResizeObserver(() => {
    if (client.disposed || !host.isConnected) return;
    try {
      fitAddon.fit();
      sendTerminalResize(client);
    } catch {}
  });
  client.resizeObserver.observe(host);
  requestAnimationFrame(() => {
    try { fitAddon.fit(); } catch {}
    connectTerminalSocket(client);
    terminal.focus();
  });
};

const clearProjectCache = (repoId) => {
  const prefix = `${repoId}:`;
  for (const key of projectDirectoryCache.keys()) if (key.startsWith(prefix)) projectDirectoryCache.delete(key);
  for (const key of projectFileCache.keys()) if (key.startsWith(prefix)) projectFileCache.delete(key);
  for (const key of expandedProjectDirectories) if (key.startsWith(prefix)) expandedProjectDirectories.delete(key);
  selectedProjectFiles.delete(repoId);
  selectedProjectLines.delete(repoId);
  projectSearches.delete(repoId);
};

const clearGitViewCache = (repoId) => {
  branchCache.delete(repoId);
  selectedBranchRefs.delete(repoId);
  selectedCommitHashes.delete(repoId);
  commitSearches.delete(repoId);
  const prefix = `${repoId}:`;
  for (const key of commitDetailsCache.keys()) if (key.startsWith(prefix)) commitDetailsCache.delete(key);
  for (const key of fileDiffCache.keys()) if (key.startsWith(prefix)) fileDiffCache.delete(key);
  for (const key of expandedFileDiffs) if (key.startsWith(prefix)) expandedFileDiffs.delete(key);
};

const render = (preserveView = true) => {
  const viewState = preserveView ? captureViewState() : null;
  disposeTerminalClient();
  if (repos.length && !repos.some((repo) => repo.id === selectedId)) selectedId = repos[0].id;
  if (!repos.length) selectedId = null;
  if (selectedId) localStorage.setItem('selectedRepoId', selectedId); else localStorage.removeItem('selectedRepoId');
  workspaceEl.classList.toggle('hidden', repos.length === 0);
  workspaceEl.classList.toggle('repos-collapsed', reposCollapsed);
  emptyEl.classList.toggle('hidden', repos.length !== 0);
  document.querySelector('#repo-count').textContent = `${repos.length} 个`;
  repoListEl.innerHTML = repos.map(repoListItem).join('');
  detailEl.innerHTML = detailView(repos.find((repo) => repo.id === selectedId));
  const healthy = repos.filter((repo) => !repo.error);
  summaryEl.innerHTML = `<span><strong>${healthy.filter((repo) => repo.changeCount).length}</strong> 有改动</span><span><strong>${healthy.filter((repo) => repo.ahead || repo.behind).length}</strong> 待同步</span>`;
  restoreViewState(viewState);
  requestAnimationFrame(() => {
    syncTerminalPosition();
    if (terminalOpen && selectedId) initializeTerminal(selectedId);
  });
};

const refresh = async (quiet = false) => {
  if (loading) {
    refreshQueued = true;
    return;
  }
  loading = true;
  if (!quiet) refreshState.textContent = '正在刷新…';
  try {
    const fetchMode = quiet ? 'auto' : 'force';
    const nextRepos = await api(`/api/repos?commitLimit=${commitLimit}&fetch=${fetchMode}`);
    const changed = JSON.stringify(repos) !== JSON.stringify(nextRepos);
    repos = nextRepos;
    if (changed) render();
    await loadBranches(selectedId, true);
    if (selectedId && !projectPanelCollapsed) loadProjectDirectory(selectedId);
    refreshState.textContent = `上次刷新：${new Date().toLocaleTimeString()}`;
  }
  catch (error) { toast(error.message); refreshState.textContent = '刷新失败'; }
  finally {
    loading = false;
    if (refreshQueued) {
      refreshQueued = false;
      void refresh(true);
    }
  }
};

const scanRepos = async () => {
  discoveredEl.innerHTML = '<p class="scan-state">正在扫描 /repos…</p>';
  try {
    const found = await api('/api/discover');
    discoveredEl.innerHTML = found.length ? found.map((repo) => `<button type="button" class="discovered-repo" data-path="${escapeHtml(repo.path)}" ${repo.monitored ? 'disabled' : ''}><span><strong>${escapeHtml(repo.name)}</strong><small>${escapeHtml(repo.path)}</small></span>${repo.monitored ? '<em>已添加</em>' : '<em>选择</em>'}</button>`).join('') : '<p class="scan-state">/repos 下没有扫描到 Git 仓库，请检查 Docker 挂载配置。</p>';
  } catch (error) { discoveredEl.innerHTML = `<p class="scan-state">${escapeHtml(error.message)}</p>`; }
};

const openAdd = () => { addDialog.showModal(); scanRepos(); };
document.querySelector('#show-add').onclick = openAdd;
document.querySelector('#sidebar-add').onclick = openAdd;
document.querySelector('.add-trigger').onclick = openAdd;
document.querySelector('#scan-repos').onclick = scanRepos;
document.querySelector('#refresh').onclick = () => refresh();
document.querySelector('#repo-sidebar-collapse').onclick = () => {
  reposCollapsed = true;
  localStorage.setItem('reposCollapsed', 'true');
  render();
};
document.querySelector('#repo-sidebar-expand').onclick = () => {
  reposCollapsed = false;
  localStorage.setItem('reposCollapsed', 'false');
  render();
};
document.querySelectorAll('.close-dialog').forEach((button) => button.onclick = () => button.closest('dialog').close());

repoListEl.onclick = (event) => {
  const item = event.target.closest('[data-repo-id]');
  if (!item) return;
  selectedId = item.dataset.repoId;
  render(false);
  loadBranches(selectedId);
  if (!projectPanelCollapsed) loadProjectDirectory(selectedId);
};

discoveredEl.onclick = (event) => {
  const choice = event.target.closest('[data-path]');
  if (!choice || choice.disabled) return;
  document.querySelector('#add-form [name=path]').value = choice.dataset.path;
  document.querySelector('#add-form [name=name]').value = choice.querySelector('strong').textContent;
};

document.querySelector('#add-form').onsubmit = async (event) => {
  event.preventDefault(); const form = event.currentTarget; const error = form.querySelector('.form-error'); const button = form.querySelector('[type=submit]');
  error.textContent = ''; button.disabled = true;
  try { const added = await api('/api/repos', { method:'POST', body:JSON.stringify(Object.fromEntries(new FormData(form))) }); selectedId = added.id; form.reset(); addDialog.close(); await refresh(); toast('仓库已添加'); }
  catch (err) { error.textContent = err.message === 'Directory does not exist' ? '容器中找不到该目录。请选择扫描结果，或填写 /repos/... 路径。' : err.message; }
  finally { button.disabled = false; }
};

detailEl.onclick = async (event) => {
  const button = event.target.closest('button[data-action]'); if (!button) return;
  const { action, id } = button.dataset;
  if (action === 'toggle-terminal') {
    terminalOpen = !terminalOpen;
    localStorage.setItem('terminalOpen', String(terminalOpen));
    render();
    return;
  }
  if (action === 'close-terminal') {
    terminalOpen = false;
    localStorage.setItem('terminalOpen', 'false');
    render();
    return;
  }
  if (action === 'clear-terminal') {
    if (terminalClient?.socket?.readyState === WebSocket.OPEN) {
      terminalClient.socket.send(JSON.stringify({ type:'input', data:'\x0c' }));
      terminalClient.terminal.focus();
    }
    return;
  }
  if (action === 'toggle-project-panel') {
    projectPanelCollapsed = !projectPanelCollapsed;
    localStorage.setItem('projectPanelCollapsed', String(projectPanelCollapsed));
    render();
    if (!projectPanelCollapsed) loadProjectDirectory(selectedId);
    return;
  }
  if (action === 'refresh-project-files') {
    clearProjectCache(selectedId);
    render();
    loadProjectDirectory(selectedId, '', true);
    return;
  }
  if (action === 'clear-project-search') {
    projectSearches.delete(selectedId);
    selectedProjectLines.delete(selectedId);
    render(false);
    return;
  }
  if (action === 'toggle-project-directory') {
    const key = projectDirectoryKey(selectedId, button.dataset.path);
    if (expandedProjectDirectories.has(key)) {
      expandedProjectDirectories.delete(key);
      render();
    } else {
      expandedProjectDirectories.add(key);
      render();
      loadProjectDirectory(selectedId, button.dataset.path);
    }
    return;
  }
  if (action === 'select-project-file') {
    selectedProjectFiles.set(selectedId, button.dataset.path);
    selectedProjectLines.delete(selectedId);
    render();
    loadProjectFile(selectedId, button.dataset.path);
    return;
  }
  if (action === 'select-project-search-result') {
    selectedProjectFiles.set(selectedId, button.dataset.path);
    if (button.dataset.line) selectedProjectLines.set(selectedId, Number(button.dataset.line));
    else selectedProjectLines.delete(selectedId);
    render();
    if (projectFileCache.has(projectDirectoryKey(selectedId, button.dataset.path))) {
      requestAnimationFrame(() => detailEl.querySelector('.project-code-line.search-hit')?.scrollIntoView({ block:'center' }));
    }
    loadProjectFile(selectedId, button.dataset.path);
    return;
  }
  if (action === 'commit-open') { document.querySelector('#commit-form [name=repoId]').value = id; commitDialog.showModal(); return; }
  if (action === 'search-clear') {
    commitSearches.delete(selectedId);
    render(false);
    return;
  }
  if (action === 'toggle-file-view') {
    fileViewMode = fileViewMode === 'list' ? 'tree' : 'list';
    localStorage.setItem('fileViewMode', fileViewMode);
    render();
    return;
  }
  if (action === 'toggle-file-diff') {
    const key = diffKey(selectedId, button.dataset.source, button.dataset.hash || '', button.dataset.path);
    if (expandedFileDiffs.has(key)) {
      expandedFileDiffs.delete(key);
      render();
    } else {
      expandedFileDiffs.add(key);
      render();
      loadFileDiff(selectedId, button.dataset.source, button.dataset.hash || '', button.dataset.path);
    }
    return;
  }
  if (action === 'toggle-branches') {
    branchesCollapsed = !branchesCollapsed;
    localStorage.setItem('branchesCollapsed', String(branchesCollapsed));
    render();
    return;
  }
  if (action === 'select-branch') {
    selectedBranchRefs.set(selectedId, button.dataset.ref);
    render();
    return;
  }
  if (action === 'select-commit') {
    selectedCommitHashes.set(selectedId, button.dataset.hash);
    render();
    loadCommitDetails(selectedId, button.dataset.hash);
    return;
  }
  if (action === 'select-worktree') {
    selectedCommitHashes.set(selectedId, button.dataset.view);
    render();
    return;
  }
  if (action === 'switch-open') {
    const repo = repos.find((item) => item.id === selectedId);
    const form = document.querySelector('#switch-form');
    form.reset();
    form.querySelector('[name=repoId]').value = selectedId;
    form.querySelector('[name=ref]').value = button.dataset.ref;
    form.querySelector('.form-error').textContent = '';
    document.querySelector('#switch-current').textContent = repo?.branch || '未知';
    document.querySelector('#switch-target').textContent = button.dataset.name;
    document.querySelector('#switch-type').textContent = button.dataset.kind === 'remote' ? '远程分支 · 将创建或使用本地 tracking 分支' : '本地分支';
    const warning = document.querySelector('#switch-warning');
    warning.textContent = repo?.changeCount ? `当前工作区有 ${repo.changeCount} 项未提交改动。` : '';
    warning.classList.toggle('hidden', !repo?.changeCount);
    switchDialog.showModal();
    return;
  }
  if (action === 'sync-branch-open') {
    const syncAction = button.dataset.syncAction;
    const isPush = syncAction === 'push';
    const form = document.querySelector('#sync-branch-form');
    form.reset();
    form.querySelector('[name=repoId]').value = selectedId;
    form.querySelector('[name=ref]').value = button.dataset.ref;
    form.querySelector('[name=action]').value = syncAction;
    form.querySelector('.form-error').textContent = '';
    document.querySelector('#sync-branch-title').textContent = `确认 ${isPush ? 'Push' : 'Pull'} 分支`;
    document.querySelector('#sync-branch-name').textContent = button.dataset.name;
    document.querySelector('#sync-branch-upstream').textContent = `Upstream: ${button.dataset.upstream}`;
    document.querySelector('#sync-branch-warning').textContent = isPush
      ? `这会将本地分支 ${button.dataset.name} 推送到 ${button.dataset.upstream}，并影响远程仓库及其他协作者。`
      : `这会先 Fetch，再将本地分支 ${button.dataset.name} fast-forward 到 ${button.dataset.upstream}；不会切换当前工作区。`;
    document.querySelector('#sync-branch-submit').textContent = `确认 ${isPush ? 'Push' : 'Pull'}`;
    document.querySelector('#sync-branch-submit').classList.toggle('danger-action', isPush);
    syncBranchDialog.showModal();
    return;
  }
  if (action === 'delete-branch-open') {
    const form = document.querySelector('#delete-branch-form');
    form.reset();
    form.querySelector('[name=repoId]').value = selectedId;
    form.querySelector('[name=ref]').value = button.dataset.ref;
    form.querySelector('.form-error').textContent = '';
    document.querySelector('#delete-branch-name').textContent = button.dataset.name;
    const remote = button.dataset.kind === 'remote';
    document.querySelector('#delete-branch-type').textContent = remote ? '远程分支' : '本地分支';
    document.querySelector('#delete-branch-warning').textContent = remote
      ? '这会删除远程仓库服务器上的分支，并影响其他协作者。此操作无法由本工具自动恢复。'
      : '这会强制删除本地分支，包括尚未合并的提交。删除后可能无法恢复。';
    deleteBranchDialog.showModal();
    return;
  }
  if (action === 'remove' && !confirm('从看板移除此仓库？本地文件不会被删除。')) return;
  button.disabled = true;
  try {
    if (action === 'remove') { await api(`/api/repos/${id}`, { method:'DELETE' }); branchCache.delete(id); clearProjectCache(id); selectedId = null; }
    else { await api(`/api/repos/${id}/${action}`, { method:'POST', body:'{}' }); branchCache.delete(id); }
    await refresh(true); toast(`${action} 完成`);
  } catch (error) { toast(error.message); button.disabled = false; }
};

detailEl.oninput = (event) => {
  if (event.target.matches('.commit-search-input')) {
    const current = commitSearches.get(selectedId) || { mode:'all', results:[], active:false, loading:false, error:'' };
    commitSearches.set(selectedId, { ...current, query:event.target.value, error:'' });
  } else if (event.target.matches('.project-search-input')) {
    const current = projectSearches.get(selectedId) || { mode:'all', results:[], active:false, loading:false, error:'' };
    projectSearches.set(selectedId, { ...current, query:event.target.value, error:'' });
  }
};

detailEl.onchange = (event) => {
  if (event.target.matches('[data-action="commit-limit"]')) {
    commitLimit = Number(event.target.value);
    localStorage.setItem('commitLimit', String(commitLimit));
    refresh();
    return;
  }
  if (event.target.matches('.commit-search-mode')) {
    const current = commitSearches.get(selectedId) || { query:'', results:[], active:false, loading:false, error:'' };
    commitSearches.set(selectedId, { ...current, mode:event.target.value, error:'' });
  } else if (event.target.matches('.project-search-mode')) {
    const current = projectSearches.get(selectedId) || { query:'', results:[], active:false, loading:false, error:'' };
    projectSearches.set(selectedId, { ...current, mode:event.target.value, error:'' });
  }
};

detailEl.onsubmit = (event) => {
  if (event.target.matches('.commit-search')) {
    event.preventDefault();
    searchRepositoryCommits(event.target.dataset.repoId);
  } else if (event.target.matches('.project-search')) {
    event.preventDefault();
    searchProjectFiles(event.target.dataset.repoId);
  }
};

window.addEventListener('resize', syncTerminalPosition);

let resizingProjectPanel = false;
detailEl.addEventListener('pointerdown', (event) => {
  const panel = event.target.closest('.project-browser:not(.collapsed)');
  if (!panel) return;
  const bounds = panel.getBoundingClientRect();
  resizingProjectPanel = event.clientY >= bounds.bottom - 20 && event.clientX >= bounds.right - 28;
});
window.addEventListener('pointerup', () => {
  if (!resizingProjectPanel) return;
  resizingProjectPanel = false;
  const panel = detailEl.querySelector('.project-browser:not(.collapsed)');
  if (!panel) return;
  projectPanelHeight = Math.max(180, Math.round(panel.getBoundingClientRect().height));
  localStorage.setItem('projectPanelHeight', String(projectPanelHeight));
});

document.querySelector('#commit-form').onsubmit = async (event) => {
  event.preventDefault(); const form = event.currentTarget; const values = Object.fromEntries(new FormData(form)); const error = form.querySelector('.form-error'); const button = form.querySelector('[type=submit]');
  error.textContent = ''; button.disabled = true;
  try { await api(`/api/repos/${values.repoId}/commit`, { method:'POST', body:JSON.stringify({ message:values.message }) }); form.reset(); commitDialog.close(); await refresh(true); toast('提交成功'); }
  catch (err) { error.textContent = err.message; }
  finally { button.disabled = false; }
};

document.querySelector('#switch-form').onsubmit = async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const values = Object.fromEntries(new FormData(form));
  const error = form.querySelector('.form-error');
  const button = form.querySelector('[type=submit]');
  error.textContent = ''; button.disabled = true;
  try {
    await api(`/api/repos/${values.repoId}/switch-branch`, { method:'POST', body:JSON.stringify({ ref:values.ref }) });
    clearGitViewCache(values.repoId);
    clearProjectCache(values.repoId);
    switchDialog.close();
    await refresh(true);
    toast(`已切换到 ${document.querySelector('#switch-target').textContent}`);
  } catch (err) { error.textContent = err.message; }
  finally { button.disabled = false; }
};

document.querySelector('#delete-branch-form').onsubmit = async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const values = Object.fromEntries(new FormData(form));
  const error = form.querySelector('.form-error');
  const button = form.querySelector('[type=submit]');
  error.textContent = ''; button.disabled = true;
  try {
    await api(`/api/repos/${values.repoId}/delete-branch`, { method:'POST', body:JSON.stringify({ ref:values.ref, force:values.ref.startsWith('refs/heads/') }) });
    branchCache.delete(values.repoId);
    selectedBranchRefs.delete(values.repoId);
    deleteBranchDialog.close();
    await refresh(true);
    toast('分支已删除');
  } catch (err) { error.textContent = err.message; }
  finally { button.disabled = false; }
};

document.querySelector('#sync-branch-form').onsubmit = async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const values = Object.fromEntries(new FormData(form));
  const error = form.querySelector('.form-error');
  const button = form.querySelector('[type=submit]');
  error.textContent = ''; button.disabled = true;
  try {
    await api(`/api/repos/${values.repoId}/${values.action}`, { method:'POST', body:JSON.stringify({ ref:values.ref }) });
    clearGitViewCache(values.repoId);
    selectedBranchRefs.set(values.repoId, values.ref);
    clearProjectCache(values.repoId);
    syncBranchDialog.close();
    await refresh(true);
    toast(`${values.action === 'push' ? 'Push' : 'Pull'} 完成`);
  } catch (err) { error.textContent = err.message; }
  finally { button.disabled = false; }
};

refresh();
setInterval(() => refresh(true), 10000);
