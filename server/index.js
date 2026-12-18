const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { useCases, systemHealth, monitoringData, executionStats } = require('./data');
const adminHealth = require('./adminHealth');
const costMetrics = require('./costMetrics');
const azureLogs = require('./azureLogs');
const { requireEntraAuth, allowedEmailsCount } = require('./entraAuth');

const app = express();

// Admin Panel Deployment only: no inbound callbacks or source transfer from Azure DevOps.
// The App Service quarantines and validates the ZIP, triggers Azure DevOps outbound,
// and polls Azure DevOps for run status. Live deployment stays disabled by network policy.
const DEPLOY_UPLOAD_LIMIT_BYTES = Math.max(1, Number(process.env.DEPLOY_UPLOAD_LIMIT_MB || 25)) * 1024 * 1024;
const DEPLOY_QUARANTINE_DIR = process.env.DEPLOY_QUARANTINE_DIR || path.join(os.tmpdir(), 'genai-admin-deployment-quarantine');
const DEPLOY_METADATA_PATH = path.join(DEPLOY_QUARANTINE_DIR, 'metadata.json');
const DEPLOY_UPLOAD_RETENTION_MS = Math.max(1, Number(process.env.DEPLOY_UPLOAD_RETENTION_HOURS || 24)) * 60 * 60 * 1000;
const deploymentUploads = [];

fs.mkdirSync(DEPLOY_QUARANTINE_DIR, { recursive: true, mode: 0o700 });

function persistDeployments() {
  try {
    const tempPath = `${DEPLOY_METADATA_PATH}.tmp`;
    const metadata = deploymentUploads.map(({ filePath, ...record }) => record);
    fs.writeFileSync(tempPath, JSON.stringify(metadata, null, 2), { mode: 0o600 });
    fs.renameSync(tempPath, DEPLOY_METADATA_PATH);
  } catch (error) {
    console.error('[AdminDeployment] Metadata save failed', error.message);
  }
}

function loadDeploymentMetadata() {
  try {
    const records = JSON.parse(fs.readFileSync(DEPLOY_METADATA_PATH, 'utf8'));
    if (!Array.isArray(records)) return;
    for (const metadata of records) {
      const uploadId = String(metadata?.uploadId || '');
      if (!uploadId || deploymentUploads.some((item) => item.uploadId === uploadId)) continue;
      const filePath = path.join(DEPLOY_QUARANTINE_DIR, `${uploadId}.zip`);
      if (fs.existsSync(filePath)) deploymentUploads.push({ ...metadata, filePath });
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('[AdminDeployment] Metadata load failed', error.message);
  }
}

loadDeploymentMetadata();

function findDeployment(id) {
  const uploadId = String(id || '');
  let record = deploymentUploads.find((item) => item.uploadId === uploadId);
  if (!record) {
    loadDeploymentMetadata();
    record = deploymentUploads.find((item) => item.uploadId === uploadId);
  }
  return record || null;
}


const ANALYSIS_TEXT_EXTENSIONS = new Set([
  '.js', '.jsx', '.ts', '.tsx', '.json', '.py', '.toml', '.txt', '.md',
  '.yml', '.yaml', '.bicep', '.tf', '.env', '.ini', '.cfg', '.properties', '.sh'
]);

function listZipEntries(zipPath) {
  const output = execFileSync('unzip', ['-Z1', zipPath], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    timeout: 30000,
  });
  return output.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
}

function readZipText(zipPath, entry) {
  try {
    return execFileSync('unzip', ['-p', zipPath, entry], {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
      timeout: 10000,
    }).slice(0, 750000);
  } catch {
    return '';
  }
}


function securityRemediation(title, scanner) {
  const value = `${scanner} ${title}`.toLowerCase();
  if (value.includes('environment file')) return {
    risk: 'Environment files commonly expose API keys, connection strings, tenant information, credentials, and internal endpoints.',
    recommendation: 'Remove .env/.env.* from the ZIP and repository, keep only .env.example placeholders, rotate every exposed credential, store secrets in Azure Key Vault or secret App Service settings, and re-scan the rebuilt package.',
  };
  if (value.includes('private key') || value.includes('certificate')) return {
    risk: 'An exposed private key or certificate can enable authentication, signing, decryption, or service impersonation.',
    recommendation: 'Remove the key/certificate from source and package, revoke and replace it, store the replacement in Azure Key Vault, grant access through Managed Identity/RBAC, and re-scan.',
  };
  if (value.includes('connection string')) return {
    risk: 'A hard-coded connection string can provide direct access to databases or Azure services.',
    recommendation: 'Rotate the credential, remove it from source and Git history, store it in Azure Key Vault or a secret App Service setting, use Managed Identity where supported, and re-scan.',
  };
  if (value.includes('api key')) return {
    risk: 'A hard-coded API key can be copied and used outside the application, causing unauthorized access or cost exposure.',
    recommendation: 'Revoke/rotate the key, remove it from source and history, store the replacement in Azure Key Vault, prefer Managed Identity/RBAC, and re-scan.',
  };
  if (value.includes('token') || value.includes('pat')) return {
    risk: 'A hard-coded bearer token or PAT can allow impersonation within the token scopes.',
    recommendation: 'Revoke the token immediately, issue a least-privilege replacement with expiry, remove it from source/Git history, store it in Key Vault or Azure DevOps secret variables, and re-scan.',
  };
  return {
    risk: 'The finding can expose application data, credentials, or deployment integrity.',
    recommendation: 'Review the affected file and detector, remove the insecure content, rotate any possibly exposed credential, use managed identity/secret storage, and re-scan.',
  };
}

