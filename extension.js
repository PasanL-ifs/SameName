'use strict';
const vscode  = require('vscode');
const fs      = require('fs');
const path    = require('path');
const bbApi   = require('./bbApi');

// ---------- helpers ----------
function escHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function readDotEnv(folder) {
  const p = path.join(folder, '.env');
  if (!fs.existsSync(p)) return null;
  const env = {};
  fs.readFileSync(p, 'utf8').split(/\r?\n/).forEach(line => {
    const m = line.match(/^([^#=\s][^=]*)=(.*)$/);
    if (m) env[m[1].trim()] = m[2].trim().replace(/^["']|["']$/g, '');
  });
  return env;
}

function loadConfig() {
  const folders = vscode.workspace.workspaceFolders || [];
  for (const f of folders) {
    const env = readDotEnv(f.uri.fsPath);
    if (!env) continue;
    if (env.BB_WORKSPACE && env.BB_REPO && env.BB_USERNAME && env.BB_APP_PASSWORD && env.BB_AUTHOR_UUID) {
      return {
        workspace:    env.BB_WORKSPACE,
        repo:         env.BB_REPO,
        username:     env.BB_USERNAME,
        appPassword:  env.BB_APP_PASSWORD,
        authorUuid:   env.BB_AUTHOR_UUID,
        targetBranch: env.BB_TARGET_BRANCH || 'master',
        minApprovals: Number(env.MIN_APPROVALS || 2),
        folder:       f.uri.fsPath,
      };
    }
  }
  return null;
}

function loadState(folder) {
  try {
    const p = path.join(folder, '.pr-automator-state.json');
    if (fs.existsSync(p)) {
      const s = JSON.parse(fs.readFileSync(p, 'utf8'));
      return {
        blocked:     s.blocked     || {},
        retryCounts: s.retryCounts || {},
        prLog:       s.prLog       || {},
        activePrId:  s.activePrId  || null,
      };
    }
  } catch { /* ignore */ }
  return { blocked: {}, retryCounts: {}, prLog: {}, activePrId: null };
}

function sortByQueue(prs, minApprovals) {
  return [...prs].sort((a, b) => {
    const aReviewed = a.approvals >= minApprovals ? 0 : 1;
    const bReviewed = b.approvals >= minApprovals ? 0 : 1;
    if (aReviewed !== bReviewed) return aReviewed - bReviewed;
    return a.id - b.id;
  });
}

function saveState(folder, state) {
  fs.writeFileSync(path.join(folder, '.pr-automator-state.json'), JSON.stringify(state, null, 2));
}

// ---------- WebviewView provider ----------
class PRMonitorProvider {
  constructor() {
    this._view       = null;
    this._timer      = null;
    this._statusBar  = null;
    this._onStatus   = null;  // callback(text)
  }

  resolveWebviewView(webviewView) {
    this._view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html   = this._loadingHtml();

    webviewView.webview.onDidReceiveMessage(msg => {
      switch (msg.command) {
        case 'refresh':  this.refresh(); break;
        case 'openPR':   vscode.env.openExternal(vscode.Uri.parse(msg.url)); break;
        case 'unblock':  this._unblock(msg.prId); break;
      }
    });

    this.refresh();
    this._timer = setInterval(() => this.refresh(), 60_000);
    webviewView.onDidDispose(() => clearInterval(this._timer));
  }

  async refresh() {
    if (!this._view) return;
    this._view.webview.postMessage({ command: 'refreshing' });

    const config = loadConfig();
    if (!config) {
      this._view.webview.html = this._errorHtml(
        'No .env found in workspace.<br>Open the PRAutoMator folder in Cursor and ensure .env is filled in.'
      );
      this._setStatus('$(git-pull-request) BB: not configured');
      return;
    }

    try {
      const [prs, state] = await Promise.all([
        bbApi.fetchPRData(config),
        Promise.resolve(loadState(config.folder)),
      ]);
      this._view.webview.html = this._renderHtml(prs, state, config);
      this._updateStatusBar(prs, state);
    } catch (e) {
      this._view.webview.html = this._errorHtml(`API error: ${escHtml(e.message)}`);
      this._setStatus('$(warning) BB: error');
    }
  }

  _unblock(prId) {
    const config = loadConfig();
    if (!config) return;
    const state = loadState(config.folder);
    delete state.blocked[prId];
    delete state.retryCounts[prId];
    if (state.prLog[prId]) delete state.prLog[prId];
    saveState(config.folder, state);
    vscode.window.showInformationMessage(`PR #${prId} unblocked — will be retried on next automator cycle.`);
    this.refresh();
  }

  _setStatus(text) {
    if (this._onStatus) this._onStatus(text);
  }

  _updateStatusBar(prs, state) {
    const blockedMap = state.blocked || {};
    const ready    = prs.filter(p => p.status === 'ready').length;
    const building = prs.filter(p => p.status === 'building').length;
    const blocked  = prs.filter(p => p.status === 'blocked' || blockedMap[p.id]).length;
    const parts    = [];
    if (ready)    parts.push(`${ready} ready`);
    if (building) parts.push(`${building} building`);
    if (blocked)  parts.push(`${blocked} blocked`);
    const label = parts.length ? parts.join(' · ') : `${prs.length} PRs`;
    this._setStatus(`$(git-pull-request) BB: ${label}`);
  }

  // ---------- HTML ----------
  _loadingHtml() {
    return `<!DOCTYPE html><html><body style="padding:16px;font-family:var(--vscode-font-family);color:var(--vscode-foreground)"><p style="opacity:.6">Loading…</p></body></html>`;
  }
  _errorHtml(msg) {
    return `<!DOCTYPE html><html><body style="padding:16px;font-family:var(--vscode-font-family);color:var(--vscode-foreground)"><p style="color:var(--vscode-errorForeground)">⚠ ${msg}</p></body></html>`;
  }

  _renderHtml(prs, state, config) {
    const blockedMap  = state.blocked     || {};
    const retryCounts = state.retryCounts || {};
    const prLog       = state.prLog       || {};

    const enriched = prs.map(pr => {
      const logEntry = prLog[String(pr.id)] || prLog[pr.id];
      return {
        ...pr,
        status: blockedMap[pr.id] ? 'blocked' : pr.status,
        blockedReason: blockedMap[pr.id] || logEntry?.detail || null,
        retries: retryCounts[pr.id] || 0,
        logStatus: logEntry?.status || null,
      };
    });

    const groups = {
      ready:    sortByQueue(enriched.filter(p => p.status === 'ready'), config.minApprovals),
      building: sortByQueue(enriched.filter(p => p.status === 'building'), config.minApprovals),
      failed:   sortByQueue(enriched.filter(p => p.status === 'failed'), config.minApprovals),
      blocked:  sortByQueue(enriched.filter(p => p.status === 'blocked'), config.minApprovals),
      waiting:  sortByQueue(enriched.filter(p => p.status === 'waiting'), config.minApprovals),
    };

    const ts = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    const card = pr => `
      <div class="card card-${pr.status}">
        <div class="card-top">
          <span class="pr-num">#${pr.id}</span>
          <span class="badge badge-${pr.status}">${{
            ready:    '✓ Ready',
            building: '⟳ Building',
            failed:   `✕ Failed${pr.retries ? ` ×${pr.retries}` : ''}`,
            blocked:  '⛔ Blocked',
            waiting:  '⏳ Waiting',
          }[pr.status]}</span>
          <span class="approvals">✓ ${pr.approvals}/${config.minApprovals}</span>
        </div>
        <div class="pr-title" title="${escHtml(pr.title)}">${escHtml(pr.title)}</div>
        <div class="pr-branch">⎇ ${escHtml(pr.branch)}</div>
        ${pr.blockedReason ? `<div class="pr-reason" title="${escHtml(pr.blockedReason)}">${escHtml(pr.blockedReason)}</div>` : ''}
        ${pr.logStatus === 'skipped_no_approvals' ? `<div class="pr-tasks">⏭ skipped — needs ${config.minApprovals} approvals</div>` : ''}
        ${pr.unresolvedTasks ? `<div class="pr-tasks">⚠ ${pr.unresolvedTasks} unresolved task(s)</div>` : ''}
        <div class="card-actions">
          <a class="link" onclick="openPR('${escHtml(pr.url)}')">Open ↗</a>
          ${pr.status === 'blocked' ? `<a class="link link-warn" onclick="unblockPR(${pr.id})">Unblock</a>` : ''}
        </div>
      </div>`;

    const section = (label, icon, cssKey, list) => list.length === 0 ? '' : `
      <div class="section">
        <div class="section-hdr hdr-${cssKey}">${icon} ${label} <span class="cnt">${list.length}</span></div>
        ${list.map(card).join('')}
      </div>`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);color:var(--vscode-foreground);background:var(--vscode-sideBar-background);padding:0 8px 16px}

  /* ── toolbar ── */
  .toolbar{display:flex;align-items:center;gap:6px;padding:8px 2px;border-bottom:1px solid var(--vscode-panel-border);margin-bottom:10px}
  .toolbar-title{font-weight:700;font-size:11px;text-transform:uppercase;letter-spacing:.06em;flex:1;opacity:.75}
  .toolbar-ts{font-size:10px;opacity:.45}
  .btn{background:none;border:none;cursor:pointer;color:var(--vscode-foreground);opacity:.65;font-size:13px;padding:2px 5px;border-radius:3px;line-height:1}
  .btn:hover{opacity:1;background:var(--vscode-toolbar-hoverBackground)}

  /* ── section ── */
  .section{margin-bottom:12px}
  .section-hdr{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;padding:3px 7px;border-radius:3px;margin-bottom:5px;display:flex;align-items:center;gap:5px}
  .cnt{background:rgba(255,255,255,.14);border-radius:9px;padding:0 6px;font-size:10px}
  .hdr-ready   {color:#4caf50;background:rgba(76,175,80,.12)}
  .hdr-building{color:#ff9800;background:rgba(255,152,0,.12)}
  .hdr-failed  {color:#ef5350;background:rgba(239,83,80,.12)}
  .hdr-blocked {color:#ec407a;background:rgba(236,64,122,.12)}
  .hdr-waiting {color:var(--vscode-foreground);background:var(--vscode-list-hoverBackground);opacity:.8}

  /* ── card ── */
  .card{background:var(--vscode-list-hoverBackground);border-left:3px solid transparent;border-radius:4px;padding:8px 10px;margin-bottom:5px}
  .card-ready   {border-color:#4caf50}
  .card-building{border-color:#ff9800}
  .card-failed  {border-color:#ef5350}
  .card-blocked {border-color:#ec407a}
  .card-waiting {border-color:#78909c}

  .card-top{display:flex;align-items:center;gap:5px;margin-bottom:4px}
  .pr-num{font-size:11px;font-weight:700;opacity:.6;min-width:32px}
  .approvals{font-size:10px;opacity:.55;margin-left:auto}

  .badge{font-size:10px;font-weight:700;padding:1px 5px;border-radius:3px}
  .badge-ready   {background:rgba(76,175,80,.2);color:#4caf50}
  .badge-building{background:rgba(255,152,0,.2);color:#ff9800}
  .badge-failed  {background:rgba(239,83,80,.2);color:#ef5350}
  .badge-blocked {background:rgba(236,64,122,.2);color:#ec407a}
  .badge-waiting {background:rgba(120,144,156,.2);color:#90a4ae}

  .pr-title{font-size:12px;line-height:1.35;margin-bottom:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .pr-branch{font-size:10px;opacity:.5;font-family:var(--vscode-editor-font-family);margin-bottom:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .pr-reason{font-size:10px;color:#ec407a;margin-bottom:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .pr-tasks{font-size:10px;color:#ff9800;margin-bottom:4px}

  .card-actions{display:flex;gap:8px}
  .link{font-size:11px;color:var(--vscode-textLink-foreground);cursor:pointer;text-decoration:none}
  .link:hover{text-decoration:underline}
  .link-warn{color:#ff9800}

  .empty{text-align:center;padding:28px 16px;opacity:.45;font-size:12px}
  .spin{display:inline-block;animation:spin .8s linear infinite}
  @keyframes spin{to{transform:rotate(360deg)}}
</style>
</head>
<body>
<div class="toolbar">
  <span class="toolbar-title">BB PR Monitor</span>
  <span class="toolbar-ts" id="ts">${ts}</span>
  <button class="btn" id="btn-refresh" onclick="doRefresh()" title="Refresh">↻</button>
</div>

${section('Ready to Merge', '✅', 'ready',    groups.ready)}
${section('Building',       '🔄', 'building', groups.building)}
${section('Failed',         '⚠️', 'failed',   groups.failed)}
${section('Blocked',        '🚫', 'blocked',  groups.blocked)}
${section('Waiting',        '⏳', 'waiting',  groups.waiting)}

${prs.length === 0 ? '<div class="empty">No open PRs under your account.</div>' : ''}

<script>
  const vscode = acquireVsCodeApi();
  function doRefresh() {
    document.getElementById('btn-refresh').textContent = '⟳';
    vscode.postMessage({ command: 'refresh' });
  }
  function openPR(url)    { vscode.postMessage({ command: 'openPR',  url }); }
  function unblockPR(id)  { vscode.postMessage({ command: 'unblock', prId: id }); }
  window.addEventListener('message', e => {
    if (e.data.command === 'refreshing') {
      const btn = document.getElementById('btn-refresh');
      if (btn) btn.textContent = '⟳';
    }
  });
</script>
</body>
</html>`;
  }
}

// ---------- activate ----------
function activate(context) {
  const provider = new PRMonitorProvider();

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('bbPrMonitor.panel', provider, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );

  // Status bar item (bottom bar)
  const bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  bar.tooltip = 'Bitbucket PR Monitor — click to refresh';
  bar.command  = 'bbPrMonitor.refresh';
  bar.text     = '$(git-pull-request) BB: loading…';
  bar.show();
  context.subscriptions.push(bar);

  provider._onStatus = text => { bar.text = text; };

  context.subscriptions.push(
    vscode.commands.registerCommand('bbPrMonitor.refresh', () => provider.refresh())
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
