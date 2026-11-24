targetScope = 'subscription'

@description('Resource group name, starting at GO-RG-M-DEV-INC-KGS-OAI31.')
param resourceGroupName string

@description('Globally unique App Service name, for example ue-kgs-bankcomplaintautomation.')
param appName string

@description('Azure region.')
param location string = 'eastus'

@allowed(['DEV', 'TEST', 'PROD'])
param targetEnvironment string = 'DEV'

@allowed(['DEV', 'TEST', 'PROD'])
param environmentTag string = 'DEV'

param applicationId string
param applicationService string
param chargeCode string
param deploymentId string

@description('Code-derived OS recommendation. Current implementation supports Linux.')
param recommendedOs string

@description('Code-derived initial App Service SKU recommendation, for example B1 or P0v3.')
param recommendedSku string

@description('Existing compatible App Service Plan resource ID. Existing shared resources keep their current tags.')
param existingPlanResourceId string = ''

@description('Explicit approval to create a dedicated App Service Plan when reuse is not possible.')
param allowCreatePlan bool = false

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

resource applicationRg 'Microsoft.Resources/resourceGroups@2024-03-01' = {
  name: resourceGroupName
  location: location
  tags: commonTags
}

module application './modules/rgappmodule.bicep' = {
  name: 'application-${uniqueString(resourceGroupName, deploymentId)}'
  scope: applicationRg
  params: {
    appName: appName
    location: location
    targetEnvironment: targetEnvironment
    commonTags: commonTags
    recommendedOs: recommendedOs
    recommendedSku: recommendedSku
    existingPlanResourceId: existingPlanResourceId
    allowCreatePlan: allowCreatePlan
  }
}

output resourceGroupName string = applicationRg.name
output resourceGroupTags object = commonTags
output webAppName string = application.outputs.webAppName
output webAppUrl string = application.outputs.webAppUrl
output appServicePlanResourceId string = application.outputs.appServicePlanResourceId
output principalId string = application.outputs.principalId