function xmlEscape(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function buildSecurityExcelXml(record) {
  const summary = record.scanSummary || { counts: {}, findings: [], gate: 'unknown' };
  const findings = Array.isArray(summary.findings) ? summary.findings : [];
  const row = (cells) => `<Row>${cells.map((value) => `<Cell><Data ss:Type="String">${xmlEscape(value)}</Data></Cell>`).join('')}</Row>`;
  const detailRows = findings.length
    ? findings.map((finding, index) => row([
        `F-${String(index + 1).padStart(3, '0')}`,
        finding.severity || '',
        finding.scanner || '',
        finding.title || '',
        finding.file || '',
        finding.line || '',
        finding.risk || securityRemediation(finding.title, finding.scanner).risk,
        finding.recommendation || securityRemediation(finding.title, finding.scanner).recommendation,
        finding.gateImpact || (['CRITICAL', 'HIGH'].includes(finding.severity) ? 'Requires remediation/approval before provisioning; infrastructure planning may continue.' : 'Review'),
        finding.status || 'Open',
      ])).join('')
    : row(['', '', '', 'No detailed findings were recorded', '', '', '', 'No remediation required', '', 'Clear']);
  return `<?xml version="1.0"?><?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
<Styles><Style ss:ID="Header"><Font ss:Bold="1" ss:Color="#FFFFFF"/><Interior ss:Color="#0B3B8F" ss:Pattern="Solid"/></Style></Styles>
<Worksheet ss:Name="Summary"><Table>
${row(['Security Findings Export', ''])}
${row(['Application', record.applicationName || ''])}${row(['Source package', record.filename || ''])}${row(['Upload ID', record.uploadId || ''])}${row(['Target Environment', record.targetEnvironment || ''])}${row(['Security Gate', summary.gate || 'unknown'])}
${row(['Critical', summary.counts?.CRITICAL || 0])}${row(['High', summary.counts?.HIGH || 0])}${row(['Medium', summary.counts?.MEDIUM || 0])}${row(['Low', summary.counts?.LOW || 0])}
${row(['Infrastructure planning', 'Allowed. Findings are advisory for planning; provisioning must remain approval-controlled.'])}
</Table></Worksheet>
<Worksheet ss:Name="Findings"><Table>
<Row ss:StyleID="Header">${['Finding ID','Severity','Scanner','Exact issue','Affected file','Line','Why this is a risk','Recommended remediation','Gate impact','Status'].map((v)=>`<Cell><Data ss:Type="String">${v}</Data></Cell>`).join('')}</Row>
${detailRows}
</Table></Worksheet></Workbook>`;
}

function buildInfrastructureExcelXml(record) {
  const analysis = record.sourceAnalysis || {};
  const runtime = analysis.runtime || {};
  const sizing = analysis.sizing || {};
  const topology = analysis.topology || {};
  const startup = analysis.startup || {};
  const services = analysis.azureServices || {};
  const envVars = Array.isArray(analysis.environmentVariables) ? analysis.environmentVariables : [];
  const row = (cells) => `<Row>${cells.map((value) => `<Cell><Data ss:Type="String">${xmlEscape(value)}</Data></Cell>`).join('')}</Row>`;
  const resourceRows = [
    ['Resource Group','Yes','CREATE',record.infrastructurePlan?.resourceGroupName || 'GO-RG-M-DEV-INC-KGS-OAI31+','Automated after approval'],
    ['App Service Plan','Yes','REUSE compatible P1v3 else CREATE','P1v3','Automated after approval'],
    ['Web App(s)','Yes','CREATE',topology.mode === 'frontend-backend' ? `${record.proposedWebAppName}frontend; ${record.proposedWebAppName}backend` : record.proposedWebAppName,'Automated after approval'],
    ['Startup command','Yes','CONFIGURE',startup.command || 'Needs review','Automated after approval'],
    ['Azure OpenAI / LLM',services.azureOpenAI ? 'Yes' : 'No',services.azureOpenAI ? 'REUSE exact compatible model/version else CREATE' : 'SKIP',analysis.ai?.recommendedModel || '','Required before application deploy'],
    ['Embedding deployment',analysis.ai?.embeddingRequired ? 'Yes' : 'No',analysis.ai?.embeddingRequired ? 'REUSE exact compatible deployment else CREATE' : 'SKIP',analysis.ai?.recommendedEmbeddingModel || '','Required before application deploy'],
    ['Azure AI Search',services.aiSearch ? 'Yes' : 'No',services.aiSearch ? 'CREATE NEW' : 'SKIP',services.aiSearch ? 'New service + index + vector configuration' : '','Required before application deploy'],
    ['Key Vault',services.keyVault || envVars.some((v) => v.secret) ? 'Yes' : 'No','REUSE EXISTING ONLY','No new Key Vault','Must resolve required secrets'],
    ['Application Insights','No','SKIP','Future phase','Not provisioned'],
  ];
  const envRows = envVars.length ? envVars.map((item) => [item.name, item.target || 'backend', item.phase || 'runtime', item.secret ? 'Secret' : 'Configuration', item.value || '', item.source || '', item.provisioning, item.status || '']) : [['None detected','','','']];
  return `<?xml version="1.0"?><?mso-application progid="Excel.Sheet"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Styles><Style ss:ID="Header"><Font ss:Bold="1" ss:Color="#FFFFFF"/><Interior ss:Color="#0B3B8F" ss:Pattern="Solid"/></Style></Styles><Worksheet ss:Name="Summary"><Table>${row(['Infrastructure Requirements',''])}${row(['Application',record.applicationName])}${row(['Application_ID',record.applicationId])}${row(['Target Environment',record.targetEnvironment])}${row(['Application_Service',record.applicationService])}${row(['Charge_Code',record.chargeCode])}${row(['Environment Tag',record.azureEnvironmentTag])}${row(['Topology',topology.mode || 'Unknown'])}${row(['Operating System',runtime.operatingSystem || 'Unknown'])}${row(['Backend Runtime',runtime.backend || 'Unknown'])}${row(['Code-derived minimum SKU',sizing.minimumSku || 'Unknown'])}${row(['Deployment policy SKU','P1v3'])}${row(['Startup Command',startup.command || 'Needs review'])}${row(['Startup Confidence',startup.confidence || 'low'])}</Table></Worksheet><Worksheet ss:Name="Azure Resources"><Table><Row ss:StyleID="Header">${['Resource','Required','Action','Configuration','Gate'].map((v)=>`<Cell><Data ss:Type="String">${v}</Data></Cell>`).join('')}</Row>${resourceRows.map(row).join('')}</Table></Worksheet><Worksheet ss:Name="Environment Variables"><Table><Row ss:StyleID="Header">${['Name','Target App','Phase','Classification','Proposed Value','Source','Azure Action','Status'].map((v)=>`<Cell><Data ss:Type="String">${v}</Data></Cell>`).join('')}</Row>${envRows.map(row).join('')}</Table></Worksheet><Worksheet ss:Name="Security Findings"><Table><Row ss:StyleID="Header">${['Severity','Scanner','Issue','Affected File','Risk','Recommendation','Status'].map((v)=>`<Cell><Data ss:Type="String">${v}</Data></Cell>`).join('')}</Row>${(record.scanSummary?.findings || []).map((finding) => row([finding.severity || '', finding.scanner || '', finding.title || '', finding.file || '', finding.risk || '', finding.recommendation || '', finding.status || 'Open'])).join('') || row(['','','No findings','','','','Clear'])}</Table></Worksheet></Workbook>`;
}

function analyzeDeploymentZip(zipPath) {
  const entries = listZipEntries(zipPath);
  if (!entries.length) throw new Error('ZIP contains no files');
  if (entries.length > 5000) throw new Error('ZIP contains too many files for safe analysis');
  const unsafeEntry = entries.find((entry) => entry.startsWith('/') || entry.includes('../') || entry.includes('..\\'));
  if (unsafeEntry) throw new Error(`Unsafe ZIP path detected: ${unsafeEntry}`);

  const lowerEntries = entries.map((entry) => entry.toLowerCase());
  const textFiles = entries.filter((entry) => {
    const extension = path.extname(entry).toLowerCase();
    const base = path.basename(entry).toLowerCase();
    return ANALYSIS_TEXT_EXTENSIONS.has(extension) || ['dockerfile', 'procfile', 'startup', 'startup.sh', 'start.sh', 'run.sh'].includes(base);
  }).slice(0, 1000);
  const textByFile = Object.fromEntries(textFiles.map((entry) => [entry, readZipText(zipPath, entry)]));
  const corpus = Object.entries(textByFile).map(([name, text]) => `\n--- ${name} ---\n${text}`).join('\n').slice(0, 8 * 1024 * 1024);
  const lower = corpus.toLowerCase();
  const evidence = [];
  const addEvidence = (category, message) => evidence.push({ category, message });

  const hasPackageJson = lowerEntries.some((entry) => entry.endsWith('package.json'));
  const hasRequirements = lowerEntries.some((entry) => entry.endsWith('requirements.txt'));
  const hasPyproject = lowerEntries.some((entry) => entry.endsWith('pyproject.toml'));
  const hasDockerfile = lowerEntries.some((entry) => path.basename(entry).toLowerCase() === 'dockerfile');
  const hasWindowsProject = lowerEntries.some((entry) => entry.endsWith('.csproj') || entry.endsWith('.sln')) && /net4[0-9]|windowsdesktop|system\.drawing|microsoft\.win32/.test(lower);
  const react = /["']react["']\s*:|from\s+["']react["']/.test(lower);
  const fastapi = /fastapi|uvicorn|gunicorn/.test(lower);
  const expressApp = /["']express["']\s*:|require\(["']express["']\)/.test(lower);
  const flaskApp = /from\s+flask\s+import\s+flask|flask\.flask|flask\s*\(/.test(lower);
  const djangoApp = /django|manage\.py|wsgi\.py/.test(lower);
  const streamlitApp = /streamlit|st\.(title|header|write|set_page_config)/.test(lower);
  const gradioApp = /gradio|gr\.(interface|blocks)/.test(lower);
  const chainlitApp = /chainlit|@cl\.on_(message|chat_start)/.test(lower);
  const dashApp = /from\s+dash\s+import|dash\.dash|dash\s*\(/.test(lower);
  if (react) addEvidence('runtime', 'React usage detected in source/dependencies.');
  if (fastapi) addEvidence('runtime', 'FastAPI/Uvicorn/Gunicorn pattern detected.');
  if (expressApp) addEvidence('runtime', 'Express usage detected.');
  if (hasDockerfile) addEvidence('runtime', 'Dockerfile detected.');
  if (hasWindowsProject) addEvidence('runtime', 'Windows/.NET Framework-specific evidence detected.');

  const nodeVersion = (corpus.match(/["']node["']\s*:\s*["'][^0-9]*([0-9]+(?:\.[0-9]+)?)/i) || [])[1] || null;
  const pythonVersion = (corpus.match(/python(?:_version)?\s*[=:"' ]+([0-9]+\.[0-9]+)/i) || [])[1] || null;
  const backend = fastapi ? 'FastAPI' : flaskApp ? 'Flask' : djangoApp ? 'Django' : streamlitApp ? 'Streamlit' : gradioApp ? 'Gradio' : dashApp ? 'Dash' : expressApp ? 'Express' : (hasRequirements || hasPyproject) ? 'Python' : hasPackageJson ? 'Node.js' : null;
  const frontend = react ? 'React' : null;

  let operatingSystem = null;
  let osConfidence = 'low';
  if (hasWindowsProject) { operatingSystem = 'Windows'; osConfidence = 'high'; }
  else if (hasDockerfile || fastapi || expressApp || hasRequirements || hasPyproject || hasPackageJson) {
    operatingSystem = 'Linux';
    osConfidence = hasDockerfile ? 'high' : 'medium';
    addEvidence('os', 'No Windows-only requirement detected; workload is compatible with Linux App Service based on discovered runtime/dependencies.');
  }

  const services = {
    azureOpenAI: /azureopenai|azure[_-]?openai|openai\.azure|azure_openai_endpoint/.test(lower),
    aiSearch: /azure\.search\.documents|searchclient|azure_search_endpoint|microsoft\.search\/searchservices/.test(lower),
    keyVault: /secretclient|azure\.keyvault|key_vault_uri|keyvault/.test(lower),
    blobStorage: /blobserviceclient|azure\.storage\.blob|storage_blob|blob_container/.test(lower),
    cosmosDb: /cosmosclient|azure\.cosmos|cosmos_endpoint/.test(lower),
    serviceBus: /servicebusclient|azure\.servicebus/.test(lower),
    sqlDatabase: /mssql|azure sql|sql_database|sqlserver|pyodbc/.test(lower),
    redis: /redis|azure cache/.test(lower),
    applicationInsights: /applicationinsights|application_insights|opentelemetry|azure\.monitor/.test(lower),
    containerRegistry: hasDockerfile,
  };
  for (const [name, required] of Object.entries(services)) if (required) addEvidence('azure-service', `${name} dependency/configuration detected.`);

  const ragDetected = services.aiSearch || /embedding|vector search|retrieval augmented|\brag\b/.test(lower);
  const complexReasoning = /reasoning|multi-step|workflow decision|policy analysis|root cause|complex analysis/.test(lower);
  const structuredWorkload = /json schema|structured output|classification|extract|summari[sz]|complaint|document analysis/.test(lower);
  let recommendedModel = null;
  let modelConfidence = 'not-applicable';
  if (services.azureOpenAI) {
    recommendedModel = complexReasoning || structuredWorkload ? 'gpt-4.1' : 'gpt-4.1-mini';
    modelConfidence = complexReasoning || structuredWorkload ? 'medium' : 'low';
  }
  const embeddingModel = ragDetected ? 'text-embedding-3-large' : null;

  const workload = {
    documentProcessing: /pdf|document|ocr|pypdf|pdfplumber|docx/.test(lower),
    dataProcessing: /pandas|numpy|dataframe/.test(lower),
    imageProcessing: /opencv|pillow|image processing/.test(lower),
    backgroundWorkers: /celery|rq\b|backgroundtasks|worker queue/.test(lower),
    localModelInference: /transformers|torch|tensorflow|onnxruntime|llama/.test(lower),
    containerRequired: hasDockerfile,
  };

  let minimumSku = null;
  let recommendedTestSku = null;
  let recommendedProdSku = null;
  let sizingConfidence = 'low';
  if (operatingSystem && backend) {
    const heavy = workload.localModelInference || workload.documentProcessing || workload.dataProcessing || workload.imageProcessing;
    minimumSku = heavy ? 'P0v3' : 'B1';
    recommendedTestSku = heavy ? 'P0v3' : 'B1';
    recommendedProdSku = heavy ? 'P1v3' : 'P0v3';
    sizingConfidence = heavy ? 'medium' : 'low';
  }

  const findings = [];
  const addFinding = (severity, scanner, title, file = '', line = '') => { const remediation = securityRemediation(title, scanner); findings.push({ severity, scanner, title, file, line, risk: remediation.risk, recommendation: remediation.recommendation, gateImpact: ['CRITICAL', 'HIGH'].includes(severity) ? 'Requires remediation/approval before provisioning; infrastructure planning may continue.' : 'Review', status: 'Open' }); };
  for (const entry of entries) {
    const base = path.basename(entry).toLowerCase();
    if (/^\.env($|\.)/.test(base) && base !== '.env.example') addFinding('HIGH', 'file-policy', 'Environment file included in package', entry);
    if (/\.(pem|pfx|p12|key)$/i.test(base) || ['id_rsa', 'id_ed25519'].includes(base)) addFinding('CRITICAL', 'file-policy', 'Private key/certificate included', entry);
  }
  const secretPatterns = [
    ['CRITICAL', 'secret-scan', 'Possible API key', /(?:api[_-]?key|openai[_-]?key)\s*[=:]\s*["'][A-Za-z0-9_\-]{20,}["']/ig],
    ['CRITICAL', 'secret-scan', 'Possible connection string', /(?:connectionstring|connection_string)\s*[=:]\s*["'][^"']{20,}["']/ig],
    ['HIGH', 'secret-scan', 'Possible bearer token or PAT', /(?:bearer|pat|token)\s+[A-Za-z0-9_\-.]{24,}/ig],
  ];
  for (const [severity, scanner, title, regex] of secretPatterns) {
    for (const [file, text] of Object.entries(textByFile)) { regex.lastIndex = 0; if (regex.test(text)) addFinding(severity, scanner, title, file); }
  }
  const counts = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 };
  for (const finding of findings) counts[finding.severity] = (counts[finding.severity] || 0) + 1;
  const securityGate = counts.CRITICAL > 0 || counts.HIGH > 0 ? 'blocked' : 'passed';

  // Derive application topology from framework evidence, manifests, source layout and hosting patterns.
  // Directory names are supporting evidence only because uploaded ZIPs often contain an extra root folder.
  const frontendManifestEntries = lowerEntries.filter((entry) =>
    entry.endsWith('package.json') &&
    (/(^|\/)(client|frontend|web|ui|portal)(\/|$)/.test(entry) || react || /vite|next|angular|vue/.test(lower))
  );
  const backendManifestEntries = lowerEntries.filter((entry) =>
    /(^|\/)(server|backend|api|service|services)(\/|$)/.test(entry) &&
    /(package\.json|requirements\.txt|pyproject\.toml|main\.py|app\.py|manage\.py)$/.test(entry)
  );
  const frontendConfigDetected = lowerEntries.some((entry) =>
    /(^|\/)(vite\.config\.(js|ts|mjs|cjs)|next\.config\.(js|ts|mjs|cjs)|angular\.json|vue\.config\.js)$/.test(entry)
  );
  const frontendSourceDetected = lowerEntries.some((entry) =>
    /(^|\/)(client|frontend|web|ui|portal)\/src\//.test(entry)
  );
  const pythonBackendEntryDetected = lowerEntries.some((entry) =>
    /(^|\/)(main|app|server|api)\.py$/.test(entry)
  );
  const nodeBackendEntryDetected = lowerEntries.some((entry) =>
    /(^|\/)(server|app|index|api)\.(js|ts|mjs|cjs)$/.test(entry)
  ) && expressApp;

  const frontendDetected = Boolean(frontendManifestEntries.length) || frontendConfigDetected || frontendSourceDetected || react;
  const backendDetected = Boolean(backendManifestEntries.length) || pythonBackendEntryDetected || nodeBackendEntryDetected || fastapi || flaskApp || djangoApp || streamlitApp || gradioApp || dashApp || expressApp;
  const backendServesFrontend = /express\.static|serve-static|sendfile|send_file|staticfiles|mount\([^)]*static|client\/dist|frontend\/dist|web\/dist|ui\/dist|index\.html/.test(lower);

  let appTopology = null;
  let topologyConfidence = 'low';
  let topologyReason = '';
  if (frontendDetected && backendDetected) {
    if (backendServesFrontend) {
      appTopology = 'single-webapp';
      topologyConfidence = 'high';
      topologyReason = 'Frontend and backend were detected, and the backend contains static/SPA serving evidence.';
    } else {
      appTopology = 'frontend-backend';
      topologyConfidence = 'medium';
      topologyReason = 'Independent frontend and backend evidence was detected without evidence that the backend serves the compiled frontend.';
    }
  } else if (backendDetected) {
    appTopology = 'single-webapp';
    topologyConfidence = 'medium';
    topologyReason = 'Backend application evidence was detected without a separately deployable frontend.';
  } else if (frontendDetected) {
    appTopology = 'single-webapp';
    topologyConfidence = 'medium';
    topologyReason = 'Frontend application evidence was detected without a separate backend application.';
  } else if (hasPackageJson || hasRequirements || hasPyproject || hasDockerfile) {
    appTopology = 'single-webapp';
    topologyConfidence = 'low';
    topologyReason = 'A deployable application manifest was detected, but framework-specific topology evidence was limited.';
  }

  if (appTopology) addEvidence('topology', `${appTopology}: ${topologyReason}`);

  // Discover environment-variable names only. Secret values are never copied from source/.env.
  const environmentVariableNames = new Set();
  const envPatterns = [
    /process\.env\.([A-Z][A-Z0-9_]{2,})/g,
    /import\.meta\.env\.([A-Z][A-Z0-9_]{2,})/g,
    /os\.getenv\(\s*["']([A-Z][A-Z0-9_]{2,})["']/g,
    /os\.environ\.get\(\s*["']([A-Z][A-Z0-9_]{2,})["']/g,
    /os\.environ\[\s*["']([A-Z][A-Z0-9_]{2,})["']\s*\]/g,
  ];
  for (const text of Object.values(textByFile)) {
    for (const pattern of envPatterns) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(text)) !== null) environmentVariableNames.add(match[1]);
    }
  }
  const envFileValues = new Map();
  for (const [file, text] of Object.entries(textByFile)) {
    const base = path.basename(file).toLowerCase();
    if (base === '.env' || base.startsWith('.env.')) {
      for (const line of text.split(/\r?\n/)) {
        const match = line.match(/^\s*([A-Z][A-Z0-9_]{2,})\s*=\s*(.*)$/);
        if (match) {
          environmentVariableNames.add(match[1]);
          envFileValues.set(match[1], match[2].trim().replace(/^['"]|['"]$/g, ''));
        }
      }
    }
  }
  const secretNamePattern = /(KEY|SECRET|PASSWORD|TOKEN|PAT|CONNECTION_STRING|PRIVATE_KEY|CLIENT_SECRET)/i;
  const infrastructureValueResolvers = {
    AZURE_OPENAI_ENDPOINT: 'resolved-openai-endpoint',
    AZURE_OPENAI_DEPLOYMENT: 'resolved-llm-deployment',
    AZURE_OPENAI_MODEL_VERSION: 'resolved-llm-version',
    AZURE_OPENAI_EMBEDDING_DEPLOYMENT: 'resolved-embedding-deployment',
    AZURE_SEARCH_ENDPOINT: 'new-search-endpoint',
    AZURE_SEARCH_INDEX: 'new-search-index',
    VITE_API_URL: 'resolved-backend-webapp-url',
  };
  const environmentVariables = [...environmentVariableNames].sort().map((name) => {
    const secret = secretNamePattern.test(name);
    const infraResolver = infrastructureValueResolvers[name] || '';
    const rawValue = envFileValues.get(name) || '';
    return {
      name,
      secret,
      target: name.startsWith('VITE_') || name.startsWith('REACT_APP_') ? 'frontend' : 'backend',
      phase: name.startsWith('VITE_') || name.startsWith('REACT_APP_') ? 'build-time' : 'runtime',
      source: infraResolver ? 'infrastructure-output' : rawValue ? '.env' : 'source-reference',
      value: secret ? 'REDACTED' : infraResolver ? `<${infraResolver}>` : rawValue || '<APPROVED_VALUE_REQUIRED>',
      provisioning: secret
        ? 'existing-key-vault-or-managed-identity'
        : infraResolver
          ? infraResolver
          : 'app-setting-from-approved-config',
      status: secret ? 'key-vault-mapping-required' : infraResolver ? 'resolved-during-infra-plan' : rawValue ? 'resolved-from-non-secret-env' : 'manual-value-required',
    };
  });

  // Derive startup command from explicit project configuration first, then framework evidence.
  // The goal is to produce a valid Infrastructure Plan. Low-confidence commands remain review items,
  // but common FastAPI/Flask/Express/Django layouts should resolve automatically.
  let startupCommand = '';
  let startupConfidence = 'low';
  let startupEvidence = '';
  let startupEntryPoint = '';
  let startupAppObject = '';

  const zipRoot = (() => {
    const roots = entries.map((entry) => entry.replace(/\\/g, '/').split('/').filter(Boolean)[0]).filter(Boolean);
    return roots.length && roots.every((value) => value === roots[0]) ? roots[0] : '';
  })();
  const relativeZipPath = (entry) => {
    const normalized = entry.replace(/\\/g, '/').replace(/^\/+/, '');
    return zipRoot && normalized.startsWith(`${zipRoot}/`) ? normalized.slice(zipRoot.length + 1) : normalized;
  };
  const pythonModuleFromEntry = (entry) => {
    const parts = relativeZipPath(entry).replace(/\.py$/i, '').split('/').filter(Boolean);
    while (parts.length && ['backend', 'server', 'src', 'python'].includes(parts[0].toLowerCase())) parts.shift();
    if (parts[parts.length - 1] === '__init__') parts.pop();
    return parts.join('.');
  };

  const packageJsonEntries = Object.entries(textByFile).filter(([name]) => name.toLowerCase().endsWith('package.json'));
  for (const [packagePath, packageText] of packageJsonEntries) {
    try {
      const packageJson = JSON.parse(packageText);
      if (packageJson?.scripts?.start) {
        startupCommand = 'npm start';
        startupConfidence = 'high';
        startupEvidence = `${packagePath} defines scripts.start=${packageJson.scripts.start}`;
        startupEntryPoint = packagePath;
        break;
      }
      if (!startupCommand && packageJson?.scripts?.serve) {
        startupCommand = 'npm run serve';
        startupConfidence = 'high';
        startupEvidence = `${packagePath} defines scripts.serve=${packageJson.scripts.serve}`;
        startupEntryPoint = packagePath;
      }
    } catch {}
  }

  const procfileEntry = Object.entries(textByFile).find(([name]) => path.basename(name).toLowerCase() === 'procfile');
  if (!startupCommand && procfileEntry) {
    const webLine = procfileEntry[1].split(/\r?\n/).find((line) => /^\s*web\s*:/.test(line));
    if (webLine) {
      startupCommand = webLine.replace(/^\s*web\s*:\s*/, '').trim();
      startupConfidence = 'high';
      startupEvidence = `${procfileEntry[0]} defines the web process.`;
      startupEntryPoint = procfileEntry[0];
    }
  }

  if (!startupCommand) {
    const startupScript = Object.entries(textByFile).find(([name]) => /(^|\/)(startup|start|run)\.sh$/i.test(name));
    if (startupScript) {
      const commandLine = startupScript[1].split(/\r?\n/).map((line) => line.trim()).find((line) => line && !line.startsWith('#') && !/^(set|export)\s/.test(line));
      if (commandLine) {
        startupCommand = commandLine;
        startupConfidence = 'high';
        startupEvidence = `${startupScript[0]} contains an explicit startup command.`;
        startupEntryPoint = startupScript[0];
      }
    }
  }

  const pythonSourcesForStartup = Object.entries(textByFile).filter(([name]) => name.toLowerCase().endsWith('.py'));

  if (!startupCommand && streamlitApp) {
    const candidate = pythonSourcesForStartup.find(([, text]) => /streamlit|st\.(title|header|write|set_page_config)/i.test(text));
    if (candidate) {
      startupEntryPoint = relativeZipPath(candidate[0]);
      startupCommand = `python -m streamlit run ${startupEntryPoint} --server.address 0.0.0.0 --server.port 8000`;
      startupConfidence = 'high';
      startupEvidence = `${candidate[0]} contains Streamlit application calls.`;
    }
  }
  if (!startupCommand && gradioApp) {
    const candidate = pythonSourcesForStartup.find(([, text]) => /gr\.(Interface|Blocks)|gradio\.(Interface|Blocks)/.test(text));
    if (candidate) {
      startupEntryPoint = relativeZipPath(candidate[0]);
      startupCommand = `python ${startupEntryPoint}`;
      startupConfidence = 'medium';
      startupEvidence = `${candidate[0]} contains a Gradio application.`;
    }
  }

  // Chainlit apps are started with the chainlit CLI, not gunicorn/uvicorn, so resolve them before the generic ASGI rules.
  if (!startupCommand && chainlitApp) {
    const chainlitSources = Object.entries(textByFile).filter(([name]) => name.toLowerCase().endsWith('.py'));
    const candidate = chainlitSources.find(([, text]) => /@cl\.on_(message|chat_start)|chainlit\.on_(message|chat_start)/.test(text))
      || chainlitSources.find(([, text]) => /^\s*(import\s+chainlit|from\s+chainlit\s+import)/m.test(text));
    if (candidate) {
      startupEntryPoint = relativeZipPath(candidate[0]);
      startupCommand = `chainlit run ${startupEntryPoint} --host 0.0.0.0 --port 8000 --headless`;
      startupConfidence = /@cl\.on_|chainlit\.on_/.test(candidate[1]) ? 'high' : 'medium';
      startupEvidence = `${candidate[0]} contains a Chainlit application.`;
    }
  }

  // Python ASGI/WSGI analysis. Search every .py file, including routers and package __init__.py.
  if (!startupCommand && (fastapi || hasRequirements || hasPyproject)) {
    const pythonSources = Object.entries(textByFile).filter(([name]) => name.toLowerCase().endsWith('.py'));
    for (const [pythonPath, pythonText] of pythonSources) {
      const moduleName = pythonModuleFromEntry(pythonPath);

      // uvicorn.run(app, ...) or uvicorn.run("module:object", ...)
      const explicitStringUvicorn = pythonText.match(/uvicorn\.run\(\s*["']([^"']+):([^"']+)["']/i);
      if (explicitStringUvicorn) {
        startupCommand = `python -m uvicorn ${explicitStringUvicorn[1]}:${explicitStringUvicorn[2]} --host 0.0.0.0 --port 8000`;
        startupConfidence = 'high';
        startupEvidence = `${pythonPath} explicitly calls uvicorn.run with an import string.`;
        startupEntryPoint = pythonPath;
        startupAppObject = explicitStringUvicorn[2];
        break;
      }

      const appFactoryObject = pythonText.match(/(?:^|\n)\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*create_app\s*\(/);
      const fastApiObject = pythonText.match(/(?:^|\n)\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:FastAPI|fastapi\.FastAPI)\s*\(/);
      const flaskObject = pythonText.match(/(?:^|\n)\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:Flask|flask\.Flask)\s*\(/);
      const genericAsgiObject = pythonText.match(/(?:^|\n)\s*(app|api|application|server)\s*=\s*[A-Za-z_][A-Za-z0-9_.]*\s*\(/);
      const factoryObject = pythonText.match(/(?:^|\n)\s*(app|api|application|server)\s*=\s*(?:create|build|get|init|make)_[A-Za-z0-9_]+\s*\(/i);
      const decoratedObject = pythonText.match(/@([A-Za-z_][A-Za-z0-9_]*)\.(?:get|post|put|delete|patch|route)\s*\(/);

      const appObject = fastApiObject?.[1] || flaskObject?.[1] || appFactoryObject?.[1] || factoryObject?.[1] || genericAsgiObject?.[1] || decoratedObject?.[1] || '';
      if (appObject) {
        startupAppObject = appObject;
        if (fastapi || /FastAPI\s*\(/.test(pythonText)) {
          startupCommand = `gunicorn -w 2 -k uvicorn.workers.UvicornWorker ${moduleName}:${appObject}`;
        } else {
          startupCommand = `gunicorn ${moduleName}:${appObject}`;
        }
        startupConfidence = fastApiObject || flaskObject ? 'high' : 'medium';
        startupEvidence = `${pythonPath} defines application object ${appObject}.`;
        startupEntryPoint = pythonPath;
        break;
      }
    }
  }

  if (!startupCommand) {
    const wsgiEntry = entries.find((entry) => /(^|\/)wsgi\.py$/i.test(entry));
    if (wsgiEntry) {
      const normalized = wsgiEntry.replace(/\\/g, '/').replace(/\.py$/i, '');
      const parts = normalized.split('/').filter(Boolean);
      const moduleName = parts.slice(-2).join('.');
      startupCommand = `gunicorn ${moduleName}:application`;
      startupConfidence = 'high';
      startupEvidence = `${wsgiEntry} is a Django WSGI entry point.`;
      startupEntryPoint = wsgiEntry;
      startupAppObject = 'application';
    }
  }

  if (!startupCommand && expressApp) {
    const nodeEntry = entries.find((entry) => /(^|\/)(server|index|app|api)\.(js|cjs|mjs|ts)$/i.test(entry));
    if (nodeEntry) {
      startupCommand = `node ${nodeEntry.replace(/\\/g, '/')}`;
      startupConfidence = 'medium';
      startupEvidence = `Express detected with conventional entry point ${nodeEntry}.`;
      startupEntryPoint = nodeEntry;
    }
  }

  if (!startupCommand && hasDockerfile) {
    const dockerEntry = Object.entries(textByFile).find(([name]) => path.basename(name).toLowerCase() === 'dockerfile');
    const commandLine = dockerEntry?.[1].split(/\r?\n/).map((line) => line.trim()).find((line) => /^(CMD|ENTRYPOINT)\s+/i.test(line));
    if (commandLine) {
      startupCommand = commandLine;
      startupConfidence = 'medium';
      startupEvidence = `${dockerEntry[0]} contains ${commandLine}.`;
      startupEntryPoint = dockerEntry[0];
    }
  }

  // Last-resort framework fallback. This is explicitly low-confidence and remains reviewable,
  // but it allows the Infrastructure Plan to contain a concrete proposal for common layouts.
  if (!startupCommand && fastapi) {
    const fallbackEntry = entries.find((entry) => /(^|\/)(main|app|api|server)\.py$/i.test(entry));
    if (fallbackEntry) {
      const moduleName = pythonModuleFromEntry(fallbackEntry);
      startupCommand = `gunicorn -w 2 -k uvicorn.workers.UvicornWorker ${moduleName}:app`;
      startupConfidence = 'low';
      startupEvidence = `${fallbackEntry} is a conventional FastAPI entry point; app object was not directly confirmed.`;
      startupEntryPoint = fallbackEntry;
      startupAppObject = 'app';
    }
  }

  const unresolved = [];
  if (!backend) unresolved.push('Backend/runtime could not be identified confidently.');
  if (!operatingSystem) unresolved.push('Operating system could not be derived from source evidence.');
  if (!minimumSku) unresolved.push('App Service sizing could not be derived because runtime/OS analysis is incomplete.');
  if (!appTopology) unresolved.push('Application topology could not be determined confidently.');
  if (services.azureOpenAI && !recommendedModel) unresolved.push('AI usage exists but no model recommendation could be derived.');

  const planningIssues = [];
  if (!startupCommand) {
    planningIssues.push({
      field: 'startupCommand',
      status: 'needs-review',
      message: 'Startup command could not be determined confidently.',
      recommendation: 'Review the application entry point and provide the Web App startup command before What-if / infrastructure deployment.',
    });
  }
  for (const variable of environmentVariables) {
    if (variable.status === 'key-vault-mapping-required' || variable.status === 'manual-value-required') {
      planningIssues.push({
        field: `environmentVariable:${variable.name}`,
        status: 'needs-review',
        message: `${variable.name} is required but is not fully resolved.`,
        recommendation: variable.secret
          ? 'Map this secret to the approved existing Azure Key Vault or Managed Identity before What-if.'
          : 'Provide an approved configuration value before What-if.',
      });
    }
  }

  const analysisStatus = unresolved.length ? 'needs-review' : 'complete';
  const infrastructureGate = analysisStatus === 'complete' ? 'passed' : 'blocked';

  return {
    analyzedAt: new Date().toISOString(),
    fileCount: entries.length,
    status: analysisStatus,
    unresolved,
    evidence,
    runtime: { backend, frontend, nodeVersion, pythonVersion, operatingSystem, osConfidence },
    topology: { mode: appTopology, confidence: topologyConfidence, reason: topologyReason, frontendDetected, backendDetected, backendServesFrontend },
    startup: { command: startupCommand || '', confidence: startupCommand ? startupConfidence : 'needs-review', evidence: startupEvidence || 'No explicit startup configuration was detected.', entryPoint: startupEntryPoint || '', appObject: startupAppObject || '', status: startupCommand ? 'resolved' : 'needs-review' },
    environmentVariables,
    workload,
    ai: {
      required: services.azureOpenAI,
      recommendedModel,
      modelConfidence,
      embeddingRequired: Boolean(embeddingModel),
      recommendedEmbeddingModel: embeddingModel,
      rationale: services.azureOpenAI
        ? `Model recommendation is derived from detected workload patterns and must be validated against the approved Azure model catalog, region, quota, capacity, network and data policy before reuse/create.`
        : 'No Azure OpenAI requirement was detected from code/configuration evidence.',
    },
    azureServices: services,
    sizing: {
      minimumSku,
      recommendedTestSku,
      recommendedProdSku,
      testInstances: minimumSku ? 1 : null,
      productionInstances: recommendedProdSku ? 2 : null,
      autoscaleRecommendedForProduction: Boolean(recommendedProdSku),
      confidence: sizingConfidence,
      requiresLoadValidation: true,
      rationale: 'Code-derived baseline only. Production sizing must be validated with concurrency, request rate, document size, CPU, memory, latency and SLA/load-test evidence.',
    },
    security: { gate: securityGate, counts, findings: findings.slice(0, 100) },
    infrastructureGate,
    planningIssues,
    deploymentReady: infrastructureGate === 'passed' && planningIssues.length === 0,
  };
}

function adoSettings() {
  return {
    org: String(process.env.AZDO_ORG_URL || '').trim().replace(/\/+$/, ''),
    project: String(process.env.AZDO_PROJECT || '').trim(),
    pipelineId: String(process.env.AZDO_PIPELINE_ID || '').trim(),
    pat: String(process.env.AZDO_PAT || '').trim(),
  };
}

function isHttpsEndpoint(value) {
  try { return new URL(String(value || '')).protocol === 'https:'; } catch { return false; }
}

function adoReady() {
  const settings = adoSettings();
  return Boolean(isHttpsEndpoint(settings.org) && settings.project && settings.pipelineId && settings.pat);
}

function adoAuthorizationHeader(pat) {
  return `Basic ${Buffer.from(`:${pat}`).toString('base64')}`;
}

function adoString(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return '';
}

async function triggerAdo(record) {
  const settings = adoSettings();
  const url = `${settings.org}/${encodeURIComponent(settings.project)}/_apis/pipelines/${encodeURIComponent(settings.pipelineId)}/runs?api-version=7.1`;

  const sourceAnalysis = record.sourceAnalysis || {};
  const runtime = sourceAnalysis.runtime || {};
  const ai = sourceAnalysis.ai || {};
  const sizing = sourceAnalysis.sizing || {};
  const security = sourceAnalysis.security || {};
  const topology = sourceAnalysis.topology || {};
  const environmentVariables = Array.isArray(sourceAnalysis.environmentVariables)
    ? sourceAnalysis.environmentVariables
    : [];

  const requiredServices = Object.entries(sourceAnalysis.azureServices || {})
    .filter(([, required]) => Boolean(required))
    .map(([name]) => name)
    .join(',');

  const runtimeVersion = runtime.pythonVersion ?? runtime.nodeVersion ?? '';

  const templateParameters = {
    uploadId: adoString(record.uploadId),
    filename: adoString(record.filename),
    targetEnvironment: adoString(record.targetEnvironment),
    applicationName: adoString(record.applicationName),
    applicationId: adoString(record.applicationId),
    chargeCode: adoString(record.chargeCode),
    applicationService: adoString(record.applicationService),
    azureEnvironmentTag: adoString(record.azureEnvironmentTag),

    analysisGate: adoString(sourceAnalysis.infrastructureGate),
    securityGate: adoString(security.gate),
    securityFindingCount: adoString(Array.isArray(security.findings) ? security.findings.length : 0),

    recommendedModel: adoString(ai.recommendedModel),
    recommendedEmbeddingModel: adoString(ai.recommendedEmbeddingModel),
    recommendedOs: adoString(runtime.operatingSystem),
    minimumSku: adoString(sizing.minimumSku),
    recommendedTestSku: adoString(sizing.recommendedTestSku),
    recommendedProdSku: adoString(sizing.recommendedProdSku),

    requiredServices: adoString(requiredServices),
    appTopology: adoString(topology.mode),
    runtimeStack: adoString(runtime.backend),
    runtimeVersion: adoString(runtimeVersion),
    startupCommand: adoString(sourceAnalysis.startup?.command),

    environmentVariableNames: adoString(
      environmentVariables
        .map((item) => item?.name)
        .filter(Boolean)
        .join(',')
    ),

    secretEnvironmentVariableNames: adoString(
      environmentVariables
        .filter((item) => item?.secret)
        .map((item) => item?.name)
        .filter(Boolean)
        .join(',')
    ),
    environmentVariablePlan: JSON.stringify(environmentVariables),
  };

  // Azure DevOps rejects optional string template parameters when they are sent as
  // null/undefined (and some tenants reject empty optional values). Keep all mandatory
  // values and omit optional values that are empty so the YAML defaults apply.
  const mandatoryParameterNames = new Set([
    'uploadId', 'filename', 'targetEnvironment', 'applicationName',
    'applicationId', 'chargeCode', 'applicationService', 'azureEnvironmentTag',
    'analysisGate', 'securityGate', 'securityFindingCount',
    'recommendedOs', 'minimumSku', 'recommendedTestSku',
    'recommendedProdSku', 'requiredServices', 'appTopology', 'runtimeStack'
  ]);

  const normalizedTemplateParameters = Object.fromEntries(
    Object.entries(templateParameters).filter(([name, value]) =>
      mandatoryParameterNames.has(name) || (typeof value === 'string' && value.length > 0)
    )
  );

  // Fail locally with an actionable message instead of receiving a generic HTTP 400.
  for (const name of mandatoryParameterNames) {
    if (typeof normalizedTemplateParameters[name] !== 'string' || normalizedTemplateParameters[name].length === 0) {
      throw new Error(`Deployment analysis did not provide required pipeline parameter '${name}'.`);
    }
  }

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: adoAuthorizationHeader(settings.pat),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ templateParameters: normalizedTemplateParameters }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`ADO trigger failed HTTP ${response.status}: ${data.message || 'unknown error'}`);
  }

  record.pipelineRunId = data.id;
  record.pipelineRunUrl = data._links?.web?.href || data.url || `${settings.org}/${encodeURIComponent(settings.project)}/_build/results?buildId=${data.id}`;
  record.pipelineStatus = 'running';
  record.pipelineStage = 'azure-devops';
  record.pipelineMessage = 'Azure DevOps orchestration started. Source transfer and live deployment are disabled by network policy.';
  record.pipelineStartedAt = new Date().toISOString();
  persistDeployments();
}

async function refreshAdoStatus(record) {
  const settings = adoSettings();
  if (!record.pipelineRunId || !adoReady()) return;
  const url = `${settings.org}/${encodeURIComponent(settings.project)}/_apis/pipelines/${encodeURIComponent(settings.pipelineId)}/runs/${encodeURIComponent(record.pipelineRunId)}?api-version=7.1`;
  const response = await fetch(url, { headers: { Authorization: adoAuthorizationHeader(settings.pat) } });
  if (!response.ok) throw new Error(`ADO status HTTP ${response.status}`);

  const run = await response.json();
  record.pipelineAdoState = run.state || record.pipelineAdoState || 'unknown';
  record.pipelineAdoResult = run.result || record.pipelineAdoResult || null;
  if (run.state === 'completed') {
    record.pipelineStatus = ({ succeeded: 'completed', failed: 'failed', canceled: 'canceled' })[run.result] || run.result || 'completed';
    record.pipelineStage = 'completed';
    record.pipelineMessage = run.result === 'succeeded'
      ? 'Azure DevOps orchestration completed. No source transfer or live deployment was performed.'
      : `Azure DevOps orchestration finished with result: ${run.result || 'unknown'}`;
    record.pipelineCompletedAt = new Date().toISOString();
  } else {
    record.pipelineStatus = 'running';
    record.pipelineStage = 'azure-devops';
    record.pipelineMessage = `Azure DevOps pipeline state: ${run.state || 'running'}`;
  }
}

function cleanupDeployments() {
  const cutoff = Date.now() - DEPLOY_UPLOAD_RETENTION_MS;
  for (let index = deploymentUploads.length - 1; index >= 0; index -= 1) {
    const record = deploymentUploads[index];
    if (Date.parse(record.createdAt) < cutoff && record.pipelineStatus !== 'running') {
      try { fs.unlinkSync(record.filePath); } catch {}
      deploymentUploads.splice(index, 1);
    }
  }
  persistDeployments();
}

setInterval(cleanupDeployments, 30 * 60 * 1000).unref();

const port = process.env.PORT || 3000;
useCases.forEach((uc) => { uc.launches = 0; });
app.use(cors());
app.use(express.json({ limit: '1mb' }));

app.get('/api/admin/deployment/readiness', requireEntraAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const configured = adoReady();
  res.json({
    uploadEnabled: true,
    pipelineConfigured: configured,
    adoCredentialsPresent: configured,
    pipelineIntegration: configured ? 'configured' : 'missing-configuration',
    sourceTransferConfigured: false,
    networkPolicyMode: 'no-callback-polling',
    scanners: { secretScan: false, sast: false, dependencyScan: false, iacScan: false },
    maxUploadBytes: DEPLOY_UPLOAD_LIMIT_BYTES,
    note: configured
      ? 'Uploads are quarantined locally and trigger Azure DevOps orchestration. The Admin Panel polls Azure DevOps for status. Source transfer, callbacks, build, and live deployment are disabled by network policy.'
      : 'Set AZDO_ORG_URL, AZDO_PROJECT, AZDO_PIPELINE_ID and AZDO_PAT to enable Azure DevOps orchestration.',
  });
});

app.get('/api/admin/deployment/uploads', requireEntraAuth, async (req, res) => {
  cleanupDeployments();
  for (const record of deploymentUploads.slice(0, 25)) {
    if (record.pipelineRunId && record.pipelineStatus === 'running') {
      try { await refreshAdoStatus(record); }
      catch (error) { record.pipelineMessage = `Unable to refresh Azure DevOps status: ${error.message}`; }
    }
  }
  persistDeployments();
  res.set('Cache-Control', 'no-store');
  res.json(deploymentUploads.slice(0, 25).map(({ filePath, ...metadata }) => metadata));
});

app.get('/api/admin/deployment/:uploadId/infrastructure-report.xls', requireEntraAuth, (req, res) => {
  const record = findDeployment(req.params.uploadId);
  if (!record) return res.status(404).json({ error: 'Deployment upload not found' });
  const safeName = String(record.applicationName || 'application').replace(/[^a-z0-9-]/gi, '-').toLowerCase();
  res.set('Cache-Control', 'no-store');
  res.set('Content-Type', 'application/vnd.ms-excel; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="infrastructure-requirements-${safeName}-${record.uploadId}.xls"`);
  return res.send(buildInfrastructureExcelXml(record));
});

app.get('/api/admin/deployment/:uploadId/security-report.xls', requireEntraAuth, (req, res) => {
  const record = findDeployment(req.params.uploadId);
  if (!record) return res.status(404).json({ error: 'Deployment upload not found' });
  const safeName = String(record.applicationName || 'application').replace(/[^a-z0-9-]/gi, '-').toLowerCase();
  const xml = buildSecurityExcelXml(record);
  res.set('Cache-Control', 'no-store');
  res.set('Content-Type', 'application/vnd.ms-excel; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="security-findings-${safeName}-${record.uploadId}.xls"`);
  return res.send(xml);
});

app.post('/api/admin/deployment/decision/:uploadId', requireEntraAuth, (req, res) => {
  const record = findDeployment(req.params.uploadId);
  if (!record) return res.status(404).json({ error: 'Deployment upload not found' });
  return res.status(409).json({
    error: 'Security decisions are unavailable in no-callback mode. Review the Azure DevOps run from the deployment record.',
    pipelineRunUrl: record.pipelineRunUrl || null,
  });
});

app.post('/api/admin/deployment/upload', requireEntraAuth, (req, res) => {
  const declared = Number(req.headers['content-length'] || 0);
  const filename = String(req.headers['x-upload-filename'] || 'application.zip').replace(/[\/\r\n\0]/g, '_').slice(0, 180);
  const targetEnvironment = String(req.headers['x-target-environment'] || 'DEV').toUpperCase();
  const fallbackApplicationName = path.basename(filename, path.extname(filename));
  const applicationName = String(req.headers['x-application-name'] || fallbackApplicationName)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  const applicationId = String(req.headers['x-application-id'] || process.env.DEPLOY_DEFAULT_APPLICATION_ID || '').trim().slice(0, 64);
  const chargeCode = String(req.headers['x-charge-code'] || process.env.DEPLOY_DEFAULT_CHARGE_CODE || '').trim().slice(0, 64);
  const applicationService = String(req.headers['x-application-service'] || process.env.DEPLOY_DEFAULT_APPLICATION_SERVICE || '').trim().slice(0, 128);
  // KGS governance convention for the current DEV subscription: DEV and TEST targets use Environment=DEV.
  // PROD uses Environment=PROD. An explicit frontend TEST tag is normalized back to DEV here.
  const requestedEnvironmentTag = String(
    req.headers['x-azure-environment-tag'] || process.env.DEPLOY_DEFAULT_ENVIRONMENT_TAG || ''
  ).trim().toUpperCase();
  const azureEnvironmentTag = targetEnvironment === 'PROD'
    ? 'PROD'
    : requestedEnvironmentTag === 'DEV'
      ? 'DEV'
      : 'DEV';
  if (!['DEV', 'TEST', 'PROD'].includes(targetEnvironment)) return res.status(400).json({ error: 'Invalid environment' });
  if (!applicationName) return res.status(400).json({ error: 'Application name is required' });
  if (!applicationId) return res.status(400).json({ error: 'Application ID is required' });
  if (!chargeCode) return res.status(400).json({ error: 'Charge Code is required' });
  if (!applicationService) return res.status(400).json({ error: 'Application Service is required' });
  if (!['DEV', 'TEST', 'PROD'].includes(azureEnvironmentTag)) return res.status(400).json({ error: 'Invalid Azure environment tag' });
  if (!filename.toLowerCase().endsWith('.zip')) return res.status(400).json({ error: 'ZIP only' });
  if (declared && declared > DEPLOY_UPLOAD_LIMIT_BYTES) return res.status(413).json({ error: 'Upload size limit exceeded' });

  const uploadId = crypto.randomUUID();
  const filePath = path.join(DEPLOY_QUARANTINE_DIR, `${uploadId}.zip`);
  const output = fs.createWriteStream(filePath, { flags: 'wx', mode: 0o600 });
  let bytes = 0;
  let header = Buffer.alloc(0);
  let failed = false;

  const fail = (status, message) => {
    if (failed) return;
    failed = true;
    output.destroy();
    try { fs.unlinkSync(filePath); } catch {}
    if (!res.headersSent) res.status(status).json({ error: message });
  };

  req.on('data', (chunk) => {
    if (failed) return;
    bytes += chunk.length;
    if (bytes > DEPLOY_UPLOAD_LIMIT_BYTES) return fail(413, 'Upload size limit exceeded');
    if (header.length < 4) header = Buffer.concat([header, chunk.subarray(0, 4 - header.length)]);
  });
  req.on('aborted', () => fail(400, 'Upload interrupted'));
  req.pipe(output);
  output.on('error', (error) => fail(500, `Storage error: ${error.message}`));
  output.on('finish', async () => {
    if (failed) return;
    const isZip = header.length >= 4 && header[0] === 0x50 && header[1] === 0x4b && [3, 5, 7].includes(header[2]) && [4, 6, 8].includes(header[3]);
    if (!isZip || !bytes) return fail(400, 'Invalid ZIP file');

    let sourceAnalysis;
    try {
      sourceAnalysis = analyzeDeploymentZip(filePath);
    } catch (analysisError) {
      return fail(400, `Source analysis failed: ${analysisError.message}`);
    }

    const record = {
      uploadId,
      filename,
      targetEnvironment,
      applicationName,
      applicationId,
      chargeCode,
      applicationService,
      azureEnvironmentTag,
      proposedWebAppName: `ue-kgs-${applicationName}`,
      sourceAnalysis,
      scanSummary: sourceAnalysis.security,
      infrastructureRequirements: {
        runtime: sourceAnalysis.runtime,
        ai: sourceAnalysis.ai,
        azureServices: sourceAnalysis.azureServices,
        sizing: sourceAnalysis.sizing,
        topology: sourceAnalysis.topology,
        startup: sourceAnalysis.startup,
        environmentVariables: sourceAnalysis.environmentVariables,
        planningIssues: sourceAnalysis.planningIssues,
        deploymentReady: sourceAnalysis.deploymentReady,
        deploymentPolicySku: 'P1v3',
      },
      sizeBytes: bytes,
      createdAt: new Date().toISOString(),
      intakeStatus: 'quarantined',
      pipelineStatus: 'not-started',
      pipelineStage: 'analysis',
      pipelineMessage: sourceAnalysis.security.gate === 'passed' ? 'Local source analysis completed with no blocking findings.' : 'Local source analysis completed with security findings. Infrastructure planning will continue; provisioning requires review/approval.',
      filePath,
      securityDecision: null,
      sourceTransferMode: 'disabled-by-network-policy',
      liveDeploymentEnabled: false,
    };
    deploymentUploads.unshift(record);
    persistDeployments();

    if (sourceAnalysis.infrastructureGate !== 'passed') {
      record.pipelineStatus = 'remediation-required';
      record.securityDecision = 'fix';
      persistDeployments();
      return res.status(422).json({
        uploadId,
        filename,
        pipelineStatus: record.pipelineStatus,
        scanSummary: record.scanSummary,
        sourceAnalysis: record.sourceAnalysis,
        error: `Code analysis needs review before infrastructure planning: ${sourceAnalysis.unresolved.join(' ')}`,  
      });
    }

    if (!adoReady()) {
      record.pipelineStatus = 'configuration-required';
      record.pipelineMessage = 'Azure DevOps settings are missing. Upload retained; pipeline not triggered.';
      persistDeployments();
      return res.status(201).json({ uploadId, filename, targetEnvironment, applicationName, applicationId, chargeCode, applicationService, azureEnvironmentTag, proposedWebAppName: record.proposedWebAppName, sizeBytes: bytes, intakeStatus: record.intakeStatus, pipelineStatus: record.pipelineStatus, message: record.pipelineMessage });
    }

    try {
      await triggerAdo(record);
      return res.status(201).json({
        uploadId,
        filename,
        targetEnvironment,
        applicationName,
        applicationId,
        chargeCode,
        applicationService,
        azureEnvironmentTag,
        proposedWebAppName: record.proposedWebAppName,
        sizeBytes: bytes,
        intakeStatus: record.intakeStatus,
        pipelineStatus: record.pipelineStatus,
        pipelineRunId: record.pipelineRunId,
        pipelineRunUrl: record.pipelineRunUrl,
        message: sourceAnalysis.deploymentReady ? 'Infrastructure Plan generated and Azure DevOps validation started. Review the consolidated plan and What-if before approval and resource creation.' : 'Infrastructure Plan generated with review items. Export and review the plan; What-if and resource creation must wait until required startup/configuration values are resolved.',
      });
    } catch (error) {
      record.pipelineStatus = 'trigger-failed';
      record.pipelineMessage = error.message;
      persistDeployments();
      return res.status(502).json({ uploadId, filename, pipelineStatus: record.pipelineStatus, error: `Upload retained in quarantine; pipeline trigger failed: ${error.message}` });
    }
  });
});

// Public, non-secret MSAL bootstrap configuration.
app.get('/api/auth/config', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    tenantId: process.env.ENTRA_TENANT_ID || '',
    clientId: process.env.ENTRA_SPA_CLIENT_ID || process.env.ENTRA_CLIENT_ID || process.env.VITE_ENTRA_CLIENT_ID || '',
    apiScope: process.env.ENTRA_API_SCOPE || process.env.VITE_ENTRA_API_SCOPE || '',
    redirectUri: process.env.ENTRA_REDIRECT_URI || process.env.VITE_ENTRA_REDIRECT_URI || '',
  });
});

app.get('/api/use-cases', (req, res) => { res.json(useCases); });
app.post('/api/use-cases/:id/launch', (req, res) => {
  const useCase = useCases.find((uc) => uc.id === req.params.id);
  if (!useCase) return res.status(404).json({ error: 'Use case not found' });
  useCase.launches = (useCase.launches || 0) + 1;
  res.json({ success: true, launches: useCase.launches });
});
app.get('/api/system-health', (req, res) => {
  res.json({ overview: systemHealth, monitoring: monitoringData, executionStats });
});

// Existing Admin tabs: unchanged behavior.
app.get('/api/admin/health', requireEntraAuth, (req, res) => {
  const apps = adminHealth.getHealthSnapshot(useCases);
  const checkedApps = apps.filter((item) => item.lastChecked);
  res.json({
    apps,
    summary: {
      total: apps.length,
      active: apps.filter((item) => item.status === 'active').length,
      stopped: apps.filter((item) => item.status === 'stopped').length,
      inactive: apps.filter((item) => item.status === 'inactive').length,
      checking: apps.filter((item) => item.status === 'checking').length,
      avgLatencyMs: checkedApps.length ? Math.round(checkedApps.reduce((sum, item) => sum + (item.latencyMs || 0), 0) / checkedApps.length) : null,
    },
  });
});
app.post('/api/admin/health/:id/check', requireEntraAuth, async (req, res) => {
  const useCase = useCases.find((item) => item.id === req.params.id);
  if (!useCase) return res.status(404).json({ error: 'Use case not found' });
  res.json(await adminHealth.investigateApplication(useCase));
});
app.post('/api/admin/health/check-all', requireEntraAuth, async (req, res) => {
  res.json({ apps: await adminHealth.runCheckAll(useCases) });
});
app.get('/api/admin/incidents', requireEntraAuth, (req, res) => {
  res.json(adminHealth.getIncidents(Number(req.query.limit) || 50));
});
app.get('/api/admin/logs/errors', requireEntraAuth, async (req, res) => {
  try {
    const minutes = Math.min(Math.max(Number(req.query.minutes) || 60, 1), 1440);
    res.json(await azureLogs.getErrorsForApplications(useCases.filter((item) => item.launchUrl), minutes, 50));
  } catch (error) {
    res.status(200).json({ configured: true, queryError: true, error: error.message, apps: {} });
  }
});
app.get('/api/admin/logs/errors/:id', requireEntraAuth, async (req, res) => {
  const useCase = useCases.find((item) => item.id === req.params.id);
  if (!useCase) return res.status(404).json({ error: 'Use case not found' });
  try {
    const minutes = Math.min(Math.max(Number(req.query.minutes) || 60, 1), 31 * 24 * 60);
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
    const range = req.query.start && req.query.end ? { start: req.query.start, end: req.query.end } : null;
    const result = await azureLogs.getErrorsForUseCase(useCase, minutes, limit, range);
    const health = adminHealth.getHealthSnapshot([useCase])[0];
    if (health && Number(health.statusCode) >= 500 && health.lastError) {
      result.errors = Array.isArray(result.errors) ? result.errors : [];
      if (!result.errors.some((row) => String(row.Message || '').includes(`HTTP ${health.statusCode}`))) {
        result.errors.unshift({
          TimeGenerated: health.lastChecked || new Date().toISOString(),
          Source: 'Health Monitor',
          Level: 'Error',
          Severity: 'critical',
          Message: `Live health probe received HTTP ${health.statusCode}: ${health.lastError.errorMessage || 'Application returned a server error'}`,
          _ResourceId: azureLogs.resolveResourceId(useCase),
          ResourceName: useCase.title,
          IsSynthetic: true,
        });
      }
    }
    const criticalDependency = ['degraded', 'inactive'].includes(health?.status) && health?.dependencyHealth?.status === 'unhealthy';
    if (criticalDependency && Array.isArray(result.errors)) {
      result.errors = result.errors.map((row) => ({
        ...row,
        RawSeverity: row.RawSeverity || row.Severity || row.Level || null,
        Severity: 'critical',
        OperationalSeverityReason: `Application is unavailable because of an unresolved ${health.dependencyHealth?.failingDependency || 'dependency'} failure`,
      }));
      result.operationalSeverity = 'critical';
    }
    res.json(result);
  } catch (error) {
    res.status(200).json({ configured: true, queryError: true, error: error.message, errors: [] });
  }
});
app.get('/api/admin/config', requireEntraAuth, (req, res) => {
  const webhookConfigured = Boolean(process.env.OWNER_NOTIFICATION_WEBHOOK_URL || process.env.AZURE_NOTIFICATION_WEBHOOK_URL);
  res.json({
    allowedEmailsCount,
    notifications: {
      provider: webhookConfigured ? 'Logic App webhook' : 'Not configured',
      webhookConfigured,
      cc: String(process.env.OWNER_NOTIFICATION_CC || 'laltupati@kpmg.com').split(/[;,]/).map((email) => email.trim()).filter(Boolean),
      smtpRequired: false,
    },
  });
});
app.get('/api/admin/cost', requireEntraAuth, async (req, res) => {
  try {
    const startDate = req.query.start || req.query.startDate || undefined;
    const endDate = req.query.end || req.query.endDate || undefined;
    const forceText = String(req.query.force || '').toLowerCase();
    const force = forceText === '1' || forceText === 'true';
    const includeLlmBillingText = String(req.query.includeLlmBilling || '').toLowerCase();
    const includeLlmBilling = includeLlmBillingText === '1' || includeLlmBillingText === 'true';
    const result = await costMetrics.getCostIntelligence(useCases, { startDate, endDate, force, includeLlmBilling, backgroundCostRefreshOnly: true });
    res.json(costMetrics.withLatestMonthlyCostTrend(result));
  } catch (error) {
    res.status(500).json({ configured: true, error: error.message });
  }
});
adminHealth.startMonitoring(useCases);
costMetrics.startCostWarehouse();

const clientBuildPath = path.join(__dirname, '../client/dist');
app.use(express.static(clientBuildPath));
app.use((req, res) => { res.sendFile(path.join(clientBuildPath, 'index.html')); });
app.listen(port, () => { console.log(`Server listening at http://localhost:${port}`); });
