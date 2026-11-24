targetScope = 'resourceGroup'

@description('Resolved infrastructure requirement. Values are produced by source analysis + Azure discovery + user validation.')
param requirement object

@description('KGS governance tags applied to newly created resources. Reused resources are never re-tagged.')
param commonTags object

@description('Resolved App Service Plan resource ID when reuse is selected.')
param existingPlanResourceId string = ''

@description('Resolved existing Azure OpenAI account name when reuse is selected.')
param existingOpenAIAccountName string = ''

@description('Resolved existing Key Vault resource ID. Key Vault is reuse-only and is never created by this template.')
param existingKeyVaultResourceId string = ''

var location = requirement.location
var appName = requirement.appName
var topology = requirement.topology
var os = requirement.operatingSystem
var targetSku = requirement.appService.targetSku
var createPlan = requirement.appService.action == 'CREATE'
var reusePlan = requirement.appService.action == 'REUSE'
var backendName = topology == 'frontend-backend' ? '${appName}backend' : appName
var frontendName = topology == 'frontend-backend' ? '${appName}frontend' : ''
var isLinux = toLower(os) == 'linux'
var planName = '${appName}-plan'
var skuTier = startsWith(toUpper(targetSku), 'P') ? 'PremiumV3' : 'Basic'

resource createdPlan 'Microsoft.Web/serverfarms@2023-12-01' = if (createPlan) {
  name: planName
  location: location
  kind: isLinux ? 'linux' : 'app'
  sku: {
    name: targetSku
    tier: skuTier
    capacity: requirement.targetEnvironment == 'PROD' ? 2 : 1
  }
  properties: {
    reserved: isLinux
    perSiteScaling: false
  }
  tags: commonTags
}

var resolvedPlanId = reusePlan ? existingPlanResourceId : createdPlan.id
var backendFx = empty(requirement.runtime.backendStack) ? '' : '${toUpper(requirement.runtime.backendStack)}|${requirement.runtime.backendVersion}'
var frontendFx = empty(requirement.runtime.frontendStack) ? '' : '${toUpper(requirement.runtime.frontendStack)}|${requirement.runtime.frontendVersion}'

resource backend 'Microsoft.Web/sites@2023-12-01' = {
  name: backendName
  location: location
  kind: isLinux ? 'app,linux' : 'app'
  identity: { type: 'SystemAssigned' }
  properties: {
    serverFarmId: resolvedPlanId
    httpsOnly: true
    siteConfig: {
      linuxFxVersion: isLinux ? backendFx : null
      alwaysOn: requirement.targetEnvironment == 'PROD'
      ftpsState: 'Disabled'
      minTlsVersion: '1.2'
      http20Enabled: true
    }
  }
  tags: commonTags
}

resource frontend 'Microsoft.Web/sites@2023-12-01' = if (topology == 'frontend-backend') {
  name: frontendName
  location: location
  kind: isLinux ? 'app,linux' : 'app'
  identity: { type: 'SystemAssigned' }
  properties: {
    serverFarmId: resolvedPlanId
    httpsOnly: true
    siteConfig: {
      linuxFxVersion: isLinux ? frontendFx : null
      ftpsState: 'Disabled'
      minTlsVersion: '1.2'
      http20Enabled: true
    }
  }
  tags: commonTags
}

// Azure OpenAI is REUSE-or-CREATE. If an approved compatible account/model exists,
// the pipeline passes REUSE and the existing account/deployment metadata.
var openAIRequired = requirement.openAI.required
var createOpenAIAccount = openAIRequired && requirement.openAI.accountAction == 'CREATE'
var createLlmDeployment = openAIRequired && requirement.openAI.modelAction == 'CREATE'
var createEmbeddingDeployment = requirement.openAI.embeddingRequired && requirement.openAI.embeddingAction == 'CREATE'
var openAIAccountName = createOpenAIAccount ? requirement.openAI.newAccountName : existingOpenAIAccountName

resource newOpenAI 'Microsoft.CognitiveServices/accounts@2024-10-01' = if (createOpenAIAccount) {
  name: requirement.openAI.newAccountName
  location: location
  kind: 'OpenAI'
  sku: { name: 'S0' }
  properties: {
    customSubDomainName: requirement.openAI.newAccountName
    publicNetworkAccess: 'Disabled'
  }
  tags: commonTags
}

resource openAIExisting 'Microsoft.CognitiveServices/accounts@2024-10-01' existing = if (openAIRequired && !createOpenAIAccount) {
  name: existingOpenAIAccountName
}

resource openAICreated 'Microsoft.CognitiveServices/accounts@2024-10-01' existing = if (createOpenAIAccount) {
  name: newOpenAI.name
}

resource llmOnExisting 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = if (createLlmDeployment && !createOpenAIAccount) {
  parent: openAIExisting
  name: requirement.openAI.llm.deploymentName
  sku: {
    name: requirement.openAI.llm.sku
    capacity: requirement.openAI.llm.capacity
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: requirement.openAI.llm.model
      version: requirement.openAI.llm.version
    }
    versionUpgradeOption: 'OnceNewDefaultVersionAvailable'
  }
}

