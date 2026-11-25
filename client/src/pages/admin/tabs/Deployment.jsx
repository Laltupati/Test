import React, { useCallback, useEffect, useMemo, useState } from 'react';

const FLOW = [
  { key: 'source', title: 'Source validation', detail: 'ZIP package and file intake checks' },
  { key: 'analysis', title: 'Source analysis', detail: 'Runtime, topology, startup and Azure dependency discovery' },
  { key: 'scan', title: 'Security scan', detail: 'Secrets and sensitive file checks with remediation export' },
  { key: 'infra', title: 'Infrastructure requirements', detail: 'Review and export proposed Azure resources and configuration' },
  { key: 'whatif', title: 'Bicep What-if', detail: 'Preview Azure changes without applying them' },
  { key: 'approve', title: 'Infrastructure approval', detail: 'Azure DevOps environment approval before provisioning' },
  { key: 'infra-deploy', title: 'Infrastructure deploy', detail: 'Create/resolve all required runtime dependencies' },
  { key: 'infra-verify', title: 'Infrastructure verification', detail: 'Validate resources, model, Search, settings and startup command' },
  { key: 'build', title: 'Build & application deploy', detail: 'Deploy code only after infrastructure is ready' },
  { key: 'smoke', title: 'Smoke test', detail: 'Post-deployment HTTP and dependency verification' },
];

const ACTIVE_STAGE = {
  scanning: 'scan',
  'security-gate': 'gate',
  analysis: 'analysis',
  'source-analysis': 'analysis',
  infrastructure: 'infra',
  planning: 'infra',
  provisioning: 'infra',
  build: 'build',
  deploying: 'build',
  'smoke-test': 'smoke',
};

const STATUS_LABELS = {
  'not-started': 'Not started',
  running: 'In progress',
  'waiting-decision': 'Security decision required',
  'configuration-required': 'Configuration required',
  'trigger-failed': 'Pipeline trigger failed',
  'remediation-required': 'Fix findings & re-upload',
  completed: 'Completed',
  failed: 'Failed',
  canceled: 'Canceled',
};

function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function normalizeApplicationName(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
}


function enabledServices(services = {}) {
  return Object.entries(services).filter(([, required]) => required).map(([name]) => name);
}

