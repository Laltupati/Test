@description('Globally unique App Service name, for example ue-kgs-bca.')
param appName string

@description('Azure region for the application resources.')
param location string = resourceGroup().location

@allowed([
  'DEV'
  'TEST'
  'PROD'
])
@description('Deployment target selected in the Admin Panel.')
param targetEnvironment string = 'DEV'

@allowed([
  'DEV'
  'TEST'
  'PROD'
])
@description('KGS Environment tag. TEST can map to DEV when TEST runs in the DEV subscription.')
param environmentTag string = 'DEV'

@description('Mandatory KGS Application_ID tag.')
param applicationId string

@description('Mandatory KGS Application_Service tag, for example Member Firm - DEV.')
param applicationService string

@description('Mandatory KGS Charge_Code tag.')
param chargeCode string

@description('Deployment/upload identifier for traceability.')
param deploymentId string

@description('Existing App Service Plan resource ID to reuse. Leave empty only when policy allows creating a dedicated plan.')
param existingPlanResourceId string = ''

@description('Whether this deployment is explicitly allowed to create a new App Service Plan.')
param allowCreatePlan bool = false

var planName = '${appName}-plan'
var commonTags = {
  Application_ID: applicationId
  Application_Service: applicationService
  Charge_Code: chargeCode
  Environment: environmentTag
  Department: 'KGS'
  Region: 'East US'
  Managed_By: 'AdminDeploymentTab'
  Deployment_ID: deploymentId
}

resource newPlan 'Microsoft.Web/serverfarms@2023-12-01' = if (empty(existingPlanResourceId) && allowCreatePlan) {
  name: planName
  location: location
  kind: 'linux'
  sku: {
    name: targetEnvironment == 'PROD' ? 'P1v3' : 'B1'
    tier: targetEnvironment == 'PROD' ? 'PremiumV3' : 'Basic'
    capacity: 1
  }
  properties: {
    reserved: true
    perSiteScaling: false
    maximumElasticWorkerCount: 1
  }
  tags: commonTags
}

var resolvedPlanId = !empty(existingPlanResourceId) ? existingPlanResourceId : newPlan.id

resource web 'Microsoft.Web/sites@2023-12-01' = {
  name: appName
  location: location
  kind: 'app,linux'
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    serverFarmId: resolvedPlanId
    httpsOnly: true
    siteConfig: {
      linuxFxVersion: 'NODE|22-lts'
      alwaysOn: targetEnvironment == 'PROD'
      ftpsState: 'Disabled'
      minTlsVersion: '1.2'
      http20Enabled: true
    }
  }
  tags: commonTags
}

resource webSettings 'Microsoft.Web/sites/config@2023-12-01' = {
  parent: web
  name: 'appsettings'
  properties: {
    WEBSITE_RUN_FROM_PACKAGE: '1'
    NODE_ENV: 'production'
    APPLICATION_ID: applicationId
    APPLICATION_SERVICE: applicationService
    CHARGE_CODE: chargeCode
    ENVIRONMENT: environmentTag
  }
}

output webAppName string = web.name
output webAppUrl string = 'https://${web.properties.defaultHostName}'
output resourceGroupName string = resourceGroup().name
output appServicePlanResourceId string = resolvedPlanId
output principalId string = web.identity.principalId
output tags object = commonTags