resource llmOnNew 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = if (createLlmDeployment && createOpenAIAccount) {
  parent: openAICreated
  name: requirement.openAI.llm.deploymentName
  sku: {
    name: requirement.openAI.llm.sku
    capacity: requirement.openAI.llm.capacity
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: requirement.openAI.llm.model
      version: requirement.openAI.llm.version
    }
    versionUpgradeOption: 'OnceNewDefaultVersionAvailable'
  }
}

resource embeddingOnExisting 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = if (createEmbeddingDeployment && !createOpenAIAccount) {
  parent: openAIExisting
  name: requirement.openAI.embedding.deploymentName
  sku: {
    name: requirement.openAI.embedding.sku
    capacity: requirement.openAI.embedding.capacity
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: requirement.openAI.embedding.model
      version: requirement.openAI.embedding.version
    }
  }
}

resource embeddingOnNew 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = if (createEmbeddingDeployment && createOpenAIAccount) {
  parent: openAICreated
  name: requirement.openAI.embedding.deploymentName
  sku: {
    name: requirement.openAI.embedding.sku
    capacity: requirement.openAI.embedding.capacity
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: requirement.openAI.embedding.model
      version: requirement.openAI.embedding.version
    }
  }
}

// AI Search is CREATE-only by policy when analysis says it is required.
var searchRequired = requirement.aiSearch.required
resource search 'Microsoft.Search/searchServices@2025-05-01' = if (searchRequired) {
  name: requirement.aiSearch.serviceName
  location: location
  sku: { name: requirement.aiSearch.sku }
  properties: {
    publicNetworkAccess: 'disabled'
    disableLocalAuth: true
    authOptions: {
      aadOrApiKey: { aadAuthFailureMode: 'http401WithBearerChallenge' }
    }
    hostingMode: 'default'
    replicaCount: requirement.aiSearch.replicaCount
    partitionCount: requirement.aiSearch.partitionCount
  }
  tags: commonTags
}

// Index/vector configuration is CREATE-only. Fields/vector dimensions come from the approved requirement.
resource searchIndex 'Microsoft.Search/searchServices/indexes@2025-05-01' = if (searchRequired) {
  parent: search
  name: requirement.aiSearch.index.name
  properties: {
    fields: requirement.aiSearch.index.fields
    vectorSearch: requirement.aiSearch.index.vectorSearch
    semantic: contains(requirement.aiSearch.index, 'semantic') ? requirement.aiSearch.index.semantic : null
  }
}

// Key Vault is reuse-only. The ID is validated by the pipeline and can be used to build
// Key Vault references in non-secret app settings. This template never creates a vault.
var keyVaultRequired = requirement.keyVault.required
var keyVaultConfigured = !keyVaultRequired || !empty(existingKeyVaultResourceId)

var backendSettings = union(requirement.appSettings.backend, openAIRequired ? {
  AZURE_OPENAI_ENDPOINT: requirement.openAI.endpoint
  AZURE_OPENAI_DEPLOYMENT: requirement.openAI.llm.deploymentName
  AZURE_OPENAI_MODEL_VERSION: requirement.openAI.llm.version
} : {}, searchRequired ? {
  AZURE_SEARCH_ENDPOINT: 'https://${search.name}.search.windows.net'
  AZURE_SEARCH_INDEX: searchIndex.name
} : {})

resource backendConfig 'Microsoft.Web/sites/config@2023-12-01' = {
  parent: backend
  name: 'appsettings'
  properties: union(backendSettings, {
    APPLICATION_ID: string(commonTags.Application_ID)
    APPLICATION_SERVICE: string(commonTags.Application_Service)
    CHARGE_CODE: string(commonTags.Charge_Code)
    ENVIRONMENT: string(commonTags.Environment)
  })
}

resource frontendConfig 'Microsoft.Web/sites/config@2023-12-01' = if (topology == 'frontend-backend') {
  parent: frontend
  name: 'appsettings'
  properties: requirement.appSettings.frontend
}

output backendName string = backend.name
output backendUrl string = 'https://${backend.properties.defaultHostName}'
output frontendName string = topology == 'frontend-backend' ? frontend.name : ''
output frontendUrl string = topology == 'frontend-backend' ? 'https://${frontend.properties.defaultHostName}' : ''
output appServicePlanId string = resolvedPlanId
output openAIAccountName string = openAIRequired ? openAIAccountName : ''
output llmDeploymentName string = openAIRequired ? requirement.openAI.llm.deploymentName : ''
output llmModelVersion string = openAIRequired ? requirement.openAI.llm.version : ''
output searchServiceName string = searchRequired ? search.name : ''
output searchIndexName string = searchRequired ? searchIndex.name : ''
output keyVaultReady bool = keyVaultConfigured
