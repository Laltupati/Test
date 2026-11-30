targetScope = 'subscription'

param resourceGroupName string
param location string = 'eastus'
param appName string
param targetEnvironment string
param topology string
param operatingSystem string
param runtimeStack string
param runtimeVersion string = ''
param startupCommand string
param applicationId string
param applicationService string
param chargeCode string
param environmentTag string
param deploymentId string

// Phase policy: P1v3 is the deployment baseline.
param existingPlanResourceId string = ''
param reuseAppServicePlan bool = false

param openAIRequired bool = false
@allowed(['SKIP', 'REUSE', 'CREATE_ACCOUNT', 'CREATE_MODEL'])
param openAIAction string = 'SKIP'
param existingOpenAIAccountName string = ''
param existingOpenAIResourceGroup string = ''
param openAIEndpoint string = ''
param llmDeploymentName string = ''
param llmModelName string = ''
param llmModelVersion string = ''
param embeddingRequired bool = false
@allowed(['SKIP', 'REUSE', 'CREATE'])
param embeddingAction string = 'SKIP'
param embeddingDeploymentName string = ''
param embeddingModelName string = ''
param embeddingModelVersion string = ''

param aiSearchRequired bool = false
param searchServiceName string = ''
param searchIndexName string = ''
param vectorDimensions int = 3072

// Key Vault is reuse-only for this phase. No Key Vault is created here.
param existingKeyVaultResourceId string = ''
param backendAppSettings object = {}
param frontendAppSettings object = {}

// Exact KGS application tags. Apply to Resource Group and all newly-created taggable resources.
var commonTags = {
  Application_ID: applicationId
  Application_Service: applicationService
  Charge_Code: chargeCode
  Environment: environmentTag
}

resource rg 'Microsoft.Resources/resourceGroups@2024-03-01' = {
  name: resourceGroupName
  location: location
  tags: commonTags
}

var isLinux = toLower(operatingSystem) == 'linux'
var backendName = topology == 'frontend-backend' ? '${appName}backend' : appName
var frontendName = topology == 'frontend-backend' ? '${appName}frontend' : ''
var planName = '${appName}-plan'

resource plan 'Microsoft.Web/serverfarms@2023-12-01' = if (!reuseAppServicePlan) {
  scope: rg
  name: planName
  location: location
  kind: isLinux ? 'linux' : 'app'
  sku: {
    name: 'P1v3'
    tier: 'PremiumV3'
    capacity: targetEnvironment == 'PROD' ? 2 : 1
  }
  properties: {
    reserved: isLinux
  }
  tags: commonTags
}

var resolvedPlanId = reuseAppServicePlan ? existingPlanResourceId : plan.id
var backendFx = empty(runtimeVersion) ? '' : '${toUpper(runtimeStack)}|${runtimeVersion}'

resource backend 'Microsoft.Web/sites@2023-12-01' = {
  scope: rg
  name: backendName
  location: location
  kind: isLinux ? 'app,linux' : 'app'
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    serverFarmId: resolvedPlanId
    httpsOnly: true
    siteConfig: {
      linuxFxVersion: isLinux && !empty(backendFx) ? backendFx : null
      appCommandLine: startupCommand
      alwaysOn: true
      ftpsState: 'Disabled'
      minTlsVersion: '1.2'
      http20Enabled: true
    }
  }
  tags: commonTags
}

resource frontend 'Microsoft.Web/sites@2023-12-01' = if (topology == 'frontend-backend') {
  scope: rg
  name: frontendName
  location: location
  kind: isLinux ? 'app,linux' : 'app'
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    serverFarmId: resolvedPlanId
    httpsOnly: true
    siteConfig: {
      linuxFxVersion: isLinux ? 'NODE|20-lts' : null
      alwaysOn: true
      ftpsState: 'Disabled'
      minTlsVersion: '1.2'
      http20Enabled: true
    }
  }
  tags: commonTags
}

var createOpenAI = openAIRequired && openAIAction == 'CREATE_ACCOUNT'
var createLlmOnExisting = openAIRequired && openAIAction == 'CREATE_MODEL'
var useExistingOpenAI = openAIRequired && !createOpenAI
var generatedOpenAIName = take(replace('${appName}oai', '-', ''), 24)

resource newOpenAI 'Microsoft.CognitiveServices/accounts@2024-10-01' = if (createOpenAI) {
  scope: rg
  name: generatedOpenAIName
  location: location
  kind: 'OpenAI'
  sku: {
    name: 'S0'
  }
  properties: {
    customSubDomainName: generatedOpenAIName
    publicNetworkAccess: 'Enabled'
  }
  tags: commonTags
}

resource existingOpenAIRg 'Microsoft.Resources/resourceGroups@2024-03-01' existing = if (useExistingOpenAI) {
  name: existingOpenAIResourceGroup
}

