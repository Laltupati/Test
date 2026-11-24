param appName string
param location string
param targetEnvironment string
param commonTags object
param recommendedOs string
param recommendedSku string
param existingPlanResourceId string
param allowCreatePlan bool

var isLinux = toLower(recommendedOs) == 'linux'
var planName = '${appName}-plan'
var skuTier = startsWith(toUpper(recommendedSku), 'P') ? 'PremiumV3' : 'Basic'

resource newPlan 'Microsoft.Web/serverfarms@2023-12-01' = if (empty(existingPlanResourceId) && allowCreatePlan) {
  name: planName
  location: location
  kind: isLinux ? 'linux' : 'app'
  sku: {
    name: recommendedSku
    tier: skuTier
    capacity: targetEnvironment == 'PROD' ? 2 : 1
  }
  properties: {
    reserved: isLinux
    perSiteScaling: false
    maximumElasticWorkerCount: targetEnvironment == 'PROD' ? 2 : 1
  }
  tags: commonTags
}

var resolvedPlanId = !empty(existingPlanResourceId) ? existingPlanResourceId : newPlan.id

resource web 'Microsoft.Web/sites@2023-12-01' = {
  name: appName
  location: location
  kind: isLinux ? 'app,linux' : 'app'
  identity: { type: 'SystemAssigned' }
  properties: {
    serverFarmId: resolvedPlanId
    httpsOnly: true
    siteConfig: {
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
    APPLICATION_ID: string(commonTags.Application_ID)
    APPLICATION_SERVICE: string(commonTags.Application_Service)
    CHARGE_CODE: string(commonTags.Charge_Code)
    ENVIRONMENT: string(commonTags.Environment)
  }
}

output webAppName string = web.name
output webAppUrl string = 'https://${web.properties.defaultHostName}'
output appServicePlanResourceId string = resolvedPlanId
output principalId string = web.identity.principalId