export default function Deployment({ adminFetch }) {
  const [readiness, setReadiness] = useState(null);
  const [history, setHistory] = useState([]);
  const [selectedFile, setSelectedFile] = useState(null);
  const [environment, setEnvironment] = useState('TEST');
  const [applicationName, setApplicationName] = useState('');
  const [applicationId, setApplicationId] = useState('');
  const [chargeCode, setChargeCode] = useState('');
  const [applicationService, setApplicationService] = useState('Member Firm - DEV');
  const [azureEnvironmentTag, setAzureEnvironmentTag] = useState('DEV');
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [waiverReasons, setWaiverReasons] = useState({});
  const [decisionBusy, setDecisionBusy] = useState('');

  const refresh = useCallback(async () => {
    try {
      const [readyRes, historyRes] = await Promise.all([
        adminFetch('/api/admin/deployment/readiness'),
        adminFetch('/api/admin/deployment/uploads'),
      ]);
      if (readyRes.ok) setReadiness(await readyRes.json());
      if (historyRes.ok) setHistory(await historyRes.json());
    } catch (err) {
      setError(err?.message || 'Unable to load deployment configuration.');
    }
  }, [adminFetch]);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 20000);
    return () => clearInterval(id);
  }, [refresh]);

  useEffect(() => {
    if (environment === 'PROD') {
      setAzureEnvironmentTag('PROD');
      setApplicationService((value) => (value === 'Member Firm - DEV' ? 'Member Firm - PROD' : value));
    } else {
      setAzureEnvironmentTag('DEV');
      setApplicationService((value) => (value === 'Member Firm - PROD' ? 'Member Firm - DEV' : value));
    }
  }, [environment]);

  const maxBytes = readiness?.maxUploadBytes || 25 * 1024 * 1024;
  const normalizedAppName = useMemo(() => normalizeApplicationName(applicationName), [applicationName]);
  const proposedWebAppName = normalizedAppName ? `ue-kgs-${normalizedAppName}` : 'ue-kgs-<application-name>';

  const chooseFile = (file) => {
    setMessage('');
    setError('');
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.zip')) {
      setError('Please upload a ZIP package.');
      return;
    }
    if (file.size > maxBytes) {
      setError(`File exceeds the ${formatSize(maxBytes)} upload limit.`);
      return;
    }
    setSelectedFile(file);
    if (!applicationName.trim()) {
      setApplicationName(normalizeApplicationName(file.name.replace(/\.zip$/i, '')));
    }
  };

  const validateGovernance = () => {
    if (!normalizedAppName) return 'Application Name is required.';
    if (!applicationId.trim()) return 'Application ID is required.';
    if (!chargeCode.trim()) return 'Charge Code is required.';
    if (!applicationService.trim()) return 'Application Service is required.';
    if (!['DEV', 'TEST', 'PROD'].includes(azureEnvironmentTag)) return 'Azure Environment Tag is invalid.';
    return '';
  };

  const upload = async () => {
    if (!selectedFile || uploading) return;
    const validationError = validateGovernance();
    if (validationError) {
      setError(validationError);
      return;
    }

    setUploading(true);
    setMessage('');
    setError('');
    try {
      const response = await adminFetch('/api/admin/deployment/upload', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/zip',
          'X-Upload-Filename': selectedFile.name,
          'X-Target-Environment': environment,
          'X-Application-Name': normalizedAppName,
          'X-Application-Id': applicationId.trim(),
          'X-Charge-Code': chargeCode.trim(),
          'X-Application-Service': applicationService.trim(),
          'X-Azure-Environment-Tag': azureEnvironmentTag,
        },
        body: selectedFile,
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `Upload failed (${response.status}).`);
      setMessage(data.message || `${data.filename || selectedFile.name} accepted. Proposed Web App: ${data.proposedWebAppName || proposedWebAppName}.`);
      setSelectedFile(null);
      await refresh();
    } catch (err) {
      setError(err?.message || 'Upload failed.');
      await refresh();
    } finally {
      setUploading(false);
    }
  };

  const exportInfrastructureReport = async (record) => {
    setError('');
    try {
      const response = await adminFetch(`/api/admin/deployment/${record.uploadId}/infrastructure-report.xls`);
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || 'Unable to export infrastructure report.');
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `infrastructure-requirements-${record.applicationName || 'application'}-${record.uploadId}.xls`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err?.message || 'Infrastructure report export failed.');
    }
  };

  const exportSecurityReport = async (record) => {
    setError('');
    try {
      const response = await adminFetch(`/api/admin/deployment/${record.uploadId}/security-report.xls`);
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || 'Unable to export security report.');
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `security-findings-${record.applicationName || 'application'}-${record.uploadId}.xls`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err?.message || 'Security report export failed.');
    }
  };

  const submitDecision = async (uploadRecord, decision) => {
    const reason = waiverReasons[uploadRecord.uploadId] || '';
    if (decision === 'continue' && reason.trim().length < 10) {
      setError('For a waiver, enter a reason with at least 10 characters.');
      return;
    }
    setDecisionBusy(uploadRecord.uploadId);
    setError('');
    try {
      const response = await adminFetch(`/api/admin/deployment/decision/${uploadRecord.uploadId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision, reason }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'Unable to submit decision.');
      setMessage(decision === 'continue' ? 'Waiver decision recorded.' : 'Remediation selected. Fix findings and upload a new source revision.');
      await refresh();
    } catch (err) {
      setError(err?.message || 'Decision submission failed.');
    } finally {
      setDecisionBusy('');
    }
  };

  const stats = useMemo(() => ({
    uploads: history.length,
    active: history.filter((item) => ['running', 'waiting-decision'].includes(item.pipelineStatus)).length,
    complete: history.filter((item) => item.pipelineStatus === 'completed').length,
  }), [history]);

  const stageState = (stage, index, record) => {
    const current = ACTIVE_STAGE[record.pipelineStage];
    if (stage.key === 'source') return 'done';
    if (stage.key === 'analysis') return record.sourceAnalysis ? 'done' : current === 'analysis' ? 'active' : 'pending';
    if (stage.key === 'scan') return record.scanSummary ? 'done' : current === 'scan' ? 'active' : 'pending';
    if (stage.key === 'infra') return record.infrastructureRequirements ? 'done' : current === 'infra' ? 'active' : 'pending';
    if (stage.key === 'whatif') return record.whatIfStatus === 'completed' ? 'done' : current === 'whatif' ? 'active' : 'pending';
    if (stage.key === 'approve') return record.infrastructureApproval === 'approved' ? 'done' : current === 'approve' ? 'active' : 'pending';
    if (stage.key === 'infra-deploy') return record.infrastructureDeployment?.status === 'succeeded' ? 'done' : current === 'infra-deploy' ? 'active' : record.infrastructureDeployment?.status === 'failed' ? 'blocked' : 'pending';
    if (stage.key === 'infra-verify') return record.infrastructureValidation?.ready ? 'done' : current === 'infra-verify' ? 'active' : 'pending';
    if (stage.key === 'build') return record.deploymentResult?.appName ? 'done' : current === 'build' ? 'active' : 'pending';
    if (stage.key === 'smoke') return record.deploymentResult?.status === 'succeeded' ? 'done' : record.deploymentResult?.status === 'failed' ? 'blocked' : current === 'smoke' ? 'active' : 'pending';
    return 'pending';
  };

  return (
    <div className="ad-deployment-page">
      <div className="ad-page-header">
        <div>
          <h1 className="ad-page-title">Deployment</h1>
          <p className="ad-page-subtitle">Governed application intake, Azure discovery and reuse-before-create infrastructure planning.</p>
        </div>
        <button type="button" className="ad-deployment-refresh" onClick={refresh} disabled={uploading}>↻ Refresh</button>
      </div>

      <div className="ad-deployment-banner">
        <div className="ad-deployment-banner-icon">⇪</div>
        <div>
          <strong>KGS Infra Deployment + DevSecOps Pipeline</strong>
          <p>Collect governance metadata, validate source intake, discover existing Azure resources, and generate a KGS-compliant infrastructure plan before provisioning.</p>
        </div>
      </div>

      <div className="ad-deployment-stat-grid">
        <div className="ad-deployment-stat"><span>Source uploads</span><strong>{stats.uploads}</strong><small>Recent packages</small></div>
        <div className="ad-deployment-stat"><span>Azure DevOps</span><strong className={readiness?.pipelineConfigured ? 'configured' : 'not-configured'}>{readiness?.pipelineConfigured ? 'Connected' : 'Not configured'}</strong><small>Pipeline trigger readiness</small></div>
        <div className="ad-deployment-stat"><span>Active runs</span><strong>{stats.active}</strong><small>Running or awaiting a decision</small></div>
      </div>

      <div className="ad-deployment-main-grid">
        <section className="ad-deployment-card">
          <div className="ad-deployment-card-header"><div><h2>Upload Application Source</h2><p>Provide the ZIP and mandatory KGS governance metadata.</p></div><span className="ad-deployment-badge">INTAKE</span></div>

          <div className={`ad-deployment-dropzone${dragging ? ' dragging' : ''}${selectedFile ? ' has-file' : ''}`} onDragOver={(event) => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={(event) => { event.preventDefault(); setDragging(false); chooseFile(event.dataTransfer.files?.[0]); }}>
            <div className="ad-deployment-upload-icon">↑</div><strong>Drag and drop your application ZIP here</strong><span>or choose a file from your computer</span>
            <label className="ad-deployment-browse">Browse files<input type="file" accept=".zip,application/zip" onChange={(event) => chooseFile(event.target.files?.[0])} /></label>
            <small>ZIP only · Maximum {formatSize(maxBytes)}</small>
          </div>

          {selectedFile && <div className="ad-deployment-file-chip"><span>▣</span><div><b>{selectedFile.name}</b><small>{formatSize(selectedFile.size)}</small></div><button type="button" aria-label="Remove file" onClick={() => setSelectedFile(null)}>×</button></div>}

          <div className="ad-deployment-options">
            <label htmlFor="deployment-app-name">Application Name *</label>
            <input id="deployment-app-name" value={applicationName} onChange={(event) => setApplicationName(event.target.value)} placeholder="bca" maxLength={40} />
            <small>Proposed Web App: <strong>{proposedWebAppName}</strong></small>

            <label htmlFor="deployment-app-id">Application ID *</label>
            <input id="deployment-app-id" value={applicationId} onChange={(event) => setApplicationId(event.target.value)} placeholder="999999" maxLength={64} />

            <label htmlFor="deployment-charge-code">Charge Code *</label>
            <input id="deployment-charge-code" value={chargeCode} onChange={(event) => setChargeCode(event.target.value)} placeholder="MFIN35" maxLength={64} />

            <label htmlFor="deployment-service">Application Service *</label>
            <input id="deployment-service" value={applicationService} onChange={(event) => setApplicationService(event.target.value)} placeholder="Member Firm - DEV" maxLength={128} />

            <label htmlFor="deployment-env">Target environment</label>
            <select id="deployment-env" value={environment} onChange={(event) => setEnvironment(event.target.value)}><option value="DEV">Development</option><option value="TEST">Test</option><option value="PROD">Production</option></select>

            <label htmlFor="deployment-tag-env">Azure Environment tag</label>
            <select id="deployment-tag-env" value={azureEnvironmentTag} onChange={(event) => setAzureEnvironmentTag(event.target.value)}><option value="DEV">DEV</option><option value="TEST">TEST</option><option value="PROD">PROD</option></select>
            <p>TEST defaults to the DEV governance tag in the current DEV subscription. Production changes require Azure DevOps approval policy.</p>
          </div>

          <button type="button" className="ad-deployment-upload-button" disabled={!selectedFile || uploading} onClick={upload}>{uploading ? 'Uploading & triggering pipeline…' : 'Upload & Start Deployment'}</button>
          {message && <div className="ad-deployment-feedback success" role="status">✓ {message}</div>}
          {error && <div className="ad-deployment-feedback error" role="alert">! {error}</div>}
        </section>

        <section className="ad-deployment-card">
          <div className="ad-deployment-card-header"><div><h2>Automated Workflow</h2><p>Live stages for the selected deployment run</p></div></div>
          {history[0] ? <div className="ad-deployment-workflow">{FLOW.map((stage, index) => { const state = stageState(stage, index, history[0]); return <div className={`ad-deployment-stage ad-deployment-stage-${state}`} key={stage.key}><div className="ad-deployment-stage-number">{state === 'done' ? '✓' : String(index + 1).padStart(2, '0')}</div><div><strong>{stage.title}</strong><span>{stage.detail}</span></div><span className="ad-deployment-stage-state">{state === 'done' ? 'Complete' : state === 'active' ? 'In progress' : state === 'blocked' ? 'Blocked' : 'Pending'}</span></div>; })}</div> : <div className="ad-deployment-empty">Upload a ZIP to start the workflow.</div>}
        </section>
      </div>

      <section className="ad-deployment-card ad-deployment-history-card">
        <div className="ad-deployment-card-header"><div><h2>Recent Uploads</h2><p>Deployment records, governance metadata and decisions</p></div></div>
        {history.length === 0 ? <div className="ad-deployment-empty">No source packages uploaded yet.</div> : <div className="ad-deployment-history-list">{history.map((item) => <div className="ad-deployment-history-row ad-deployment-history-row-expanded" key={item.uploadId}><div className="ad-deployment-history-icon">ZIP</div><div className="ad-deployment-history-details"><strong>{item.filename}</strong><span>{new Date(item.createdAt).toLocaleString()} · {formatSize(item.sizeBytes)}</span><small>Application: {item.applicationName || '—'} · Proposed Web App: {item.proposedWebAppName || '—'}</small><small>Application ID: {item.applicationId || '—'} · Charge Code: {item.chargeCode || '—'}</small><small>Application Service: {item.applicationService || '—'} · Environment tag: {item.azureEnvironmentTag || '—'}</small><small>Target: {item.targetEnvironment || 'DEV'} · Status: {STATUS_LABELS[item.pipelineStatus] || item.pipelineStatus}</small>{item.pipelineStage && <small>Current stage: {item.pipelineStage} — {item.pipelineMessage}</small>}{item.pipelineRunUrl && <a href={item.pipelineRunUrl} target="_blank" rel="noreferrer">Open Azure DevOps run ↗</a>}{item.deploymentResult?.appUrl && <a href={item.deploymentResult.appUrl} target="_blank" rel="noreferrer">Open deployed app ↗</a>}{item.sourceAnalysis && <div className="ad-deployment-findings">
  <strong>Code-derived infrastructure recommendation:</strong>
  <div>Runtime: {item.sourceAnalysis.runtime?.backend || 'Unknown'}{item.sourceAnalysis.runtime?.frontend ? ` + ${item.sourceAnalysis.runtime.frontend}` : ''} · OS: {item.sourceAnalysis.runtime?.operatingSystem || 'Unknown'}</div>
  <div>Node: {item.sourceAnalysis.runtime?.nodeVersion || 'N/A'} · Python: {item.sourceAnalysis.runtime?.pythonVersion || 'N/A'}</div>
  <div>App Service SKU: {item.sourceAnalysis.sizing?.recommendedTestSku || 'Review required'} · Confidence: {item.sourceAnalysis.sizing?.confidence || 'low'}</div>
  <div>Recommended LLM: {item.sourceAnalysis.ai?.recommendedModel || 'Not required/detected'}{item.sourceAnalysis.ai?.recommendedEmbeddingModel ? ` · Embedding: ${item.sourceAnalysis.ai.recommendedEmbeddingModel}` : ''}</div>
  <div>Azure services: {enabledServices(item.sourceAnalysis.azureServices).join(', ') || 'No additional service detected'}</div>
  <small>{item.sourceAnalysis.ai?.rationale}</small>
</div>}
{item.scanSummary && <div className="ad-deployment-findings">
  <div><strong>Security findings:</strong> {Object.entries(item.scanSummary.counts || {}).map(([severity, count]) => `${severity}: ${count}`).join(' · ')}</div>
  <div>Security status: <strong>{item.scanSummary.gate === 'passed' ? 'No Critical/High findings' : 'Findings require remediation review; infrastructure planning continues'}</strong></div>
  {(item.scanSummary.findings || []).map((finding, findingIndex) => <div className="ad-deployment-finding-detail" key={`${item.uploadId}-finding-${findingIndex}`}>
    <div><b>{finding.severity}</b> · {finding.scanner} · {finding.title}</div>
    <small>Affected file: {finding.file || 'Not recorded'}{finding.line ? ` · Line: ${finding.line}` : ''}</small>
    <small>Risk: {finding.risk || 'Review the finding and affected source.'}</small>
    <small>Recommended fix: {finding.recommendation || 'Remove the insecure content, rotate exposed credentials, and re-scan.'}</small>
  </div>)}
  <button type="button" className="ad-deployment-browse" onClick={() => exportSecurityReport(item)}>Export Security Findings to Excel</button>
</div>}</div><span className={`ad-deployment-status-pill ${item.pipelineStatus || 'pending'}`}>{STATUS_LABELS[item.pipelineStatus] || item.pipelineStatus || 'Pending'}</span></div>)}</div>}
      </section>

      <div className="ad-deployment-integration-note"><strong>Integration status:</strong> {readiness?.pipelineConfigured ? 'Azure DevOps orchestration is connected. Current restricted-network mode supports governance intake, pipeline triggering, Azure inventory discovery, and infrastructure planning.' : 'Configure AZDO_ORG_URL, AZDO_PROJECT, AZDO_PIPELINE_ID, and AZDO_PAT to enable pipeline orchestration.'} Source analysis and security findings now run locally before Azure infrastructure planning. Findings are exported with exact issue/risk/remediation and do not stop planning; provisioning remains approval-controlled. Full dependency/SAST tooling, build and live deployment still require an approved source-transfer path accessible to the hosted build agent.</div>
    </div>
  );
}