resource existingOpenAI 'Microsoft.CognitiveServices/accounts@2024-10-01' existing = if (useExistingOpenAI) {
  scope: existingOpenAIRg
  name: existingOpenAIAccountName
}

resource llmNew 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = if (createOpenAI) {
  parent: newOpenAI
  name: llmDeploymentName
  sku: {
    name: 'GlobalStandard'
    capacity: 10
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: llmModelName
      version: llmModelVersion
    }
    versionUpgradeOption: 'OnceNewDefaultVersionAvailable'
  }
}

resource llmExisting 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = if (createLlmOnExisting) {
  parent: existingOpenAI
  name: llmDeploymentName
  sku: {
    name: 'GlobalStandard'
    capacity: 10
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: llmModelName
      version: llmModelVersion
    }
    versionUpgradeOption: 'OnceNewDefaultVersionAvailable'
  }
}

resource embeddingNew 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = if (createOpenAI && embeddingRequired && embeddingAction == 'CREATE') {
  parent: newOpenAI
  name: embeddingDeploymentName
  sku: {
    name: 'GlobalStandard'
    capacity: 10
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: embeddingModelName
      version: embeddingModelVersion
    }
  }
}

resource embeddingExisting 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = if (useExistingOpenAI && embeddingRequired && embeddingAction == 'CREATE') {
  parent: existingOpenAI
  name: embeddingDeploymentName
  sku: {
    name: 'GlobalStandard'
    capacity: 10
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: embeddingModelName
      version: embeddingModelVersion
    }
  }
}

// Azure AI Search is CREATE-only when required by source analysis.
resource search 'Microsoft.Search/searchServices@2025-05-01' = if (aiSearchRequired) {
  scope: rg
  name: searchServiceName
  location: location
  sku: {
    name: 'basic'
  }
  properties: {
    publicNetworkAccess: 'enabled'
    disableLocalAuth: false
    hostingMode: 'default'
    replicaCount: 1
    partitionCount: 1
  }
  tags: commonTags
}

resource searchIndex 'Microsoft.Search/searchServices/indexes@2025-05-01' = if (aiSearchRequired) {
  parent: search
  name: searchIndexName
  properties: {
    fields: [
      {
        name: 'id'
        type: 'Edm.String'
        key: true
        filterable: true
      }
      {
        name: 'content'
        type: 'Edm.String'
        searchable: true
      }
      {
        name: 'contentVector'
        type: 'Collection(Edm.Single)'
        searchable: true
        dimensions: vectorDimensions
        vectorSearchProfile: 'vector-profile'
      }
    ]
    vectorSearch: {
      algorithms: [
        {
          name: 'hnsw-config'
          kind: 'hnsw'
        }
      ]
      profiles: [
        {
          name: 'vector-profile'
          algorithm: 'hnsw-config'
        }
      ]
    }
  }
}

var resolvedOpenAIEndpoint = createOpenAI ? newOpenAI.properties.endpoint : openAIEndpoint

var generatedSettings = union(
  backendAppSettings,
  openAIRequired ? {
    AZURE_OPENAI_ENDPOINT: resolvedOpenAIEndpoint
    AZURE_OPENAI_DEPLOYMENT: llmDeploymentName
    AZURE_OPENAI_MODEL_VERSION: llmModelVersion
  } : {},
  embeddingRequired ? {
    AZURE_OPENAI_EMBEDDING_DEPLOYMENT: embeddingDeploymentName
  } : {},
  aiSearchRequired ? {
    AZURE_SEARCH_ENDPOINT: 'https://${search.name}.search.windows.net'
    AZURE_SEARCH_INDEX: searchIndex.name
  } : {}
)

resource backendConfig 'Microsoft.Web/sites/config@2023-12-01' = {
  scope: rg
  name: '${backend.name}/appsettings'
  properties: union(generatedSettings, {
    APPLICATION_ID: applicationId
    APPLICATION_SERVICE: applicationService
    CHARGE_CODE: chargeCode
    ENVIRONMENT: environmentTag
    EXISTING_KEY_VAULT_RESOURCE_ID: existingKeyVaultResourceId
  })
}

resource frontendConfig 'Microsoft.Web/sites/config@2023-12-01' = if (topology == 'frontend-backend') {
  scope: rg
  name: '${frontend.name}/appsettings'
  properties: frontendAppSettings
}

output resourceGroupName string = rg.name
output backendName string = backend.name
output backendUrl string = 'https://${backend.properties.defaultHostName}'
output frontendName string = topology == 'frontend-backend' ? frontend.name : ''
output frontendUrl string = topology == 'frontend-backend' ? 'https://${frontend.properties.defaultHostName}' : ''
output appServicePlanResourceId string = resolvedPlanId
output searchServiceName string = aiSearchRequired ? search.name : ''
output searchIndexName string = aiSearchRequired ? searchIndex.name : ''
output openAIEndpoint string = openAIRequired ? resolvedOpenAIEndpoint : ''
