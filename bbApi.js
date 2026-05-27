'use strict';
const https = require('https');

function get(url, username, password) {
  return new Promise((resolve, reject) => {
    const auth = Buffer.from(`${username}:${password}`).toString('base64');
    const req = https.get(url, {
      headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' },
    }, res => {
      let raw = '';
      res.on('data', c => (raw += c));
      res.on('end', () => {
        try { resolve(JSON.parse(raw)); }
        catch (e) { reject(new Error(`JSON parse error on ${url}: ${e.message}`)); }
      });
    });
    req.on('error', reject);
    req.setTimeout(15_000, () => { req.destroy(); reject(new Error('Request timed out')); });
  });
}

function sortPRQueue(prs, minApprovals) {
  return [...prs].sort((a, b) => {
    const aReviewed = a.approvals >= minApprovals ? 0 : 1;
    const bReviewed = b.approvals >= minApprovals ? 0 : 1;
    if (aReviewed !== bReviewed) return aReviewed - bReviewed;
    return a.id - b.id;
  });
}

async function fetchPRData(config) {
  const base = `https://api.bitbucket.org/2.0/repositories/${config.workspace}/${config.repo}`;
  const { username, appPassword, authorUuid, minApprovals } = config;

  const q = `state="OPEN" AND author.uuid="${authorUuid}"`;
  const fields = 'values.id,values.title,values.participants,values.source.branch.name,values.links.html.href';
  const listUrl = `${base}/pullrequests?q=${encodeURIComponent(q)}&sort=created_on&pagelen=50&fields=${encodeURIComponent(fields)}`;
  const listData = await get(listUrl, username, appPassword);
  const prs = listData.values || [];

  const results = await Promise.all(prs.map(async pr => {
    const [statusData, taskData] = await Promise.all([
      get(`${base}/pullrequests/${pr.id}/statuses?pagelen=50`, username, appPassword).catch(() => ({ values: [] })),
      get(`${base}/pullrequests/${pr.id}/tasks?pagelen=50`, username, appPassword).catch(() => ({ values: [] })),
    ]);

    const approvals = (pr.participants || []).filter(p => p.approved).length;
    const changesRequested = (pr.participants || []).some(p => p.state === 'changes_requested');
    const unresolvedTasks = (taskData.values || []).filter(t => t.state !== 'RESOLVED').length;

    // Latest build status per key
    const latestByKey = {};
    for (const s of (statusData.values || []).filter(s => s.type === 'build')) {
      const prev = latestByKey[s.key];
      if (!prev || new Date(s.updated_on) > new Date(prev.updated_on)) latestByKey[s.key] = s;
    }
    const builds = Object.values(latestByKey);
    const anyFailed     = builds.some(b => b.state === 'FAILED' || b.state === 'STOPPED');
    const anyInProgress = builds.some(b => b.state === 'INPROGRESS');
    const anyPassed     = builds.some(b => b.state === 'SUCCESSFUL');
    const noBuild       = builds.length === 0;

    let status;
    if (changesRequested)                                                         status = 'blocked';
    else if (anyInProgress)                                                       status = 'building';
    else if (anyFailed)                                                           status = 'failed';
    else if (anyPassed && approvals >= minApprovals && unresolvedTasks === 0)     status = 'ready';
    else                                                                           status = 'waiting';

    return {
      id: pr.id,
      title: pr.title,
      branch: pr.source.branch.name,
      url: pr.links.html.href,
      approvals,
      unresolvedTasks,
      changesRequested,
      noBuild,
      status,
    };
  }));

  return sortPRQueue(results, minApprovals);
}

module.exports = { fetchPRData };
